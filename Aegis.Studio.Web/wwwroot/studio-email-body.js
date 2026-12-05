// Presentation only. Never overwrite the stored provider body.
(function (root) {
    'use strict';
    const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    function split(value) {
        const original = String(value ?? '').replace(/\r\n?/g, '\n');
        let text = original;
        let collapsed = false;
        // Require an email address and a date-like introducer, including wrapped Gmail headers.
        const gmail = /(?:^|\n|[ \t]{2,})(On\s+(?=[\s\S]{0,700}?\bwrote:)(?=[\s\S]{0,700}?[^\s<>]+@[^\s<>]+)[\s\S]{1,700}?\bwrote:)/i;
        const outlook = /(?:^|\n)(?:[ \t]*[-_]{5,}[ \t]*\n)?[ \t]*From:[^\n]+\n[\s\S]{0,400}?Sent:[^\n]+\n[\s\S]{0,400}?To:[^\n]+\n[\s\S]{0,400}?Subject:[^\n]*/i;
        const originalMarker = /(?:^|\n)[ \t]*-{5,}[ \t]*Original Message[ \t]*-{5,}/i;
        const matches = [gmail.exec(text), outlook.exec(text), originalMarker.exec(text)].filter(Boolean).sort((a,b) => a.index-b.index);
        const header = matches[0];
        if (header) {
            const tail = text.slice(header.index + header[0].length);
            // In plain-text inline replies, preserve every unquoted answer. Never hide the
            // whole suffix when explicit > quoting provides a more precise boundary.
            if (/^\s*>/m.test(tail)) {
                const answers = tail.split('\n').filter(line => !/^\s*>/.test(line)).join('\n');
                text = text.slice(0, header.index) + '\n' + answers;
            } else text = text.slice(0, header.index);
            collapsed = true;
        }
        // Explicit quotation blocks without a recognized mail header are still unambiguous.
        if (/^\s*>/m.test(text)) {
            text = text.split('\n').filter(line => !/^\s*>/.test(line)).join('\n');
            collapsed = true;
        }
        // Handle the transport-appended footer even when Graph supplies a single line.
        const disclaimer = /\bNotice of Confidentiality:\s*The information contained in this communication\b/i.exec(text);
        if (disclaimer) { text = text.slice(0, disclaimer.index); collapsed = true; }
        const lines = text.split('\n');
        for (let i=0; i<lines.length; i++) {
            const line = lines[i].trim();
            const explicit = /^--\s*$/.test(line) || /^(?:sent from my (?:iphone|ipad|android|device)|sent from outlook|get outlook for (?:ios|android))\b/i.test(line);
            const closing = /^(?:best regards|kind regards|warm regards|regards|sincerely|yours sincerely)[,!]?$/i.test(line);
            const trailing = lines.slice(i+1).filter(l => l.trim());
            const contact = trailing.some(l => /@|https?:\/\/|\b(?:tel|phone|mobile):/i.test(l));
            const nameOnly = trailing.length === 1 && /^[\p{L} .'-]{2,70}$/u.test(trailing[0].trim());
            if ((explicit && trailing.length <= 12) || (closing && trailing.length <= 8 && (contact || nameOnly))) {
                text = lines.slice(0,i).join('\n'); collapsed = true; break;
            }
        }
        return { body: text.trim(), collapsed, original };
    }
    function parts(message) {
        return message?.externalMessageId || message?.internetMessageId
            ? split(message.body) : {body:String(message?.body ?? ''),collapsed:false,original:String(message?.body ?? '')};
    }
    function linkLabel(url) {
        const host = url.hostname.replace(/^www\./i, '');
        if (url.protocol === 'mailto:') return url.pathname;
        if (host === 'facebook.com') {
            if (url.pathname === '/nd/') {
                const label = {
                    f_logo_in_email:'Facebook', msg_badge_in_email:'Facebook Messages',
                    notif_badge_in_email:'Facebook Notifications', actor_profile:'View Facebook profile',
                    new_view:'View photo'
                }[url.searchParams.get('lloc')];
                if (typeof label === 'string') return label;
            }
            if (url.pathname === '/email_notification_feedback/') {
                return url.searchParams.get('is_useful') === '1' ? 'Useful' : 'Not Useful';
            }
            if (url.pathname === '/o.php' && url.searchParams.has('k')) return 'Unsubscribe';
            if (url.pathname === '/email_forward_notice/') return 'Learn more';
        }
        return host;
    }
    function renderLinks(value, renderText = escape) {
        const text = String(value ?? '');
        // Recognize Markdown labels, flattened email image links, angle links and bare web URLs.
        const tokens = /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s<>()]+)\)|\[(https?:\/\/[^\s<>\]]+)\](?:[ \t]*<((?:https?:\/\/|mailto:)[^\s<>]+)>)?|<((?:https?:\/\/|mailto:)[^\s<>]+)>|https?:\/\/[^\s<>"'\x60\[\]]+/gi;
        let html = '', end = 0, previous = '';
        for (const match of text.matchAll(tokens)) {
            if (match.index < end) continue;
            const [token, caption, markdown, bracket, destination, angle] = match;
            let href = markdown ?? destination ?? bracket ?? angle ?? token;
            if (!(markdown || bracket || angle)) {
                href = href.replace(/[.,;:!?]+$/, '');
                let closing = href.split(')').length - href.split('(').length;
                while (href.endsWith(')') && closing > 0) {
                    href = href.slice(0, -1);
                    closing--;
                }
            }
            let url;
            try { url = new URL(href); } catch { continue; }
            if (!['https:', 'http:', 'mailto:'].includes(url.protocol) || url.username || url.password) continue;

            let before = text.slice(end, match.index);
            end = match.index + token.length - (markdown || bracket || angle ? 0 : token.length - href.length);
            const facebookImage = bracket && !destination &&
                ((url.hostname === 'static.xx.fbcdn.net' && url.pathname.startsWith('/rsrc.php/')) ||
                (url.hostname === 'www.facebook.com' && url.pathname === '/email_open_log_pic.php'));
            if (facebookImage) {
                html += renderText(before);
                previous = '';
                continue;
            }
            let label = caption ?? linkLabel(url);
            if (angle && (url.hostname === 'www.facebook.com' || url.protocol === 'mailto:') &&
                before.toLowerCase().endsWith(label.toLowerCase()) &&
                !/[\p{L}\p{N}]/u.test(before.at(-label.length - 1) ?? '')) {
                label = before.slice(-label.length);
                before = before.slice(0,-label.length);
            } else if (angle && !/\s$/.test(before)) {
                const attachedLabel = /(?:^|[\n:|])[ \t]*([\p{L}\p{N}][\p{L}\p{N} '&’/-]{0,45})$/u.exec(before);
                if (attachedLabel) {
                    label = attachedLabel[1];
                    before = before.slice(0,-label.length);
                } else if (/[\p{L}\p{N}]$/u.test(before)) before += ' ';
            }
            // Some flattened notifications put the CTA text on its own line after the URL.
            if (label === 'View photo') {
                const trailingLabel = /^\nView photo(?=[ \t]*(?:\n|$))/i.exec(text.slice(end));
                if (trailingLabel) end += trailingLabel[0].length;
            }
            if (href === previous && !before.trim()) continue;
            html += renderText(before) + `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${escape(label)}</a>`;
            previous = href;
        }
        return html + renderText(text.slice(end));
    }
    function render(message, renderText = escape) {
        const result = parts(message);
        const body = result.body ? renderLinks(result.body, renderText) : result.collapsed ? '<span class="muted">No new reply text</span>' : '';
        return `<div class="studio-chat-body studio-email-body" style="white-space:pre-wrap;overflow-wrap:anywhere">${body}</div>` +
            (result.collapsed ? `<details class="studio-email-signature"><summary>Show quoted text and signature</summary><div class="studio-chat-body" style="white-space:pre-wrap;overflow-wrap:anywhere">${escape(result.original)}</div></details>` : '');
    }
    const api = {split,parts,render,renderLinks};
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.StudioEmailBody = api;
})(typeof window !== 'undefined' ? window : null);
