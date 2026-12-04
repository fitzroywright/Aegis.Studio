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

async function openQuotation(t, fetchPdf) {
    const { window } = new JSDOM('<body data-studio-view="frontdesk"><main></main></body>', { runScripts: 'outside-only' });
    t.after(() => window.close());
    window.genericView = window.document.querySelector('main');
    window.frontDeskWorkspaces = [];
    window.esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
    window.StudioCommercialUI = { permissions: async () => [], xButton: () => '<button data-quote-back></button>', table: () => '', priceSummary: () => '' };
    window.json = async url => {
        if (url === route) return [quote];
        assert.equal(url, route + '/' + quote.id);
        return { quote, revisions: [], communications: [] };
    };
    window.fetch = fetchPdf;
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    window.HTMLDialogElement.prototype.close = function () {
        this.open = false;
        this.dispatchEvent(new window.Event('close'));
    };
    for (const file of ['studio-dialog.js', 'studio-quotations.js'])
        window.eval(fs.readFileSync(path.join(webRoot, file), 'utf8'));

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
