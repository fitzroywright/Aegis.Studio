const {test}=require('node:test'),assert=require('node:assert/strict'),{JSDOM}=require('jsdom');
const readScript=require('./studio-script-fixture.cjs'),settle=()=>new Promise(resolve=>setImmediate(resolve));
function setup(t){
 const dom=new JSDOM('<body><main></main></body>',{url:'https://studio.test',runScripts:'outside-only'}),w=dom.window;t.after(()=>w.close());
 const fixture={calls:[],revision:7,failSave:false,failSessions:false,failHours:false};
 fixture.sessions=[{id:'portrait',name:'Portrait',description:'Family portrait session',durationMinutes:60,setupBufferMinutes:10,cleanupBufferMinutes:15,priceMinor:1250000,depositMinor:250000,currency:'JMD',locations:['BK','BE'],resourceRequirements:{Photographer:1,'Room-BK':1},isActive:true,isPublished:true,defaultWorkspaceId:'w'}];
 fixture.hours=[{locationCode:'BK',dayOfWeek:1,opensAt:'09:00',closesAt:'17:00',slotStepMinutes:30}];
 w.confirm=()=>true;w.HTMLElement.prototype.scrollIntoView=function(){};
 w.StudioPage={escape:value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))};
 w.studioDialog=(title,body)=>{const d=w.document.createElement('dialog');d.innerHTML=body;d.close=()=>d.remove();w.document.body.append(d);return d;};
 w.json=async(url,options)=>{
  fixture.calls.push({url,options});if(options?.method==='PATCH'){
   if(fixture.publishDelay)await fixture.publishDelay;if(fixture.failPublish)throw Error('Publication unavailable');
   const value=JSON.parse(options.body);if(value.expectedRevision!==fixture.revision)throw Error('Booking settings changed. Reload.');
   const row=fixture.sessions.find(item=>url.includes('/'+item.id+'/publication'));if(!row)throw Error('Save this service first');
   if(value.isPublished&&!row.isActive)throw Error('Activate and save this service first');
   row.isPublished=value.isPublished;return{revision:++fixture.revision,sessionType:JSON.parse(JSON.stringify(row))};
  }
  if(url.endsWith('/synchronization'))return {revision:fixture.revision,status:fixture.syncStatus??'Synchronized'};
  if(options?.method==='POST'&&url.includes('/promotion-media')){
   const id=new URL(url,w.location.href).searchParams.get('replace')||w.crypto.randomUUID();
   return {id,version:w.crypto.randomUUID()};
  }
  if(options?.method==='PUT'){
   if(fixture.saveDelay)await fixture.saveDelay;if(fixture.failSave)throw Error('Database unavailable');const value=JSON.parse(options.body);fixture.revision++;
   if(url.endsWith('/session-types/')){fixture.sessions=value;return{revision:fixture.revision,sessionTypes:value};}fixture.hours=value;return{revision:fixture.revision};
  }
  if(url.endsWith('/session-types/')){if(fixture.failSessions)throw Error('Catalog unavailable');return{revision:fixture.revision,sessionTypes:fixture.sessions};}
  if(url.endsWith('/hours')){if(fixture.failHours)throw Error('Hours unavailable');return fixture.hours;}
  if(url.endsWith('/workspaces'))return[{id:'w',name:'Portrait Team'}];if(url==='/api/schedule/resources')return[{resourceType:'Room-BK',isActive:true}];throw Error(url);
 };
 w.eval(readScript('booking-session-card.js'));
 w.eval(readScript('booking-sessions.js'));const host=w.document.querySelector('main');host.innerHTML=w.StudioBookingSessions.html();
 return{w,fixture,host,mount:()=>w.StudioBookingSessions.mount(host,()=>host.isConnected)};
}
function input(w,selector,value){const field=w.document.querySelector(selector);if(field.type==='checkbox')field.checked=value;else field.value=value;field.dispatchEvent(new w.Event('input',{bubbles:true}));return field;}
const writes=fixture=>fixture.calls.filter(call=>call.options?.method==='PUT');
test('session editor saves commercial fields without losing stable IDs or advanced settings',async t=>{
 const {w,fixture,mount}=setup(t);await mount();assert.equal(w.document.querySelectorAll('.booking-session-grid tbody tr').length,1);assert.equal(w.document.querySelector('[name=price]').value,'12500');assert.ok(w.document.querySelector('[data-booking-editor] textarea'));assert.equal(w.document.querySelector('dialog'),null);assert.equal(w.document.querySelector('[data-booking-save]').disabled,true);
 input(w,'[name=price]','13000.25');input(w,'[name=deposit]','3000.50');input(w,'[name=name]','Family Portrait');input(w,'[name=durationMinutes]','90');
 w.document.querySelector('[data-booking-save]').click();await settle();const body=JSON.parse(writes(fixture)[0].options.body);assert.equal(body[0].priceMinor,1300025);assert.equal(body[0].depositMinor,300050);assert.equal(body[0].id,'portrait');assert.equal(body[0].durationMinutes,90);assert.equal(body[0].isPublished,true);assert.equal(body[0].setupBufferMinutes,10);assert.equal(body[0].defaultWorkspaceId,'w');assert.equal(body[0].resourceRequirements['Room-BK'],1);assert.equal(body[0].price,undefined);assert.match(w.document.querySelector('[data-booking-status]').textContent,/saved in Studio/);
});
test('selected session details edit inline and preserve related edits',async t=>{
 const {w,fixture,mount}=setup(t);await mount();w.document.querySelector('[data-booking-details]').click();input(w,'[name=price]','15000');const form=w.document.querySelector('[data-booking-editor] form');assert.equal(form.elements.workspace.value,'w');
 input(w,'[name=description]','New description');input(w,'[name=setup]','20');input(w,'[name=cleanup]','25');input(w,'[data-resource-count]','2');
 assert.equal(w.document.querySelector('dialog'),null);assert.equal(writes(fixture).length,0);assert.equal(w.document.querySelector('[name=price]').value,'15000');
 form.onsubmit({preventDefault(){}});await settle();const row=JSON.parse(writes(fixture)[0].options.body)[0];assert.equal(row.setupBufferMinutes,20);assert.equal(row.cleanupBufferMinutes,25);assert.equal(row.resourceRequirements.Photographer,2);assert.equal(row.description,'New description');
});
test('online booking toggle saves just publication immediately and preserves unrelated drafts',async t=>{
 const {w,fixture,mount}=setup(t);await mount();input(w,'[name=price]','15000');
 input(w,'[data-field=isPublished]',false);await settle();
 const patch=fixture.calls.find(call=>call.options?.method==='PATCH');assert.ok(patch);
 assert.equal(patch.url,'/api/admin/public-booking/session-types/portrait/publication');assert.deepEqual(JSON.parse(patch.options.body),{isPublished:false,expectedRevision:7});
 assert.equal(fixture.sessions[0].priceMinor,1250000);assert.equal(fixture.sessions[0].isPublished,false);
 assert.equal(w.document.querySelector('[name=price]').value,'15000');assert.equal(w.document.querySelector('[data-field=isPublished]').checked,false);
 assert.equal(w.document.querySelector('[data-booking-save]').disabled,false);
 w.document.querySelector('[data-booking-save]').click();await settle();assert.equal(fixture.sessions[0].priceMinor,1500000);assert.equal(fixture.sessions[0].isPublished,false);
 input(w,'[data-field=isPublished]',true);await settle();assert.equal(fixture.sessions[0].isPublished,true);
 w.document.querySelector('[data-booking-reload]').click();await settle();assert.equal(w.document.querySelector('[data-field=isPublished]').checked,true);
});
test('online toggle failure restores the saved value, blocks duplicate writes and retains drafts',async t=>{
 const {w,fixture,mount}=setup(t);await mount();input(w,'[name=price]','14000');fixture.failPublish=true;
 let release;fixture.publishDelay=new Promise(resolve=>release=resolve);
 input(w,'[data-field=isPublished]',false);assert.equal(w.document.querySelector('[data-field=isPublished]').disabled,true);
 w.document.querySelector('[data-field=isPublished]').click();assert.equal(fixture.calls.filter(call=>call.options?.method==='PATCH').length,1);
 release();await settle();assert.equal(w.document.querySelector('[data-field=isPublished]').checked,true);assert.equal(w.document.querySelector('[name=price]').value,'14000');
 assert.match(w.document.querySelector('[data-booking-status]').textContent,/could not be confirmed/);
 fixture.failPublish=false;input(w,'[data-field=isPublished]',false);await settle();assert.equal(fixture.sessions[0].isPublished,false);
});
test('new services cannot pretend publication succeeded before their first save',async t=>{
 const {w,fixture,mount}=setup(t);await mount();w.document.querySelector('[data-booking-add]').click();
 const row=w.document.querySelectorAll('[data-booking-session]')[1],toggle=row.querySelector('[data-field=isPublished]');
 toggle.checked=true;toggle.dispatchEvent(new w.Event('input',{bubbles:true}));await settle();
 assert.equal(toggle.checked,false);assert.equal(fixture.calls.filter(call=>call.options?.method==='PATCH').length,0);
 assert.match(w.document.querySelector('[data-booking-status]').textContent,/Save this new service/);
});
test('category filter retains all sessions and inline cancel reverts the selected draft',async t=>{
 const {w,fixture,mount}=setup(t);await mount();input(w,'[name=category]','Portrait');input(w,'[name=price]','14000');input(w,'[name=description]','Temporary');
 w.document.querySelector('[data-details-cancel]').click();assert.equal(w.document.querySelector('[name=description]').value,'Family portrait session');assert.equal(w.document.querySelector('[name=price]').value,'12500');
 input(w,'[name=category]','Portrait');
 w.document.querySelector('[data-booking-add]').click();const rows=w.document.querySelectorAll('[data-booking-session]');const last=rows[1];assert.equal(last.getAttribute('aria-selected'),'true');input(w,'[name=name]','Graduation');input(w,'[name=category]','Graduation');
 const category=w.document.querySelector('[data-booking-category]');category.innerHTML+='<option value="Portrait">Portrait</option>';category.value='Portrait';category.dispatchEvent(new w.Event('change',{bubbles:true}));
 assert.equal(w.document.querySelectorAll('[data-booking-session]').length,1);w.document.querySelector('[data-booking-save]').click();await settle();assert.equal(fixture.sessions.length,2);assert.equal(fixture.sessions[0].category,'Portrait');
});
test('catalog and hours drafts survive tab changes and are saved independently',async t=>{
 const {w,fixture,mount}=setup(t);await mount();input(w,'[name=name]','Wedding');w.document.querySelector('[data-booking-tab=hours]').click();assert.equal(w.document.querySelector('[data-booking-save]').disabled,true);input(w,'[name=opensAt]','10:00').dispatchEvent(new w.Event('change',{bubbles:true}));w.document.querySelector('[data-booking-save]').click();await settle();assert.equal(writes(fixture)[0].url,'/api/admin/public-booking/hours');assert.equal(JSON.parse(writes(fixture)[0].options.body)[0].opensAt,'10:00');w.document.querySelector('[data-booking-tab=sessions]').click();assert.equal(w.document.querySelector('[name=name]').value,'Wedding');assert.equal(w.document.querySelector('[data-booking-save]').disabled,false);
});
test('invalid deposits and overlapping opening windows block writes',async t=>{
 const {w,fixture,mount}=setup(t);await mount();input(w,'[name=deposit]','99999');w.document.querySelector('[data-booking-save]').click();await settle();assert.equal(writes(fixture).length,0);assert.match(w.document.querySelector('[data-booking-status]').textContent,/deposit/);w.document.querySelector('[data-booking-tab=hours]').click();w.document.querySelector('[data-booking-add]').click();w.document.querySelector('[data-booking-save]').click();await settle();assert.equal(writes(fixture).length,0);assert.match(w.document.querySelector('[data-booking-status]').textContent,/overlap/);
});
test('failures preserve edits and prevent double-submit until a retry succeeds',async t=>{
 const {w,fixture,mount}=setup(t);await mount();input(w,'[name=name]','Draft');fixture.failSave=true;let release;fixture.saveDelay=new Promise(resolve=>release=resolve);const save=w.document.querySelector('[data-booking-save]');save.click();save.click();assert.equal(writes(fixture).length,1);release();await settle();assert.equal(w.document.querySelector('[name=name]').value,'Draft');assert.match(w.document.querySelector('[data-booking-status]').textContent,/Database unavailable/);assert.equal(save.disabled,false);fixture.failSave=false;save.click();await settle();assert.equal(writes(fixture).length,2);assert.equal(save.disabled,true);
});
test('failed catalog reads cannot be saved as an empty catalog while hours remain usable',async t=>{
 const {w,fixture,mount}=setup(t);fixture.failSessions=true;await mount();assert.match(w.document.querySelector('[data-booking-grid]').textContent,/could not be loaded/);assert.equal(w.document.querySelector('[data-booking-add]').disabled,true);assert.equal(w.document.querySelector('[data-booking-save]').disabled,true);w.document.querySelector('[data-booking-tab=hours]').click();assert.ok(w.document.querySelector('.booking-hours-week-table'));assert.equal(w.document.querySelector('[data-booking-add]').disabled,false);
});
test('adding, removing and filtering sessions preserves the other draft rows',async t=>{
 const {w,fixture,mount}=setup(t);await mount();w.document.querySelector('[data-booking-add]').click();const rows=w.document.querySelectorAll('[data-booking-session]');assert.equal(rows.length,2);assert.equal(rows[1].getAttribute('aria-selected'),'true');input(w,'[name=name]','Graduation');input(w,'[data-booking-search]','Graduation');assert.equal(w.document.querySelectorAll('[data-booking-session]').length,1);w.document.querySelector('[data-booking-save]').click();await settle();assert.equal(fixture.sessions.length,2);assert.equal(fixture.sessions[0].name,'Portrait');w.document.querySelector('[data-booking-remove]').click();assert.equal(writes(fixture).length,1);w.document.querySelector('[data-booking-save]').click();await settle();assert.equal(fixture.sessions.length,1);assert.equal(fixture.sessions[0].id,'portrait');
});
test('booking promotion edits, uploads, replacement, removal and preview share the session editor',async t=>{
 const {w,fixture,mount}=setup(t);await mount();
 const editor=()=>w.document.querySelector('[data-promotion]');
 editor().querySelector('summary').click();await settle();
 assert.match(editor().querySelector('[data-promotion-status]').textContent,/Synchronized/);
 input(w,'[name=promotionHeadline]','Winter portrait offer');
 input(w,'[name=promotionDescription]','<img onerror=alert(1)>');
 input(w,'[name=promotionInclusions]','Two retouched portraits\nA print');
 input(w,'[name=promotionStart]','2026-12-01T09:30');
 input(w,'[name=promotionEnd]','2026-12-10T17:30');
 input(w,'[name=promotionPrice]','10000');
 input(w,'[name=promotionOrder]','0');
 input(w,'[name=promotionFeatured]',true);
 input(w,'[name=promotionHomepageBanner]',true);
 const upload=async (kind,name,type)=>{
  const picker=editor().querySelector('[data-kind="'+kind+'"] input[type=file]');
  Object.defineProperty(picker,'files',{value:[new w.File(['content'],name,{type})]});
  picker.dispatchEvent(new w.Event('change',{bubbles:true}));await settle();
 };
 await upload('image','cover.png','image/png');
 input(w,'[data-kind=image] [data-promotion-alt]','Family facing the camera');
 const initialUrl=editor().querySelector('[data-kind=image] img').src;
 await upload('image','replacement.webp','image/webp');
 assert.notEqual(editor().querySelector('[data-kind=image] img').src,initialUrl);
 assert.match(fixture.calls.filter(call=>call.options?.method==='POST').at(-1).url,/\?replace=/);
 await upload('samples','sample.jpg','image/jpeg');
 input(w,'[data-kind=samples] [data-promotion-alt]','An example portrait');
 await upload('audio','spot.mp3','audio/mpeg');
 input(w,'[name=promotionTranscript]','Welcome to the Studio.');
 editor().querySelector('[data-promotion-preview] summary').click();await settle();
 const preview=editor().querySelector('.booking-session-card');
 assert.equal(preview.querySelector('h3').textContent,'Winter portrait offer');
 assert.ok(preview.classList.contains('is-featured'));
 assert.equal(preview.querySelector('img[onerror]'),null);
 assert.ok(preview.textContent.includes('<img onerror=alert(1)>'));
 assert.ok(preview.textContent.includes('Welcome to the Studio.'));
 assert.equal(preview.querySelector('audio').autoplay,false);
 assert.equal(preview.querySelector('img').alt,'Family facing the camera');
 assert.equal(w.document.querySelector('dialog'),null);
 editor().querySelector('[data-kind=samples] [data-promotion-remove]').click();
 w.document.querySelector('[data-booking-editor] [type=submit]').click();
 await settle();
 const {promotion}=fixture.sessions[0];
 assert.equal(promotion.priceMinor,1000000);
 assert.equal(promotion.displayOrder,0);
 assert.equal(promotion.homepageBanner,true);
 assert.equal(promotion.startsAt,'2026-12-01T14:30:00.000Z');
 assert.equal(promotion.endsAt,'2026-12-10T22:30:00.000Z');
 assert.deepEqual(promotion.inclusions,['Two retouched portraits','A print']);
 assert.equal(promotion.samples.length,0);
 assert.equal(promotion.image.altText,'Family facing the camera');
 assert.ok(promotion.audio.version);
 assert.equal(writes(fixture)[0].options.headers['If-Match'],'7');
});

test('customer card renders existing session fields when no advertising is present',t=>{
 const {w,fixture}=setup(t);
 const card=w.StudioBookingSessionCard.render(fixture.sessions[0],{locationName:()=> 'Studio',book(){}});
 assert.equal(card.querySelector('h3').textContent,'Portrait');
 assert.match(card.textContent,/Regular session|Family portrait session/);
 assert.match(card.textContent,/60 min.*Studio/);
 assert.match(card.textContent,/Deposit/);
 assert.equal(card.querySelector('audio,img,del'),null);
 assert.equal(card.querySelector('button').textContent,'Book Now');
});
