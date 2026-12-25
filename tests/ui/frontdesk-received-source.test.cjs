const {test}=require('node:test'),assert=require('node:assert/strict'),setup=require('./frontdesk-reception-fixture.cjs');
const {readFileSync}=require('node:fs'),{join}=require('node:path');
function intake(fixture){fixture.intake=fixture.jobs.map((job,i)=>({jobId:job.id,conversationId:'cv-'+job.id,receivedAtUtc:`2026-11-0${i+1}T15:20:30Z`,source:['Website','Walk-In','Phone','Staff Entry'][i]}));fixture.intake.push({conversationId:'inquiry',jobId:null,receivedAtUtc:'2026-10-28T12:00:00Z',source:'Email'});}
function change(w,selector,value){const input=w.document.querySelector(selector);input.value=value;input.dispatchEvent(new w.Event('change'));}
test('The unified grid retains intake metadata and the Enquiries filter selects only enquiries',async t=>{
 const {w,fixture,render}=setup(t);intake(fixture);fixture.intake[0].receivedAtUtc='2026-11-03T03:20:30Z';await render();change(w,'[data-fd-type]','all');
 assert.equal(w.document.querySelectorAll('thead th').length,6);
 assert.equal(w.document.querySelector('thead [data-fd-type]').closest('th').nextElementSibling,w.document.querySelector('thead [data-fd-source]').closest('th'));
 assert.ok(w.document.querySelector('thead [data-fd-status]'));
 assert.ok(w.document.querySelector('thead [data-fd-sort=received]'));
 const row=w.document.querySelector('[data-fd-row-open="booking-expected"]');assert.equal(row.querySelector('time').textContent,'02 Nov 2026 10:20 PM');assert.match(row.querySelector('time').title,/22:20:30/);assert.equal(row.querySelector('.fd-type').textContent,'Appointment');assert.equal(row.querySelector('.fd-source').textContent,'Website');
 row.click();
 const received=[...w.document.querySelectorAll('.fd-selected-request dt')].find(term=>term.textContent==='Date received');
 assert.equal(received.nextElementSibling.querySelector('time').textContent,'02 Nov 2026 10:20 PM');
 assert.equal(received.nextElementSibling.querySelector('time').dateTime,'2026-11-03T03:20:30.000Z');
 const choices=[...w.document.querySelector('[data-fd-source]').options].map(x=>x.textContent);assert.deepEqual(choices,['All Sources','Website','Walk-In','Phone','Email','Staff Entry','WhatsApp']);
 change(w,'[data-fd-type]','enquiries');assert.deepEqual([...w.document.querySelectorAll('[data-fd-row-open]')].map(x=>x.dataset.fdRowOpen),['inquiry']);assert.ok(w.document.querySelector('time'));
 assert.equal(w.document.querySelector('tbody .fd-type').textContent,'Enquiry');
 assert.equal(w.document.querySelector('tbody .fd-source').textContent,'Email');
 assert.equal(w.document.querySelector('.fd-context-subject .fd-status-pill').textContent,'Email Enquiry');
 fixture.intake.find(entry=>entry.conversationId==='inquiry').source='Website';
 w.fdTest.render();
 assert.equal(w.document.querySelector('tbody .fd-type').textContent,'Enquiry');
 assert.equal(w.document.querySelector('tbody .fd-source').textContent,'Website');
 assert.equal(w.document.querySelector('.fd-context-subject .fd-status-pill').textContent,'Web Site Enquiry');
 change(w,'[data-fd-type]','all');assert.equal(w.document.querySelectorAll('tbody tr').length,5);
});
test('WhatsApp Source selects received WhatsApp enquiries in Front Desk',async t=>{
 const {w,fixture,render,settle}=setup(t);
 intake(fixture);
 fixture.enquiries.push({id:'wa',channel:'WhatsApp',subject:'WhatsApp · Customer',contactName:'Customer'});
 fixture.intake.push({conversationId:'wa',source:'WhatsApp',receivedAtUtc:'2026-10-29T14:00:00Z'});
 fixture.custom=url=>{
  if(url==='/api/conversations/wa')return {channel:'WhatsApp',messages:[
   {body:'Earlier enquiry',externalMessageId:'wamid.one'},
   {body:'Here is the reference',externalMessageId:'wamid.two'},
   {body:'An internal note',visibility:'Internal'}
  ]};
  if(url==='/api/conversations/wa/attachments')return [{id:'photo',fileName:'Image.jpg'}];
 };
 await render();
 change(w,'[data-fd-type]','enquiries');
 change(w,'[data-fd-source]','WhatsApp');
 await settle();
 assert.ok(fixture.calls.some(call=>call.url.includes('source=WhatsApp')));
 const rows=[...w.document.querySelectorAll('[data-fd-row-open]')];
 assert.deepEqual(rows.map(row=>row.dataset.fdRowOpen),['wa']);
 assert.equal(rows[0].querySelector('.fd-source').textContent,'WhatsApp');
 rows[0].click();
 await settle();
 const sidebar=w.document.querySelector('.fd-enquiry-panel');
 assert.equal(sidebar.querySelector('.fd-context-subject h3').textContent,'Enquiry · Customer');
 assert.equal(sidebar.querySelector('.fd-context-tags').textContent.trim(),'Enquiry');
 assert.match(sidebar.querySelector('.fd-message-body').textContent,/Here is the reference/);
 assert.equal(sidebar.querySelector('.studio-message-files a').getAttribute('href'),'/api/attachments/photo');
 assert.equal(sidebar.querySelector('[data-studio-attachment-name]').dataset.studioAttachmentName,'Image.jpg');
});
test('unknown metadata displays dashes without inventing a received or appointment date',async t=>{
 const {w,fixture,render}=setup(t);intake(fixture);fixture.intake[0].source='Unknown';fixture.intake[0].receivedAtUtc=null;await render();change(w,'[data-fd-type]','all');const row=w.document.querySelector('[data-fd-row-open="booking-expected"]');assert.equal(row.querySelector('.fd-received').textContent,'—');assert.equal(row.querySelector('.fd-type').textContent,'Appointment');assert.equal(row.querySelector('.fd-source').textContent,'—');assert.equal(w.document.querySelector('select option[value="Unknown"]'),null);
});
test('received date sorts globally in both directions and preserves explicit name order',async t=>{
 const {w,fixture,render,settle}=setup(t);intake(fixture);await render();change(w,'[data-fd-type]','all');assert.equal(w.document.querySelector('tbody tr').dataset.fdRowOpen,'booking-ready');
 w.document.querySelector('[data-fd-sort=received]').click();assert.equal(w.document.querySelector('tbody tr').dataset.fdRowOpen,'inquiry');assert.equal(w.document.querySelector('[data-fd-sort=received]').closest('th').getAttribute('aria-sort'),'ascending');
 w.document.querySelector('[data-fd-sort=name]').click();assert.match(w.document.querySelector('tbody tr').textContent,/Alicia/);
 change(w,'[data-fd-source]','Website');await settle();assert.equal(w.document.querySelector('[data-fd-sort=name]').closest('th').getAttribute('aria-sort'),'ascending');assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,1);
});
test('Source, received dates, search and record type combine while the sidebar shows the owner and due date',async t=>{
 const {w,fixture,render,settle}=setup(t);intake(fixture);
 w.StudioNextActions={mount:()=>{},load:async()=>{},peek:(kind,id)=>({assignedTo:id==='expected'?'Alex':'Other',dueAtUtc:'2020-01-01T00:00:00Z',action:{title:'Call client',reason:'Confirm details'}}),due:()=>({overdue:true,label:'Overdue'})};
 await render();change(w,'[data-fd-type]','all');change(w,'[data-fd-source]','Website');await settle();w.document.querySelector('[data-fd-received-period=day]').click();await settle();change(w,'[data-fd-received-anchor]','2026-11-01');await settle();
 const search=w.document.querySelector('#frontDeskSearch');search.value='Alicia';search.dispatchEvent(new w.Event('input'));
 assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,1);assert.match(w.document.querySelector('.fd-pagination').textContent,/of 1 records/);assert.match(w.document.querySelector('.fd-selected-request').textContent,/Alex/);assert.match(w.document.querySelector('.fd-selected-request').textContent,/Overdue/);assert.ok(fixture.calls.some(c=>c.url.includes('received=custom')&&c.url.includes('source=Website')&&c.url.includes('from=2026-11-01')));
 change(w,'[data-fd-type]','enquiries');assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,0);change(w,'[data-fd-type]','all');assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,1);
});
test('received sorting happens before pagination and filters reset the page and count',async t=>{
 const {w,fixture,render,settle}=setup(t);fixture.jobs=Array.from({length:65},(_,i)=>({id:'job-'+i,clientName:'Client '+i,title:'Job '+i,status:'Scheduled',eventDate:'2026-10-29',workspaceId:'w'}));fixture.requests=[];fixture.enquiries=[];fixture.intake=fixture.jobs.map((j,i)=>({jobId:j.id,conversationId:'c-'+i,source:i===64?'Phone':'Website',receivedAtUtc:new Date(Date.UTC(2020,0,1+i)).toISOString()}));
 await render();change(w,'[data-fd-type]','all');assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,50);assert.equal(w.document.querySelector('tbody tr').dataset.fdRowOpen,'job:job-64');assert.match(w.document.querySelector('.fd-pagination').textContent,/of 65 records/);
 w.document.querySelector('[data-fd-page="2"]').click();assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,15);assert.equal(w.document.querySelector('tbody tr').dataset.fdRowOpen,'job:job-14');change(w,'[data-fd-source]','Phone');await settle();assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,1);assert.match(w.document.querySelector('.fd-pagination').textContent,/Page 1 of 1/);
});
test('direct staff booking offers only supported sources and defaults to Staff Entry',async t=>{
 const {w,render}=setup(t);await render();change(w,'[data-fd-type]','all');w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};w.json=async()=>[];await w.openPendingBookingForm(null,null);const select=w.document.querySelector('dialog select[name="source"]');assert.deepEqual([...select.options].map(x=>x.value),['Website','Walk-In','Phone','Email','Staff Entry']);assert.equal(select.value,'Staff Entry');
});



test('Bookings and Jobs filters retain dated records of the requested kind',async t=>{
 const {w,fixture,render}=setup(t);
 fixture.requests=fixture.requests.filter(booking=>booking.jobId!=='ready');
 await render();
 change(w,'[data-fd-type]','bookings');
 assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,3);
 assert.ok(w.document.querySelector('[data-fd-row-open="booking-expected"]'));
 change(w,'[data-fd-type]','jobs');
 assert.deepEqual([...w.document.querySelectorAll('[data-fd-row-open]')].map(row=>row.dataset.fdRowOpen),['job:ready']);
});

test('changing intake filters leaves the grid available and ignores responses from older selections',async t=>{
 const {w,fixture,render,settle}=setup(t);
 intake(fixture);
 await render();
 await settle();
 change(w,'[data-fd-type]','all');
 let finishWebsite;
 fixture.custom=url=>{
  if(url.includes('source=Website'))return new Promise(resolve=>{finishWebsite=resolve;});
 };
 fixture.calls.length=0;
 const grid=()=>w.document.querySelector('.fd-appointment-scroll');
 const originalGrid=grid();
 change(w,'[data-fd-source]','Website');
 assert.equal(grid(),originalGrid);
 assert.match(w.document.querySelector('[data-fd-intake-status]').textContent,/Updating records/);
 change(w,'[data-fd-source]','Phone');
 await settle();
 assert.deepEqual([...grid().querySelectorAll('[data-fd-row-open]')].map(row=>row.dataset.fdRowOpen),['booking-photographer']);
 finishWebsite([fixture.intake[0]]);
 await settle();
 assert.deepEqual([...grid().querySelectorAll('[data-fd-row-open]')].map(row=>row.dataset.fdRowOpen),['booking-photographer']);
 assert.equal(w.document.querySelector('[data-fd-source]').value,'Phone');
 const gridRequests=fixture.calls.map(call=>call.url)
  .filter(url=>!url.startsWith('/api/jobs/')&&url!=='/api/finance/permissions'&&url!=='/api/messages/threads');
 assert.deepEqual(gridRequests,['/api/frontdesk/intake?received=any&source=Website','/api/frontdesk/intake?received=any&source=Phone']);
});

test('the initial grid, intake options, and next actions start loading together',async t=>{
 const {w,fixture,render,settle}=setup(t);
 let finishOptions,finishActions;
 fixture.custom=url=>{
  if(url==='/api/frontdesk/intake-options')return new Promise(resolve=>{finishOptions=resolve;});
 };
 w.StudioNextActions={load:()=>new Promise(resolve=>{finishActions=resolve;}),peek:()=>null,due:()=>null,mount:()=>{}};
 const loading=render();
 await settle();
 assert.equal(typeof finishOptions,'function');
 assert.equal(typeof finishActions,'function');
 assert.ok(fixture.calls.some(call=>call.url==='/api/jobs'));
 finishOptions({timeZone:'America/Jamaica'});
 finishActions();
 await loading;
 assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,4);
});

test('a failed intake filter preserves the displayed records and can be retried',async t=>{
 const {w,fixture,render,settle}=setup(t);
 intake(fixture);
 await render();
 fixture.custom=url=>{
  if(url.includes('source=Phone'))throw Error('Intake unavailable');
 };
 change(w,'[data-fd-source]','Phone');
 await settle();
 const status=w.document.querySelector('[data-fd-intake-status]');
 assert.match(status.textContent,/Showing the previous results/);
 assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,4);
 fixture.custom=null;
 status.querySelector('button').click();
 await settle();
 assert.equal(w.document.querySelector('[data-fd-intake-status]').hidden,true);
 assert.deepEqual([...w.document.querySelectorAll('[data-fd-row-open]')].map(row=>row.dataset.fdRowOpen),['booking-photographer']);
});

test('partial-load warnings survive filtering and clear after a successful retry',async t=>{
 const {w,fixture,render,settle}=setup(t);
 fixture.custom=url=>{if(url==='/api/accounts/invoices')throw Error('Invoices offline');};
 await render();
 const warning=()=>w.document.querySelector('.fd-load-warning');
 assert.match(warning().textContent,/Invoices offline/);
 const search=w.document.querySelector('#frontDeskSearch');
 search.value='Alicia';
 search.dispatchEvent(new w.Event('input'));
 assert.match(warning().textContent,/Invoices offline/);
 fixture.custom=null;
 warning().querySelector('[data-fd-load-retry]').click();
 await settle();
 assert.equal(warning(),null);
 assert.equal(w.document.querySelector('#frontDeskSearch').value,'Alicia');
});

test('global booking search selects the exact booking even on a later page',async t=>{
 const {w,fixture,render,settle}=setup(t);
 fixture.requests=Array.from({length:60},(_,index)=>({
  id:'booking-'+String(index).padStart(2,'0'),status:'Requested',
  request:{title:'Family portrait',clientName:'Customer '+index,eventDate:'2026-11-15',workspaceId:'w'}
 }));
 fixture.custom=url=>{if(url.endsWith('/subjects'))return [];};
 await render();
 change(w,'[data-fd-source]','Phone');
 await settle();
 w.document.body.insertAdjacentHTML('afterbegin','<form id="studioSearchForm"><input id="studioSearch" value="Family portrait"></form>');
 w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
 w.HTMLDialogElement.prototype.close=function(){this.open=false;};
 w.studioNavigate=(view,options)=>{
  assert.equal(view,'frontdesk');
  assert.equal(options.workspaceId,'');
  return w.showFrontDesk(options);
 };
 w.eval(readFileSync(join(__dirname,'../../Aegis.Studio.Web/wwwroot/studio-search.js'),'utf8'));
 await w.document.getElementById('studioSearchForm').onsubmit(new w.Event('submit'));
 await w.document.querySelector('[data-search-booking="booking-55"]').onclick();
 assert.equal(w.document.querySelector('[data-fd-type]').value,'bookings');
 assert.equal(w.document.querySelector('[data-fd-source]').value,'');
 assert.match(w.document.querySelector('.fd-pagination').textContent,/Page 2 of 2/);
 assert.equal(w.document.querySelector('tr[aria-selected="true"]').dataset.fdRowOpen,'booking-55');
 assert.match(w.document.querySelector('.fd-selected-request h2').textContent,/Customer 55/);
});
