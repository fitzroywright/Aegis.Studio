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
        <header class="pos-page-title"><h1>Take Payment</h1><span>${esc(job.clientName)} · ${esc(job.title)}</span></header>
        <div class="pos-layout">
            <section class="pos-panel">
                <label>Payment purpose<select id="posPaymentPurpose"><option value="full">Full settlement</option><option value="partial">Partial payment</option></select></label>
                <label>Payment amount<input id="posBalancePayment" type="number" min="0.01" max="${balance}" step="0.01" value="${balance}"></label>
                <h2>Cart</h2>
                <div id="posCart"></div>
                <div class="pos-summary"><span>Total</span><span id="posTotal">${money(0)}</span></div>
            </section>
            <section class="pos-panel">
                <h2>Checkout</h2>
                <div class="pos-tender-entry">
                    <label>Method<select id="posTenderKind"><option>Cash</option><option>Card</option><option>BankTransfer</option><option>Other</option></select></label>
                    <label>Amount<input id="posTenderAmount" type="number" min="0.01" step="0.01"></label>
                    <label>Reference<input id="posTenderReference" placeholder="Slip / bank reference"></label>
                    <button class="action" onclick="addPosTender()">Add</button>
                </div>
                <div id="posTenderList"></div>
                <div class="pos-summary"><span>Tendered</span><span id="posTenderTotal">${money(0)}</span></div>
                <div class="pos-summary pos-balance"><span>Balance</span><span id="posBalance">${money(0)}</span></div>
                <button id="completePosButton" class="primary" style="width:100%" onclick="completePosSale()">Record Payment</button>
                <p class="pos-muted">Check the items, payment amount and reference before completing the sale.</p>
                <details class="pos-hardware-detail"><summary>Local hardware</summary><div id="posDeviceStatus" class="device-status">Checking optional device agent...</div></details>
            </section>
        <section class="pos-history">
            <h2>Sales for this job</h2>
            <div id="posHistory">${renderPosHistory(sales)}</div>
        </section></div>`;
    const input=document.getElementById('posBalancePayment');
    const purpose=document.getElementById('posPaymentPurpose');
    purpose.onchange=()=>{
        if(purpose.value==='full'){input.value=balance;input.onchange();}
        else{input.focus();input.select();}
    };
    input.onchange=()=>{
        const amount=Number(input.value);
        if(!input.validity.valid||!Number.isFinite(amount)||amount<=0||amount>balance){
            alert('Enter a positive amount within the outstanding balance.');
            input.value=posDraftLines[0].unitPrice;
            return;
        }
        posDraftLines[0].unitPrice=amount;
        purpose.value=Math.abs(amount-balance)<.001?'full':'partial';
        const tenderAmount=document.getElementById('posTenderAmount');
        if(tenderAmount)tenderAmount.value='';
        renderPosDraft();
    };
    renderPosDraft();
    refreshDeviceStatus('posDeviceStatus');
}

function addPosTender() {
    const kind = document.getElementById('posTenderKind').value;
    const amount = Number(document.getElementById('posTenderAmount').value);
    const reference = document.getElementById('posTenderReference').value.trim();
    if (!Number.isFinite(amount) || amount <= 0) {
        alert('Enter a positive tender amount.');
        return;
    }
    posDraftTenders.push({ kind, amount, reference: reference || null });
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
    const cart = document.getElementById('posCart');
    const tenderList = document.getElementById('posTenderList');
    if (!cart || !tenderList) return;

    cart.innerHTML = posDraftLines.length ? `
        <table class="pos-grid"><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Total</th></tr></thead><tbody>
        ${posDraftLines.map(line=>`<tr><td>${esc(line.description)}</td><td>${line.quantity}</td><td>${money(line.unitPrice)}</td><td>${money(line.unitPrice*line.quantity)}</td></tr>`).join('')}
        </tbody></table>` : '<p class="muted">Cart is empty.</p>';

    tenderList.innerHTML = posDraftTenders.length ? `
        <table class="pos-grid"><thead><tr><th>Method</th><th>Amount</th><th>Reference</th><th></th></tr></thead><tbody>
        ${posDraftTenders.map((tender, index) => `<tr><td>${esc(tender.kind)}</td><td>${money(tender.amount)}</td><td>${esc(tender.reference || '')}</td><td><button class="link-button" onclick="removePosTender(${index})">Remove</button></td></tr>`).join('')}
        </tbody></table>` : '<p class="muted">No tender entered yet.</p>';

    const saleTotal = posDraftLines.reduce((sum, line) => sum + Math.round(line.unitPrice*(1-(line.discountPercent||0)/100)*100)/100 * line.quantity, 0);
    const tenderTotal = posDraftTenders.reduce((sum, tender) => sum + tender.amount, 0);
    const balance = saleTotal - tenderTotal;
    document.getElementById('posTotal').textContent = money(saleTotal);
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
        alert('Add at least one sale line.');
        return;
    }
    if (!posDraftTenders.length || Math.abs(saleTotal - tenderTotal) > 0.001) {
        alert('Tender must equal the sale total.');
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
        alert('Sale could not be completed: ' + error.message);
        if (button) {
            button.disabled = false;
            button.textContent = 'Record Payment';
        }
    }
}

function renderPosHistory(sales) {
    if (!sales.length) return '<p class="muted">No P O S sales recorded for this job.</p>';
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
    const previous = document.getElementById('posReceiptDialog');
    if (currentDialog && previous !== currentDialog) previous?.remove();
    const dialog = currentDialog || previous || document.createElement('dialog');
    if (!dialog.isConnected) document.body.appendChild(dialog);
    dialog.id = 'posReceiptDialog';
    const markup = `
        <div class="receipt-sheet">
            <div class="receipt-header"><h2>BRYAN'S STUDIO</h2><div>${esc(receipt.receiptNumber)}</div><div>${new Date(receipt.createdAtUtc).toLocaleString()}</div></div>
            <div class="receipt-meta">Client: ${esc(receipt.clientName)}${receipt.jobId?`<br>Job: ${esc(receipt.jobTitle)}`:''}</div>
            <table class="receipt-lines"><tbody>${receipt.lines.map(line => `<tr><td>${line.quantity} × ${esc(line.description)}</td><td>${money(line.total)}</td></tr>`).join('')}</tbody></table>
            <div class="receipt-total">TOTAL ${money(receipt.total)}</div>
            <div class="receipt-tenders">${receipt.tenders.map(tender => `${esc(tender.kind)}: ${money(tender.amount)}${tender.reference ? ' · ' + esc(tender.reference) : ''}`).join('<br>')}</div>
            <div class="receipt-footer">Cashier: ${esc(receipt.cashierUserId)}<br>Thank you.</div>
        </div>
        <div class="dialog-actions"><button onclick="document.getElementById('posReceiptDialog').close()">Close</button><button class="primary" onclick="window.print()">Print</button></div>`;
    const host = currentDialog?.querySelector('.studio-dialog-body') || dialog;
    host.innerHTML = markup;
    if (!dialog.open) dialog.showModal();
    if (justCompleted) dialog.dataset.justCompleted = 'true';
}

const posRefundAttempts=new Map();
async function refundPosSale(saleId) {
    if(posRefundAttempts.has(saleId)){await json(`/api/pos/sales/${saleId}/refunds`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(posRefundAttempts.get(saleId))});posRefundAttempts.delete(saleId);if(window.posCompleted)posCompleted();
        genericView.innerHTML='<h2>Refund request submitted</h2>';return;}
    const sale = await json('/api/pos/sales/' + saleId);
    const reason = prompt('Refund reason:');
    if (!reason || !reason.trim()) return;

    const refundedByLine = new Map();
    for (const refund of sale.refunds || []) {
        for (const line of refund.lines || []) {
            refundedByLine.set(line.saleLineId, (refundedByLine.get(line.saleLineId) || 0) + line.quantity);
        }
    }
    const lines = sale.lines.map(line => ({
        saleLineId: line.id,
        unitPrice: line.unitPrice,
        quantity: Math.max(0, line.quantity - (refundedByLine.get(line.id) || 0))
    })).filter(line => line.quantity > 0);
    const amount = lines.reduce((sum, line) => sum + Math.round(line.unitPrice*(1-(line.discountPercent||0)/100)*100)/100 * line.quantity, 0);
    if (!lines.length || amount <= 0) {
        alert('This sale is already fully refunded.');
        return;
    }

    const remaining = new Map();
    for (const tender of sale.tenders) remaining.set(tender.kind, (remaining.get(tender.kind) || 0) + Math.round(tender.amount * 100));
    for (const refund of sale.refunds || []) {
        for (const tender of refund.tenders) remaining.set(tender.kind, remaining.get(tender.kind) - Math.round(tender.amount * 100));
    }
    const tenders = [...remaining].filter(([,minor]) => minor > 0).map(([kind,minor]) => ({
        kind, amount:minor / 100, reference:'Refund of ' + sale.id
    }));
    if (!confirm(`Request a refund of ${money(amount)}?`)) return;
    const request = {operationId:crypto.randomUUID(),lines,tenders,reason:reason.trim()};
    posRefundAttempts.set(saleId,request);
    await json(`/api/pos/sales/${saleId}/refunds`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request)});posRefundAttempts.delete(saleId);
    if(window.posCompleted)posCompleted();
    genericView.innerHTML='<h2>Refund request submitted</h2>';
}

async function voidPosSale(saleId) {
    const reason = prompt('Void reason:');
    if (!reason || !reason.trim()) return;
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


