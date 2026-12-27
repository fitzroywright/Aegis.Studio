import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { createServer } from './server.mjs';
import { IntakeStore } from './intake-store.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function fixture(t, extra = {}) {
  const env = { SESSION_SECRET: 'test-only-session-secret-at-least-32-chars', PUBLIC_DEMO_MODE: 'false', INTAKE_DB_PATH: ':memory:', PUBLIC_API_PROVISIONING_TOKEN:'test-site-provisioning-token-at-least-32-chars', ...extra };
  const server = createServer(env);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}
async function publishTestBooking(origin,provision='test-site-provisioning-token-at-least-32-chars'){
 const base=origin+'/api/v1';
 const keyResponse=await fetch(base+'/admin/integration-keys',{method:'POST',headers:{'X-Site-Provisioning-Token':provision,'Content-Type':'application/json'},body:JSON.stringify({name:'Studio test publisher',scopes:['booking:catalog:publish','booking:availability:publish']})});assert.equal(keyResponse.status,201);const key=(await keyResponse.json()).secret,headers={Authorization:'Bearer '+key,'Content-Type':'application/json'};
 const published=await fetch(base+'/admin/booking/catalog',{method:'PUT',headers:{...headers,'Idempotency-Key':'test-catalog-1'},body:JSON.stringify({sessionTypes:[{id:'portrait',name:'Portrait',description:'Portrait photography',durationMinutes:60,setupBufferMinutes:15,cleanupBufferMinutes:15,priceMinor:12500,depositMinor:5000,currency:'JMD',locations:['BK','BE'],resourceRequirements:{Staff:1},active:true}]})});assert.equal(published.status,200);const catalog=await published.json();
 const slots=['bk-1','bk-2','be-1'].map((id,i)=>({id,locationCode:id.startsWith('be')?'BE':'BK',sessionTypeId:'portrait',startsAt:`2099-01-01T${String(15+i).padStart(2,'0')}:00:00Z`,endsAt:`2099-01-01T${String(16+i).padStart(2,'0')}:00:00Z`,catalogRevision:catalog.revision}));
 const available=await fetch(base+'/admin/booking/availability',{method:'PUT',headers:{...headers,'Idempotency-Key':'test-availability-1'},body:JSON.stringify({slots})});assert.equal(available.status,200);
 return {revision:catalog.revision,slots,headers};
}

test('booking availability accepts a full Studio publication above three megabytes', async t=>{
  const origin=await fixture(t);
  const {revision,headers}=await publishTestBooking(origin);
  const start=Date.parse('2099-01-02T00:00:00Z');
  const slots=Array.from({length:20_000},(_,index)=>{
    const instant=start+index*60_000;
    return {
      id:createHash('sha256').update(String(index)).digest('hex'),
      locationCode:'BK',
      sessionTypeId:'portrait',
      startsAt:new Date(instant).toISOString(),
      endsAt:new Date(instant+3_600_000).toISOString(),
      catalogRevision:revision
    };
  });
  const body=JSON.stringify({slots});
  assert.ok(Buffer.byteLength(body)>3_000_000);
  const response=await fetch(origin+'/api/v1/admin/booking/availability',{
    method:'PUT',headers:{...headers,'Idempotency-Key':'full-availability'},body
  });
  assert.equal(response.status,200);
  const published=await response.json();
  assert.equal(published.count,20_000);
  assert.equal(published.catalogRevision,revision);
});

test('WorkDay mobile writes to the API exchange and Studio synchronizes outbound',async t=>{
 const origin=await fixture(t),base=origin+'/api/v1',provision='test-site-provisioning-token-at-least-32-chars';
 const createdKey=await fetch(base+'/admin/integration-keys',{method:'POST',headers:{'X-Site-Provisioning-Token':provision,'Content-Type':'application/json'},body:JSON.stringify({name:'Studio WorkDay Sync',clientApplication:'Studio',scopes:['workday:sync']})});
 assert.equal(createdKey.status,201);const secret=(await createdKey.json()).secret,studio={Authorization:'Bearer '+secret,'Content-Type':'application/json'};
 const provisioned=await fetch(base+'/admin/workday/users',{method:'POST',headers:studio,body:JSON.stringify({userName:'photographer.one',displayName:'Photographer One'})});
 assert.equal(provisioned.status,201);const account=await provisioned.json();assert.ok(account.enrollmentToken);
 const enrolled=await fetch(base+'/workday/enroll',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enrollmentToken:account.enrollmentToken,password:'workday-passphrase-1'})});
 assert.equal(enrolled.status,200);
 const login=await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userName:'photographer.one',password:'workday-passphrase-1'})});
 assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];
 const snapshot={userName:'photographer.one',displayName:'Photographer One',serverTimeUtc:new Date().toISOString(),today:[{id:'44444444-4444-4444-8444-444444444444',title:'Authorized WorkDay Job'}],upcoming:[],activeWorkSession:null,locationTrackingEnabled:false,locationTrackingMode:'Disabled',generatedAtUtc:new Date().toISOString(),availability:[],timeSummary:null};
 const published=await fetch(base+'/admin/workday/snapshots',{method:'PUT',headers:studio,body:JSON.stringify({userName:'photographer.one',revision:1,snapshot})});assert.equal(published.status,200);
 const device=await fetch(base+'/workday/device-session',{method:'POST',headers:{Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({deviceId:'test-device'})});
 assert.equal(device.status,200);const deviceToken=(await device.json()).token;
  const uploadForm=new FormData();
 const photoId='55555555-5555-4555-8555-555555555555';
 uploadForm.append('uploadId',photoId);
 uploadForm.append('file',new Blob([Uint8Array.from([255,216,255,217])],{type:'image/jpeg'}),'studio-test.jpg');
 const uploaded=await fetch(base+'/workday/assignments/44444444-4444-4444-8444-444444444444/uploads',{
   method:'POST',headers:{Cookie:cookie},body:uploadForm});
 assert.equal(uploaded.status,202);
 assert.equal((await uploaded.json()).uploadId,photoId);
 const queued=await fetch(base+'/admin/workday/updates?after=0&limit=100&kind=AssignmentUpload',{headers:{Authorization:'Bearer '+secret}});
 assert.equal(queued.status,200);
 assert.equal((await queued.json()).items[0].operationId,photoId);
 const deniedUpload=await fetch(base+'/workday/assignments/66666666-6666-4666-8666-666666666666/uploads',{
   method:'POST',headers:{Cookie:cookie},body:new FormData()});
 assert.equal(deniedUpload.status,403);
const bootstrap=await fetch(base+'/workday/bootstrap',{headers:{'X-Aegis-WorkDay-Token':deviceToken}});assert.equal(bootstrap.status,200);assert.equal((await bootstrap.json()).displayName,'Photographer One');
 const operationId='33333333-3333-4333-8333-333333333333',operation={operationId,kind:'Arrive',assignmentId:'44444444-4444-4444-8444-444444444444',occurredAtUtc:new Date().toISOString(),deviceId:'test-device'};
 const sent=await fetch(base+'/workday/operations',{method:'POST',headers:{'X-Aegis-WorkDay-Token':deviceToken,'Content-Type':'application/json'},body:JSON.stringify(operation)});
 assert.equal(sent.status,202);assert.equal((await sent.json()).state,'Pending');
 const pending=await fetch(base+'/admin/workday/updates?after=0&limit=100&kind=Operation',{headers:{Authorization:'Bearer '+secret}});
 assert.equal(pending.status,200);assert.equal((await pending.json()).items[0].operationId,operationId);
 const acknowledged=await fetch(base+'/admin/workday/updates/'+operationId+'/result',{method:'POST',headers:studio,body:JSON.stringify({state:'Acknowledged',message:'Saved in Studio',serverVersion:2})});
 assert.equal(acknowledged.status,200);
 const status=await fetch(base+'/workday/operations/'+operationId,{headers:{'X-Aegis-WorkDay-Token':deviceToken}});
 assert.equal((await status.json()).state,'Acknowledged');
});
test('mock sign-in is absent and private gallery endpoints fail closed',async t=>{
 const origin=await fixture(t,{PUBLIC_DEMO_MODE:'false'});
 const login=await fetch(origin+'/api/demo-login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{"identity":"maya"}'});
 assert.equal(login.status,404);
 const session=await(await fetch(origin+'/api/session')).json();
 assert.equal(session.user,null);assert.equal(session.authenticationAvailable,false);
 for(const path of ['/api/client-galleries','/api/galleries/10000000-0000-4000-8000-000000000001',
 '/api/galleries/10000000-0000-4000-8000-000000000001/items/10000000-0000-4000-8000-000000000011/download'])
   assert.equal((await fetch(origin+path,{headers:{Cookie:'studio_public_session=old-demo-token'}})).status,401);
 assert.equal((await fetch(origin+'/api/v1/client-link-proofs/redeem',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{"code":"fake"}'})).status,401);
});
test('removed demo flags cannot be used to reenable insecure sign-in',()=>{
 for(const flag of ['PUBLIC_DEMO_MODE','PUBLIC_REFERENCE_DEMO_MODE'])
  assert.throws(()=>createServer({SESSION_SECRET:'test-only-session-secret-at-least-32-chars',[flag]:'true'}),/Mock gallery sign-in is removed/);
});

test('Studio retains gallery publication API while private reads require verified identity',async t=>{
 const gallery='11111111-1111-4111-8111-111111111111',client='22222222-2222-4222-8222-222222222222',version='33333333-3333-4333-8333-333333333333';
 const origin=await fixture(t,{PUBLIC_DEMO_MODE:'false'}),base=origin+'/api/v1';
 const provision='test-site-provisioning-token-at-least-32-chars';
 const keyResponse=await fetch(base+'/admin/integration-keys',{method:'POST',headers:{'X-Site-Provisioning-Token':provision,'Content-Type':'application/json'},body:JSON.stringify({name:'Publisher',scopes:['gallery:publish','gallery:selections:pull']})});
 const token=(await keyResponse.json()).secret,headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
 assert.equal((await fetch(base+'/galleries',{method:'POST',headers,body:JSON.stringify({id:gallery,clientId:client,title:'Graduation',items:[{versionId:version,fileName:'Portrait.jpg'}]})})).status,200);
 assert.equal((await fetch(base+'/galleries/'+gallery+'/media/'+version,{method:'PUT',headers:{Authorization:'Bearer '+token,'Content-Type':'image/jpeg'},body:Buffer.from([255,216,255,217])})).status,200);
 assert.equal((await fetch(base+'/galleries/'+gallery+'/publish',{method:'POST',headers,body:'{}'})).status,200);
 assert.equal((await fetch(origin+'/api/galleries/'+gallery)).status,401);
 assert.deepEqual((await(await fetch(base+'/gallery-selections',{headers})).json()).items,[]);
 assert.equal((await fetch(base+'/galleries/'+gallery+'/revoke',{method:'POST',headers,body:'{}'})).status,200);
});

test('existing AWS gallery request rows migrate without losing pending requests',()=>{
 const folder=mkdtempSync(join(tmpdir(),'bryans-gallery-migrate-')),path=join(folder,'site.sqlite');
 try{
   const old=new DatabaseSync(path);
   old.exec("CREATE TABLE gallery_access_requests(id TEXT PRIMARY KEY,client_id TEXT NOT NULL,gallery_id TEXT,client_name TEXT NOT NULL,client_email TEXT NOT NULL,notes TEXT NOT NULL,request_key TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'Pending',acknowledged_at TEXT)");
   old.prepare('INSERT INTO gallery_access_requests(id,client_id,gallery_id,client_name,client_email,notes,request_key,created_at) VALUES(?,?,?,?,?,?,?,?)')
     .run('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222',null,'Legacy Client','legacy@example.com','', 'legacy-request-key',new Date().toISOString());
   old.close();
   const store=new IntakeStore(path);
   const oldPending=store.pendingGalleryAccessRequests();
   assert.equal(oldPending.length,1);
   assert.equal(oldPending[0].clientId,'22222222-2222-4222-8222-222222222222');
   assert.equal(oldPending[0].telephone,'');
   const fresh=store.createGalleryAccessRequest({clientName:'New Person',clientEmail:'new@example.com',telephone:'+18765550123',requestKey:'a'.repeat(64)});
   assert.equal(fresh.created,true);
   assert.equal(store.pendingGalleryAccessRequests().length,2);
   store.close();
 }finally{rmSync(folder,{recursive:true,force:true});}
});
test('gallery requests accept contacts and optional booking reference, without knowing Studio IDs',async t=>{
  const origin=await fixture(t);
  const csrfResponse=await fetch(origin+'/api/intake-session'),csrf=(await csrfResponse.json()).csrf,cookie=csrfResponse.headers.get('set-cookie').split(';')[0];
  const body=JSON.stringify({clientName:'Jane Brown',clientEmail:'Jane@Example.com',telephone:'+1 876 555 0123',bookingReference:'2026-BK-000001',notes:'Graduation photographs'});
  const opts={method:'POST',headers:{Origin:origin,Cookie:cookie,'X-CSRF-Token':csrf,'Idempotency-Key':'gallery-request-1','Content-Type':'application/json'},body};
  const first=await fetch(origin+'/api/gallery-requests',opts);assert.equal(first.status,201);const receipt=await first.json();
  assert.equal(receipt.status,'Pending');assert.match(receipt.requestReference,/^[0-9a-f-]{36}$/i);
  assert.equal((await fetch(origin+'/api/gallery-requests',opts)).status,200);
  const persisted=await fetch(origin+'/api/gallery-requests',{...opts,body:body.replace('Jane Brown','Other Person')});
  assert.equal(persisted.status,409);
  const unauthorized=await fetch(origin+'/api/gallery-requests',{...opts,headers:{...opts.headers,'X-CSRF-Token':'wrong'}});
  assert.equal(unauthorized.status,403);
  const forbidden=await fetch(origin+'/api/gallery-requests',{...opts,headers:{...opts.headers,'Idempotency-Key':'gallery-request-2'},body:JSON.stringify({...JSON.parse(body),clientId:'22222222-2222-4222-8222-222222222222'})});
  assert.equal(forbidden.status,400);
  const keyResponse=await fetch(origin+'/api/v1/admin/integration-keys',{method:'POST',headers:{'X-Site-Provisioning-Token':'test-site-provisioning-token-at-least-32-chars','Content-Type':'application/json'},body:JSON.stringify({name:'External gallery website',scopes:['gallery:access:submit','gallery:access:pull','gallery:access:ack']})});
  assert.equal(keyResponse.status,201);const token=(await keyResponse.json()).secret,auth={Authorization:'Bearer '+token};
  const pending=await fetch(origin+'/api/v1/gallery-access-requests',{headers:auth});assert.equal(pending.status,200);const items=(await pending.json()).items;
  assert.equal(items.length,1);assert.equal(items[0].clientId,null);assert.equal(items[0].galleryId,null);
  assert.equal(items[0].telephone,'+1 876 555 0123');assert.equal(items[0].bookingReference,'2026-BK-000001');
  assert.equal((await fetch(origin+'/api/v1/gallery-access-requests/'+receipt.id+'/ack',{method:'POST',headers:{...auth,'Content-Type':'application/json'},body:'{}'})).status,200);
  assert.equal((await(await fetch(origin+'/api/v1/gallery-access-requests',{headers:auth})).json()).items.length,0);
});

test('real client provider metadata is disabled without configured secrets',async t=>{
 const origin=await fixture(t);
 const response=await fetch(origin+'/api/auth/providers');
 assert.equal(response.status,200);
 assert.deepEqual((await response.json()).providers,[]);
 assert.equal((await fetch(origin+'/api/client-galleries')).status,401);
});
test('private original retrieval needs its own integration credential and honors revocation',async t=>{
 const keys=[{id:'publish',secret:'publisher-012345678901234567890123456789',scopes:['gallery:publish']},
  {id:'original',secret:'original-reader-012345678901234567890123456',scopes:['gallery:original:read']}];
 // Existing fixed integration credentials preserve scope isolation.
 const gallery='11111111-1111-4111-8111-111111111111',client='22222222-2222-4222-8222-222222222222',
 version='33333333-3333-4333-8333-333333333333';
 const pub={Authorization:'Bearer '+keys[0].secret,'Content-Type':'application/json'};
 const envOrigin=await fixture(t,{PUBLIC_API_KEYS_JSON:JSON.stringify(keys)});
 const api=envOrigin+'/api/v1',bytes=Buffer.from([255,216,255,217]);
 assert.equal((await fetch(api+'/galleries',{method:'POST',headers:pub,
  body:JSON.stringify({id:gallery,clientId:client,title:'Secure original test',items:[{versionId:version,fileName:'portrait.jpg'}]})})).status,200);
 assert.equal((await fetch(api+'/galleries/'+gallery+'/media/'+version,{method:'PUT',
  headers:{Authorization:'Bearer '+keys[0].secret,'Content-Type':'image/jpeg'},body:bytes})).status,200);
 assert.equal((await fetch(api+'/galleries/'+gallery+'/publish',{method:'POST',headers:pub,body:'{}'})).status,200);
 const path=api+'/galleries/'+gallery+'/media/'+version+'/original';
 assert.equal((await fetch(path)).status,401);
 assert.equal((await fetch(path,{headers:pub})).status,403);
 const authorized=await fetch(path,{headers:{Authorization:'Bearer '+keys[1].secret}});
 assert.equal(authorized.status,200);
 assert.deepEqual(Buffer.from(await authorized.arrayBuffer()),bytes);
 assert.equal(authorized.headers.get('cache-control'),'private, no-store');
 const originalHeaders={Authorization:'Bearer '+keys[1].secret};
 const ack=await fetch(path.replace(/original$/,'download-ack'),{method:'POST',headers:originalHeaders});
 assert.equal(ack.status,409);
 assert.equal((await ack.json()).code,'transfer_cleanup_disabled');
 const retained=await fetch(path,{headers:originalHeaders});
 assert.deepEqual(Buffer.from(await retained.arrayBuffer()),bytes);
 assert.equal((await fetch(api+'/galleries/'+gallery+'/revoke',{method:'POST',headers:pub,body:'{}'})).status,200);
 assert.equal((await fetch(path,{headers:{Authorization:'Bearer '+keys[1].secret}})).status,404);
});
test('gallery access expires from first publication without deleting photographs',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'studio-gallery-expiry-'));
 const dbPath=join(directory,'intake.sqlite');
 const secret='gallery-expiry-test-credential-only-01234567890';
 const origin=await fixture(t,{INTAKE_DB_PATH:dbPath,PUBLIC_GALLERY_ACCESS_DAYS:'30',
  PUBLIC_API_KEYS_JSON:JSON.stringify([{id:'gallery-test',secret,scopes:['gallery:publish','gallery:original:read']}])});
 t.after(()=>rmSync(directory,{recursive:true,force:true}));
 const publication='11111111-1111-4111-8111-111111111111',client='22222222-2222-4222-8222-222222222222',
  version='33333333-3333-4333-8333-333333333333';
 const galleries=origin+'/api/v1/galleries',gallery=galleries+'/'+publication,media=gallery+'/media/'+version;
 const headers={Authorization:'Bearer '+secret,'Content-Type':'application/json'};
 const publish=()=>fetch(gallery+'/publish',{method:'POST',headers,body:'{}'});
 assert.equal((await fetch(galleries,{method:'POST',headers,
  body:JSON.stringify({id:publication,clientId:client,title:'Gallery access test',items:[{versionId:version,fileName:'portrait.jpg'}]})})).status,200);
 assert.equal((await fetch(media,{method:'PUT',headers:{...headers,'Content-Type':'image/jpeg'},
  body:Buffer.from([255,216,255,217])})).status,200);
 assert.equal((await publish()).status,200);
 const db=new DatabaseSync(dbPath);
 t.after(()=>db.close());
 const readGallery=()=>JSON.parse(db.prepare('select payload from galleries where id=?').get(publication).payload);
 const expiry=readGallery().expiresAt;
 assert.ok(Date.parse(expiry)>Date.now()+29*86400000);
 assert.equal((await publish()).status,200);
 assert.equal(readGallery().expiresAt,expiry);
 const expired={...readGallery(),expiresAt:'2000-01-01T00:00:00.000Z'};
 db.prepare('update galleries set payload=? where id=?').run(JSON.stringify(expired),publication);
 assert.equal((await fetch(media+'/original',{headers})).status,404);
 assert.equal((await publish()).status,409);
 assert.equal(db.prepare('select count(*) as count from media where gallery_id=?').get(publication).count,1);
});
test('linked customers download only versions in a fresh outbound delivery grant',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'studio-download-test-'));
 const dbPath=join(directory,'intake.sqlite'), secret=randomBytes(32).toString('hex');
 const gallery='11111111-1111-4111-8111-111111111111',client='22222222-2222-4222-8222-222222222222',
  version='33333333-3333-4333-8333-333333333333',nextVersion='55555555-5555-4555-8555-555555555555';
 const origin=await fixture(t,{INTAKE_DB_PATH:dbPath,
  PUBLIC_API_KEYS_JSON:JSON.stringify([{id:'gallery-publisher',secret,scopes:['gallery:publish','gallery:delivery:publish']}])});
 const store=new IntakeStore(dbPath);
 t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
 const signedIn=(subject,clientId)=>{
  const link=store.createClientLinkChallenge(clientId);
  store.redeemClientLinkChallenge(link.code,'google',subject);
  const token=randomBytes(32).toString('hex');
  store.db.prepare('INSERT INTO client_auth_sessions VALUES(?,?,?,?,?,?)')
   .run(createHash('sha256').update(token).digest('hex'),'google',subject,'Test client',null,Date.now()+60000);
  return {Cookie:'bryans_client_session='+token};
 };
 const owner=signedIn('gallery-owner',client);
 const other=signedIn('different-customer','44444444-4444-4444-8444-444444444444');
 const root=origin+'/api/v1/galleries',published=root+'/'+gallery;
 const headers={Authorization:'Bearer '+secret,'Content-Type':'application/json'};
 assert.equal((await fetch(root,{method:'POST',headers,body:JSON.stringify({id:gallery,clientId:client,title:'Signed delivery',sessionDate:'2026-11-20',
  items:[{versionId:version,fileName:'portrait.jpg'},{versionId:nextVersion,fileName:'another.jpg'}]})})).status,200);
 const photo=Buffer.from([255,216,255,217]);
 assert.equal((await fetch(published+'/media/'+version,{method:'PUT',headers:{...headers,'Content-Type':'image/jpeg'},body:photo})).status,200);
 assert.equal((await fetch(published+'/media/'+nextVersion,{method:'PUT',headers:{...headers,'Content-Type':'image/jpeg'},body:photo})).status,200);
 assert.equal((await fetch(published+'/publish',{method:'POST',headers,body:'{}'})).status,200);
 const page=origin+'/api/galleries/'+gallery;
 const download=page+'/items/'+version+'/download';
 assert.equal((await fetch(download)).status,401);
 assert.equal((await fetch(download,{headers:other})).status,404);
 assert.equal((await fetch(page+'/selections/'+nextVersion,{method:'PUT',
  headers:{...owner,Origin:origin,'Content-Type':'application/json'},body:'{"selected":true}'})).status,200);
 const firstPage=await (await fetch(page+'?limit=1',{headers:owner})).json();
 assert.deepEqual(firstPage.items.map(item=>item.versionId),[version]);
 assert.deepEqual(firstPage.selectedVersions,[nextVersion]);
 assert.equal(firstPage.nextCursor,version);
 const secondPage=await (await fetch(page+'?limit=1&after='+version,{headers:owner})).json();
 assert.deepEqual(secondPage.items.map(item=>item.versionId),[nextVersion]);
 assert.equal(secondPage.items[0].selected,true);
 assert.equal(secondPage.nextCursor,null);
 assert.equal((await fetch(page+'?after='+client,{headers:owner})).status,400);
 assert.equal((await fetch(download,{headers:owner})).status,403);
 const grant=(generation,versionIds,expiresAt=new Date(Date.now()+90_000).toISOString())=>fetch(published+'/delivery-grant',{
  method:'PUT',headers,body:JSON.stringify({clientId:client,generation,versionIds,expiresAt})});
 assert.equal((await grant(1,[nextVersion])).status,200);
 assert.equal((await fetch(download,{headers:owner})).status,403);
 const originalExpiry=new Date(Date.now()+90_000).toISOString();
 assert.equal((await grant(2,[version,nextVersion],originalExpiry)).status,200);
 assert.equal((await grant(2,[version],originalExpiry)).status,409);
 assert.equal((await (await fetch(page,{headers:owner})).json()).finalDeliveryAvailable,true);
 const response=await fetch(download,{headers:owner});
 assert.equal(response.status,200);
 assert.equal(response.headers.get('cache-control'),'private, no-store');
 assert.deepEqual(Buffer.from(await response.arrayBuffer()),photo);
 const archive=page+'/download';
 assert.equal((await fetch(archive)).status,401);
 assert.equal((await fetch(archive,{headers:other})).status,404);
 const bundle=await fetch(archive,{headers:owner});
 assert.equal(bundle.status,200);
 assert.equal(bundle.headers.get('content-type'),'application/zip');
 const zip=Buffer.from(await bundle.arrayBuffer());
 assert.equal(zip.readUInt32LE(),0x04034b50);
 assert.ok(zip.includes(Buffer.from('Photograph-1.jpg'))&&zip.includes(Buffer.from('Photograph-2.jpg')));
 const settings={title:'Family Portraits',coverVersionId:nextVersion,coverPosition:'top',photoOrder:[nextVersion,version],
  collectionOrder:[],downloadsAllowed:false,expiresAt:new Date(Date.now()+86400000).toISOString()};
 const configure=(clientId,values,auth=headers)=>fetch(published+'/presentation',{method:'POST',headers:auth,
  body:JSON.stringify({clientId,settings:values})});
 assert.equal((await configure(client,settings,{'Content-Type':'application/json'})).status,401);
 assert.equal((await configure(version,settings)).status,404);
 assert.equal((await configure(client,{...settings,coverVersionId:gallery})).status,400);
 assert.equal((await configure(client,{...settings,photoOrder:[version,version]})).status,400);
 assert.equal((await configure(client,settings)).status,200);
 const configured=await (await fetch(page+'?limit=1',{headers:owner})).json();
 assert.equal(configured.title,'Family Portraits');
 assert.equal(configured.coverVersionId,nextVersion);
 assert.equal(configured.coverPosition,'top');
 assert.equal(configured.items[0].versionId,nextVersion);
 assert.equal(configured.finalDeliveryAvailable,false);
 const status=clientId=>fetch(root+'/status',{method:'POST',headers,body:JSON.stringify({clientId,ids:[gallery]})});
 const [metadata]=await (await status(client)).json();
 assert.equal(metadata.title,settings.title);
 assert.equal(metadata.coverVersionId,nextVersion);
 assert.equal(metadata.expiresAt,settings.expiresAt);
 assert.equal(metadata.sessionDate,'2026-11-20');
 assert.deepEqual(await (await status(version)).json(),[]);
 const wrongWithdrawal=await fetch(published+'/revoke',{method:'POST',headers,body:JSON.stringify({clientId:version})});
 assert.equal(wrongWithdrawal.status,404);

 assert.equal((await fetch(archive,{headers:owner})).status,403);
 assert.equal((await fetch(download,{headers:owner})).status,403);
 assert.equal((await configure(client,{...settings,downloadsAllowed:true})).status,200);
 assert.equal((await grant(3,[])).status,200);
 assert.deepEqual(await (await grant(2,[version,nextVersion],originalExpiry)).json(),{applied:false});
 assert.equal((await fetch(download,{headers:owner})).status,403);
 assert.equal((await (await fetch(page,{headers:owner})).json()).finalDeliveryAvailable,false);
});
test('production refuses to start if mock gallery checkout is configured',()=>{
 assert.throws(()=>createServer({SESSION_SECRET:'test-only-session-secret-at-least-32-chars',
  NODE_ENV:'production',PUBLIC_ALLOWED_HOSTS:'web.bryanstudiosltd.com,api.bryanstudiosltd.com',
  STUDIO_GALLERY_API_ORIGIN:'https://studio.example.test',STUDIO_GALLERY_API_CLIENT:'demo',
  STUDIO_GALLERY_API_SECRET:'test-only-checkout-secret-at-least-32-chars',
  STUDIO_MOCK_GALLERY_PUBLICATION:'11111111-1111-4111-8111-111111111111'}),
  /Mock gallery checkout requires a non-production site/);
});
test('production hostnames require an explicit allowlist',()=>{
 assert.throws(()=>createServer({SESSION_SECRET:'test-only-session-secret-at-least-32-chars',
  NODE_ENV:'production',PUBLIC_WEB_ORIGIN:'https://web.bryanstudiosltd.com',INTAKE_DB_PATH:':memory:'}),
  /PUBLIC_ALLOWED_HOSTS/);
 const server=createServer({SESSION_SECRET:'test-only-session-secret-at-least-32-chars',
  NODE_ENV:'production',PUBLIC_WEB_ORIGIN:'https://web.bryanstudiosltd.com',
  PUBLIC_ALLOWED_HOSTS:'web.bryanstudiosltd.com,api.bryanstudiosltd.com',INTAKE_DB_PATH:':memory:'});
 server.emit('close');
});
test('public booking is durably saved without calling internal Studio and replays safely',async t=>{
 const origin=await fixture(t,{PUBLIC_DEMO_MODE:'false'}),session=await fetch(`${origin}/api/intake-session`),csrf=(await session.json()).csrf,cookie=session.headers.get('set-cookie').split(';')[0];
 const catalog=await publishTestBooking(origin),body=JSON.stringify({clientName:'Test Client',clientEmail:'client@example.test',sessionTypeId:'portrait',catalogRevision:catalog.revision,slotId:'bk-1',locationCode:'BK'});
 const options={method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json','X-CSRF-Token':csrf,'Idempotency-Key':'booking-1'},body};
 const first=await fetch(`${origin}/api/bookings`,options),receipt=await first.json();assert.equal(first.status,201);assert.match(receipt.intakeReference,/^\d{4}-BK-\d{6}$/);
 const replay=await(await fetch(`${origin}/api/bookings`,options)).json();assert.equal(receipt.id,replay.id);assert.equal(receipt.accessToken,replay.accessToken);
 const noAccess=await fetch(`${origin}/api/bookings/${receipt.id}`);assert.equal(noAccess.status,404);
 const status=await(await fetch(`${origin}/api/bookings/${receipt.id}`,{headers:{'X-Intake-Token':receipt.accessToken}})).json();assert.equal(status.importStatus,'Pending');
 assert.equal(receipt.requiredDepositMinor,5000);assert.equal((await fetch(`${origin}/api/v1/booking/availability?from=2099-01-01&to=2099-01-01&locationCode=BK&sessionTypeId=portrait`)).status,200);
 const conflict=await fetch(`${origin}/api/bookings`,{...options,body:body.replace('Test Client','Other Client')});assert.equal(conflict.status,409);
});
test('API hostname advertises Aegis.Studio while the web hostname keeps its branding', async t => {
  const origin = await fixture(t, {
    PUBLIC_API_HOST: '127.0.0.1',
    PUBLIC_WEB_HOST: 'localhost',
    PUBLIC_ALLOWED_HOSTS: '127.0.0.1,localhost'
  });
  const api = await fetch(origin);
  assert.equal(api.status, 200);
  assert.deepEqual(await api.json(), { service: 'Aegis.Studio API', status: 'available' });

  const health = await fetch(origin + '/health');
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok');

  const openapi = await fetch(origin + '/api/v1/openapi.json');
  assert.equal(openapi.status, 200);
  const document = await openapi.json();
  assert.equal(document.info.title, 'Aegis.Studio Public Site API');
  assert.equal(document.servers[0].url, '/api/v1');

  const site = await fetch(origin.replace('127.0.0.1', 'localhost'));
  assert.equal(site.status, 200);
  assert.match(await site.text(), /<title>Bryan’s Studios — More Than Photographs<\/title>/);
});

test('serves standalone client assets and an operational health endpoint', async t => {
  const origin = await fixture(t);
  assert.equal((await fetch(`${origin}/health`)).status, 200);
  assert.match(await (await fetch(origin)).text(), /Client Galleries/);
  assert.equal((await fetch(`${origin}/styles.css`)).headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal((await fetch(`${origin}/app.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
});
test('public photography is self-contained and restricted to the curated asset directory', async t => {
  const origin = await fixture(t);
  const html = await (await fetch(origin)).text();
  const images = [...new Set([...html.matchAll(/(?:src|srcset)="([^" ]+)"/g)]
    .map(match => match[1]).filter(path => path.startsWith('/assets/photography/')))];
  assert.equal(images.length, 5);
  for (const path of images) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type'), 'image/webp');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.length > 1000 && bytes.length < 200_000, path);
    const metadata = await sharp(bytes).metadata();
    assert.equal(metadata.format, 'webp', path);
    assert.ok(metadata.width >= 400 && metadata.height >= 500, path);
    assert.equal(metadata.exif, undefined, path);
    assert.equal(metadata.xmp, undefined, path);
    // Decode the complete image, rather than accepting only a valid header.
    await sharp(bytes).raw().toBuffer();
  }
  assert.equal((await fetch(origin + '/assets/brand.svg')).headers.get('content-type'), 'image/svg+xml');
  assert.equal((await fetch(origin + '/assets/photography/missing.webp')).status, 404);
  assert.equal((await fetch(origin + '/assets/photography/server.mjs')).status, 404);
  assert.equal((await fetch(origin + '/assets/photography/%2e%2e%2f%2e%2e%2fserver.mjs')).status, 404);
});
test('server integrations do not require Origin and scopes isolate submission from polling and payment',async t=>{
 const keys=[{id:'external',secret:'external-test-secret-01234567890123456789',scopes:['intake:submit']},{id:'studio',secret:'studio-test-secret-01234567890123456789',scopes:['intake:pull','intake:ack']},{id:'other',secret:'other-test-secret-01234567890123456789',scopes:['intake:submit']}];
 const origin=await fixture(t,{PUBLIC_API_KEYS_JSON:JSON.stringify(keys)}),base=origin+'/api/v1';
 const response=await fetch(base+'/intakes',{method:'POST',headers:{Authorization:'Bearer '+keys[0].secret,'Idempotency-Key':'api-1','Content-Type':'application/json'},body:JSON.stringify({kind:'Inquiry',clientName:'Test Client'})});assert.equal(response.status,201);const receipt=await response.json();
 assert.equal((await fetch(base+'/changes',{headers:{Authorization:'Bearer '+keys[0].secret}})).status,403);
 assert.equal((await fetch(base+'/intakes/'+receipt.id,{headers:{Authorization:'Bearer '+keys[2].secret}})).status,404);
 const feed=await(await fetch(base+'/changes',{headers:{Authorization:'Bearer '+keys[1].secret}})).json();assert.equal(feed.items.length,1);
 const ack=await fetch(base+'/intakes/'+receipt.id+'/ack',{method:'POST',headers:{Authorization:'Bearer '+keys[1].secret,'Content-Type':'application/json'},body:'{"revision":1,"reviewStatus":"AwaitingReview"}'});assert.equal(ack.status,200);
 const status=await(await fetch(base+'/intakes/'+receipt.id,{headers:{Authorization:'Bearer '+keys[0].secret}})).json();assert.equal(status.importStatus,'Imported');
 const payment=await fetch(base+'/intakes/'+receipt.id+'/payments',{method:'POST',headers:{Authorization:'Bearer '+keys[0].secret,'Content-Type':'application/json'},body:'{}'});assert.equal(payment.status,403);
});
test('server provisions one-time integration keys, enforces scopes, and revokes them', async t => {
  const provisioning='provisioning-secret-that-is-long-enough-for-tests';
  const origin=await fixture(t,{PUBLIC_API_PROVISIONING_TOKEN:provisioning});
  const adminHeaders={'X-Site-Provisioning-Token':provisioning,'Content-Type':'application/json'};
  const denied=await fetch(`${origin}/api/v1/admin/integration-keys`);
  assert.equal(denied.status,401);
  const created=await fetch(`${origin}/api/v1/admin/integration-keys`,{method:'POST',headers:adminHeaders,body:JSON.stringify({name:'Booking website',scopes:['intake:submit']})});
  assert.equal(created.status,201);
  const key=await created.json();assert.match(key.secret,/^[A-Za-z0-9_-]{40,}$/);assert.equal(key.name,'Booking website');
  const listed=await(await fetch(`${origin}/api/v1/admin/integration-keys`,{headers:adminHeaders})).json();
  assert.equal(listed.items.length,1);assert.equal('secret' in listed.items[0],false);assert.equal('secret_hash' in listed.items[0],false);
  const catalog=await publishTestBooking(origin,provisioning),booking={kind:'Booking',clientName:'Test Client',clientEmail:'test@example.invalid',sessionType:'Portrait',sessionTypeId:'portrait',catalogRevision:catalog.revision,slotId:'bk-1',locationCode:'BK'};
  const submission=await fetch(`${origin}/api/v1/intakes`,{method:'POST',headers:{Authorization:`Bearer ${key.secret}`,'Idempotency-Key':'one','Content-Type':'application/json'},body:JSON.stringify(booking)});
  assert.equal(submission.status,201);
  const galleryScope=await fetch(`${origin}/api/v1/changes`,{headers:{Authorization:`Bearer ${key.secret}`}});
  assert.equal(galleryScope.status,403);
  const revoked=await fetch(`${origin}/api/v1/admin/integration-keys/${key.id}`,{method:'DELETE',headers:{'X-Site-Provisioning-Token':provisioning}});
  assert.equal(revoked.status,200);
  const afterRevoke=await fetch(`${origin}/api/v1/intakes`,{method:'POST',headers:{Authorization:`Bearer ${key.secret}`,'Idempotency-Key':'two','Content-Type':'application/json'},body:JSON.stringify(booking)});
  assert.equal(afterRevoke.status,401);
});

test('client proofs can be provisioned but not redeemed without verified sign-in',async t=>{
 const provision='client-link-provisioning-secret-long-enough',client='22222222-2222-4222-8222-222222222222';
 const origin=await fixture(t,{PUBLIC_DEMO_MODE:'false',PUBLIC_API_PROVISIONING_TOKEN:provision}),api=origin+'/api/v1';
 const keyResponse=await fetch(api+'/admin/integration-keys',{method:'POST',headers:{'X-Site-Provisioning-Token':provision,'Content-Type':'application/json'},body:JSON.stringify({name:'Client Link Admin',scopes:['client:link']})});
 const token=(await keyResponse.json()).secret,headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
 const created=await fetch(api+'/admin/client-link-proofs',{method:'POST',headers,body:JSON.stringify({clientId:client})});
 assert.equal(created.status,201);const proof=await created.json();assert.ok(proof.code);
 assert.equal((await fetch(origin+'/api/v1/client-link-proofs/redeem',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({code:proof.code})})).status,401);
 const status=await(await fetch(api+'/admin/client-link-proofs/'+proof.id,{headers})).json();
 assert.equal(status.status,'Pending');assert.equal('code' in status,false);
});

test('quotation exchange serves private revisions and durably records one decision without a Studio HTTP connection', async t => {
  const origin = await fixture(t);
  const provision = await fetch(origin + '/api/v1/admin/integration-keys', {
    method: 'POST',
    headers: { 'X-Site-Provisioning-Token': 'test-site-provisioning-token-at-least-32-chars', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Studio quotation worker',
      scopes: ['quotations:publish', 'quotations:decisions:pull', 'quotations:decisions:ack'] })
  });
  assert.equal(provision.status, 201);
  const integration = { Authorization: 'Bearer ' + (await provision.json()).secret, 'Content-Type': 'application/json' };
  const token = randomBytes(32).toString('hex');
  const capability = { Authorization: 'Bearer ' + token };
  const series = '6afa80e0-55b9-4fdf-bda6-f522c5746e96';
  const quoteId = '6e2b529b-deb1-47b0-a258-522938a95592';
  const path = origin + '/api/v1/quotation-publications/' + series;
  const customer = origin + '/api/customer-quotation';
  const decisions = origin + '/api/v1/quotation-decisions';
  const pdf = Buffer.from('%PDF-1.4\nquotation fixture');
  const view = { revision: 1, reference: 'Q-17', status: 'AwaitingAcceptance', currency: 'JMD', lines: [], taxes: [] };
  const publication = { quoteId, revision: 1, editVersion: 3,
    grantHash: createHash('sha256').update(token).digest('hex'),
    observedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(), view, pdf: pdf.toString('base64') };
  const put = value => fetch(path, { method: 'PUT', headers: integration, body: JSON.stringify(value) });
  const decide = decision => fetch(customer + '/decision', { method: 'POST',
    headers: { ...capability, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ decision }) });

  assert.equal((await fetch(path, { method: 'PUT', headers: capability, body: JSON.stringify(publication) })).status, 401);
  assert.equal((await put(publication)).status, 200);
  assert.equal((await put(publication)).status, 200);
  assert.equal((await put({ ...publication, view: { ...view, currency: 'USD' } })).status, 409);
  assert.equal((await fetch(origin + '/quotation/')).status, 200);
  assert.equal((await fetch(customer)).status, 404);
  assert.deepEqual(await (await fetch(customer, { headers: capability })).json(), view);
  const download = await fetch(customer + '/pdf', { headers: capability });
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), pdf);
  assert.equal((await fetch(customer + '/decision', { method: 'POST', headers: capability })).status, 403);

  const posted = await decide('accept');
  assert.equal(posted.status, 202);
  assert.deepEqual(await posted.json(), { ...view, decisionStatus: 'Pending' });
  assert.equal((await decide('accept')).status, 202);
  assert.equal((await decide('decline')).status, 409);
  const pending = (await (await fetch(decisions, { headers: integration })).json()).items;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].grantHash, publication.grantHash);
  assert.equal(pending[0].editVersion, publication.editVersion);
  const ack = (outcome, view) => fetch(decisions + '/' + pending[0].id + '/ack',
    { method: 'POST', headers: integration, body: JSON.stringify({ outcome, view }) });
  assert.equal((await ack('applied', { ...view, status: 'Declined' })).status, 400);
  const accepted = { ...view, status: 'Accepted' };
  assert.equal((await ack('applied', accepted)).status, 200);
  assert.equal((await ack('applied', accepted)).status, 200);
  assert.equal((await ack('rejected')).status, 409);
  assert.deepEqual((await (await fetch(decisions, { headers: integration })).json()).items, []);
  assert.deepEqual(await (await fetch(customer, { headers: capability })).json(), accepted);

  assert.equal((await put({ quoteId, revision: 1, editVersion: 4 })).status, 200);
  assert.deepEqual(await (await put(publication)).json(), { applied: false });
  assert.equal((await fetch(customer + '/pdf', { headers: capability })).status, 404);
});

test('staff opens the real proof gallery with a single-use, read-only grant scoped to one publication',async t=>{
 const secret='test-gallery-publisher-at-least-32-characters';
 const folder=mkdtempSync(join(tmpdir(),'studio-preview-grant-'));
 const databasePath=join(folder,'intake.sqlite');
 const origin=await fixture(t,{INTAKE_DB_PATH:databasePath,PUBLIC_WATERMARK_PROCESSING_ENABLED:'true',
  PUBLIC_API_KEYS_JSON:JSON.stringify([{id:'publisher',secret,scopes:['gallery:publish']}])});
 t.after(()=>rmSync(folder,{recursive:true,force:true}));
 const id='40000000-0000-4000-8000-000000000001',other='40000000-0000-4000-8000-000000000002';
 const client='50000000-0000-4000-8000-000000000001',version='60000000-0000-4000-8000-000000000001';
 const integration={Authorization:'Bearer '+secret,'Content-Type':'application/json'};
 const post=(path,body,headers=integration)=>fetch(origin+path,{method:'POST',headers,body:JSON.stringify(body)});
 const api='/api/v1/galleries',staff='/staff-gallery/'+id+'/',customer='/api/galleries/'+id;
 for(const galleryId of [id,other]){
  assert.equal((await post(api,{id:galleryId,clientId:client,title:'Synthetic proofs',items:[{versionId:version,fileName:'demo.png'}]})).status,200);
 }
 const grant=staged=>post(api+'/'+id+'/staff-grant',{clientId:client,staged});
 const browser={Origin:origin,'Content-Type':'application/json'};
 const pending=await grant(true);
 assert.equal(pending.status,409);
 assert.equal((await pending.json()).code,'preview_media_pending');
 const image=await sharp({create:{width:160,height:160,channels:3,background:'#cdf'}}).png().toBuffer();
 const upload=await fetch(origin+api+'/'+id+'/media/'+version,{method:'PUT',
  headers:{...integration,'Content-Type':'image/png'},body:image});
 assert.equal(upload.status,200);
 assert.equal((await post(api+'/'+id+'/staff-grant',{clientId:client,staged:true},browser)).status,401);
 assert.equal((await post(api+'/'+id+'/staff-grant',{clientId:other,staged:true})).status,404);
 const stagedToken=(await (await grant(true)).json()).token;
 const exchange=token=>post(staff+'authorize',{token},browser);
 const expiredToken=(await (await grant(true)).json()).token;
 const grants=new DatabaseSync(databasePath);
 grants.prepare('UPDATE gallery_staff_grants SET expires=0 WHERE hash=?').run(createHash('sha256').update(expiredToken).digest('hex'));
 grants.close();
 const expiredGrant=await exchange(expiredToken);
 assert.equal(expiredGrant.status,401);
 assert.equal((await expiredGrant.json()).code,'staff_preview_expired');
 assert.equal((await post('/staff-gallery/'+other+'/authorize',{token:stagedToken},browser)).status,401);
 const stagedSession=(await exchange(stagedToken)).headers.get('set-cookie').split(';')[0];
 const read=(path,cookie=stagedSession)=>fetch(origin+path,{headers:{Cookie:cookie}});
 assert.equal((await read(staff+'api')).status,200);
 assert.equal((await read(customer)).status,401);
 assert.equal((await exchange(stagedToken)).status,401);
 const status=async()=> (await (await post(api+'/status',{clientId:client,ids:[id]})).json())[0];
 assert.equal((await status()).state,'Staged');
 assert.equal((await status()).previewsReady,true);
 assert.equal((await post(api+'/'+id+'/publish',{})).status,200);
 assert.equal((await read(staff+'api')).status,401);
 const metadata=await status();
 assert.equal(metadata.state,'Published');
 assert.ok(Date.parse(metadata.publishedAtUtc)>0);
 assert.equal(metadata.photoCount,1);
 const liveToken=(await (await grant(false)).json()).token;
 const liveSession=(await exchange(liveToken)).headers.get('set-cookie').split(';')[0];
 const shell=await read(staff,liveSession);
 assert.match(await shell.text(),/id="gallery-grid"/);
 assert.equal(shell.headers.get('referrer-policy'),'no-referrer');
 const page=await (await read(staff+'api',liveSession)).json();
 assert.equal(page.title,'Synthetic proofs');
 assert.equal(page.finalDeliveryAvailable,false);
 assert.equal(page.staffPreview,false);
 assert.equal(page.items[0].versionId,version);
 assert.equal((await read(staff+'api/items/'+version+'/thumbnail',liveSession)).status,200);
 assert.equal((await read(staff+'api/items/'+version+'/download',liveSession)).status,404);
 assert.equal((await read('/staff-gallery/'+other+'/api',liveSession)).status,401);
 assert.equal((await read(customer,liveSession)).status,401);
 assert.equal((await post(staff+'api/selections/submit',{}, {...browser,Cookie:liveSession})).status,404);
 assert.equal((await post(api+'/'+id+'/revoke',{})).status,200);
 assert.equal((await status()).state,'Revoked');
 assert.equal((await read(staff+'api',liveSession)).status,401);
});


test('demo-only gallery preview cannot be promoted to a customer publication',async t=>{
 const secret='test-demo-gallery-publisher-at-least-32-characters';
 const origin=await fixture(t,{PUBLIC_STUDIO_DEMO_PREVIEW_ENABLED:'true',PUBLIC_WATERMARK_PROCESSING_ENABLED:'true',
  PUBLIC_API_KEYS_JSON:JSON.stringify([{id:'publisher',secret,scopes:['gallery:publish']}])});
 const id='40000000-0000-4000-8000-000000000011',clientId='50000000-0000-4000-8000-000000000011',versionId='60000000-0000-4000-8000-000000000011';
 const auth={Authorization:'Bearer '+secret,'Content-Type':'application/json'};
 const api='/api/v1/galleries';
 const post=(path,body)=>fetch(origin+path,{method:'POST',headers:auth,body:JSON.stringify(body)});
 const metadata={id,clientId,title:'Demo-only proofs',items:[{versionId,fileName:'demo.png'}],previewOnly:true};
 assert.equal((await post(api,metadata)).status,200);
 const image=await sharp({create:{width:160,height:160,channels:3,background:'#cdf'}}).png().toBuffer();
 assert.equal((await fetch(origin+api+'/'+id+'/media/'+versionId,{method:'PUT',headers:{...auth,'Content-Type':'image/png'},body:image})).status,200);
 assert.equal((await post(api+'/'+id+'/staff-grant',{clientId,staged:true})).status,201);
 assert.equal((await post(api+'/'+id+'/staff-grant',{clientId,staged:false})).status,404);
 assert.equal((await post(api,{...metadata,previewOnly:false})).status,409);
 assert.equal((await post(api+'/'+id+'/publish',{})).status,409);
});

test('gallery commerce exchanges the verified client cart and authorizes paid files without inbound Studio requests',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'studio-purchase-test-'));
 const dbPath=join(directory,'intake.sqlite'), secret=randomBytes(32).toString('hex');
 const gallery='11111111-1111-4111-8111-111111111111', client='22222222-2222-4222-8222-222222222222';
 const first='33333333-3333-4333-8333-333333333333', second='55555555-5555-4555-8555-555555555555';
 const order='66666666-6666-4666-8666-666666666666', otherId='44444444-4444-4444-8444-444444444444';
 let paid=false, uploaded, seen=[];
 const origin=await fixture(t,{INTAKE_DB_PATH:dbPath,STUDIO_GALLERY_COMMERCE_ENABLED:'true',
  PUBLIC_API_KEYS_JSON:JSON.stringify([{id:'publisher',secret,scopes:['gallery:publish','sandbox:commerce:pull','sandbox:commerce:ack']}])});
 const exchangeHeaders={Authorization:'Bearer '+secret,'Content-Type':'application/json'};
 const exchange=origin+'/api/v1/sandbox-commerce/events';
 let working=false;
 const timer=setInterval(async()=>{
  if(working)return;
  working=true;
  try {
   const {items}=await (await fetch(exchange,{headers:exchangeHeaders})).json();
   for(const event of items){
    assert.equal(event.publicationId,gallery);
    assert.equal(event.clientId,client);
    seen.push(event);
    let status=200,body={enabled:true,products:[],eligibleVersions:[first,second],orders:[]};
    if(event.kind==='cart'){
     uploaded=event.payload;
     body={id:order,status:'Open'};
    }
    if(event.kind==='downloads'){
     const version=event.payload.version;
     body=paid ? {versions:version?[first,second].filter(id=>id===version):[first,second],
      authorizedUntil:new Date(Date.now()+20_000).toISOString()} : {message:'Payment required.'};
     status=paid?200:403;
    }
    const ack=await fetch(exchange+'/'+event.id+'/ack',{method:'POST',headers:exchangeHeaders,
     body:JSON.stringify({status,body,observedAt:new Date().toISOString()})});
    assert.equal(ack.status,200);
   }
  }finally{working=false;}
 },20);
 t.after(()=>clearInterval(timer));
 const store=new IntakeStore(dbPath);
 t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
 const signIn=(subject,id)=>{
  const proof=store.createClientLinkChallenge(id);
  store.redeemClientLinkChallenge(proof.code,'google',subject);
  const token=randomBytes(32).toString('hex');
  store.db.prepare('INSERT INTO client_auth_sessions VALUES(?,?,?,?,?,?)')
   .run(createHash('sha256').update(token).digest('hex'),'google',subject,'Test client','verified@example.invalid',Date.now()+60000);
  return {Cookie:'bryans_client_session='+token};
 };
 const owner=signIn('gallery-owner',client),other=signIn('different-customer',otherId);
 const headers={Authorization:'Bearer '+secret,'Content-Type':'application/json'};
 const galleries=origin+'/api/v1/galleries',publication=galleries+'/'+gallery;
 assert.equal((await fetch(galleries,{method:'POST',headers,body:JSON.stringify({id:gallery,clientId:client,title:'Gallery commerce test',
  items:[{versionId:first,fileName:'portrait.jpg'},{versionId:second,fileName:'family.jpg'}]})})).status,200);
 const photo=Buffer.from([255,216,255,217]);
 for(const version of [first,second])
  assert.equal((await fetch(publication+'/media/'+version,{method:'PUT',headers:{...headers,'Content-Type':'image/jpeg'},body:photo})).status,200);
 assert.equal((await fetch(publication+'/publish',{method:'POST',headers,body:'{}'})).status,200);

 const shop=origin+'/api/galleries/'+gallery+'/store';
 assert.equal((await fetch(shop)).status,401);
 assert.equal((await fetch(shop,{headers:other})).status,404);
 assert.equal(seen.length,0);
 const checkout=await fetch(shop+'/orders',{method:'POST',headers:{...owner,Origin:origin,'Content-Type':'application/json'},
  body:JSON.stringify({id:order,email:'forged@example.invalid',lines:[{versionId:first,productId:order,quantity:1}]})});
 assert.equal(checkout.status,200);
 assert.equal(uploaded.email,'verified@example.invalid');
 const download=shop+'/orders/'+order+'/download';
 assert.equal((await fetch(download+'?version='+second,{headers:owner})).status,403);
 paid=true;
 const single=await fetch(download+'?version='+first,{headers:owner});
 assert.equal(single.status,200);
 assert.deepEqual(Buffer.from(await single.arrayBuffer()),photo);
 const archive=await fetch(download,{headers:owner});
 assert.equal(archive.status,200);
 assert.equal(archive.headers.get('content-type'),'application/zip');
 const zipped=Buffer.from(await archive.arrayBuffer());
 assert.ok(zipped.includes(Buffer.from('Photograph-1.jpg'))&&zipped.includes(Buffer.from('Photograph-2.jpg')));
 assert.ok(seen.some(event=>event.kind==='downloads'&&event.payload.version===first));
 assert.ok(seen.some(event=>event.kind==='downloads'&&event.payload.version===second));
 assert.equal((await fetch(download+'?version='+otherId,{headers:owner})).status,404);
 assert.equal((await fetch(download,{headers:other})).status,404);
 const returned=await fetch(origin+'/gallery-payment-return/'+gallery+'?status=success&transaction_id=untrusted',{redirect:'manual'});
 assert.equal(returned.status,303);
 assert.equal(returned.headers.get('location'),'/?gallery='+gallery+'&paymentReturn=1#galleries');
 assert.equal((await fetch(publication+'/revoke',{method:'POST',headers,body:'{}'})).status,200);
 assert.equal((await fetch(download,{headers:owner})).status,404);
});

test('gallery sandbox commerce cannot start in a production Public Site',()=>{
 assert.throws(()=>createServer({SESSION_SECRET:'test-only-session-secret-at-least-32-chars',
  NODE_ENV:'production',PUBLIC_ALLOWED_HOSTS:'web.bryanstudiosltd.com,api.bryanstudiosltd.com',
  STUDIO_GALLERY_API_ORIGIN:'https://studio.example.test',STUDIO_GALLERY_API_CLIENT:'sandbox',
  STUDIO_GALLERY_API_SECRET:'test-only-checkout-secret-at-least-32-chars',
  STUDIO_GALLERY_COMMERCE_ENABLED:'true'}),/isolated site/);
});

test('private favourites lists migrate selections, protect notes, and submit independent immutable revisions', async t=>{
  const directory=mkdtempSync(join(tmpdir(),'studio-gallery-proof-'));
  const dbPath=join(directory,'site.sqlite');
  const provision='test-site-provisioning-token-at-least-32-chars';
  const origin=await fixture(t,{INTAKE_DB_PATH:dbPath});
  const store=new IntakeStore(dbPath);
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  const gallery='11111111-1111-4111-8111-111111111111', client='22222222-2222-4222-8222-222222222222';
  const version='33333333-3333-4333-8333-333333333333', otherClient='44444444-4444-4444-8444-444444444444';
  const albums='55555555-5555-4555-8555-555555555555', prints='66666666-6666-4666-8666-666666666666';
  const galleryPayload={id:gallery,clientId:client,title:'Portraits',items:[{versionId:version,fileName:'=Portrait, "one".jpg'}]};
  store.stageGallery(galleryPayload);
  store.db.prepare('UPDATE galleries SET payload=? WHERE id=?').run(JSON.stringify({...galleryPayload,published:true}),gallery);
  store.db.prepare('INSERT INTO selections VALUES(?,?,1)').run(gallery,version);
  const legacy={reference:'77777777-7777-4777-8777-777777777777',publicationId:gallery,clientId:client,
    versionIds:[version],submittedAt:'2026-01-01T00:00:00Z',importStatus:'Pending'};
  store.db.prepare('INSERT INTO gallery_selection_submissions(id,payload) VALUES(?,?)').run(legacy.reference,JSON.stringify(legacy));
  function login(id,subject){
    const token=randomBytes(32).toString('hex');
    store.redeemClientLinkChallenge(store.createClientLinkChallenge(id).code,'google',subject);
    store.db.prepare('INSERT INTO client_auth_sessions VALUES(?,?,?,?,?,?)')
      .run(createHash('sha256').update(token).digest('hex'),'google',subject,'Gallery customer',null,Date.now()+60000);
    return {Cookie:'bryans_client_session='+token};
  }
  const owner=login(client,'owner'), stranger=login(otherClient,'stranger');
  const lists=origin+'/api/galleries/'+gallery+'/selections/lists';
  const call=(path='',method='GET',body,session=owner,headers={})=>fetch(lists+path,{
    method,headers:{...session,...(body?{Origin:origin,'Content-Type':'application/json'}:{}),...headers},
    body:body?JSON.stringify(body):undefined
  });
  async function json(request,status=200){
    const response=await request;
    const payload=await response.json();
    assert.equal(response.status,status,JSON.stringify(payload));
    return payload;
  }
  const fromLegacy=await json(call());
  assert.equal(fromLegacy.list.name,'Favourites');
  assert.equal(fromLegacy.list.items[0].versionId,version);
  assert.equal(fromLegacy.list.submissions[0].revision,1);
  assert.equal((await call('','GET',undefined,stranger)).status,404);
  assert.equal((await call('','GET',undefined,{})).status,401);

  for(const [id,name,note] of [[albums,'Album Picks','Crop, please.\nLeave the trees.'],[prints,'Prints','Retouch the crease.']]){
    await json(call('','POST',{id,name}));
    await json(call('','POST',{id,name})); // lost create response
    await json(call('/'+id+'/items/'+version,'PUT',{selected:true}));
    await json(call('/'+id+'/items/'+version,'PUT',{note}));
    const {list}=await json(call('/'+id));
    assert.equal(list.items[0].note,note);
    assert.equal(list.items[0].fileName,galleryPayload.items[0].fileName);
  }
  assert.equal((await json(call())).lists.length,3);
  assert.equal((await call('','POST',{id:version,name:'prints'})).status,409);
  assert.equal((await call('','POST',{id:version,name:'Print\u0085picks'})).status,400);
  assert.equal((await call('/'+albums+'/items/'+version,'PUT',{note:'Unauthorized'},stranger)).status,404);
  assert.equal((await call('/'+prints+'/items/'+version,'PUT',{note:'<p>plain</p>'},owner,{Origin:'https://invalid.example'})).status,403);
  const submit=async(id,key,draftVersion)=>json(call('/'+id+'/submit','POST',{draftVersion},owner,{'Idempotency-Key':key}));
  const albumDraft=(await json(call('/'+albums))).list.draftVersion;
  const printDraft=(await json(call('/'+prints))).list.draftVersion;
  const first=await submit(albums,'album-first',albumDraft), other=await submit(prints,'prints-first',printDraft);
  assert.equal(first.revision,1);
  assert.equal(other.revision,1);
  await json(call('/'+albums,'PUT',{name:'Wedding Album'}));
  await json(call('/'+albums+'/items/'+version,'PUT',{note:'Crop tighter.'}));
  assert.equal((await call('/'+albums+'/submit','POST',{draftVersion:albumDraft},owner,{'Idempotency-Key':'stale'})).status,409);
  assert.deepEqual(await submit(albums,'album-first',albumDraft),first);
  const nextDraft=(await json(call('/'+albums))).list.draftVersion;
  const revised=await submit(albums,'album-two',nextDraft);
  assert.equal(revised.revision,2);
  assert.equal(revised.listName,'Wedding Album');
  assert.deepEqual(await submit(albums,'another-retry',nextDraft),revised);

  const publisher=await json(fetch(origin+'/api/v1/admin/integration-keys',{
    method:'POST',headers:{'X-Site-Provisioning-Token':provision,'Content-Type':'application/json'},
    body:JSON.stringify({name:'Studio selection poller',scopes:['gallery:selections:pull','gallery:selections:ack']})
  }),201);
  const headers={Authorization:'Bearer '+publisher.secret,'Content-Type':'application/json'};
  const feed=origin+'/api/v1/gallery-selections';
  assert.deepEqual((await json(fetch(feed,{headers}))).items,[legacy,first,other,revised]);
  assert.equal(first.items[0].note,'Crop, please.\nLeave the trees.');
  assert.equal(other.items[0].note,'Retouch the crease.');
  assert.equal(revised.items[0].note,'Crop tighter.');
  await json(fetch(feed+'/'+first.reference+'/ack',{method:'POST',headers,body:'{}'}));
  const history=(await json(call('/'+albums))).list.submissions;
  assert.deepEqual(history.map(item=>item.revision),[2,1]);
  assert.ok(history[1].acknowledgedAt);
  assert.equal((await call('/'+albums,'GET',undefined,stranger)).status,404);
  store.db.prepare('UPDATE galleries SET payload=? WHERE id=?').run(JSON.stringify({...galleryPayload,published:false}),gallery);
  assert.equal((await call('/'+albums,'GET')).status,404);
});

test('permanent import rejection uses a separate scope and hides all revisions without changing import acknowledgement', async t => {
  const submit = 'fixture-intake-submit-secret-used-only-in-tests';
  const reader = 'fixture-intake-reader-secret-used-only-in-tests';
  const reject = 'fixture-intake-reject-secret-used-only-in-tests';
  const payment = 'fixture-payment-verification-secret-used-only-in-tests';
  const keys = [
    {id:'web',secret:submit,scopes:['intake:submit']},
    {id:'legacy-studio',secret:reader,scopes:['intake:pull','intake:ack']},
    {id:'disposition-studio',secret:reject,scopes:['intake:reject']},
    {id:'payment-fixture',secret:payment,scopes:['payment:verified']}
  ];
  const directory = mkdtempSync(join(tmpdir(),'studio-import-rejection-'));
  t.after(() => rmSync(directory,{recursive:true,force:true}));
  const databasePath = join(directory,'intake.sqlite');
  const env = {INTAKE_DB_PATH:databasePath,PUBLIC_API_KEYS_JSON:JSON.stringify(keys)};
  const origin = await fixture(t,env);
  const request = (path, secret, method='GET', body, extra={}) => fetch(origin+'/api/v1'+path,{
    method,headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json',...extra},body:JSON.stringify(body)
  });
  const create = async key => {
    const response = await request('/intakes',submit,'POST',{kind:'Inquiry',clientName:'Fixture'}, {'Idempotency-Key':key});
    assert.equal(response.status,201);
    return (await response.json()).id;
  };
  const catalog = await publishTestBooking(origin);
  const booking = await request('/intakes',submit,'POST',{
    kind:'Booking', clientName:'Fixture', clientEmail:'fixture@example.invalid', sessionType:'Portrait',
    sessionTypeId:'portrait', catalogRevision:catalog.revision, slotId:'bk-1', locationCode:'BK'
  },{'Idempotency-Key':'rejected-booking'});
  assert.equal(booking.status,201);
  const id = (await booking.json()).id;
  const other = await create('accepted');
  const path = '/intakes/'+id;
  assert.equal((await request(path+'/ack',reader,'POST',{revision:1})).status,200);
  assert.equal((await request(path+'/payments',payment,'POST',{
    eventId:'fixture-payment-1',transactionReference:'fixture-txn',provider:'fixture',
    kind:'Deposit',currency:'JMD',amountMinor:5000
  })).status,200);
  const disposition = {revision:2,correlationId:'fd473c68-07c0-45e1-b85c-e4fb6a3fb14a'};
  const snapshot = () => {
    const db = new DatabaseSync(databasePath,{readOnly:true});
    try {
      return {
        intake: db.prepare('SELECT * FROM intakes WHERE id=?').get(id),
        payments: db.prepare('SELECT * FROM payment_events WHERE intake_id=?').all(id),
        changes: db.prepare('SELECT * FROM changes WHERE intake_id=?').all(id)
      };
    } finally { db.close(); }
  };
  const before = snapshot();
  assert.equal(before.payments.length,1);
  assert.equal((await request(path+'/import-rejection','different-environment-token','POST',disposition)).status,401);
  assert.equal((await request(path+'/import-rejection',reader,'POST',disposition)).status,403);
  for (let attempt=0;attempt<2;attempt++) {
    const response = await request(path+'/import-rejection',reject,'POST',disposition);
    assert.equal(response.status,200);
    assert.equal((await response.json()).disposition,'PermanentlyRejected');
  }
  assert.equal((await request(path+'/ack',reader,'POST',{revision:1})).status,409);
  assert.deepEqual(snapshot(),before);
  assert.equal((await request(path+'/roster',submit,'PUT',{revision:2,rows:[]})).status,200);
  const restarted = await fixture(t,env);
  const feed = await (await fetch(restarted+'/api/v1/changes',{headers:{Authorization:'Bearer '+reader}})).json();
  assert.deepEqual(feed.items.map(item=>item.id),[other]);
  assert.equal((await request('/intakes/'+other+'/ack',reader,'POST',{revision:1})).status,200);
});

test('provisioning can audit and add only intake rejection to the same active credential', async t => {
  const folder = mkdtempSync(join(tmpdir(),'studio-scope-amendment-'));
  t.after(() => rmSync(folder,{recursive:true,force:true}));
  const database = join(folder,'site.sqlite');
  const origin = await fixture(t,{INTAKE_DB_PATH:database});
  const headers = {'X-Site-Provisioning-Token':'test-site-provisioning-token-at-least-32-chars','Content-Type':'application/json'};
  const collection = origin+'/api/v1/admin/integration-keys';
  const provision = async (name, scopes) => {
    const response = await fetch(collection,{method:'POST',headers,body:JSON.stringify({name,scopes})});
    assert.equal(response.status,201);
    return response.json();
  };
  const original = ['intake:pull','intake:ack','gallery:read'];
  const key = await provision('intake worker',original);
  const other = await provision('gallery worker',['gallery:publish']);
  const readAudit = () => {
    const db = new DatabaseSync(database,{readOnly:true});
    try { return db.prepare('SELECT credential_id,reason,authority FROM intake_rejection_scope_audit').all(); }
    finally { db.close(); }
  };
  const amendment = {addScope:'intake:reject',reason:'Operator approval fixture'};
  const patch = (id,body=amendment,authorization=headers) =>
    fetch(collection+'/'+id,{method:'PATCH',headers:authorization,body:JSON.stringify(body)});
  assert.equal((await patch(key.id,amendment,{'Content-Type':'application/json','Authorization':'Bearer '+key.secret})).status,401);
  assert.equal((await patch(key.id,{...amendment,addScope:'payment:verified'})).status,400);
  assert.equal((await patch(key.id,{...amendment,scopes:['intake:reject']})).status,400);
  assert.equal((await patch(key.id,{...amendment,reason:' '})).status,400);
  assert.equal((await patch(other.id)).status,409);
  assert.deepEqual(readAudit(),[]);
  for (const added of [true,false]) {
    const result=await patch(key.id);
    assert.equal(result.status,200);
    assert.deepEqual(await result.json(),{id:key.id,scope:'intake:reject',added});
  }
  const {items}=await (await fetch(collection,{headers})).json();
  assert.deepEqual(items.find(item=>item.id===key.id).scopes,[...original,'intake:reject']);
  assert.deepEqual(items.find(item=>item.id===other.id).scopes,['gallery:publish']);
  assert.deepEqual(readAudit().map(row=>({...row})),[{credential_id:key.id,reason:amendment.reason,authority:'ServerProvisioning'}]);
  const existingSecret = {Authorization:'Bearer '+key.secret,'Content-Type':'application/json'};
  assert.equal((await fetch(origin+'/api/v1/changes',{headers:existingSecret})).status,200);
  const missingIntake = origin+'/api/v1/intakes/00000000-0000-0000-0000-000000000000/import-rejection';
  assert.equal((await fetch(missingIntake,{method:'POST',headers:existingSecret,body:'{}'})).status,404);
  assert.equal((await fetch(collection+'/'+other.id,{method:'DELETE',headers})).status,200);
  assert.equal((await patch(other.id)).status,404);
});
