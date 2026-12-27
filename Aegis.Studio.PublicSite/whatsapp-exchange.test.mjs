import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from './server.mjs';

test('the authenticated WhatsApp queue survives a restart and retains distinct receipt states', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'whatsapp-exchange-'));
  const appSecret = randomBytes(32).toString('hex'), verifyToken = randomBytes(32).toString('hex');
  const eventToken = randomBytes(32).toString('hex'), readToken = randomBytes(32).toString('hex');
  const env = {
    SESSION_SECRET: randomBytes(32).toString('hex'),
    INTAKE_DB_PATH: join(directory, 'site.sqlite'),
    PUBLIC_WHATSAPP_WEBHOOK_ENABLED: 'true',
    PUBLIC_WHATSAPP_APP_SECRET: appSecret,
    PUBLIC_WHATSAPP_VERIFY_TOKEN: verifyToken,
    PUBLIC_WHATSAPP_SENDERS_JSON: JSON.stringify([{ accountId: '1001', phoneNumberId: '1002' }]),
    PUBLIC_API_KEYS_JSON: JSON.stringify([
      { id: 'consumer', secret: eventToken, scopes: ['whatsapp:events:pull','whatsapp:events:ack'] },
      { id: 'reader', secret: readToken, scopes: ['whatsapp:events:pull'] }
    ])
  };
  let server, origin;
  async function start() {
    server = createServer(env);
    await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
    origin = 'http://127.0.0.1:' + server.address().port;
  }
  async function stop() {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
  }
  t.after(async () => { await stop(); rmSync(directory,{recursive:true,force:true}); });
  await start();

  const webhook = '/api/webhooks/whatsapp';
  const challenge = token => fetch(origin + webhook + '?' + new URLSearchParams({
    'hub.mode':'subscribe','hub.verify_token':token,'hub.challenge':'48201'
  }));
  const accepted = await challenge(verifyToken);
  assert.equal(accepted.status,200);
  assert.equal(await accepted.text(),'48201');
  assert.equal((await challenge('wrong')).status,403);
  const fixture = account => ({ object:'whatsapp_business_account', entry:[{ id:account, changes:[{
    field:'messages',value:{ messaging_product:'whatsapp',metadata:{phone_number_id:'1002'},
      messages:[{id:'wamid.sample',from:'15555550123',timestamp:'1780000000',type:'text',text:{body:'Fixture'}}],
      statuses:['delivered','read'].map(status=>({id:'wamid.outgoing',status,recipient_id:'15555550123',timestamp:'1780000001'}))
    }
  }]}] });
  const send = (payload,verified=true,extra='') => {
    const body = JSON.stringify(payload);
    const signature = 'sha256=' + createHmac('sha256',appSecret).update(body).digest('hex');
    return fetch(origin + webhook, {method:'POST',body:body+extra,
      headers:verified?{'X-Hub-Signature-256':signature}:{}});
  };
  assert.equal((await send(fixture('1001'),false)).status,403);
  assert.equal((await send(fixture('1001'),true,' ')).status,403);
  assert.equal((await send(fixture('2001'))).status,403);
  assert.equal((await send(fixture('1001'))).status,200);
  assert.equal((await send(fixture('1001'))).status,200);

  await stop();
  await start();
  const path = origin + '/api/v1/whatsapp/events';
  assert.equal((await fetch(path)).status,401);
  const auth = {Authorization:'Bearer '+eventToken,'Content-Type':'application/json'};
  const feed = await (await fetch(path,{headers:auth})).json();
  assert.deepEqual(feed.accountIds,['1001']);
  assert.deepEqual(feed.items.map(item=>item.kind),['message','status','status']);
  assert.equal(feed.items[0].envelope.entry[0].changes[0].value.messages[0].id,'wamid.sample');
  const ackPath = path + '/' + feed.items[0].id + '/ack';
  const body = JSON.stringify({disposition:'imported',attempt:0});
  assert.equal((await fetch(ackPath,{method:'POST',headers:{...auth,Authorization:'Bearer '+readToken},body})).status,403);
  for (let i=0;i<2;i++)
    assert.deepEqual(await (await fetch(ackPath,{method:'POST',headers:auth,body})).json(),{state:'Acknowledged'});
  assert.deepEqual((await (await fetch(path,{headers:auth})).json()).items.map(item=>item.kind),['status','status']);
});

test('authenticated provider media is staged only after digest validation and scanning', async t => {
  const { IntakeStore } = await import('./intake-store.mjs');
  const { WhatsAppExchange } = await import('./whatsapp-exchange.mjs');
  const { WhatsAppMediaStage } = await import('./whatsapp-media.mjs');
  const { createHash, randomUUID } = await import('node:crypto');
  const store = new IntakeStore(':memory:');
  t.after(()=>store.close());
  const env = {
    PUBLIC_WHATSAPP_WEBHOOK_ENABLED:'true',
    PUBLIC_WHATSAPP_APP_SECRET:randomBytes(32).toString('hex'),
    PUBLIC_WHATSAPP_VERIFY_TOKEN:randomBytes(32).toString('hex'),
    PUBLIC_WHATSAPP_SENDERS_JSON: JSON.stringify([{accountId:'1001',phoneNumberId:'1002'}])
  };
  const exchange = new WhatsAppExchange(store,env);
  const audio = Buffer.concat([Buffer.from('OggS'),Buffer.alloc(24),Buffer.from('OpusHead')]);
  const checksum = createHash('sha256').update(audio).digest('hex');
  let mediaUrl = 'https://lookaside.fbsbx.com/sample';
  const requested = [];
  const stage = new WhatsAppMediaStage(store,{
    ...env,PUBLIC_WHATSAPP_MEDIA_STAGING_ENABLED:'true',
    PUBLIC_WHATSAPP_MEDIA_ACCESS_TOKEN:randomBytes(32).toString('hex'),MALWARE_SCANNER_PATH:'/usr/bin/true'
  },async (url,options)=>{
    requested.push(url.hostname);
    assert.equal(options.redirect,'error');
    if (url.hostname==='graph.facebook.com') {
      assert.equal(url.searchParams.get('phone_number_id'),'1002');
      return Response.json({id:'1010',url:mediaUrl,mime_type:'audio/ogg',file_size:audio.length,sha256:checksum});
    }
    assert.equal(url.hostname,'lookaside.fbsbx.com');
    return new Response(audio,{headers:{'Content-Type':'audio/ogg'}});
  });
  function event() {
    const id = randomUUID();
    store.db.prepare(`
      INSERT INTO whatsapp_external_events(id,installation,account_id,phone_id,provider_key,kind,received_at,state,payload)
      VALUES(?,?,?,?,?,'message',?,'Pending','{}')
    `).run(id,exchange.installation,'1001','1002',id,Date.now());
    stage.queue(id,'1002',{type:'audio',audio:{id:'1010',mime_type:'audio/ogg',sha256:checksum}});
    return store.db.prepare('SELECT * FROM whatsapp_staged_media WHERE event_id=?').get(id);
  }
  const sample = event();
  await stage.stage(sample);
  const saved = store.db.prepare('SELECT * FROM whatsapp_staged_media WHERE event_id=?').get(sample.event_id);
  assert.equal(saved.state,'Ready');
  assert.deepEqual(Buffer.from(saved.content),audio);
  assert.equal(saved.checksum,checksum);
  assert.throws(()=>stage.get(sample.event_id,'other-account',null),{status:404});
  assert.deepEqual(stage.acknowledge(sample.event_id,exchange.installation),{acknowledged:true});
  assert.deepEqual(requested,['graph.facebook.com','lookaside.fbsbx.com']);

  mediaUrl = 'http://127.0.0.1/unsafe';
  const untrusted = event();
  await stage.stage(untrusted);
  assert.equal(store.db.prepare('SELECT state FROM whatsapp_staged_media WHERE event_id=?').get(untrusted.event_id).state,'Review');
  assert.deepEqual(requested,['graph.facebook.com','lookaside.fbsbx.com','graph.facebook.com']);
});
