const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');

const repo = resolve(__dirname, '../..');
const root = join(repo, 'Aegis.Studio.Web/wwwroot');
const chrome = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(path => path && existsSync(path));
const scripts = [
    'studio-dialog.js', 'studio-status-order.js', 'subject-picker.js', 'studio-email-body.js',
    'studio-message-card.js', 'studio-page.js', 'studio-whatsapp-reply.js', 'studio-conversation.js',
    'commercial-finance.js', 'client-galleries.js', 'messages.js', 'frontdesk.js'
];

function demo(view, theme, bookingSelected) {
    const doc = document, w = window;
    doc.body.dataset.studioView = view;
    doc.body.dataset.theme = theme;
    const title = doc.querySelector('#studioTodayBrandTitle');
    title.querySelector('strong').textContent = view === 'messages' ? 'Messages' : 'Front Desk';
    title.querySelector('small').textContent = view === 'messages' ? 'Read and reply to conversations' : 'Bookings and enquiries';
    doc.getElementById('signedInUser').textContent = 'Tanya Morris';
    const date = minute => new Date(Date.UTC(2026, 11, 20, 15, minute)).toISOString();
    const people = [{userName:'tanya',displayName:'Tanya Morris'}];
    const enquiry = {id:'email', workspaceId:'portraits', contactName:'Nadine Clarke', contactAddress:'nadine@example.test',
        subject:'Family portrait session', channel:'Email', createdAtUtc:date(0), canDismiss:true};
    const note = {id:'note', author:'Tanya Morris', authorUserName:'tanya',
        body:'Ask the photographer about the courtyard.', visibility:'Internal', createdAt:date(4)};
    const original = 'Hello! Could we book family portraits on Saturday?';
    const longEmail = 'Thanks for confirming. We have seven adults and two children.\n\n' +
        'We would love one group photograph and a few portraits of the children. '.repeat(12) +
        '\n\nOn Sunday, Studio wrote:\n> The 10 a.m. slot is available.';
    const email = {...enquiry, messages:[
        {id:'received', author:'Nadine Clarke', externalMessageId:'email-1', visibility:'External', createdAt:date(0),
            body:original, recipientAddresses:['portraits@example.test'], originalHeaders:{From:'Nadine Clarke <nadine@example.test>'}},
        {id:'sent', author:'Tanya Morris', authorUserName:'tanya', visibility:'External', createdAt:date(2),
            body:'Yes, 10 a.m. is available.'},
        note,
        {id:'system', author:'Studio', visibility:'External', isSystemMessage:true, createdAt:date(5), body:'Enquiry assigned to Portraits.'},
        {id:'detailed', author:'Nadine Clarke', externalMessageId:'email-2', visibility:'External', createdAt:date(6), body:longEmail}
    ]};
    const whatsapp = {id:'wa',jobId:'job',subject:'WhatsApp · Nadine Clarke',channel:'WhatsApp',
        contactName:'Nadine Clarke',contactAddress:'+18765550114',messages:[
        {id:'wa-photo',author:'Nadine Clarke',externalMessageId:'wamid.photo',visibility:'External',createdAt:date(7),body:'Here is the reference portrait.'},
        {id:'wa-audio',author:'Nadine Clarke',externalMessageId:'wamid.voice',visibility:'External',createdAt:date(8),body:'Voice note'},
        {id:'wa-sent',author:'Tanya Morris',authorUserName:'tanya',visibility:'External',createdAt:date(9),body:'Thank you! See you Saturday.'}
    ]};
    const waFiles = [
        {id:'photo',fileName:'Portrait reference.jpg',contentType:'image/jpeg'},
        {id:'voice',fileName:'Voice note.mp3',contentType:'audio/mpeg'},
        {id:'original',fileName:'Original voice note.ogg',contentType:'audio/ogg'}
    ];
    const waState = {canSend:true,canAttach:true,windowCloses:'2026-12-21T15:35:00Z',templates:[],messages:[
        {messageId:'wa-photo',attachmentId:'photo'}, {messageId:'wa-audio',attachmentId:'voice',originalAttachmentId:'original'},
        {messageId:'wa-sent',replyTo:'wamid.photo',status:'Read',providerMessageId:'wamid.reply'}
    ]};
    const job = {id:'job',conversationId:'email',workspaceId:'portraits',title:'Family portrait session',
        clientName:'Nadine Clarke',status:'Scheduled',eventDate:'2026-12-26'};
    const booking = {id:'booking',jobId:'job',status:'Confirmed',createdAtUtc:date(0),recordedDeposit:2500,
        request:{title:job.title,workspaceId:'portraits',clientName:job.clientName,eventDate:job.eventDate,
            clientEmail:'nadine@example.test',conversationId:'email',location:'Main studio',notes:'Please arrive 15 minutes early.'}};
    const thread = {id:'thread',scopeType:'Job',scopeId:'job',title:job.title,kind:'Thread'};
    const threadMessages = [
        {id:'thread-in',senderUserName:'nadine@example.test',senderDisplayName:'Nadine Clarke',internetMessageId:'legacy-in',
            createdAtUtc:date(1),body:'Could we include my grandparents in the session?',subject:'Family portrait session'},
        {id:'thread-out',senderUserName:'tanya',createdAtUtc:date(3),body:'I’ve attached the session details.'},
        {id:'thread-note',senderUserName:'tanya',createdAtUtc:date(4),body:'Check courtyard availability.'},
        {id:'thread-event',senderUserName:'Studio',createdAtUtc:date(5),body:'Booking confirmation queued.',isSystemMessage:true}
    ];
    const deliveries = [{messageId:'thread-out',transport:'Email',status:'Failed',recipient:'nadine@example.test',
        detail:'Mailbox temporarily unavailable',deliveryId:'demo-delivery'}];
    const entries = [threadMessages[0],threadMessages[1]].map(message => ({thread,message,isUnread:message.id==='thread-in'}));
    Object.assign(w, {
        genericView:doc.getElementById('genericView'),conversationView:doc.getElementById('conversationView'),
        esc:value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),
        money:value=>'J$'+Number(value).toLocaleString('en-JM'), studioFirstName:value=>value?.displayName||String(value||''),
        studioRememberPeople:()=>{}, formatBytes:value=>Math.round(value/1024)+' KB',
        StudioNextActions:{load:async()=>{},peek:()=>({canManage:true}),due:()=>null,mount:()=>{},openEnquiry:async()=>{}}
    });
    w.fetch=async()=>({ok:false,status:403});
    w.json=async url=>{
        if(url==='/api/auth/me')return {user:{isAdministrator:true}};
        if(url==='/api/security/global-role-me')return {frontDesk:true};
        if(url==='/api/frontdesk/intake-options')return {sources:['Email','WhatsApp','Website'],timeZone:'America/Jamaica'};
        if(url==='/api/frontdesk/enquiries')return [enquiry,{...enquiry,id:'other',contactName:'Jamal Campbell',
            subject:'Graduation photos',createdAtUtc:date(10)}];
        if(url==='/api/frontdesk/workspaces')return [{id:'portraits',name:'Portraits'}];
        if(url==='/api/frontdesk/booking-requests')return bookingSelected?[booking]:[];
        if(url==='/api/jobs')return [job];
        if(url==='/api/jobs/job')return job;
        if(url==='/api/jobs/job/conversation-links')return ['email','wa'];
        if(url==='/api/jobs/job/operations/audit')return [{id:'check-in',action:'FrontDeskCheckIn',userName:'Tanya Morris',createdAtUtc:date(10)}];
        if(url.endsWith('/access'))return {permissions:{replyRequester:true,viewConversation:true}};
        if(url.endsWith('/connected-workflow'))return {data:{owner:'Tanya Morris'}};
        if(url==='/api/conversations/email')return email;
        if(url==='/api/conversations/wa')return whatsapp;
        if(url==='/api/conversations/wa/attachments')return waFiles;
        if(url.endsWith('/whatsapp')&&url.includes('/conversations/'))return waState;
        if(url==='/api/conversations/email/attachments')return [{id:'brief',fileName:'Session brief.pdf',size:32768}];
        if(url.endsWith('/sending-identities'))return {canReply:true,identities:[{type:'Workspace',label:'Portraits',isDefault:true}]};
        if(url==='/api/messages/users')return people;
        if(url==='/api/messages/identity')return {...people[0],emailAddress:'portraits@example.test'};
        if(url==='/api/messages/whatsapp/available')return {enabled:true};
        if(url.startsWith('/api/messages/inbox'))return {total:entries.length,items:entries};
        if(url==='/api/messages/threads')return [thread];
        if(url==='/api/messages/attention')return {items:[]};
        if(url==='/api/messages/threads/thread')return threadMessages;
        if(url.endsWith('/thread/deliveries'))return deliveries;
        if(url.endsWith('/thread/attachments'))return [{id:'brief',messageId:'thread-out',fileName:'Session brief.pdf',size:32768}];
        return [];
    };
}

test('Front Desk and Unified Inbox use the same staggered conversation in Chrome', {
    skip:!chrome && 'Set CHROME_BIN to run the conversation browser checks.', timeout:90000
}, async t => {
    const profile = await mkdtemp(join(tmpdir(),'studio-conversation-browser-'));
    const artifacts = process.env.STUDIO_CONVERSATION_SCREENSHOTS;
    const base = process.env.STUDIO_CONVERSATION_BASE;
    const media = process.env.STUDIO_CONVERSATION_VOICE;
    if (artifacts) {
        assert.ok(/^[\da-f]{7,40}$/i.test(base || ''), 'Set STUDIO_CONVERSATION_BASE to the baseline commit.');
        await mkdir(artifacts,{recursive:true});
    }
    const baselineFiles = new Map();
    const file = async (name, before) => {
        if (!before || name.startsWith('assets/') || name.startsWith('fonts/')) return readFile(join(root,name));
        if (!baselineFiles.has(name)) baselineFiles.set(name,execFileSync('git',[
            'show',base+':Aegis.Studio.Web/wwwroot/'+name
        ],{cwd:repo,stdio:['ignore','pipe','ignore']}));
        return baselineFiles.get(name);
    };
    const server = createServer(async (request,response) => {
        try {
            const url = new URL(request.url,'http://fixture');
            const before = url.pathname.startsWith('/baseline/');
            const name = url.pathname.replace(/^\/(?:baseline\/)?/,'');
            const mime = name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css'
                : name.endsWith('.svg') ? 'image/svg+xml' : name.endsWith('.woff2') ? 'font/woff2' : name.endsWith('.jpg') ? 'image/jpeg' : 'image/png';
            if (name === 'api/attachments/photo')
                return response.writeHead(200,{'Content-Type':'image/jpeg'}).end(await readFile(join(repo,'Aegis.Studio.Web.Tests/Fixtures/portrait.jpg')));
            if (media && name === 'api/attachments/voice')
                return response.writeHead(200,{'Content-Type':'audio/mpeg'}).end(await readFile(media));
            if (name) {
                if (!resolve(root,name).startsWith(root+'/')) return response.writeHead(404).end();
                return response.writeHead(200,{'Content-Type':mime}).end(await file(name,before));
            }
            const view = url.searchParams.get('view') === 'messages' ? 'messages' : 'frontdesk';
            const booking = url.searchParams.get('booking') === 'true';
            const theme = url.searchParams.get('theme') === 'fluent-dark' ? 'fluent-dark' : 'office-light';
            const prefix = before ? '/baseline/' : '/';
            const index = (await file('index.html',before)).toString().replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'')
                .replace(/href="\//g,'href="'+prefix);
            const boot = '<script>('+demo.toString()+')('+JSON.stringify(view)+','+JSON.stringify(theme)+','+JSON.stringify(booking)+')</script>'
                + scripts.filter(name=>!before||name!=='studio-conversation.js').map(name=>'<script src="'+prefix+name+'"></script>').join('')
                + `<script>(async()=>{try{
                    if(${view==='messages'}){
                        await showStudioMessages();
                        await document.querySelector('[data-inbox-message="thread-in"]').onclick();
                    }else{
                        await showFrontDesk();
                        document.querySelector('[data-fd-type]').value=${JSON.stringify(booking?'all':'enquiries')};
                        document.querySelector('[data-fd-type]').dispatchEvent(new Event('change'));
                        document.querySelector('[data-fd-row-open="${booking?'booking':'email'}"]').click();
                    }
                    document.body.dataset.demoReady='true';
                }catch(error){document.body.dataset.demoError=error.message;}})()</script>`;
            response.writeHead(200,{'Content-Type':'text/html'}).end(index.replace('</body>',()=>boot+'</body>'));
        } catch { response.end(); }
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const child = spawn(chrome,['--headless','--disable-gpu','--autoplay-policy=no-user-gesture-required','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
    const childExit = new Promise(resolve=>child.once('close',resolve));
    t.after(async()=>{child.kill();await childExit;await new Promise(resolve=>server.close(resolve));await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
    let port;
    const startupDeadline=Date.now()+15000;
    while (!port && Date.now()<startupDeadline && child.exitCode===null) {
        try { port=(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]; } catch { await delay(50); }
    }
    assert.ok(port,'Chrome started');
    const pages = await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
    const socket = new WebSocket(pages.find(page=>page.type==='page').webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
    t.after(()=>socket.close());
    let id=0;
    const pending=new Map();
    socket.addEventListener('message',event=>{
        const message=JSON.parse(event.data);
        if (pending.has(message.id)) { pending.get(message.id)(message);pending.delete(message.id); }
    });
    const call=(method,params={})=>new Promise((resolve,reject)=>{
        const next=++id;pending.set(next,result=>result.error?reject(Error(result.error.message)):resolve(result.result));
        socket.send(JSON.stringify({id:next,method,params}));
    });
    async function evaluate(expression) {
        const result=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
        if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);
        return result.result.value;
    }
    async function open(view,{before=false,width=1500,height=1080,theme='office-light',booking=false}={}) {
        await call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
        await call('Page.navigate',{url:`http://127.0.0.1:${server.address().port}/${before?'baseline/':''}?view=${view}&theme=${theme}&booking=${booking}`});
        for(let attempt=0;attempt<100;attempt++) {
            const ready=await evaluate(`(()=>{if(document.body?.dataset.demoError)throw Error(document.body.dataset.demoError);
                const history=document.querySelector('${view==='messages'?'.studio-message-history':'.fd-message-body'}');
                return document.body?.dataset.demoReady==='true' && history && !history.textContent.includes('Loading conversation');})()`);
            if(ready) {
                await evaluate('document.fonts.ready.then(()=>true)');
                return;
            }
            await delay(40);
        }
        assert.fail('Conversation view did not become ready: '+await evaluate('document.body.innerText.slice(-900)'));
    }
    async function screenshot(name, fromMessage) {
        if(!artifacts)return;
        await evaluate(`(()=>{
            const history=document.querySelector('.studio-message-history,.fd-message-body');
            const first=history.querySelector('[data-message-id="'+${JSON.stringify(fromMessage || '')}+'"]');
            history.scrollTop=first ? history.scrollTop+first.getBoundingClientRect().top-history.getBoundingClientRect().top-8 : 0;
            if(first && history.closest('#genericView')) history.scrollIntoView({block:'center'});
        })()`);
        const {data}=await call('Page.captureScreenshot',{format:'png',fromSurface:true});
        await writeFile(join(artifacts,name+'.png'),Buffer.from(data,'base64'));
    }
    async function geometry() {
        return evaluate(`(()=>{
            const layout=document.querySelector('.fd-message-body,.studio-message-history');
            const messages=[...layout.querySelectorAll('.studio-chat-message')];
            const content=layout.getBoundingClientRect(),style=getComputedStyle(layout);
            const left=content.left+parseFloat(style.paddingLeft),right=left+layout.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);
            const side=type=>messages.find(row=>row.dataset.messageType===type);
            return {left,right,width:layout.clientWidth,
                rows:messages.map(row=>[row.dataset.messageId,row.dataset.messageType]),
                incoming:side('incoming').getBoundingClientRect().toJSON(),outgoing:side('outgoing').getBoundingClientRect().toJSON(),
                center:side('system').getBoundingClientRect().toJSON(),
                tints:['incoming','outgoing','private'].map(type=>getComputedStyle(side(type)).backgroundColor),
                overflow:layout.scrollWidth-layout.clientWidth};
        })()`);
    }
    for(const view of ['frontdesk','messages']) {
        if(artifacts){await open(view,{before:true});await screenshot(view+'-before');}
        for(const variant of [{width:1500},{width:650,height:1100,theme:'fluent-dark'}]){
            await open(view,variant);
            const m=await geometry();
            assert.ok(Math.abs(m.incoming.left-m.left)<3,JSON.stringify(m));
            assert.ok(Math.abs(m.outgoing.right-m.right)<3,JSON.stringify(m));
            assert.ok(Math.abs((m.center.left+m.center.right)-(m.left+m.right))<5,JSON.stringify(m));
            assert.ok(m.incoming.width<m.width*.87&&m.outgoing.width<m.width*.87&&m.overflow<=1,JSON.stringify(m));
            assert.equal(new Set(m.tints).size,3);
            const selectors = view==='frontdesk'
                ? "!!document.querySelector('[data-fd-inline-note]')&&!!document.querySelector('[data-fd-conversation]')"
                : "!!document.querySelector('#studioMessageComposer textarea')&&!!document.querySelector('[data-retry-delivery]')";
            assert.equal(await evaluate(selectors),true);
            await screenshot(view+(variant.theme?'-after-dark-narrow':'-after'));
            if(view==='messages'&&!variant.theme)await screenshot('messages-notes-and-events','note');
        }
    }
    await open('frontdesk',{booking:true});
    const info=await evaluate(`(()=>{
        const layout=document.querySelector('[data-fd-conversation-history]');
        const details=layout.querySelector('.studio-email-signature');
        details.querySelector('summary').click();
        return {photo:!!layout.querySelector('[data-message-id="wa-photo"] img'),
            voice:!!layout.querySelector('[data-message-id="wa-audio"] audio[controls]'),
            reply:layout.querySelector('[data-message-id="wa-sent"] blockquote')?.textContent,
            status:layout.querySelector('[data-whatsapp-delivery="wa-sent"]')?.textContent,
            expanded:details.open, ids:[...layout.querySelectorAll('[data-message-id]')].map(item=>item.dataset.messageId)};
    })()`);
    assert.equal(info.photo,true);
    assert.equal(info.voice,true);
    assert.equal(info.reply,'Here is the reference portrait.');
    assert.equal(info.status,'Read');
    assert.equal(info.expanded,true);
    assert.ok(info.ids.indexOf('detailed')<info.ids.indexOf('wa-photo'));
    assert.equal(info.ids.at(-1),'check-in');
    if(media) assert.equal(await evaluate("(async()=>{const audio=document.querySelector('.fd-message-body audio');await audio.play();return audio.duration>0;})()"),true);
    await screenshot('frontdesk-booking-mixed-history','wa-photo');
});
