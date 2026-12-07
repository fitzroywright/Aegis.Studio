/* One presentation and action router for server-projected job and enquiry work. */
(function(root){
 'use strict';
 const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const rows=new Map(),key=(kind,id)=>kind+':'+id;
 let loading=null,generation=0;
 const dateKey=value=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Jamaica'}).format(new Date(value));
 function due(row,now=Date.now()){
  if(!row?.dueAtUtc)return {label:'No due date',overdue:false};
  const at=Date.parse(row.dueAtUtc);if(!Number.isFinite(at))return {label:'No due date',overdue:false};
  const today=dateKey(now),date=dateKey(at),tomorrow=dateKey(now+86400000);
  return {label:at<now?'Overdue':date===today?'Today':date===tomorrow?'Tomorrow':new Date(at).toLocaleDateString('en-JM',{timeZone:'America/Jamaica',day:'numeric',month:'short',year:'numeric'}),overdue:at<now};
 }
 function invalidate(){++generation;loading=null;}
 function changed(row){invalidate();if(row)rows.set(key(row.kind,row.entityId),row);root.dispatchEvent(new CustomEvent('studio-next-actions-changed',{detail:row}));}
 async function load(force=false){
  if(force)invalidate();if(loading)return loading;
  const revision=generation;
  const request=json('/api/work/next-actions').then(values=>{if(!Array.isArray(values))throw Error('Unexpected next-action response.');if(revision!==generation)return load();rows.clear();values.forEach(row=>rows.set(key(row.kind,row.entityId),row));return values;});
  loading=request;try{return await request;}finally{if(loading===request)loading=null;}
 }
 async function get(kind,id){
  const values=await json('/api/work/next-actions?kind='+encodeURIComponent(kind)+'&id='+encodeURIComponent(id));
  if(!Array.isArray(values))throw Error('Unexpected next-action response.');
  const row=values[0]||null;if(row)rows.set(key(kind,id),row);else rows.delete(key(kind,id));return row;
 }
 const peek=(kind,id)=>rows.get(key(kind,id));
 function markup(row,{compact=false,showAction=true,showResponsibility=true,showDue=true}={}){
  if(!row)return '<p class="studio-next-empty">No outstanding action.</p>';
  const d=due(row),action=row.action;
  return `<section class="studio-next-action${compact?' studio-next-compact':''}" aria-label="Next required action"><div class="studio-next-main"><small class="studio-next-label">Next required action</small>${showAction?`<button type="button" class="studio-next-link" data-next-activate>${esc(action.title)} <span aria-hidden="true">→</span></button>`:''}<p class="studio-next-reason">${esc(action.reason)}</p></div><div class="studio-next-meta">${showResponsibility?`<span>Responsible: <strong>${esc(row.assignedTo||'Unassigned')}</strong></span>`:''}${showDue?`<span class="studio-next-due${d.overdue?' is-overdue':''}">Due: ${esc(d.label)}</span>`:''}${row.canManage?'<button type="button" class="studio-next-edit" data-next-edit>Assign / set due date</button>':''}</div>${row.waitingReason?`<p class="studio-next-waiting">Waiting: ${esc(row.waitingReason)}</p>`:''}${!compact&&action.after?`<p class="studio-next-after">After this: ${esc(action.after)}</p>`:''}<p class="studio-next-error" role="alert" data-next-error></p></section>`;
 }
 function bind(host,row,options={}){
  const fail=error=>{const node=host.querySelector('[data-next-error]');if(node)node.textContent=error.message||String(error);};
  host.querySelector('[data-next-activate]')?.addEventListener('click',event=>{event.stopPropagation();
   if(row.action.route==='finished-work'&&options.inlineFinished){
    if(!options.inlineFinished.hasChildNodes())
     root.StudioJobDetails.mountFinishedWork(options.inlineFinished,{id:row.jobId},()=>options.inlineFinished.isConnected);
    options.inlineFinished.querySelector('button')?.focus();
    return;
   }
   activate(row,event.currentTarget).catch(fail);});
  host.querySelector('[data-next-edit]')?.addEventListener('click',event=>{event.stopPropagation();edit(row).catch(fail);});
 }
 function mount(host,row,options={}){
  const {editHost}=options;editHost?.replaceChildren();
  host.innerHTML=markup(row,options);bind(host,row,options);
  const button=host.querySelector('[data-next-edit]');if(editHost&&button)editHost.append(button);
 }
 async function activate(row,trigger=null){
  if(!row)throw Error('Refresh to load the current action.');
  // Re-read before opening: a queued task may have changed in another user's session.
  const current=await get(row.kind,row.entityId);
  if(!current)throw Error('This record has no outstanding action. Refresh the page.');
  row=current;const a=row.action;
  if(a.route==='association'){
   const conversation=await json('/api/conversations/'+row.conversationId),dialog=studioDialog('Client association','<div data-association-host></div>');
   await StudioInquiryAssociation.mount(dialog.querySelector('[data-association-host]'),row.conversationId,conversation,async()=>{dialog.close();changed();});return dialog;
  }
  if(a.route==='reply')return openEnquiry(row.entityId,{focusReply:true});
  if(a.route==='quotes'){
   if(!row.clientId)throw Error('Assign a client before preparing a quotation.');
   const dialog=await showClientQuotes(row.clientId);dialog?.addEventListener('close',()=>changed(),{once:true});return dialog;
  }
  if(a.route==='deposit'){
   const requests=await json('/api/frontdesk/booking-requests'),request=requests.find(item=>String(item.jobId)===String(row.jobId)&&!['Confirmed','Cancelled'].includes(item.status));
   if(!request)throw Error('This job has no Front Desk deposit request. Open the job to review payment requirements.');
   return openFrontDeskDeposit(request.id,requests);
  }
  if(a.route==='session-plan')return root.studioNavigate('session-plan',{jobId:row.jobId});
  if(a.route==='media')return root.studioNavigate('workspaces',{jobId:row.jobId});
  if(a.route==='finished-work')return root.StudioJobDetails.openClientGallery({id:row.jobId},()=>true);
  if(a.route==='task')return StudioJobGraph.launchTask(row.jobId,a.taskId,trigger);
  const dialog=await StudioWorkflow.open(row.jobId,a.selector||null);
  dialog?.addEventListener('close',()=>changed(),{once:true});return dialog;
 }
 async function edit(row){
  const people=await json('/api/studio-employees?assignable=true&limit=100');
  const date=row.dueAtUtc?dateKey(row.dueAtUtc):'';
  const dialog=studioDialog('Assign / set due date',`<form class="studio-compact-form studio-next-form">
   <div class="studio-dialog-context"><strong>${esc(row.action.title)}</strong></div>
   <label>Responsible person<select name="person" autofocus><option value="">Unassigned</option>${people.map(p=>`<option value="${esc(p.userName)}" ${p.userName?.toLowerCase()===row.assignedTo?.toLowerCase()?'selected':''}>${esc(p.displayName||p.userName)}</option>`).join('')}</select></label>
   <label>Due date<input name="due" type="date" value="${esc(date)}"></label>
   <details class="studio-dialog-disclosure" ${row.waitingReason?'open':''}><summary>Waiting reason</summary><label>What is preventing progress?<textarea name="waiting" rows="2" maxlength="2000">${esc(row.waitingReason||'')}</textarea></label></details>
   <p role="alert"></p>${studioDialogActions('Save details')}
  </form>`,{size:'small'});
  const form=dialog.querySelector('form');
  if(row.assignedTo&&!people.some(p=>p.userName?.toLowerCase()===row.assignedTo.toLowerCase())){const option=new Option(row.assignedTo+' (current)',row.assignedTo,true,true);form.elements.person.add(option);}
  form.onsubmit=async event=>{event.preventDefault();const button=form.querySelector('[type=submit]');button.disabled=true;try{
   const updated=await json('/api/work/next-actions/'+row.kind+'/'+encodeURIComponent(row.entityId),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({actionKey:row.action.key,assignedTo:form.elements.person.value||null,dueAtUtc:form.elements.due.value?new Date(form.elements.due.value+'T23:59:59-05:00').toISOString():null,waitingReason:form.elements.waiting.value||null,expectedVersion:row.version})});
   dialog.close();changed(updated);
  }catch(error){form.querySelector('[role=alert]').textContent=error.message;button.disabled=false;}};
  return dialog;
 }
 async function openEnquiry(id,{focusReply=false}={}){
  const dialog=studioDialog(focusReply?'Reply to client':'Conversation','<section class="studio-enquiry"><p role="status">Loading enquiry…</p></section>',{size:'form'});
  dialog.classList.add('studio-enquiry-dialog');
  if(focusReply)dialog.classList.add('studio-enquiry-reply-mode');
  const host=dialog.querySelector('.studio-enquiry');
  try{
   const [conversation,row,identities]=await Promise.all([json('/api/conversations/'+id),get('enquiry',id),json('/api/conversations/'+id+'/sending-identities')]);
   if(!dialog.isConnected)return dialog;
   if(conversation.jobId){host.innerHTML='<p>This enquiry is now linked to a job.</p><button type="button" class="action studio-enquiry-button" data-linked-job>Open job →</button>';host.querySelector('button').onclick=()=>{dialog.close();root.studioNavigate('workspaces',{jobId:conversation.jobId});};return dialog;}
   const messages=conversation.messages||[],canReply=Boolean(row?.canManage);
   const contact=[conversation.contactName,conversation.contactAddress].filter(Boolean).join(' · ');
   const messageTime=new Intl.DateTimeFormat('en-JM',{dateStyle:'medium',timeStyle:'short',timeZone:'America/Jamaica'});
   host.innerHTML=`
    <header class="studio-enquiry-recipient">
     <h3>${esc(conversation.subject)}</h3>
     <p>${esc(contact||'Contact not supplied')}</p>
    </header>
    <div class="studio-enquiry-layout">
     <section class="studio-enquiry-thread" aria-label="Messages and reply">
      <details class="studio-enquiry-disclosure" ${focusReply&&canReply?'':'open'}>
       <summary>Message history <small>${messages.length}</small></summary>
       <div class="studio-enquiry-history" role="region" aria-label="Message history" tabindex="0">${messages.map(message=>{
        const timestamp=new Date(message.createdAt||message.createdAtUtc);
        const internal=message.visibility==='Internal';
        return `<article class="studio-enquiry-message${internal?' studio-enquiry-message-internal':''}">
         <header><strong>${esc(message.author)}</strong>${internal?'<small>Internal note</small>':''}
          ${Number.isFinite(+timestamp)?`<time datetime="${timestamp.toISOString()}">${esc(messageTime.format(timestamp))}</time>`:''}
         </header>
         ${StudioEmailBody.render({...message,channel:conversation.channel})}
        </article>`;
       }).join('')||'<p>No messages recorded.</p>'}</div>
      </details>
      ${canReply?`<form class="studio-compact-form studio-enquiry-reply" aria-label="Reply to client">
       <div class="studio-enquiry-compose-heading">
        <h3>Reply</h3>
        <label class="studio-enquiry-sender">Send as<select name="identity">${(identities.identities||[]).map(identity=>`<option value="${esc(identity.type)}">${esc(identity.label)}</option>`).join('')||'<option value="Workspace">Workspace</option>'}</select></label>
       </div>
       <label><span class="sr-only">Reply message</span><textarea name="body" rows="3" required maxlength="10000" placeholder="Write your reply…"></textarea></label>
       <p role="alert"></p>
       <div class="studio-enquiry-reply-actions">
        ${row.canAttach?`<div class="studio-enquiry-attachments"><label class="studio-enquiry-attach studio-enquiry-button"><input class="sr-only" name="files" type="file" multiple>Attach files</label><small data-reply-files aria-live="polite"></small></div>`:''}
        <button type="submit" class="primary studio-enquiry-button">Send reply</button>
       </div>
      </form>`:'<p class="studio-enquiry-readonly">You do not have permission to reply to this enquiry.</p>'}
     </section>
     <details class="studio-enquiry-disclosure" ${focusReply?'':'open'}>
      <summary>Enquiry details</summary>
      <div class="studio-enquiry-details">
       <dl><dt>Channel</dt><dd>${esc(conversation.channel||'Not recorded')}</dd></dl>
       <div data-enquiry-next></div>
       <div data-enquiry-association></div>
       <button type="button" class="action studio-enquiry-button" data-enquiry-prepare>Prepare booking</button>
      </div>
     </details>
    </div>`;
   mount(host.querySelector('[data-enquiry-next]'),row);
   // Focusing the composer here prevents opening a second enquiry popup from its own action.
   host.querySelector('[data-next-activate]')?.addEventListener('click',event=>{if(row?.action.route==='reply'){event.stopImmediatePropagation();host.querySelector('textarea[name=body]')?.focus();}},true);
   host.querySelector('[data-enquiry-prepare]').onclick=async()=>{
    try{
     await openPendingBookingForm({...conversation,id},row?.clientId?{id:row.clientId,displayName:conversation.contactName,email:conversation.contactAddress}:undefined);
     dialog.close();
    }catch(error){studioShowError(error);}
   };
   if(root.StudioInquiryAssociation)await StudioInquiryAssociation.mount(host.querySelector('[data-enquiry-association]'),id,conversation,async()=>{dialog.close();changed();await openEnquiry(id);});
   const form=host.querySelector('form.studio-enquiry-reply');
   const uploaded=new Set();
   form?.elements.files?.addEventListener('change',()=>{
    const count=form.elements.files.files.length;
    form.querySelector('[data-reply-files]').textContent=count?`${count} file${count===1?'':'s'} selected`:'';
   });
   if(form)form.onsubmit=async event=>{event.preventDefault();const button=form.querySelector('[type=submit]');if(button.disabled)return;button.disabled=true;studioReportError(form.querySelector('[role=alert]'),null);try{
    for(const file of form.elements.files?.files||[]){if(uploaded.has(file))continue;const data=new FormData();data.append('file',file);await json('/api/conversations/'+id+'/attachments?visibility=External',{method:'POST',body:data});uploaded.add(file);}
    await json('/api/conversations/'+id+'/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({body:form.elements.body.value,isInternal:false,sendingIdentity:form.elements.identity.value})});
    form.elements.body.value='';if(form.elements.files)form.elements.files.value='';changed();dialog.close();await openEnquiry(id);
   }catch(error){form.querySelector('[role=alert]').textContent=error.message;button.disabled=false;}};
   if(focusReply)form?.elements.body.focus();
  }catch(error){if(dialog.isConnected){host.replaceChildren();const p=document.createElement('p');p.setAttribute('role','alert');p.textContent='Unable to load enquiry: '+error.message;const retry=document.createElement('button');retry.type='button';retry.textContent='Retry';retry.onclick=()=>{dialog.close();openEnquiry(id,{focusReply});};host.append(p,retry);}}
  return dialog;
 }
 root.StudioNextActions={load,get,peek,markup,mount,bind,activate,edit,openEnquiry,due,changed};
 const workflowEvents=new WeakSet();
 for(const target of [root,document])target.addEventListener('studio-workflow-changed',event=>{if(workflowEvents.has(event))return;workflowEvents.add(event);changed();});
})(window);

