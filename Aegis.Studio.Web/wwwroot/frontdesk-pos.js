let frontDeskPosWindow=null;
const frontDeskPosWindows=new Set();
function authorizeFrontDeskPos(action,context){
    return json('/api/frontdesk/pos/launch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,...context})});
}
async function launchFrontDeskPos(action,context={}){
    if(!['IssueRefund','ViewReceipt'].includes(action)&&document.body.dataset.studioView!=='frontdesk')throw Error('Start this financial action from Front Desk.');
    if(action==='NewSale')return openFrontDeskNewSale(context.jobId);
    const reusable=frontDeskPosWindow&&!frontDeskPosWindow.closed&&!frontDeskPosWindow.studioPosDirty;
    const target=reusable?frontDeskPosWindow:window.open('about:blank',`StudioPos-${crypto.randomUUID()}`,`popup=yes,width=${screen.availWidth},height=${screen.availHeight},left=0,top=0`);
    if(!target)throw Error('Allow popups for Studio to open this financial operation.');
    try{const launch=await authorizeFrontDeskPos(action,context);frontDeskPosWindow=target;frontDeskPosWindows.add(target);target.location.href=launch.url;target.focus();}
    catch(error){if(!reusable)target.close();throw error;}
}
function openFrontDeskDeposit(bookingId,requests=frontDeskRequests){
    // Pending bookings must use the booking deposit ledger until confirmed.
    if(document.body.dataset.studioView!=='frontdesk')throw Error('Financial actions are available from Front Desk.');
    const bookings=requests.filter(b=>!['Confirmed','Cancelled'].includes(b.status));
    const preselected=bookings.some(b=>b.id===bookingId);
    const dialog=studioDialog('Take Payment',`<form class="studio-compact-form fd-deposit-form">
        <label>Apply Payment To<select name="bookingId" required ${preselected?'':'autofocus'}><option value="">Choose a booking…</option>
        ${bookings.map(b=>`<option value="${esc(b.id)}" ${b.id===bookingId?'selected':''}>${esc(b.request.clientName)} · ${esc(b.request.title)}${b.intakeReference?' · '+esc(b.intakeReference):''}</option>`).join('')}</select></label>
        <dl class="studio-dialog-amounts" data-deposit-summary hidden><div><dt>Deposit remaining</dt><dd data-deposit-remaining></dd></div></dl>
        <div class="studio-dialog-pair">
            <label>Payment purpose<select name="purpose"><option value="deposit">Deposit</option><option value="partial">Partial payment</option><option value="full">Full settlement</option></select></label>
            <label>Deposit date<input name="depositDate" type="date" value="${frontDeskDateKey(new Date())}" required></label>
        </div>
        <div class="studio-dialog-pair">
            <label>Amount (JMD)<input name="amount" type="number" min=".01" max="999999999" step=".01" required ${preselected?'autofocus':''}></label>
            <label class="fd-payment-method">Payment method<select name="method" required><option value="">Choose a method…</option><option>Cash</option><option>Card</option><option value="BankTransfer">Bank Transfer</option><option>Other</option></select></label>
        </div>
        <label data-reference hidden>Reference number<input name="reference" maxlength="200" disabled></label>
        <label>Notes<textarea name="notes" rows="2" maxlength="4000"></textarea></label>
        <p role="alert" hidden></p>
        <div class="dialog-actions"><button type="button" data-cancel>Cancel</button><button class="primary" type="submit" ${bookings.length?'':'disabled'}>Record Payment</button></div>
    </form>`, {size:'small'});
    const form=dialog.querySelector('form');
    const {amount,bookingId:target,method,reference,depositDate,notes,purpose}=form.elements;
    const alert=form.querySelector('[role=alert]');
    const submit=form.querySelector('[type=submit]');
    const cancel=form.querySelector('[data-cancel]');
    const close=dialog.querySelector('[data-close]');
    const cashReference=crypto.randomUUID();
    const showError=message=>{alert.textContent=message;alert.hidden=!message;};
    const outstandingBalance=booking=>{
        if(!booking)return null;
        const job=frontDeskJobs.find(j=>String(j.id)===String(booking.jobId));
        const events=job?.financialEvents||[];
        const priced=events.some(e=>/^(charge|adjustment|discount|POS Sale|POS Refund)$/i.test(e.kind));
        const quoted=booking.request?.priceSnapshot?.priceMinor;
        if(!priced&&typeof quoted!=='number')return null;
        const financial=job?studioFinancials(job):null;
        const total=priced?financial.charges:quoted/100;
        const received=events.length?financial.received:Number(booking.recordedDeposit||0);
        return Math.max(0,Math.round((total-received)*100)/100);
    };
    const suggestAmount=()=>{
        const booking=bookings.find(b=>b.id===target.value);
        const due=booking?Math.max(0,Math.round((Number(booking.request.requiredDeposit||0)-Number(booking.recordedDeposit||0))*100)/100):0;
        form.querySelector('[data-deposit-summary]').hidden=!booking;
        form.querySelector('[data-deposit-remaining]').textContent=money(due);
        const balance=outstandingBalance(booking);
        purpose.querySelector('[value=full]').disabled=balance===null||balance<=0;
        if(purpose.value==='full'&&purpose.querySelector('[value=full]').disabled)purpose.value='partial';
        amount.max=balance===null?'999999999':String(balance);
        amount.readOnly=purpose.value==='full';
        const suggested=purpose.value==='full'?balance:purpose.value==='deposit'?Math.min(due,balance??due):0;
        amount.value=suggested>0?suggested:'';
    };
    if(!bookings.length)showError('No pending bookings.');
    suggestAmount();
    target.onchange=()=>{purpose.value='deposit';suggestAmount();};
    purpose.onchange=suggestAmount;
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
        const balance=outstandingBalance(booking);
        if(purpose.value==='full'&&(balance===null||Math.abs(Number(amount.value)-balance)>.001)){showError('Enter the full outstanding balance.');return;}
        if(purpose.value==='partial'&&balance!==null&&Number(amount.value)>=balance){showError('Select Full settlement for the outstanding balance.');return;}
        const payment={
            amount:Number(amount.value),currency:booking.request.currency,provider:method.value,
            reference:reference.required?reference.value.trim():cashReference,
            depositDate:depositDate.value,notes:notes.value.trim()||null,
            ...(purpose.value==='deposit'?{}:{purpose:purpose.value})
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
async function openFrontDeskNewSale(jobId=''){
    const existing=document.querySelector('.pos-new-sale[open]');
    if(existing)return existing;
    const jobs=frontDeskJobs;
    const dialog=studioDialog('New Sale',`<form class="pos-new-sale-form">
        <fieldset class="pos-new-sale-columns">
            <section aria-label="Items">
                <h3>Items</h3>
                <input name="search" type="search" placeholder="Search items" aria-label="Search items" autofocus>
                <div class="pos-new-sale-items" data-items><p role="status">Loading items…</p></div>
            </section>
            <section aria-label="Cart">
                <h3>Cart</h3>
                <div class="pos-new-sale-cart" data-cart></div>
                <div class="pos-new-sale-total"><strong>Total</strong><output aria-live="polite" data-total></output></div>
                <label>Payment method<select name="payment"><option>Cash</option><option>Card</option><option value="BankTransfer">Bank transfer</option><option>Other</option></select></label>
                <label data-payment-reference hidden>Payment reference<input name="reference" maxlength="200"></label>
                <details class="pos-new-sale-job" ${jobId?'open':''}>
                    <summary>Link to a job (optional)</summary>
                    <label><span class="sr-only">Job</span><select name="jobId" aria-label="Job" data-job-picker>
                        <option value="">No job (walk-in)</option>${StudioSubjectPicker.jobOptions(jobs,jobId)}
                    </select></label>
                    <button class="action" type="button" data-agreed-items hidden>Add agreed items</button>
                </details>
            </section>
        </fieldset>
        <p class="pos-new-sale-error" role="alert" hidden></p>
        <footer class="pos-new-sale-footer">
            <button type="button" class="action" data-cancel>Cancel</button>
            <button type="submit" class="primary" disabled>Complete Sale</button>
        </footer>
    </form>`);
    dialog.classList.add('pos-new-sale');
    const title=dialog.querySelector('h2');
    title.id='posNewSaleTitle';
    dialog.setAttribute('aria-labelledby',title.id);
    const form=dialog.querySelector('form');
    const fields=form.querySelector('fieldset');
    const {search,payment,reference,jobId:job}=form.elements;
    const items=form.querySelector('[data-items]');
    const cart=form.querySelector('[data-cart]');
    const total=form.querySelector('[data-total]');
    const agreedItems=form.querySelector('[data-agreed-items]');
    const alert=form.querySelector('[role=alert]');
    const submit=form.querySelector('[type=submit]');
    const cancel=form.querySelector('[data-cancel]');
    const close=dialog.querySelector('[data-close]');
    let catalog=[], agreements=[], assets=[], lines=[], pendingJob=false, jobRevision=0, busy=false, attempt=null;
    const showError=message=>{alert.hidden=!message;alert.textContent=message;};
    const requiresJob=item=>item.requiresProduction||item.bundle?.some(part=>catalog.find(entry=>entry.id===part.catalogItemId)?.requiresProduction);
    const priceFor=item=>agreements.find(entry=>entry.confirmed&&entry.catalogItemId===item.id)?.unitPrice
        ?? Math.round(Math.round(item.unitPrice*100)*(10000+Math.round((item.taxRate||0)*100))/10000)/100;
    const linePrice=line=>line.agreement?.unitPrice??priceFor(line.item);
    const saleTotal=()=>lines.reduce((sum,line)=>sum+Math.round(linePrice(line)*100)*line.quantity,0)/100;
    const canComplete=()=>!busy&&(attempt||(!pendingJob&&lines.length>0&&saleTotal()>0&&
        (job.value||!lines.some(line=>requiresJob(line.item)))));
    const renderItems=()=>{
        const term=search.value.trim().toLowerCase();
        const shown=catalog.filter(item=>[item.name,item.code,item.category].join(' ').toLowerCase().includes(term));
        items.innerHTML=shown.map(item=>`<button type="button" class="pos-catalog-item" data-item="${esc(item.id)}">
            <span class="pos-new-sale-item-label">
                ${item.thumbnailUrl?`<img src="${esc(item.thumbnailUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">`:''}
                <span><b>${esc(item.name)}</b>${requiresJob(item)&&!job.value?'<small>Requires a job for production</small>':''}</span>
            </span>
            <strong>${money(priceFor(item))}</strong><span aria-hidden="true">＋</span>
        </button>`).join('')||'<p class="muted">No matching items.</p>';
    };
    items.addEventListener('error',event=>{if(event.target.matches('img'))event.target.remove();},true);
    const renderCart=()=>{
        cart.innerHTML=lines.map((line,index)=>{
            const options=Object.entries(line.item.options||{});
            const production=requiresJob(line.item);
            return `<div class="pos-new-sale-line">
                <div class="pos-new-sale-line-row">
                    <span>${esc(line.item.name)}</span>
                    <span class="pos-new-sale-stepper">${line.agreement?
                        `<span>× ${line.quantity}</span><button type="button" data-qty="${index}" data-delta="-${line.quantity}" aria-label="Remove ${esc(line.item.name)}">×</button>`:
                        `<button type="button" data-qty="${index}" data-delta="-1" aria-label="Decrease ${esc(line.item.name)} quantity">−</button><span>${line.quantity}</span><button type="button" data-qty="${index}" data-delta="1" aria-label="Increase ${esc(line.item.name)} quantity">＋</button>`}</span>
                    <span>${money(linePrice(line)*line.quantity)}</span>
                </div>
                ${line.agreement?.specifications?`<small>${esc(line.agreement.specifications)}</small>`:''}
                ${(!line.agreement&&options.length)||production?`<details class="pos-new-sale-options" ${line.expanded?'open':''} data-options="${index}">
                    <summary>Item options</summary>
                    ${line.agreement?'':options.map(([name,values],option)=>`<label>${esc(name)}<select data-line="${index}" data-option="${option}">${values.map(value=>`<option ${value===line.options[name]?'selected':''}>${esc(value)}</option>`).join('')}</select></label>`).join('')}
                    ${production&&job.value?`<label>Approved image<select data-line="${index}" data-asset><option value="">Choose during production</option>${assets.map(asset=>`<option value="${esc(asset.id)}" ${asset.id===line.asset?'selected':''}>${esc(asset.fileName||asset.assetKey)}</option>`).join('')}</select></label>`:''}
                </details>`:''}
            </div>`;
        }).join('')||'<p class="muted">Cart is empty.</p>';
        total.textContent=money(saleTotal());
        agreedItems.hidden=!agreements.some(entry=>entry.confirmed&&!lines.some(line=>line.agreement?.id===entry.id));
        submit.disabled=!canComplete();
    };
    const loadCatalog=async()=>{
        catalog=await json('/api/pos/catalog');
        const available=new Map(catalog.map(item=>[item.id,item]));
        lines=lines.filter(line=>available.has(line.item.id));
        lines.forEach(line=>{line.item=available.get(line.item.id);});
        if(dialog.open){renderItems();renderCart();}
    };
    const loadJob=async()=>{
        const revision=++jobRevision;
        const selected=job.value;
        agreements=[];
        assets=[];
        lines=lines.filter(line=>!line.agreement);
        lines.forEach(line=>{line.asset=null;});
        pendingJob=Boolean(selected);
        renderItems();
        renderCart();
        if(!selected)return;
        try{
            const [order,sources]=await Promise.all([
                json(`/api/jobs/${selected}/commercial/agreement`),
                json(`/api/jobs/${selected}/commercial/approved-sources`).catch(()=>[])
            ]);
            if(revision!==jobRevision||!dialog.open)return;
            agreements=order.filter(entry=>!entry.saleLineId&&catalog.some(item=>item.id===entry.catalogItemId))
                .sort((a,b)=>a.id.localeCompare(b.id));
            assets=sources;
        }catch(error){
            if(revision!==jobRevision||!dialog.open)return;
            job.value='';
            job.dispatchEvent(new Event('change',{bubbles:true}));
            showError(error.message);
        }finally{
            if(revision===jobRevision&&dialog.open){
                pendingJob=false;
                renderItems();
                renderCart();
            }
        }
    };
    items.onclick=event=>{
        const id=event.target.closest('[data-item]')?.dataset.item;
        const item=catalog.find(entry=>entry.id===id);
        if(!item||busy||attempt)return;
        const existingLine=lines.find(line=>line.item.id===id&&!line.agreement);
        if(existingLine)existingLine.quantity++;
        else lines.push({item,quantity:1,options:Object.fromEntries(Object.entries(item.options||{}).map(([name,values])=>[name,values[0]])),expanded:Boolean(Object.keys(item.options||{}).length)});
        showError('');
        if(requiresJob(item)&&!job.value){
            job.closest('details').open=true;
            showError('Link this sale to a job to send the item to production.');
        }
        renderCart();
    };
    cart.onclick=event=>{
        const button=event.target.closest('[data-qty]');
        if(!button||busy||attempt)return;
        const index=Number(button.dataset.qty);
        const line=lines[index];
        line.quantity+=Number(button.dataset.delta);
        if(line.quantity<=0)lines.splice(index,1);
        showError('');
        renderCart();
        (cart.querySelector(`[data-qty="${index}"][data-delta="${button.dataset.delta}"]`)||
            cart.querySelector('[data-qty]')||search).focus();
    };
    cart.addEventListener('toggle',event=>{
        if(event.target.matches('[data-options]')&&lines[event.target.dataset.options])
            lines[event.target.dataset.options].expanded=event.target.open;
    },true);
    cart.onchange=event=>{
        const input=event.target;
        const line=lines[input.dataset.line];
        if(!line)return;
        if(input.hasAttribute('data-asset'))line.asset=input.value||null;
        else line.options[Object.keys(line.item.options)[input.dataset.option]]=input.value;
    };
    agreedItems.onclick=()=>{
        for(const agreement of agreements.filter(entry=>entry.confirmed)){
            if(lines.some(line=>line.agreement?.id===agreement.id))continue;
            lines.push({agreement,item:catalog.find(item=>item.id===agreement.catalogItemId),quantity:agreement.quantity});
        }
        renderCart();
    };
    search.oninput=renderItems;
    search.onkeydown=event=>{if(event.key==='Enter')event.preventDefault();};
    job.onchange=()=>{showError('');void loadJob();};
    payment.onchange=()=>{reference.closest('label').hidden=payment.value==='Cash';};
    const warnBeforeLeaving=event=>{if(busy||attempt)event.preventDefault();};
    window.addEventListener('beforeunload',warnBeforeLeaving);
    dialog.addEventListener('close',()=>window.removeEventListener('beforeunload',warnBeforeLeaving),{once:true});
    const dismiss=()=>{if(!busy)dialog.close();};
    cancel.onclick=close.onclick=dismiss;
    dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();});
    form.onsubmit=async event=>{
        event.preventDefault();
        if(!canComplete())return;
        const selected=job.value||null;
        const amount=saleTotal();
        attempt??={
            clientRequestId:crypto.randomUUID(),jobId:selected,
            lines:lines.map(line=>({
                catalogItemId:line.item.id, description:line.item.name, unitPrice:linePrice(line), quantity:line.quantity,
                agreementId:line.agreement?.id,sourceAssetId:line.asset,
                specifications:line.agreement?.specifications??(Object.entries(line.options||{}).map(([name,value])=>`${name}: ${value}`).join(' · ')||null)
            })),
            amount, tender:{kind:payment.value,amount,reference:payment.value==='Cash'?null:reference.value.trim()||null}
        };
        busy=true;
        fields.disabled=submit.disabled=cancel.disabled=close.disabled=true;
        submit.textContent='Completing…';
        showError('');
        try{
            attempt.launch??=await authorizeFrontDeskPos('NewSale',{jobId:attempt.jobId});
            const headers={'Content-Type':'application/json','X-Studio-Pos-Launch':attempt.launch.token};
            attempt.sale??=await json(attempt.jobId?`/api/jobs/${attempt.jobId}/pos/sales`:'/api/pos/sales',{
                method:'POST',headers,body:JSON.stringify({lines:attempt.lines,clientRequestId:attempt.clientRequestId,expectedTotal:attempt.amount})
            });
            const sale=await json(`/api/pos/sales/${attempt.sale.id}/complete`,{
                method:'POST',headers,body:JSON.stringify({tenders:[attempt.tender]})
            });
            busy=false;
            attempt=null;
            close.disabled=false;
            title.textContent='Sale completed';
            const body=dialog.querySelector('.studio-dialog-body');
            body.innerHTML='<p role="status">Sale completed.</p><button type="button" class="action" data-receipt>View receipt</button><p role="alert"></p>';
            const receiptButton=body.querySelector('[data-receipt]');
            receiptButton.onclick=async()=>{
                receiptButton.disabled=true;
                try{await showPosReceipt(sale.id,false,dialog);}
                catch(error){body.querySelector('[role=alert]').textContent=error.message;receiptButton.disabled=false;}
            };
            receiptButton.click();
            void sendSaleToDeviceAgent(sale);
            if(selected)void refreshFrontDeskAfterPos();
        }catch(error){
            const canEdit=!attempt.launch||(!attempt.sale&&error.status>=400&&error.status<500);
            if(canEdit)attempt=null;
            busy=false;
            fields.disabled=Boolean(attempt);
            cancel.disabled=close.disabled=false;
            submit.disabled=!canComplete();
            submit.textContent=attempt?'Retry Sale':'Complete Sale';
            showError(error.message);
            if(canEdit&&error.status===400){
                try{await loadCatalog();await loadJob();}
                catch{ /* Keep the checkout error visible if prices cannot be reloaded. */ }
                showError(error.message);
            }
        }
    };
    renderCart();
    try{await loadCatalog();if(dialog.open&&job.value)await loadJob();}
    catch(error){if(dialog.open){items.textContent='';showError(error.message);}}
    return dialog;
}

async function takeFrontDeskPayment(entry){
    if(entry.request&&!['Confirmed','Cancelled'].includes(entry.request.status))return openFrontDeskDeposit(entry.request.id);
    if(!entry.jobId)throw Error('This payment requires a linked job.');
    return launchFrontDeskPos('TakePayment',{jobId:entry.jobId});
}
async function pickFrontDeskFinancialAction(action,bookingId){
    if(document.body.dataset.studioView!=='frontdesk')return alert('Use Front Desk for financial actions.');
    if(action==='CloseRegister')return launchFrontDeskPos(action);
    if(action==='RecordDeposit')return openFrontDeskDeposit(bookingId);
    if(action==='NewSale')return openFrontDeskNewSale();
    if(action==='WalkInSales')return openFrontDeskWalkInSales();
    const jobs=frontDeskJobs.filter(j=>!frontDeskSelectedClientId||j.clientId===frontDeskSelectedClientId);
    const d=studioDialog(action==='TakePayment'?'Take Payment':action==='IssueRefund'?'Request refund':'Payment history',`<form class="subject-form"><p>Choose the client Job for this ${action==='TakePayment'?'payment':'transaction'}.</p><label>Job / Client<select data-job-picker name="jobId" required><option value="">Choose a job…</option>${StudioSubjectPicker.jobOptions(jobs)}</select></label><button class="primary">Continue</button><p role="alert"></p></form>`);
    const form=d.querySelector('form');form.onsubmit=async e=>{e.preventDefault();const id=form.elements.jobId.value;if(!id)return;const button=form.querySelector('.primary');button.disabled=true;try{if(action==='IssueRefund'){await pickFrontDeskSale(action,id);}else if(action==='PaymentHistory'){await window.StudioRegister.paymentHistory(id);}else{const request=frontDeskRequests.find(b=>String(b.jobId)===String(id)&&!['Confirmed','Cancelled'].includes(b.status));await takeFrontDeskPayment({jobId:id,request});}d.close();}catch(error){form.querySelector('[role=alert]').textContent=error.message;button.disabled=false;}};
}
async function pickFrontDeskSale(action,jobId){
    const sales=await json(`/api/jobs/${jobId}/pos/sales`);const d=studioDialog('Request refund',sales.filter(s=>s.status==='Completed').map(s=>`<button class="action" data-sale="${s.id}">${esc(new Date(s.createdAtUtc).toLocaleString())} · ${money(s.total)} · ${esc(s.id.slice(0,8))}</button>`).join('')||'<p>No completed sales.</p>');
    d.querySelectorAll('[data-sale]').forEach(b=>b.onclick=async()=>{await launchFrontDeskPos(action,{jobId,saleId:b.dataset.sale});d.close();});
}
function renderFrontDeskAfterPayment(){
    const positions=[...genericView.querySelectorAll('*')].filter(el=>el.scrollTop||el.scrollLeft).map(el=>({id:el.id,cls:el.className,top:el.scrollTop,left:el.scrollLeft}));
    renderFrontDesk();
    for(const p of positions){const el=p.id?document.getElementById(p.id):[...genericView.querySelectorAll('*')].find(e=>e.className===p.cls);if(el){el.scrollTop=p.top;el.scrollLeft=p.left;}}
}
async function refreshFrontDeskAfterPos(){
    if(document.body.dataset.studioView!=='frontdesk')return;
    try{
        const [jobs,requests]=await Promise.all([json('/api/jobs'),json('/api/frontdesk/booking-requests')]);
        if(document.body.dataset.studioView!=='frontdesk')return;
        frontDeskJobs=jobs;
        frontDeskRequests=requests;
        frontDeskDetails.clear();
        renderFrontDeskAfterPayment();
    }catch(error){console.error('Front Desk update failed',error);}
}
window.addEventListener('message',event=>{
    if(event.origin!==location.origin||!frontDeskPosWindows.has(event.source)||event.data?.type!=='studio-pos-completed')return;
    if(document.body.dataset.studioView==='delivery')return StudioWorkflowViews.showDelivery();
    return refreshFrontDeskAfterPos();
});

async function openFrontDeskWalkInSales(){
    const dialog=studioDialog('Walk-in sales','<div class="pos-walk-in-history" data-walk-in-history></div>');
    const host=dialog.querySelector('[data-walk-in-history]');
    const load=async offset=>{
        host.innerHTML='<p role="status">Loading sales…</p>';
        try{
            const {sales,hasMore,canRefund}=await json(`/api/pos/sales/walk-in?offset=${offset}`);
            if(!dialog.open)return;
            host.innerHTML=sales.map(sale=>`<div class="pos-sale">
                <div><b>${money(sale.total)}</b><div class="meta">${new Date(sale.completedAtUtc).toLocaleString()} · ${esc(sale.id.slice(0,8).toUpperCase())}</div>
                ${sale.refundedAmount?`<div class="meta">Refunded ${money(sale.refundedAmount)}</div>`:''}</div>
                <div class="pos-actions"><button class="action" data-receipt-sale="${esc(sale.id)}">Receipt</button>
                ${canRefund&&sale.refundedAmount<sale.total?`<button class="action" data-refund-sale="${esc(sale.id)}">Request refund</button>`:''}</div>
            </div>`).join('')||'<p>No completed walk-in sales.</p>';
            host.insertAdjacentHTML('beforeend',`<div class="dialog-actions">
                ${offset?'<button type="button" data-previous>Previous</button>':''}
                ${hasMore?'<button type="button" data-next>Next</button>':''}
                <p role="alert"></p>
            </div>`);
            host.querySelector('[data-previous]')?.addEventListener('click',()=>load(offset-50));
            host.querySelector('[data-next]')?.addEventListener('click',()=>load(offset+50));
            host.querySelectorAll('[data-receipt-sale]').forEach(button=>button.onclick=()=>showPosReceipt(button.dataset.receiptSale)
                .catch(error=>{host.querySelector('[role=alert]').textContent=error.message;}));
            host.querySelectorAll('[data-refund-sale]').forEach(button=>button.onclick=()=>launchFrontDeskPos('IssueRefund',{saleId:button.dataset.refundSale})
                .then(()=>dialog.close()).catch(error=>{host.querySelector('[role=alert]').textContent=error.message;}));
        }catch(error){host.textContent=error.message;}
    };
    await load(0);
    return dialog;
}
