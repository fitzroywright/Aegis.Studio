const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync,existsSync}=require('node:fs');
const {mkdtemp,readFile,rm}=require('node:fs/promises');
const {spawn}=require('node:child_process');
const {createServer}=require('node:http');
const {join,resolve}=require('node:path');
const {tmpdir}=require('node:os');
const {setTimeout:delay}=require('node:timers/promises');
const root=resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
const chrome=[process.env.CHROME_BIN,'/usr/bin/google-chrome','/usr/bin/chromium','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(x=>x&&existsSync(x));
const links=[...readFileSync(join(root,'index.html'),'utf8').matchAll(/<link\s+rel="stylesheet"\s+href="([^"]+)"/g)].map(x=>'<link rel="stylesheet" href="'+x[1]+'">').join('');
const fixtures=[
 ['booking-calendar','<section class="st-page booking-calendar-page"><div class="st-board"><div class="st-content"><div class="booking-cal-toolbar"><div class="booking-cal-period"><button>Previous</button><h1>December</h1></div><div class="booking-cal-filters"><select><option>All locations</option></select></div></div><div class="booking-cal-layout"><div class="booking-cal-scroll"><div class="booking-cal-week">'+ '<span>Day</span>'.repeat(7)+'</div><div class="booking-cal-days">'+ '<div class="booking-cal-day"><button class="booking-cal-date">8</button><button class="booking-cal-pin">Booking</button></div>'.repeat(14)+'</div></div><aside class="booking-cal-details"><button class="primary">Open booking</button></aside></div></div></div></section>','.booking-cal-period button'],
 ['production','<div class="st-page"><div class="st-board production-main-board"><div class="st-content"><div class="production-board-view"><div class="production-board-filters"><input type="search"><button>Clear search</button></div><div class="production-kanban">'+ '<section class="production-lane"><header>Stage</header><div class="production-lane-list">Job</div></section>'.repeat(5)+'</div><footer class="production-board-pager"><button>Refresh</button></footer></div></div></div></div>','.production-board-filters button'],
 ['schedule','<div class="st-page ps-page"><div class="st-board ps-board"><div class="ps-toolbar"><div class="ps-filters"><label class="ps-header-filter">Role<select><option>All</option></select></label></div><div class="ps-calendar-tools"><div class="mw-day-nav"><button>Next</button></div></div></div><div class="ps-calendar"><div class="ps-calendar-inner">Schedule</div></div></div></div>','.ps-calendar-tools button'],
 ['jobs','<div class="sj-page"><div class="sj-board"><div class="sj-summary"><div class="sj-view-tabs"><button>Jobs</button></div><div class="sj-calendar"><div class="mw-day-nav"><button>Next</button></div></div></div><div class="sj-table-frame"><div class="sj-table-scroll"><table class="sj-table"><tbody><tr><td>Job</td><td>Client</td></tr></tbody></table></div></div></div></div>','.sj-view-tabs button'],
 ['tasks','<div class="st-tasks-page sj-page"><div class="sj-board"><div class="sj-summary"><button data-task-add>Add task</button></div><div class="sj-table-scroll"><table class="sj-table st-task-table"><tbody><tr><td>Task</td></tr></tbody></table></div></div></div>','[data-task-add]'],
 ['messages','<div class="st-messages-content st-page"><div class="st-board"><div class="st-content"><div class="studio-inbox-filters"><input type="search"><select><option>All messages</option></select></div><div class="st-inbox"><div class="studio-inbox-center">Messages</div><div class="studio-inbox-reading">Reading pane</div></div></div></div></div>','.studio-inbox-filters select'],
 ['workspaces','<div class="workspace-list-page"><div class="workspace-center-panel"><div class="workspace-grid-scroll"><div class="workspace-grid-table"><div class="workspace-column-header"><label>Search<input></label></div></div></div></div></div>','.workspace-column-header input'],
 ['clients','<div class="crm-jobs-parity crm-directory"><div class="crm-jobs-board"><div class="crm-directory-heading"><h1>Clients</h1><button class="primary">Add client</button></div><div class="crm-directory-layout"><div class="crm-jobs-frame">Clients</div></div></div></div>','.crm-directory-heading button'],
 ['session-plan-templates','<div class="spt-page"><div class="spt-row"><input><button>Add</button></div></div>','.spt-row button']
];
test('real Chromium: compact page fixtures fit the shared shell in four themes', {timeout:90000},async t=>{
 assert.ok(chrome,'Chrome is required; set CHROME_BIN');
 const dir=await mkdtemp(join(tmpdir(),'studio-responsive-'));
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/'){
   const [view,body]=fixtures[Number(url.searchParams.get('page'))||0];
   return res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">'+links+'<body data-studio-view="'+view+'" data-theme="studio-default"><div class="topbar"></div><div class="shell"><main><section class="generic" id="genericView">'+body+'</section></main><footer class="studio-shell-footer"></footer></div>');
  }
  const file=resolve(root,'.'+url.pathname);
  if(!file.startsWith(root+'/')||!file.endsWith('.css'))return res.writeHead(404).end();
  try{res.writeHead(200,{'Content-Type':'text/css'}).end(await readFile(file));}catch{res.writeHead(404).end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>server.close(r)));
 const child=spawn(chrome,['--headless','--no-sandbox','--disable-gpu','--remote-debugging-port=0','--user-data-dir='+dir,'about:blank'],{stdio:'ignore'});
 const exited=new Promise(r=>child.once('exit',r));
 t.after(async()=>{child.kill();await exited;await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50});});
 let port;for(let i=0;i<200&&!port;i++){try{port=(await readFile(join(dir,'DevToolsActivePort'),'utf8')).split('\n')[0];}catch{await delay(50);}}
 assert.ok(port,'Chrome started');
 const pages=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
 const socket=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);
 await new Promise((r,j)=>{socket.addEventListener('open',r,{once:true});socket.addEventListener('error',j,{once:true});});
 t.after(()=>socket.close());
 let id=0;const pending=new Map();
 socket.addEventListener('message',e=>{const m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id);}});
 const run=(method,params={})=>new Promise((r,j)=>{const n=++id;pending.set(n,m=>m.error?j(Error(m.error.message)):r(m.result));socket.send(JSON.stringify({id:n,method,params}));});
 const evaluate=async expression=>{const r=await run('Runtime.evaluate',{expression,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.text);return r.result.value;};
 for(let i=0;i<fixtures.length;i++){
  await run('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/?page='+i});
  for(let n=0;n<100;n++){if(await evaluate('document.readyState==="complete" && !!document.querySelector("#genericView") && location.search==='+JSON.stringify('?page='+i)))break;await delay(50);}
  for(const [width,height] of [[600,960],[960,600],[768,1024],[1440,900]]){
   await run('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
   for(const theme of ['studio-default','studio-comfort','office-light','fluent-dark']){
    const m=await evaluate('(()=>{document.body.dataset.theme='+JSON.stringify(theme)+';const el=document.querySelector('+JSON.stringify(fixtures[i][2])+');const shell=document.querySelector(".shell");return {documentWidth:document.documentElement.scrollWidth,shellWidth:shell.getBoundingClientRect().width,controlHeight:el.getBoundingClientRect().height,controlWidth:el.getBoundingClientRect().width};})()');
    const label=fixtures[i][0]+' '+width+'x'+height+' '+theme;
    assert.ok(m.documentWidth<=width+1,label+' document overflow '+JSON.stringify(m));
    assert.ok(m.shellWidth<=width+1,label+' shell overflow');
    assert.ok(m.controlHeight>0&&m.controlWidth>0,label+' control visible');
    if(width<=960)assert.ok(m.controlHeight>=43,label+' touch target '+JSON.stringify(m));
   }
  }
 }
});
