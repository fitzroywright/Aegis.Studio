(function(root){
 'use strict';
 root.openIntakeRoster=async function(cv){
  const data=await json(`/api/intake/${cv}/roster`);
  if(data.jobId)return studioNavigate('session-plan',{jobId:data.jobId});
  const dialog=studioDialog('Session Plan','<div data-intake-roster></div>');
  let resolveConflict=false;const rosterHost=dialog.querySelector('[data-intake-roster]');
  const render=(rows)=>StudioRosterEditor.open(rosterHost,{...data,rows,readOnly:!data.canEdit,existingReferences:data.rows.map(x=>x.reference),readFile:async file=>{const f=new FormData();f.append('file',file);return (await json(`/api/intake/${cv}/roster-file`,{method:'POST',body:f})).cells;},save:async value=>json(`/api/intake/${cv}/roster`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({...value,resolveConflict})})});
  render(data.rows);
  if(data.incomingRows&&data.canEdit){const b=document.createElement('button');b.type='button';b.textContent='Review conflicting website Session Plan';b.onclick=()=>{resolveConflict=true;render(data.incomingRows);};rosterHost.before(b);}
  if(data.jobId&&data.canMessage){
   const b=document.createElement('button');b.type='button';b.textContent='Message selected subjects';rosterHost.before(b);b.onclick=async()=>{
    const latest=await json(`/api/intake/${cv}/roster`),d=studioDialog('Choose subject recipients','<form><div data-recipients></div><label>Subject<input name="subject" maxlength="200" required></label><label>Message<textarea name="body" maxlength="4000" required></textarea></label><p>Each selected contact receives a separate delivery.</p><button type="submit">Queue messages</button><p role="alert"></p></form>'),form=d.querySelector('form'),list=d.querySelector('[data-recipients]'),operationId=crypto.randomUUID();
    for(const r of latest.rows.filter(x=>x.subjectId&&x.contactEmail)){const label=document.createElement('label'),c=document.createElement('input');c.type='checkbox';c.dataset.subjectId=r.subjectId;c.dataset.email=r.contactEmail;label.append(c,document.createTextNode(`${r.name} — ${r.contactEmail}`));list.append(label);}
    form.onsubmit=async e=>{e.preventDefault();const button=form.querySelector('[type=submit]');button.disabled=true;try{const recipients=[...form.querySelectorAll('[data-subject-id]:checked')].map(x=>({subjectId:x.dataset.subjectId,email:x.dataset.email}));if(!recipients.length)throw Error('Select at least one contact.');const result=await json(`/api/jobs/${data.jobId}/subjects/messages`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operationId,recipients,subject:form.elements.subject.value,body:form.elements.body.value})});form.querySelector('[role=alert]').textContent=`${result.deliveryIds.length} deliveries queued. Check Messages for provider acceptance.`;}catch(e){form.querySelector('[role=alert]').textContent=e.message;}finally{button.disabled=false;}};
   };
  }

 };
 root.openIntakeDiagnosticsPicker=async function(){
  const me=await json('/api/auth/me');if(!(me.user||me).isAdministrator)throw Error('Administrator access required.');
  const records=await json('/api/frontdesk/intake?received=any');
  const d=studioDialog('Intake and Email Delivery','<form class="studio-compact-form"><label>Intake or conversation<select name="conversation" required><option value="">Select intake…</option></select></label><div class="dialog-actions"><button class="primary" type="submit">View diagnostics</button></div><p role="alert"></p></form>',{size:'small'});
  const form=d.querySelector('form'),seen=new Set();
  for(const row of records){if(!row.conversationId||seen.has(row.conversationId))continue;seen.add(row.conversationId);const option=document.createElement('option');option.value=row.conversationId;option.textContent=[row.intakeReference||row.reference,row.clientName||row.contactName,row.title||row.subject].filter(Boolean).join(' · ')||row.conversationId;form.elements.conversation.append(option);}
  form.onsubmit=async e=>{e.preventDefault();try{await root.openIntakeDeliveryStatus(form.elements.conversation.value);d.close();}catch(error){form.querySelector('[role=alert]').textContent=error.message;}};
 };
 root.openIntakeDeliveryStatus=async function(cv){
  const me=await json('/api/auth/me');if(!(me.user||me).isAdministrator)throw Error('Administrator access required.');
  const s=await json(`/api/intake/${cv}/status`),dialog=studioDialog('Intake and outbound status','<div class="studio-diagnostic" data-intake-status></div>',{size:'small'}),host=dialog.querySelector('[data-intake-status]');
  const title=document.createElement('p');title.textContent='Intake reference: '+(s.intakeReference||'Legacy intake');host.append(title);
  if(s.rosterConflict){const p=document.createElement('p');p.textContent='Website Session Plan changes need review. Open Session Plan.';host.append(p);}
  for(const f of s.attachments||[]){const p=document.createElement('p');p.textContent=f.fileName+' · '+f.state;host.append(p);}
  for(const d of s.deliveries){const p=document.createElement('p');p.textContent=`${d.status} · ${d.providerAcceptedAtUtc?'Provider accepted '+new Date(d.providerAcceptedAtUtc).toLocaleString():'No provider acceptance recorded'} · Attempts ${d.attempts} · Delivery ${d.id}${d.error?' · '+d.error:''}`;host.append(p);}
 };
})(window);


