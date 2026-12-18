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
 let submitted, priceRequest;
 const previews=[],rosters=[];
 w.json=async (url, options)=>{
  if(url==='/api/conversations/inquiry')return {id:'inquiry',workspaceId,contactName:'Client',contactAddress:'client@example.test',channel:'Email',subject:'Session'};
  if(url==='/api/frontdesk/workspaces')return [{id:'unassigned',name:'Unassigned',isUnassigned:true},{id:'workspace',name:'Weddings'}];
  if(url==='/api/commercial/templates/Job')return [{id:'portrait',definition:{name:'Portrait',products:[{catalogItemId:'prints'}]}}];
  if(url==='/api/pos/catalog')return [{id:'prints',name:'Prints',isActive:true},{id:'retouch',name:'Retouching',isActive:true}];
  if(options?.method!=='POST')return [];
  if(url.endsWith('/price-preview')){
   priceRequest=JSON.parse(options.body);
   return {version:'price-version',pricing:{total:120}};
  }
  submitted=JSON.parse(options.body);
  return {id:'saved-booking',jobId:'saved-job',request:{eventDate:'2027-01-12'}};
 };

 w.StudioCommercialUI={priceSummary:pricing=>String(pricing.total)};
 w.StudioGraphTemplates={preview:(template,products,selected)=>previews.push(selected)};
 w.openIntakeRoster=id=>rosters.push(id);
 w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
 w.eval(fs.readFileSync(path.join(root,'studio-dialog.js'),'utf8'));
 w.eval(fs.readFileSync(path.join(root,'frontdesk.js'),'utf8')+
  "\nfrontDeskPage=3;"+
  "window.bookingSelection=()=>({tab:frontDeskTab,page:frontDeskPage,bookingId:frontDeskSelectedEntry});");
 await w.openEnquiryBooking('inquiry','existing-client');
 const form=w.document.querySelector('dialog form');
 assert.ok(form);
 assert.deepEqual([...form.querySelectorAll('legend')].map(legend=>legend.textContent),['Booking details','Customer','Services, products and deposit']);
 assert.deepEqual([...form.querySelectorAll('[data-booking-section]')].map(section=>section.dataset.bookingSection),['details','customer','pricing']);
 assert.equal(form.querySelector('.fd-prepare-booking-notes').open,false);
 const services=form.querySelector('[data-template-services]');
 assert.equal(services.querySelectorAll('[data-service]:checked').length,0);
 form.elements.jobTemplate.value='portrait';
 form.elements.jobTemplate.dispatchEvent(new w.Event('change'));
 assert.equal(services.hidden,false);
 assert.equal(services.querySelector('[data-service="prints"]').checked,true);
 services.querySelector('[data-service="retouch"]').click();
 form.querySelector('[data-template-preview]').click();
 assert.deepEqual([...previews[0]],['prints','retouch']);
 form.querySelector('.dialog-actions [data-booking-roster]').click();
 assert.deepEqual(rosters,['inquiry']);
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
  workspace.dispatchEvent(new w.Event('change'));
 }
 assert.equal(form.checkValidity(),true);
 await form.onsubmit(new w.Event('submit'));
 assert.equal(submitted,undefined);
 await form.querySelector('[data-booking-price-preview]').onclick();
 assert.deepEqual(priceRequest.items,[{catalogItemId:'prints',quantity:1},{catalogItemId:'retouch',quantity:1}]);
 assert.equal(form.querySelector('[data-booking-price]').textContent,'120');
 await form.onsubmit(new w.Event('submit'));
 assert.equal(submitted.workspaceId,'workspace');
 assert.equal(submitted.conversationId,'inquiry');
 assert.equal(submitted.clientId,'existing-client');
 assert.equal(submitted.quotationId,undefined);
 assert.equal(submitted.jobTemplateId,'portrait');
 assert.deepEqual(submitted.selectedServiceIds,['prints','retouch']);
 assert.deepEqual(submitted.staffPricing,{items:priceRequest.items,version:'price-version'});
 const selection=w.bookingSelection();
 assert.equal(selection.tab,'all');
 assert.equal(selection.page,1);
 assert.equal(selection.bookingId,'saved-booking');
});
