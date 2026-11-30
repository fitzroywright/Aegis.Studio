const assert = require('node:assert/strict');
const test = require('node:test');
const setup = require('./frontdesk-reception-fixture.cjs');

test('Front Desk records all six reception stages from the existing appointment sidebar', async t => {
    const {w, fixture, render, settle} = setup(t);
    const jobId = 'expected';
    const labels = ['Expected', 'Arrived', 'With Photographer', 'Photography In Progress', 'Ready to Leave', 'Departed'];
    const operations = [
        ['Arrive','arrivedAtUtc'], ['Handover','handoverAtUtc'], ['Start','startedAtUtc'],
        ['Complete','finishedAtUtc'], ['Depart','departedAtUtc']
    ];
    let step = 0;
    fixture.custom = async (url, options) => {
        if (url !== '/api/frontdesk/jobs/' + jobId + '/reception') return undefined;
        const request = JSON.parse(options.body);
        assert.equal(options.method, 'POST');
        assert.equal(request.businessDate, '2026-10-29');
        assert.match(request.operationId, /^[0-9a-f-]{36}$/i);
        const [action, timestamp] = operations[step];
        assert.equal(request.action, action);
        step++;
        const reception = fixture.reception.find(row => row.jobId === jobId);
        Object.assign(reception, {
            stage:labels[step], [timestamp]:'2026-10-29T13:0' + step + ':00Z',
            canStart:action === 'Handover', canComplete:action === 'Start'
        });
        return reception;
    };

    await render();
    await settle();
    w.document.querySelector('[data-fd-row-open="booking-' + jobId + '"]').click();
    await settle();
    const progress = () => w.document.querySelector('.fd-selected-request .fd-arrival-progress');
    assert.equal(progress().querySelectorAll('li').length, 6);
    assert.match(progress().querySelector('[aria-current=step]').textContent, /Expected/);
    for (let i = 0; i < operations.length; i++) {
        const button = w.document.querySelector('[data-fd-reception-action="' + operations[i][0] + '"]');
        assert.ok(button, 'the sidebar shows the next valid reception action');
        button.click();
        await settle();
        assert.ok(progress().querySelector('[aria-current=step]').textContent.includes(labels[i + 1]));
        assert.equal(progress().querySelectorAll('time').length, i + 1);
    }
    assert.equal(w.document.querySelector('[data-fd-reception-action]'), null);
    assert.equal(fixture.calls.filter(call => call.options?.method === 'POST').length,5);
});

test('read-only reception data exposes timestamps without transition controls', async t => {
    const {w, fixture, render, settle} = setup(t);
    fixture.reception.find(row => row.jobId === 'arrived').canRecord = false;
    await render();
    await settle();
    w.document.querySelector('[data-fd-row-open="booking-arrived"]').click();
    await settle();
    const panel = w.document.querySelector('.fd-selected-request');
    assert.match(panel.querySelector('.fd-arrival-progress [aria-current=step]').textContent, /Arrived/);
    assert.ok(panel.querySelector('time[datetime="2026-10-29T13:04:00Z"]'));
    assert.equal(panel.querySelector('[data-fd-reception-action]'), null);
});
