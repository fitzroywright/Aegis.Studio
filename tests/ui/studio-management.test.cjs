const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),{JSDOM}=require('jsdom');
const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
function setup(t,administrator=true){
 const dom=new JSDOM(fs.readFileSync(path.join(root,'index.html'),'utf8'),{runScripts:'outside-only',url:'https://studio.test/#studio=studio-management'}),w=dom.window;t.after(()=>w.close());
 Object.assign(w,{esc:String,money:String,workspaceCache:[],workspaceAccessCache:[],studioRolesCache:[],selectedWorkspace:null,renderWorkspaceMenu(){},renderWorkspaceAdminRow:()=>'',renderEmployeeDirectorySection:()=>'<section>Staff directory and Roles</section>',renderSecurityRolesSection:()=>'<section>Roles</section>',renderWorkflowSection:()=>'<section>Workflows</section>',hydrateWorkspaceManagers:async()=>{},refreshStudioEmployees:async()=>{},refreshWorkflowList:async()=>{},renderGlobalRoleAdministration:async()=>{},renderAnnouncementAdministration:async()=>{},loadWorkspaces:async()=>{},studioGetCurrentDemoDataRun:async()=>null});
 w.json=async url=>url==='/api/auth/me'?{user:{isAdministrator:administrator}}:url==='/api/studio/about'?{deployedVersion:'abc123',deployedAtUtc:'2026-11-01T07:00:00Z',environment:'Demo',isDemo:true,publicSiteConfigured:true,lastSuccessfulPublicSiteSyncAtUtc:'2026-11-01T07:30:00Z'}:url==='/api/admin/studio-status'?{database:'Ready',storage:{provider:'Local',available:true,writable:true},previews:{queued:2,failed:0,unsupported:0},messaging:{queuedEmails:1,failedNotifications:0},checkedAtUtc:'2026-10-27T22:00:00Z'}:[];
 w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};w.HTMLDialogElement.prototype.close=function(){this.open=false;};
 w.ResizeObserver=class{observe(){} disconnect(){}};w.requestAnimationFrame=fn=>w.setTimeout(fn,0);
 for(const file of ['studio-access.js','studio-message-card.js','studio-page.js','studio-dialog.js','studio-admin.js','intake-roster.js','booking-sessions.js','commercial.js','studio-navigation.js'])w.eval(fs.readFileSync(path.join(root,file),'utf8'));
 return {w,dom};
}
test('About contains product, support and demo tools; Staff and Roles share one page',async t=>{
 const {w}=setup(t);await new Promise(resolve=>w.setTimeout(resolve,0));await w.studioNavigate('about');
 assert.equal(w.document.querySelector('.st-page').getAttribute('aria-label'),'About');assert.equal(w.document.querySelector('.st-toolbar h1'),null);
 assert.equal(w.document.querySelector('[data-service-status],[data-service-audit]'),null);assert.ok(w.document.querySelector('[data-demo-remove]'));assert.ok(w.document.querySelector('[data-load-demo]'));
 assert.equal(w.document.querySelector('.studio-about-logo-player .studio-about-logo').getAttribute('src'),'/thinking-machines-about-once.gif');
 assert.equal(w.document.querySelectorAll('.studio-about-logo-player').length,1);
 assert.match(w.document.querySelector('.studio-about').textContent,/it@thinkingmachines.ltd.*America\/Jamaica/s);
 assert.equal(w.document.querySelector('.studio-about h2'),null);
 assert.equal(w.document.querySelectorAll('.studio-about-grid > .studio-about-card').length,2);
 assert.equal(w.document.querySelector('.st-content.st-card-scroll'),null);
 assert.equal(w.StudioAdmin.entries.map(entry=>entry.view).join(','),'business-calendar,opening-hours,staff-roles,taxes-discounts,workspace-management,job-templates,work-order-templates,session-plan-templates,quotation-templates,workflow-automation,intake-diagnostics,service-health,website-sync,website-imports,operational-audit,about');assert.equal(w.StudioAdmin.entries.some(entry=>['studio-management','demo-data','staff-admin','roles-admin','api-site-key','booking-sessions'].includes(entry.view)),false);
 for(const [view,text] of [['staff-roles','Staff directory']]){
  await w.studioNavigate(view);assert.ok(w.document.getElementById('genericView').textContent.includes(text),view);assert.equal(w.document.querySelector('[data-service-status],#studioDemoLoader'),null);assert.equal(w.location.hash.includes('studio='+view),true);
  if(view==='staff-roles')assert.match(w.document.getElementById('genericView').textContent,/Staff directory.*Roles/s);
 }
 for(const [old,canonical] of [['admin','about'],['studio-management','about'],['demo-data','about'],['staff-admin','staff-roles'],['roles-admin','staff-roles']]){await w.studioNavigate(old);assert.equal(w.document.body.dataset.studioView,canonical);assert.match(w.location.hash,new RegExp('studio='+canonical));}
});
test('Staff and Roles retains its administrator access check',async t=>{
 const {w}=setup(t,false);await new Promise(resolve=>w.setTimeout(resolve,0));await w.studioNavigate('staff-roles');
 assert.match(w.document.getElementById('genericView').textContent,/You don’t have access to this page/);assert.equal(w.document.querySelector('[data-demo-remove]'),null);
});
test('ordinary signed-in staff can open About without privileged controls or API reads',async t=>{
 const {w}=setup(t,false);await new Promise(resolve=>w.setTimeout(resolve,0));const read=w.json,calls=[];w.json=async(url,options)=>{calls.push(url);return read(url,options);};
 await w.studioNavigate('about');
 assert.match(w.document.querySelector('.studio-about').textContent,/it@thinkingmachines\.ltd.*Aegis\.Studio/s);
 assert.equal(w.document.querySelector('.st-page').getAttribute('aria-label'),'About');
 assert.equal(w.document.querySelector('[data-about-api-key],[data-api-key-generate],[data-service-audit],[data-service-status],#studioDemoLoader'),null);
 assert.equal(calls.some(url=>url.startsWith('/api/admin/')||url==='/api/security/roles'||url==='/api/workspace-access'),false);
});
test('legacy About aliases show staff information without opening administrative tools',async t=>{
 const {w}=setup(t,false);await new Promise(resolve=>w.setTimeout(resolve,0));
 for(const view of ['studio-management','demo-data','api-site-key']){
  await w.studioNavigate(view);assert.equal(w.document.body.dataset.studioView,'about');assert.ok(w.document.querySelector('.studio-about'));
  assert.equal(w.document.querySelector('[data-about-api-key],[data-service-audit],[data-demo-remove],[data-load-demo]'),null);
 }
});
test('About fails closed when the signed-in user cannot be loaded',async t=>{
 const {w}=setup(t,false);await new Promise(resolve=>w.setTimeout(resolve,0));w.json=async()=>{throw Error('Session expired');};await w.studioNavigate('about');
 assert.match(w.document.getElementById('genericView').textContent,/Sign in required/);assert.equal(w.document.querySelector('.studio-about,[data-about-api-key]'),null);
});
test('the avatar menu contains one Preferences action and no separate Administration entry',t=>{
 const {w}=setup(t);const labels=[...w.document.querySelectorAll('.user-menu-popover button')].map(b=>b.textContent);
 assert.deepEqual(labels,['Preferences','Notifications','Sign Out']);assert.equal(w.document.querySelector('#profileDialog h2').textContent,'Preferences');
});


test('every extracted admin route denies non-administrators before rendering controls',async t=>{
 const {w}=setup(t,false);await new Promise(resolve=>w.setTimeout(resolve,0));for(const view of ['staff-admin','roles-admin','workflows-admin']){
  await w.studioNavigate(view);assert.match(w.document.getElementById('genericView').textContent,/You don’t have access to this page/);assert.equal(w.document.querySelector('[data-about-api-key],[data-api-key-generate],[data-demo-remove],#publicBookingCatalog'),null);
 }
});
test('About support card opens the existing key generator in a dialog without changing the page',async t=>{
 const {w}=setup(t);await new Promise(resolve=>w.setTimeout(resolve,0));
 w.studioDialog=(title,body)=>{const dialog=w.document.createElement('dialog');dialog.innerHTML=body;dialog.close=()=>{dialog.open=false;dialog.remove();dialog.dispatchEvent(new w.Event('close'));};w.document.body.append(dialog);dialog.showModal();return dialog;};
 await w.studioNavigate('about');assert.ok(w.document.querySelector('.studio-about [data-about-api-key]'));assert.equal(w.document.querySelector('[data-api-key-generate]'),null);
 w.document.querySelector('[data-about-api-key]').click();const button=w.document.querySelector('[data-api-key-generate]');const dialog=button.closest('dialog');button.click();
 const credential=JSON.parse(dialog.querySelector('[data-api-key-credential]').value);assert.equal(credential.id,'studio');assert.match(credential.secret,/^[a-f0-9]{64}$/);assert.ok(credential.scopes.includes('gallery:publish'));assert.ok(!credential.scopes.includes('payment:verified'));assert.equal(dialog.querySelector('[data-api-key-setting]').value,'PublicSite__IntegrationToken='+credential.secret);
 button.click();assert.notEqual(JSON.parse(dialog.querySelector('[data-api-key-credential]').value).secret,credential.secret);assert.equal(w.localStorage.length,0);assert.equal(w.document.body.dataset.studioView,'about');
 await w.studioNavigate('staff-roles');await new Promise(resolve=>w.setTimeout(resolve,0));assert.equal(w.document.querySelector('dialog [data-api-key-credential]'),null);
 await w.studioNavigate('api-site-key');assert.equal(w.document.body.dataset.studioView,'about');assert.ok(w.document.querySelector('.studio-about [data-about-api-key]'));
});
test('About retains demo removal confirmation and does not mutate data on cancellation',async t=>{
 const {w}=setup(t);await new Promise(resolve=>w.setTimeout(resolve,0));await w.studioNavigate('about');const read=w.json,writes=[];
 w.json=async(url,options)=>{if(options?.method==='POST'){writes.push({url,options});return{message:'Demo removed.'};}return read(url,options);};
 w.studioDialogDecision=async()=>null;const button=w.document.querySelector('[data-demo-remove]');await button.onclick();assert.equal(writes.length,0);
 w.studioDialogDecision=async()=>({confirmation:'REMOVE STUDIO DEMO DATA'});await button.onclick();assert.equal(writes.length,1);assert.equal(writes[0].url,'/api/admin/connected-workflow/demo-data/remove');assert.equal(JSON.parse(writes[0].options.body).confirmation,'REMOVE STUDIO DEMO DATA');assert.equal(button.disabled,false);assert.match(w.document.querySelector('[data-demo-status]').textContent,/Demo removed/);
});





test('Demo generation warns that manually created records are cleared and cancellation does not start a run',async t=>{
 const {w}=setup(t);await new Promise(resolve=>w.setTimeout(resolve,0));await w.studioNavigate('about');
 const panel=w.document.querySelector('#studioDemoLoader');
 assert.match(panel.querySelector('.studio-about-demo-warning').textContent,/clears all Studio business records and stored files, including manually created records/);
 let started=0;w.studioLoadDemoData=async()=>{started++;return{message:'Demo regenerated.'};};
 w.studioDialogDecision=async(title,markup)=>{assert.match(markup,/including manually created records/);return null;};
 await panel.querySelector('[data-load-demo]').onclick();assert.equal(started,0);
 w.studioDialogDecision=async()=>({confirmation:'REMOVE STUDIO DEMO DATA'});
 await panel.querySelector('[data-load-demo]').onclick();assert.equal(started,1);
 assert.match(panel.querySelector('[data-demo-status]').textContent,/Demo regenerated/);
});

test('About shows deployment metadata, Jamaica dates and Demo label to signed-in staff',async t=>{
 const {w}=setup(t,false);await new Promise(resolve=>w.setTimeout(resolve,0));await w.studioNavigate('about');
 const card=w.document.querySelector('.studio-about');
 assert.match(card.textContent,/DEMO ENVIRONMENT/);assert.match(card.textContent,/Deployed versionabc123/);
 assert.match(card.textContent,/Deploy date.*Jamaica/s);
 assert.deepEqual(Array.from(card.querySelectorAll('dl dt'),field=>field.textContent),['Environment','Deployed version','Build date','Deploy date','Support','Product','Time zone','Installation']);
});
test('Production never shows Demo and missing timestamps are explicit',async t=>{
 const {w}=setup(t,false);await new Promise(resolve=>w.setTimeout(resolve,0));const read=w.json;
 w.json=async url=>url==='/api/studio/about'?{deployedVersion:'v1',environment:'Production',isDemo:false,publicSiteConfigured:true}:read(url);
 await w.studioNavigate('about');const text=w.document.querySelector('.studio-about').textContent;
 assert.doesNotMatch(text,/DEMO ENVIRONMENT/);assert.match(text,/Production/);assert.match(text,/Deploy dateNot recorded/);assert.doesNotMatch(text,/Last successful public-site sync/);
});
test('About metadata failure leaves support available and reports unavailable information',async t=>{
 const {w}=setup(t,false);await new Promise(resolve=>w.setTimeout(resolve,0));const read=w.json;
 w.json=async url=>{if(url==='/api/studio/about')throw Error('Unavailable');return read(url);};
 await w.studioNavigate('about');const text=w.document.querySelector('.studio-about').textContent;
 assert.match(text,/Deployed versionUnavailable/);assert.match(text,/it@thinkingmachines.ltd/);assert.doesNotMatch(text,/DEMO ENVIRONMENT/);
});

test('Diagnostics opens the tools as dialogs from the shared Admin submenu',async t=>{
 const {w}=setup(t);
 const host=w.document.createElement('div');w.document.body.append(host);
 const original=w.json;
 let healthReads=0;
 w.json=async url=>{
  if(url==='/api/admin/studio-status'&&++healthReads===1)throw Error('Health check unavailable');
  if(url==='/api/admin/website-imports')return [];
  if(url==='/api/admin/operations/audit?count=100')return [{path:'/studio'}];
  return original(url);
 };
 w.StudioAdmin.mountMenu(host);await new Promise(resolve=>w.setTimeout(resolve,0));
 const diagnostics=host.querySelector('[aria-label=Diagnostics]');
 assert.deepEqual([...diagnostics.children].map(button=>button.textContent),
  ['Intake and Email Delivery','Service Health','Website Sync','Website Imports','Operational Audit']);
 const group=diagnostics.closest('details');
 const summary=group.querySelector('summary');
 host.querySelector('.studio-admin-menu').open=true;
 summary.focus();
 summary.dispatchEvent(new w.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
 assert.equal(w.document.activeElement,diagnostics.firstElementChild);
 w.document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
 assert.equal(w.document.activeElement.textContent,'Service Health');
 for(const [view,title,size,content] of [
  ['intake-diagnostics','Intake and Email Delivery','small',/Select intake/],
  ['service-health','Service Health','small',/Health check unavailable/],
  ['website-sync','Website Sync','small',/Last successful sync.*Jamaica/s],
  ['website-imports','Website Imports','wide',/No website imports recorded/],
  ['operational-audit','Operational Audit','wide',/\/studio/]
 ]){
  await diagnostics.querySelector('[data-studio-admin-view="'+view+'"]').onclick();
  const dialog=w.document.querySelector('dialog[open]');
  assert.equal(dialog.querySelector('h2').textContent,title);
  assert.equal(dialog.dataset.dialogSize,size);
  assert.match(dialog.textContent,content);
  if(view==='service-health'){
   await dialog.querySelector('[data-refresh-diagnostic]').onclick();
   assert.match(dialog.textContent,/DatabaseReady.*StorageLocal · Writable/s);
  }
  dialog.close();
 }
});
