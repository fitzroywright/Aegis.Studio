let studioDialogSequence = 0;

function studioDialog(title, content, options = {}) {
    const dialog = document.createElement('dialog');
    dialog.className = 'studio-work-dialog';
    if (options === true) dialog.classList.add('studio-flyout');
    if (options.size) dialog.dataset.dialogSize = options.size;
    const titleId = 'studio-dialog-title-' + ++studioDialogSequence;
    dialog.setAttribute('aria-labelledby', titleId);
    dialog.innerHTML = `<header class="studio-dialog-heading"><h2 id="${titleId}">${esc(title)}</h2><button class="studio-dialog-close" type="button" data-close aria-label="Close">×</button></header><div class="studio-dialog-body">${content}</div>`;
    document.body.append(dialog);
    dialog.querySelector('[data-close]').onclick = () => dialog.close();
    dialog.querySelector('[data-studio-dialog-cancel]')?.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => dialog.remove(), {once:true});
    dialog.showModal();
    return dialog;
}

function studioDialogActions(action = 'Save', {danger = false} = {}) {
    return `<div class="dialog-actions"><button type="button" data-cancel data-studio-dialog-cancel>Cancel</button><button class="${danger ? 'studio-dialog-danger' : 'primary'}" type="submit">${esc(action)}</button></div>`;
}

function studioDialogDecision(title, fields, action, {danger = false} = {}) {
    const dialog = studioDialog(title, `<form class="studio-compact-form">${fields}${studioDialogActions(action, {danger})}</form>`, {size:'small'});
    const form = dialog.querySelector('form');
    return new Promise(resolve => {
        dialog.addEventListener('close', () => resolve(null), {once:true});
        form.onsubmit = event => {
            event.preventDefault();
            resolve(Object.fromEntries(new FormData(form)));
            dialog.close();
        };
    });
}

async function studioDialogReason(title, label, action, {required = true, danger = false} = {}) {
    const result = await studioDialogDecision(title,
        `<label>${esc(label)}<textarea name="reason" rows="2" autofocus ${required?'required':''}></textarea></label>`,
        action, {danger});
    return result ? result.reason : null;
}


function studioReportError(output, error) {
    if (!output) return;
    output.replaceChildren();
    if (!error) {
        delete output.dataset.studioErrorKind;
        return;
    }
    output.dataset.studioErrorKind = error.kind || 'validation';
    output.textContent = error.message || String(error);
    if (error.code === 'sign_in_required') {
        const signIn = document.createElement('a');
        signIn.href = '/login';
        signIn.target = '_blank';
        signIn.rel = 'noopener';
        signIn.textContent = 'Open sign-in';
        output.append(' ', signIn);
    }
    if (error.diagnostics && output.tagName !== 'P') {
        const disclosure = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Diagnostic details';
        const data = document.createElement('small');
        data.textContent = error.diagnostics.code + ' · HTTP ' + error.diagnostics.status + ' · ' + error.diagnostics.referenceId;
        disclosure.append(summary, data);
        output.append(disclosure);
    }
}

function studioShowError(error) {
    const active = [...document.querySelectorAll('dialog[open]')].at(-1);
    if (active) {
        let output = active.querySelector('[role=alert]');
        if (!output) {
            output = document.createElement('div');
            output.setAttribute('role', 'alert');
            (active.querySelector('.studio-dialog-body') || active).append(output);
        }
        studioReportError(output, error);
        return;
    }
    const title = {permission:'Access required',validation:'Check your entry',warning:'Action blocked',system:'Studio request failed'}[error.kind] ||
        'Studio request failed';
    const dialog = studioDialog(title, '<div role="alert"></div>', {size:'small'});
    studioReportError(dialog.querySelector('[role=alert]'), error);
}
