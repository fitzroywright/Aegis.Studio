window.StudioGalleryCommerce = (() => {
  const element=(tag,text,attributes={})=>{
    const node=document.createElement(tag);
    if(text)node.textContent=text;
    for(const [name,value] of Object.entries(attributes))node.setAttribute(name,value);
    return node;
  };
  const button=(text,action)=>{
    const control=element('button',text,{type:'button',class:'text-button'});
    control.onclick=action;
    return control;
  };
  const money=(value,currency='JMD')=>new Intl.NumberFormat('en-JM',{style:'currency',currency}).format(value);
  const statusText = {
    Open:'Ready for payment', Starting:'Opening checkout', StartFailed:'Checkout could not start',
    Pending:'Awaiting payment verification', Declined:'Payment declined', Paid:'Paid',
    Restricted:'Payment under review', RefundPending:'Refund requested', Refunded:'Refunded',
    Queued:'Queued', InProduction:'In production', ReadyForPickup:'Ready for pickup',
    Shipped:'Shipped', Completed:'Completed', Cancelled:'Cancelled', Submitted:'Submitted'
  };

  async function mount({reference,request:send,current}) {
    async function request(path, options) {
      const url = new URL(path, window.location.origin);
      for (let attempt = 0; attempt < 5; attempt++) {
        if (!current()) throw new Error('Gallery changed.');
        const result = await send(url.pathname + url.search, options);
        if (!result.exchangePending) return result;
        url.searchParams.set('exchange', result.exchangeId);
        await new Promise(resolve => setTimeout(resolve, 1200));
      }
      throw new Error('The request is recorded. Studio confirmation is still pending.');
    }
    const panel=document.getElementById('gallery-store');
    const dialog=document.getElementById('gallery-buy-dialog');
    const editor=dialog.querySelector('form');
    const cartNode=document.getElementById('gallery-store-cart');
    const ordersNode=document.getElementById('gallery-store-orders');
    const checkout=document.getElementById('gallery-store-review');
    const delivery=document.getElementById('gallery-store-delivery');
    const status=document.getElementById('gallery-store-status');
    const method=delivery.elements.method, destination=delivery.elements.destination, pickup=delivery.elements.pickup;
    const base='/api/galleries/'+reference+'/store';
    let view=await request(base);
    if(!current())return null;
    if(!view.enabled&&!view.orders.length)return null;

    const cart=[];
    let cartId=crypto.randomUUID(), reviewed=null, busy=false, photo=null;
    const products=new Map(view.products.map(product=>[product.id,product]));
    const eligible=new Set(view.eligibleVersions);
    panel.hidden=false;
    status.textContent='';
    function choices(select, values, placeholder) {
      select.replaceChildren(new Option(placeholder,''),...values.map(value=>new Option(value,value)));
    }
    editor.elements.product.replaceChildren(new Option('Choose a product',''),
      ...view.products.map(product=>new Option(product.name+' · '+money(product.unitTotal),product.id)));
    function printFields(){
      const product=products.get(editor.elements.product.value);
      const print=product&&product.fulfillment!=='Digital';
      for(const [field,values] of [['size',product?.sizes],['finish',product?.finishes]]){
        const control=editor.elements[field];
        control.closest('label').hidden=!print;
        control.disabled=!print;control.required=Boolean(print);
        choices(control,values??[],'Choose '+field);
      }
      editor.elements.quantity.closest('label').hidden=!print;
      editor.elements.quantity.disabled=!print;
    }
    editor.elements.product.onchange=printFields;
    document.getElementById('gallery-buy-cancel').onclick=()=>dialog.close();
    function editPhoto(item) {
      photo=item;
      editor.reset();
      printFields();
      dialog.showModal();
      editor.elements.product.focus();
    }
    editor.onsubmit=event=>{
      event.preventDefault();
      if(!editor.reportValidity()||!photo||!current())return;
      const fields=editor.elements;
      const product=products.get(fields.product.value);
      if(!product)return;
      const digital=product.fulfillment==='Digital';
      if(digital&&cart.some(line=>line.versionId===photo.versionId&&products.get(line.productId).fulfillment==='Digital')){
        dialog.close();
        status.textContent='This photograph already has a digital item in your cart.';
        return;
      }
      if(cart.length>=50){dialog.close();status.textContent='Review your cart before adding more items.';return;}
      cart.push({versionId:photo.versionId,fileName:photo.fileName,productId:product.id,
        quantity:digital?1:Number(fields.quantity.value),size:fields.size.disabled?null:fields.size.value,
        finish:fields.finish.disabled?null:fields.finish.value});
      resetReview();
      dialog.close();
      renderCart();
      status.textContent='Photograph added to your cart.';
    };
    function resetReview(){
      cartId=crypto.randomUUID();
      reviewed=null;
      checkout.hidden=true;
    }
    function renderDelivery(){
      const print=cart.some(line=>products.get(line.productId).fulfillment!=='Digital');
      delivery.hidden=!print;
      destination.closest('label').hidden=method.value!=='Delivery';
      pickup.closest('label').hidden=method.value!=='Pickup';
      pickup.disabled=method.value!=='Pickup';
      destination.disabled=method.value!=='Delivery';
      destination.required=method.value==='Delivery';
    }
    method.onchange=renderDelivery;
    delivery.oninput=resetReview;

    function renderCart(){
      cartNode.replaceChildren();
      for(const [index,line] of cart.entries()){
        const product=products.get(line.productId);
        const row=element('li');
        row.append(element('span',[line.fileName,product.name,line.size,line.finish,'× '+line.quantity].filter(Boolean).join(' · ')),
          button('Remove',()=>{cart.splice(index,1);resetReview();renderCart();}));
        cartNode.append(row);
      }
      renderDelivery();
      document.getElementById('gallery-store-cart-panel').hidden=!cart.length;
      panel.hidden=!view.orders.length&&!view.enabled;
    }
    async function perform(action){
      if(busy||!current())return;
      busy=true;
      status.textContent='';
      try{await action();}
      catch(error){if(current())status.textContent=error.message;}
      finally{busy=false;}
    }
    function post(path,body={}){
      return request(base+path,{method:'POST',body:JSON.stringify(body)});
    }
    function showReview(order){
      reviewed=order.id;
      checkout.hidden=false;
      checkout.replaceChildren(element('p',[
        'Subtotal '+money(order.price.net,order.price.currency),
        'Tax '+money(order.price.tax,order.price.currency),
        'Total '+money(order.price.total,order.price.currency)
      ].join(' · ')),button('Continue to secure payment',()=>pay(order.id)));
    }
    async function refresh(){
      const next=await request(base);
      if(!current())return;
      view=next;
      renderOrders();
      renderCart();
    }
    document.getElementById('gallery-store-cart-form').onsubmit=event=>{
      event.preventDefault();
      if(!cart.length)return;
      void perform(async()=>{
        if(!delivery.hidden&&!delivery.reportValidity())return;
        const address=delivery.hidden?null:{method:method.value,contactName:delivery.elements.contactName.value,
          destination:method.value==='Delivery'?destination.value:pickup.value,telephone:delivery.elements.telephone.value};
        const checkoutOrder=await post('/orders',{id:cartId,lines:cart.map(({fileName,...line})=>line),delivery:address});
        if(!current())return;
        showReview(checkoutOrder);
        await refresh();
      });
    };
    function pay(id){
      void perform(async()=>{
        const payment=await post('/orders/'+id+'/payment');
        if(!current())return;
        if(!payment.checkoutUrl){
          status.textContent='Your checkout is being prepared. Check its status before trying again.';
          return;
        }
        const target=new URL(payment.checkoutUrl);
        if(target.protocol!=='https:'||target.username||target.password)throw Error('The checkout link is unavailable.');
        window.location.assign(target.href);
      });
    }
    function reconcile(id){
      void perform(async()=>{
        await post('/orders/'+id+'/reconcile');
        await refresh();
      });
    }
    function renderOrders(){
      ordersNode.replaceChildren();
      ordersNode.hidden=!view.orders.length;
      if(!view.orders.length)return;
      ordersNode.append(element('h4','Your orders'));
      for(const order of view.orders){
        const row=element('article',null,{class:'gallery-store-order'});
        const orderPath=base+'/orders/'+order.id;
        row.append(element('strong',order.receipt||'Gallery order'),
          element('p',(statusText[order.status]||order.status)+' · '+money(order.price.total,order.price.currency)));
        if(order.fulfillment)row.append(element('p','Bryan’s prints · '+(statusText[order.fulfillment]||order.fulfillment)));
        if(order.labStatus)row.append(element('p','Lab prints · '+(statusText[order.labStatus]||order.labStatus)));
        if(order.tracking)row.append(element('p','Tracking '+order.tracking));
        if(order.paymentReview)row.append(element('p','Payment requires Studio review.'));
        if(['Open','Declined','StartFailed','Pending'].includes(order.status)&&reviewed!==order.id)
          row.append(button(order.status==='Pending'?'Resume checkout':'Continue to secure payment',()=>pay(order.id)));
        if(['Starting','Pending','Restricted'].includes(order.status))row.append(button('Check payment',()=>reconcile(order.id)));
        if(order.downloads.length>1)row.append(element('a','Download purchased photos (ZIP)',{href:orderPath+'/download',class:'text-button',download:''}));
        for(const version of order.downloads){
          const label=order.lines.find(line=>line.versionId===version)?.fileName||'photograph';
          row.append(element('a','Download '+label,{href:orderPath+'/download?version='+encodeURIComponent(version),class:'text-button',download:''}));
        }
        ordersNode.append(row);
      }
    }
    renderCart();
    renderOrders();
    if(new URL(location.href).searchParams.get('paymentReturn')==='1'){
      const pending=view.orders.find(order=>['Pending','Restricted'].includes(order.status));
      if(pending)reconcile(pending.id);
    }
    return record=>{
      if(!view.enabled||!eligible.has(record.item.versionId))return;
      const buy=button('Buy',()=>editPhoto(record.item));
      buy.className='private-gallery-buy';
      buy.setAttribute('aria-label','Buy '+record.item.fileName);
      record.card.append(buy);
    };
  }
  return {mount};
})();
