const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
test('Job Details registers one workflow renderer before consumers load',()=>{
 const context=vm.createContext({window:{StudioGraph:{esc:String},addEventListener(){}},document:{addEventListener(){}}});
 new vm.Script(fs.readFileSync(path.join(root,'job-details.js'),'utf8'),{filename:'job-details.js'}).runInContext(context);
 assert.equal(typeof context.window.StudioJobDetails.media,'function');
 new vm.Script(fs.readFileSync(path.join(root,'studio-next-actions.js'),'utf8'),{filename:'studio-next-actions.js'}).runInContext(context);
 assert.equal(typeof context.window.StudioNextActions.mount,'function');
 assert.equal(typeof context.window.StudioNextActions.activate,'function');
 assert.equal(context.window.StudioJobDetails.nextActionLink,undefined);
 assert.equal(context.window.StudioJobDetails.compact,undefined);
 assert.equal(context.window.StudioJobDetails.workflow,undefined);
});


const {environment}=require('./job-detail-fixture.cjs');
const stages=['Pending','Needs Assignment','Needs Photographer Assignment','Photographer Assigned','Awaiting Scheduling','Scheduled','Photography In Progress','Shoot Complete','Awaiting Upload','Awaiting Production Review','Active Production','Awaiting Approval','Changes Requested','Ready for Delivery','Delivered','Completed','Cancelled'];
const settle=()=>new Promise(resolve=>setTimeout(resolve,25));
test('all stages retain the same Job Details media, instructions, actions and identity layout',async t=>{
 const {w,fixture}=environment(t),doc=w.document;
 for(const stage of stages){
  fixture.jobs[0].status=stage;
  await w.openWorkspaceJob('job');await settle();
  const media=doc.querySelector('#jobDetail-media'),actions=doc.querySelector('[data-job-finished]');
  assert.equal(media.hidden,false,stage);
  assert.ok(media.querySelector('.jd-contact-sheet'),stage);
  assert.ok(media.querySelector('[data-open-gallery]'),stage);
  assert.match(doc.querySelector('.jd-job-brief').textContent,/Instructions & Files/,stage);
  assert.match(doc.querySelector('.jd-job-name-toggle').textContent,/Wedding selects review/,stage);
  assert.equal(actions.closest('.job-detail-heading'),null,stage);
  assert.equal(actions.hidden,!['Active Production','Awaiting Approval'].includes(stage),stage);
  assert.equal(actions.querySelector('img'),null,stage);
  assert.equal(media.querySelector('h2').textContent,stage==='Awaiting Approval'?'Submitted photographs':'All Media',stage);
 }
});

test('approval filters the contact sheet and photo viewer to the submitted versions',async t=>{
 const {w,fixture}=environment(t),doc=w.document;
 fixture.jobs[0].status='Awaiting Approval';
 await w.openWorkspaceJob('job');await settle();
 const actions=doc.querySelector('[data-job-finished]');
 assert.match(actions.textContent,/Approve Finished Work/);
 assert.match(actions.textContent,/Request Rework/);
 const photo=doc.querySelector('#jobDetail-media .jd-photo');
 const preview=photo.querySelector('img');
 const original=photo.parentElement.querySelector('[data-submitted-original]');
 assert.match(preview.src,/submitted-image-0\/preview\?size=thumbnail$/);
 assert.match(original.href,/submitted-image-0\/content$/);
 assert.equal(original.hidden,true);
 preview.dispatchEvent(new w.Event('error'));
 assert.match(preview.src,/preview\/fallback$/);
 assert.equal(original.hidden,true);
 preview.dispatchEvent(new w.Event('error'));
 assert.equal(preview.hidden,true);
 assert.equal(preview.nextElementSibling.hidden,false);
 assert.equal(original.hidden,false);
 photo.click();
 assert.equal(photo.getAttribute('aria-pressed'),'true');
 photo.ondblclick();await settle();
 const viewer=doc.querySelector('.jd-photo-viewer');
 assert.match(viewer.querySelector('[data-photo-download]').href,/submitted-image-0\/content$/);
 viewer.querySelector('[data-photo-next]').click();await settle();
 assert.match(viewer.querySelector('[data-photo-download]').href,/submitted-image-10\/content$/);
 assert.ok(fixture.calls.filter(c=>/\/media\?/.test(c.url)).every(c=>c.url.includes('submitted=true')));
 fixture.jobs[0].status='Changes Requested';
 w.dispatchEvent(new w.CustomEvent('studio-workflow-changed',{detail:{jobId:'job'}}));await settle();
 assert.equal(actions.hidden,true);
 assert.equal(doc.querySelector('#jobDetail-media h2').textContent,'All Media');
});
test('view-only staff can review previews without approval or rework controls',async t=>{
 const {w,fixture}=environment(t),doc=w.document;
 fixture.jobs[0].status='Awaiting Approval';fixture.canEdit=false;
 await w.openWorkspaceJob('job');await settle();
 assert.ok(doc.querySelector('#jobDetail-media .jd-photo img'));
 assert.doesNotMatch(doc.querySelector('[data-job-finished]').textContent,/Approve Finished Work|Request Rework/);
});
