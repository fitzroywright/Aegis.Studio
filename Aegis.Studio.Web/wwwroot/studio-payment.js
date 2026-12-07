window.StudioPayment = (() => {
    const minor = amount => Math.round(Number(amount || 0) * 100);
    const format = (amount, currency='JMD') =>
        new Intl.NumberFormat('en-JM', {style:'currency', currency}).format(amount);
    const labels = {Cash:'Cash', Card:'Card · External terminal', BankTransfer:'Bank transfer', Cheque:'Cheque', Other:'Other'};
    const references = {Card:'Terminal transaction reference', BankTransfer:'Bank transaction reference', Cheque:'Cheque reference', Other:'Payment reference'};

    function entry(host, changed = () => {}, {remainingLabel='Balance Due'} = {}) {
        host.classList.add('studio-payment-entry');
        host.innerHTML = `<div data-method-rows></div>
            <div class="studio-payment-split"><label><input type="checkbox" data-split> Split payment</label>
            <button class="action" type="button" data-add-method hidden>Add Payment Method</button></div>
            <dl class="studio-payment-summary" aria-live="polite">
                <div><dt data-payment-total-label>Total payment</dt><dd data-payment-total></dd></div>
                <div data-unallocated hidden><dt>Remaining to allocate</dt><dd></dd></div>
                <div><dt data-payment-remaining-label></dt><dd data-payment-remaining></dd></div>
            </dl><small class="studio-payment-validation" data-allocation-error role="status" hidden></small>`;
        host.querySelector('[data-payment-remaining-label]').textContent=remainingLabel;
        const rows=host.querySelector('[data-method-rows]');
        const split=host.querySelector('[data-split]');
        const add=host.querySelector('[data-add-method]');
        const unallocated=host.querySelector('[data-unallocated]');
        const allocationError=host.querySelector('[data-allocation-error]');
        let context=null, balance=null, target=0, exact=false, currency='JMD', splitAmount=null, singleAmount=null;

        function row(amount, removable) {
            const element=document.createElement('div');
            element.className='studio-payment-row';
            element.innerHTML=`<label><span>Payment method</span><select data-kind required></select></label>
                <label><span>Payment amount</span><input data-amount type="number" inputmode="decimal" min=".01" max="999999999" step=".01" required></label>
                <label data-reference hidden><span></span><input maxlength="200"></label>
                <label data-cash hidden><span>Amount Tendered</span><span class="studio-tender-control"><input type="number" inputmode="decimal" min=".01" max="999999999" step=".01"><button type="button" class="action" data-exact-cash>Exact Cash</button></span></label>
                <div class="studio-payment-change" data-change hidden><span>Change due</span><output></output></div>
                ${removable?'<button type="button" class="action" data-remove-method>Remove payment method</button>':''}`;
            element.exactTender=true;
            element.operationId=crypto.randomUUID();
            element.querySelector('[data-amount]').value=amount>0?(amount/100).toFixed(2):'';
            rows.append(element);
            methods(element);
            return element;
        }
        function methods(element) {
            const select=element.querySelector('[data-kind]');
            const previous=select.value;
            const available=context?.methods||[];
            select.replaceChildren(...available.map(kind=>new Option(labels[kind]||kind,kind)));
            if(available.includes(previous))select.value=previous;
            else if(available.includes('Cash')&&!element.querySelector('[data-remove-method]'))select.value='Cash';
            updateMethod(element);
            if(element.hidden||host.hidden)element.querySelectorAll('input,select').forEach(field=>field.disabled=true);
        }
        function updateMethod(element) {
            const kind=element.querySelector('[data-kind]').value;
            const reference=element.querySelector('[data-reference]');
            const cash=element.querySelector('[data-cash]');
            reference.hidden=!references[kind];
            reference.querySelector('span').textContent=references[kind]||'';
            reference.querySelector('input').required=!!references[kind];
            reference.querySelector('input').disabled=reference.hidden;
            cash.hidden=kind!=='Cash';
            const tender=cash.querySelector('input');
            tender.disabled=cash.hidden;
            tender.required=!cash.hidden;
        }
        const activeRows=()=>[...rows.children].filter(element=>!element.hidden);
        function total() {
            return activeRows().reduce((sum,element)=>sum+minor(element.querySelector('[data-amount]').value),0);
        }
        function update() {
            const sum=total();
            for(const element of activeRows()){
                const amount=element.querySelector('[data-amount]');
                const cash=element.querySelector('[data-cash] input');
                const ref=element.querySelector('[data-reference] input');
                if(!cash.disabled&&element.exactTender)cash.value=amount.value;
                cash.setCustomValidity(!cash.disabled&&cash.value!==''&&minor(cash.value)<minor(amount.value)?'The amount tendered is less than the payment amount.':'');
                ref.setCustomValidity(!ref.disabled&&ref.value&&!ref.value.trim()?'Enter a payment reference.':'');
                const change=element.querySelector('[data-change]');
                change.hidden=cash.disabled||cash.value==='';
                change.querySelector('output').textContent=format(Math.max(0,minor(cash.value)-minor(amount.value))/100,currency);
            }
            const first=rows.firstElementChild.querySelector('[data-amount]');
            const error=balance!==null&&sum>balance?'Total payment exceeds the outstanding balance.':
                exact&&sum!==target?'Allocate the full sale total.':'';
            first.setCustomValidity(error);
            allocationError.textContent=error;
            allocationError.hidden=!error;
            host.querySelector('[data-payment-total]').textContent=format(sum/100,currency);
            host.querySelector('[data-payment-remaining]').textContent=balance===null?'Unavailable':format(Math.max(0,balance-sum)/100,currency);
            unallocated.hidden=!split.checked||balance===null;
            unallocated.querySelector('dd').textContent=format(Math.max(0,target-sum)/100,currency);
            add.hidden=!split.checked;
            add.disabled=rows.children.length>=20;
            changed();
        }
        function setTotal(amount,{suggested=amount, fixed=false, currency:code='JMD', reset=false}={}) {
            const first=rows.firstElementChild.querySelector('[data-amount]');
            const wasDefault=!split.checked&&(first.value===''||minor(first.value)===target);
            balance=amount===null?null:minor(amount);
            target=minor(suggested);
            exact=fixed;
            currency=code;
            host.hidden=exact&&target===0;
            for(const element of rows.children){
                const disabled=host.hidden||element.hidden;
                element.querySelectorAll('input,select').forEach(field=>field.disabled=disabled);
                if(!disabled)updateMethod(element);
            }
            if(reset||wasDefault)first.value=target>0?(target/100).toFixed(2):'';
            if(exact&&!split.checked)first.value=target>0?(target/100).toFixed(2):'';
            first.readOnly=exact&&!split.checked;
            update();
        }
        function setContext(value) {
            context=value;
            for(const element of rows.children)methods(element);
            update();
        }
        function ready(){
            return context?.canPost && (exact&&target===0 ||
                !!context.methods.length && activeRows().every(element=>[...element.querySelectorAll('input,select')].every(input=>input.disabled||input.validity.valid)));
        }
        function payments(){
            if(exact&&target===0)return [];
            return activeRows().map(element=>{
                const kind=element.querySelector('[data-kind]').value;
                const cash=element.querySelector('[data-cash] input').value;
                return {kind,amount:Number(element.querySelector('[data-amount]').value),
                    reference:element.querySelector('[data-reference] input').value.trim()||null,
                    cashReceived:kind==='Cash'&&cash!==''?Number(cash):null};
            }).map((payment,index)=>({...payment,reference:payment.kind==='Cash'?null:payment.reference,
                operationId:activeRows()[index].operationId}));
        }
        row(0,false);
        split.onchange=()=>{
            for(const element of [...rows.children].slice(1)){
                element.hidden=!split.checked;
                element.querySelectorAll('input,select').forEach(field=>field.disabled=element.hidden);
                if(!element.hidden)updateMethod(element);
            }
            const first=rows.firstElementChild.querySelector('[data-amount]');
            first.readOnly=exact&&!split.checked;
            if(split.checked){
                singleAmount=first.value;
                if(splitAmount!==null)first.value=splitAmount;
            }else{
                splitAmount=first.value;
                if(exact)first.value=(target/100).toFixed(2);
                else if(singleAmount!==null)first.value=singleAmount;
            }
            if(split.checked&&rows.children.length===1)row(Math.max(0,target-total()),true);
            update();
        };
        add.onclick=()=>{row(Math.max(0,target-total()),true).querySelector('select').focus();update();};
        rows.onclick=event=>{
            const shortcut=event.target.closest('[data-exact-cash]');
            if(shortcut){
                shortcut.closest('.studio-payment-row').exactTender=true;
                update();
                return;
            }
            const remove=event.target.closest('[data-remove-method]');
            if(!remove)return;
            remove.closest('.studio-payment-row').remove();
            (add.disabled?split:add).focus();
            update();
        };
        rows.oninput=event=>{
            if(event.target.matches('[data-cash] input')){
                const row=event.target.closest('.studio-payment-row');
                row.exactTender=false;
            }
            update();
        };
        rows.onchange=event=>{
            if(event.target.matches('[data-kind]'))updateMethod(event.target.closest('.studio-payment-row'));
            update();
        };
        return {setTotal,setContext,ready,payments,total:()=>total()/100};
    }

    function registerLabel(context){
        if(!context)return 'Checking register…';
        if(!context.managementEnabled)return '';
        return context.session ? `${context.session.terminalId} · ${context.session.cashierUserId} · Open` :
            'Open a register assigned to you before receiving payments.';
    }

    return {entry,format,labels,registerLabel};
})();
