const {test}=require('node:test');
const assert=require('node:assert/strict');
const setup=require('./frontdesk-reception-fixture.cjs');

test('Front Desk uses the current sidebar for a system message and opens its exact Inbox record',async t=>{
 const {w,fixture,render}=setup(t);
 const receivedAtUtc='2026-10-29T14:00:00Z';
 fixture.intake=[{source:'Email',receivedAtUtc,systemMessage:{
  id:'ndr-1',threadId:'mail-thread',subject:'Undeliverable: proofs',receivedAtUtc,canManage:true,assignedTo:'Paul',
  classification:{subtype:'DeliveryFailure',provider:'Microsoft Exchange',originalSubject:'Your proofs',
   errorCode:'550 5.7.520',affectedRecipients:['client@example.test'],probableCause:'Forwarding policy',recommendedAction:'Check the forwarding rule'}
 }}];
 const opened=[],managed=[];
 w.openStudioInboxMessage=async(...args)=>opened.push(args);
 w.StudioMessages={subtypeLabel:()=> 'Delivery failure',manageClassification:async id=>managed.push(id)};
 await render();
 const filter=w.document.querySelector('[data-fd-type]');
 filter.value='all';
 filter.dispatchEvent(new w.Event('change'));
 const row=w.document.querySelector('[data-fd-row-open="ndr-1"]');
 assert.match(row.textContent,/System Message/);
 row.click();
 const sidebar=w.document.querySelector('.fd-selected-request');
 assert.equal(w.document.querySelectorAll('.fd-selected-request').length,1);
 for(const value of ['System Message','Delivery failure','Microsoft Exchange','Date received','Your proofs','550 5.7.520','client@example.test','Forwarding policy','Check the forwarding rule','Open','Paul'])
  assert.ok(sidebar.textContent.includes(value),value);
 assert.equal(sidebar.querySelector('[data-fd-prepare]'),null);
 sidebar.querySelector('[data-fd-system-open]').click();
 sidebar.querySelector('[data-fd-system-manage]').click();
 assert.deepEqual(opened,[['mail-thread','ndr-1',null,'SystemMessage']]);
 assert.deepEqual(managed,['ndr-1']);

 fixture.intake[0].systemMessage.canManage=false;
 fixture.intake[0].systemMessage.resolvedAtUtc=receivedAtUtc;
 await render();
 assert.match(w.document.querySelector('.fd-selected-request').textContent,/Resolved/);
 assert.equal(w.document.querySelector('[data-fd-system-manage]'),null);
});
