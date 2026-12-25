let frontDeskJobs = [];
const frontDeskBookingSources=['Website','Walk-In','Phone','Email','Staff Entry'];
let frontDeskIntakeSources=frontDeskBookingSources;
let frontDeskTimeZone='America/Jamaica',frontDeskIntake=[],frontDeskReceived='any',frontDeskReceivedFrom='',frontDeskReceivedTo='',frontDeskSource='',frontDeskPage=1;
const frontDeskPageSize=50;
const frontDeskBusinessDayFormat=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Jamaica'});
const frontDeskNameOrder=new Intl.Collator(undefined,{sensitivity:'base',numeric:true});
let frontDeskReceivedFormats,frontDeskIntakeRevision=0,frontDeskIntakeFiltered=false,frontDeskIntakeStatus='';
let frontDeskReceivedPeriod='week',frontDeskReceivedAnchor='';
function frontDeskReceivedDay(){return new Intl.DateTimeFormat('en-CA',{timeZone:frontDeskTimeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());}
function frontDeskReceivedCalendarRange(){
 const anchor=new Date((frontDeskReceivedAnchor||frontDeskReceivedDay())+'T12:00:00Z'),start=new Date(anchor),end=new Date(anchor);
 if(frontDeskReceivedPeriod==='month'){start.setUTCDate(1);end.setUTCMonth(end.getUTCMonth()+1,0);}
 else if(frontDeskReceivedPeriod==='week'){start.setUTCDate(start.getUTCDate()-((start.getUTCDay()+6)%7));end.setTime(start.getTime());end.setUTCDate(end.getUTCDate()+4);}
 return {start,end};
}
function frontDeskApplyReceivedCalendar(){
 const {start,end}=frontDeskReceivedCalendarRange();
 frontDeskReceived='custom';frontDeskReceivedFrom=start.toISOString().slice(0,10);frontDeskReceivedTo=end.toISOString().slice(0,10);
}
function frontDeskReceivedCalendarMarkup(){
 const {start,end}=frontDeskReceivedCalendarRange(),format=(d,options)=>d.toLocaleDateString('en-US',{...options,timeZone:'UTC'});
 const range=frontDeskReceivedPeriod==='month'?format(start,{month:'long',year:'numeric'}):frontDeskReceivedPeriod==='day'?format(start,{weekday:'short',month:'short',day:'numeric'}):format(start,{weekday:'short',month:'short',day:'numeric'})+' – '+format(end,{weekday:'short',month:'short',day:'numeric'});
 return `<div class="fd-received-calendar mw-today-calendar-tools" aria-label="Filter by date received"><div class="mw-calendar-view-switch" role="group" aria-label="Date received period">${['month','week','day'].map(period=>`<button type="button" data-fd-received-period="${period}" class="${frontDeskReceivedPeriod===period&&frontDeskReceived!=='any'?'active':''}" aria-pressed="${frontDeskReceivedPeriod===period&&frontDeskReceived!=='any'}">${period[0].toUpperCase()+period.slice(1)}</button>`).join('')}</div><div class="mw-day-nav" aria-label="Date received navigator"><button type="button" class="mw-day-step" data-fd-received-step="-1" aria-label="Previous date range">‹</button><button type="button" class="mw-day-current" data-fd-received-current title="${frontDeskReceived==='any'?'Show current period':'Clear date filter'}" aria-label="${frontDeskReceived==='any'?'Show current period':'Clear date filter'}">${esc(frontDeskReceived==='any'?'All dates':range)}</button><button type="button" class="mw-day-step" data-fd-received-step="1" aria-label="Next date range">›</button><div class="mw-calendar-control"><button type="button" class="mw-calendar-trigger" data-fd-received-picker aria-label="Choose date received"><svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4M17 3v4M3 10h18"/><path d="m9 15 2 2 4-4"/></svg></button><input type="date" data-fd-received-anchor aria-label="Choose date received" value="${esc(frontDeskReceivedAnchor||frontDeskReceivedDay())}"></div></div></div>`;
}
function frontDeskStepReceived(n){
 const anchor=new Date((frontDeskReceivedAnchor||frontDeskReceivedDay())+'T12:00:00Z');
 if(frontDeskReceivedPeriod==='month'){anchor.setUTCDate(1);anchor.setUTCMonth(anchor.getUTCMonth()+n);}
 else anchor.setUTCDate(anchor.getUTCDate()+n*(frontDeskReceivedPeriod==='week'?7:1));
 frontDeskReceivedAnchor=anchor.toISOString().slice(0,10);frontDeskApplyReceivedCalendar();
}
function frontDeskIntakeUrl(){
 const query=new URLSearchParams();
 query.set('received',frontDeskReceived==='custom'&&(!frontDeskReceivedFrom||!frontDeskReceivedTo)?'any':frontDeskReceived);
 if(frontDeskReceived==='custom'&&frontDeskReceivedFrom&&frontDeskReceivedTo){query.set('from',frontDeskReceivedFrom);query.set('to',frontDeskReceivedTo);}
 if(frontDeskSource)query.set('source',frontDeskSource);
 return '/api/frontdesk/intake?'+query;
}
function frontDeskHasIntakeFilter(){
 return !!(frontDeskSource||frontDeskReceived!=='any'&&(frontDeskReceived!=='custom'||frontDeskReceivedFrom&&frontDeskReceivedTo));
}
function updateFrontDeskIntakeStatus(){
 const status=genericView.querySelector('[data-fd-intake-status]');
 if(!status)return;
 status.hidden=!frontDeskIntakeStatus;
 status.querySelector('span').textContent=frontDeskIntakeStatus==='loading'?'Updating records…':
  frontDeskIntakeStatus==='failed'?'The filter could not be applied. Showing the previous results.':'';
 status.querySelector('button').hidden=frontDeskIntakeStatus!=='failed';
}
async function reloadFrontDeskIntake(){
 const revision=++frontDeskIntakeRevision,filtered=frontDeskHasIntakeFilter(),url=frontDeskIntakeUrl();
 const current=()=>revision===frontDeskIntakeRevision&&document.body.dataset.studioView==='frontdesk'&&!window.StudioQuotations?.isOpen();
 frontDeskIntakeStatus='loading';
 updateFrontDeskIntakeStatus();
 try{
  const intake=await json(url);
  if(!current())return;
  if(!Array.isArray(intake))throw Error('Unexpected intake response.');
  frontDeskIntake=intake;
  frontDeskIntakeFiltered=filtered;
  frontDeskIntakeStatus='';
  frontDeskPage=1;
  renderFrontDesk();
 }catch(error){
  if(!current())return;
  frontDeskIntakeStatus='failed';
  updateFrontDeskIntakeStatus();
  console.warn('[Studio Front Desk] Intake filter failed:',error.message);
 }
}
function frontDeskStatusTone(status){
 const value=String(status).toLowerCase();
 if(/cancel|declin|fail|revoked|expired/.test(value))return 'cancelled';
 if(/progress|shoot|photograph|production|upload|review/.test(value))return 'progress';
 if(/confirm|complete|closed|scheduled|delivery|published/.test(value))return 'confirmed';
 return 'pending';
}
function frontDeskReceivedMarkup(value){
 const date=value?new Date(value):null;if(!date||Number.isNaN(+date))return '—';
 if(frontDeskReceivedFormats?.zone!==frontDeskTimeZone){
  const timeZone=frontDeskTimeZone,day='2-digit',month='short',year='numeric';
  frontDeskReceivedFormats={zone:timeZone,
   label:new Intl.DateTimeFormat('en-GB',{timeZone,day,month,year}),
   full:new Intl.DateTimeFormat('en-GB',{timeZone,day,month,year,hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'long'}),
   time:new Intl.DateTimeFormat('en-US',{timeZone,hour:'2-digit',minute:'2-digit',hour12:true})};
 }
 const label=frontDeskReceivedFormats.label.format(date),full=frontDeskReceivedFormats.full.format(date);
 const time=frontDeskReceivedFormats.time.format(date).replace(/\s+/g,' ');
 return `<time datetime="${esc(date.toISOString())}" title="${esc(full)}">${esc(label)} <span class="fd-received-time">${esc(time)}</span></time>`;
}
function frontDeskCompareReceived(a,b,direction){
 const at=Date.parse(a.receivedAtUtc||a.created||''),bt=Date.parse(b.receivedAtUtc||b.created||'');
 if(Number.isNaN(at))return Number.isNaN(bt)?0:1;if(Number.isNaN(bt))return -1;
 return direction*(at-bt);
}
let frontDeskActionError='',frontDeskGridStatus='',frontDeskLoadErrors=[];
const frontDeskNextRow=entry=>frontDeskActionError||entry.systemMessage?null:window.StudioNextActions?.peek(entry.kind==='enquiry'?'enquiry':'job',entry.kind==='enquiry'?entry.id:entry.jobId);
let frontDeskDashboardWorkspace='';
let frontDeskRole = null;
let frontDeskMetricView = '';
let frontDeskSelectedEntry='';
let frontDeskBookingDisclosure=null;
let frontDeskAppointmentTab=null;


async function loadFrontDeskRole() {
    try {
        frontDeskRole = await json('/api/security/global-role-me');
        const button = document.querySelector('.brand-button[data-view="frontdesk"]');
        if (button) {
            const me = await json('/api/auth/me');
            button.classList.toggle('hidden', !frontDeskRole.frontDesk && !(me.user || me).isAdministrator);
        }
    } catch {
        frontDeskRole = { frontDesk: false, permissions: {} };
    }
    return frontDeskRole;
}

async function showFrontDesk(options={}) {
    if(window.StudioQuotations?.isOpen())return;
    const loadRevision=++frontDeskLoadRevision;
    const bookingId=options.bookingId;
    if(bookingId){
        frontDeskTab='bookings';
        frontDeskMetricView=frontDeskArrivalFilter=frontDeskGridStatus=frontDeskTerm=frontDeskSource='';
        frontDeskReceived='any';
        frontDeskReceivedFrom=frontDeskReceivedTo='';
        frontDeskSelectedEntry='';
        frontDeskPage=1;
    }else if(options.queue){
        frontDeskMetricView=({inquiries:'enquiries',deposits:'deposits',confirmation:'confirmation'})[options.queue]||'';
        frontDeskTab='today';
        frontDeskGridStatus='';
    }
    frontDeskDashboardWorkspace=String(options.workspaceId||'');
    if (!frontDeskRole) await loadFrontDeskRole();
    const me = await json('/api/auth/me');
    if(loadRevision!==frontDeskLoadRevision||document.body.dataset.studioView!=='frontdesk')return;
    if (!frontDeskRole?.frontDesk && !(me.user || me).isAdministrator) {
        // Navigation state is owned by studioNavigate() in studio-navigation.js.
        conversationView.classList.add('hidden');
        genericView.classList.remove('hidden');
        genericView.innerHTML = '<h1>Front Desk</h1><p class="muted">You are not assigned to the Front Desk operational role.</p>';
        return;
    }

    // Navigation state is owned by studioNavigate() in studio-navigation.js.
    conversationView.classList.add('hidden');
    genericView.classList.remove('hidden');

    genericView.innerHTML='<p>Loading Front Desk…</p>';
    ++frontDeskIntakeRevision;
    frontDeskIntakeStatus='';
    const intakeFiltered=frontDeskHasIntakeFilter();
    const intakeOptions=json('/api/frontdesk/intake-options').catch(error=>{
        console.warn('[Studio Front Desk] Intake options unavailable:',error.message);
        return null;
    });
    const nextActions=window.StudioNextActions?.load().then(()=>'',error=>'Next actions could not be loaded: '+error.message);
    const dayStart=frontDeskDayStart(frontDeskDate);
    const sources=[
        ['/api/jobs','jobs'],
        ['/api/frontdesk/booking-requests','bookings'],
        ['/api/frontdesk/enquiries','inquiries'],
        ['/api/frontdesk/workspaces','workspaces'],
        ['/api/frontdesk/clients','clients'],
        ['/api/schedule/entries?from='+encodeURIComponent(dayStart.toISOString())+'&to='+encodeURIComponent(new Date(dayStart.getTime()+86400000).toISOString()),'schedule'],
        ['/api/accounts/invoices','invoices'],
        [frontDeskReceptionUrl(frontDeskDate),'reception'],
        ['/api/frontdesk/gallery-access-requests/unresolved','galleryRequests'],
        [frontDeskIntakeUrl(),'intake']
    ];
    const [results,intakeSettings,actionError,registerStatus]=await Promise.all([
        Promise.allSettled(sources.map(([url])=>json(url))),intakeOptions,nextActions,
        window.StudioRegister?.getBusinessStatus(frontDeskDashboardWorkspace).catch(()=>null)
    ]);
    if(loadRevision!==frontDeskLoadRevision||document.body.dataset.studioView!=='frontdesk')return;
    frontDeskRegisterStatus=registerStatus;
    const errors=[];
    const arrays=results.map((result,index)=>{
        if(result.status==='rejected'){
            errors.push(sources[index][1]+': '+(result.reason?.message||'Request failed'));
            return [];
        }
        if(!Array.isArray(result.value)){
            errors.push(sources[index][1]+': Unexpected API response');
            return [];
        }
        return result.value;
    });
    frontDeskTimeZone=intakeSettings?.timeZone||frontDeskTimeZone;
    frontDeskIntakeSources=intakeSettings?.sources??frontDeskIntakeSources;
    frontDeskIntakeFiltered=intakeFiltered;
    frontDeskReceptionAvailable=results[7].status==='fulfilled'&&Array.isArray(results[7].value);
    [frontDeskJobs,frontDeskRequests,frontDeskEnquiries,frontDeskWorkspaces,frontDeskClients,frontDeskSchedule,frontDeskInvoices,frontDeskReception,frontDeskGalleryRequests,frontDeskIntake]=arrays;
    frontDeskDetails.clear();
    frontDeskOtherReceptionDays.clear();
    frontDeskActionError=actionError||'';
    if(frontDeskDashboardWorkspace){
        const id=frontDeskDashboardWorkspace;
        frontDeskJobs=frontDeskJobs.filter(j=>String(j.workspaceId)===id||(j.participatingWorkspaceIds||[]).map(String).includes(id));
        const ids=new Set(frontDeskJobs.map(j=>String(j.id)));
        frontDeskRequests=frontDeskRequests.filter(r=>String(r.request?.workspaceId)===id||ids.has(String(r.jobId)));
        frontDeskEnquiries=frontDeskEnquiries.filter(e=>String(e.workspaceId)===id);
    }
    frontDeskLoadErrors=errors;
    if(errors.length)console.warn('[Studio Front Desk] Partial API failures:',errors);
    try{
        renderFrontDesk(bookingId);
    }catch(error){
        console.error('[Studio Front Desk] Render failure:',error);
        genericView.innerHTML=`<div class="fd-page"><h1>Front Desk</h1><p role="alert">Unable to render Front Desk: ${esc(error.message)}</p><button class="action" onclick="showFrontDesk()">Retry</button></div>`;
    }
}

let frontDeskRegisterStatus=null;
let frontDeskRequests=[],frontDeskEnquiries=[],frontDeskWorkspaces=[],frontDeskClients=[],frontDeskSchedule=[],frontDeskInvoices=[],frontDeskGalleryRequests=[];
let frontDeskTab='all',frontDeskTerm='',frontDeskClientTerm='',frontDeskSelectedClientId=null;
function frontDeskRequestStage(item){return item.status==='Confirmed'?'Confirmed':item.status==='Cancelled'?'Cancelled':Number(item.recordedDeposit||0)>=Number(item.request?.requiredDeposit||0)?'Ready for confirmation':'Awaiting deposit';}
let frontDeskJobClickDelegationBound=false;
function bindFrontDeskJobClickDelegation(){
    if(frontDeskJobClickDelegationBound)return;
    frontDeskJobClickDelegationBound=true;
    document.addEventListener('click',event=>{
        const target=event.target.closest?.('[data-frontdesk-job]');
        if(!target||!genericView.contains(target))return;
        const jobId=target.dataset.frontdeskJob;
        if(!jobId)return;
        event.preventDefault();
        event.stopPropagation();
        openFrontDeskJob(jobId).catch(error=>alert(error.message||String(error)));
    },true);
}
function openFrontDeskJob(jobId){
    if(!jobId)return Promise.resolve();
    const id=String(jobId);
    // Switch to the Workspaces surface before opening the job. The job loader
    // ignores results unless that surface is active.
    if(typeof window.studioNavigate==='function')
        return Promise.resolve(window.studioNavigate('workspaces',{jobId:id}));
    if(typeof window.openWorkspaceJob==='function'){
        window.studioBeginJobNavigation?.(id,{history:true});
        return Promise.resolve(window.openWorkspaceJob(id,{navigationRecorded:true,history:false}));
    }
    return Promise.reject(new Error('Job navigation is unavailable.'));
}

let frontDeskDate=frontDeskBusinessDayFormat.format(new Date());
let frontDeskArrivalFilter='',frontDeskAppointmentSort='received-new';
let frontDeskReception=[],frontDeskReceptionAvailable=false,frontDeskLoadRevision=0;
const frontDeskDetails=new Map();
const frontDeskDismissals=new Set();
const frontDeskOtherReceptionDays=new Map();
let frontDeskArrivalTimer;
const frontDeskArrivalStages=[
 ['expected','Expected',null],['arrived','Arrived','arrivedAtUtc'],
 ['photographer','With Photographer','handoverAtUtc'],['photography','Photography In Progress','startedAtUtc'],
 ['ready','Ready to Leave','finishedAtUtc'],['departed','Departed','departedAtUtc']
];
const frontDeskReceptionActions={
 expected:['Arrive','Check in'],arrived:['Handover','Hand over to photographer'],
 photographer:['Start','Start photography'],photography:['Complete','Complete photography'],ready:['Depart','Record departure']
};
function frontDeskDateKey(value){if(!value)return '';const date=new Date(value);return Number.isNaN(+date)?'':frontDeskBusinessDayFormat.format(date);}
function frontDeskLocationName(value){return ({BK:'Kings Plaza',BE:'East Queen Street'})[value]||value||'';}
function frontDeskVisitDate(entry){return frontDeskDateKey(entry.startsAtUtc)||(entry.date&&String(entry.date).slice(0,10))||'';}
function frontDeskDayStart(date){return new Date(date+'T00:00:00-05:00');}
function frontDeskReceptionUrl(date){
 const start=frontDeskDayStart(date),end=new Date(+start+86400000);
 return '/api/frontdesk/reception?'+new URLSearchParams({from:start.toISOString(),to:end.toISOString()});
}
function frontDeskArrival(entry){
 const date=frontDeskVisitDate(entry);
 const otherDay=frontDeskOtherReceptionDays.get(date);
 const rows=date===frontDeskDate&&frontDeskReceptionAvailable?frontDeskReception:otherDay?.rows;
 if(!date||!rows||!entry.jobId)return {key:'unknown',label:'Arrival not available',loading:otherDay?.loading};
 const state=rows.find(row=>String(row.jobId)===String(entry.jobId)&&row.businessDate===date);
 const stage=frontDeskArrivalStages.find(([,name])=>name===state?.stage)||frontDeskArrivalStages[0];
 return {key:stage[0],label:stage[1],timestamp:state?.[stage[2]],state};
}
function frontDeskEntries(all=false){
 const knownJobs=new Map(frontDeskJobs.map(job=>[String(job.id),job]));
 const scheduleByJob=new Map();
 for(const slot of frontDeskSchedule){
  if(slot.status==='Cancelled'||frontDeskDateKey(slot.startsAtUtc)!==frontDeskDate)continue;
  const key=String(slot.jobId),slots=scheduleByJob.get(key);
  if(slots)slots.push(slot);else scheduleByJob.set(key,[slot]);
 }
 const bookingJobs=new Set(frontDeskRequests.filter(b=>b.jobId).map(b=>String(b.jobId)));
 const requests=frontDeskRequests.filter(b=>b&&b.status!=='Cancelled'&&!['Completed','Closed','Cancelled','Archived'].includes(knownJobs.get(String(b.jobId))?.status)).flatMap(booking=>{
  const r=booking.request||{},job=knownJobs.get(String(booking.jobId)),schedule=scheduleByJob.get(String(booking.jobId))||[];
  if(!all&&!frontDeskMetricView&&!schedule.length&&(r.eventDate||frontDeskDateKey(r.startsAtUtc))!==frontDeskDate)return [];
  return (schedule.length?schedule:[null]).map(slot=>({kind:'request',id:booking.id+(slot?':'+slot.id:''),jobId:booking.jobId,job,request:booking,name:r.clientName||job?.clientName||'Client',title:r.title||job?.title||'Booking',date:r.eventDate,startsAtUtc:slot?.startsAtUtc||r.startsAtUtc,endsAtUtc:slot?.endsAtUtc||r.endsAtUtc,location:frontDeskLocationName(slot?.location||r.location||job?.location),reference:booking.intakeReference||r.intakeReference||'',conversationId:r.conversationId}));
 });
 const jobs=frontDeskJobs.filter(job=>!bookingJobs.has(String(job.id))&&!['Cancelled','Archived','Completed','Closed'].includes(job.status)).flatMap(job=>{
  const schedule=scheduleByJob.get(String(job.id))||[];
  return (schedule.length?schedule:all||job.eventDate===frontDeskDate?[null]:[]).map(slot=>({kind:'job',id:'job:'+job.id+(slot?':'+slot.id:''),jobId:job.id,job,name:job.clientName||'Client',title:job.title,date:job.eventDate,startsAtUtc:slot?.startsAtUtc,endsAtUtc:slot?.endsAtUtc,location:frontDeskLocationName(slot?.location||job.location),reference:job.intakeReference||'',conversationId:job.conversationId}));
 });
 return [...requests,...jobs];
}
function frontDeskWaiting(entry){const at=frontDeskArrival(entry).state?.arrivedAtUtc;return at?'Waiting '+Math.max(0,Math.floor((Date.now()-new Date(at))/60000))+' min':'';}
function frontDeskFilterEntries(entries){
 const term=frontDeskTerm.toLowerCase();
 const clientsById=term?new Map(frontDeskClients.map(client=>[client.id,client])):null;
 const intakeByJob=new Map(),intakeByConversation=new Map();
 for(const item of frontDeskIntake){
  const job=String(item.jobId),conversation=String(item.conversationId);
  if(!intakeByJob.has(job))intakeByJob.set(job,item);
  if(!intakeByConversation.has(conversation))intakeByConversation.set(conversation,item);
 }
 const matches=[];
 for(const entry of entries){
  if(frontDeskArrivalFilter&&frontDeskTab==='today'&&frontDeskArrival(entry).key!==frontDeskArrivalFilter)continue;
  if(term){
   const request=entry.request?.request,client=clientsById.get(entry.job?.clientId||request?.clientId);
   const searchable=[entry.name,entry.title,entry.reference,entry.location,entry.contact,request?.clientPhone,request?.clientEmail,client?.phone];
   if(!searchable.join(' ').toLowerCase().includes(term))continue;
  }
  const intake=entry.systemMessage?entry.intake:entry.jobId?intakeByJob.get(String(entry.jobId)):intakeByConversation.get(String(entry.conversationId));
  if(!frontDeskIntakeFiltered||intake)matches.push({...entry,receivedAtUtc:intake?.receivedAtUtc||null,source:intake?.source||entry.source||'Unknown'});
 }
 return matches;
}
function frontDeskEntryType(entry){return entry.systemMessage?'System Message':entry.kind==='enquiry'?'Enquiry':entry.startsAtUtc||entry.date?'Appointment':entry.kind==='request'?'Booking':'Job';}
function frontDeskEntryTypeLabel(entry){
 const type=frontDeskEntryType(entry),source=entry.source?.trim();
 if(!source||['unknown','whatsapp'].includes(source.toLowerCase()))return type;
 const label=/^web ?site$/i.test(source)?'Web Site':source;
 return label+' '+type;
}
function frontDeskSortDirection(column){
 const sort=frontDeskAppointmentSort;
 return column==='received'?(sort==='received-new'?'descending':sort==='received-old'?'ascending':'none'):(sort==='name-desc'?'descending':sort==='name-asc'?'ascending':'none');
}
function frontDeskSortHeader(column,label){
 const direction=frontDeskSortDirection(column),arrow=direction==='ascending'?'↑':direction==='descending'?'↓':'↕';
 const next=column==='received'?(direction==='descending'?'oldest first':'newest first'):(direction==='ascending'?'Z to A':'A to Z');
 return `<button type="button" class="fd-sort-header" data-fd-sort="${column}" aria-label="Sort by ${esc(label)}, ${next}" title="Sort by ${esc(label)}, ${next}">${esc(label)} <span aria-hidden="true">${arrow}</span></button>`;
}
function frontDeskStatusPill(status,tone=frontDeskStatusTone(status)){return `<span class="fd-arrival-pill fd-status-pill fd-status-${tone}" title="${esc(status)}">${esc(status)}</span>`;}
function frontDeskGridStatusOf(entry){return entry.systemMessage?(entry.systemMessage.resolvedAtUtc?'Resolved':'Open'):entry.kind==='enquiry'?'Enquiry':entry.job?.status||(entry.request?frontDeskRequestStage(entry.request):'Job');}
function frontDeskFilterHeader(label,statuses){
 if(label==='Status')return `<label class="sj-column-filter sj-column-filter-inline"><select data-fd-status aria-label="Filter by status"><option value="">All statuses</option>${statuses.map(status=>`<option value="${esc(status)}" ${frontDeskGridStatus===status?'selected':''}>${esc(status)}</option>`).join('')}</select></label>`;
 if(label==='Date Received')return frontDeskSortHeader('received',label);
 if(label==='Type')return `<label class="sj-column-filter sj-column-filter-inline"><select data-fd-type aria-label="Filter by record type"><option value="all">All types</option>${[['today','Appointments'],['enquiries','Enquiries'],['bookings','Bookings'],['jobs','Jobs'],['system','System Message']].map(([key,name])=>`<option value="${key}" ${frontDeskTab===key?'selected':''}>${name}</option>`).join('')}</select></label>`;
 if(label==='Source')return `<label class="sj-column-filter sj-column-filter-inline"><select data-fd-source aria-label="Filter by source"><option value="">All Sources</option>${frontDeskIntakeSources.map(source=>`<option value="${esc(source)}" ${frontDeskSource===source?'selected':''}>${esc(source)}</option>`).join('')}</select></label>`;
 if(label==='Client / enquiry')return `<div class="sj-job-header">${frontDeskSortHeader('name',label)}<input id="frontDeskSearch" data-sj-search type="search" aria-label="Find client, phone or booking" placeholder="Search name…" autocomplete="off" value="${esc(frontDeskTerm)}"></div>`;
 return label;
}
function renderFrontDesk(bookingId){
 if(window.StudioQuotations?.isOpen())return;
 if(!['all','today','enquiries','bookings','jobs','sales','system'].includes(frontDeskTab))frontDeskTab='today';
 const search=genericView.querySelector('#frontDeskSearch'),focused=search===document.activeElement,range=search?[search.selectionStart,search.selectionEnd]:null;
 const bookedConversations=new Set(frontDeskRequests.map(booking=>booking.request?.conversationId));
 const enquiries=frontDeskEnquiries.filter(e=>e&&!bookedConversations.has(e.id)).map(e=>({kind:'enquiry',id:e.id,name:e.contactName||'New inquiry',title:(e.channel==='WhatsApp'?StudioWhatsAppReply.subject(e.subject):e.subject)||'Inquiry',conversationId:e.id,reference:e.intakeReference||'',contact:e.contactAddress,created:e.createdAtUtc,source:e.channel,location:frontDeskLocationName(e.location),enquiry:e}));
 const appointments=frontDeskEntries(['all','bookings','jobs'].includes(frontDeskTab));
 const locationEntries=appointments;
 const systemEntries=frontDeskIntake.filter(item=>item.systemMessage&&(!frontDeskDashboardWorkspace||String(item.systemMessage.workspaceId)===frontDeskDashboardWorkspace)).map(intake=>({
  kind:'system',id:intake.systemMessage.id,name:intake.systemMessage.classification.provider,title:intake.systemMessage.subject,
  reference:intake.systemMessage.classification.errorCode,systemMessage:intake.systemMessage,intake
 }));

 let entries=frontDeskTab==='all'?[...locationEntries,...enquiries,...systemEntries]:frontDeskTab==='system'?systemEntries:frontDeskTab==='enquiries'?enquiries:frontDeskTab==='sales'?frontDeskJobs.map(job=>({kind:'job',id:'job:'+job.id,jobId:job.id,job,name:job.clientName||'Client',title:job.title,reference:job.intakeReference||'',date:job.eventDate,location:frontDeskLocationName(job.location)})):locationEntries;
 if(frontDeskMetricView==='enquiries'){frontDeskTab='enquiries';entries=enquiries;}
 if(frontDeskMetricView==='deposits')entries=entries.filter(e=>e.request&&!['Confirmed','Cancelled'].includes(e.request.status)&&Number(e.request.recordedDeposit||0)<Number(e.request.request?.requiredDeposit||0));
 if(frontDeskMetricView==='confirmation')entries=entries.filter(e=>e.request&&!['Confirmed','Cancelled'].includes(e.request.status));
 entries=frontDeskFilterEntries(entries);
 if(frontDeskTab==='today'&&!frontDeskMetricView)entries=entries.filter(e=>frontDeskEntryType(e)==='Appointment');
 if(frontDeskTab==='bookings')entries=entries.filter(e=>e.kind==='request');
 if(frontDeskTab==='jobs')entries=entries.filter(e=>e.kind==='job');
 const statuses=[...new Set([...entries.map(frontDeskGridStatusOf),...(frontDeskGridStatus?[frontDeskGridStatus]:[])])].sort((a,b)=>a.localeCompare(b));
 if(frontDeskGridStatus)entries=entries.filter(entry=>frontDeskGridStatusOf(entry)===frontDeskGridStatus);
 entries.sort((a,b)=>{
  const sort=frontDeskAppointmentSort;
  const result=sort.startsWith('received-')?frontDeskCompareReceived(a,b,sort==='received-new'?-1:1):frontDeskNameOrder.compare(a.name,b.name)*(sort==='name-desc'?-1:1);
  return result||String(a.id).localeCompare(String(b.id));
 });
 const bookingIndex=bookingId?entries.findIndex(entry=>String(entry.request?.id)===String(bookingId)):-1;
 if(bookingIndex>=0){
  frontDeskSelectedEntry=entries[bookingIndex].id;
  frontDeskPage=Math.floor(bookingIndex/frontDeskPageSize)+1;
 }
 const total=entries.length,pages=Math.max(1,Math.ceil(total/frontDeskPageSize));frontDeskPage=Math.min(Math.max(1,frontDeskPage),pages);
 entries=entries.slice((frontDeskPage-1)*frontDeskPageSize,frontDeskPage*frontDeskPageSize);
 if(!entries.some(e=>String(e.id)===String(frontDeskSelectedEntry)))frontDeskSelectedEntry=(entries.find(e=>String(e.request?.id)===String(frontDeskSelectedEntry))||entries[0])?.id||'';
 const selected=entries.find(e=>String(e.id)===String(frontDeskSelectedEntry));
 if(frontDeskBookingDisclosure!==selected?.id)frontDeskBookingDisclosure=null;
 const detail=selected?frontDeskSelectedMarkup(selected):'<section class="fd-selected-request fd-empty"><h2>'+'No matching records'+'</h2><p>Choose another date or filter.</p></section>';
 const headers=['Client / enquiry','Type','Source','Status','Date Received','Date Due'];
 const rows=entries.map(e=>{
  const status=frontDeskGridStatusOf(e);
  const due=window.StudioNextActions?.due(frontDeskNextRow(e));
  const received=frontDeskReceivedMarkup(e.receivedAtUtc||e.created);
  const cells=[`<strong>${esc(e.name)}</strong><span>${esc(e.title)}</span>`,esc(frontDeskEntryType(e)),esc(e.source==='Unknown'?'—':e.source),frontDeskStatusPill(status),received,`<span class="${due?.overdue?'fd-due-overdue':'fd-due-label'}">${esc(e.systemMessage?'—':frontDeskActionError?'Unavailable':due?.label||'No due date')}</span>`];
  return `<tr class="fd-appointment-row studio-speedbump-row" data-fd-row-open="${esc(e.id)}" tabindex="0" aria-selected="${e.id===frontDeskSelectedEntry}">${cells.map((cell,i)=>`<td class="${headers[i]==='Type'?'fd-type':headers[i]==='Source'?'fd-source':headers[i]==='Date Received'?'fd-received':headers[i]==='Client / enquiry'?'fd-appointment-copy':''}">${cell}</td>`).join('')}</tr>`;
 }).join('');
 const heading=frontDeskTab==='all'?'Jobs and enquiries':frontDeskTab==='bookings'?'Bookings':frontDeskTab==='jobs'?'Jobs':frontDeskTab==='enquiries'?'Open inquiries':frontDeskTab==='sales'?'Sales & payments':frontDeskMetricView==='deposits'?'Deposits needed':frontDeskMetricView==='confirmation'?'Needs confirmation':frontDeskDate===frontDeskDateKey(new Date())?"Today's appointments":'Appointments';
 const loadWarning=frontDeskLoadErrors.length?`<div class="fd-load-warning" role="alert"><strong>Some Front Desk information could not be loaded.</strong> ${frontDeskLoadErrors.map(esc).join(' · ')} <button type="button" data-fd-load-retry class="action">Retry</button></div>`:'';
 const bookingWarning=bookingId&&bookingIndex<0?'<p class="fd-warning" role="status">This booking is unavailable in the Front Desk queue.</p>':'';
 genericView.innerHTML=`<section class="fd-reception fd-unified-work fd-front-desk" aria-label="Front Desk"><div data-fd-register-status></div>${loadWarning}${bookingWarning}${!frontDeskReceptionAvailable?'<p class="fd-warning" role="status">Arrival status is unavailable. Booking and customer details remain accessible.</p>':''}${frontDeskActionError?`<p class="fd-warning" role="alert">${esc(frontDeskActionError)} <button type="button" data-fd-next-retry>Retry</button></p>`:''}<div class="fd-service-desk"><section class="fd-appointment-list"><header class="fd-grid-toolbar"><div class="fd-new-actions"><div class="fd-create-split"><button type="button" class="primary" data-fd-financial-action="NewSale">＋ New Walk-in Sale</button><button type="button" class="primary" data-fd-create-menu aria-label="More creation actions" aria-haspopup="menu" aria-expanded="false" aria-controls="fdCreateMenu">▾</button></div><div id="fdCreateMenu" popover class="fd-create-menu" role="menu" aria-label="Create at Front Desk"><button type="button" role="menuitem" tabindex="-1" data-fd-new-enquiry><span aria-hidden="true">✉</span> New Enquiry</button><button type="button" role="menuitem" tabindex="-1" data-fd-new-booking><span aria-hidden="true">▦</span> New Booking</button><button type="button" role="menuitem" tabindex="-1" data-fd-new-client hidden><span aria-hidden="true">♙</span> New Client</button><button type="button" role="menuitem" tabindex="-1" data-fd-new-quote hidden><span aria-hidden="true">▤</span> New Quote</button></div><button type="button" class="action" data-fd-financial-action="TakePayment">Receive Payment</button><button type="button" class="action" data-fd-quotations hidden>Quotations</button><button type="button" class="action" data-fd-galleries>Client Galleries${frontDeskGalleryRequests.length?` (${frontDeskGalleryRequests.length})`:``}</button></div><div class="fd-grid-date-tools"><label class="fd-date" ${frontDeskTab==='today'?'':'hidden'}><span class="sr-only">Appointment date</span><span aria-hidden="true">◷ ${esc(new Date(frontDeskDate+'T12:00:00-05:00').toLocaleDateString([],{timeZone:'America/Jamaica',weekday:'long',month:'long',day:'numeric'}))}</span><input class="fd-calendar-native" type="date" data-fd-date aria-label="Appointment date" value="${esc(frontDeskDate)}"></label>${frontDeskReceivedCalendarMarkup()}</div></header><div class="fd-warning" data-fd-intake-status role="status" hidden><span></span> <button type="button" class="action" hidden>Retry</button></div><div class="fd-appointment-scroll"><table class="fd-next-table"><colgroup><col><col class="fd-value-columns" span="${headers.length-1}"></colgroup><thead><tr>${headers.map(label=>`<th ${label==='Date Received'?`aria-sort="${frontDeskSortDirection('received')}"`:label==='Client / enquiry'?`aria-sort="${frontDeskSortDirection('name')}"`:''}>${frontDeskFilterHeader(label,statuses)}</th>`).join('')}</tr></thead><tbody>${rows||`<tr><td colspan="${headers.length}">No matching records.</td></tr>`}</tbody></table></div><div class="fd-pagination" aria-label="Front Desk pages"><span>${total?((frontDeskPage-1)*frontDeskPageSize+1)+'–'+Math.min(frontDeskPage*frontDeskPageSize,total):'0'} of ${total} records</span><button type="button" data-fd-page="${frontDeskPage-1}" ${frontDeskPage<=1?'disabled':''}>Previous</button><span>Page ${frontDeskPage} of ${pages}</span><button type="button" data-fd-page="${frontDeskPage+1}" ${frontDeskPage>=pages?'disabled':''}>Next</button></div></section>${detail}</div></section>`;
 window.StudioRegister?.mountBusinessStatus(genericView.querySelector('[data-fd-register-status]'),frontDeskRegisterStatus);
 if(search){genericView.querySelector('#frontDeskSearch').replaceWith(search);if(focused){search.focus({preventScroll:true});if(range[0]!==null)search.setSelectionRange(...range);}}
 genericView.querySelector('#frontDeskSearch').oninput=e=>{frontDeskTerm=e.target.value;frontDeskPage=1;renderFrontDesk();};
 genericView.querySelector('[data-fd-load-retry]')?.addEventListener('click',()=>showFrontDesk({workspaceId:frontDeskDashboardWorkspace}));
 genericView.querySelector('[data-fd-next-retry]')?.addEventListener('click',()=>showFrontDesk({workspaceId:frontDeskDashboardWorkspace}));
 genericView.querySelector('[data-fd-date]').onchange=e=>{if(!e.target.value)return;frontDeskDate=e.target.value;frontDeskSelectedEntry='';frontDeskDetails.clear();showFrontDesk({workspaceId:frontDeskDashboardWorkspace}).catch(error=>alert(error.message));};
 updateFrontDeskIntakeStatus();
 genericView.querySelector('[data-fd-intake-status] button').onclick=reloadFrontDeskIntake;
 genericView.querySelectorAll('[data-fd-received-period]').forEach(button=>button.onclick=()=>{frontDeskReceivedPeriod=button.dataset.fdReceivedPeriod;frontDeskApplyReceivedCalendar();void reloadFrontDeskIntake();});
 genericView.querySelectorAll('[data-fd-received-step]').forEach(button=>button.onclick=()=>{frontDeskStepReceived(Number(button.dataset.fdReceivedStep));void reloadFrontDeskIntake();});
 genericView.querySelector('[data-fd-received-current]').onclick=()=>{if(frontDeskReceived==='any'){frontDeskReceivedAnchor=frontDeskReceivedDay();frontDeskApplyReceivedCalendar();}else{frontDeskReceived='any';frontDeskReceivedFrom='';frontDeskReceivedTo='';}void reloadFrontDeskIntake();};
 genericView.querySelector('[data-fd-received-anchor]').onchange=e=>{if(!e.target.value)return;frontDeskReceivedAnchor=e.target.value;frontDeskApplyReceivedCalendar();void reloadFrontDeskIntake();};
 genericView.querySelector('[data-fd-received-picker]').onclick=()=>{const input=genericView.querySelector('[data-fd-received-anchor]');if(typeof input.showPicker==='function')input.showPicker();else input.click();};

 genericView.querySelector('[data-fd-source]')?.addEventListener('change',e=>{frontDeskSource=e.target.value;void reloadFrontDeskIntake();});
 genericView.querySelector('[data-fd-reception-status]')?.addEventListener('change',e=>{frontDeskArrivalFilter=e.target.value;frontDeskPage=1;renderFrontDesk();});
 genericView.querySelectorAll('[data-fd-page]').forEach(button=>button.onclick=()=>{frontDeskPage=Number(button.dataset.fdPage);renderFrontDesk();});
 genericView.querySelectorAll('[data-fd-sort]').forEach(button=>button.onclick=()=>{
 const column=button.dataset.fdSort,direction=frontDeskSortDirection(column);
 frontDeskAppointmentSort=column==='received'?(direction==='descending'?'received-old':'received-new'):(direction==='ascending'?'name-desc':'name-asc');
 frontDeskPage=1;renderFrontDesk();genericView.querySelector('[data-fd-sort="'+column+'"]')?.focus({preventScroll:true});
 });
 const createMenu=genericView.querySelector('#fdCreateMenu'),createArrow=genericView.querySelector('[data-fd-create-menu]');
 const commands=()=>Array.from(createMenu.querySelectorAll('button:not([hidden])'));
 function openCreateMenu(last=false){
  const rect=createArrow.closest('.fd-create-split').getBoundingClientRect();
  createMenu.style.top=rect.bottom+4+'px';
  createMenu.showPopover();
  createMenu.style.left=Math.max(8,Math.min(rect.left,document.documentElement.clientWidth-createMenu.offsetWidth-8))+'px';
  (last?commands().at(-1):commands()[0])?.focus();
 }
 createArrow.onclick=()=>createMenu.matches(':popover-open')?createMenu.hidePopover():openCreateMenu();
 createArrow.onkeydown=event=>{
  if(['ArrowDown','ArrowUp'].includes(event.key)){event.preventDefault();openCreateMenu(event.key==='ArrowUp');}
 };
 createMenu.addEventListener('toggle',event=>createArrow.setAttribute('aria-expanded',String(event.newState==='open')));
 createMenu.onkeydown=event=>{
  const items=commands(),index=items.indexOf(document.activeElement);
  if(event.key==='Escape'){event.preventDefault();createMenu.hidePopover();createArrow.focus();return;}
  const next={ArrowDown:(index+1)%items.length,ArrowUp:(index+items.length-1)%items.length,Home:0,End:items.length-1}[event.key];
  if(next!==undefined){event.preventDefault();items[next]?.focus();}
 };
 const quotesButton=genericView.querySelector('[data-fd-quotations]'),newQuoteButton=genericView.querySelector('[data-fd-new-quote]');
 const newClientButton=genericView.querySelector('[data-fd-new-client]');
 const quoteError=error=>alert(error.message);
 window.StudioCommercialUI?.permissions().then(permissions=>{
     if(!quotesButton.isConnected)return;
     quotesButton.hidden=!permissions.includes('studio.crm.financials.view');
     newQuoteButton.hidden=!permissions.includes('studio.quotations.create');
     newClientButton.hidden=!permissions.includes('studio.crm.create');
 }).catch(()=>{});
 const create=(selector,handler)=>{genericView.querySelector(selector).onclick=()=>{
  if(createMenu.matches(':popover-open')){createMenu.hidePopover();createArrow.focus();}
  handler();
 };};
 create('[data-fd-new-enquiry]',()=>document.getElementById('newRequestButton')?.click());
 create('[data-fd-new-booking]',()=>window.studioLaunchNewBooking());
 create('[data-fd-new-client]',()=>showFrontDeskClients(true).catch(quoteError));
 create('[data-fd-new-quote]',()=>StudioQuotations.editor({done:quote=>StudioQuotations.render({quoteId:quote.id})}).catch(quoteError));
 quotesButton.onclick=()=>StudioQuotations.render().catch(quoteError);
 genericView.querySelector('[data-fd-galleries]').onclick=()=>openFrontDeskGalleries();

 genericView.querySelectorAll('[data-fd-financial-action]').forEach(button=>button.onclick=()=>{
  const selected=entries.find(entry=>String(entry.id)===String(frontDeskSelectedEntry));
  pickFrontDeskFinancialAction(button.dataset.fdFinancialAction,selected?.request?.id,selected).catch(error=>alert(error.message));
 });

 genericView.querySelector('[data-fd-status]').onchange=e=>{frontDeskGridStatus=e.target.value;frontDeskPage=1;renderFrontDesk();};
 genericView.querySelector('[data-fd-type]').onchange=e=>{frontDeskPage=1;frontDeskTab=e.target.value;frontDeskMetricView='';frontDeskArrivalFilter='';renderFrontDesk();};
 genericView.querySelectorAll('[data-fd-row-open]').forEach(row=>{const entry=entries.find(e=>String(e.id)===row.dataset.fdRowOpen);const open=()=>selectFrontDeskRow(entry);row.onclick=event=>{if(!event.target.closest('button'))open();};row.onkeydown=event=>{if(event.target===row&&['Enter',' '].includes(event.key)){event.preventDefault();open();}};row.ondblclick=()=>{if(entry?.jobId)openFrontDeskJob(entry.jobId).catch(error=>alert(error.message));else if(entry?.kind==='enquiry'&&window.StudioNextActions)StudioNextActions.openEnquiry(entry.id).catch(error=>alert(error.message));};});
 const count=document.getElementById('studioFooterRate');if(count)count.textContent=total+' '+heading;
 bindFrontDeskJobClickDelegation();bindFrontDeskSelection(selected);
}
function selectFrontDeskRow(entry){
 frontDeskBookingDisclosure=null;
 frontDeskSelectedEntry=entry.id;
 genericView.querySelectorAll('[data-fd-row-open]').forEach(row=>row.setAttribute('aria-selected',String(row.dataset.fdRowOpen===String(entry.id))));
 genericView.querySelector('.fd-selected-request').outerHTML=frontDeskSelectedMarkup(entry);
 bindFrontDeskSelection(entry);
}
function frontDeskPanelFact(label,value){return '<div><dt>'+esc(label)+'</dt><dd>'+value+'</dd></div>';}
function frontDeskAppointmentDateMarkup(dateValue,startsAtUtc){
 const start=startsAtUtc?new Date(startsAtUtc):null;
 const hasTime=start&&Number.isFinite(+start);
 const date=hasTime?start:dateValue?new Date(String(dateValue).length===10?dateValue+'T12:00:00-05:00':dateValue):null;
 const label=date&&Number.isFinite(+date)
  ?new Intl.DateTimeFormat('en-GB',{timeZone:frontDeskTimeZone,day:'numeric',month:'short',year:'numeric'}).format(date)
  :'Not assigned';
 if(!hasTime)return `<span class="fd-appointment-datetime"><span>${esc(label)}</span> <span class="fd-time-unavailable">(Time Not Set)</span></span>`;
 const time=new Intl.DateTimeFormat('en-US',{timeZone:frontDeskTimeZone,hour:'numeric',minute:'2-digit',hour12:true}).format(start);
 return `<time class="fd-appointment-datetime" datetime="${esc(start.toISOString())}"><span>${esc(label)}</span> <span>${esc(time)}</span></time>`;
}
function frontDeskArrivalTime(value,date){
 if(!value)return '';
 const options={timeZone:'America/Jamaica',hour:'numeric',minute:'2-digit'};
 if(frontDeskDateKey(value)!==date)Object.assign(options,{day:'numeric',month:'short'});
 return '<time datetime="'+esc(value)+'">'+esc(new Date(value).toLocaleString([],options))+'</time>';
}
function frontDeskSelectedReception(entry){
 const date=frontDeskVisitDate(entry);
 const today=frontDeskDateKey(new Date());
 const days=(frontDeskDayStart(date)-frontDeskDayStart(today))/86400000;
 const result={date,days,countdown:'',status:'',action:''};
 const job=frontDeskDetails.get(String(entry.jobId))?.job||entry.job;
 if(frontDeskEntryType(entry)!=='Appointment'||!Number.isFinite(days)||
    ['Cancelled','Archived'].includes(job?.status)||entry.request?.status==='Cancelled')return result;
 if(days>0){
  result.countdown='In '+days+' '+(days===1?'day':'days');
  return result;
 }
 const arrival=frontDeskArrival(entry);
 const {key,state}=arrival;
 if(key==='unknown'){
  const loading=arrival.loading||(entry.jobId&&date!==frontDeskDate&&!frontDeskOtherReceptionDays.has(date));
  result.status='<p class="muted">'+(loading?'Loading arrival status…':'Arrival status unavailable for this date.')+'</p>';
 }else if(days<0){
  const last=frontDeskArrivalTime(arrival.timestamp,date);
  result.status=key==='expected'?'<p class="muted">No arrival recorded</p>'
   :'<p><strong>'+esc(arrival.label)+'</strong>'+(last?' · '+last:'')+'</p>';
 }else{
  const stageIndex=frontDeskArrivalStages.findIndex(([stage])=>stage===key);
  result.status=`<ol class="fd-arrival-progress" aria-label="Customer arrival progress">${frontDeskArrivalStages.map(([stage,label,field],i)=>{
   const value=field&&state?.[field];
   const complete=i<stageIndex&&(!field||!!value);
   return `<li class="fd-tone-${stage}" ${i===stageIndex?'aria-current="step"':''} data-complete="${complete}"><span>${complete?'✓':'●'}</span>${label}${value?`<small>${frontDeskArrivalTime(value,date)}</small>`:''}${i===stageIndex&&key==='arrived'?'<small>'+esc(frontDeskWaiting(entry))+'</small>':''}</li>`;
  }).join('')}</ol>${state?.handoverTo?.length?`<p class="muted">Handover to ${esc(state.handoverTo.join(', '))}</p>`:''}`;
  if(state?.canRecord&&(!entry.request||entry.request.status==='Confirmed')){
   let action=frontDeskReceptionActions[key];
   if(key==='photography'&&state.canStart)action=['Start','Record remaining photography starts'];
   if(action?.[0]==='Start'&&!state.canStart||action?.[0]==='Complete'&&!state.canComplete||
      action?.[0]==='Handover'&&!state.photographers)action=null;
   if(action)result.action=`<strong>Next required action</strong><button type="button" class="primary" data-fd-reception-action="${esc(action[0])}">${esc(action[1])}</button>`;
  }
 }
 return result;
}
function bindFrontDeskArrival(host,entry){
 const status=host.querySelector('[data-fd-arrival-status]');
 if(!status)return;
 const countdown=host.querySelector('[data-fd-appointment-countdown]');
 const action=host.querySelector('[data-fd-arrival-action]');
 const next=host.querySelector('[data-fd-selected-next]');
 const render=()=>{
  const view=frontDeskSelectedReception(entry);
  countdown.hidden=!view.countdown;
  countdown.textContent=view.countdown;
  status.hidden=!view.status;
  status.querySelector('[data-fd-arrival-detail]').innerHTML=view.status;
  action.innerHTML=view.action;
  next.hidden=Boolean(view.action);
  return view;
 };
 const update=async()=>{
  if(!host.isConnected||document.body.dataset.studioView!=='frontdesk')return;
  const {date,days,status:arrivalStatus}=render();
  if(days>0||(days===0&&arrivalStatus)){
   const boundary=+frontDeskDayStart(frontDeskDateKey(new Date()))+86400000;
   frontDeskArrivalTimer=setTimeout(()=>void update(),Math.max(1,boundary-Date.now()));
  }
  if(!arrivalStatus||!entry.jobId||date===frontDeskDate)return;
  let day=frontDeskOtherReceptionDays.get(date);
  if(!day){
   day={loading:true};
   frontDeskOtherReceptionDays.set(date,day);
   day.request=json(frontDeskReceptionUrl(date)).then(rows=>{
    if(Array.isArray(rows))day.rows=rows;
   }).catch(()=>{}).finally(()=>{day.loading=false;});
  }
  if(day.loading){
   await day.request;
   if(host.isConnected&&frontDeskOtherReceptionDays.get(date)===day)render();
  }
 };
 void update();
}
const frontDeskSavingNotes=new Set();
const frontDeskDismissButton='<button type="button" class="action" data-fd-dismiss-message>Dismiss</button>';
function frontDeskNoteDetailsKey(entry){
 return entry.kind==='enquiry'?'enquiry:'+entry.id:String(entry.jobId);
}
function frontDeskSavedNotes(entry){
 const detail=frontDeskDetails.get(frontDeskNoteDetailsKey(entry));
 const notes=(detail?.notes||[]).filter(note=>note.body);
 const bodies=new Set(notes.map(note=>note.body));
 const instructions=[['Booking instructions',entry.request?.request?.notes],['Session notes',detail?.view?.data?.notes]];
 for(const [label,body] of instructions){
  if(!body||bodies.has(body))continue;
  notes.push({body,author:label});
  bodies.add(body);
 }
 return notes;
}
function frontDeskNotesMarkup(notes,empty='No notes recorded.'){
 if(!notes.length)return '<p>'+esc(empty)+'</p>';
 return notes.map(note=>{
  const author=note.author?.trim()||note.authorUserName?.trim()||note.createdBy?.trim()||'Unknown author';
  return `<article class="fd-note-item"><span class="fd-note-author">${esc(author)}</span><p>${esc(note.body)}</p></article>`;
 }).join('');
}
function frontDeskNotesSection(entry,canWrite,empty){
 return `<section class="fd-reading-group fd-context-notes">
  ${entry.kind==='enquiry'?'<h3>Notes</h3>':''}
  <div class="fd-note-box fd-context-scroll">
   ${entry.kind==='enquiry'?'':`<div data-fd-saved-notes role="region" aria-label="Saved notes" tabindex="0">${frontDeskNotesMarkup(frontDeskSavedNotes(entry),empty)}</div>`}
   ${canWrite?`<form class="fd-note-form" data-fd-inline-note>
    <div role="status" data-fd-note-status></div>
    <div class="fd-note-form-heading">
     <label for="fd-new-note">New note</label>
     <small id="fd-note-instructions">Enter to save · Shift+Enter for a new line</small>
    </div>
    <textarea id="fd-new-note" name="body" rows="2" maxlength="10000" aria-describedby="fd-note-instructions" enterkeyhint="done" placeholder="Type an internal note…"></textarea>
   </form>`:''}
  </div>
 </section>`;
}
function frontDeskSubjectMarkup(entry,title,status){
 const type=frontDeskEntryTypeLabel(entry);
 const typeTag=frontDeskStatusPill(type,frontDeskStatusTone(frontDeskEntryType(entry)));
 const tags=`<div class="fd-context-tags">${typeTag}${status&&status!==frontDeskEntryType(entry)?frontDeskStatusPill(status):''}</div>`;
 return `<div class="fd-context-title fd-context-subject"><h3>${title}</h3>
  ${tags}
 </div>`;
}
function frontDeskBookingDetailsMarkup(entry,status,content){
 const open=frontDeskBookingDisclosure===entry.id;
 const action=entry.jobId?'<button type="button" class="fd-text-action" data-fd-open-selected>Open job →</button>':'';
 const title=`<button type="button" class="jd-job-name-toggle" data-fd-booking-details-toggle aria-controls="fd-booking-details" aria-expanded="${open}" title="${open?'Hide booking details':'Show booking details'}">
  <svg class="jd-job-name-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="18" height="13" rx="2"></rect><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12h18m-11 0v2h4v-2"></path></svg>
  <span class="jd-job-name-text">${esc(entry.title)}</span><span class="jd-job-name-chevron" aria-hidden="true">⌄</span>
 </button>`;
 return `<div class="fd-booking-disclosure" data-fd-booking-disclosure>
  ${frontDeskSubjectMarkup(entry,title,status)}
  <div id="fd-booking-details" class="jd-job-identity-menu fd-booking-details-menu" role="region" aria-label="Booking details" ${open?'':'hidden'}>
   ${content}
   ${action?`<div class="fd-context-actions">${action}</div>`:''}
  </div>
 </div>`;
}
function bindFrontDeskReadingSplit(host){
 const grip=host.querySelector('.fd-reading-split');
 if(!grip)return;
 const panel=grip.parentElement;
 const message=panel.querySelector('.fd-message-box'),notes=panel.querySelector('.fd-note-box');
 let drag=null;
 function resize(height,apply=true){
  const total=message.offsetHeight+notes.offsetHeight;
  const min=60,max=Math.max(320,total-115);
  const value=Math.max(min,Math.min(max,height));
  if(apply)message.style.height=value+'px';
  grip.setAttribute('aria-valuenow',String(Math.round(100*(value-min)/(max-min||1))));
  grip.setAttribute('aria-valuetext',value+' pixels for message');
 }
 resize(message.offsetHeight,false);
 grip.onpointerdown=event=>{
  if(event.button!==0||drag)return;
  grip.setPointerCapture(event.pointerId);
  drag={id:event.pointerId,y:event.clientY,height:message.offsetHeight};
  grip.focus({preventScroll:true});
 };
 grip.onpointermove=event=>{
  if(drag?.id===event.pointerId)resize(drag.height+event.clientY-drag.y);
 };
 grip.onlostpointercapture=()=>{drag=null;};
 grip.onkeydown=event=>{
  const step=event.shiftKey?40:10;
  const delta={ArrowUp:-step,ArrowDown:step,Home:-Infinity,End:Infinity}[event.key];
  if(typeof delta!=='number')return;
  event.preventDefault();
  resize(message.offsetHeight+delta);
 };
}
function frontDeskMessageSection(content,actions,dismissible,{title='Conversation',system=false}={}){
 return `<section class="fd-reading-group fd-message-section">
  <div class="fd-context-title"><h3>${title}</h3>${dismissible?frontDeskDismissButton:''}</div>
  <div class="fd-message-box">
   <div class="fd-message-body" ${system?'':'data-fd-conversation-history'} role="region" aria-label="${title}" tabindex="0">${content}</div>
  </div>
  ${actions?`<div class="fd-context-actions fd-message-actions">${actions}</div>`:''}
 </section>`;
}
function frontDeskConversationContent(state, preview){
 if((!state||state.loading||state.error)&&preview?.body)
  return StudioConversation.render([preview],{timeZone:frontDeskTimeZone});
 if(!state||state.loading)return '<p role="status">Loading conversation…</p>';
 if(state.error)return '<p role="status">Conversation unavailable.</p>';
 const {own,related}=state;
 return StudioConversation.render(frontDeskHistoryMessages(state),
    {classify:true,showRecipients:true,timeZone:frontDeskTimeZone})
    + StudioConversation.attachmentList([...(own?.files||[]),...(related?.files||[])]);
}
function frontDeskHistoryMessages(state){
 return [...(state?.own?.messages||[]),...(state?.related?.messages||[]),...(state?.jobMessages||[])];
}
function frontDeskBookingConversationId(entry){
 return frontDeskDetails.get(String(entry.jobId))?.job?.conversationId || entry.job?.conversationId || entry.request?.request?.conversationId;
}
function bindFrontDeskConversationActions(entry){
 const history=genericView.querySelector('[data-fd-conversation-history]');
 if(!history)return;
 window.StudioMessages?.bindConversationActions?.(history,()=>refreshFrontDeskConversation(entry));
 const key=entry.kind==='enquiry'?'enquiry:'+entry.id:'booking-conversation:'+entry.id;
 StudioConversation.watchDelivery(history,frontDeskHistoryMessages(frontDeskDetails.get(key)));
}
function updateFrontDeskConversation(entry,state){
 if(document.body.dataset.studioView!=='frontdesk'||String(frontDeskSelectedEntry)!==String(entry.id))return;
 const history=genericView.querySelector('[data-fd-conversation-history]');
 if(!history)return;
 history.innerHTML=frontDeskConversationContent(state);
 bindFrontDeskConversationActions(entry);
 return history;
}
async function refreshFrontDeskConversation(entry){
 if(entry.kind==='enquiry'){
  const state=await loadFrontDeskConversation(entry.id);
  frontDeskDetails.set('enquiry:'+entry.id,state);
  updateFrontDeskConversation(entry,state);
 }else{
  await loadFrontDeskBookingHistory(entry);
 }
}
function frontDeskAppointmentTabs(entry,panels){
 const active=frontDeskAppointmentTab?.entryId===entry.id?frontDeskAppointmentTab.key:'payment';
 return `<section class="fd-appointment-tabs">
  <div class="fd-appointment-tablist" role="tablist" aria-label="Appointment details">
   ${panels.map(([key,label])=>`<button type="button" id="fd-tab-${key}" role="tab" aria-controls="fd-panel-${key}" aria-selected="${key===active}" tabindex="${key===active?0:-1}" data-fd-appointment-tab="${key}">${esc(label)}</button>`).join('')}
  </div>
  ${panels.map(([key,,content])=>`<section class="fd-appointment-tabpanel" id="fd-panel-${key}" role="tabpanel" aria-labelledby="fd-tab-${key}" tabindex="0" ${key===active?'':'hidden'}>${content}</section>`).join('')}
 </section>`;
}
function bindFrontDeskAppointmentTabs(host,entry,loadGalleries){
 const tabs=[...host.querySelectorAll('[data-fd-appointment-tab]')];
 const activate=tab=>{
  frontDeskAppointmentTab={entryId:entry.id,key:tab.dataset.fdAppointmentTab};
  for(const candidate of tabs){
   const selected=candidate===tab;
   candidate.setAttribute('aria-selected',String(selected));
   candidate.tabIndex=selected?0:-1;
   host.querySelector('#'+candidate.getAttribute('aria-controls')).hidden=!selected;
  }
  if(tab.dataset.fdAppointmentTab==='galleries')loadGalleries();
 };
 tabs.forEach((tab,index)=>{
  tab.addEventListener('click',()=>activate(tab));
  tab.addEventListener('keydown',event=>{
   let next;
   if(event.key==='ArrowLeft')next=(index+tabs.length-1)%tabs.length;
   if(event.key==='ArrowRight')next=(index+1)%tabs.length;
   if(event.key==='Home')next=0;
   if(event.key==='End')next=tabs.length-1;
   if(next===undefined)return;
   event.preventDefault();
   activate(tabs[next]);
   tabs[next].focus();
  });
 });
}
function frontDeskRepeatsDepositBlocker(next,blocker){
 return next?.action?.key==='collect-deposit'&&/^The required deposit\b/i.test(blocker||'');
}
function frontDeskSelectedMarkup(entry){
 if(entry.systemMessage){
  const message=entry.systemMessage,c=message.classification;
  const facts=[
   ['Subtype',window.StudioMessages?.subtypeLabel(c.subtype)||c.subtype],['Source / provider',c.provider],
   ['Date received',frontDeskReceivedMarkup(message.receivedAtUtc),true],['Original message subject',c.originalSubject||message.subject],
   ['Error code',c.errorCode],['Affected recipients',c.affectedRecipients.join(', ')],
   ['Probable cause',c.probableCause],['Recommended corrective action',c.recommendedAction],
   ['Assigned to',message.assignedTo||'Unassigned']
  ];
  const details=`<dl class="fd-context-facts">${facts.map(([label,value,markup])=>frontDeskPanelFact(label,markup?value:esc(value||'—'))).join('')}</dl>
   <div class="studio-message-files" data-fd-message-files role="group" aria-label="Attachments" hidden></div>`;
  const actions=`${message.canManage?'<button type="button" class="action" data-fd-system-manage>Manage message</button>':''}
   <button type="button" class="action" data-fd-system-open>View in Unified Inbox</button>`;
  return `<section class="fd-selected-request fd-context-panel fd-system-panel" aria-label="Selected system message">
   ${frontDeskSubjectMarkup(entry,esc(message.subject),frontDeskGridStatusOf(entry))}
   <div role="alert" data-fd-selection-error></div>
   ${frontDeskMessageSection(StudioConversation.render([{
    id:message.id,sender:c.provider,createdAtUtc:message.receivedAtUtc,isSystemMessage:true,extra:details
   }],{timeZone:frontDeskTimeZone}),actions,true,{title:'Message',system:true})}
  </section>`;
 }
 const next=frontDeskNextRow(entry),due=window.StudioNextActions?.due(next);
 const dueMarkup='<span class="'+(due?.overdue?'fd-due-overdue':'fd-due-label')+'">'+esc(frontDeskActionError?'Unavailable':due?.label||'No due date')+'</span>';
 const responsible=esc(frontDeskActionError?'Unavailable':next?.assignedTo||'Unassigned');
 const initials=String(entry.name||'?').split(/\s+/).slice(0,2).map(part=>part[0]||'').join('');
 const received=frontDeskReceivedMarkup(entry.receivedAtUtc||entry.created);
 const fact=frontDeskPanelFact;
 const nextMarkup='<div data-fd-selected-next></div>';
 if(entry.kind==='enquiry'){
  const enquiryDetail=frontDeskDetails.get('enquiry:'+entry.id),conversation=enquiryDetail?.conversation;
  const client=frontDeskClients.find(c=>String(c.id)===String(next?.clientId||conversation?.clientId||''));
  return `<section class="fd-selected-request fd-context-panel fd-enquiry-panel" aria-label="Selected enquiry">
   <header class="fd-customer-heading">
    <span class="fd-initials">${esc(initials)}</span>
    <div>
     <div class="fd-enquiry-contact-topline">
      <h2>${esc(entry.name)}</h2>
      <div class="fd-context-actions">
       <button type="button" class="action" data-fd-open-conversation>Open Conversation</button>
       ${client?'<button type="button" class="fd-text-action" data-fd-edit-enquiry-client>✎ Edit customer</button>':''}
      </div>
     </div>
     <p>${esc(entry.contact||'Contact not supplied')}</p>
    </div>
   </header>
   <section class="fd-context-section">
    ${frontDeskSubjectMarkup(entry,esc(entry.title))}
    <div class="fd-appointment-columns fd-enquiry-columns">
     <section class="fd-appointment-column" aria-label="Enquiry information"><dl class="fd-context-facts">${fact('Reference',esc(entry.reference||'Not supplied'))}${fact('Location',esc(entry.location||'Not assigned'))}${fact('Responsible person',responsible)}</dl></section>
     <section class="fd-appointment-column" aria-label="Received and follow-up dates"><dl class="fd-context-facts">${fact('Date received',received)}${fact('Date due',dueMarkup+'<span class="fd-enquiry-due-edit" data-fd-due-edit></span>')}</dl></section>
     <section class="fd-appointment-column fd-appointment-action" aria-label="Next required action">${nextMarkup}
      <div class="fd-context-actions"><button type="button" class="primary" data-fd-prepare ${next?.canManage?'':'disabled'}>Prepare booking</button></div>
     </section>
    </div>
   </section>
   ${frontDeskClientGallerySection(client?.id||next?.clientId||conversation?.clientId)}
   <div role="alert" data-fd-selection-error></div>
   <section class="fd-context-section fd-enquiry-reading">
    ${frontDeskMessageSection(frontDeskConversationContent(enquiryDetail,{id:entry.id,sender:entry.name,channel:entry.source,
      createdAtUtc:entry.receivedAtUtc||entry.created,body:entry.enquiry?.body||entry.enquiry?.message||entry.enquiry?.preview}),
     next?.canManage?'<button type="button" class="action" data-fd-conversation>Reply</button>':'',entry.enquiry?.canDismiss)}
    ${next?.canManage&&conversation?`<div class="fd-reading-split" role="separator" tabindex="0" aria-label="Resize Message and Notes" aria-orientation="horizontal" aria-valuenow="50" title="Drag up or down to resize Message and Notes">
     <svg width="26" height="22" viewBox="0 0 26 22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 7l4-4 4 4M3 11h20M9 15l4 4 4-4"/></svg>
    </div>`+frontDeskNotesSection(entry,true):''}
   </section>
  </section>`;
 }
 const detail=frontDeskDetails.get(String(entry.jobId)),job=detail?.job||entry.job||{},request=entry.request?.request||{};
 const client=frontDeskClients.find(c=>String(c.id)===String(job.clientId||request.clientId));
 const reception=frontDeskSelectedReception(entry);
 const financial=detail?.financial||null;
 const paid=financial?.paid,balance=financial?.balance;
 const snapshot=detail?.view?.data||{},sessions=snapshot.sessions||[],crew=[...new Set(sessions.flatMap(s=>(s.crew||[]).map(c=>c.display_name||c.user_name)).filter(Boolean))];

 const jobCount=client?frontDeskJobs.filter(j=>j.clientId===client.id).length:0;
 const subjects=Array.isArray(detail?.subjects)?detail.subjects.filter(person=>!person.isSystem):null;

 const pending=entry.request&&!['Confirmed','Cancelled'].includes(entry.request.status);
 const access=detail?.access?.permissions||detail?.access||{};
 const canPay=!!financial&&access.usePos&&(pending?(balance===null||balance>0):balance>0)&&
    !['Cancelled','Archived'].includes(job.status)&&entry.request?.status!=='Cancelled';
 const depositRequired=financial?.requiredDeposit;
 const depositOutstanding=financial?.depositOutstanding;
 const blocker=detail?.view?.bookingConfirmationBlocker;
 const confirmation=detail?.view?.data?.stage==='Pending'&&detail.view.canFrontDesk===true&&blocker==null
    ?'<button type="button" class="primary" data-fd-confirm>Confirm booking</button>'
    :blocker&&!frontDeskRepeatsDepositBlocker(next,blocker)?'<p>'+esc(blocker)+'</p>':'';
 const showDeposit=pending&&depositRequired>0;
 const paymentActions=[
  canPay?'<button type="button" class="primary" data-fd-payment>Receive Payment</button>':'',
  financial&&entry.jobId&&(access.usePos||access.viewFinancials)?'<button type="button" class="action" data-fd-payment-history>View receipts and payments</button>':'',
  financial&&entry.jobId&&access.refundVoidPos&&paid>0?'<button type="button" class="action" data-fd-issue-refund>Request refund</button>':'',
  showDeposit&&access.usePos&&depositOutstanding>0?'<button type="button" class="action" data-fd-deposit-request disabled>Request Deposit</button>':''
 ].join('');
 const depositStatus=showDeposit&&access.usePos?`<small data-fd-deposit-status role="status">Loading request status…</small>${depositOutstanding>0?'':'<small>Deposit requirement met</small>'}`:'';
 const payment=`<section class="fd-payment-card" aria-label="Payment information">
  <div class="fd-payment-card-body">
   ${financial?StudioCommercialUI.priceSummary(financial.pricing,{...financial,paidLabel:'Paid to Date'},{asTable:true,missingAmount:'Price not set'}):`<p>${detail?.loading?'Loading payment summary…':'Payment summary unavailable.'}</p>`}
   ${showDeposit?`<section class="fd-payment-deposit" aria-label="Deposit"><h3>Deposit</h3>
    ${StudioCommercialUI.moneyRows([['Required deposit',depositRequired],['Deposit paid',financial.depositPaid],
       ['Deposit outstanding',depositOutstanding,true]],financial.currency,{asTable:true,label:'Deposit'})}
   </section>`:''}
  </div>
  ${paymentActions||depositStatus?`<div class="fd-payment-card-actions" role="group" aria-label="Payment actions">
   <div class="fd-context-actions">${paymentActions}</div>${depositStatus}
  </div>`:''}
 </section>`;
 const bookingDetails=entry.jobId?`<dl class="fd-context-facts">${fact('Photographer',esc(crew.join(', ')||'Not assigned'))}${fact('Job owner',esc(snapshot.owner||job.jobOwner||job.jobLead||'Not assigned'))}${fact('Subjects',subjects?esc(subjects.length):'Unavailable')}${fact('Session plan','<button type="button" class="fd-text-action" data-fd-session-plan>View session plan →</button>')}</dl>`:'<p>Session details are available once the booking has a linked job.</p>';
 const galleries=frontDeskClientGallerySection(client?.id||job.clientId||request.clientId,false,false)||'<p>No client is linked to this record.</p>';
 return `<section class="fd-selected-request fd-context-panel fd-appointment-panel" aria-label="Selected customer">
 <header class="fd-customer-heading"><span class="fd-initials">${esc(initials)}</span><div><h2>${esc(client?.displayName||entry.name)} ${jobCount>1?'<small class="fd-returning">Returning client</small>':''}</h2><p>${esc(client?.phone||request.clientPhone||'')}${(client?.phone||request.clientPhone)&&(client?.email||request.clientEmail)?' · ':''}${esc(client?.email||request.clientEmail||entry.contact||'')}</p></div>${client?'<button type="button" class="fd-text-action" data-fd-edit-client>✎ Edit customer</button>':''}</header>
 <section class="fd-context-section">${frontDeskBookingDetailsMarkup(entry,frontDeskGridStatusOf({...entry,job}),bookingDetails)}
 <div class="fd-appointment-columns">
  <section class="fd-appointment-column" aria-label="Appointment information"><dl class="fd-context-facts">${fact('Reference',esc(entry.reference||'Not supplied'))}${fact('Location',esc(entry.location||'Not assigned'))}${fact('Responsible person',responsible)}</dl></section>
  <section class="fd-appointment-column" aria-label="Dates and time"><dl class="fd-context-facts">${fact('Appointment date',frontDeskAppointmentDateMarkup(entry.date,entry.startsAtUtc)+`<span class="fd-appointment-countdown" data-fd-appointment-countdown ${reception.countdown?'':'hidden'}>${esc(reception.countdown)}</span>`)}${fact('Date received',received)}${fact('Date due',dueMarkup+'<span data-fd-due-edit style="display:inline-flex;margin-inline-start:.5rem;vertical-align:middle"></span>')} </dl></section>
  <section class="fd-appointment-column fd-appointment-action" aria-label="Next required action"><div data-fd-selected-next ${reception.action?'hidden':''}></div><div class="fd-context-quick" data-fd-arrival-action>${reception.action}</div><div class="fd-context-quick">${pending?confirmation:''}${entry.request?.status==='Confirmed'&&entry.jobId&&access.replyRequester?'<button type="button" class="fd-text-action" data-fd-whatsapp-confirmation hidden>Send confirmation via WhatsApp</button>':''}${entry.request&&entry.jobId&&access.viewConversation?'<button type="button" class="fd-text-action" data-fd-reminders>Client reminders</button>':''}</div></section>
 </div></section>
 <section class="fd-context-section" data-fd-arrival-status ${reception.status?'':'hidden'}><h3>Customer arrival</h3><div data-fd-arrival-detail>${reception.status}</div></section>
 ${detail?.error?'<p role="alert">'+esc(detail.error)+'</p><button type="button" class="fd-text-action" data-fd-detail-retry>Retry details</button>':''}
 <div role="alert" data-fd-selection-error></div>
 ${frontDeskAppointmentTabs(entry,[
  ['payment','Payment Summary',payment],
  ['galleries','Client Galleries',galleries],
  ['notes','Notes',frontDeskNotesSection(entry,entry.jobId&&(access.editJob||access.manageProduction),detail?.loading?'Loading notes…':undefined)]
 ])}
 ${entry.jobId||frontDeskBookingConversationId(entry)?frontDeskMessageSection(
    frontDeskConversationContent(frontDeskDetails.get('booking-conversation:'+entry.id)),
    frontDeskBookingConversationId(entry)&&(!entry.jobId||access.replyRequester)
        ?'<button type="button" class="action" data-fd-conversation>Reply</button>':'',false):''}
 </section>`;

}
async function bindFrontDeskMessageFiles(host, entry) {
 const key = 'message-files:' + entry.kind + ':' + entry.id;
 let request = frontDeskDetails.get(key);
 if (!request) {
  request = json('/api/messages/email/' + encodeURIComponent(entry.id) + '/original').then(original => original.files);
  frontDeskDetails.set(key, request);
 }

 try {
  const files = await request;
  if (!host.isConnected || frontDeskDetails.get(key) !== request) return;
  const icon = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 11.5l-9.2 9.2a5 5 0 0 1-7.1-7.1l9.2-9.2a3.5 3.5 0 0 1 5 5l-9.2 9.2a1.5 1.5 0 0 1-2.1-2.1l8.5-8.5"/></svg>';
  host.innerHTML = files.filter(file => file.fileName && /^\/api\/(?:message-)?attachments\/[\w-]+$/.test(file.url))
   .map(file => `<a href="${esc(file.url)}" data-studio-attachment-name="${esc(file.fileName)}" target="_blank" rel="noopener">${icon}<span>${esc(file.fileName)}</span></a>`).join('');
  host.hidden = !host.firstElementChild;
 } catch (error) {
  if (frontDeskDetails.get(key) === request) frontDeskDetails.delete(key);
  if (!host.isConnected || error.status === 403) return;
  host.innerHTML = '<span role="status">Attachments unavailable.</span>';
  host.hidden = false;
 }
}
function bindFrontDeskDismissal(button, entry) {
 const key = entry.kind + ':' + entry.id;
 button.disabled = frontDeskDismissals.has(key);
 button.onclick = async () => {
  if (frontDeskDismissals.has(key)) return;
  frontDeskDismissals.add(key);
  button.disabled = true;
  const collection = entry.systemMessage ? 'system-messages' : 'enquiries';
  const options = {method:'PUT'};
  if (!entry.systemMessage) {
   options.headers = {'Content-Type':'application/json'};
   options.body = JSON.stringify({incomingMessageCount:entry.enquiry.incomingMessageCount});
  }
  try {
   await json('/api/frontdesk/' + collection + '/' + encodeURIComponent(entry.id) + '/dismissal', options);
   if (document.body.dataset.studioView !== 'frontdesk') return;
   const keepFocus = button.isConnected && frontDeskSelectedEntry === entry.id;
   const refresh = showFrontDesk({workspaceId:frontDeskDashboardWorkspace});
   const revision = frontDeskLoadRevision;
   await refresh;
   if (keepFocus && frontDeskLoadRevision === revision && document.activeElement === document.body)
    (genericView.querySelector('[data-fd-row-open][aria-selected="true"]') || genericView.querySelector('[data-fd-type]'))?.focus();
  } catch (error) {
   if (document.body.dataset.studioView === 'frontdesk' && frontDeskSelectedEntry === entry.id) {
    const status = genericView.querySelector('[data-fd-selection-error]');
    if (status) status.textContent = error.message;
   }
  } finally {
   frontDeskDismissals.delete(key);
   if (frontDeskSelectedEntry === entry.id) {
    const currentButton = genericView.querySelector('[data-fd-dismiss-message]');
    if (currentButton) currentButton.disabled = false;
   }
  }
 };
}
function bindFrontDeskBookingDetails(host,entry){
 const disclosure=host.querySelector('[data-fd-booking-disclosure]');
 if(!disclosure)return;
 const toggle=disclosure.querySelector('[data-fd-booking-details-toggle]');
 const details=disclosure.querySelector('#fd-booking-details');
 const setOpen=open=>{
  frontDeskBookingDisclosure=open?entry.id:null;
  toggle.setAttribute('aria-expanded',String(open));
  toggle.title=open?'Hide booking details':'Show booking details';
  details.hidden=!open;
 };
 toggle.addEventListener('click',()=>setOpen(details.hidden));
 host.addEventListener('click',event=>{
  if(!details.hidden&&!disclosure.contains(event.target))setOpen(false);
 });
 host.addEventListener('keydown',event=>{
  if(event.key!=='Escape'||details.hidden)return;
  event.preventDefault();
  setOpen(false);
  toggle.focus();
 });
}
function bindFrontDeskSelection(entry){
 clearTimeout(frontDeskArrivalTimer);
 if(!entry)return;const host=genericView.querySelector('.fd-selected-request');if(!host)return;
 const nextHost=host.querySelector('[data-fd-selected-next]');
 if(window.StudioNextActions&&nextHost){
  const next=frontDeskNextRow(entry);
  const blocker=frontDeskDetails.get(String(entry.jobId))?.view?.bookingConfirmationBlocker;
  const displayedNext=frontDeskRepeatsDepositBlocker(next,blocker)?{...next,action:{...next.action,reason:blocker}}:next;
  const actionKey=next?.action?.key;
  const hasDirectAction=actionKey==='confirm-booking'&&host.querySelector('[data-fd-confirm]');
  StudioNextActions.mount(nextHost,displayedNext,{
   compact:true,showAction:!hasDirectAction,showResponsibility:false,showDue:false,editHost:host.querySelector('[data-fd-due-edit]')
  });
 }
 const galleries=host.querySelector('[data-fd-client-galleries]');
 let galleriesMounted=false;
 const loadGalleries=()=>{
  if(!galleries||galleriesMounted)return;
  galleriesMounted=true;
  bindFrontDeskClientGalleries(galleries,galleries.dataset.fdClientGalleries);
 };
 if(!galleries?.closest('[role="tabpanel"][hidden]'))loadGalleries();
 bindFrontDeskAppointmentTabs(host,entry,loadGalleries);
 bindFrontDeskBookingDetails(host,entry);
 bindFrontDeskReadingSplit(host);
 bindFrontDeskConversationActions(entry);
 const files=host.querySelector('[data-fd-message-files]');
 if(files)void bindFrontDeskMessageFiles(files,entry);
 const fail=error=>{if(host.isConnected)host.querySelector('[data-fd-selection-error]').textContent=error.message||String(error);};
 const dismiss=host.querySelector('[data-fd-dismiss-message]');
 if(dismiss)bindFrontDeskDismissal(dismiss,entry);
 if(entry.systemMessage){
  const message=entry.systemMessage;
  host.querySelector('[data-fd-system-open]').onclick=()=>window.openStudioInboxMessage(message.threadId,message.id,null,'SystemMessage').catch(fail);
  const manage=host.querySelector('[data-fd-system-manage]');
  if(manage)manage.onclick=()=>window.StudioMessages.manageClassification(message.id,()=>showFrontDesk({workspaceId:frontDeskDashboardWorkspace})).catch(fail);
  return;
 }
 host.querySelector('[data-fd-open-selected]')?.addEventListener('click',()=>openFrontDeskJob(entry.jobId).catch(fail));
 const openConversation=(focusReply,allowLinked=false)=>{
  const id=entry.kind==='enquiry'?entry.id:frontDeskBookingConversationId(entry);
  if(id)window.StudioNextActions?.openEnquiry(id,{focusReply,allowLinked,onSent:()=>refreshFrontDeskConversation(entry)}).catch(fail);
 };
 host.querySelector('[data-fd-open-conversation]')?.addEventListener('click',()=>openConversation(false));
 host.querySelector('[data-fd-conversation]')?.addEventListener('click',()=>openConversation(true,entry.kind!=='enquiry'));
 host.querySelector('[data-fd-prepare]')?.addEventListener('click',()=>openEnquiryBooking(entry.id,frontDeskNextRow(entry)?.clientId).catch(fail));
 host.querySelector('[data-fd-payment]')?.addEventListener('click',()=>takeFrontDeskPayment(entry).catch(fail));
 host.querySelector('[data-fd-payment-history]')?.addEventListener('click',()=>window.StudioRegister.paymentHistory(entry.jobId).catch(fail));
 host.querySelector('[data-fd-issue-refund]')?.addEventListener('click',()=>pickFrontDeskSale('IssueRefund',entry.jobId).catch(fail));
 host.querySelector('[data-fd-session-plan]')?.addEventListener('click',()=>studioNavigate('session-plan',{jobId:entry.jobId}).catch(fail));
 host.querySelector('[data-fd-edit-client]')?.addEventListener('click',()=>editFrontDeskCustomer(frontDeskDetails.get(String(entry.jobId))?.job?.clientId||entry.job?.clientId||entry.request?.request?.clientId).catch(error=>{if(host.isConnected)fail(error);else alert(error.message);}));

 bindFrontDeskArrival(host,entry);
 host.querySelector('[data-fd-arrival-action]')?.addEventListener('click',async event=>{
  const button=event.target.closest('[data-fd-reception-action]');
  const businessDate=frontDeskVisitDate(entry);
  if(!button||button.disabled||businessDate!==frontDeskDateKey(new Date()))return;
  const action=button.dataset.fdReceptionAction;
  button.disabled=true;
  const operationId=button.dataset.operationId||(button.dataset.operationId=crypto.randomUUID());
  try {
   await json('/api/frontdesk/jobs/'+encodeURIComponent(entry.jobId)+'/reception',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operationId,businessDate,action})
   });
   if(document.body.dataset.studioView==='frontdesk')await showFrontDesk({workspaceId:frontDeskDashboardWorkspace});
  } catch(error){fail(error);button.disabled=false;}
 });
 host.querySelector('[data-fd-reminders]')?.addEventListener('click',()=>window.StudioClientReminders.open(entry.jobId));
 const whatsappConfirmation=host.querySelector('[data-fd-whatsapp-confirmation]');
 if(whatsappConfirmation){
  const requestId=crypto.randomUUID();
  void json('/api/messages/whatsapp/available').then(status=>{whatsappConfirmation.hidden=!status?.enabled;}).catch(()=>{});
  whatsappConfirmation.onclick=async()=>{
   whatsappConfirmation.disabled=true;
   try{
    await json('/api/frontdesk/booking-requests/'+encodeURIComponent(entry.request.id)+'/whatsapp-confirmation',
     {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({requestId})});
    host.querySelector('[data-fd-selection-error]').textContent='Confirmation queued via WhatsApp.';
   }catch(error){fail(error);whatsappConfirmation.disabled=false;}
  };
 }
 host.querySelector('[data-fd-confirm]')?.addEventListener('click',async event=>{const button=event.currentTarget;button.disabled=true;try{if(!entry.jobId)throw Error('This request has no linked job.');const workflow=await json('/api/jobs/'+entry.jobId+'/workflow-graph');await json('/api/jobs/'+entry.jobId+'/workflow-graph/actions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'confirm-booking',expectedRevision:workflow.revision,operationId:crypto.randomUUID(),reason:''})});frontDeskDetails.delete(String(entry.jobId));await showFrontDesk({workspaceId:frontDeskDashboardWorkspace});}catch(error){fail(error);button.disabled=false;}});
 const depositStatus=host.querySelector('[data-fd-deposit-status]'),depositButton=host.querySelector('[data-fd-deposit-request]');
 let depositState=null,depositSending=false;
 const refreshDepositStatus=async()=>{
  if(!depositStatus||!host.isConnected)return;
  try{
   const value=await json('/api/frontdesk/booking-requests/'+entry.request.id+'/deposit-delivery');
   if(!host.isConnected)return;
   depositState=value;
   const accepted=value.providerAcceptedAtUtc;
   depositStatus.textContent=value.state==='NotRequested'?'No deposit request sent':accepted?'Accepted by '+(value.channel||'messaging')+' provider · '+new Date(accepted).toLocaleString():((value.channel||'Delivery')+': '+String(value.state||'Unknown').replace(/([a-z])([A-Z])/g,'$1 $2')+(value.lastError?' · '+value.lastError:''));
   if(depositButton){depositButton.textContent=value.messageId?'Send reminder':'Request Deposit';depositButton.disabled=depositSending||!!value.messageId&&!(accepted||value.state==='Failed');}
  }catch(error){if(host.isConnected){depositStatus.textContent='Deposit request status unavailable';if(depositButton)depositButton.disabled=true;}}
 };
 depositButton?.addEventListener('click',async()=>{
  if(depositSending||!depositState)return;
  const reminder=!!depositState.messageId;
  depositSending=true;depositButton.disabled=true;
  try{
   const channels=await json('/api/frontdesk/deposit-delivery-channels');
   if(!channels.length)throw Error('No deposit delivery channel is configured.');
   if(!host.isConnected)return;
   const preferred=channels.includes(depositState.channel)?depositState.channel:channels[0];
   const booking=entry.request.request;
   const due=Math.max(0,Number(booking.requiredDeposit||0)-Number(entry.request.recordedDeposit||0));
   const action=reminder?'Send Reminder':'Send Request';
   const fields=`<div class="studio-dialog-context"><strong>${esc(booking.clientName)} · ${esc(booking.title)}</strong></div>
    <dl class="studio-dialog-amounts"><div><dt>Deposit remaining</dt><dd>${money(due)}</dd></div></dl>
    <label>Delivery channel<select name="channel" required autofocus>${channels.map(channel=>`<option value="${esc(channel)}" ${channel===preferred?'selected':''}>${esc(channel)}</option>`).join('')}</select></label>`;
   const decision=await studioDialogDecision(reminder?'Send deposit reminder':'Request Deposit',fields,action);
   if(!decision||!host.isConnected)return;
   await json('/api/frontdesk/booking-requests/'+entry.request.id+'/deposit-requested?channel='+encodeURIComponent(decision.channel)+(reminder?'&reminder=true':''),{method:'POST'});
  }catch(error){fail(error);}finally{depositSending=false;await refreshDepositStatus();}

 });
 if(depositStatus){
  refreshDepositStatus();
  const timer=setInterval(()=>{if(!host.isConnected){clearInterval(timer);return;}if(!depositSending)refreshDepositStatus();},15000);
 }
 host.querySelector('[data-fd-edit-enquiry-client]')?.addEventListener('click',()=>editFrontDeskCustomer(frontDeskNextRow(entry)?.clientId||frontDeskDetails.get('enquiry:'+entry.id)?.conversation?.clientId).catch(error=>{if(host.isConnected)fail(error);else alert(error.message);}));

 const noteForm=host.querySelector('[data-fd-inline-note]');
 if(noteForm)bindFrontDeskInlineNote(noteForm,entry);
 host.querySelector('[data-fd-detail-retry]')?.addEventListener('click',()=>{frontDeskDetails.delete(String(entry.jobId));loadFrontDeskSelectedDetails(entry);});
 if(entry.kind==='enquiry'&&!frontDeskDetails.has('enquiry:'+entry.id))loadFrontDeskEnquiryDetails(entry);
 if(entry.jobId&&!frontDeskDetails.has(String(entry.jobId)))loadFrontDeskSelectedDetails(entry);
 if(entry.kind!=='enquiry'&&host.querySelector('[data-fd-conversation-history]')&&!frontDeskDetails.has('booking-conversation:'+entry.id))
  loadFrontDeskBookingHistory(entry);
}
async function loadFrontDeskConversation(id,jobId){
 const url='/api/conversations/'+encodeURIComponent(id);
 const conversation=id?await json(url).catch(()=>null):null;
 jobId=jobId||conversation?.jobId;
 if(!conversation&&id&&!jobId)return {error:true};
 const [own,related,jobMessages]=await Promise.all([
  conversation?StudioConversation.loadLegacy({...conversation,id}):null,
  StudioConversation.related(jobId,id),StudioConversation.jobThread(jobId)
 ]);
 return {conversation,own,related,jobMessages};
}
async function loadFrontDeskBookingHistory(entry){
 const key='booking-conversation:'+entry.id,state={loading:true};
 frontDeskDetails.set(key,state);
 Object.assign(state,await loadFrontDeskConversation(frontDeskBookingConversationId(entry),entry.jobId),{loading:false});
 if(frontDeskDetails.get(key)===state)updateFrontDeskConversation(entry,state);
}
async function loadFrontDeskEnquiryDetails(entry){
 const key='enquiry:'+entry.id,state={loading:true};frontDeskDetails.set(key,state);
 Object.assign(state,await loadFrontDeskConversation(entry.id));
 state.loading=false;
 if(frontDeskDetails.get(key)===state&&document.body.dataset.studioView==='frontdesk'&&String(frontDeskSelectedEntry)===String(entry.id)&&genericView.querySelector('.fd-selected-request')){genericView.querySelector('.fd-selected-request').outerHTML=frontDeskSelectedMarkup(entry);bindFrontDeskSelection(entry);}
}
function bindFrontDeskInlineNote(form,entry){
 const input=form.elements.body,status=form.querySelector('[data-fd-note-status]');
 const key=frontDeskNoteDetailsKey(entry),isEnquiry=entry.kind==='enquiry';
 const url=isEnquiry?'/api/conversations/'+encodeURIComponent(entry.id)+'/messages':'/api/jobs/'+encodeURIComponent(entry.jobId)+'/notes';
 let jobDraft;
 input.addEventListener('keydown',event=>{
  if(event.key!=='Enter'||event.shiftKey||event.isComposing)return;
  event.preventDefault();
  if(!event.repeat)form.requestSubmit();
 });
 form.addEventListener('submit',async event=>{
  event.preventDefault();
  const body=input.value.trim();
  if(!body||frontDeskSavingNotes.has(key))return;
  frontDeskSavingNotes.add(key);
  input.readOnly=true;
  status.textContent='Saving note…';
  let saved=false;
  try{
   if(!isEnquiry&&jobDraft?.body!==body)jobDraft={id:crypto.randomUUID(),body};
   const payload=isEnquiry?{body,isInternal:true,sendingIdentity:'Workspace'}:jobDraft;
   await json(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
   saved=true;
   input.value='';
   jobDraft=undefined;
   const state=frontDeskDetails.get(key);
   if(isEnquiry){
    const updated=await loadFrontDeskConversation(entry.id);
    if(updated.error)throw Error('Conversation unavailable.');
    if(state&&frontDeskDetails.get(key)===state){
     Object.assign(state,updated);
     const history=updateFrontDeskConversation(entry,state);
     if(history)history.scrollTop=history.scrollHeight;
    }
   }else{
    const savedNotes=await json(url);
    if(state)state.notes=savedNotes;
    if(document.body.dataset.studioView==='frontdesk'&&String(frontDeskSelectedEntry)===String(entry.id)){
     const notes=genericView.querySelector('[data-fd-saved-notes]');
     if(notes){
      notes.innerHTML=frontDeskNotesMarkup(frontDeskSavedNotes(entry));
      notes.scrollTop=0;
     }
    }
   }
   status.textContent='Note saved.';
  }catch(error){
   status.textContent=saved?'Note saved. Saved notes could not be refreshed.':error.message||String(error);
  }finally{
   input.readOnly=false;
   frontDeskSavingNotes.delete(key);
  }
 });
}
async function loadFrontDeskSelectedDetails(entry){
 const key=String(entry.jobId),state={loading:true};frontDeskDetails.set(key,state);
 if(document.body.dataset.studioView==='frontdesk'&&String(frontDeskSelectedEntry)===String(entry.id)&&genericView.querySelector('.fd-selected-request')){genericView.querySelector('.fd-selected-request').outerHTML=frontDeskSelectedMarkup(entry);bindFrontDeskSelection(entry);}
 const results=await Promise.allSettled([json('/api/jobs/'+key),json('/api/jobs/'+key+'/connected-workflow'),json('/api/jobs/'+key+'/session-plan'),json('/api/jobs/'+key+'/notes'),json('/api/jobs/'+key+'/access'),json('/api/jobs/'+key+'/payment-summary').catch(()=>null)]);
 if(frontDeskDetails.get(key)!==state)return;
 state.loading=false;const names=['job','view','subjects','notes','access','financial'];results.forEach((result,i)=>{if(result.status==='fulfilled')state[names[i]]=result.value;else state.error='Some job details could not be loaded.';});

 const panel=genericView.querySelector('.fd-selected-request');
 if(document.body.dataset.studioView==='frontdesk'&&String(frontDeskSelectedEntry)===String(entry.id)&&panel){
  const focusedTab=panel.contains(document.activeElement)&&document.activeElement.matches('[data-fd-appointment-tab]');
  panel.outerHTML=frontDeskSelectedMarkup(entry);
  bindFrontDeskSelection(entry);
  if(focusedTab)genericView.querySelector('[data-fd-appointment-tab][aria-selected="true"]')?.focus({preventScroll:true});
 }
}

async function openFrontDeskInquiry(){
    const d=frontDeskDialog('New Inquiry',`<label>Workspace<select name="workspace" required>${frontDeskWorkspaces.map(w=>`<option value="${esc(w.id)}">${esc(w.name)}</option>`).join('')}</select></label><label>Client name<input name="name" required maxlength="200"></label><label>Contact email<input name="email" type="email" required maxlength="320"></label><label>Subject<input name="subject" required maxlength="200"></label><label>Inquiry<textarea name="body" required maxlength="10000"></textarea></label>`);
    d.querySelector('form').onsubmit=async e=>{e.preventDefault();const f=e.currentTarget,b=f.querySelector('[type=submit]');b.disabled=true;try{await json('/api/interactions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workspaceId:f.elements.workspace.value,destination:null,contactName:f.elements.name.value,contactAddress:f.elements.email.value,subject:f.elements.subject.value,body:f.elements.body.value,channel:'WalkIn'})});d.close();await showFrontDesk();}catch(e){f.querySelector('[role=alert]').textContent=e.message;b.disabled=false;}};
}
function selectFrontDeskClient(clientId){
    frontDeskSelectedClientId=clientId;
    const dialog=studioDialog('Client history','<div id="frontDeskClientContext" class="frontdesk-client-context"></div>');
    renderFrontDeskClientContext().catch(e=>dialog.querySelector('#frontDeskClientContext').textContent=e.message);
}

function renderFrontDeskClientResults(){
    const host=document.getElementById('frontDeskClientResults');if(!host)return;
    const term=frontDeskClientTerm.trim().toLowerCase();
    const clients=frontDeskClients.filter(c=>!term||[c.displayName,c.email,c.phone].join(' ').toLowerCase().includes(term)).slice(0,30);
    host.innerHTML=clients.map(c=>`<button type="button" class="frontdesk-client-row ${frontDeskSelectedClientId===c.id?'active':''}" data-frontdesk-client="${c.id}"><strong>${esc(c.displayName)}</strong><small>${esc(c.email||c.phone||'No contact detail')}</small><span>${frontDeskJobs.filter(j=>j.clientId===c.id&&j.status!=='Completed').length} active</span></button>`).join('')||'<p class="muted">No clients found.</p>';
    host.querySelectorAll('[data-frontdesk-client]').forEach(b=>b.onclick=()=>selectFrontDeskClient(b.dataset.frontdeskClient));

}
async function renderFrontDeskClientContext(){
    const host=document.getElementById('frontDeskClientContext');if(!host)return;
    const client=frontDeskClients.find(c=>c.id===frontDeskSelectedClientId);if(!client){host.innerHTML='<p class="muted">Select a client.</p>';return;}
    const jobs=frontDeskJobs.filter(j=>j.clientId===client.id);
    const jobIds=new Set(jobs.map(j=>j.id));
    const upcoming=frontDeskSchedule.filter(entry=>entry.jobId&&jobIds.has(entry.jobId)&&new Date(entry.startsAtUtc)>=new Date()).sort((a,b)=>new Date(a.startsAtUtc)-new Date(b.startsAtUtc));
    const invoices=frontDeskInvoices.filter(invoice=>jobIds.has(invoice.jobId));
    const outstanding=invoices.filter(invoice=>['Issued','Overdue'].includes(invoice.status));
    const quotes=await json('/api/frontdesk/quotes?clientId='+encodeURIComponent(client.id)).catch(()=>[]);
    const associated=[...new Set(jobs.map(job=>frontDeskWorkspaces.find(w=>w.id===job.workspaceId)?.name).filter(Boolean))];
    host.innerHTML=`<div class="frontdesk-client-heading"><div><h2>${esc(client.displayName)}</h2><p>${esc(client.email||'')}${client.phone?' · '+esc(client.phone):''}</p><small>${associated.length?esc(associated.join(' · ')):'No associated workspaces yet'}</small></div><button class="action" onclick="showFrontDeskClients()">Open Client</button></div>
    <div class="frontdesk-context-actions"><button class="primary" onclick="createFrontDeskClientJob('${client.id}')">New Job</button><button class="action" onclick="openPendingBookingForm(null,frontDeskClients.find(c=>c.id==='${client.id}'))">New Booking</button><button class="action" onclick="showClientQuotes('${client.id}')">Create / Send Quote</button><button class="action" onclick="takeFrontDeskClientPayment('${client.id}')">Receive Payment</button></div>
    <div class="frontdesk-client-summary"><span><b>${jobs.filter(j=>j.status!=='Completed').length}</b> current jobs</span><span><b>${upcoming.length}</b> upcoming bookings / shoots</span><span><b>${quotes.filter(q=>!['Converted'].includes(q.status)).length}</b> open quotes</span><span><b>${outstanding.length}</b> outstanding invoices</span><span><b>${money(jobs.reduce((sum,j)=>sum+studioFinancials(j).balance,0))}</b> outstanding</span></div>
    ${frontDeskClientGallerySection(client.id)}
    <h3>Jobs → Workspaces</h3><div class="frontdesk-client-jobs">${jobs.map(job=>`<article class="front-desk-row"><div><strong>${esc(job.title)}</strong><small>${esc(frontDeskWorkspaces.find(w=>w.id===job.workspaceId)?.name||'Workspace')} · ${esc(job.status)}${job.eventDate?' · '+esc(job.eventDate):''}</small></div><div class="front-desk-actions"><button class="action" onclick="showFrontDeskFlow('${job.id}')">Next action / Flow</button><button class="action" onclick="messageFrontDeskJob('${job.id}','workspace')">Message Workspace</button><button class="action" onclick="messageFrontDeskJob('${job.id}','escalate')">Escalate</button><button class="action" onclick="messageFrontDeskJob('${job.id}','finance')">Accounts / Finance</button><button class="primary" data-frontdesk-job="${job.id}">Open</button></div></article>`).join('')||'<p class="muted">No linked jobs yet.</p>'}</div>
    ${upcoming.length?`<h3>Upcoming</h3><div class="frontdesk-client-jobs">${upcoming.slice(0,8).map(entry=>`<article class="front-desk-row"><div><strong>${esc(entry.title)}</strong><small>${esc(new Date(entry.startsAtUtc).toLocaleString())} · ${esc(entry.location||'Location not set')}</small></div>${entry.jobId?`<button type="button" class="action" data-frontdesk-job="${entry.jobId}">Open job</button>`:''}</article>`).join('')}</div>`:''}
    ${quotes.length?`<h3>Quotes</h3><div class="frontdesk-client-jobs">${quotes.slice(0,5).map(q=>`<article class="front-desk-row"><div><strong>${esc(q.request?.title||'Quote')}</strong><small>${esc(q.status)} · ${money(q.total)}</small></div></article>`).join('')}</div>`:''}`;
    bindFrontDeskClientGalleries(host.querySelector('[data-fd-client-galleries]'),client.id);
    host.querySelectorAll('[data-confirm-booking]').forEach(b=>b.onclick=async()=>{b.disabled=true;try{const v=await json('/api/jobs/'+b.dataset.confirmBooking+'/workflow-graph');const reason='';if(reason===null){b.disabled=false;return;}await json('/api/jobs/'+b.dataset.confirmBooking+'/workflow-graph/actions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'confirm-booking',expectedRevision:v.revision,operationId:crypto.randomUUID(),reason})});await showFrontDesk();}catch(error){alert(error.message);b.disabled=false;}});
    host.querySelectorAll('[data-frontdesk-job]').forEach(b=>b.onclick=()=>openFrontDeskJob(b.dataset.frontdeskJob));
}
async function createFrontDeskClientJob(clientId){
    const client=frontDeskClients.find(c=>c.id===clientId);if(!client)return;
    const dialog=frontDeskDialog('New Job',`<p>${esc(client.displayName)}</p><button type="button" data-template-preview disabled>Preview workflow</button><div data-template-services class="sg-service-list"></div><label>Workspace<select name="workspace" required>${frontDeskWorkspaces.filter(w=>String(w.routeKey||'').toLowerCase()!=='accounts-finance').map(w=>`<option value="${w.id}">${esc(w.name)}</option>`).join('')}</select></label><label>Job title<input name="title" required maxlength="200"></label><label>Event date<input name="date" type="date"></label>`);
    dialog.querySelector('form').onsubmit=async e=>{e.preventDefault();const form=e.currentTarget;try{await json('/api/frontdesk/clients/'+clientId+'/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workspaceId:form.elements.workspace.value,title:form.elements.title.value,eventDate:form.elements.date.value||null})});dialog.close();await showFrontDesk();frontDeskSelectedClientId=clientId;renderFrontDeskClientResults();renderFrontDeskClientContext();}catch(error){studioReportError(form.querySelector('[role=alert]'),error);}};
}
async function takeFrontDeskClientPayment(clientId){
    const jobs=frontDeskJobs.filter(job=>job.clientId===clientId&&job.status!=='Completed');
    if(!jobs.length)return alert('This client has no active job to receive a payment.');
    return jobs.length===1?openPosBalancePayment(jobs[0].id):openPosBalancePayment(null,null,jobs);
}
function frontDeskClientGallerySection(clientId,all=false,showTitle=true){
    return clientId && window.StudioClientGalleries
        ? StudioClientGalleries.markup(clientId,{compact:true,heading:!all,showTitle}) : '';
}
function frontDeskGalleryAction(clientId,galleryId,action,requestId){
    return StudioClientGalleries.act(clientId,galleryId,action,requestId);
}
function frontDeskOpenGallery(clientId,galleryId,action){
    return openGalleryTab(()=>frontDeskGalleryAction(clientId,galleryId,action));
}
function openGalleryTab(getUrl){
    return StudioClientGalleries.openTab(getUrl);
}
function bindFrontDeskClientGalleries(host,clientId,all=false){
    return StudioClientGalleries.mount(host,clientId,{compact:true,summary:!all,onViewAll:()=>{
        const client=frontDeskClients.find(record=>record.id===clientId);
        const heading=client?`<p class="client-gallery-dialog-customer">${esc(client.displayName)}</p>`:'';
        const dialog=studioDialog('Client Galleries',heading+frontDeskClientGallerySection(clientId,true));
        dialog.classList.add('client-gallery-dialog');
        bindFrontDeskClientGalleries(dialog.querySelector('[data-fd-client-galleries]'),clientId,true);
    }});
}
function openFrontDeskGalleries(){
    const dialog=studioDialog('Client Galleries',`<section class="client-gallery-queue" aria-label="Gallery requests">
        <h3>Awaiting review <span>${frontDeskGalleryRequests.length}</span></h3>
        <div data-fd-gallery-queue></div>
    </section>`);
    dialog.classList.add('client-gallery-dialog');
    const queue=dialog.querySelector('[data-fd-gallery-queue]');
    queue.innerHTML=frontDeskGalleryRequests.map(request=>{
        const name=request.request?.clientName;
        const title=request.title||name||'Gallery request';
        const status=request.publicationUpdate?'Ready to publish':String(request.status||'Awaiting review').replace(/([a-z])([A-Z])/g,'$1 $2');
        return `<article class="client-gallery-queue-item">
            <div><strong>${esc(title)}</strong>${name&&name!==title?`<p>${esc(name)}</p>`:''}
                <span class="client-gallery-state" data-gallery-state="${request.publicationUpdate||request.status==='ReadyToPublish'?'ready':'pending'}">${esc(status)}</span>
            </div>
            <div class="client-gallery-actions"><button type="button" class="action${request.publicationUpdate?' primary':''}" data-fd-review-gallery="${esc(request.conversationId)}">${request.publicationUpdate?'Review and Publish':'Review Request'}</button></div>
        </article>`;
    }).join('')||'<p class="client-gallery-empty">No galleries are awaiting review.</p>';
    queue.querySelectorAll('[data-fd-review-gallery]').forEach(button=>button.onclick=()=>{
        dialog.close();
        void reviewFrontDeskGalleryRequest(button.dataset.fdReviewGallery);
    });
}
async function reviewFrontDeskGalleryRequest(conversationId){
    const request=frontDeskGalleryRequests.find(x=>x.conversationId===conversationId);
    if(!request){alert('Gallery request was not found in the unresolved queue. Refresh Front Desk.');return;}
    if(request.publicationUpdate){
        const dialog=frontDeskDialog('Publish Client Gallery',`<p><strong>${esc(request.title)}</strong> · ${esc(request.request?.clientName||'Client')}</p><p>Publish the approved photographs to this client’s private gallery on the reference site.</p><button type="button" class="action" data-fd-preview-publication>Preview Gallery</button>`,'Publish');
        const form=dialog.querySelector('form');
        form.querySelector('[data-fd-preview-publication]').onclick=()=>frontDeskOpenGallery(request.clientId,request.publicationId,'preview').catch(error=>studioReportError(form.querySelector('[role=alert]'),error));
        form.onsubmit=async event=>{event.preventDefault();await publishFrontDeskGallery(conversationId,dialog,form.querySelector('[type=submit]'));};
        return;
    }
    const details=request.request||{},matches=new Set((request.candidateClients||[]).map(c=>c.id));
    const ordered=[...frontDeskClients].sort((a,b)=>Number(matches.has(b.id))-Number(matches.has(a.id))||String(a.displayName).localeCompare(String(b.displayName)));
    const dialog=frontDeskDialog('Identify Client / Gallery Request',`
      <p><strong>${esc(details.clientName||'Client')}</strong> · ${esc(details.clientEmail||'')} · ${esc(details.telephone||'')}</p>
      <p>Booking Reference: ${esc(details.bookingReference||'Not supplied')}</p>
      <p>${esc(details.notes||'')}</p>
      <label>Studio Client (verify identity independently)<select name="clientId" required>
        <option value="">Choose verified client</option>
        ${ordered.map(c=>`<option value="${c.id}" ${c.id===request.clientId?'selected':''}>${matches.has(c.id)?'Possible match · ':''}${esc(c.displayName)} · ${esc(c.email||c.phone||'No contact')}</option>`).join('')}
      </select></label>
      <label>Available publication<select name="publicationId"><option value="">Not ready — Awaiting Production</option></select></label>
      <label>Verification note<textarea name="note" maxlength="1000" placeholder="How was the client identity verified?"></textarea></label>
      <label><input name="verified" type="checkbox" required> I have independently verified this client identity.</label>
      ${request.status==='ReadyToPublish'?'<button type="button" class="action" data-gallery-publish>Publish linked gallery</button>':''}
    `);
    const form=dialog.querySelector('form'),client=form.elements.clientId,publication=form.elements.publicationId;
    async function loadPublications(){
      publication.replaceChildren(new Option('Not ready — Awaiting Production',''));
      if(!client.value)return;
      try{
        const available=await json('/api/frontdesk/gallery-publications?clientId='+encodeURIComponent(client.value));
        for(const p of available)publication.add(new Option(p.title+' · '+p.state,p.id));
        publication.value=request.clientId===client.value?(request.publicationId||''):'';
      }catch(error){studioReportError(form.querySelector('[role=alert]'),error);}
    }
    client.onchange=loadPublications;await loadPublications();
    form.querySelector('[data-gallery-publish]')?.addEventListener('click',event=>publishFrontDeskGallery(conversationId,dialog,event.currentTarget));
    form.onsubmit=async event=>{
      event.preventDefault();
      const button=form.querySelector('[type=submit]');button.disabled=true;
      try{
        await json('/api/frontdesk/gallery-access-requests/'+encodeURIComponent(conversationId)+'/resolve',{
          method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
            clientId:client.value,publicationId:publication.value||null,note:form.elements.note.value||null
          })
        });
        dialog.close();await showFrontDesk({workspaceId:frontDeskDashboardWorkspace});
      }catch(error){studioReportError(form.querySelector('[role=alert]'),error);button.disabled=false;}
    };
}
async function publishFrontDeskGallery(conversationId,dialog,button){
    if(button.disabled)return;
    button.disabled=true;
    const error=dialog.querySelector('[role=alert]');
    error.textContent='';
    try{
        await json('/api/frontdesk/gallery-access-requests/'+encodeURIComponent(conversationId)+'/publish',{method:'POST'});
    }catch(problem){error.textContent=problem.message;button.disabled=false;return;}
    dialog.close();
    if(document.body.dataset.studioView==='frontdesk')await showFrontDesk({workspaceId:frontDeskDashboardWorkspace});
}
function frontDeskDialog(title, contents, action = 'Save', size = 'form'){
    const dialog=studioDialog(title,`<form class="studio-compact-form">${contents}<div role="alert"></div>${studioDialogActions(action)}</form>`,{size});
    dialog.classList.add('frontdesk-dialog');
    dialog.querySelector('[data-close]').setAttribute('data-cancel','');
    return dialog;
}
async function launchStudioNewBookingAction(){
    try{
        const me=await json('/api/auth/me');
        const role=await json('/api/security/global-role-me');
        if(!role?.frontDesk&&!(me.user||me).isAdministrator){
            alert('You are not assigned to the Front Desk operational role.');
            return;
        }
        await openPendingBookingForm(null,null);
    }catch(error){
        console.error('[Studio New Booking]',error);
        alert('Unable to open New Booking: '+(error?.message||'Request failed'));
    }
}
window.studioLaunchNewBooking=launchStudioNewBookingAction;
async function openEnquiryBooking(conversationId,clientId){
    const enquiry=await json('/api/conversations/'+encodeURIComponent(conversationId));
    if(!enquiry||enquiry.jobId||enquiry.isClosed)throw Error('This enquiry is no longer available for booking. Refresh the enquiry.');
    return openPendingBookingForm({...enquiry,id:conversationId,clientId:clientId||null});
}
async function openPendingBookingForm(enquiry,client){
    const [workspaces,jobTemplates,products]=await Promise.all([
        json('/api/frontdesk/workspaces'),
        json('/api/commercial/templates/Job'),
        json('/api/pos/catalog')
    ]);
    const currentWorkspace=workspaces.find(w=>w.id===enquiry?.workspaceId);
    const needsRouting=currentWorkspace?.isUnassigned===true;
    const workspaceChoices=workspaces.filter(w=>!enquiry||(needsRouting?!w.isUnassigned:w===currentWorkspace));
    const workspaceOptions=workspaceChoices.map(w=>`<option value="${esc(w.id)}">${esc(w.name)}</option>`).join('');
    const sources=frontDeskBookingSources.map(source=>`<option ${source==='Staff Entry'?'selected':''}>${esc(source)}</option>`).join('');
    const dialog=frontDeskDialog(enquiry?'Prepare Booking':'New Booking',`
        <p class="fd-prepare-booking-intro">Create a pending job for Front Desk to review and confirm.</p>
        <fieldset class="fd-prepare-booking-section" data-booking-section="details">
            <legend>Booking details</legend>
            <div class="studio-dialog-pair">
                <label>Session title<input name="title" required maxlength="200" value="${esc(enquiry?.subject||'')}"></label>
                <label>Event date<input name="date" type="date" required></label>
            </div>
            <div class="studio-dialog-pair">
                <label>Workspace<select name="workspace" required>${needsRouting?'<option value="">Choose a workspace…</option>':''}${workspaceOptions}</select></label>
                ${enquiry?'':`<label>Source<select name="source">${sources}</select></label>`}
            </div>
        </fieldset>
        <fieldset class="fd-prepare-booking-section" data-booking-section="customer">
            <legend>Customer</legend>
            <div class="fd-prepare-booking-contact">
                <label>Client name<input name="client" required maxlength="200" value="${esc(enquiry?.contactName||client?.displayName||'')}"></label>
                <label>Email<input name="email" type="email" required maxlength="320" value="${esc(['Email','Website'].includes(enquiry?.channel)?enquiry.contactAddress:(client?.email||''))}"></label>
                <label>Phone (international format)<input name="phone" type="tel" maxlength="80" value="${esc(client?.phone||'')}"></label>
            </div>
        </fieldset>
        <fieldset class="fd-prepare-booking-section" data-booking-section="pricing">
            <legend>Services, products and deposit</legend>
            <div class="studio-dialog-pair">
                <label>Job template<select name="jobTemplate"><option value="">Custom Job</option>${jobTemplates.map(t=>`<option value="${t.id}">${esc(t.definition.name)}</option>`).join('')}</select></label>
                <label>Required deposit (JMD)<input name="deposit" type="number" min="0" max="999999999" step="0.01" value="0"></label>
            </div>
            <div class="studio-dialog-tools fd-prepare-booking-template" hidden>
                <button type="button" class="action" data-template-preview disabled>Preview job template</button>
            </div>
            <div class="fd-prepare-booking-services" data-template-services></div>
            <div class="studio-dialog-tools">
                <button type="button" class="action" data-booking-price-preview disabled>Review price</button>
                <div data-booking-price role="status">Price not set</div>
            </div>
        </fieldset>
        <details class="studio-dialog-disclosure fd-prepare-booking-notes">
            <summary>Special instructions</summary>
            <label><span class="sr-only">Special instructions</span><textarea name="notes" rows="2" maxlength="4000" placeholder="Photography requirements, accessibility needs or preferences"></textarea></label>
        </details>
    `,'Create Pending Job');
    dialog.classList.add('fd-prepare-booking');
    const form=dialog.querySelector('form');
    form.elements.workspace.disabled=(!!enquiry&&!needsRouting)||workspaceChoices.length===0;
    if(workspaceChoices.length===0){
        form.querySelector('[type=submit]').disabled=true;
        form.querySelector('[role=alert]').textContent=enquiry&&!needsRouting?'The enquiry’s workspace is unavailable.':'No workspaces are available for this booking.';
    }
    if(enquiry?.id&&typeof window.openIntakeRoster==='function'){
        const roster=document.createElement('button');
        roster.type='button';
        roster.className='action';
        roster.dataset.bookingRoster='';
        roster.textContent='Subjects / roster';
        roster.onclick=()=>window.openIntakeRoster(enquiry.id);
        form.querySelector('.dialog-actions').prepend(roster);
    }

    let reviewedPrice=null, priceRevision=0;
    const templateTools=form.querySelector('.fd-prepare-booking-template');
    const preview=templateTools.querySelector('[data-template-preview]');
    const services=form.querySelector('[data-template-services]');
    const priceButton=form.querySelector('[data-booking-price-preview]');
    const priceHost=form.querySelector('[data-booking-price]');
    const activeProducts=products.filter(product=>product.isActive);
    const selectedTemplate=()=>jobTemplates.find(template=>template.id===form.elements.jobTemplate.value);
    const selectedItems=()=>[...services.querySelectorAll('[data-service]:checked')].map(service=>({
        catalogItemId:service.dataset.service,
        quantity:Number(service.closest('[data-booking-item]').querySelector('[data-booking-quantity]').value)
    }));
    function resetPrice(){
        reviewedPrice=null;
        priceRevision++;
        priceButton.disabled=!form.elements.workspace.value||!selectedItems().length;
        priceHost.textContent=selectedItems().length?'Review the selected items to calculate the booking total.':'Price not set';
    }
    function renderServices(){
        const template=selectedTemplate();
        const defaults=new Map((template?.definition.products||[]).map(product=>[product.catalogItemId,product.quantity||1]));
        templateTools.hidden=preview.disabled=!template;
        services.innerHTML=activeProducts.map(product=>{
            const id=esc(product.id), name=esc(product.name), selected=defaults.has(product.id);
            return `<div data-booking-item><label><input data-service="${id}" type="checkbox" ${selected?'checked':''}> ${name}</label>
                <label>Quantity <input data-booking-quantity aria-label="Quantity for ${name}" type="number" min="1" max="999" step="1" value="${defaults.get(product.id)||1}" ${selected?'':'disabled'}></label></div>`;
        }).join('');
        resetPrice();
    }
    form.elements.jobTemplate.onchange=renderServices;
    form.elements.workspace.onchange=resetPrice;
    form.elements.deposit.oninput=resetPrice;
    services.oninput=event=>{
        if(event.target.matches('[data-service]'))
            event.target.closest('[data-booking-item]').querySelector('[data-booking-quantity]').disabled=!event.target.checked;
        resetPrice();
    };
    preview.onclick=()=>StudioGraphTemplates.preview(selectedTemplate().definition,products,selectedItems().map(item=>item.catalogItemId));
    priceButton.onclick=async()=>{
        const items=selectedItems(), revision=++priceRevision;
        reviewedPrice=null;
        priceButton.disabled=true;
        priceHost.textContent='Calculating booking price…';
        try{
            const result=await json('/api/frontdesk/booking-requests/price-preview',{method:'POST',headers:{'Content-Type':'application/json'},
                body:JSON.stringify({workspaceId:form.elements.workspace.value,requiredDeposit:Number(form.elements.deposit.value),items})});
            if(revision!==priceRevision||!dialog.open)return;
            reviewedPrice={items,version:result.version};
            priceHost.innerHTML=StudioCommercialUI.priceSummary(result.pricing,null,{asTable:true});
        }catch(error){
            if(revision===priceRevision)priceHost.textContent=error.message;
        }finally{
            if(revision===priceRevision)priceButton.disabled=false;
        }
    };
    renderServices();
    form.onsubmit=async e=>{
        e.preventDefault();
        if(!form.elements.workspace.value)return;
        const button=form.querySelector('[type=submit]');
        const feedback=form.querySelector('[role=alert]');
        const items=selectedItems();
        if(items.length&&!reviewedPrice){
            feedback.textContent='Review the booking price before saving.';
            priceButton.focus();
            return;
        }
        const payload={clientId:client?.id||enquiry?.clientId||null,jobTemplateId:form.elements.jobTemplate.value||null,selectedServiceIds:form.elements.jobTemplate.value?items.map(item=>item.catalogItemId):null,staffPricing:reviewedPrice,workspaceId:form.elements.workspace.value,clientName:form.elements.client.value,clientEmail:form.elements.email.value,clientPhone:form.elements.phone.value||null,title:form.elements.title.value,eventDate:form.elements.date.value,requiredDeposit:Number(form.elements.deposit.value),currency:'JMD',notes:form.elements.notes.value,conversationId:enquiry?.id||null,source:enquiry?null:form.elements.source.value};
        const startedAt=performance.now();
        const saveContext={workspaceId:payload.workspaceId,conversationId:payload.conversationId,eventDate:payload.eventDate,hasEventDate:!!payload.eventDate};
        button.disabled=true;
        feedback.setAttribute('role','status');
        feedback.textContent='Saving Pending Job…';
        console.info('[Studio Front Desk Save] Started',saveContext);
        try{
            const saved=await json('/api/frontdesk/booking-requests',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
            const result={requestId:saved?.id||null,jobId:saved?.jobId||null,eventDate:saved?.request?.eventDate||payload.eventDate,elapsedMs:Math.round(performance.now()-startedAt)};
            console.info('[Studio Front Desk Save] Succeeded',result);
            feedback.textContent='Saved successfully. '+(result.jobId?'Pending Job ID: '+result.jobId+'. ':'')+'Booking Request ID: '+(result.requestId||'not returned')+'. Event date: '+(result.eventDate||'not returned')+'. Close this dialog to view the updated Front Desk list.';
            button.textContent='Saved';
            form.querySelectorAll('[data-cancel]').forEach(close=>close.textContent='Close');
            frontDeskTab='all';frontDeskPage=1;frontDeskDate=result.eventDate||frontDeskDate;frontDeskSelectedEntry=result.requestId||'';frontDeskMetricView='';
            try{await showFrontDesk();}catch(refreshError){console.warn('[Studio Front Desk Save] Save succeeded, but Front Desk refresh failed',refreshError);}
        }catch(error){
            const elapsedMs=Math.round(performance.now()-startedAt);
            console.error('[Studio Front Desk Save] Failed',{...saveContext,elapsedMs,error});
            feedback.setAttribute('role','alert');
            if(reviewedPrice)resetPrice();
            feedback.textContent='Save failed after '+elapsedMs+' ms: '+(error?.message||String(error));
            button.disabled=false;
        }
    };
}

async function openFrontDeskClient(jobId) {
    const job = await json('/api/jobs/' + jobId);
    if (!job.conversationId) {
        alert('This job has no linked client conversation.');
        return;
    }

    await openWorkspaceJob(jobId);
}

async function notifyFrontDeskTeam(jobId) {
    let members;
    try {
        members = await json(`/api/jobs/${jobId}/notifiable-members`);
    } catch (error) {
        alert('You do not have permission to notify members for this job.');
        return;
    }

    if (!members.length) {
        alert('This job and its workspace have no active members to notify.');
        return;
    }

    const choices = members.map((member, index) => `${index + 1}. ${studioFirstName(member)} · ${member.source}`).join('\n');
    const selected = Number(prompt(`Notify which member?\n\n${choices}`, '1'));
    if (!Number.isInteger(selected) || selected < 1 || selected > members.length) return;

    const member = members[selected - 1];
    const subject = prompt('Subject', 'Front Desk message');
    if (!subject) return;
    const body = prompt('Message');
    if (!body) return;

    const result = await json(`/api/jobs/${jobId}/notifications`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userName: member.userName, subject, body })
    });
    alert(result.message || `Notification request accepted for ${studioFirstName(member)}. Delivery is not yet confirmed.`);
}

loadFrontDeskRole();

async function editFrontDeskCustomer(clientId){
 if(!clientId)throw Error('This record has no linked customer.');
 await showFrontDeskClients(false,clientId);
 await window.StudioClients.editClient(clientId);
}
async function showFrontDeskClients(openNew=false,selectedClientId=null){
 await window.studioNavigate('clients',{clientId:selectedClientId||undefined});
 if(openNew)await window.StudioClients.newClient();
}
async function linkFrontDeskClient(jobId){
 const clients=await json('/api/frontdesk/clients'),job=frontDeskJobs.find(j=>j.id===jobId);
 const dialog=frontDeskDialog('Link client',`<label>Client<select name="client"><option value="">Not linked</option>${clients.map(c=>`<option value="${c.id}" ${job.clientId===c.id?'selected':''}>${esc(c.displayName)}</option>`).join('')}</select></label><p>Clients can have jobs in any workspace. Existing client correspondence is preserved.</p>`);
 dialog.querySelector('form').onsubmit=async e=>{e.preventDefault();try{await json(`/api/frontdesk/clients/job/${jobId}`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({clientId:e.currentTarget.elements.client.value||null})});dialog.close();await showFrontDesk();}catch(error){studioReportError(e.currentTarget.querySelector('[role=alert]'),error);}};
}
async function invoiceClientJobs(clientId){
 const jobs=frontDeskJobs.filter(j=>j.clientId===clientId);
 const dialog=frontDeskDialog('Client invoice',`<p>Select jobs for this client. Enter the agreed charge for each selected job; this creates a draft invoice.</p>${jobs.map(j=>`<label><input type="checkbox" name="jobs" value="${j.id}">${esc(j.title)}<input type="number" data-charge="${j.id}" min="0" max="999999999" step="0.01" value="0" aria-label="Charge for ${esc(j.title)}"></label>`).join('')}<label>Tax %<input name="tax" type="number" min="0" max="100" step="0.01" value="0"></label><label>Due date<input name="due" type="date" required></label>`);
 dialog.querySelector('form').onsubmit=async e=>{e.preventDefault();const form=e.currentTarget;const ids=Array.from(form.querySelectorAll('[name=jobs]:checked'),x=>x.value);if(!ids.length){form.querySelector('[role=alert]').textContent='Select at least one job.';return;}try{const invoice=await json('/api/frontdesk/clients/invoices',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jobIds:ids,invoice:{lines:ids.map(id=>({description:jobs.find(j=>j.id===id).title,quantity:1,unitPrice:Number(form.querySelector(`[data-charge="${id}"]`).value)})),taxRatePercent:Number(form.elements.tax.value),dueAtUtc:new Date(form.elements.due.value+'T12:00:00').toISOString(),currency:'JMD'}})});dialog.close();alert('Draft invoice '+invoice.invoiceNumber+' created.');}catch(error){studioReportError(form.querySelector('[role=alert]'),error);}};
}
async function showClientQuotes(clientId){return StudioQuotations.render({clientId});}


async function showFrontDeskFlow(jobId){return openFrontDeskJob(jobId);}

async function loadFrontDeskCommunications(){
    const host=document.getElementById('fdCommunicationFeed');
    if(!host)return;
    try{
        const [notificationResult,...announcementResults]=await Promise.allSettled([
            json('/api/notifications?count=80'),
            ...frontDeskWorkspaces.filter(w=>w.id).map(w=>json('/api/workspaces/'+encodeURIComponent(w.id)+'/announcements').then(items=>({workspace:w,items})))
        ]);
        if(!host.isConnected)return;
        const notifications=notificationResult.status==='fulfilled'&&Array.isArray(notificationResult.value)?notificationResult.value:[];
        const announcements=announcementResults.flatMap(result=>result.status==='fulfilled'&&Array.isArray(result.value.items)?result.value.items.map(a=>({...a,workspaceId:result.value.workspace.id,workspaceName:result.value.workspace.name})) :[]);
        const rows=[
            ...notifications.filter(n=>/message|conversation|reply/i.test(String(n.eventType||n.title||n.type||''))).map(item=>({kind:'message',item,at:item.createdAtUtc||item.createdAt||0})),
            ...announcements.map(item=>({kind:'announcement',item,at:item.createdAtUtc||item.createdAt||0}))
        ].sort((a,b)=>new Date(b.at)-new Date(a.at)).slice(0,6);
        host.innerHTML=rows.map(({kind,item:n})=>`<button type="button" class="smc-row" data-fd-message-job="${esc(kind==='message'&&n.referenceType==='Job'?(n.referenceId||''):'')}" data-fd-announcement-workspace="${esc(kind==='announcement'?(n.workspaceId||''):'')}"><span class="smc-type" aria-hidden="true">${kind==='announcement'?'📣':'✉'}</span><span class="smc-copy"><strong>${esc(n.subject||n.title||(kind==='announcement'?'Announcement':'Message'))}</strong><small>${esc((kind==='announcement'&&n.workspaceName?n.workspaceName+' · ':'')+(n.body||n.eventType||'Studio message'))}</small></span><span class="smc-time">${esc(n.createdAtUtc?new Date(n.createdAtUtc).toLocaleDateString():'')}</span></button>`).join('')||'<div class="mw-empty">No recent messages or announcements.</div>';
        host.querySelectorAll('[data-fd-message-job]').forEach(button=>button.onclick=()=>{
            if(button.dataset.fdMessageJob)openFrontDeskJob(button.dataset.fdMessageJob);
            else studioNavigate('messages');
        });
    }catch(error){
        if(host.isConnected)host.innerHTML='<div class="mw-empty">Messages are temporarily unavailable. Use View All to open Messages.</div>';
    }
}
function openFrontDeskMessagePicker(){
    const jobs=frontDeskJobs.filter(job=>job?.id).sort((a,b)=>String(a.clientName||a.title||'').localeCompare(String(b.clientName||b.title||'')));
    const dialog=frontDeskDialog('Send Message',`<p>Select the Job conversation to message. Messages are retained with the Job.</p><label>Job / Client<select data-job-picker name="jobId" required><option value="">Select a Job…</option>${StudioSubjectPicker.jobOptions(jobs)}</select></label><p class="muted">The message composer will open in a popup after you select a Job.</p>`);
    const form=dialog.querySelector('form');
    form.querySelector('[type=submit]').textContent='Continue';
    if(!jobs.length){form.querySelector('[role=alert]').textContent='No Jobs are available for messaging.';form.querySelector('[type=submit]').disabled=true;}
    form.onsubmit=async event=>{
        event.preventDefault();
        const jobId=form.elements.jobId.value;
        if(!jobs.some(job=>String(job.id)===jobId)){form.querySelector('[role=alert]').textContent='Select a Job.';return;}
        dialog.close();
        try{await messageFrontDeskJob(jobId,'workspace');}
        catch(error){const errorDialog=frontDeskDialog('Unable To Open Message',`<p>${esc(error.message||'Messaging is unavailable.')}</p>`);errorDialog.querySelector('[type=submit]').style.display='none';}
    };
}
async function messageFrontDeskJob(jobId, mode) {
    const [job,thread]=await Promise.all([
        json('/api/jobs/'+jobId),
        json('/api/messages/threads/Job/'+jobId,{method:'POST'})
    ]);
    const history=await json('/api/messages/threads/'+thread.id+'?count=80');
    const label=mode==='finance'?'Accounts / Finance':mode==='escalate'?'Escalation':'Workspace';
    const dialog=frontDeskDialog(label+' message',`<p><strong>${esc(job.clientName||'Client')}</strong> · ${esc(job.title)} · ${esc(job.status)}</p><div class="frontdesk-message-history">${history.map(message=>`<article><strong>${esc(studioFirstName(message.senderUserName))}</strong><small>${esc(new Date(message.createdAtUtc).toLocaleString())}</small><p>${StudioEmailBody.renderLinks(message.body)}</p></article>`).join('')||'<p class="muted">No job-team messages yet.</p>'}</div>${mode==='escalate'?'<label>Escalate to<select name="target"><option value="Workspace Manager">Workspace Manager</option><option value="Operations Manager">Operations Manager</option></select></label>':''}<label>Message<textarea name="body" required maxlength="4000" placeholder="${mode==='finance'?'Question about quote, invoice, payment, balance or refund':'What is happening with this job?'}"></textarea></label><label>Attach document<input name="file" type="file"></label><p class="muted">This is the job conversation. Replies remain here and in the job view. Any attached file also appears in Conversation Files.</p>`);
    const form=dialog.querySelector('form');
    form.onsubmit=async e=>{
        e.preventDefault();
        if(!job.conversationId){form.querySelector('[role=alert]').textContent='This job has no linked conversation.';return;}
        try{
            const routed=await json('/api/frontdesk/jobs/'+jobId+'/communications',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:mode,body:form.elements.body.value,escalationTarget:mode==='escalate'?form.elements.target.value:null})});
            const file=form.elements.file.files[0];
            if(file){
                const data=new FormData();data.append('file',file);
                const response=await fetch('/api/conversations/'+job.conversationId+'/attachments?visibility=Internal',{method:'POST',body:data});
                if(!response.ok)throw new Error(await response.text());
                const attachment=await response.json();
                const link=await fetch('/api/attachments/'+attachment.id+'/message-link',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({messageId:routed.messageId,messageKind:'JobMessage',jobId:job.id})});
                if(!link.ok)throw new Error(await link.text());
            }
            dialog.close();
            await messageFrontDeskJob(jobId,mode);
        }catch(error){studioReportError(form.querySelector('[role=alert]'),error);}
    };
}


async function recordFrontDeskFulfillment(jobId,refresh=showFrontDesk){
 const workflow=await json(`/api/jobs/${jobId}/workflow-graph`);
 const job=frontDeskJobs.find(j=>j.id===jobId),operationId=crypto.randomUUID();
 const dialog=frontDeskDialog('Confirm collection / delivery',`<p>${esc(job?.title||'Job')} · ${esc(job?.clientName||'')}</p><label>Method<select name="method"><option value="Collected">Client collected</option><option value="Delivered">Delivered to client</option></select></label><label>Received by<input name="recipient" required maxlength="200"></label>`);
 dialog.querySelector('form').onsubmit=async event=>{event.preventDefault();const form=event.currentTarget,button=form.querySelector('[type=submit]');button.disabled=true;try{await json(`/api/frontdesk/jobs/${jobId}/fulfillment`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operationId,expectedRevision:workflow.revision,method:form.elements.method.value,recipient:form.elements.recipient.value})});dialog.close();await refresh();}catch(error){studioReportError(form.querySelector('[role=alert]'),error);button.disabled=false;}};
}













window.addEventListener('studio-next-actions-changed',()=>{if(document.body.dataset.studioView==='frontdesk'&&!window.StudioQuotations?.isOpen())showFrontDesk({workspaceId:frontDeskDashboardWorkspace}).catch(error=>console.error(error));});

