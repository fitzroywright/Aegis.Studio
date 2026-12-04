const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {JSDOM}=require('jsdom');

const code=fs.readFileSync(path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/studio-shell-nav.js'),'utf8');

function setup({admin=false}={}){
 const dom=new JSDOM('<body data-studio-view="today"><header class="topbar"></header><nav id="studioBreadcrumb"></nav><div id="studioPageTools"></div><div class="shell"><main></main></div><input id="studioSearch"></body>',{url:'https://studio.test/',runScripts:'outside-only'});
 const w=dom.window;
 const calls=[];
 w.studioNavigate=async view=>{calls.push(view);w.document.body.dataset.studioView=view;};
 w.json=async()=>({user:{isAdministrator:admin}});
 w.fetch=async()=>({ok:true,json:async()=>[]});
 w.eval(code);
 w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
 return {w,dom,calls};
}

test('breadcrumbs return to Dashboard without leaving Studio',async t=>{
 const {w,dom,calls}=setup();t.after(()=>dom.window.close());
 await w.studioNavigate('workspaces');w.StudioShell.sync('workspaces');
 w.document.querySelector('[data-studio-crumb="dashboard"]').click();
 await new Promise(r=>setTimeout(r,0));
 assert.deepEqual(calls,['workspaces','dashboard']);assert.equal(w.location.href,'https://studio.test/');
});
test('Studio logo returns every page to Dashboard through shared navigation',async t=>{
 const html=fs.readFileSync(path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/index.html'),'utf8');
 const dom=new JSDOM(html,{url:'https://studio.test/',runScripts:'outside-only'});t.after(()=>dom.window.close());
 const w=dom.window,calls=[];
 w.studioNavigate=async view=>{calls.push(view);};w.fetch=async()=>({ok:true,json:async()=>[]});
 w.eval(code);w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
 const logo=w.document.querySelector('a[data-studio-home]');
 assert.ok(logo);assert.equal(logo.getAttribute('href'),'#studio=dashboard');assert.match(logo.getAttribute('aria-label'),/Today/);
 assert.equal(w.document.getElementById('studioTodayBrandTitle').getAttribute('aria-label'),'Today');
 for(const view of ['jobs','workspaces','frontdesk','schedule','production','clients','media']){
  w.document.body.dataset.studioView=view;w.StudioShell.sync(view);
  const event=new w.MouseEvent('click',{bubbles:true,cancelable:true,button:0});
  logo.querySelector('img').dispatchEvent(event);assert.equal(event.defaultPrevented,true);
 }
 assert.deepEqual(calls,Array(7).fill('dashboard'));
 const modified=new w.MouseEvent('click',{bubbles:true,cancelable:true,button:0,ctrlKey:true});
 logo.dispatchEvent(modified);assert.equal(modified.defaultPrevented,false);assert.equal(calls.length,7);
});
test('shared shell has one navigation toolstrip and no Page actions or context cards',async t=>{
 const {w,dom}=setup();t.after(()=>dom.window.close());await w.studioNavigate('about');w.StudioShell.sync('about');
 assert.equal(w.document.querySelector('.shell>aside,[data-rail-toggle],#studioPageMenu,#studioPageContext'),null);
 for(const view of ['jobs','frontdesk'])assert.ok(w.document.querySelector('#studioNavigationTools [data-studio-side="'+view+'"]'));
 assert.match(w.document.getElementById('studioBreadcrumb').textContent,/Today.*About/);
});

test('the compact Menu controls the shared navigation and returns focus on Escape',t=>{
 const {w,dom}=setup();t.after(()=>dom.window.close());
 const host=w.document.getElementById('studioNavigationToolstrip');
 const tools=w.document.getElementById('studioNavigationTools');
 assert.equal(host.parentElement,w.document.querySelector('.topbar'));
 const toggle=host.querySelector('.studio-navigation-toggle');
 const panel=w.document.getElementById(toggle.getAttribute('aria-controls'));
 assert.equal(panel.contains(tools),true);
 assert.equal(tools.children.length,3);
 assert.equal(toggle.getAttribute('aria-expanded'),'false');
 toggle.click();
 assert.equal(toggle.getAttribute('aria-expanded'),'true');
 const reports=panel.querySelector('.studio-reports-menu');
 const summary=reports.querySelector('summary');
 reports.open=true;
 summary.focus();
 const escape=()=>w.document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
 escape();
 assert.equal(reports.open,false);
 assert.equal(toggle.getAttribute('aria-expanded'),'true');
 escape();
 assert.equal(toggle.getAttribute('aria-expanded'),'false');
 assert.equal(w.document.activeElement,toggle);
 toggle.click();
 tools.querySelector('[data-studio-side="media"]').click();
 assert.equal(toggle.getAttribute('aria-expanded'),'false');
 toggle.click();
 w.document.body.click();
 assert.equal(toggle.getAttribute('aria-expanded'),'false');
});

test('toolstrip routes once and remains the single navigation after page changes',async t=>{
 const {w,dom,calls}=setup();t.after(()=>dom.window.close());
 const tools=w.document.getElementById('studioNavigationTools');
 for(const view of ['frontdesk','jobs','schedule','media']){
  tools.querySelector(`[data-studio-side="${view}"]`).click();
  w.StudioShell.sync(view);
  assert.equal(tools.querySelector('[aria-current="page"]').dataset.studioSide,view);
  assert.notEqual(tools.inert,true);
 }
 assert.deepEqual(calls,['frontdesk','jobs','schedule','media']);
 assert.equal(w.document.querySelectorAll('#studioNavigationTools').length,1);
 assert.equal(w.document.querySelectorAll('#studioContextRail [data-studio-side]').length,0);
 assert.equal(w.document.querySelector('[data-studio-side="operations-management"]'),null);
});

test('navigation buttons accept keyboard focus and direct activation',t=>{
 const {w,dom,calls}=setup();t.after(()=>dom.window.close());
 const button=w.document.querySelector('#studioNavigationTools [data-studio-side="frontdesk"]');
 button.focus();assert.equal(w.document.activeElement,button);
 button.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
 assert.equal(w.document.activeElement,button);
 button.click();assert.deepEqual(calls,['frontdesk']);
 assert.equal(w.document.activeElement,button);
});

test('all pages omit Page actions and the rail even with a stored collapse preference',async t=>{
 const {w,dom}=setup();t.after(()=>dom.window.close());
 w.localStorage.setItem('aegis.studio.rail-collapse.v1',JSON.stringify({left:false}));
 for(const view of ['frontdesk','jobs','schedule','media','workspaces','clients','production','about','staff-roles','templates','workspace-management','tasks','messages','finance','reports','delivery','session-plan','dashboard']){
  await w.studioNavigate(view);w.StudioShell.sync(view);
  assert.equal(w.document.querySelector('#studioContextRail,[data-rail-toggle],#studioPageMenu,#studioPageContext,[data-rail-card]'),null);
  assert.notEqual(w.document.getElementById('studioNavigationTools').inert,true);
 }
});

test('the separate status and account toolbar follows primary navigation and retains its controls',async t=>{
 const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
 const dom=new JSDOM(fs.readFileSync(path.join(root,'index.html'),'utf8'),{url:'https://studio.test/',runScripts:'outside-only'});
 t.after(()=>dom.window.close());
 const w=dom.window,calls=[];
 w.fetch=async()=>({ok:true,json:async()=>[]});
 w.studioNavigate=view=>calls.push(view);
 const bell=w.document.getElementById('notificationButton');
 const avatar=w.document.querySelector('.user-menu');
 w.eval(fs.readFileSync(path.join(root,'notifications.js'),'utf8'));
 w.eval(code);w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
 const host=w.document.getElementById('studioNavigationToolstrip');
 const utilities=w.document.getElementById('studioUtilityToolbar');
 assert.equal(host.nextElementSibling,utilities);
 assert.equal(utilities.parentElement,w.document.querySelector('.topbar'));
 assert.equal(host.querySelector('#notificationButton, .studio-user-identity, .studio-navigation-status'),null);
 assert.deepEqual([...utilities.querySelector('.studio-navigation-status').children].map(control=>control.id),['studioSessionsTrigger','studioAttentionTrigger']);
 const account=utilities.querySelector('.studio-navigation-account');
 assert.equal(account.firstElementChild,bell);
 assert.equal(account.lastElementChild,w.document.querySelector('.studio-user-identity'));assert.equal(account.contains(avatar),true);
 assert.equal(w.document.querySelectorAll('#notificationButton').length,1);
 assert.equal(w.document.querySelectorAll('.user-menu').length,1);
 await bell.onclick();
 const panel=w.document.getElementById('studioMessageBellPanel');
 assert.equal(panel.parentElement,account);
 assert.equal(panel.hidden,false);
 panel.querySelector('[data-bell-close]').click();assert.equal(panel.hidden,true);
 avatar.open=true;
 avatar.querySelector('[data-studio-avatar-notifications]').click();
 assert.deepEqual(calls,['notifications']);assert.equal(avatar.open,false);
 w.StudioShell.sync('jobs');
 assert.equal(account.firstElementChild,bell);assert.equal(account.lastElementChild,w.document.querySelector('.studio-user-identity'));assert.equal(account.contains(avatar),true);
});

test('shared footer restores count and keeps history and workspace selection across pages',async t=>{
 const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
 const dom=new JSDOM(fs.readFileSync(path.join(root,'index.html'),'utf8'),{url:'https://studio.test/',runScripts:'outside-only'});
 t.after(()=>dom.window.close());
 const w=dom.window,selected=[];
 w.document.body.dataset.studioView='frontdesk';
 w.workspaceCache=[{id:'studio-a',name:'Studio A'},{id:'studio-b',name:'Studio B'}];
 w.selectWorkspace=(id,name)=>selected.push({id,name});
 w.fetch=async()=>({ok:true,json:async()=>[]});
 w.eval(fs.readFileSync(path.join(root,'studio-page.js'),'utf8'));
 w.eval(code);w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
 const footer=w.document.getElementById('studioShellFooter');
 assert.equal(footer.querySelector('#studioBreadcrumb').parentElement,footer);
 const count=footer.querySelector('#studioFooterRate');
 assert.ok(count);
 w.StudioPage.setCount('12 Jobs');assert.equal(count.textContent,'12 Jobs');
 const workspace=footer.querySelector('#studioFooterWorkspaces');
 assert.ok(workspace);assert.equal(count.nextElementSibling,workspace);
 workspace.value='studio-b';workspace.dispatchEvent(new w.Event('change'));
 assert.deepEqual(selected,[{id:'studio-b',name:'Studio B'}]);
 for(const view of ['jobs','frontdesk','dashboard']){
  w.document.body.dataset.studioView=view;w.StudioShell.sync(view);
  assert.equal(w.document.getElementById('studioShellFooter'),footer);
  assert.equal(footer.querySelector('#studioFooterWorkspaces').value,'studio-b');
  assert.equal(footer.querySelectorAll('#studioFooterRate').length,1);
 }
});


test('Front Desk and Operations group their destinations in toolbar order',t=>{
 const {w,dom,calls}=setup();t.after(()=>dom.window.close());
 const tools=w.document.getElementById('studioNavigationTools');
 const [frontDesk,operations,media]=tools.children;
 assert.equal(frontDesk.querySelector(':scope > button').textContent,'Front Desk');
 assert.equal(operations.querySelector('summary > span:first-of-type').textContent,'Operations');
 assert.equal(media.textContent,'Media');
 assert.deepEqual([...operations.querySelectorAll('button')].map(button=>button.textContent),['Clients','Jobs','Production','Schedule']);
 assert.deepEqual([...frontDesk.querySelectorAll('details button')].map(button=>button.textContent),['Registry','Registry Settings']);
 const expected=[['frontdesk','Front Desk'],['register','Registry'],['clients','Clients'],['jobs','Jobs'],['production','Production'],['schedule','Schedule'],['media','Media']];
 const buttons=[...tools.querySelectorAll('[data-studio-side]')];
 assert.deepEqual(buttons.map(b=>[b.dataset.studioSide,b.textContent]),expected);
 for(const button of buttons){const icon=button.querySelector('svg.studio-navigation-icon');assert.ok(icon);assert.equal(icon.getAttribute('viewBox'),'0 0 24 24');assert.equal(icon.getAttribute('aria-hidden'),'true');assert.equal(icon.getAttribute('fill'),'none');assert.equal(icon.getAttribute('stroke'),'currentColor');assert.ok(icon.querySelector('.studio-navigation-accent'));assert.equal(icon.querySelector('[fill]'),null);button.click();}
 assert.deepEqual(calls,expected.map(([key])=>key));
});

test('Front Desk opens directly and both dropdowns work from the compact Menu with the keyboard',t=>{
 const {w,dom,calls}=setup();t.after(()=>dom.window.close());
 const tools=w.document.getElementById('studioNavigationTools');
 const toggle=w.document.querySelector('.studio-navigation-toggle');
 const [registry,operations]=tools.querySelectorAll('details');
 const press=key=>w.document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
 toggle.click();
 tools.querySelector('[data-studio-side="frontdesk"]').click();
 assert.deepEqual(calls,['frontdesk']);
 assert.equal(registry.open,false);
 toggle.click();
 operations.querySelector('summary').focus();
 press('ArrowDown');
 assert.equal(operations.open,true);
 assert.equal(w.document.activeElement.textContent,'Clients');
 press('ArrowUp');
 assert.equal(w.document.activeElement.textContent,'Schedule');
 press('Escape');
 assert.equal(operations.open,false);
 assert.equal(toggle.getAttribute('aria-expanded'),'true');
 registry.querySelector('summary').click();
 assert.equal(registry.open,true);
 registry.querySelector('[data-studio-side="register"]').click();
 assert.deepEqual(calls,['frontdesk','register']);
 assert.equal(registry.open,false);
 assert.equal(toggle.getAttribute('aria-expanded'),'false');
});

test('Registry Settings uses the existing settings action and retains administrator visibility',async t=>{
 for(const admin of [true,false]){
  const {w,dom,calls}=setup({admin});t.after(()=>dom.window.close());
  let opened=0;
  w.StudioRegister={settings:async()=>{opened++;}};
  await new Promise(resolve=>setImmediate(resolve));
  const settings=w.document.querySelector('[data-studio-registry-settings]');
  assert.equal(settings.hidden,!admin);
  const registry=settings.closest('details');
  registry.open=true;
  settings.click();
  assert.equal(opened,admin?1:0);
  assert.deepEqual(calls,[]);
  assert.equal(registry.open,!admin);
 }
});


test('Jobs renders through repeated real navigation without Page actions',async t=>{
 const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
 const dom=new JSDOM('<body data-studio-view="dashboard"><header class="topbar"><div id="studioPageTools"></div></header><nav id="studioBreadcrumb"></nav><div class="shell"><main><div id="conversationView" class="hidden"></div><div id="genericView"></div></main></div></body>',{url:'https://studio.test/#studio=dashboard',runScripts:'outside-only'});
 t.after(()=>dom.window.close());const w=dom.window,opened=[];
 const job={id:'job1',workspaceId:'w1',title:'Portrait appointment',clientName:'Client One',status:'Scheduled',assignedTo:'staff',jobLead:'staff',eventDate:new Intl.DateTimeFormat('en-CA',{timeZone:'America/Jamaica'}).format(new Date())};
 w.workspaceCache=[{id:'w1',name:'Portraits',permissions:{view:true,accessWorkspace:true}}];
 w.json=async url=>url==='/api/jobs'?[job]:url==='/api/auth/me'?{user:{userName:'staff'}}:url.includes('studio-employees')?[{userName:'staff',displayName:'Studio Staff'}]:[];
 w.fetch=async()=>({ok:true,json:async()=>[]});w.openWorkspaceJob=async id=>opened.push(id);
 w.StudioDashboard={render(){},dispose(){}};w.esc=String;
 for(const name of ['studio-page.js','studio-status-order.js','subject-picker.js','calendar-layouts.js','jobs-page.js','studio-shell-nav.js','studio-navigation.js'])w.eval(fs.readFileSync(path.join(root,name),'utf8'));
 w.document.dispatchEvent(new w.Event('DOMContentLoaded'));await new Promise(r=>setTimeout(r,0));
 w.document.getElementById('studioPageTools').append(w.document.createElement('button'));
 for(let visit=0;visit<2;visit++){
  await w.studioNavigate('jobs');
  assert.equal(w.document.querySelector('.sj-loading[role=alert]'),null);
  assert.ok(w.document.querySelector('.sj-page'));
  assert.equal(w.document.querySelector('#studioPageMenu,#studioPageContext'),null);
  const status=w.document.querySelector('[data-sj-status]');status.value='Scheduled';status.dispatchEvent(new w.Event('change'));
  assert.equal(status.value,'Scheduled');
  const row=w.document.querySelector('tr[data-sj-job="job1"]');assert.ok(row);row.click();
  await w.studioNavigate('dashboard');
 }
 assert.deepEqual(opened,['job1','job1']);
});

test('footer workspace selection and attention mounting work without Page actions',async t=>{
 const {w,dom}=setup();t.after(()=>dom.window.close());
 w.workspaceCache=[{id:'one',name:'Portraits',permissions:{view:true,accessWorkspace:true}}];
 let selected;w.StudioShell.setProductionWorkspaceFilter(w.workspaceCache,'',id=>selected=id);
 await w.studioNavigate('production');w.StudioShell.sync('production');
 const filter=w.document.getElementById('studioFooterWorkspaces');assert.equal(filter.options.length,2);
 filter.value='one';filter.dispatchEvent(new w.Event('change'));assert.equal(selected,'one');
 const attention=w.document.createElement('div');attention.innerHTML='<button data-attention-item="check">Check job</button>';
 w.studioShellMountAttention(attention,'production');
 assert.equal(w.document.querySelector('#studioPageAttention button').textContent,'Check job');
 assert.equal(w.document.querySelector('#studioPageMenu,#studioPageContext'),null);
});

