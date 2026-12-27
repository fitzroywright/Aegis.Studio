const {test}=require('node:test');
const assert=require('node:assert/strict');
const {existsSync}=require('node:fs');
const {mkdtemp,readFile,rm}=require('node:fs/promises');
const {spawn}=require('node:child_process');
const {createServer}=require('node:http');
const {join,resolve}=require('node:path');
const {tmpdir}=require('node:os');
const {setTimeout:delay}=require('node:timers/promises');
const {root,setup,scripts}=require('./job-detail-fixture.cjs');
const chrome=[process.env.CHROME_BIN,'/usr/bin/google-chrome','/usr/bin/chromium','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(x=>x&&existsSync(x));
const stages=['Pending','Needs Assignment','Needs Photographer Assignment','Photographer Assigned','Awaiting Scheduling','Scheduled','Photography In Progress','Shoot Complete','Awaiting Upload','Awaiting Production Review','Active Production','Awaiting Approval','Changes Requested','Ready for Delivery','Delivered','Completed','Cancelled'];
const themes=['studio-default','studio-comfort','office-light','fluent-dark'];
const sizes=[[1920,1080],[1280,800],[600,960],[960,600]];

test('Chromium renders the same Job Details shell at every stage, viewport and theme',{timeout:120000},async t=>{
 assert.ok(chrome,'Chrome is required; set CHROME_BIN');
 const file=name=>readFile(join(root,name));
 const index=(await file('index.html')).toString().replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'');
 const boot='<script>('+setup.toString()+')(window)</script>'+scripts.map(name=>'<script src="/'+name+'"></script>').join('');
 const server=createServer(async(req,res)=>{
  const name=new URL(req.url,'http://fixture').pathname.slice(1);
  if(!name)return res.writeHead(200,{'Content-Type':'text/html'}).end(index.replace('</body>',boot+'</body>'));
  if(!scripts.includes(name)&&!/^css\/[a-zA-Z0-9_./-]+\.css$/.test(name))return res.writeHead(404).end();
  if(!resolve(root,name).startsWith(root+'/'))return res.writeHead(404).end();
  try{res.writeHead(200,{'Content-Type':name.endsWith('.js')?'text/javascript':'text/css'}).end(await file(name));}
  catch{res.end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>server.close(r)));
 const dir=await mkdtemp(join(tmpdir(),'studio-job-layout-'));
 const child=spawn(chrome,['--headless','--disable-gpu','--remote-debugging-port=0','--user-data-dir='+dir,'about:blank'],{stdio:'ignore'});
 const exited=new Promise(r=>child.once('exit',r));
 t.after(async()=>{child.kill();await exited;await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
 let port;
 for(let i=0;i<100&&!port;i++){try{port=(await readFile(join(dir,'DevToolsActivePort'),'utf8')).split('\n')[0];}catch{await delay(50);}}
 assert.ok(port,'Chrome started');
 const pages=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
 const socket=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);
 await new Promise((r,j)=>{socket.addEventListener('open',r,{once:true});socket.addEventListener('error',j,{once:true});});
 t.after(()=>socket.close());
 let id=0;const pending=new Map();
 socket.addEventListener('message',e=>{const m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id);}});
 const run=(method,params={})=>new Promise((r,j)=>{const n=++id;pending.set(n,m=>m.error?j(Error(m.error.message)):r(m.result));socket.send(JSON.stringify({id:n,method,params}));});
 const evaluate=async expression=>{
  const r=await run('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
  if(r.exceptionDetails)throw Error(r.exceptionDetails.text+' '+r.exceptionDetails.exception?.description);
  return r.result.value;
 };
 await run('Page.navigate',{url:'http://127.0.0.1:'+server.address().port});
 for(let i=0;i<120;i++){if(await evaluate('typeof window.openWorkspaceJob==="function"'))break;await delay(50);}
 for(const stage of stages){
  await evaluate(`(async()=>{auditFixture.jobs[0].status=${JSON.stringify(stage)};await openWorkspaceJob('job');})()`);
  const submitted=stage==='Awaiting Approval',review=stage==='Active Production'||submitted;
  for(let i=0;i<80;i++){
   if(await evaluate(`!!document.querySelector('.jd-photo') && document.querySelector('[data-job-finished]').hidden===${!review}`))break;
   await delay(25);
  }
  for(const [width,height] of sizes){
   await run('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
   for(const theme of themes){
    const m=await evaluate(`(()=>{document.body.dataset.theme=${JSON.stringify(theme)};
      const grid=document.querySelector('.jd-contact-sheet'),tile=grid.querySelector('.jd-photo-image'),actions=document.querySelector('[data-job-finished]'),brief=document.querySelector('.jd-job-brief');
      const g=grid.getBoundingClientRect(), panel=document.querySelector('#jobDetail-media').getBoundingClientRect();
      const conversation=document.querySelector('#conversationView');
      return {grid:g.width,height:g.height,panel:panel.width,page:document.documentElement.scrollWidth,horizontalOverflow:conversation.scrollWidth-conversation.clientWidth,tile:tile.getBoundingClientRect().width,rows:new Set([...grid.querySelectorAll('.jd-photo')].map(photo=>photo.offsetTop)).size,scrollable:grid.scrollHeight>grid.clientHeight,fit:getComputedStyle(tile.querySelector('img')).objectFit,columns:getComputedStyle(grid).gridTemplateColumns.split(' ').length,review:!actions.hidden,title:panel.width&&grid.closest('#jobDetail-media').querySelector('h2').textContent,brief:brief.getBoundingClientRect().height,actionPhotos:actions.querySelectorAll('img').length};})()`);
    const label=stage+' '+width+'x'+height+' '+theme+' '+JSON.stringify(m);
    assert.ok(m.page<=width+1&&m.horizontalOverflow<=1&&m.panel<=width,label);
    assert.ok(m.grid>=m.panel-2&&m.height>0&&m.brief>0,label);
    assert.ok(m.rows>=2&&m.columns>=2&&m.fit==='contain',label);
    assert.ok(width>=1280?m.tile>=245&&m.tile<=315:m.tile>=150&&m.tile<=320,label);
    if(width<=1280)assert.ok(m.scrollable,label);
    assert.equal(m.review,review,label);
    assert.equal(m.actionPhotos,0,label);
    assert.equal(m.title,submitted?'Submitted photographs':'All Media',label);
   }
  }
 }
});
