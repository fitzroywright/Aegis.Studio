const fs=require('node:fs'),path=require('node:path'),{JSDOM}=require('jsdom');
const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
module.exports=function setup(t){
 const dom=new JSDOM('<body data-studio-view="frontdesk"><section id="conversationView"></section><main id="genericView"></main><span id="studioFooterRate"></span></body>',{url:'https://studio.test',runScripts:'outside-only',pretendToBeVisual:true}),w=dom.window;t.after(()=>w.close());
 const fixture={calls:[],actions:[],failReception:false,failDetail:false,role:true};
 fixture.now='2026-10-29T13:30:00Z';
 w.Date=class extends w.Date {
  constructor(...args){super(...(args.length?args:[fixture.now]));}
  static now(){return this.parse(fixture.now);}
 };
 const keys=['expected','arrived','photographer','ready'];
 fixture.jobs=keys.map((key,i)=>({id:key,clientId:'client-'+key,clientName:['Alicia Campbell','Marcus Brown','Nicole Williams','Devon Reid'][i],title:'Portrait '+key,status:key==='expected'||key==='arrived'?'Scheduled':key==='photographer'?'Photography In Progress':'Awaiting Upload',eventDate:'2026-10-29',workspaceId:'w',financialEvents:[{kind:'Deposit',amount:2000}]}));
 fixture.clients=fixture.jobs.map(j=>({id:j.clientId,displayName:j.clientName,email:j.id+'@example.com',phone:'8765550000'}));
 fixture.requests=fixture.jobs.map((job,i)=>({id:'booking-'+job.id,jobId:job.id,status:'Confirmed',recordedDeposit:2000,intakeReference:'2026-BR-00000'+i,request:{clientId:job.clientId,clientName:job.clientName,clientEmail:job.id+'@example.com',title:job.title,eventDate:'2026-10-29',location:'BK',startsAtUtc:'2026-10-29T'+String(14+i).padStart(2,'0')+':00:00Z',requiredDeposit:2000,priceSnapshot:{priceMinor:1000000},notes:'Bring gown'}}));
 const visit={businessDate:'2026-10-29',sessionCount:1,completedSessions:0,photographers:2,canRecord:true};
 fixture.reception=[
  {...visit,jobId:'expected',stage:'Expected'},
  {...visit,jobId:'arrived',stage:'Arrived',arrivedAtUtc:'2026-10-29T13:04:00Z'},
  {...visit,jobId:'photographer',stage:'Photography In Progress',startedAtUtc:'2026-10-29T13:00:00Z',canComplete:true},
  {...visit,jobId:'ready',stage:'Ready to Leave',startedAtUtc:'2026-10-29T12:00:00Z',finishedAtUtc:'2026-10-29T13:00:00Z',completedSessions:1}
 ];
 fixture.enquiries=[{id:'inquiry',contactName:'New Client',subject:'Wedding quote',contactAddress:'new@example.com',createdAtUtc:'2026-10-29T12:00:00Z',channel:'Email'}];
 Object.assign(w,{genericView:w.document.querySelector('main'),conversationView:w.document.querySelector('#conversationView'),esc:v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),money:n=>'J$'+Number(n).toLocaleString('en-US'),studioFinancials:()=>({charges:10000,received:2000,balance:8000}),alert:message=>fixture.actions.push(['alert',message]),studioFirstName:x=>x.displayName||x.userName||x,confirm:()=>true});
 w.json=async(url,options)=>{fixture.calls.push({url,options});if(fixture.custom){const value=await fixture.custom(url,options);if(value!==undefined)return value;}
 if(url==='/api/frontdesk/intake-options')return{sources:['Website','Walk-In','Phone','Email','Staff Entry','WhatsApp'],timeZone:fixture.timeZone||'America/Jamaica'};
 if(url.startsWith('/api/frontdesk/intake?')){const query=new URL(url,'https://studio.test').searchParams;return (fixture.intake||[]).filter(item=>!query.get('source')||item.source===query.get('source')).filter(item=>!query.get('from')||item.receivedAtUtc&&item.receivedAtUtc.slice(0,10)>=query.get('from')).filter(item=>!query.get('to')||item.receivedAtUtc&&item.receivedAtUtc.slice(0,10)<=query.get('to'));}
 if(url==='/api/auth/me')return{user:{isAdministrator:fixture.role}};if(url==='/api/security/global-role-me')return{frontDesk:fixture.role};if(url==='/api/jobs')return fixture.jobs;if(url==='/api/frontdesk/booking-requests')return fixture.requests;if(url==='/api/frontdesk/enquiries')return fixture.enquiries;if(url==='/api/frontdesk/workspaces')return[{id:'w',name:'Photography'}];if(url==='/api/frontdesk/clients')return fixture.clients;if(url.startsWith('/api/schedule/entries?'))return[];if(url.startsWith('/api/frontdesk/reception?')){if(fixture.failReception)throw Error('Reception offline');return fixture.reception;}if(url==='/api/accounts/invoices'||url.includes('gallery-access-requests'))return[];
 const job=fixture.jobs.find(j=>url==='/api/jobs/'+j.id);if(job){if(fixture.failDetail)throw Error('Details offline');return job;}
 if(url.endsWith('/payment-summary')){
  const id=url.split('/')[3],booking=fixture.requests.find(b=>b.jobId===id);
  if(!booking)return null;
  const total=booking.request.priceSnapshot?.priceMinor;
  return {currency:'JMD',totalCharges:total==null?null:total/100,paid:booking.recordedDeposit||0,
   balance:total==null?null:Math.max(0,total/100-(booking.recordedDeposit||0)),
   requiredDeposit:booking.request.requiredDeposit,depositPaid:booking.recordedDeposit,depositOutstanding:Math.max(0,(booking.request.requiredDeposit||0)-(booking.recordedDeposit||0))};
 }
 if(url.endsWith('/access'))return {permissions:{viewFinancials:true,usePos:true,refundVoidPos:true}};
 if(url.endsWith('/connected-workflow'))return{canManage:true,data:{owner:'Lisa Brown',sessions:[{crew:[{user_name:'Daniel'}]}]}};if(url.endsWith('/session-plan'))return[{name:'Alicia Campbell',isSystem:false}];if(url.endsWith('/operations/audit'))return[{action:'FrontDeskCheckIn',detail:'Client checked in',createdAtUtc:'2026-10-29T13:04:00Z'}];if(url.endsWith('/check-in'))return{};throw Error('Unexpected '+url);};
 for(const file of ['studio-dialog.js','studio-payment.js','commercial-finance.js','studio-whatsapp-reply.js','studio-conversation.js'])w.eval(fs.readFileSync(path.join(root,file),'utf8'));
 w.studioNavigate=async(view,options)=>fixture.actions.push(['navigate',view,options]);w.studioLaunchNewBooking=async()=>fixture.actions.push(['booking']);w.launchFrontDeskPos=async(action,context)=>fixture.actions.push(['pos',action,context]);w.pickFrontDeskFinancialAction=async action=>fixture.actions.push(['financial',action]);w.StudioWorkflow={open:async(job,selector)=>{fixture.actions.push(['workflow',job,selector]);return w.studioDialog('Report','');}};
 w.takeFrontDeskPayment=entry=>w.launchFrontDeskPos('TakePayment',{jobId:entry.jobId});
 w.eval(fs.readFileSync(path.join(root,'client-galleries.js'),'utf8'));
 w.eval(fs.readFileSync(path.join(root,'studio-email-body.js'),'utf8'));
 w.eval(fs.readFileSync(path.join(root,'frontdesk.js'),'utf8')+"\nfrontDeskDate='2026-10-29';frontDeskTab='today';window.fdTest={render:()=>renderFrontDesk(),clearDetails:()=>frontDeskDetails.clear()};");
 w.studioLaunchNewBooking=async()=>fixture.actions.push(['booking']);
 return{w,fixture,render:()=>w.showFrontDesk(),settle:()=>new Promise(resolve=>setImmediate(resolve))};
};

