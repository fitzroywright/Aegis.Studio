const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {resolve} = require('node:path');
const {JSDOM} = require('jsdom');

test('booking calendar groups pins, shows overflow and details, filters, and opens jobs', async t => {
    const dom = new JSDOM('<body data-studio-view="booking-calendar"><div id="conversationView"></div><main id="genericView"></main></body>',
        {url:'https://studio.test',runScripts:'outside-only'});
    t.after(()=>dom.window.close());
    const w = dom.window, requests = [], opened = [];
    const date = new Intl.DateTimeFormat('en-CA',{timeZone:'America/Jamaica'}).format(new Date());
    const rows = [
        {id:'first',jobId:'job-1',date,client:'The Taylor family',title:'Family portraits',startsAtUtc:date+'T15:00:00Z',endsAtUtc:date+'T15:45:00Z',location:'BK',confirmed:true,reference:'2026-BK-0108'},
        {id:'second',date,client:'Client B',title:'Birthday portraits',location:'BE',confirmed:false},
        {id:'third',date,client:'Client C',title:'Graduation portraits',location:'BK',confirmed:true}
    ];
    w.json = async url => {
        const parsed = new URL(url,w.location.href);
        assert.equal(parsed.pathname,'/api/frontdesk/booking-calendar');
        requests.push(parsed.searchParams.get('from'));
        return {bookings:rows};
    };
    w.studioNavigate = (view,options) => opened.push([view,options.jobId]);
    for(const file of ['studio-page.js','booking-calendar.js'])
        w.eval(readFileSync(resolve(__dirname,'../../Aegis.Studio.Web/wwwroot',file),'utf8'));
    await w.StudioBookingCalendar.render();

    const find = selector => w.document.querySelector(selector);
    const detail = find('[data-cal-details]');
    assert.equal(find('.is-today [data-cal-date]').dataset.calDate,date);
    assert.equal(find('.is-today .booking-cal-more').textContent,'+1 more');
    find('.is-today .booking-cal-more').click();
    assert.equal(detail.querySelectorAll('[data-cal-pin]').length,3);
    assert.ok(detail.querySelector('[data-cal-pin=first] .booking-cal-dot'));
    assert.ok(detail.querySelector('[data-cal-pin=second].is-pending .booking-cal-dot'));
    detail.querySelector('[data-cal-pin=first]').click();
    assert.match(detail.textContent,/Taylor family/);
    assert.match(detail.textContent,/Kings Plaza/);
    assert.match(detail.textContent,/10:00/i);
    assert.match(detail.textContent,/2026-BK-0108/);
    detail.querySelector('[data-cal-open]').click();
    assert.deepEqual(opened,[['workspaces','job-1']]);

    const location = find('[data-cal-location]');
    location.value = 'East Queen Street';
    location.dispatchEvent(new w.Event('change'));
    assert.deepEqual([...find('[data-cal-days]').querySelectorAll('[data-cal-pin]')].map(pin=>pin.dataset.calPin),['second']);
    const status = find('[data-cal-status]');
    status.value = 'confirmed';
    status.dispatchEvent(new w.Event('change'));
    assert.equal(find('[data-cal-days] [data-cal-pin]'),null);

    const initial = find('[data-cal-month]').textContent;
    find('[data-cal-step="1"]').click();
    await new Promise(resolve=>setImmediate(resolve));
    assert.notEqual(find('[data-cal-month]').textContent,initial);
    assert.notEqual(requests[0],requests[1]);
    find('[data-cal-today]').click();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(find('[data-cal-month]').textContent,initial);
});

test('calendar pins use the same thin border on every edge', t => {
    const dom = new JSDOM('<style></style>');
    t.after(()=>dom.window.close());
    const style = dom.window.document.querySelector('style');
    style.textContent = readFileSync(resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/css/pages/booking-calendar.css'),'utf8');
    const rules = [...style.sheet.cssRules];
    const shared = rules.find(rule=>rule.selectorText==='.booking-cal-pin, .booking-cal-pill' && rule.style.getPropertyValue('border'));
    assert.match(shared.style.getPropertyValue('border'),/^1px solid/);
    const pin = rules.find(rule=>rule.selectorText==='.booking-cal-pin');
    assert.ok(pin);
    assert.equal(pin.style.getPropertyValue('border-inline-start'),'');
    assert.equal(pin.style.getPropertyValue('border-left'),'');
});

test('confirmed bookings have a neutral surface, pending bookings use amber and status marks are dots', t => {
    const dom = new JSDOM('<style></style>');
    t.after(()=>dom.window.close());
    const style = dom.window.document.querySelector('style');
    style.textContent = readFileSync(resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/css/pages/booking-calendar.css'),'utf8');
    const rules = [...style.sheet.cssRules];
    const confirmed = rules.find(rule=>rule.selectorText==='.booking-cal-pin, .booking-cal-pill, .booking-cal-legend span');
    const pending = rules.find(rule=>rule.selectorText?.startsWith('.booking-cal-pin.is-pending'));
    assert.match(confirmed.style.getPropertyValue('--pin-surface'),/--theme-text/);
    assert.doesNotMatch(confirmed.style.getPropertyValue('--pin-surface'),/--pin-accent/);
    assert.match(pending.style.getPropertyValue('--pin-surface'),/--theme-warning-surface/);
    const dot = rules.find(rule=>rule.selectorText==='.booking-cal-dot');
    assert.equal(dot.style.getPropertyValue('border-radius'),'50%');
    assert.equal(dot.style.getPropertyValue('background'),'var(--pin-accent)');
    assert.ok(!rules.some(rule=>rule.selectorText?.includes('booking-cal-tack')));
});
