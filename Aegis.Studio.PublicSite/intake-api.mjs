import { WhatsAppExchange } from './whatsapp-exchange.mjs';
import { GalleryCommerceExchange } from './gallery-commerce-exchange.mjs';
import { SandboxCheckoutExchange } from './sandbox-checkout-exchange.mjs';
import { GalleryDeliveryGrants } from './gallery-delivery-grants.mjs';
import { QuotationExchange } from './quotation-exchange.mjs';
import { assetIdPattern, bookingCatalogView } from './booking-promotion.mjs';
import { BookingPromotionAssets } from './booking-promotion-assets.mjs';
import { randomUUID, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { readRosterFile } from './roster-file.mjs';
import { IntakeStore, validateRoster, fail, galleryIsAvailable } from './intake-store.mjs';
import { WorkDayExchangeStore } from './workday-exchange-store.mjs';
import { createPreview } from './gallery-watermark.mjs';
import { GalleryObjectStorage } from './gallery-object-storage.mjs';
import { join } from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
const run = promisify(execFile);
const equal=(a,b)=>{const x=Buffer.from(a||''),y=Buffer.from(b||'');return x.length===y.length&&timingSafeEqual(x,y);};
export function createIntakeApi(env,readBody,json) {
  const accessPolicy=String(env.PUBLIC_GALLERY_ACCESS_DAYS ?? '').trim();
  const accessDays=Number(accessPolicy);
  if(accessPolicy && (!/^[0-9]+$/.test(accessPolicy) || accessDays<1 || accessDays>3650))
    throw Error('PUBLIC_GALLERY_ACCESS_DAYS must be a whole number from 1 to 3650.');
  const store=new IntakeStore(env.INTAKE_DB_PATH || './data/intake.sqlite');
  const quotations = new QuotationExchange(store);
  const deliveryGrants = new GalleryDeliveryGrants(store);
  const commerceExchange = new GalleryCommerceExchange(store, env.STUDIO_GALLERY_COMMERCE_ENABLED === "true" && env.NODE_ENV !== "production");
  const sandboxCheckout = new SandboxCheckoutExchange(store, env.STUDIO_MOCK_GALLERY_PUBLICATION?.toLowerCase());
  const whatsapp = new WhatsAppExchange(store, env);
  const mediaStorage=new GalleryObjectStorage(env,store);
  store.db.exec(`CREATE TABLE IF NOT EXISTS gallery_staff_grants(
    hash TEXT PRIMARY KEY, gallery_id TEXT NOT NULL, client_id TEXT NOT NULL,
    staged INTEGER NOT NULL, expires INTEGER NOT NULL
  )`);
  const galleryRow=store.db.prepare('SELECT client_id,payload FROM galleries WHERE id=?');
  const previewCount=store.db.prepare('SELECT count(*) AS count FROM gallery_previews WHERE gallery_id=?');
  function staffGallery(id,client,staged){
    const row=galleryRow.get(id);
    if(row?.client_id!==client)return null;
    const gallery=JSON.parse(row.payload);
    if(gallery.previewOnly&&env.PUBLIC_STUDIO_DEMO_PREVIEW_ENABLED!=='true')return null;
    if(staged)return !gallery.published && !gallery.revoked ? gallery : null;
    return galleryIsAvailable(gallery)?gallery:null;
  }
  const grantHash=token=>createHash('sha256').update(token).digest('hex');
  function exchangeStaffGrant(id,token){
    if(!/^[0-9a-f]{64}$/.test(token||''))return null;
    return store.transaction(()=>{
      const grant=store.db.prepare('DELETE FROM gallery_staff_grants WHERE hash=? AND gallery_id=? RETURNING *').get(grantHash(token),id);
      if(!grant || grant.expires<=Date.now() || !staffGallery(id,grant.client_id,grant.staged))return null;
      const session=randomBytes(32).toString('hex');
      store.db.prepare('INSERT INTO gallery_staff_grants VALUES(?,?,?,?,?)')
        .run(grantHash('session:'+session),id,grant.client_id,grant.staged,Date.now()+300_000);
      return session;
    });
  }
  function readStaffGallery(id,session){
    if(!/^[0-9a-f]{64}$/.test(session||''))return null;
    const grant=store.db.prepare('SELECT * FROM gallery_staff_grants WHERE hash=? AND gallery_id=? AND expires>?')
      .get(grantHash('session:'+session),id,Date.now());
    return grant ? staffGallery(id,grant.client_id,grant.staged) : null;
  }
  const bookingMedia=new BookingPromotionAssets(env,store,mediaStorage);
  const bookingAssetRoute=new RegExp(`^/api/v1/(admin/)?booking/assets/(${assetIdPattern})/(${assetIdPattern})/(main|thumbnail)$`);
  const pruneBookingMedia=()=>bookingMedia.prune().catch(error=>console.error('Booking advertising retention failed',error.name));
  const bookingRetentionTimer=setInterval(pruneBookingMedia,60*60*1000);
  bookingRetentionTimer.unref();
  // Retain a tombstone even after the temporary media bytes have been removed.
  store.db.exec("CREATE TABLE IF NOT EXISTS gallery_media_retention(gallery_id TEXT NOT NULL,photo_id TEXT NOT NULL,uploaded_at_utc TEXT NOT NULL,deleted_at_utc TEXT,delete_reason TEXT,PRIMARY KEY(gallery_id,photo_id))");
  const transferCleanupEnabled=env.GALLERY_TEMPORARY_TRANSFER_CLEANUP_ENABLED==='true';
  let cleanupRunning=false,stopped=false;
  async function deleteTransferredImage(galleryId,photoId,reason){
    const record=store.db.prepare('SELECT deleted_at_utc FROM gallery_media_retention WHERE gallery_id=? AND photo_id=?').get(galleryId,photoId);
    if(!record||record.deleted_at_utc)return false;
    // Delete remote objects first. A failed S3 deletion leaves metadata available for retry.
    for(const representation of ['original','preview'])await mediaStorage.delete(galleryId,photoId,representation);
    store.transaction(()=>{
      store.db.prepare('DELETE FROM gallery_media_objects WHERE gallery_id=? AND photo_id=?').run(galleryId,photoId);
      store.db.prepare('DELETE FROM gallery_previews WHERE gallery_id=? AND id=?').run(galleryId,photoId);
      store.db.prepare('DELETE FROM media WHERE gallery_id=? AND id=?').run(galleryId,photoId);
      store.db.prepare('UPDATE gallery_media_retention SET deleted_at_utc=?,delete_reason=? WHERE gallery_id=? AND photo_id=? AND deleted_at_utc IS NULL')
        .run(new Date().toISOString(),reason,galleryId,photoId);
    });
    return true;
  }
  async function purgeExpiredGalleryMedia(){
    if(stopped||cleanupRunning)return;
    cleanupRunning=true;
    try{
      const cutoff=new Date(Date.now()-7*24*60*60*1000).toISOString();
      const rows=store.db.prepare('SELECT gallery_id,photo_id FROM gallery_media_retention WHERE deleted_at_utc IS NULL AND uploaded_at_utc<=? LIMIT 100').all(cutoff);
      for(const row of rows){
        if(stopped)break;
        try{await deleteTransferredImage(row.gallery_id,row.photo_id,'Expired7Days');}
        catch(error){console.error('Gallery retention cleanup failed',row.gallery_id,row.photo_id,error);}
      }
    }finally{cleanupRunning=false;}
  }
  const logRetentionError=error=>console.error('Gallery retention cleanup failed',error.name);
  const runRetentionCleanup=()=>{purgeExpiredGalleryMedia().catch(logRetentionError);};
  const retentionTimer=transferCleanupEnabled?setInterval(runRetentionCleanup,60*60*1000):null;
  retentionTimer?.unref();
  if(transferCleanupEnabled)queueMicrotask(runRetentionCleanup);
  const workdayStore=new WorkDayExchangeStore(env.WORKDAY_EXCHANGE_DB_PATH||env.INTAKE_DB_PATH||'./data/intake.sqlite');
  function workdayToken(req){
    const header=String(req.headers['x-aegis-workday-token']||'');
    if(header)return header;
    const cookie=String(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('aegis_workday_session='));
    return cookie?cookie.slice('aegis_workday_session='.length):'';
  }
  function requireWorkday(req){const identity=workdayStore.authenticate(workdayToken(req));if(!identity)fail(401,'workday_unauthorized','Sign in to WorkDay again.');return identity;}
  function requireAssignment(user,assignmentId){
    const snapshot=workdayStore.snapshot(user.user_name);
    const allowed=[...(snapshot?.today||snapshot?.Today||[]),...(snapshot?.upcoming||snapshot?.Upcoming||[])]
      .some(x=>String(x.id||x.Id||'').toLowerCase()===assignmentId.toLowerCase());
    if(!allowed)fail(403,'assignment_forbidden','This assignment is not in your current WorkDay schedule.');
  }
  let activeWorkdayPreviews=0;
  const workdayPreviewWaiters=[];
  async function withWorkdayPreview(operation){
    if(activeWorkdayPreviews>=2){
      if(workdayPreviewWaiters.length>=20)fail(503,'preview_busy','Preview processing is busy. Try again shortly.');
      await new Promise(resolve=>workdayPreviewWaiters.push(resolve));
    }else activeWorkdayPreviews++;
    try{return await operation();}
    finally{const next=workdayPreviewWaiters.shift();if(next)next();else activeWorkdayPreviews--;}
  }

  let credentials;try{credentials=JSON.parse(env.PUBLIC_API_KEYS_JSON || '[]');}catch{throw Error('Invalid PUBLIC_API_KEYS_JSON');}
  if(!Array.isArray(credentials)||credentials.some(c=>!c.id||typeof c.id!=='string'||typeof c.secret!=='string'||c.secret.length<32||!Array.isArray(c.scopes))||new Set(credentials.map(c=>c.id)).size!==credentials.length)throw Error('Configure unique integration credential IDs, secrets of at least 32 characters, and scopes.');
  const rates=new Map();
  function authenticate(req,scope){
    const token=(req.headers.authorization||'').replace(/^Bearer /,'');
    const managed=store.authenticateApiCredential(token,scope);if(managed)return managed;
    const c=credentials.find(x=>x.secret?.length>=32&&equal(token,x.secret));
    if(!c)fail(401,'unauthorized','A valid integration credential is required.');
    if(!Array.isArray(c.scopes)||!c.scopes.includes(scope))fail(403,'wrong_scope','Credential lacks the required scope.');
    const minute=Math.floor(Date.now()/60000),key=`${c.id}:${minute}`,n=(rates.get(key)||0)+1;rates.set(key,n);
    if(rates.size>2000)for(const k of rates.keys())if(!k.endsWith(`:${minute}`))rates.delete(k);
    if(n>120)fail(429,'rate_limited','Retry after the current minute.');return c.id;
  }
  function authenticateProvisioning(req){
    const expected=env.PUBLIC_API_PROVISIONING_TOKEN||'',supplied=String(req.headers['x-site-provisioning-token']||'');
    if(expected.length<32||!equal(supplied,expected))fail(401,'provisioning_unauthorized','Valid server-side provisioning credentials are required.');
  }
  async function input(req,limit){try{const p=JSON.parse((await readBody(req,limit)).toString('utf8'));if(!p||typeof p!=='object'||Array.isArray(p))fail(400,'invalid_json','A JSON object is required.');return p;}catch(e){if(e.status)throw e;fail(400,'invalid_json','Supply valid JSON.');}}
  async function sameOrigin(req,url){const origin=req.headers.origin;try{if(!origin||new URL(origin).host!==req.headers.host)throw Error();}catch{fail(403,'origin_rejected','Same-origin browser request required.');}
    const cookies=(req.headers.cookie||'').split(';').map(x=>x.trim());
    if(!req.headers['x-csrf-token']||!equal(cookies.find(x=>x.startsWith('intake_csrf='))?.slice(12),req.headers['x-csrf-token']))fail(403,'csrf_rejected','Reload the form before submitting.');
  }
  async function scan(bytes,name){
    // File bytes are never rendered, decoded or processed before type checks and scanning.
    const jpg=bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
    const png=bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    const pdf=bytes.subarray(0,5).toString()==='%PDF-';
    const ext=name.split('.').pop()?.toLowerCase();
    if(!(jpg&&['jpg','jpeg'].includes(ext)||png&&ext==='png'||pdf&&ext==='pdf'))return {state:'Rejected',type:'application/octet-stream'};
    const type=jpg?'image/jpeg':png?'image/png':'application/pdf';
    if(!env.MALWARE_SCANNER_PATH)return {state:'Quarantined',type};
    const dir=await mkdtemp(join(tmpdir(),'studio-scan-'));
    try{const path=join(dir,'upload');await writeFile(path,bytes,{mode:0o600});await run(env.MALWARE_SCANNER_PATH,['--no-summary',path],{timeout:30000,maxBuffer:4096});return {state:'Clean',type};}
    catch{return {state:'Quarantined',type};}finally{await rm(dir,{recursive:true,force:true});}
  }
  return {store,workdayStore,mediaStorage,quotations,deliveryGrants,sandboxCheckout,commerceExchange,exchangeStaffGrant,readStaffGallery,stopTimers(){whatsapp.stop();stopped=true;clearInterval(bookingRetentionTimer);clearInterval(retentionTimer);},async handle(req,res,url){
    const route=url.pathname, method=req.method;
    if (route === '/api/webhooks/whatsapp') {
      await whatsapp.webhook(req,res,url,readBody);
      return true;
    }
    if (route === '/api/v1/whatsapp/events' && method === 'GET') {
      authenticate(req,'whatsapp:events:pull');
      json(res,200,whatsapp.pending(url.searchParams.get('cursor')));
      return true;
    }
    const whatsappMedia = route.match(/^\/api\/v1\/whatsapp\/media\/([0-9a-f-]{36})(?:\/(ack))?$/);
    if (whatsappMedia && ((method==='GET'&&!whatsappMedia[2]) || (method==='POST'&&whatsappMedia[2]))) {
      authenticate(req,method==='GET'?'whatsapp:media:pull':'whatsapp:events:ack');
      whatsapp.requireEnabled();
      if (method==='GET') whatsapp.media.get(whatsappMedia[1],whatsapp.installation,res);
      else json(res,200,whatsapp.media.acknowledge(whatsappMedia[1],whatsapp.installation));
      return true;
    }
    if (route === '/api/v1/whatsapp/status' && method === 'GET') {
      authenticate(req,'whatsapp:events:pull');
      json(res,200,whatsapp.status());
      return true;
    }
    if (route === '/api/v1/whatsapp/review' && method === 'GET') {
      authenticate(req,'whatsapp:events:pull');
      json(res,200,whatsapp.review());
      return true;
    }
    const whatsappRetry = route.match(/^\/api\/v1\/whatsapp\/events\/([0-9a-f-]{36})\/retry$/);
    if (whatsappRetry && method === 'POST') {
      authenticate(req,'whatsapp:events:ack');
      json(res,200,whatsapp.retry(whatsappRetry[1]));
      return true;
    }
    const whatsappAck = route.match(/^\/api\/v1\/whatsapp\/events\/([0-9a-f-]{36})\/ack$/);
    if (whatsappAck && method === 'POST') {
      authenticate(req,'whatsapp:events:ack');
      const { disposition, attempt } = await input(req,1024);
      json(res,200,whatsapp.acknowledge(whatsappAck[1], disposition, attempt));
      return true;
    }

    if (route === '/api/v1/sandbox-commerce/events' && method === 'GET') {
      authenticate(req, 'sandbox:commerce:pull');
      json(res, 200, commerceExchange.pending());
      return true;
    }
    const commerceAck = route.match(/^\/api\/v1\/sandbox-commerce\/events\/([0-9a-f-]{36})\/ack$/);
    if (commerceAck && method === 'POST') {
      authenticate(req, 'sandbox:commerce:ack');
      json(res, 200, commerceExchange.acknowledge(commerceAck[1], await input(req, 256 * 1024)));
      return true;
    }
    if (route === '/api/v1/sandbox-checkout/events' && method === 'GET') {
      authenticate(req, 'sandbox:checkout:pull');
      json(res, 200, sandboxCheckout.pending());
      return true;
    }
    const sandboxAck = route.match(/^\/api\/v1\/sandbox-checkout\/events\/([0-9a-f-]{36})\/ack$/);
    if (sandboxAck && method === 'POST') {
      authenticate(req, 'sandbox:checkout:ack');
      json(res, 200, sandboxCheckout.acknowledge(sandboxAck[1], await input(req, 256 * 1024)));
      return true;
    }
    const deliveryGrant = route.match(/^\/api\/v1\/galleries\/([0-9a-f-]{36})\/delivery-grant$/i);
    if (deliveryGrant && method === 'PUT') {
      authenticate(req, 'gallery:delivery:publish');
      json(res, 200, deliveryGrants.publish(deliveryGrant[1], await input(req, 225_000)));
      return true;
    }
    const quotationPublication = route.match(/^\/api\/v1\/quotation-publications\/([0-9a-f-]{36})$/);
    if (quotationPublication && method === 'PUT') {
      authenticate(req, 'quotations:publish');
      json(res, 200, quotations.publish(quotationPublication[1], await input(req, 3 * 1024 * 1024)));
      return true;
    }
    if (route === '/api/v1/quotation-decisions' && method === 'GET') {
      authenticate(req, 'quotations:decisions:pull');
      json(res, 200, quotations.pending());
      return true;
    }
    const quotationAck = route.match(/^\/api\/v1\/quotation-decisions\/([0-9a-f-]{36})\/ack$/);
    if (quotationAck && method === 'POST') {
      authenticate(req, 'quotations:decisions:ack');
      json(res, 200, quotations.acknowledge(quotationAck[1], await input(req, 256 * 1024)));
      return true;
    }
    if(route==='/api/v1/auth/login'&&method==='POST'){
      const p=await input(req,8192);
      const minute=Math.floor(Date.now()/60000),identity=String(p.userName||'').trim().toLowerCase().slice(0,200);
      const key=`workday-login:${req.socket?.remoteAddress||'unknown'}:${identity}:${minute}`;
      const attempts=(rates.get(key)||0)+1;rates.set(key,attempts);
      if(rates.size>2000)for(const candidate of rates.keys())if(!candidate.endsWith(`:${minute}`))rates.delete(candidate);
      if(attempts>10)fail(429,'rate_limited','Too many sign-in attempts. Retry after the current minute.');
      const result=workdayStore.login(p.userName,p.password,p.deviceId||'');
      json(res,200,{userName:result.userName,displayName:result.displayName,expiresAt:result.expiresAt},{'Set-Cookie':`aegis_workday_session=${result.token}; Path=/api/v1/; HttpOnly; SameSite=Lax; Max-Age=28800${env.NODE_ENV==='production'?'; Secure':''}`,'Cache-Control':'no-store'});return true;
    }
    if(route==='/api/v1/auth/logout'&&method==='POST'){
      workdayStore.revoke(workdayToken(req));json(res,200,{signedOut:true},{'Set-Cookie':'aegis_workday_session=; Path=/api/v1/; HttpOnly; SameSite=Lax; Max-Age=0'});return true;
    }
    if(route==='/api/v1/auth/me'&&method==='GET'){
      const user=requireWorkday(req);json(res,200,{userName:user.user_name,displayName:user.display_name});return true;
    }
    if(route==='/api/v1/workday/enroll'&&method==='POST'){
      const p=await input(req,8192),user=workdayStore.enroll(p.enrollmentToken,p.password);
      json(res,200,user,{'Cache-Control':'no-store'});return true;
    }
    if(route==='/api/v1/admin/workday/users'&&method==='POST'){
      authenticate(req,'workday:sync');const result=workdayStore.provisionAccount(await input(req,16384));
      json(res,201,result,{'Cache-Control':'no-store'});return true;
    }
    if(route==='/api/v1/admin/workday/snapshots'&&method==='PUT'){
      authenticate(req,'workday:sync');const p=await input(req,5_000_000);
      json(res,200,workdayStore.publishSnapshot(p.userName,p.revision,p.snapshot));return true;
    }
    if(route==='/api/v1/admin/workday/updates'&&method==='GET'){
      authenticate(req,'workday:sync');const after=Math.max(0,Number(url.searchParams.get('after')||0)),limit=Math.max(1,Math.min(500,Number(url.searchParams.get('limit')||100)));
      json(res,200,{items:workdayStore.pendingUpdates(after,limit,String(url.searchParams.get('kind')||''))});return true;
    }
    const workdayResult=route.match(/^\/api\/v1\/admin\/workday\/updates\/([0-9a-f-]{36})\/result$/i);
    if(workdayResult&&method==='POST'){
      authenticate(req,'workday:sync');json(res,200,workdayStore.completeUpdate(workdayResult[1],await input(req,65536)));return true;
    }
    if(route==='/api/v1/workday/device-session'&&method==='POST'){
      const user=requireWorkday(req),p=await input(req,8192);
      if(typeof p.deviceId!=='string'||!p.deviceId.trim())fail(400,'invalid_device','Device ID is required.');
      const result=workdayStore.issueDeviceSession(user.user_name,p.deviceId);
      json(res,200,{sessionId:randomUUID(),token:result.token,expiresAtUtc:result.expiresAtUtc},{'Cache-Control':'no-store'});return true;
    }
    if(route==='/api/v1/workday/device-session/revoke'&&method==='POST'){
      const user=requireWorkday(req),p=await input(req,8192);
      workdayStore.revokeDevice(user.user_name,p.deviceId);res.writeHead(204).end();return true;
    }
    if(route==='/api/v1/workday/bootstrap'&&method==='GET'){
      const user=requireWorkday(req),snapshot=workdayStore.snapshot(user.user_name);
      if(!snapshot)fail(503,'workday_snapshot_pending','Studio has not published this WorkDay account yet.');
      json(res,200,snapshot,{'Cache-Control':'private, no-store'});return true;
    }
    if(route==='/api/v1/workday/operations'&&method==='POST'){
      const user=requireWorkday(req),p=await input(req,65536);
      if(String(p.kind).trim().toLowerCase()==='confirmshootcomplete'||Number(p.kind)===12)fail(400,'use_shoot_confirmation','Use the assignment shoot confirmation action.');
      const result=workdayStore.enqueue(user.user_name,p.operationId,'Operation',p);
      json(res,202,result,{'Cache-Control':'no-store'});return true;
    }
    const workdayStatus=route.match(/^\/api\/v1\/workday\/operations\/([0-9a-f-]{36})$/i);
    if(workdayStatus&&method==='GET'){
      const user=requireWorkday(req),result=workdayStore.updateStatus(user.user_name,workdayStatus[1]);
      if(!result)fail(404,'not_found','WorkDay operation not found.');
      json(res,200,result,{'Cache-Control':'no-store'});return true;
    }
    if(route==='/api/v1/workday/client-observation'&&method==='POST'){
      const user=requireWorkday(req),p=await input(req,16384);
      if(typeof p.deviceId!=='string'||!p.deviceId||p.deviceId.length>200)fail(400,'invalid_observation','Device ID is required.');
      workdayStore.observe(user.user_name,p.deviceId,p);json(res,202,{accepted:true});return true;
    }
    if(route==='/api/v1/workday/availability'&&method==='GET'){
      const user=requireWorkday(req),snapshot=workdayStore.snapshot(user.user_name);
      if(!snapshot)fail(503,'workday_snapshot_pending','Studio has not published availability yet.');
      json(res,200,snapshot.availability||[],{'Cache-Control':'private, no-store'});return true;
    }
    if(route==='/api/v1/workday/time-summary'&&method==='GET'){
      const user=requireWorkday(req),snapshot=workdayStore.snapshot(user.user_name);
      if(!snapshot)fail(503,'workday_snapshot_pending','Studio has not published time summaries yet.');
      json(res,200,snapshot.timeSummary||null,{'Cache-Control':'private, no-store'});return true;
    }
    if(route==='/api/v1/notifications'&&method==='GET'){
      const user=requireWorkday(req),snapshot=workdayStore.snapshot(user.user_name);
      json(res,200,snapshot?.notifications||[],{'Cache-Control':'private, no-store'});return true;
    }
    if(route==='/api/v1/messages/threads'&&method==='GET'){
      const user=requireWorkday(req),snapshot=workdayStore.snapshot(user.user_name);
      json(res,200,snapshot?.threads||[],{'Cache-Control':'private, no-store'});return true;
    }

    if(route==='/api/v1/workday/availability'&&method==='POST'){
      const user=requireWorkday(req),p=await input(req,16384),operationId=p.operationId||randomUUID();
      const result=workdayStore.enqueue(user.user_name,operationId,'AvailabilityUpsert',{...p,operationId});
      json(res,202,{id:operationId,userName:user.user_name,startsAtUtc:p.startsAtUtc,endsAtUtc:p.endsAtUtc,availabilityType:p.availabilityType,note:p.note,createdAtUtc:new Date().toISOString(),syncState:result.state});return true;
    }
    if(route==='/api/v1/workday/time-summary'&&method==='GET'){
      const user=requireWorkday(req),snapshot=workdayStore.snapshot(user.user_name);
      json(res,200,snapshot?.timeSummary||null,{'Cache-Control':'private, no-store'});return true;
    }
    const shootComplete=route.match(/^\/api\/v1\/workday\/assignments\/([0-9a-f-]{36})\/shoot-completion$/i);
    if(shootComplete&&['GET','POST'].includes(method)){
      const user=requireWorkday(req),id=shootComplete[1];requireAssignment(user,id);
      if(method==='POST'){
        const p=await input(req,8192);
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.operationId||'')||!Number.isSafeInteger(p.expectedVersion)||p.expectedVersion<0)
          fail(400,'invalid_confirmation','A confirmation ID and assignment version are required.');
        json(res,202,workdayStore.confirmShoot(user.user_name,id,p),{'Cache-Control':'private, no-store'});
      }else{
        const {total,ready}=workdayStore.shootUploadSummary(user.user_name,id);
        json(res,200,{total,ready,completion:workdayStore.shootCompletion(user.user_name,id)},{'Cache-Control':'private, no-store'});
      }
      return true;
    }
    const assignmentPhotos=route.match(/^\/api\/v1\/workday\/assignments\/([0-9a-f-]{36})\/uploads(?:\/([0-9a-f-]{36})\/thumbnail)?$/i);
    if(assignmentPhotos&&method==='GET'){
      const user=requireWorkday(req),assignmentId=assignmentPhotos[1];
      requireAssignment(user,assignmentId);
      if(assignmentPhotos[2]){
        const thumbnail=await withWorkdayPreview(async()=>{
          const photo=workdayStore.assignmentUpload(user.user_name,assignmentId,assignmentPhotos[2]);
          if(!photo)fail(404,'not_found','Uploaded photograph not found.');
          try{
            const sharp=(await import('sharp')).default;
            return await sharp(Buffer.from(photo.contentBase64,'base64'),{limitInputPixels:90_000_000})
              .rotate().resize({width:360,height:270,fit:'inside',withoutEnlargement:true}).jpeg({quality:70}).toBuffer();
          }catch{fail(422,'preview_unavailable','A preview could not be generated for this photograph.');}
        });
        res.writeHead(200,{'Content-Type':'image/jpeg','Content-Length':thumbnail.length,
          'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}).end(thumbnail);return true;
      }
      const cursor=url.searchParams.get('before');
      if(cursor!==null&&(!/^\d+$/.test(cursor)||!Number.isSafeInteger(Number(cursor))||Number(cursor)<1))
        fail(400,'invalid_cursor','Invalid photograph page.');
      const page=workdayStore.assignmentUploads(user.user_name,assignmentId,cursor===null?Number.MAX_SAFE_INTEGER:Number(cursor));
      json(res,200,{...page,items:page.items.map(item=>({...item,
        thumbnailUrl:'/api/v1/workday/assignments/'+assignmentId+'/uploads/'+item.uploadId+'/thumbnail'}))},
        {'Cache-Control':'private, no-store'});return true;
    }
    const assignmentUpload=route.match(/^\/api\/v1\/workday\/assignments\/([0-9a-f-]{36})\/uploads$/i);
    if(assignmentUpload&&method==='POST'){
      const user=requireWorkday(req);
      // Studio also independently verifies AddAttachments when consuming this queue.
      requireAssignment(user,assignmentUpload[1]);
      if(!String(req.headers['content-type']||'').toLowerCase().startsWith('multipart/form-data;'))
        fail(415,'invalid_media_type','Use multipart/form-data for photograph uploads.');
      const bytes=await readBody(req,26_000_000);
      const multipart=new Request('http://localhost/upload',{method:'POST',
        headers:{'Content-Type':req.headers['content-type']},body:bytes});
      const form=await multipart.formData(),file=form.get('file'),uploadId=String(form.get('uploadId')||'');
      if(!file||typeof file==='string'||!/^[0-9a-f-]{36}$/i.test(uploadId))
        fail(400,'invalid_upload','A stable UUID upload ID and file are required.');
      const name=String(file.name||'');
      if(!name||name.length>160||name==='.'||name==='..'||name.includes('/')||name.includes('\\')||
        /[\x00-\x1f]/.test(name))
        fail(400,'invalid_upload_name','Choose a valid photograph filename.');
      const content=Buffer.from(await file.arrayBuffer());
      const jpeg=content.length>=4&&content[0]===255&&content[1]===216&&content[2]===255;
      const png=content.length>=8&&content.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
      const webp=content.length>=12&&content.toString('ascii',0,4)==='RIFF'&&content.toString('ascii',8,12)==='WEBP';
      const type=jpeg?'image/jpeg':png?'image/png':webp?'image/webp':null;
      if(!type||content.length>25_000_000||
        (type==='image/jpeg'&&!/\.jpe?g$/i.test(name))||
        (type==='image/png'&&!/\.png$/i.test(name))||
        (type==='image/webp'&&!/\.webp$/i.test(name)))
        fail(415,'invalid_photograph','Upload JPEG, PNG or WebP photographs no larger than 25 MB.');
      const result=workdayStore.enqueue(user.user_name,uploadId,'AssignmentUpload',
        {assignmentId:assignmentUpload[1],uploadId,fileName:name,contentType:type,contentBase64:content.toString('base64')});
      json(res,202,{uploadId,attachmentId:uploadId,assignmentId:assignmentUpload[1],
        fileName:name,sizeBytes:content.length,storageStatus:result.state,
        acknowledgedAtUtc:new Date().toISOString()},{'Cache-Control':'no-store'});return true;
    }
    const galleryStatus=route.match(/^\/api\/v1\/workday\/assignments\/([0-9a-f-]{36})\/gallery-status$/i);
    if(galleryStatus&&method==='GET'){
      const user=requireWorkday(req),snapshot=workdayStore.snapshot(user.user_name);
      json(res,200,snapshot?.galleryStatus?.[galleryStatus[1]]||{exists:false,isPublished:false,visibleItems:0},{'Cache-Control':'private, no-store'});return true;
    }
    if(route==='/api/v1/notifications'&&method==='GET'){
      const user=requireWorkday(req),snapshot=workdayStore.snapshot(user.user_name);
      json(res,200,snapshot?.notifications||[],{'Cache-Control':'private, no-store'});return true;
    }
    const threadCollection=route.match(/^\/api\/v1\/messages\/threads(?:\/([0-9a-f-]{36}))?$/i);
    if(threadCollection&&threadCollection[1]&&method==='GET'){
      const user=requireWorkday(req),snapshot=workdayStore.snapshot(user.user_name),threadId=threadCollection[1];
      json(res,200,(snapshot?.messages||[]).filter(x=>String(x.threadId).toLowerCase()===threadId.toLowerCase()),{'Cache-Control':'private, no-store'});return true;
    }
    if(threadCollection&&threadCollection[1]&&method==='POST'){
      const user=requireWorkday(req),p=await input(req,16384),operationId=String(req.headers['idempotency-key']||randomUUID());
      json(res,202,workdayStore.enqueue(user.user_name,operationId,'ThreadMessage',{threadId:threadCollection[1],body:p.body}));return true;
    }
    const createThread=route.match(/^\/api\/v1\/messages\/threads\/([A-Za-z0-9._~-]{1,40})\/([0-9a-f-]{36})$/i);
    if(createThread&&method==='POST'){
      const user=requireWorkday(req),snapshot=workdayStore.snapshot(user.user_name);
      const existing=(snapshot?.threads||[]).find(x=>String(x.scopeType).toLowerCase()===createThread[1].toLowerCase()&&String(x.scopeId).toLowerCase()===createThread[2].toLowerCase());
      if(existing){json(res,200,existing);return true;}
      const operationId=String(req.headers['idempotency-key']||randomUUID());
      json(res,202,workdayStore.enqueue(user.user_name,operationId,'ThreadCreate',{scopeType:createThread[1],scopeId:createThread[2]}));return true;
    }
    const conversationIdentities=route.match(/^\/api\/v1\/conversations\/([0-9a-f-]{36})\/sending-identities$/i);
    if(conversationIdentities&&method==='GET'){
      const user=requireWorkday(req),snapshot=workdayStore.snapshot(user.user_name);
      json(res,200,snapshot?.sendingIdentities?.[conversationIdentities[1]]||{defaultIdentity:'',canSendAsSelf:false,identities:[]},{'Cache-Control':'private, no-store'});return true;
    }
    const conversationMessage=route.match(/^\/api\/v1\/conversations\/([0-9a-f-]{36})\/messages$/i);
    if(conversationMessage&&method==='POST'){
      const user=requireWorkday(req),p=await input(req,16384),operationId=String(req.headers['idempotency-key']||randomUUID());
      json(res,202,workdayStore.enqueue(user.user_name,operationId,'ConversationMessage',{conversationId:conversationMessage[1],...p}));return true;
    }

    const keyCollection='/api/v1/admin/integration-keys',keyItem=route.match(/^\/api\/v1\/admin\/integration-keys\/([0-9a-f-]{36})$/i);
    if(route===keyCollection&&['GET','POST'].includes(method)){
      authenticateProvisioning(req);
      if(method==='GET'){json(res,200,{items:store.listApiCredentials()});return true;}
      const p=await input(req,16384),created=store.createApiCredential(p.name,p.scopes,p.clientApplication);json(res,201,created);return true;
    }
    if(keyItem&&method==='PATCH'){
      authenticateProvisioning(req);
      const amendment=await input(req,4096);
      if(amendment.addScope!=='intake:reject'||Object.keys(amendment).some(key=>!['addScope','reason'].includes(key)))
        fail(400,'invalid_scope_amendment','Only the intake:reject permission can be added by this operation.');
      json(res,200,store.grantIntakeRejectionScope(keyItem[1],amendment.reason),{'Cache-Control':'no-store'});
      return true;
    }
    if(keyItem&&method==='DELETE'){
      authenticateProvisioning(req);if(!store.revokeApiCredential(keyItem[1]))fail(404,'not_found','Integration key not found.');
      json(res,200,{id:keyItem[1],status:'Revoked'});return true;
    }
    if(route==='/api/v1/admin/client-link-proofs'&&method==='POST'){
      authenticate(req,'client:link');const p=await input(req,4096),proof=store.createClientLinkChallenge(p.clientId);
      json(res,201,{id:proof.id,code:proof.code,expiresAt:proof.expiresAt},{'Cache-Control':'no-store'});return true;
    }
    if(route==='/api/v1/admin/client-link-proofs'&&method==='GET'){
      authenticate(req,'client:link');const clientId=url.searchParams.get('clientId');
      if(clientId&&!/^[0-9a-f-]{36}$/i.test(clientId))fail(400,'invalid_client_id','A Studio client UUID is required.');
      json(res,200,{items:store.clientLinkProofs(clientId)});return true;
    }
    const bookingAsset=bookingAssetRoute.exec(route);
    if(bookingAsset){
      const [,admin,id,version,variant]=bookingAsset;
      if(admin&&method==='PUT'){
        authenticate(req,'booking:catalog:publish');
        await bookingMedia.upload(req,readBody,id,version,variant);
        res.writeHead(204,{'Cache-Control':'no-store'}).end();return true;
      }
      if(!admin&&['GET','HEAD'].includes(method)){
        await bookingMedia.serve(req,res,id,version,variant);return true;
      }
    }
    if(route==='/api/v1/admin/booking/catalog'&&method==='PUT'){
      const owner=authenticate(req,'booking:catalog:publish'),p=await input(req,20*1024*1024),key=String(req.headers['idempotency-key']||'');
      if(!/^[A-Za-z0-9._-]{1,90}$/.test(key))fail(400,'idempotency_required','Provide an Idempotency-Key for the catalog publication.');
      const catalog=store.replay(owner,`catalog-${key}`,p,()=>store.publishBookingCatalog(p));
      json(res,200,bookingCatalogView(catalog,Date.parse(catalog.publishedAt)));return true;
    }
    if(route==='/api/v1/admin/booking/availability'&&method==='PUT'){
      // Allow a full 20,000-slot publication with Studio IDs and ISO timestamps.
      const owner=authenticate(req,'booking:availability:publish'),p=await input(req,8_000_000),key=String(req.headers['idempotency-key']||'');
      if(!/^[A-Za-z0-9._-]{1,90}$/.test(key))fail(400,'idempotency_required','Provide an Idempotency-Key for the availability publication.');
      json(res,200,store.replay(owner,`availability-${key}`,p,()=>store.publishBookingAvailability(p,true)));return true;
    }
    if(route==='/api/v1/booking/catalog'&&method==='GET'){
      const catalog=bookingCatalogView(store.getBookingCatalog(),store.now().getTime());
      json(res,200,catalog,{'Cache-Control':'no-store','Access-Control-Allow-Origin':'*'});return true;
    }
    if(route==='/api/v1/booking/availability'&&method==='GET'){
      json(res,200,store.getBookingAvailability({from:url.searchParams.get('from'),to:url.searchParams.get('to'),locationCode:url.searchParams.get('locationCode'),sessionTypeId:url.searchParams.get('sessionTypeId')||''}),{'Cache-Control':'public, max-age=15'});return true;
    }
    const linkProof=route.match(/^\/api\/v1\/admin\/client-link-proofs\/([0-9a-f-]{36})$/i);
    if(linkProof&&method==='GET'){
      authenticate(req,'client:link');const proof=store.clientLinkProof(linkProof[1]);
      if(!proof)fail(404,'not_found','Client link proof not found.');json(res,200,proof);return true;
    }
    if(linkProof&&method==='DELETE'){
      authenticate(req,'client:link');const proof=store.clientLinkProof(linkProof[1]);
      if(!proof)fail(404,'not_found','Client link proof not found.');
      if(proof.status==='Used')fail(409,'proof_already_used','A used proof cannot be revoked; revoke the linked identity through identity administration.');
      if(!store.revokeClientLinkProof(linkProof[1]))fail(409,'proof_not_revocable','Only active pending proofs can be revoked.');
      json(res,200,{id:linkProof[1],status:'Revoked'});return true;
    }
    if(route==='/api/intake-session'&&method==='GET'){
      const csrf=randomUUID();json(res,200,{csrf},{'Set-Cookie':`intake_csrf=${csrf}; Path=/; HttpOnly; SameSite=Strict${env.NODE_ENV==='production'?'; Secure':''}`});return true;
    }
    if(route==='/api/v1/openapi.json'&&method==='GET'){
      const {readFile}=await import('node:fs/promises');json(res,200,JSON.parse(await readFile(new URL('./public-site-v1.openapi.json',import.meta.url),'utf8')));return true;
    }
    const draft=route.match(/^\/api\/roster-drafts(?:\/([0-9a-f-]{36}))?$/i);
    if(draft){
      if(method==='POST'&&!draft[1]){await sameOrigin(req,url);const p=await input(req,2_000_000),rows=validateRoster(p.rows),id=randomUUID(),token=randomBytes(32).toString('base64url');store.db.prepare('INSERT INTO roster_drafts VALUES(?,?,1,?)').run(id,createHash('sha256').update(token).digest('hex'),JSON.stringify(rows));json(res,201,{id,accessToken:token,revision:1,rows});return true;}
      const r=store.db.prepare('SELECT * FROM roster_drafts WHERE id=?').get(draft[1]);if(!r||!equal(r.access_hash,createHash('sha256').update(String(req.headers['x-intake-token']||'')).digest('hex')))fail(404,'not_found','Roster draft not found.');
      if(method==='GET'){json(res,200,{revision:r.revision,rows:JSON.parse(r.rows)});return true;}
      if(method==='PUT'){await sameOrigin(req,url);const p=await input(req,2_000_000),rows=validateRoster(p.rows);const n=store.db.prepare('UPDATE roster_drafts SET rows=?,revision=revision+1 WHERE id=? AND revision=?').run(JSON.stringify(rows),draft[1],p.revision);if(!n.changes)fail(409,'revision_conflict','Reload the draft before saving.');json(res,200,{revision:r.revision+1,rows});return true;}
      fail(405,'method_not_allowed','Unsupported draft operation.');
    }
    if(route==='/api/roster-file'&&method==='POST'){
      await sameOrigin(req,url);const body=await readBody(req,5_100_000);
      const request=new Request('http://localhost/upload',{method:'POST',headers:{'Content-Type':req.headers['content-type']||''},body});
      const form=await request.formData(),file=form.get('file');if(!file||typeof file==='string')fail(400,'roster_required','Choose a roster file.');
      const csv=await readRosterFile(Buffer.from(await file.arrayBuffer()),file.name);
      // Return the text to the same reusable editor for column mapping and explicit commit.
      json(res,200,{csv});return true;
    }
    if(!route.startsWith('/api/v1/')&&!/^\/api\/(bookings|inquiries|gallery-requests)(\/|$)/.test(route))return false;
    const browser=/^\/api\/(bookings|inquiries|gallery-requests)/.test(route);
    if(browser&&['POST','PUT','DELETE'].includes(method))await sameOrigin(req,url);
    const submit=route==='/api/bookings'||route==='/api/inquiries'||route==='/api/v1/intakes';
    if(submit&&method==='POST'){
      const owner=browser?'reference-site-form':authenticate(req,'intake:submit');
      const value=await input(req,2_000_000);if(route==='/api/inquiries')value.kind='Inquiry';
      const clientApplication=browser?'API':store.apiClientApplication(owner)||credentials.find(x=>x.id===owner)?.clientApplication||'API';
      const result=store.create(owner,String(req.headers['idempotency-key']||''),value,browser?'Form':'Api',clientApplication);json(res,201,result);return true;
    }
    if(route==='/api/v1/changes'&&method==='GET'){authenticate(req,'intake:pull');json(res,200,store.feed(url.searchParams.get('cursor')||''));return true;}
    if((route==='/api/v1/gallery-access-requests'||route==='/api/gallery-requests')&&method==='POST'){
      const owner=browser?'reference-site-gallery-form':authenticate(req,'gallery:access:submit');const p=await input(req,8192);
      const key=String(req.headers['idempotency-key']||'').trim();
      if(!key||key.length>200)fail(400,'invalid_idempotency_key','A unique Idempotency-Key of at most 200 characters is required.');
      const requestKey=createHash('sha256').update(owner+':'+key).digest('hex');
      const result=store.createGalleryAccessRequest({...p,requestKey});
      json(res,result.created?201:200,{id:result.id,status:result.status,accepted:true,requestReference:result.id});return true;
    }
    if(route==='/api/v1/gallery-access-requests'&&method==='GET'){
      authenticate(req,'gallery:access:pull');json(res,200,{items:store.pendingGalleryAccessRequests(Math.max(1,Math.min(500,Number(url.searchParams.get('limit')||100))))});return true;
    }
    const galleryAccessAck=route.match(/^\/api\/v1\/gallery-access-requests\/([0-9a-f-]{36})\/ack$/i);
    if(galleryAccessAck&&method==='POST'){
      authenticate(req,'gallery:access:ack');json(res,200,store.acknowledgeGalleryAccessRequest(galleryAccessAck[1]));return true;
    }
    const match=route.match(/^\/api\/v1\/intakes\/([0-9a-f-]{36})(?:\/(ack|status|roster|attachments|payments|import-rejection))?$/i)||route.match(/^\/api\/(?:bookings|inquiries)\/([0-9a-f-]{36}|\d{4}-(?:BK|BE|BR|W)-\d{6})(?:\/(roster|attachments))?$/i);
    if(match){
      const id=match[1],action=match[2],token=String(req.headers['x-intake-token']||'');
      if(action==='import-rejection'&&method==='POST'){
        const credential=authenticate(req,'intake:reject'),p=await input(req,4096);
        json(res,200,store.rejectImport(id,p.revision,p.correlationId,credential));return true;
      }
      if(action==='ack'&&method==='POST'){authenticate(req,'intake:ack');const p=await input(req);const statuses={};for(const k of ['reviewStatus','bookingStatus','acknowledgmentStatus','paymentStatus'])if(p[k]!==undefined){if(typeof p[k]!=='string'||p[k].length>100)fail(400,'invalid_status','Invalid status.');statuses[k]=p[k];}json(res,200,store.ack(id,p.revision,statuses));return true;}
      if(action==='payments'&&method==='POST'){authenticate(req,'payment:verified');json(res,200,store.payment(id,await input(req)));return true;}
      const owner=browser?'':authenticate(req,'intake:submit');
      if(method==='GET'&&(!action||action==='status')){json(res,200,store.status(id,owner,token));return true;}
      if(action==='roster'&&method==='PUT'){const p=await input(req,2_000_000);json(res,200,store.roster(id,owner,token,p.revision,p.rows));return true;}
      if(action==='attachments'&&method==='POST'){
        store.get(id,owner,token);const p=await input(req,4_000_000);
        if(typeof p.fileName!=='string'||p.fileName.length>200||typeof p.contentBase64!=='string')fail(400,'invalid_attachment','Filename and base64 content required.');
        const bytes=Buffer.from(p.contentBase64,'base64');if(!bytes.length||bytes.length>2_500_000)fail(413,'attachment_limit','Maximum file size is 2.5 MB.');
        const result=await scan(bytes,p.fileName),file={id:randomUUID(),fileName:p.fileName,contentType:result.type,size:bytes.length,state:result.state,sha256:createHash('sha256').update(bytes).digest('hex')};
        store.transaction(()=>{const r=store.get(id,owner,token),v=JSON.parse(r.payload);if(v.attachments.length>=10||v.attachments.reduce((n,a)=>n+a.size,0)+bytes.length>10_000_000)fail(413,'attachment_limit','Maximum ten attachments totaling 10 MB.');
          store.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(file.id,id,JSON.stringify(file),bytes,file.state);v.attachments.push(file);v.revision++;store.db.prepare('UPDATE intakes SET payload=?,revision=? WHERE id=?').run(JSON.stringify(v),v.revision,id);store.change(v);});
        json(res,201,file);return true;
      }
    }
    const rescan=route.match(/^\/api\/v1\/attachments\/([0-9a-f-]{36})\/rescan$/i);
    if(rescan&&method==='POST'){
      authenticate(req,'attachment:scan');const r=store.db.prepare('SELECT * FROM attachments WHERE id=?').get(rescan[1]);if(!r)fail(404,'not_found','Attachment not found.');const m=JSON.parse(r.metadata),result=await scan(Buffer.from(r.content),m.fileName);m.state=result.state;
      store.transaction(()=>{store.db.prepare('UPDATE attachments SET state=?,metadata=? WHERE id=?').run(m.state,JSON.stringify(m),m.id);const row=store.db.prepare('SELECT payload FROM intakes WHERE id=?').get(r.intake_id),p=JSON.parse(row.payload);p.attachments=p.attachments.map(x=>x.id===m.id?m:x);p.revision++;store.db.prepare('UPDATE intakes SET payload=?,revision=? WHERE id=?').run(JSON.stringify(p),p.revision,p.id);store.change(p);});json(res,200,m);return true;
    }
    const file=route.match(/^\/api\/v1\/attachments\/([0-9a-f-]{36})$/i);
    if(file&&method==='GET'){authenticate(req,'intake:pull');const r=store.db.prepare("SELECT metadata,content FROM attachments WHERE id=? AND state='Clean'").get(file[1]);if(!r)fail(404,'unavailable','Attachment is unavailable or quarantined.');const m=JSON.parse(r.metadata);res.writeHead(200,{'Content-Type':m.contentType,'Cache-Control':'no-store','Content-Disposition':'attachment'});res.end(r.content);return true;}
    if(route==='/api/v1/galleries/status'&&method==='POST'){
      authenticate(req,'gallery:publish');
      const {clientId,ids}=await input(req,64_000);
      const valid=id=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id);
      if(!valid(clientId)||!Array.isArray(ids)||ids.length>500||!ids.every(valid))fail(400,'invalid_gallery','Invalid gallery status request.');
      const items=ids.flatMap(id=>{
        const row=galleryRow.get(id);
        if(row?.client_id!==clientId)return [];
        const g=JSON.parse(row.payload);
        const state=g.revoked?'Revoked':galleryIsAvailable(g)?'Published':g.published?'Expired':'Staged';
        return [{id,state,title:g.presentation?.title??g.title,photoCount:g.items.length,publishedAtUtc:g.publishedAtUtc??null,
          expiresAt:g.expiresAt??null,sessionDate:g.sessionDate??null,
          coverVersionId:g.presentation?.coverVersionId??g.presentation?.photoOrder?.[0]??g.items[0]?.versionId??null,
          previewsReady:previewCount.get(id).count===g.items.length}];
      });
      json(res,200,items);return true;
    }
    const presentation=route.match(/^\/api\/v1\/galleries\/([0-9a-f-]{36})\/presentation$/i);
    if(presentation&&method==='POST'){
      authenticate(req,'gallery:publish');
      const {clientId,settings}=await input(req,1_000_000);
      const id=presentation[1];
      const result=store.transaction(()=>{
        const row=galleryRow.get(id);
        if(!row||row.client_id!==clientId)fail(404,'gallery_unavailable','This gallery is unavailable for this client.');
        const gallery=JSON.parse(row.payload);
        if(gallery.revoked||gallery.previewOnly||gallery.published&&!galleryIsAvailable(gallery))
          fail(409,'gallery_unavailable','Only current, approved galleries can be configured.');
        const items=gallery.items.map(({versionId,fileName,collection})=>({versionId,fileName,collection:collection??null}));
        const ids=items.map(x=>x.versionId), collections=[...new Set(items.map(x=>x.collection).filter(Boolean))];
        const current=gallery.presentation||{};
        if(settings!==undefined&&settings!==null){
          const {title,coverVersionId,coverPosition,downloadsAllowed,photoOrder,collectionOrder,expiresAt}=settings;
          const matches=(order,values)=>Array.isArray(order)&&order.length===values.length&&
            new Set(order).size===values.length&&order.every(value=>values.includes(value));
          if(typeof title!=='string'||!title.trim()||title.trim().length>160||
            coverVersionId!==null&&!ids.includes(coverVersionId)||!['center','top','bottom'].includes(coverPosition)||
            typeof downloadsAllowed!=='boolean'||!matches(photoOrder,ids)||!matches(collectionOrder,collections))
            fail(400,'invalid_gallery_settings','Enter a title and choose the cover and display order from this gallery.');
          if(expiresAt!==null){
            const epoch=typeof expiresAt==='string'&&Date.parse(expiresAt);
            const limit=accessDays>0?Date.now()+accessDays*86400000:Infinity;
            if(!epoch||epoch<=Date.now()||epoch>limit||gallery.expiresAt&&epoch>Date.parse(gallery.expiresAt))
              fail(400,'invalid_gallery_expiry','Choose a future expiration within the studio’s access policy and existing gallery expiration.');
            gallery.expiresAt=new Date(epoch).toISOString();
          }
          gallery.presentation={title:title.trim(),coverVersionId,coverPosition,downloadsAllowed,photoOrder,collectionOrder};
          store.db.prepare('UPDATE galleries SET payload=? WHERE id=?').run(JSON.stringify(gallery),id);
        }
        return {settings:{title:gallery.title,coverVersionId:null,coverPosition:'center',downloadsAllowed:true,
          photoOrder:ids,collectionOrder:collections,...current,...gallery.presentation,expiresAt:gallery.expiresAt??null},items};
      });
      json(res,200,result);return true;
    }
    const staffGrant=route.match(/^\/api\/v1\/galleries\/([0-9a-f-]{36})\/staff-grant$/i);
    if(staffGrant&&method==='POST'){
      authenticate(req,'gallery:publish');
      const {clientId,staged}=await input(req,1024),id=staffGrant[1];
      const gallery=typeof clientId==='string'&&typeof staged==='boolean'&&staffGallery(id,clientId,staged);
      if(!gallery)fail(404,'gallery_unavailable','This gallery is unavailable for staff viewing.');
      if(previewCount.get(id).count!==gallery.items.length){
        if(env.PUBLIC_WATERMARK_PROCESSING_ENABLED!=='true')
          fail(503,'watermark_disabled','Protected preview processing is disabled.');
        fail(409,'preview_media_pending','Protected previews are missing for this gallery.');
      }
      const token=randomBytes(32).toString('hex');
      store.db.prepare('DELETE FROM gallery_staff_grants WHERE expires<=?').run(Date.now());
      store.db.prepare('INSERT INTO gallery_staff_grants VALUES(?,?,?,?,?)')
        .run(grantHash(token),id,clientId,Number(staged),Date.now()+60_000);
      json(res,201,{token});return true;
    }
    if(route==='/api/v1/galleries'&&method==='POST'){
      authenticate(req,'gallery:publish');
      const gallery=await input(req,1_000_000);
      if(gallery.previewOnly===true&&env.PUBLIC_STUDIO_DEMO_PREVIEW_ENABLED!=='true')
        fail(403,'demo_preview_disabled','Studio demo preview is disabled.');
      json(res,200,store.stageGallery(gallery));return true;
    }
    if(route==='/api/v1/gallery-selections'&&method==='GET'){
      authenticate(req,'gallery:selections:pull');json(res,200,store.gallerySelectionFeed(url.searchParams.get('cursor')||''));return true;
    }
    const selectionAck=route.match(/^\/api\/v1\/gallery-selections\/([0-9a-f-]{36})\/ack$/i);
    if(selectionAck&&method==='POST'){
      authenticate(req,'gallery:selections:ack');json(res,200,store.acknowledgeGallerySelections(selectionAck[1]));return true;
    }
    const publication=route.match(/^\/api\/v1\/galleries\/([0-9a-f-]{36})\/(publish|revoke)$/i);
    if(publication&&method==='POST'){
      authenticate(req,'gallery:publish');
      const {clientId}=Number(req.headers['content-length'])>0||req.headers['transfer-encoding']?await input(req,1024):{};
      const publishedAtUtc=store.transaction(()=>{
        const row=galleryRow.get(publication[1]);
        if(!row || clientId!==undefined && row.client_id!==clientId)fail(404,'not_found','Gallery not found.');
        const p=JSON.parse(row.payload);
        if(publication[2]==='publish'&&p.previewOnly)fail(409,'preview_only','Demo previews cannot be published.');
        if(publication[2]==='publish'&&p.items.some(x=>!store.db.prepare('SELECT 1 FROM media WHERE gallery_id=? AND id=?').get(p.id,x.versionId)))fail(409,'media_pending','All media must be stored before publishing.');
        if(publication[2]==='publish'&&env.PUBLIC_WATERMARK_PROCESSING_ENABLED==='true'&&
          p.items.some(x=>!store.db.prepare('SELECT 1 FROM gallery_previews WHERE gallery_id=? AND id=?').get(p.id,x.versionId)))
          fail(409,'preview_pending','Protected client previews must be generated before publication.');
        const publishing=publication[2]==='publish';
        if(publishing){
          const now=Date.now();
          if(p.expiresAt != null && !(Date.parse(p.expiresAt)>now))
            fail(409,'gallery_expired','Prepare a new publication for this expired gallery.');
          if(!Object.hasOwn(p,'expiresAt'))
            p.expiresAt=!p.published&&accessDays>0?new Date(now+accessDays*86400000).toISOString():null;
        }else if(p.published && !Object.hasOwn(p,'expiresAt')){
          p.expiresAt=null;
        }
        if(publishing && !p.published && !p.publishedAtUtc)p.publishedAtUtc=new Date().toISOString();
        p.published=publishing;
        p.revoked=!publishing;
        store.db.prepare('UPDATE galleries SET payload=? WHERE id=?').run(JSON.stringify(p),p.id);
        return p.publishedAtUtc??null;
      });json(res,200,{state:publication[2]==='publish'?'Published':'Revoked',publishedAtUtc});return true;
    }
    const backfill=route.match(/^\/api\/v1\/galleries\/([0-9a-f-]{36})\/previews\/backfill$/i);
    if(backfill&&method==='POST'){
      authenticate(req,'gallery:publish');
      if(env.PUBLIC_WATERMARK_PROCESSING_ENABLED!=='true')
        fail(503,'watermark_disabled','Enable protected preview generation before requesting backfill.');
      const row=store.db.prepare('SELECT payload FROM galleries WHERE id=?').get(backfill[1]);
      if(!row)fail(404,'not_found','Gallery not found.');
      const gallery=JSON.parse(row.payload);
      const requestedLimit=Number(url.searchParams.get('limit')||2);
      const limit=Number.isSafeInteger(requestedLimit)?Math.max(1,Math.min(5,requestedLimit)):2;
      const refresh=url.searchParams.get('refresh')==='true';
      const after=url.searchParams.get('after');
      const afterIndex=after?gallery.items.findIndex(x=>x.versionId===after):-1;
      if(after&&afterIndex<0)fail(400,'invalid_cursor','Unknown photograph cursor.');
      const candidates=gallery.items.slice(afterIndex+1).filter(x=>refresh||
        !store.db.prepare('SELECT 1 FROM gallery_previews WHERE gallery_id=? AND id=?').get(gallery.id,x.versionId));
      const batch=candidates.slice(0,limit);
      let processed=0;
      for(const item of batch){
        const legacy=store.db.prepare('SELECT content,type FROM media WHERE gallery_id=? AND id=?').get(gallery.id,item.versionId);
        const original=await mediaStorage.get(gallery.id,item.versionId,'original')||legacy;
        if(!original)continue;
        let bytes;
        if(original.stream){
          const chunks=[];let size=0;
          for await(const chunk of original.stream){
            size+=chunk.length;if(size>30_000_000)fail(413,'media_too_large','Original exceeds preview processing limit.');
            chunks.push(chunk);
          }
          bytes=Buffer.concat(chunks);
        }else bytes=Buffer.from(original.content);
        const preview=await createPreview(bytes,env);
        const stored=await mediaStorage.storeObject(gallery.id,item.versionId,'preview',preview.type,preview.content);
        store.transaction(()=>{
          store.db.prepare('INSERT INTO gallery_previews(gallery_id,id,type,content,content_hash) VALUES(?,?,?,?,?) ON CONFLICT(gallery_id,id) DO UPDATE SET type=excluded.type,content=excluded.content,content_hash=excluded.content_hash')
            .run(gallery.id,item.versionId,preview.type,mediaStorage.s3?Buffer.alloc(0):preview.content,preview.contentHash);
          mediaStorage.remember(gallery.id,item.versionId,'preview',preview.type,stored);
        });
        processed++;
      }
      const nextCursor=candidates.length>batch.length?batch.at(-1).versionId:null;
      const remaining=candidates.length-batch.length;
      json(res,200,{publicationId:gallery.id,processed,remaining,nextCursor,refresh});return true;
    }
    // The external site must acknowledge only after it has durably stored the bytes.
    const downloadAck=route.match(/^\/api\/v1\/galleries\/([0-9a-f-]{36})\/media\/([0-9a-f-]{36})\/download-ack$/i);
    if(downloadAck&&method==='POST'){
      authenticate(req,'gallery:original:read');
      if(!transferCleanupEnabled)fail(409,'transfer_cleanup_disabled','This installation retains gallery media after transfer.');
      const record=store.db.prepare('SELECT deleted_at_utc,delete_reason FROM gallery_media_retention WHERE gallery_id=? AND photo_id=?').get(downloadAck[1],downloadAck[2]);
      if(!record)fail(404,'not_found','Gallery image not found.');
      if(!record.deleted_at_utc)await deleteTransferredImage(downloadAck[1],downloadAck[2],'ExternalDownloadConfirmed');
      const current=store.db.prepare('SELECT deleted_at_utc,delete_reason FROM gallery_media_retention WHERE gallery_id=? AND photo_id=?').get(downloadAck[1],downloadAck[2]);
      json(res,200,{acknowledged:true,deletedAtUtc:current.deleted_at_utc,reason:current.delete_reason});return true;
    }
    const originalDownload=route.match(/^\/api\/v1\/galleries\/([0-9a-f-]{36})\/media\/([0-9a-f-]{36})\/original$/i);
    if(originalDownload&&method==='GET'){
      authenticate(req,'gallery:original:read');
      const galleryRow=store.db.prepare('SELECT payload FROM galleries WHERE id=?').get(originalDownload[1]);
      const gallery=galleryRow&&JSON.parse(galleryRow.payload);
      if(!galleryIsAvailable(gallery)||!gallery.items.some(x=>x.versionId===originalDownload[2]))
        fail(404,'not_found','Published photograph not found.');
      const legacy=store.db.prepare('SELECT type,content FROM media WHERE gallery_id=? AND id=?')
        .get(originalDownload[1],originalDownload[2]);
      const original=await mediaStorage.get(originalDownload[1],originalDownload[2],'original')||legacy;
      if(!original||(!original.stream&&!original.content?.length))fail(404,'not_found','Original photograph not found.');
      res.writeHead(200,{'Content-Type':original.type,'Cache-Control':'private, no-store',
        'X-Content-Type-Options':'nosniff','Content-Disposition':'attachment'});
      if(original.stream)await pipeline(original.stream,res);else res.end(original.content);return true;
    }
    const media=route.match(/^\/api\/v1\/galleries\/([0-9a-f-]{36})\/media\/([0-9a-f-]{36})$/i);
    if(media&&method==='PUT'){
      authenticate(req,'gallery:publish');const r=store.db.prepare('SELECT payload FROM galleries WHERE id=?').get(media[1]);if(!r||!JSON.parse(r.payload).items.some(x=>x.versionId===media[2]))fail(404,'not_found','Gallery item not registered.');
      const bytes=await readBody(req,30_000_000),type=String(req.headers['content-type']||'application/octet-stream');
      if(!['image/jpeg','image/png','image/webp'].includes(type))fail(400,'invalid_type','Only raster gallery images accepted.');
      const old=store.db.prepare('SELECT type,content FROM media WHERE gallery_id=? AND id=?').get(media[1],media[2]);if(old&&(old.type!==type||(old.content?.length>0&&!Buffer.from(old.content).equals(bytes))))
        fail(409,'media_conflict','A version ID cannot be reused for different bytes.');
      // Generate pixel-embedded previews during ingestion, never on public reads.
      // Until the watermark worker is configured, clients receive no preview.
      let preview=null;
      if(env.PUBLIC_WATERMARK_PROCESSING_ENABLED==='true'){
        try{preview=await createPreview(bytes,env);}
        catch{fail(503,'preview_processing_failed','Could not prepare a protected preview; retry this upload.');}
      }
      const retention=store.db.prepare('SELECT deleted_at_utc FROM gallery_media_retention WHERE gallery_id=? AND photo_id=?').get(media[1],media[2]);
      if(retention?.deleted_at_utc)fail(409,'media_already_deleted','A deleted gallery version cannot be uploaded again.');
      const originalObject=await mediaStorage.storeObject(media[1],media[2],'original',type,bytes);
      const previewObject=preview?await mediaStorage.storeObject(media[1],media[2],'preview',preview.type,preview.content):null;
      store.transaction(()=>{
        store.db.prepare('INSERT OR IGNORE INTO gallery_media_retention(gallery_id,photo_id,uploaded_at_utc) VALUES(?,?,?)').run(media[1],media[2],new Date().toISOString());
        store.db.prepare('INSERT INTO media VALUES(?,?,?,?) ON CONFLICT(gallery_id,id) DO UPDATE SET type=excluded.type,content=excluded.content')
          .run(media[1],media[2],type,mediaStorage.s3?Buffer.alloc(0):bytes);
        mediaStorage.remember(media[1],media[2],'original',type,originalObject);
        if(preview){
          store.db.prepare('INSERT INTO gallery_previews(gallery_id,id,type,content,content_hash) VALUES(?,?,?,?,?) ON CONFLICT(gallery_id,id) DO UPDATE SET type=excluded.type,content=excluded.content,content_hash=excluded.content_hash')
            .run(media[1],media[2],preview.type,mediaStorage.s3?Buffer.alloc(0):preview.content,preview.contentHash);
          mediaStorage.remember(media[1],media[2],'preview',preview.type,previewObject);
        }
      });
      json(res,200,{stored:true,previewReady:Boolean(preview)});return true;
    }
    fail(404,'not_found','Operation not found.');
  }};
}
