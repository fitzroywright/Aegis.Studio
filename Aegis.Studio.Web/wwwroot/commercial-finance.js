(() => {
    const endpoint='/api/admin/taxes-discounts';
    const separatelyManaged=rule=>['Promotion','Coupon'].includes(rule.purpose);
    let permissionsRequest;
    function permissions(){
        return permissionsRequest??=json('/api/finance/permissions').catch(error=>{
            permissionsRequest=null;
            throw error;
        });
    }
    function write(url,body,method='POST'){
        return json(url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    }
    function taxTreatment(tax){
        return ({0:'Tax treatment unavailable',2:'Zero-rated',3:'Exempt',4:'Non-taxable',
            Unrecorded:'Tax treatment unavailable',ZeroRated:'Zero-rated',Exempt:'Exempt',OutsideScope:'Non-taxable'}[tax.treatment]);
    }
    function taxLabel(tax){
        const treatment=taxTreatment(tax);
        if(treatment)return tax.categoryName?`${tax.categoryName} · ${treatment}`:treatment;
        const mode=tax.inclusive?'Inclusive':'Exclusive';
        const rate=tax.rateName||tax.categoryName||'Tax';
        const category=tax.categoryName&&tax.categoryName!==rate?` · ${tax.categoryName}`:'';
        return `${rate}${category} (${tax.rate??0}%, ${mode.toLowerCase()})`;
    }
    function moneyRows(rows,currency='JMD',{asTable=false,label='Payment summary',missingAmount='Unavailable'}={}){
        const [rowTag,labelTag,valueTag]=asTable?['tr','th','td']:['div','dt','dd'];
        const content=rows.map(([name,amount,strong])=>
            `<${rowTag}${strong?' class="studio-payment-emphasis"':''}><${labelTag}${asTable?' scope="row"':''}>${esc(name)}</${labelTag}><${valueTag}>${amount==null?esc(missingAmount):StudioPayment.format(amount,currency)}</${valueTag}></${rowTag}>`).join('');
        return asTable?`<table class="studio-payment-summary" aria-label="${esc(label)}"><tbody>${content}</tbody></table>`:
            `<dl class="studio-payment-summary">${content}</dl>`;
    }
    function priceSummary(snapshot,payment=null,{hideTotal=false,asTable=false,missingAmount}={}){
        const currency=snapshot?.currency||payment?.currency||'JMD';
        const booking=payment?.bookingTax;
        const total=payment?.totalCharges??snapshot?.total??null;
        const allocated=new Map();
        for(const line of snapshot?.lines||[]){
            for(const discount of line.discounts){
                const input=discount.input;
                const percentage=input.kind==='Percentage'||input.kind===0;
                const scope=input.lineLevel===true?'Line discount':input.lineLevel===false?'Transaction discount':'Discount';
                const name=input.description&&input.description!=='Discretionary discount'?` · ${input.description}`:'';
                const label=`${scope}${name}${percentage?` (${input.value}%)`:''}`;
                allocated.set(label,(allocated.get(label)||0)+discount.amount);
            }
        }
        const [singleDiscount]=allocated;
        const discounts=allocated.size===1?[[singleDiscount[0],-singleDiscount[1]]]:
            [['Discounts',snapshot?(-snapshot.discount||0):payment?.ledgerDiscount?-payment.ledgerDiscount:booking?.recorded?0:null],
                ...[...allocated].map(([label,amount])=>[label,-amount])];
        const rows=[['Original subtotal',snapshot?.original??(booking?.netMinor!=null?booking.netMinor/100:null)],
            ...discounts,
            ['Net subtotal before tax',snapshot?.net??(booking?.netMinor!=null?booking.netMinor/100:null)]];
        if(snapshot&&payment?.ledgerDiscount)rows.push(['Additional ledger discounts',-payment.ledgerDiscount]);
        const rates=(snapshot?.taxBreakdown??booking?.breakdown??[]).map(({tax,net,taxAmount})=>
            [taxLabel(tax),taxTreatment(tax)?net:taxAmount]);
        const tax=snapshot?.tax??(booking?.taxMinor!=null?booking.taxMinor/100:null);
        const taxDetails=rates.length>2?`<details class="studio-payment-tax-details"><summary>Tax breakdown</summary>${moneyRows(rates,currency,{asTable,label:'Tax breakdown'})}</details>`:'';
        const soleTax=rates.length===1&&rates[0][1]===tax&&tax>0;
        const totals=soleTax?[[`Total tax · ${rates[0][0]}`,tax]]:
            [...(rates.length<=2?rates:[]),['Total tax',tax]];
        const pricedTotal=snapshot?.total??(booking?(booking.netMinor+booking.taxMinor)/100:null);
        if(pricedTotal!==null&&total!==null&&total!==pricedTotal)
            totals.push(['Adjustments to recorded charges',total-pricedTotal]);
        if(!hideTotal)totals.push(['Total Amount',total,true]);
        if(payment){
            const paid=payment.paid;
            if(paid!=null)totals.push([payment.paidLabel||'Paid to Date',payment.paidLabel==='Paid'||paid===0?paid:-paid]);
            if(payment.refunds)totals.push(['Refunds',payment.refunds]);
            totals.push([payment.balanceLabel||'Balance Due',payment.balance,true]);
        }
        const incomplete=payment?.incompletePricing||tax===null||snapshot?.taxBreakdown?.some(t=>t.tax.treatment===0||t.tax.treatment==='Unrecorded')||booking?.recorded===false;
        const known=rows.filter(([,amount])=>amount!=null);
        const history=!(missingAmount&&total===null)&&(incomplete||booking?.recorded&&!rates.length)
            ?'<small class="muted">This transaction has incomplete historical tax or discount records. The amount due uses the recorded charges and payments.</small>':'';
        const totalRows=totals.filter(([label,amount])=>label!=='Total tax'||amount!=null);
        if(asTable)return moneyRows([...known,...totalRows],currency,{asTable:true})+taxDetails+history;
        return (known.length?moneyRows(known,currency):'')+taxDetails+moneyRows(totalRows,currency)+history;
    }
    async function edit(title,fields,save){
        const dialog=studioDialog(title,`<form class="commercial-form">${fields}<p role="alert"></p><footer><button type="submit" class="primary">Save</button></footer></form>`);
        const form=dialog.querySelector('form');
        form.onsubmit=async event=>{
            event.preventDefault();
            const button=form.querySelector('[type=submit]');
            button.disabled=true;
            try{await save(form.elements);dialog.close();}
            catch(error){form.querySelector('[role=alert]').textContent=error.message;button.disabled=false;}
        };
        return dialog;
    }
    const input=(label,key,value='',type='text',attrs='')=>`<label>${esc(label)}<input name="${key}" type="${type}" value="${esc(value??'')}" ${attrs}></label>`;
    const check=(label,key,value)=>`<label><input type="checkbox" name="${key}" ${value?'checked':''}> ${esc(label)}</label>`;
    const options=(values,value)=>values.map(([id,label])=>`<option value="${esc(id)}" ${String(id)===String(value)?'selected':''}>${esc(label)}</option>`).join('');
    const select=(label,key,values,value='',attrs='')=>`<label>${esc(label)}<select name="${key}" ${attrs}>${options(values,value)}</select></label>`;
    const textarea=(label,key,value='',attrs='')=>`<label>${esc(label)}<textarea name="${key}" rows="3" ${attrs}>${esc(value??'')}</textarea></label>`;
    const enumValues=(...names)=>names.map(name=>[name,name.replace(/([a-z])([A-Z])/g,'$1 $2')]);
    const choices=(records,caption)=>records.map(record=>[record.id,record[caption]]);
    const multi=(label,key,values,selected=[])=>`<label>${esc(label)}<select name="${key}" multiple size="3">${values.map(([id,name])=>`<option value="${esc(id)}" ${selected.includes(id)?'selected':''}>${esc(name)}</option>`).join('')}</select></label>`;
    const selected=element=>[...element.selectedOptions].map(option=>option.value);
    const value=f=>f.value.trim()||null;
    const number=f=>f.value===''?null:Number(f.value);
    const localDate=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Jamaica',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    const xButton=(label,key)=>`<button class="action" type="button" data-${key}>${esc(label)}</button>`;
    const table=(head,rows)=>`<div class="commercial-grid"><table class="pos-grid"><thead><tr>${head.map(x=>`<th>${esc(x)}</th>`).join('')}</tr></thead><tbody>${rows.length?rows.map(row=>`<tr>${row.map(cell=>`<td>${cell}</td>`).join('')}</tr>`).join(''):`<tr><td colspan="${head.length}">No records.</td></tr>`}</tbody></table></div>`;

    async function renderPricing(){
        const live=StudioPage.begin('taxes-discounts');
        commercialPage('Taxes and Discounts','<p role="status">Loading pricing configuration…</p>');
        const [config,allowed,workspaces,products,clients]=await Promise.all([
            json(endpoint),permissions(),json('/api/workspaces').catch(()=>[]),json('/api/pos/catalog'),
            json('/api/frontdesk/clients').catch(()=>[])
        ]);
        if(!live())return;
        const scopes=choices(Array.isArray(workspaces)?workspaces:[],'name');
        const customers=choices(Array.isArray(clients)?clients:[],'displayName');
        let state=config, tab='';
        const tax='studio.tax.manage',discount='studio.discounts.manage',promotion='studio.promotions.manage';
        const tabs=[['rates','Tax Rates',tax],['categories','Tax Categories',tax],['discounts','Discount Rules',discount],
            ['promotions','Promotions and Coupons',promotion],['limits','Authorization Limits',discount]]
            .filter(([, ,permission])=>allowed.includes(permission));
        function replace(list,item){return [...list.filter(other=>other.id!==item.id),item];}
        async function save(section,values){state=await write(endpoint+'/'+section,{revision:state.revision,...values},'PUT');if(live())paint();}
        function paint(){
            if(!tabs.some(([key])=>key===tab))tab=tabs[0]?.[0];
            const isTax=['rates','categories'].includes(tab);
            const categories=choices(state.tax.categories,'name');
            const rows=tab==='rates'?state.tax.rates:tab==='categories'?state.tax.categories:
                state.rules.filter(rule=>separatelyManaged(rule)===(tab==='promotions'));
            const describe=row=>tab==='rates'
                ? [row.name,row.code,categories.find(([id])=>id===row.categoryId)?.[1],row.percent+'%',row.startsOn,row.endsOn||'Open end',
                    scopes.find(([id])=>id===row.workspaceId)?.[1]||(row.workspaceId?'Assigned workspace':'Organization'),row.active?'Active':'Inactive']
                : tab==='categories'?[row.name,taxLabel({treatment:row.treatment})]
                :[row.name,row.purpose,row.kind,row.value,row.couponCode||'',row.startsOn,row.endsOn||'Open end',row.active?'Active':'Inactive'];
            const head=tab==='rates'?['Rate','Code','Category','Rate %','Start','End','Workspace','Status']:
                tab==='categories'?['Category','Treatment']:['Rule','Purpose','Discount method','Value','Coupon','Start','End','Status'];
            commercialPage('Taxes and Discounts',`<div class="catalog-command-row"><nav class="catalog-segmented-tabs" aria-label="Pricing configuration">
                ${tabs.map(([key,label])=>`<button type="button" data-section="${key}" aria-pressed="${key===tab}">${label}</button>`).join('')}
                </nav>${isTax?xButton('Tax defaults','tax-defaults'):''}</div>
                ${tab==='limits'?table(['Authority','Maximum percentage','Maximum fixed amount'],['Cashier','Supervisor','Manager'].map(role=>{
                    const limit=state.limits[role.toLowerCase()];return [role,esc(limit.percent)+'%',money(limit.amount)];
                }))+xButton('Edit limits','add'):table([...head,''],rows.map(row=>[...describe(row).map(x=>esc(x??'')),
                    `<button class="action" type="button" data-edit="${row.id}">Edit</button>`]))+xButton('Add '+({rates:'tax rate',categories:'tax category',discounts:'discount rule',promotions:'promotion'}[tab]||'record'),'add')}`,
                '',isTax?`<p>Tax collection ${state.tax.enabled?'enabled':'disabled'} for configured categories.</p>`:'');
            genericView.querySelectorAll('[data-section]').forEach(button=>button.onclick=()=>{tab=button.dataset.section;paint();});
            genericView.querySelector('[data-add]').onclick=()=>open();
            genericView.querySelectorAll('[data-edit]').forEach(button=>button.onclick=()=>open(rows.find(row=>row.id===button.dataset.edit)));
            const defaults=genericView.querySelector('[data-tax-defaults]');
            if(defaults)defaults.onclick=()=>edit('Organization tax defaults',
                check('Collect configured taxes','enabled',state.tax.enabled)+
                select('Default category','category',[['','Unrecorded'],...categories],state.tax.defaultCategoryId)+
                check('Catalogue prices include tax by default','inclusive',state.tax.inclusivePrices),
                f=>save('tax',{tax:{...state.tax,enabled:f.enabled.checked,defaultCategoryId:value(f.category),inclusivePrices:f.inclusive.checked}}));

            function open(row={}){
                const id=row.id||crypto.randomUUID();
                if(tab==='categories')return edit('Tax category',input('Name','name',row.name,'text','required maxlength="120"')+
                    select('Treatment','treatment',enumValues('Taxable','ZeroRated','Exempt','OutsideScope'),row.treatment),
                    f=>save('tax',{tax:{...state.tax,categories:replace(state.tax.categories,{id,name:value(f.name),treatment:f.treatment.value})}}));
                if(tab==='rates')return edit('Tax rate',input('Name','name',row.name,'text','required maxlength="120"')+
                    input('Code','code',row.code,'text','required maxlength="40"')+
                    textarea('Description','description',row.description)+
                    select('Category','categoryId',choices(state.tax.categories.filter(c=>c.treatment==='Taxable'),'name'),row.categoryId,'required')+
                    input('Rate %','percent',row.percent,'number','required min="0" max="100" step=".0001"')+
                    input('Start date','startsOn',row.startsOn||localDate(),'date','required')+input('End date','endsOn',row.endsOn,'date')+
                    select('Workspace','workspaceId',[['','Organization-wide'],...scopes],row.workspaceId)+check('Active','active',row.active??true),
                    f=>save('tax',{tax:{...state.tax,rates:replace(state.tax.rates,{id,name:value(f.name),code:value(f.code),description:value(f.description),
                        categoryId:f.categoryId.value,percent:number(f.percent),startsOn:f.startsOn.value,endsOn:value(f.endsOn),
                        workspaceId:value(f.workspaceId),active:f.active.checked})}}));
                if(tab==='limits'){
                    const roles=['Cashier','Supervisor','Manager'];
                    return edit('Discount authorization limits',roles.map(role=>{
                        const key=role.toLowerCase(),limit=state.limits[key];
                        return input(role+' percentage',key+'Percent',limit.percent,'number','required min="0" max="100" step=".01"')+
                            input(role+' fixed amount',key+'Amount',limit.amount,'number','required min="0" step=".01"');
                    }).join('')+check('Require discretionary discount reasons','reason',state.limits.discretionaryReasonRequired),
                    f=>save('limits',{limits:{...Object.fromEntries(roles.map(role=>{
                        const key=role.toLowerCase();return [key,{percent:number(f[key+'Percent']),amount:number(f[key+'Amount'])}];
                    })),discretionaryReasonRequired:f.reason.checked}}));
                }
                const isPromotion=tab==='promotions',section=tab;
                return edit(isPromotion?'Promotion or coupon':'Discount rule',
                    input('Name','name',row.name,'text','required maxlength="120"')+textarea('Description','description',row.description)+
                    select('Purpose','purpose',isPromotion?enumValues('Promotion','Coupon'):enumValues('Discretionary','Corporate','Staff','Package'),row.purpose)+
                    (isPromotion?input('Coupon code','couponCode',row.couponCode,'text','maxlength="60"'):'')+
                    select('Discount method','kind',enumValues('Percentage','FixedAmount'),row.kind)+input('Value','value',row.value,'number','required min=".01" step=".01"')+
                    input('Start date','startsOn',row.startsOn||localDate(),'date','required')+input('End date','endsOn',row.endsOn,'date')+
                    multi('Eligible products or services','items',choices(products,'name'),row.items??[])+
                    multi('Eligible product categories','categories',[...new Set(products.map(p=>p.category))].map(c=>[c,c]),row.categories??[])+
                    multi('Eligible customers','customers',customers,row.customers??[])+multi('Eligible workspaces','workspaces',scopes,row.workspaces??[])+
                    input('Minimum purchase','minimum',row.minimum??0,'number','min="0" step=".01"')+
                    input('Maximum discount','maximum',row.maximum,'number','min=".01" step=".01"')+input('Usage limit','usageLimit',row.usageLimit,'number','min="1" step="1"')+
                    input('Priority','priority',row.priority??0,'number','step="1"')+select('Required authority','authority',enumValues('Cashier','Supervisor','Manager'),row.authority)+
                    check('Allow stacking','stackable',row.stackable)+check('Active','active',row.active??true),
                    f=>save(section,{rules:replace(state.rules.filter(rule=>separatelyManaged(rule)===isPromotion),{
                        id,name:value(f.name),description:value(f.description),purpose:f.purpose.value,couponCode:f.couponCode?value(f.couponCode):null,
                        kind:f.kind.value,value:number(f.value),startsOn:f.startsOn.value,endsOn:value(f.endsOn),items:selected(f.items),categories:selected(f.categories),
                        customers:selected(f.customers),workspaces:selected(f.workspaces),minimum:number(f.minimum)??0,maximum:number(f.maximum),
                        usageLimit:number(f.usageLimit),priority:number(f.priority)??0,authority:f.authority.value,stackable:f.stackable.checked,active:f.active.checked
                    })}));
            }
        }
        paint();
    }

    async function approvals(){
        const rows=await json('/api/finance/discount-approvals');
        const dialog=studioDialog('Discount Approvals',table(['Sale','Applied by','Authority','Items and discounts','Total',''],
            rows.map(({approval,pricing,items})=>[esc(approval.saleId.slice(0,8)),esc(approval.appliedBy),esc(approval.level),
                items.map(item=>{
                    const line=pricing.lines.find(value=>value.lineId===item.id);
                    return `<p>${esc(item.description)} × ${item.quantity} · ${money(line.total)}<br>${line.discounts.map(d=>
                        `${esc(d.input.description)} −${money(d.amount)}${d.input.reason?' · '+esc(d.input.reason):''}`).join('<br>')}</p>`;
                }).join(''),money(pricing.total),`<button class="action" type="button" data-approve="${approval.saleId}">Approve</button>`]))+
                '<p role="alert"></p>');
        dialog.querySelectorAll('[data-approve]').forEach(button=>button.onclick=async()=>{
            button.disabled=true;
            try{
                await write(`/api/finance/discount-approvals/${button.dataset.approve}/approve`,{});
                button.closest('td').textContent='Approved';
            }catch(error){button.disabled=false;dialog.querySelector('[role=alert]').textContent=error.message;}
        });
    }

    window.StudioCommercialUI={permissions,write,priceSummary,moneyRows,taxLabel,renderPricing,approvals,
        edit,input,check,select,textarea,enumValues,choices,multi,selected,value,number,localDate,table,xButton};
})();
