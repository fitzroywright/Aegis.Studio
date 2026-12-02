const {test}=require('node:test'),assert=require('node:assert/strict'),setup=require('./frontdesk-reception-fixture.cjs');
test('Front Desk reviews a staged gallery and can retry publication after an error',async t=>{
 const {w,fixture,render,settle}=setup(t);
 w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
 w.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new w.Event('close'));};
 let published=false,attempts=0;
 fixture.custom=async(url,options)=>{
  if(url==='/api/frontdesk/gallery-access-requests/unresolved')return published?[]:[{
   conversationId:'staged',title:'School portraits',request:{clientName:'Demo Client'},status:'ReadyToPublish',publicationUpdate:true
  }];
  if(url==='/api/frontdesk/gallery-access-requests/staged/publish'){
   assert.equal(options.method,'POST');
   if(++attempts===1)throw Error('Transfer temporarily unavailable');
   published=true;return{published:true};
  }
 };
 await render();
 w.document.querySelector('[data-fd-galleries]').click();
 w.document.querySelector('[data-fd-review-gallery="staged"]').click();
 const form=w.document.querySelector('dialog[open] form');
 assert.match(form.textContent,/School portraits.*Demo Client/s);
 form.dispatchEvent(new w.Event('submit',{cancelable:true}));await settle();
 assert.match(form.querySelector('[role=alert]').textContent,/Transfer temporarily unavailable/);
 assert.equal(form.querySelector('[type=submit]').disabled,false);
 form.dispatchEvent(new w.Event('submit',{cancelable:true}));await settle();
 assert.equal(attempts,2);
 assert.equal(w.document.querySelector('[data-fd-galleries]').textContent,'Client Galleries');
});
test('Front Desk uses one content split, one footer action bar and task tabs from the approved design',async t=>{const {w,fixture,render}=setup(t);await render();assert.equal(w.document.querySelectorAll('.fd-grid-actions').length,1);assert.ok(w.document.querySelector('.fd-service-desk>.fd-appointment-list'));assert.ok(w.document.querySelector('.fd-service-desk>.fd-selected-request'));assert.equal(w.document.querySelector('.fd-table,.fd-secondary,.fd-overview'),null);assert.deepEqual([...w.document.querySelectorAll('[data-fd-tab]')].map(b=>b.dataset.fdTab),['all','today','enquiries']);w.document.querySelector('[data-fd-new-booking]').click();assert.deepEqual(fixture.actions[0],['booking']);for(const b of w.document.querySelectorAll('[data-fd-financial-action]'))await b.onclick();assert.ok(fixture.actions.some(a=>a[1]==='IssueRefund'));assert.ok(fixture.actions.some(a=>a[1]==='ViewReceipt'));});
test('selected payment action passes the exact job context to the existing POS launch',async t=>{const {w,fixture,render,settle}=setup(t);await render();await settle();w.document.querySelector('[data-fd-row-open="booking-ready"]').click();w.document.querySelector('[data-fd-payment]').click();await settle();assert.deepEqual(JSON.parse(JSON.stringify(fixture.actions.at(-1))),['pos','TakePayment',{jobId:'ready'}]);});
test('financial launch failures are reported without discarding the customer selection',async t=>{const {w,render,settle}=setup(t);await render();await settle();w.launchFrontDeskPos=async()=>{throw Error('Service unavailable');};w.document.querySelector('[data-fd-payment]').click();await settle();assert.match(w.document.querySelector('[data-fd-selection-error]').textContent,/Service unavailable/);assert.match(w.document.querySelector('.fd-selected-request').textContent,/Alicia/);});

