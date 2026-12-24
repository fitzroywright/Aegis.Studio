const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {resolve} = require('node:path');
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
    const payment=w.document.querySelector('.fd-payment-card');
    const summary=payment.querySelector('table[aria-label="Payment summary"]');
    const deposit=payment.querySelector('table[aria-label="Deposit"]');
    const actions=payment.querySelector('[aria-label="Payment actions"]');
    assert.ok(summary.querySelector('th[scope="row"]'));
    assert.deepEqual([...deposit.querySelectorAll('th')].map(heading=>heading.textContent),['Required deposit','Deposit paid','Deposit outstanding']);
    assert.ok(actions.querySelector('[data-fd-payment]'));
    assert.ok(actions.querySelector('[data-fd-payment-history]'));
    assert.ok(actions.querySelector('[data-fd-issue-refund]'));
    assert.ok(actions.querySelector('[data-fd-deposit-request]'));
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

test('the appointment grid keeps type and source separate and the enquiry sidebar omits arrival and finance', async t => {
    const {w, fixture, render} = setup(t);
    fixture.enquiries[0].body = 'Please quote for our wedding.\r\n \t\r\n\r\n[Venue](https://example.test/wedding?ref=studio)\r\nSaturday afternoon\n\nThank you.';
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
    const link = w.document.querySelector('.fd-message-box a');
    assert.equal(link.textContent, 'Venue');
    assert.equal(link.getAttribute('href'), 'https://example.test/wedding?ref=studio');
    const next = w.document.querySelector('[data-fd-selected-next]');
    assert.ok(next.nextElementSibling.querySelector('[data-fd-prepare]'));
    const message = w.document.querySelector('.fd-message-box');
    assert.equal(message.querySelector('p').textContent, 'Please quote for our wedding.\n\nVenue\nSaturday afternoon\n\nThank you.');
    assert.ok(w.document.querySelector('.fd-customer-heading [data-fd-open-conversation]'));
    assert.equal(w.document.querySelector('.fd-enquiry-panel [data-fd-conversation]'),null);
    assert.ok(message.previousElementSibling.querySelector('[data-fd-dismiss-message]'));
});

test('the appointment sidebar shows one deposit explanation and keeps distinct confirmation blockers',async t=>{
    const {w,fixture,render,settle}=setup(t);
    const depositBlocker='The required deposit is not satisfied. Record the deposit or obtain an Operations Manager override before confirming.';
    const routingBlocker='Route the booking to a business workspace before confirmation.';
    let blocker=depositBlocker;
    const action={key:'collect-deposit',title:'Collect deposit',reason:'The required deposit has not been fully recorded.'};
    fixture.requests[0].status='AwaitingDeposit';
    fixture.custom=url=>{
        if(url==='/api/jobs/expected/connected-workflow')return {data:{stage:'Pending'},canFrontDesk:true,bookingConfirmationBlocker:blocker};
        if(url==='/api/work/next-actions')return [
            {kind:'job',entityId:'expected',action,canManage:true},
            {kind:'enquiry',entityId:'inquiry',action:{key:'match-client',title:'Assign a client',reason:'The sender has not been matched to a client record.'},canManage:true}
        ];
    };
    w.eval(readFileSync(resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/studio-next-actions.js'),'utf8'));
    const openBooking=async()=>{
        await render();
        w.document.querySelector('[data-fd-row-open="booking-expected"]').click();
        await settle();
        return w.document.querySelector('.fd-appointment-action');
    };
    let sidebar=await openBooking();
    assert.equal(sidebar.querySelector('.studio-next-reason').textContent,depositBlocker);
    assert.equal(sidebar.textContent.split(depositBlocker).length-1,1);
    assert.doesNotMatch(sidebar.textContent,/not been fully recorded/);
    assert.equal(sidebar.querySelector('[data-fd-confirm]'),null);
    blocker=routingBlocker;
    sidebar=await openBooking();
    assert.equal(sidebar.querySelector('.studio-next-reason').textContent,action.reason);
    assert.ok(sidebar.textContent.includes(routingBlocker));
    blocker=null;
    action.key='confirm-booking';
    sidebar=await openBooking();
    assert.ok(sidebar.querySelector('[data-fd-confirm]'));
    assert.equal(sidebar.querySelector('[data-next-activate]'),null);
    selectEnquiries(w);
    await settle();
    const enquiry=w.document.querySelector('.fd-enquiry-panel');
    assert.match(enquiry.querySelector('[data-next-activate]').textContent,/Assign a client/);
    assert.equal(enquiry.querySelector('[data-fd-conversation]').textContent,'Reply');
    assert.match(enquiry.querySelector('.studio-next-reason').textContent,/not been matched to a client record/);
});

test('the future appointment countdown switches to the arrival flow at midnight in Jamaica', async t => {
    const {w, fixture, render, settle} = setup(t);
    fixture.now = '2026-10-30T03:30:00Z'; // Still October 29 in Jamaica.
    fixture.requests[0].request.eventDate = '2026-10-30';
    fixture.requests[0].request.startsAtUtc = '2026-10-30T14:00:00Z';
    fixture.reception[0].businessDate = '2026-10-30';
    let rollover;
    const setTimeout=w.setTimeout.bind(w);
    w.setTimeout=(callback,delay,...args)=>{
        if(delay===90*60*1000)rollover=callback;
        return setTimeout(callback,delay,...args);
    };
    await render();
    const type = w.document.querySelector('[data-fd-type]');
    type.value = 'all';
    type.dispatchEvent(new w.Event('change'));
    w.document.querySelector('[data-fd-row-open="booking-expected"]').click();
    await settle();
    assert.equal(w.document.querySelector('[data-fd-appointment-countdown]').textContent, 'In 1 day');
    assert.equal(w.document.querySelector('[data-fd-date]').value, '2026-10-29');
    assert.equal(w.document.querySelector('[data-fd-arrival-status]').hidden, true);
    assert.equal(w.document.querySelector('[data-fd-reception-action]'), null);
    assert.equal(fixture.calls.filter(({url})=>url.startsWith('/api/frontdesk/reception?')).length, 1);
    assert.ok(rollover);
    fixture.now = '2026-10-30T05:00:00Z';
    rollover();
    await settle();
    assert.equal(w.document.querySelector('[data-fd-appointment-countdown]').hidden, true);
    assert.match(w.document.querySelector('.fd-arrival-progress [aria-current="step"]').textContent, /Expected/);
    assert.ok(w.document.querySelector('[data-fd-reception-action="Arrive"]'));
    assert.equal(w.document.querySelector('[data-fd-date]').value, '2026-10-29');
});

test('an appointment today with no start time offers check-in without changing the date filter', async t => {
    const {w, fixture, render, settle} = setup(t);
    fixture.now = '2026-10-30T12:00:00Z';
    fixture.requests[0].request.eventDate = '2026-10-30';
    delete fixture.requests[0].request.startsAtUtc;
    fixture.reception[0].businessDate = '2026-10-30';
    await render();
    const type = w.document.querySelector('[data-fd-type]');
    type.value = 'all';
    type.dispatchEvent(new w.Event('change'));
    w.document.querySelector('[data-fd-row-open="booking-expected"]').click();
    await settle();
    assert.equal(type.value, 'all');
    assert.equal(w.document.querySelector('[data-fd-date]').value, '2026-10-29');
    assert.match(w.document.querySelector('.fd-arrival-progress [aria-current="step"]').textContent, /Expected/);
    assert.ok(w.document.querySelector('[data-fd-reception-action="Arrive"]'));
    assert.match(w.document.querySelector('.fd-time-unavailable').textContent, /Time Not Set/);
    assert.equal(w.document.querySelector('[data-fd-appointment-countdown]').hidden, true);
    assert.equal(fixture.calls.filter(({url})=>url.startsWith('/api/frontdesk/reception?from=2026-10-30T05%3A00%3A00.000Z')).length, 1);
});

test('past appointments show the last recorded stage or that no arrival was recorded', async t => {
    const {w, fixture, render, settle} = setup(t);
    fixture.now = '2026-10-30T15:00:00Z';
    await render();
    const select = async id => {
        w.document.querySelector(`[data-fd-row-open="booking-${id}"]`).click();
        await settle();
        return w.document.querySelector('[data-fd-arrival-detail]');
    };
    const past = await select('arrived');
    assert.match(past.textContent, /Arrived/);
    assert.equal(past.querySelector('time').dateTime, '2026-10-29T13:04:00Z');
    assert.equal(w.document.querySelector('.fd-arrival-progress'), null);
    assert.equal(w.document.querySelector('[data-fd-reception-action]'), null);
    assert.equal((await select('expected')).textContent, 'No arrival recorded');
});

 test('email message sidebar displays original To addresses, not sender or workspace guesses', async t => {
    const {w, fixture, render, settle} = setup(t);
    let recipientAddresses=['studio@example.test','alias@example.test'];
    fixture.custom=url=>url==='/api/conversations/inquiry'?{channel:'Email',messages:[
        {visibility:'Internal',body:'Private note',recipientAddresses:['wrong@example.test']},
        {visibility:'External',body:'Please quote.\n\nOn Monday, Studio wrote:\n> Previous message',recipientAddresses}
    ]}:undefined;
    await render();
    selectEnquiries(w);
    await settle();
    const recipient=()=>w.document.querySelector('.fd-context-title [data-fd-message-recipient]');
    assert.equal(recipient().textContent,'To: studio@example.test, alias@example.test');
    assert.match(w.document.querySelector('.fd-message-box p').textContent,/^Please quote\./);
    const box=w.document.querySelector('.fd-message-box');
    const body=box.querySelector(':scope > .fd-message-body');
    const footer=box.querySelector(':scope > .fd-message-footer');
    const toggle=footer.querySelector('[data-fd-expand-email]');
    assert.ok(toggle);
    assert.equal(body.nextElementSibling,footer);
    assert.equal(body.contains(toggle),false);
    assert.equal(toggle.checked,false);
    assert.equal(body.querySelector('[data-fd-full-email]').hidden,true);
    body.scrollTop=100;
    toggle.click();
    assert.equal(body.querySelector('p').hidden,true);
    assert.equal(body.querySelector('[data-fd-full-email]').hidden,false);
    assert.equal(body.scrollTop,0);
    toggle.click();
    assert.equal(body.querySelector('p').hidden,false);
    assert.equal(body.querySelector('[data-fd-full-email]').hidden,true);
    recipientAddresses=[];
    w.fdTest.clearDetails();
    await render();
    selectEnquiries(w);
    await settle();
    assert.equal(recipient().textContent,'To: Not recorded');
});
