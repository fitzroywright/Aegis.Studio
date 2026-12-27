const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const chrome = [process.env.CHROME_BIN,
 '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
 '/usr/bin/google-chrome','/usr/bin/chromium'].find(path=>path&&existsSync(path));
const studio = resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
const publicSite = resolve(__dirname,'../../Aegis.Studio.PublicSite');
const promotion = {headline:'Christmas portraits',description:'Capture a family memory.',priceMinor:6500,
  featured:true,displayOrder:1,inclusions:['Two prints']};
const standard = {id:'standard',name:'Headshots',description:'Professional portraits',priceMinor:8000,
  depositMinor:2000,durationMinutes:45,setupBufferMinutes:0,cleanupBufferMinutes:0,currency:'JMD',
  locations:['BK'],resourceRequirements:{},active:true};
const advertised = {...standard,id:'family',name:'Family portrait',promotion};
const credential = 'browser-test-publisher-secret-'.repeat(2);

async function listen(t,server){
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 return 'http://127.0.0.1:'+server.address().port;
}
async function eventually(action,attempts=100){
 for(let attempt=0;attempt<attempts;attempt++){
  const result=await action();
  if(result)return result;
  await delay(50);
 }
 throw Error('Timed out waiting for the browser fixture.');
}
async function openBrowser(t){
 const directory=await mkdtemp(join(tmpdir(),'aegis-promotion-chrome-'));
 const child=spawn(chrome,['--headless','--disable-gpu','--disable-background-networking','--no-first-run',
  ...(process.getuid?.()===0?['--no-sandbox']:[]),'--remote-debugging-port=0','--user-data-dir='+directory,'about:blank'],
 {stdio:'ignore'});
 const exited=new Promise(resolve=>child.once('exit',resolve));
 t.after(async()=>{child.kill();await exited;await rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
 const port=await eventually(async()=>{try{return (await readFile(join(directory,'DevToolsActivePort'),'utf8')).split('\n')[0];}catch{return null;}},400);
 const pages=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
 const socket=new WebSocket(pages.find(page=>page.type==='page').webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
 t.after(()=>socket.close());
 let id=0;
 const pending=new Map();
 socket.addEventListener('message',event=>{
  const message=JSON.parse(event.data);
  const callback=pending.get(message.id);
  if(callback){pending.delete(message.id);callback(message);}
 });
 const run=(method,params={})=>new Promise((resolve,reject)=>{
  const current=++id;
  pending.set(current,message=>message.error?reject(Error(message.error.message)):resolve(message.result));
  socket.send(JSON.stringify({id:current,method,params}));
 });
 const evaluate=async expression=>{
  const result=await run('Runtime.evaluate',{expression,returnByValue:true});
  if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);
  return result.result.value;
 };
 const viewport=async(width,theme)=>{
  await run('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
  await run('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
 };
 return {run,evaluate,viewport};
}

const adminHtml=`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/pages/commercial.css">
<link rel="stylesheet" href="/css/themes/light.css"><link rel="stylesheet" href="/css/themes/dark.css"></head>
<body data-theme="office-light"><main class="catalog-page"><button type="button" data-catalog-tab hidden>Services &amp; Sessions</button><section class="catalog-panel"></section></main>
<script src="/studio-page.js"></script><script src="/booking-session-card.js"></script><script src="/booking-sessions.js"></script>
<script>
const fixture=${JSON.stringify({...advertised,isActive:true,isPublished:true})};
const json=async url=>url.endsWith('/session-types/')?{revision:3,sessionTypes:[fixture]}:
  url.endsWith('/synchronization')?{revision:3,status:'Synchronized'}:[];
const host=document.querySelector('.catalog-panel');
host.innerHTML=StudioBookingSessions.html();
StudioBookingSessions.mount(host,()=>true).then(()=>{
 document.querySelector('[data-promotion]').open=true;
 document.querySelector('[data-promotion-preview]').open=true;
});
</script></body></html>`;

test('booking advertising uses accessible responsive cards and themed Studio controls in Chrome',
 {skip:!chrome&&'Set CHROME_BIN to run real-browser booking layout coverage.',timeout:45000},async t=>{
 const {createServer:createPublicSite}=await import(join(publicSite,'server.mjs'));
 const customer=await listen(t,createPublicSite({SESSION_SECRET:'browser-fixture-'.repeat(4),INTAKE_DB_PATH:':memory:',
  PUBLIC_API_KEYS_JSON:JSON.stringify([{id:'browser-publisher',secret:credential,scopes:['booking:catalog:publish']}])}));
 const adminFiles=new Map([
  ...['/css/pages/commercial.css','/css/themes/light.css','/css/themes/dark.css','/studio-page.js','/booking-sessions.js']
   .map(path=>[path,join(studio,path)]),
  ['/booking-session-card.js',join(publicSite,'public/booking-session-card.js')]
 ]);
 const admin=await listen(t,createServer(async(req,res)=>{
  if(req.url==='/'){res.writeHead(200,{'Content-Type':'text/html'}).end(adminHtml);return;}
  const file=adminFiles.get(req.url);
  if(!file){res.writeHead(404).end();return;}
  try{
   const content=await readFile(file);
   res.writeHead(200,{'Content-Type':file.endsWith('.css')?'text/css':'text/javascript'}).end(content);
  }catch{res.writeHead(500).end();}
 }));
 const sharp=require(join(publicSite,'node_modules/sharp'));
 const photo=await sharp({create:{width:120,height:84,channels:3,background:'#ba7956'}}).webp().toBuffer();
 const asset={id:randomUUID(),version:randomUUID(),altText:'Family portrait example'};
 const auth={Authorization:'Bearer '+credential};
 for(const variant of ['main','thumbnail']){
  const staged=await fetch(customer+'/api/v1/admin/booking/assets/'+asset.id+'/'+asset.version+'/'+variant,{
   method:'PUT',headers:{...auth,'Content-Type':'image/webp'},body:photo});
  assert.equal(staged.status,204);
 }
 const published=await fetch(customer+'/api/v1/admin/booking/catalog',{method:'PUT',
  headers:{...auth,'Content-Type':'application/json','Idempotency-Key':'browser-booking-catalog'},
  body:JSON.stringify({locations:[{code:'BK',name:'Kings Plaza'}],sessionTypes:[standard,{...advertised,promotion:{...promotion,image:asset}}]})});
 assert.equal(published.status,200);

 const browser=await openBrowser(t);
 await browser.viewport(1200,'light');
 await browser.run('Page.navigate',{url:customer+'/#booking'});
 await eventually(()=>browser.evaluate("document.querySelector('.booking-card-cover')?.naturalWidth === 120"));
 const publicMetrics=()=>browser.evaluate(`(() => {
  const cards=[...document.querySelectorAll('.booking-session-card')], cover=cards[0].querySelector('img');
  return {titles:cards.map(x=>x.querySelector('h3').textContent),background:getComputedStyle(cards[0]).backgroundColor,
   overflow:document.documentElement.scrollWidth>innerWidth,sideBySide:cards[0].querySelector('.booking-card-body').offsetLeft>cover.offsetLeft};
 })()`);
 const desktop=await publicMetrics();
 assert.deepEqual(desktop.titles,['Christmas portraits','Headshots']);
 assert.equal(desktop.sideBySide,true);
 assert.equal(desktop.overflow,false);
 await browser.viewport(360,'dark');
 const mobile=await publicMetrics();
 assert.equal(mobile.sideBySide,false);
 assert.equal(mobile.overflow,false);
 assert.notEqual(mobile.background,desktop.background);
 const action=await browser.evaluate(`(() => {
  document.querySelector('.booking-card-action').click();
  return {selection:document.getElementById('booking-selection').textContent,focus:document.activeElement.name};
 })()`);
 assert.match(action.selection,/Family portrait/);
 assert.equal(action.focus,'locationCode');

 await browser.viewport(1120,'light');
 await browser.run('Page.navigate',{url:admin});
 await eventually(()=>browser.evaluate("document.querySelector('[data-promotion-card] h3')?.textContent === 'Christmas portraits'"));
 const adminMetrics=()=>browser.evaluate(`(() => {
  const input=document.querySelector('[name=promotionHeadline]');
  const fields=document.querySelector('.booking-promotion-fields'), panel=document.querySelector('.booking-details');
  return {background:getComputedStyle(input).backgroundColor,color:getComputedStyle(input).color,
   columns:getComputedStyle(fields).gridTemplateColumns.split(' ').length,clientWidth:fields.clientWidth,viewport:innerWidth,scroll:panel.scrollWidth<=panel.clientWidth+1,
   dialog:document.querySelectorAll('dialog').length};
 })()`);
 const light=await adminMetrics();
 assert.ok(light.columns>=2,JSON.stringify(light));
 assert.equal(light.dialog,0);
 await browser.viewport(360,'dark');
 await browser.evaluate("document.body.dataset.theme='fluent-dark'");
 const dark=await adminMetrics();
 assert.equal(dark.columns,1);
 assert.equal(dark.scroll,true);
 assert.notEqual(dark.background,light.background);
 assert.notEqual(dark.color,light.color);
});

test('homepage uses the published banner and its link preselects the promoted session',
 {skip:!chrome&&'Set CHROME_BIN to run homepage browser coverage.',timeout:30000},async t=>{
 const {createServer:createPublicSite}=await import(join(publicSite,'server.mjs'));
 const customer=await listen(t,createPublicSite({SESSION_SECRET:'browser-fixture-'.repeat(4),INTAKE_DB_PATH:':memory:',
  PUBLIC_API_KEYS_JSON:JSON.stringify([{id:'browser-publisher',secret:credential,scopes:['booking:catalog:publish']}])}));
 const api=customer+'/api/v1/admin/booking';
 const auth={Authorization:'Bearer '+credential};
 const sharp=require(join(publicSite,'node_modules/sharp'));
 const photo=await sharp({create:{width:120,height:84,channels:3,background:'#ba7956'}}).webp().toBuffer();
 const asset={id:randomUUID(),version:randomUUID(),altText:'Holiday family portrait'};
 for(const variant of ['main','thumbnail']){
  const staged=await fetch(api+'/assets/'+asset.id+'/'+asset.version+'/'+variant,{
   method:'PUT',headers:{...auth,'Content-Type':'image/webp'},body:photo});
  assert.equal(staged.status,204);
 }
 const publish=async (key,sessions)=>{
  const written=await fetch(api+'/catalog',{method:'PUT',
   headers:{...auth,'Content-Type':'application/json','Idempotency-Key':key},
   body:JSON.stringify({locations:[{code:'BK',name:'Kings Plaza'}],sessionTypes:sessions})});
  assert.equal(written.status,200);
 };
 const banner={...advertised,promotion:{...promotion,image:asset,homepageBanner:true}};
 const bookingCardOnly={...standard,promotion:{image:asset,featured:true,displayOrder:0}};
 await publish('homepage-banner',[bookingCardOnly,banner]);
 const browser=await openBrowser(t);
 await browser.viewport(1200,'light');
 await browser.run('Page.navigate',{url:customer});
 await eventually(()=>browser.evaluate("document.querySelector('.hero img')?.naturalWidth===120"));
 assert.equal(await browser.evaluate("document.querySelector('#hero-title').innerText"),promotion.headline);
 await browser.viewport(360,'light');
 assert.equal(await browser.evaluate("document.querySelector('.hero img').currentSrc.includes('/booking/assets/')"),true);
 await browser.evaluate("document.querySelector('.hero a').click()");
 await eventually(()=>browser.evaluate("!document.getElementById('booking').hidden"));
 assert.match(await browser.evaluate("document.getElementById('booking-selection').textContent"),/Family portrait/);
 assert.equal(await browser.evaluate("document.querySelector('[name=locationCode]').options[1].text"),'Kings Plaza');
 await publish('homepage-withdrawn',[bookingCardOnly]);
 await browser.run('Page.navigate',{url:customer});
 await eventually(()=>browser.evaluate("document.querySelector('.hero img')?.naturalWidth>120"));
 assert.equal(await browser.evaluate("document.querySelector('[data-hero-headline]').hidden"),true);
 assert.match(await browser.evaluate("document.querySelector('#hero-title').innerText"),/More Than/);
});
