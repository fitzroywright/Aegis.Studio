const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{JSDOM}=require('jsdom');
const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
const settle=async()=>{for(let i=0;i<12;i++)await new Promise(r=>setImmediate(r));};
function fixture(t,{sessions=[{id:'morning',title:'Morning'}],edit=true,assets,subjects}={}){
 const dom=new JSDOM('<div id="conversationView"></div><div id="genericView"></div>',{url:'https://studio.test',runScripts:'outside-only'}),w=dom.window;t.after(()=>w.close());
 const writes=[],navigation=[];
 const people=subjects||[{id:'p',name:'Amara',reference:'1001',collection:'Class 6A',imageCount:1,status:'Photographed'},{id:'missing',name:'Sabrina',collection:'Class 6A',imageCount:0,status:'Not Photographed'},{id:'absent',name:'Malik',collection:'Class 6B',imageCount:0,status:'Absent'}];
 const media=assets||[{id:'a',versionId:'v',fileName:'portrait.CR3',contentType:'application/octet-stream',collection:'Class 6A',subjects:['p'],status:'Needs Review',uploadedBy:'Bryan',assignedTo:'editor'},{id:'b',versionId:'vb',fileName:'other.jpg',contentType:'image/jpeg',collection:'Unclassified',subjects:[],status:'Needs Sorting',uploadedBy:'Nicole'}];
 Object.assign(w,{genericView:w.document.getElementById('genericView'),conversationView:w.document.getElementById('conversationView'),studioNavigate:async(...args)=>navigation.push(args),openWorkspaceJob:async id=>navigation.push(['job',id]),confirm:()=>true,studioDialogDecision:async()=>({reason:'Wrong batch'}),StudioWorkflow:{open:async id=>navigation.push(['handoff',id])}});
 w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};w.HTMLDialogElement.prototype.close=function(){this.remove();};
 w.studioDialog=(title,html)=>{const d=w.document.createElement('dialog');d.innerHTML=`<h2>${title}</h2>${html}`;w.document.body.append(d);d.showModal();return d;};
 w.json=async(url,o)=>{if(o){writes.push({url,options:o,body:typeof o.body==='string'?JSON.parse(o.body):o.body});return url.endsWith('/uploads')?{assetId:'new',unmatched:false}:{};}
 const u=new URL(url,'https://studio.test');
 if(u.pathname==='/api/media/inbox')return {items:[]};
 if(u.pathname==='/api/jobs')return [{id:'j',workspaceId:'ws',title:'Graduation',status:'Photography'},{id:'other',workspaceId:'ws2',title:'Wedding',status:'Photography'}];
 if(u.pathname==='/api/workspaces')return [{id:'ws',name:'Kings Plaza'},{id:'ws2',name:'Weddings'}];
 if(u.pathname.endsWith('/access'))return {permissions:{manageProduction:edit}};
 if(u.pathname.endsWith('/shoot-sessions'))return sessions;
 if(u.pathname.endsWith('/session-plan'))return people;
 if(u.pathname.endsWith('/upload-batches'))return [];
 if(u.pathname.endsWith('/media')){const after=u.searchParams.get('after'),start=after?media.findIndex(a=>a.id===after)+1:0;return {collections:['Class 6A','Class 6B'],subjects:people,assets:media.slice(start,start+200),hasMore:start+200<media.length,totalAssets:media.length};}
 throw Error('Unexpected '+url);};
 w.eval(fs.readFileSync(path.join(root,'studio-status-order.js'),'utf8'));w.eval(fs.readFileSync(path.join(root,'subject-picker.js'),'utf8'));w.eval(fs.readFileSync(path.join(root,'media-review.js'),'utf8'));
 const q=s=>w.document.querySelector(s);
 const chooseJob=async(id='j')=>{q('[data-job]').value=id;await q('[data-job]').onchange();};
 const files=async names=>{Object.defineProperty(q('[data-files]'),'files',{configurable:true,value:names.map(name=>new w.File(['photo'],name))});q('[data-files]').onchange();await settle();};
 return {w,q,writes,navigation,chooseJob,files,media};
}
test('plan collections, coverage and missing-media destinations use real job subjects',async t=>{
 const f=fixture(t);await f.w.showMediaReview();await f.chooseJob();
 assert.match(f.q('[data-coverage]').textContent,/3 planned people \/ groups.*1 with media.*1 missing media.*1 absent/);
 assert.equal(f.q('[data-collection-name="Class 6B"]').textContent,'Class 6B0');
 f.q('[data-review-person="missing"]').click();assert.equal(f.q('[data-destination]').textContent,'Sabrina');assert.equal(f.q('[data-subject]').value,'missing');assert.equal(f.q('[data-collection]').value,'Class 6A');
 await f.files(['portrait.NEF']);assert.equal(f.writes[0].body.sessionId,'morning');assert.equal(f.writes[0].body.subjectId,'missing');assert.equal(f.writes[0].body.collection,'Class 6A');
 assert.equal(f.writes[1].body.get('uploadId'),f.writes[0].body.files[0].uploadId);
 assert.equal(f.writes.filter(x=>x.options.method==='PUT').length,0);assert.match(f.q('[data-progress]').textContent,/1 of 1 uploaded/);
});
test('opening a job selects its first associated session and lets staff change it',async t=>{
 const f=fixture(t,{sessions:[{id:'am',title:'Morning'},{id:'pm',title:'Afternoon'}]});await f.w.showMediaReview();await f.chooseJob();
 assert.equal(f.q('[data-session]').value,'am');
 assert.match(f.q('[data-destination-session]').textContent,/Morning/);
 f.q('[data-session]').value='pm';f.q('[data-session]').onchange();
 await f.files(['raw.CR3']);
 assert.equal(f.writes[0].body.sessionId,'pm');
 assert.equal(f.writes[0].body.collection,'Unclassified');
});
test('a failed file retries with its original receipt, skips successful files and freezes destination',async t=>{
 const f=fixture(t),read=f.w.json;let fail=true;
 f.w.json=async(url,o)=>{const response=await read(url,o);if(url.endsWith('/uploads')&&o.body.get('file').name==='fail.jpg'&&fail){fail=false;throw Error('Connection lost');}return response;};
 await f.w.showMediaReview();await f.chooseJob();await f.files(['good.jpg','fail.jpg']);
 assert.equal(f.q('[data-retry]').hidden,false);assert.equal(f.q('[data-job]').disabled,true);
 f.q('[data-collection-name="Class 6A"]').click();assert.equal(f.q('[data-collection]').value,'Unclassified');
 await f.q('[data-retry]').onclick();const declarations=f.writes.filter(x=>x.url.endsWith('/upload-batches'));assert.deepEqual(declarations[0].body,declarations[1].body);
 const uploads=f.writes.filter(x=>x.url.endsWith('/uploads'));assert.equal(uploads.length,3);assert.equal(uploads[1].body.get('uploadId'),uploads[2].body.get('uploadId'));assert.equal(f.q('[data-job]').disabled,false);
});
test('all media pages are loaded and coverage is independent of gallery filtering',async t=>{
 const assets=Array.from({length:205},(_,i)=>({id:'a'+String(i).padStart(3,'0'),fileName:i===204?'last.jpg':'image'+i+'.jpg',collection:'Class 6A',subjects:['p'],status:'Needs Review'}));
 const f=fixture(t,{assets});await f.w.showMediaReview();await f.chooseJob();assert.equal(f.w.document.querySelectorAll('[data-asset]').length,205,f.q('[data-feedback]').textContent+' / '+f.q('[data-gallery]').textContent);
 f.q('[data-search]').value='last.jpg';f.q('[data-search]').oninput();assert.equal(f.w.document.querySelectorAll('[data-asset]').length,1);assert.match(f.q('[data-coverage]').textContent,/1 missing media/);
});
test('RAW preview, original download, list and status filters survive the redesign',async t=>{
 const f=fixture(t);await f.w.showMediaReview();await f.chooseJob();const img=f.q('[data-gallery] img');assert.match(img.src,/versions\/by-id\/v\/preview/);img.onerror();assert.match(img.src,/preview\/fallback/);
 f.q('[data-detail="a"]').click();await settle();assert.match(f.q('dialog a').href,/versions\/by-id\/v\/content/);f.q('dialog').close();f.q('[data-view]').click();assert.ok(f.q('.studio-media-list'));
 f.q('[data-media-status]').value='Needs Sorting';f.q('[data-media-status]').onchange();assert.equal(f.w.document.querySelectorAll('[data-asset]').length,1);assert.equal(f.q('[data-asset]').dataset.asset,'b');
});
test('wedding photos support multiple people and collection moves preserve associations and production status',async t=>{
 const f=fixture(t);await f.w.showMediaReview();await f.chooseJob();f.q('[data-select="a"]').checked=true;f.q('[data-select="a"]').onchange();await f.q('[data-assign]').onclick();
 const target=f.q('dialog [data-target]');for(const option of target.options)option.selected=['p','missing'].includes(option.value);await f.q('dialog form').onsubmit({preventDefault(){}});
 assert.deepEqual(f.writes[0].body,{status:'Needs Review',collection:'Class 6A',subjects:['p','missing'],assignedTo:'editor',captureAtUtc:null});
 f.q('[data-select="a"]').checked=true;f.q('[data-select="a"]').onchange();await f.q('[data-move]').onclick();f.q('dialog [data-target]').value='Unclassified';await f.q('dialog form').onsubmit({preventDefault(){}});
 assert.equal(f.writes[1].body.collection,'Unclassified');assert.deepEqual(f.writes[1].body.subjects,['p']);
});
test('recursive folder drops read every directory batch and retain explicit destination',async t=>{
 const f=fixture(t);await f.w.showMediaReview();await f.chooseJob();f.q('[data-review-person="missing"]').click();
 const file=name=>({isFile:true,file:resolve=>resolve(new f.w.File(['photo'],name))});let read=0;
 const entry={isDirectory:true,createReader:()=>({readEntries:resolve=>resolve(read++===0?[file('one.jpg')]:read===2?[file('two.NEF')]:[])})};
 await f.q('[data-drop]').ondrop({preventDefault(){},dataTransfer:{items:[{webkitGetAsEntry:()=>entry}]}});
 assert.equal(f.writes[0].body.files.length,2);assert.equal(f.writes[0].body.collection,'Class 6A');assert.equal(f.writes[0].body.subjectId,'missing');
});
test('read-only staff can browse and navigate without upload or tagging controls enabled',async t=>{
 const f=fixture(t,{edit:false});await f.w.showMediaReview();await f.chooseJob();assert.equal(f.q('[data-choose]').disabled,true);await f.files(['photo.jpg']);assert.equal(f.writes.length,0);
 await f.q('[data-plan]').onclick();assert.equal(JSON.stringify(f.navigation[0]),JSON.stringify(['session-plan',{jobId:'j'}]));await f.q('[data-handoff]').onclick();assert.deepEqual(f.navigation[1],['handoff','j']);
});
test('paused upload survives leaving Media and returning, with the captured job and destination',async t=>{
 const f=fixture(t),read=f.w.json;let resume,started;const hold=new Promise(r=>resume=r),begin=new Promise(r=>started=r);
 f.w.json=async(url,o)=>{if(url.endsWith('/uploads')&&o.body.get('file').name==='one.jpg'){started();await hold;}return read(url,o);};
 await f.w.showMediaReview();await f.chooseJob();const input=f.q('[data-files]');Object.defineProperty(input,'files',{value:[new f.w.File(['x'],'one.jpg'),new f.w.File(['x'],'two.jpg')]});input.onchange();await begin;
 f.q('[data-pause]').click();await f.w.showMediaReview();assert.equal(f.q('[data-job]').value,'j',f.q('[data-feedback]').textContent+' / '+f.q('[data-job]').outerHTML);assert.equal(f.q('[data-job]').disabled,true);resume();await settle();assert.match(f.q('[data-progress]').textContent,/Paused/);f.q('[data-pause]').click();await settle();assert.equal(f.writes.filter(x=>x.url.endsWith('/uploads')).length,2);assert.equal(f.q('[data-job]').disabled,false);
});
test('failed batch can be explicitly cancelled without removing stored photos',async t=>{
 const f=fixture(t),read=f.w.json;f.w.json=async(url,o)=>{if(url.endsWith('/uploads'))throw Error('Offline');return read(url,o);};await f.w.showMediaReview();await f.chooseJob();await f.files(['fail.jpg']);await f.q('[data-cancel-upload]').onclick();const cancel=f.writes.find(x=>x.url.endsWith('/cancel'));assert.equal(cancel.body.reason,'Wrong batch');assert.equal(f.q('[data-job]').disabled,false);
});
test('a rejected declaration can be cleared without cancelling a server batch',async t=>{
 const f=fixture(t),read=f.w.json;
 f.w.json=async(url,o)=>{
  if(o?.method==='POST'&&url.endsWith('/upload-batches'))throw Object.assign(Error('This job is closed for changes.'),{status:400});
  return read(url,o);
 };
 await f.w.showMediaReview();await f.chooseJob();await f.files(['fail.jpg']);
 const clear=f.q('[data-cancel-upload]');
 assert.equal(clear.textContent,'Clear failed upload');
 assert.equal(f.q('[data-job]').disabled,true);
 await clear.onclick();
 assert.equal(f.writes.length,0);
 assert.equal(f.q('[data-job]').disabled,false);
 assert.match(f.q('[data-progress]').textContent,/Failed upload cleared/);
});
test('an uncertain declaration remains eligible for server cancellation after a rejected retry',async t=>{
 const f=fixture(t),read=f.w.json;
 let attempts=0;
 f.w.json=async(url,o)=>{
  if(o?.method==='POST'&&url.endsWith('/upload-batches')){
   if(++attempts===1)throw Error('Connection lost');
   throw Object.assign(Error('Declaration rejected'),{status:400});
  }
  return read(url,o);
 };
 await f.w.showMediaReview();await f.chooseJob();await f.files(['fail.jpg']);
 await f.q('[data-retry]').onclick();
 const cancel=f.q('[data-cancel-upload]');
 assert.equal(cancel.textContent,'Cancel remaining');
 await cancel.onclick();
 assert.ok(f.writes.some(x=>x.url.endsWith('/cancel')));
 assert.equal(f.q('[data-job]').disabled,false);
});
test('out-of-order job loads cannot overwrite the current job or its destination',async t=>{
 const f=fixture(t),read=f.w.json;let finish;const held=new Promise(r=>finish=r);f.w.json=async(url,o)=>{if(url.startsWith('/api/jobs/j/media?'))await held;return read(url,o);};await f.w.showMediaReview();const first=f.chooseJob('j');await settle();await f.chooseJob('other');finish();await first;assert.equal(f.q('[data-job]').value,'other');assert.match(f.q('[data-destination-session]').textContent,/Wedding/);
});

function withShell(f){
 const w=f.w;w.document.body.dataset.studioView='media';
 w.document.body.insertAdjacentHTML('afterbegin','<header class="topbar"></header><div class="shell"><main></main></div>');
 w.fetch=async()=>({ok:true,json:async()=>[]});
 w.eval(fs.readFileSync(path.join(root,'studio-shell-nav.js'),'utf8'));
 w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
 return ()=>f.q('#studioFooterWorkspaces');
}
test('footer is the only workspace selector and filters Media jobs without navigation',async t=>{
 const f=fixture(t),footer=withShell(f);
 f.w.sessionStorage.setItem('studio.footer.workspace.selection','ws');
 await f.w.showMediaReview();
 assert.equal(f.q('[data-workspace]'),null);assert.equal(footer().value,'ws');
 assert.deepEqual(Array.from(f.q('[data-job]').options,o=>o.value),['','j']);
 await f.chooseJob();footer().value='';await footer().onchange();
 assert.equal(f.q('[data-job]').value,'j');
 assert.deepEqual(Array.from(f.q('[data-job]').options,o=>o.value),['','j','other']);
 footer().value='ws2';await footer().onchange();
 assert.deepEqual(Array.from(f.q('[data-job]').options,o=>o.value),['','other']);
 assert.equal(f.q('[data-job]').value,'');assert.equal(f.q('[data-open-job]').disabled,true);
 assert.equal(f.w.sessionStorage.getItem('studio.footer.workspace.selection'),'ws2');
 assert.deepEqual(f.navigation,[]);
 await f.w.showMediaReview();assert.equal(footer().value,'ws2');
 assert.deepEqual(Array.from(f.q('[data-job]').options,o=>o.value),['','other']);
});
test('footer cannot change the destination of an unfinished upload and unlocks on cancellation',async t=>{
 const f=fixture(t),footer=withShell(f),read=f.w.json;
 f.w.json=async(url,o)=>{if(url.endsWith('/uploads'))throw Error('Offline');return read(url,o);};
 await f.w.showMediaReview();await f.chooseJob();await f.files(['fail.jpg']);
 assert.equal(footer().disabled,true);
 footer().value='ws2';await footer().onchange();
 assert.equal(footer().value,'');assert.equal(f.q('[data-job]').value,'j');
 assert.match(f.q('[data-feedback]').textContent,/current upload/);
 await f.w.showMediaReview();assert.equal(footer().disabled,true);assert.equal(f.q('[data-job]').value,'j');
 await f.q('[data-cancel-upload]').onclick();assert.equal(footer().disabled,false);
 footer().value='ws2';await footer().onchange();assert.equal(f.q('[data-job]').value,'');
});
test('opening a specific job aligns the footer workspace and successful uploads release it',async t=>{
 const f=fixture(t),footer=withShell(f);
 f.w.sessionStorage.setItem('studio.footer.workspace.selection','ws2');
 f.w.history.replaceState({studioJobId:'j'},'');
 await f.w.showMediaReview();
 assert.equal(footer().value,'ws');assert.equal(f.q('[data-job]').value,'j');
 await f.files(['photo.jpg']);assert.equal(footer().disabled,false);
 assert.equal(f.writes[0].body.collection,'Unclassified');
});

test('upload queue appears during transfer, preserves the destination and collapses on success',async t=>{
 const f=fixture(t),read=f.w.json;let finish,started;const held=new Promise(r=>finish=r),begin=new Promise(r=>started=r);
 f.w.json=async(url,o)=>{if(url.endsWith('/uploads')){started();await held;}return read(url,o);};
 await f.w.showMediaReview();await f.chooseJob();assert.equal(f.q('[data-transfer]').hidden,true);
 assert.match(f.q('[data-job-context]').textContent,/Graduation/);assert.match(f.q('[data-session]').selectedOptions[0].textContent,/Morning/);
 const input=f.q('[data-files]');Object.defineProperty(input,'files',{value:[new f.w.File(['photo'],'portrait.jpg',{type:'image/jpeg'})]});input.onchange();await begin;
 assert.equal(f.q('[data-transfer]').hidden,false);assert.ok(f.q('.has-transfer'));assert.match(f.q('[data-queue]').textContent,/portrait.jpg.*Uploading/);
 assert.equal(f.q('[data-job]').disabled,true);assert.equal(f.q('[data-session]').disabled,true);finish();await settle();
 assert.equal(f.q('[data-transfer]').hidden,true);assert.equal(f.q('.has-transfer'),null);assert.equal(f.q('[data-job]').disabled,false);
});
test('explicit inbox uploads keep failures visible and retry the original upload identity',async t=>{
 const f=fixture(t),read=f.w.json;let fail=true;
 f.w.json=async(url,o)=>{const result=await read(url,o);if(url==='/api/media/inbox/uploads'&&fail){fail=false;throw Error('Connection lost');}return result;};
 await f.w.showMediaReview();await f.chooseJob();f.q('[data-inbox-mode]').click();assert.equal(f.q('[data-destination]').textContent,'Media Inbox');
 await f.files(['inbox.jpg']);assert.equal(f.q('[data-transfer]').hidden,false);assert.ok(f.q('[data-inbox-retry]'));
 await f.q('[data-inbox-retry]').onclick();assert.equal(f.writes.length,2);assert.equal(f.writes[0].url,'/api/media/inbox/uploads');
 assert.equal(f.writes[0].body.get('uploadId'),f.writes[1].body.get('uploadId'));assert.equal(f.q('[data-transfer]').hidden,true);
});

test('searchable grouped subjects select the photo filter and upload destination together',async t=>{
 const f=fixture(t);await f.w.showMediaReview();await f.chooseJob();await settle();
 f.q('[data-find-person]').click();const wrap=f.q('[data-subject]').parentElement,input=wrap.querySelector('[role=combobox]');
 input.value='Sabrina';input.dispatchEvent(new f.w.Event('input'));wrap.querySelector('[role=option]').click();
 assert.equal(f.q('[data-subject]').value,'missing');assert.equal(f.q('[data-person]').value,'missing');assert.equal(f.q('[data-collection]').value,'Class 6A');
 assert.match(f.q('[data-destination-session]').textContent,/Graduation.*Morning.*Sabrina/);
 f.q('[data-collection-name=""]').click();assert.equal(f.w.document.querySelectorAll('[data-asset]').length,2);assert.equal(f.q('[data-person]').value,'');
 f.q('[data-collection-name="Unclassified"]').click();assert.equal(f.w.document.querySelectorAll('[data-asset]').length,1);assert.equal(f.q('[data-asset]').dataset.asset,'b');
});

test('job and destination popovers close and cannot reopen during a captured transfer',async t=>{
 const f=fixture(t),read=f.w.json;let finish,started;const hold=new Promise(r=>finish=r),begin=new Promise(r=>started=r);
 f.w.json=async(url,o)=>{if(url.endsWith('/uploads')){started();await hold;}return read(url,o);};
 await f.w.showMediaReview();await f.chooseJob();f.q('[data-destination-chooser]').open=true;
 const input=f.q('[data-files]');Object.defineProperty(input,'files',{value:[new f.w.File(['photo'],'one.jpg')]});input.onchange();await begin;
 for(const key of ['data-job-chooser','data-destination-chooser']){const chooser=f.q('['+key+']');assert.equal(chooser.open,false);const e=new f.w.MouseEvent('click',{bubbles:true,cancelable:true});chooser.querySelector('summary').dispatchEvent(e);assert.equal(e.defaultPrevented,true);}
 finish();await settle();assert.equal(f.q('[data-job-chooser] summary').getAttribute('aria-disabled'),'false');
});


test('Media chooses an associated session on navigation to a job and respects a previously chosen session',async t=>{
 const f=fixture(t,{sessions:[{id:'first',title:'Primary session'},{id:'second',title:'Additional session'}]});
 f.w.history.replaceState({studioJobId:'j'},'');
 await f.w.showMediaReview();
 assert.equal(f.q('[data-job]').value,'j');
 assert.equal(f.q('[data-session]').value,'first');
 f.q('[data-session]').value='second';f.q('[data-session]').onchange();
 await f.w.showMediaReview();
 assert.equal(f.q('[data-session]').value,'second');
});
