const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const script = fs.readFileSync(path.join(__dirname, '../../Aegis.Studio.Web/wwwroot/studio-register.js'), 'utf8');
const id = '00000000-0000-4000-8000-000000000001';
const jobId = '00000000-0000-4000-8000-000000000002';
const session = {
    id, terminalId:'StudioWeb', cashierUserId:'Alice', openingFloat:100,
    openedAtUtc:new Date().toISOString(), closedAtUtc:null, status:'Open'
};
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(t, route) {
    const { window: w } = new JSDOM('<body data-studio-view="register"><main></main><aside></aside></body>', { runScripts:'outside-only' });
    t.after(() => w.close());
    w.genericView = w.document.querySelector('main');
    w.conversationView = w.document.querySelector('aside');
    w.esc = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
    w.money = value => '$' + value;
    w.alert = assert.fail;
    w.authorizeFrontDeskPos = async action => {
        assert.equal(action,'CloseRegister');
        return {token:'actor-bound'};
    };
    w.eval(fs.readFileSync(path.join(__dirname, '../../Aegis.Studio.Web/wwwroot/studio-dialog.js'), 'utf8'));
    w.studioDialog = (title, html) => {
        const dialog = w.document.createElement('dialog');
        dialog.setAttribute('open','');
        dialog.setAttribute('aria-label', title);
        dialog.innerHTML = html;
        dialog.close = () => dialog.remove();
        w.document.body.append(dialog);
        return dialog;
    };
    w.json = async (url, options) => {
        if (options && url.startsWith('/api/pos/')) assert.equal(options.headers['X-Studio-Pos-Launch'],'actor-bound');
        return route(url, options);
    };
    w.eval(script);
    return w;
}

const sessionIndex = (current, user = 'Alice', canManage = false) => ({
    sessions:[current], actor:user, canManage, terminals:[{terminalId:'StudioWeb',enabled:true}],
    activeTerminals:['StudioWeb']
});
const submit = (w, form) => form.dispatchEvent(new w.Event('submit', {bubbles:true,cancelable:true}));

test('blind count submits the physical count before the server returns expected cash', async t => {
    let current = session;
    let compared = false;
    const w = setup(t, (url, options) => {
        if (url.includes('/sessions?')) return sessionIndex(current);
        if (url.endsWith('/count')) {
            assert.deepEqual(JSON.parse(options.body), {countedCash:137,note:''});
            compared = true;
            current = {...current, status:'Counted', variance:0};
            return null;
        }
        assert.ok(url.endsWith(id), 'the workspace never previews the reconciliation endpoint');
        return {session:current, handover:null, reconciliation:compared ? {expectedCash:137,countedCash:137,cashVariance:0} : null};
    });
    await w.StudioRegister.render();
    await flush();
    w.document.querySelector('[data-action=count]').click();
    await flush();
    const form = w.document.querySelector('dialog form');
    assert.doesNotMatch(form.textContent, /expected|137/i);
    assert.equal(w.document.querySelector('[data-action=close]'), null);
    form.elements.cash.value = '137';
    submit(w, form);
    await flush();
    assert.equal(w.document.querySelector('[data-action=close]').textContent,'Close register');
    assert.match(w.genericView.textContent, /Expected cash\$137/);
});

test('manager sees approval for another cashier’s variance and posting actions are frozen', async t => {
    const current = {...session,status:'VarianceReview',variance:-4};
    const w = setup(t, url => url.includes('/sessions?') ? sessionIndex(current,'manager',true)
        : {session:current,handover:null,reconciliation:{expectedCash:100,countedCash:96,cashVariance:-4}});
    await w.StudioRegister.render();
    await flush();
    assert.ok(w.document.querySelector('[data-action=approve]'));
    assert.equal(w.document.querySelector('[data-action=in]'),null);
    assert.equal(w.document.querySelector('[data-action=close]'),null);
});

test('approval of the cashier’s own variance is available to the administrator only', async t => {
    let current = {...session,status:'VarianceReview',variance:-4};
    let isAdministrator = false;
    const w = setup(t, (url, options) => {
        if (url.includes('/sessions?')) return {...sessionIndex(current,'Alice',true),isAdministrator};
        if (url.endsWith('/approve-variance')) {
            assert.deepEqual(JSON.parse(options.body), {note:'Reviewed drawer shortage'});
            current = {...current,status:'Counted'};
            return null;
        }
        return {session:current,handover:null,reconciliation:{expectedCash:100,countedCash:96,cashVariance:-4}};
    });
    await w.StudioRegister.render();
    await flush();
    assert.equal(w.document.querySelector('[data-action=approve]'),null);

    isAdministrator = true;
    await w.StudioRegister.render();
    await flush();
    w.document.querySelector('[data-action=approve]').click();
    await flush();
    const form = w.document.querySelector('dialog form');
    form.elements.note.value = 'Reviewed drawer shortage';
    submit(w, form);
    await flush();
    assert.equal(w.document.querySelector('[data-action=close]').textContent,'Close register');
});

test('cash movement retains its operation ID and financial details across retries', async t => {
    const requests = [];
    const w = setup(t, (url, options) => {
        if (url.includes('/sessions?')) return sessionIndex(session);
        if (url.endsWith('/cash-movements')) {
            requests.push(JSON.parse(options.body));
            if (requests.length === 1) throw Error('Connection interrupted');
            return null;
        }
        return {session,handover:null,reconciliation:null};
    });
    await w.StudioRegister.render();
    await flush();
    w.document.querySelector('[data-action=out]').click();
    await flush();
    const form = w.document.querySelector('dialog form');
    form.elements.cash.value = '10';
    form.elements.reason.value = 'Safe drop';
    form.elements.reference.value = 'safe-12';
    submit(w, form);
    await flush();
    assert.equal(form.querySelector('[role=alert]').textContent,'Connection interrupted');
    submit(w, form);
    await flush();
    assert.deepEqual(requests[0],requests[1]);
    assert.equal(requests[0].kind,'CashOut');
});

test('payment history shows deposits, POS receipts and refunds with a distinct refund action', async t => {
    const w = setup(t, url => {
        assert.equal(url,'/api/jobs/' + jobId + '/payment-history');
        return [
            {id,kind:'Deposit',tender:'Cash',amount:50,actor:'Alice',sessionId:id,canRequestPaymentRefund:true},
            {id:jobId,kind:'Sale',tender:'Card',amount:100,actor:'Alice',sessionId:id,posSaleId:jobId},
            {id:jobId,kind:'SaleRefund',tender:'Card',amount:-25,actor:'Alice',sessionId:id}
        ];
    });
    await w.StudioRegister.paymentHistory(jobId);
    const history = w.document.querySelector('dialog');
    assert.match(history.textContent,/Deposit/);
    assert.match(history.textContent,/Sale refund/);
    assert.equal(history.querySelectorAll('[data-receipt]').length,1);
    assert.equal(history.querySelectorAll('[data-request-payment-refund]').length,1);
});

test('administrators manage register settings in the Register page', async t => {
    const terminal = { terminalId:'StudioWeb', enabled:true, workspaceId:null };
    const writes = [];
    const w = setup(t, (url, options) => {
        if (url.includes('/sessions?')) return { ...sessionIndex(session), isAdministrator:true };
        if (url.endsWith(id)) return { session, handover:null, reconciliation:null };
        if (url === '/api/admin/workspaces/') return [];
        assert.equal(url, '/api/admin/register/terminals');
        if (options) {
            const body = JSON.parse(options.body);
            writes.push(body);
            Object.assign(terminal, body);
            return null;
        }
        return [terminal];
    });
    await w.StudioRegister.render();
    assert.equal(w.document.querySelector('[data-register-section="sessions"]').getAttribute('aria-current'),'page');
    w.document.querySelector('[data-register-section="settings"]').click();
    await flush();
    assert.equal(w.document.querySelector('[data-register-section="settings"]').getAttribute('aria-current'),'page');
    assert.equal(w.document.querySelector('dialog'),null);
    const panel = w.genericView.querySelector('[aria-label="Register settings"]');
    assert.match(panel.textContent,/StudioWeb.*Enabled/);
    await panel.querySelector('[data-action=toggle]').onclick();
    assert.deepEqual(writes,[{terminalId:'StudioWeb',enabled:false,workspaceId:null,clearWorkspace:true}]);
    assert.match(panel.textContent,/StudioWeb.*Disabled/);
    w.document.querySelector('[data-register-section="sessions"]').click();
    await flush();
    assert.ok(w.genericView.querySelector('[data-session]'));
    assert.equal(w.document.body.dataset.studioView,'register');
});

test('register operators do not load administrator settings', async t => {
    const w = setup(t, url => {
        if (url.includes('/sessions?')) return sessionIndex(session);
        assert.ok(url.endsWith(id), url);
        return { session, handover:null, reconciliation:null };
    });
    await w.StudioRegister.render({section:'settings'});
    await flush();
    assert.equal(w.genericView.querySelector('[data-register-section="settings"]'),null);
    assert.ok(w.genericView.querySelector('[data-session]'));
});

test('Front Desk offers closing and reconciliation for the outstanding business date', t => {
    const w = setup(t, () => {});
    const path = [];
    w.studioNavigate = (view, options) => path.push({view, options});
    const host = w.genericView;
    w.StudioRegister.mountBusinessStatus(host, {
        canManage:true,
        businessDay:{date:'2026-12-14', state:'ClosureRequired', outstandingDate:'2026-12-11', sessionId:id,
            terminalId:'<Counter>', message:'Previous Business Day Not Closed'}
    });
    assert.match(host.textContent, /2026-12-11.*<Counter>.*Previous Business Day Not Closed/);
    assert.equal(host.querySelector('[data-action=open-day]'), null);
    host.querySelector('[data-action=overdue]').click();
    assert.equal(path[0].view,'register');
    assert.equal(path[0].options.registerSessionId,id);
    w.StudioRegister.mountBusinessStatus(host, {
        canManage:true, businessDay:{date:'2026-12-14', state:'ClosureRequired', outstandingDate:'2026-12-11'}
    });
    assert.equal(host.querySelector('[data-action=reconcile]').textContent, 'Reconcile Previous Business Day');
});

test('Front Desk shows a bold, distinct register state independently of business date and session details', t => {
    const w = setup(t, () => {});
    const host = w.genericView;
    const businessDay = {date:'2026-12-14', state:'Open'};
    w.StudioRegister.mountBusinessStatus(host, {businessDay, session, openedBy:'Alice', canManage:true});
    const open = host.querySelector('strong.fd-register-state[data-register-state="open"]');
    assert.equal(open.textContent, 'Register Open');
    assert.match(host.querySelector('[role="status"]').textContent, /2026-12-14 · Register Open · StudioWeb · Opened by Alice/);
    assert.equal(host.querySelector('[data-action=open-day]'), null);
    w.StudioRegister.mountBusinessStatus(host, {businessDay:{...businessDay,state:'Closed'},canManage:true});
    assert.equal(host.querySelector('strong.fd-register-state[data-register-state="closed"]').textContent,'Register Closed');
    assert.equal(host.querySelector('[data-register-state="open"]'), null);
});

test('Non-operating day identifies the closure and only offers manager override', t => {
    const w = setup(t, () => {});
    const businessDay = {date:'2026-12-14', state:'NonOperating', message:'Emergency closure'};
    const host = w.genericView;
    w.StudioRegister.mountBusinessStatus(host, {businessDay, canManage:false});
    assert.match(host.textContent, /Register Closed.*Non-Operating Day.*Emergency closure/);
    assert.equal(host.querySelector('[data-action=open-day]'), null);
    w.StudioRegister.mountBusinessStatus(host, {businessDay, canManage:true});
    assert.equal(host.querySelector('[data-action=open-day]').textContent,'Open Register');
});
