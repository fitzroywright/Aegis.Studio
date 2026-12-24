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

    function fields(state, { showTemplatesWhileOpen = true } = {}) {
        return `<div data-whatsapp-fields ${!showTemplatesWhileOpen && windowOpen(state) ? 'hidden' : ''}>
            <label>Message type<select name="template">
                <option value="">${windowOpen(state) ? 'Text reply' : 'Choose an approved template'}</option>
                ${state.templates.map((template, index) => `<option value="${index}">${esc(template.name)} · ${esc(template.language)}</option>`).join('')}
            </select></label>
            <div data-template-parameters></div>
        </div>`;
    }

    function bind(form, state, { replyToMessageId, bodyLabel, isInternal, onChange, showTemplatesWhileOpen = true }) {
        const { body, template } = form.elements;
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
            body.required = !body.hidden;
            for (const input of parameters.querySelectorAll('input')) input.disabled = internal;
            return internal || (state.canSend && (open || !!selected));
        }

        template.addEventListener('change', () => {
            parameters.innerHTML = Array.from({ length: selection()?.bodyParameters ?? 0 },
                (_, i) => `<label>Parameter ${i + 1}<input name="templateParameter" maxlength="1024" required></label>`).join('');
            onChange();
        });

        return {
            update,
            payload() {
                if (isInternal()) return { body: body.value, isInternal: true };
                const selected = selection();
                return {
                    body: selected ? '' : body.value,
                    isInternal: false,
                    requestId,
                    replyToMessageId: selected ? null : replyToMessageId,
                    whatsAppTemplate: selected?.name,
                    whatsAppTemplateLanguage: selected?.language,
                    whatsAppTemplateParameters: Array.from(parameters.querySelectorAll('input'), input => input.value)
                };
            }
        };
    }

    const subject = value => String(value ?? '').replace(/^WhatsApp · /, 'Enquiry · ');
    root.StudioWhatsAppReply = { fields, bind, windowLabel, subject };
})(window);
