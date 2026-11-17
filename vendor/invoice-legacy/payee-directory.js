const {createHash,randomUUID}=require('node:crypto')
const fail=(message,statusCode=400)=>{throw Object.assign(Error(message),{statusCode})}
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')

function ensurePayeeDirectory(db){
  db.exec('CREATE TABLE IF NOT EXISTS fpgl_payee_directory(tenant_id TEXT NOT NULL,source_uid TEXT NOT NULL,payee_name TEXT NOT NULL,payee_bank TEXT NOT NULL,payee_account TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,source_uid))')
  const columns=new Set(db.prepare('PRAGMA table_info(fpgl_payee_directory)').all().map(row=>row.name))
  for(const [key,type] of [['state',"TEXT NOT NULL DEFAULT 'active'"],['version','INTEGER NOT NULL DEFAULT 1'],['merged_into','TEXT']])if(!columns.has(key))db.exec(`ALTER TABLE fpgl_payee_directory ADD COLUMN ${key} ${type}`)
  db.exec(`CREATE TABLE IF NOT EXISTS fpgl_payee_versions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,source_uid TEXT NOT NULL,version INTEGER NOT NULL,request_id TEXT,request_hash TEXT,operation TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL,before_json TEXT,after_json TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(tenant_id,request_id),UNIQUE(tenant_id,source_uid,version));
    CREATE TABLE IF NOT EXISTS fpgl_payee_conflicts(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,source_uid TEXT NOT NULL,request_id TEXT NOT NULL,request_hash TEXT NOT NULL,current_json TEXT NOT NULL,incoming_json TEXT NOT NULL,actor TEXT NOT NULL,created_at TEXT NOT NULL,resolved_request_id TEXT,UNIQUE(tenant_id,request_id));
    CREATE TRIGGER IF NOT EXISTS fpgl_payee_versions_no_update BEFORE UPDATE ON fpgl_payee_versions BEGIN SELECT RAISE(ABORT,'Account versions are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS fpgl_payee_versions_no_delete BEFORE DELETE ON fpgl_payee_versions BEGIN SELECT RAISE(ABORT,'Account versions are immutable'); END;`)
}

const read=(db,tenant,id)=>db.prepare('SELECT * FROM fpgl_payee_directory WHERE tenant_id=? AND source_uid=?').get(tenant,id)
function recordVersion(db,row,before,request,actor){
  db.prepare('INSERT INTO fpgl_payee_versions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),row.tenant_id,row.source_uid,row.version,request.requestId||null,request.hash||null,request.operation,actor,request.reason||'',before?JSON.stringify(before):null,JSON.stringify(row),new Date().toISOString())
}
function baseline(db,row){
  if(!db.prepare('SELECT 1 FROM fpgl_payee_versions WHERE tenant_id=? AND source_uid=? AND version=?').get(row.tenant_id,row.source_uid,row.version))recordVersion(db,row,null,{operation:'baseline'},'migration')
}
function conflict(db,tenant,row,input,actor){
  const id=randomUUID(),digest=hash(input)
  const alternatives=db.prepare('SELECT * FROM fpgl_payee_directory WHERE tenant_id=? AND payee_account=? AND source_uid!=? AND merged_into IS NULL').all(tenant,row.payee_account,row.source_uid)
  db.prepare('INSERT INTO fpgl_payee_conflicts VALUES(?,?,?,?,?,?,?,?,?,NULL)').run(id,tenant,row.source_uid,input.requestId,digest,JSON.stringify({...row,alternatives}),JSON.stringify(input),actor,new Date().toISOString())
  return {applied:false,conflictId:id,current:row,incoming:input,alternatives}
}

// Entries are merged, never replaced by a device snapshot. Conflicting details remain visible.
function rememberPayee(db,tenantId,values,sourceUid){
  const name=(values.payee_name||'').trim(),bank=(values.payee_bank||'').trim(),account=(values.payee_account||'').trim()
  if(!name||!account)return
  const previous=sourceUid&&read(db,tenantId,sourceUid)
  if(previous&&(previous.state!=='active'||previous.merged_into))return previous.source_uid
  const stopped=db.prepare("SELECT source_uid FROM fpgl_payee_directory WHERE tenant_id=? AND payee_account=? AND state!='active' AND merged_into IS NULL").get(tenantId,account)
  if(stopped)return stopped.source_uid
  const exact=db.prepare('SELECT source_uid FROM fpgl_payee_directory WHERE tenant_id=? AND payee_name=? AND payee_bank=? AND payee_account=?').get(tenantId,name,bank,account)
  if(exact)return exact.source_uid
  const canonical='payee:'+createHash('sha256').update(JSON.stringify([tenantId,name,bank,account])).digest('hex')
  const uid=sourceUid&&!db.prepare('SELECT 1 FROM fpgl_payee_directory WHERE tenant_id=? AND source_uid=?').get(tenantId,sourceUid)?sourceUid:canonical
  db.prepare('INSERT INTO fpgl_payee_directory(tenant_id,source_uid,payee_name,payee_bank,payee_account,updated_at) VALUES(?,?,?,?,?,?)').run(tenantId,uid,name,bank,account,new Date().toISOString())
  recordVersion(db,read(db,tenantId,uid),null,{operation:'create'},'registration')
  return uid
}

function listPayees(db,tenantId){
  const rows=db.prepare('SELECT source_uid,payee_name,payee_bank,payee_account,state,version,merged_into,updated_at FROM fpgl_payee_directory WHERE tenant_id=? ORDER BY payee_name,source_uid').all(tenantId)
  const accounts=new Map(),conflicts=new Set()
  for(const row of rows){
    if(row.state!=='active')continue
    const details=JSON.stringify([row.payee_name,row.payee_bank])
    if(accounts.has(row.payee_account)&&accounts.get(row.payee_account)!==details)conflicts.add(row.payee_account)
    accounts.set(row.payee_account,details)
  }
  const pending=new Set(db.prepare('SELECT source_uid FROM fpgl_payee_conflicts WHERE tenant_id=? AND resolved_request_id IS NULL').all(tenantId).map(row=>row.source_uid))
  return rows.map(row=>({...row,conflict:conflicts.has(row.payee_account)||pending.has(row.source_uid)?1:0}))
}

function managePayee(db,ctx,input){
  if(!['admin','finance'].includes(ctx.role))fail('仅本校管理员或财务可管理收款账户',403)
  if(!input||typeof input.requestId!=='string'||!/^[a-zA-Z0-9:_-]{1,160}$/.test(input.requestId)||typeof input.source_uid!=='string'||!/^[a-zA-Z0-9:_-]{1,160}$/.test(input.source_uid)||!Number.isSafeInteger(input.baseVersion)||input.baseVersion<0||!['create','edit','disable','delete','restore','resolve'].includes(input.operation)||typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>1000)fail('账户操作参数或理由无效')
  const values=input.values
  if(['create','edit','resolve'].includes(input.operation)){
    if(!values||!['payee_name','payee_bank','payee_account'].every(key=>typeof values[key]==='string'&&values[key].length<=4000)||!values.payee_name.trim()||!values.payee_account.trim())fail('请填写收款人及文本账号')
    if(input.operation==='resolve'&&!['active','disabled','deleted'].includes(values.state))fail('请选择处理后的状态')
  }
  return db.transaction(()=>{
    const digest=hash(input),tenant=ctx.tenantId
    const prior=db.prepare('SELECT request_hash,after_json FROM fpgl_payee_versions WHERE tenant_id=? AND request_id=?').get(tenant,input.requestId)
    if(prior){if(prior.request_hash!==digest)fail('请求编号已用于不同账户操作',409);return {applied:true,row:JSON.parse(prior.after_json),repeated:true}}
    const oldConflict=db.prepare('SELECT * FROM fpgl_payee_conflicts WHERE tenant_id=? AND request_id=?').get(tenant,input.requestId)
    if(oldConflict){if(oldConflict.request_hash!==digest)fail('请求编号已用于不同账户操作',409);const {alternatives,...current}=JSON.parse(oldConflict.current_json);return {applied:false,conflictId:oldConflict.id,current,incoming:JSON.parse(oldConflict.incoming_json),alternatives,repeated:true}}
    let current=read(db,tenant,input.source_uid)
    if(!current&&input.baseVersion!==0)fail('本校账户不存在',404)
    if(!current&&['create','edit','disable','delete'].includes(input.operation)){
      if(input.baseVersion!==0)fail('新增账户基础版本必须为0')
      if(!values||!['payee_name','payee_bank','payee_account'].every(key=>typeof values[key]==='string'&&values[key].length<=4000)||!values.payee_name.trim()||!values.payee_account.trim())fail('首次传入账户缺少完整资料')
      const same=db.prepare('SELECT * FROM fpgl_payee_directory WHERE tenant_id=? AND payee_account=? AND merged_into IS NULL').get(tenant,values.payee_account.trim())
      if(same)return conflict(db,tenant,same,input,ctx.actorId)
      db.prepare('INSERT INTO fpgl_payee_directory(tenant_id,source_uid,payee_name,payee_bank,payee_account,updated_at,state) VALUES(?,?,?,?,?,?,?)').run(tenant,input.source_uid,values.payee_name.trim(),values.payee_bank.trim(),values.payee_account.trim(),new Date().toISOString(),input.operation==='disable'?'disabled':input.operation==='delete'?'deleted':'active')
      const row=read(db,tenant,input.source_uid);recordVersion(db,row,null,{...input,hash:digest},ctx.actorId);return {applied:true,row}
    }
    if(!current)fail('本校账户不存在',404)
    baseline(db,current)
    if(current.version!==input.baseVersion||current.merged_into)return conflict(db,tenant,current,input,ctx.actorId)
    if(input.operation!=='resolve'&&db.prepare('SELECT 1 FROM fpgl_payee_conflicts WHERE tenant_id=? AND source_uid=? AND resolved_request_id IS NULL').get(tenant,current.source_uid))return conflict(db,tenant,current,input,ctx.actorId)
    if(input.operation==='create')fail('账户已存在，请刷新',409)
    if(input.operation==='edit'&&current.state!=='active')fail('账户已停用或删除，请先明确恢复',409)
    let resolved
    if(input.operation==='resolve'&&input.conflictId){
      resolved=db.prepare('SELECT * FROM fpgl_payee_conflicts WHERE tenant_id=? AND id=? AND source_uid=? AND resolved_request_id IS NULL').get(tenant,input.conflictId,current.source_uid)
      if(!resolved)return conflict(db,tenant,current,input,ctx.actorId)
    }
    const next={...current,...(['edit','resolve'].includes(input.operation)?{payee_name:values.payee_name.trim(),payee_bank:values.payee_bank.trim(),payee_account:values.payee_account.trim()}:{}),state:input.operation==='disable'?'disabled':input.operation==='delete'?'deleted':input.operation==='restore'?'active':input.operation==='resolve'?values.state:current.state,version:current.version+1,updated_at:new Date().toISOString()}
    const duplicates=db.prepare('SELECT * FROM fpgl_payee_directory WHERE tenant_id=? AND payee_account=? AND source_uid!=? AND merged_into IS NULL').all(tenant,next.payee_account,current.source_uid)
    if(duplicates.length&&input.operation!=='resolve')return conflict(db,tenant,current,input,ctx.actorId)
    const merged=[]
    if(input.operation==='resolve'){
      // Merge is explicit and version checked for every alternative, never an implicit last writer win.
      const expected=input.alternatives
      if(!Array.isArray(expected)||expected.length!==duplicates.length||duplicates.some(row=>!expected.some(item=>item.source_uid===row.source_uid&&item.version===row.version)))return conflict(db,tenant,current,input,ctx.actorId)
      for(const other of duplicates){baseline(db,other);const tombstone={...other,state:'deleted',merged_into:current.source_uid,version:other.version+1,updated_at:next.updated_at};db.prepare("UPDATE fpgl_payee_directory SET state='deleted',merged_into=?,version=?,updated_at=? WHERE tenant_id=? AND source_uid=?").run(current.source_uid,tombstone.version,next.updated_at,tenant,other.source_uid);recordVersion(db,tombstone,other,{operation:'merge',reason:input.reason},ctx.actorId);merged.push(tombstone)}
      db.prepare('UPDATE fpgl_payee_conflicts SET resolved_request_id=? WHERE tenant_id=? AND source_uid=? AND resolved_request_id IS NULL').run(input.requestId,tenant,current.source_uid)
    }
    db.prepare('UPDATE fpgl_payee_directory SET payee_name=?,payee_bank=?,payee_account=?,state=?,version=?,updated_at=? WHERE tenant_id=? AND source_uid=?').run(next.payee_name,next.payee_bank,next.payee_account,next.state,next.version,next.updated_at,tenant,current.source_uid)
    const snapshot=merged.length?{...next,merged}:next
    recordVersion(db,snapshot,current,{...input,hash:digest},ctx.actorId)
    return {applied:true,row:snapshot}
  }).immediate()
}
function payeeHistory(db,ctx,uid){
  if(!['admin','finance'].includes(ctx.role))fail('仅本校管理员或财务可核对账户历史',403)
  if(!read(db,ctx.tenantId,uid))fail('本校账户不存在',404)
  return {versions:db.prepare('SELECT * FROM fpgl_payee_versions WHERE tenant_id=? AND source_uid=? ORDER BY version').all(ctx.tenantId,uid),conflicts:db.prepare('SELECT * FROM fpgl_payee_conflicts WHERE tenant_id=? AND source_uid=? ORDER BY created_at').all(ctx.tenantId,uid)}
}
function assertPayeeEnabled(db,tenant,values){
  if(!values.payee_account)return
  const stopped=db.prepare("SELECT 1 FROM fpgl_payee_directory WHERE tenant_id=? AND payee_account=? AND state!='active' AND merged_into IS NULL").get(tenant,values.payee_account.trim())
  if(stopped)fail('收款账户已停用或删除，请联系本校管理员或财务核对',409)
}
module.exports={ensurePayeeDirectory,rememberPayee,listPayees,managePayee,payeeHistory,assertPayeeEnabled}
