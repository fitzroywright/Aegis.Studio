let selectedWorkspace = null;
let selectedConversation = null;
let workspaceCache = [];

async function studioResponseError(response) {
    let body;
    try { body=await response.json(); } catch {}
    const status=response.status;
    const knownKinds=['validation','warning','permission','system'];
    const structured=response.headers?.get?.('content-type')?.startsWith('application/problem+json') &&
        knownKinds.includes(body?.kind) && typeof body.error==='string' &&
        typeof body.code==='string' && /^[a-z0-9_-]{1,80}$/i.test(body.code);
    const fallback={
        400:'Check the required fields and submit again.',
        401:'Your Studio session is unavailable. Sign in again from a new tab.',
        403:'You do not have permission for this action. Ask a Studio administrator to review your access.',
        404:'Studio could not find this item. Open it again from the current list.',
        409:'Studio could not apply the change. Review the current record before saving again.',
        429:'Too many requests reached Studio. Wait briefly before trying again.'
    }[status] || 'Studio could not confirm this request. Check the record for changes and contact a Studio administrator if it remains unresolved.';
    if(!structured){
        const message=status<500&&[body?.error,body?.detail].find(value=>typeof value==='string'&&value.trim());
        return Object.assign(new Error(message||fallback),{status,
            kind:[401,403].includes(status)?'permission':status===400?'validation':status>=500?'system':'warning',
            code:status===401?'sign_in_required':undefined});
    }
    const nextStep=typeof body.nextStep==='string'?body.nextStep:null;
    const referenceId=typeof body.referenceId==='string'&&/^[a-z0-9:._-]{1,100}$/i.test(body.referenceId)?body.referenceId:null;
    const diagnostics=referenceId && body.diagnostics?.code===body.code &&
        body.diagnostics?.status===status && body.diagnostics?.referenceId===referenceId
        ? {code:body.code,status,referenceId} : null;
    const message=[body.error,nextStep,referenceId?'Reference '+referenceId+'.':null].filter(Boolean).join(' ');
    return Object.assign(new Error(message),{status,code:body.code,kind:body.kind,referenceId,diagnostics,
        retryable:body.retryable===true,administratorRequired:body.administratorRequired===true});
}

async function json(url, options) {
    const {onResponse,...requestOptions}=options||{};
    let response;
    try { response=await fetch(url,requestOptions); }
    catch(error){
        if(error.name==='AbortError'||requestOptions.signal?.aborted)throw error;
        const read=!requestOptions.method||['GET','HEAD'].includes(requestOptions.method.toUpperCase());
        const message=read
            ? 'Studio could not load this information. Check your connection and try again.'
            : 'Studio did not receive confirmation. Check the current record before submitting again.';
        throw Object.assign(new Error(message),{kind:'system',code:'connection_unavailable',retryable:read});
    }
    onResponse?.(response);
    if(!response.ok)throw await studioResponseError(response);
    if(response.status===204||response.status===205)return null;
    const body=await response.text();
    try { return body.trim()?JSON.parse(body):null; }
    catch { throw Object.assign(new Error('Studio returned an unreadable response. Check the current record and contact a Studio administrator if it persists.'),{kind:'system',code:'unreadable_response'}); }
}

let workspaceLoadPromise = null;
async function loadWorkspaces() {
    if (workspaceLoadPromise) return workspaceLoadPromise;
    workspaceLoadPromise = (async () => {
        const access = await json('/api/workspace-access');
        workspaceCache = access.map(item => ({
            id: item.workspace.id,
            name: item.workspace.name,
            address: item.workspace.emailAddress || '',
            iconName: item.workspace.iconName || 'folder',
            accentColor: item.workspace.accentColor || '#b99750',
            openCount: 0,
            permissions: item.permissions
        }));
        if (requestWorkspace) {
            requestWorkspace.innerHTML = workspaceCache
                .filter(x => x.permissions.accessWorkspace)
                .map(workspace => `<option value="${workspace.id}">${esc(workspace.name)}</option>`)
                .join('');
        }
        renderWorkspaceMenu();
        window.dispatchEvent(new CustomEvent('studio-workspaces-loaded', { detail: { workspaces: workspaceCache } }));
        return workspaceCache;
    })();
    try {
        return await workspaceLoadPromise;
    } finally {
        workspaceLoadPromise = null;
    }
}

// Public workspace entry points delegate to the sole workspace controller.
async function selectWorkspace(id, name) {
    return window.StudioWorkspace.select(id, name);
}

async function loadConversations() {
    return window.StudioWorkspace.load();
}

async function openConversation(id) {
    selectedConversation = id;
    document.querySelectorAll('.conversation-card').forEach(card => {
        card.classList.toggle('active', card.dataset.id === id);
    });

    const conversation = await json('/api/conversations/' + id);
    let sendingIdentity = null;
    if (String(conversation.channel || '').toLowerCase() === 'email') {
        try {
            sendingIdentity = await json('/api/conversations/' + id + '/sending-identities');
        } catch {
            sendingIdentity = { defaultIdentity: 'Workspace', identities: [] };
        }
    }
    const identityOptions = sendingIdentity?.identities || [];
    const identityPicker = identityOptions.length
        ? `<div class="send-split"><button id="sendReplyButton" class="primary" onclick="sendMessage()">Send as Workspace</button><select id="sendingIdentity" aria-label="Send reply as" title="Choose Workspace or Myself">
                ${identityOptions.map(identity => `<option value="${esc(identity.type)}" ${identity.isDefault ? 'selected' : ''}>${esc(identity.label)}</option>`).join('')}
            </select></div>`
        : '<button class="primary" onclick="sendMessage()">Send</button>';
    detailPane.classList.remove('empty');
    detailPane.innerHTML = `
        <div class="detail-header">
            <div>
                <h1>${esc(conversation.subject)}</h1>
                <p>${esc(conversation.contactName)} · ${esc(conversation.contactAddress)} · via ${esc(conversation.channel)}</p>
            </div>
            <div>${conversation.jobId
                ? `<button class="action" onclick="openJob('${conversation.jobId}')">Open Job</button>`
                : '<button class="primary" onclick="createJob()">Create Job</button>'}</div>
        </div>
        ${conversation.jobId ? '<div class="job-banner">This conversation is linked to a job. The conversation remains intact as client history.</div>' : ''}
        <div class="messages">
            ${conversation.messages.map(message => `
                <article class="message ${message.visibility.toLowerCase()}" data-message-id="${esc(message.id)}">
                    <div class="message-head">${esc(message.visibility.toUpperCase())} · ${esc(message.author)} · ${new Date(message.createdAt).toLocaleString()}</div>
                    ${StudioEmailBody.render(message)}
                </article>`).join('')}
        </div>
    if(selectedConversation===id){
        const displayedIncoming=conversation.messages.filter(message=>message.externalMessageId
            &&detailPane.querySelector('[data-message-id="'+CSS.escape(message.id)+'"]'));
        await Promise.all(displayedIncoming.map(message=>json('/api/messages/conversations/'+id+'/messages/'+message.id+'/displayed',{method:'POST'}).catch(()=>null)));
    }
        <div class="composer">
            <textarea id="messageBody" placeholder="Write a reply or internal note..."></textarea>
            <div class="composer-row">
                <label class="toggle"><input id="internalToggle" type="checkbox"> Internal note — client will not see this</label>
                ${identityPicker}
            </div>
        </div>`;
    const internalToggle = document.getElementById('internalToggle');
    const identitySelect = document.getElementById('sendingIdentity');
    if (internalToggle && identitySelect) {
        const syncIdentityState = () => {
            identitySelect.disabled = internalToggle.checked;
            const button = document.getElementById('sendReplyButton');
            button.textContent = internalToggle.checked ? 'Add internal note' : identitySelect.value === 'Self' ? 'Send as Myself' : 'Send as Workspace';
            button.title = internalToggle.checked ? 'Visible to staff only' : identitySelect.selectedOptions[0]?.textContent || '';

        };
        internalToggle.addEventListener('change', syncIdentityState);
        identitySelect.addEventListener('change', syncIdentityState);
        syncIdentityState();
    }
    applyConversationPermissions();
    await tightenConversationExperience(id);
    await window.StudioInquiryAssociation?.mount(detailPane,id,conversation,()=>openConversation(id));
    await renderAttachments(id);
}

async function sendMessage() {
    if (selectedWorkspace && !currentWorkspacePermissions?.replyRequester) {
        alert('You do not have permission to reply to the requester in this workspace.');
        return;
    }
    const body = document.getElementById('messageBody').value.trim();
    if (!body) {
        return;
    }

    await json('/api/conversations/' + selectedConversation + '/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            body,
            isInternal: document.getElementById('internalToggle').checked,
            sendingIdentity: document.getElementById('sendingIdentity')?.value || 'Workspace'
        })
    });

    await openConversation(selectedConversation);
    await loadConversations();
    await loadWorkspaces();
}

async function createJob() {
    if (selectedWorkspace && !currentWorkspacePermissions?.createJob) {
        alert('You do not have permission to create jobs in this workspace.');
        return;
    }
    const conversation = await json('/api/conversations/' + selectedConversation);
    const title = prompt('Job title', conversation.subject);
    if (!title) {
        return;
    }

    const job = await json('/api/conversations/' + selectedConversation + '/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, eventDate: null })
    });

    await openConversation(selectedConversation);
    await loadConversations();
    await openJob(job.id);
}

async function openJob(id) {
    await openWorkspaceJob(id);
    await window.renderJobAccess?.(id);
}

function money(value) {
    return new Intl.NumberFormat('en-JM', { style: 'currency', currency: 'JMD' }).format(value || 0);
}

// Site navigation is owned exclusively by studio-navigation.js.

newRequestButton.onclick = () => {
    if (selectedWorkspace) {
        requestWorkspace.value = selectedWorkspace;
    }

    newRequestDialog.showModal();
};

cancelRequest.onclick = () => newRequestDialog.close();
newRequestDialog.querySelector('[data-request-close]')?.addEventListener('click',()=>newRequestDialog.close());

newRequestForm.onsubmit = async event => {
    event.preventDefault();
    const request = {
        workspaceId: requestWorkspace.value,
        destination: null,
        contactName: requestContactName.value,
        contactAddress: requestContactAddress.value,
        subject: requestSubject.value,
        body: requestBody.value,
        channel: requestChannel.value,
        source: requestChannel.value
    };

    const created = await json('/api/interactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request)
    });

    newRequestForm.reset();
    newRequestDialog.close();
    window.StudioNextActions?.changed();
    selectedWorkspace = created.workspaceId;
    await loadWorkspaces();
    const workspace = workspaceCache.find(item => item.id === selectedWorkspace);
    workspaceTitle.textContent = workspace?.name || 'Work';
    await loadConversations();
    await openConversation(created.id);
};







