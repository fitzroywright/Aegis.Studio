const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { JSDOM } = require('jsdom');

test('calendar preview and schedule editor preserve effective dates and named weekdays', async t => {
    const dom = new JSDOM('<body data-studio-view="business-calendar"><main></main><aside></aside></body>',
        { runScripts:'outside-only' });
    t.after(() => dom.window.close());
    const w = dom.window;
    w.genericView = w.document.querySelector('main');
    w.conversationView = w.document.querySelector('aside');
    w.studioDialogActions = label => '<button type="submit">' + label + '</button>';
    w.studioDialog = (title, markup) => {
        const dialog = w.document.createElement('dialog');
        dialog.innerHTML = markup;
        dialog.setAttribute('open', '');
        dialog.close = () => dialog.remove();
        w.document.body.append(dialog);
        return dialog;
    };
    w.studioReportError = (_, error) => assert.fail(error.message);
    w.studioShowError = error => assert.fail(error.message);
    const date = '2026-12-14';
    const data = {
        date, settings:{name:'Studio', activationDate:null, schedules:[{
            effectiveFrom:date, holidayPolicy:'Closed',
            periods:[{day:'Saturday', hours:{opens:'10:00:00', closes:'18:00:00'}}]
        }]},
        exceptions:[], holidays:[], synchronization:[], synchronizationEnabled:false,
        preview:[{date, periods:[], reason:'Seasonal closure'}]
    };
    let saved;
    w.json = async (url, request) => {
        if (request) {
            assert.equal(url,'/api/admin/business-calendar/settings');
            saved = JSON.parse(request.body);
            return null;
        }
        return data;
    };
    for (const file of ['studio-page.js','studio-business-calendar.js'])
        w.eval(readFileSync(join(__dirname,'../../Aegis.Studio.Web/wwwroot',file),'utf8'));
    await w.StudioBusinessCalendar.render();
    assert.match(w.genericView.textContent,/Saturday 10:00–18:00/);
    assert.match(w.genericView.textContent,/Seasonal closure/);
    w.genericView.querySelector('[data-calendar-action=schedule-0]').click();
    const form = w.document.querySelector('dialog form');
    assert.equal(form.elements.weekday.value,'6');
    assert.equal(form.elements.policy.value,'2');
    form.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(saved.schedules,[{
        effectiveFrom:date, holidayPolicy:2, periods:[{day:6,hours:{opens:'10:00:00',closes:'18:00:00'}}]
    }]);
});
