(() => {
    const api = '/api/admin/business-calendar';
    const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const time = value => (value || '').slice(0, 5);
    const field = (name, label, value = '', type = 'text', required = true) =>
        `<label>${label}<input name="${name}" type="${type}" value="${esc(value)}" ${required ? 'required' : ''}></label>`;
    const button = (action, label) => `<button type="button" class="action" data-calendar-action="${action}">${label}</button>`;

    function editor(title, markup, save, refresh) {
        const dialog = studioDialog(title, `<form class="studio-compact-form">${markup}<div role="alert"></div>${studioDialogActions('Save')}</form>`);
        const form = dialog.querySelector('form');
        form.onsubmit = async event => {
            event.preventDefault();
            const submit = form.querySelector('[type=submit]');
            submit.disabled = true;
            try {
                await save(new FormData(form), form);
                dialog.close();
                await refresh();
            } catch (error) {
                if (dialog.open) studioReportError(form.querySelector('[role=alert]'), error);
                else studioShowError(error);
            } finally {
                submit.disabled = false;
            }
        };
        return form;
    }

    const request = (path, method, data) => json(api + path, {method,
        headers: {'Content-Type': 'application/json'}, body: data === undefined ? undefined : JSON.stringify(data)});

    function periodRow(period, weekly) {
        return `<div class="studio-compact-form" data-period>${weekly ? `<label>Opening day<select name="weekday">${weekdays.map((day, index) =>
            `<option value="${index}" ${(typeof period?.day === 'string' ? weekdays.indexOf(period.day) : period?.day) === index ? 'selected' : ''}>${day}</option>`).join('')}</select></label>` : ''}
            ${field('opens', 'Opens', time(period?.hours?.opens ?? period?.opens), 'time')}
            ${field('closes', 'Closes', time(period?.hours?.closes ?? period?.closes), 'time')}
            ${button('remove-period', 'Remove period')}</div>`;
    }

    const periodList = (periods, weekly) => `<div data-periods>${periods.map(period => periodRow(period, weekly)).join('')}</div>
        ${button('add-period', 'Add operating period')}`;
    const readPeriods = (form, weekly) => [...form.querySelectorAll('[data-period]')].map(row => {
        const hours = {opens: row.querySelector('[name=opens]').value + ':00', closes: row.querySelector('[name=closes]').value + ':00'};
        return weekly ? {day: Number(row.querySelector('[name=weekday]').value), hours} : hours;
    });
    function bindPeriods(form, weekly) {
        form.addEventListener('click', event => {
            const action = event.target.closest('[data-calendar-action]');
            if (action?.dataset.calendarAction === 'add-period')
                form.querySelector('[data-periods]').insertAdjacentHTML('beforeend', periodRow(null, weekly));
            if (action?.dataset.calendarAction === 'remove-period') action.closest('[data-period]').remove();
        });
    }

    function editSchedule(data, existing, refresh) {
        const policy = existing?.holidayPolicy;
        const form = editor('Opening days and operating hours',
            field('name', 'Calendar name', data.settings.name) +
            field('effective', 'Schedule effective from', existing?.effectiveFrom || data.date, 'date') +
            field('activation', 'Enforcement activation date', data.settings.activationDate, 'date', false) +
            `<label>Public holiday policy<select name="policy" required><option value="">Choose a policy</option>
             <option value="1" ${policy === 1 || policy === 'FollowSchedule' ? 'selected' : ''}>Follow weekly schedule</option>
             <option value="2" ${policy === 2 || policy === 'Closed' ? 'selected' : ''}>Closed on public holidays</option></select></label>
             ${periodList(existing?.periods || [], true)}`,
            (fields, form) => {
                const effectiveFrom = fields.get('effective');
                const schedules = data.settings.schedules.filter(s => s.effectiveFrom !== effectiveFrom);
                schedules.push({effectiveFrom, holidayPolicy: Number(fields.get('policy')), periods: readPeriods(form, true)});
                return request('/settings', 'PUT', {name: fields.get('name'), activationDate: fields.get('activation') || null, schedules});
            }, refresh);
        bindPeriods(form, true);
    }

    function editException(date, existing, refresh) {
        const form = editor('Calendar exception', field('date', 'Date', existing?.date || date, 'date') +
            field('reason', 'Reason', existing?.reason) + '<p>Remove every period to close for the day.</p>' +
            periodList(existing?.periods || [], false),
            (fields, form) => request('/exceptions', 'PUT', {date: fields.get('date'), reason: fields.get('reason'),
                periods: readPeriods(form, false)}), refresh);
        bindPeriods(form, false);
    }

    function editHoliday(date, holiday, refresh) {
        editor(holiday ? 'Override public holiday' : 'Add public holiday',
            field('name', 'Name', holiday?.name) + field('date', 'Actual date', holiday?.date || date, 'date') +
            field('observedDate', 'Observed date', holiday?.observedDate, 'date', false) +
            field('reason', 'Reason', holiday?.overrideReason) +
            (holiday ? `<label><input name="suppressed" type="checkbox" ${holiday.suppressed ? 'checked' : ''}>Suppress holiday</label>` : ''),
            fields => request('/holidays', 'PUT', {name: fields.get('name'), date: fields.get('date'),
                observedDate: fields.get('observedDate') || null, reason: fields.get('reason'),
                overrideKey: holiday?.key ?? null, suppressed: fields.has('suppressed')}), refresh);
    }

    const hours = periods => periods.map(period => `${time(period.opens)}–${time(period.closes)}`).join(', ') || 'Closed';
    const table = (columns, rows) => `<div class="fd-appointment-scroll"><table class="fd-next-table"><thead><tr>${columns.map(column =>
        `<th scope="col">${column}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell =>
        `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

    async function render(from) {
        const current = StudioPage.begin('business-calendar');
        conversationView.classList.add('hidden');
        genericView.classList.remove('hidden');
        genericView.innerHTML = '<p role="status">Loading business calendar…</p>';
        const data = await json(api + '/' + (from ? '?from=' + encodeURIComponent(from) : ''));
        if (!current()) return;
        const refresh = () => current() ? render(data.date) : undefined;
        const latest = data.synchronization[0];
        const lastSuccess = data.synchronization.find(run => run.succeeded);
        genericView.innerHTML = StudioPage.html({title: 'Business Calendar', scroll: true, content: `
            <div class="admin-generated-sections">
            <section class="admin-card"><h2>${esc(data.settings.name)}</h2>
            <p>Jamaica · America/Jamaica · ${data.settings.activationDate ? 'Enforcement from ' + esc(data.settings.activationDate) : 'Enforcement inactive'}</p>
            <h3>Opening days and operating hours</h3>${button('schedule', 'Add effective schedule')}
            ${data.settings.schedules.length ? table(['Effective from', 'Hours', ''], data.settings.schedules.map((schedule, index) =>
                [esc(schedule.effectiveFrom), esc(schedule.periods.map(period => (weekdays[period.day] || period.day) + ' ' + hours([period.hours])).join(' · ') || 'Closed all week'),
                    button('schedule-' + index, 'Edit')])) : '<p>Set operating hours and a holiday policy to configure the calendar.</p>'}</section>
            <section class="admin-card"><h2>Calendar preview</h2>${field('preview', 'Starting date', data.date, 'date')}
            ${table(['Date', 'Hours', 'Holiday or exception'], data.preview.map(day => [esc(day.date), esc(hours(day.periods)), esc(day.reason || '')]))}</section>
            <section class="admin-card"><h2>Calendar exceptions</h2>${button('exception', 'Add exception')}
            ${table(['Date', 'Reason', 'Hours', ''], data.exceptions.map((item, index) =>
                [esc(item.date), esc(item.reason), esc(hours(item.periods)), button('exception-' + index, 'Edit') + (item.date >= data.date ? button('removeException-' + index, 'Remove') : '')]))}</section>
            <section class="admin-card"><h2>Public holidays</h2>${button('holiday', 'Add holiday')}
            ${table(['Holiday', 'Actual', 'Observed', 'Source', ''], data.holidays.map((holiday, index) =>
                [esc(holiday.name), esc(holiday.date), esc(holiday.observedDate || '—'),
                    esc(holiday.source + (holiday.suppressed ? ' (suppressed)' : '')), button('holiday-' + index, 'Override')]))}</section>
            <section class="admin-card"><h2>Holiday synchronization</h2>
            <p>${latest ? esc(latest.succeeded ? 'Latest run succeeded.' : latest.error) : 'No synchronization runs recorded.'}
                ${lastSuccess ? ' Last successful download ' + esc(new Date(lastSuccess.completedAt).toLocaleString()) + '.' : ''}</p>
            ${data.synchronizationEnabled ? button('synchronize', 'Synchronize holidays') : '<p>External synchronization is disabled.</p>'}
            ${table(['Completed', 'Provider', 'Status'], data.synchronization.map(run => [esc(new Date(run.completedAt).toLocaleString()),
                esc(run.provider), esc(run.succeeded ? 'Succeeded' : run.error)]))}</section></div>`});
        StudioPage.bind(genericView, current);
        genericView.querySelector('[name=preview]').onchange = event => {
            if (event.target.value) void render(event.target.value).catch(studioShowError);
        };
        for (const control of genericView.querySelectorAll('[data-calendar-action]')) {
            control.onclick = async () => {
                const [action, index] = control.dataset.calendarAction.split('-');
                if (action === 'schedule') editSchedule(data, data.settings.schedules[index], refresh);
                if (action === 'exception') editException(data.date, data.exceptions[index], refresh);
                if (action === 'holiday') editHoliday(data.date, data.holidays[index], refresh);
                if (action === 'removeException') {
                    const date = data.exceptions[index].date;
                    editor('Remove calendar exception', '<p>Restore the scheduled hours and holiday policy for ' +
                        esc(date) + '?</p>', () => request('/exceptions/' + encodeURIComponent(date), 'DELETE'), refresh);
                }
                if (action === 'synchronize') {
                    control.disabled = true;
                    try { await request('/synchronize', 'POST'); await refresh(); }
                    catch (error) { studioShowError(error); }
                    finally { control.disabled = false; }
                }
            };
        }
    }
    window.StudioBusinessCalendar = {render};
})();
