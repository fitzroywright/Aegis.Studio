const studioAttachmentTypes = new Map(Object.entries({
    pdf:'application/pdf', png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif',
    webp:'image/webp', bmp:'image/bmp', avif:'image/avif', txt:'text/plain', log:'text/plain', csv:'text/csv'
}));
const studioAttachmentPreviewTypes = new Set(studioAttachmentTypes.values());
const studioTextPreviewLimit = 256 * 1024;

async function studioPreviewMessageAttachment(url, fileName, expectedType) {
    const dialog = studioDialog(fileName, `
        <p role="status">Loading attachment preview…</p>
        <p role="alert" hidden></p>
        <div data-studio-attachment-preview></div>
        <div class="dialog-actions"><a class="action" data-studio-attachment-download>Download attachment</a></div>
    `, {size:'wide'});
    const status = dialog.querySelector('[role=status]');
    const output = dialog.querySelector('[role=alert]');
    const preview = dialog.querySelector('[data-studio-attachment-preview]');
    const download = dialog.querySelector('[data-studio-attachment-download]');
    download.href = url;
    download.download = fileName;
    const controller = new AbortController();
    let objectUrl;
    dialog.addEventListener('close', () => {
        controller.abort();
        if (objectUrl) URL.revokeObjectURL(objectUrl);
    }, {once:true});
    const showError = error => {
        if (!dialog.open || controller.signal.aborted) return;
        preview.replaceChildren();
        studioReportError(output, error);
        output.hidden = false;
    };

    try {
        if (expectedType === 'application/pdf' && navigator.pdfViewerEnabled === false)
            throw new Error('PDF preview is unavailable in this browser.');
        const response = await fetch(url, {signal:controller.signal});
        if (!response.ok) throw await studioResponseError(response);
        const file = await response.blob();
        const servedType = file.type.split(';', 1)[0].trim();
        const type = servedType && servedType !== 'application/octet-stream' ? servedType : expectedType;
        if (!file.size || !studioAttachmentPreviewTypes.has(type))
            throw new Error('Studio could not preview this file.');
        if (type === 'application/pdf' && (navigator.pdfViewerEnabled === false || await file.slice(0, 5).text() !== '%PDF-'))
            throw new Error('Studio could not preview this PDF.');
        if (controller.signal.aborted || !dialog.open) return;

        if (type.startsWith('text/')) {
            const content = await file.slice(0, studioTextPreviewLimit).text();
            if (controller.signal.aborted || !dialog.open) return;
            const text = document.createElement('pre');
            text.textContent = content;
            preview.append(text);
            if (file.size > studioTextPreviewLimit) {
                const note = document.createElement('p');
                note.textContent = 'Download the attachment to read the full file.';
                preview.append(note);
            }
            return;
        }

        const display = document.createElement(type === 'application/pdf' ? 'iframe' : 'img');
        if (display.tagName === 'IFRAME') display.title = 'PDF attachment preview';
        else display.alt = fileName;
        display.addEventListener('error', () => showError(new Error('Studio could not display this attachment.')), {once:true});
        objectUrl = URL.createObjectURL(file.type === type ? file : file.slice(0, file.size, type));
        display.src = objectUrl;
        preview.append(display);
    } catch (error) {
        showError(error);
    } finally {
        status.hidden = true;
    }
}

document.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest?.('a[data-studio-attachment-name]');
    if (!link) return;
    const fileName = link.dataset.studioAttachmentName.trim();
    const type = studioAttachmentTypes.get(fileName.split('.').pop().toLowerCase());
    if (!type || !fileName.includes('.')) return;
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin || !/^\/api\/(?:message-)?attachments\/[\w-]+$/.test(url.pathname) || url.search || url.hash) return;
    event.preventDefault();
    void studioPreviewMessageAttachment(url.pathname, fileName, type);
});

async function tightenConversationExperience(conversationId) {
    const conversation = await json('/api/conversations/' + conversationId);
    const workspace = workspaceCache.find(item => item.id === conversation.workspaceId);
    const composer = document.querySelector('.composer');
    const sendButton = composer?.querySelector('button.primary');
    const toggle = document.getElementById('internalToggle');

    if (composer && sendButton && toggle) {
        const identity = document.createElement('div');
        identity.className = 'reply-identity';
        identity.innerHTML = `<strong id="replyTarget">Reply to ${esc(conversation.contactName)}</strong><small id="replyRoute">From ${esc(workspace?.address || 'workspace mailbox')} to ${esc(conversation.contactAddress)}</small>`;
        composer.insertBefore(identity, composer.firstChild);

        const refreshReplyLabel = () => {
            const internal = toggle.checked;
            sendButton.textContent = internal ? 'Add internal note' : `Reply to ${conversation.contactName}`;
            document.getElementById('replyTarget').textContent = internal ? 'Internal note' : `Reply to ${conversation.contactName}`;
            document.getElementById('replyRoute').textContent = internal
                ? 'Visible only to Aegis staff'
                : `From ${workspace?.address || 'workspace mailbox'} to ${conversation.contactAddress}`;
        };
        toggle.addEventListener('change', refreshReplyLabel);
        refreshReplyLabel();
    }

    document.querySelectorAll('.message.external p').forEach(paragraph => collapseQuotedHistory(paragraph));
}

function collapseQuotedHistory(paragraph) {
    const text = paragraph.textContent || '';
    const markers = [
        '\nFrom:',
        '\n-----Original Message-----',
        '\nOn ',
        '\n________________________________',
        '\n> '
    ];
    let splitAt = -1;
    for (const marker of markers) {
        const candidate = text.indexOf(marker);
        if (candidate > 0 && (splitAt < 0 || candidate < splitAt)) {
            splitAt = candidate;
        }
    }

    if (splitAt < 0) {
        return;
    }

    const current = text.slice(0, splitAt).trim();
    const quoted = text.slice(splitAt).trim();
    paragraph.textContent = current;

    const details = document.createElement('details');
    details.className = 'quoted-history';
    const summary = document.createElement('summary');
    summary.textContent = 'Show previous email';
    const body = document.createElement('pre');
    body.textContent = quoted;
    details.append(summary, body);
    paragraph.after(details);
}

async function renderAttachments(conversationId) {
    const attachments = await json('/api/conversations/' + conversationId + '/attachments');
    const composer = document.querySelector('.composer');
    if (!composer) {
        return;
    }

    const section = document.createElement('section');
    section.className = 'attachment-section';
    section.innerHTML = `
        <div class="attachment-header">
            <div>
                <h3>Attachments</h3>
                <p>Files stay with the conversation and remain linked when it becomes a job.</p>
            </div>
            <label class="action attachment-upload-button">
                Add file
                <input id="conversationAttachment" type="file" hidden>
            </label>
        </div>
        <div class="attachment-list">
            ${attachments.length ? attachments.map(attachment => `
                <a class="attachment-row" href="/api/attachments/${encodeURIComponent(attachment.id)}" data-studio-attachment-name="${esc(attachment.fileName)}" target="_blank" rel="noopener">
                    <div>
                        <b>${esc(attachment.fileName)}</b>
                        <small>${formatBytes(attachment.size)} · ${esc(attachment.visibility)} · ${new Date(attachment.createdAt).toLocaleString()}</small>
                    </div>
                    <span>Open</span>
                </a>`).join('') : '<p class="muted">No attachments yet.</p>'}
        </div>`;

    composer.parentNode.insertBefore(section, composer);

    document.getElementById('conversationAttachment').onchange = async event => {
        const file = event.target.files[0];
        if (!file) {
            return;
        }

        const internal = document.getElementById('internalToggle')?.checked === true;
        const data = new FormData();
        data.append('file', file);

        const response = await fetch(
            '/api/conversations/' + conversationId + '/attachments?visibility=' + encodeURIComponent(internal ? 'Internal' : 'External'),
            { method: 'POST', body: data });

        if (!response.ok) {
            alert(await response.text());
            return;
        }

        await openConversation(conversationId);
    };
}

function formatBytes(bytes) {
    if (bytes < 1024) {
        return bytes + ' B';
    }

    if (bytes < 1024 * 1024) {
        return (bytes / 1024).toFixed(1) + ' KB';
    }

    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}
