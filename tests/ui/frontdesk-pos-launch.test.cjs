const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {JSDOM}=require('jsdom');
const script=fs.readFileSync(path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/frontdesk-pos.js'),'utf8');
function setup(){const dom=new JSDOM('<body data-studio-view="frontdesk"><main id="genericView"></main></body>',{url:'https://studio.test',runScripts:'outside-only'});const w=dom.window;let calls=[],windows=[];w.genericView=w.document.querySelector('main');w.json=async(url,options)=>{calls.push([url,options]);return{url:'/pos-window.html?launch=test'}};w.open=()=>{const target={closed:false,studioPosDirty:false,location:{},focus(){},close(){this.closed=true;}};windows.push(target);return target;};w.eval(script);return{dom,w,calls,windows};}
test('Front Desk launches a specific operation with its Job context',async()=>{const {w,calls,windows}=setup();await w.launchFrontDeskPos('TakePayment',{jobId:'job-123'});assert.deepEqual(JSON.parse(calls[0][1].body),{action:'TakePayment',jobId:'job-123'});assert.equal(windows[0].location.href,'/pos-window.html?launch=test');w.close();});
test('Clean windows can be reused, dirty windows are preserved',async()=>{const {w,windows}=setup();await w.launchFrontDeskPos('TakePayment',{jobId:'one'});await w.launchFrontDeskPos('ViewReceipt',{saleId:'two'});assert.equal(windows.length,1);windows[0].studioPosDirty=true;await w.launchFrontDeskPos('IssueRefund',{saleId:'three'});assert.equal(windows.length,2);assert.equal(windows[0].closed,false);w.close();});
test('Other views cannot launch a financial operation',async()=>{const {w,calls,windows}=setup();for(const view of ['today','jobs','workspaces','media','production','messages']){w.document.body.dataset.studioView=view;await assert.rejects(w.launchFrontDeskPos('TakePayment',{jobId:'one'}),/Front Desk/);}assert.equal(calls.length,0);assert.equal(windows.length,0);w.close();});
test('A failed launch closes only the newly opened window',async()=>{const {w,windows}=setup();w.json=async()=>{throw Error('Denied')};await assert.rejects(w.launchFrontDeskPos('TakePayment',{jobId:'one'}),/Denied/);assert.equal(windows[0].closed,true);w.close();});
test('Unregistered completion messages cannot refresh Front Desk',async()=>{const {w,calls}=setup();w.dispatchEvent(new w.MessageEvent('message',{origin:'https://studio.test',data:{type:'studio-pos-completed'},source:{}}));await new Promise(resolve=>setImmediate(resolve));assert.equal(calls.length,0);w.close();});

function setupDeposit(){
    const context=setup(),{w}=context;
    const booking={id:'booking-1',jobId:'job-1',status:'Pending',recordedDeposit:25,request:{clientName:'Morgan',title:'Portrait',requiredDeposit:100,currency:'JMD'}};
    w.frontDeskRequests=[booking,{...booking,id:'confirmed',status:'Confirmed'}];
    w.frontDeskJobs=[{id:booking.jobId}];
    w.frontDeskDetails=new Map([[booking.jobId,{}]]);
    w.frontDeskDateKey=date=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Jamaica'}).format(date);
    w.esc=value=>String(value);
    w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
    w.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new w.Event('close'));};
    w.money=amount=>`J$${Number(amount).toFixed(2)}`;
    w.eval(fs.readFileSync(path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/studio-dialog.js'),'utf8'));
    return {...context,booking};
}

test('Deposit toolbar offers only pending bookings and requires transaction references for non-cash payments',async()=>{
    const {w,calls,windows}=setupDeposit();
    try{
        const dialog=await w.pickFrontDeskFinancialAction('RecordDeposit');
        const form=dialog.querySelector('form');
        assert.equal(w.document.querySelectorAll('dialog').length,1);
        assert.deepEqual(Array.from(form.elements.bookingId.options,o=>o.value),['','booking-1']);
        assert.equal(form.elements.bookingId.value,'');
        assert.equal(form.elements.depositDate.value,w.frontDeskDateKey(new Date()));
        form.elements.bookingId.value='booking-1';
        form.elements.bookingId.dispatchEvent(new w.Event('change'));
        assert.equal(form.elements.amount.value,'75');
        form.elements.method.value='BankTransfer';
        form.elements.method.dispatchEvent(new w.Event('change'));
        assert.equal(form.elements.reference.required,true);
        assert.equal(form.reportValidity(),false);
        form.querySelector('[data-cancel]').click();
        assert.equal(dialog.isConnected,false);
        assert.equal(calls.length,0);
        assert.equal(windows.length,0);
    }finally{w.close();}
});

test('Job next action opens the same deposit modal with the eligible booking selected',async()=>{
    const {w,booking,windows}=setupDeposit();
    try{
        const row={kind:'job',entityId:booking.jobId,jobId:booking.jobId,action:{route:'deposit'}};
        w.frontDeskRequests=[];
        w.json=async url=>url.startsWith('/api/work/next-actions')
            ?[row]
            :[{...booking,id:'old-booking',status:'Confirmed'},booking];
        w.eval(fs.readFileSync(path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/studio-next-actions.js'),'utf8'));
        const dialog=await w.StudioNextActions.activate(row);
        assert.equal(dialog.querySelector('select[name=bookingId]').value,booking.id);
        assert.equal(w.document.querySelectorAll('dialog').length,1);
        assert.equal(windows.length,0);
    }finally{w.close();}
});

test('Preselected cash deposit retries with the same reference and refreshes its booking and job',async()=>{
    const {w,calls,windows,booking}=setupDeposit();
    try{
        const updated={...booking,status:'AwaitingConfirmation',recordedDeposit:100};
        let attempts=0,renders=0;
        w.renderFrontDesk=()=>{renders++;};
        w.json=async(url,options)=>{
            calls.push([url,options]);
            if(url.endsWith('/pos/launch'))return {token:'booking-token'};
            if(url.endsWith('/deposits')){
                assert.equal(options.headers['X-Studio-Pos-Launch'],'booking-token');
                if(++attempts===1)throw Error('Retry deposit');
                return updated;
            }
            assert.equal(url,'/api/jobs/job-1');
            return {id:'job-1',financialEvents:[{kind:'Deposit',amount:75}]};
        };
        const dialog=w.openFrontDeskDeposit(booking.id),form=dialog.querySelector('form');
        assert.equal(form.elements.bookingId.value,booking.id);
        form.elements.method.value='Cash';
        form.elements.method.dispatchEvent(new w.Event('change'));
        assert.equal(form.elements.reference.disabled,true);
        form.elements.depositDate.value='2026-10-31';
        form.elements.notes.value=' October deposit ';
        await form.onsubmit(new w.Event('submit'));
        assert.equal(dialog.open,true);
        assert.equal(form.querySelector('[role=alert]').textContent,'Retry deposit');
        await form.onsubmit(new w.Event('submit'));
        assert.equal(dialog.isConnected,false);
        assert.deepEqual(JSON.parse(calls[0][1].body),{action:'RecordDeposit',bookingId:'booking-1',jobId:'job-1'});
        const payment=JSON.parse(calls[1][1].body);
        assert.match(payment.reference,/^[0-9a-f-]{36}$/);
        assert.deepEqual(payment,{amount:75,currency:'JMD',provider:'Cash',reference:payment.reference,depositDate:'2026-10-31',notes:'October deposit'});
        assert.deepEqual(JSON.parse(calls[3][1].body),payment);
        assert.equal(w.frontDeskRequests[0],updated);
        assert.equal(w.frontDeskJobs[0].financialEvents[0].amount,75);
        assert.equal(w.frontDeskDetails.has(booking.jobId),false);
        assert.equal(renders,1);
        assert.equal(windows.length,0);
    }finally{w.close();}
});

test('Shared navigation does not duplicate the Front Desk content action bar',()=>{const {w}=setup();try{w.fetch=async()=>({ok:true,json:async()=>[]});w.document.body.innerHTML='<nav id="studioBreadcrumb"></nav><div id="studioPageTools"></div><div class="shell"><main></main></div>';w.document.body.dataset.studioView='today';w.eval(fs.readFileSync(path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/studio-shell-nav.js'),'utf8'));w.document.dispatchEvent(new w.Event('DOMContentLoaded'));for(const view of ['today','frontdesk','jobs','workspaces','media','production','messages','schedule']){w.document.body.dataset.studioView=view;w.StudioShell.sync(view);assert.equal(w.document.querySelectorAll('[data-rail-card="actions"] [data-studio-financial-action],[data-studio-new-client],[data-studio-close-register]').length,0,view);}}finally{w.close();}});


function setupSale() {
    const context=setupDeposit(),{w,calls}=context;
    const id='print-1';
    const job={id:'job-1',title:'Portraits',clientName:'Morgan'};
    w.frontDeskJobs=[job];
    w.StudioSubjectPicker={jobOptions:jobs=>jobs.map(item=>`<option value="${item.id}">${item.title}</option>`).join('')};
    w.money=amount=>`J$${Number(amount).toFixed(2)}`;
    w.renderFrontDesk=()=>{};
    w.eval(fs.readFileSync(path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/commercial-finance.js'),'utf8'));
    w.eval(fs.readFileSync(path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/pos.js'),'utf8'));
    w.sendSaleToDeviceAgent=()=>{};
    let completeAttempts=0;
    let failCompletion=false;
    w.json=async (url,options)=>{
        calls.push([url,options]);
        if(url==='/api/finance/permissions')return [];
        if(url==='/api/finance/sale-preview'){
            const {jobId,sale}=JSON.parse(options.body);
            const unitPrice=jobId?700:750;
            const lines=sale.lines.map(line=>({lineId:line.lineKey,unitPrice,
                total:unitPrice*line.quantity,discount:0,components:[{tax:{treatment:'Unrecorded'}}]}));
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
        if(url.endsWith('/receipt'))return {receiptNumber:'POS-001',clientName:'Walk-in',total:1500,lines:[],tenders:[]};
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
    assert.deepEqual(JSON.parse(completed[1].body).tenders,[{kind:'Cash',amount:1500,reference:null}]);
    assert.equal(w.document.querySelectorAll('dialog[open]').length,1);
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
    form.elements.payment.value='Card';
    form.elements.payment.dispatchEvent(new w.Event('change'));
    form.elements.reference.value='card slip';
    await form.onsubmit(new w.Event('submit'));
    assert.match(form.querySelector('[role=alert]').textContent,/Connection interrupted/);
    assert.equal(form.querySelector('fieldset').disabled,true);
    await form.onsubmit(new w.Event('submit'));
    assert.deepEqual(JSON.parse(calls.find(([url])=>url.endsWith('/pos/launch'))[1].body),{action:'NewSale',jobId:'job-1'});
    assert.equal(calls.filter(([url])=>url==='/api/jobs/job-1/pos/sales').length,1);
    const completions=calls.filter(([url])=>url.endsWith('/complete'));
    assert.equal(completions.length,2);
    assert.equal(completions[0][1].body,completions[1][1].body);
    assert.deepEqual(JSON.parse(completions[1][1].body).tenders,[{kind:'Card',amount:700,reference:'card slip'}]);
    assert.equal(windows.length,0);
});
