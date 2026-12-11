window.StudioGalleryCommerce = (() => {
    let capability;
    const options = () => capability ||= json('/api/gallery-commerce/options').catch(error => {
        if (error.status === 404) return null;
        capability = null;
        return null;
    });
    const put = (path,body) => json(path,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const details = d => d.querySelector('.studio-dialog-body');
    const statusNames = {
        Queued:'Queued',InProduction:'In production',ReadyForPickup:'Ready for pickup',
        Shipped:'Shipped',Completed:'Completed',Cancelled:'Cancelled'
    };
    function renderError(dialog,error){studioReportError(dialog.querySelector('[role=alert]'),error);}
    async function openGateway(){
        const data=await json('/api/admin/gallery-commerce/gateway');
        const names={'disabled':'Disabled','wipay-jamaica':'WiPay Jamaica'};
        const dialog=studioDialog('Gallery payment gateway',`<form class="commercial-form">
          <label>Gateway<select name="provider">${data.providers.map(provider=>`<option value="${esc(provider)}" ${provider===data.selection.provider?'selected':''}>${esc(names[provider]||provider)}</option>`).join('')}</select></label>
          <label>Mode<select name="mode"><option value="sandbox">Sandbox</option></select></label>
          <p>Existing attempts stay with their original gateway. Gallery sales use test payments in this environment.</p>
          <div role="alert"></div><button class="primary">Save gateway</button></form>
          <details><summary>Refund a sandbox order</summary>
            <form class="commercial-form" data-refund-search><label>Receipt or order ID<input name="reference" maxlength="44" required></label><button class="action">Find order</button></form>
            <div data-refund-output></div>
          </details>`);
        const form=dialog.querySelector('form');
        const find=dialog.querySelector('[data-refund-search]');
        const output=dialog.querySelector('[data-refund-output]');
        let lookup=0;
        async function displayOrder(url,refresh=false){
            const serial=++lookup;
            const result=refresh?await json(url+'/reconcile',{method:'POST'}):await json(url);
            if(serial!==lookup||!dialog.isConnected)return;
            output.innerHTML=`<p>${esc(result.receipt||result.id)} · ${esc(result.status)} · ${esc(result.price.currency)} ${esc(result.price.total.toFixed(2))}</p>
              <p>${esc(result.provider||'Payment not captured')} ${esc(result.mode||'')}${result.refundRequested?' · Refund requested':''}</p>
              ${result.provider?'<button type="button" class="action" data-refund-refresh>Check payment status</button>':''}
              ${result.canRefund?'<button type="button" class="action" data-refund-confirm>Request full sandbox refund</button>':''}`;
            const refreshButton=output.querySelector('[data-refund-refresh]');
            if(refreshButton)refreshButton.onclick=()=>displayOrder(url,true).catch(error=>studioReportError(output,error));
            const refund=output.querySelector('[data-refund-confirm]');
            if(refund)refund.onclick=async()=>{
              refund.disabled=true;
              try{await json(url+'/refund',{method:'POST'});await displayOrder(url,true);}
              catch(error){studioReportError(output,error);}
            };
        }
        find.onsubmit=event=>{
            event.preventDefault();
            const typed=find.elements.reference.value.trim().replace(/^G-/i,'');
            const id=/^[0-9a-f]{32}$/i.test(typed)?typed.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5'):typed;
            if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)){output.textContent='Enter a valid receipt or order ID.';return;}
            output.textContent='Loading order…';
            void displayOrder('/api/admin/gallery-commerce/orders/'+id).catch(error=>studioReportError(output,error));
        };
        form.onsubmit=async event=>{
            event.preventDefault();
            const save=form.querySelector('button');save.disabled=true;
            try{await put('/api/admin/gallery-commerce/gateway',{provider:form.elements.provider.value,mode:form.elements.mode.value});dialog.close();}
            catch(error){renderError(dialog,error);}
            finally{save.disabled=false;}
        };
    }
    async function openStore(job,publication){
        const url=`/api/jobs/${encodeURIComponent(job)}/gallery-commerce/stores/${encodeURIComponent(publication)}`;
        const {settings,products,testLabEnabled}=await json(url);
        const optionsFor=product=>{
            const terms=Object.keys(product.options||{}).map(key=>key.toLowerCase());
            const isPrint=terms.includes('size')&&terms.includes('finish');
            return [!product.requiresProduction&&['Digital','Digital download'],isPrint&&['Studio','Print through the studio'],
                isPrint&&testLabEnabled&&['Lab','Test lab print']].filter(Boolean);
        };
        const items=products.filter(product=>product.isActive&&product.unitPrice>0&&!product.bundle?.length);
        const choices=items.map(product=>{
            const menu=optionsFor(product);
            if(!menu.length)return '';
            const selected=settings.offers.find(offer=>offer.productId===product.id)?.fulfillment;
            return `<label>${esc(product.name)} · ${esc(product.code)}<select data-product="${esc(product.id)}"><option value="">Do not offer</option>${menu.map(([value,label])=>`<option value="${value}" ${selected===value?'selected':''}>${label}</option>`).join('')}</select></label>`;
        }).join('');
        const dialog=studioDialog('Gallery store settings',`<form class="commercial-form">
          <label><input type="checkbox" name="enabled" ${settings.enabled?'checked':''}> Enable sales for this gallery</label>
          ${choices||'<p>Create an active digital product or a print product with Size and Finish options in Products and Services.</p>'}
          <div role="alert"></div><button class="primary">Save gallery store</button></form>`);
        const form=dialog.querySelector('form');
        form.onsubmit=async event=>{
            event.preventDefault();
            const save=form.querySelector('button');save.disabled=true;
            try{
                const offers=Array.from(form.querySelectorAll('[data-product]')).filter(select=>select.value)
                    .map(select=>({productId:select.dataset.product,fulfillment:select.value}));
                await put(url,{enabled:form.elements.enabled.checked,offers});dialog.close();
            }catch(error){renderError(dialog,error);}
            finally{save.disabled=false;}
        };
    }
    async function openPrintOrders(){
        const orders=await json('/api/production/gallery-print-orders');
        const dialog=studioDialog('Gallery print orders',`<div class="commercial-form">
          ${orders.map(order=>`<article class="task-card" data-gallery-print-order="${esc(order.orderId)}">
          <h3>${esc(order.jobTitle)}</h3><p>Order ${esc(order.orderId)}</p>
          <p>${esc(order.delivery?.method||'')} · ${esc(order.delivery?.contactName||'')} · ${esc(order.delivery?.destination||'')} ${esc(order.delivery?.telephone||'')}</p>
          ${order.paymentHold?'<p>Payment on hold. Pause fulfillment.</p>':''}
          <ul>${order.lines.map(line=>`<li><a href="/api/jobs/${encodeURIComponent(order.jobId)}/versions/by-id/${encodeURIComponent(line.versionId)}/content">${esc(line.fileName)}</a>
          · ${esc(line.productName)} · ${esc(line.size)} · ${esc(line.finish)} · ${line.quantity}
          · Crop ${esc([line.crop.left,line.crop.top,line.crop.width,line.crop.height].join(', '))}</li>`).join('')}</ul>
          <form><label>Status<select name="status">${Object.entries(statusNames).map(([value,label])=>`<option value="${value}" ${value===order.status?'selected':''} ${order.paymentHold&&value!=='Cancelled'&&value!==order.status?'disabled':''}>${label}</option>`).join('')}</select></label>
          <button class="action">Save status</button><div role="alert"></div></form></article>`).join('')||'<p>No paid gallery print orders are assigned to your jobs.</p>'}</div>`);
        for(const article of details(dialog).querySelectorAll('[data-gallery-print-order]')){
            const order=orders.find(row=>row.orderId===article.dataset.galleryPrintOrder);
            const form=article.querySelector('form');
            form.onsubmit=async event=>{
                event.preventDefault();const save=form.querySelector('button');save.disabled=true;
                try{
                    await put(`/api/jobs/${encodeURIComponent(order.jobId)}/gallery-commerce/print-orders/${encodeURIComponent(order.orderId)}`,
                        {status:form.elements.status.value});
                    form.querySelector('[role=alert]').textContent='Status saved.';
                }catch(error){renderError(article,error);}
                finally{save.disabled=false;}
            };
        }
    }
    function wire(control,capability,action){
        if(!control)return;
        void options().then(value=>{
            if(!control.isConnected||!value||!capability(value))return;
            control.hidden=false;
            control.onclick=()=>action().catch(error=>studioReportError(control.closest('.st-page')?.querySelector('[role=alert]'),error));
        });
    }
    return {options,wire,openGateway,openStore,openPrintOrders};
})();
