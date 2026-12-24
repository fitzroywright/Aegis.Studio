(() => {
    const signalRRecordSeparator = '\u001e';
    let selectedThread = null;
    let refreshTimer = null;
    let lastUnreadTotal = 0;
    let unreadRevision = 0;
    let knownThreadUnread = new Map();
    let mentionUsers = [];
    let toastTimer = null;
    let realtimeSocket = null;
    let realtimeReconnectTimer = null;
    let realtimeInvocationId = 0;
    let realtimeHandshakeComplete = false;
    let joinedRealtimeThread = null;
    let recentMentionThread = null;
    let recentMentionAt = 0;

    function installNavigation() {
        // Messages are contextual to Workspace/Job. Do not create a duplicate top-level destination.
        // showMessages remains available to contextual actions and direct links.
    }

    let inboxRows = [];
    let pickerJobs = [];
    let inboxThreads = [];
    let inboxFilter = '';
    let inboxChannel = '';
    let inboxUnreadOnly = false;
    let mailbox = 'all';
    const mailboxes = {all:'All Messages',mine:'My Messages',workspace:'Workspace Messages',unassigned:'Unassigned Messages'};
    let inboxQuery = '';
    let inboxSelection = null;
    let inboxOffset = 0;
    let inboxTotal = 0;
    let inboxSearchTimer = null;
    let addressEntries = [];
    let selectedRecipients = [];
    let sendRequestId = null;
    let selectedSubject = 'Studio message';
    let attentionRevision = 0;
    let attentionItems = [];
    let inboxLastLoad = 0;
    let inboxRevision = 0;
    let threadRevision = 0;
    const modeLabel = value => ({InternalOnly:'Studio only',ExternalOnly:'Email only',Combined:'Studio + email'})[value]||value;
    const deliveryLabel = value => ({ProviderAccepted:'Accepted by provider',Attention:'Needs attention',Pending:'Queued',Retry:'Retry scheduled',Sending:'Sending',Delivered:'Delivered',Excluded:'Router copy excluded'})[value]||value;
    const subtypeLabel = value => ({DeliveryFailure:'Delivery failure',AutomaticReply:'Automatic reply',Verification:'Verification',SecurityAlert:'Security alert',Notification:'System notification'})[value]||value;
    const whatsappIcon = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M21 11.5a9 9 0 0 1-13.6 7.7L3 20l1-4.3A9 9 0 1 1 21 11.5Z"/><path d="M9 7c-2 1 .5 5.5 3 7s4 1 4-1l-2.4-1-1 1c-1.4-.6-2.4-1.5-3-3l.9-.9L9 7Z"/></svg>';
    const systemTag = '<small class="studio-system-message-tag">System Message</small>';
    function inboxDate(value) {
        if (!value) return '—';
        const date = new Date(value);
        return date.toDateString() === new Date().toDateString()
            ? date.toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})
            : date.toLocaleDateString([], {month:'short',day:'numeric',year:'numeric'});
    }
    const inboxSubject = message => String(message.subject || message.title || String(message.body || '').split('\n')[0] || '(No subject)').slice(0,110);
    const inboxJob = thread => thread.scopeType === 'Job' ? (thread.title || thread.scopeId || 'Job') : '—';
    const inboxRecipient = (message,thread) => (message.recipientAddresses?.length ? message.recipientAddresses.join(', ') : '') || message.recipientUserName || message.recipient || (thread.scopeType === 'Job' ? 'Job team' : thread.scopeType === 'Workspace' ? 'Workspace team' : thread.scopeType === 'Direct' ? thread.title : 'Conversation');

    const inboundBody = message => StudioEmailBody.parts(message);
    const inboxMessagePreview = message => (inboundBody(message).body || (inboundBody(message).collapsed ? 'No new reply text' : '')).replace(/\s+/g,' ').trim().slice(0,220);

    function syncInboxDisclosures() {
        const toggle = genericView.querySelector('#studioInboxShowCollapsed');
        if (!toggle) return;
        const expanded = toggle.getAttribute('aria-pressed') === 'true';
        const disclosures = genericView.querySelectorAll('#messageConversationPane details');
        for (const details of disclosures) {
            if (expanded && !details.open) {
                details.dataset.inboxExpanded = '';
                details.open = true;
            } else if (!expanded && details.hasAttribute('data-inbox-expanded')) {
                delete details.dataset.inboxExpanded;
                details.open = false;
            }
        }
    }

    async function showMessages() {
        const current=StudioPage.begin('messages');
        ++inboxRevision;selectedThread=null;selectedRecipients=[];sendRequestId=null;
        conversationView.classList.add('hidden');
        genericView.classList.remove('hidden');
        genericView.innerHTML = StudioPage.html({title:'Messages',className:'st-messages-content',showHeader:false,attention:'<div id="studioMessageAttention" aria-live="polite"><p>Checking your replies…</p></div>',content:`
            <header class="studio-inbox-toolbar">
                <div><h1>Unified Inbox</h1><small id="studioInboxCount" aria-live="polite">Loading messages…</small></div>
                <div class="studio-inbox-tools">
                    <details class="studio-inbox-tools-menu">
                        <summary>Inbox tools</summary>
                        <div class="studio-inbox-tool-list">
                            <button class="action" id="studioEmailReview" type="button">Email routing review</button>
                            <button class="action" id="studioAddressBook" type="button">Address Book</button>
                        </div>
                    </details>
                    <button class="primary" id="newDirectMessage" type="button">New Message</button>
                </div>
            </header>
            <div class="studio-inbox-filters" role="group" aria-label="Message filters">
                <select id="studioInboxMailbox" aria-label="Message category" title="Unread counts by category">
                    ${Object.entries(mailboxes).map(([key,label])=>`<option value="${key}" ${mailbox===key?'selected':''}>${label}</option>`).join('')}
                </select>
                <input id="studioInboxSearch" type="search" placeholder="Search messages…" aria-label="Search messages" value="${esc(inboxQuery)}">
                <select id="studioInboxChannel" aria-label="Filter by channel"><option value="">All channels</option><option value="WhatsApp">WhatsApp</option><option value="Email">Email</option><option value="Internal">Studio</option></select>
                <select data-job-picker id="studioInboxJobSelect" aria-label="Filter by job"><option value="">All jobs</option></select>
                <div id="studioInboxReadFilter" class="studio-inbox-read-filter" role="group" aria-label="Filter by read status">
                    <label><input id="studioInboxAll" name="studioInboxRead" type="radio" value="all" ${inboxUnreadOnly?'':'checked'}><span>All</span></label>
                    <label><input name="studioInboxRead" type="radio" value="unread" ${inboxUnreadOnly?'checked':''}><span>Unread</span></label>
                </div>
                <button class="action" id="studioInboxRefresh" type="button" aria-label="Refresh messages" title="Refresh messages">↻</button>
            </div>
            <div class="st-inbox">
                <section class="studio-inbox-center">
                    <header class="studio-inbox-list-heading"><h2>Messages</h2><span>Newest first</span></header>
                    <div class="studio-inbox-table-wrap" id="studioInboxRows" role="region" aria-label="Messages"><div class="studio-inbox-loading">Loading messages…</div></div>
                    <nav class="studio-inbox-pagination" aria-label="Message pages"><span id="studioInboxPage"></span><div><button id="studioInboxPrevious" class="action" type="button" aria-label="Previous page">‹</button><button id="studioInboxNext" class="action" type="button" aria-label="Next page">›</button></div></nav>
                </section>
                <section id="messageConversationPane" class="message-conversation-pane studio-inbox-reading" aria-labelledby="studioInboxConversationTitle">
                    <header class="message-conversation-header">
                        <h2 id="studioInboxConversationTitle">Select a message</h2>
                        <p id="studioInboxConversationMeta">Read the conversation and reply here.</p>
                        <div class="studio-inbox-reader-tools" hidden>
                            <button class="action studio-inbox-disclosure-toggle" id="studioInboxShowCollapsed" type="button" aria-pressed="false">Show collapsed content</button>
                            <details class="studio-context-details"><summary>Conversation context</summary><div id="studioMessageContext"></div></details>
                        </div>
                    </header>
                </section>
            </div>`});
        StudioPage.bind(genericView,current);
        const toolsMenu = genericView.querySelector('.studio-inbox-tools-menu');
        const toolList = toolsMenu.querySelector('.studio-inbox-tool-list');
        void window.StudioAnnouncements?.attachComposer(toolList,current);
        void attachWhatsAppCompose(toolList);
        toolList.addEventListener('click', event => {
            if (event.target.closest('button')) {
                toolsMenu.open = false;
                if (toolList.contains(document.activeElement)) toolsMenu.querySelector('summary').focus();
            }
        });
        toolsMenu.addEventListener('focusout', event => {
            if (!toolsMenu.contains(event.relatedTarget)) toolsMenu.open = false;
        });
        toolsMenu.addEventListener('keydown', event => {
            if (event.key === 'Escape' && toolsMenu.open) {
                toolsMenu.open = false;
                toolsMenu.querySelector('summary').focus();
            }
        });
        document.getElementById('newDirectMessage').onclick = startDirect;
        document.getElementById('studioAddressBook').onclick = () => showAddressBook();
        document.getElementById('studioInboxPrevious').onclick=()=>{inboxOffset=Math.max(0,inboxOffset-100);void loadInbox(true);};
        document.getElementById('studioInboxNext').onclick=()=>{inboxOffset+=100;void loadInbox(true);};
        document.getElementById('studioEmailReview').onclick=()=>window.StudioInquiryAssociation.review();
        document.getElementById('studioInboxRefresh').onclick = () => loadInbox(true);
        document.getElementById('studioInboxShowCollapsed').onclick = event => {
            const toggle = event.currentTarget;
            toggle.setAttribute('aria-pressed', String(toggle.getAttribute('aria-pressed') !== 'true'));
            syncInboxDisclosures();
        };
        document.getElementById('studioInboxSearch').oninput = event => { inboxQuery = event.target.value;inboxOffset=0;clearTimeout(inboxSearchTimer);inboxSearchTimer=setTimeout(()=>loadInbox(true),250); };
        document.getElementById('studioInboxMailbox').onchange = event => {
            mailbox=event.target.value;
            inboxFilter='';inboxOffset=0;
            document.getElementById('studioInboxJobSelect').value='';
            void loadInbox(true);
        };
        document.getElementById('studioInboxJobSelect').onchange = event => { inboxFilter=event.target.value;
            if(inboxFilter)document.getElementById('studioInboxMailbox').value=mailbox='all';
            inboxOffset=0;void loadInbox(true); };
        const channelFilter=document.getElementById('studioInboxChannel');
        channelFilter.value=inboxChannel;
        channelFilter.onchange=()=>{inboxChannel=channelFilter.value;inboxOffset=0;void loadInbox(true);};
        document.getElementById('studioInboxReadFilter').onchange = event => { inboxUnreadOnly=event.target.value==='unread';inboxOffset=0;void loadInbox(true); };
        await loadInbox(true);
        if(current())startRefresh();
    }
    async function loadMessageAttention() {
        const panel=document.getElementById('studioMessageAttention');
        if(!panel)return;
        const revision=++attentionRevision;
        try {
            const result=await json('/api/messages/attention');
            if(revision!==attentionRevision||document.getElementById('studioMessageAttention')!==panel)return;
            if(!result||!Array.isArray(result.items))throw new Error('Attention status unavailable');
            attentionItems=result.items;
            panel.innerHTML='<p class="studio-attention-scope">Replies you sent</p>'+(attentionItems.length
                ? attentionItems.map((item,index)=>`<button type="button" class="studio-attention-item" data-message-attention="${index}"><strong>${esc(item.title||'Conversation')}</strong>${item.recipient?'<span>'+esc(item.recipient)+'</span>':''}<span>${esc(item.summary)}</span><small>${esc(item.nextStep)}</small><b>${item.requiresSupport?'Open message · support needed':'Open message'}</b></button>`).join('')
                : '<p>No replies you sent need attention.</p>')+(result.hasMore?'<p>Showing the 50 most recent delivery issues.</p>':'')+'<button type="button" class="st-link" data-attention-refresh>Refresh delivery status</button>';
            panel.querySelector('[data-attention-refresh]').onclick=()=>loadMessageAttention();
            panel.querySelectorAll('[data-message-attention]').forEach(button=>button.onclick=async()=>{
                const item=attentionItems[Number(button.dataset.messageAttention)];if(!item)return;
                button.disabled=true;
                try {
                    if(item.kind==='Conversation')await openLegacyConversation(item.conversationId);
                    else await openThread(item.conversationId);
                }catch {if(panel.isConnected){let error=panel.querySelector('[data-attention-error]');if(!error){error=document.createElement('p');error.dataset.attentionError='';error.setAttribute('role','alert');panel.append(error);}error.textContent='The conversation could not be opened. Refresh and try again.';}}
                finally{if(button.isConnected)button.disabled=false;}
            });
        } catch {
            if(revision!==attentionRevision||document.getElementById('studioMessageAttention')!==panel)return;
            panel.innerHTML='<p role="alert">We could not check your delivery status. This does not mean your replies were delivered.</p><button type="button" class="st-link">Try again</button>';
            panel.querySelector('button').onclick=()=>loadMessageAttention();
        }
    }

    async function loadInbox(force) {
        const revision=++inboxRevision;
        void loadMessageAttention();
        const body=document.getElementById('studioInboxRows');
        if(!body)return;
        if(force)body.innerHTML='<div class="studio-inbox-loading">Loading messages…</div>';
        try {
            const params=new URLSearchParams({offset:String(inboxOffset),limit:'100',query:inboxQuery});
            if(mailbox!=='all')params.set('mailbox',mailbox);
            if(inboxFilter)params.set('jobId',inboxFilter);
            if(inboxChannel)params.set('channel',inboxChannel);
            if(inboxUnreadOnly)params.set('unreadOnly','true');
            const page=await json('/api/messages/inbox?'+params);
            if(revision!==inboxRevision||document.getElementById('studioInboxRows')!==body)return;
            inboxRows=page.items;inboxTotal=page.total;inboxLastLoad=Date.now();
            if(!addressEntries.length)addressEntries=await json('/api/messages/address-book');
            if(revision!==inboxRevision||document.getElementById('studioInboxRows')!==body)return;
            pickerJobs=await json('/api/jobs');
            if(revision!==inboxRevision||document.getElementById('studioInboxRows')!==body)return;
            renderInboxFilters();renderInbox();
            void refreshUnreadCount();
        }catch(error){if(revision!==inboxRevision||document.getElementById('studioInboxRows')!==body)return;body.innerHTML='<div class="studio-inbox-loading">'+esc(error.message||'Unable to load messages.')+'</div>';}
    }
    function renderInboxFilters(){
        const select=document.getElementById('studioInboxJobSelect');if(!select)return;
        select.innerHTML='<option value="">All jobs</option>'+StudioSubjectPicker.jobOptions(pickerJobs,inboxFilter);
        select.value=inboxFilter;
    }
    function renderInbox(selectionOnly=false){
        const body=document.getElementById('studioInboxRows');if(!body)return;
        if(selectionOnly){body.querySelectorAll('[data-inbox-message]').forEach(row=>{const selected=row.dataset.inboxMessage===inboxSelection;row.classList.toggle('selected',selected);row.setAttribute('aria-current',String(selected));});return;}
        const rows=inboxRows;
        StudioPage.setCount(rows.length+' messages');
        document.getElementById('studioInboxCount').textContent=inboxTotal+' messages'+(inboxFilter?' in selected job':'');
        document.getElementById('studioInboxPage').textContent=rows.length?(inboxOffset+1)+'–'+(inboxOffset+rows.length)+' of '+inboxTotal:'No messages';
        document.getElementById('studioInboxPrevious').disabled=inboxOffset===0;
        document.getElementById('studioInboxNext').disabled=inboxOffset+rows.length>=inboxTotal;
        const markup = rows.map(({thread,message,isUnread,isSystemMessage}) => {
            const sender = message.senderUserName || 'Unknown';
            const initials = sender.trim().split(/[\s@._-]+/).slice(0,2).map(part=>[...part][0]||'').join('').toUpperCase();
            const selected = inboxSelection === message.id;
            const job = inboxJob(thread);
            const recipient = inboxRecipient(message,thread);
            return `<button type="button" data-inbox-thread="${esc(thread.id)}" data-inbox-message="${esc(message.id)}"
                class="studio-inbox-message-row${isUnread?' is-unread':''}${selected?' selected':''}" aria-current="${selected}">
                <span class="studio-inbox-message-initials" ${thread.channel==='WhatsApp'?'role="img" aria-label="WhatsApp"':'aria-hidden="true"'}>${thread.channel==='WhatsApp'?whatsappIcon:esc(initials)}</span>
                <span class="studio-inbox-message-content">
                    <span class="studio-inbox-message-top">
                        <strong class="studio-inbox-message-sender" title="${esc(sender)}">${esc(sender)}</strong>
                        <time title="${esc(message.createdAtUtc ? new Date(message.createdAtUtc).toLocaleString() : '')}">${esc(inboxDate(message.createdAtUtc))}</time>
                        ${isUnread?'<span class="studio-inbox-unread-dot" role="img" aria-label="Unread"></span>':''}
                    </span>
                    <span class="studio-inbox-message-subject" title="${esc(inboxSubject(message))}">${isSystemMessage?systemTag+' ':''}${esc(inboxSubject(message))}</span>
                    <span class="studio-inbox-message-preview">${esc(inboxMessagePreview(message))}</span>
                    <span class="studio-inbox-message-recipient" title="${esc(job==='—'?'To: '+recipient:job+' · To: '+recipient)}">${job==='—'?'':esc(job)+' · '}To: ${esc(recipient)}</span>
                </span>
            </button>`;
        }).join('');
        if (rows.length) {
            const top = body.scrollTop;
            const template = document.createElement('template');
            template.innerHTML = markup;
            const existing = new Map([...body.querySelectorAll('[data-inbox-message]')].map(row=>[row.dataset.inboxMessage,row]));
            let cursor = body.firstChild;
            for (const value of [...template.content.children]) {
                const row = existing.get(value.dataset.inboxMessage) || value;
                row.className = value.className;
                row.dataset.inboxThread = value.dataset.inboxThread;
                row.setAttribute('aria-current', value.getAttribute('aria-current'));
                if (row.innerHTML !== value.innerHTML) row.innerHTML = value.innerHTML;
                if (row !== cursor) body.insertBefore(row,cursor);
                cursor = row.nextSibling;
            }
            while (cursor) {
                const old = cursor;
                cursor = cursor.nextSibling;
                old.remove();
            }
            body.scrollTop = top;
        } else {
            body.innerHTML = '<div class="studio-inbox-loading">No messages match the selected filters.</div>';
        }
        body.querySelectorAll('[data-inbox-message]').forEach(row=>{
            const open=async()=>{
                const selected=inboxRows.find(item=>item.message.id===row.dataset.inboxMessage);
                if(selected)await selectInboxMessage(selected.thread.id,selected.message.id,selected.isSystemMessage?'SystemMessage':selected.thread.kind);
            };
            row.onclick=open;
        });
    }

    window.showStudioMessages = showMessages;
    window.StudioMessages={subtypeLabel,manageClassification,invalidate(){++inboxRevision;++threadRevision;++attentionRevision;}};

    async function manageClassification(id, onSaved) {
        const url='/api/messages/email/'+encodeURIComponent(id)+'/classification';
        const {canManage,message,assignees,subtypes}=await json(url);
        if(!canManage)throw new Error('You do not have permission to manage this message.');
        const options=subtypes.map(value=>`<option value="${esc(value)}" ${message?.classification.subtype===value?'selected':''}>${esc(subtypeLabel(value))}</option>`).join('');
        const staff=assignees.map(person=>`<option value="${esc(person.userName)}" ${message?.assignedTo===person.userName?'selected':''}>${esc(person.displayName)}</option>`).join('');
        const dialog=studioDialog('Email classification',`<form class="studio-compact-form">
            <label>Classification<select name="subtype"><option value="">Ordinary email</option>${options}</select></label>
            <label>Assign to<select name="assignedTo"><option value="">Unassigned</option>${staff}</select></label>
            <label><input type="checkbox" name="resolved" ${message?.resolvedAtUtc?'checked':''}> Resolved</label>
            <p role="alert"></p>${studioDialogActions('Save')}</form>`,{size:'form'});
        const form=dialog.querySelector('form'),{subtype,assignedTo,resolved}=form.elements;
        const sync=()=>{assignedTo.disabled=['','AutomaticReply','Verification'].includes(subtype.value);resolved.disabled=!subtype.value;};
        subtype.onchange=sync;sync();
        form.onsubmit=async event=>{
            event.preventDefault();
            const save=form.querySelector('[type=submit]');
            save.disabled=true;
            try {
                await json(url,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({
                    subtype:subtype.value||null,assignedTo:assignedTo.disabled?null:assignedTo.value||null,resolved:!resolved.disabled&&resolved.checked
                })});
            }catch(error){form.querySelector('[role=alert]').textContent=error.message;save.disabled=false;return;}
            dialog.close();
            await onSaved?.();
        };
    }

    function bindEmailClassification(pane, onSaved) {
        pane.querySelectorAll('[data-email-classification]').forEach(button=>button.onclick=()=>manageClassification(button.dataset.emailClassification,onSaved)
            .catch(error=>{const status=button.nextElementSibling;if(status)status.textContent=error.message;}));
    }

    async function openSystemMessage(id) {
        const revision=++threadRevision;selectedThread=null;
        const pane=document.getElementById('messageConversationPane');
        const original=await json('/api/messages/email/'+encodeURIComponent(id)+'/original');
        if(!pane||pane!==document.getElementById('messageConversationPane')||revision!==threadRevision)return;
        const {summary,message,headers,files,canManage}=original;
        setConversationContext('System Message','Email',message.senderUserName,'');
        renderInboxReader(pane, 'System Message', subtypeLabel(summary.classification.subtype),
            `<div class="studio-message-history">${renderMessage({...message,originalHeaders:headers,canClassify:canManage},files.map(file=>({...file,messageId:id})))}</div>`);
        bindEmailClassification(pane,async()=>{
            await loadInbox(false);
            if(!pane.isConnected||revision!==threadRevision)return;
            const row=inboxRows.find(item=>item.message.id===id);
            if(row?.isSystemMessage)await openSystemMessage(id);
            else if(summary.kind==='Conversation')await openLegacyConversation(summary.threadId);
            else await openThread(summary.threadId);
        });
        if(summary.kind==='Conversation'){
            await json('/api/messages/conversations/'+summary.threadId+'/messages/'+id+'/displayed',{method:'POST'}).catch(()=>null);
        }else await json('/api/messages/threads/'+summary.threadId+'/read',{method:'POST'}).catch(()=>null);
        void loadInbox(false);
    }

    async function selectInboxMessage(threadId,messageId,kind) {
        inboxSelection=messageId;
        renderInbox(true);
        try{
            if(kind==='SystemMessage')await openSystemMessage(messageId);
            else if(kind==='Conversation'){if(await openLegacyConversation(threadId,messageId))void loadInbox(false);}
            else await openThread(threadId);
        }catch(error){
            if(inboxSelection!==messageId) return;
            const pane=document.getElementById('messageConversationPane');
            if(pane)renderInboxReader(pane, 'Unable to open message', '', '<p class="studio-inbox-loading" role="alert">'+esc(error.message)+'</p>', false);
        }
        if(inboxSelection!==messageId)return;
        const row=[...document.querySelectorAll('#studioInboxRows [data-inbox-message]')]
            .find(element=>element.dataset.inboxMessage===messageId);
        row?.scrollIntoView?.({block:'nearest'});
        const message=[...document.querySelectorAll('#messageConversationPane .studio-chat-message')]
            .find(element=>element.dataset.messageId===messageId);
        message?.scrollIntoView?.({block:'nearest'});
    }

    async function loadThreads() {
        const threads = await json('/api/messages/threads');
        const list = document.getElementById('messageThreadList');
        if (list) {
            list.innerHTML = threads.map(thread => `
                <button class="message-thread ${selectedThread === thread.id ? 'active' : ''}" data-thread-id="${thread.id}">
                    <div><strong>${esc(thread.title)}</strong><small>${esc(thread.scopeType)}</small></div>
                    ${thread.unreadCount ? `<span class="thread-unread">${thread.unreadCount}</span>` : ''}
                </button>`).join('') || '<div class="empty-state compact"><p>No messages yet.</p></div>';
            list.querySelectorAll('[data-thread-id]').forEach(button => button.onclick = () => openThread(button.dataset.threadId));
        }
        handleUnreadChanges(threads);
        await refreshUnreadCount();
        return threads;
    }

    function mountRecipientEditor(host, entries) {
        const input=host.querySelector('input'),tokens=host.querySelector('[data-recipient-tokens]');
        const list=host.querySelector('[role=listbox]'),status=host.querySelector('[role=status]');
        const selected=new Map();
        const search=value=>value.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();
        const contacts=entries.filter(entry=>entry.status==='Active').map(entry=>({
            entry,searchText:search([entry.displayName,entry.emailAddress,entry.userName,entry.contactType].join(' '))
        }));
        let matches=[], active=-1;

        function highlight(index) {
            active=index;
            for(const [i,option] of [...list.children].entries())option.setAttribute('aria-selected',String(i===active));
            const option=list.children[active];
            if(option){
                input.setAttribute('aria-activedescendant',option.id);
                option.scrollIntoView?.({block:'nearest'});
            }else input.removeAttribute('aria-activedescendant');
        }
        function close() {
            list.hidden=true;
            status.textContent='';
            input.setAttribute('aria-expanded','false');
            highlight(-1);
        }
        function suggest(browse=false) {
            const query=search(input.value.trim());
            const words=query.split(/\s+/);
            if(!query&&!browse){close();return;}
            const found=contacts.filter(({entry,searchText})=>!selected.has(entry.id)&&words.every(word=>searchText.includes(word)));
            matches=found.slice(0,10).map(({entry})=>entry);
            list.innerHTML=matches.map((entry,index)=>`<li id="${list.id}-${index}" role="option" aria-selected="false" data-recipient-option="${index}">
                <strong>${esc(entry.displayName)}</strong>
                <small>${esc([entry.contactType,entry.emailAddress||entry.userName,modeLabel(entry.deliveryMode)].filter(Boolean).join(' · '))}</small>
            </li>`).join('');
            list.hidden=matches.length===0;
            input.setAttribute('aria-expanded',String(!list.hidden));
            status.textContent=found.length ? (found.length>matches.length?`Showing ${matches.length} of ${found.length} recipients`:'') : 'No matching recipients.';
            highlight(-1);
        }
        function renderTokens() {
            tokens.innerHTML=[...selected.values()].map(entry=>`<span class="ssp-token" title="${esc(entry.emailAddress||entry.contactType)}">${esc(entry.displayName)}
                <button type="button" aria-label="${esc('Remove '+entry.displayName)}" data-remove-recipient="${esc(entry.id)}">×</button>
            </span>`).join('');
        }
        function choose(index) {
            const entry=matches[index];
            if(!entry||selected.has(entry.id))return;
            if(selected.size>=100){status.textContent='Choose at most 100 recipients.';return;}
            selected.set(entry.id,entry);
            renderTokens();
            input.value='';
            input.focus();
            close();
        }
        input.oninput=()=>suggest();
        input.onfocus=()=>suggest();
        input.onblur=close;
        // Keep keyboard focus in the combobox when choosing a suggestion by pointer.
        list.onpointerdown=event=>{if(event.target.closest('[data-recipient-option]'))event.preventDefault();};
        list.onclick=event=>{
            const option=event.target.closest('[data-recipient-option]');
            if(option)choose(Number(option.dataset.recipientOption));
        };
        tokens.onclick=event=>{
            const remove=event.target.closest('[data-remove-recipient]');
            if(!remove)return;
            selected.delete(remove.dataset.removeRecipient);
            renderTokens();
            input.focus();
        };
        input.onkeydown=event=>{
            if(event.isComposing)return;
            if(event.key==='Escape'&&!list.hidden){
                event.preventDefault();event.stopPropagation();close();
            }else if(event.key==='ArrowDown'||event.key==='ArrowUp'){
                event.preventDefault();
                if(list.hidden)suggest(true);
                if(matches.length){
                    const move=event.key==='ArrowDown'?1:-1;
                    highlight(active<0?(move===1?0:matches.length-1):(active+move+matches.length)%matches.length);
                }
            }else if(event.key==='Enter'){
                event.preventDefault();
                if(list.hidden)suggest();
                if(!list.hidden){
                    if(active>=0||matches.length===1)choose(Math.max(active,0));
                    else highlight(0);
                }
            }else if(event.key==='Backspace'&&!input.value&&selected.size){
                selected.delete([...selected.keys()].at(-1));
                renderTokens();
            }
        };
        return {input, destinationIds:()=>[...selected.keys()]};
    }

    async function startDirect() {
        const trigger=document.getElementById('newDirectMessage');
        if(!trigger||trigger.disabled||document.getElementById('directMessageDialog')?.open)return;
        trigger.disabled=true;
        try{addressEntries=await json('/api/messages/address-book');}
        catch(error){if(trigger.isConnected)studioShowError(error);return;}
        finally{trigger.disabled=false;}
        if(!trigger.isConnected)return;
        const dialog=studioDialog('New Message',`<form class="studio-compact-form">
            <div class="studio-recipient-picker"><label for="unifiedRecipients">Recipients</label>
                <div class="studio-recipient-input"><div data-recipient-tokens></div>
                    <input id="unifiedRecipients" type="text" role="combobox" aria-autocomplete="list" aria-expanded="false"
                        aria-controls="unifiedRecipientSuggestions" aria-required="true" autocomplete="off" placeholder="Search clients or staff" autofocus>
                </div>
                <ul id="unifiedRecipientSuggestions" role="listbox" aria-label="Recipient suggestions" hidden></ul>
                <small role="status"></small>
            </div>
            <label>Subject<input id="unifiedSubject" maxlength="200" required></label>
            <label>Message<textarea id="unifiedBody" maxlength="10000" rows="3" required></textarea></label>
            <label>Attachments<input id="unifiedFiles" type="file" multiple></label><p id="unifiedSendFeedback" role="alert"></p>${studioDialogActions('Send')}</form>`,{size:'form'});
        dialog.id='directMessageDialog';
        const editor=mountRecipientEditor(dialog.querySelector('.studio-recipient-picker'),addressEntries);
        const feedback=dialog.querySelector('#unifiedSendFeedback');
        const requestId=crypto.randomUUID();
        dialog.querySelector('form').onsubmit=async event=>{
            event.preventDefault();
            const button=dialog.querySelector('[type=submit]');
            if(button.disabled)return;
            const destinationIds=editor.destinationIds();
            if(!destinationIds.length||editor.input.value.trim()){
                feedback.textContent='Select a recipient from the suggestions before sending.';
                editor.input.focus();
                return;
            }
            feedback.textContent='';
            button.disabled=true;
            const fields=[...dialog.querySelectorAll('input,textarea,[data-remove-recipient]')];
            for(const field of fields)field.disabled=true;
            try{
                const request={requestId,threadId:null,destinationIds,subject:dialog.querySelector('#unifiedSubject').value,body:dialog.querySelector('#unifiedBody').value};
                const result=await sendUnified(request,dialog.querySelector('#unifiedFiles').files);
                dialog.close();await loadInbox(true);await openThread(result.threadId);
            }catch(error){feedback.textContent=error.message;}
            finally{
                for(const field of fields)field.disabled=false;
                button.disabled=false;
            }
        };
    }

    async function sendUnified(request,files=[]) {
        const data=new FormData();data.append('message',JSON.stringify(request));
        for(const file of files)data.append('files',file);
        const response=await fetch('/api/messages/send',{method:'POST',body:data});
        const result=await response.json().catch(()=>({error:'Message could not be sent.'}));
        if(!response.ok)throw new Error(result.error||'Message could not be sent.');
        return result;
    }

    async function showAddressBook() {
        const entries=await json('/api/messages/address-book');
        const admin=await fetch('/api/admin/messaging/address-book');const canConfigure=admin.ok;
        const existing=document.getElementById('studioAddressDialog');
        if(existing?.open)return;
        const dialog=studioDialog('Address Book',`<div class="studio-compact-form studio-dialog-readonly"><div class="studio-address-list">${entries.map(e=>`<article><strong>${esc(e.displayName)}</strong><small>${esc(e.emailAddress||e.studioInboxId||'No email configured')} · ${esc(e.contactType)} · ${esc(modeLabel(e.deliveryMode))} · ${esc(e.status)}</small>${canConfigure?`<button class="st-link" data-address-config="${esc(e.id)}">Routing settings</button>`:''}</article>`).join('')}</div><form id="studioContactForm"><div class="studio-dialog-pair"><label>Contact name<input name="displayName" required maxlength="200"></label><label>Email<input name="emailAddress" type="email" required></label></div><button class="primary" type="submit">Add external contact</button><p role="status" id="studioContactFeedback"></p></form></div>`,{size:'form'});
        dialog.id='studioAddressDialog';
        dialog.querySelectorAll('[data-address-config]').forEach(button=>button.onclick=()=>editAddressRoute(entries.find(e=>e.id===button.dataset.addressConfig),dialog));
        dialog.querySelector('form').onsubmit=async event=>{
            event.preventDefault();const form=event.target;
            try{await json('/api/messages/contacts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({displayName:form.elements.displayName.value,emailAddress:form.elements.emailAddress.value})});dialog.close();addressEntries=[];await showAddressBook();}
            catch(error){document.getElementById('studioContactFeedback').textContent=error.message;}
        };
    }

    async function editAddressRoute(entry,dialog) {
        // The server checks Administrator permission; no provider credentials or membership editing is exposed here.
        const adminResponse=await fetch('/api/admin/messaging/address-book');
        if(!adminResponse.ok){alert('Routing settings require a Studio administrator.');return;}
        entry=(await adminResponse.json()).find(e=>e.id===entry.id);
        const fields=[['inboxType','Inbox type',['Internal','Microsoft365','External']],['deliveryMode','Delivery mode',['InternalOnly','ExternalOnly','Combined']],['combinedMailboxPolicy','Combined mailbox policy',['ExternalCopy','InternalOnly','Hold']],['status','Status',['Active','Inactive','Attention']]];
        if(!entry||!dialog.open)return;
        dialog.querySelector('.studio-dialog-heading h2').textContent=entry.displayName;
        dialog.querySelector('.studio-dialog-body').innerHTML=`<form class="studio-compact-form">
            <label>Professional or destination email<input name="emailAddress" value="${esc(entry.emailAddress)}"></label>
            ${fields.map(([name,label,options])=>`<label>${esc(label)}<select name="${name}">${options.map(value=>`<option value="${esc(value)}" ${entry[name]===value?'selected':''}>${esc(modeLabel(value))}</option>`).join('')}</select></label>`).join('')}
            <label>Provider group object ID<input name="providerReference" value="${esc(entry.providerReference||'')}"></label><label>Authorized sending mailbox<input name="senderMailbox" value="${esc(entry.senderMailbox||'')}"></label>
            ${['studioManagedGroup','groupVerified','senderVerified'].map(name=>`<label><input type="checkbox" name="${name}" ${entry[name]?'checked':''}>${esc(({studioManagedGroup:'Use Studio-managed group routing',groupVerified:'Group fan-out verified in Microsoft 365',senderVerified:'Professional sender verified in Microsoft 365'})[name])}</label>`).join('')}
            <label>Tenant validation evidence<textarea name="verificationEvidence" rows="2">${esc(entry.verificationEvidence||'')}</textarea></label><p role="alert" id="routeFeedback"></p>${studioDialogActions('Save routing')}</form>`;
        dialog.querySelector('[data-cancel]').onclick=()=>dialog.close();
        dialog.querySelector('form').onsubmit=async event=>{
            event.preventDefault();const form=event.target;const updated={...entry};
            for(const name of ['emailAddress','inboxType','deliveryMode','combinedMailboxPolicy','status','providerReference','senderMailbox','verificationEvidence'])updated[name]=form.elements[name].value||null;
            for(const name of ['studioManagedGroup','groupVerified','senderVerified'])updated[name]=form.elements[name].checked;
            updated.studioInboxId=updated.deliveryMode==='ExternalOnly'?null:(entry.userName||entry.scopeId||null);
            try{await json('/api/admin/messaging/address-book/'+entry.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(updated)});addressEntries=[];dialog.close();await showAddressBook();}
            catch(error){document.getElementById('routeFeedback').textContent=error.message;}
        };
    }

    function renderInboxReader(pane, title, metadata, content, hasConversation = true) {
        const header = pane.firstElementChild;
        header.querySelector('h2').textContent = title;
        header.querySelector('p').textContent = metadata;
        header.querySelector('.studio-inbox-reader-tools').hidden = !hasConversation;
        while (header.nextSibling) header.nextSibling.remove();
        pane.insertAdjacentHTML('beforeend', content);
        if (hasConversation) syncInboxDisclosures();
    }

    function setConversationContext(title, scope, sender, recipients, outcomes = []) {
        const panel=document.getElementById('studioMessageContext');
        if(!panel)return;
        panel.innerHTML='<dl class="studio-context-details"><dt>Conversation</dt><dd>'+esc(title)+'</dd><dt>Linked to</dt><dd>'+esc(scope||'Direct conversation')+'</dd><dt>Send as</dt><dd>'+esc(sender||'Studio')+'</dd><dt>Recipients</dt><dd>'+esc(recipients||'Internal team')+'</dd>'+(outcomes.length?'<dt>Delivery</dt><dd>'+esc([...new Set(outcomes.map(d=>deliveryLabel(d.status)))].join(', '))+'</dd>':'')+'</dl>';
    }

    async function attachWhatsAppCompose(toolList) {
        const route='/api/messages/whatsapp/compose';
        try { await json(route); } catch { return; }
        if(!toolList.isConnected) return;
        const button=document.createElement('button');
        button.className='action';button.type='button';button.textContent='New WhatsApp message';
        toolList.append(button);
        button.onclick=()=>{
            const dialog=studioDialog('New WhatsApp message',`<form class="studio-compact-form">
                <label>Recipient phone number<input name="number" type="tel" placeholder="+1…" required></label>
                <p role="status"></p>${studioDialogActions('Open conversation')}</form>`,{size:'form'});
            const form=dialog.querySelector('form');
            form.querySelector('[data-studio-dialog-cancel]').onclick=()=>dialog.close();
            form.onsubmit=async event=>{
                event.preventDefault();
                const submit=form.querySelector('[type=submit]');submit.disabled=true;
                try {
                    const value=await json(route,{method:'POST',headers:{'Content-Type':'application/json'},
                        body:JSON.stringify({number:form.elements.number.value})});
                    dialog.close();
                    await openLegacyConversation(value.conversationId);
                } catch(error) { form.querySelector('[role=status]').textContent=error.message; }
                finally { submit.disabled=false; }
            };
        };
    }

    function whatsappReplyFields(state, windowOpen) {
        return `<div data-whatsapp-fields>
            <label>Message type<select name="template">
                ${windowOpen?'<option value="">Text reply</option>':'<option value="">Choose an approved template</option>'}
                ${state.templates.map((t,i)=>`<option value="${i}">${esc(t.name)} · ${esc(t.language)}</option>`).join('')}
            </select></label>
            <div data-template-parameters></div>
        </div>`;
    }

    function bindWhatsAppReply(form, state, replyToMessageId) {
        const fields=form.elements;
        const requestId=crypto.randomUUID();
        const selection=()=>fields.template.value==='' ? null : state.templates[Number(fields.template.value)];
        const update=(renderParameters=false)=>{
            const windowOpen=state.windowCloses&&new Date(state.windowCloses).getTime()>Date.now();
            const internal=fields.replyMode.value==='Internal';
            const chosen=selection();
            form.querySelector('[data-whatsapp-fields]').hidden=internal;
            fields.body.hidden=!internal&&(!windowOpen||!!chosen);
            form.querySelector('[for=legacyMessageBody]').hidden=fields.body.hidden;
            fields.body.required=!fields.body.hidden;
            if(renderParameters) form.querySelector('[data-template-parameters]').innerHTML=
                Array.from({length:chosen?.bodyParameters||0},(_,i)=>`<label>Parameter ${i+1}<input name="templateParameter" maxlength="1024" required></label>`).join('');
            for(const input of form.querySelectorAll('[name=templateParameter]'))input.disabled=internal;
            form.querySelector('[type=submit]').disabled=!internal&&(!state.canSend||!windowOpen&&!chosen);
        };
        fields.template.onchange=()=>update(true);
        update(true);
        return {
            update,
            payload(internal) {
                if(internal) return {body:fields.body.value,isInternal:true};
                const template=selection();
                return {body:template?'':fields.body.value,isInternal:false,requestId,
                    replyToMessageId:template?null:replyToMessageId,whatsAppTemplate:template?.name,whatsAppTemplateLanguage:template?.language,
                    whatsAppTemplateParameters:[...form.querySelectorAll('[name=templateParameter]')].map(input=>input.value)};
            }
        };
    }

    async function openLegacyConversation(id, selectedMessageId) {
        const revision=++threadRevision;selectedThread=null;
        const target=document.getElementById('messageConversationPane');
        const conversation=await json('/api/conversations/'+id);
        const whatsapp=conversation.channel==='WhatsApp';
        const [identities,files,state]=await Promise.all(whatsapp
            ? [null,[],json('/api/conversations/'+id+'/whatsapp')]
            : [json('/api/conversations/'+id+'/sending-identities').catch(()=>null),json('/api/conversations/'+id+'/attachments').catch(()=>[]),null]);
        const windowOpen=state?.windowCloses&&new Date(state.windowCloses).getTime()>Date.now();
        const messageStates=new Map((state?.messages||[]).map(message=>[message.messageId,message]));
        const providerMessages=new Map(conversation.messages.map(message=>[message.externalMessageId||messageStates.get(message.id)?.providerMessageId,message]));
        const pane=document.getElementById('messageConversationPane');if(!pane||pane!==target||revision!==threadRevision)return false;
        setConversationContext(conversation.subject,'Client conversation',identities?.identities?.find(i=>i.isDefault)?.label||'Workspace',conversation.contactName);
        const senders=(identities?.identities||[]).filter(identity=>['Workspace','Self'].includes(identity.type));
        const replyChoices=whatsapp?[{type:'WhatsApp',label:'WhatsApp'}]:senders.length?senders:[{type:'Workspace',label:'Reply'}];
        const defaultSender=senders.find(identity=>identity.type===identities?.defaultIdentity)?.type||senders.find(identity=>identity.isDefault)?.type||senders[0]?.type||'Workspace';
        renderInboxReader(pane, conversation.subject, [conversation.contactName, conversation.contactAddress, conversation.channel,
            state?(windowOpen?'Service window closes '+new Date(state.windowCloses).toLocaleString():'Service window closed'):null].filter(Boolean).join(' · '),
            `<div class="studio-message-history">${conversation.messages.map(m=>{
                const outbound=messageStates.get(m.id);
                const source=outbound?.replyTo?providerMessages.get(outbound.replyTo):null;
                return renderMessage({id:m.id,senderUserName:m.author,body:m.body,externalMessageId:m.externalMessageId,createdAtUtc:m.createdAt,
                    channel:conversation.channel,whatsappStatus:outbound?.status,whatsappDetail:outbound?.detail,replySnippet:outbound?.replyTo?(source?.body||'Earlier WhatsApp message').slice(0,120):null},
                    []);
            }).join('')}${files.length?`<div class="studio-message-files">${files.map(f=>`<a href="/api/attachments/${encodeURIComponent(f.id)}" data-studio-attachment-name="${esc(f.fileName)}" target="_blank" rel="noopener">${esc(f.fileName)}<small data-intake-file="${esc(f.fileName)}"></small></a>`).join('')}</div>`:''}</div>
            <form id="legacyMessageComposer" class="studio-message-composer"><div><label class="studio-inbox-reply-label" for="legacyMessageBody">Reply</label><textarea id="legacyMessageBody" name="body" maxlength="${whatsapp?4096:10000}" placeholder="Write a reply…" required></textarea>${state?whatsappReplyFields(state,windowOpen):''}<p id="legacySendFeedback" role="status"></p></div><div class="studio-compose-actions"><span class="studio-send-split" role="group" aria-label="Send reply or add internal note"><button class="primary" type="submit">Send</button><select name="replyMode" aria-label="Reply sender or internal note">${replyChoices.map(identity=>`<option value="${esc(identity.type)}" ${identity.type===defaultSender?'selected':''}>${esc(identity.label)}</option>`).join('')}<option value="Internal">Internal note</option></select></span></div></form>`);
        StudioMessageCard.bindEditors(pane);
        bindEmailClassification(pane,()=>selectInboxMessage(id,inboxSelection||'', 'Conversation'));
        const history = pane.querySelector('.studio-message-history');
        await window.StudioInquiryAssociation?.mount(history,id,conversation,()=>openLegacyConversation(id));
        if (!history.isConnected || revision !== threadRevision) return false;
        syncInboxDisclosures();
        const deliveryHost=document.createElement('div');deliveryHost.className='studio-delivery-details';history.append(deliveryHost);
        const refreshDeliveries=async()=>{if(!deliveryHost.isConnected)return;try{
            if(whatsapp){
                const updated=await json('/api/conversations/'+id+'/whatsapp');
                if(!deliveryHost.isConnected)return;
                deliveryHost.textContent='';
                for(const message of updated.messages.filter(m=>m.status)) {
                    const status=history.querySelector('[data-whatsapp-delivery="'+CSS.escape(message.messageId)+'"]');
                    if(status)status.textContent=[deliveryLabel(message.status),message.detail].filter(Boolean).join(' · ');
                }
                return;
            }
            const state=await json(`/api/intake/${id}/status`);if(!deliveryHost.isConnected)return;
            const deliveries=state.deliveries||[];
            deliveryHost.innerHTML=deliveries.length?'<strong>Email delivery status</strong>'+deliveries.map(d=>`<p>${esc(deliveryLabel(d.status))}${d.providerAcceptedAtUtc?' · Provider accepted '+esc(new Date(d.providerAcceptedAtUtc).toLocaleString()):''}</p>`).join(''):'';
            const attachments=state.attachments||[];
            for(const node of pane.querySelectorAll('[data-intake-file]')){const matches=attachments.filter(f=>f.fileName===node.dataset.intakeFile);node.textContent=matches.length===1?'Processing: '+matches[0].state:'';}
            let pendingFiles=pane.querySelector('[data-intake-pending-files]');
            if(!pendingFiles){pendingFiles=document.createElement('div');pendingFiles.dataset.intakePendingFiles='';deliveryHost.before(pendingFiles);}
            const unmatched=attachments.filter(f=>!files.some(x=>x.fileName===f.fileName)||attachments.filter(x=>x.fileName===f.fileName).length>1);
            pendingFiles.innerHTML=unmatched.length?'<strong>Intake attachments</strong>'+unmatched.map(f=>`<p>${esc(f.fileName)} · ${esc(f.state)}</p>`).join(''):'';
        }catch{if(deliveryHost.isConnected)deliveryHost.textContent=whatsapp?'WhatsApp delivery status unavailable.':'Email delivery status unavailable.';}};
        await refreshDeliveries();const statusTimer=setInterval(()=>{if(!deliveryHost.isConnected){clearInterval(statusTimer);return;}refreshDeliveries();},5000);

        const displayedIncoming=(conversation.messages||[]).filter(message=>message.externalMessageId
            &&pane.querySelector('.studio-chat-message[data-message-id="'+CSS.escape(message.id)+'"]'));
        await Promise.all(displayedIncoming.map(message=>json('/api/messages/conversations/'+id+'/messages/'+message.id+'/displayed',{method:'POST'}).catch(()=>null)));
        if (!history.isConnected || revision !== threadRevision) return false;
        const replyForm=document.getElementById('legacyMessageComposer');
        const replyMode=replyForm.elements.replyMode;
        const sendButton=replyForm.querySelector('[type=submit]');
        const replyTo=conversation.messages.find(message=>message.id===selectedMessageId&&message.externalMessageId)?.id;
        const whatsappReply=state?bindWhatsAppReply(replyForm,state,replyTo):null;
        const updateReplyMode=()=>{
            const internal=replyMode.value==='Internal';
            const identity=senders.find(identity=>identity.type===replyMode.value);
            sendButton.textContent=internal?'Add internal note':whatsapp?'Send WhatsApp':identity?'Send as '+(identity.type==='Self'?'Myself':'Workspace'):'Send';
            sendButton.title=internal?'Add an internal note':identity?.label||'Send reply';
            replyMode.title=replyMode.selectedOptions[0]?.textContent||'Choose reply action';
            whatsappReply?.update();
        };
        replyMode.onchange=updateReplyMode;updateReplyMode();
        replyForm.onsubmit=async event=>{
            event.preventDefault();const form=event.target,button=form.querySelector('[type=submit]');button.disabled=true;replyMode.disabled=true;
            try{await json('/api/conversations/'+id+'/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(whatsappReply?whatsappReply.payload(replyMode.value==='Internal'):{body:form.elements.body.value,isInternal:replyMode.value==='Internal',sendingIdentity:replyMode.value==='Self'?'Self':'Workspace'})});await openLegacyConversation(id);await loadInbox(false);}
            catch(error){document.getElementById('legacySendFeedback').textContent=error.message;}finally{button.disabled=false;replyMode.disabled=false;whatsappReply?.update();}
        };
        return true;
    }

    async function openWorkspaceThread() {
        if (!selectedWorkspace) return;
        const thread = await json(`/api/messages/threads/Workspace/${selectedWorkspace}`, { method: 'POST' });
        await loadThreads();
        await openThread(thread.id);
    }

    async function openThread(id) {
        const revision=++threadRevision;
        const targetPane=document.getElementById('messageConversationPane');
        const previousThread = selectedThread;
        selectedThread = id;
        await joinRealtimeThread(id, previousThread);
        const threads = await json('/api/messages/threads');
        const thread = threads.find(item => item.id === id);
        const [messages,threadAttachments,recipients,deliveries,identity] = await Promise.all([json(`/api/messages/threads/${id}`),json(`/api/messages/threads/${id}/attachments`).catch(()=>[]),json(`/api/messages/threads/${id}/recipients`),json(`/api/messages/threads/${id}/deliveries`),json('/api/messages/identity')]);
        const pane = document.getElementById('messageConversationPane');
        if (!pane || pane!==targetPane || revision!==threadRevision) return;
        selectedRecipients=recipients;sendRequestId=null;
        selectedSubject=[...messages].reverse().find(m=>m.subject&&!m.isSystemMessage)?.subject||thread?.title||'Studio message';
        setConversationContext(thread?.title||selectedSubject,thread?.scopeType,identity?.emailAddress||identity?.displayName,recipients.map(r=>r.displayName).join(', '),deliveries);
        const conversationMeta = [thread?.scopeType, 'From: '+(identity?.emailAddress||identity?.displayName||'Studio'),
            'To: '+(recipients.map(r=>r.displayName).join(', ')||'Internal team')].filter(Boolean).join(' · ');
        renderInboxReader(pane, selectedSubject, conversationMeta, `
            <div id="studioMessageHistory" class="studio-message-history">
                ${messages.map(message=>renderMessage(message,threadAttachments,deliveries)).join('') || '<div class="empty-state compact"><p>No messages yet. Start the conversation.</p></div>'}
            </div>
            <form id="studioMessageComposer" class="studio-message-composer">
                <div class="message-composer-input-wrap">
                    <label class="studio-inbox-reply-label" for="studioMessageBody">Reply</label>
                    <textarea id="studioMessageBody" maxlength="10000" placeholder="Write a message… Use @ to mention a Studio user." required></textarea>
                    <div id="mentionSuggestions" class="mention-suggestions" hidden></div><span id="studioSendFeedback" role="status"></span>
                </div>
                <div class="studio-compose-actions"><label class="action message-attachment-control">Attach files<input id="studioMessageFile" type="file" multiple></label>
                <button class="action" id="studioWhatsAppSend" type="button" title="Send this message to the photographer via WhatsApp">WhatsApp</button><button class="primary" type="submit">Send</button></div>
            </form>`);
        StudioMessageCard.bindEditors(pane);
        bindEmailClassification(pane,()=>openThread(id));
        document.getElementById('studioMessageComposer').onsubmit = sendMessage;
        document.getElementById('studioWhatsAppSend').onclick = sendWhatsApp;
        pane.querySelectorAll('[data-retry-routing]').forEach(button=>button.onclick=()=>retryRouting(button.dataset.retryRouting));
        pane.querySelectorAll('[data-retry-delivery]').forEach(button=>button.onclick=()=>retryDelivery(button.dataset.retryDelivery,button.dataset.uncertain==='true'));
        const textarea = document.getElementById('studioMessageBody');
        textarea.addEventListener('input', () => updateMentionSuggestions(textarea));
        textarea.addEventListener('keydown', handleMentionKeys);
        await loadMentionUsers();
        await fetch(`/api/messages/threads/${id}/read`, { method: 'POST' });
        if(document.getElementById('studioInboxRows')) await loadInbox(false);
        else await loadThreads();
        const history = document.getElementById('studioMessageHistory');
        if (history) history.scrollTop = history.scrollHeight;
    }

    function renderMessage(message, attachments = [], deliveries = []) {
        const files=(attachments||[]).filter(file=>file.messageId===message.id);
        const isOriginal=Boolean(message.originalHeaders);
        const headers=Object.entries(message.originalHeaders||{});
        const canClassify=message.channel!=='WhatsApp'&&(message.canClassify??Boolean(message.internetMessageId||message.externalMessageId));
        return `<article class="studio-chat-message" data-message-id="${esc(message.id)}">
            <div class="studio-chat-meta"><strong>${esc(message.senderUserName)}</strong><span>${new Date(message.createdAtUtc).toLocaleString()}</span></div>
            ${message.subject?`<strong>${esc(message.subject)}</strong>`:''}${message.isSystemMessage&&!isOriginal?systemTag:''}
            ${message.replySnippet?`<blockquote>${esc(message.replySnippet)}</blockquote>`: ''}
            ${isOriginal||message.channel==='WhatsApp'?`<div class="studio-chat-body">${StudioEmailBody.renderLinks(message.body)}</div>`:StudioEmailBody.render(message, renderMentions)}
            ${message.whatsappStatus?`<small data-whatsapp-delivery="${esc(message.id)}">${esc([deliveryLabel(message.whatsappStatus),message.whatsappDetail].filter(Boolean).join(' · '))}</small>`:''}
            ${headers.length?`<details class="studio-delivery-details"><summary>Original headers</summary><div class="studio-chat-body">${esc(headers.map(([name,value])=>name+': '+value).join('\n'))}</div></details>`:''}
            ${canClassify?`<button type="button" class="st-link" data-email-classification="${esc(message.id)}">Email classification</button><span role="status"></span>`:''}
            ${files.length?`<div class="studio-message-files">${files.map(file=>`<a href="${esc(file.url||'/api/message-attachments/'+encodeURIComponent(file.id))}" data-studio-attachment-name="${esc(file.fileName)}" target="_blank" rel="noopener"><strong>${esc(file.fileName)}</strong>${file.size==null?'':`<small>${formatBytes(file.size)}</small>`}</a>`).join('')}</div>`:''}
            ${deliveries.filter(d=>d.messageId===message.id).length?`<details class="studio-delivery-details"><summary>Delivery · ${esc([...new Set(deliveries.filter(d=>d.messageId===message.id).map(d=>deliveryLabel(d.status)))].join(', '))}</summary>${deliveries.filter(d=>d.messageId===message.id).map(d=>`<div><span>${esc(d.transport)} · ${esc(d.recipient)} · ${esc(deliveryLabel(d.status))} ${esc(d.detail||'')}${d.providerAcceptedAtUtc?' · Accepted '+esc(new Date(d.providerAcceptedAtUtc).toLocaleString()):''}${d.threadingVerificationStatus?' · Threading '+esc(d.threadingVerificationStatus):''}${d.deliveryId?' · Delivery '+esc(d.deliveryId):''}</span>${d.transport==='Routing'&&d.status==='Attention'&&d.recipient!=='Attachments'?`<button class="st-link" data-retry-routing="${esc(message.id)}">Resolve again</button>`:''}${d.deliveryId&&['Failed','Attention'].includes(d.status)?`<button class="st-link" data-retry-delivery="${esc(d.deliveryId)}" data-uncertain="${String(d.status==='Attention'&&String(d.detail).startsWith('ProviderOutcomeUncertain'))}">Retry</button>`:''}</div>`).join('')}</details>`:''}
        </article>`;
    }

    async function retryRouting(messageId){try{await json('/api/messages/'+messageId+'/retry-routing',{method:'POST'});await openThread(selectedThread);}catch(error){alert(error.message);}}
    async function retryDelivery(deliveryId,uncertain){
        const reconciledNotSent=uncertain&&confirm('Check Microsoft 365 sent items or message trace first. Confirm this delivery was NOT sent?');
        if(uncertain&&!reconciledNotSent)return;
        try{await json('/api/messages/deliveries/'+deliveryId+'/retry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reconciledNotSent})});await openThread(selectedThread);}catch(error){alert(error.message);}
    }

    function renderMentions(body) {
        const safe = esc(body);
        return safe.replace(/(^|\s)@([A-Za-z0-9._\\-]+)/g, '$1<span class="studio-mention">@$2</span>');
    }

    async function loadMentionUsers() {
        if (!mentionUsers.length) {
            try { mentionUsers = await json('/api/messages/users'); studioRememberPeople(mentionUsers); } catch { mentionUsers = []; }
        }
        return mentionUsers;
    }

    function updateMentionSuggestions(textarea) {
        const box = document.getElementById('mentionSuggestions');
        if (!box) return;
        const before = textarea.value.slice(0, textarea.selectionStart);
        const match = before.match(/(?:^|\s)@([A-Za-z0-9._\\-]*)$/);
        if (!match) { box.hidden = true; box.innerHTML = ''; return; }
        const needle = match[1].toLowerCase();
        const matches = mentionUsers.filter(user =>
            user.userName.toLowerCase().includes(needle) || (user.displayName || '').toLowerCase().includes(needle)).slice(0, 8);
        if (!matches.length) { box.hidden = true; box.innerHTML = ''; return; }
        box.innerHTML = matches.map((user, index) => `<button type="button" class="mention-option${index === 0 ? ' active' : ''}" data-mention-user="${esc(user.userName)}"><strong>${esc(studioFirstName(user))}</strong></button>`).join('');
        box.hidden = false;
        box.querySelectorAll('[data-mention-user]').forEach(button => button.onclick = () => insertMention(textarea, button.dataset.mentionUser));
    }

    function handleMentionKeys(event) {
        const box = document.getElementById('mentionSuggestions');
        if (!box || box.hidden) return;
        const options = [...box.querySelectorAll('.mention-option')];
        if (!options.length) return;
        let current = Math.max(0, options.findIndex(x => x.classList.contains('active')));
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            options[current].classList.remove('active');
            current = event.key === 'ArrowDown' ? (current + 1) % options.length : (current - 1 + options.length) % options.length;
            options[current].classList.add('active');
        } else if (event.key === 'Enter' || event.key === 'Tab') {
            event.preventDefault();
            insertMention(event.target, options[current].dataset.mentionUser);
        } else if (event.key === 'Escape') {
            box.hidden = true;
        }
    }

    function insertMention(textarea, userName) {
        const cursor = textarea.selectionStart;
        const before = textarea.value.slice(0, cursor);
        const after = textarea.value.slice(cursor);
        const replaced = before.replace(/@([A-Za-z0-9._\\-]*)$/, `@${userName} `);
        textarea.value = replaced + after;
        textarea.focus();
        textarea.selectionStart = textarea.selectionEnd = replaced.length;
        const box = document.getElementById('mentionSuggestions');
        if (box) box.hidden = true;
    }

    async function sendWhatsApp() {
        const body = document.getElementById('studioMessageBody')?.value.trim();
        if (!body || !selectedThread) return;
        const response = await fetch(`/api/messages/threads/${selectedThread}/whatsapp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ body })
        });
        if (!response.ok) {
            const detail = await response.text();
            alert(detail || 'The WhatsApp message could not be queued.');
            return;
        }
        document.getElementById('studioMessageBody').value = '';
    }

    async function sendMessage(event) {
        event.preventDefault();const threadId=selectedThread;const body=document.getElementById('studioMessageBody').value.trim();
        if(!body||!threadId)return;const button=event.target.querySelector('[type=submit]');button.disabled=true;
        sendRequestId ||= crypto.randomUUID();
        try{
            const result=await sendUnified({requestId:sendRequestId,threadId,subject:selectedSubject,body,destinationIds:selectedRecipients.map(r=>r.id)},document.getElementById('studioMessageFile').files);
            sendRequestId=null;document.getElementById('studioMessageBody').value='';await openThread(result.threadId);
        }catch(error){document.getElementById('studioSendFeedback').textContent=error.message;}finally{button.disabled=false;}
    }

    function updateUnreadBadge(count) {
        const badge = document.getElementById('messageUnreadBadge');
        if (!badge) return;
        const total = Number.isFinite(Number(count)) ? Math.max(0, Math.trunc(Number(count))) : 0;
        badge.hidden = false;
        badge.textContent = total > 99 ? '99+' : String(total);
        const bell = document.getElementById('notificationButton');
        if (bell) {
            bell.title = `Messages · ${total} unread`;
            bell.setAttribute('aria-label', `Messages, ${total} unread`);
        }
    }

    function showMailboxCount(key,total) {
        const option=document.querySelector('#studioInboxMailbox option[value="'+key+'"]');
        if(option)option.textContent=mailboxes[key]+' ('+total+')';
    }

    let countsLoadedAt=0;
    async function refreshSharedCounts() {
        const selector=document.getElementById('studioInboxMailbox');
        if(!selector || (selector.dataset.loaded && Date.now()-countsLoadedAt<30000))return;
        selector.dataset.loaded='true';
        countsLoadedAt=Date.now();
        for(const key of ['all','workspace','unassigned']){
            if(!selector.isConnected)return;
            try{
                const page=await json('/api/messages/inbox?offset=0&limit=1&unreadOnly=true&mailbox='+key);
                if(selector.isConnected && Number.isSafeInteger(page.total))showMailboxCount(key,page.total);
            }catch{if(selector.isConnected)showMailboxCount(key,'?');}
        }
    }

    async function refreshUnreadCount() {
        const revision = ++unreadRevision;
        try {
            const page = await json('/api/messages/inbox?offset=0&limit=1&unreadOnly=true&mailbox=mine');
            if (revision !== unreadRevision) return;
            if (!Number.isSafeInteger(page?.total) || page.total < 0) throw new Error('Invalid unread total');
            updateUnreadBadge(page.total);
            showMailboxCount('mine',page.total);
            void refreshSharedCounts();
        } catch {
            if (revision !== unreadRevision) return;
            const bell = document.getElementById('notificationButton');
            const badge = document.getElementById('messageUnreadBadge');
            if (badge) { badge.hidden = false; badge.textContent = '?'; }
            if (bell) {
                bell.title = 'Messages · unread count unavailable';
                bell.setAttribute('aria-label', 'Messages, unread count unavailable');
            }
        }
    }

    function handleUnreadChanges(threads) {
        const total = threads.reduce((sum, item) => sum + Number(item.unreadCount || 0), 0);
        if (lastUnreadTotal > 0 && total > lastUnreadTotal) {
            const changed = threads.find(thread => Number(thread.unreadCount || 0) > Number(knownThreadUnread.get(thread.id) || 0));
            const recentlyMentioned = changed && recentMentionThread === changed.id && Date.now() - recentMentionAt < 4000;
            if (changed && selectedThread !== changed.id && !recentlyMentioned) showMessageToast(changed);
        }
        knownThreadUnread = new Map(threads.map(thread => [thread.id, Number(thread.unreadCount || 0)]));
        lastUnreadTotal = total;
    }

    function showMessageToast(thread) {
        showToast('New Studio message', thread.title, `${Number(thread.unreadCount || 1)} unread`, thread.id);
    }

    function showMentionToast(payload) {
        recentMentionThread = payload.threadId;
        recentMentionAt = Date.now();
        const sender = payload.senderUserName ? studioFirstName(payload.senderUserName) : 'A Studio user';
        const preview = String(payload.body || '').replace(/\s+/g, ' ').trim();
        showToast('You were mentioned', sender, preview.length > 110 ? `${preview.slice(0, 107)}…` : preview, payload.threadId);
    }

    function showToast(kicker, title, detail, threadId) {
        let host = document.getElementById('studioMessageToast');
        if (!host) {
            host = document.createElement('button');
            host.id = 'studioMessageToast';
            host.className = 'studio-message-toast';
            document.body.appendChild(host);
        }
        host.innerHTML = `<span class="toast-kicker">${esc(kicker)}</span><strong>${esc(title)}</strong><span>${esc(detail || '')}</span>`;
        host.onclick = async () => { host.classList.remove('show'); await window.studioNavigate('messages'); await openThread(threadId); };
        host.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => host.classList.remove('show'), 7000);
    }

    async function showAwayDigestOnce(attempt = 0) {
        if (sessionStorage.getItem('studio-away-digest-shown') === '1') return;
        let threads;
        try {
            threads = await json('/api/messages/threads');
        } catch {
            // Startup can race authentication/session initialization. Retry briefly instead
            // of silently losing the once-per-session digest.
            if (attempt < 3) setTimeout(() => showAwayDigestOnce(attempt + 1), 1200 * (attempt + 1));
            return;
        }
        const unread = threads
            .filter(x => Number(x.unreadCount || 0) > 0)
            .sort((a,b) => new Date(b.lastMessageAtUtc || b.createdAtUtc || 0) - new Date(a.lastMessageAtUtc || a.createdAtUtc || 0));
        if (!unread.length) { sessionStorage.setItem('studio-away-digest-shown', '1'); return; }

        const digest = await Promise.all(unread.slice(0, 8).map(async thread => {
            let preview = '';
            let sender = '';
            try {
                const messages = await json(`/api/messages/threads/${thread.id}`);
                const latest = Array.isArray(messages) ? messages.at(-1) : null;
                preview = latest?.body || '';
                sender = latest?.senderUserName ? studioFirstName(latest.senderUserName) : '';
            } catch { }
            return { thread, preview, sender };
        }));

        let dialog = document.getElementById('studioAwayDigest');
        if (!dialog) {
            dialog = document.createElement('dialog');
            dialog.id = 'studioAwayDigest';
            dialog.className = 'studio-away-digest';
            document.body.appendChild(dialog);
        }
        const total = unread.reduce((sum, x) => sum + Number(x.unreadCount || 0), 0);
        const remaining = Math.max(0, unread.length - digest.length);
        dialog.innerHTML = `<div class="away-digest-card">
            <div class="away-digest-heading">
                <div class="away-digest-mark" aria-hidden="true">✉</div>
                <div><span class="away-digest-kicker">MESSAGE DIGEST</span><h2>While You Were Away</h2><p>${total} unread message${total === 1 ? '' : 's'} across ${unread.length} conversation${unread.length === 1 ? '' : 's'}.</p></div>
                <button type="button" class="message-dialog-close" aria-label="Close">×</button>
            </div>
            <div class="away-digest-list">${digest.map(({thread,preview,sender}) => `<button type="button" data-away-thread="${thread.id}">
                <span class="away-digest-thread-icon" aria-hidden="true">✉</span>
                <span class="away-digest-copy"><strong>${esc(thread.title || 'Message')}</strong><small>${esc([sender, thread.scopeType].filter(Boolean).join(' · '))}</small>${preview ? `<span>${esc(String(preview).replace(/\s+/g,' ').trim().slice(0,140))}</span>` : ''}</span>
                <span class="away-digest-meta"><b>${thread.unreadCount}</b><small>unread</small></span>
            </button>`).join('')}</div>
            ${remaining ? `<p class="away-digest-more">+${remaining} more unread conversation${remaining === 1 ? '' : 's'}</p>` : ''}
            <div class="away-digest-actions"><button type="button" class="action" id="dismissAwayDigest">Not now</button><button type="button" class="primary" id="openAllStudioMessages">Open Messages</button></div>
        </div>`;
        const close = () => { if (dialog.open) dialog.close(); sessionStorage.setItem('studio-away-digest-shown', '1'); };
        dialog.querySelector('.message-dialog-close').addEventListener('click', close);
        dialog.querySelector('#dismissAwayDigest').addEventListener('click', close);
        dialog.querySelector('#openAllStudioMessages').addEventListener('click', async () => { close(); await window.studioNavigate('messages'); });
        dialog.querySelectorAll('[data-away-thread]').forEach(button => button.addEventListener('click', async () => { const id = button.dataset.awayThread; close(); await window.studioNavigate('messages'); await openThread(id); }));
        dialog.addEventListener('close', () => sessionStorage.setItem('studio-away-digest-shown', '1'), { once: true });
        dialog.showModal();
    }

    async function refreshIfVisible() {
        await refreshUnreadCount();
        try {
            const messagesButton = document.querySelector('[data-view="messages"]');
            if (messagesButton?.classList.contains('active')) {
                if(document.getElementById('studioInboxRows')){if(Date.now()-inboxLastLoad>30000)await loadInbox(false);}else await loadThreads();
                if (selectedThread) await refreshSelectedThread(false);
            } else {
                const threads = await json('/api/messages/threads');
                handleUnreadChanges(threads);
            }
        } catch { }
    }

    async function refreshSelectedThread(markRead) {
        if (!selectedThread) return;
        const currentThread=selectedThread,revision=threadRevision,targetHistory=document.getElementById('studioMessageHistory');
        const [messages,threadAttachments,deliveries] = await Promise.all([json(`/api/messages/threads/${selectedThread}`),json(`/api/messages/threads/${selectedThread}/attachments`).catch(()=>[]),json(`/api/messages/threads/${selectedThread}/deliveries`)]);
        const history = document.getElementById('studioMessageHistory');
        if (history && history===targetHistory && currentThread===selectedThread && revision===threadRevision) {
            history.innerHTML = messages.map(message=>renderMessage(message,threadAttachments,deliveries)).join('');
            syncInboxDisclosures();
            bindEmailClassification(history,()=>openThread(currentThread));
            history.querySelectorAll('[data-retry-routing]').forEach(button=>button.onclick=()=>retryRouting(button.dataset.retryRouting));
            history.querySelectorAll('[data-retry-delivery]').forEach(button=>button.onclick=()=>retryDelivery(button.dataset.retryDelivery,button.dataset.uncertain==='true'));
            history.scrollTop = history.scrollHeight;
        }
        if (markRead) {
            await fetch(`/api/messages/threads/${selectedThread}/read`, { method: 'POST' });
            await loadThreads();
        }
    }

    function startRefresh() {
        if (refreshTimer) clearInterval(refreshTimer);
        refreshTimer = setInterval(refreshIfVisible, 5000);
    }

    async function connectRealtime() {
        clearTimeout(realtimeReconnectTimer);
        if (realtimeSocket && (realtimeSocket.readyState === WebSocket.OPEN || realtimeSocket.readyState === WebSocket.CONNECTING)) return;
        try {
            const response = await fetch('/hubs/messages/negotiate?negotiateVersion=1', { method: 'POST', credentials: 'same-origin' });
            if (!response.ok) throw new Error(`SignalR negotiate failed (${response.status}).`);
            const negotiation = await response.json();
            const token = negotiation.connectionToken || negotiation.connectionId;
            if (!token) throw new Error('SignalR negotiate did not return a connection token.');
            const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
            const socket = new WebSocket(`${scheme}//${location.host}/hubs/messages?id=${encodeURIComponent(token)}`);
            realtimeSocket = socket;
            realtimeHandshakeComplete = false;
            socket.onopen = () => {
                socket.send(JSON.stringify({ protocol: 'json', version: 1 }) + signalRRecordSeparator);
            };
            socket.onmessage = event => handleRealtimeFrames(String(event.data || ''));
            socket.onerror = () => { try { socket.close(); } catch { } };
            socket.onclose = () => {
                if (realtimeSocket === socket) realtimeSocket = null;
                realtimeHandshakeComplete = false;
                joinedRealtimeThread = null;
                realtimeReconnectTimer = setTimeout(connectRealtime, 3000);
            };
        } catch {
            realtimeSocket = null;
            realtimeHandshakeComplete = false;
            realtimeReconnectTimer = setTimeout(connectRealtime, 5000);
        }
    }

    function handleRealtimeFrames(payload) {
        for (const frame of payload.split(signalRRecordSeparator)) {
            if (!frame.trim()) continue;
            let message;
            try { message = JSON.parse(frame); } catch { continue; }

            if (!realtimeHandshakeComplete) {
                if (message.error) {
                    try { realtimeSocket?.close(); } catch { }
                    return;
                }
                if (message.type === undefined) {
                    realtimeHandshakeComplete = true;
                    joinedRealtimeThread = null;
                    if (selectedThread) joinRealtimeThread(selectedThread, null);
                    continue;
                }
                continue;
            }

            if (message.type !== 1 || !message.target) continue;
            const target = String(message.target).toLowerCase();
            const value = Array.isArray(message.arguments) ? message.arguments[0] : null;
            if (target === 'mentionreceived' && value) {
                showMentionToast(value);
                refreshIfVisible();
            } else if (target === 'threadchanged') {
                const threadId = value;
                if (selectedThread && threadId === selectedThread) refreshSelectedThread(true);
                else refreshIfVisible();
            } else if (target === 'messagereceived' && value && selectedThread && value.threadId === selectedThread) {
                refreshSelectedThread(true);
            }
        }
    }

    function invokeHub(target, args) {
        if (!realtimeSocket || realtimeSocket.readyState !== WebSocket.OPEN || !realtimeHandshakeComplete) return false;
        realtimeSocket.send(JSON.stringify({
            type: 1,
            invocationId: String(++realtimeInvocationId),
            target,
            arguments: args || []
        }) + signalRRecordSeparator);
        return true;
    }

    async function joinRealtimeThread(threadId, previousThread) {
        if (previousThread && previousThread !== threadId && joinedRealtimeThread === previousThread) {
            invokeHub('LeaveThread', [previousThread]);
            joinedRealtimeThread = null;
        }
        if (joinedRealtimeThread === threadId) return;
        if (invokeHub('JoinThread', [threadId])) joinedRealtimeThread = threadId;
    }

    window.openStudioWorkspaceMessages = async function(workspaceId) {
        await window.studioNavigate('messages');
        const thread = await json(`/api/messages/threads/Workspace/${workspaceId}`, { method: 'POST' });
        await openThread(thread.id);
    };

    function resetInbox(category) {
        clearTimeout(inboxSearchTimer);
        mailbox=category;
        inboxFilter='';inboxQuery='';inboxUnreadOnly=false;inboxOffset=0;
    }
    window.openStudioMyMessages = async function() {
        resetInbox('mine');
        await window.studioNavigate('messages');
    };

    // Open the exact inbox message from a preview, not merely its containing thread.
    window.openStudioInboxMessage = async function(threadId,messageId,jobId,kind,category) {
        if(!threadId || !messageId) throw new Error('Message reference is unavailable.');
        resetInbox(category||'all');
        await window.studioNavigate('messages');
        if(jobId||kind==='SystemMessage') {
            inboxFilter=jobId||'';
            if(kind==='SystemMessage'){inboxQuery='';document.getElementById('studioInboxSearch').value='';}
            document.getElementById('studioInboxAll').checked=true;
            inboxUnreadOnly=false;
            inboxOffset=0;
            await loadInbox(true);
        }
        await selectInboxMessage(threadId,messageId,kind);
    };

    window.openStudioJobMessages = async function(jobId) {
        await window.studioNavigate('messages');
        const thread = await json(`/api/messages/threads/Job/${jobId}`, { method: 'POST' });
        await openThread(thread.id);
    };

    installNavigation();
    startRefresh();
    void refreshIfVisible();
    connectRealtime();
    // Give authentication and the initial shell a moment to settle, then show the digest once.
    setTimeout(() => showAwayDigestOnce(), 450);
})();






