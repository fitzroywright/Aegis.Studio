(() => {
    const ui=StudioCommercialUI;
    const sections={
        tax:['Taxation','studio.reports.tax',[
            ['summary','Tax Collection Summary'],['details','Detailed Tax Transactions'],['taxable','Taxable Sales'],['exempt','Exempt Sales'],
            ['zero','Zero-Rated Sales'],['rate','Tax by Rate'],['category','Tax by Category'],['location','Tax by Location'],
            ['refunds','Tax Refunds and Adjustments'],['liability','Periodic Sales Tax Liability Summary']]],
        discounts:['Discounts','studio.reports.discounts',[
            ['summary','Discount Summary'],['employee','Discounts by Employee'],['product','Discounts by Product or Service'],
            ['customer','Discounts by Customer'],['location','Discounts by Location'],['promotion','Discounts by Promotion'],
            ['coupons','Coupon Usage'],['audit','Discount Authorization Audit'],['gross-net','Gross Sales versus Net Sales']]],
        quotations:['Quotations','studio.reports.quotations',[
            ['outstanding','Outstanding Quotations'],['awaiting','Awaiting Acceptance'],['accepted','Accepted Quotations'],
            ['declined','Declined Quotations'],['expired','Expired Quotations'],['converted','Converted Quotations'],
            ['conversion','Quotation Conversion Rate'],['average','Average Quotation Value'],['aging','Quotation Aging'],
            ['pipeline','Quotation Pipeline Value'],['employee','Quotations by Employee'],['location','Quotations by Location']]],
        sales:['Sales','studio.reports.financial',[
            ['daily','Daily Sales and Tax Summary'],['product','Sales by Product and Service'],
            ['location','Sales by Location'],['employee','Sales by Employee'],['bookings','Booking Charges and Payments']]],
        register:['Register','studio.reports.financial',[
            ['daily','Daily Register Sales and Tax'],['payments','Payment Method Summary'],['closing','Register Closing Reconciliation']]]
    };
    let selectedSection='';
    async function render(){
        const live=StudioPage.begin('commercial-reports');
        const [rights,workspaces,products,options,customers,registers]=await Promise.all([
            ui.permissions(),json('/api/frontdesk/workspaces').catch(()=>[]),json('/api/pos/catalog'),
            json('/api/reports/commercial/options').catch(()=>({})),json('/api/frontdesk/clients').catch(()=>[]),
            json('/api/pos/register/sessions').catch(()=>[])
        ]);
        if(!live())return;
        const sectionsAllowed=Object.entries(sections).filter(([, [, permission]])=>rights.includes(permission));
        if(!sectionsAllowed.length){window.StudioAccess.page({title:'Commercial Reports'});return;}
        if(!sectionsAllowed.some(([key])=>key===selectedSection))selectedSection=sectionsAllowed[0][0];
        let activeReport=sections[selectedSection][2][0][0],generation=0;
        const filterSelect=(caption,key,values)=>ui.select(caption,key,[['','All'],...values]);
        commercialPage('Commercial Reports',`<div class="catalog-command-row"><nav class="catalog-segmented-tabs" aria-label="Report category">
            ${sectionsAllowed.map(([k,[name]])=>`<button type="button" data-report-section="${k}" aria-pressed="${selectedSection===k}">${name}</button>`).join('')}</nav></div>
            <form class="commercial-form" data-report-filters>
                <div data-report-choice></div>
                ${ui.input('From','from',ui.localDate().slice(0,7)+'-01','date')}${ui.input('To','to',ui.localDate(),'date')}
                <div data-transaction-filter>${filterSelect('Workspace','workspace',ui.choices(workspaces,'name'))}</div>
                ${ui.input('Employee username','employee')}
                ${filterSelect('Register','register',(registers.sessions??[]).map(r=>[r.id,r.terminalId+' · '+r.cashierUserId]))}
                <div data-transaction-filter>${filterSelect('Product or service','product',ui.choices(products,'name'))}</div>
                <div data-transaction-filter>${filterSelect('Customer','customer',ui.choices(customers,'displayName'))}</div>
                <div data-tax-filter>${filterSelect('Tax category','taxCategory',ui.choices(options.categories??[],'name'))}</div>
                <div data-tax-filter>${filterSelect('Tax rate','taxRate',ui.choices(options.rates??[],'name'))}</div>
                <div data-discount-filter>${filterSelect('Discount rule','rule',ui.choices(options.rules??[],'name'))}</div>
                <div data-discount-filter>${filterSelect('Discount purpose','purpose',ui.enumValues('Promotion','Corporate','Staff','Package','Discretionary','Coupon'))}</div>
                <div data-quote-filter>${filterSelect('Quotation status','status',ui.enumValues('Draft','Issued','AwaitingAcceptance','Accepted','Declined','Expired','Cancelled','ConvertedToBooking'))}</div>
                <footer><button type="submit" class="primary">Run Report</button></footer>
            </form><div data-report-results aria-live="polite"></div>`);
        const form=genericView.querySelector('[data-report-filters]');
        const results=genericView.querySelector('[data-report-results]');
        const choice=genericView.querySelector('[data-report-choice]');
        function syncFilters(){
            const bookings=selectedSection==='sales'&&activeReport==='bookings';
            const cash=selectedSection==='register'&&['payments','closing'].includes(activeReport);
            choice.innerHTML=ui.select('Report','report',sections[selectedSection][2],activeReport);
            form.elements.report.onchange=()=>{activeReport=form.elements.report.value;syncFilters();void load();};
            for(const [selector,hide] of [['[data-transaction-filter]',cash],['[data-tax-filter]',!['tax','sales'].includes(selectedSection)||bookings],
                ['[data-discount-filter]',selectedSection!=='discounts'],['[data-quote-filter]',selectedSection!=='quotations']]){
                form.querySelectorAll(selector).forEach(node=>{node.hidden=hide;node.querySelector('select').disabled=hide;});
            }
            form.elements.register.disabled=selectedSection==='quotations'||bookings;
        }
        async function load(){
            const sequence=++generation,button=form.querySelector('[type=submit]');
            const params=new URLSearchParams([...new FormData(form)].filter(([key,value])=>key!=='report'&&value));
            const target=`/api/reports/commercial/${selectedSection}/${activeReport}`;
            button.disabled=true;
            results.textContent='Loading report…';
            try{
                const report=await json(target+'?'+params);
                if(!live()||sequence!==generation)return;
                const asText=value=>typeof value==='number'?value.toLocaleString(undefined,{maximumFractionDigits:4}):String(value??'');
                const selectedLabel=sections[selectedSection][2].find(([key])=>key===activeReport)?.[1]||report.title;
                results.innerHTML=`<section class="job-section"><h2>${esc(selectedLabel)}</h2><p>${esc(report.basis)}</p>
                    <dl class="studio-dialog-amounts">${Object.entries(report.totals).map(([name,value])=>
                        `<div><dt>${esc(name)}</dt><dd>${esc(asText(value))}</dd></div>`).join('')}</dl>
                    ${rights.includes('studio.reports.export')?`<div class="fd-new-actions">${[['xlsx','Excel'],['pdf','PDF'],['csv','CSV']].map(([format,caption])=>
                        `<a class="action" href="${target}?${esc(new URLSearchParams([...params,['format',format]]).toString())}">Export ${caption}</a>`).join('')}</div>`:''}
                    ${ui.table(report.columns,report.rows.map(row=>row.map((cell,index)=>{
                        const sale=report.columns[index]==='Sale'&&typeof cell==='string';
                        return sale?`<button class="link-button" type="button" data-report-sale="${esc(cell)}">${esc(cell.slice(0,8))}</button>`:esc(asText(cell));
                    })))}</section>`;
                results.querySelectorAll('[data-report-sale]').forEach(b=>b.onclick=()=>showPosReceipt(b.dataset.reportSale).catch(e=>alert(e.message)));
            }catch(error){if(live()&&sequence===generation)results.textContent=error.message;}
            finally{if(sequence===generation)button.disabled=false;}
        }
        genericView.querySelectorAll('[data-report-section]').forEach(button=>button.onclick=()=>{
            selectedSection=button.dataset.reportSection;
            activeReport=sections[selectedSection][2][0][0];
            genericView.querySelectorAll('[data-report-section]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
            syncFilters();void load();
        });
        form.onsubmit=event=>{event.preventDefault();void load();};
        syncFilters();await load();
    }
    window.StudioFinancialReports={render,open(section){selectedSection=section;return window.studioNavigate('commercial-reports');}};
})();
