const {ensurePayeeDirectory,rememberPayee,assertPayeeEnabled}=require('./payee-directory')
const {registrationFields,validateRegistration}=require('./invoice-registration-rules.cjs')
const {createHash,randomUUID}=require('node:crypto')
const editable=['invoice_type','invoice_code','invoice_no','issue_date','check_code','total_amount','amount_without_tax','tax_amount','seller_name','seller_tax_no','buyer_name','buyer_tax_no','account_subject','remark',...registrationFields]
const amounts=new Set(['total_amount','amount_without_tax','tax_amount','pay_amount'])
const fail=(message,statusCode=400)=>{throw Object.assign(Error(message),{statusCode})}

  function parseWorkflowInput(input){
    if(!input||typeof input!=='object'||Array.isArray(input))fail('发票请求格式无效')
    if(typeof input.requestId!=='string'||!/^[a-zA-Z0-9:_-]{1,120}$/.test(input.requestId))fail('请求编号无效')
    if(!Number.isSafeInteger(input.baseVersion)||input.baseVersion<1)fail('基础版本无效')
    if(!['registration-save','finance-save','finance-finalize','conflict-resolve','report-status','report-resolve'].includes(input.operation))fail('操作无效')
    if(!input.values||typeof input.values!=='object'||Array.isArray(input.values))fail('发票字段无效')
    if(['report-status','report-resolve'].includes(input.operation)){
      const v=input.values
      if(!['pending','partial','completed'].includes(v.state)||![v.totalCents,v.usedCents,v.remainingCents].every(n=>Number.isSafeInteger(n)&&n>=0)||v.totalCents-v.usedCents!==v.remainingCents||!Array.isArray(v.batches)||v.batches.length>1000)fail('报账回执格式无效')
      const state=v.usedCents===0?'pending':v.remainingCents===0?'completed':'partial'
      if(v.state!==state)fail('报账状态与金额不符')
      const seen=new Set(),batches=v.batches.map(b=>{
        if(!b||typeof b.batchNo!=='string'||!b.batchNo||b.batchNo.length>120||seen.has(b.batchNo)||typeof b.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(b.date)||!Number.isSafeInteger(b.cents)||b.cents<0||typeof b.cancelled!=='boolean')fail('报账批次摘要无效')
        seen.add(b.batchNo);return {batchNo:b.batchNo,date:b.date,cents:b.cents,cancelled:b.cancelled}
      })
      if(batches.filter(b=>!b.cancelled).reduce((n,b)=>n+b.cents,0)!==v.usedCents)fail('报账批次金额不平')
      if(input.operation==='report-resolve'&&(typeof input.conflictId!=='string'||!input.conflictId))fail('缺少冲突编号')
      return {requestId:input.requestId,baseVersion:input.baseVersion,operation:input.operation,values:{state,totalCents:v.totalCents,usedCents:v.usedCents,remainingCents:v.remainingCents,batches},...(input.operation==='report-resolve'?{conflictId:input.conflictId}:{})}
    }
    const values={}
    for(const key of Object.keys(input.values).sort()){
      if(!editable.includes(key))fail(`不可修改字段：${key}`)
      const value=input.values[key]
      if(value!==null&&typeof value!=='string'&&typeof value!=='number')fail(`字段格式无效：${key}`)
      if(amounts.has(key)&&value!==null){
        if(typeof value!=='number'||!Number.isFinite(value)||Math.abs(value)>1e12||Math.abs(value*100-Math.round(value*100))>0.0001)fail(`金额须为最多两位小数：${key}`)
      }else if(value!==null&&(typeof value!=='string'||value.length>4000))fail(`字段格式无效：${key}`)
      values[key]=value
    }
    if(!Object.keys(values).length)fail('请填写修改内容')
    if(input.operation==='conflict-resolve'&&(typeof input.conflictId!=='string'||!input.conflictId))fail('缺少冲突编号')
    return {requestId:input.requestId,baseVersion:input.baseVersion,operation:input.operation,values,...(input.operation==='conflict-resolve'?{conflictId:input.conflictId}:{})}
  }

function createInvoiceWorkflow(db){
  ensurePayeeDirectory(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS fpgl_invoice_workflow (
      capture_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,stage TEXT NOT NULL,
      finance_json TEXT,updated_by TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS fpgl_invoice_versions (
      id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,capture_id TEXT NOT NULL,version INTEGER NOT NULL,
      request_id TEXT,request_hash TEXT,operation TEXT NOT NULL,actor_id TEXT NOT NULL,
      original_actor TEXT,transferred_by TEXT,snapshot_json TEXT NOT NULL,created_at TEXT NOT NULL,
      UNIQUE(tenant_id,capture_id,version),UNIQUE(tenant_id,capture_id,request_id));
    CREATE TABLE IF NOT EXISTS fpgl_invoice_conflicts (
      id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,capture_id TEXT NOT NULL,request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,base_version INTEGER NOT NULL,current_version INTEGER NOT NULL,
      current_json TEXT NOT NULL,incoming_json TEXT NOT NULL,actor_id TEXT NOT NULL,
      original_actor TEXT,transferred_by TEXT,created_at TEXT NOT NULL,
      resolved_version INTEGER,resolved_by TEXT,resolved_at TEXT,
      UNIQUE(tenant_id,capture_id,request_id));
    CREATE TRIGGER IF NOT EXISTS fpgl_invoice_versions_no_update BEFORE UPDATE ON fpgl_invoice_versions
      BEGIN SELECT RAISE(ABORT,'Invoice versions are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS fpgl_invoice_versions_no_delete BEFORE DELETE ON fpgl_invoice_versions
      BEGIN SELECT RAISE(ABORT,'Invoice versions are immutable'); END;
  `)
  for(const key of registrationFields)if(!db.prepare('PRAGMA table_info(fpgl_invoice_captures)').all().some(c=>c.name===key))db.exec(`ALTER TABLE fpgl_invoice_captures ADD COLUMN ${key} ${key==='pay_amount'?'NUMERIC':'TEXT'}`)
  function capture(ctx,id){
    if(!ctx.actorId||!ctx.tenantId||!['registrar','finance','admin'].includes(ctx.role))fail('无发票访问权限',403)
    const row=db.prepare('SELECT * FROM fpgl_invoice_captures WHERE id=? AND tenant_id=?').get(id,ctx.tenantId)
    if(!row)fail('发票不存在',404)
    if(ctx.role==='registrar'&&row.created_by!==ctx.actorId)fail('不能访问其他登记人的发票',403)
    return row
  }
  function view(ctx,id){
    const row=capture(ctx,id),state=db.prepare('SELECT * FROM fpgl_invoice_workflow WHERE capture_id=? AND tenant_id=?').get(id,ctx.tenantId)
    return {registration:row,version:row.version,stage:state?.stage||'submitted',finance:state?.finance_json?JSON.parse(state.finance_json):null}
  }
  function history(ctx,id){capture(ctx,id);return db.prepare('SELECT * FROM fpgl_invoice_versions WHERE tenant_id=? AND capture_id=? ORDER BY version').all(ctx.tenantId,id).map(row=>({...row,snapshot:JSON.parse(row.snapshot_json),snapshot_json:undefined}))}
  function conflicts(ctx,id){capture(ctx,id);if(ctx.role==='registrar')fail('仅财务可处理冲突',403);return db.prepare('SELECT * FROM fpgl_invoice_conflicts WHERE tenant_id=? AND capture_id=? ORDER BY created_at,id').all(ctx.tenantId,id).map(row=>({...row,current:JSON.parse(row.current_json),incoming:JSON.parse(row.incoming_json),current_json:undefined,incoming_json:undefined}))}
  function save(ctx,id,input){
    const data=parseWorkflowInput(input)
    if(data.operation==='report-status'&&ctx.source!=='desktop')fail('报账回执须由已认证桌面传入',403)
    if(data.operation==='registration-save'&&ctx.role!=='registrar')fail('财务修改须走财务处理，不能绕过登记锁定',403)
    if(data.operation!=='registration-save'&&!['finance','admin'].includes(ctx.role))fail('仅财务可修改或终审',403)
    // Transfer identity must come from the authenticated transport, never from browser form fields.
    const originalActor=ctx.originalActor||null,transferredBy=ctx.transferredBy||null
    const hash=createHash('sha256').update(JSON.stringify({data,actor:ctx.actorId,originalActor})).digest('hex')
    return db.transaction(()=>{
      const current=view(ctx,id)
      const receiptId='workflow-noop:'+createHash('sha256').update(JSON.stringify([ctx.tenantId,id,data.requestId])).digest('hex')
      const savedReceipt=db.prepare("SELECT payload_json FROM fpgl_sync_events WHERE id=? AND tenant_id=? AND entity_id=? AND event_type='workflow_noop'").get(receiptId,ctx.tenantId,id)
      if(savedReceipt){const receipt=JSON.parse(savedReceipt.payload_json);if(receipt.hash!==hash)fail('请求编号已用于不同内容',409);return {...receipt.result,repeated:true}}

      const prior=db.prepare('SELECT request_hash,version FROM fpgl_invoice_versions WHERE tenant_id=? AND capture_id=? AND request_id=?').get(ctx.tenantId,id,data.requestId)
      if(prior){if(prior.request_hash!==hash)fail('请求编号已用于不同内容',409);return {applied:true,version:prior.version,repeated:true}}
      const priorConflict=db.prepare('SELECT id,request_hash FROM fpgl_invoice_conflicts WHERE tenant_id=? AND capture_id=? AND request_id=?').get(ctx.tenantId,id,data.requestId)
      if(priorConflict){if(priorConflict.request_hash!==hash)fail('请求编号已用于不同内容',409);return {applied:false,conflictId:priorConflict.id,repeated:true}}
      if(data.operation==='registration-save'&&current.stage!=='submitted')fail('财务已处理，登记资料已锁定',409)
      if(data.operation==='registration-save'&&ctx.role==='registrar'&&current.registration.created_by!==ctx.actorId)fail('不能修改其他登记人的发票',403)
      if(current.version!==data.baseVersion){
        if(data.operation==='registration-save')fail('记录已修改，请刷新后核对',409)
        const conflictId=randomUUID()
        db.prepare('INSERT INTO fpgl_invoice_conflicts(id,tenant_id,capture_id,request_id,request_hash,base_version,current_version,current_json,incoming_json,actor_id,original_actor,transferred_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(conflictId,ctx.tenantId,id,data.requestId,hash,data.baseVersion,current.version,JSON.stringify(current),JSON.stringify(data),ctx.actorId,originalActor,transferredBy,new Date().toISOString())
        return {applied:false,conflictId}
      }
      if(current.stage==='finalized'&&!['report-status','report-resolve'].includes(data.operation))fail('已终审，须按报账更正规则办理',409)
      const previousValues=data.operation==='registration-save'?current.registration:current.finance||current.registration
      if(!['report-status','report-resolve'].includes(data.operation)&&(previousValues.payee_type||data.values.payee_type)){let checked;try{checked=validateRegistration({...previousValues,...data.values})}catch(error){fail(error.message)};if('issue_date' in data.values)data.values.issue_date=checked.issue_date}
      if(['registration-save','finance-save'].includes(data.operation)&&Object.entries(data.values).every(([key,value])=>(previousValues[key]??null)===value)){
        const result={applied:false,unchanged:true,version:current.version}
        db.prepare("INSERT INTO fpgl_sync_events VALUES(?,?,? ,?,'workflow_noop',?,?)").run(receiptId,ctx.tenantId,'invoice_capture',id,JSON.stringify({hash,result,actor:ctx.actorId,originalActor,transferredBy}),new Date().toISOString())
        return result
      }
      let conflict
      if(['conflict-resolve','report-resolve'].includes(data.operation)){
        conflict=db.prepare('SELECT * FROM fpgl_invoice_conflicts WHERE id=? AND tenant_id=? AND capture_id=?').get(data.conflictId,ctx.tenantId,id)
        if(!conflict||conflict.resolved_version!==null)fail('冲突不存在或已处理',409)
        if((JSON.parse(conflict.incoming_json).operation==='report-status')!==(data.operation==='report-resolve'))fail('冲突类型不匹配',409)
      }
      if(Object.keys(data.values).some(key=>['payee_name','payee_bank','payee_account'].includes(key)))assertPayeeEnabled(db,ctx.tenantId,{...previousValues,...data.values})
      const now=new Date().toISOString()
      const insertVersion=db.prepare('INSERT INTO fpgl_invoice_versions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      if(!db.prepare('SELECT 1 FROM fpgl_invoice_versions WHERE tenant_id=? AND capture_id=? AND version=?').get(ctx.tenantId,id,current.version))
        insertVersion.run(randomUUID(),ctx.tenantId,id,current.version,null,null,'baseline',ctx.actorId,null,null,JSON.stringify(current),now)
      if(['report-status','report-resolve'].includes(data.operation)){
        const prior=current.registration.desktop_result?JSON.parse(current.registration.desktop_result):{}
        db.prepare('UPDATE fpgl_invoice_captures SET desktop_result=?,version=version+1,updated_at=? WHERE id=? AND tenant_id=?').run(JSON.stringify({...prior,reimbursement:{...data.values,actor:ctx.originalActor||ctx.actorId,receivedAt:now}}),now,id,ctx.tenantId)
        db.prepare("INSERT INTO fpgl_invoice_workflow VALUES(?,?,?,NULL,?,?) ON CONFLICT(capture_id) DO UPDATE SET stage=excluded.stage,updated_by=excluded.updated_by,updated_at=excluded.updated_at").run(id,ctx.tenantId,current.stage==='finalized'?'finalized':'finance_processing',ctx.actorId,now)
      }else if(data.operation==='registration-save'){
        const keys=Object.keys(data.values)
        db.prepare(`UPDATE fpgl_invoice_captures SET ${keys.map(key=>`${key}=?`).join(',')},version=version+1,updated_at=? WHERE id=? AND tenant_id=?`).run(...keys.map(key=>data.values[key]),now,id,ctx.tenantId)
      }else{
        db.prepare('UPDATE fpgl_invoice_captures SET version=version+1,updated_at=? WHERE id=? AND tenant_id=?').run(now,id,ctx.tenantId)
        const stage=data.operation==='finance-finalize'?'finalized':'finance_processing'
        const finance={...(current.finance||Object.fromEntries(editable.map(key=>[key,current.registration[key]??null]))),...data.values}
        db.prepare('INSERT INTO fpgl_invoice_workflow VALUES(?,?,?,?,?,?) ON CONFLICT(capture_id) DO UPDATE SET stage=excluded.stage,finance_json=excluded.finance_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at')
          .run(id,ctx.tenantId,stage,JSON.stringify(finance),ctx.actorId,now)
      }
      const next=view(ctx,id)
      if(!['report-status','report-resolve'].includes(data.operation))rememberPayee(db,ctx.tenantId,next.finance||next.registration)
      insertVersion.run(randomUUID(),ctx.tenantId,id,next.version,data.requestId,hash,data.operation,ctx.actorId,originalActor,transferredBy,JSON.stringify(next),now)
      if(conflict)db.prepare('UPDATE fpgl_invoice_conflicts SET resolved_version=?,resolved_by=?,resolved_at=? WHERE id=?').run(next.version,ctx.actorId,now,conflict.id)
      return {applied:true,version:next.version}
    }).immediate()
  }
  return {view,history,conflicts,save}
}
module.exports={createInvoiceWorkflow,parseWorkflowInput}
