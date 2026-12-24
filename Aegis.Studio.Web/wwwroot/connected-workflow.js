/* Connected workflow adds Job controls while preserving My Work and its layout. */
(function(root){
 'use strict';
 const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const send=(url,options)=>json(url,options);
 const actions={Pending:[['confirm','Confirm booking']], 'Awaiting Upload':[['submit-source','Submit for Production Review']], 'Awaiting Production Review':[['accept-source','Accept source material'],['request-changes','Request source corrections']], 'Active Production':[['submit-finished','Submit finished work']], 'Awaiting Approval':[['approve-finished','Approve finished work'],['request-changes','Request production corrections']], 'Ready for Delivery':[['gallery','Client Gallery']], Delivered:[['close','Complete Job']]};
 const elapsed=hours=>hours==null?'Timing unavailable':hours<1?Math.floor(hours*60)+' minutes':hours<24?hours.toFixed(1)+' hours':(hours/24).toFixed(1)+' days';
 function crewPayload(form){
  const start=form.elements.start.value,end=form.elements.end.value;
  if(Boolean(start)!==Boolean(end)||start&&end<=start)
   throw new Error('Enter a session end after the start, or leave both times blank.');
  return [...form.querySelectorAll('[data-crew-row]')].map(row=>{
   const field=name=>row.querySelector(`[name=${name}]`);
   const person=field('photographer');
   const crew={userName:person.value,role:field('role').value,notes:field('notes').value,start:null,end:null};
   // Null bounds inherit the session on the server, including after a reschedule.
   if(!start||field('fullSession').checked)return crew;
   const from=field('attendanceStart').value,to=field('attendanceEnd').value;
   if(!from||!to||from<start||to>end||to<=from)
    throw new Error(`${person.selectedOptions[0].textContent} needs an attendance end after the start, with both times inside the session. Or select Full session.`);
   return {...crew,start:new Date(from).toISOString(),end:new Date(to).toISOString()};
  });
 }
 function syncAttendance(row,form){
  const full=row.querySelector('[name=fullSession]');
  const {start,end}=form.elements;
  full.disabled=!start.value||!end.value||end.value<=start.value;
  const custom=!full.disabled&&!full.checked;
  for(const [name,bound] of [['attendanceStart',start],['attendanceEnd',end]]){
   const input=row.querySelector(`[name=${name}]`);
   input.disabled=!custom;
   input.closest('label').style.display=custom?'':'none';
   if(full.checked)input.value=full.disabled?'':bound.value;
  }
 }
 function dialog(title,content){
  const d=studioDialog(title,`<form class="studio-compact-form">${content}<div role="alert"></div>${studioDialogActions()}</form>`,{size:'form'});
  d.querySelectorAll('select[name=person]').forEach(s=>personPicker(s));
  return d;
 }
 function options(people,current){return '<option value="">Choose employee</option>'+people.map(p=>`<option value="${esc(p.userName)}" ${String(p.userName).toLowerCase()===String(current||'').toLowerCase()?'selected':''}>${esc(p.displayName||p.userName)} · ${esc(p.userName)}</option>`).join('');}
 function personPicker(select,photographersOnly=false){
  const search=document.createElement('input');search.type='search';search.placeholder=photographersOnly?'Search Studio photographers…':'Search Studio people…';search.setAttribute('aria-label',search.placeholder);select.before(search);
  let request=0,timer;
  search.oninput=()=>{clearTimeout(timer);const version=++request;timer=setTimeout(async()=>{
   try{const rows=await send('/api/studio-employees?assignable=true&limit=25&q='+encodeURIComponent(search.value)+(photographersOnly?'&photographersOnly=true':''));if(!select.isConnected||version!==request)return;const value=select.value;select.innerHTML=options(rows,value);}
   catch(e){const out=select.closest('form')?.querySelector('[role=alert]');if(out)out.textContent=e.message;}
  },250);};
 }
 function localTime(value){if(!value)return '';const d=new Date(value);return new Date(d-d.getTimezoneOffset()*60000).toISOString().slice(0,16);}
 async function command(jobId,fields,holder={},expectedRevision){
  const facts=JSON.stringify(fields);
  if(!holder.__workflowCommand||holder.__workflowCommand.facts!==facts){
   const revision=expectedRevision??(await send(`/api/jobs/${jobId}/connected-workflow`)).data.revision;
   holder.__workflowCommand={facts,body:JSON.stringify({...fields,expectedRevision:revision,operationId:crypto.randomUUID()})};
  }
  const result=await send(`/api/jobs/${jobId}/connected-workflow`,{method:'POST',headers:{'Content-Type':'application/json'},body:holder.__workflowCommand.body});
  delete holder.__workflowCommand;root.dispatchEvent(new CustomEvent('studio-workflow-changed',{detail:{jobId}}));return result;
 }
 const sameUser=(first,second)=>Boolean(first&&second&&String(first).toLowerCase()===String(second).toLowerCase());
 const canRespondToOwner=(view,statuses)=>{
  const {owner,ownerAssignment}=view.data||{};
  return sameUser(owner,ownerAssignment?.assigned_to)&&statuses.includes(ownerAssignment.status)&&
   (view.isAdministrator||sameUser(ownerAssignment.assigned_to,view.userName));
 };
 const productionTask=kind=>['Cull','Edit','Retouch','Proof','Print','QC','Production','Export','FileIngest','Backup','Archive'].includes(kind);
 const canReportTask=(view,task)=>Boolean(view.canReview||String(task.assignedTo||'').toLowerCase()===String(view.userName||'').toLowerCase()||(view.canManage&&!productionTask(task.activityType)));
 function nextAction(view){
  const d=view.data||{},active=!['Completed','Cancelled'].includes(d.stage);
  if(!active)return {label:'Review workflow',selector:null};
  if(d.blockedReason)return {label:view.canManage?'Resolve blocker':'Job blocked',selector:view.canManage?'[data-wf-block]':null};
  const a=d.ownerAssignment;
  if(a?.status==='Assigned')return canRespondToOwner(view,['Assigned'])?{label:'Accept ownership',selector:'[data-wf-owner-response="accept-owner"]'}:{label:'Awaiting owner acceptance',selector:null};
  if(d.stage==='Pending')return {label:'Confirm booking',selector:view.canFrontDesk?'[data-wf-action="confirm"]':null};
  if(!['Active Production','Awaiting Approval','Ready for Delivery','Delivered','Awaiting Production Review'].includes(d.stage)&&(!d.owner||!a||['Declined','Superseded'].includes(a.status)))return {label:'Assign owner',selector:view.canAssignOwner?'[data-wf-owner]':null};
  if(d.stage==='Needs Photographer Assignment')return {label:'Assign photographer',selector:view.canManage&&a.status==='Accepted'?'[data-wf-session]':null};
  if(d.stage==='Awaiting Scheduling')return {label:'Schedule session',selector:view.canManage&&a.status==='Accepted'?'[data-wf-session]':null};
  if(['Scheduled','Photography In Progress'].includes(d.stage))return {label:'Record photographer status',selector:view.canManage||(d.sessions||[]).some(s=>(s.crew||[]).some(c=>String(c.user_name).toLowerCase()===String(view.userName).toLowerCase()))?'[data-wf-report]':null};
  if(d.stage==='Changes Requested')return d.correctionKind==='Production'?{label:'Resume production',selector:view.canReview?'[data-wf-action="resume-production"]':null}:{label:'Resubmit corrected source media',selector:view.canManage?'[data-wf-action="submit-source"]':null};
  const step=(actions[d.stage]||[])[0];
  const allowed=step&&(step[0]==='gallery'?view.canDeliver||view.canReview:step[0]==='confirm'?view.canFrontDesk:['accept-source','approve-finished','request-changes','submit-finished'].includes(step[0])?view.canReview:view.canManage);
  return {label:step?.[1]||'Review workflow',selector:allowed?'[data-wf-action="'+step[0]+'"]':null};
 }
 async function open(jobId,selector=null){
  const d=studioDialog('Assignments & Workflow','<div data-workflow-host></div>'),host=d.querySelector('[data-workflow-host]');
  d.addEventListener('close',()=>{if(host.__studioWorkflowClock)clearInterval(host.__studioWorkflowClock);},{once:true});
  try{await render(host,jobId,()=>d.isConnected);if(selector){
   const action=host.querySelector(selector);
   if(action)action.click();
   else host.querySelector('[data-wf-error]').textContent='This action is unavailable. Check the job prerequisites and your workflow permissions.';
  }}catch(e){if(d.isConnected)host.textContent=e.message;}
  return d;
 }
 async function render(host,jobId,isCurrent=()=>true){
  const view=await send(`/api/jobs/${jobId}/connected-workflow`);if(!isCurrent())return;
  const data=view.data,managed=view.canManage,review=view.canReview;
  // A single active clock per Job panel; clear it before replacing its DOM.
  if(host.__studioWorkflowClock){clearInterval(host.__studioWorkflowClock);host.__studioWorkflowClock=null;}

  let available=actions[data.stage]||[];
  available=available.filter(([key])=>key==='gallery'?view.canDeliver||view.canReview:key==='confirm'?view.canFrontDesk:['accept-source','approve-finished','request-changes','submit-finished'].includes(key)?review:managed);
  if(data.stage==='Changes Requested')available=data.correctionKind==='Production'?(review?[['resume-production','Resume production']]:[]):managed?[['submit-source','Resubmit corrected source media']]:[];
  const active=!['Completed','Cancelled'].includes(data.stage);
  const next=nextAction(view),ownerStatus=data.ownerAssignment?.status||'Unassigned';
  const canRespond=active&&canRespondToOwner(view,['Assigned','Accepted']);
  const respondingAsAdministrator=canRespond&&!sameUser(data.owner,view.userName);
  const pendingOverride=(data.bookingOverrides||[]).find(r=>r.status==='Pending');
  const canDecideOverride=data.stage==='Pending'&&view.canOverride&&pendingOverride&&
   (view.isAdministrator||!sameUser(pendingOverride.requested_by,view.userName));
  const canSchedule=managed&&ownerStatus==='Accepted'&&['Needs Assignment','Needs Photographer Assignment','Awaiting Scheduling','Scheduled'].includes(data.stage);
  const button=(attribute,label)=>`<button type="button" class="action" ${attribute}>${esc(label)}</button>`;
  const explanation=ownerStatus==='Assigned'?`Waiting for ${data.owner||'the assigned owner'} to accept responsibility.`:data.stage==='Pending'?'Confirm after the deposit requirement or an approved override is satisfied.':!data.owner||['Unassigned','Declined','Superseded'].includes(ownerStatus)?'Assign a Job Owner to move this job forward.':data.stage==='Needs Photographer Assignment'?'Choose the photography crew for this job.':data.stage==='Awaiting Scheduling'?'Set the session time and location.':['Scheduled','Photography In Progress'].includes(data.stage)?'Record attendance and progress for the assigned photography crew.':active?'Review the current work before advancing the job.':'This job is '+data.stage.toLowerCase()+'.';
  host.innerHTML=`<section class="workflow-panel">
   <button type="button" class="action" data-wf-reminders>Client reminders</button><header class="workflow-heading"><span class="studio-status-pill">${esc(data.stage)}</span><small data-wf-clock data-start="${esc(data.enteredAt||'')}">Timing unavailable</small></header>
   ${data.blockedReason?`<div class="workflow-blocker" role="status"><strong>Blocked</strong><span>${esc(data.blockedReason)}</span></div>`:''}
   <div class="workflow-next"><div><small>Next step</small><h3 data-wf-next-title>${esc(next.label)}</h3><p>${esc(explanation)}</p></div><div data-wf-next-action></div></div>
   <article class="workflow-owner"><div><small>Job Owner</small><strong>${esc(data.owner||'Unassigned')}</strong><span>${esc(ownerStatus)}</span></div><div class="workflow-actions">${canRespond&&ownerStatus==='Assigned'?button('data-wf-owner-response="accept-owner"',respondingAsAdministrator?'Accept for Job Owner':'Accept ownership'):''}${view.canAssignOwner&&active?button('data-wf-owner',data.owner?'Reassign owner':'Assign owner'):''}</div></article>
   <div class="workflow-section-heading"><h3>Photography sessions</h3>${canSchedule?button('data-wf-session=""',data.sessions.length?'Add session':'Assign photographer'):''}</div>
   <div class="workflow-sessions">${data.sessions.map(s=>`<article><header><strong>${esc(s.title)}</strong><span>${esc(s.shoot?.status||'Not scheduled')}${s.required?'':' · Waived'}</span></header><p>${s.shoot?esc(new Date(s.shoot.call_time_utc).toLocaleString())+' – '+esc(new Date(s.shoot.planned_end_utc).toLocaleString()):'Date and time to be scheduled'}</p><p class="workflow-location">${esc(s.shoot?.location||'Location to be confirmed')}</p><ul class="workflow-crew">${s.crew.map(c=>`<li><strong>${esc(c.user_name)}</strong><span>${esc(c.role)} · ${c.ready?'Material ready':c.waiver_reason?'Waived':'Media pending'}</span>${c.waiver_reason?`<small>${esc(c.waiver_reason)}</small>`:''}</li>`).join('')||'<li>No photographers assigned</li>'}</ul><div class="workflow-actions">${canSchedule&&!s.shoot?.checked_in_at_utc?button(`data-wf-session="${esc(s.id)}"`,s.shoot?'Edit crew / schedule':'Schedule session'):''}${s.shoot&&active&&(managed||s.crew.some(c=>c.user_name.toLowerCase()===view.userName.toLowerCase()))?button(`data-wf-report="${esc(s.shoot.schedule_entry_id)}"`,'Photographer update'):''}${s.crew.some(c=>c.user_name.toLowerCase()===view.userName.toLowerCase())&&['Awaiting Upload','Changes Requested'].includes(data.stage)?button(`data-wf-ready="${esc(s.id)}"`,'My material is ready'):''}${managed&&['Awaiting Upload','Changes Requested'].includes(data.stage)?button(`data-wf-upload="${esc(s.id)}"`,'Record upload batch'):''}</div>${managed&&['Awaiting Upload','Changes Requested'].includes(data.stage)?`<details><summary>Contribution options</summary>${button(`data-wf-waive="${esc(s.id)}"`,'Waive missing contribution')}</details>`:''}</article>`).join('')||`<p class="workflow-empty">No sessions yet. ${ownerStatus==='Accepted'?'Add a photographer to start planning.':'The Job Owner must accept ownership before crew and scheduling can be added.'}</p>`}</div>
   <div class="workflow-roster" data-roster-counts><div>${Object.entries(data.rosterCounts||{}).map(([state,n])=>`<span><strong>${esc(n)}</strong> ${esc(state)}</span>`).join('')}<span><strong>${(data.outstandingRoster||[]).length}</strong> outstanding</span></div>${managed&&ownerStatus==='Accepted'&&['Scheduled','Photography In Progress','Awaiting Upload'].includes(data.stage)&&(data.outstandingRoster||[]).length?button('data-wf-session="" data-wf-remainder','Reschedule remainder'):''}</div>
   <div class="workflow-secondary">
    <details data-wf-more><summary>More actions</summary><div class="workflow-actions">
     ${canRespond?button('data-wf-owner-response="decline-owner"',respondingAsAdministrator?'Decline for Job Owner':'Decline ownership'):''}
     ${available.map(([key,label])=>button(`data-wf-action="${key}"`,label)).join('')}
     ${managed&&["Active Production","Awaiting Approval","Ready for Delivery","Delivered"].includes(data.stage)?button('data-wf-deliverables','Deliverables'):''}
     ${managed&&active?button('data-wf-task','Create task')+button('data-wf-block',data.blockedReason?'Update / clear block':'Record a blocker'):''}
     ${canDecideOverride?button('data-wf-override-decision="Approved"','Approve deposit override')+button('data-wf-override-decision="Rejected"','Reject deposit override'):''}
     ${view.canFrontDesk&&data.stage==='Pending'?button('data-wf-override','Request deposit override')+button('data-wf-claim','Claim booking')+button('data-wf-release','Release claim')+button('data-wf-reassign','Reassign claim'):''}
     ${(managed||view.canFrontDesk)&&active?button('data-wf-transfer','Transfer workspace')+button('data-wf-transfer-requests','Transfer approvals'):''}
     ${view.canFinance?button('data-wf-finance','Finance credit / release'):''}
     ${view.canAssignOwner&&active?button('data-wf-action="cancel"','Cancel job'):''}${view.canReopen&&!active?button('data-wf-reopen','Reopen job'):''}
     ${button('data-wf-request','Request assignment')+button('data-wf-requests','Assignment requests')}
    </div><nav class="workflow-actions" aria-label="Related pages">${button('data-wf-nav="today"','Today')+button('data-wf-nav="jobs"','Jobs')+button('data-wf-workspace','Workspace')+button('data-wf-nav="production"','Production')}</nav></details>
    <details data-wf-selections><summary>Client Selections</summary><div></div></details>
    <details class="workflow-history"><summary>History & reports${(data.fieldConflicts||[]).length?` · ${(data.fieldConflicts||[]).length} sync conflicts`:''}</summary>
   <details><summary>Owner assignment history</summary>${(data.ownerAssignmentHistory||[]).map(a=>`<p>${esc(a.assigned_to)} · ${esc(a.status)} · Assigned by ${esc(a.assigned_by)} · ${esc(a.response_reason||'')}</p>`).join('')||'<p>No ownership responses recorded.</p>'}</details>
   <details><summary>Sync conflict history (${(data.fieldConflicts||[]).length})</summary>${(data.fieldConflicts||[]).map(r=>`<p role="status"><strong>${esc(r.user_name)} · ${esc(r.target_id)}</strong> · ${esc(r.report?.Status||r.report?.status)} · ${esc(r.message)} · ${esc(new Date(r.received_at_utc).toLocaleString())}</p>`).join('')||'<p>No roster sync conflicts recorded.</p>'}<p>Review current Studio facts with the photographer before resolving retained device reports and submitting a new decision.</p></details>
   <details><summary>Photographer reports</summary>${(data.photographerReports||[]).map(r=>`<article><strong>${esc(r.user_name)} · ${esc(r.kind)}</strong><span class="studio-status-pill">${esc(r.state)}</span><p>${esc(new Date(r.occurred_at_utc).toLocaleString())} · ${esc(r.text_value||r.category||'')}</p></article>`).join('')||'<p>No WorkDay reports received for this Job.</p>'}</details>
   <details><summary>Booking override history</summary>${(data.bookingOverrides||[]).map(r=>`<p><strong>${esc(r.status)}</strong> · ${esc(r.requested_by)} · ${esc(r.reason)}${r.decided_by?` · Decision: ${esc(r.decided_by)} · ${esc(r.decision_reason)} · ${esc(new Date(r.decided_at_utc).toLocaleString())}`:""}</p>`).join('')||'<p>No booking overrides.</p>'}</details><details><summary>Workflow and assignment history</summary><ol>${data.history.map(h=>`<li><strong>${esc(h.new_stage)}</strong> · ${h.entered_at_utc?esc(new Date(h.entered_at_utc).toLocaleString()):'Historical timing unavailable'}${h.entered_at_utc?` · ${elapsed((+(h.exited_at_utc?new Date(h.exited_at_utc):new Date())- +new Date(h.entered_at_utc))/3600000)}`:''} · ${esc(h.actor)}${h.reason?' · '+esc(h.reason):''}</li>`).join('')}</ol><p>Review submissions: ${data.submissions.map(s=>esc(s.kind)+' #'+s.revision+' '+esc(s.status)).join('; ')||'None'}</p></details></details></div><div role="alert" data-wf-error></div></section>`;
  // Move the real, permission-checked action so every entry point uses the same handler.
  const primary=next.selector?host.querySelector(next.selector):null;
  if(primary){primary.className='primary';primary.textContent=next.label;host.querySelector('[data-wf-next-action]').append(primary);host.querySelector('[data-wf-next-title]').hidden=true;}
  const clientSelections=host.querySelector('[data-wf-selections]');
  let selectionsLoaded=false;
  clientSelections.addEventListener('toggle',async()=>{
   if(!clientSelections.open||selectionsLoaded||!isCurrent())return;
   selectionsLoaded=true;
   const body=clientSelections.querySelector('div'), path='/api/jobs/'+jobId+'/client-selections';
   body.textContent='Loading client selections…';
   try{
    const submissions=await send(path);
    if(!isCurrent()||!body.isConnected)return;
    body.innerHTML=submissions.map(submission=>`<details class="workflow-proof-revision">
     <summary>${esc(submission.listName)} · Revision ${esc(submission.revision)} · ${esc(submission.clientName||'Client')}</summary>
     <p>${esc(new Date(submission.submittedAt).toLocaleString())} · ${submission.items.length} photographs</p>
     <div class="workflow-actions"><button type="button" class="action" data-copy-filenames>Copy filenames</button>
     <a class="action" href="${path}/${esc(submission.reference)}/csv" download>Download CSV</a><span role="status"></span></div>
     <ol class="workflow-proof-photos">${submission.items.map(item=>`<li>
      ${item.thumbnailUrl?`<img src="${esc(item.thumbnailUrl)}" alt="" loading="lazy">`:''}
      <div><strong>${esc(item.fileName??item.versionId)}</strong>
      ${item.isCurrent?'':'<small>Selected version is no longer current</small>'}
      ${item.note?`<p>${esc(item.note)}</p>`:''}</div></li>`).join('')}</ol></details>`).join('')||'<p>No client selections submitted.</p>';
    body.querySelectorAll('.workflow-proof-photos img').forEach(image=>image.addEventListener('error',()=>{image.hidden=true;},{once:true}));
    body.querySelectorAll('[data-copy-filenames]').forEach((button,index)=>{
     button.onclick=async()=>{
      const filenames=submissions[index].items.filter(item=>item.fileName!==null).map(item=>item.fileName).join('\n');
      const status=button.parentElement.querySelector('[role="status"]');
      try{await navigator.clipboard.writeText(filenames);status.textContent='Filenames copied.';}
      catch{
       const field=document.createElement('textarea');field.readOnly=true;field.rows=4;
       field.setAttribute('aria-label','Original filenames');field.value=filenames;
       status.replaceChildren(document.createTextNode('Select and copy the filenames below.'),field);
       field.focus();field.select();
      }
     };
    });
   }catch{
    if(!isCurrent()||!body.isConnected)return;
    selectionsLoaded=false;
    body.textContent='Client selections unavailable. Close and reopen to retry.';
   }
  });
  host.querySelector('[data-wf-reminders]')?.addEventListener('click',()=>window.StudioClientReminders.open(jobId));
  const clock=host.querySelector('[data-wf-clock]');
  if(clock){
   const tick=()=>{
    if(!clock.isConnected||!isCurrent()){clearInterval(host.__studioWorkflowClock);host.__studioWorkflowClock=null;return;}
    const started=Date.parse(clock.dataset.start||'');
    clock.textContent=Number.isFinite(started)?'In stage: '+elapsed(Math.max(0,(Date.now()-started)/3600000)):'Timing unavailable';
   };
   tick();host.__studioWorkflowClock=setInterval(tick,60000);
  }
  const mutate=async(fields)=>{const facts=JSON.stringify(fields);const pending=host.__workflowCommands??=(new Map());if(!pending.has(facts))pending.set(facts,{});await command(jobId,fields,pending.get(facts),data.revision);pending.delete(facts);await render(host,jobId,isCurrent);};
  const fail=error=>studioReportError(host.querySelector('[data-wf-error]'),error);
  const bind=(selector,fn)=>host.querySelectorAll(selector).forEach(b=>b.onclick=async()=>{b.disabled=true;try{await fn(b);}catch(e){fail(e);}finally{if(b.isConnected)b.disabled=false;}});
  bind('[data-wf-nav]',b=>root.studioNavigate(b.dataset.wfNav));bind('[data-wf-workspace]',()=>root.selectWorkspace?root.selectWorkspace(data.workspaceId):root.studioNavigate('workspaces'));
  bind('[data-wf-claim]',()=>mutate({action:'claim'}));
  bind('[data-wf-release]',async()=>{const reason=await studioDialogReason('Release claim','Reason (required for supervisor override)','Release Claim',{required:false});return reason===null?undefined:mutate({action:'release-claim',reason});});
  bind('[data-wf-reassign]',async()=>{const people=await send('/api/studio-employees?assignable=true');const d=dialog('Reassign Front Desk claim',`<label>Employee<select name="person" required>${options(people)}</select></label><label>Reason<textarea name="reason" maxlength="4000" required></textarea></label>`);d.querySelector('form').onsubmit=async e=>{e.preventDefault();const f=e.currentTarget;try{await mutate({action:'reassign-claim',userName:f.elements.person.value,reason:f.elements.reason.value});d.close();}catch(err){studioReportError(f.querySelector('[role=alert]'),err);}};});
  bind('[data-wf-owner-response]',async b=>{
   const action=b.dataset.wfOwnerResponse,decline=action==='decline-owner',label=decline?'Decline':'Accept';
   const reason=respondingAsAdministrator
    ?await studioDialogReason(label+' for '+data.owner,'Reason for acting on behalf of the Job Owner',label)
    :decline?await studioDialogReason('Decline job ownership','Reason for declining','Decline'):'';
   if(reason!==null)await mutate({action,reason});
  });
  bind('[data-wf-override-decision]',async b=>{
   const method=b.dataset.wfOverrideDecision,label=method==='Approved'?'Approve':'Reject';
   const reason=await studioDialogReason(label+' deposit override','Reason for decision',label);
   if(reason!==null)await mutate({action:'decide-deposit-override',assignmentRequestId:pendingOverride.id,method,reason});
  });
  bind('[data-wf-owner]',async()=>{
   const people=await send('/api/studio-employees?assignable=true');const d=dialog('Assign Job Owner',`<label>Owner<select name="person">${options(people,data.owner)}</select></label><label>Reason / instructions<textarea name="reason" maxlength="4000"></textarea></label>`);
   d.querySelector('form').onsubmit=async e=>{e.preventDefault();const f=e.currentTarget;try{await mutate({action:'owner',userName:f.elements.person.value||null,reason:f.elements.reason.value});d.close();}catch(err){studioReportError(f.querySelector('[role=alert]'),err);}};
  });
  bind('[data-wf-session]',async b=>{
   const [people,resources,entries,photographers]=await Promise.all([send('/api/studio-employees?assignable=true&photographersOnly=true'),send('/api/schedule/resources'),send('/api/schedule/entries?jobId='+jobId),send('/api/photographers')]);const eligible=people.filter(p=>photographers.some(x=>x.isActive&&x.userName.toLowerCase()===p.userName.toLowerCase()));const session=data.sessions.find(s=>s.id===b.dataset.wfSession)||(!b.hasAttribute('data-wf-remainder')?data.sessions.find(s=>s.required&&!s.shoot):null);const selectedResources=entries.find(e=>e.id===session?.shoot?.schedule_entry_id)?.resourceIds||[];const extras=resources.filter(r=>r.isActive&&!photographers.some(p=>p.scheduleResourceId===r.id));
   const remainder=b.hasAttribute('data-wf-remainder');
   const d=dialog(remainder?'Reschedule remainder':'Assign Photographers / Schedule',`<label>Session<input name="title" maxlength="200" required value="${esc(session?.title||(remainder?'Photography remainder':'Photography'))}"></label>${remainder?`<label>Outstanding roster<select data-subject-picker multiple name="remainingSubject">${StudioSubjectPicker.options(data.outstandingRoster||[],(data.outstandingRoster||[]).map(x=>x.id))}</select></label>`:''}${eligible.length?'':'<p role="status">No active, assignable photographers are registered. An administrator must register a photographer under Administration → Employees & Roles, then reopen this session.</p>'}<label>Start (your local time)<input type="datetime-local" name="start" value="${localTime(session?.shoot?.call_time_utc)}"></label><label>End (your local time)<input type="datetime-local" name="end" value="${localTime(session?.shoot?.planned_end_utc)}"></label><div data-crew></div><button class="action" type="button" data-add-crew>Add photographer</button><label>Location<input name="location" maxlength="500" value="${esc(session?.shoot?.location||'')}"></label><label>Reason / notes<textarea name="reason" maxlength="4000"></textarea></label><label><input name="requiredSession" type="checkbox" ${session?.required!==false?'checked':''}> Required session</label><label>Additional resources<select name="resources" multiple>${extras.map(r=>`<option value="${r.id}" ${selectedResources.includes(r.id)?'selected':''}>${esc(r.name)}</option>`).join('')}</select></label>`);
   const f=d.querySelector('form'),rows=f.querySelector('[data-crew]');
   const add=(person={})=>{const row=document.createElement('div');row.dataset.crewRow='';row.className='workflow-crew-row';row.innerHTML=`<label>Photographer<select name="photographer" required>${options(eligible,person.user_name)}</select></label><label>Role<select name="role"><option value="Lead" ${person.role==='Lead'?'selected':''}>Lead</option><option value="Additional" ${person.role==='Additional'?'selected':''}>Additional</option></select></label><label>Notes<input name="notes" maxlength="1000" value="${esc(person.notes||'')}"></label><label><input type="checkbox" name="fullSession"> Full session</label><label>Attendance start<input type="datetime-local" name="attendanceStart" value="${localTime(person.attendance_start_utc)}"></label><label>Attendance end<input type="datetime-local" name="attendanceEnd" value="${localTime(person.attendance_end_utc)}"></label><button type="button" class="action" data-remove>Remove</button>`;rows.append(row);
    const full=row.querySelector('[name=fullSession]');
    full.checked=!session?.shoot||(!person.attendance_start_utc&&!person.attendance_end_utc)||
     (localTime(person.attendance_start_utc)===f.elements.start.value&&localTime(person.attendance_end_utc)===f.elements.end.value);
    full.onchange=()=>syncAttendance(row,f);
    syncAttendance(row,f);
    personPicker(row.querySelector('[name=photographer]'),true);row.querySelector('[data-remove]').onclick=()=>row.remove();};
   f.elements.start.oninput=f.elements.end.oninput=()=>{
    for(const row of rows.children)syncAttendance(row,f);
   };
   (session?.crew.length?session.crew:[{role:'Lead'}]).forEach(add);f.querySelector('[data-add-crew]').onclick=()=>add({role:'Additional'});
   f.onsubmit=async e=>{e.preventDefault();try{await mutate({action:remainder?'reschedule-remainder':'session',subjectIds:remainder?Array.from(f.elements.remainingSubject.selectedOptions,x=>x.value):null,sessionId:session?.id||null,title:f.elements.title.value,crew:crewPayload(f),start:f.elements.start.value?new Date(f.elements.start.value).toISOString():null,end:f.elements.end.value?new Date(f.elements.end.value).toISOString():null,location:f.elements.location.value,reason:f.elements.reason.value,required:f.elements.requiredSession.checked,resourceIds:Array.from(f.elements.resources.selectedOptions).map(o=>o.value)});d.close();}catch(err){studioReportError(f.querySelector('[role=alert]'),err);}};
  });
  bind('[data-wf-task]',async()=>{
   const people=await send('/api/studio-employees?assignable=true');const d=dialog('Create / Assign Task',`<label>Title<input name="title" maxlength="200" required></label><label>Type<select name="kind">${(review?['Other','Cull','Edit','Retouch','Proof','Print','QC','Delivery']:['Other','Delivery']).map(x=>`<option>${x}</option>`).join('')}</select></label><label>Assignee<select name="person">${options(people)}</select></label><label>Instructions<textarea name="reason" maxlength="4000"></textarea></label>`);
   d.querySelector('form').onsubmit=async e=>{e.preventDefault();const f=e.currentTarget;try{await mutate({action:'task',title:f.elements.title.value,kind:f.elements.kind.value,userName:f.elements.person.value||null,reason:f.elements.reason.value});d.close();}catch(err){studioReportError(f.querySelector('[role=alert]'),err);}};
  });
  bind('[data-wf-transfer]',async()=>{
   const w=await send('/api/frontdesk/workspaces');const d=dialog('Transfer Workspace',`<label>Destination<select name="workspace">${w.map(x=>`<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></label><label>Reason<textarea name="reason" required maxlength="4000"></textarea></label>`);d.querySelector('form').onsubmit=async e=>{e.preventDefault();const f=e.currentTarget;try{await mutate({action:'transfer',workspaceId:f.elements.workspace.value,reason:f.elements.reason.value});d.close();}catch(err){studioReportError(f.querySelector('[role=alert]'),err);}};
  });
  bind('[data-wf-transfer-requests]',async()=>{
   const requests=(await send('/api/workflow/transfer-requests')).filter(r=>r.jobId===jobId);
   const d=dialog('Workspace Transfer Approvals',requests.map(r=>`<article><strong>Requested by ${esc(r.requestedBy)}</strong><p>${esc(r.reason)}</p><button type="button" class="action" data-transfer-decision="${r.id}" data-method="Approved">Approve</button><button type="button" class="action" data-transfer-decision="${r.id}" data-method="Rejected">Reject</button></article>`).join('')||'<p>No transfers await your approval.</p>');
   d.querySelector('[type=submit]').hidden=true;
   d.querySelectorAll('[data-transfer-decision]').forEach(b=>b.onclick=async()=>{
    const reason=await studioDialogReason('Transfer decision','Reason for decision',b.dataset.method==='Approved'?'Approve Transfer':'Reject Transfer');if(!reason)return;
    try{await mutate({action:'decide-transfer',assignmentRequestId:b.dataset.transferDecision,method:b.dataset.method,reason});d.close();}
    catch(err){studioReportError(d.querySelector('[role=alert]'),err);}
   });
  });
  bind('[data-wf-deliverables]',async()=>{
   const items=await send('/api/jobs/'+jobId+'/delivery-requirements');
   const content=items.map(x=>'<article><strong>'+esc(x.title)+'</strong><p>'+(x.waived?'Waived: '+esc(x.waiver_reason):x.delivered_at_utc?'Delivered: '+esc(x.delivery_method):'Awaiting delivery')+'</p>'+(!x.waived&&!x.delivered_at_utc?'<button type="button" data-deliver="'+esc(x.id)+'">Record delivery</button><button type="button" data-waive="'+esc(x.id)+'">Waive</button>':'')+'</article>').join('');
   const d=dialog('Required Deliverables',content+'<label>Add required deliverable<input name="title" maxlength="200"></label>');
   const f=d.querySelector('form');
   f.onsubmit=async e=>{e.preventDefault();if(!f.elements.title.value.trim())return;try{await mutate({action:'require-delivery',title:f.elements.title.value});d.close();}catch(err){studioReportError(f.querySelector('[role=alert]'),err);}};
   d.querySelectorAll('[data-deliver]').forEach(b=>b.onclick=async()=>{const result=await studioDialogDecision('Record delivery','<label>Delivery method<input name="method" required autofocus></label><label>Receipt / reference<input name="reference"></label>','Record Delivery');if(!result)return;const {method,reference}=result;try{await mutate({action:'complete-delivery',taskId:b.dataset.deliver,method,reference});d.close();}catch(err){studioReportError(f.querySelector('[role=alert]'),err);}});
   d.querySelectorAll('[data-waive]').forEach(b=>b.onclick=async()=>{const reason=await studioDialogReason('Waive deliverable','Authorized waiver reason','Waive Deliverable');if(!reason)return;try{await mutate({action:'waive-delivery',taskId:b.dataset.waive,reason});d.close();}catch(err){studioReportError(f.querySelector('[role=alert]'),err);}});
  });
  bind('[data-wf-block]',async()=>{const reason=await studioDialogReason('Update blocker','Blocked reason (leave blank to clear)','Save',{required:false});return reason===null?undefined:mutate({action:'blocked',reason});});
  bind('[data-wf-ready]',async b=>await studioDialogDecision('Confirm upload readiness','<label><input type="checkbox" required>All intended files have finished uploading and passed the required backup checks</label>','Mark Ready')?mutate({action:'contribution-ready',sessionId:b.dataset.wfReady,backupConfirmed:true}):undefined);
  bind('[data-wf-upload]',async b=>{
   const batches=(await json(`/api/jobs/${jobId}/media/upload-batches`)).filter(x=>x.sessionId===b.dataset.wfUpload&&!x.cancelledAtUtc);
   const d=dialog('Verify upload batch',`<label>Stored upload batch<select name="batch" required><option value="">Choose actual batch</option>${batches.map(x=>`<option value="${x.batchId}">${esc(x.createdBy)} · ${x.files.filter(f=>f.state==='Stored').length}/${x.files.length} stored · ${esc(new Date(x.createdAtUtc).toLocaleString())}</option>`).join('')}</select></label><label><input name="backup" type="checkbox" required> Required backup verification completed</label>`);
   const f=d.querySelector('form');
   f.onsubmit=async e=>{e.preventDefault();try{await mutate({action:'record-upload-batch',sessionId:b.dataset.wfUpload,uploadBatchId:f.elements.batch.value,backupConfirmed:f.elements.backup.checked});d.close();}catch(err){studioReportError(f.querySelector('[role=alert]'),err);}};
  });
  bind('[data-wf-waive]',async b=>{const result=await studioDialogDecision('Waive photographer contribution','<label>Photographer username<input name="person" required autofocus></label><label>Reason<textarea name="reason" rows="2" required></textarea></label>','Waive Contribution');return result&&mutate({action:'waive-contribution',sessionId:b.dataset.wfWaive,userName:result.person,reason:result.reason});});
  bind('[data-wf-report]',b=>openPhotographerReport(jobId,b.dataset.wfReport));
  bind('[data-wf-action]',async b=>{
   const action=b.dataset.wfAction;
   let reason='',method=null,reference=null;
   if(['confirm','cancel','request-changes'].includes(action)){
    const note=action==='confirm';
    reason=await studioDialogReason(b.textContent.trim(),note?'Confirmation note (required for a deposit override)':'Reason / required corrections',b.textContent.trim(),{required:false,danger:action==='cancel'});
    if(reason===null)return;
   }
   if(action==='gallery'){
    host.closest('dialog')?.close();
    return root.StudioJobDetails.openClientGallery({id:jobId},()=>true);
   }
   if(action==='deliver'){
    const result=await studioDialogDecision('Record delivery','<label>Delivery method<input name="method" placeholder="Gallery, collection, courier…" required autofocus></label><label>Receipt / reference<input name="reference"></label>','Record Delivery');
    if(!result)return;
    ({method,reference}=result);
   }
   return mutate({action,reason,method,reference});
  });
  bind('[data-wf-finance]',async()=>{
   const release=await send('/api/jobs/'+jobId+'/finance-release');
   const d=dialog('Finance Credit / Final Release',`<p>Outstanding: ${esc(release.decision.balance)} JMD. Authorization preserves this receivable; it does not record payment.</p>${release.history.map(a=>`<article><strong>${esc(a.kind)} · JMD ${esc(a.authorized_amount)}</strong><p>${esc(a.terms)} · Due ${esc(a.payment_due_date)} · ${esc(a.approved_by)} · ${esc(a.contract_reference)} · ${esc(a.reason)}</p>${!a.revoked_at_utc?`<button type="button" data-revoke-finance="${esc(a.id)}">Revoke release</button>`:`<p>Revoked: ${esc(a.revocation_reason)}</p>`}</article>`).join('')}<label>Authorization<select name="kind"><option value="CreditTerms">Contractual credit terms</option><option value="DeliveryAuthorization">Specific final delivery</option></select></label><label>Authorized balance (JMD)<input type="number" name="amount" min="0.01" max="999999999" step="0.01" required value="${esc(release.decision.balance)}"></label><label>Payment due date<input type="date" name="due" required></label><label>Terms<textarea name="terms" maxlength="4000" required></textarea></label><label>Contract / reference<input name="reference" maxlength="4000" required></label><label>Reason<textarea name="reason" maxlength="4000" required></textarea></label>`);
   const f=d.querySelector('form');f.onsubmit=async e=>{e.preventDefault();const save=f.querySelector('[type=submit]');save.disabled=true;try{await mutate({action:'authorize-finance',authorizedAmount:Number(f.elements.amount.value),kind:f.elements.kind.value,paymentDueDate:f.elements.due.value,creditTerms:f.elements.terms.value,reference:f.elements.reference.value,reason:f.elements.reason.value});d.close();}catch(err){studioReportError(f.querySelector('[role=alert]'),err);save.disabled=false;}};
   d.querySelectorAll('[data-revoke-finance]').forEach(b=>b.onclick=async()=>{const reason=await studioDialogReason('Revoke final release','Reason for revocation','Revoke Release',{danger:true});if(!reason?.trim())return;b.disabled=true;try{await mutate({action:'revoke-finance',taskId:b.dataset.revokeFinance,reason});d.close();}catch(err){studioReportError(f.querySelector('[role=alert]'),err);b.disabled=false;}});
  });
  bind('[data-wf-override]',async()=>{const reason=await studioDialogReason('Request deposit override','Why is a deposit override required?','Request Override');return reason?.trim()?mutate({action:'request-deposit-override',reason}):undefined;});
  bind('[data-wf-reopen]',async()=>{
   const result=await studioDialogDecision('Reopen job',
    '<label>Reason<textarea name="reason" rows="2" required autofocus></textarea></label><label>Reopen at<select name="targetStage"><option>Needs Assignment</option><option>Needs Photographer Assignment</option><option>Awaiting Scheduling</option><option>Awaiting Upload</option></select></label>',
    'Reopen Job');
   if(result)return mutate({action:'reopen',...result});
  });
  bind('[data-wf-request]',async()=>{
   const result=await studioDialogDecision('Request assignment',
    '<label>Assignment<select name="kind" autofocus><option>Owner</option><option selected>Photographer</option><option>Task</option></select></label><label>Task ID (for task assignment)<input name="taskId"></label><label>Optional explanation<textarea name="reason" rows="2"></textarea></label>',
    'Request Assignment');
   if(result)return mutate({action:'request-assignment',...result,taskId:result.kind==='Task'?result.taskId||null:null});
  });
  bind('[data-wf-requests]',async()=>{
   const rows=(await send('/api/workflow/assignment-requests')).filter(r=>r.job_id===jobId);const d=dialog('Assignment Requests',rows.map(r=>`<article><strong>${esc(r.user_name)} · ${esc(r.kind)}</strong><p>${esc(r.note)} · ${esc(r.status)}</p>${managed&&r.status==='Pending'?`<button class="action" type="button" data-decision="${r.id}" data-method="Approved">Approve</button><button class="action" type="button" data-decision="${r.id}" data-method="Rejected">Reject</button><button class="action" type="button" data-decision="${r.id}" data-method="Redirected">Redirect</button>`:''}</article>`).join('')||'<p>No requests.</p>');d.querySelector('[type=submit]').hidden=true;d.querySelectorAll('[data-decision]').forEach(b=>b.onclick=async()=>{const row=rows.find(r=>r.id===b.dataset.decision);const method=b.dataset.method;const result=await studioDialogDecision('Assignment request decision','<label>Decision reason<textarea name="reason" required rows="2" autofocus></textarea></label>'+(method==='Redirected'?'<label>Responsible manager username<input name="userName"></label>':'')+(row.kind==='Photographer'&&method==='Approved'?'<label>Unscheduled session ID<input name="sessionId"></label>':''),b.textContent.trim());if(!result)return;const {reason,userName=null,sessionId=null}=result;try{await mutate({action:'decide-request',assignmentRequestId:row.id,method:b.dataset.method,reason,userName,sessionId});d.close();}catch(err){studioReportError(d.querySelector('[role=alert]'),err);}});
  });
 }
 root.StudioWorkflow={nextAction,open,render,command,productionTask,canReportTask,elapsed,crewPayload,escape:esc};
 if(typeof module!=='undefined')module.exports=root.StudioWorkflow;
})(typeof window!=='undefined'?window:globalThis);



