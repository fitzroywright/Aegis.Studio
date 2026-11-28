const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {JSDOM}=require('jsdom');
const script=fs.readFileSync(path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/frontdesk-pos.js'),'utf8');
function setup(){const dom=new JSDOM('<body data-studio-view="frontdesk"><main id="genericView"></main></body>',{url:'https://studio.test',runScripts:'outside-only'});const w=dom.window;let calls=[],windows=[];w.genericView=w.document.querySelector('main');w.json=async(url,options)=>{calls.push([url,options]);return{url:'/pos-window.html?launch=test'}};w.open=()=>{const target={closed:false,studioPosDirty:false,location:{},focus(){},close(){this.closed=true;}};windows.push(target);return target;};w.eval(script);return{dom,w,calls,windows};}
test('Front Desk launches a specific operation with its Job context',async()=>{const {w,calls,windows}=setup();await w.launchFrontDeskPos('NewSale',{jobId:'job-123'});assert.deepEqual(JSON.parse(calls[0][1].body),{action:'NewSale',jobId:'job-123'});assert.equal(windows[0].location.href,'/pos-window.html?launch=test');w.close();});
test('Clean windows can be reused, dirty windows are preserved',async()=>{const {w,windows}=setup();await w.launchFrontDeskPos('NewSale',{jobId:'one'});await w.launchFrontDeskPos('TakePayment',{jobId:'two'});assert.equal(windows.length,1);windows[0].studioPosDirty=true;await w.launchFrontDeskPos('NewSale',{jobId:'three'});assert.equal(windows.length,2);assert.equal(windows[0].closed,false);w.close();});
test('Other views cannot launch a financial operation',async()=>{const {w,calls,windows}=setup();for(const view of ['today','jobs','workspaces','media','production','messages']){w.document.body.dataset.studioView=view;await assert.rejects(w.launchFrontDeskPos('NewSale',{jobId:'one'}),/Front Desk/);}assert.equal(calls.length,0);assert.equal(windows.length,0);w.close();});
test('A failed launch closes only the newly opened window',async()=>{const {w,windows}=setup();w.json=async()=>{throw Error('Denied')};await assert.rejects(w.launchFrontDeskPos('NewSale',{jobId:'one'}),/Denied/);assert.equal(windows[0].closed,true);w.close();});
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
    w.eval(fs.readFileSync(path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot/media-production.js'),'utf8'));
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
