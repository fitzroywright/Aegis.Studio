const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {JSDOM}=require('jsdom');

for(const workspaceId of ['workspace','unassigned']) test(`pending booking form saves an enquiry from ${workspaceId}`,async t=>{
 const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
 const dom=new JSDOM('<body><main id="genericView"></main></body>',{url:'https://studio.test',runScripts:'outside-only',pretendToBeVisual:true});
 const w=dom.window;t.after(()=>w.close());
 w.genericView=w.document.querySelector('main');
 w.esc=value=>String(value??'');
 let submitted;
 w.json=async (url, options)=>{
  if(url==='/api/frontdesk/workspaces')return [{id:'unassigned',name:'Unassigned',isUnassigned:true},{id:'workspace',name:'Weddings'}];
  if(options?.method!=='POST')return [];
  submitted=JSON.parse(options.body);
  return {id:'saved-booking',jobId:'saved-job',request:{eventDate:'2027-01-12'}};
 };

 w.StudioGraphTemplates={preview(){}};
 w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
 w.eval(fs.readFileSync(path.join(root,'studio-dialog.js'),'utf8'));
 w.eval(fs.readFileSync(path.join(root,'frontdesk.js'),'utf8')+
  "\nfrontDeskPage=3;"+
  "window.bookingSelection=()=>({tab:frontDeskTab,page:frontDeskPage,bookingId:frontDeskSelectedEntry});");
 await w.openPendingBookingForm({id:'inquiry',workspaceId,contactName:'Client',contactAddress:'client@example.test',channel:'Email',subject:'Session'},null);
 const form=w.document.querySelector('dialog form');
 assert.ok(form);
 assert.ok(form.querySelector('[data-template-preview]'));
 assert.ok(form.querySelector('[data-template-services]'));
 assert.equal(typeof form.onsubmit,'function');
 w.showFrontDesk=async()=>{};
 form.elements.date.value='2027-01-12';
 const workspace=form.elements.workspace;
 assert.equal(workspace.disabled,workspaceId!=='unassigned');
 if(workspaceId==='unassigned'){
  assert.deepEqual([...workspace.options].map(option=>option.value),['','workspace']);
  assert.equal(workspace.value,'');
  assert.equal(form.checkValidity(),false);
  workspace.value='workspace';
 }
 assert.equal(form.checkValidity(),true);
 await form.onsubmit(new w.Event('submit'));
 assert.equal(submitted.workspaceId,'workspace');
 assert.equal(submitted.conversationId,'inquiry');
 const selection=w.bookingSelection();
 assert.equal(selection.tab,'all');
 assert.equal(selection.page,1);
 assert.equal(selection.bookingId,'saved-booking');
});
