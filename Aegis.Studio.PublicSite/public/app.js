const staffGallery = location.pathname.match(/^\/staff-gallery\/([0-9a-f-]{36})\/$/i)?.[1];
const staffGrant = staffGallery ? new URLSearchParams(location.hash.slice(1)).get('grant') : null;
if(staffGrant)history.replaceState(null,'',location.pathname+'#galleries');
const linkedGallery = new URLSearchParams(location.search).get('gallery');
if(staffGallery)document.documentElement.setAttribute('data-private-gallery','');
if(!staffGallery && /^[0-9a-f-]{36}$/i.test(linkedGallery||''))sessionStorage.setItem('studio-requested-gallery',linkedGallery);

// Hash navigation keeps a single canonical instance of every service interface.
const pages = [...document.querySelectorAll('[data-page]')];
function showPage() {
  const requested = staffGallery || location.hash === '#photographs' ? 'galleries' : location.hash.slice(1);
  const active = pages.find(page => page.id === requested)?.id || 'home';
  for (const page of pages) page.hidden = page.id !== active;
  document.body.classList.toggle('private-gallery-page', active === 'galleries' && document.documentElement.hasAttribute('data-private-gallery'));
  for (const link of document.querySelectorAll('.topbar nav a')) {
    if (link.hash === '#' + active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (active === 'galleries' && document.body.classList.contains('private-gallery-page') && document.querySelector('#gallery-cover:not([hidden])')) return;
  document.title = active === 'home' ? 'Bryan’s Studios — More Than Photographs' :
    ({ booking: 'Book a Session', galleries: 'Client Galleries', workday: 'WorkDay' }[active] + ' — Bryan’s Studios');
}
showPage();
document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  document.getElementById('main-content').focus();
});
window.addEventListener('hashchange', () => {
  showPage();
  if(location.hash==='#photographs'){$('photographs').scrollIntoView();$('photographs').focus({preventScroll:true});return;}
  window.scrollTo({ top: 0, behavior: 'instant' });
  document.getElementById('main-content').focus({ preventScroll: true });
});

const $ = id => document.getElementById(id);
const state = { user: null };
async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) }, credentials: 'same-origin' });
  const contentType = response.headers.get('content-type') || '';
  if (!response.ok) {
    const details=contentType.includes('json')?await response.json():{};
    const message=details.message||'The gallery website could not complete this request.';
    throw Object.assign(new Error(details.correlationId?`${message} Reference ${details.correlationId}.`:message),
      {code:details.code,status:response.status,retryAfter:Number(response.headers.get('Retry-After'))||0});
  }
  return contentType.includes('json') ? response.json() : response;
}
function showAuth(user) {
  state.user=user;
  $('gallery-grid').replaceChildren();
  $('gallery-cover').hidden=true;
  $('gallery-navigation').hidden=true;
  $('gallery-empty').hidden=true;
  document.documentElement.toggleAttribute('data-private-gallery',Boolean(user?.staffPreview));
  showPage();
  $('sign-out').hidden=Boolean(user?.staffPreview);
  $('demo-checkout').hidden=true;
  $('gallery-store').hidden=true;
  if($('gallery-buy-dialog')?.open)$('gallery-buy-dialog').close();
  $('load-more-photos').hidden=true;
  $('client-gallery-picker').hidden=true;
  $('retry-gallery-list').hidden=true;
  $('gallery-proof-controls').hidden=true;
  $('gallery-proof-review').hidden=true;
  $('signed-out').hidden=Boolean(user);
  $('signed-in').hidden=!user;
  $('client-link-form').hidden=!user||Boolean(user.linked);
  if(!user)return;
  $('gallery-title').textContent='Your photographs';
  $('gallery-status').textContent=user.linked?'Loading your published galleries…':
    'Your identity is verified. Connect your Studio Client ID with a one-time proof from Bryan\'s Front Desk.';
  if(user.staffPreview){
    user.galleryReference=staffGallery;
    $('sign-out').hidden=true;
    void openGallery(staffGallery);
  }else if(user.linked)void loadClientGalleries();
}
async function openGallery(reference, checkoutRefresh = 0) {
  const user=state.user;
  const request=Symbol();
  state.galleryRequest=request;
  const current=()=>state.user===user&&user?.galleryReference===reference&&state.galleryRequest===request;
  const galleryApi=user.staffPreview?'/staff-gallery/'+reference+'/api':'/api/galleries/'+reference;
  const pagePath=galleryApi+'?limit=48';
  const grid=$('gallery-grid'), viewer=$('gallery-viewer'), more=$('load-more-photos'), status=$('gallery-status');
  if(viewer.open)viewer.close();
  document.documentElement.setAttribute('data-private-gallery','');
  showPage();
  status.textContent='Loading your photographs…';
  grid.replaceChildren();
  for(const id of ['gallery-cover','gallery-navigation','gallery-empty','demo-checkout','gallery-store','gallery-proof-controls','gallery-proof-review','load-more-photos'])
    $(id).hidden=true;

  try{
    const page=await api(pagePath,{signal:AbortSignal.timeout(15000)});
    if(!current())return;
    if (page.demoCheckoutPending && checkoutRefresh < 4)
      setTimeout(() => { if (current() && !viewer.open) void openGallery(reference, checkoutRefresh + 1); }, 4000);
    const media=(item,kind)=>galleryApi+'/items/'+encodeURIComponent(item.versionId)+'/'+kind;
    const allowedDownload=item=>!user.staffPreview&&(page.finalDeliveryAvailable||page.demoCheckout?.purchasedVersions.includes(item.versionId));
    $('gallery-title').textContent=page.title;
    document.title=page.title+' — Bryan’s Studios';
    const client=$('gallery-client'), date=$('gallery-date'), cover=$('gallery-cover-image');
    client.textContent=page.clientName||'';
    client.hidden=!page.clientName||page.title.toLocaleLowerCase().includes(page.clientName.toLocaleLowerCase());
    const dateValue=Date.parse(page.sessionDate);
    date.hidden=!Number.isFinite(dateValue);
    date.textContent=date.hidden?'':new Date(dateValue).toLocaleDateString('en-JM',{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'});
    cover.hidden=true;
    cover.removeAttribute('src');
    const coverItem=page.coverVersionId?{versionId:page.coverVersionId}:page.items[0];
    $('gallery-cover').dataset.position=page.coverPosition||'center';
    if(coverItem){
      cover.onload=()=>{if(current())cover.hidden=false;};
      cover.onerror=()=>{if(current())cover.hidden=true;};
      cover.src=media(coverItem,'preview');
    }
    $('gallery-cover').hidden=false;
    const archive=$('gallery-download');
    archive.href=galleryApi+'/download';
    archive.hidden=!page.finalDeliveryAvailable;
    $('gallery-navigation').hidden=false;
    const activity=[];
    if(page.staffPreview)activity.push('Staff Preview — Read Only');
    if(page.expiresAt)activity.push('Access ends '+new Date(page.expiresAt).toLocaleString('en-JM',{dateStyle:'medium',timeStyle:'short',timeZone:'America/Jamaica'})+' Jamaica time.');
    status.textContent=activity.join(' · ');
    const addToCart=page.demoCheckout?configureDemoCheckout(reference,page.demoCheckout,current):null;
    const records=[];
    let addBuyAction=null;
    if(page.galleryCommerce && !user.staffPreview && window.StudioGalleryCommerce){
      void window.StudioGalleryCommerce.mount({reference,request:api,current}).then(decorate=>{
        if(!current()||!decorate)return;
        addBuyAction=decorate;
        records.forEach(addBuyAction);
      }).catch(()=>{ /* Viewing remains available while the optional store is offline. */ });
    }
    const collections=new Set(page.collections||[]);
    const collection=$('gallery-collection'), favouriteToggle=$('gallery-favourites'), empty=$('gallery-empty');
    const photo=$('gallery-viewer-photo'), fav=$('gallery-viewer-favourite'), zoom=$('gallery-viewer-zoom');
    const play=$('gallery-viewer-play'), fullscreen=$('gallery-viewer-fullscreen');
    let onlyFavourites=false, cursor=page.nextCursor, loading=false, interval=null, active=null, opener=null;
    let touchX=null, touchY=null;
    collection.replaceChildren(new Option('All collections',''));
    let proof=page.proof;
    let selected=new Map(proof?.list.items.map(item=>[item.versionId,item]));
    let proofBusy=false, pendingList=null;
    const proofControls=$('gallery-proof-controls'), listPicker=$('gallery-proof-list');
    const nameForm=$('gallery-proof-name'), review=$('gallery-proof-review'), notePanel=$('gallery-viewer-note');
    const submitList=$('submit-selections'), receipt=$('selection-result'), history=$('gallery-proof-history');
    const proofPath=galleryApi+'/selections/lists';
    const activePath=()=>proofPath+'/'+encodeURIComponent(proof.list.id);
    const send=(path,method,value,headers)=>api(path,{method,body:JSON.stringify(value),headers});
    favouriteToggle.hidden=!proof;
    proofControls.hidden=!proof;
    nameForm.hidden=true;
    receipt.textContent='';

    function syncLists(){
      listPicker.replaceChildren(...proof.lists.map(list=>new Option(list.name,list.id)));
      listPicker.value=proof.list.id;
    }
    async function loadList(id){
      const updated=await api(proofPath+'/'+encodeURIComponent(id));
      if(!current())return;
      proof=updated;
      selected=new Map(proof.list.items.map(item=>[item.versionId,item]));
      syncLists();
      renderReview();
      renderViewerNote();
      if(active)syncFavourite(fav,active.item);
      updateGrid();
    }
    async function editProof(action,report=status){
      if(proofBusy||!proof)return;
      proofBusy=true;
      listPicker.disabled=true;
      report.textContent='';
      updateSubmission();
      try{await action();}
      catch(error){
        if(current()){
          if(error.code==='draft_changed')await loadList(proof.list.id).catch(()=>{});
          report.textContent=error.message;
        }
      }
      finally{
        if(current()){
          listPicker.value=proof.list.id;
          listPicker.disabled=false;
          proofBusy=false;
          updateSubmission();
        }
      }
    }
    function updateSubmission(){
      if(!proof)return;
      const submissions=proof.list.submissions;
      const sent=submissions[0];
      const unchanged=sent?.draftVersion===proof.list.draftVersion;
      submitList.hidden=!selected.size;
      submitList.disabled=proofBusy||unchanged;
      submitList.textContent=sent?(unchanged?'Revision '+sent.revision+' sent':'Send revision'):'Send list';
      history.hidden=!sent;
      history.querySelector('ol').replaceChildren(...submissions.map(item=>{
        const line=document.createElement('li');
        line.textContent=item.listName+' · Revision '+item.revision+' · '+new Date(item.submittedAt).toLocaleString()+
          (item.acknowledgedAt?' · Received by Studio':' · Awaiting Studio import');
        return line;
      }));
    }
    function noteEditor(item){
      const form=document.createElement('form');
      form.className='gallery-proof-note';
      const label=document.createElement('label'), input=document.createElement('textarea');
      label.textContent='Note for '+item.fileName;
      input.maxLength=2000;input.rows=2;input.value=item.note;
      label.append(input);
      const save=document.createElement('button'), message=document.createElement('span');
      save.type='submit';save.className='social-button';save.textContent='Save note';
      message.setAttribute('role','status');
      form.append(label,save,message);
      form.onsubmit=event=>{
        event.preventDefault();
        void editProof(async()=>{
          save.disabled=true;
          try{
            const updated=await send(activePath()+'/items/'+encodeURIComponent(item.versionId),'PUT',{note:input.value});
            if(!current())return;
            selected.set(item.versionId,{...item,note:updated.note});
            proof.list.draftVersion=updated.draftVersion;
            message.textContent='Note saved.';
            if(notePanel.contains(form))renderReview();
            else if(active?.item.versionId===item.versionId)renderViewerNote();
          }finally{save.disabled=false;}
        },message);
      };
      return form;
    }
    function renderViewerNote(){
      const item=selected.get(active?.item.versionId);
      notePanel.hidden=!item;
      if(!item)notePanel.open=false;
      else notePanel.querySelector('summary').textContent='Note in '+proof.list.name;
      notePanel.querySelector('div').replaceChildren(...(item?[noteEditor(item)]:[]));
    }
    function renderReview(){
      if(!proof)return;
      $('gallery-proof-title').textContent=proof.list.name;
      $('gallery-proof-items').replaceChildren(...[...selected.values()].map(item=>{
        const row=document.createElement('li');
        row.append(noteEditor(item));
        return row;
      }));
      updateSubmission();
    }
    function nameList(isNew){
      if(!proof||proofBusy)return;
      pendingList={create:isNew,id:isNew?crypto.randomUUID():proof.list.id};
      nameForm.elements.listName.value=isNew?'':proof.list.name;
      nameForm.hidden=false;
      nameForm.elements.listName.focus();
    }
    if(proof){
      syncLists();
      renderReview();
      listPicker.onchange=()=>{nameForm.hidden=true;receipt.textContent='';void editProof(()=>loadList(listPicker.value));};
      $('gallery-proof-new').onclick=()=>nameList(true);
      $('gallery-proof-rename').onclick=()=>nameList(false);
      $('gallery-proof-cancel').onclick=()=>{nameForm.hidden=true;listPicker.focus();};
      nameForm.onsubmit=event=>{
        event.preventDefault();
        if(!pendingList)return;
        const {create,id}=pendingList, name=nameForm.elements.listName.value;
        void editProof(async()=>{
          await send(create?proofPath:proofPath+'/'+encodeURIComponent(id),create?'POST':'PUT',{id,name});
          if(!current())return;
          nameForm.hidden=true;
          receipt.textContent='';
          collection.value='';
          if(create)onlyFavourites=false;
          await loadList(id);
          if(current())listPicker.focus();
        });
      };
      submitList.onclick=()=>void editProof(async()=>{
        const id=proof.list.id;
        const result=await send(activePath()+'/submit','POST',{draftVersion:proof.list.draftVersion},{'Idempotency-Key':crypto.randomUUID()});
        if(!current())return;
        receipt.textContent='Revision '+result.revision+' sent to Studio.';
        await loadList(id);
      },receipt);
    }

    function matches(record){
      return (!collection.value||record.item.collection===collection.value)&&(!onlyFavourites||selected.has(record.item.versionId));
    }
    function syncFavourite(button,item){
      const isSelected=selected.has(item.versionId);
      button.setAttribute('aria-pressed',String(isSelected));
      if(proof)button.setAttribute('aria-label',(isSelected?'Remove ':'Add ')+item.fileName+
        (isSelected?' from ':' to ')+proof.list.name);
      button.textContent=isSelected?'♥ Favourite':'♡ Favourite';
    }
    function updateGrid(){
      for(const record of records){
        record.card.hidden=!matches(record);
        if(record.favourite)syncFavourite(record.favourite,record.item);
      }
      const count=page.photoCount??(cursor?'':records.length);
      $('gallery-count').textContent=count===''?'':count;
      $('gallery-favourite-count').textContent=selected.size;
      review.hidden=!proof||!onlyFavourites;
      $('gallery-all').setAttribute('aria-pressed',String(!onlyFavourites&&!collection.value));
      favouriteToggle.setAttribute('aria-pressed',String(onlyFavourites));
      const visible=records.some(matches);
      $('gallery-slideshow').hidden=!visible;
      empty.hidden=visible;
      empty.textContent=cursor?'Load more photographs to see additional results.':
        onlyFavourites?'Select photographs to add them to your favourites.':'No photographs are available in this view.';
      more.hidden=!cursor;
      more.disabled=loading;
    }
    function toggleFavourite(item,button){
      void editProof(async()=>{
        button.disabled=true;
        try{
          const saved=await send(activePath()+'/items/'+encodeURIComponent(item.versionId),'PUT',{selected:!selected.has(item.versionId)});
          if(!current())return;
          if(saved.selected)selected.set(item.versionId,{versionId:item.versionId,fileName:item.fileName,note:saved.note});
          else selected.delete(item.versionId);
          proof.list.draftVersion=saved.draftVersion;
          if(active)syncFavourite(fav,active.item);
          renderViewerNote();
          renderReview();
          updateGrid();
        }finally{button.disabled=false;}
      },viewer.open?$('gallery-viewer-status'):status);
    }
    async function download(item){
      try{
        const file=await api(media(item,'download'));
        const link=document.createElement('a');
        link.href=URL.createObjectURL(await file.blob());
        link.download=item.fileName;
        link.click();
        setTimeout(()=>URL.revokeObjectURL(link.href),30000);
      }catch(error){$('gallery-viewer-status').textContent=error.message;}
    }
    function renderItems(items){
      for(const item of items){
        if(item.collection&&!collections.has(item.collection))collections.add(item.collection);
        const card=document.createElement('article');
        card.className='proof';
        const open=document.createElement('button'), image=document.createElement('img');
        open.type='button';
        open.className='private-gallery-open';
        open.setAttribute('aria-label','View photograph '+(records.length+1));
        image.alt='';
        image.loading=records.length<3?'eager':'lazy';
        image.decoding='async';
        image.src=media(item,'thumbnail');
        open.append(image);
        card.append(open);
        const record={item,card,open};
        open.onclick=()=>openViewer(record);
        image.onerror=()=>{
          open.classList.add('private-gallery-missing');
          image.remove();
          open.textContent='Photograph unavailable';
          open.disabled=true;
        };
        if(proof){
          const button=document.createElement('button');
          button.type='button';button.className='private-gallery-favourite';
          button.onclick=()=>toggleFavourite(item,button);
          record.favourite=button;
          card.append(button);
        }
        if(addToCart&&page.demoCheckout.eligibleVersions.includes(item.versionId)&&!page.demoCheckout.purchasedVersions.includes(item.versionId)){
          const add=document.createElement('input'), label=document.createElement('label');
          add.type='checkbox';label.className='purchase-photo';label.append(add,' Purchase photo');
          add.onchange=()=>addToCart(item.versionId,add.checked);
          card.append(label);
        }
        addBuyAction?.(record);
        records.push(record);
        grid.append(card);
      }
      for(const name of collections)if(!Array.from(collection.options).some(option=>option.value===name))collection.add(new Option(name,name));
      $('gallery-collections').hidden=collections.size===0;
    }
    function stopSlideshow(){
      clearInterval(interval);
      interval=null;
      play.setAttribute('aria-pressed','false');
      play.textContent='Slideshow';
    }
    function toggleSlideshow(){
      if(interval){stopSlideshow();return;}
      interval=setInterval(()=>void move(1,true),3500);
      play.setAttribute('aria-pressed','true');
      play.textContent='Pause slideshow';
    }
    function showPhotograph(record){
      const available=records.filter(matches), item=record.item, index=available.indexOf(record);
      active=record;
      $('gallery-viewer-count').textContent=(index<0?records.indexOf(record)+1:index+1)+' / '+available.length+(cursor?'+':'');
      $('gallery-viewer-prev').disabled=index<=0;
      $('gallery-viewer-next').disabled=index+1>=available.length&&!cursor;
      $('gallery-viewer-status').textContent='';
      photo.alt='Photograph '+(records.indexOf(record)+1);
      photo.classList.remove('zoomed');
      zoom.setAttribute('aria-pressed','false');
      photo.onerror=()=>{if(current()&&active===record)$('gallery-viewer-status').textContent='This photograph could not be displayed.';};
      photo.src=media(item,'preview');
      fav.hidden=!proof;
      syncFavourite(fav,item);
      notePanel.open=false;
      renderViewerNote();
      $('gallery-viewer-download').hidden=!allowedDownload(item);
    }
    function openViewer(record){
      opener=record.open;
      showPhotograph(record);
      viewer.showModal();
    }
    async function move(direction,loop=false){
      if(!active||!viewer.open||loading)return;
      const record=active;
      let available=records.filter(matches), index=available.indexOf(record), next=available[index+direction];
      if(!next&&direction>0&&cursor){
        await loadMore();
        if(!current()||!viewer.open||active!==record)return;
        available=records.filter(matches);
        index=available.indexOf(record);
        next=available[index+direction];
      }
      if(!next&&loop)next=available[0];
      if(next)showPhotograph(next);
    }
    async function loadMore(){
      if(!cursor||loading)return;
      loading=true;more.disabled=true;
      try{
        const next=await api(pagePath+'&after='+encodeURIComponent(cursor),{signal:AbortSignal.timeout(15000)});
        if(!current())return;
        cursor=next.nextCursor;
        renderItems(next.items);
      }catch(error){if(current())(viewer.open?$('gallery-viewer-status'):status).textContent=error.message;}
      finally{loading=false;if(current())updateGrid();}
    }
    $('gallery-all').onclick=()=>{collection.value='';onlyFavourites=false;updateGrid();};
    collection.onchange=()=>{onlyFavourites=false;updateGrid();};
    favouriteToggle.onclick=()=>{collection.value='';onlyFavourites=!onlyFavourites;updateGrid();};
    $('gallery-slideshow').onclick=()=>{const first=records.find(matches);if(first){openViewer(first);toggleSlideshow();}};
    $('gallery-viewer-close').onclick=()=>viewer.close();
    $('gallery-viewer-prev').onclick=()=>void move(-1);
    $('gallery-viewer-next').onclick=()=>void move(1);
    $('gallery-viewer-download').onclick=()=>{if(active&&allowedDownload(active.item))void download(active.item);};
    fav.onclick=()=>{if(active&&!user.staffPreview)void toggleFavourite(active.item,fav);};
    zoom.onclick=()=>zoom.setAttribute('aria-pressed',String(photo.classList.toggle('zoomed')));
    fullscreen.onclick=()=>{
      const expanded=viewer.toggleAttribute('data-expanded');
      fullscreen.setAttribute('aria-pressed',String(expanded));
      fullscreen.textContent=expanded?'Exit full screen':'Full screen';
    };
    play.onclick=toggleSlideshow;
    viewer.onkeydown=event=>{
      if(!event.target.matches('textarea,input,select')&&(event.key==='ArrowLeft'||event.key==='ArrowRight')){event.preventDefault();void move(event.key==='ArrowRight'?1:-1);}
    };
    photo.ontouchstart=event=>{touchX=event.touches[0].clientX;touchY=event.touches[0].clientY;};
    photo.ontouchend=event=>{
      if(touchX===null||photo.classList.contains('zoomed'))return;
      const dx=event.changedTouches[0].clientX-touchX, dy=event.changedTouches[0].clientY-touchY;
      if(Math.abs(dx)>50&&Math.abs(dx)>Math.abs(dy))void move(dx<0?1:-1);
      touchX=touchY=null;
    };
    viewer.onclose=()=>{
      stopSlideshow();
      if(viewer.hasAttribute('data-expanded'))fullscreen.click();
      photo.removeAttribute('src');active=null;renderViewerNote();
      if(!opener?.closest('article')?.hidden)opener?.focus();
      else $('gallery-favourites').focus();
    };
    more.onclick=loadMore;
    renderItems(page.items);
    updateGrid();
  }catch(error){
    if(!current())return;
    status.textContent=user.staffPreview?'This preview is unavailable. Open a new staff preview from Studio.':
      error.status===401?'Sign in again to open your photographs.':
      error.status===404?'This gallery is unavailable or its access has ended. Contact Bryan’s Studios if you still need access.':
      'The gallery website could not load your photographs. Contact Bryan’s Studios if the problem continues.';
    $('retry-gallery-list').hidden=Boolean(user.staffPreview)||error.status===404;
  }
}
function configureDemoCheckout(reference, checkout, current) {
  const panel = $('demo-checkout'), cartForm = $('demo-cart'), paymentForm = $('demo-payment');
  const status = $('demo-checkout-status'), totals = $('demo-order-totals');
  const review = cartForm.querySelector('button'), pay = paymentForm.querySelector('button[type=submit]');
  const cancel = $('demo-cancel'), scenario = paymentForm.elements.scenario;
  const path = '/api/galleries/' + reference + '/checkout';
  const cart = new Set();
  const pending = new Set(['AwaitingStudio','Processing','PendingVerification']);
  const messages = { AwaitingStudio:'Request recorded. Awaiting Studio confirmation…', AwaitingPayment:'Awaiting payment', Processing:'Processing payment…',
    PendingVerification:'Payment pending verification…', Declined:'Payment declined. Review your cart to try again.',
    Failed:'Payment failed. Review your cart to try again.', Cancelled:'Checkout cancelled.', Expired:'Checkout expired.' };
  const money = new Intl.NumberFormat('en-JM', {style:'currency',currency:'JMD',currencyDisplay:'code'});
  let order = checkout.openOrder, cartId = crypto.randomUUID();

  panel.hidden = false;
  cartForm.reset();
  paymentForm.reset();
  review.disabled = true;
  status.textContent = checkout.latestReceipt ? 'Payment verified. Receipt ' + checkout.latestReceipt + '.' : '';

  function display() {
    const open = order?.status === 'AwaitingPayment' || pending.has(order?.status);
    cartForm.hidden = open;
    paymentForm.hidden = !open;
    if (!order) return;
    if (order.status !== 'Captured') status.textContent = messages[order.status] ?? order.status;
    pay.disabled = cancel.disabled = scenario.disabled = order.status !== 'AwaitingPayment';
    totals.replaceChildren();
    if (order.status === 'AwaitingStudio') return;
    const amounts = [['Subtotal',order.original],['Discounts',order.discount],['Net subtotal',order.net],['Tax',order.tax]];
    for (const tax of order.taxes ?? []) {
      const label = tax.tax.rateName || tax.tax.categoryName;
      if (tax.taxAmount > 0 && label) amounts.push([label,tax.taxAmount]);
    }
    amounts.push(['Total',order.total]);
    for (const [name, value] of amounts) {
      const term = document.createElement('dt'), amount = document.createElement('dd');
      term.textContent = name;
      amount.textContent = money.format(value);
      totals.append(term, amount);
    }
  }

  async function update(next) {
    if (!current() || panel.hidden) return;
    order = next;
    display();
    if (order.status === 'Captured') {
      await openGallery(reference);
    } else if (pending.has(order.status)) {
      const id = order.id;
      setTimeout(async () => {
        if (!current() || panel.hidden || order?.id !== id) return;
        try { await update(await api(path + '/' + id, {signal:AbortSignal.timeout(10000)})); }
        catch (error) {
          if (!current()) return;
          status.textContent = 'Studio is temporarily unavailable. Checking payment again…';
          const delay = Math.max(2500, error.retryAfter * 1000 || 0);
          setTimeout(() => { if (current() && order?.id === id) void update(order); }, delay);
        }
      }, 1000);
    } else if (order.status !== 'AwaitingPayment') cartId = crypto.randomUUID();
  }

  cartForm.onsubmit = async event => {
    event.preventDefault();
    if (!cart.size || review.disabled) return;
    review.disabled = true;
    try {
      await update(await api(path, {method:'POST', body:JSON.stringify({
        id:cartId, versions:[...cart], coupon:cartForm.elements.coupon.value
      }),signal:AbortSignal.timeout(10000)}));
    } catch(error) { if (current()) status.textContent=error.message; }
    finally { if (current()) review.disabled = !cart.size; }
  };
  async function simulate(selected) {
    if (order?.status !== 'AwaitingPayment' || pay.disabled) return;
    pay.disabled = cancel.disabled = scenario.disabled = true;
    try { await update(await api(path + '/' + order.id, {method:'POST',body:JSON.stringify({scenario:selected}),
      signal:AbortSignal.timeout(10000)})); }
    catch(error) {
      if (!current()) return;
      status.textContent = error.message;
      pay.disabled = cancel.disabled = scenario.disabled = false;
    }
  }
  paymentForm.onsubmit = event => { event.preventDefault(); void simulate(scenario.value); };
  cancel.onclick = () => void simulate('cancelled');
  if (order) void update(order); else display();

  return (version, included) => {
    if (included) cart.add(version); else cart.delete(version);
    review.disabled = !cart.size;
    cartId = crypto.randomUUID();
  };
}

async function loadClientGalleries(){
  const user=state.user;
  if(!user?.linked)return;
  const status=$('gallery-status'),retry=$('retry-gallery-list'),picker=$('client-gallery-picker'),select=$('client-gallery-select');
  retry.hidden=true;
  picker.hidden=true;
  status.textContent='Loading your published galleries…';
  try{
    const {items}=await api('/api/client-galleries',{signal:AbortSignal.timeout(15000)});
    if(state.user!==user)return;
    select.replaceChildren(...items.map(item=>new Option(item.title,item.reference)));
    if(!items.length){
      user.galleryReference=null;
      $('gallery-title').textContent='Your photographs';
      $('gallery-grid').replaceChildren();
      $('gallery-proof-controls').hidden=true;
      $('gallery-proof-review').hidden=true;
      status.textContent='No galleries have been published for your account yet.';
      retry.hidden=false;
      return;
    }
    const requested=sessionStorage.getItem('studio-requested-gallery');
    sessionStorage.removeItem('studio-requested-gallery');
    const selected=items.find(item=>item.reference===(requested||user.galleryReference));
    if(requested&&!selected){
      select.selectedIndex=-1;
      picker.hidden=false;
      status.textContent='This gallery is unavailable for your account. Choose another gallery or contact the studio to check your access.';
      return;
    }
    const available=selected||items[0];
    user.galleryReference=select.value=available.reference;
    picker.hidden=items.length<2;
    await openGallery(available.reference);
  }catch{
    if(state.user!==user)return;
    status.textContent='Your galleries could not be loaded. Please try again.';
    retry.hidden=false;
  }
}
$('retry-gallery-list').onclick=()=>void loadClientGalleries();
document.getElementById('client-gallery-select').addEventListener('change',event=>{const reference=event.currentTarget.value;if(reference&&state.user){state.user.galleryReference=reference;openGallery(reference);}});

$('sign-out').addEventListener('click', async () => { await api('/api/logout', { method: 'POST', body: '{}' }); $('gallery-grid').replaceChildren(); showAuth(null); });
$('client-link-form').addEventListener('submit',async event=>{event.preventDefault();const form=event.currentTarget,button=form.querySelector('button[type=submit]'),result=$('client-link-result');button.disabled=true;result.textContent='';try{const code=new FormData(form).get('clientLinkCode').trim();await api('/api/v1/client-link-proofs/redeem',{method:'POST',body:JSON.stringify({code})});form.reset();const session=await api('/api/session');showAuth(session.user);result.textContent=session.user?.galleryReference?'Client connected. Your Studio galleries are shown below.':'Client connected. Galleries will appear here after Studio publishes them.';}catch(error){result.textContent=error.message;}finally{button.disabled=false;}});
document.getElementById('gallery-request-form').addEventListener('submit',async event=>{
  event.preventDefault();
  const form=event.currentTarget,button=form.querySelector('button[type=submit]'),result=document.getElementById('gallery-request-result');
  if(!form.reportValidity())return;
  const data=new FormData(form);
  const payload=Object.fromEntries(['clientName','clientEmail','telephone','bookingReference','notes'].map(name=>[name,String(data.get(name)||'').trim()]));
  // Retain the key across network failures so retrying cannot duplicate requests.
  const fingerprint=JSON.stringify(payload),prior=JSON.parse(sessionStorage.getItem('gallery-request-draft')||'null');
  const key=prior?.fingerprint===fingerprint?prior.key:crypto.randomUUID();
  sessionStorage.setItem('gallery-request-draft',JSON.stringify({fingerprint,key}));
  button.disabled=true;result.textContent='Submitting gallery request…';
  try{
    const response=await api('/api/gallery-requests',{method:'POST',headers:{'X-CSRF-Token':intakeCsrf,'Idempotency-Key':key},body:JSON.stringify(payload)});
    result.textContent='Request received. Reference: '+response.requestReference+'. Bryan\'s Front Desk will verify your identity before photographs are released.';
    sessionStorage.removeItem('gallery-request-draft');form.reset();
  }catch(error){result.textContent='Request could not be confirmed: '+error.message+'. Retry without changing the details.';}
  finally{button.disabled=false;}
});
async function startStaffPreview(){
  for(const link of document.querySelectorAll('.topbar a[href^="#"]:not(.skip-link), footer a[href^="#"]'))
    link.href='/'+link.hash;
  document.querySelector('.gallery-request').hidden=true;
  try{
    if(staffGrant)await api(location.pathname+'authorize',{method:'POST',body:JSON.stringify({token:staffGrant}),signal:AbortSignal.timeout(15000)});
    showAuth({name:'Staff',provider:'Studio',linked:true,staffPreview:true});
  }catch(error){
    $('signed-out').hidden=true;
    $('signed-in').hidden=false;
    $('sign-out').hidden=true;
    $('client-link-form').hidden=true;
    $('gallery-status').textContent=error.status===401
      ? 'This staff preview link is expired or has already been opened. Open a new preview from Studio.'
      : 'The reference site could not authorize this preview. Check the connection and open a new preview from Studio.';
  }
}

let intakeCsrf='';
try{intakeCsrf=(await api('/api/intake-session')).csrf;}catch{}
const bookingForm=$('booking-form');
const kindSelect=bookingForm.elements.intakeKind;
const rosterBox=document.createElement('details'),rosterTitle=document.createElement('summary'),rosterHost=document.createElement('div');rosterTitle.textContent='Subjects and roster (optional)';rosterBox.append(rosterTitle,rosterHost);bookingForm.insertBefore(rosterBox, bookingForm.querySelector('.submit-button'));
let draftReceipt=JSON.parse(sessionStorage.getItem('roster-draft')||'null'),draftData={};
if(draftReceipt)try{draftData=await api('/api/roster-drafts/'+draftReceipt.id,{headers:{'X-Intake-Token':draftReceipt.accessToken}});}catch(e){$('booking-result').hidden=false;$('booking-result').textContent='Could not restore saved roster: '+e.message;}
const publicRoster=StudioRosterEditor.open(rosterHost,{...draftData,readFile:async file=>{const data=new FormData();data.append('file',file);const r=await fetch('/api/roster-file',{method:'POST',body:data,headers:{'X-CSRF-Token':intakeCsrf}});if(!r.ok)throw Error((await r.json()).message);return StudioRosterEditor.csv((await r.json()).csv);},save:async value=>{
 const result=await api('/api/roster-drafts'+(draftReceipt?'/'+draftReceipt.id:''),{method:draftReceipt?'PUT':'POST',headers:{'X-CSRF-Token':intakeCsrf,...(draftReceipt?{'X-Intake-Token':draftReceipt.accessToken}:{})},body:JSON.stringify(value)});
 if(!draftReceipt){draftReceipt={id:result.id,accessToken:result.accessToken};sessionStorage.setItem('roster-draft',JSON.stringify(draftReceipt));}return result;
}});
const {locationCode:locationSelect,bookingDate:dateSelect,slotId:slotSelect}=bookingForm.elements;
const cards=$('booking-cards'),catalogNote=$('booking-catalog-note'),slotStatus=$('booking-slot-status');
let bookingCatalog=null,sessionById=new Map(),locationByCode=new Map(),selectedSessionId='';
let catalogTimer,catalogLoading=false,slotRequest=0;
const cardButtons=new Map();
const {money,render:renderBookingCard}=window.StudioBookingSessionCard;
const displayPrice=session=>session.effectivePriceMinor??session.priceMinor;
const legacyLocations=[{code:'BK',name:'Kings Plaza'},{code:'BE',name:'East Queen Street'}];

const hero=document.querySelector('.hero');
const heroImage=hero.querySelector('img');
const heroMobileImage=hero.querySelector('source');
const heroDefaultTitle=hero.querySelector('[data-hero-default]');
const heroHeadline=hero.querySelector('[data-hero-headline]');
const heroCaption=hero.querySelector('.hero-caption');
const heroBookingLink=hero.querySelector('a[href="#booking"]');
const heroDefaultImage={
 src:heroImage.getAttribute('src'),
 alt:heroImage.alt,
 mobile:heroMobileImage.getAttribute('srcset')
};
let heroRequest='', heroSessionId='';

function paintHomepageBanner(session) {
 const promotion=session?.promotion;
 heroSessionId=session?.id||'';
 if(promotion){
  heroMobileImage.removeAttribute('srcset');
  heroBookingLink.setAttribute('aria-label','Book '+session.name);
 }else{
  heroMobileImage.setAttribute('srcset',heroDefaultImage.mobile);
  heroBookingLink.removeAttribute('aria-label');
 }
 heroImage.src=promotion?.image.url||heroDefaultImage.src;
 heroImage.alt=promotion?.image.altText||heroDefaultImage.alt;
 heroHeadline.textContent=promotion?.headline||'';
 heroHeadline.hidden=!promotion;
 heroDefaultTitle.hidden=heroCaption.hidden=Boolean(promotion);
}

async function refreshHomepageBanner() {
 const session=[...sessionById.values()].find(({promotion})=>
  promotion?.homepageBanner && promotion.headline && promotion.image?.url);
 const key=session?JSON.stringify([session.id,session.name,session.promotion.headline,session.promotion.image]):'';
 if(key===heroRequest)return;
 heroRequest=key;
 if(!session){paintHomepageBanner();return;}

 // Keep the current photo visible until the replacement is ready.
 const image=new Image();
 image.src=session.promotion.image.url;
 try{await image.decode();}
 catch{
  if(heroRequest===key){heroRequest='';paintHomepageBanner();}
  return;
 }
 if(heroRequest===key)paintHomepageBanner(session);
}

heroBookingLink.addEventListener('click',event=>{
 if(event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
 const session=sessionById.get(heroSessionId);
 if(session)selectBookingSession(session,false);
});

function updateBookingStep(field, visible) {
 field.labels[0].hidden=!visible;
 field.disabled=!visible;
}

function updateBookingKind() {
 const isBooking=kindSelect.value==='Booking';
 $('booking-schedule').hidden=!isBooking;
 bookingForm.elements.clientEmail.required=isBooking;
 $('booking-form-title').textContent=isBooking?'Request a booking':'Send an inquiry';
 $('booking-submit-label').textContent=isBooking?'Send booking request':'Send inquiry';
 $('booking-confirmation-note').hidden=!isBooking;
 updateBookingLocations();
}

function updateBookingLocations() {
 const session=kindSelect.value==='Booking'?sessionById.get(selectedSessionId):null;
 const locations=(session?.locations||[]).map(code=>locationByCode.get(code)).filter(Boolean);
 const previous=locationSelect.value;
 locationSelect.replaceChildren(new Option('Choose a location',''),...locations.map(({code,name})=>new Option(name,code)));
 locationSelect.value=locations.some(location=>location.code===previous)?previous:'';
 updateBookingStep(locationSelect,locations.length>0);
 $('booking-selection').textContent=session
  ? [session.name, money(displayPrice(session),session.currency), session.depositMinor
      ? 'Deposit '+money(session.depositMinor,session.currency) : 'No deposit required',
      locations.length?'':'No studio locations are available for this session.'].filter(Boolean).join(' · ')
  : 'Choose a session above to see its studio locations.';
 for(const [id,button] of cardButtons)button.setAttribute('aria-pressed',String(session?.id===id));
 void refreshBookingSlots();
}

function selectBookingSession(session, focusOnForm = true) {
 if(selectedSessionId!==session.id){
  selectedSessionId=session.id;
  locationSelect.value='';
  dateSelect.value='';
 }
 kindSelect.value='Booking';
 updateBookingKind();
 if(!focusOnForm)return;
 if(locationSelect.disabled)kindSelect.focus();
 else locationSelect.focus();
}

function paintBookingCatalog() {
 sessionById=new Map((bookingCatalog?.sessionTypes||[]).filter(session=>session.active).map(session=>[session.id,session]));
 locationByCode=new Map((bookingCatalog?.locations??legacyLocations).map(location=>[location.code,location]));
 if(!sessionById.has(selectedSessionId))selectedSessionId='';
 const focused=[...cardButtons].find(([,button])=>button===document.activeElement)?.[0];
 cardButtons.clear();
 const rendered=[...sessionById.values()].map(session=>{
  const card=renderBookingCard(session,{
   locationName:code=>locationByCode.get(code)?.name,
   book:selectBookingSession,
   bookLabel:'Select session'
  });
  cardButtons.set(session.id,card.querySelector('.booking-card-action'));
  return card;
 });
 cards.replaceChildren(...rendered);
 cards.hidden=!rendered.length;
 kindSelect.options[0].disabled=cards.hidden;
 if(cards.hidden)kindSelect.value='Inquiry';
 updateBookingKind();
 if(focused)(cardButtons.get(focused)||kindSelect).focus();
}

async function refreshBookingSlots(){
 const request=++slotRequest;
 const session=sessionById.get(selectedSessionId),location=locationSelect.value;
 const hasLocation=!locationSelect.disabled&&Boolean(location);
 updateBookingStep(dateSelect,hasLocation);
 const day=dateSelect.value;
 updateBookingStep(slotSelect,false);
 slotSelect.replaceChildren();
 slotStatus.hidden=!(hasLocation&&day&&dateSelect.validity.valid);
 if(slotStatus.hidden)return;

 slotStatus.textContent='Loading Studio availability…';
 const revision=bookingCatalog.revision;
 try{
  const query=new URLSearchParams({from:day,to:day,locationCode:location,sessionTypeId:session.id});
  const result=await api('/api/v1/booking/availability?'+query);
  if(request!==slotRequest)return;
  if(result.catalogRevision!==revision)throw new Error('Studio availability changed. Please choose a date again.');
  slotStatus.textContent=result.slots.length?'':'No times are published for this date.';
  slotStatus.hidden=Boolean(result.slots.length);
  if(!result.slots.length)return;
  const formatTime=new Intl.DateTimeFormat('en-JM',{timeZone:'America/Jamaica',hour:'numeric',minute:'2-digit'});
  slotSelect.replaceChildren(new Option('Choose an available time',''),...result.slots.map(slot=>{
   const option=new Option(formatTime.format(new Date(slot.startsAt)),slot.id);
   option.dataset.startsAt=slot.startsAt;
   option.dataset.endsAt=slot.endsAt;
   return option;
  }));
  updateBookingStep(slotSelect,true);
 }catch(error){
  if(request!==slotRequest)return;
  slotStatus.textContent=error.message;
 }
}
async function loadBookingCatalog(){
 if(catalogLoading)return;
 catalogLoading=true;
 clearTimeout(catalogTimer);
 try{
  const previous=bookingCatalog;
  bookingCatalog=await api('/api/v1/booking/catalog');
  if(JSON.stringify(previous)!==JSON.stringify(bookingCatalog))paintBookingCatalog();
  void refreshHomepageBanner();
  catalogNote.textContent=sessionById.size?'':'Studio hasn’t published any sessions yet. You can send an inquiry below.';
  const change=Date.parse(bookingCatalog.nextPromotionChangeAt);
  catalogTimer=setTimeout(loadBookingCatalog,Number.isFinite(change)?Math.min(60000,Math.max(100,change-Date.now()+100)):60000);
 }catch{
  bookingCatalog=null;
  paintBookingCatalog();
  void refreshHomepageBanner();
  catalogNote.textContent='Studio session information is temporarily unavailable. You can still send an inquiry below.';
  catalogTimer=setTimeout(loadBookingCatalog,30000);
 }finally{catalogLoading=false;}
}
const jamaicaToday=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Jamaica',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
dateSelect.min=jamaicaToday;
kindSelect.addEventListener('change',updateBookingKind);
locationSelect.addEventListener('change',()=>{
 dateSelect.value='';
 void refreshBookingSlots();
});
dateSelect.addEventListener('change',refreshBookingSlots);
void loadBookingCatalog();
$('booking-form').addEventListener('submit',async event=>{
 event.preventDefault();const form=event.currentTarget,button=form.querySelector('button[type=submit]');button.disabled=true;
 try{
  const f=Object.fromEntries(new FormData(form)),isBooking=f.intakeKind==='Booking';
  const session=isBooking?sessionById.get(selectedSessionId):null;
  if(isBooking&&!session){
   (cardButtons.values().next().value||kindSelect).focus();
   throw new Error('Choose a session before sending a booking request.');
  }
  const slot=slotSelect.selectedOptions[0],payload={kind:f.intakeKind,clientName:f.clientName,clientEmail:f.clientEmail||'',clientPhone:f.clientPhone||'',sessionTypeId:session?.id||'',sessionType:session?.name||'',catalogRevision:bookingCatalog?.revision||0,slotId:f.slotId||'',locationCode:f.locationCode||'',notes:f.notes||'',timeZone:'America/Jamaica',roster:publicRoster.getRows()};
  if(isBooking&&(!slot?.dataset.startsAt||!slot.dataset.endsAt))throw new Error('Choose a time that Studio has published as available.');
  if(isBooking)payload.expectedPriceMinor=displayPrice(session);
  const encoded=JSON.stringify(payload);let draft=JSON.parse(sessionStorage.getItem('intake-submit')||'null');if(!draft||draft.body!==encoded){draft={key:crypto.randomUUID(),body:encoded};sessionStorage.setItem('intake-submit',JSON.stringify(draft));}
  const receipt=await api('/api/bookings',{method:'POST',headers:{'Idempotency-Key':draft.key,'X-CSRF-Token':intakeCsrf},body:draft.body});
  sessionStorage.setItem('intake-receipt',JSON.stringify(receipt));sessionStorage.removeItem('intake-submit');
  $('booking-result').hidden=false;$('booking-result').textContent=`Received — awaiting review.\nReference: ${receipt.intakeReference}\n${receipt.requiredDepositMinor?`Published deposit: ${money(receipt.requiredDepositMinor)} JMD.\n`:''}Saved on the website; awaiting Studio import. This does not confirm payment or final booking confirmation.`;
  $('track-form').hidden=false;
 }catch(e){if(e.code==='booking_price_changed'||e.code==='catalog_changed')await loadBookingCatalog();$('booking-result').hidden=false;$('booking-result').textContent=e.message;}finally{button.disabled=false;}
});
$('track-form').addEventListener('submit', async event => { event.preventDefault(); const reference = new FormData(event.currentTarget).get('reference').trim(); try { const result = await api(`/api/bookings/${encodeURIComponent(reference)}`,{headers:{'X-Intake-Token':JSON.parse(sessionStorage.getItem('intake-receipt')||'{}').accessToken||''}}); $('track-result').textContent = `Receipt: ${result.receiptStatus} · Studio: ${result.importStatus} · Review: ${result.reviewStatus||'Awaiting review'}`; } catch (error) { $('track-result').textContent = error.message; } });
if(staffGallery){
  await startStaffPreview();
}else{
  try { const session=await api('/api/session');showAuth(session.user); }
  catch { /* Booking and gallery-request forms remain visible if sign-in is unavailable. */ }
}



// Identity providers appear only after real client credentials are configured.
(async()=>{
 const links=document.getElementById('client-provider-links');
 if(!links)return;
 try{
  const reply=await api('/api/auth/providers');
  const names={microsoft:'Microsoft (Hotmail / Outlook)',facebook:'Facebook',yahoo:'Yahoo',google:'Google'};
  for(const name of reply.providers||[]){
   if(!names[name])continue;
   const link=document.createElement('a');link.className='social-button';
   link.href='/auth/'+encodeURIComponent(name);
   link.textContent='Continue with '+names[name];
   links.append(link);
  }
  if(!links.childElementCount)document.getElementById('auth-note').textContent='Secure client sign-in is not yet configured.';
 }catch{document.getElementById('auth-note').textContent='Secure sign-in is currently unavailable.';}
})();
