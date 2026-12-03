let posJobId = null;
let posDraftLines = [];
let posDraftTenders = [];
let posCreatedSale = null;
let posClientRequestId = null;
let posDeviceAgentBaseUrl = null;

async function showPos(){return pickFrontDeskFinancialAction('NewSale');}
async function openPos(jobId,applyToBalance=false){return launchFrontDeskPos(applyToBalance?'TakePayment':'NewSale',{jobId});}

async function showPosCatalogManager(){return studioNavigate('catalog');}

async function openPosBalancePayment(jobId) {
    conversationView.classList.add('hidden');
    genericView.classList.remove('hidden');
    posJobId = jobId;
    posDraftLines = [];
    posDraftTenders = [];
    posCreatedSale = null;
    posClientRequestId = crypto.randomUUID();

    const [job, sales] = await Promise.all([
        json('/api/jobs/' + jobId),
        json(`/api/jobs/${jobId}/pos/sales`)
    ]);
    const balance=studioFinancials(job).balance;
    if(balance<=0)throw Error('This job has no remaining balance.');
    posDraftLines=[{code:'BALANCE',description:'Payment toward job balance',unitPrice:balance,quantity:1}];

    genericView.innerHTML = `
        <section class="pos-payment-card" aria-label="Take Payment">
            <div class="studio-compact-form">
                <div class="studio-dialog-context"><strong>${esc(job.clientName)} · ${esc(job.title)}</strong><small>Confirmed job</small></div>
                <dl class="studio-dialog-amounts">
                    <div><dt>Outstanding</dt><dd>${money(balance)}</dd></div>
                    <div><dt>To record</dt><dd id="posTotal"></dd></div>
                    <div><dt>Remaining job balance</dt><dd id="posJobBalance"></dd></div>
                </dl>
                <div class="studio-dialog-pair">
                    <label>Payment purpose<select id="posPaymentPurpose"><option value="full">Full settlement</option><option value="partial">Partial payment</option></select></label>
                    <label>Payment amount (JMD)<input id="posBalancePayment" type="number" min="0.01" max="${balance}" step="0.01" value="${balance}"></label>
                </div>
                <strong>Tender</strong>
                <div class="studio-dialog-table" id="posTenderList"></div>
                <details class="studio-dialog-disclosure" id="posTenderEntry" open>
                    <summary>Add tender</summary>
                    <div class="studio-dialog-pair">
                        <label>Method<select id="posTenderKind"><option>Cash</option><option>Card</option><option value="BankTransfer">Bank transfer</option><option>Other</option></select></label>
                        <label>Amount (JMD)<input id="posTenderAmount" type="number" min="0.01" step="0.01"></label>
                        <label>Reference<input id="posTenderReference" placeholder="Slip / bank reference"></label>
                        <button type="button" class="action" onclick="addPosTender()">Add Tender</button>
                    </div>
                </details>
                <div class="pos-payment-tender-summary"><span>Tendered <strong id="posTenderTotal"></strong></span><span>To tender <strong id="posBalance"></strong></span></div>
                <details class="studio-dialog-disclosure"><summary>Sales for this job</summary><div id="posHistory">${renderPosHistory(sales)}</div></details>
                <details class="studio-dialog-disclosure"><summary>Local hardware</summary><div id="posDeviceStatus" class="device-status">Checking optional device agent…</div></details>
                <p id="posPaymentError" role="alert"></p>
                <div class="dialog-actions"><button type="button" onclick="window.close()">Cancel</button><button id="completePosButton" class="primary" type="button" onclick="completePosSale()">Record Payment</button></div>
            </div>
        </section>`;
    const input=document.getElementById('posBalancePayment');
    const purpose=document.getElementById('posPaymentPurpose');
    purpose.onchange=()=>{
        if(purpose.value==='full'){input.value=balance;input.onchange();}
        else{input.focus();input.select();}
    };
    input.onchange=()=>{
        const amount=Number(input.value);
        if(!input.validity.valid||!Number.isFinite(amount)||amount<=0||amount>balance){
            showPosPaymentError('Enter a positive amount within the outstanding balance.');
            input.value=posDraftLines[0].unitPrice;
            return;
        }
        showPosPaymentError('');
        posDraftLines[0].unitPrice=amount;
        purpose.value=Math.abs(amount-balance)<.001?'full':'partial';
        const tenderAmount=document.getElementById('posTenderAmount');
        if(tenderAmount)tenderAmount.value='';
        renderPosDraft();
    };
    renderPosDraft();
    refreshDeviceStatus('posDeviceStatus');
}

function showPosPaymentError(message) {
    const status = document.getElementById('posPaymentError');
    if (status) status.textContent = message;
}

function addPosTender() {
    const kind = document.getElementById('posTenderKind').value;
    const amount = Number(document.getElementById('posTenderAmount').value);
    const reference = document.getElementById('posTenderReference').value.trim();
    if (!Number.isFinite(amount) || amount <= 0) {
        showPosPaymentError('Enter a positive tender amount.');
        return;
    }
    showPosPaymentError('');
    posDraftTenders.push({ kind, amount, reference: reference || null });
    document.getElementById('posTenderEntry').open = false;
    document.getElementById('posTenderAmount').value = '';
    document.getElementById('posTenderReference').value = '';
    renderPosDraft();
}

function removePosTender(index) {
    posDraftTenders.splice(index, 1);
    renderPosDraft();
}

function renderPosDraft() {
    if(window.persistPosWindowDraft)persistPosWindowDraft();
    const tenderList = document.getElementById('posTenderList');
    if (!tenderList) return;
    tenderList.innerHTML = posDraftTenders.length ? `
        <table class="pos-grid"><thead><tr><th>Method</th><th>Amount</th><th>Reference</th><th></th></tr></thead><tbody>
        ${posDraftTenders.map((tender, index) => `<tr><td>${esc(tender.kind)}</td><td>${money(tender.amount)}</td><td>${esc(tender.reference || '')}</td><td><button class="link-button" onclick="removePosTender(${index})">Remove</button></td></tr>`).join('')}
        </tbody></table>` : '<p class="muted">No tender entered yet.</p>';

    const saleTotal = posDraftLines.reduce((sum, line) => sum + Math.round(line.unitPrice*(1-(line.discountPercent||0)/100)*100)/100 * line.quantity, 0);
    const tenderTotal = posDraftTenders.reduce((sum, tender) => sum + tender.amount, 0);
    const balance = saleTotal - tenderTotal;
    const paymentAmount = document.getElementById('posBalancePayment');
    const outstanding = Number(paymentAmount.max);
    paymentAmount.value = saleTotal.toFixed(2);
    document.getElementById('posPaymentPurpose').value = Math.abs(outstanding-saleTotal)<.001 ? 'full' : 'partial';
    document.getElementById('posTotal').textContent = money(saleTotal);
    document.getElementById('posJobBalance').textContent = money(Math.max(0,outstanding-saleTotal));
    document.getElementById('posTenderTotal').textContent = money(tenderTotal);
    document.getElementById('posBalance').textContent = money(balance);
    const tenderAmount = document.getElementById('posTenderAmount');
    if (tenderAmount && !tenderAmount.value) tenderAmount.value = Math.max(0, balance).toFixed(2);
    const completeButton = document.getElementById('completePosButton');
    if (completeButton) completeButton.disabled = !posDraftLines.length || !posDraftTenders.length || Math.abs(balance) > 0.001;
}

async function completePosSale() {
    const saleTotal = posDraftLines.reduce((sum, line) => sum + Math.round(line.unitPrice*(1-(line.discountPercent||0)/100)*100)/100 * line.quantity, 0);
    const tenderTotal = posDraftTenders.reduce((sum, tender) => sum + tender.amount, 0);
    if (!posDraftLines.length) {
        showPosPaymentError('Enter a payment amount.');
        return;
    }
    if (!posDraftTenders.length || Math.abs(saleTotal - tenderTotal) > 0.001) {
        showPosPaymentError('Tender must equal the payment amount.');
        return;
    }

    const button = document.getElementById('completePosButton');
    if (button) {
        button.disabled = true;
        button.textContent = 'Completing...';
    }

    try {
        posCreatedSale = await json(`/api/jobs/${posJobId}/pos/sales`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lines: posDraftLines, clientRequestId: posClientRequestId,applyToJobBalance:true })
        });
        posCreatedSale = await json(`/api/pos/sales/${posCreatedSale.id}/complete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tenders: posDraftTenders })
        });

        sendSaleToDeviceAgent(posCreatedSale);
        if(window.posCompleted)posCompleted();
        await showPosReceipt(posCreatedSale.id, true);
        genericView.innerHTML='<h2>Payment recorded</h2>';
    } catch (error) {
        showPosPaymentError('Payment could not be recorded: ' + error.message);
        if (button) {
            button.disabled = false;
            button.textContent = 'Record Payment';
        }
    }
}

function renderPosHistory(sales) {
    if (!sales.length) return '<p class="muted">No POS sales recorded for this job.</p>';
    return sales.map(sale => {
        const refunded = (sale.refunds || []).reduce((sum, refund) => sum + refund.total, 0);
        return `
        <div class="pos-sale">
            <div>
                <b>${esc(sale.status)} · ${money(sale.total)}</b>
                <div class="meta">${new Date(sale.createdAtUtc).toLocaleString()} · ${esc(sale.id)}</div>
                ${refunded ? `<div class="meta">Refunded ${money(refunded)}</div>` : ''}
            </div>
            <div class="pos-actions">
                ${sale.status === 'Completed' ? `<button class="action" onclick="showPosReceipt('${sale.id}')">Receipt</button>` : ''}
                ${sale.status === 'Draft' ? `<button class="action danger" onclick="voidPosSale('${sale.id}')">Void</button>` : ''}
            </div>
        </div>`;
    }).join('');
}

async function showPosReceipt(saleId, justCompleted = false, currentDialog = null) {
    const receipt = await json(`/api/pos/sales/${saleId}/receipt`);
    if (currentDialog && !currentDialog.open) return;
    const priced=new Map((receipt.pricing?.lines||[]).map(line=>[line.lineId,line]));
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
            ${window.StudioCommercialUI.priceSummary(receipt.pricing,{paid:receipt.paid,balance:receipt.balance})}
            <div class="receipt-total">TOTAL ${money(receipt.total)}</div>
            <div class="receipt-tenders">${receipt.tenders.map(tender => `${esc(tender.kind)}: ${money(tender.amount)}${tender.reference ? ' · ' + esc(tender.reference) : ''}`).join('<br>')}</div>
            <div class="receipt-footer">Cashier: ${esc(receipt.cashierUserId)}<br>Thank you.</div>
        </div>
        <div class="dialog-actions"><button type="button" data-receipt-close>Close</button><button type="button" hidden class="action" data-receipt-email>Email Receipt</button><button type="button" class="primary" data-receipt-print>Print Receipt</button></div><p role="status" data-receipt-status></p>`;
    const previous = document.getElementById('posReceiptDialog');
    if (previous && previous !== currentDialog) previous.close();
    const title = 'Receipt ' + receipt.receiptNumber;
    const dialog = currentDialog || studioDialog(title, '', {size:'small'});
    dialog.id = 'posReceiptDialog';
    dialog.classList.remove('pos-new-sale');
    dialog.dataset.dialogSize = 'small';
    dialog.querySelector('h2').textContent = title;
    dialog.querySelector('.studio-dialog-body').innerHTML = markup;
    dialog.querySelector('[data-receipt-close]').onclick = () => dialog.close();
    dialog.querySelector('[data-receipt-print]').onclick = () => window.print();
    if(receipt.jobId)window.StudioCommercialUI.permissions().then(permissions=>{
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
        <p role="alert"></p><footer><button class="primary" type="submit" disabled>Request Refund</button></footer></form>`);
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
        }catch(error){if(version===revision){summary.textContent='';alert.textContent=error.message;}}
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
            alert.textContent=error.message;
            button.disabled=false;
        }
    };
    await update();
}

async function voidPosSale(saleId) {
    const decision = await studioDialogDecision('Void draft sale',
        '<label>Void reason<textarea name="reason" required rows="2" autofocus></textarea></label>', 'Void Sale', {danger:true});
    const reason = decision?.reason.trim();
    if (!reason) return;
    await json(`/api/pos/sales/${saleId}/void`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: reason.trim() })
    });
    if(window.posCompleted)posCompleted();
    await openPosBalancePayment(posJobId);
}

async function loadDeviceAgentBaseUrl() {
    if (posDeviceAgentBaseUrl) return posDeviceAgentBaseUrl;
    const config = await json('/api/pos/device-agent');
    posDeviceAgentBaseUrl = config.baseUrl;
    return posDeviceAgentBaseUrl;
}

async function refreshDeviceStatus(targetId) {
    const target = document.getElementById(targetId);
    try {
        const baseUrl = await loadDeviceAgentBaseUrl();
        const response = await fetch(baseUrl + '/api/devices/status');
        if (!response.ok) throw new Error('Unavailable');
        const status = await response.json();
        if (target) target.textContent = `Available — ${status.receiptPrinter} / ${status.cashDrawer}`;
    } catch {
        if (target) target.textContent = 'Not available. Browser receipt and all sale functions remain available.';
    }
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


