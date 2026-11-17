const {listPayees,managePayee,payeeHistory}=require('./payee-directory')
const {validateRegistration}=require('./invoice-registration-rules.cjs')
const {createInvoiceWorkflow,parseWorkflowInput}=require('./invoice-workflow')
function registerInvoiceWorkflowRoutes(app,db,{resolveActor,createCapture,readMultipart,attachmentDir}){
  const workflow=createInvoiceWorkflow(db)
  const attachments=require('./invoice-attachments').createInvoiceAttachments(db,workflow,{attachmentDir})
  const route=handler=>async(req,res)=>{
    res.setHeader('Cache-Control','no-store')
    try{const actor=resolveActor(req);await handler(req,res,actor)}
    catch(error){res.status(error.statusCode||500).json({error:error.message})}
  }
  app.get('/api/fpgl/web/context',route((_req,res,actor)=>res.json({schoolName:actor.schoolName,schoolCode:actor.schoolCode,role:actor.role})))
  db.exec(`CREATE TABLE IF NOT EXISTS fpgl_payee_directory(tenant_id TEXT NOT NULL,source_uid TEXT NOT NULL,payee_name TEXT NOT NULL,payee_bank TEXT NOT NULL,payee_account TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,source_uid));`)
  app.get('/api/fpgl/web/subjects',route((_req,res,actor)=>res.json({items:db.prepare('SELECT name,dept_eco_class,default_summary FROM fpgl_account_subjects WHERE tenant_id=? ORDER BY is_common DESC,sort_order,name').all(actor.tenantId)})))
  app.get('/api/fpgl/web/payees',route((req,res,actor)=>{
    const q=String(req.query.q||'').trim();if(q.length>120)throw Object.assign(Error('查询内容过长'),{statusCode:400})
    const items=q?listPayees(db,actor.tenantId).filter(row=>row.state==='active'&&!row.merged_into&&row.payee_name.includes(q)).slice(0,50):[]
    res.json({items})
  }))
  app.get('/api/fpgl/web/payee-management',route((req,res,actor)=>{
    if(!['admin','finance'].includes(actor.role))throw Object.assign(Error('仅本校管理员或财务可管理账户'),{statusCode:403})
    res.json({items:listPayees(db,actor.tenantId)})
  }))
  app.get('/api/fpgl/web/payee-history',route((req,res,actor)=>res.json(payeeHistory(db,actor,String(req.query.q||'')))))
  app.post('/api/fpgl/web/payee-management',route((req,res,actor)=>res.json(managePayee(db,actor,req.body))))
  app.get('/api/fpgl/web/duplicates',route((req,res,actor)=>{
    let query;try{query=JSON.parse(String(req.query.q||''))}catch{throw Object.assign(Error('查重参数无效'),{statusCode:400})}
    if(typeof query.payee_name!=='string'||query.payee_name.length>4000||typeof query.issue_date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(query.issue_date)||typeof query.pay_amount!=='number'||!Number.isFinite(query.pay_amount))throw Object.assign(Error('查重参数无效'),{statusCode:400})
    const rows=db.prepare('SELECT c.id,c.payee_name,c.seller_name,c.issue_date,c.pay_amount,c.total_amount,w.finance_json FROM fpgl_invoice_captures c LEFT JOIN fpgl_invoice_workflow w ON w.capture_id=c.id AND w.tenant_id=c.tenant_id WHERE c.tenant_id=?').all(actor.tenantId)
    const found=rows.some(row=>{const v={...row,...JSON.parse(row.finance_json||'{}')};return row.id!==query.exclude&&String(v.payee_name||v.seller_name||'').trim()===query.payee_name.trim()&&v.issue_date===query.issue_date&&Math.round(Number(v.pay_amount??v.total_amount)*100)===Math.round(query.pay_amount*100)})
    res.json({possibleDuplicate:found,scope:'仅本校云端资料；桌面入库仍须核对本地历史'})
  }))
  function batchInput(body,actor){
    if(body?.schoolCode!==actor.schoolCode||!Array.isArray(body.rows)||!body.rows.length||body.rows.length>100)throw Object.assign(Error('Excel学校或行数无效（每次1至100条）'),{statusCode:400})
    const seen=new Set()
    return body.rows.map(row=>{
      if(typeof row.id!=='string'||!/^[a-zA-Z0-9_-]{1,120}$/.test(row.id)||seen.has(row.id))throw Object.assign(Error('Excel含无效或重复记录标识'),{statusCode:400})
      seen.add(row.id)
      return {id:row.id,input:parseWorkflowInput({...row,operation:actor.role==='registrar'?'registration-save':'finance-save'})}
    })
  }
  app.post('/api/fpgl/web/invoices/excel-preview',route((req,res,actor)=>{
    const rows=batchInput(req.body,actor).map(row=>{
      try{
        const current=workflow.view(actor,row.id)
        if(current.version!==row.input.baseVersion)throw Error('版本已变化，请重新导出')
        if(current.stage==='finalized'||(actor.role==='registrar'&&current.stage!=='submitted'))throw Error('该发票已锁定，不能通过Excel修改')
        const before=current.finance||current.registration
        return {id:row.id,changes:Object.entries(row.input.values).filter(([key,value])=>(before[key]??null)!==value).map(([field,value])=>({field,before:before[field]??null,after:value}))}
      }catch(error){return {id:row.id,error:error.message}}
    })
    res.json({rows,canApply:rows.every(row=>!row.error)})
  }))
  app.post('/api/fpgl/web/invoices/excel-apply',route((req,res,actor)=>{
    const entries=batchInput(req.body,actor)
    const results=db.transaction(()=>entries.map(row=>{
      const result=workflow.save(actor,row.id,row.input)
      if(!result.applied&&!result.unchanged)throw Object.assign(Error('Excel版本已变化，整批未应用，请重新核对'),{statusCode:409})
      return {id:row.id,...result}
    })).immediate()
    res.json({rows:results})
  }))
  app.post('/api/fpgl/web/invoices',route(async(req,res,actor)=>{
    const parsed=parseWorkflowInput({...req.body,baseVersion:1,operation:'registration-save'})
    try{parsed.values=validateRegistration(parsed.values)}catch(error){throw Object.assign(error,{statusCode:400})}
    await createCapture({body:parsed},res,actor)
  }))
  app.get('/api/fpgl/web/invoices',route((req,res,actor)=>{
    const offset=Number(req.query.offset||0)
    if(!Number.isSafeInteger(offset)||offset<0)throw Object.assign(Error('分页无效'),{statusCode:400})
    const keyword=String(req.query.q||'').trim()
    if(keyword.length>120)throw Object.assign(Error('查询内容过长'),{statusCode:400})
    const pattern='%'+keyword.replace(/[\\%_]/g,ch=>'\\'+ch)+'%'
    let where="tenant_id=? AND (COALESCE(invoice_no,'') LIKE ? ESCAPE '\\' OR COALESCE(seller_name,'') LIKE ? ESCAPE '\\' OR COALESCE(payee_name,'') LIKE ? ESCAPE '\\')"
    const params=[actor.tenantId,pattern,pattern,pattern]
    if(actor.role==='registrar'){where+=' AND created_by=?';params.push(actor.actorId)}
    const total=db.prepare(`SELECT count(*) n FROM fpgl_invoice_captures WHERE ${where}`).get(...params).n
    const rows=db.prepare(`SELECT id FROM fpgl_invoice_captures WHERE ${where} ORDER BY created_at DESC,id LIMIT 100 OFFSET ?`).all(...params,offset)
    res.json({total,items:rows.map(row=>workflow.view(actor,row.id))})
  }))
  app.get('/api/fpgl/web/invoices/:id',route((req,res,actor)=>res.json(workflow.view(actor,req.params.id))))
  app.get('/api/fpgl/web/invoices/:id/history',route((req,res,actor)=>res.json(workflow.history(actor,req.params.id))))
  app.get('/api/fpgl/web/invoices/:id/conflicts',route((req,res,actor)=>res.json(workflow.conflicts(actor,req.params.id))))
  app.post('/api/fpgl/web/invoices/:id/workflow',route((req,res,actor)=>res.json(workflow.save(actor,req.params.id,req.body))))
  app.get('/api/fpgl/web/invoices/:id/attachments',route((req,res,actor)=>res.json(attachments.list(actor,req.params.id))))
  app.post('/api/fpgl/web/invoices/:id/attachments',route(async(req,res,actor)=>res.status(201).json(attachments.upload(actor,req.params.id,await readMultipart(req)))))
  app.get('/api/fpgl/web/invoices/:id/attachments/:attachmentId',route((req,res,actor)=>{
    const file=attachments.read(actor,req.params.id,req.params.attachmentId)
    res.setHeader('Content-Type',file.type);res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Content-Disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(file.name));res.send(file.data)
  }))
  return workflow
}
module.exports={registerInvoiceWorkflowRoutes}
