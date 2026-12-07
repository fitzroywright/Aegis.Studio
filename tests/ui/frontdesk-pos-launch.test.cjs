const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {JSDOM}=require('jsdom');
const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
const load=(w,name)=>w.eval(fs.readFileSync(path.join(root,name),'utf8'));
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const summary={customer:'Morgan',description:'Portrait',reference:'Q-0123',currency:'JMD',status:'Scheduled',
    pricing:{currency:'JMD',original:20000,discount:2000,net:18000,tax:2700,total:20700,lines:[],
        taxBreakdown:[{tax:{treatment:'Taxable',rate:15,rateName:'GCT'},net:18000,taxAmount:2700}]},
    totalCharges:20700,paid:10000,balance:10700};
const paymentContext={canPost:true,managementEnabled:true,session:{id:'session-a',terminalId:'Counter A',cashierUserId:'studio.staff'},
    methods:['Cash','Card','BankTransfer']};

function setup(){
    const dom=new JSDOM('<body data-studio-view="frontdesk"><main id="genericView">Front Desk stays visible</main></body>',{url:'https://studio.test',runScripts:'outside-only'});
    const w=dom.window,calls=[],windows=[];
    w.genericView=w.document.querySelector('main');
    w.esc=value=>String(value??'');
    w.money=amount=>`J$${Number(amount).toFixed(2)}`;
    w.frontDeskDateKey=date=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Jamaica'}).format(date);
    w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
    w.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new w.Event('close'));};
    for(const name of ['studio-dialog.js','studio-payment.js','commercial-finance.js','pos.js','frontdesk-pos.js'])load(w,name);
    const booking={id:'booking-1',jobId:'job-1',status:'Pending',recordedDeposit:25,request:{clientName:'Morgan',title:'Portrait',requiredDeposit:100,currency:'JMD'}};
    const depositSummary={...summary,status:'Pending',pendingBooking:true,bookingRequestId:booking.id,requiredDeposit:100,depositPaid:25,depositOutstanding:75};
    w.frontDeskRequests=[booking,{...booking,id:'confirmed',status:'Confirmed'}];
    w.frontDeskJobs=[{id:booking.jobId}];
    w.frontDeskDetails=new Map([[booking.jobId,{}]]);
    w.renderFrontDesk=()=>{};
    const response=async (url,options)=>{
        calls.push([url,options]);
        if(url.endsWith('/payment-summary'))return url.includes('job-1')?depositSummary:summary;
        if(url.startsWith('/api/pos/payment-context'))return paymentContext;
        if(url==='/api/frontdesk/pos/launch')return {token:'launch-token',url:'/pos-window.html?launch=test'};
        throw Error('Unexpected '+url);
    };
    w.json=response;
    w.open=()=>{const target={closed:false,studioPosDirty:false,location:{},focus(){},close(){this.closed=true;}};windows.push(target);return target;};
    return {w,calls,windows,booking,response};
}

const field=(w,input,value,type='input')=>{
    input.value=value;
    input.dispatchEvent(new w.Event(type,{bubbles:true}));
};

test('Receive Payment opens over Front Desk and begins with one payment for the full outstanding balance',async t=>{
    const {w,windows}=setup();t.after(()=>w.close());
    const dialog=await w.launchFrontDeskPos('TakePayment',{jobId:'counter-job'});
    await settle();
    assert.ok(dialog.matches('dialog.studio-payment-dialog[open]'));
    assert.match(dialog.textContent,/Receive Payment.*Morgan.*Portrait.*Q-0123/s);
    const breakdown=dialog.querySelector('[data-billing]').closest('details');
    assert.equal(breakdown.open,false);
    assert.match(breakdown.textContent,/Discounts.*2,000.*GCT.*2,700.*Balance Due.*10,700/s);
    assert.match(dialog.querySelector('[data-current-balance]').textContent,/10,700\.00/);
    assert.equal(dialog.querySelector('[data-payment-remaining-label]').textContent,'Balance after payment');
    assert.equal(dialog.querySelector('[data-amount]').value,'10700.00');
    assert.equal(dialog.querySelector('[data-kind]').value,'Cash');
    assert.equal(dialog.querySelector('[data-cash] input').value,'10700.00');
    assert.equal(dialog.querySelectorAll('.studio-payment-row').length,1);
    assert.equal(dialog.querySelector('[data-split]').checked,false);
    assert.match(dialog.textContent,/Counter A · studio.staff · Open/);
    assert.doesNotMatch(dialog.textContent,/Add Tender/i);
    assert.equal(w.genericView.textContent,'Front Desk stays visible');
    assert.equal(windows.length,0);
});

test('Cash change, partial payment, multiple methods and removal update allocation',async t=>{
    const {w}=setup();t.after(()=>w.close());
    const dialog=await w.launchFrontDeskPos('TakePayment',{jobId:'counter-job'});
    await settle();
    const form=dialog.querySelector('form'),first=form.querySelector('.studio-payment-row');
    field(w,first.querySelector('[data-amount]'),'5000');
    field(w,first.querySelector('[data-cash] input'),'5500');
    assert.match(first.querySelector('[data-change]').textContent,/500\.00/);
    field(w,first.querySelector('[data-cash] input'),'4900');
    assert.match(first.querySelector('[data-cash] input').validationMessage,/less than/);
    assert.equal(form.querySelector('[type=submit]').disabled,true);
    first.querySelector('[data-exact-cash]').click();
    assert.equal(first.querySelector('[data-cash] input').value,'5000');
    assert.match(form.querySelector('[data-current-balance]').textContent,/10,700\.00/);
    assert.match(form.querySelector('[data-payment-remaining]').textContent,/5,700\.00/);
    assert.equal(form.querySelector('[type=submit]').disabled,false);
    form.querySelector('[data-split]').click();
    let rows=form.querySelectorAll('.studio-payment-row');
    field(w,rows[1].querySelector('[data-kind]'),'Card','change');
    assert.equal(rows[1].querySelector('[data-cash]').hidden,true);
    assert.equal(form.querySelector('[type=submit]').disabled,true);
    field(w,rows[1].querySelector('[data-reference] input'),'TERMINAL-123');
    assert.match(form.querySelector('[data-payment-remaining]').textContent,/0\.00/);
    field(w,rows[1].querySelector('[data-amount]'),'3000');
    form.querySelector('[data-add-method]').click();
    rows=form.querySelectorAll('.studio-payment-row');
    assert.equal(rows[2].querySelector('[data-amount]').value,'2700.00');
    rows[2].querySelector('[data-remove-method]').click();
    form.querySelector('[data-split]').click();
    assert.equal(rows[1].hidden,true);
    assert.equal(first.querySelector('[data-amount]').value,'5000');
    form.querySelector('[data-split]').click();
    assert.equal(rows[1].querySelector('[data-reference] input').value,'TERMINAL-123');
    field(w,first.querySelector('[data-amount]'),'11000');
    assert.match(form.querySelector('[data-allocation-error]').textContent,/exceeds/);
    assert.equal(form.querySelector('[type=submit]').disabled,true);
});

test('Job and delivery entry points use the shared payment dialog',async t=>{
    const {w,windows}=setup();t.after(()=>w.close());
    for(const view of ['jobs','delivery']){
        w.document.body.dataset.studioView=view;
        const dialog=await w.launchFrontDeskPos('TakePayment',{jobId:'counter-job'});
        await settle();
        assert.ok(dialog.open);
        dialog.close();
    }
    assert.equal(windows.length,0);
});

test('Receipt windows reuse the same clean window and close a new window on failure',async t=>{
    const {w,windows}=setup();t.after(()=>w.close());
    await w.launchFrontDeskPos('ViewReceipt',{saleId:'one'});
    await w.launchFrontDeskPos('ViewReceipt',{saleId:'two'});
    assert.equal(windows.length,1);
    windows[0].studioPosDirty=true;
    w.json=async()=>{throw Error('Denied');};
    await assert.rejects(w.launchFrontDeskPos('IssueRefund',{saleId:'three'}),/Denied/);
    assert.equal(windows.length,2);
    assert.equal(windows[0].closed,false);
    assert.equal(windows[1].closed,true);
});

test('Unregistered completion messages cannot refresh Front Desk',async t=>{
    const {w,calls}=setup();t.after(()=>w.close());
    w.dispatchEvent(new w.MessageEvent('message',{origin:'https://studio.test',data:{type:'studio-pos-completed'},source:{}}));
    await settle();assert.equal(calls.length,0);
});

test('Deposit toolbar offers pending bookings and requires a bank reference',async t=>{
    const {w,windows}=setup();t.after(()=>w.close());
    const dialog=await w.pickFrontDeskFinancialAction('RecordDeposit');
    const form=dialog.querySelector('form');
    assert.deepEqual(Array.from(form.elements.bookingId.options,o=>o.value),['','booking-1']);
    field(w,form.elements.bookingId,'booking-1','change');
    await settle();
    assert.equal(dialog.querySelector('h2').textContent,'Receive Payment');
    assert.equal(form.querySelector('[data-amount]').value,'75.00');
    field(w,form.querySelector('[data-kind]'),'BankTransfer','change');
    assert.equal(form.querySelector('[data-reference] input').required,true);
    assert.equal(form.querySelector('[type=submit]').disabled,true);
    assert.equal(windows.length,0);
});

test('Job next action opens the same deposit modal with the eligible booking selected',async t=>{
    const {w,booking,response}=setup();t.after(()=>w.close());
    const row={kind:'job',entityId:booking.jobId,jobId:booking.jobId,action:{route:'deposit'}};
    w.json=async url=>url.startsWith('/api/work/next-actions')?[row]:url==='/api/frontdesk/booking-requests'?[booking]:response(url);
    load(w,'studio-next-actions.js');
    const dialog=await w.StudioNextActions.activate(row);
    await settle();
    assert.equal(dialog.querySelector('select[name=bookingId]'),null);
    assert.match(dialog.textContent,/Morgan.*Portrait/s);
    assert.equal(dialog.querySelector('[data-amount]').value,'75.00');
});

test('A verified deposit from another source updates the open dialog without overwriting an edited amount',async t=>{
    const {w,booking,response}=setup();t.after(()=>w.close());
    let scheduled,updated=false;
    const schedule=w.setTimeout;
    w.setTimeout=(callback,delay,...args)=>{
        if(delay===8000){scheduled=callback;return 1;}
        return schedule(callback,delay,...args);
    };
    w.json=async(url,options)=>{
        if(updated&&url.endsWith('/payment-summary'))return {...summary,status:'Pending',pendingBooking:true,
            balance:10650,paid:10050,requiredDeposit:100,depositOutstanding:25,depositPaid:75};
        return response(url,options);
    };
    const dialog=w.openFrontDeskDeposit(booking.id);
    await settle();
    const amount=dialog.querySelector('[data-amount]');
    field(w,amount,'20');
    updated=true;
    await scheduled();
    assert.match(dialog.querySelector('form > [role=status]').textContent,/confirmed payment updated/);
    assert.equal(amount.value,'20');
    assert.match(dialog.querySelector('[data-payment-remaining]').textContent,/10,630\.00/);
    assert.deepEqual(Array.from(dialog.querySelector('[data-kind]').options,option=>option.value),['Cash','Card','BankTransfer']);
});

test('A duplicate submit is ignored and a failed response retries the same booking payment',async t=>{
    const {w,calls,booking,response}=setup();t.after(()=>w.close());
    const updated={...booking,status:'AwaitingConfirmation',recordedDeposit:100};
    let attempts=0,fail,renders=0;
    w.renderFrontDesk=()=>{renders++;};
    w.json=async(url,options)=>{
        if(url.endsWith('/deposits/batch')){
            calls.push([url,options]);
            if(++attempts===1)return new Promise((resolve,reject)=>{fail=reject;});
            return updated;
        }
        if(url==='/api/jobs/job-1')return {id:'job-1',financialEvents:[{kind:'Deposit',amount:75}]};
        return response(url,options);
    };
    const dialog=w.openFrontDeskDeposit(booking.id),form=dialog.querySelector('form');
    await settle();
    const pending=form.onsubmit(new w.Event('submit'));
    await settle();
    await form.onsubmit(new w.Event('submit'));
    assert.equal(attempts,1,form.querySelector("[role=alert]").textContent);
    fail(Error('Connection interrupted'));
    await pending;
    assert.match(form.querySelector('[role=alert]').textContent,/Connection interrupted/);
    await form.onsubmit(new w.Event('submit'));
    await settle();
    const posts=calls.filter(([url])=>url.endsWith('/batch'));
    assert.equal(posts[0][1].body,posts[1][1].body);
    assert.equal(JSON.parse(posts[1][1].body).sessionId,'session-a');
    assert.match(JSON.parse(posts[1][1].body).payments[0].reference,/^[0-9a-f-]{36}$/);
    assert.equal(w.frontDeskRequests[0],updated);
    assert.equal(renders,1);
    assert.match(dialog.textContent,/Payment completed/);
});

test('Shared navigation does not duplicate the Front Desk content action bar',()=>{const {w}=setup();try{w.fetch=async()=>({ok:true,json:async()=>[]});w.document.body.innerHTML='<nav id="studioBreadcrumb"></nav><div id="studioPageTools"></div><div class="shell"><main></main></div>';w.document.body.dataset.studioView='today';w.eval(fs.readFileSync(path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/studio-shell-nav.js'),'utf8'));w.document.dispatchEvent(new w.Event('DOMContentLoaded'));for(const view of ['today','frontdesk','jobs','workspaces','media','production','messages','schedule']){w.document.body.dataset.studioView=view;w.StudioShell.sync(view);assert.equal(w.document.querySelectorAll('[data-rail-card="actions"] [data-studio-financial-action],[data-studio-new-client],[data-studio-close-register]').length,0,view);}}finally{w.close();}});


function setupSale() {
    const context=setup(),{w,calls}=context;
    const id='print-1';
    const job={id:'job-1',title:'Portraits',clientName:'Morgan'};
    w.frontDeskJobs=[job];
    w.StudioSubjectPicker={jobOptions:jobs=>jobs.map(item=>`<option value="${item.id}">${item.title}</option>`).join('')};
    w.money=amount=>`J$${Number(amount).toFixed(2)}`;
    w.renderFrontDesk=()=>{};
    w.sendSaleToDeviceAgent=()=>{};
    let completeAttempts=0;
    let failCompletion=false;
    w.json=async (url,options)=>{
        calls.push([url,options]);
        if(url.startsWith('/api/pos/payment-context'))return paymentContext;
        if(url==='/api/finance/permissions')return [];
        if(url==='/api/finance/sale-preview'){
            const {jobId,sale}=JSON.parse(options.body);
            const unitPrice=jobId?700:750;
            const lines=sale.lines.map(line=>({lineId:line.lineKey,unitPrice,
                total:unitPrice*line.quantity,discount:0,discounts:[],components:[{tax:{treatment:'Unrecorded'}}]}));
            const total=lines.reduce((sum,line)=>sum+line.total,0);
            return {authority:'Cashier',snapshot:{currency:'JMD',lines,total,original:total,net:total,discount:0,
                taxableNet:0,nonTaxableNet:0,unrecordedNet:total,tax:0}};
        }
        if(url==='/api/pos/catalog')return [{id,customerPrice:750,name:'8 × 10 Photo Print',code:'PRINT-8X10',unitPrice:750,taxRate:0,thumbnailUrl:'https://example.test/print.jpg'}];
        if(url.endsWith('commercial/agreement'))return [{id:'agreement-1',catalogItemId:id,confirmed:true,quantity:2,unitPrice:700}];
        if(url.endsWith('commercial/approved-sources'))return [];
        if(url.endsWith('/pos/launch'))return {token:'sale-token'};
        if(url==='/api/pos/sales'||url.endsWith('/pos/sales'))return {id:'new-sale'};
        if(url.endsWith('/complete')){
            if(++completeAttempts===1&&failCompletion)throw Error('Connection interrupted');
            return {id:'new-sale',tenders:[]};
        }
        if(url.endsWith('/receipt'))return {receiptNumber:'POS-001',currency:'JMD',clientName:'Walk-in',total:1500,lines:[],tenders:[]};
        return [];
    };
    return {...context,id,setFailCompletion:()=>{failCompletion=true;}};
}

test('New Sale opens one popup and completes a walk-in sale with the receipt in the same popup',async t=>{
    const {w,calls,windows,id}=setupSale();
    t.after(()=>w.close());
    w.genericView.textContent='Front Desk stays visible';
    const dialog=await w.pickFrontDeskFinancialAction('NewSale');
    const form=dialog.querySelector('form');
    assert.equal(w.genericView.textContent,'Front Desk stays visible');
    assert.equal(dialog.querySelector('.pos-new-sale-job').open,false);
    assert.equal(form.elements.jobId.value,'');
    assert.equal(form.querySelector('[type=submit]').disabled,true);
    assert.equal(form.querySelector('[data-items] img').getAttribute('src'),'https://example.test/print.jpg');
    form.elements.search.value='nothing';
    form.elements.search.dispatchEvent(new w.Event('input'));
    assert.match(form.querySelector('[data-items]').textContent,/No matching items/);
    form.elements.search.value='print';
    form.elements.search.dispatchEvent(new w.Event('input'));
    form.querySelector(`[data-item="${id}"]`).click();
    form.querySelector('[data-delta="1"]').click();
    await new Promise(resolve=>setTimeout(resolve,220));
    assert.equal(form.querySelector('[data-total]').textContent,'J$1500.00');
    await form.onsubmit(new w.Event('submit'));
    await new Promise(resolve=>setImmediate(resolve));
    const launch=calls.find(([url])=>url.endsWith('/pos/launch'));
    const created=calls.find(([url])=>url==='/api/pos/sales');
    const completed=calls.find(([url])=>url.endsWith('/complete'));
    assert.deepEqual(JSON.parse(launch[1].body),{action:'NewSale',jobId:null});
    assert.equal(JSON.parse(created[1].body).lines[0].quantity,2);
    assert.equal(JSON.parse(created[1].body).expectedTotal,1500);
    assert.equal(completed[1].headers['X-Studio-Pos-Launch'],'sale-token');
    assert.deepEqual(JSON.parse(completed[1].body).tenders,[{kind:'Cash',amount:1500,reference:null,cashReceived:1500,operationId:JSON.parse(completed[1].body).tenders[0].operationId}]);
    assert.equal(w.document.querySelectorAll('dialog[open]').length,1);
    dialog.querySelector('[data-receipt]').click();
    await settle();
    assert.equal(dialog.id,'posReceiptDialog');
    assert.match(dialog.textContent,/POS-001/);
    assert.equal(windows.length,0);
});

test('New Sale can select a job after adding an item and retries checkout on the same draft',async t=>{
    const {w,calls,windows,id,setFailCompletion}=setupSale();
    t.after(()=>w.close());
    setFailCompletion();
    const dialog=await w.pickFrontDeskFinancialAction('NewSale');
    const form=dialog.querySelector('form');
    form.querySelector(`[data-item="${id}"]`).click();
    form.querySelector('details').open=true;
    form.elements.jobId.value='job-1';
    form.elements.jobId.dispatchEvent(new w.Event('change',{bubbles:true}));
    await new Promise(resolve=>setTimeout(resolve,220));
    assert.equal(form.querySelector('[data-total]').textContent,'J$700.00');
    field(w,form.querySelector('[data-kind]'),'Card','change');
    field(w,form.querySelector('[data-reference] input'),'card slip');
    await form.onsubmit(new w.Event('submit'));
    assert.match(form.querySelector('[role=alert]').textContent,/Connection interrupted/);
    assert.equal(form.querySelector('fieldset').disabled,true);
    await form.onsubmit(new w.Event('submit'));
    assert.deepEqual(JSON.parse(calls.find(([url])=>url.endsWith('/pos/launch'))[1].body),{action:'NewSale',jobId:'job-1'});
    assert.equal(calls.filter(([url])=>url==='/api/jobs/job-1/pos/sales').length,1);
    const completions=calls.filter(([url])=>url.endsWith('/complete'));
    assert.equal(completions.length,2);
    assert.equal(completions[0][1].body,completions[1][1].body);
    assert.deepEqual(JSON.parse(completions[1][1].body).tenders,[{kind:'Card',amount:700,reference:'card slip',cashReceived:null,operationId:JSON.parse(completions[1][1].body).tenders[0].operationId}]);
    assert.equal(windows.length,0);
});

test('Front Desk Receive Payment selects deposits and balances inside one dialog',async t=>{
    const {w,calls,booking,response}=setup();t.after(()=>w.close());
    w.frontDeskSelectedClientId='';
    w.frontDeskJobs=[
        {id:'job-1',title:'Pending portraits',clientName:'Morgan'},
        {id:'counter-job',title:'Confirmed headshots',clientName:'Simone'}
    ];
    load(w,'studio-status-order.js');
    load(w,'subject-picker.js');
    w.refreshFrontDeskAfterPos=()=>{};
    w.json=async(url,options)=>{
        if(url==='/api/jobs/counter-job/pos/sales'||url==='/api/pos/sales/sale-1/complete'){
            calls.push([url,options]);
            return {id:'sale-1'};
        }
        return response(url,options);
    };
    const dialog=await w.pickFrontDeskFinancialAction('TakePayment');
    const form=dialog.querySelector('form'),picker=form.elements.jobId;
    assert.ok(dialog.matches('.studio-payment-dialog[open]'));
    assert.equal(form.querySelector('[type=submit]').disabled,true);
    assert.match(form.querySelector('form > [role=status]').textContent,/Choose a job/);
    assert.equal(form.querySelector('.studio-payment-account').hidden,true);
    assert.deepEqual([...picker.options].map(option=>option.value),['','job-1','counter-job']);
    assert.equal(calls.length,0);

    field(w,picker,'job-1','change');
    await settle();
    assert.equal(form.querySelector('[data-amount]').value,'75.00');
    assert.equal(form.querySelector('[data-deposit-options]').hidden,false);
    assert.ok(calls.some(([url])=>url==='/api/pos/payment-context?bookingId='+booking.id));

    field(w,picker,'counter-job','change');
    await settle();
    assert.equal(form.querySelector('[data-amount]').value,'10700.00');
    assert.equal(form.querySelector('[data-deposit-options]').hidden,true);
    await form.onsubmit(new w.Event('submit'));
    assert.deepEqual(JSON.parse(calls.find(([url])=>url==='/api/frontdesk/pos/launch')[1].body),{action:'TakePayment',jobId:'counter-job'});
    assert.equal(calls.filter(([url])=>url==='/api/pos/sales/sale-1/complete').length,1);
    assert.equal(w.document.querySelectorAll('dialog[open]').length,1);
    assert.match(dialog.textContent,/Payment recorded/);
});
