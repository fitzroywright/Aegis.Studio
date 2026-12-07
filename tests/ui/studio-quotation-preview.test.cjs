const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const webRoot = path.join(__dirname, '../../Aegis.Studio.Web/wwwroot');
const route = '/api/frontdesk/quotations';
const quote = {
    id: 'selected-revision', reference: 'Q-0001', revision: 2, current: false, status: 'Superseded',
    content: { title: 'Family portraits', expiresAt: '2026-12-20', deposit: 0, lines: [] },
    customer: { name: 'Anderson family' }, pricing: { currency: 'JMD', lines: [], total: 2500 }
};
const flush = () => new Promise(resolve => setImmediate(resolve));

function quotationWindow(t, listed, records = listed) {
    const { window } = new JSDOM('<body data-studio-view="frontdesk"><main></main></body>', { runScripts: 'outside-only' });
    t.after(() => window.close());
    window.genericView = window.document.querySelector('main');
    window.esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
    window.StudioCommercialUI = { permissions: async () => [], xButton: () => '<button data-quote-back></button>', table: () => '', priceSummary: () => '' };
    window.json = async url => {
        if (url === route) return listed;
        const record = records.find(item => url === route + '/' + item.id);
        assert.ok(record, url);
        return { quote: record, revisions: [], communications: [] };
    };
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    window.HTMLDialogElement.prototype.close = function () {
        this.open = false;
        this.dispatchEvent(new window.Event('close'));
    };
    for (const file of ['studio-dialog.js', 'studio-quotations.js', 'frontdesk.js'])
        window.eval(fs.readFileSync(path.join(webRoot, file), 'utf8'));

    return window;
}

async function openQuotation(t, fetchPdf) {
    const window = quotationWindow(t, [], [quote]);
    window.fetch = fetchPdf;
    await window.StudioQuotations.render({ quoteId: quote.id });
    window.document.querySelector('[data-quote-preview]').click();
    return window;
}

test('quotation preview uses the selected revision and offers the same PDF for download', async t => {
    let finishFetch;
    const response = new Promise(resolve => { finishFetch = resolve; });
    const window = await openQuotation(t, (url, options) => {
        assert.equal(url, route + '/' + quote.id + '/pdf');
        assert.equal(options.signal.aborted, false);
        return response;
    });
    const pdf = new Blob(['%PDF-1.4'], { type: 'application/pdf' });
    const objectUrl = 'blob:quotation-pdf';
    window.URL.createObjectURL = value => {
        assert.equal(value, pdf);
        return objectUrl;
    };
    const revoked = [];
    window.URL.revokeObjectURL = url => revoked.push(url);
    assert.match(window.document.querySelector('dialog').textContent, /Loading quotation PDF/);
    finishFetch({ ok: true, blob: async () => pdf });
    await flush();

    const frame = window.document.querySelector('iframe');
    const download = window.document.querySelector('[data-pdf-download]');
    assert.equal(frame.hidden, false);
    assert.equal(frame.src, objectUrl);
    assert.equal(download.href, objectUrl);
    assert.equal(download.download, 'Q-0001-R2.pdf');

    window.document.querySelector('dialog').close();
    assert.deepEqual(revoked, [objectUrl]);
});

test('non-PDF responses show an error instead of a blank preview', async t => {
    const window = await openQuotation(t, async () => ({
        ok: true,
        blob: async () => new Blob(['<html>'], { type: 'text/html' })
    }));
    await flush();
    const dialog = window.document.querySelector('dialog');
    assert.equal(dialog.querySelector('iframe').hidden, true);
    assert.equal(dialog.querySelector('[role=alert]').hidden, false);
    assert.match(dialog.querySelector('[role=alert]').textContent, /unreadable quotation PDF/);
});

test('quotation filters and sort update the paged grid and its selected detail', async t => {
    const expiresAt = new Date(Date.now() + 2 * 86400000).toISOString();
    const records = Array.from({ length: 52 }, (_, index) => ({
        ...quote,
        id: 'quote-' + (index + 1),
        reference: 'Q-' + (index + 1),
        status: index < 50 ? 'Draft' : 'Issued',
        current: true,
        content: { ...quote.content, expiresAt, title: index === 51 ? 'School portraits' : quote.content.title }
    }));
    const window = quotationWindow(t, records);
    const { document } = window;
    const find = selector => document.querySelector(selector);
    const selected = () => find('[data-quote][aria-selected=true]')?.dataset.quote;
    const sidebar = () => find('[data-detail]').textContent;
    await window.StudioQuotations.render();

    assert.deepEqual([...document.querySelectorAll('thead [data-sort]')].map(button => button.dataset.sort),
        ['reference', 'customer', 'description', 'issued', 'expires', 'total', 'status']);
    assert.equal(selected(), 'quote-1');
    assert.match(sidebar(), /Q-1 · Revision 2\s*Family portraits/);
    assert.equal(find('[data-count]').textContent, '1–50 of 52 quotations');
    assert.equal(find('[data-quote-prev]').disabled, true);
    find('[data-quote-next]').click();
    await flush();
    assert.equal(find('[data-page]').textContent, 'Page 2 of 2');
    assert.equal(find('[data-quote-next]').disabled, true);
    assert.equal(selected(), 'quote-51');

    const school = find('[data-quote="quote-52"]');
    school.focus();
    school.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    assert.equal(document.activeElement, school);
    assert.equal(selected(), 'quote-52');
    assert.match(sidebar(), /Q-52 · Revision 2\s*School portraits/);

    const status = find('thead [data-status]');
    const statusSort = find('thead [data-sort=status]');
    assert.equal(statusSort.textContent.trim(), '↕');
    assert.equal(statusSort.getAttribute('aria-label'), 'Sort by Status');
    status.value = 'ExpiringSoon';
    status.dispatchEvent(new window.Event('change'));
    assert.equal(find('[data-page]').textContent, 'Page 1 of 1');
    assert.equal(find('[data-count]').textContent, '1–2 of 2 quotations');
    const description = find('[data-filter=description]');
    description.focus();
    description.value = 'school';
    description.dispatchEvent(new window.Event('input'));
    assert.equal(document.activeElement, description);
    assert.equal(find('[data-count]').textContent, '1–1 of 1 quotations');
    description.value = 'mismatch';
    description.dispatchEvent(new window.Event('input'));
    assert.equal(selected(), undefined);
    assert.equal(sidebar(), 'No matching quotations.');

    description.value = '';
    description.dispatchEvent(new window.Event('input'));
    status.value = '';
    status.dispatchEvent(new window.Event('change'));
    const sort = find('[data-sort=reference]');
    sort.click();
    assert.equal(sort.closest('th').getAttribute('aria-sort'), 'ascending');
    assert.equal(find('[data-quote]').dataset.quote, 'quote-1');
    sort.click();
    await flush();
    assert.equal(sort.closest('th').getAttribute('aria-sort'), 'descending');
    assert.equal(sort.querySelector('span').textContent, '↓');
    assert.equal(find('[data-quote]').dataset.quote, 'quote-52');
    assert.equal(selected(), 'quote-52');
    assert.match(sidebar(), /Q-52 · Revision 2\s*School portraits/);
});

test('a direct link selects the page that contains its quotation', async t => {
    const records = Array.from({ length: 51 }, (_, index) => ({ ...quote, id: 'quote-' + index }));
    const window = quotationWindow(t, records);
    await window.StudioQuotations.render({ quoteId: 'quote-50' });
    assert.equal(window.document.querySelector('[data-page]').textContent, 'Page 2 of 2');
    assert.equal(window.document.querySelector('[aria-selected=true]').dataset.quote, 'quote-50');
});

test('quotation rows and sidebar share the Front Desk pill style for each status', async t => {
    const statuses = [
        ['Draft', 'Draft', 'neutral'],
        ['Issued', 'Issued', 'progress'],
        ['AwaitingAcceptance', 'Awaiting Acceptance', 'pending'],
        ['Accepted', 'Accepted', 'confirmed'],
        ['Declined', 'Declined', 'cancelled'],
        ['Expired', 'Expired', 'cancelled'],
        ['Superseded', 'Superseded', 'neutral'],
        ['Cancelled', 'Cancelled', 'cancelled'],
        ['ConvertedToBooking', 'Converted To Booking', 'confirmed']
    ];
    const records = statuses.map(([status]) => ({ ...quote, id: status, status }));
    const window = quotationWindow(t, records);
    const { document } = window;
    await window.StudioQuotations.render();

    for (const [status, caption, tone] of statuses) {
        const row = document.querySelector(`[data-quote="${status}"]`);
        const pill = row.querySelector('.fd-status-pill');
        assert.equal(pill.textContent, caption);
        assert.ok(pill.classList.contains(`fd-status-${tone}`));
        row.click();
        await flush();
        const detailPill = document.querySelector('[data-detail] header .fd-status-pill');
        assert.equal(detailPill.textContent, caption);
        assert.equal(detailPill.className, pill.className);
    }
});

test('quotation detail separates workflow actions, totals, and readable item rows', async t => {
    const record = {
        ...quote, status: 'Issued', current: true, nextAction: 'Send to the customer',
        content: { ...quote.content, deposit: 1000, lines: [{ description: 'Framed portrait' }] },
        pricing: { ...quote.pricing, lines: [{ quantity: 2, unitPrice: 1500, discount: 500, total: 2500 }] }
    };
    const window = quotationWindow(t, [record]);
    window.StudioCommercialUI.permissions = async () => ['studio.quotations.send', 'studio.quotations.cancel'];
    await window.StudioQuotations.render();
    const detail = window.document.querySelector('[data-detail]');
    assert.match(detail.querySelector('h2').textContent, /Family portraits/);
    assert.match(detail.querySelector('.quotation-totals').textContent, /Quotation total.*2,500.*Required deposit.*1,000/s);
    assert.match(detail.querySelector('button.primary[data-quote-action=send]').textContent, /Send Quotation/);
    assert.ok(detail.querySelector('button.action[data-quote-preview]'));
    assert.match(detail.querySelector('.quotation-items tbody').textContent, /Framed portrait.*1,500.*500.*2,500/s);
});

test('New Quote groups fields and saves the item and customer through the existing editor', async t => {
    const window = quotationWindow(t, []);
    window.eval(fs.readFileSync(path.join(webRoot, 'commercial-finance.js'), 'utf8'));
    window.eval(fs.readFileSync(path.join(webRoot, 'studio-quotations.js'), 'utf8'));
    window.eval(`frontDeskWorkspaces=[{id:'w',name:'Portraits'}];
        frontDeskClients=[{id:'c',displayName:'Anderson family'}];`);
    let saved;
    window.json = async (url, request) => {
        if (url === '/api/finance/permissions') return ['studio.quotations.create'];
        if (url === '/api/pos/catalog') return [{ id: 'p', name: 'Portrait package' }];
        if (url === route + '/templates') return [{ id: 't', name: 'Standard', validDays: 14, defaultDeposit: 500 }];
        if (url === '/api/auth/me') return { user: { isAdministrator: true } };
        if (url === route && request?.method === 'POST') { saved = JSON.parse(request.body); return { id: 'new' }; }
        if (['/api/schedule/resources', '/api/studio-employees'].includes(url)) return [];
        throw new Error('Unexpected ' + url);
    };

    const dialog = await window.StudioQuotations.editor({ clientId: 'c' });
    const form = dialog.querySelector('form');
    assert.ok(dialog.classList.contains('quotation-editor'));
    assert.equal(form.querySelector('legend').textContent, 'Customer and quote details');
    assert.equal(form.querySelectorAll('[data-quote-line]').length, 1);
    assert.equal(form.elements.deposit.value, '500');
    form.querySelector('[data-add-line]').click();
    assert.equal(form.querySelectorAll('[data-quote-line]').length, 2);
    form.querySelectorAll('[data-remove-line]')[1].click();
    form.elements.title.value = 'Family portrait';
    form.querySelector('[data-product]').value = 'p';
    form.querySelector('[data-quantity]').value = '2';
    await form.onsubmit(new window.Event('submit'));
    assert.equal(saved.clientId, 'c');
    assert.equal(saved.lines[0].catalogItemId, 'p');
    assert.equal(saved.lines[0].quantity, 2);
    assert.equal(saved.deposit, 500);
    assert.equal(dialog.open, false);
});
