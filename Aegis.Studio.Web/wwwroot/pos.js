let posDeviceAgentBaseUrl = null;

async function showPos(){return pickFrontDeskFinancialAction('NewSale');}
async function openPos(jobId,applyToBalance=false){return launchFrontDeskPos(applyToBalance?'TakePayment':'NewSale',{jobId});}
async function showPosCatalogManager(){return studioNavigate('catalog');}

function paymentWrite(url,body,launch){
    return json(url,{method:'POST',headers:{
        'Content-Type':'application/json','X-Studio-Pos-Launch':launch.token
    },body:JSON.stringify(body)});
}

function openPosBalancePayment(jobId,launch=null,jobs=null){
    const picker=jobId&&!jobs?'':`<label class="studio-payment-job">Job or client<select data-job-picker name="jobId" required autofocus>
        <option value="">Choose a job…</option>${StudioSubjectPicker.jobOptions(jobs||[],jobId)}</select></label>`;
    return openPaymentCollection({
        title:'Receive Payment',action:'Complete Payment',selection:jobId,picker,
        load:async id=>{
            const summary=await json(`/api/jobs/${id}/payment-summary`);
            if(!launch&&summary.pendingBooking&&summary.bookingRequestId)
                return loadFrontDeskDepositPayment(summary.bookingRequestId,id,summary);
            const context=await json(`/api/pos/payment-context?jobId=${encodeURIComponent(id)}`);
            return {summary,context,rejection:summary.pendingBooking?'Open the linked booking to receive this payment.':
                ['Cancelled','Archived'].includes(summary.status)?'This job is no longer eligible for payments.':
                !summary.balance?'This job has no outstanding balance.':'',
                submit:async ({context,payments,attempt})=>{
                    attempt.launch??=launch??await authorizeFrontDeskPos('TakePayment',{jobId:id});
                    const amount=payments.reduce((sum,payment)=>sum+Math.round(payment.amount*100),0)/100;
                    attempt.sale??=await paymentWrite(`/api/jobs/${id}/pos/sales`,{
                        lines:[{code:'BALANCE',description:'Payment toward job balance',unitPrice:amount,quantity:1}],
                        clientRequestId:attempt.id,applyToJobBalance:true,expectedTotal:amount
                    },attempt.launch);
                    return paymentWrite(`/api/pos/sales/${attempt.sale.id}/complete`,{
                        tenders:payments,terminalId:context.session?.terminalId,sessionId:context.session?.id
                    },attempt.launch);
                },
                success:(sale,dialog)=>{
                    if(window.posCompleted)posCompleted();
                    if(document.body.dataset.studioView==='delivery')void StudioWorkflowViews.showDelivery();
                    else if(window.refreshFrontDeskAfterPos)void refreshFrontDeskAfterPos();
                    offerPaymentReceipt(dialog,current=>showPosReceipt(sale.id,true,current),'Payment recorded.');
                }
            };
        }
    });
}

function offerPaymentReceipt(dialog,openReceipt,message){
    const body=dialog.querySelector('.studio-dialog-body');
    body.innerHTML=`<p role="status">${esc(message)}</p><div class="dialog-actions">
        <button type="button" data-dismiss>Done</button><button type="button" class="primary" data-receipt>View receipt</button>
        </div><div role="alert"></div>`;
    body.querySelector('[data-dismiss]').onclick=()=>dialog.close();
    const receipt=body.querySelector('[data-receipt]');
    receipt.onclick=async()=>{
        receipt.disabled=true;
        try{await openReceipt(dialog);}
        catch(error){studioReportError(body.querySelector('[role=alert]'),error);receipt.disabled=false;}
    };
    receipt.focus();
}

function openPaymentCollection({title,action,selection,picker='',load}){
    const existing=document.querySelector('.studio-payment-dialog[open]');
    if(existing)return existing;
    const dialog=studioDialog(title,`<form class="studio-compact-form studio-payment-form">
        <fieldset class="studio-payment-fields">${picker}
            <section class="studio-payment-account" aria-label="Payment account" hidden>
                <div class="studio-payment-account-header">
                    <div data-payment-context class="studio-payment-context"></div>
                    <dl class="studio-payment-balance"><dt>Outstanding balance</dt><dd data-current-balance></dd></dl>
                </div>
                <details class="studio-payment-disclosure">
                    <summary>Charges, tax and discounts</summary>
                    <div data-billing></div>
                </details>
            </section>
            <div data-payment-entry hidden></div>
            <fieldset data-deposit-options hidden disabled><details class="studio-payment-disclosure">
                <summary>Deposit date and notes</summary>
                <label>Deposit date<input name="depositDate" type="date" required></label>
                <label>Notes<textarea name="notes" rows="2" maxlength="4000"></textarea></label>
            </details></fieldset>
        </fieldset>
        <p role="status"></p><div role="alert"></div>
        <footer class="dialog-actions">
            <div class="studio-payment-register-line" hidden>
                <small class="studio-payment-register"></small>
                <a class="action" href="/?studio=register" target="_blank" rel="noopener" data-open-payment-register hidden>Open Register</a>
                <button type="button" class="action" data-check-payment-register hidden>Check Register</button>
            </div>
            <button type="button" data-cancel>Cancel</button>
            <button type="submit" class="primary" disabled>${esc(action)}</button>
        </footer>
    </form>`);
    dialog.classList.add('studio-payment-dialog');
    const form=dialog.querySelector('form'),fields=form.querySelector('fieldset');
    const account=form.querySelector('.studio-payment-account'),contextHost=account.querySelector('[data-payment-context]');
    const currentBalance=account.querySelector('[data-current-balance]'),billing=account.querySelector('[data-billing]');
    const entryHost=form.querySelector('[data-payment-entry]'),register=form.querySelector('.studio-payment-register');
    const registerLine=register.parentElement;
    const pickerControl=form.elements.jobId||form.elements.bookingId;
    const depositOptions=form.querySelector('[data-deposit-options]');
    const openRegister=form.querySelector('[data-open-payment-register]'),checkRegister=form.querySelector('[data-check-payment-register]');
    function showRegister(){
        register.textContent=StudioPayment.registerLabel(context);
        registerLine.hidden=!register.textContent;
        openRegister.hidden=checkRegister.hidden=!context?.managementEnabled||!!context.session;
    }
    checkRegister.onclick=async()=>{
        if(!context||busy||attempt)return;
        checkRegister.disabled=true;
        const version=revision;
        try{
            const id=pickerControl?.value||selection;
            const current=await load(id);
            if(!dialog.open||version!==revision)return;
            if(current.showDeposit!==payment.showDeposit||Boolean(current.rejection)!==rejected){await select(id,current);return;}
            context=current.context;
            entry.setContext(context);showRegister();paint();
        }catch(error){studioReportError(alert,error);}
        finally{checkRegister.disabled=false;}
    };
    const button=form.querySelector('[type=submit]'),cancel=form.querySelector('[data-cancel]'),close=dialog.querySelector('[data-close]');
    const status=form.querySelector('[role=status]'),alert=form.querySelector('[role=alert]');
    let entry,context,summary,payment,busy=false,attempt=null,rejected=false,revision=0,timer;
    const paint=()=>{button.disabled=busy||rejected||!entry?.ready();};
    function showSummary(value,suggested,reset=false){
        summary=value;
        currentBalance.textContent=summary.balance==null?'Unavailable':StudioPayment.format(summary.balance,summary.currency);
        billing.innerHTML=StudioCommercialUI.priceSummary(summary.pricing,summary,{asTable:true})+
            (payment.showDeposit&&summary.requiredDeposit>0?StudioCommercialUI.moneyRows([['Required deposit',summary.requiredDeposit],
                ['Deposit paid',summary.depositPaid],['Remaining required deposit',summary.depositOutstanding,true]],summary.currency):'');
        entry.setTotal(summary.balance,{suggested:suggested??summary.balance,currency:summary.currency,reset});
        if(rejected)entryHost.hidden=true;
    }
    function watch(version){
        if(!payment.refresh)return;
        timer=setTimeout(async()=>{
            if(!dialog.open||version!==revision||!entryHost.isConnected)return;
            if(!busy&&!attempt){
                try{
                    const value=await payment.refresh();
                    if(!dialog.open||version!==revision||busy||attempt||!entryHost.isConnected)return;
                    if(value.summary.paid!==summary.paid||value.summary.balance!==summary.balance||Boolean(value.rejection)!==rejected){
                        const change=value.summary.paid-summary.paid;
                        rejected=Boolean(value.rejection);
                        showSummary(value.summary,value.suggested);
                        alert.textContent=value.rejection||'';
                        status.textContent=change>0?'A confirmed payment updated the balance.':'Payment details updated.';
                        paint();
                    }
                }catch{ /* Keep the last verified balance visible during transient read failures. */ }
            }
            watch(version);
        },8000);
    }
    async function select(id,loaded){
        const version=++revision;
        clearTimeout(timer);
        entry=context=summary=payment=null;
        depositOptions.hidden=depositOptions.disabled=true;
        depositOptions.querySelector('details').open=false;
        form.elements.notes.value='';
        alert.textContent='';
        billing.replaceChildren();
        billing.closest('details').open=false;
        entryHost.hidden=account.hidden=registerLine.hidden=true;
        paint();
        const selectionLabel=pickerControl?.name==='bookingId'?'booking':'job';
        status.textContent=id?'Loading payment details…':pickerControl?`Choose a ${selectionLabel} to see its balance.`:'';
        if(!id)return;
        try{
            const value=loaded??await load(id);
            if(!dialog.open||revision!==version)return;
            payment=value;
            ({context,summary}=value);
            if(value.showDeposit){
                depositOptions.hidden=depositOptions.disabled=false;
                form.elements.depositDate.value=frontDeskDateKey(new Date());
            }
            rejected=Boolean(value.rejection);
            account.hidden=false;
            contextHost.innerHTML=`<strong>${esc(summary.customer)}</strong><span>${esc(summary.description)}</span>
                ${summary.reference?`<small>${esc(summary.reference)}</small>`:''}`;
            showRegister();
            entry=StudioPayment.entry(entryHost,paint,{remainingLabel:'Balance after payment'});
            entry.setContext(context);
            showSummary(summary,value.suggested,true);
            watch(version);
            alert.textContent=value.rejection||(!context.methods.length?'No payment methods are enabled.':'');
            if(!pickerControl&&!rejected){
                const focused=document.activeElement;
                if(focused===document.body||focused===close)entryHost.querySelector('[data-amount]').focus();
            }
        }catch(error){if(revision===version)studioReportError(alert,error);}
        finally{if(revision===version)status.textContent='';}
    }
    if(pickerControl)pickerControl.onchange=()=>{if(!busy&&!attempt)void select(pickerControl.value);};
    cancel.onclick=()=>dialog.close();
    dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();});
    dialog.addEventListener('close',()=>clearTimeout(timer),{once:true});
    form.onsubmit=async event=>{
        event.preventDefault();
        if(busy||!entry?.ready()||rejected)return;
        const payments=entry.payments();
        attempt??={id:crypto.randomUUID(),payments,details:Object.fromEntries(new FormData(form))};
        busy=fields.disabled=button.disabled=cancel.disabled=close.disabled=true;
        dialog.setAttribute('aria-busy','true');
        alert.textContent='';
        button.textContent='Recording…';
        try{
            const value=await payment.submit({context,payments:attempt.payments,attempt,summary,details:attempt.details});
            busy=false;
            dialog.removeAttribute('aria-busy');
            close.disabled=false;
            await payment.success(value,dialog);
        }catch(error){
            if(error.status>=400&&error.status<500)attempt=null;
            busy=cancel.disabled=close.disabled=false;
            fields.disabled=Boolean(attempt);
            dialog.removeAttribute('aria-busy');
            studioReportError(alert,error);
            button.textContent=attempt?'Retry payment':action;
            paint();
        }
    };
    void select(selection||pickerControl?.value);
    return dialog;
}

async function showPosReceipt(saleId, justCompleted = false, currentDialog = null) {
    return showPaymentReceipt(await json(`/api/pos/sales/${saleId}/receipt`),currentDialog,{saleId,justCompleted});
}

async function showBookingReceipt(bookingId,receiptId,currentDialog=null){
    return showPaymentReceipt(await json(`/api/frontdesk/booking-requests/${bookingId}/deposits/${receiptId}/receipt`),currentDialog);
}

function showPaymentReceipt(receipt,currentDialog,{saleId,justCompleted=false}={}){
    if (currentDialog && !currentDialog.open) return;
    const priced=new Map((receipt.pricing?.lines||[]).map(line=>[line.lineId,line]));
    const amount=value=>StudioPayment.format(value,receipt.currency);
    const settlement=receipt.settlement;
    const markup = `
        <div class="receipt-sheet">
            <div class="receipt-header"><h2>BRYAN'S STUDIO</h2><div>${esc(receipt.receiptNumber)}</div><div>${new Date(receipt.createdAtUtc).toLocaleString()}</div></div>
            <div class="receipt-meta">Client: ${esc(receipt.clientName)}${receipt.jobId?`<br>Job: ${esc(receipt.jobTitle)}`:''}</div>
            <table class="receipt-lines"><tbody>${receipt.lines.map(line => {
                const detail=priced.get(line.saleLineId);
                const discounts=detail?.discounts.map(d=>`<small>${esc(d.input.description||'Discount')} −${money(d.amount)}</small>`).join('<br>')||'';
                return `<tr><td>${line.quantity} × ${esc(line.description)}<br><small>${money(detail?.unitPrice??line.unitPrice)} each</small>
                    ${discounts?'<br>'+discounts:''}${detail?`<br><small>Net ${money(detail.net)} · Tax ${money(detail.tax)}</small>`:''}</td><td>${money(line.total)}</td></tr>`;
            }).join('')}</tbody></table>
            ${StudioCommercialUI.priceSummary(settlement?.pricing||receipt.pricing,
                {...settlement,currency:receipt.currency,totalCharges:settlement?.totalCharges??receipt.pricing?.total??
                    (receipt.historicalBalanceUnavailable?null:receipt.total),paid:settlement?.paid??(receipt.historicalBalanceUnavailable?null:0),
                    balance:receipt.balance,balanceLabel:'Balance Due'})}
            <div class="receipt-total">Payment ${amount(receipt.total)}</div>
            <div class="receipt-tenders">${receipt.tenders.map(payment => `${esc(StudioPayment.labels[payment.kind]||payment.kind)}: ${amount(payment.amount)}${payment.reference ? ' · ' + esc(payment.reference) : ''}`).join('<br>')}</div>
            ${receipt.amountTendered!=null?StudioCommercialUI.moneyRows([['Amount Tendered',receipt.amountTendered],['Change Due',receipt.changeDue]],receipt.currency):''}
            <div class="receipt-footer">Cashier: ${esc(receipt.cashierUserId)}${receipt.register?`<br>Register: ${esc(receipt.register)}`:''}<br>Thank you.</div>
        </div>
        <div class="dialog-actions"><button type="button" data-receipt-close>Close</button><button type="button" hidden class="action" data-receipt-email>Email Receipt</button><button type="button" class="primary" data-receipt-print>Print Receipt</button></div><p role="status" data-receipt-status></p>`;
    const previous = document.getElementById('posReceiptDialog');
    if (previous && previous !== currentDialog) previous.close();
    const title = 'Receipt ' + receipt.receiptNumber;
    const dialog = currentDialog || studioDialog(title, '', {size:'small'});
    dialog.id = 'posReceiptDialog';
    dialog.classList.remove('pos-new-sale','studio-payment-dialog');
    dialog.dataset.dialogSize = 'small';
    dialog.querySelector('h2').textContent = title;
    dialog.querySelector('.studio-dialog-body').innerHTML = markup;
    dialog.querySelector('[data-receipt-close]').onclick = () => dialog.close();
    dialog.querySelector('[data-receipt-print]').onclick = () => window.print();
    if(saleId&&receipt.jobId)window.StudioCommercialUI.permissions().then(permissions=>{
        const email=dialog.querySelector('[data-receipt-email]');
        if(!email||!permissions.includes('studio.crm.communications.send'))return;
        email.hidden=false;
        email.onclick=async()=>{
            email.disabled=true;
            const status=dialog.querySelector('[data-receipt-status]');
            try{await StudioCommercialUI.write(`/api/finance/receipts/${saleId}/email`,{});status.textContent='Receipt email queued.';}
            catch(error){status.textContent=error.message;email.disabled=false;}
        };
    }).catch(()=>{});
    dialog.querySelector('[data-receipt-close]').focus();
    if (justCompleted) dialog.dataset.justCompleted = 'true';
}

const posRefundAttempts=new Map();
async function refundPosSale(saleId) {
    if(posRefundAttempts.has(saleId)){await json(`/api/pos/sales/${saleId}/refunds`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(posRefundAttempts.get(saleId))});posRefundAttempts.delete(saleId);if(window.posCompleted)posCompleted();
        genericView.innerHTML='<h2>Refund request submitted</h2>';return;}
    const sale = await json('/api/pos/sales/' + saleId);
    const refundedByLine = new Map();
    for (const refund of sale.refunds || []) {
        for (const line of refund.lines || []) {
            refundedByLine.set(line.saleLineId, (refundedByLine.get(line.saleLineId) || 0) + line.quantity);
        }
    }
    const lines=sale.lines.map(line=>({saleLineId:line.id,description:line.description,
        quantity:Math.max(0,line.quantity-(refundedByLine.get(line.id)||0))})).filter(line=>line.quantity>0);
    if(!lines.length)throw Error('This sale is already fully refunded.');
    const rows=lines.map(line=>`<tr><td>${esc(line.description)}</td><td><input data-quantity="${line.saleLineId}" type="number"
        min="0" max="${line.quantity}" step="1" required value="${line.quantity}" aria-label="Refund quantity for ${esc(line.description)}"></td>
        <td data-refund-amount="${line.saleLineId}">—</td></tr>`).join('');
    const dialog=studioDialog('Request Refund',`<form class="commercial-form">
        <div class="studio-dialog-table"><table class="pos-grid"><thead><tr><th>Item</th><th>Refund quantity</th><th>Amount</th></tr></thead><tbody>${rows}</tbody></table></div>
        <output data-refund-summary aria-live="polite"></output>
        <label>Refund reason<textarea name="reason" maxlength="500" required rows="2" autofocus></textarea></label>
        <div role="alert"></div><footer><button class="primary" type="submit" disabled>Request Refund</button></footer></form>`);
    const form=dialog.querySelector('form'),button=form.querySelector('[type=submit]'),alert=form.querySelector('[role=alert]');
    let preview=null,selection=[],revision=0;
    async function update(){
        const version=++revision;
        button.disabled=true;
        selection=[...form.querySelectorAll('[data-quantity]')].filter(el=>el.validity.valid&&Number(el.value)>0)
            .map(el=>({saleLineId:el.dataset.quantity,quantity:Number(el.value),unitPrice:0}));
        preview=null;
        const summary=form.querySelector('[data-refund-summary]');
        summary.textContent=selection.length?'Calculating…':'Select quantities to refund.';
        if(!selection.length)return;
        try{
            const priced=await StudioCommercialUI.write(`/api/finance/refund-preview/${saleId}`,selection);
            if(!dialog.open||version!==revision)return;
            preview=priced;
            form.querySelectorAll('[data-refund-amount]').forEach(cell=>{
                const line=priced.lines.find(l=>l.saleLineId===cell.dataset.refundAmount);
                cell.textContent=line?money(line.total):'—';
            });
            summary.textContent=`Refund ${money(priced.total)} · Tax reversal ${money(priced.tax)} · Discount reversal ${money(priced.discount)}`;
            alert.textContent='';
            button.disabled=priced.total<=0;
        }catch(error){if(version===revision){summary.textContent='';studioReportError(alert,error);}}
    }
    form.querySelectorAll('[data-quantity]').forEach(input=>input.onchange=()=>void update());
    form.onsubmit=async event=>{
        event.preventDefault();
        if(!preview||button.disabled)return;
        button.disabled=true;
        const request={operationId:crypto.randomUUID(),lines:selection,tenders:preview.tenders,reason:form.elements.reason.value.trim()};
        posRefundAttempts.set(saleId,request);
        try{
            await StudioCommercialUI.write(`/api/pos/sales/${saleId}/refunds`,request);
            posRefundAttempts.delete(saleId);
            dialog.close();
            if(window.posCompleted)posCompleted();
            genericView.innerHTML='<h2>Refund request submitted</h2>';
        }catch(error){
            if(error.status>=400&&error.status<500)posRefundAttempts.delete(saleId);
            studioReportError(alert,error);
            button.disabled=false;
        }
    };
    await update();
}

async function loadDeviceAgentBaseUrl() {
    if (posDeviceAgentBaseUrl) return posDeviceAgentBaseUrl;
    const config = await json('/api/pos/device-agent');
    posDeviceAgentBaseUrl = config.baseUrl;
    return posDeviceAgentBaseUrl;
}

async function sendSaleToDeviceAgent(sale) {
    try {
        const baseUrl = await loadDeviceAgentBaseUrl();
        const response = await fetch(`/api/pos/sales/${sale.id}/receipt/text`);
        if (!response.ok) return;
        const receiptText = await response.text();
        await fetch(baseUrl + '/api/receipts/print', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ saleId: sale.id, reference: sale.referenceType==='WalkIn'?`WalkIn/${sale.id}`:`${sale.referenceType}/${sale.referenceId}`, lines: receiptText.split('\n').filter(Boolean), total: sale.total, currency: 'JMD' })
        });
        if (sale.tenders.some(tender => tender.kind === 'Cash')) {
            await fetch(baseUrl + '/api/cash-drawer/open', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ saleId: sale.id })
            });
        }
    } catch {
        // Hardware is optional and must never roll back a committed sale.
    }
}


