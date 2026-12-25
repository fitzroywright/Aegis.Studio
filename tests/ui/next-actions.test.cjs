const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{JSDOM}=require('jsdom');
const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot'),read=name=>fs.readFileSync(path.join(root,name),'utf8'),settle=()=>new Promise(r=>setImmediate(r));
const row=(changes={})=>({kind:'job',entityId:'j',jobId:'j',conversationId:'c',workspaceId:'w',clientId:'client',entityTitle:'Family portraits',action:{key:'session-plan',title:'Complete Session Plan',reason:'No subjects recorded.',route:'session-plan',after:'Assign photographer'},assignedTo:'lisa',dueAtUtc:null,waitingReason:null,version:0,canManage:true,...changes});
function setup(t){
 const dom=new JSDOM('<body><main></main></body>',{runScripts:'outside-only',url:'https://studio.test',pretendToBeVisual:true}),w=dom.window;t.after(()=>w.close());const calls=[],actions=[];let current=row();
 w.esc=value=>String(value??'');
 w.eval(read('studio-email-body.js'));
 w.eval(read('studio-dialog.js'));
 w.eval(read('studio-whatsapp-reply.js'));
 w.eval(read('studio-conversation.js'));
 w.studioDialog=(title,html,{size}={})=>{const dialog=w.document.createElement('dialog');dialog.open=true;dialog.innerHTML='<h2>'+title+'</h2>'+html;if(size)dialog.dataset.dialogSize=size;dialog.close=()=>{dialog.dispatchEvent(new w.Event('close'));dialog.remove();};w.document.body.append(dialog);return dialog;};
 w.studioNavigate=async(...args)=>actions.push(args);w.json=async(url,options)=>{calls.push({url,options});if(url.startsWith('/api/work/next-actions'))return options?current:[current];if(url.startsWith('/api/studio-employees'))return[{userName:'lisa',displayName:'Lisa'}];throw Error(url);};w.eval(read('studio-next-actions.js'));
 return {w,calls,actions,host:w.document.querySelector('main'),set:value=>current=value};
}
test('due labels use Jamaica time, preserve missing dates and identify overdue work',t=>{
 const {w}=setup(t),now=Date.parse('2026-10-30T16:00:00Z');
 assert.equal(w.StudioNextActions.due(row(),now).label,'No due date');
 assert.equal(w.StudioNextActions.due(row({dueAtUtc:'2026-10-31T04:59:59Z'}),now).label,'Today');
 assert.equal(w.StudioNextActions.due(row({dueAtUtc:'2026-10-30T15:00:00Z'}),now).overdue,true);
});
test('next action shows escaped reason, responsibility, due date and following step',t=>{
 const {w,host}=setup(t);w.StudioNextActions.mount(host,row({waitingReason:'Waiting for <client>',action:{title:'Assign <script>',reason:'<img src=x>',route:'association',after:'Prepare quote'}}));
 assert.match(host.textContent,/Next required action.*Assign <script>.*<img src=x>.*Responsible: lisa.*No due date.*Waiting for <client>.*Prepare quote/s);
 assert.equal(host.querySelector('script,img'),null);assert.ok(host.querySelector('[data-next-edit]'));
 w.StudioNextActions.mount(host,row({canManage:false}));assert.equal(host.querySelector('[data-next-edit]'),null);
});
test('assignment control moves beneath a separate due date and retains its handler and permissions',async t=>{
 const {w,host}=setup(t),editHost=w.document.createElement('div');w.document.body.append(editHost);
 w.StudioNextActions.mount(host,row(),{editHost});assert.equal(host.querySelector('[data-next-edit]'),null);assert.equal(editHost.children.length,1);
 editHost.querySelector('button').click();await settle();assert.match(w.document.querySelector('dialog').textContent,/Assign \/ set due date/);
 w.StudioNextActions.mount(host,row({canManage:false}),{editHost});assert.equal(editHost.children.length,0);
 w.StudioNextActions.mount(host,row(),{editHost});w.StudioNextActions.mount(host,null,{editHost});assert.equal(editHost.children.length,0);
});
test('activation refreshes the server projection before opening the current action',async t=>{
 const {w,set,actions}=setup(t),stale=row();set(row({action:{key:'session-plan',route:'session-plan'}}));await w.StudioNextActions.activate(stale);
 assert.equal(actions[0][0],'session-plan');assert.equal(actions[0][1].jobId,'j');
 set(null);await assert.rejects(()=>w.StudioNextActions.activate(stale),/no outstanding action/);
});
test('Confirm requirements offers optional quotation or direct booking for the current enquiry',async t=>{
 const {w,set,actions}=setup(t),current=row({kind:'enquiry',entityId:'c',jobId:null,action:{key:'requirements',title:'Confirm requirements',route:'requirements',reason:'Choose how to proceed'}});
 set(current);
 const opened=[];
 w.openEnquiryBooking=async(id,clientId)=>opened.push(['booking',id,clientId]);
 w.showClientQuotes=async clientId=>opened.push(['quotation',clientId]);
 const booking=await w.StudioNextActions.activate(current);
 assert.equal(booking.querySelector('h2').textContent,'Confirm requirements');
 assert.equal(booking.querySelector('[data-next-quotation]').textContent,'Prepare Quotation');
 assert.equal(booking.querySelector('[data-next-booking]').textContent,'Prepare Booking');
 await booking.querySelector('[data-next-booking]').onclick();
 assert.deepEqual(opened,[['booking','c','client']]);
 assert.equal(booking.isConnected,false);
 const quote=await w.StudioNextActions.activate(current);
 await quote.querySelector('[data-next-quotation]').onclick();
 assert.deepEqual(opened,[['booking','c','client'],['quotation','client']]);
 assert.deepEqual(actions.map(action=>action[0]),['frontdesk','frontdesk']);
 assert.equal(quote.isConnected,false);
 const stale=await w.StudioNextActions.activate(current);
 set(row({kind:'enquiry',entityId:'c',jobId:null,action:{key:'send-quote',route:'quotes'}}));
 await stale.querySelector('[data-next-booking]').onclick();
 assert.match(stale.textContent,/enquiry has changed/);
 assert.equal(opened.length,2);
});
test('read-only staff cannot launch an enquiry progression chooser',async t=>{
 const {w,set}=setup(t);
 const current=row({kind:'enquiry',entityId:'c',jobId:null,canManage:false,action:{key:'requirements',route:'requirements'}});
 set(current);
 await assert.rejects(()=>w.StudioNextActions.activate(current),/do not have permission/);
});
test('assignment saves a versioned action-specific record with a Jamaica end-of-day deadline',async t=>{
 const {w,calls}=setup(t);const dialog=await w.StudioNextActions.edit(row());const form=dialog.querySelector('form');form.elements.due.value='2026-10-30';form.elements.waiting.value='Waiting for client';await form.onsubmit({preventDefault(){}});
 const save=calls.find(c=>c.options?.method==='PUT'),payload=JSON.parse(save.options.body);
 assert.equal(save.url,'/api/work/next-actions/job/j');assert.equal(payload.actionKey,'session-plan');assert.equal(payload.expectedVersion,0);assert.equal(payload.dueAtUtc,'2026-10-31T04:59:59.000Z');assert.equal(payload.waitingReason,'Waiting for client');assert.equal(dialog.isConnected,false);
});
test('an assignment conflict preserves the entered details and enables retry',async t=>{
 const {w}=setup(t),api=w.json;w.json=(url,options)=>options?Promise.reject(Error('This action changed. Refresh.')):api(url,options);
 const dialog=await w.StudioNextActions.edit(row()),form=dialog.querySelector('form');form.elements.waiting.value='Keep my draft';await form.onsubmit({preventDefault(){}});
 assert.equal(form.elements.waiting.value,'Keep my draft');assert.match(form.textContent,/This action changed/);assert.equal(form.querySelector('button').disabled,false);
});
test('unassigned enquiry can reply independently of Next Required Action and retains a failed draft',async t=>{
 const {w,set,calls}=setup(t);set(row({kind:'enquiry',entityId:'c',jobId:null,clientId:null,action:{key:'match-client',route:'association',title:'Assign a client',reason:'No client'}}));
 const api=w.json;w.json=async(url,options)=>{if(url==='/api/conversations/c')return {id:'c',subject:'Graduation',contactName:'School',contactAddress:'school@example.com',channel:'Email',messages:[{author:'School',visibility:'External',body:'Pricing? [Event details](https://example.test/event?code=1)',createdAt:'2026-10-30T14:00:00Z'}]};if(url.endsWith('/sending-identities'))return {canReply:true,canAttach:true,identities:[{type:'Workspace',label:'Graduations'}]};if(url.endsWith('/messages')&&options)throw Error('Delivery failed');return api(url,options);};
 const dialog=await w.StudioNextActions.openEnquiry('c',{focusReply:true});
 assert.equal(calls.some(c=>c.url.startsWith('/api/work/next-actions')),false);
 assert.equal(dialog.dataset.dialogSize,'form');
 assert.equal(dialog.querySelector('h2').textContent,'Reply to client');
 assert.ok([...dialog.querySelectorAll('.studio-enquiry-disclosure')].every(section=>!section.open));
 assert.equal(w.document.activeElement,dialog.querySelector('textarea'));
 const link=dialog.querySelector('.studio-enquiry-history a');assert.equal(link.textContent,'Event details');assert.equal(link.getAttribute('href'),'https://example.test/event?code=1');
 const form=dialog.querySelector('.studio-enquiry-reply');form.elements.body.value='Your reply draft';await form.onsubmit({preventDefault(){}});assert.equal(form.elements.body.value,'Your reply draft');assert.match(form.textContent,/Delivery failed/);
 assert.equal(w.document.querySelectorAll('dialog').length,1);
});

test('Front Desk can start WhatsApp from an email enquiry with a manually entered phone',async t=>{
 const {w}=setup(t),posts=[],opened=[];
 const api=w.json,route='/api/messages/whatsapp/compose';
 w.openStudioWhatsAppConversation=async id=>opened.push(id);
 w.json=async(url,options)=>{
  if(url==='/api/conversations/c')return {subject:'Email enquiry',channel:'Email',messages:[]};
  if(url.endsWith('/sending-identities'))return {canReply:true,identities:[]};
  if(url==='/api/messages/whatsapp/available')return {enabled:true};
  if(url===route+'?originConversationId=c')return {senders:[{phoneNumberId:'100',label:'Studio'}]};
  if(url===route){posts.push(JSON.parse(options.body));return {conversationId:'whatsapp'};}
  return api(url,options);
 };
 const enquiry=await w.StudioNextActions.openEnquiry('c');
 enquiry.querySelector('[data-send-whatsapp]').click();
 await settle();
 const form=w.document.querySelector('[data-whatsapp-compose] form');
 form.elements.number.value='+18765550101';
 await form.onsubmit({preventDefault(){}});
 assert.deepEqual(posts,[{originConversationId:'c',number:'+18765550101',phoneNumberId:'100'}]);
 assert.deepEqual(opened,['whatsapp']);
 assert.equal(enquiry.isConnected,false);
});

test('Front Desk WhatsApp replies retain their identifier across a retry and close on success',async t=>{
 const {w}=setup(t),posts=[];
 const api=w.json;
 w.json=async(url,options)=>{
  if(url==='/api/conversations/c')return {id:'c',subject:'WhatsApp enquiry',channel:'WhatsApp',messages:[
   {id:'incoming',author:'Client',body:'Can we book?',externalMessageId:'wamid.fixture'},
   {id:'note',author:'Staff',body:'Internal note',visibility:'Internal'}
  ]};
  if(url.endsWith('/sending-identities'))return {canReply:true,canAttach:true,identities:[{type:'Workspace',label:'Studio'}]};
  if(url.endsWith('/whatsapp'))return {canSend:true,windowCloses:new Date(Date.now()+3600000).toISOString(),templates:[]};
  if(url.endsWith('/messages')){
   posts.push(JSON.parse(options.body));
   if(posts.length===1)throw Error('Studio did not receive confirmation.');
   return {messageId:posts[0].requestId};
  }
  return api(url,options);
 };
 const dialog=await w.StudioNextActions.openEnquiry('c',{focusReply:true});
 const form=dialog.querySelector('form'),send=form.querySelector('[type=submit]');
 assert.equal(send.textContent,'Send');
 assert.equal(form.querySelector('[data-whatsapp-fields]').hidden,true);
 assert.equal(form.elements.files,undefined);
 assert.equal(form.querySelector('button[value=Workspace]'),null);
 form.elements.body.value='Friday works.';
 const submit=()=>form.onsubmit({preventDefault(){}});
 await submit();
 assert.equal(form.elements.body.value,'Friday works.');
 assert.match(form.querySelector('[role=alert]').textContent,/did not receive confirmation/);
 await submit();
 assert.equal(posts.length,2);
 assert.match(posts[0].requestId,/^[a-f0-9-]{36}$/);
 assert.deepEqual(posts[0],{body:'Friday works.',isInternal:false,requestId:posts[0].requestId,
  replyToMessageId:'incoming',whatsAppTemplateParameters:[]});
 assert.deepEqual(posts[1],posts[0]);
 assert.equal(dialog.isConnected,false);
 assert.equal(w.document.querySelector('dialog'),null);
});

test('Front Desk requires an approved template when the WhatsApp service window is closed',async t=>{
 const {w}=setup(t),posts=[];
 const api=w.json;
 w.json=async(url,options)=>{
  if(url==='/api/conversations/c')return {id:'c',subject:'WhatsApp enquiry',channel:'WhatsApp',messages:[]};
  if(url.endsWith('/sending-identities'))return {canReply:true};
  if(url.endsWith('/whatsapp'))return {canSend:true,windowCloses:null,
   templates:[{name:'booking_update',language:'en_US',bodyParameters:1}]};
  if(url.endsWith('/messages')){posts.push(JSON.parse(options.body));return {};}
  return api(url,options);
 };
 let dialog=await w.StudioNextActions.openEnquiry('c',{focusReply:true});
 let form=dialog.querySelector('form'),send=form.querySelector('[type=submit]');
 assert.match(dialog.textContent,/Choose an approved template/);
 assert.equal(send.disabled,true);
 assert.equal(form.elements.body.hidden,true);
 assert.equal(w.document.activeElement,form.elements.template);
 await form.onsubmit({preventDefault(){}});
 assert.equal(posts.length,0);
 form.querySelector('button[value=Internal]').click();
 assert.equal(send.disabled,false);
 form.elements.body.value='Call on Friday';
 await form.onsubmit({preventDefault(){}});
 assert.deepEqual(posts[0],{body:'Call on Friday',isInternal:true});

 dialog=w.document.querySelector('dialog');
 form=dialog.querySelector('form');
 send=form.querySelector('[type=submit]');
 form.elements.template.value='0';
 form.elements.template.dispatchEvent(new w.Event('change'));
 assert.equal(send.disabled,false);
 form.elements.templateParameter.value='Friday';
 await form.onsubmit({preventDefault(){}});
 assert.equal(posts.length,2);
 assert.deepEqual(posts[1],{body:'',isInternal:false,requestId:posts[1].requestId,
  replyToMessageId:null,whatsAppTemplate:'booking_update',whatsAppTemplateLanguage:'en_US',whatsAppTemplateParameters:['Friday']});
 assert.equal(w.document.querySelector('dialog'),null);
});

test('conversation reply permission is independent of a missing workflow action and remains fail closed',async t=>{
 const {w,calls}=setup(t);let canReply=true;
 const api=w.json;
 w.json=async(url,options)=>{
  if(url==='/api/conversations/c')return {id:'c',subject:'Closed enquiry',channel:'Email',isClosed:true,messages:[]};
  if(url.endsWith('/sending-identities'))return {canReply,canAttach:false,identities:[{type:'Workspace',label:'Studio'}]};
  if(url.startsWith('/api/work/next-actions'))throw Error('Workflow unavailable');
  return api(url,options);
 };
 const allowed=await w.StudioNextActions.openEnquiry('c',{focusReply:true});
 assert.ok(allowed.querySelector('textarea'));
 assert.equal(allowed.querySelector('[name=files]'),null);
 allowed.close();
 canReply=false;
 const denied=await w.StudioNextActions.openEnquiry('c',{focusReply:true});
 assert.equal(denied.querySelector('textarea'),null);
 assert.match(denied.textContent,/do not have permission/);
 assert.equal(calls.some(c=>c.url.startsWith('/api/work/next-actions')),false);
});
test('Open Conversation keeps footer actions and opens Association History in the Client association dialog',async t=>{
 const {w,set}=setup(t);
 set(row({kind:'enquiry',entityId:'c',jobId:null,canAttach:true}));
 w.eval(read('inquiry-association.js'));
 const api=w.json;
 w.json=async(url,options)=>{
  if(url==='/api/conversations/c')return {id:'c',subject:'Graduation portraits',contactName:'School',
   contactAddress:'school@example.com',channel:'Email',messages:[
    {author:'School',visibility:'External',body:'Can we book June?',createdAt:'2026-10-30T14:00:00Z'},
    {author:'Lisa',visibility:'Internal',body:'Check photographer availability',createdAt:'2026-10-30T15:00:00Z'}
   ]};
  if(url.endsWith('/sending-identities'))return {canReply:true,canAttach:true,identities:[{type:'Workspace',label:'Graduations'}]};
  if(url.endsWith('/association'))return {clientId:null,clientName:null,reference:'G-100',canEdit:true,canCreateJob:true,
   history:[{action:'Assigned client',actor:'Lisa',at:'2026-10-30T15:00:00Z',previous:'Unassigned',next:'School'}]};
  return api(url,options);
 };
 const dialog=await w.StudioNextActions.openEnquiry('c');
 assert.equal(dialog.querySelector('h2').textContent,'Conversation');
 assert.match(dialog.querySelector('.studio-enquiry-recipient').textContent,/Graduation portraits.*school@example.com/s);
 const thread=dialog.querySelector('.studio-enquiry-thread');
 assert.equal(thread.querySelector('details').open,true);
 assert.match(thread.querySelector('[data-message-type=private]').textContent,/Private note.*Check photographer availability/s);
 assert.ok(thread.querySelector('textarea'));
 assert.equal(dialog.querySelector('[data-enquiry-details]'),null);
 assert.ok(dialog.querySelector('footer [name=files]'));
 const footer=dialog.querySelector('footer');
 assert.equal(footer.querySelector('[data-enquiry-prepare],[data-assign-client],[data-create],[data-job]'),null);
 assert.ok(footer.querySelector('[type=submit]'));
 assert.doesNotMatch(dialog.textContent,/Association history|Assigned client/);
 const addContact=footer.querySelector('[data-contact]');
 assert.equal(addContact.type,'button');
 addContact.click();
 assert.equal(w.document.querySelectorAll('dialog')[1].querySelector('h2').textContent,'Add alternate contact');
 set(row({kind:'enquiry',entityId:'c',jobId:null,action:{key:'association',route:'association',title:'Client association'}}));
 const association=await w.StudioNextActions.activate(row({kind:'enquiry',entityId:'c'}));
 assert.match(association.querySelector('details').textContent,/Association history.*Assigned client.*Lisa.*School/s);
 for(const selector of ['[data-assign-client]','[data-create]','[data-job]'])assert.ok(association.querySelector(selector));
});
test('conversation split Send preserves the selected mode and keeps note attachments internal',async t=>{
 const {w,set}=setup(t);
 set(row({kind:'enquiry',entityId:'c',jobId:null,canAttach:true}));
 const api=w.json,writes=[],uploads=[];
 w.json=async(url,options)=>{
  if(url==='/api/conversations/c')return {subject:'Graduation',channel:'Email',messages:[]};
  if(url.endsWith('/sending-identities'))return {defaultIdentity:'Workspace',canReply:true,canAttach:true,identities:[{type:'Workspace',label:'Graduations'}]};
  if(url.includes('/attachments?')){uploads.push(url);return {};}
  if(url.endsWith('/messages')){
   writes.push(JSON.parse(options.body));
   if(writes.length<3)throw Error('Try again');
   return {};
  }
  return api(url,options);
 };
 const dialog=await w.StudioNextActions.openEnquiry('c');
 const form=dialog.querySelector('form'),send=form.querySelector('button[type=submit]');
 const choose=mode=>form.querySelector('.studio-enquiry-send-choices button[value="'+mode+'"]').click();
 assert.equal(send.textContent,'Send');
 assert.equal(form.querySelector('select[name=identity]'),null);
 assert.equal(form.querySelector('button[value=Self]'),null);
 form.elements.body.value='Client reply';
 choose('Workspace');
 assert.equal(send.textContent,'Send as Workspace');
 assert.equal(writes.length,0);
 await form.onsubmit({preventDefault(){}});
 assert.deepEqual(writes[0],{body:'Client reply',isInternal:false,sendingIdentity:'Workspace'});
 form.elements.body.value='Private staff note';
 Object.defineProperty(form.elements.files,'files',{value:[new w.File(['note'],'note.txt')]});
 choose('Internal');
 await form.onsubmit({preventDefault(){}});
 assert.equal(send.textContent,'Send as Internal Note');
 assert.equal(form.elements.body.value,'Private staff note');
 choose('');
 await form.onsubmit({preventDefault(){}});
 assert.equal(writes.length,2);
 assert.match(form.querySelector('.studio-enquiry-composer [role=alert]').textContent,/different visibility/);
 choose('Internal');
 await form.onsubmit({preventDefault(){}});
 assert.deepEqual(uploads,['/api/conversations/c/attachments?visibility=Internal']);
 assert.deepEqual(writes.slice(1),Array(2).fill({body:'Private staff note',isInternal:true,sendingIdentity:'Workspace'}));
});
test('an enquiry converted by another user opens its linked job without offering another booking',async t=>{
 const {w,actions}=setup(t),api=w.json;w.json=async(url,options)=>url==='/api/conversations/c'?{id:'c',jobId:'linked'}:url.endsWith('/sending-identities')?{identities:[]}:api(url,options);
 const dialog=await w.StudioNextActions.openEnquiry('c');assert.equal(dialog.querySelector('form'),null);dialog.querySelector('[data-linked-job]').click();assert.equal(actions[0][1].jobId,'linked');
});
test('Front Desk shows the selected appointment’s next action, responsibility and due date',async t=>{
 const setupFrontDesk=require('./frontdesk-reception-fixture.cjs'),{w,fixture,render}=setupFrontDesk(t);
 w.eval(read('studio-next-actions.js'));const actions=[row({entityId:'expected',jobId:'expected',assignedTo:'lisa'}),row({entityId:'arrived',jobId:'arrived',assignedTo:'paul',dueAtUtc:'2020-01-01T00:00:00Z'})];
 fixture.custom=async url=>url==='/api/work/next-actions'?actions:undefined;
 await render();
 const type=w.document.querySelector('[data-fd-type]');type.value='all';type.dispatchEvent(new w.Event('change'));
 assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,5);
 w.document.querySelector('[data-fd-row-open="booking-arrived"]').click();
 const sidebar=w.document.querySelector('.fd-selected-request');
 assert.match(sidebar.textContent,/paul/);
 assert.match(sidebar.textContent,/Overdue/);
 assert.ok(sidebar.querySelector('[data-fd-reception-action]'));
});
test('Needs Attention replaces duplicate status summaries with the actual next action',async t=>{
 const {w}=setup(t),current=row({action:{key:'review',title:'Review source photographs',reason:'Awaiting review'}});const api=w.json;
 w.json=async(url,options)=>url==='/api/today/jobs'?[{id:'j',title:'Family portraits',status:'Awaiting Production Review'}]:url.includes('/activities')?[]:url==='/api/production/workload'||url==='/api/messages/attention'?{}:url==='/api/work/next-actions'?[current]:url.startsWith('/api/work/next-actions?')?[current]:[];
 w.eval(read('studio-attention.js'));const result=await w.StudioAttention.load();assert.equal(result.items.length,1);assert.equal(result.items[0].id,'next:job:j');assert.equal(result.items[0].nextAction.action.key,'review');assert.match(result.items[0].context,/No due date/);
});
test('Job Details shows the same server-projected action used by Front Desk',async t=>{
 const {environment}=require('./job-detail-fixture.cjs'),{w}=environment(t);
 w.eval(read('job-workflow-display.js'));w.eval(read('studio-next-actions.js'));const api=w.json;
 w.json=(url,options)=>url.startsWith('/api/work/next-actions')?Promise.resolve([row({entityId:'job',jobId:'job',assignedTo:'Paul',action:{key:'classify-media',title:'Classify uploaded photographs',reason:'23 photographs need subjects.',route:'media'}})]):api(url,options);
 await w.openWorkspaceJob('job');await new Promise(r=>setTimeout(r,70));
 const next=w.document.querySelector('.job-detail-heading .studio-next-action');assert.ok(next);assert.match(next.textContent,/Classify uploaded photographs.*23 photographs/s);assert.equal(w.document.querySelector('.jd-job-identity .jd-action-due [data-job-responsible]').textContent,'Paul');assert.equal(w.document.querySelector('[data-job-action-due]').textContent,'No due date');
 assert.equal(w.document.querySelectorAll('.job-detail-heading .studio-next-action').length,1);
});

