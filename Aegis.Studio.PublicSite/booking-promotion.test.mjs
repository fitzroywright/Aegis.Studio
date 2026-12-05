import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createHttpServer } from 'node:http';
import sharp from 'sharp';
import { createServer } from './server.mjs';
import { IntakeStore } from './intake-store.mjs';
import { bookingCatalogView, validPromotionAudio } from './booking-promotion.mjs';
import { BookingPromotionAssets } from './booking-promotion-assets.mjs';

const session = {id:'portrait',name:'Portrait',description:'Regular session',active:true,
  durationMinutes:60,setupBufferMinutes:0,cleanupBufferMinutes:0,priceMinor:12000,depositMinor:2000,
  currency:'JMD',locations:['BK'],resourceRequirements:{}};
const imageBytes = (color = '#743a24') => sharp({create:{width:64,height:48,channels:3,background:color}}).webp().toBuffer();
const mp3 = () => {
  const frame = Buffer.alloc(417);
  frame.set([0xff,0xfb,0x90,0x64]);
  return Buffer.concat([frame,frame]);
};
const aac = () => {
  const frame = Buffer.from([0xff,0xf1,0x50,0x80,0x01,0x3f,0xfc,0x00,0x00]);
  return Buffer.concat([frame,frame]);
};
const asset = () => ({id:randomUUID(),version:randomUUID()});
const pathOf = ({id,version},variant='main') => '/booking/assets/'+id+'/'+version+'/'+variant;

async function listen(server,t) {
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return 'http://127.0.0.1:'+server.address().port;
}

test('scoped immutable publication, replacement and withdrawal control all public media URLs',async t=>{
  const token='test-booking-publisher-secret-'.repeat(2), viewer='test-booking-viewer-secret-'.repeat(2);
  const endpoint=await listen(createServer({SESSION_SECRET:'test-session-secret-'.repeat(3),INTAKE_DB_PATH:':memory:',
    PUBLIC_API_KEYS_JSON:JSON.stringify([{id:'publisher',secret:token,scopes:['booking:catalog:publish']},
      {id:'viewer',secret:viewer,scopes:['bookings:read']}])}),t);
  const api=endpoint+'/api/v1', cover={...asset(),altText:'A portrait'}, audio=asset();
  const upload=(ref,bytes,type='image/webp',variant='main',secret=token)=>fetch(api+'/admin'+pathOf(ref,variant),{
    method:'PUT',headers:{Authorization:'Bearer '+secret,'Content-Type':type},body:bytes});
  const catalog=(body,key)=>fetch(api+'/admin/booking/catalog',{method:'PUT',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)});
  const publicCatalog=()=>fetch(api+'/booking/catalog');
  const image=await imageBytes();
  const promo={image:cover,audio,audioTranscript:'A studio announcement.',headline:'Portrait promotion',
    description:'<img src=x onerror=alert(1)>',inclusions:['Two prints'],featured:true,homepageBanner:true,priceMinor:9000,displayOrder:5};
  const initial={studioRevision:1,sessionTypes:[{...session,promotion:promo}]};
  assert.equal((await upload(cover,image,'image/webp','main','')).status,401);
  assert.equal((await upload(cover,image,'image/webp','main',viewer)).status,403);
  for (const invalid of [{homepageBanner:'yes'}, {headline:' '}, {image:null}]) {
    const rejected=await catalog({...initial,sessionTypes:[{...session,promotion:{...promo,...invalid}}]},'invalid-banner');
    assert.equal(rejected.status,400);
    assert.equal((await rejected.json()).code,'invalid_promotion');
  }
  assert.equal((await catalog(initial,'initial')).status,409);
  assert.equal((await upload(cover,Buffer.from('wrong format'))).status,400);
  assert.equal((await upload(audio,mp3(),'audio/aac')).status,400);
  assert.equal((await upload(audio,mp3(),'audio/mpeg')).status,204);
  assert.equal((await upload(cover,image)).status,204);
  assert.equal((await upload(cover,image)).status,204);
  assert.equal((await upload(cover,await imageBytes('#fff'))).status,409);
  assert.equal((await catalog(initial,'initial')).status,409);
  assert.equal((await upload(cover,image,'image/webp','thumbnail')).status,204);
  assert.equal((await fetch(api+pathOf(cover))).status,404);
  const first=await catalog(initial,'initial');
  assert.equal(first.status,200);
  assert.deepEqual(await (await catalog(initial,'initial')).json(),await first.json());
  assert.equal((await catalog(initial,'rotated-key')).status,200);
  const result=await publicCatalog();
  assert.equal(result.headers.get('access-control-allow-origin'),'*');
  assert.match(result.headers.get('cache-control'),/no-store/);
  const published=(await result.json()).sessionTypes[0];
  assert.equal(published.priceMinor,12000);
  assert.equal(published.effectivePriceMinor,9000);
  assert.equal(published.promotion.description,promo.description);
  assert.equal(published.promotion.homepageBanner,true);
  assert.equal(published.promotion.image.publicationStatus,'Published');
  for (const url of [published.promotion.image.url,published.promotion.image.thumbnailUrl])
    assert.deepEqual(Buffer.from(await (await fetch(endpoint+url)).arrayBuffer()),image);
  const range=await fetch(endpoint+published.promotion.audio.url,{headers:{Range:'bytes=0-3'}});
  assert.equal(range.status,206);
  assert.equal(range.headers.get('content-range'),'bytes 0-3/834');
  assert.deepEqual(Buffer.from(await range.arrayBuffer()),mp3().subarray(0,4));
  assert.equal((await fetch(endpoint+published.promotion.audio.url,{method:'HEAD'})).headers.get('content-type'),'audio/mpeg');

  const replacement={...cover,version:randomUUID()};
  assert.equal((await upload(replacement,image)).status,204);
  assert.equal((await upload(replacement,image,'image/webp','thumbnail')).status,204);
  assert.equal((await fetch(api+pathOf(replacement))).status,404);
  assert.equal((await catalog({studioRevision:2,sessionTypes:[{...session,promotion:{...promo,image:replacement}}]},'replace')).status,200);
  assert.equal((await fetch(api+pathOf(cover))).status,404);
  assert.equal((await fetch(api+pathOf(replacement))).status,200);
  assert.equal((await catalog(initial,'old-revision')).status,409);
  const future={...promo,image:replacement,startsAt:'2099-12-01T15:00:00Z'};
  assert.equal((await catalog({studioRevision:3,sessionTypes:[{...session,promotion:future}]},'future')).status,200);
  assert.equal((await (await publicCatalog()).json()).sessionTypes[0].promotion,undefined);
  assert.equal((await fetch(api+pathOf(replacement))).status,404);
  const expired={...promo,image:replacement,endsAt:'2000-12-01T15:00:00Z'};
  assert.equal((await catalog({studioRevision:4,sessionTypes:[{...session,promotion:expired}]},'expired')).status,200);
  assert.equal((await fetch(api+pathOf(audio))).status,404);
  assert.equal((await catalog({studioRevision:5,sessionTypes:[]},'withdraw')).status,200);
  assert.deepEqual((await (await publicCatalog()).json()).sessionTypes,[]);
  assert.equal((await fetch(api+pathOf(replacement))).status,404);
  assert.equal((await fetch(api+pathOf(audio))).status,404);
});

test('promotion boundaries use the server clock and accepted price snapshots survive expiration and edits',()=>{
  let now=new Date('2098-12-01T14:59:59Z');
  const store=new IntakeStore(':memory:',()=>now);
  try{
    const startsAt='2098-12-01T10:00:00-05:00', endsAt='2098-12-01T15:05:00Z';
    for (const promotion of [{priceMinor:1999},{priceMinor:12000},{startsAt:endsAt,endsAt:startsAt}])
      assert.throws(()=>store.publishBookingCatalog({sessionTypes:[{...session,promotion}]}),{code:'invalid_promotion'});
    const catalog=store.publishBookingCatalog({sessionTypes:[session,{
      ...session,id:'family',name:'Family',promotion:{startsAt,endsAt,priceMinor:10000,displayOrder:0},
      locations:['LOC-123456789A']
    }],locations:[{code:'BK',name:'Kings Plaza'},{code:'LOC-123456789A',name:'Garden studio'}]});
    store.publishBookingAvailability({slots:['first','second','third'].map((id,index)=>({id,sessionTypeId:'family',
      locationCode:'LOC-123456789A',catalogRevision:catalog.revision,startsAt:`2098-12-02T1${index}:00:00Z`,
      endsAt:`2098-12-02T1${index+1}:00:00Z`}))});
    const view=()=>bookingCatalogView(store.getBookingCatalog(),now.getTime());
    const reserve=(slotId,key,expectedPriceMinor)=>store.create('website',key,{clientName:'Customer',clientEmail:'client@example.test',
      sessionTypeId:'family',catalogRevision:catalog.revision,slotId,locationCode:'LOC-123456789A',expectedPriceMinor});
    assert.equal(view().sessionTypes[1].promotion,undefined);
    assert.equal(view().nextPromotionChangeAt,'2098-12-01T15:00:00.000Z');
    reserve('first','before',12000);
    now=new Date('2098-12-01T15:00:00Z');
    assert.equal(view().sessionTypes[0].id,'family');
    assert.equal(view().sessionTypes[0].effectivePriceMinor,10000);
    const receipt=reserve('second','during',10000);
    assert.match(receipt.intakeReference,/-BR-/);
    now=new Date(endsAt);
    assert.equal(view().sessionTypes[1].promotion,undefined);
    assert.throws(()=>reserve('third','stale',10000),{code:'booking_price_changed'});
    reserve('third','after',12000);
    assert.deepEqual(reserve('second','during',10000),receipt);
    store.publishBookingCatalog({sessionTypes:[]});
    const intakes=store.feed().items;
    assert.deepEqual(intakes.map(item=>item.pricingSnapshot.priceMinor),[12000,10000,12000]);
    assert.equal(intakes[1].location,'Garden studio');
  }finally{store.close();}
});

test('audio validation accepts complete MP3 and AAC frame sequences and rejects truncation and MIME mismatches',()=>{
  assert.equal(validPromotionAudio('audio/mpeg',mp3()),true);
  assert.equal(validPromotionAudio('audio/aac',aac()),true);
  assert.equal(validPromotionAudio('audio/mpeg',aac()),false);
  assert.equal(validPromotionAudio('audio/aac',aac().subarray(0,-1)),false);
  assert.equal(validPromotionAudio('audio/mpeg',mp3().subarray(0,417)),false);
});

test('a failed object upload remains retryable after restart, and abandoned media is reclaimed',async t=>{
  let now=new Date('2098-12-01T15:00:00Z'), failure=true;
  const objects=new Map();
  const storage=await listen(createHttpServer(async (req,res)=>{
    const parts=[];
    for await(const chunk of req)parts.push(chunk);
    assert.match(req.headers.authorization,/Credential=test-publisher\//);
    const key=new URL(req.url,'http://localhost').pathname;
    if(req.method==='PUT'&&!failure){objects.set(key,Buffer.concat(parts));res.writeHead(200).end();return;}
    if(req.method==='DELETE'){objects.delete(key);res.writeHead(204).end();return;}
    res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
  }),t);
  const previous=[process.env.AWS_ACCESS_KEY_ID,process.env.AWS_SECRET_ACCESS_KEY,process.env.AWS_SESSION_TOKEN];
  process.env.AWS_ACCESS_KEY_ID='test-publisher';
  process.env.AWS_SECRET_ACCESS_KEY='test-publisher-secret';
  delete process.env.AWS_SESSION_TOKEN;
  t.after(()=>['AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN'].forEach((key,i)=>{
    if(previous[i]===undefined)delete process.env[key];else process.env[key]=previous[i];
  }));
  const directory=await mkdtemp(join(tmpdir(),'aegis-booking-assets-')), path=join(directory,'intake.sqlite');
  let store=new IntakeStore(path,()=>now);
  const ref={...asset(),altText:'Test image'};
  t.after(async()=>{store.close();await rm(directory,{recursive:true,force:true});});
  const settings={BOOKING_MEDIA_STORAGE_MODE:'s3',BOOKING_MEDIA_S3_BUCKET:'test-booking-assets',AWS_REGION:'test-1',
    BOOKING_MEDIA_S3_ENDPOINT:storage,BOOKING_MEDIA_S3_FORCE_PATH_STYLE:'true'};
  const catalog=()=>store.publishBookingCatalog({sessionTypes:[{...session,promotion:{image:ref}}]});
  const bytes=await imageBytes();
  const upload=(assets,variant)=>assets.upload({headers:{'content-type':'image/webp'}},async()=>bytes,ref.id,ref.version,variant);
  await assert.rejects(upload(new BookingPromotionAssets(settings,store),'main'));
  assert.throws(catalog,{code:'promotion_asset_missing'});
  store.close();
  store=new IntakeStore(path,()=>now);
  failure=false;
  const retried=new BookingPromotionAssets(settings,store);
  await upload(retried,'main');
  await upload(retried,'thumbnail');
  assert.equal(catalog().revision,1);
  assert.equal(objects.size,2);
  assert.ok([...objects.keys()].every(key=>key.startsWith('/test-booking-assets/booking-promotion/')));
  now=new Date('2098-12-03T15:00:00Z');
  await retried.prune();
  assert.equal(objects.size,2);
  store.publishBookingCatalog({sessionTypes:[session]});
  await retried.prune();
  assert.equal(objects.size,0);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM booking_promotion_assets WHERE state='removed'").get().n,2);
});
