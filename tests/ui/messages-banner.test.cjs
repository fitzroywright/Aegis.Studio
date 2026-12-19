const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{JSDOM}=require('jsdom');
const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
async function environment(t,config={}){
 const dom=new JSDOM('<body data-studio-view="messages"><div id="conversationView"></div><div id="genericView"></div><span id="studioFooterRate"></span></body>',{url:'https://studio.test',runScripts:'outside-only',pretendToBeVisual:true});t.after(()=>dom.window.close());const w=dom.window,calls=[];
 const thread={id:config.legacy?'conversation':'thread',kind:config.legacy?'Conversation':'Thread',scopeType:'Direct',title:'Portrait booking'},message={id:'message',senderUserName:'Client',subject:'Portrait booking',body:'Please confirm the session time.',createdAtUtc:'2026-10-16T12:00:00Z'};
 Object.assign(w,{conversationView:w.document.getElementById('conversationView'),genericView:w.document.getElementById('genericView'),StudioSubjectPicker:{jobOptions:()=>''},CSS:{escape:s=>s},setTimeout:()=>1,setInterval:()=>1,fetch:async(url,options)=>{calls.push({url,options});return {ok:false,status:503};},json:async (url,options)=>{
  calls.push({url,options});
  if(url==='/api/messages/attention'){if(config.attentionError)throw new Error('DatabaseHost=private');return config.attention||{items:[],hasMore:false};}
  if(url==='/api/conversations/conversation')return {subject:'Portrait booking',channel:'Email',workspaceId:'workspace',contactName:'Client',contactAddress:'client@example.invalid',messages:[]};
  if(url.endsWith('/sending-identities'))return {defaultIdentity:'Workspace',identities:config.identities||[]};
  if(url==='/api/messages/inbox/workspaces')return config.workspaces||[];
  if(url.startsWith('/api/messages/inbox'))return {items:[{thread,message}],total:1};
  if(url==='/api/messages/threads')return [thread];if(url==='/api/messages/threads/thread')return [message];
  if(url==='/api/messages/identity')return {displayName:'Studio'};return [];
 }});w.HTMLElement.prototype.scrollIntoView=function(){};
 for(const f of ['studio-dialog.js','studio-email-body.js','studio-message-card.js','studio-page.js','messages.js'])w.eval(fs.readFileSync(path.join(root,f),'utf8'));
 await w.showStudioMessages();return {w,calls};
}
test('Unified Inbox puts search and filters above both panes and conversation controls in the reader',async t=>{
 const {w}=await environment(t),d=w.document,content=d.querySelector('.st-content'),banner=content.querySelector(':scope > .studio-inbox-toolbar'),inbox=content.querySelector(':scope > .st-inbox');
 const filters=content.querySelector(':scope > .studio-inbox-filters');
 assert.equal(banner.nextElementSibling,filters);assert.equal(filters.nextElementSibling,inbox);assert.equal(d.querySelector('.st-board > .st-toolbar'),null);
 assert.equal(d.querySelector('.smc-card'),null);assert.equal(d.querySelector('.st-right'),null);assert.ok(d.querySelector('#studioMessageContext').closest('details'));assert.ok(d.querySelector('#studioMessageAttention'));
 for(const id of ['studioInboxJobSelect','studioInboxSearch','studioInboxReadFilter','studioInboxRefresh'])assert.ok(filters.querySelector('#'+id),id);
 const tools=banner.querySelector('details');
 assert.ok(tools.querySelector('#studioAddressBook'));assert.ok(tools.querySelector('#studioEmailReview'));assert.equal(tools.open,false);
 assert.equal(d.getElementById('newDirectMessage').textContent,'New Message');
 assert.ok(inbox.querySelector(':scope > .studio-inbox-center'));assert.ok(inbox.querySelector(':scope > #messageConversationPane'));
 assert.ok(inbox.querySelector('#messageConversationPane #studioInboxShowCollapsed'));assert.ok(inbox.querySelector('#messageConversationPane #studioMessageContext'));
 // Default shared pages retain their title without a duplicate message card.
 const template=d.createElement('template');template.innerHTML=w.StudioPage.html({title:'Another page'});assert.ok(template.content.querySelector('.st-toolbar h1'));assert.equal(template.content.querySelector('.smc-card'),null);
});
test('Segmented inbox read filter sends unreadOnly only when Unread is selected',async t=>{
 const {w,calls}=await environment(t),filter=w.document.getElementById('studioInboxReadFilter');
 const latestInbox=()=>calls.filter(c=>c.url.startsWith('/api/messages/inbox?')).at(-1).url;
 filter.querySelector('[value="unread"]').click();
 assert.match(latestInbox(),/[?&]unreadOnly=true/);
 filter.querySelector('[value="all"]').click();
 assert.doesNotMatch(latestInbox(),/unreadOnly/);
});
test('Selecting a message still renders history, reply controls and conversation context',async t=>{
 const {w,calls}=await environment(t),d=w.document;await d.querySelector('[data-inbox-message]').onclick();
 assert.match(d.getElementById('studioMessageHistory').textContent,/Please confirm the session time/);
 assert.ok(d.getElementById('studioMessageComposer'));assert.ok(d.getElementById('studioMessageBody'));assert.match(d.getElementById('studioMessageContext').textContent,/Portrait booking/);
 assert.ok(calls.some(c=>c.url==='/api/messages/threads/thread/read'));assert.equal(d.querySelector('.smc-card'),null);
});

test('Legacy reply split button selects permitted sender without sending until submitted',async t=>{
 const {w,calls}=await environment(t,{legacy:true,identities:[{type:'Workspace',label:'Workspace — studio@example.invalid',isDefault:true},{type:'Self',label:'Myself — photographer@example.invalid'}]}),d=w.document;
 await d.querySelector('[data-inbox-message]').onclick();
 const form=d.getElementById('legacyMessageComposer'),mode=form.elements.replyMode,button=form.querySelector('[type=submit]');
 assert.equal(d.getElementById('openConversationWorkspace'),null);
 assert.equal(mode.value,'Workspace');assert.equal(button.textContent,'Send as Workspace');assert.equal(form.querySelector('input[name="internal"]'),null);
 assert.deepEqual([...mode.options].map(o=>o.value),['Workspace','Self','Internal']);assert.equal(mode.parentElement,button.parentElement);
 mode.value='Self';mode.dispatchEvent(new w.Event('change'));assert.equal(button.textContent,'Send as Myself');
 const submissions=()=>calls.filter(c=>c.url==='/api/conversations/conversation/messages'&&c.options?.method==='POST');
 assert.equal(submissions().length,0);form.elements.body.value='Test reply';await form.onsubmit({preventDefault(){},target:form});
 const payload=JSON.parse(submissions()[0].options.body);assert.equal(payload.sendingIdentity,'Self');assert.equal(payload.isInternal,false);
});
test('Internal note is a split-button choice and absence of Self permission never offers it',async t=>{
 const {w,calls}=await environment(t,{legacy:true,identities:[{type:'Workspace',label:'Workspace',isDefault:true}]}),d=w.document;await d.querySelector('[data-inbox-message]').onclick();
 const form=d.getElementById('legacyMessageComposer'),mode=form.elements.replyMode;
 assert.equal([...mode.options].some(o=>o.value==='Self'),false);mode.value='Internal';mode.dispatchEvent(new w.Event('change'));
 assert.equal(form.querySelector('[type=submit]').textContent,'Add internal note');form.elements.body.value='Internal test note';await form.onsubmit({preventDefault(){},target:form});
 const post=calls.find(c=>c.url==='/api/conversations/conversation/messages'&&c.options?.method==='POST');assert.equal(JSON.parse(post.options.body).isInternal,true);
});
test('Unconfigured sender options still provide a usable Reply and Internal note menu',async t=>{
 const {w}=await environment(t,{legacy:true}),d=w.document;await d.querySelector('[data-inbox-message]').onclick();
 const mode=d.getElementById('legacyMessageComposer').elements.replyMode;assert.deepEqual([...mode.options].map(o=>o.textContent),['Reply','Internal note']);assert.equal(mode.value,'Workspace');
});

test('Attention lists plain-language issues and opens the correct conversation without retrying',async t=>{
 const item={conversationId:'conversation',kind:'Conversation',title:'Portrait booking',recipient:'client@example.invalid',summary:'Your reply was not delivered.',nextStep:'Open the conversation to check the recipient.',requiresSupport:false};
 const {w,calls}=await environment(t,{attention:{items:[item],hasMore:false}}),d=w.document,panel=d.getElementById('studioMessageAttention');
 assert.match(panel.textContent,/Replies you sent/);assert.match(panel.textContent,/Your reply was not delivered/);assert.match(panel.textContent,/client@example.invalid/);
 await panel.querySelector('[data-message-attention]').onclick();assert.match(d.getElementById('studioMessageContext').textContent,/Portrait booking/);
 assert.equal(calls.some(c=>c.url.includes('/retry')),false);assert.ok(d.getElementById('legacyMessageComposer'));
});
test('Attention distinguishes empty results from a failed check and does not expose raw errors',async t=>{
 const empty=await environment(t);assert.match(empty.w.document.getElementById('studioMessageAttention').textContent,/No replies you sent need attention/);
 const failed=await environment(t,{attentionError:true}),panel=failed.w.document.getElementById('studioMessageAttention');
 assert.match(panel.textContent,/could not check/);assert.doesNotMatch(panel.textContent,/No replies|DatabaseHost|private/);assert.ok(panel.querySelector('button'));
});
test('Support holds explain the next step and attention clears when delivery recovers',async t=>{
 const config={attention:{items:[{conversationId:'thread',kind:'Thread',title:'Portrait booking',summary:'Delivery could not be confirmed.',nextStep:'Ask support to confirm delivery before sending again.',requiresSupport:true}],hasMore:true}};
 const {w,calls}=await environment(t,config),d=w.document,panel=d.getElementById('studioMessageAttention');
 assert.match(panel.textContent,/support needed/);assert.match(panel.textContent,/before sending again/);assert.match(panel.textContent,/50 most recent/);
 await panel.querySelector('[data-message-attention]').onclick();assert.ok(d.getElementById('studioMessageComposer'));assert.equal(calls.some(c=>c.url.includes('/retry')),false);
 config.attention={items:[],hasMore:false};await panel.querySelector('[data-attention-refresh]').onclick();assert.match(panel.textContent,/No replies you sent need attention/);
});


test('View All resets stale filters and shows personal messages across jobs',async t=>{
 const {w,calls}=await environment(t);
 w.studioNavigate=async view=>{assert.equal(view,'messages');await w.showStudioMessages();};
 w.document.querySelector('#studioInboxReadFilter [value="unread"]').click();
 await w.openStudioMyMessages();
 const selector=w.document.querySelector('#studioInboxMailbox');
 assert.deepEqual(Array.from(selector.options,o=>o.value),['all','mine','workspace','unassigned']);
 assert.equal(selector.value,'mine');
 const latest=()=>calls.filter(c=>c.url.startsWith('/api/messages/inbox?')&&c.url.includes('limit=100')).at(-1).url;
 assert.match(latest(),/mailbox=mine/);
 assert.doesNotMatch(latest(),/unreadOnly|jobId/);
 for(const key of ['workspace','unassigned']){
  selector.value=key;selector.dispatchEvent(new w.Event('change'));
  assert.ok(latest().includes('mailbox='+key));
 }
});

test('individual workspace filters preserve the four categories and unread selection',async t=>{
 const {w,calls}=await environment(t,{workspaces:[{id:'a',name:'Events & Portraits',unread:3},{id:'b',name:'Schools',unread:0}]});
 const selector=w.document.querySelector('#studioInboxMailbox');
 assert.deepEqual(Array.from(selector.options,o=>o.value),['all','mine','workspace','unassigned','workspace:a','workspace:b']);
 assert.deepEqual(Array.from(selector.querySelectorAll('optgroup option'),o=>o.textContent),['Events & Portraits (3)','Schools (0)']);
 w.document.querySelector('#studioInboxReadFilter [value="unread"]').click();
 for(const key of ['workspace:b','workspace:a','workspace']){
  selector.value=key;
  selector.dispatchEvent(new w.Event('change'));
  const request=calls.filter(c=>c.url.includes('/inbox?')&&c.url.includes('limit=100')).at(-1);
  const params=new URL(request.url,'https://studio.test').searchParams;
  assert.equal(params.get('mailbox'),key);
  assert.equal(params.get('unreadOnly'),'true');
  assert.equal(params.get('offset'),'0');
 }
});
