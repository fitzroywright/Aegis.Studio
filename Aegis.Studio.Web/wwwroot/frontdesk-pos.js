let frontDeskPosWindow=null;
const frontDeskPosWindows=new Set();
function authorizeFrontDeskPos(action,context){
    return json('/api/frontdesk/pos/launch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,...context})});
}
async function launchFrontDeskPos(action,context={}){
    if(action!=='CloseRegister'&&document.body.dataset.studioView!=='frontdesk')throw Error('Financial actions are available from Front Desk.');
    const reusable=frontDeskPosWindow&&!frontDeskPosWindow.closed&&!frontDeskPosWindow.studioPosDirty;
    const target=reusable?frontDeskPosWindow:window.open('about:blank',`StudioPos-${crypto.randomUUID()}`,`popup=yes,width=${screen.availWidth},height=${screen.availHeight},left=0,top=0`);
    if(!target)throw Error('Allow popups for Studio to open this financial operation.');
    try{const launch=await authorizeFrontDeskPos(action,context);frontDeskPosWindow=target;frontDeskPosWindows.add(target);target.location.href=launch.url;target.focus();}
    catch(error){if(!reusable)target.close();throw error;}
}
function openFrontDeskDeposit(bookingId,requests=frontDeskRequests){
    if(document.body.dataset.studioView!=='frontdesk')throw Error('Financial actions are available from Front Desk.');
    const bookings=requests.filter(b=>!['Confirmed','Cancelled'].includes(b.status));
    const preselected=bookings.some(b=>b.id===bookingId);
    const dialog=studioDialog('Record Deposit',`<form class="subject-form fd-deposit-form">
        <label>Apply Deposit To<select name="bookingId" required ${preselected?'':'autofocus'}><option value="">Choose a booking…</option>
        ${bookings.map(b=>`<option value="${esc(b.id)}" ${b.id===bookingId?'selected':''}>${esc(b.request.clientName)} · ${esc(b.request.title)}${b.intakeReference?' · '+esc(b.intakeReference):''}</option>`).join('')}</select></label>
        <div class="fd-deposit-fields">
            <label>Amount<input name="amount" type="number" min=".01" max="999999999" step=".01" required ${preselected?'autofocus':''}></label>
            <label>Deposit Date<input name="depositDate" type="date" value="${frontDeskDateKey(new Date())}" required></label>
        </div>
        <div class="fd-deposit-fields">
            <label>Payment Method<select name="method" required><option value="">Choose a payment method…</option><option>Cash</option><option>Card</option><option value="BankTransfer">Bank Transfer</option><option>Other</option></select></label>
            <label data-reference hidden>Reference Number<input name="reference" maxlength="200" disabled></label>
        </div>
        <label>Notes<textarea name="notes" rows="2" maxlength="4000"></textarea></label>
        <p role="alert" hidden></p>
        <div class="dialog-actions"><button type="button" data-cancel>Cancel</button><button class="primary" type="submit" ${bookings.length?'':'disabled'}>Record Deposit</button></div>
    </form>`);
    const form=dialog.querySelector('form');
    const {amount,bookingId:target,method,reference,depositDate,notes}=form.elements;
    const alert=form.querySelector('[role=alert]');
    const submit=form.querySelector('[type=submit]');
    const cancel=form.querySelector('[data-cancel]');
    const close=dialog.querySelector('[data-close]');
    const cashReference=crypto.randomUUID();
    const showError=message=>{alert.textContent=message;alert.hidden=!message;};
    const suggestAmount=()=>{
        const booking=bookings.find(b=>b.id===target.value);
        const due=booking?Math.round((booking.request.requiredDeposit-booking.recordedDeposit)*100)/100:0;
        amount.value=due>0?due:'';
    };
    if(!bookings.length)showError('No pending bookings.');
    suggestAmount();
    target.onchange=suggestAmount;
    method.onchange=()=>{
        const required=method.value!==''&&method.value!=='Cash';
        reference.closest('[data-reference]').hidden=!required;
        reference.required=required;
        reference.disabled=!required;
        reference.setCustomValidity('');
    };
    reference.oninput=()=>reference.setCustomValidity('');
    cancel.onclick=()=>dialog.close();
    dialog.addEventListener('cancel',event=>{if(close.disabled)event.preventDefault();});
    form.onsubmit=async event=>{
        event.preventDefault();
        if(submit.disabled)return;
        const booking=bookings.find(b=>b.id===target.value);
        if(!booking||!form.reportValidity())return;
        if(reference.required&&!reference.value.trim()){
            reference.setCustomValidity('Enter a reference number.');
            reference.reportValidity();
            return;
        }
        const payment={
            amount:Number(amount.value),currency:booking.request.currency,provider:method.value,
            reference:reference.required?reference.value.trim():cashReference,
            depositDate:depositDate.value,notes:notes.value.trim()||null
        };
        submit.disabled=cancel.disabled=close.disabled=true;
        showError('');
        let updated;
        try{
            const launch=await authorizeFrontDeskPos('RecordDeposit',{bookingId:booking.id,jobId:booking.jobId});
            updated=await json(`/api/frontdesk/booking-requests/${booking.id}/deposits`,{
                method:'POST',headers:{'Content-Type':'application/json','X-Studio-Pos-Launch':launch.token},
                body:JSON.stringify(payment)
            });
        }catch(error){
            showError(error.message);
            submit.disabled=cancel.disabled=close.disabled=false;
            return;
        }
        dialog.close();
        await refreshFrontDeskDeposit(updated);
    };
    return dialog;
}
async function refreshFrontDeskDeposit(booking){
    frontDeskRequests=frontDeskRequests.map(b=>b.id===booking.id?booking:b);
    if(booking.jobId){
        const jobId=String(booking.jobId);
        const [job,nextAction]=await Promise.allSettled([json('/api/jobs/'+jobId),window.StudioNextActions?.get('job',jobId)]);
        if(job.status==='fulfilled')frontDeskJobs=frontDeskJobs.map(j=>j.id===job.value.id?job.value:j);
        else console.error('Front Desk job update failed',job.reason);
        if(nextAction.status==='rejected')console.error('Front Desk next action update failed',nextAction.reason);
        frontDeskDetails.delete(jobId);
    }
    if(document.body.dataset.studioView==='frontdesk')renderFrontDeskAfterPayment();
}
async function pickFrontDeskFinancialAction(action,bookingId){
    if(document.body.dataset.studioView!=='frontdesk')return alert('Use Front Desk for financial actions.');
    if(action==='CloseRegister')return launchFrontDeskPos(action);
    if(action==='RecordDeposit')return openFrontDeskDeposit(bookingId);
    const jobs=frontDeskJobs.filter(j=>!frontDeskSelectedClientId||j.clientId===frontDeskSelectedClientId);
    const d=studioDialog(action==='TakePayment'?'Take Payment':action==='IssueRefund'?'Issue Refund':'New Sale',`<form class="subject-form"><p>Choose the client Job for this ${action==='TakePayment'?'payment':'sale'}.</p><label>Job / Client<select data-job-picker name="jobId" required><option value="">Choose a job…</option>${StudioSubjectPicker.jobOptions(jobs)}</select></label><button class="primary">Continue</button><p role="alert"></p></form>`);
    const form=d.querySelector('form');form.onsubmit=async e=>{e.preventDefault();const id=form.elements.jobId.value;if(!id)return;const button=form.querySelector('.primary');button.disabled=true;try{if(['IssueRefund','ViewReceipt'].includes(action)){await pickFrontDeskSale(action,id);}else{await launchFrontDeskPos(action,{jobId:id});}d.close();}catch(error){form.querySelector('[role=alert]').textContent=error.message;button.disabled=false;}};
}
async function pickFrontDeskSale(action,jobId){
    const sales=await json(`/api/jobs/${jobId}/pos/sales`);const d=studioDialog(action==='IssueRefund'?'Issue Refund':'View Receipt',sales.filter(s=>s.status==='Completed').map(s=>`<button class="action" data-sale="${s.id}">${esc(new Date(s.createdAtUtc).toLocaleString())} · ${money(s.total)} · ${esc(s.id.slice(0,8))}</button>`).join('')||'<p>No completed sales.</p>');
    d.querySelectorAll('[data-sale]').forEach(b=>b.onclick=async()=>{await launchFrontDeskPos(action,{jobId,saleId:b.dataset.sale});d.close();});
}
function renderFrontDeskAfterPayment(){
    const positions=[...genericView.querySelectorAll('*')].filter(el=>el.scrollTop||el.scrollLeft).map(el=>({id:el.id,cls:el.className,top:el.scrollTop,left:el.scrollLeft}));
    renderFrontDesk();
    for(const p of positions){const el=p.id?document.getElementById(p.id):[...genericView.querySelectorAll('*')].find(e=>e.className===p.cls);if(el){el.scrollTop=p.top;el.scrollLeft=p.left;}}
}
window.addEventListener('message',async event=>{
    if(event.origin!==location.origin||!frontDeskPosWindows.has(event.source)||event.data?.type!=='studio-pos-completed')return;
    if(document.body.dataset.studioView==='delivery'){await StudioWorkflowViews.showDelivery();return;}
    if(document.body.dataset.studioView!=='frontdesk')return;
    try{const [jobs,requests]=await Promise.all([json('/api/jobs'),json('/api/frontdesk/booking-requests')]);frontDeskJobs=jobs;frontDeskRequests=requests;frontDeskDetails.clear();renderFrontDeskAfterPayment();}catch(error){console.error('Front Desk update failed',error);}
});


