import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../../../Aegis.Studio.PublicSite/server.mjs';
import { IntakeStore } from '../../../Aegis.Studio.PublicSite/intake-store.mjs';

const chunks=[];
for await(const chunk of process.stdin)chunks.push(chunk);
const fixture=JSON.parse(Buffer.concat(chunks).toString());
assert.equal(new URL(fixture.studio).hostname,'127.0.0.1');
const key=randomBytes(32).toString('hex');
const root=mkdtempSync(join(tmpdir(),'studio-gallery-http-journey-'));
const database=join(root,'site.sqlite');
const server=createServer({
  SESSION_SECRET:key, INTAKE_DB_PATH:database, STUDIO_GALLERY_COMMERCE_ENABLED:'true',
  STUDIO_GALLERY_API_ORIGIN:fixture.studio, STUDIO_GALLERY_API_CLIENT:'gallery-test',
  STUDIO_GALLERY_API_SECRET:fixture.secret,
  PUBLIC_API_KEYS_JSON:JSON.stringify([{id:'gallery-journey-publisher',secret:key,scopes:['gallery:publish']}])
});
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
const store=new IntakeStore(database);
try {
  const origin='http://127.0.0.1:'+server.address().port;
  function linkedCookie(subject,clientId) {
    const token=randomBytes(32).toString('hex');
    store.redeemClientLinkChallenge(store.createClientLinkChallenge(clientId).code,'google',subject);
    store.db.prepare('insert into client_auth_sessions values(?,?,?,?,?,?)')
      .run(createHash('sha256').update(token).digest('hex'),'google',subject,'Gallery customer','fixture@example.invalid',Date.now()+60000);
    return 'bryans_client_session='+token;
  }
  const owner=linkedCookie('owner',fixture.client),stranger=linkedCookie('stranger',randomUUID());
  const headers={Authorization:'Bearer '+key,'Content-Type':'application/json'};
  const galleryUri='/api/v1/galleries';
  const publication=galleryUri+'/'+fixture.publication;
  const original=Buffer.from([255,216,255,217]);
  const listed=await fetch(origin+galleryUri,{method:'POST',headers,body:JSON.stringify({
    id:fixture.publication,clientId:fixture.client,title:'Signed HTTP gallery test',items:[
      {versionId:fixture.first,fileName:'Digital.jpg'},{versionId:fixture.second,fileName:'Print.jpg'}
    ]
  })});
  assert.equal(listed.status,200,await listed.text());
  for(const version of [fixture.first,fixture.second]){
    const uploaded=await fetch(origin+publication+'/media/'+version,{method:'PUT',
      headers:{...headers,'Content-Type':'image/jpeg'},body:original});
    assert.equal(uploaded.status,200,await uploaded.text());
  }
  const published=await fetch(origin+publication+'/publish',{method:'POST',headers,body:'{}'});
  assert.equal(published.status,200,await published.text());

  const storeUri='/api/galleries/'+fixture.publication+'/store';
  const get=(path,cookie=owner)=>fetch(origin+path,{headers:{Cookie:cookie}});
  const post=(path,body)=>fetch(origin+path,{method:'POST',
    headers:{Cookie:owner,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const read=async(response,status=200)=>{
    assert.equal(response.status,status, response.status===status ? '' : await response.text());
    return response.json();
  };
  const storeView=await read(await get(storeUri));
  assert.equal(storeView.enabled,true);
  const orderId=randomUUID();
  const orderUri=storeUri+'/orders/'+orderId;
  const cart={id:orderId,lines:[
    {productId:fixture.digital,versionId:fixture.first,quantity:1},
    {productId:fixture.print,versionId:fixture.second,quantity:2,size:'8×10',finish:'Lustre'}
  ],delivery:{method:'Pickup',contactName:'Fixture buyer',destination:'Kings Plaza'}};
  const order=await read(await post(storeUri+'/orders',cart));
  assert.equal(order.price.total,560);
  const payment=await read(await post(orderUri+'/payment',{}));
  assert.equal(payment.status,'Pending');
  assert.equal(new URL(payment.checkoutUrl).protocol,'https:');
  assert.equal((await get(orderUri+'/download')).status,403);
  assert.equal((await get(orderUri,stranger)).status,404);
  assert.equal((await read(await post(orderUri+'/reconcile',{}))).status,'Pending');
  assert.equal((await fetch(fixture.studio+'/fixture/payments/capture',{method:'POST'})).status,204);
  const paid=await read(await post(orderUri+'/reconcile',{}));
  assert.equal(paid.status,'Paid');
  assert.equal(paid.fulfillment,'Queued');
  assert.deepEqual(paid.downloads,[fixture.first]);
  const photo=await get(orderUri+'/download?version='+fixture.first);
  assert.equal(photo.status,200);
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()),original);
  const print=await get(orderUri+'/download?version='+fixture.second);
  assert.equal(print.status,403);
} finally {
  store.close();
  await new Promise(resolve=>server.close(resolve));
  rmSync(root,{recursive:true,force:true});
}
