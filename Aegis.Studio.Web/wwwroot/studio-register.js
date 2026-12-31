(() => {
    const api = '/api/pos/register';
    const today = () => new Intl.DateTimeFormat('en-CA', {timeZone:'America/Jamaica'}).format(new Date());
    const stamp = value => value ? new Date(value).toLocaleString('en-JM', {
        timeZone:'America/Jamaica', dateStyle:'medium', timeStyle:'short'
    }) : '—';
    const amount = value => value == null ? '—' : esc(money(value));
    const same = (a,b) => a?.toLowerCase() === b?.toLowerCase();
    const labels = {
        OpeningFloat:'Opening float', CashIn:'Cash in', CashOut:'Cash out', Sale:'Sale',
        Deposit:'Deposit', Settlement:'Balance payment', SaleRefund:'Sale refund', SettlementRefund:'Payment refund',
        DepositReversal:'Deposit reversal', VarianceReview:'Awaiting variance approval', Counted:'Ready to close',
        HandoverRequested:'Handover requested', HandoverAccepted:'Handover accepted', HandoverCancelled:'Handover cancelled',
        HandoverVarianceApproved:'Handover variance approved', CashCount:'Cash count',
        VarianceApproved:'Variance approved', RegisterClosed:'Register closed'
    };
    const label = value => labels[value] || value;
    const action = (key, title, primary = false) =>
        '<button type="button" class="' + (primary ? 'primary' : 'action') + '" data-action="' + key + '">' + title + '</button>';
    const cashField = title => '<label>' + title + '<input required name="cash" type="number" min="0" step=".01"></label>';
    const noteField = (title, required) => '<label>' + title + '<textarea name="note" rows="2" maxlength="500" ' + (required ? 'required' : '') + '></textarea></label>';
    let day = today(), selected = '', revision = 0;

    async function write(path, body = {}) {
        const launch = await authorizeFrontDeskPos('CloseRegister', {});
        return json(api + path, {
            method:'POST', headers:{'Content-Type':'application/json','X-Studio-Pos-Launch':launch.token},
            body:JSON.stringify(body)
        });
    }

    function formDialog(title, fields, submit, save, refresh = render) {
        const dialog = studioDialog(title, '<form class="studio-compact-form">' + fields +
            '<div role="alert"></div>' + studioDialogActions(submit) + '</form>', {size:'small'});
        const form = dialog.querySelector('form');
        form.onsubmit = async event => {
            event.preventDefault();
            const button = form.querySelector('[type=submit]');
            button.disabled = true;
            try {
                await save(Object.fromEntries(new FormData(form)));
                dialog.close();
                if (refresh && document.body.dataset.studioView === 'register') await refresh();
            } catch (error) {
                if (dialog.open) studioReportError(form.querySelector('[role=alert]'),error);
                else studioShowError(error);
                button.disabled = false;
            }
        };
        return dialog;
    }

    function grid(headings, rows, empty) {
        return '<div class="fd-appointment-scroll"><table class="fd-next-table"><thead><tr>' +
            headings.map(heading => '<th scope="col">' + esc(heading) + '</th>').join('') +
            '</tr></thead><tbody>' + (rows.join('') || '<tr><td colspan="' + headings.length + '">' +
            esc(empty) + '</td></tr>') + '</tbody></table></div>';
    }

    function cells(values) {
        return '<tr>' + values.map(value => '<td>' + value + '</td>').join('') + '</tr>';
    }

    async function history(title, url, jobId) {
        const entries = await json(url);
        const dialog = studioDialog(title, '<div class="studio-compact-form"><label>Search transactions<input type="search" data-transaction-search placeholder="Search by method, amount or reference" autofocus></label>' + grid(
            ['Date','Type','Method','Amount','Amount Tendered','Change Due','Recorded by','Reason / reference', ...(jobId ? ['Register session','Actions'] : [])],
            entries.map(row => cells([
                esc(stamp(row.postedAtUtc)), esc(label(row.kind)), esc(window.StudioPayment?.labels[row.tender] || row.tender || '—'), amount(row.amount),
                row.amountTendered==null?'—':amount(row.amountTendered), row.changeDue==null?'—':amount(row.changeDue),
                esc(row.actor || '—'), esc([row.reason,row.reference].filter(Boolean).join(' / ') || '—'),
                ...(jobId ? [
                    row.sessionId ? esc(row.sessionId) : '—',
                    `${row.posSaleId?`<button type="button" class="action" data-receipt="${esc(row.posSaleId)}">View receipt</button>`:''}
                     ${row.bookingReceiptId?`<button type="button" class="action" data-booking-receipt="${esc(row.bookingReceiptId)}" data-booking="${esc(row.bookingId)}">View receipt</button>`:''}
                     ${row.canRequestPaymentRefund?`<button type="button" class="action" data-request-payment-refund="${esc(row.id)}">Request refund</button>`:''}`
                ] : [])
            ])), 'No transactions recorded.') + '<div role="alert"></div>');
        dialog.querySelectorAll('[data-receipt],[data-booking-receipt]').forEach(button => {
            button.onclick = async () => {
                try {
                    if(button.dataset.bookingReceipt)await showBookingReceipt(button.dataset.booking,button.dataset.bookingReceipt);
                    else await showPosReceipt(button.dataset.receipt);
                } catch (error) {
                    studioReportError(dialog.querySelector('[role=alert]'),error);
                }
            };
        });
        dialog.querySelectorAll('[data-request-payment-refund]').forEach(button => {
            button.onclick = () => {
                const operationId = crypto.randomUUID();
                const id = button.dataset.requestPaymentRefund;
                formDialog('Request payment refund', cashField('Refund amount (JMD)') + noteField('Refund reason',true),
                    'Submit refund request', async fields => {
                        await write('/payments/' + jobId + '/' + id + '/refunds',
                            {operationId, amount:Number(fields.cash),reason:fields.note});
                        dialog.querySelector('[role=alert]').textContent = 'Refund request submitted for managerial approval.';
                    });
            };
        });
    }

    async function refundQueue(data) {
        const refunds = await json(api + '/refunds');
        const dialog = studioDialog('Refund requests', grid(
            ['Requested','Transaction','Requester','Amount','Reason','Status','Decision','Actions'],
            refunds.map(row => {
                const canDecide = data.canManage && (data.isAdministrator || !same(row.requestedBy,data.actor));
                const result = [];
                if (canDecide && row.status === 'Pending') result.push(action('approve','Approve'));
                if (canDecide && ['Pending','Approved'].includes(row.status)) result.push(action('reject','Reject'));
                if (row.status === 'Approved') result.push(action('execute','Execute'));
                return '<tr data-refund="' + esc(row.id) + '">' + [
                    esc(stamp(row.requestedAtUtc)), esc(row.sourceKind + ' ' + row.sourceId), esc(row.requestedBy),
                    amount(row.request.tenders.reduce((sum,tender) => sum + tender.amount,0)),
                    esc(row.request.reason), esc(row.status),
                    esc([row.decidedBy,row.decisionNote,row.executedBy].filter(Boolean).join(' / ')), result.join(' ')
                ].map(value => '<td>' + value + '</td>').join('') + '</tr>';
            }), 'No refund requests.'));
        dialog.querySelectorAll('[data-action]').forEach(button => {
            button.onclick = () => {
                const id = button.closest('[data-refund]').dataset.refund;
                const operation = button.dataset.action;
                const title = button.textContent + ' refund';
                const nonCash = refunds.find(refund => refund.id === id).request.tenders.some(tender => tender.kind !== 'Cash');
                const execution = nonCash
                    ? '<label>Refund confirmation reference<input name="reference" required maxlength="200"></label>'
                    : '<p>Confirm the cash was returned to the customer.</p>';
                formDialog(title, operation === 'execute' ? execution : noteField('Decision note',true),
                    title, async fields => {
                        await write('/refunds/' + id + '/' + operation, fields);
                        dialog.close();
                        await refundQueue(data);
                    });
            };
        });
    }

    function facts(values) {
        return '<dl class="fd-context-facts">' + values.map(([title,value]) =>
            '<div><dt>' + title + '</dt><dd>' + value + '</dd></div>').join('') + '</dl>';
    }

    function financialRows(financials) {
        if(!financials)return [];
        return [
            ['Original subtotal',amount(financials.original)],['Discounts',amount(financials.discounts)],
            ['Net before tax',amount(financials.netBeforeTax)],['Tax collected',amount(financials.taxCollected)],
            ['Tax reversed',amount(financials.taxReversed)],['Tax treatment unrecorded',amount(financials.unrecorded)]
        ];
    }

    async function showReport(date = day, reconcile = false) {
        const [report, status] = await Promise.all([json(api + '/reports/' + date), getBusinessStatus().catch(()=>null)]);
        const signed = report.dailyClose;
        const canReopen = signed && status?.isAdministrator && date === status.businessDay.date;
        const dialog = studioDialog('Register reports',
            '<header class="fd-grid-toolbar"><label>Business date <input type="date" data-report-date value="' +
            esc(date) + '"></label></header><div role="alert"></div><section class="fd-context-section"><h3>Daily sales</h3>' + facts([
                ['Customer charges',amount(report.grossSales)],['Sales refunds',amount(report.salesRefunds)],['Net customer charges',amount(report.netSales)],
                ...financialRows(report.financials),
                ['Deposits',amount(report.deposits)],['Balance payments',amount(report.settlements)],
                ['Payment refunds',amount(report.settlementRefunds)]
            ]) + '</section><section class="fd-context-section"><h3>Payment methods</h3>' +
            grid(['Method','Received','Refunded','Net'], report.paymentMethods.map(row =>
                cells([esc(row.kind),amount(row.salesAmount),amount(row.refundAmount),amount(row.netAmount)])), 'No payments for this date.') +
            '</section><section class="fd-context-section"><h3>Cash variance</h3>' +
            grid(['Register','Cashier','Expected','Counted','Variance'], report.cashVariances.map(row =>
                cells([esc(row.terminalId),esc(row.cashierUserId),amount(row.expectedCash),amount(row.countedCash),amount(row.variance)])),
                'No registers closed for this date.') + '</section><section class="fd-context-section"><h3>Daily Close</h3>' +
            (signed ? facts([['State',signed.state === 'NoActivity' ? 'No Activity' : 'Closed'],['Signed by',esc(signed.signedBy)],
                    ['Signed at',esc(stamp(signed.signedAtUtc))],['Note',esc(signed.note)]]) +
                    (canReopen ? action('reopen-day','Reopen Business Day') : '')
                : date <= today() ? action('sign','Sign off Daily Close',true) + (reconcile ? action('no-activity','Record No Activity') : '') : '<p>This business date has not started.</p>') + '</section>');
        dialog.querySelector('[data-report-date]').onchange = async event => {
            try {
                await showReport(event.target.value || today());
                dialog.close();
            } catch (error) {
                studioReportError(dialog.querySelector('[role=alert]'),error);
            }
        };
        dialog.querySelector('[data-action=reopen-day]')?.addEventListener('click', () => {
            formDialog('Reopen business day', noteField('Reopening reason',true), 'Reopen Business Day', async fields => {
                await write('/reports/reopen-today', fields);
                dialog.close();
                if (document.body.dataset.studioView === 'frontdesk')
                    await showFrontDesk({workspaceId:frontDeskDashboardWorkspace});
            });
        });
        dialog.querySelector('[data-action=no-activity]')?.addEventListener('click', () => {
            formDialog('No activity for ' + date, noteField('Reconciliation reason',true), 'Record No Activity', async fields => {
                await write('/reports/' + date + '/no-activity', fields);
                dialog.close();
                if (document.body.dataset.studioView === 'frontdesk')
                    await showFrontDesk({workspaceId:frontDeskDashboardWorkspace});
            });
        });
        dialog.querySelector('[data-action=sign]')?.addEventListener('click', () => {
            formDialog('Daily Close for ' + date, noteField('Sign-off note',true), 'Sign off', async fields => {
                await write('/reports/' + date + '/sign-off', fields);
                dialog.close();
                if (document.body.dataset.studioView === 'frontdesk')
                    await showFrontDesk({workspaceId:frontDeskDashboardWorkspace});
                await showReport(date);
            });
        });
    }

    async function showDetails(session, data, panel) {
        if (!session) {
            panel.innerHTML = '<section class="fd-context-section"><h3>Register status</h3><p>Select or open a register.</p></section>';
            return;
        }
        const path = '/' + session.id;
        const details = await json(api + path);
        if (!panel.isConnected) return;
        const {handover,reconciliation} = details;
        session = details.session;
        const own = same(session.cashierUserId,data.actor);
        const handoverVariance = handover && handover.countedCash !== handover.expectedCash && !handover.approvedBy;
        const overdue = new Intl.DateTimeFormat('en-CA', {timeZone:'America/Jamaica'}).format(new Date(session.openedAtUtc)) < today();
        const ready = session.status === 'Open' && !handover;
        const actions = [];
        if (own && ready && !overdue) actions.push(action('in','Cash in'),action('out','Cash out'),action('handover','Hand over register'));
        if (ready && (own || overdue && data.canManage)) actions.push(action('count','Count cash',true));
        if (handover && same(handover.incomingCashier,data.actor) && !handoverVariance) actions.push(action('accept','Accept handover',true));
        if (handoverVariance && data.canManage && (data.isAdministrator || (!own && !same(handover.incomingCashier,data.actor))))
            actions.push(action('approve-handover','Approve handover variance',true));
        if (handover && (own || data.canManage)) actions.push(action('cancel','Cancel handover'));
        if (session.status === 'VarianceReview' && data.canManage && (data.isAdministrator || !own)) actions.push(action('approve','Approve variance',true));
        if (session.status === 'Counted' && (data.canManage || own && !overdue)) actions.push(action('close','Close register',true));
        panel.innerHTML = '<header class="fd-customer-heading"><div><h2>' + esc(session.terminalId) + '</h2><p>' +
            esc(label(session.status)) + ' · ' + esc(session.cashierUserId) + '</p></div></header>' +
            '<section class="fd-context-section"><h3>Register session</h3>' + facts([
                ['Opened',esc(stamp(session.openedAtUtc))],['Opening float',amount(session.openingFloat)],['Closed',esc(stamp(session.closedAtUtc))]
            ]) + '</section>' + (handover ? '<section class="fd-context-section"><h3>Pending handover</h3>' + facts([
                ['Outgoing cashier',esc(handover.outgoingCashier)],['Incoming cashier',esc(handover.incomingCashier)],
                ['Counted cash',amount(handover.countedCash)],['Expected cash',amount(handover.expectedCash)],
                ['Variance',amount(handover.countedCash - handover.expectedCash)],
                ...(handover.approvedBy ? [['Approved by',esc(handover.approvedBy)]] : handoverVariance ? [['Status','Awaiting variance approval']] : [])
            ]) + '</section>' : '') + (reconciliation ? '<section class="fd-context-section"><h3>Cash reconciliation</h3>' + facts([
                ['Expected cash',amount(reconciliation.expectedCash)],['Counted cash',amount(reconciliation.countedCash)],
                ['Variance',amount(reconciliation.cashVariance)],
                ...financialRows(reconciliation.financials),
                ['Customer charges',amount(reconciliation.grossSales)],['Refunds',amount(reconciliation.refundTotal)],
                ['Net customer charges',amount(reconciliation.netSales)]
            ]) + (reconciliation.isLegacy ? '<p class="muted">Historical count. Register attribution uses matching records available at migration.</p>' : '') +
            '</section>' : '') + '<section class="fd-context-section"><div class="fd-new-actions">' +
            [...actions,action('transactions','Transaction history')].join(' ') + '</div><div role="alert"></div></section>';

        const bind = (key, run) => panel.querySelector('[data-action=' + key + ']')?.addEventListener('click', () =>
            Promise.resolve().then(run).catch(error => studioReportError(panel.querySelector('[role=alert]'),error)));
        const movement = (kind,title) => {
            const operationId = crypto.randomUUID();
            formDialog(title, cashField('Amount (JMD)') +
                '<label>Reason<input name="reason" maxlength="500" required></label><label>Reference<input name="reference" maxlength="200" required></label>',
                title, fields => write(path + '/cash-movements', {kind, operationId, amount:Number(fields.cash), reason:fields.reason, reference:fields.reference}));
        };
        bind('in',() => movement('CashIn','Cash in'));
        bind('out',() => movement('CashOut','Cash out'));
        bind('transactions',() => history('Register transaction history', api + path + '/transactions'));
        bind('handover',() => formDialog('Cashier handover',
            '<label>Incoming cashier username<input name="incoming" required maxlength="200"></label>' +
            cashField('Outgoing cash count (JMD)') + noteField('Handover note',false), 'Request handover',
            fields => write(path + '/handover', {incomingCashier:fields.incoming,countedCash:Number(fields.cash),note:fields.note})));
        bind('accept',() => formDialog('Accept handover','<p>Confirm custody of the register and the outgoing cash count.</p>',
            'Accept handover',() => write(path + '/accept-handover')));
        bind('cancel',() => formDialog('Cancel handover',noteField('Cancellation reason',true),'Cancel handover',
            fields => write(path + '/cancel-handover',fields)));
        bind('approve-handover',() => formDialog('Approve handover variance',noteField('Approval note',true),'Approve variance',
            fields => write(path + '/approve-handover',fields)));
        const context = '<div class="studio-dialog-context"><strong>' + esc(session.terminalId) + '</strong><small>' +
            esc(session.cashierUserId) + ' · ' + esc(stamp(session.openedAtUtc)) + '</small></div>';
        const countSummary = reconciliation ? '<dl class="studio-dialog-amounts"><div><dt>Expected</dt><dd>' +
            amount(reconciliation.expectedCash) + '</dd></div><div><dt>Counted</dt><dd>' +
            amount(reconciliation.countedCash) + '</dd></div><div><dt>Variance</dt><dd>' +
            amount(reconciliation.cashVariance) + '</dd></div></dl>' : '';
        bind('count',() => formDialog('Blind cash count',context + cashField('Physical cash count (JMD)') + noteField('Count note',false),
            'Submit count',fields => write(path + '/count',{countedCash:Number(fields.cash),note:fields.note})));
        bind('approve',() => formDialog('Approve cash variance',context + countSummary + noteField('Approval note',true),'Approve variance',
            fields => write(path + '/approve-variance', fields)));
        bind('close',() => formDialog('Close register',context + countSummary + '<p>Confirm the saved cash count and close this session.</p>',
            'Close register',() => write(path + '/close')));
    }

    function getBusinessStatus(workspaceId) {
        return json(api + '/business-status' + (workspaceId ? '?workspaceId=' + encodeURIComponent(workspaceId) : ''));
    }

    function mountBusinessStatus(host, status, {onOpen, onOverdue} = {}) {
        if (!host) return;
        const business = status?.businessDay;
        const session = status?.session;
        if (!business) {
            host.innerHTML = '<p role="status" class="fd-warning">Register status unavailable. Refresh to retry.</p>';
            return;
        }
        const open = !session && (business.state === 'NonOperating' ? status.canManage :
            !['ClosureRequired', 'Closed'].includes(business.state));
        const actionButton = business.sessionId ? action('overdue', 'Close Previous Register') :
            business.outstandingDate && status.canManage ? action('reconcile', 'Reconcile Previous Business Day') :
            open ? action('open-day', 'Open Register') : '';
        const previousLabel = {Closed:'Closed', NoActivity:'No Activity', BeforeActivation:'Before enforcement',
            ClosureRequired:'Reconciliation required'}[business.previousOperatingState];
        host.innerHTML = '<div class="fd-register-banner"><div role="status">' +
            esc(business.date) + ' · <strong class="fd-register-state" data-register-state="' +
            (session ? 'open">Register Open' : 'closed">Register Closed') + '</strong>' +
            (session ? ' · ' + esc(session.terminalId + ' · Opened by ' + (status.openedBy || 'Unknown') + ' · ' + stamp(session.openedAtUtc)) : '') +
            (business.state === 'NonOperating' ? ' · Non-Operating Day' : '') +
            (business.outstandingDate ? ' · ' + esc(business.outstandingDate) : '') +
            (business.terminalId ? ' · ' + esc(business.terminalId) : '') +
            (business.message ? ' · ' + esc(business.message) : '') +
            (business.previousOperatingDate && previousLabel ? ' · Previous operating day ' +
                esc(business.previousOperatingDate + ' · ' + previousLabel) : '') +
            (business.sessionId && !status.canManage ? ' · A manager completes the overdue closure.' : '') +
            '</div>' + actionButton + '</div>';
        host.querySelector('[data-action=open-day]')?.addEventListener('click', onOpen ??
            (() => window.studioNavigate('register', {openRegister: true})));
        host.querySelector('[data-action=overdue]')?.addEventListener('click', onOverdue ??
            (() => window.studioNavigate('register', {registerSessionId: business.sessionId})));
        host.querySelector('[data-action=reconcile]')?.addEventListener('click', () =>
            showReport(business.outstandingDate, true).catch(studioShowError));
    }

    async function render({section='sessions', focusSection=false, openRegister=false, registerSessionId=null}={}) {
        const run = ++revision;
        conversationView.classList.add('hidden');
        genericView.classList.remove('hidden');
        genericView.innerHTML = '<p role="status">Loading register sessions…</p>';
        const [data,permissions,businessStatus] = await Promise.all([json(api + '/sessions?date=' + encodeURIComponent(day)),
            window.StudioCommercialUI?.permissions().catch(()=>[])??[], getBusinessStatus().catch(()=>null)]);
        if (run !== revision || document.body.dataset.studioView !== 'register') return;
        const settingsVisible = data.isAdministrator && section === 'settings';
        genericView.innerHTML = `<section class="fd-reception fd-unified-work" aria-label="Register">
            ${data.isAdministrator?`<div class="fd-work-tabs" role="group" aria-label="Register sections">
                <button type="button" data-register-section="sessions" ${settingsVisible?'':'aria-current="page"'}>Register Sessions</button>
                <button type="button" data-register-section="settings" ${settingsVisible?'aria-current="page"':''}>Register Settings</button>
            </div>`:''}</section>`;
        const page = genericView.firstElementChild;
        for(const button of page.querySelectorAll('[data-register-section]')){
            button.onclick=()=>{
                if(!button.hasAttribute('aria-current')){
                    void render({section:button.dataset.registerSection,focusSection:true}).catch(studioShowError);
                }
            };
        }
        if(focusSection)page.querySelector('[data-register-section][aria-current]')?.focus();
        if(settingsVisible){
            const panel=document.createElement('section');
            panel.className='fd-selected-request fd-register-settings';
            panel.setAttribute('aria-label','Register settings');
            panel.innerHTML='<p role="status">Loading register settings…</p>';
            page.append(panel);
            try{await renderSettings(panel);}
            catch(error){if(panel.isConnected){panel.innerHTML='<div role="alert"></div>';studioReportError(panel.firstElementChild,error);}}
            return;
        }
        if (registerSessionId) selected = registerSessionId;
        const sessions = data.sessions;
        const available = data.terminals.filter(terminal => terminal.enabled && !data.activeTerminals.includes(terminal.terminalId));
        if (!sessions.some(session => session.id === selected)) selected = (sessions.find(s => !s.closedAtUtc) || sessions[0])?.id;
        const rows = sessions.map(session => '<tr tabindex="0" aria-selected="' + (session.id === selected) +
            '" data-session="' + esc(session.id) + '"><td><strong>' + esc(session.terminalId) + '</strong></td><td>' +
            esc(session.cashierUserId) + '</td><td>' + esc(stamp(session.openedAtUtc)) + '</td><td>' +
            amount(session.openingFloat) + '</td><td>' + esc(stamp(session.closedAtUtc)) + '</td><td>' +
            amount(session.variance) + '</td><td>' + esc(label(session.status)) + '</td></tr>');
        page.insertAdjacentHTML('beforeend', '<div data-register-business-status></div><div class="fd-service-desk">' +
            '<section class="fd-appointment-list"><header class="fd-grid-toolbar"><div class="fd-new-actions">' +
            action('new-sale','New Sale',true) + action('refresh','Refresh') + action('refunds','Refund requests') + (permissions.includes('studio.discounts.approve') ? action('discount-approvals','Discount Approvals') : '') + (data.canManage ? action('reports','Reports and Daily Close') : '') +
            '</div><label>Business date <input type="date" data-day value="' + esc(day) + '"></label></header>' +
            grid(['Register','Cashier','Opened','Opening float','Closed','Variance','Status'], rows, 'No register sessions for this date.') +
            '</section><section class="fd-selected-request fd-context-panel" aria-label="Register details"></section></div>');
        const panel = genericView.querySelector('[aria-label="Register details"]');
        const select = id => {
            selected = id;
            genericView.querySelectorAll('[data-session]').forEach(row => row.setAttribute('aria-selected', String(row.dataset.session === id)));
            const placeholder = document.createElement('div');
            placeholder.textContent = 'Loading register details…';
            panel.replaceChildren(placeholder);
            showDetails(sessions.find(session => session.id === id),data,placeholder).catch(error => placeholder.textContent = error.message);
        };
        const bind = (key, runAction) => genericView.querySelector('[data-action=' + key + ']')?.addEventListener('click', () =>
            Promise.resolve().then(runAction).catch(error => studioShowError(error)));
        bind('new-sale', () => openFrontDeskNewSale());
        bind('discount-approvals', () => window.StudioCommercialUI.approvals());
        const startRegister = () => {
            if (!available.length) { studioShowError(new Error('No enabled register is available.')); return; }
            formDialog('Open register', '<label>Register<select name="terminal" required>' + available.map(terminal =>
                '<option>' + esc(terminal.terminalId) + '</option>').join('') + '</select></label>' + cashField('Opening float (JMD)') +
                (businessStatus?.businessDay.state === 'NonOperating' ? noteField('Override reason',true) : ''),
                'Open register', async fields => {
                    const session = await write('/open',{terminalId:fields.terminal,openingFloat:Number(fields.cash),overrideReason:fields.note});
                    day = today();
                    selected = session.id;
                });
        };
        mountBusinessStatus(page.querySelector('[data-register-business-status]'), businessStatus,
            {onOpen:startRegister,onOverdue:()=>select(businessStatus.businessDay.sessionId)});
        if (openRegister && page.querySelector('[data-action=open-day]')) startRegister();
        bind('refresh',render);
        bind('refunds',() => refundQueue(data));
        bind('reports',showReport);
        genericView.querySelector('[data-day]').onchange = event => { day = event.target.value || today(); void render().catch(error => studioShowError(error)); };
        genericView.querySelectorAll('[data-session]').forEach(row => {
            const choose = () => select(row.dataset.session);
            row.onclick = choose;
            row.onkeydown = event => {
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(); }
            };
        });
        select(selected);
    }

    async function renderSettings(panel) {
        const [terminals,workspaces]=await Promise.all([json('/api/admin/register/terminals'),json('/api/admin/workspaces/')]);
        if(!panel.isConnected)return;
        const workspaceField=id=>'<label>Workspace<select name="workspace"><option value="">Organization defaults</option>'+
            workspaces.filter(w=>w.isEnabled).map(w=>'<option value="'+esc(w.id)+'" '+(w.id===id?'selected':'')+'>'+esc(w.name)+'</option>').join('')+
            '</select></label>';
        panel.innerHTML = '<div class="fd-new-actions">' + action('add','Add register',true) + '</div>' +
            grid(['Register','Workspace','Status','Actions'], terminals.map(terminal =>
                '<tr data-terminal="' + esc(terminal.terminalId) + '">' + [esc(terminal.terminalId), esc(workspaces.find(w=>w.id===terminal.workspaceId)?.name||'Organization defaults'), terminal.enabled ? 'Enabled' : 'Disabled',
                    '<div class="fd-new-actions">'+action('location','Change workspace')+action('toggle',terminal.enabled ? 'Disable' : 'Enable')+'</div>'].map(value => '<td>' + value + '</td>').join('') + '</tr>'),
                'No registers configured.') +
            '<section class="fd-context-section"><h3>Register permissions</h3>' + facts([
                ['Front Desk','Operate assigned registers, request refunds and execute approved refunds.'],
                ['Operations Manager and Finance Manager','Review refunds and discrepancies, run reports and sign off Daily Close.'],
                ['Administrator','Manage register configuration and role assignments.']
            ]) + action('roles','Staff and Roles') + '<div role="alert"></div></section>';
        const save = async (terminalId,enabled,workspaceId=null) => {
            const controls=[...panel.querySelectorAll('button')];
            for(const button of controls)button.disabled=true;
            try{
                await json('/api/admin/register/terminals',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({terminalId,enabled,workspaceId,clearWorkspace:!workspaceId})});
                if(panel.isConnected)await renderSettings(panel);
            }finally{
                for(const button of controls)button.disabled=false;
            }
        };
        panel.querySelectorAll('[data-terminal]').forEach((row,index)=>{
            const terminal=terminals[index];
            row.querySelector('[data-action=toggle]').onclick=async()=>{
                try{await save(terminal.terminalId,!terminal.enabled,terminal.workspaceId);}
                catch(error){if(panel.isConnected)studioReportError(panel.querySelector('[role=alert]'),error);}
            };
            row.querySelector('[data-action=location]').onclick=()=>formDialog('Register workspace',workspaceField(terminal.workspaceId),
                'Save workspace',fields=>save(terminal.terminalId,terminal.enabled,fields.workspace||null),null);
        });
        panel.querySelector('[data-action=add]').onclick = () => formDialog('Add register',
            '<label>Register name<input name="terminal" maxlength="60" required></label>'+workspaceField(null),'Add register',
            fields => save(fields.terminal,true,fields.workspace||null), null);
        panel.querySelector('[data-action=roles]').onclick = () => window.studioNavigate('staff-roles');
    }

    window.StudioRegister = {render, showReport, getBusinessStatus, mountBusinessStatus, paymentHistory: jobId => history('Payment history','/api/jobs/' + jobId + '/payment-history',jobId)};
})();
