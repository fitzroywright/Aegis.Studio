const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {JSDOM}=require('jsdom');
const source=fs.readFileSync(path.join(__dirname,'../../Aegis.Studio.Web/wwwroot/messages.js'),'utf8');

function fixture(){
    const dom=new JSDOM('<div id="conversationView"></div><div id="genericView"></div>',{url:'https://studio.test/',runScripts:'outside-only'});
    const w=dom.window,requests=[];
    w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
    w.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new w.Event('close'));};
    w.genericView=w.document.getElementById('genericView');w.conversationView=w.document.getElementById('conversationView');
    w.esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    w.StudioPage={begin:()=>()=>true,html:o=>o.content,bind(){},setCount(){}};
    w.CSS={escape:v=>String(v)};w.Element.prototype.scrollIntoView=function(){};
    w.fetch=async()=>({ok:false,status:403});w.studioFirstName=v=>String(v??'');w.studioRememberPeople=()=>{};w.formatBytes=v=>String(v);
    w.json=async url=>{
        requests.push(url);
        if(url.startsWith('/api/messages/inbox'))return {total:1,items:[{thread:{id:'thread-1',scopeType:'Job',scopeId:'job-1',title:'Wedding',kind:'Thread'},message:{id:'message-1',senderUserName:'paul',body:'Private message',subject:'Handoff',createdAtUtc:'2026-10-11T16:00:00Z',recipientAddresses:['tamara@studio.test']}}]};
        if(url==='/api/jobs')return [{id:'job-1',title:'Wedding',status:'Production'}];
        if(url==='/api/messages/address-book')return [{id:'job-1',scopeId:'job-1',contactType:'Job',displayName:'Wedding',status:'Active',deliveryMode:'InternalOnly'}];
        if(url==='/api/messages/threads')return [{id:'thread-1',scopeType:'Job',scopeId:'job-1',title:'Wedding'}];
        if(url==='/api/messages/threads/thread-1')return [{id:'message-1',senderUserName:'paul',subject:'Handoff',body:'Private message',createdAtUtc:'2026-10-11T16:00:00Z'}];
        if(url.endsWith('/deliveries'))return [{messageId:'message-1',recipient:'client@outside.test',transport:'Email',status:'Attention',detail:'ProviderOutcomeUncertain: lost response',deliveryId:'delivery-1'}];
        if(url.endsWith('/recipients'))return [];
        if(url==='/api/messages/identity')return {displayName:'Paul',emailAddress:'paul@studio.test'};
        return [];
    };
    for(const name of ['studio-dialog.js','studio-status-order.js','subject-picker.js','studio-email-body.js','studio-message-card.js','studio-whatsapp-reply.js','studio-conversation.js'])w.eval(fs.readFileSync(path.join(__dirname,'../../Aegis.Studio.Web/wwwroot',name),'utf8'));
    w.ResizeObserver=class{observe(){}disconnect(){}};w.requestAnimationFrame=fn=>w.setTimeout(fn,0);
    w.eval(source);return {dom,w,requests};
}

test('Inbox loads one bounded server page instead of fetching every conversation history',async()=>{
    const f=fixture();try{await f.w.showStudioMessages();assert(f.requests.some(url=>url.startsWith('/api/messages/inbox?')));assert(!f.requests.some(url=>/\/threads\//.test(url)));assert.match(f.w.document.getElementById('studioInboxRows').textContent,/Tamara|tamara@studio.test/);}finally{f.dom.window.close();}
});
test('Job filter is sent to the server and preserves the shared Messages page',async()=>{
    const f=fixture();try{await f.w.showStudioMessages();const select=f.w.document.getElementById('studioInboxJobSelect');select.value='job-1';select.dispatchEvent(new f.w.Event('change'));await new Promise(resolve=>setImmediate(resolve));assert(f.requests.some(url=>url.includes('jobId=job-1')));assert(f.w.document.getElementById('messageConversationPane'));}finally{f.dom.window.close();}
});
test('Reading pane shows professional identity and a controlled retry for uncertain delivery',async()=>{
    const f=fixture();try{await f.w.showStudioMessages();f.w.document.querySelector('[data-inbox-message]').click();await new Promise(resolve=>setImmediate(resolve));const pane=f.w.document.getElementById('messageConversationPane');assert.match(pane.textContent,/paul@studio.test/);assert.match(pane.textContent,/Needs attention/);const retry=pane.querySelector('[data-retry-delivery]');assert(retry);assert.equal(retry.dataset.uncertain,'true');}finally{f.dom.window.close();}
});

test('Incomplete attachment upload displays recovery instructions without a routing retry',async()=>{
    const f=fixture();try{
        const original=f.w.json;
        f.w.json=async url=>url.endsWith('/deliveries')?[{messageId:'message-1',recipient:'Attachments',transport:'Routing',status:'Attention',detail:'Attachment upload is incomplete. Repost the original request with its original files to resume.'}]:original(url);
        await f.w.showStudioMessages();f.w.document.querySelector('[data-inbox-message]').click();await new Promise(resolve=>setImmediate(resolve));
        const pane=f.w.document.getElementById('messageConversationPane');assert.match(pane.textContent,/original files/);assert.equal(pane.querySelector('[data-retry-routing]'),null);
    }finally{f.dom.window.close();}
});
test('Known delivery failure retries without uncertain outcome confirmation',async()=>{
    const f=fixture();try{
        const original=f.w.json;let confirmed=false,retryBody;
        f.w.confirm=()=>{confirmed=true;return false;};
        f.w.json=async (url,options)=>{
            if(url==='/api/messages/deliveries/delivery-1/retry'){retryBody=JSON.parse(options.body);return {};}
            if(url.endsWith('/deliveries'))return [{messageId:'message-1',recipient:'client@outside.test',transport:'Email',status:'Attention',detail:'ProviderRejected:403',deliveryId:'delivery-1'}];
            return original(url);
        };
        await f.w.showStudioMessages();f.w.document.querySelector('[data-inbox-message]').click();await new Promise(resolve=>setImmediate(resolve));
        f.w.document.querySelector('[data-retry-delivery]').click();await new Promise(resolve=>setImmediate(resolve));
        assert.equal(confirmed,false);assert.deepEqual(retryBody,{reconciledNotSent:false});
    }finally{f.dom.window.close();}
});
test('Reply attachments and request identity survive a failed send and retry',async()=>{
 const f=fixture();try{const w=f.w,sent=[];await w.showStudioMessages();w.document.querySelector('[data-inbox-message]').click();await new Promise(r=>setImmediate(r));w.document.getElementById('studioMessageBody').value='Production reply';Object.defineProperty(w.document.getElementById('studioMessageFile'),'files',{value:[new w.File(['document'],'handoff.pdf',{type:'application/pdf'})]});w.fetch=async(url,o)=>{if(url==='/api/messages/send'){sent.push(o.body);return {ok:sent.length>1,json:async()=>sent.length>1?{threadId:'thread-1'}:{error:'Temporary failure'}};}return {ok:true};};let form=w.document.getElementById('studioMessageComposer');await form.onsubmit({preventDefault(){},target:form});assert.match(w.document.getElementById('studioSendFeedback').textContent,/Temporary failure/);assert.equal(w.document.getElementById('studioMessageBody').value,'Production reply');await form.onsubmit({preventDefault(){},target:form});const first=JSON.parse(sent[0].get('message')),second=JSON.parse(sent[1].get('message'));assert.equal(first.requestId,second.requestId);assert.equal(first.threadId,'thread-1');assert.equal(first.body,'Production reply');assert.equal(sent[0].get('files').name,'handoff.pdf');}finally{f.dom.window.close();}
});

test('Inbound history renders the reply with recoverable collapsed original',async()=>{
 const f=fixture();try{
  const original=f.w.json;
  const body='Check if this is reply 2  On Wed, Oct 21, 2026, 08:53 Weddings <weddings@studio.test> wrote: Previous reply';
  f.w.json=async(url,...args)=>url==='/api/messages/threads/thread-1'
   ?[{id:'message-1',senderUserName:'Client',body,externalMessageId:'provider-id',createdAtUtc:'2026-10-21T13:00:00Z'}]
   :original(url,...args);
  await f.w.showStudioMessages();f.w.document.querySelector('[data-inbox-message]').click();await new Promise(r=>setImmediate(r));
  const pane=f.w.document.getElementById('messageConversationPane');
  assert.equal(pane.querySelector('.studio-email-body').textContent,'Check if this is reply 2');
  const details=pane.querySelector('.studio-email-signature');assert(details);assert.equal(details.open,false);
  assert.ok(details.textContent.includes(body));
 }finally{f.dom.window.close();}
});


test('Unified Inbox temporarily expands its own disclosures and restores their previous state',async()=>{
 const {dom,w}=fixture();try{
  const base=w.json;
  w.json=async(url,...args)=>url==='/api/messages/threads/thread-1'
   ?[{id:'message-1',senderUserName:'Client',body:'A new reply  On Wed, Oct 21, 2026, 08:53 Weddings <weddings@studio.test> wrote: Previous reply',
      externalMessageId:'provider-id',createdAtUtc:'2026-10-21T13:00:00Z'}]
   :base(url,...args);
  w.conversationView.innerHTML='<details><summary>Another view</summary>Outside the inbox</details>';
  await w.showStudioMessages();
  const button=()=>w.document.getElementById('studioInboxShowCollapsed');
  const select=()=>w.document.querySelector('[data-inbox-message]').onclick();
  const pane=()=>w.document.getElementById('messageConversationPane');
  const quoted=()=>pane().querySelector('.studio-email-signature');
  const context=()=>pane().querySelector('.studio-inbox-reader-tools > details');
  const tools=w.document.querySelector('.studio-inbox-tools-menu');
  assert.equal(button().getAttribute('aria-pressed'),'false');
  await select();
  const delivery=pane().querySelector('.studio-delivery-details');
  delivery.open=true;
  const composer=pane().querySelector('textarea');
  composer.value='Keep my draft';
  button().click();
  assert.equal(button().getAttribute('aria-pressed'),'true');
  assert.equal(quoted().open,true);
  assert.equal(context().open,true);
  assert.equal(tools.open,false);
  assert.equal(w.conversationView.querySelector('details').open,false);
  assert.equal(composer.value,'Keep my draft');
  button().click();
  assert.equal(quoted().open,false);
  assert.equal(context().open,false);
  assert.equal(delivery.open,true);
  button().click();
  await select();
  assert.equal(quoted().open,true);
  await w.showStudioMessages();
  assert.equal(button().getAttribute('aria-pressed'),'false');
  await select();
  assert.equal(quoted().open,false);
 }finally{dom.window.close();}
});

test('scrolled inbox selection and the following read refresh preserve the seventh message row',async()=>{
 const {dom,w}=fixture();try{
 const base=w.json;
 w.json=async url=>{if(url.startsWith('/api/messages/inbox'))return {total:10,items:Array.from({length:10},(_,i)=>({thread:{id:'thread-1',kind:'Thread',title:'Portrait'},message:{id:'message-'+(i+1),senderUserName:'paul',subject:'Photo '+(i+1),body:'Hello',createdAtUtc:'2026-10-11T16:00:00Z'}}))};return base(url);};
 await w.showStudioMessages();
 const list=w.document.getElementById('studioInboxRows'),row=list.querySelector('[data-inbox-message="message-7"]');
 list.scrollTop=300;row.focus();row.click();await new Promise(r=>setImmediate(r));await new Promise(r=>setImmediate(r));
 assert.equal(w.document.getElementById('studioInboxRows'),list);assert.equal(list.querySelector('[data-inbox-message="message-7"]'),row);
 assert.equal(list.scrollTop,300);assert.equal(w.document.activeElement,row);assert.equal(row.classList.contains('selected'),true);
 assert.equal(list.querySelectorAll('.selected').length,1);
 }finally{dom.window.close();}
});

test('bell count uses personal unread total and ignores internal thread totals',async t=>{
 const dom=new JSDOM('<button id="notificationButton"><span id="messageUnreadBadge"></span></button>',{url:'https://studio.test',runScripts:'outside-only'}),w=dom.window;t.after(()=>w.close());
 let poll,total=7,fail=false;const requests=[];
 w.setInterval=fn=>{poll=fn;return 1;};w.clearInterval=()=>{};w.setTimeout=()=>0;
 w.fetch=async()=>({ok:false});w.json=async url=>{requests.push(url);if(url==='/api/messages/inbox?offset=0&limit=1&unreadOnly=true&mailbox=mine'){if(fail)throw Error('offline');return {items:[{isUnread:true}],total};}return [];};
 w.eval(source);await new Promise(resolve=>setImmediate(resolve));
 const badge=w.document.getElementById('messageUnreadBadge'),bell=w.document.getElementById('notificationButton');
 assert.equal(badge.textContent,'7');assert.equal(bell.getAttribute('aria-label'),'Messages, 7 unread');
 total=0;await poll();assert.equal(badge.textContent,'0');assert.equal(badge.hidden,false);
 total=120;await poll();assert.equal(badge.textContent,'99+');assert.match(bell.title,/120 unread/);
 fail=true;await poll();assert.equal(badge.textContent,'?');assert.match(bell.title,/unavailable/);
 fail=false;total=3;await poll();assert.equal(badge.textContent,'3');
 assert.ok(requests.includes('/api/messages/inbox?offset=0&limit=1&unreadOnly=true&mailbox=mine'));
});

test('Opening a specific inbox message preserves its job filter and selects that exact message',async()=>{
 const f=fixture();try{
  const w=f.w;
  w.studioNavigate=async()=>w.showStudioMessages();
  await w.openStudioInboxMessage('thread-1','message-1','job-1','Thread');
  assert(f.requests.some(url=>url.includes('jobId=job-1')));
  assert.equal(w.document.getElementById('studioInboxJobSelect').value,'job-1');
  assert.equal(w.document.querySelector('[data-inbox-message="message-1"]').classList.contains('selected'),true);
  assert(w.document.querySelector('#messageConversationPane .studio-chat-message[data-message-id="message-1"]'));
 }finally{f.dom.window.close();}
});

test('System Message opens its complete original in the Unified Inbox reading pane',async()=>{
 const {dom,w}=fixture();try{
  const base=w.json;
  w.json=async(url,options)=>{
   if(url.startsWith('/api/messages/inbox'))return {total:1,items:[{isSystemMessage:true,thread:{id:'thread-1',kind:'Thread'},
    message:{id:'message-1',senderUserName:'service@example.test',subject:'Verification message',body:'',createdAtUtc:'2026-10-11T16:00:00Z'}}]};
   if(url.endsWith('/message-1/original'))return {summary:{kind:'Thread',threadId:'thread-1',classification:{subtype:'Verification'}},canManage:false,
    message:{id:'message-1',subject:'Your code',senderUserName:'service@example.test',body:'  Verify 123456\n<original>\n[Verification page](https://example.test/check?code=123456)  ',createdAtUtc:'2026-10-11T16:00:00Z'},
    headers:{'X-Provider':'<header>'},files:[{fileName:'original-message.eml',url:'/api/message-attachments/original'}]};
   return base(url,options);
  };
  await w.showStudioMessages();
  const row=w.document.querySelector('[data-inbox-message]');
  assert.equal(row.querySelector('.studio-system-message-tag').textContent,'System Message');
  assert.doesNotMatch(row.textContent,/123456/);
  row.click();
  await new Promise(resolve=>setImmediate(resolve));
  const pane=w.document.getElementById('messageConversationPane');
  assert.equal(pane.querySelector('.studio-chat-body').textContent,'  Verify 123456\n<original>\nVerification page  ');
  const originalHeaders=pane.querySelector('.studio-chat-message details');
  assert.match(originalHeaders.textContent,/X-Provider: <header>/);
  assert.equal(originalHeaders.open,false);
  w.document.getElementById('studioInboxShowCollapsed').click();
  assert.equal(originalHeaders.open,true);
  assert.equal(pane.querySelector('.studio-chat-body a').getAttribute('href'),'https://example.test/check?code=123456');
  assert.equal(pane.querySelector('[data-studio-attachment-name]').getAttribute('href'),'/api/message-attachments/original');
  assert.equal(pane.querySelector('[data-studio-attachment-name]').dataset.studioAttachmentName,'original-message.eml');
  assert.equal(pane.querySelector('[data-email-classification]'),null);
 }finally{dom.window.close();}
});

test('New Message autocompletes clients and staff into removable recipient tokens',async t=>{
 const {dom,w}=fixture();t.after(()=>dom.window.close());
 const read=w.json,requests=[];
 w.json=url=>url==='/api/messages/address-book'?Promise.resolve([
  {id:'client-1',displayName:'Élise Wright',emailAddress:'elise@example.test',contactType:'Client',status:'Active',deliveryMode:'ExternalOnly'},
  {id:'staff-1',displayName:'Tamara Wilson',userName:'twilson',contactType:'Staff',status:'Active',deliveryMode:'InternalOnly'},
  {id:'staff-2',displayName:'Former Staff',userName:'inactive',contactType:'Staff',status:'Inactive',deliveryMode:'InternalOnly'},
  {id:'external-1',displayName:'Vendor',emailAddress:'vendor@example.test',contactType:'ExternalContact',status:'Active',deliveryMode:'ExternalOnly'}
 ]):read(url);
 w.fetch=async(url,options)=>{
  if(url!=='/api/messages/send')return {ok:true};
  requests.push(options.body);
  return {ok:requests.length>1,json:async()=>requests.length>1?{threadId:'thread-1'}:{error:'Try sending again.'}};
 };
 await w.showStudioMessages();
 await w.document.getElementById('newDirectMessage').onclick();
 const dialog=w.document.querySelector('#directMessageDialog'),form=dialog.querySelector('form');
 const input=dialog.querySelector('#unifiedRecipients'),list=dialog.querySelector('[role=listbox]');
 const tokens=()=>[...dialog.querySelectorAll('[data-remove-recipient]')].map(button=>button.dataset.removeRecipient);
 const type=value=>{input.value=value;input.dispatchEvent(new w.Event('input'));};
 const key=value=>input.dispatchEvent(new w.KeyboardEvent('keydown',{key:value,bubbles:true,cancelable:true}));
 const submit=()=>form.onsubmit({preventDefault(){}});
 input.focus();

 type('inactive');
 assert.equal(list.hidden,true);
 assert.match(dialog.querySelector('[role=status]').textContent,/No matching recipients/);
 await submit();
 assert.match(dialog.querySelector('[role=alert]').textContent,/Select a recipient/);

 type('elise wright');
 assert.match(list.textContent,/Élise Wright.*Client/s);
 key('ArrowDown');
 assert.equal(input.getAttribute('aria-activedescendant'),list.firstElementChild.id);
 key('Enter');
 assert.deepEqual(tokens(),['client-1']);
 assert.equal(input.value,'');
 type('elise');
 assert.equal(list.hidden,true);

 type('twilson');
 assert.match(list.textContent,/Tamara Wilson.*Staff/s);
 list.firstElementChild.click();
 assert.deepEqual(tokens(),['client-1','staff-1']);
 key('Backspace');
 assert.deepEqual(tokens(),['client-1']);
 type('vendor@example.test');
 list.firstElementChild.click();
 dialog.querySelector('[data-remove-recipient=external-1]').click();
 assert.deepEqual(tokens(),['client-1']);
 type('tamara');
 list.firstElementChild.click();

 dialog.querySelector('#unifiedSubject').value='Wedding delivery';
 dialog.querySelector('#unifiedBody').value='The gallery is ready.';
 Object.defineProperty(dialog.querySelector('#unifiedFiles'),'files',{value:[new w.File(['document'],'gallery.pdf')]});
 await submit();
 assert.deepEqual(tokens(),['client-1','staff-1']);
 assert.match(dialog.querySelector('[role=alert]').textContent,/Try sending again/);
 await submit();
 const payloads=requests.map(body=>JSON.parse(body.get('message')));
 assert.equal(payloads.length,2);
 assert.deepEqual(payloads[0].destinationIds,['client-1','staff-1']);
 assert.deepEqual(payloads[0],payloads[1]);
 assert.equal(requests[1].get('files').name,'gallery.pdf');
 assert.equal(dialog.isConnected,false);
});

test('WhatsApp Inbox filters, marks messages read and queues text replies in the existing conversation',async()=>{
 const {dom,w,requests}=fixture();
 try{
  const base=w.json;
  const id='whatsapp-thread', sender='+18765550101', inbound='wa-incoming', posts=[];
  const time=new Date().toISOString();
  w.json=async(url,options)=>{
   if(url.startsWith('/api/messages/inbox')) {
    requests.push(url);
    return {total:1,items:[{thread:{id,scopeType:'Workspace',title:'WhatsApp',kind:'Conversation',channel:'WhatsApp'},
     message:{id:inbound,senderUserName:'Test customer',body:'Can we book?',createdAtUtc:time,recipientAddresses:[sender]},isUnread:true}]};
   }
   if(url==='/api/conversations/'+id) return {id,contactName:'Test customer',contactAddress:sender,channel:'WhatsApp',
    subject:'WhatsApp enquiry',messages:[{id:inbound,author:'Test customer',body:'Can we book?',createdAt:time,externalMessageId:'wamid.fixture'}]};
   if(url==='/api/conversations/'+id+'/whatsapp') return {windowCloses:new Date(Date.now()+3600000).toISOString(),
    messages:[{messageId:inbound}],canSend:true,templates:[]};
   if(url.endsWith('/displayed')){requests.push(url);return {};}
   if(url==='/api/conversations/'+id+'/messages'){posts.push(JSON.parse(options.body));return {messageId:'wa-sent'};}
   if(url==='/api/messages/whatsapp/compose') throw new Error('Unavailable in this fixture');
   return base(url,options);
  };
  await w.showStudioMessages();
  assert.equal(w.document.querySelector('[aria-label="WhatsApp"] svg'),null);
  const mailbox=w.document.getElementById('studioInboxMailbox');
  mailbox.value='workspace';mailbox.dispatchEvent(new w.Event('change'));
  await new Promise(resolve=>setImmediate(resolve));
  const channel=w.document.getElementById('studioInboxChannel');
  channel.value='WhatsApp';channel.dispatchEvent(new w.Event('change'));
  await new Promise(resolve=>setImmediate(resolve));
  assert(requests.some(url=>url.includes('mailbox=workspace')&&url.includes('channel=WhatsApp')));
  assert(w.document.querySelector('[aria-label="WhatsApp"] svg'));
  await w.document.querySelector('[data-inbox-message]').onclick();
  const pane=w.document.getElementById('messageConversationPane');
  assert.match(pane.textContent,/Can we book\?/);
  assert.match(pane.textContent,/\+18765550101/);
  assert.match(pane.textContent,/Service window closes/);
  assert.equal(pane.querySelector('[data-email-classification]'),null);
  assert(requests.some(url=>url.endsWith('/'+inbound+'/displayed')));
  const form=w.document.getElementById('legacyMessageComposer');
  form.elements.body.value='Friday works.';
  await form.onsubmit({preventDefault(){},target:form});
  assert.equal(posts.length,1);
  assert.equal(posts[0].body,'Friday works.');
  assert.equal(posts[0].isInternal,false);
  assert.equal(posts[0].replyToMessageId,inbound);
  assert.match(posts[0].requestId,/^[a-f0-9-]{36}$/);
 } finally {dom.window.close();}
});

test('New WhatsApp messages preselect the default number and allow a different sender',async()=>{
 const {dom,w}=fixture();
 try{
  const base=w.json, posts=[];
  const route='/api/messages/whatsapp/compose';
  const senders=[{phoneNumberId:'101',label:'Main line'},{phoneNumberId:'100',label:'Bookings'}];
  w.json=async(url,options)=>{
   if(url===route){
    if(!options)return {senders};
    posts.push(JSON.parse(options.body));
    return {conversationId:'whatsapp-compose'};
   }
   if(url==='/api/conversations/whatsapp-compose')return {channel:'WhatsApp',messages:[],subject:'WhatsApp enquiry',contactAddress:'+18765550101'};
   if(url==='/api/conversations/whatsapp-compose/whatsapp')return {messages:[],templates:[],canSend:true,senderLabel:'Main line'};
   return base(url,options);
  };
  await w.showStudioMessages();
  const compose=[...w.document.querySelectorAll('button')].find(button=>button.textContent==='New WhatsApp message');
  compose.click();
  let form=w.document.querySelector('dialog form');
  assert.equal(form.elements.phoneNumberId.value,'101');
  assert.equal(form.elements.phoneNumberId.selectedOptions[0].textContent,'Main line');
  form.elements.number.value='+18765550101';
  await form.onsubmit({preventDefault(){}});
  assert.match(w.document.getElementById('studioMessageContext').textContent,/Main line/);

  compose.click();
  form=w.document.querySelector('dialog form');
  form.elements.phoneNumberId.value='100';
  form.elements.number.value='+18765550101';
  await form.onsubmit({preventDefault(){}});
  assert.deepEqual(posts,[
   {number:'+18765550101',phoneNumberId:'101'},
   {number:'+18765550101',phoneNumberId:'100'}
  ]);
 } finally {dom.window.close();}
});

test('An email thread can open the WhatsApp composer with its client and send an approved template',async()=>{
 const {dom,w}=fixture();
 try{
  const base=w.json,posts=[];
  const route='/api/messages/whatsapp/compose',number='+18765550101';
  let whatsappDraft;
  w.json=async(url,options)=>{
   if(url==='/api/messages/threads/thread-1')return [{
    id:'message-1',senderUserName:'Email customer',body:'Please get in touch',internetMessageId:'<inbound@example.test>'}];
   if(url==='/api/messages/whatsapp/available')return {enabled:true};
   if(url===route+'?originThreadId=thread-1')return {number,senders:[{phoneNumberId:'101',label:'Main line'}]};
   if(url===route&&options){posts.push(JSON.parse(options.body));return {conversationId:'new-whatsapp'};}
   if(url==='/api/conversations/new-whatsapp')return {channel:'WhatsApp',messages:[],subject:'Enquiry',contactAddress:number};
   if(url==='/api/conversations/new-whatsapp/whatsapp')return {
    messages:[],templates:[{name:'hello_world',language:'en_US',bodyParameters:0}],canSend:true};
   if(url==='/api/conversations/new-whatsapp/messages'){whatsappDraft=JSON.parse(options.body);return {};}
   return base(url,options);
  };
  await w.showStudioMessages();
  w.document.querySelector('[data-inbox-message]').click();
  await new Promise(resolve=>setImmediate(resolve));
  const action=w.document.querySelector('#studioWhatsAppSend');
  assert.equal(action.textContent,'Send via WhatsApp');
  await action.onclick();
  const form=w.document.querySelector('dialog form');
  assert.equal(form.elements.number.value,number);
  assert.equal(form.elements.number.readOnly,true);
  await form.onsubmit({preventDefault(){}});
  assert.deepEqual(posts,[{originThreadId:'thread-1',number,phoneNumberId:'101'}]);
  assert.equal(whatsappDraft,undefined);
  const reply=w.document.querySelector('#legacyMessageComposer');
  assert.equal(reply.elements.body.hidden,true);
  reply.elements.template.value='0';
  reply.elements.template.dispatchEvent(new w.Event('change'));
  await reply.onsubmit({preventDefault(){},target:reply});
  assert.equal(whatsappDraft.whatsAppTemplate,'hello_world');
 } finally {dom.window.close();}
});

test('WhatsApp plays a linked voice note and submits one native voice attachment',async()=>{
 const {dom,w}=fixture();
 try{
  const base=w.json, id='wa-media-thread', received='voice-in', sent=[], uploads=[];
  const now=new Date().toISOString();
  w.json=async(url,options)=>{
   if(url.startsWith('/api/messages/inbox'))return {total:1,items:[{
    thread:{id,scopeType:'Workspace',title:'Enquiry',kind:'Conversation',channel:'WhatsApp'},
    message:{id:received,senderUserName:'Customer',body:'Voice note',createdAtUtc:now},isUnread:true
   }]};
   const route='/api/conversations/'+id;
   if(url===route)return {id,contactName:'Customer',channel:'WhatsApp',subject:'Enquiry',
    messages:[{id:received,author:'Customer',createdAt:now,body:'Voice note',externalMessageId:'wamid.voice'}]};
   if(url===route+'/whatsapp')return {windowCloses:new Date(Date.now()+3600000).toISOString(),
    messages:[{messageId:received,attachmentId:'mp3',originalAttachmentId:'opus'}],templates:[],canSend:true,canAttach:true};
   if(url===route+'/attachments')return [{id:'mp3',fileName:'Voice note.mp3',contentType:'audio/mpeg'},
    {id:'opus',fileName:'Voice note.ogg',contentType:'audio/ogg'}];
   if(url===route+'/attachments?visibility=External'){
    uploads.push(options.body.get('file').name);return {id:'new-voice'};
   }
   if(url===route+'/messages'){sent.push(JSON.parse(options.body));return {messageId:'voice-sent'};}
   return base(url,options);
  };
  await w.showStudioMessages();
  await w.document.querySelector('[data-inbox-message]').onclick();
  const article=w.document.querySelector('[data-message-id="'+received+'"]');
  assert.equal(article.querySelector('audio').getAttribute('src'),'/api/attachments/mp3?inline=true');
  assert.match(article.querySelector('a[href="/api/attachments/opus"]').textContent,/Download original/);
  const compose=w.document.getElementById('legacyMessageComposer');
  const file=new w.File(['fixture'],'to-send.mp3',{type:'audio/mpeg'});
  Object.defineProperty(compose.elements.whatsappFile,'files',{value:[file]});
  compose.elements.whatsappFile.dispatchEvent(new w.Event('change'));
  compose.elements.whatsappVoice.checked=true;
  await compose.onsubmit({preventDefault(){},target:compose});
  assert.deepEqual(uploads,['to-send.mp3']);
  assert.equal(sent[0].whatsAppAttachmentId,'new-voice');
  assert.equal(sent[0].whatsAppVoice,true);
  assert.equal(sent[0].replyToMessageId,received);
 }finally{dom.window.close();}
});
