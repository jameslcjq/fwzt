const fs=require('node:fs'),path=require('node:path'),{randomUUID,createHash}=require('node:crypto')
const fail=(message,statusCode=400)=>{throw Object.assign(Error(message),{statusCode})}
function createInvoiceAttachments(db,workflow,{attachmentDir}){
 const root=path.resolve(attachmentDir)
 const safePath=key=>{const target=path.resolve(root,key);if(!target.startsWith(root+path.sep))fail('附件路径无效');return target}
 const list=(ctx,id)=>{workflow.view(ctx,id);return db.prepare('SELECT id,file_name,mime_type,file_size,sha256,created_at FROM fpgl_invoice_attachments WHERE tenant_id=? AND capture_id=? ORDER BY created_at,id').all(ctx.tenantId,id)}
 function upload(ctx,id,{fields,files}){
  const baseVersion=Number(fields.baseVersion),requestId=fields.requestId
  if(!Number.isSafeInteger(baseVersion)||baseVersion<1||typeof requestId!=='string'||!/^[a-zA-Z0-9:_-]{1,120}$/.test(requestId))fail('附件版本或请求编号无效')
  if(files.length!==1)fail('每次请选择一个附件')
  const file=files[0],bytes=file.data
  if(!bytes?.length||bytes.length>5*1024*1024)fail('单个附件须大于0且不超过5MB',413)
  const type=bytes.subarray(0,5).toString()==='%PDF-'?'application/pdf':bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))?'image/png':bytes[0]===255&&bytes[1]===216&&bytes[2]===255?'image/jpeg':null
  if(!type||type!==file.mimeType)fail('仅允许内容与类型一致的PDF、PNG或JPEG附件')
  const name=path.basename(String(file.fileName||'附件')).replace(/[\x00-\x1f\x7f]/g,'').slice(0,180)||'附件'
  const sha=createHash('sha256').update(bytes).digest('hex')
  const hash=createHash('sha256').update(JSON.stringify([baseVersion,name,sha,ctx.actorId])).digest('hex')
  let written
  try{return db.transaction(()=>{
   const current=workflow.view(ctx,id)
   const receipt=db.prepare('SELECT request_hash,snapshot_json FROM fpgl_invoice_versions WHERE tenant_id=? AND capture_id=? AND request_id=?').get(ctx.tenantId,id,requestId)
   if(receipt){if(receipt.request_hash!==hash)fail('请求编号已用于不同附件',409);return {repeated:true,...JSON.parse(receipt.snapshot_json).attachmentResult}}
   if(current.stage==='finalized'||(ctx.role==='registrar'&&current.stage!=='submitted'))fail('发票已锁定，不能追加登记附件',409)
   if(ctx.role==='registrar'&&current.registration.created_by!==ctx.actorId)fail('无权修改其他登记人的附件',403)
   if(current.version!==baseVersion)fail('发票已变化，请刷新后上传',409)
   const prior=db.prepare('SELECT id FROM fpgl_invoice_attachments WHERE tenant_id=? AND capture_id=? AND sha256=?').get(ctx.tenantId,id,sha)
   if(prior)return {duplicate:true,attachmentId:prior.id,version:current.version}
   if(list(ctx,id).length>=20)fail('每张发票最多20个附件')
   const now=new Date().toISOString(),attachmentId='att_'+randomUUID().replaceAll('-',''),ext=type==='application/pdf'?'.pdf':type==='image/png'?'.png':'.jpg'
   const key=path.join('web',attachmentId+ext),target=safePath(key)
   fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,bytes,{flag:'wx'});written=target
   const record=db.prepare('INSERT INTO fpgl_invoice_versions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
   if(!db.prepare('SELECT 1 FROM fpgl_invoice_versions WHERE tenant_id=? AND capture_id=? AND version=?').get(ctx.tenantId,id,current.version))record.run(randomUUID(),ctx.tenantId,id,current.version,null,null,'baseline',ctx.actorId,null,null,JSON.stringify({...current,attachments:list(ctx,id)}),now)
   db.prepare('INSERT INTO fpgl_invoice_attachments(id,tenant_id,capture_id,storage_key,file_name,mime_type,file_size,sha256,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(attachmentId,ctx.tenantId,id,key,name,type,bytes.length,sha,now)
   db.prepare('UPDATE fpgl_invoice_captures SET version=version+1,updated_at=? WHERE id=? AND tenant_id=?').run(now,id,ctx.tenantId)
   if(ctx.role!=='registrar')db.prepare("INSERT INTO fpgl_invoice_workflow VALUES(?,?,'finance_processing',NULL,?,?) ON CONFLICT(capture_id) DO UPDATE SET stage=excluded.stage,updated_by=excluded.updated_by,updated_at=excluded.updated_at").run(id,ctx.tenantId,ctx.actorId,now)
   const next=workflow.view(ctx,id),result={attachmentId,version:next.version}
   record.run(randomUUID(),ctx.tenantId,id,next.version,requestId,hash,'attachment-add',ctx.actorId,null,null,JSON.stringify({...next,attachments:list(ctx,id),attachmentResult:result}),now)
   return result
  }).immediate()}catch(error){if(written){try{fs.unlinkSync(written)}catch(cleanup){throw new AggregateError([error,cleanup],'附件保存失败且临时文件清理失败')}}throw error}
 }
 function read(ctx,id,attachmentId){
  workflow.view(ctx,id)
  const row=db.prepare('SELECT * FROM fpgl_invoice_attachments WHERE id=? AND capture_id=? AND tenant_id=?').get(attachmentId,id,ctx.tenantId)
  if(!row)fail('附件不存在',404)
  const file=safePath(row.storage_key),stat=fs.statSync(file)
  if(stat.size!==row.file_size||stat.size>10*1024*1024)fail('附件大小校验失败',409)
  const data=fs.readFileSync(file)
  if(createHash('sha256').update(data).digest('hex')!==row.sha256)fail('附件完整性校验失败',409)
  return {data,name:row.file_name,type:row.mime_type}
 }
 return {list,upload,read}
}
module.exports={createInvoiceAttachments}
