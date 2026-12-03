const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const {JSDOM}=require('jsdom');
const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
function setup(scripts=['management.js']){
 const dom=new JSDOM('<main id="genericView"></main><div id="conversationView"></div>',{url:'https://studio.test',runScripts:'outside-only'}),w=dom.window;
 Object.assign(w,{genericView:w.document.getElementById('genericView'),conversationView:w.document.getElementById('conversationView'),activateNavigation(){},esc:s=>String(s??''),money:n=>'JMD '+Number(n).toLocaleString(),studioFirstName:s=>String(s),studioRememberPeople(){},alert(){}});
 w.ResizeObserver=class{observe(){}disconnect(){}};w.requestAnimationFrame=fn=>w.setTimeout(fn,0);
 ['studio-dialog.js','studio-message-card.js','studio-page.js','workload-overview.js',...scripts].forEach(s=>w.eval(fs.readFileSync(path.join(root,s),'utf8')));return w;
}
const date=new Date().toISOString();
const jobs=[{id:'job',workspaceId:'workspace',clientId:'client',title:'Wedding',clientName:'Carter',status:'Production',financialEvents:[{kind:'Charge',amount:100,createdAt:date},{kind:'Deposit',amount:30,createdAt:date},{kind:'Payment',amount:50,createdAt:date},{kind:'Refund',amount:-10,createdAt:date},{kind:'Discount',amount:-5,createdAt:date}]}];
function endpoints(w){w.json=async u=>u==='/api/jobs/access'?{job:{manageProduction:true}}:u==='/api/production/media-summary'?[{jobId:'job',collection:'Selects',assetCount:1,completedCount:0,approvedCount:1,thumbnailVersionIds:[]}]:u==='/api/jobs'?jobs:u==='/api/accounts/invoices'?[{id:'invoice',jobId:'job',invoiceNumber:'001',clientName:'Carter',totalAmount:95,status:'Issued'}]:u==='/api/photographers'?[{userName:'staff',displayName:'Staff',scheduleResourceId:'resource',isActive:true}]:u.startsWith('/api/schedule/entries')?[{id:'session',jobId:'job',title:'Wedding',startsAtUtc:date,endsAtUtc:date,resourceIds:['resource'],status:'Scheduled'}]:u.endsWith('/media')?{assets:[]}:u==='/api/auth/me'?{user:{userName:'staff',isAdministrator:true}}:u==='/api/workspaces'?[{id:'workspace',name:'Weddings'}]:u==='/api/schedule/resources'?[]:u.endsWith('/access')?{permissions:{manageProduction:true}}:[];}
test('Finance reconciles signed refunds and discounts with the job balance',async()=>{
 const w=setup();endpoints(w);assert.deepEqual(JSON.parse(JSON.stringify(w.studioFinancials(jobs[0]))),{charges:95,received:70,balance:25});await w.showAccounts();
 assert.match(w.genericView.textContent,/JMD 70/);assert.match(w.genericView.textContent,/JMD 25/);assert.deepEqual([...w.document.querySelectorAll('.studio-report-view')].map(view=>view.dataset.reportView),['daily','overview','transactions','completed','receivables','invoices']);assert.equal(w.document.querySelector('[data-report-target="daily"]').getAttribute('aria-current'),'page');
 let opened;w.openWorkspaceJob=async id=>opened=id;w.document.querySelector('[data-open-job]').click();assert.equal(opened,'job');
 const chart=w.studioRevenueChart([{kind:'Refund',amount:-100,createdAt:date}]);const fragment=new JSDOM(chart);assert.ok([...fragment.window.document.querySelectorAll('rect')].every(r=>Number(r.getAttribute('height'))>=0));
});
test('Management workload follows the same schedule resource IDs as Pipeline',async()=>{
 const w=setup();endpoints(w);w.pipelineStages=[['Production',['Production']]];await w.showManagement();assert.equal(w.document.querySelectorAll('.studio-report-view').length,4);assert.match(w.genericView.textContent,/Sessions & Staffing/);
 let route;w.studioNavigate=v=>route=v;w.document.querySelector('[data-stage]').click();assert.equal(route,'pipeline');assert.equal(w.pipelineSelectedStage,'Production');
});
test('Production navigation uses the canonical board and retires the legacy activity page',async()=>{
 const w=setup(['management.js','production.js']);let route;w.studioNavigate=async view=>{route=view;};
 await w.showProduction();assert.equal(route,'production');assert.equal(w.genericView.querySelector('tbody'),null);
 const source=fs.readFileSync(path.join(root,'production.js'),'utf8');assert.doesNotMatch(source,/async function showProduction\s*\(/);
});
test('folder ingest drains repeated directory batches and ignores non-photo files',async()=>{
 const w=setup(['media-production.js']);const file=name=>({isFile:true,file:done=>done({name,type:'image/jpeg'})});const batches=[[file('one.jpg')],[file('two.png'),file('notes.txt')],[]];
 const directory={isDirectory:true,createReader:()=>({readEntries:done=>done(batches.shift())})};const files=await w.studioDroppedPhotos({items:[{webkitGetAsEntry:()=>directory}],files:[]});assert.deepEqual(Array.from(files,f=>f.name),['one.jpg','two.png']);assert.equal(batches.length,0);
});

test('workspace editing navigates to its authoritative inline administration page',async()=>{
 const w=setup(['workspaces.js']),destinations=[];w.studioNavigate=async view=>destinations.push(view);
 await w.editWorkspace('workspace');assert.deepEqual(destinations,['workspace-management']);assert.equal(w.document.querySelector('dialog'),null);w.close();
});

test('Production QC displays the pinned source and records a rejection reason',async()=>{
 const w=setup(['media-production.js','production.js']);w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};w.HTMLDialogElement.prototype.close=function(){this.dispatchEvent(new w.Event('close'));};w.showProduction=async()=>{};const writes=[];w.prompt=()=>"Colour needs reprint";
 w.json=async(u,o)=>{if(o){writes.push(JSON.parse(o.body));return {};}if(u.endsWith('/order-lines'))return [];if(u.endsWith('/access'))return {permissions:{manageProduction:true}};return {quantity:3,completed:3,passed:0,total:1,rejected:writes.length,items:[{id:'item',sourceVersionId:'approved-v3',fileName:'Portrait.jpg',versionNumber:3,productCode:'PRINT-5X7',quantity:3,completedQuantity:3,qcState:writes.length?'Rejected':'Pending',qcReason:writes.length?'Colour needs reprint':null}]};};
 await w.openProductionItems({jobId:'job',id:'order',title:'Print order'});const link=w.document.querySelector('dialog a');assert.ok(link.href.endsWith('/approved-v3/content'));assert.match(link.textContent,/Approved v3/);await w.document.querySelector('[data-qc-reject]').onclick();assert.equal(writes[0].state,'Rejected');assert.equal(writes[0].reason,'Colour needs reprint');assert.match(w.document.querySelector('dialog').textContent,/Colour needs reprint/);w.close();
});

test('Finance filters signed records by method and staff without changing their balance',async()=>{
 const w=setup();endpoints(w);const read=w.json;
 w.json=async u=>u==='/api/jobs'?[{...jobs[0],financialEvents:[{kind:'Charge',amount:100,createdAt:date},{kind:'Payment',amount:70,createdAt:date,paymentMethod:'Cash',recordedBy:'Alice'},{kind:'Refund',amount:-10,createdAt:date,paymentMethod:'Card',recordedBy:'Bob'}]}]:read(u);
 await w.showAccounts();const method=w.document.querySelector('[data-finance-method]');method.value='Card';method.onchange();assert.match(w.document.querySelector('[data-finance-results]').textContent,/Refund/);assert.doesNotMatch(w.document.querySelector('[data-finance-results]').textContent,/Payment/);assert.match(w.document.querySelector('[data-reconcile]').textContent,/-10/);w.close();
});

test('Finance retains completed-job receivables and directs approval to Job Details',async()=>{
 const w=setup();endpoints(w);w.studioWorkflowCapabilities={finance:true};const read=w.json;
 w.json=async u=>u==='/api/finance/receivables'?[{jobId:'completed',title:'Delivered wedding',client:'Carter',stage:'Completed',decision:{balance:750,authorized:true},authorizations:[{payment_due_date:'2020-01-01',revoked_at_utc:null}]}]:read(u);
 await w.showAccounts();assert.match(w.genericView.textContent,/Delivered wedding/);assert.match(w.genericView.textContent,/Authorized/);assert.match(w.genericView.textContent,/Overdue/);
 let opened;w.openWorkspaceJob=async id=>opened=id;w.document.querySelector('[data-open-job="completed"]').click();assert.equal(opened,'completed');w.close();
});




test('Daily Finance uses Jamaica business dates, signed reversals, cashier and workspace grouping',async()=>{
 const w=setup();endpoints(w);const original=w.json;
 const day='2026-11-13';
 const sameDay=[{kind:'Payment',amount:200,createdAt:'2026-11-13T04:30:00Z',paymentMethod:'Cash',recordedBy:'Alice'}, // Nov 12, 23:30 Jamaica
  {kind:'Payment',amount:125,createdAt:'2026-11-13T12:00:00Z',paymentMethod:'Card',recordedBy:'Alice'},
  {kind:'Refund',amount:-25,createdAt:'2026-11-13T15:00:00Z',paymentMethod:'Card',recordedBy:'Bob'},
  {kind:'Deposit',amount:50,createdAt:'2026-11-13T18:00:00Z',recordedBy:'Bob'}];
 w.json=async u=>u==='/api/jobs'?[
  {...jobs[0],financialEvents:sameDay},
  {id:'other',title:'Other job',clientName:'Other client',workspaceId:'other-workspace',financialEvents:[{kind:'Payment',amount:1000,createdAt:'2026-11-13T17:00:00Z',paymentMethod:'Cash',recordedBy:'Other'}]}
 ]:u==='/api/workspaces'?[{id:'workspace',name:'Weddings'},{id:'other-workspace',name:'Other'}]:original(u);
 await w.showAccounts();
 assert.equal(w.document.querySelector('[data-report-target="daily"]').getAttribute('aria-current'),'page');
 const dateInput=w.document.querySelector('[data-daily-date]');dateInput.value=day;dateInput.onchange();
 const workspace=w.document.querySelector('[data-daily-workspace]');workspace.value='workspace';workspace.onchange();
 const result=w.document.querySelector('[data-daily-result]');
 assert.match(result.textContent,/JMD 150/); // net: 125 - 25 + 50
 assert.match(result.textContent,/Bob/);
 assert.match(result.textContent,/Receipt records/);
 assert.doesNotMatch(result.textContent,/Other client/);
 assert.doesNotMatch(result.textContent,/JMD 200/); // midnight UTC is previous Jamaica business date
 assert.match(result.textContent,/Receipts without payment method/);
 w.close();
});

test('Finance report sections show one focused report at a time',async()=>{
 const w=setup();endpoints(w);await w.showAccounts();
 const visible=()=>[...w.document.querySelectorAll('[data-report-view]')].filter(x=>!x.hidden);
 assert.equal(visible().length,1);assert.equal(visible()[0].dataset.reportView,'daily');
 w.document.querySelector('[data-report-target="invoices"]').click();
 assert.equal(visible().length,1);assert.equal(visible()[0].dataset.reportView,'invoices');
 assert.match(visible()[0].textContent,/Invoices/);w.close();
});
