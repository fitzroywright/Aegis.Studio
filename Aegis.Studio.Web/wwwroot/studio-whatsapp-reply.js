(function (root) {
    'use strict';

    function windowOpen(state) {
        return Date.parse(state.windowCloses) > Date.now();
    }

    function windowLabel(state) {
        return windowOpen(state)
            ? 'Service window closes ' + new Date(state.windowCloses).toLocaleString()
            : 'Service window closed';
    }

    function budgetWarning(value) {
        return [50,75,90,100].includes(value) ? `<p role="status">WhatsApp spending has reached ${value}% of the monthly limit.</p>` : '';
    }

    const composeRoute = '/api/messages/whatsapp/compose';

    async function compose(origin, onOpen, options) {
        const fromConversation = Object.keys(origin).length > 0;
        const dialog = studioDialog(fromConversation ? 'Send via WhatsApp' : 'New WhatsApp message',
            '<div data-whatsapp-compose><p role="status">Loading WhatsApp recipient…</p></div>', {size:'form'});
        const host = dialog.querySelector('[data-whatsapp-compose]');
        try {
            const {senders, warningPercent, number} = options ?? await json(composeRoute + '?' + new URLSearchParams(origin));
            if (!dialog.isConnected) return;
            const senderField = senders.length > 1 ? `<label>Send from<select name="phoneNumberId">${senders.map(sender =>
                `<option value="${esc(sender.phoneNumberId)}">${esc(sender.label)}</option>`).join('')}</select></label>` : '';
            host.innerHTML = `<form class="studio-compact-form">
                <label>Recipient phone number<input name="number" type="tel" placeholder="+1…" value="${esc(number || '')}" ${number ? 'readonly' : 'required'}></label>
                ${senderField}${budgetWarning(warningPercent)}<p role="status"></p>${studioDialogActions('Open conversation')}</form>`;
            const form = host.querySelector('form');
            form.querySelector('[data-studio-dialog-cancel]').onclick = () => dialog.close();
            form.onsubmit = async event => {
                event.preventDefault();
                const submit = form.querySelector('[type=submit]');
                submit.disabled = true;
                try {
                    const value = await json(composeRoute, {method:'POST',headers:{'Content-Type':'application/json'},
                        body:JSON.stringify({...origin,number:form.elements.number.value,phoneNumberId:form.elements.phoneNumberId?.value || senders[0].phoneNumberId})});
                    await onOpen(value.conversationId);
                    dialog.close();
                } catch (error) { form.querySelector('[role=status]').textContent = error.message; }
                finally { submit.disabled = false; }
            };
        } catch (error) { host.querySelector('[role=status]').textContent = error.message; }
    }

    function fields(state, { showTemplatesWhileOpen = true } = {}) {
        return `<div data-whatsapp-fields ${!showTemplatesWhileOpen && windowOpen(state) ? 'hidden' : ''}>
            <label>Message type<select name="template">
                <option value="">${windowOpen(state) ? 'Text reply' : 'Choose an approved template'}</option>
                ${state.templates.map((template, index) => `<option value="${index}">${esc(template.name)} · ${esc(template.language)}</option>`).join('')}
            </select></label>
            <div data-template-parameters></div>
        </div>${state.canAttach ? `<div data-whatsapp-media>
            <label>Attach a file<input type="file" name="whatsappFile" accept="image/jpeg,image/png,audio/*,video/mp4,video/3gpp,.pdf,.txt,.doc,.docx,.xls,.xlsx,.ppt,.pptx"></label>
            <label data-whatsapp-voice hidden><input type="checkbox" name="whatsappVoice"> Send as a voice message</label>
        </div>` : ''}${budgetWarning(state.warningPercent)}`;
    }

    function bind(form, state, { conversationId, replyToMessageId, bodyLabel, isInternal, onChange, showTemplatesWhileOpen = true }) {
        const { body, template, whatsappFile, whatsappVoice } = form.elements;
        const media = form.querySelector('[data-whatsapp-media]');
        let uploadedFile, attachmentId;
        const requestId = crypto.randomUUID();
        const templateFields = form.querySelector('[data-whatsapp-fields]');
        const parameters = templateFields.querySelector('[data-template-parameters]');
        const selection = () => state.templates[template.value];

        function update() {
            const internal = isInternal();
            const open = windowOpen(state);
            const selected = selection();
            templateFields.hidden = internal || (open && !showTemplatesWhileOpen);
            template.options[0].textContent = open ? 'Text reply' : 'Choose an approved template';
            body.hidden = !internal && (!open || !!selected);
            bodyLabel.hidden = body.hidden;
            const allowFile = !internal && (selected ? !!selected.headerType : open);
            const file = allowFile ? whatsappFile?.files[0] : null;
            const isAudio = file?.type.startsWith('audio/');
            if (media) {
                media.hidden = !allowFile;
                whatsappFile.disabled = !allowFile;
                whatsappFile.required = allowFile && !!selected?.headerType;
                media.querySelector('[data-whatsapp-voice]').hidden = !isAudio || !!selected;
                whatsappVoice.disabled = !isAudio || !!selected;
            }
            body.hidden ||= !!isAudio;
            bodyLabel.hidden = body.hidden;
            body.required = !body.hidden && !file;
            for (const input of parameters.querySelectorAll('input')) input.disabled = internal;
            return internal || (state.canSend && (open || !!selected));
        }

        template.addEventListener('change', () => {
            parameters.innerHTML = Array.from({ length: selection()?.bodyParameters ?? 0 },
                (_, i) => `<label>Parameter ${i + 1}<input name="templateParameter" maxlength="1024" required></label>`).join('');
            onChange();
        });

        whatsappFile?.addEventListener('change', () => {
            whatsappVoice.checked = false;
            onChange();
        });
        return {
            update,
            async payload() {
                if (isInternal()) return { body: body.value, isInternal: true };
                const selected = selection();
                const file = !whatsappFile?.disabled ? whatsappFile?.files[0] : null;
                if (file && file !== uploadedFile) {
                    if (file.size > 32 * 1024 * 1024) throw Error('WhatsApp files must be 32 MB or smaller.');
                    const data = new FormData();
                    data.append('file', file);
                    const created = await json('/api/conversations/' + encodeURIComponent(conversationId) + '/attachments?visibility=External',
                        { method: 'POST', body: data });
                    uploadedFile = file;
                    attachmentId = created.id;
                }
                return {
                    body: body.hidden ? '' : body.value,
                    isInternal: false,
                    requestId,
                    replyToMessageId: selected ? null : replyToMessageId,
                    whatsAppAttachmentId: file ? attachmentId : undefined,
                    whatsAppVoice: file ? !!(!whatsappVoice?.disabled && whatsappVoice?.checked) : undefined,
                    whatsAppTemplate: selected?.name,
                    whatsAppTemplateLanguage: selected?.language,
                    whatsAppTemplateParameters: Array.from(parameters.querySelectorAll('input'), input => input.value)
                };
            }
        };
    }

    function attachmentMarkup(file) {
        const url = '/api/attachments/' + encodeURIComponent(file.id);
        const type = file.contentType;
        const preview = ['audio/mpeg', 'audio/ogg', 'audio/mp4', 'audio/aac'].includes(type)
            ? `<audio controls preload="none" src="${url}?inline=true" aria-label="${esc(file.fileName)}"></audio>`
            : type === 'video/mp4' ? `<video controls preload="none" src="${url}?inline=true" aria-label="${esc(file.fileName)}"></video>`
            : ['image/jpeg', 'image/png'].includes(type) ? `<img loading="lazy" alt="${esc(file.fileName)}" src="${url}?inline=true">` : '';
        return `<div class="studio-whatsapp-attachment">${preview}<a href="${url}" download>${esc(file.fileName)}</a></div>`;
    }

    function attachmentsFor(message, files) {
        const ids = new Set([message?.attachmentId, message?.originalAttachmentId].filter(Boolean));
        return [...ids].map((id, index) => {
            const file = files.find(item => item.id === id);
            if (!file) return '';
            if (index === 0) return attachmentMarkup(file);
            return `<a href="/api/attachments/${encodeURIComponent(file.id)}" download>Download original ${esc(file.fileName)}</a>`;
        }).join('');
    }

    function spendingSummary(spending) {
        const usd = value => Number(value || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
        return `<dl>
          <dt>Billing month</dt><dd>${esc(spending.month)}</dd>
          <dt>Committed</dt><dd>${usd(spending.committed)} of ${usd(spending.monthlyLimit)}</dd>
          <dt>Reserved</dt><dd>${usd(spending.reserved)}</dd>
          <dt>Provider-billable estimates</dt><dd>${usd(spending.providerBillableEstimate)}</dd>
          <dt>Reported billing</dt><dd>${usd(spending.billed)}</dd>
          <dt>Simulated</dt><dd>${usd(spending.simulated)}</dd>
        </dl>${spending.warningPercent ? `<p role="alert">WhatsApp spending has reached ${spending.warningPercent}% of the limit.</p>` : ''}`;
    }

    async function attachAdmin(toolList) {
        const root = '/api/admin/whatsapp';
        const spending = await json(root + '/spending').catch(() => null);
        if (!spending?.currency || !toolList.isConnected) return;
        const simulator = await json(root + '/simulator').catch(() => null);
        if (!toolList.isConnected) return;
        function add(label, run) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'action';
            button.textContent = label;
            button.onclick = run;
            toolList.append(button);
        }

        add('WhatsApp spending', async () => {
            const latest = await json(root + '/spending').catch(() => spending);
            const dialog = studioDialog('WhatsApp spending', `<div data-spending-summary>${spendingSummary(latest)}</div>
              <details><summary>Record Meta billing</summary><form class="studio-compact-form">
                <label>Meta phone number ID<input name="phoneNumberId" inputmode="numeric" required></label>
                <label>Billing month<input name="month" type="month" required></label>
                <label>Covered through (UTC)<input name="coveredUntil" type="datetime-local" required></label>
                <label>Actual charge in USD<input name="usd" type="number" min="0" step="0.000001" required></label>
                <p role="status"></p>${studioDialogActions('Record billing')}
              </form></details>`, {size:'form'});
            const form = dialog.querySelector('form');
            form.onsubmit = async event => {
                event.preventDefault();
                const button = form.querySelector('[type=submit]');
                button.disabled = true;
                try {
                    const {phoneNumberId, month, coveredUntil, usd} = form.elements;
                    const updated = await json(root + '/spending/reconcile', {
                        method:'POST', headers:{'Content-Type':'application/json'},
                        body:JSON.stringify({phoneNumberId:phoneNumberId.value,month:month.value+'-01',
                            coveredUntil:coveredUntil.value+':00Z',usd:Number(usd.value)})
                    });
                    dialog.querySelector('[data-spending-summary]').innerHTML = spendingSummary(updated);
                    form.querySelector('[role=status]').textContent = 'Billing recorded.';
                } catch(error) { form.querySelector('[role=status]').textContent = error.message; }
                finally { button.disabled = false; }
            };
        });

        if (!simulator?.currency) return;
        add('WhatsApp simulator', () => {
            const dialog = studioDialog('WhatsApp simulator', `<form class="studio-compact-form">
              <label>Scenario<select name="scenario">
                <option value="text">Incoming text</option><option value="media">Incoming attachment</option>
                <option value="reply">Customer reply</option><option value="duplicate">Duplicate webhook</option>
                <option value="failure">Delivery failure</option><option value="out-of-order">Out-of-order delivery</option>
                <option value="expire">Expire service window</option><option value="exhaust">Exhaust simulated budget</option>
                <option value="reset-budget">Reset simulated budget</option>
              </select></label>
              <label data-simulator-text>Sample message<textarea name="body" maxlength="4096"></textarea></label>
              <div data-simulator-media hidden><label>Sample file (up to 2 MB)<input name="file" type="file"></label>
              <label><input name="voice" type="checkbox" value="true"> Treat OGG audio as a voice note</label></div>
              <p role="status"></p>${studioDialogActions('Run simulation')}
              </form>`, {size:'form'});
            const form = dialog.querySelector('form');
            const update = () => {
                const kind = form.elements.scenario.value;
                form.elements.body.disabled = !['text','reply','duplicate'].includes(kind);
                form.elements.file.disabled = kind !== 'media';
                form.elements.voice.disabled = kind !== 'media';
                form.elements.body.required = !form.elements.body.disabled;
                form.elements.file.required = !form.elements.file.disabled;
                form.querySelector('[data-simulator-text]').hidden = form.elements.body.disabled;
                form.querySelector('[data-simulator-media]').hidden = form.elements.file.disabled;
            };
            form.elements.scenario.onchange = update;
            update();
            form.onsubmit = async event => {
                event.preventDefault();
                const button = form.querySelector('[type=submit]');
                button.disabled = true;
                try {
                    await json(root + '/simulator', {method:'POST',body:new FormData(form)});
                    form.querySelector('[role=status]').textContent = 'Scenario submitted. Refresh Unified Inbox to see simulated messages.';
                } catch(error) { form.querySelector('[role=status]').textContent = error.message; }
                finally { button.disabled = false; }
            };
        });
    }

    const subject = value => String(value ?? '').replace(/^WhatsApp · /, 'Enquiry · ');
    root.StudioWhatsAppReply = { fields, bind, windowLabel, subject, attachmentsFor, attachAdmin, budgetWarning, compose };
})(window);
