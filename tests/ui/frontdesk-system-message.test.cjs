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
 assert.equal(sidebar.querySelector('.fd-context-subject h3').textContent,'Undeliverable: proofs');
 assert.equal(sidebar.textContent.match(/System Message/g).length,1);
 assert.deepEqual([...sidebar.querySelectorAll('.fd-context-tags .fd-status-pill')].map(tag=>tag.textContent),['Email System Message','Open']);
 const messageBox=sidebar.querySelector('.fd-message-box');
 assert.ok(messageBox.previousElementSibling.querySelector('[data-fd-dismiss-message]'));
 assert.ok(messageBox.nextElementSibling.querySelector('[data-fd-system-open]'));
 assert.equal(sidebar.querySelector('[data-fd-inline-note]'),null);
 await settle();
 const attachments=sidebar.querySelector('[data-fd-message-files]');
 assert.equal(attachments.hidden,false);
 assert.deepEqual([...attachments.querySelectorAll('a')].map(link=>[link.textContent,link.getAttribute('href')]),[
  ['Original email.eml','/api/message-attachments/original-email'],['<img src=x onerror=alert(1)>','/api/attachments/safe-file']]);
 assert.equal(attachments.querySelectorAll('a svg[aria-hidden="true"]').length,2);
 assert.equal(attachments.querySelector('a').dataset.studioAttachmentName,'Original email.eml');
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
 assert.equal(attachment.dataset.studioAttachmentName,'Reference photo.jpg');
 assert.ok(attachment.querySelector('svg'));
 assert.match(w.document.querySelector('.fd-message-box').textContent,/Please see the reference/);
 assert.equal(fixture.calls.filter(({url})=>url==='/api/conversations/inquiry/attachments').length,1);

 canView=false;
 await render();
 await settle();
 const attachments=w.document.querySelector('[data-fd-message-files]');
 assert.equal(attachments.hidden,true);
 assert.equal(attachments.querySelector('a'),null);
});

test('one click dismisses system mail and eligible enquiries from the Front Desk list',async t=>{
 const {w,fixture,render,settle}=setup(t);
 const receivedAtUtc='2026-10-29T14:00:00Z';
 fixture.intake=[{source:'Email',receivedAtUtc,systemMessage:{
  id:'notice',threadId:'thread',subject:'Automatic reply',receivedAtUtc,
  classification:{subtype:'AutomaticReply',provider:'Email',affectedRecipients:[]}
 }}];
 fixture.enquiries[0].canDismiss=true;
 fixture.enquiries[0].incomingMessageCount=2;
 fixture.custom=(url,options)=>{
  if(url==='/api/frontdesk/system-messages/notice/dismissal'&&options.method==='PUT'){
   fixture.intake=[];
   return null;
  }
  if(url==='/api/frontdesk/enquiries/inquiry/dismissal'&&options.method==='PUT'){
   fixture.enquiries=[];
   return null;
  }
 };
 await render();
 const filter=w.document.querySelector('[data-fd-type]');
 filter.value='all';
 filter.dispatchEvent(new w.Event('change'));
 w.document.querySelector('[data-fd-row-open="notice"]').click();
 const dismiss=w.document.querySelector('[data-fd-dismiss-message]');
 assert.equal(dismiss.textContent,'Dismiss');
 dismiss.click();
 dismiss.click();
 await settle();
 assert.equal(w.document.querySelector('[data-fd-row-open="notice"]'),null);
 assert.equal(fixture.calls.filter(({url})=>url.endsWith('/system-messages/notice/dismissal')).length,1);

 w.document.querySelector('[data-fd-row-open="inquiry"]').click();
 await settle();
 w.document.querySelector('[data-fd-dismiss-message]').click();
 await settle();
 assert.equal(w.document.querySelector('[data-fd-row-open="inquiry"]'),null);
 const request=fixture.calls.find(({url})=>url.endsWith('/enquiries/inquiry/dismissal'));
 assert.deepEqual(JSON.parse(request.options.body),{incomingMessageCount:2});
 assert.equal(w.document.querySelector('[data-fd-dismiss-message]'),null);
 await render();
 assert.equal(w.document.querySelector('[data-fd-row-open="notice"],[data-fd-row-open="inquiry"]'),null);
});

test('an enquiry with a newer message stays in the queue when dismissal is rejected',async t=>{
 const {w,fixture,render,settle}=setup(t);
 fixture.enquiries[0].canDismiss=true;
 fixture.enquiries[0].incomingMessageCount=1;
 fixture.custom=url=>{
  if(url==='/api/frontdesk/enquiries/inquiry/dismissal')throw Error('This enquiry changed. Refresh Front Desk.');
 };
 await render();
 const filter=w.document.querySelector('[data-fd-type]');
 filter.value='enquiries';
 filter.dispatchEvent(new w.Event('change'));
 await settle();
 w.document.querySelector('[data-fd-dismiss-message]').click();
 await settle();
 assert.ok(w.document.querySelector('[data-fd-row-open="inquiry"]'));
 assert.match(w.document.querySelector('[data-fd-selection-error]').textContent,/This enquiry changed/);
 assert.equal(w.document.querySelector('[data-fd-dismiss-message]').disabled,false);
});

test('Front Desk shows the full message and notes in separate, keyboard-scrollable regions',async t=>{
 const {w,fixture,render,settle}=setup(t),opened=[],sessions=[];
 w.openIntakeRoster=async id=>sessions.push(id);
 fixture.enquiries[0].canDismiss=true;
 const previous='Earlier internal note.';
 const latest='Latest internal note: '+('bring the large backdrop '.repeat(35));
 const body='See [Event details](https://example.test/event). '+('Client request '.repeat(50))+'\nThanks,\nJane Smith\nPhone: 876-555-0100';
 w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
 fixture.custom=url=>{
  if(url==='/api/intake/inquiry/roster')return {rows:[{name:'First subject'},{name:'Second subject'}]};
  if(url==='/api/conversations/inquiry')return {channel:'Email',messages:[
   {visibility:'External',body},{visibility:'Internal',body:previous,authorUserName:'studio.agent'},{visibility:'Internal',body:latest,author:'Tamara & Co.'}
  ]};
 };
 await render();
 const filter=w.document.querySelector('[data-fd-type]');
 filter.value='enquiries';
 filter.dispatchEvent(new w.Event('change'));
 w.document.querySelector('[data-fd-row-open="inquiry"]').click();
 await settle();
 const sidebar=w.document.querySelector('.fd-selected-request');
 const message=sidebar.querySelector('.fd-message-box'),note=sidebar.querySelector('.fd-note-box');
 assert.equal(message.querySelector('a').getAttribute('href'),'https://example.test/event');
 assert.ok(message.textContent.includes('Client request '.repeat(50).trim()));
 assert.equal(message.tabIndex,0);
 assert.doesNotMatch(message.textContent,/Jane Smith/);
 assert.deepEqual([...note.querySelectorAll('p')].map(item=>item.textContent),[latest,previous]);
 assert.deepEqual([...note.querySelectorAll('.fd-note-author')].map(tag=>tag.textContent),['Tamara & Co.','studio.agent']);
 assert.equal(note.querySelector('[data-fd-saved-notes]').tabIndex,0);
 const [messageGroup,noteGroup]=sidebar.querySelectorAll('.fd-reading-group');
 assert.ok(messageGroup.contains(message)&&noteGroup.contains(note));
 w.StudioNextActions={openEnquiry:async id=>opened.push(id)};
 assert.equal(sidebar.querySelector('[data-fd-read-message]'),null);
 assert.ok(message.previousElementSibling.querySelector('[data-fd-dismiss-message]'));
 const subject=sidebar.querySelector('.fd-context-subject [data-fd-open-enquiry]');
 const detailsToggle=sidebar.querySelector('.fd-context-subject [data-fd-booking-details-toggle]');
 const details=w.document.getElementById(detailsToggle.getAttribute('aria-controls'));
 assert.equal(detailsToggle.getAttribute('aria-expanded'),'false');
 assert.equal(details.hasAttribute('inert'),true);
 const columns=sidebar.querySelector('.fd-enquiry-columns');
 assert.equal(columns.children.length,3);
 assert.deepEqual([...columns.querySelectorAll('dt')].map(term=>term.textContent),[
  'Reference','Location','Responsible person','Date received','Date due'
 ]);
 assert.equal(columns.closest('[inert]'),null);
 assert.ok(columns.querySelector('[data-fd-prepare]'));
 assert.doesNotMatch(details.textContent,/Reference|Location|Date received|Date due/);
 assert.equal(fixture.calls.some(call=>call.url==='/api/intake/inquiry/roster'),false);
 const mouseEvent=(target,type,pointerType='mouse')=>{
  const event=new w.Event(type);
  Object.defineProperty(event,'pointerType',{value:pointerType});
  target.dispatchEvent(event);
 };
 mouseEvent(subject.closest('h3'),'pointerenter');
 assert.equal(details.hasAttribute('inert'),true);
 assert.equal(fixture.calls.some(call=>call.url==='/api/intake/inquiry/roster'),false);
 detailsToggle.click();
 assert.equal(detailsToggle.getAttribute('aria-expanded'),'true');
 assert.equal(details.hasAttribute('inert'),false);
 await settle();
 assert.equal(details.querySelector('[data-fd-enquiry-subject-count]').textContent,'2');
 const sessionLink=details.querySelector('[data-fd-enquiry-session-details]');
 assert.equal(sessionLink.closest('[data-fd-enquiry-session-details-row]').hidden,false);
 sessionLink.click();
 await settle();
 assert.deepEqual(sessions,['inquiry']);
 mouseEvent(details.closest('[data-fd-booking-disclosure]'),'pointerleave');
 assert.equal(details.hasAttribute('inert'),false);
 detailsToggle.click();
 assert.equal(detailsToggle.getAttribute('aria-expanded'),'false');
 assert.equal(details.hasAttribute('inert'),true);
 assert.equal(subject.title,'Open Full Conversation');
 subject.click();
 assert.deepEqual(opened,['inquiry']);
 assert.equal(sidebar.querySelector('[data-fd-view-notes]'),null);
});

test('Front Desk saves consecutive internal notes inline and retains a rejected draft',async t=>{
 const {w,fixture,render,settle}=setup(t),messages=[],opened=[];
 w.StudioNextActions={mount:()=>{},load:async()=>{},peek:()=>({canManage:true}),due:()=>null,
  openEnquiry:async(id,options)=>opened.push([id,options.focusReply])};
 fixture.custom=(url,options)=>{
  if(url==='/api/conversations/inquiry')return {channel:'Email',messages:[...messages]};
  if(url==='/api/conversations/inquiry/messages'){
   assert.equal(options.method,'POST');
   const {body,isInternal}=JSON.parse(options.body);
   assert.equal(isInternal,true);
   if(!messages.length)throw Error('Try again');
   messages.push({visibility:'Internal',body,author:'Lisa Brown'});
   return {conversation:{channel:'Email',messages:[...messages]}};
  }
 };
 await render();
 const filter=w.document.querySelector('[data-fd-type]');
 filter.value='enquiries';
 filter.dispatchEvent(new w.Event('change'));
 w.document.querySelector('[data-fd-row-open="inquiry"]').click();
 await settle();
 const sidebar=w.document.querySelector('.fd-enquiry-panel');
 const reply=sidebar.querySelector('[data-fd-conversation]');
 assert.equal(reply.textContent,'Reply');
 reply.click();
 assert.deepEqual(opened,[['inquiry',true]]);
 assert.equal(sidebar.querySelector('[data-fd-add-note]'),null);
 const savedNotes=sidebar.querySelector('[data-fd-saved-notes]');
 const form=sidebar.querySelector('[data-fd-inline-note]');
 assert.equal(savedNotes.nextElementSibling,form);
 assert.equal(sidebar.lastElementChild,form.closest('.fd-enquiry-reading'));
 const input=form.elements.body;
 assert.equal(form.lastElementChild,input);
 assert.equal(input.labels[0].textContent,'New note');
 const pressEnter=()=>input.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Enter',cancelable:true}));
 input.focus();
 input.value='First note';
 pressEnter();
 await settle();
 assert.equal(input.value,'First note');
 assert.match(sidebar.querySelector('[data-fd-note-status]').textContent,/Try again/);
 messages.push({visibility:'External',body:'Original enquiry'});
 pressEnter();
 await settle();
 assert.equal(input.value,'');
 assert.equal(w.document.activeElement,input);
 assert.equal(savedNotes.querySelector('p').textContent,'First note');
 assert.equal(sidebar.querySelector('.fd-note-author').textContent,'Lisa Brown');
 input.value='Second note';
 savedNotes.scrollTop=42;
 pressEnter();
 await settle();
 assert.deepEqual([...savedNotes.querySelectorAll('p')].map(note=>note.textContent),['Second note','First note']);
 assert.equal(savedNotes.scrollTop,0);
 assert.equal(w.document.activeElement,input);
});
