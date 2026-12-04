const {test}=require('node:test');
const assert=require('node:assert/strict');
const setup=require('./frontdesk-reception-fixture.cjs');

test('Front Desk uses the current sidebar for a system message and opens its exact Inbox record',async t=>{
 const {w,fixture,render,settle}=setup(t);
 const receivedAtUtc='2026-10-29T14:00:00Z';
 fixture.intake=[{source:'Email',receivedAtUtc,systemMessage:{
  id:'ndr-1',threadId:'mail-thread',subject:'Undeliverable: proofs',receivedAtUtc,canManage:true,assignedTo:'Paul',
  classification:{subtype:'DeliveryFailure',provider:'Microsoft Exchange',originalSubject:'Your proofs',
   errorCode:'550 5.7.520',affectedRecipients:['client@example.test'],probableCause:'Forwarding policy',recommendedAction:'Check the forwarding rule'}
 }}];
 let files=[{fileName:'Original email.eml',url:'/api/message-attachments/original-email'},
  {fileName:'<img src=x onerror=alert(1)>',url:'/api/attachments/safe-file'},
  {fileName:'Invalid URL',url:'javascript:alert(1)'}];
 fixture.custom=url=>{if(url==='/api/messages/email/ndr-1/original')return {files};};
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
 await settle();
 const attachments=sidebar.querySelector('[data-fd-message-files]');
 assert.equal(attachments.hidden,false);
 assert.deepEqual([...attachments.querySelectorAll('a')].map(link=>[link.textContent,link.getAttribute('href')]),[
  ['Original email.eml','/api/message-attachments/original-email'],['<img src=x onerror=alert(1)>','/api/attachments/safe-file']]);
 assert.equal(attachments.querySelectorAll('a svg[aria-hidden="true"]').length,2);
 assert.equal(attachments.querySelector('img'),null);
 sidebar.querySelector('[data-fd-system-open]').click();
 sidebar.querySelector('[data-fd-system-manage]').click();
 assert.deepEqual(opened,[['mail-thread','ndr-1',null,'SystemMessage']]);
 assert.deepEqual(managed,['ndr-1']);

 fixture.intake[0].systemMessage.canManage=false;
 fixture.intake[0].systemMessage.resolvedAtUtc=receivedAtUtc;
 files=[];
 await render();
 await settle();
 assert.match(w.document.querySelector('.fd-selected-request').textContent,/Resolved/);
 assert.equal(w.document.querySelector('[data-fd-system-manage]'),null);
 assert.equal(w.document.querySelector('[data-fd-message-files]').hidden,true);
});

test('Front Desk shows enquiry attachments only when the conversation file endpoint allows access',async t=>{
 const {w,fixture,render,settle}=setup(t);
 let canView=true;
 fixture.custom=url=>{
  if(url==='/api/conversations/inquiry')return {messages:[{visibility:'External',body:'Please see the reference.'}]};
  if(url==='/api/conversations/inquiry/attachments'){
   if(!canView)throw Object.assign(Error('Forbidden'),{status:403});
   return [{id:'email-file',fileName:'Reference photo.jpg'}];
  }
 };
 await render();
 const filter=w.document.querySelector('[data-fd-type]');
 filter.value='enquiries';
 filter.dispatchEvent(new w.Event('change'));
 w.document.querySelector('[data-fd-row-open="inquiry"]').click();
 await settle();
 const attachment=w.document.querySelector('[data-fd-message-files] a');
 assert.equal(attachment.textContent,'Reference photo.jpg');
 assert.equal(attachment.getAttribute('href'),'/api/attachments/email-file');
 assert.ok(attachment.querySelector('svg'));
 assert.match(w.document.querySelector('.fd-enquiry-message').textContent,/Please see the reference/);
 assert.equal(fixture.calls.filter(({url})=>url==='/api/conversations/inquiry/attachments').length,1);

 canView=false;
 await render();
 await settle();
 const attachments=w.document.querySelector('[data-fd-message-files]');
 assert.equal(attachments.hidden,true);
 assert.equal(attachments.querySelector('a'),null);
});
