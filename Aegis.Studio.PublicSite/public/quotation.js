const path = '/api/customer-quotation';
const token = window.location.hash.slice(1);
if (token) window.history.replaceState(null, '', window.location.pathname);
const status = document.querySelector('[role=status]');
const quote = document.querySelector('#quote');
const reviewed = document.querySelector('#reviewed');
const actions = [...document.querySelectorAll('[data-decision]')];
const pdf = document.querySelector('#pdf');
let pending = false;

async function request(suffix = '', decision) {
    const response = await fetch(path + suffix, {
        method: decision ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: decision ? JSON.stringify({ decision }) : undefined,
        cache: 'no-store'
    });
    if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.message || 'Quotation link is unavailable.');
    }
    return response;
}

function render(result) {
    const money = value => new Intl.NumberFormat(undefined, { style: 'currency', currency: result.currency }).format(value);
    quote.querySelector('h2').textContent = result.title;
    document.querySelector('#summary').textContent =
        [result.reference, `Revision ${result.revision}`, result.customer, `Valid through ${new Date(result.expiresAt).toLocaleDateString()}`].join(' · ');
    const lines = document.querySelector('#lines');
    lines.replaceChildren(...result.lines.map(line => {
        const item = document.createElement('li');
        item.textContent = `${line.quantity} × ${line.description} at ${money(line.unitPrice)} · Discount ${money(line.discount)} · Tax ${money(line.tax)} · ${money(line.total)}`;
        return item;
    }));
    const entries = [
        ['Original subtotal', result.original], ['Discounts', result.discount], ['Net subtotal', result.net],
        ...result.taxes.map(tax => [`${tax.rateName || tax.treatment} (${tax.rate}%)`, tax.tax]),
        ['Total tax', result.tax], ['Total', result.total], ['Required deposit', result.deposit]
    ];
    document.querySelector('#amounts').replaceChildren(...entries.flatMap(([label, amount]) => {
        const term = document.createElement('dt'), value = document.createElement('dd');
        term.textContent = label;
        value.textContent = money(amount);
        return [term, value];
    }));
    document.querySelector('#notes').replaceChildren(...[
        ['Appointment', [result.appointmentDate, result.startsAt ? new Date(result.startsAt).toLocaleTimeString() : '', result.location].filter(Boolean).join(' · ')],
        ['Notes', result.customerNotes], ['Terms and conditions', result.terms], ['Instructions', result.instructions]
    ].filter(([, copy]) => copy).map(([label, copy]) => {
        const block = document.createElement('section'), title = document.createElement('h3'), text = document.createElement('p');
        title.textContent = label;
        text.textContent = copy;
        block.append(title, text);
        return block;
    }));
    document.querySelector('#response').hidden = result.status !== 'AwaitingAcceptance' || result.decisionStatus === 'Pending';
    status.textContent = result.decisionStatus === 'Pending' ? 'Decision recorded. Awaiting Studio confirmation.'
        : result.decisionStatus === 'Rejected' ? 'Studio could not apply this decision. Contact the studio.'
        : result.status === 'AwaitingAcceptance' ? 'Awaiting your decision' : result.status;
    quote.hidden = false;
}

function enable() {
    for (const button of actions) button.disabled = pending || (button.dataset.decision === 'accept' && !reviewed.checked);
    pdf.disabled = pending;
}

reviewed.onchange = enable;
enable();
for (const button of actions) button.onclick = async () => {
    if (pending) return;
    pending = true;
    enable();
    status.textContent = 'Recording your decision…';
    try { render(await (await request('/decision', button.dataset.decision)).json()); }
    catch (error) { status.textContent = error.message; }
    finally { pending = false; enable(); }
};

pdf.onclick = async () => {
    pending = true;
    enable();
    try {
        const url = URL.createObjectURL(await (await request('/pdf')).blob());
        const link = document.createElement('a');
        link.href = url;
        link.download = 'Studio-Quotation.pdf';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { status.textContent = error.message; }
    finally { pending = false; enable(); }
};

try { render(await (await request()).json()); }
catch (error) { status.textContent = error.message; }
