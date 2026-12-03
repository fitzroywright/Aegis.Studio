const staffGallery = location.pathname.match(/^\/staff-gallery\/([0-9a-f-]{36})\/$/i)?.[1];
const staffGrant = staffGallery ? new URLSearchParams(location.hash.slice(1)).get('grant') : null;
if(staffGrant)history.replaceState(null,'',location.pathname+'#galleries');
const linkedGallery = new URLSearchParams(location.search).get('gallery');
if(!staffGallery && /^[0-9a-f-]{36}$/i.test(linkedGallery||''))sessionStorage.setItem('studio-requested-gallery',linkedGallery);

// Hash navigation keeps a single canonical instance of every service interface.
const pages = [...document.querySelectorAll('[data-page]')];
function showPage() {
  const requested = staffGallery ? 'galleries' : location.hash.slice(1);
  const active = pages.find(page => page.id === requested)?.id || 'home';
  for (const page of pages) page.hidden = page.id !== active;
  for (const link of document.querySelectorAll('.topbar nav a')) {
    if (link.hash === '#' + active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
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
  window.scrollTo({ top: 0, behavior: 'instant' });
  document.getElementById('main-content').focus({ preventScroll: true });
});

const $ = id => document.getElementById(id);
const state = { user: null, selected: new Set(), selectionKey: crypto.randomUUID() };
async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) }, credentials: 'same-origin' });
  const contentType = response.headers.get('content-type') || '';
  if (!response.ok) { let message = `Request failed (${response.status}).`; const details=contentType.includes('json')?await response.json():{}; throw Object.assign(new Error(details.message||message),{code:details.code,retryAfter:Number(response.headers.get('Retry-After')) || 0}); }
  return contentType.includes('json') ? response.json() : response;
}
function showAuth(user) {
  state.user=user;
  $('gallery-grid').replaceChildren();
  $('demo-checkout').hidden=true;
  $('load-more-photos').hidden=true;
  $('client-gallery-picker').hidden=true;
  $('retry-gallery-list').hidden=true;
  $('submit-selections').hidden=true;
  $('signed-out').hidden=Boolean(user);
  $('signed-in').hidden=!user;
  $('client-link-form').hidden=!user||Boolean(user.linked);
  if(!user)return;
  $('client-name').textContent=(user.name||'Client').split(' ')[0];
  $('gallery-title').textContent=user.provider+' · '+(user.email||'Verified identity');
  $('gallery-status').textContent=user.linked?'Loading your published galleries…':
    'Your identity is verified. Connect your Studio Client ID with a one-time proof from Bryan\'s Front Desk.';
  if(user.staffPreview){
    user.galleryReference=staffGallery;
    $('sign-out').hidden=true;
    void openGallery(staffGallery);
  }else if(user.linked)void loadClientGalleries();
}
async function openGallery(reference) {
  const user=state.user;
  const request = Symbol();
  state.galleryRequest = request;
  const current=()=>state.user===user&&user?.galleryReference===reference&&state.galleryRequest===request;
  const galleryApi = user.staffPreview ? `/staff-gallery/${reference}/api` : `/api/galleries/${reference}`;
  const pagePath = galleryApi+'?limit=48';
  $('gallery-status').textContent = 'Loading your private gallery…'; $('gallery-grid').replaceChildren(); state.selected.clear();
  $('submit-selections').hidden=true;
  $('demo-checkout').hidden=true;
  $('load-more-photos').hidden=true;
  try {
    const page=await api(pagePath,{signal:AbortSignal.timeout(15000)});
    if(!current())return;
    state.selected = new Set(page.selectedVersions ?? []);
    $('gallery-title').textContent = page.title;
    $('gallery-status').textContent = page.finalDeliveryAvailable ? 'Your finished photographs are ready.' : 'Your proofs are ready. Choose the photographs you love.';
    if(user.staffPreview)$('gallery-status').textContent='Studio staff preview · Read only';
    if ('demoCheckout' in page && !page.demoCheckout) $('gallery-status').textContent += ' Demo checkout is temporarily unavailable.';
    if (page.expiresAt) {
      const expiry = new Intl.DateTimeFormat(undefined, { dateStyle:'medium', timeStyle:'short', timeZone:'America/Jamaica' });
      $('gallery-status').textContent += ' Access ends ' + expiry.format(new Date(page.expiresAt)) + ' Jamaica time.';
    }
    const addToCart = page.demoCheckout ? configureDemoCheckout(reference, page.demoCheckout, current) : null;
    function renderItems(items) {
      for (const item of items) {
        const card = document.createElement('article'); card.className = 'proof';
        const image = document.createElement('img'); image.alt = item.fileName;
        image.loading = $('gallery-grid').childElementCount < 3 ? 'eager' : 'lazy';
        image.src = `${galleryApi}/items/${item.versionId}/thumbnail`;
        card.append(image); $('gallery-grid').append(card);
        if(user.staffPreview)continue;
        const select = document.createElement('button'); select.type = 'button'; select.textContent = item.selected ? 'Selected ✓' : 'Choose photo'; select.setAttribute('aria-pressed', String(item.selected));
        if (item.selected) state.selected.add(item.versionId);
        select.onclick = async () => {
          select.disabled = true; const selected = select.getAttribute('aria-pressed') !== 'true';
          try { await api(`/api/galleries/${reference}/selections/${item.versionId}`, { method: 'PUT', body: JSON.stringify({ selected }) }); select.setAttribute('aria-pressed', String(selected)); select.textContent = selected ? 'Selected ✓' : 'Choose photo'; if (selected) state.selected.add(item.versionId); else state.selected.delete(item.versionId); state.selectionKey = crypto.randomUUID(); $('submit-selections').hidden = state.selected.size === 0; }
          catch (error) { $('gallery-status').textContent = error.message; } finally { select.disabled = false; }
        };
        card.append(select);
        const purchased = page.demoCheckout?.purchasedVersions.includes(item.versionId);
        if (addToCart && page.demoCheckout.eligibleVersions.includes(item.versionId) && !purchased) {
          const add = document.createElement('input'); add.type='checkbox';
          const label = document.createElement('label'); label.className='purchase-photo';
          label.append(add, ' Purchase photo');
          add.onchange = () => addToCart(item.versionId, add.checked);
          card.append(label);
        }
        if (page.finalDeliveryAvailable || purchased) { const download = document.createElement('button'); download.type = 'button'; download.textContent = 'Download'; download.onclick = async () => { try { const file = await api(`/api/galleries/${reference}/items/${item.versionId}/download`); const link = document.createElement('a'); link.href = URL.createObjectURL(await file.blob()); link.download = item.fileName; link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 30000); } catch (error) { $('gallery-status').textContent = error.message; } }; card.append(download); }
      }
      $('submit-selections').hidden = state.selected.size === 0;
    }

    renderItems(page.items);
    const more = $('load-more-photos');
    let cursor = page.nextCursor;
    more.hidden = !cursor;
    more.disabled = false;
    more.onclick = async () => {
      if (!cursor || more.disabled) return;
      more.disabled = true;
      try {
        const next = await api(pagePath + '&after=' + encodeURIComponent(cursor), {signal:AbortSignal.timeout(15000)});
        if (!current()) return;
        renderItems(next.items);
        cursor = next.nextCursor;
        more.hidden = !cursor;
      } catch(error) { if (current()) $('gallery-status').textContent = error.message; }
      finally { if (current()) more.disabled = false; }
    };
  } catch {
    if(!current())return;
    $('gallery-status').textContent=user.staffPreview?'This preview is unavailable. Open a new staff preview from Studio.':'This gallery could not be loaded. Please try again.';
    $('retry-gallery-list').hidden=Boolean(user.staffPreview);
  }
}
function configureDemoCheckout(reference, checkout, current) {
  const panel = $('demo-checkout'), cartForm = $('demo-cart'), paymentForm = $('demo-payment');
  const status = $('demo-checkout-status'), totals = $('demo-order-totals');
  const review = cartForm.querySelector('button'), pay = paymentForm.querySelector('button[type=submit]');
  const cancel = $('demo-cancel'), scenario = paymentForm.elements.scenario;
  const path = '/api/galleries/' + reference + '/checkout';
  const cart = new Set();
  const pending = new Set(['Processing','PendingVerification']);
  const messages = { AwaitingPayment:'Awaiting payment', Processing:'Processing payment…',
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
      $('gallery-title').textContent=user.provider+' · '+(user.email||'Verified identity');
      $('gallery-grid').replaceChildren();
      $('submit-selections').hidden=true;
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
      status.textContent='This gallery is unavailable for your account. Choose another gallery below.';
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
const kindLabel=document.createElement('label');kindLabel.textContent='Request type';const kindSelect=document.createElement('select');kindSelect.name='intakeKind';kindSelect.append(new Option('Booking request','Booking'),new Option('Inquiry','Inquiry'));kindLabel.append(kindSelect);bookingForm.prepend(kindLabel);
const rosterBox=document.createElement('details'),rosterTitle=document.createElement('summary'),rosterHost=document.createElement('div');rosterTitle.textContent='Subjects and roster (optional)';rosterBox.append(rosterTitle,rosterHost);bookingForm.insertBefore(rosterBox, bookingForm.querySelector('.submit-button'));
let draftReceipt=JSON.parse(sessionStorage.getItem('roster-draft')||'null'),draftData={};
if(draftReceipt)try{draftData=await api('/api/roster-drafts/'+draftReceipt.id,{headers:{'X-Intake-Token':draftReceipt.accessToken}});}catch(e){$('booking-result').hidden=false;$('booking-result').textContent='Could not restore saved roster: '+e.message;}
const publicRoster=StudioRosterEditor.open(rosterHost,{...draftData,readFile:async file=>{const data=new FormData();data.append('file',file);const r=await fetch('/api/roster-file',{method:'POST',body:data,headers:{'X-CSRF-Token':intakeCsrf}});if(!r.ok)throw Error((await r.json()).message);return StudioRosterEditor.csv((await r.json()).csv);},save:async value=>{
 const result=await api('/api/roster-drafts'+(draftReceipt?'/'+draftReceipt.id:''),{method:draftReceipt?'PUT':'POST',headers:{'X-CSRF-Token':intakeCsrf,...(draftReceipt?{'X-Intake-Token':draftReceipt.accessToken}:{})},body:JSON.stringify(value)});
 if(!draftReceipt){draftReceipt={id:result.id,accessToken:result.accessToken};sessionStorage.setItem('roster-draft',JSON.stringify(draftReceipt));}return result;
}});
const sessionSelect=bookingForm.elements.sessionTypeId,locationSelect=bookingForm.elements.locationCode,dateSelect=bookingForm.elements.bookingDate,slotSelect=bookingForm.elements.slotId;
let bookingCatalog=null,sessionById=new Map(),catalogTimer,catalogLoading=false,slotRequest=0;
const {money,render:renderBookingCard}=window.StudioBookingSessionCard;
const displayPrice=session=>session.effectivePriceMinor??session.priceMinor;
const legacyLocations=[{code:'BK',name:'Kings Plaza'},{code:'BE',name:'East Queen Street'}];
function paintBookingCatalog(){
 const items=bookingCatalog.sessionTypes.filter(session=>session.active);
 const locations=(bookingCatalog.locations??legacyLocations).filter(location=>items.some(session=>session.locations.includes(location.code)));
 const locationName=code=>locations.find(location=>location.code===code)?.name;
 const selectedLocation=locationSelect.value,selectedSession=sessionSelect.value;
 locationSelect.replaceChildren(new Option('Choose a location',''),...locations.map(({code,name})=>new Option(name,code)));
 locationSelect.value=locations.some(x=>x.code===selectedLocation)?selectedLocation:'';
 renderSessionChoices();
 if(sessionById.has(selectedSession))sessionSelect.value=selectedSession;
 const book=session=>{
  kindSelect.value='Booking';kindSelect.onchange();
  if(!session.locations.includes(locationSelect.value))locationSelect.value=session.locations.length===1?session.locations[0]:'';
  renderSessionChoices();
  sessionSelect.value=session.id;
  void refreshBookingSlots();
  (locationSelect.value?dateSelect:locationSelect).focus();
 };
 const cards=$('booking-cards');
 cards.hidden=items.length===0;
 cards.replaceChildren(...items.map(session=>renderBookingCard(session,{locationName,book})));
}

function renderSessionChoices(){
 const selected=sessionSelect.value,location=locationSelect.value,items=(bookingCatalog?.sessionTypes||[]).filter(x=>x.active&&(!location||x.locations.includes(location)));
 sessionSelect.replaceChildren(new Option(items.length?'Choose a session':'No sessions published for this location',''));
 for(const item of items)sessionSelect.add(new Option(`${item.name} · ${money(displayPrice(item))}`,item.id));
 if(items.some(item=>item.id===selected))sessionSelect.value=selected;
 sessionById=new Map(items.map(x=>[x.id,x]));$('booking-price-note').textContent='';
}
async function refreshBookingSlots(){
 const request=++slotRequest;
 slotSelect.replaceChildren(new Option('Loading Studio availability…',''));
 const session=sessionById.get(sessionSelect.value),day=dateSelect.value,location=locationSelect.value;
 if(!session||!day||!location){slotSelect.replaceChildren(new Option('Choose a location, session and date first',''));$('booking-price-note').textContent=session?`Session price ${money(displayPrice(session))} · deposit ${money(session.depositMinor)}.`:'';return;}
 try{
  const query=new URLSearchParams({from:day,to:day,locationCode:location,sessionTypeId:session.id});const result=await api('/api/v1/booking/availability?'+query);
  if(request!==slotRequest)return;
  if(result.catalogRevision!==bookingCatalog.revision)throw new Error('Studio availability changed. Reload the booking page.');
  slotSelect.replaceChildren(new Option(result.slots.length?'Choose an available time':'No times are published for this date',''));
  for(const slot of result.slots){const start=new Date(slot.startsAt),label=new Intl.DateTimeFormat('en-JM',{timeZone:'America/Jamaica',hour:'numeric',minute:'2-digit'}).format(start);const option=new Option(label,slot.id);option.dataset.startsAt=slot.startsAt;option.dataset.endsAt=slot.endsAt;slotSelect.add(option);}
  $('booking-price-note').textContent=`Session price ${money(displayPrice(session))} · deposit ${money(session.depositMinor)}.`;
 }catch(error){if(request!==slotRequest)return;slotSelect.replaceChildren(new Option('Availability could not be loaded',''));$('booking-catalog-note').textContent=error.message;}
}
async function loadBookingCatalog(){
 if(catalogLoading)return;
 catalogLoading=true;
 clearTimeout(catalogTimer);
 try{
  const previous=bookingCatalog;
  bookingCatalog=await api('/api/v1/booking/catalog');
  if(JSON.stringify(previous)!==JSON.stringify(bookingCatalog)){
   paintBookingCatalog();
   if(previous && previous.revision!==bookingCatalog.revision)await refreshBookingSlots();
   else if(sessionById.has(sessionSelect.value)){
    const session=sessionById.get(sessionSelect.value);
    $('booking-price-note').textContent=`Session price ${money(displayPrice(session))} · deposit ${money(session.depositMinor)}.`;
   }
  }
  $('booking-catalog-note').textContent=bookingCatalog.revision?'Availability is confirmed by Studio.':'Studio has not published bookable sessions yet.';
  const change=Date.parse(bookingCatalog.nextPromotionChangeAt);
  catalogTimer=setTimeout(loadBookingCatalog,Number.isFinite(change)?Math.min(60000,Math.max(100,change-Date.now()+100)):60000);
 }catch(error){
  bookingCatalog=null;
  $('booking-cards').replaceChildren();$('booking-cards').hidden=true;
  $('booking-catalog-note').textContent='Studio session information is temporarily unavailable. '+error.message;
  sessionById.clear();sessionSelect.replaceChildren(new Option('Sessions unavailable',''));
  catalogTimer=setTimeout(loadBookingCatalog,30000);
 }finally{catalogLoading=false;}
}
const jamaicaToday=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Jamaica',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());dateSelect.min=jamaicaToday;
kindSelect.onchange=()=>{const booking=kindSelect.value==='Booking';for(const name of ['clientEmail','locationCode','sessionTypeId','bookingDate','slotId'])if(bookingForm.elements[name])bookingForm.elements[name].required=booking;};
locationSelect.addEventListener('change',()=>{renderSessionChoices();refreshBookingSlots();});
sessionSelect.addEventListener('change',refreshBookingSlots);dateSelect.addEventListener('change',refreshBookingSlots);
loadBookingCatalog();
$('booking-form').addEventListener('submit',async event=>{
 event.preventDefault();const form=event.currentTarget,button=form.querySelector('button[type=submit]');button.disabled=true;
 try{
  const f=Object.fromEntries(new FormData(form)),session=sessionById.get(f.sessionTypeId),slot=slotSelect.selectedOptions[0],payload={kind:f.intakeKind,clientName:f.clientName,clientEmail:f.clientEmail||'',clientPhone:f.clientPhone||'',sessionTypeId:f.sessionTypeId||'',sessionType:session?.name||'',catalogRevision:bookingCatalog?.revision||0,slotId:f.slotId||'',locationCode:f.locationCode||'',notes:f.notes||'',timeZone:'America/Jamaica',roster:publicRoster.getRows()};
  if(f.intakeKind==='Booking'&&(!slot?.dataset.startsAt||!slot.dataset.endsAt))throw new Error('Choose a time that Studio has published as available.');
  if(f.intakeKind==='Booking'&&session)payload.expectedPriceMinor=displayPrice(session);
  const encoded=JSON.stringify(payload);let draft=JSON.parse(sessionStorage.getItem('intake-submit')||'null');if(!draft||draft.body!==encoded){draft={key:crypto.randomUUID(),body:encoded};sessionStorage.setItem('intake-submit',JSON.stringify(draft));}
  const receipt=await api('/api/bookings',{method:'POST',headers:{'Idempotency-Key':draft.key,'X-CSRF-Token':intakeCsrf},body:draft.body});
  sessionStorage.setItem('intake-receipt',JSON.stringify(receipt));sessionStorage.removeItem('intake-submit');
  $('booking-result').hidden=false;$('booking-result').textContent=`Received — awaiting review.\nReference: ${receipt.intakeReference}\n${receipt.requiredDepositMinor?`Published deposit: ${money(receipt.requiredDepositMinor)} JMD.\n`:''}Saved on the website; awaiting Studio import. This does not confirm payment or final booking confirmation.`;
  $('track-form').hidden=false;
 }catch(e){if(e.code==='booking_price_changed'||e.code==='catalog_changed')await loadBookingCatalog();$('booking-result').hidden=false;$('booking-result').textContent=e.message;}finally{button.disabled=false;}
});
$('track-form').addEventListener('submit', async event => { event.preventDefault(); const reference = new FormData(event.currentTarget).get('reference').trim(); try { const result = await api(`/api/bookings/${encodeURIComponent(reference)}`,{headers:{'X-Intake-Token':JSON.parse(sessionStorage.getItem('intake-receipt')||'{}').accessToken||''}}); $('track-result').textContent = `Receipt: ${result.receiptStatus} · Studio: ${result.importStatus} · Review: ${result.reviewStatus||'Awaiting review'}`; } catch (error) { $('track-result').textContent = error.message; } });
$('submit-selections').addEventListener('click', async () => { const button = $('submit-selections'); button.disabled = true; try { const result = await api(`/api/galleries/${state.user.galleryReference}/selections/submit`, { method: 'POST', headers: { 'Idempotency-Key': state.selectionKey }, body: '{}' }); $('selection-result').textContent = `${result.versionIds.length} favourite(s) saved; awaiting Studio import.`; state.selectionKey = crypto.randomUUID(); } catch (error) { $('selection-result').textContent = error.message; } finally { button.disabled = false; } });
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
