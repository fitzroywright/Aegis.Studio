const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const {JSDOM}=require('jsdom');
const code=fs.readFileSync(path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/client-reminders.js'),'utf8');
const settle=()=>new Promise(r=>setTimeout(r,15));
function setup(t){const dom=new JSDOM('<body data-studio-view="clients"><div id="conversationView"></div><div id="genericView"></div></body>',{url:'https://studio.test',runScripts:'outside-only'}),w=dom.window;t.after(()=>w.close());
const state={calls:[],fail:false,view:{items:[],sources:[{kind:'Shoot',sourceId:'s',anchorAtUtc:'2026-11-01T15:00:00Z',detail:'1 November',location:'Studio A'}],preview:{client:'Andrea',job:'Portrait',email:'a@example.test',timeZone:'America/Jamaica'},preferences:{emailAllowed:false,whatsAppAllowed:false},rules:[],canManage:true,templates:[{kind:'Shoot',label:'Upcoming shoot',offsetHours:-48,subject:'Session {job}',body:'Hello {client}, {detail} at {location}'},{kind:'FollowUp',label:'Follow-up',offsetHours:24,subject:'{job}',body:'Hello {client}'}]}};
w.json=async(url,options)=>{state.calls.push({url,options});if(options){if(state.fail)throw Error('Network unavailable');return{id:'new'};}if(url==='/api/client-reminders')return state.view.items;return state.view;};
w.StudioPage={setCount(){}};w.conversationView=w.document.querySelector('#conversationView');w.genericView=w.document.querySelector('#genericView');w.studioDialog=(title,html)=>{const d=w.document.createElement('dialog');d.innerHTML=html;d.close=()=>d.remove();w.document.body.append(d);return d;};w.eval(code);return{w,state};}
test('preferences have their own section and saving does not schedule or send',async t=>{
 const {w,state}=setup(t);
 const dialog=await w.StudioClientReminders.open('j');
 const settings=dialog.querySelector('.reminder-settings');
 const prefs=settings.querySelector('[data-rem-section="preferences"]');
 assert.equal(prefs.open,false);
 assert.ok(settings.querySelector('[data-rem-section="rules"]'));
 assert.ok(dialog.querySelector('.reminder-workspace [data-rem-composer]'));
 assert.ok(dialog.querySelector('.reminder-history table'));
 prefs.open=true;
 const form=prefs.querySelector('[data-rem-prefs]');
 assert.equal(form.elements.email.checked,false);
 assert.equal(form.elements.whatsapp.checked,false);
 form.elements.email.checked=true;
 form.dispatchEvent(new w.Event('submit',{cancelable:true}));
 await settle();
 assert.equal(dialog.querySelector('[data-rem-section="preferences"]').open,true);
 const writes=state.calls.filter(c=>c.options);
 assert.equal(writes.length,1);
 assert.equal(writes[0].options.method,'PUT');
 assert.deepEqual(JSON.parse(writes[0].options.body),{emailAllowed:true,whatsAppAllowed:false});
});
test('composer previews real event details and retries with the same operation ID',async t=>{const {w,state}=setup(t);await w.StudioClientReminders.open('j');let form=w.document.querySelector('[data-rem-composer] form');assert.equal(form.elements.body.value,'Hello Andrea, 1 November at Studio A');state.fail=true;form.dispatchEvent(new w.Event('submit',{cancelable:true}));await settle();assert.match(form.querySelector('[role=alert]').textContent,/Network/);state.fail=false;form.dispatchEvent(new w.Event('submit',{cancelable:true}));await settle();const writes=state.calls.filter(c=>c.options?.method==='POST');assert.equal(writes.length,2);assert.equal(JSON.parse(writes[0].options.body).id,JSON.parse(writes[1].options.body).id);assert.equal(JSON.parse(writes[1].options.body).sourceId,'s');});
test('missing client action cannot schedule an unrelated reminder',async t=>{const {w,state}=setup(t);state.view.sources=[];await w.StudioClientReminders.open('j');const form=w.document.querySelector('[data-rem-composer] form');form.dispatchEvent(new w.Event('submit',{cancelable:true}));await settle();assert.match(form.querySelector('[role=alert]').textContent,/No outstanding/);assert.equal(state.calls.filter(c=>c.options).length,0);});
test('view-only users see history without send or preference controls',async t=>{const {w,state}=setup(t);state.view.canManage=false;await w.StudioClientReminders.open('j');assert.equal(w.document.querySelector('[data-rem-composer]'),null);assert.equal(w.document.querySelector('[data-rem-prefs]'),null);assert.match(w.document.querySelector('dialog').textContent,/Reminder history/);});
test('client reminder history escapes content and never calls provider endpoints',async t=>{const {w,state}=setup(t);state.view.items=[{id:'r',jobId:'j',jobTitle:'<img src=x onerror=bad()>',kind:'Shoot',channel:'Email',recipient:'a@example.test',scheduledAtUtc:'2026-11-01T15:00:00Z',subject:'Reminder',body:'<script>bad()</script>',status:'Queued',deliveryStatus:'Attention',deliveryError:'Outcome uncertain',canManage:true}];await w.StudioClientReminders.mountClient(w.genericView,[{id:'j',title:'Portrait'}]);assert.equal(w.genericView.querySelector('img,script'),null);assert.equal(w.genericView.querySelectorAll('[data-rem-row]').length,1);assert.equal(w.genericView.querySelector('[data-rem-client-job]').options.length,2);assert.equal(w.genericView.querySelector('[data-rem-action="retry"]'),null);assert.equal(state.calls.some(c=>c.options),false);});


test('client reminder tab loads only the supplied linked jobs and opens the selected job',async t=>{
 const {w,state}=setup(t);
 await w.StudioClientReminders.mountClient(w.genericView,[{id:'linked',title:'Portrait'}]);
 assert.deepEqual(state.calls.map(c=>c.url),['/api/jobs/linked/client-reminders']);
 const select=w.genericView.querySelector('[data-rem-client-job]');select.value='linked';
 w.genericView.querySelector('[data-rem-client-open]').click();await settle();
 assert.equal(state.calls.at(-1).url,'/api/jobs/linked/client-reminders');assert.ok(w.document.querySelector('dialog [data-rem-composer]'));
});
test('client reminder tab handles no jobs and discards results after leaving the client',async t=>{
 const {w,state}=setup(t);await w.StudioClientReminders.mountClient(w.genericView,[]);
 assert.match(w.genericView.textContent,/Create a job/);assert.equal(state.calls.length,0);
 let release,current=true;w.json=()=>new Promise(resolve=>release=resolve);
 const loading=w.StudioClientReminders.mountClient(w.genericView,[{id:'old',title:'Old job'}],()=>current);
 current=false;w.genericView.innerHTML='<p>New client</p>';release(state.view);await loading;
 assert.equal(w.genericView.textContent,'New client');
});
