(function(root) {
    'use strict';
    const deliveryLabel = value => ({
        ProviderAccepted:'Accepted by provider', Attention:'Needs attention', Pending:'Queued',
        Retry:'Retry scheduled', Sending:'Sending', Excluded:'Router copy excluded'
    })[value] || value;
    const icons = {
        Email:'<rect x="2" y="4" width="16" height="12" rx="2"/><path d="m3 6 7 5 7-5"/>',
        WhatsApp:'<path d="M18 10a8 8 0 0 1-12 7l-4 1 1-4a8 8 0 1 1 15-4Z"/><path d="M7 6c-2 2 4 8 6 6l-2-2-1 1-2-2 1-1Z"/>',
        Studio:'<path d="M3 3h14v11H8l-5 3V3Z"/><path d="M6 7h8M6 10h6"/>',
        System:'<circle cx="10" cy="10" r="7.5"/><path d="M10 9v5m0-8v1"/>'
    };
    const workflowEvents = {
        FrontDeskCheckIn:'Customer checked in', FrontDeskHandover:'Customer handed over to the photographer',
        FrontDeskPhotographyStarted:'Photography started', FrontDeskPhotographyCompleted:'Photography completed',
        FrontDeskDeparture:'Customer checked out', ShootScheduled:'Shoot scheduled',
        ShootRescheduled:'Shoot rescheduled', ShootCancelled:'Shoot cancelled'
    };

    function attachmentList(files) {
        return files.length ? `<div class="studio-message-files" role="group" aria-label="Attachments">${files.map(file => {
            const url = file.url || '/api/message-attachments/' + encodeURIComponent(file.id);
            return `<a href="${esc(url)}" data-studio-attachment-name="${esc(file.fileName)}" target="_blank" rel="noopener"><strong>${esc(file.fileName)}</strong>${file.size == null || !root.formatBytes ? '' : `<small>${esc(root.formatBytes(file.size))}</small>`}${file.intake ? `<small data-intake-file="${esc(file.fileName)}"></small>` : ''}</a>`;
        }).join('')}</div>` : '';
    }

    function deliveryDetails(message) {
        const deliveries = message.deliveries || [];
        if (!deliveries.length) return '';
        const labels = [...new Set(deliveries.map(delivery => deliveryLabel(delivery.status)))];
        return `<details class="studio-delivery-details"><summary>Delivery · ${esc(labels.join(', '))}</summary>${deliveries.map(d => {
            const attention = d.status === 'Attention';
            const route = d.transport === 'Routing' && attention && d.recipient !== 'Attachments';
            const retry = d.deliveryId && (attention || d.status === 'Failed');
            const uncertain = attention && String(d.detail).startsWith('ProviderOutcomeUncertain');
            const details = [d.transport, d.recipient, deliveryLabel(d.status), d.detail,
                d.providerAcceptedAtUtc && 'Accepted ' + new Date(d.providerAcceptedAtUtc).toLocaleString(),
                d.threadingVerificationStatus && 'Threading ' + d.threadingVerificationStatus,
                d.deliveryId && 'Delivery ' + d.deliveryId].filter(Boolean).join(' · ');
            return `<div><span>${esc(details)}</span>${route ? `<button type="button" class="st-link" data-retry-routing="${esc(message.id)}">Resolve again</button>` : ''}${retry ? `<button type="button" class="st-link" data-retry-delivery="${esc(d.deliveryId)}" data-uncertain="${uncertain}">Retry</button>` : ''}</div>`;
        }).join('')}</details>`;
    }

    function renderMessage(message, options) {
        const type = message.isSystemMessage || message.isWorkflowEvent ? 'system' : message.visibility === 'Internal' || message.isInternal
            ? 'private' : message.direction === 'Outgoing' ? 'outgoing' : 'incoming';
        const channel = type === 'private' ? 'Studio' : message.channel || (type === 'system' ? 'System' : 'Studio');
        const date = message.createdAtUtc ? new Date(message.createdAtUtc) : null;
        const time = date && Number.isFinite(+date) ? `<time datetime="${date.toISOString()}">${esc(date.toLocaleString([], {
            dateStyle:'medium', timeStyle:'short', ...(options.timeZone ? {timeZone:options.timeZone} : {})
        }))}</time>` : '';
        const label = type === 'private' ? message.internalLabel || 'Private note' : type === 'system' ? 'System event' : '';
        const icon = `<span class="studio-conversation-channel" title="${esc(channel)}" aria-label="${esc(channel)}" role="img"><svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">${icons[channel] || icons.Studio}</svg></span>`;
        const headers = Object.entries(message.originalHeaders || {});
        const email = channel === 'Email' && type !== 'private';
        const longEmail = email && (String(message.body || '').length > 640 || String(message.body || '').split('\n').length > 10);
        const displayBody = () => {
            if (email && !message.showOriginalBody) {
                return StudioEmailBody.render(message, options.renderText, { disclosureLabel:'Show Hidden Content', expandable:longEmail });
            }
            return `<div class="studio-chat-body">${StudioEmailBody.renderLinks(message.body, options.renderText)}</div>`;
        };
        const recipients = email && message.recipientAddresses?.length ? message.recipientAddresses.join(', ') : '';
        const whatsapp = message.whatsapp || {};
        return `<article class="studio-chat-message" data-message-id="${esc(message.id)}" data-message-type="${type}"${longEmail ? ' data-long-email' : ''}>
            <header class="studio-chat-meta">${icon}<strong>${esc(message.sender || 'Studio')}</strong>${label ? `<small class="studio-conversation-label">${label}</small>` : ''}${time}</header>
            ${message.subject ? `<strong class="studio-conversation-subject">${esc(message.subject)}</strong>` : ''}
            ${options.showRecipients && email && type !== 'system' ? `<div class="studio-conversation-recipient"><strong>To:</strong> ${esc(recipients || 'Not recorded')}</div>` : ''}
            ${message.replySnippet ? `<blockquote class="studio-conversation-quote">${esc(message.replySnippet)}</blockquote>` : ''}
            ${displayBody()}${message.extra || ''}
            ${message.whatsapp ? StudioWhatsAppReply.attachmentsFor(whatsapp, message.conversationFiles || []) : ''}
            ${attachmentList(message.files || [])}
            ${whatsapp.status ? `<small class="studio-conversation-status" data-delivery-state="${esc(whatsapp.status)}" data-whatsapp-delivery="${esc(message.id)}">${esc([deliveryLabel(whatsapp.status), whatsapp.detail].filter(Boolean).join(' · '))}</small>` : ''}
            ${headers.length ? `<details class="studio-delivery-details"><summary>Original headers</summary><div class="studio-chat-body">${esc(headers.map(([name,value]) => name + ': ' + value).join('\n'))}</div></details>` : ''}
            ${options.classify && message.canClassify ? `<button type="button" class="st-link" data-email-classification="${esc(message.id)}">Email classification</button><span role="status"></span>` : ''}
            ${deliveryDetails(message)}
        </article>`;
    }

    function render(messages, {empty='No messages recorded.', ...options} = {}) {
        const ordered = [...new Map(messages.map((message,index) => [message.id || index, message])).values()]
            .sort((a,b) => (Date.parse(a.createdAtUtc) || 0) - (Date.parse(b.createdAtUtc) || 0));
        return ordered.length ? ordered.map(message => renderMessage(message, options)).join('')
            : `<p class="studio-conversation-empty">${esc(empty)}</p>`;
    }

    function legacy(conversation, files = [], state = null) {
        const states = new Map((state?.messages || []).map(value => [value.messageId, value]));
        const linked = new Set([...states.values()].flatMap(message => [message.attachmentId,message.originalAttachmentId]));
        const records = conversation.messages || [];
        const providerMessages = new Map(records.map(message => [
            message.externalMessageId || states.get(message.id)?.providerMessageId, message
        ]));
        const messages = records.map(message => {
            const whatsapp = states.get(message.id);
            const channel = message.channel || conversation.channel;
            const source = whatsapp?.replyTo ? providerMessages.get(whatsapp.replyTo) : null;
            return {...message, conversationId:conversation.id, sender:message.author || message.authorUserName, channel, createdAtUtc:message.createdAt,
                direction:message.direction || (whatsapp?.status || (!message.externalMessageId && message.authorUserName) ? 'Outgoing' : 'Incoming'),
                canClassify:channel === 'Email' && Boolean(message.externalMessageId),
                whatsapp, conversationFiles:files,
                files:files.filter(file => file.messageId === message.id && !linked.has(file.id)).map(conversationFile),
                replySnippet:whatsapp?.replyTo ? (source?.body || 'Earlier WhatsApp message').slice(0, 160) : null};
        });
        return {messages, files:files.filter(file => !file.messageId && !linked.has(file.id)).map(conversationFile)};
    }

    function conversationFile(file) {
        return {...file, url:'/api/attachments/' + encodeURIComponent(file.id), intake:true};
    }

    function thread(messages, files, deliveries, people, jobScoped) {
        const names = new Map(people.map(person => [person.userName?.toLowerCase(), person.displayName]));
        return messages.map(message => {
            const outgoing = deliveries.filter(delivery => delivery.messageId === message.id);
            const inboundEmail = Boolean(message.internetMessageId || message.externalMessageId);
            const external = outgoing.find(delivery => ['Email','WhatsApp'].includes(delivery.transport));
            const channel = message.channel || (inboundEmail ? 'Email' : external?.transport || 'Studio');
            const from = Object.entries(message.originalHeaders || {}).find(([key]) => key.toLowerCase() === 'from')?.[1];
            const fromName = typeof from === 'string' ? from.match(/^\s*"?([^"<]+?)"?\s*</)?.[1] : null;
            const jobInternal = jobScoped && channel === 'Studio' && !message.visibility;
            return {...message, sender:message.senderDisplayName || fromName ||
                    names.get(message.senderUserName?.toLowerCase()) || message.senderUserName, channel,
                direction:inboundEmail ? 'Incoming' : external ? 'Outgoing' : message.direction,
                visibility:jobInternal ? 'Internal' : message.visibility, internalLabel:jobInternal ? 'Internal message' : null,
                canClassify:inboundEmail, files:files.filter(file => file.messageId === message.id), deliveries:outgoing};
        });
    }

    async function loadLegacy(conversation) {
        const id = encodeURIComponent(conversation.id);
        const [files, state] = await Promise.all([
            json('/api/conversations/' + id + '/attachments').catch(() => []),
            conversation.channel === 'WhatsApp' ? json('/api/conversations/' + id + '/whatsapp').catch(() => null) : null
        ]);
        return legacy(conversation, files, state);
    }

    async function jobThread(jobId) {
        if (!jobId) return [];
        const threads = await json('/api/messages/threads').catch(() => []);
        const match = (Array.isArray(threads) ? threads : []).find(item => item.scopeType === 'Job' && item.scopeId === jobId);
        if (!match) return [];
        const url = '/api/messages/threads/' + encodeURIComponent(match.id);
        const [messages, files, deliveries, people] = await Promise.all([
            json(url).catch(() => []), json(url + '/attachments').catch(() => []),
            json(url + '/deliveries').catch(() => []), json('/api/messages/users').catch(() => [])
        ]);
        return thread(messages, files, deliveries, people, true);
    }

    async function related(jobId, excludeId) {
        if (!jobId) return {messages:[],files:[]};
        const url = '/api/jobs/' + encodeURIComponent(jobId);
        const [ids,audit] = await Promise.all([
            json(url + '/conversation-links').catch(() => []),
            json(url + '/operations/audit').catch(() => [])
        ]);
        const results = await Promise.all((Array.isArray(ids) ? ids : []).filter(id => id !== excludeId).map(async id => {
            const conversation = await json('/api/conversations/' + encodeURIComponent(id)).catch(() => null);
            return conversation ? loadLegacy(conversation) : null;
        }));
        const events = (Array.isArray(audit) ? audit : []).filter(event => event.id && Object.hasOwn(workflowEvents,event.action))
            .map(event => ({id:event.id,createdAtUtc:event.createdAtUtc,sender:event.userName,body:workflowEvents[event.action],isWorkflowEvent:true}));
        return {messages:[...results.flatMap(result => result?.messages || []),...events],
            files:results.flatMap(result => result?.files || [])};
    }

    const watches = new WeakMap();
    function watchDelivery(host, messages) {
        clearInterval(watches.get(host));
        const conversations = new Set(messages.filter(message => message.whatsapp?.status && message.conversationId)
            .map(message => message.conversationId));
        if (!conversations.size) return;
        let polling = false;
        const timer = setInterval(async () => {
            if (!host.isConnected) { clearInterval(timer); return; }
            if (polling) return;
            polling = true;
            try {
                const states = await Promise.all([...conversations].map(id =>
                    json('/api/conversations/' + encodeURIComponent(id) + '/whatsapp').catch(() => null)));
                if (!host.isConnected || watches.get(host) !== timer) return;
                const statuses = new Map(states.flatMap(state => state?.messages || []).map(message => [message.messageId,message]));
                for (const label of host.querySelectorAll('[data-whatsapp-delivery]')) {
                    const status = statuses.get(label.dataset.whatsappDelivery);
                    if (!status?.status) continue;
                    label.dataset.deliveryState = status.status;
                    label.textContent = [deliveryLabel(status.status),status.detail].filter(Boolean).join(' · ');
                }
            } finally {
                polling = false;
            }
        },5000);
        watches.set(host,timer);
    }

    root.StudioConversation = {render, legacy, thread, loadLegacy, related, jobThread, attachmentList, deliveryLabel, watchDelivery};
})(window);
