function messageFirstName(author, people, fallback = 'Team member', loginOnly = false) {
    const value = String(author || '').trim();
    if (!value) return fallback;
    const match = people.find(p => [p.userName, p.displayName].some(n => String(n || '').toLowerCase() === value.toLowerCase()));
    return studioFirstName(match || value);
}
function mergeJobMessages(teamMessages, clientMessages) {
    return [
        ...teamMessages.map(m => ({ id: 'team-' + m.id, sourceId:m.id, sourceKind:'JobMessage', author: m.senderUserName, body: m.body, at: m.createdAtUtc, client: false, loginOnly: true })),
        ...clientMessages.map(m => ({ id: 'client-' + m.id, sourceId:m.id, sourceKind:'ConversationMessage', author: m.author, body: m.body, at: m.createdAt, client: m.visibility.toLowerCase() !== 'internal' }))
    ].sort((a, b) => new Date(a.at) - new Date(b.at) || a.id.localeCompare(b.id));
}
// Workspace -> job -> messages. Workspace discussions and membership stay in context.
(() => {
    const conversationView = document.getElementById('conversationView');
    let revision = 0;
    let disposeJobView = () => {};
    let selectedJob = null;
    const display = () => { conversationView.classList.remove('hidden'); genericView.classList.add('hidden'); document.body.dataset.studioView='workspaces'; };
    async function selectWorkspaceView(id, name) {
        const workspace = workspaceCache.find(x => String(x.id) === String(id));
        if (!workspace?.permissions?.accessWorkspace || !workspace.permissions.view) return window.StudioAccess.page({title:'this workspace'});
        const version=++revision;
        disposeJobView();disposeJobView=()=>{};
        selectedWorkspace = workspace.id; selectedJob = null; selectedConversation = null;
        currentWorkspacePermissions = workspace.permissions;
        workspaceTitle.textContent = name || workspace.name;
        // Workspace selection uses the same Jobs renderer, scoped to this workspace.
        // Do not render the old split-pane list before navigating.
        await window.studioOpenJobs(workspace.id);
        if(version!==revision || document.body.dataset.studioView!=='jobs')return;
        window.studioRememberView?.({view:'jobs',workspaceId:workspace.id,jobId:null});
        window.studioSetBreadcrumb?.([
            {label:'Today',view:'today'},
            {label:'Workspaces',view:'workspaces'},
            {label:name || workspace.name,view:'jobs',workspaceId:workspace.id}
        ]);
    }
    async function loadWorkspaceConversations() {
        if (selectedWorkspace) {
            const workspace = workspaceCache.find(x => String(x.id) === String(selectedWorkspace));
            return selectWorkspaceView(selectedWorkspace, workspace?.name);
        }
        return window.studioOpenJobs('');
    }
    window.StudioWorkspace={select:selectWorkspaceView,load:loadWorkspaceConversations,invalidate(){revision++;disposeJobView();disposeJobView=()=>{};}};
    window.openWorkspaceJob = async function(id,options={}) {
        if(window.studioSignedInUserReady)await window.studioSignedInUserReady;
        if(window.StudioAccess?.pending())return window.studioNavigate('access-pending');
        if(!options.navigationRecorded)window.studioBeginJobNavigation?.(id,options);
        const version=beginJobLoading();
        try {
            const [job]=await Promise.all([
                json('/api/jobs/'+id),
                workspaceCache.length?Promise.resolve():loadWorkspaces()
            ]);
            if(!currentJobOpening(version))return;
            await showJobMessages(job,version);
        } catch(error) { jobLoadFailed(error,version,()=>window.openWorkspaceJob(id)); }
    };
    function currentJobOpening(version) {
        return version===revision && !conversationView.classList.contains('hidden') && document.body.dataset.studioView==='workspaces';
    }
    function beginJobLoading(job) {
        const version=++revision;
        delete detailPane.dataset.mediaCount;delete detailPane.dataset.subjectCount;delete detailPane.dataset.productionEnabled;delete detailPane.dataset.editEnabled;delete detailPane.dataset.readyEnabled;
        disposeJobView();disposeJobView=()=>{};
        selectedJob=null;selectedConversation=null;
        detailPane.dataset.jobId = job?.id || '';
        display();
        detailPane.classList.remove('empty');
        detailPane.classList.add('job-reading-view','job-detail-page');
        detailPane.setAttribute('aria-busy','true');
        conversationView.classList.add('has-open-job');
        detailPane.innerHTML=`<header class="job-detail-heading"><div class="job-detail-title"><h1>${esc(job?.title||'Job Details')}</h1><p role="status">Loading job…</p></div></header><div></div><div class="job-detail-board"><div class="job-detail-center"><section class="job-center-panel"><p role="status">Loading job information and messages…</p></section></div></div>`;
        window.dispatchEvent(new CustomEvent('studio-job-view-changed'));
        return version;
    }
    function jobLoadFailed(error,version,retry) {
        if(!currentJobOpening(version))return;
        detailPane.removeAttribute('aria-busy');
        if(error?.status===403){window.StudioAccess.page({title:'this job'});return;}
        if(error?.status===401){window.location.replace('/login');return;}
        detailPane.innerHTML=`<header class="job-detail-heading"><div class="job-detail-title"><h1>${esc(selectedJob?.title||'Job Details')}</h1><p role="status">Unable to load job</p></div></header><div class="job-detail-center"><section class="job-center-panel"><p role="alert">${esc(error.message||String(error))}</p><button type="button" class="action">Retry</button></section></div>`;
        detailPane.querySelector('button').onclick=retry;
    }
    async function showJobMessages(job,version=beginJobLoading(job)) {
        if(!currentJobOpening(version))return;
        selectedWorkspace=job.workspaceId;
        detailPane.dataset.jobId = job.id;
        const workspace=workspaceCache.find(item=>String(item.id)===String(job.workspaceId));
        currentWorkspacePermissions=workspace?.permissions||{};
        workspaceTitle.textContent=workspace?.name||'Workspace';
        window.studioRememberView?.({view:'workspaces',workspaceId:job.workspaceId,jobId:job.id});
        window.studioSetBreadcrumb?.([
            {label:'Workspaces',view:'workspaces'},
            {label:workspace?.name||'Workspace',view:'workspaces',workspaceId:job.workspaceId},
            {label:job.title||'Job'}
        ]);
        selectedJob = job;
        detailPane.querySelector('.job-detail-title h1').textContent=job.title||'Job Details';
        conversationList.querySelectorAll('[data-job]').forEach(row => row.classList.toggle('active', row.dataset.job === job.id));
        try { await thread('Job', job.id, version); }
        catch(error) { jobLoadFailed(error,version,()=>window.openWorkspaceJob(job.id)); }
    }
    async function thread(scope, scopeId, version) {
        const job = scope === 'Job' ? selectedJob : null;
        const value = await json(`/api/messages/threads/${scope}/${scopeId}`, { method:'POST' });
        if (version !== revision || (job && !currentJobOpening(version))) return;
        const messages = await json(`/api/messages/threads/${value.id}?count=500`);
        if (version !== revision || (job && !currentJobOpening(version))) return;
        let conversation = null, identities = [], clientNotice = '';
        if (job) {
            const response = await fetch('/api/conversations/' + job.conversationId);
            if (response.ok) {
                conversation = await response.json();
                if (String(conversation.channel).toLowerCase() === 'email') {
                    const senderResponse = await fetch(`/api/conversations/${job.conversationId}/sending-identities`);
                    if (senderResponse.ok) identities = (await senderResponse.json()).identities || [];
                    else clientNotice = 'Sending identities unavailable. You can still post internal messages.';
                }
            } else clientNotice = response.status === 403 ? 'Client messages are restricted by your permissions.' : 'Client messages could not be loaded. Refresh to retry.';
        }
        if (version !== revision || (job && !currentJobOpening(version))) return;
        const people = [];
        if (job) {
            const responses = await Promise.allSettled([
                json(`/api/workspaces/${job.workspaceId}/directory`), json('/api/auth/me')
            ]);
            if (responses[0].status === 'fulfilled') people.push(...responses[0].value);
            if (responses[1].status === 'fulfilled') people.push(responses[1].value.user || responses[1].value);
            studioRememberPeople(people);
        }
        if (version !== revision || (job && !currentJobOpening(version))) return;
        const combined = mergeJobMessages(messages, conversation?.messages || []);
        disposeJobView();disposeJobView=()=>{};
        detailPane.classList.remove('empty');
        detailPane.removeAttribute('aria-busy');
        detailPane.innerHTML = `<div class="detail-header"><div><h1>${esc(job?.title || 'Workspace messages')}</h1><p>${job ? 'Job discussion and client correspondence' : 'Shared with the workspace team'}</p></div></div><div id="combinedJobMessages" class="messages" aria-live="polite"></div><form id="hierarchyCompose" class="composer"><label for="hierarchyBody">${job ? 'Write a message' : 'Message the entire workspace'}</label><div class="reply-textbox-shell"><textarea id="hierarchyBody" placeholder="Write a message…" required maxlength="10000"></textarea>${job ? `<label class="reply-paperclip" title="Attach document" aria-label="Attach document"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21.4 11.6 12 21a6 6 0 0 1-8.5-8.5l9.9-9.9a4 4 0 0 1 5.7 5.7l-10 10a2 2 0 0 1-2.8-2.8l9.2-9.2"/></svg><input type="file" data-message-file hidden></label>` : ``}</div><div class="send-split"><button class="primary" type="submit">${job ? 'Reply' : 'Send message'}</button>${job ? `<select id="jobSendingIdentity" aria-label="Reply identity" title="Choose how to reply"><option value="Workspace" ${conversation && (String(conversation.channel).toLowerCase() !== 'email' || identities.some(i => i.type === 'Workspace')) ? '' : 'disabled'}>Reply</option><option value="Internal">Reply as internal note</option><option value="Self" ${identities.some(i => i.type === 'Self') ? '' : 'disabled'}>Reply as myself${identities.some(i => i.type === 'Self') ? '' : ' (unavailable)'}</option></select>` : ''}</div><p class="muted">${esc(clientNotice)}</p><p id="hierarchyError" role="alert"></p></form>`;
        const messageList=detailPane.querySelector('#combinedJobMessages'),messageForm=detailPane.querySelector('#hierarchyCompose');
        const renderMessages = () => {
            const visible = combined;
            messageList.innerHTML = visible.map(m => `<article class="message ${m.client ? 'client-exchange' : 'internal-discussion'}" data-message-id="${esc(m.sourceId||'')}"><span class="message-avatar" aria-hidden="true">${esc(messageFirstName(m.author, people, m.client ? "Client" : "Team member", m.loginOnly).slice(0,1))}</span><div class="message-content"><div class="message-head"><strong>${esc(messageFirstName(m.author, people, m.client ? 'Client' : 'Team member', m.loginOnly))}</strong> <time datetime="${esc(m.at)}" title="${esc(new Date(m.at).toLocaleString())}">${esc(new Date(m.at).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'}))}</time>${m.client ? '<span class="message-kind">Client</span>' : ''}</div><p style="white-space:pre-wrap">${StudioEmailBody.renderLinks(m.body)}</p></div></article>`).join('') || '<p>No messages to display.</p>';
        };
        renderMessages();
        const sender = document.getElementById('jobSendingIdentity');
        const canSend = () => !job || sender?.value === 'Internal' || (!!conversation && (String(conversation.channel).toLowerCase() !== 'email' ? sender?.value === 'Workspace' : identities.some(i => i.type === sender?.value)));
        const syncSend = () => {
            const button = messageForm.querySelector('button');
            button.textContent = !job ? 'Send message' : sender?.value === 'Internal' ? 'Send internal note' : sender?.value === 'Self' ? 'Send as myself' : 'Send Message';
            button.disabled = !canSend();
        };
        if(sender) { sender.value = 'Workspace'; sender.onchange = syncSend; }
        syncSend();
        if (scope === 'Job') {
            detailPane.classList.add('job-reading-view','job-detail-page');
            conversationView.classList.add('has-open-job');
            let disposed=false,taskDialog=null,messageDialog=null;
            const current=()=>!disposed && version===revision && selectedJob?.id===job.id && detailPane.classList.contains('job-detail-page') && !conversationView.classList.contains('hidden');
            const header=detailPane.querySelector('.detail-header');
            header.className='job-detail-heading';
            const eventDate=job.eventDate?new Date(job.eventDate.includes('T')?job.eventDate:job.eventDate+'T12:00:00').toLocaleDateString('en-US',{weekday:'short',month:'short',day:'2-digit',year:'numeric'}).replaceAll(',',''):'Needs scheduling';
            const clientName=job.linkedClientName||job.clientName||'Not linked';
            const jobType=job.jobType||job.type||'Photography';
            const attendingRole=job.attendingJobRole||job.assignedRole||'Photographer';
            header.innerHTML=`<div class="job-detail-title jd-job-identity">
                    <div class="jd-job-name-stack">
                    <button type="button" class="jd-job-name-toggle" aria-expanded="false" aria-controls="jobIdentityMenu" title="Show job details"><svg class="jd-job-name-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="18" height="13" rx="2"></rect><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12h18m-11 0v2h4v-2"></path></svg><span class="jd-job-name-text">${esc(job.title)}</span><span class="jd-job-name-chevron" aria-hidden="true">⌄</span></button>
                    <div class="jd-job-action-summary"><div class="jd-next-action" aria-label="Next job action"></div><dl class="jd-action-due" aria-label="Next action responsibility and due date"><div><dt>Responsible Person</dt><dd data-job-responsible>Loading…</dd></div><div><dt>Due date</dt><dd><time data-job-action-due>Loading…</time><div data-job-action-edit></div></dd></div></dl></div>
                    <div id="jobIdentityMenu" class="jd-job-identity-menu" role="region" aria-label="Job details" hidden>
                        <dl>
                            <div><dt>Client</dt><dd>${esc(clientName)}</dd></div>
                            <div><dt>Job Owner</dt><dd data-job-owner>${esc(job.jobLead?studioFirstName(job.jobLead):'Unassigned')}</dd></div>
                            <div><dt>Job Type</dt><dd>${esc(jobType)}</dd></div>
                            <div><dt>Event Date</dt><dd>${esc(eventDate)}</dd></div>
                            <div><dt>Location</dt><dd data-job-location>Loading…</dd></div>
                            <div><dt>Attending Job Role</dt><dd>${esc(attendingRole)}</dd></div>
                        </dl>
                    </div>
                    </div>
                </div>
                <div class="jd-flow-overview"><div class="jd-workflow-track" aria-label="Job workflow" aria-live="polite"><dl class="jd-job-stage-meta"><div><dt>Current Job Stage</dt><dd><span class="jd-status-pill jd-status-label">${esc(job.status)}</span></dd></div><div><dt>Time in Stage</dt><dd data-stage-age>Loading…</dd></div></dl></div></div>
                <div class="jd-job-status"><small>${job.jobCode||job.code?'Job Code · '+esc(job.jobCode||job.code):''}</small></div>
                <div class="jd-workflow-caption" hidden><span data-job-blocked></span></div>`;
            const identityToggle=header.querySelector('.jd-job-name-toggle'),identityMenu=header.querySelector('.jd-job-identity-menu');
            const setIdentityOpen=open=>{
                identityToggle.setAttribute('aria-expanded',String(open));
                identityToggle.title=open?'Hide job details':'Show job details';
                identityMenu.hidden=!open;
            };
            identityToggle.onclick=()=>setIdentityOpen(identityToggle.getAttribute('aria-expanded')!=='true');
            header.addEventListener('click',event=>{
                if(identityToggle.getAttribute('aria-expanded')==='true'&&!event.target.closest('.jd-job-identity'))setIdentityOpen(false);
            });
            header.addEventListener('keydown',event=>{
                if(event.key==='Escape'&&identityToggle.getAttribute('aria-expanded')==='true'){
                    event.preventDefault();setIdentityOpen(false);identityToggle.focus();
                }
            });
            const board=document.createElement('div');board.className='job-detail-board';
            const center=document.createElement('div');center.className='job-detail-center';
            const panels={},contents={};
            for(const [name,title] of [['media','All Media'],['subjects','Subjects']]){
                const panel=document.createElement('section');panel.className='jd-panel job-'+name+'-section';panel.id='jobDetail-'+name;panel.hidden=name!=='media';
                panel.innerHTML=(name==='media'?'':`<header class="jd-card-heading"><h2>${title}</h2>${name==='subjects'?'<div><button type="button" class="jd-link" data-job-media>← Media</button><button type="button" class="jd-link" data-job-add-subject hidden>＋ Add Subject</button></div>':''}</header>`)+`<div class="job-${name}-content"></div>`;
                panels[name]=panel;contents[name]=panel.querySelector('.job-'+name+'-content');center.append(panel);
            }

            const messagesPanel=messageList,composer=messageForm;
            const messageCard=StudioMessageCard.create({id:'jobDetailMessages',title:'Messages',attributes:'data-message-job-id="'+esc(job.id)+'"',actions:'<button type="button" data-message-search aria-label="Search messages">⌕</button><button type="button" data-message-more aria-label="Show all messages">⋮</button>'});
            const messageHeader=messageCard.querySelector('.smc-header');
            messageCard.querySelector('.smc-feed').append(messagesPanel);
            messageCard.querySelector('.smc-content').append(composer);
            StudioMessageCard.bind(messageCard);
            const attention=document.createElement('div');attention.className='studio-job-attention-details';
            attention.innerHTML='<div class="jd-attention-items"><p role="status">Loading workflow…</p></div><button type="button" class="jd-link" data-view-workflow>View workflow →</button>';
            const openJobConversation=()=>{
                if(messageDialog?.open){messageDialog.focus();return;}
                const trigger=document.activeElement;
                messageDialog=studioDialog('Job Messages & Notes','');
                messageDialog.classList.add('jd-messages-dialog');
                messageDialog.querySelector('.studio-dialog-body').append(messageCard);
                messageDialog.addEventListener('close',()=>{messageDialog=null;if(current()&&trigger?.isConnected)trigger.focus();},{once:true});
            };
            window.studioShellSetOverview?.(`<section class="mw-list-panel studio-context-card studio-overview-rail" data-rail-card="overview"><header><h2>Overview</h2></header><div class="workspace-summary-row"><span>Status</span><strong data-job-overview-status>${esc(job.status || 'Not set')}</strong></div><div class="workspace-summary-row"><span>Time in Stage</span><strong data-job-overview-age>Loading…</strong></div><div class="workspace-summary-row"><span>Next Action</span><strong data-job-overview-action>Loading…</strong></div></section>`,'job-detail');
            window.studioShellMountAttention?.(attention,'job-detail');
            const brief=document.createElement('section');brief.className='jd-job-brief';
            const finished=document.createElement('section');finished.className='jd-job-workflow-actions';finished.dataset.jobFinished='';finished.setAttribute('aria-label','Workflow actions');finished.hidden=true;
            center.prepend(brief,finished);
            board.append(center);detailPane.append(board);
            void window.StudioJobBrief?.mount(job,brief,current);
            const makeDrawer=(key,title)=>{
                const drawer=document.createElement('aside');drawer.id='job'+key+'Drawer';drawer.className='jd-footer-drawer';drawer.setAttribute('aria-labelledby','job'+key+'Title');drawer.setAttribute('aria-hidden','true');drawer.setAttribute('inert','');
                drawer.innerHTML=`<header class="jd-card-heading"><h2 id="job${key}Title">${title}</h2><button type="button" class="jd-link" data-close-drawer aria-label="Close ${title}">×</button></header><div class="jd-footer-drawer-content"></div>`;
                detailPane.append(drawer);return {get toggle(){return document.querySelector('[data-job-action="activity"]');},drawer,host:drawer.querySelector('.jd-footer-drawer-content')};
            };
            const activityView=makeDrawer('Activity','Activity History');
            const drawerViews=[activityView];
            contents.activity=activityView.host;

            const loaded=new Set(),pending=new Map();
            let stageTiming,finishedKey,disposeFinished=()=>{};
            const refreshLocation=async()=>{
                try{
                    const schedules=await json('/api/schedule/entries?jobId='+job.id+'&from='+encodeURIComponent(new Date(Date.now()-31536000000).toISOString())+'&to='+encodeURIComponent(new Date(Date.now()+94608000000).toISOString()));
                    if(current()){const field=header.querySelector('[data-job-location]');field.textContent=schedules.find(s=>s.status!=='Cancelled'&&s.location)?.location||'Not scheduled';field.title=field.textContent;}
                }catch(error){if(current()){const field=header.querySelector('[data-job-location]');field.textContent='Unavailable';field.title=field.textContent;}}
            };
            const loadPanel=(name,force=false)=>{
                if(pending.has(name))return pending.get(name);
                if(loaded.has(name)&&!force)return Promise.resolve(true);
                const host=contents[name],requestDialog=taskDialog;
                const requestCurrent=()=>current()&&(name!=='tasks'||(taskDialog===requestDialog&&requestDialog?.open));
                if(name==='media'&&host.studioJobMedia)return host.studioJobMedia.reload();
                host.innerHTML='<p role="status">Loading…</p>';
                const request=(async()=>{
                    try{
                        if(name==='media')await window.StudioJobDetails.media(job,host,null,current,(mediaCount,subjectCount,permissions)=>{detailPane.dataset.productionEnabled=String(!!permissions.manageProduction);detailPane.dataset.editEnabled=String(!!permissions.editJob);detailPane.dataset.mediaCount=mediaCount;detailPane.dataset.subjectCount=subjectCount;window.dispatchEvent(new CustomEvent('studio-job-view-changed'));},stageTiming?.data?.stage||job.status);
                        else await renderJobTab(name,job,host,requestCurrent,()=>loadPanel(name,true));
                        if(!requestCurrent())return false;
                        loaded.add(name);
                        if(name==='subjects')panels.subjects.querySelector('[data-job-add-subject]').hidden=!host.querySelector('#addJobSubject');
                        return true;
                    }catch(error){
                        if(requestCurrent()){
                            if(error?.status===403){window.StudioAccess.render(host,{kind:'section',title:name==='subjects'?'this Session Plan':'this section'});return false;}
                            host.innerHTML='<p role="alert"></p><button type="button" class="action">Retry</button>';
                            host.querySelector('p').textContent=error.message||String(error);
                            host.querySelector('button').onclick=()=>loadPanel(name,true);
                        }
                        return false;
                    }finally{if(pending.get(name)===request)pending.delete(name);}
                })();pending.set(name,request);return request;
            };
            const openTasks=async event=>{
                if(taskDialog?.open){taskDialog.focus();return;}
                const trigger=event?.currentTarget||document.activeElement;
                const dialog=studioDialog('Tasks','<div class="job-tasks-content"></div>');dialog.classList.add('jd-tasks-dialog');taskDialog=dialog;contents.tasks=dialog.querySelector('.job-tasks-content');
                dialog.addEventListener('close',()=>{if(taskDialog===dialog){taskDialog=null;loaded.delete('tasks');pending.delete('tasks');if(current()){if(trigger?.isConnected&&trigger!==document.body)trigger.focus();else contents.media.querySelector('[data-job-tasks]')?.focus();}}}, {once:true});
                await loadPanel('tasks',true);
            };
            const closeDrawer=(view,restoreFocus=false)=>{view.drawer.classList.remove('is-open');view.drawer.setAttribute('aria-hidden','true');view.drawer.setAttribute('inert','');view.toggle?.setAttribute('aria-expanded','false');if(restoreFocus)view.toggle?.focus();};
            const openDrawer=async(view,load)=>{
                drawerViews.filter(other=>other!==view).forEach(other=>closeDrawer(other));
                view.drawer.style.setProperty('--jd-drawer-bottom',(document.getElementById('studioShellFooter').getBoundingClientRect().height||32)+'px');
                view.drawer.classList.add('is-open');view.drawer.setAttribute('aria-hidden','false');view.drawer.removeAttribute('inert');view.toggle?.setAttribute('aria-expanded','true');view.toggle?.setAttribute('aria-controls',view.drawer.id);view.drawer.querySelector('[data-close-drawer]').focus();await load();
            };
            for(const view of drawerViews){
                view.drawer.querySelector('[data-close-drawer]').onclick=()=>closeDrawer(view,true);
                view.drawer.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeDrawer(view,true);}});
            }
            const dismissDrawers=event=>{for(const view of drawerViews)if(view.drawer.classList.contains('is-open')&&!view.drawer.contains(event.target)&&!view.toggle?.contains(event.target))closeDrawer(view);};
            document.addEventListener('pointerdown',dismissDrawers);
            const selectPanel=async name=>{
                if(name==='tasks')return openTasks();
                if(name==='activity')return openDrawer(activityView,()=>loadPanel('activity',true));
                if(name==='messages'){
                    openJobConversation();StudioMessageCard.setMode(messageCard,'messages');composer.querySelector('textarea').focus();return;
                }
                for(const [key,panel] of Object.entries(panels))panel.hidden=key!==name;
                await loadPanel(name);
            };
            panels.subjects.querySelector('[data-job-media]').onclick=()=>selectPanel('media');
            contents.media.studioOpenTasks=openTasks;
            contents.media.studioOpenSubjects=()=>selectPanel('subjects');
            panels.media.dataset.jobTab='gallery';
            // Subject photo/roster links use this page-owned callback, never a global DOM lookup.
            contents.subjects.studioOpenMedia=async()=>{await selectPanel('media');return loadPanel('media',true);};
            panels.subjects.querySelector('[data-job-add-subject]').onclick=()=>contents.subjects.querySelector('#addJobSubject')?.click();
            contents.subjects.studioImportRoster=async()=>{await selectPanel('media');return contents.media.studioJobMedia?.importRoster();};
            const handleAction=async event=>{
                if(!current())return;
                try{
                    const action=event.detail?.action;
                    if(action==='upload'){await selectPanel('media');contents.media.studioJobMedia?.upload();}
                    if(action==='activity')await selectPanel('activity');
                    if(action==='messages')await selectPanel('messages');
                    if(action==='subject'){await selectPanel('subjects');contents.subjects.querySelector('#addJobSubject')?.click();}
                    if(action==='task'){await selectPanel('tasks');contents.tasks.querySelector('form input')?.focus();}
                    if(action==='edit')await openJobDetailsEditor(job);
                    if(action==='workflow')openGraphAction();
                    if(action==='template-workflow')openGraphAction();
                    if(action==='reminders')await window.StudioClientReminders.open(job.id);
                }catch(error){alert(error.message||String(error));}
            };
            window.addEventListener('studio-job-action',handleAction);
            attention.querySelector('[data-view-workflow]').onclick=()=>openGraphAction();
            messageHeader.querySelector('[data-message-search]').onclick=()=>{StudioMessageCard.setMode(messageCard,'messages');const term=prompt('Search this conversation');if(term===null)return;messagesPanel.querySelectorAll('.message').forEach(row=>row.hidden=!!term&&!row.textContent.toLowerCase().includes(term.toLowerCase()));};
            messageHeader.querySelector('[data-message-more]').onclick=()=>{StudioMessageCard.setMode(messageCard,'messages');messagesPanel.querySelectorAll('.message').forEach(row=>row.hidden=false);composer.querySelector('textarea').focus();};

            let workflow=null,workflowRequest=0,timingRequest=0,currentNextAction;
            stageTiming=null;
            const syncFinishedWork=snapshot=>{
                const stage=snapshot?.data?.stage;
                const visible=stage==='Active Production'||stage==='Awaiting Approval';
                const key=visible?JSON.stringify([stage,snapshot.data.revision,snapshot.canReview,snapshot.canRecover,snapshot.productionBlocker]):null;
                if(key===finishedKey)return;
                finishedKey=key;disposeFinished();finished.replaceChildren();finished.hidden=!visible;
                if(visible)disposeFinished=StudioJobDetails.mountFinishedWork(finished,job,current,{inline:true,initialView:snapshot});
            };
            const updateAge=()=>{
                header.querySelector('[data-stage-age]').textContent=stageTiming===null?'Loading…':StudioJobDetails.stageAge(stageTiming);
                const stage=stageTiming?.data?.stage;
                if(stage){
                    const pill=header.querySelector('.jd-status-pill');
                    pill.textContent=stage;
                    pill.title=stage;
                    const overviewStage=document.querySelector('#studioPageContext [data-job-overview-status]');
                    if(overviewStage)overviewStage.textContent=stage;
                }
                document.querySelectorAll('[data-job-overview-age]').forEach(age=>age.textContent=header.querySelector('[data-stage-age]').textContent);
                const next=document.querySelector('#studioPageContext [data-job-overview-action]');
                if(next)next.textContent=currentNextAction===undefined?'Loading…':currentNextAction?.action.title||'No outstanding action';
            };
            const refreshTiming=async()=>{
                const request=++timingRequest,controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),20000);
                try{
                    const snapshot=await json('/api/jobs/'+job.id+'/connected-workflow',{signal:controller.signal});
                    if(!current()||request!==timingRequest)return;
                    stageTiming=snapshot||{};updateAge();syncFinishedWork(snapshot);
                    if(snapshot?.data?.stage)void contents.media.studioJobMedia?.setStage(snapshot.data.stage);
                }catch(error){if(current()&&request===timingRequest){stageTiming={};updateAge();}}
                finally{clearTimeout(timeout);}
            };
            const openGraphAction=nodeId=>{const task=workflow?.tasks?.find(item=>item.nodeId===nodeId);window.StudioJobGraph.launchTask(job.id,task?.id).catch(error=>console.error('[Studio Job Details] Could not launch next action',error));};
            const refreshWorkflow=async()=>{
                void refreshTiming();
                const request=++workflowRequest;
                const controller=new AbortController();
                const timeout=setTimeout(()=>controller.abort(),20000);
                try{
                    const graphView=await json('/api/jobs/'+job.id+'/workflow-graph',{signal:controller.signal});
                    if(!current()||request!==workflowRequest)return;
                    workflow=graphView;
                    const action=window.StudioJobDetails.workflowAction(graphView),task=action?.task;
                    StudioJobWorkflowDisplay.render(header.querySelector('.jd-workflow-track'),graphView);
                    let nextRow=null;if(window.StudioNextActions){nextRow=await StudioNextActions.get('job',job.id);if(!current()||request!==workflowRequest)return;currentNextAction=nextRow;StudioNextActions.mount(header.querySelector('.jd-next-action'),nextRow,{compact:true,showResponsibility:false,showDue:false,editHost:header.querySelector('[data-job-action-edit]'),inlineFinished:finished});}
                    header.querySelector('[data-job-responsible]').textContent=window.StudioNextActions?(nextRow?.assignedTo||'Unassigned'):'Unavailable';
                    const dueField=header.querySelector('[data-job-action-due]'),dueDate=nextRow?.dueAtUtc?new Date(nextRow.dueAtUtc):null,validDue=dueDate&&Number.isFinite(dueDate.getTime());
                    dueField.textContent=!window.StudioNextActions?'Unavailable':!nextRow?'Not applicable':validDue?dueDate.toLocaleDateString('en-JM',{timeZone:'America/Jamaica',day:'numeric',month:'short',year:'numeric'}):'No due date';
                    if(validDue)dueField.setAttribute('datetime',dueDate.toISOString());else dueField.removeAttribute('datetime');
                    const overdue=validDue&&StudioNextActions.due(nextRow).overdue;dueField.classList.toggle('is-overdue',!!overdue);dueField.title=overdue?'Overdue':'';
                    header.querySelector('.jd-status-pill').textContent=stageTiming?.data?.stage||job.status||'Workflow unavailable';
                    header.querySelector('.jd-status-pill').title=header.querySelector('.jd-status-pill').textContent;
                    header.querySelector('[data-job-owner]').textContent=job.jobLead?studioFirstName(job.jobLead):'Unassigned';
                    const blocked=action?.status==='Blocked'?task?.reason||'A workflow prerequisite is blocking this task.':'';
                    header.querySelector('[data-job-blocked]').textContent=blocked?'Blocked: '+blocked:'';
                    header.querySelector('.jd-workflow-caption').hidden=!blocked;
                    const attentionItems=attention.querySelector('.jd-attention-items');
                    attentionItems.replaceChildren();
                    const pendingTasks=(graphView.tasks||[]).filter(item=>item.id!==nextRow?.action.taskId).filter(item=>!['Completed','Cancelled','Archived','Skipped'].includes(item.status)&&!['Inactive','Skipped'].includes(item.eligibility));
                    attention.dataset.attentionCount=String(pendingTasks.length);
                    for(const pendingTask of pendingTasks){const item=document.createElement('button');item.type='button';item.dataset.attentionItem='task:'+pendingTask.id;item.textContent=pendingTask.title+(pendingTask.reason?' · '+pendingTask.reason:'');item.onclick=()=>openGraphAction(pendingTask.nodeId);attentionItems.append(item);}
                    const button=attention.querySelector('[data-view-workflow]');
                    button.textContent=task?'Open '+task.title+' →':'Open workflow →';
                    button.onclick=()=>openGraphAction(action?.nodeId);
                    updateAge();
                }catch(error){
                    if(current()&&request===workflowRequest){
                        const message=error?.name==='AbortError'?'Workflow request timed out after 20 seconds.':error?.message||String(error);
                        console.error('[Studio Job Details] Failed to load workflow graph for job '+job.id,error);
                        header.querySelector('[data-job-responsible]').textContent='Unavailable';
                        const dueField=header.querySelector('[data-job-action-due]');dueField.textContent='Unavailable';dueField.removeAttribute('datetime');dueField.classList.remove('is-overdue');dueField.title='';
                        header.querySelector('[data-job-action-edit]').replaceChildren();
                        header.querySelector('.jd-next-action').innerHTML='<p role="alert">Next action unavailable. <button type="button" data-next-retry>Retry</button></p>';header.querySelector('[data-next-retry]').onclick=refreshWorkflow;
                        updateAge();
                        const overview=document.getElementById('studioPageContext');
                        const next=overview?.querySelector('[data-job-overview-action]');
                        if(next)next.textContent='Workflow unavailable';
                        attention.dataset.attentionCount='1';
                        const attentionItems=attention.querySelector('.jd-attention-items');
                        attentionItems.replaceChildren();
                        const status=document.createElement('p');
                        status.setAttribute('role','status');
                        status.textContent='Workflow unavailable: '+message;
                        attentionItems.append(status);
                        const retry=attention.querySelector('[data-view-workflow]');
                        retry.textContent='Retry workflow →';
                        retry.onclick=()=>refreshWorkflow();
                    }
                }finally{clearTimeout(timeout);}
            };
                        // No detached panel retains a running clock.
            const timer=setInterval(()=>{if(!current()||!header.isConnected)clearInterval(timer);else updateAge();},60000);
            const navigationObserver=new MutationObserver(()=>{if(document.body.dataset.studioView!=='workspaces'){disposeJobView();disposeJobView=()=>{};}});
            navigationObserver.observe(document.body,{attributes:true,attributeFilter:['data-studio-view']});
            disposeJobView=()=>{disposed=true;disposeFinished();navigationObserver.disconnect();clearInterval(timer);taskDialog?.close();messageDialog?.close();document.removeEventListener('pointerdown',dismissDrawers);drawerViews.forEach(view=>{view.drawer.remove();view.toggle?.removeAttribute('aria-expanded');view.toggle?.removeAttribute('aria-controls');});contents.media.studioJobMedia?.dispose();window.removeEventListener('studio-job-action',handleAction);};
            const nextChanged=event=>{if((!event.detail||event.detail.jobId===job.id)&&current())refreshWorkflow();};window.addEventListener('studio-next-actions-changed',nextChanged);
            const graphChanged=event=>{if(!window.StudioNextActions&&event.detail?.jobId===job.id&&current())refreshWorkflow();};window.addEventListener('studio-workflow-changed',graphChanged,true);const previousDispose=disposeJobView;disposeJobView=()=>{window.removeEventListener('studio-next-actions-changed',nextChanged);window.removeEventListener('studio-workflow-changed',graphChanged,true);previousDispose();};
            detailPane.dataset.readyEnabled='true';refreshWorkflow();refreshLocation();selectPanel('media');
            window.dispatchEvent(new CustomEvent('studio-job-view-changed'));
        } else {
            detailPane.classList.remove('job-reading-view','job-detail-page');
            conversationView.classList.remove('has-open-job');
            window.dispatchEvent(new CustomEvent('studio-job-view-changed'));
        }
        let pendingSend=null,pendingAttachment=null;
        messageForm.onsubmit = async event => {
            event.preventDefault();
            const form = event.currentTarget, body = form.querySelector('textarea').value.trim();
            if ((!body&&!pendingSend) || !canSend()) return;
            const button = form.querySelector('button'); button.disabled = true;
            try {
                const external = job && sender?.value !== 'Internal';
                const url = external ? `/api/conversations/${job.conversationId}/messages` : `/api/messages/threads/${value.id}`;
                const payload = external ? {body, isInternal:false, sendingIdentity:sender?.value || 'Workspace'} : {body};
                const sent = pendingSend || await json(url, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}); pendingSend=sent; form.querySelector('textarea').readOnly=true; if(sender)sender.disabled=true;
                const file = job ? form.querySelector('[data-message-file]')?.files?.[0] : null;
                if (file) {
                    const messageId = external ? sent.messageId : sent.id;
                    if (!messageId) throw new Error('Message was sent but Studio did not return its message id, so the attachment was not uploaded.');
                    const data = new FormData(); data.append('file', file);
                    if(!pendingAttachment)pendingAttachment=await json('/api/conversations/' + job.conversationId + '/attachments?visibility=' + encodeURIComponent(external ? 'External' : 'Internal'),{method:'POST',body:data});
                    const attachment=pendingAttachment;
                    const link = await fetch('/api/attachments/' + attachment.id + '/message-link', {
                        method:'POST',
                        headers:{'Content-Type':'application/json'},
                        body:JSON.stringify({messageId, messageKind:external?'ConversationMessage':'JobMessage', jobId:job.id})
                    });
                    if (!link.ok) throw new Error(await link.text());
                }
                if (version === revision) await thread(scope, scopeId, version);
            } catch(error) { form.querySelector('[role="alert"]').textContent = pendingSend ? 'Message saved. Attachment could not be linked; retry to finish attaching it.' : (error.message || error); }
            finally { if (form.isConnected) { syncSend(); if(pendingSend) {button.textContent='Retry attachment';form.querySelector('textarea').required=false;} } }
        };
    }
    async function renderJobTab(name, job, panel, current, refresh) {
        if (name === 'subjects') return renderJobSubjects(job,panel,current,refresh);
        if (name === 'tasks') return renderJobTasks(job,panel,current,refresh);
        if (name === 'activity') return renderJobActivity(job,panel,current);

    }
})();



