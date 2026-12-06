const {test} = require('node:test');
const assert = require('node:assert/strict');
const setup = require('./frontdesk-reception-fixture.cjs');

function selectEnquiries(w) {
    const type = w.document.querySelector('[data-fd-type]');
    type.value = 'enquiries';
    type.dispatchEvent(new w.Event('change', {bubbles:true}));
}

test('pending deposit leaves arrival Expected and disables reception actions', async t => {
    const {w, fixture, render, settle} = setup(t);
    fixture.requests[0].status = 'AwaitingDeposit';
    fixture.requests[0].request.requiredDeposit = 5000;
    await render();
    w.document.querySelector('[data-fd-row-open="booking-expected"]').click();
    await settle();
    assert.match(w.genericView.querySelector('[aria-current=step]').textContent, /Expected/);
    assert.equal(w.genericView.querySelector('[data-fd-reception-action]'), null);
});

test('a failed reception read explicitly shows unavailable arrivals instead of inventing expected states', async t => {
    const {w, fixture, render} = setup(t);
    fixture.failReception = true;
    await render();
    assert.match(w.document.querySelector('.fd-reception').textContent, /Arrival status is unavailable/);
    assert.equal(w.document.querySelector('[data-fd-reception-action]'), null);
    assert.equal(w.document.querySelector('.fd-arrival-progress'), null);
});

test('inquiries remain a separate task and date controls load a Jamaica-local reception day', async t => {
    const {w, fixture, render} = setup(t);
    await render();
    assert.ok(fixture.calls.some(c => c.url.includes('from=2026-10-29T05%3A00%3A00.000Z')));
    selectEnquiries(w);
    assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length, 1);
    assert.match(w.genericView.textContent, /Wedding quote/);
});

test('an unauthorized account cannot request reception or job data', async t => {
    const {w, fixture, render} = setup(t);
    fixture.role = false;
    await render();
    assert.match(w.genericView.textContent, /not assigned/);
    assert.equal(fixture.calls.some(call => call.url === '/api/jobs' || call.url.startsWith('/api/frontdesk/reception?')), false);
});

test('the appointment grid keeps its existing columns and the enquiry sidebar omits arrival and finance', async t => {
    const {w, fixture, render} = setup(t);
    fixture.enquiries[0].body = 'Please quote for our wedding. [Venue](https://example.test/wedding?ref=studio)';
    fixture.enquiries[0].canDismiss = true;
    await render();
    const headers = () => [...w.document.querySelectorAll('thead th')];
    assert.equal(headers().length, 6);
    assert.match(headers()[0].textContent, /Client \/ enquiry/);
    assert.match(headers()[5].textContent, /Date Due/);
    assert.ok(w.document.querySelector('.fd-selected-request .fd-arrival-progress'));
    selectEnquiries(w);
    assert.equal(headers().length, 6);
    assert.equal(w.document.querySelector('.fd-selected-request .fd-arrival-progress'), null);
    assert.equal(w.document.querySelector('.fd-selected-request [data-fd-payment]'), null);
    const link = w.document.querySelector('.fd-enquiry-message a');
    assert.equal(link.textContent, 'Venue');
    assert.equal(link.getAttribute('href'), 'https://example.test/wedding?ref=studio');
    const next = w.document.querySelector('[data-fd-selected-next]');
    assert.ok(next.nextElementSibling.querySelector('[data-fd-prepare]'));
    const message = w.document.querySelector('.fd-enquiry-message');
    assert.ok(message.parentElement.nextElementSibling.querySelector('[data-fd-conversation]'));
    assert.ok(message.nextElementSibling.matches('[data-fd-dismiss-message]'));
});
