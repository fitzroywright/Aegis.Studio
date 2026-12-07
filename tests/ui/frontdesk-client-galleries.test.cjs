const {test}=require('node:test'),assert=require('node:assert/strict'),setup=require('./frontdesk-reception-fixture.cjs');

test('client sidebar polls gallery status, shows all accessible jobs, and separates preview from share links',async t=>{
 const {w,fixture,render,settle}=setup(t);
 w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
 const scheduled=[];
 const setTimeout=w.setTimeout.bind(w);
 w.setTimeout=(callback,delay)=>[5000,15000].includes(delay)?(scheduled.push(callback),scheduled.length):setTimeout(callback,delay);
 const first={id:'g1',title:'Portrait collection',jobTitle:'Earlier portrait session',photoCount:5,status:'Preparing',jobId:'expected',canPrepare:true};
 const second={id:'g2',title:'Graduation portraits',jobTitle:'Graduation session',photoCount:10,status:'Awaiting Approval'};
 const preview='https://web.bryanstudiosltd.com/staff-gallery/g1/#grant=staff-only';
 const publicLink='https://web.bryanstudiosltd.com/?gallery=g1#galleries';
 let copied='',opened='';
 Object.defineProperty(w.navigator,'clipboard',{value:{writeText:async url=>{copied=url;}}});
 w.open=()=>({opener:{},location:{replace:url=>{opened=url;}},close(){}});
 fixture.custom=url=>{
  if(url.endsWith('/galleries'))return {items:[first,second],statusAvailable:true};
  if(url.endsWith('/galleries/g1/actions')){
   const action=JSON.parse(fixture.calls.at(-1).options.body).action;
   return {url:action==='open'?preview:publicLink};
  }
 };
 await render();
 w.document.querySelector('[data-fd-row-open="booking-expected"]').click();
 await settle();
 assert.equal(fixture.calls.some(call=>call.url.endsWith('/galleries')),false);
 w.document.querySelector('[data-fd-appointment-tab="galleries"]').click();
 await settle();
 assert.equal(fixture.calls.filter(call=>call.url.endsWith('/galleries')).length,1);
 const sidebar=()=>w.document.querySelector('.fd-selected-request .fd-client-galleries');
 assert.match(sidebar().textContent,/Portrait collection.*Preparing.*Earlier portrait session.*5 photographs/s);
 assert.match(sidebar().querySelector('button.primary[data-gallery-action="prepare"]').textContent,/Prepare Gallery/);
 assert.match(sidebar().querySelector('button.action[data-job="expected"]').textContent,/Open Associated Job/);
 assert.equal(sidebar().querySelector('[data-fd-view-galleries]').hidden,false);
 Object.assign(first,{status:'Published / Live',canPrepare:false,isLive:true,canOpen:true,canCopy:true,canSend:true,canWhatsApp:true,publishedAtUtc:'2026-10-28T20:00:00Z'});
 await scheduled.at(-1)();
 assert.match(sidebar().textContent,/Published \/ Live.*28 Oct 2026/s);
 assert.equal(sidebar().querySelectorAll('[data-gallery-action]').length,5);
 sidebar().querySelector('[data-gallery-action="open"]').click();
 await settle();
 assert.equal(opened,preview);
 sidebar().querySelector('[data-gallery-action="copy"]').click();
 await settle();
 assert.equal(copied,publicLink);
 assert.doesNotMatch(sidebar().innerHTML,/staff-only/);
 sidebar().querySelector('[data-fd-view-galleries]').click();
 await settle();
 assert.match(w.document.querySelector('dialog').textContent,/Graduation portraits.*Awaiting Approval/s);
});

test('Client Galleries queue shows styled review actions and a readable publication status',async t=>{
 const {w,fixture,render}=setup(t);
 w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
 fixture.custom=url=>url==='/api/frontdesk/gallery-access-requests/unresolved'?
  [{conversationId:'g1',title:'Family portraits',request:{clientName:'Anderson family'},status:'ReadyToPublish',publicationUpdate:true}]:undefined;
 await render();
 w.openFrontDeskGalleries();
 const dialog=w.document.querySelector('.client-gallery-dialog[open]');
 assert.match(dialog.querySelector('h3').textContent,/Awaiting review 1/);
 assert.match(dialog.querySelector('.client-gallery-queue-item').textContent,/Family portraits.*Anderson family.*Ready to publish/s);
 assert.match(dialog.querySelector('button.primary[data-fd-review-gallery="g1"]').textContent,/Review and Publish/);
});
