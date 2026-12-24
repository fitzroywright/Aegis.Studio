(() => {
    const route='/api/frontdesk/quotations';
    const ui=window.StudioCommercialUI;
    const pageSize=50;
    const statusTones=new Map([
        ['Draft','neutral'],
        ['Issued','progress'],
        ['AwaitingAcceptance','pending'],
        ['Accepted','confirmed'],
        ['Declined','cancelled'],
        ['Expired','cancelled'],
        ['Superseded','neutral'],
        ['Cancelled','cancelled'],
        ['ConvertedToBooking','confirmed']
    ]);
    const label=status=>status.replace(/([a-z])([A-Z])/g,'$1 $2');
    const statusPill=status=>frontDeskStatusPill(label(status),statusTones.get(status)??'neutral');
    const date=value=>value?new Date(value).toLocaleDateString(undefined,{timeZone:'America/Jamaica'}):'—';
    const time=value=>value?new Date(value).toLocaleString(undefined,{timeZone:'America/Jamaica'}):'';
    const format=(amount,currency)=>new Intl.NumberFormat(undefined,{style:'currency',currency}).format(amount);
    let screen, refreshTimer;
    async function render({clientId='',quoteId=''}={}){
        clearInterval(refreshTimer);
        const token=screen={selected:'',filter:'',sort:'expires',direction:1,page:1,outsidePage:false};
        const allowed=await ui.permissions();
        if(screen!==token)return;
        genericView.innerHTML=`<section class="fd-reception fd-unified-work studio-quotation-screen" data-quotation-grid aria-label="Quotations">
            <div class="fd-service-desk">
                <section class="fd-appointment-list">
                    <header class="fd-grid-toolbar"><div class="fd-new-actions">
                        ${ui.xButton('Back to Front Desk','quote-back')}${allowed.includes('studio.quotations.create')?'<button class="action primary" type="button" data-quote-create>＋ New Quote</button>':''}
                    </div></header>
                    <div class="fd-appointment-scroll" data-list></div>
                    <footer class="fd-pagination" aria-label="Quotation pages">
                        <span data-count role="status">Loading quotations…</span>
                        <button type="button" data-quote-prev disabled>Previous</button>
                        <span data-page></span>
                        <button type="button" data-quote-next disabled>Next</button>
                    </footer>
                </section>
                <aside class="fd-selected-request" data-detail aria-label="Quotation details"></aside>
            </div><p class="fd-warning" role="alert" data-error hidden></p></section>`;
        const host=genericView.querySelector('[data-quotation-grid]');
        const current=()=>screen===token&&host.isConnected&&document.body.dataset.studioView==='frontdesk';
        const detail=host.querySelector('[data-detail]');
        const list=host.querySelector('[data-list]');
        const error=host.querySelector('[data-error]');
        const back=()=>{clearInterval(refreshTimer);screen=null;return showFrontDesk();};
        host.querySelector('[data-quote-back]').onclick=()=>void back();
        const count=host.querySelector('[data-count]');
        const page=host.querySelector('[data-page]');
        const previous=host.querySelector('[data-quote-prev]');
        const next=host.querySelector('[data-quote-next]');
        const reportError=e=>{error.textContent=e.message;error.hidden=false;};
        host.querySelector('[data-quote-create]')?.addEventListener('click',()=>editor({
            clientId,done:saved=>load(saved.id)
        }).catch(reportError));

        const columns=[
            ['reference','Quotation','text',q=>q.reference],['customer','Customer','text',q=>q.customer.name],
            ['description','Description','text',q=>q.content.title],
            ['issued','Issued','date',q=>q.issuedAt||''],['expires','Expires','date',q=>q.content.expiresAt],
            ['total','Total','currency',q=>q.pricing.total],['status','Status','status',q=>q.status]
        ];
        let quotes=[], loadRevision=0, pendingLoads=0, detailRevision=0, detailId='', rowMarkup;
        const filters={};
        const statusFilter=`<label class="sj-column-filter"><select data-status aria-label="Filter by quotation status">
            <option value="">All statuses</option>
            ${[...statusTones.keys()].filter(s=>s!=='Superseded').map(s=>`<option value="${s}">${label(s)}</option>`).join('')}
            <option value="ExpiringSoon">Expiring Soon</option></select></label>`;
        list.innerHTML=`<table class="fd-next-table fd-compact-table" aria-label="Quotations">
            <colgroup>${columns.map(([key])=>`<col data-column="${key}">`).join('')}</colgroup>
            <thead><tr>${columns.map(([key,name,type])=>`<th scope="col">
                <div class="${type==='status'?'quotation-status-heading':'sj-job-header'}">
                    ${type==='status'?statusFilter:''}
                    <button class="fd-sort-header" type="button" data-sort="${key}" aria-label="Sort by ${name}">${type==='status'?'':name+' '}<span aria-hidden="true">↕</span></button>
                    ${type==='text'?`<input type="search" data-sj-search data-filter="${key}" aria-label="Filter ${name}" placeholder="Search…" autocomplete="off">`:''}
                </div>
            </th>`).join('')}</tr></thead><tbody></tbody></table>`;
        const body=list.querySelector('tbody');
        const sortButtons=[...list.querySelectorAll('[data-sort]')];

        function changePage(pageNumber){
            token.page=pageNumber;
            token.outsidePage=false;
            list.scrollTop=0;
            void paintRows();
        }
        previous.onclick=()=>changePage(token.page-1);
        next.onclick=()=>changePage(token.page+1);
        list.querySelector('[data-status]').onchange=event=>{token.filter=event.target.value;changePage(1);};
        list.querySelectorAll('[data-filter]').forEach(input=>input.oninput=()=>{
            filters[input.dataset.filter]=input.value.toLowerCase().trim();
            changePage(1);
        });
        sortButtons.forEach(button=>button.onclick=()=>{
            const sort=button.dataset.sort;
            token.direction=sort===token.sort?-token.direction:1;
            token.sort=sort;
            changePage(1);
        });
        function selectRow(id){
            token.selected=id;
            token.outsidePage=false;
            markSelection();
            void showDetail(id);
        }
        body.onclick=event=>{
            const row=event.target.closest('[data-quote]');
            if(row)selectRow(row.dataset.quote);
        };
        body.onkeydown=event=>{
            const row=event.target.closest('[data-quote]');
            if(row&&(event.key==='Enter'||event.key===' ')){
                event.preventDefault();
                selectRow(row.dataset.quote);
            }
        };
        function markSelection(){
            for(const row of body.querySelectorAll('[data-quote]')){
                row.setAttribute('aria-selected',String(row.dataset.quote===token.selected));
            }
        }
        async function paintRows(revealId){
            const now=Date.now();
            const filtered=quotes.filter(q=>{
                const expiresIn=Date.parse(q.content.expiresAt)-now;
                const statusMatch=!token.filter||(token.filter==='ExpiringSoon'?
                    ['Issued','AwaitingAcceptance'].includes(q.status)&&expiresIn>0&&expiresIn<=7*86400000:
                    token.filter===q.status);
                return statusMatch&&columns.every(([key,,,read])=>
                    !filters[key]||String(read(q)??'').toLowerCase().includes(filters[key]));
            });
            const [, ,kind,value]=columns.find(([key])=>key===token.sort);
            filtered.sort((a,b)=>{
                const left=value(a), right=value(b);
                const order=kind==='currency'?left-right:kind==='date'?
                    (Date.parse(left)||0)-(Date.parse(right)||0):
                    String(left??'').localeCompare(String(right??''),undefined,{sensitivity:'base',numeric:true});
                return token.direction*order;
            });
            for(const button of sortButtons){
                const active=button.dataset.sort===token.sort;
                const direction=token.direction===1?'ascending':'descending';
                button.closest('th').setAttribute('aria-sort',active?direction:'none');
                button.querySelector('span').textContent=active?(token.direction===1?'↑':'↓'):'↕';
            }

            const pages=Math.max(1,Math.ceil(filtered.length/pageSize));
            let selection=token.selected;
            if(revealId){
                const index=filtered.findIndex(q=>q.id===revealId);
                token.outsidePage=index<0;
                if(index>=0)token.page=Math.floor(index/pageSize)+1;
                selection=revealId;
            }
            token.page=Math.min(Math.max(1,token.page),pages);
            const start=(token.page-1)*pageSize, end=Math.min(start+pageSize,filtered.length);
            const visible=filtered.slice(start,end);
            if(!token.outsidePage&&!visible.some(q=>q.id===selection))selection=visible[0]?.id||'';
            const selectionChanged=selection!==token.selected;
            token.selected=selection;

            const markup=visible.map(q=>`<tr class="fd-appointment-row" data-quote="${esc(q.id)}" tabindex="0">${columns.map(([, ,type,read])=>{
                const cell=read(q);
                const rendered=type==='status'?statusPill(cell):
                    esc(type==='date'?date(cell):type==='currency'?format(cell,q.pricing.currency):cell);
                return `<td>${rendered}</td>`;
            }).join('')}</tr>`).join('')||`<tr><td colspan="${columns.length}">No matching quotations.</td></tr>`;
            if(markup!==rowMarkup){
                const focusedId=body.contains(document.activeElement)?document.activeElement.dataset.quote:'';
                body.innerHTML=rowMarkup=markup;
                if(focusedId)[...body.querySelectorAll('[data-quote]')].find(row=>row.dataset.quote===focusedId)?.focus({preventScroll:true});
            }
            markSelection();
            const range=`${filtered.length?`${start+1}–${end}`:'0'} of ${filtered.length} quotations`;
            if(count.textContent!==range)count.textContent=range;
            page.textContent=`Page ${token.page} of ${pages}`;
            previous.disabled=token.page<=1;
            next.disabled=token.page>=pages;
            if(selectionChanged||revealId||!selection)await showDetail(selection);
        }
        async function load(revealId){
            const revision=++loadRevision;
            pendingLoads++;
            try{
                const rows=await json(route+(clientId?'?clientId='+encodeURIComponent(clientId):''));
                if(!current()||revision!==loadRevision)return;
                error.hidden=true;
                const selection=token.selected;
                const before=quotes.find(q=>q.id===selection);
                quotes=rows;
                const after=quotes.find(q=>q.id===selection);
                const detailChanged=after&&(after.editVersion!==before?.editVersion||after.status!==before?.status);
                await paintRows(revealId);
                if(current()&&revision===loadRevision&&!revealId&&detailChanged&&token.selected===selection&&detailId===selection){
                    await showDetail(selection);
                }
            }catch(e){
                if(current()&&revision===loadRevision)reportError(e);
            }finally{pendingLoads--;}
        }
        async function showDetail(id){
            const revision=++detailRevision;
            detailId=id;
            if(!id){detail.textContent='No matching quotations.';return;}
            detail.innerHTML='<p role="status">Loading quotation…</p>';
            try{
                const record=await json(`${route}/${id}`);
                if(!current()||revision!==detailRevision)return;
                const {quote:q,revisions,communications}=record;
                const c=q.content;
                const can=k=>allowed.includes('studio.quotations.'+k);
                const status=q.status;
                const actions=[];
                const add=(key,text,condition)=>{if(q.current&&condition)actions.push([key,text]);};
                add('edit','Edit Draft',status==='Draft'&&can('edit'));
                add('approve','Approve discount',status==='Draft'&&q.requiredAuthority!=='Cashier'&&!q.approvedBy&&allowed.includes('studio.discounts.approve'));
                add('issue','Issue',['Draft'].includes(status)&&can('send'));
                add('send','Send Quotation',['Draft','Issued'].includes(status)&&can('send'));
                add('resend','Resend Quotation',status==='AwaitingAcceptance'&&can('send'));
                add('whatsapp','Send PDF via WhatsApp',record.canWhatsApp&&['Issued','AwaitingAcceptance'].includes(status)&&can('send'));
                const whatsappRequestId=record.canWhatsApp?crypto.randomUUID():null;
                add('revise','Revise Quotation',!['Draft','ConvertedToBooking','Cancelled'].includes(status)&&can('revise'));
                add('accept','Record Acceptance',['Issued','AwaitingAcceptance'].includes(status)&&can('accept'));
                add('decline','Record Decline',['Issued','AwaitingAcceptance'].includes(status)&&can('accept'));
                add('convert','Convert to Booking',status==='Accepted'&&can('convert'));
                add('cancel','Cancel Quotation',['Draft','Issued','AwaitingAcceptance','Accepted'].includes(status)&&can('cancel'));
                const primaryAction=({
                    Draft:q.requiredAuthority!=='Cashier'&&!q.approvedBy?'approve':'issue',
                    Issued:'send',AwaitingAcceptance:'resend',Accepted:'convert',Expired:'revise',Declined:'revise'
                })[status];
                const currency=q.pricing.currency;
                const fact=(name,value)=>value?`<div><dt>${name}</dt><dd>${esc(value)}</dd></div>`:'';
                const appointment=[time(c.startsAt)||c.appointmentDate,c.location].filter(Boolean).join(' · ');
                const lines=c.lines.map((line,i)=>{
                    const price=q.pricing.lines[i];
                    return `<tr><th scope="row">${esc(line.description)}<small>${format(price.unitPrice,currency)} each${price.discount?` · ${format(price.discount,currency)} discount`:''}</small></th>
                        <td>${price.quantity}</td><td>${format(price.total,currency)}</td></tr>`;
                });
                detail.innerHTML=`<section class="quotation-detail">
                    <header class="quotation-detail-heading">
                        <div><p class="quotation-reference">${esc(q.reference)} · Revision ${esc(q.revision)}</p><h2>${esc(c.title)}</h2></div>
                        ${statusPill(status)}
                    </header>
                    <dl class="quotation-facts">
                        <div><dt>Customer</dt><dd>${esc(q.customer.name)}
                            ${[q.customer.email,q.customer.phone].filter(Boolean).map(value=>`<small>${esc(value)}</small>`).join('')}</dd></div>
                        ${fact('Valid through',date(c.expiresAt))}
                        ${fact('Proposed appointment',appointment)}
                        ${fact('Assigned to',c.assignedEmployee||q.createdBy)}
                    </dl>
                    <dl class="quotation-totals">
                        <div><dt>Quotation total</dt><dd>${format(q.pricing.total,currency)}</dd></div>
                        <div><dt>Required deposit</dt><dd>${format(c.deposit,currency)}</dd></div>
                    </dl>
                    <section class="quotation-workflow" aria-label="Next required action">
                        <h3>Next required action</h3>
                        <p>${esc(q.nextAction)}</p>
                        <div class="quotation-actions">
                            ${actions.map(([key,text])=>`<button class="action${key===primaryAction?' primary':''}" type="button" data-quote-action="${key}">${text}</button>`).join('')}
                            <button class="action" type="button" data-quote-preview>Preview PDF</button>
                        </div>
                        <p role="alert"></p>
                    </section>
                    <section class="quotation-items" aria-label="Quotation items">
                        <h3>Items</h3>
                        ${lines.length?`<table><thead><tr><th scope="col">Item</th><th scope="col">Qty</th><th scope="col">Total</th></tr></thead><tbody>${lines.join('')}</tbody></table>`:'<p>No items on this quotation.</p>'}
                        <details><summary>Pricing breakdown</summary>${ui.priceSummary(q.pricing,null,{hideTotal:true,asTable:true})}</details>
                    </section>
                    ${c.customerNotes?`<details><summary>Customer notes</summary><p>${esc(c.customerNotes)}</p></details>`:''}
                    ${c.terms?`<details><summary>Terms and conditions</summary><p>${esc(c.terms)}</p></details>`:''}
                    ${c.internalNotes?`<details><summary>Internal notes</summary><p>${esc(c.internalNotes)}</p></details>`:''}
                    <details><summary>Revision history</summary>${revisions.map(r=>`<p><button type="button" class="action" data-revision="${esc(r.id)}">Revision ${esc(r.revision)} · ${esc(label(r.status))}</button></p>`).join('')}</details>
                    <details><summary>Communication history</summary>${communications.length?communications.map(message=>`<p>${esc(time(message.at))} · ${esc(message.status)}${message.error?' · '+esc(message.error):''}</p>`).join(''):'<p>No quotation notifications.</p>'}
                    ${q.decisionAt?`<p>${esc(time(q.decisionAt))} · ${esc(q.decisionMethod)} · ${esc(q.decisionContext)}</p>`:''}</details>
                </section>`;
                detail.querySelector('[data-quote-preview]').onclick=()=>void previewPdf(q);
                detail.querySelectorAll('[data-revision]').forEach(button=>button.onclick=()=>void showDetail(button.dataset.revision));
                detail.querySelectorAll('[data-quote-action]').forEach(button=>button.onclick=async()=>{
                    button.disabled=true;
                    try{
                        const key=button.dataset.quoteAction;
                        if(key==='edit'||key==='revise')await editor({
                            quote:q,revise:key==='revise',done:saved=>load(saved.id)
                        });
                        else if(key==='whatsapp'){
                            await json(`${route}/${q.id}/whatsapp`,{method:'POST',headers:{'Content-Type':'application/json'},
                                body:JSON.stringify({requestId:whatsappRequestId,editVersion:q.editVersion})});
                            detail.querySelector('[role=alert]').textContent='Quotation queued via WhatsApp. Check Unified Inbox for delivery status.';
                        }else{
                            const changed=await act(q,key);
                            if(changed)await load(changed.id);
                        }
                    }catch(e){
                        if(current()&&revision===detailRevision)detail.querySelector('[role=alert]').textContent=e.message;
                    }finally{button.disabled=false;}
                });
            }catch(e){if(current()&&revision===detailRevision)detail.textContent=e.message;}
        }
        await load(quoteId);
        if(!current())return;
        refreshTimer=setInterval(()=>{
            if(!current())clearInterval(refreshTimer);
            else if(!pendingLoads)void load();
        },15000);
    }

    async function previewPdf(quote){
        const dialog=studioDialog(`Quotation ${quote.reference} · Revision ${quote.revision}`,
            `<p data-pdf-status role="status">Loading quotation PDF…</p>
             <p data-pdf-error role="alert" hidden></p>
             <iframe class="studio-quotation-pdf" title="Quotation PDF" hidden></iframe>
             <div class="dialog-actions"><a class="action" data-pdf-download hidden>Download PDF</a></div>`, {size:'wide'});
        const controller=new AbortController();
        const status=dialog.querySelector('[data-pdf-status]');
        let objectUrl;
        dialog.addEventListener('close',()=>{
            controller.abort();
            if(objectUrl)URL.revokeObjectURL(objectUrl);
        },{once:true});

        try{
            const response=await fetch(`${route}/${encodeURIComponent(quote.id)}/pdf`,{signal:controller.signal});
            if(!response.ok)throw await studioResponseError(response);
            const pdf=await response.blob();
            if(!pdf.size||pdf.type!=='application/pdf')
                throw new Error('Studio returned an unreadable quotation PDF.');
            if(controller.signal.aborted||!dialog.open)return;

            objectUrl=URL.createObjectURL(pdf);
            const frame=dialog.querySelector('iframe');
            const download=dialog.querySelector('[data-pdf-download]');
            frame.src=objectUrl;
            frame.hidden=false;
            download.href=objectUrl;
            download.download=`${quote.reference}-R${quote.revision}.pdf`;
            download.hidden=false;
        }catch(error){
            if(controller.signal.aborted||!dialog.open)return;
            const output=dialog.querySelector('[data-pdf-error]');
            studioReportError(output,error);
            output.hidden=false;
        }finally{
            status.hidden=true;
        }
    }

    async function act(q,key){
        let fields='';
        if(['accept','decline'].includes(key))fields=ui.input('Customer decision reference','context','','text','required maxlength="500" autofocus');
        if(key==='convert')fields=ui.input('Appointment date','date',q.content.appointmentDate??'','date','required')+
            ui.input('Revised start time, if needed','startsAt','','datetime-local')+ui.input('Revised end time, if needed','endsAt','','datetime-local');
        if(!fields)fields=`<p>${esc(q.reference)} · ${esc(q.content.title)}</p>`;
        const answer=await studioDialogDecision(label(key),fields,label(key));
        if(!answer)return null;
        const utc=v=>v?new Date(v+'-05:00').toISOString():null;
        return ui.write(`${route}/${q.id}/${key==='approve'?'approve':'actions/'+key}`,{
            editVersion:q.editVersion,context:answer.context||null,date:answer.date||null,
            startsAt:utc(answer.startsAt),endsAt:utc(answer.endsAt)
        });
    }

    async function editor({quote=null,clientId='',revise=false,done}={}){
        const [allowed,items,templates,resources,employees]=await Promise.all([ui.permissions(),json('/api/pos/catalog'),json(route+'/templates'),
            json('/api/schedule/resources').catch(()=>[]),json('/api/studio-employees').catch(()=>[])]);
        const custom=allowed.includes('studio.pricing.override');
        const canDiscount=allowed.includes('studio.discounts.apply');
        const me=await json('/api/auth/me');
        const createClient=(me.user||me).isAdministrator===true||Boolean((await json('/api/crm/capabilities').catch(()=>({}))).permissions?.includes('studio.crm.create'));
        const rules=canDiscount?await json('/api/finance/discount-options'):[];
        const c=quote?.content??{};
        const customers=[...frontDeskClients];
        if(c.clientId&&!customers.some(x=>x.id===c.clientId))customers.push({id:c.clientId,displayName:quote.customer.name});
        const local=value=>{
            if(!value)return '';
            return new Date(Date.parse(value)-5*3600000).toISOString().slice(0,16);
        };
        const content=`<fieldset class="quotation-editor-section"><legend>Customer and quote details</legend>
            ${ui.select('Workspace','workspace',ui.choices(frontDeskWorkspaces,'name'),c.workspaceId,'required')}
            ${ui.select('Customer','client',[['','Choose a customer'],...ui.choices(customers,'displayName'),...(createClient?[['new','＋ New customer']]:[])],c.clientId||clientId,'required')}
            <fieldset class="quotation-new-customer" data-new-customer hidden><legend>New customer</legend>
                ${ui.input('Name','customerName')}${ui.input('Email','customerEmail','','email')}${ui.input('Telephone','customerPhone','','tel')}
            </fieldset>
            <div class="quotation-editor-full">${ui.input('Quotation title','title',c.title,'text','required maxlength="160"')}</div>
            ${ui.select('Quotation template','template',templates.map(t=>[t.id,t.name]),c.templateId)}
            ${ui.input('Expiry date and time','expires',local(c.expiresAt),'datetime-local','required')}
            ${ui.input('Required deposit','deposit',c.deposit??0,'number','required min="0" step=".01"')}
            ${ui.input('Currency','currency',c.currency||'JMD','text','required minlength="3" maxlength="3"')}
            ${ui.select('Assigned employee','assigned',[['','Quotation creator'],...employees.filter(e=>e.isActive&&e.isAssignable)
                .map(e=>[e.userName,e.displayName])],c.assignedEmployee)}
        </fieldset>
        <fieldset class="quotation-editor-section"><legend>Items and services</legend>
            <div class="quotation-editor-full quotation-editor-lines" data-items></div>
            <div class="quotation-editor-full">${ui.xButton('＋ Add item','add-line')}</div>
        </fieldset>
        ${canDiscount?`<details class="quotation-editor-section" ${c.discounts?.some(discount=>!discount.lineId)?'open':''}>
            <summary>Quotation discount</summary><div class="quotation-editor-grid">
                ${ui.select('Promotion or rule','rule',[['','None'],...ui.choices(rules,'name')],c.discounts?.find(d=>d.ruleId)?.ruleId)}
                ${ui.input('Coupon code','coupon',c.discounts?.find(d=>d.couponCode)?.couponCode)}
                ${ui.select('Discretionary type','kind',[['','None'],...ui.enumValues('Percentage','FixedAmount')],c.discounts?.find(d=>d.kind&&!d.lineId)?.kind)}
                ${ui.input('Discount value','discountValue',c.discounts?.find(d=>d.kind&&!d.lineId)?.value,'number','min="0" step=".01"')}
                <div class="quotation-editor-full">${ui.input('Discount reason','discountReason',c.discounts?.find(d=>d.kind&&!d.lineId)?.reason)}</div>
            </div></details>`:''}
        <details class="quotation-editor-section" ${c.appointmentDate||c.startsAt||c.endsAt||c.location||c.resources?.length?'open':''}>
            <summary>Proposed appointment</summary><div class="quotation-editor-grid">
                ${ui.input('Proposed date','appointmentDate',c.appointmentDate,'date')}
                ${ui.input('Location','location',c.location)}
                ${ui.input('Start (Studio time)','startsAt',local(c.startsAt),'datetime-local')}
                ${ui.input('End (Studio time)','endsAt',local(c.endsAt),'datetime-local')}
                <div class="quotation-editor-full">${ui.multi('Proposed resources','resources',ui.choices(resources,'name'),c.resources??[])}</div>
            </div>
        </details>
        <details class="quotation-editor-section">
            <summary>Notes and terms</summary><div class="quotation-editor-grid">
                <div class="quotation-editor-full">${ui.textarea('Terms and conditions','terms',c.terms)}</div>
                ${ui.textarea('Customer notes','customerNotes',c.customerNotes)}
                ${ui.textarea('Internal notes','internalNotes',c.internalNotes)}
            </div>
        </details>`;
        const dialog=await ui.edit(revise?'Revise Quotation':quote?'Edit Draft':'New Quote',content,async f=>{
            let customer=f.client.value;
            if(customer==='new'){
                if(!f.customerName.value.trim())throw new Error('Enter the customer name.');
                const saved=await ui.write('/api/crm/clients',{displayName:f.customerName.value,email:f.customerEmail.value||null,
                    phone:f.customerPhone.value||null,primaryWorkspaceId:f.workspace.value});
                customer=saved.id;
                f.client.add(new Option(f.customerName.value,customer,true,true));
                f.client.onchange();
            }
            const lines=[...dialog.querySelectorAll('[data-quote-line]')].map(row=>({
                lineKey:row.dataset.key,catalogItemId:row.querySelector('[data-product]').value||null,description:row.querySelector('[data-description]').value,
                quantity:Number(row.querySelector('[data-quantity]').value),customUnitPrice:row.querySelector('[data-price]')?.value?
                    Number(row.querySelector('[data-price]').value):null
            }));
            const utc=input=>input.value?new Date(input.value+'-05:00').toISOString():null;
            const lineDiscounts=[...dialog.querySelectorAll('[data-quote-line]')].filter(row=>row.querySelector('[data-line-kind]')?.value).map(row=>({
                lineId:row.dataset.key,kind:row.querySelector('[data-line-kind]').value,value:Number(row.querySelector('[data-line-value]').value),
                reason:row.querySelector('[data-line-reason]').value
            }));
            const discounts=canDiscount?[...lineDiscounts,
                ...(f.rule.value?[{ruleId:f.rule.value}]:[]),...(f.coupon.value?[{couponCode:f.coupon.value}]:[]),
                ...(f.kind.value?[{kind:f.kind.value,value:Number(f.discountValue.value),reason:f.discountReason.value}]:[])
            ]:(c.discounts??[]);
            const payload={clientId:customer,workspaceId:f.workspace.value,title:f.title.value,
                lines,expiresAt:utc(f.expires),deposit:Number(f.deposit.value),currency:f.currency.value.toUpperCase(),
                appointmentDate:ui.value(f.appointmentDate),startsAt:utc(f.startsAt),endsAt:utc(f.endsAt),location:ui.value(f.location),resources:ui.selected(f.resources),
                assignedEmployee:ui.value(f.assigned),terms:ui.value(f.terms),customerNotes:ui.value(f.customerNotes),
                internalNotes:ui.value(f.internalNotes),discounts,templateId:f.template.value||null};
            const result=await (quote?ui.write(`${route}/${quote.id}${revise?'/revise':''}`,{content:payload,version:quote.editVersion},revise?'POST':'PUT'):
                ui.write(route,payload));
            await done?.(result);
        });
        dialog.classList.add('quotation-editor');
        const form=dialog.querySelector('form'),f=form.elements;
        form.querySelector('[type=submit]').textContent='Save Quotation';
        const rows=dialog.querySelector('[data-items]');
        function addLine(line={}){
            const row=document.createElement('div');
            row.className='quotation-editor-line';
            row.dataset.quoteLine='';
            row.dataset.key=line.lineKey||crypto.randomUUID();
            const lineDiscount=c.discounts?.find(discount=>discount.lineId===row.dataset.key);
            const unavailable=!!line.catalogItemId&&!items.some(p=>p.id===line.catalogItemId);
            row.innerHTML=`<label>Item<select data-product ${custom?'':'required'}><option value="">${custom?'Custom item':'Choose an item'}</option>
                ${unavailable?`<option value="${line.catalogItemId}" selected>${esc(line.description)} (unavailable)</option>`:''}
                ${items.map(p=>`<option value="${p.id}" ${line.catalogItemId===p.id?'selected':''}>${esc(p.name)}${p.customerPrice==null?'':' · '+money(p.customerPrice)}</option>`).join('')}</select></label>
                <label class="quotation-line-description">Description<input data-description value="${esc(line.description||'')}" maxlength="500"></label>
                <label>Quantity<input data-quantity type="number" min="1" max="100000" step="1" value="${line.quantity||1}" required></label>
                ${custom?`<label>Custom unit price<input data-price type="number" min="0" step=".01" value="${line.customUnitPrice??''}"></label>`:''}
                ${canDiscount?`<details class="quotation-line-discount" ${lineDiscount?'open':''}><summary>Line discount</summary><div class="quotation-editor-grid"><label>Type<select data-line-kind><option value="">None</option>
                    <option value="Percentage" ${lineDiscount?.kind==='Percentage'?'selected':''}>Percentage</option>
                    <option value="FixedAmount" ${lineDiscount?.kind==='FixedAmount'?'selected':''}>Fixed amount</option>
                    </select></label><label>Value<input data-line-value type="number" min="0" step=".01" value="${lineDiscount?.value??''}"></label>
                    <label>Reason<input data-line-reason maxlength="500" value="${esc(lineDiscount?.reason||'')}"></label></div></details>`:''}
                ${ui.xButton('Remove item','remove-line')}`;
            rows.append(row);
            row.querySelector('[data-remove-line]').onclick=()=>{
                row.remove();
                if(rows.children.length)dialog.querySelector('[data-add-line]').focus();
                else addLine().focus();
            };
            return row.querySelector('[data-product]');
        }
        for(const line of c.lines??[{}])addLine(line);
        dialog.querySelector('[data-add-line]').onclick=()=>addLine().focus();
        f.client.onchange=()=>{dialog.querySelector('[data-new-customer]').hidden=f.client.value!=='new';};
        f.template.onchange=()=>{
            const t=templates.find(item=>item.id===f.template.value);
            if(!t)return;
            f.terms.value=t.terms||'';
            f.deposit.value=t.defaultDeposit;
            f.expires.value=local(new Date(Date.now()+t.validDays*86400000));
        };
        if(!quote)f.template.onchange();
        else{f.client.disabled=true;f.workspace.disabled=true;}
        return dialog;
    }

    async function renderTemplates(){
        const live=StudioPage.begin('quotation-templates');
        commercialPage('Quotation Templates','<p role="status">Loading templates…</p>');
        let templates=await json('/api/admin/quotation-templates');
        function paint(){
            if(!live())return;
            commercialPage('Quotation Templates',ui.table(['Name','Header','Expiry','Deposit',''],templates.map(t=>
                [esc(t.name),esc(t.heading),t.validDays+' days',money(t.defaultDeposit),
                `<button type="button" class="action" data-template-id="${t.id}">${t.id.startsWith('00000000')?'Copy':'Edit'}</button>`]))+
                ui.xButton('＋ New template','new-template'));
            genericView.querySelector('[data-new-template]').onclick=()=>open({...templates[0],name:''});
            genericView.querySelectorAll('[data-template-id]').forEach(b=>b.onclick=()=>open(templates.find(t=>t.id===b.dataset.templateId)));
        }
        function open(t){
            ui.edit('Quotation template',ui.input('Name','name',t.name,'text','required')+ui.input('Header','heading',t.heading,'text','required')+
                ui.input('Logo asset path','logo',t.logoUrl)+ui.textarea('Footer','footer',t.footer)+ui.textarea('Default terms','terms',t.terms)+
                ui.input('Default expiry days','days',t.validDays,'number','required min="1" max="365"')+
                ui.input('Default deposit','deposit',t.defaultDeposit,'number','required min="0" step=".01"')+
                ui.textarea('Acceptance instructions','instructions',t.instructions)+ui.input('Email subject','subject',t.emailSubject,'text','required')+
                ui.textarea('Email body','body',t.emailBody,'required'),async f=>{
                await ui.write('/api/admin/quotation-templates',{id:t.id,name:f.name.value,heading:f.heading.value,logoUrl:ui.value(f.logo),
                    footer:ui.value(f.footer),terms:ui.value(f.terms),validDays:Number(f.days.value),defaultDeposit:Number(f.deposit.value),
                    instructions:ui.value(f.instructions),emailSubject:f.subject.value,emailBody:f.body.value});
                templates=await json('/api/admin/quotation-templates');paint();
            });
        }
        paint();
    }
    window.addEventListener('studio-view-changed',()=>{screen=null;clearInterval(refreshTimer);});
    window.StudioQuotations={render,editor,renderTemplates,isOpen:()=>!!screen&&Boolean(document.querySelector('[data-quotation-grid]'))};
})();
