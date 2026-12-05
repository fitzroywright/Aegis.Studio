window.StudioBookingCalendar = (() => {
    'use strict';
    const timeZone = 'America/Jamaica';
    const todayFormat = new Intl.DateTimeFormat('en-CA', {timeZone, year:'numeric', month:'2-digit', day:'2-digit'});
    const clock = new Intl.DateTimeFormat('en-JM', {timeZone, hour:'numeric', minute:'2-digit'});
    const monthLabel = new Intl.DateTimeFormat('en-JM', {timeZone:'UTC', month:'long', year:'numeric'});
    const dayLabel = new Intl.DateTimeFormat('en-JM', {timeZone:'UTC', weekday:'long', day:'numeric', month:'long', year:'numeric'});
    const weekdays = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    const dateKey = date => date.toISOString().slice(0,10);
    const dayDate = key => new Date(key+'T00:00:00Z');
    const utc = (year,month,day) => new Date(Date.UTC(year,month,day));
    const today = () => todayFormat.format(new Date());
    const monthOffset = (date,by) => utc(date.getUTCFullYear(),date.getUTCMonth()+by,1);
    const dayOffset = (date,by) => utc(date.getUTCFullYear(),date.getUTCMonth(),date.getUTCDate()+by);
    const locationLabel = value => ({BK:'Kings Plaza',BE:'East Queen Street'})[value] || value || 'Location not assigned';
    const startTime = pin => pin.startsAtUtc ? clock.format(new Date(pin.startsAtUtc)) : 'Time not set';
    const statusLabel = pin => pin.confirmed ? 'Confirmed' : 'Pending confirmation';
    const esc = value => window.StudioPage.escape(value);
    let remembered;

    function range(month) {
        const next = monthOffset(month,1);
        return {start:dayOffset(month,-month.getUTCDay()),end:dayOffset(next,(7-next.getUTCDay())%7)};
    }

    async function render() {
        const current = StudioPage.begin('booking-calendar');
        const view = remembered ??= {month:monthOffset(dayDate(today()),0), day:today(), pin:''};
        let bookings = [], request = 0, ready = false;
        conversationView.classList.add('hidden');
        genericView.classList.remove('hidden');
        genericView.innerHTML = StudioPage.html({title:'Booking Calendar', showHeader:false, scroll:true,
            className:'booking-calendar-page', content:`
            <header class="booking-cal-toolbar">
                <div class="booking-cal-period">
                    <h1 data-cal-month aria-live="polite"></h1>
                    <button type="button" class="action" data-cal-step="-1" aria-label="Previous month">‹</button>
                    <button type="button" class="action" data-cal-today>Today</button>
                    <button type="button" class="action" data-cal-step="1" aria-label="Next month">›</button>
                </div>
                <div class="booking-cal-filters">
                    <select data-cal-location aria-label="Booking location"><option value="">All locations</option></select>
                    <select data-cal-status aria-label="Booking status">
                        <option value="">Active bookings</option><option value="confirmed">Confirmed</option><option value="pending">Pending confirmation</option>
                    </select>
                </div>
            </header>
            <p class="booking-cal-feedback" role="status" data-cal-feedback></p>
            <div class="booking-cal-layout">
                <div class="booking-cal-scroll" role="region" aria-label="Calendar month" tabindex="0">
                    <div class="booking-cal-week" aria-hidden="true">${weekdays.map(day=>`<span>${day}</span>`).join('')}</div>
                    <div class="booking-cal-days" data-cal-days></div>
                </div>
                <aside class="booking-cal-details" data-cal-details aria-label="Booking details" tabindex="-1"></aside>
            </div>
            <footer class="booking-cal-legend"><span><i class="booking-cal-tack" aria-hidden="true"></i>Confirmed</span><span class="is-pending"><i class="booking-cal-tack" aria-hidden="true"></i>Pending confirmation</span><span class="booking-cal-zone">Jamaica time</span></footer>`});
        const page = genericView.querySelector('.booking-calendar-page');
        StudioPage.bind(genericView);
        const live = () => current() && page.isConnected;
        const find = selector => page.querySelector(selector);
        const cells = find('[data-cal-days]'), details = find('[data-cal-details]'), feedback = find('[data-cal-feedback]');
        const location = find('[data-cal-location]'), status = find('[data-cal-status]');

        function pinButton(pin, compact = false) {
            return `<button type="button" class="booking-cal-pin ${pin.confirmed?'':'is-pending'}${compact?' is-compact':''}" data-cal-pin="${esc(pin.id)}"
                aria-pressed="${view.pin===pin.id}" aria-label="${esc(startTime(pin)+' '+pin.title+' · '+statusLabel(pin))}" title="${esc(pin.title)}">
                <i class="booking-cal-tack" aria-hidden="true"></i><span><small>${esc(startTime(pin))}</small><strong>${esc(pin.title)}</strong></span>
            </button>`;
        }

        function paint() {
            const {start,end} = range(view.month);
            const todayKey = today();
            const filtered = bookings.filter(pin => (!location.value || locationLabel(pin.location)===location.value) &&
                (!status.value || pin.confirmed===(status.value==='confirmed')));
            const byDate = new Map();
            for (const pin of filtered) {
                if (!byDate.has(pin.date)) byDate.set(pin.date,[]);
                byDate.get(pin.date).push(pin);
            }
            const selected = filtered.find(pin=>pin.id===view.pin);
            const dayBookings = byDate.get(view.day) || [];
            const count = filtered.filter(pin=>pin.date.slice(0,7)===dateKey(view.month).slice(0,7)).length;
            cells.innerHTML = Array.from({length:(end-start)/86400000},(_,index)=>{
                const date = dayOffset(start,index), key = dateKey(date), pins = byDate.get(key) || [];
                return `<section class="booking-cal-day${date.getUTCMonth()!==view.month.getUTCMonth()?' is-outside':''}${key===todayKey?' is-today':''}" aria-label="${esc(dayLabel.format(date))}">
                    <button type="button" class="booking-cal-date" data-cal-date="${key}" aria-pressed="${key===view.day}" aria-label="${esc(dayLabel.format(date)+' · '+pins.length+' bookings')}">
                        <span>${date.getUTCDate()}</span>${key===todayKey?'<small>Today</small>':''}
                    </button>
                    ${pins.slice(0,2).map(pin=>pinButton(pin)).join('')}
                    ${pins.length>2?`<button type="button" class="booking-cal-more" data-cal-date="${key}" aria-label="Show all ${pins.length} bookings for ${esc(dayLabel.format(date))}">+${pins.length-2} more</button>`:''}
                </section>`;
            }).join('');
            const dateHeading = `<p class="booking-cal-detail-date">${esc(dayLabel.format(dayDate(view.day)))}</p>`;
            if (selected) {
                const time = startTime(selected) + (selected.startsAtUtc && selected.endsAtUtc ? '–'+clock.format(new Date(selected.endsAtUtc)) : '');
                details.innerHTML = `${dateHeading}<h2>${esc(selected.title)}</h2><span class="booking-cal-pill ${selected.confirmed?'':'is-pending'}">${statusLabel(selected)}</span>
                    <dl><div><dt>Client</dt><dd>${esc(selected.client)}</dd></div><div><dt>Session time</dt><dd>${esc(time)}</dd></div>
                    <div><dt>Studio location</dt><dd>${esc(locationLabel(selected.location))}</dd></div>
                    <div><dt>Booking reference</dt><dd>${esc(selected.reference || 'Not recorded')}</dd></div></dl>
                    ${selected.jobId?`<button type="button" class="primary" data-cal-open="${esc(selected.jobId)}">Open booking <span aria-hidden="true">→</span></button>`:''}
                    ${dayBookings.length>1?`<div class="booking-cal-other"><h3>Also on this date</h3>${dayBookings.filter(pin=>pin.id!==selected.id).map(pin=>pinButton(pin,true)).join('')}</div>`:''}`;
            } else {
                details.innerHTML = `${dateHeading}<h2>Bookings on this date</h2>${dayBookings.length?dayBookings.map(pin=>pinButton(pin,true)).join(''):
                    `<p class="muted">${ready?'No active bookings match this date.':'Booking details are unavailable.'}</p>`}`;
            }
            StudioPage.setCount(ready?count+' '+(count===1?'booking':'bookings'):'');
        }

        async function load() {
            const version = ++request;
            find('[data-cal-month]').textContent = monthLabel.format(view.month);
            feedback.textContent = 'Loading bookings…';
            page.setAttribute('aria-busy','true');
            bookings = [];
            ready = false;
            paint();
            const {start,end} = range(view.month);
            try {
                const query = new URLSearchParams({from:dateKey(start),to:dateKey(end)});
                const result = await json('/api/frontdesk/booking-calendar?'+query);
                if (!live() || version!==request) return;
                bookings = result.bookings;
                const previous = location.value;
                const available = [...new Set(bookings.map(pin=>locationLabel(pin.location)))];
                if (previous && !available.includes(previous)) available.push(previous);
                available.sort();
                location.replaceChildren(new Option('All locations',''),...available.map(name=>new Option(name,name)));
                location.value = previous;
                feedback.textContent = '';
                ready = true;
                paint();
            } catch (error) {
                if (!live() || version!==request) return;
                feedback.textContent = error.status===403?'You do not have access to the Booking Calendar.':'Bookings could not be loaded. ';
                if (error.status!==403) {
                    const retry = document.createElement('button');
                    retry.type = 'button';
                    retry.className = 'action';
                    retry.textContent = 'Retry';
                    retry.onclick = () => void load();
                    feedback.append(retry);
                }
            } finally {
                if (live() && version===request) page.removeAttribute('aria-busy');
            }
        }

        function select(day,id,button) {
            const showDetails = details.contains(button) || button.classList.contains('booking-cal-more') ||
                window.matchMedia?.('(max-width: 850px)').matches;
            view.day = day;
            view.pin = id;
            paint();
            if (showDetails) {
                details.focus();
                return;
            }
            const replacement = [...cells.querySelectorAll(id?'[data-cal-pin]':'[data-cal-date]')]
                .find(element=>id?element.dataset.calPin===id:element.dataset.calDate===day);
            replacement?.focus({preventScroll:true});
        }

        function navigate(month,day) {
            Object.assign(view,{month,day,pin:''});
            void load();
        }

        page.addEventListener('click',event=>{
            const button = event.target.closest('button');
            if (!button) return;
            if (button.hasAttribute('data-cal-open')) {
                void window.studioNavigate?.('workspaces',{jobId:button.dataset.calOpen});
            } else if (button.hasAttribute('data-cal-step')) {
                const next = monthOffset(view.month,Number(button.dataset.calStep));
                navigate(next,dateKey(next));
            } else if (button.hasAttribute('data-cal-today')) {
                const key = today();
                navigate(monthOffset(dayDate(key),0),key);
            } else if (button.hasAttribute('data-cal-date')) {
                select(button.dataset.calDate,'',button);
            } else if (button.hasAttribute('data-cal-pin')) {
                const pin = bookings.find(item=>item.id===button.dataset.calPin);
                if (pin) select(pin.date,pin.id,button);
            }
        });
        for (const filter of [location,status]) filter.onchange = () => {
            view.pin = '';
            paint();
        };
        await load();
    }

    return {render};
})();
