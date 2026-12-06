const {test}=require('node:test'),assert=require('node:assert/strict'),setup=require('./frontdesk-reception-fixture.cjs');
test('appointment selection updates customer workspace and preserves explicit job navigation',async t=>{const {w,fixture,render,settle}=setup(t);await render();await settle();assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,4);const row=w.document.querySelector('[data-fd-row-open="booking-arrived"]');row.click();await settle();assert.match(w.document.querySelector('.fd-selected-request').textContent,/Marcus Brown/);assert.equal(fixture.actions.length,0);w.document.querySelector('[data-fd-open-selected]').click();await settle();assert.equal(fixture.actions[0][1],'workspaces');assert.equal(fixture.actions[0][2].jobId,'arrived');});
test('customer financials and workflow details use the selected job and do not invent missing amounts',async t=>{const {w,render,settle}=setup(t);await render();await settle();const detail=w.document.querySelector('.fd-selected-request');assert.match(detail.textContent,/Total Amount.*\$10,000\.00.*Paid.*\$2,000\.00.*Balance Due.*\$8,000\.00/s);assert.match(detail.textContent,/Lisa Brown/);assert.match(detail.textContent,/Daniel/);w.document.querySelector('[data-fd-session-plan]').click();});
test('search keeps focus and filters reference, name and phone across appointment data',async t=>{const {w,render}=setup(t);await render();const input=w.document.querySelector('#frontDeskSearch');input.focus();input.value='2026-BR-000001';input.dispatchEvent(new w.Event('input'));assert.equal(w.document.activeElement,input);assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,1);assert.match(w.document.querySelector('.fd-appointment-scroll').textContent,/Marcus Brown/);});
test('late selected-job responses cannot replace a newer customer selection',async t=>{const {w,fixture,render,settle}=setup(t);let release;const pending=new Promise(resolve=>release=resolve);fixture.custom=async url=>{if(url==='/api/jobs/expected'){await pending;return fixture.jobs[0];}};await render();w.document.querySelector('[data-fd-row-open="booking-arrived"]').click();await settle();release();await settle();assert.match(w.document.querySelector('.fd-selected-request h2').textContent,/Marcus Brown/);});

test('unknown charges and published zero-price sessions are distinct',async t=>{
 const {w,fixture,render,settle}=setup(t);
 delete fixture.requests[0].request.priceSnapshot;
 await render();
 w.document.querySelector('[data-fd-row-open="booking-expected"]').click();
 await settle();
 const charge=()=>[...w.document.querySelectorAll('.fd-selected-request dt')].find(term=>term.textContent==='Total Amount').nextElementSibling.textContent;
 assert.equal(charge(),'Unavailable');
 fixture.requests[0].recordedDeposit=0;
 fixture.requests[0].request.priceSnapshot={priceMinor:0};
 w.fdTest.clearDetails();
 await render();
 w.document.querySelector('[data-fd-row-open="booking-expected"]').click();
 await settle();
 assert.match(charge(),/\$0\.00/);
});

test('bookings and jobs share inline notes and keep the existing note permissions',async t=>{
 const {w,fixture,render,settle}=setup(t);
 const notes=[{id:'older',body:'Check wardrobe',createdBy:'Lisa Brown'}],attempts=[];
 fixture.custom=(url,options)=>{
  if(url==='/api/jobs/expected/access')return {permissions:{viewJob:true,editJob:true,usePos:true}};
  if(url==='/api/jobs/expected/notes'){
   if(options?.method!=='POST')return [...notes];
   const note=JSON.parse(options.body);
   attempts.push(note);
   if(attempts.length===1)throw Error('Try again');
   notes.unshift({...note,createdBy:'Paul Notice'});
   return {id:note.id};
  }
 };
 await render();
 w.document.querySelector('[data-fd-row-open="booking-expected"]').click();
 await settle();
 const sidebar=()=>w.document.querySelector('.fd-selected-request');
 const tab=key=>sidebar().querySelector('[data-fd-appointment-tab="'+key+'"]');
 const visiblePanel=()=>sidebar().querySelector('[role="tabpanel"]:not([hidden])');
 assert.deepEqual([...sidebar().querySelectorAll('[role="tab"]')].map(item=>item.textContent),[
  'Payment Summary','Booking and session details','Client Galleries','Notes'
 ]);
 assert.equal(visiblePanel().id,'fd-panel-payment');
 assert.ok(sidebar().querySelector('.fd-arrival-progress').closest('[role="tabpanel"]')===null);
 assert.equal(sidebar().querySelector('[data-fd-booking-details-toggle], #fd-booking-details'),null);
 const overview=sidebar().querySelector('.fd-appointment-columns');
 assert.equal(overview.children.length,3);
 assert.ok(overview.querySelector('[aria-label="Dates and time"]'));
 tab('payment').dispatchEvent(new w.KeyboardEvent('keydown',{key:'ArrowRight',cancelable:true}));
 assert.equal(visiblePanel().id,'fd-panel-booking');
 assert.equal(w.document.activeElement,tab('booking'));
 assert.ok(visiblePanel().querySelector('[data-fd-session-plan]'));
 tab('booking').dispatchEvent(new w.KeyboardEvent('keydown',{key:'End',cancelable:true}));
 assert.equal(visiblePanel().id,'fd-panel-notes');
 w.fdTest.render();
 assert.equal(visiblePanel().id,'fd-panel-notes');
 const form=visiblePanel().querySelector('[data-fd-inline-note]');
 const saved=form.previousElementSibling,input=form.elements.body;
 assert.equal(saved.tabIndex,0);
 assert.equal(visiblePanel().lastElementChild,form.closest('.fd-context-notes'));
 assert.equal(saved.querySelector('.fd-note-author').textContent,'Lisa Brown');
 assert.match(saved.textContent,/Booking instructions.*Bring gown/s);
 assert.ok(sidebar().querySelector('.fd-context-subject [data-fd-open-selected]'));
 const enter=()=>input.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Enter',cancelable:true}));
 input.focus();
 input.value='Call before arrival';
 tab('galleries').click();
 assert.equal(visiblePanel().id,'fd-panel-galleries');
 tab('notes').click();
 assert.equal(input.value,'Call before arrival');
 input.focus();
 enter();
 await settle();
 assert.equal(input.value,'Call before arrival');
 assert.match(form.querySelector('[data-fd-note-status]').textContent,/Try again/);
 enter();
 await settle();
 assert.equal(attempts[1].id,attempts[0].id);
 assert.equal(saved.querySelector('p').textContent,'Call before arrival');
 assert.equal(saved.querySelector('.fd-note-author').textContent,'Paul Notice');
 assert.equal(input.value,'');
 assert.equal(w.document.activeElement,input);

 fixture.requests=fixture.requests.filter(booking=>!['expected','arrived'].includes(booking.jobId));
 await render();
 const type=w.document.querySelector('[data-fd-type]');
 type.value='jobs';
 type.dispatchEvent(new w.Event('change'));
 w.document.querySelector('[data-fd-row-open="job:expected"]').click();
 await settle();
 assert.equal(visiblePanel().id,'fd-panel-payment');
 tab('notes').click();
 assert.ok(visiblePanel().querySelector('[data-fd-inline-note]'));
 assert.match(sidebar().querySelector('[data-fd-saved-notes]').textContent,/Call before arrival/);
 w.document.querySelector('[data-fd-row-open="job:arrived"]').click();
 await settle();
 assert.equal(sidebar().querySelector('[data-fd-inline-note]'),null);
});
