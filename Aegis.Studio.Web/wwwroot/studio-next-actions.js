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
   if(row.action.route==='finished-work'&&options.inlineFinished&&!options.inlineFinished.hidden){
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
  if(a.route==='requirements')return chooseEnquiryProgress(row);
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
 async function chooseEnquiryProgress(row){
  if(!row.canManage)throw Error('You do not have permission to progress this enquiry.');
  if(!row.clientId)throw Error('Assign a client before progressing this enquiry.');
  const dialog=studioDialog('Confirm requirements',`<p>Confirm the customer’s requirements, then choose how to proceed.</p>
   <div class="studio-dialog-tools"><button type="button" class="action" data-next-quotation>Prepare Quotation</button>
    <button type="button" class="primary" data-next-booking>Prepare Booking</button></div>
   <p role="alert"></p>`,{size:'small'});
  const buttons=[...dialog.querySelectorAll('[data-next-quotation],[data-next-booking]')];
  const proceed=async (booking)=>{
   buttons.forEach(button=>button.disabled=true);
   try{
    const current=await get('enquiry',row.entityId);
    if(!current||current.action.key!==row.action.key||!current.clientId)throw Error('This enquiry has changed. Reopen it to see its current action.');
    if(!current.canManage)throw Error('You do not have permission to progress this enquiry.');
    if(document.body.dataset.studioView!=='frontdesk')await root.studioNavigate('frontdesk');
    if(booking)await openEnquiryBooking(current.conversationId,current.clientId);
    else await showClientQuotes(current.clientId);
    dialog.close();changed();
   }catch(error){dialog.querySelector('[role=alert]').textContent=error.message||String(error);buttons.forEach(button=>button.disabled=false);}
  };
  dialog.querySelector('[data-next-quotation]').onclick=()=>proceed(false);
  dialog.querySelector('[data-next-booking]').onclick=()=>proceed(true);
  return dialog;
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
  const host=dialog.querySelector('.studio-enquiry');
  try{
   const [conversation,identities,whatsappAvailability]=await Promise.all([
    json('/api/conversations/'+id),json('/api/conversations/'+id+'/sending-identities'),
    json('/api/messages/whatsapp/available').catch(()=>null)
   ]);
   if(!dialog.isConnected)return dialog;
   const messages=conversation.messages||[],canReply=identities.canReply===true;
   const canSendWhatsApp=conversation.channel!=='WhatsApp' && canReply && whatsappAvailability?.enabled;
   const openWhatsApp=()=>StudioWhatsAppReply.compose({originConversationId:id},async conversationId=>{
    await root.openStudioWhatsAppConversation(conversationId);
    dialog.close();
   });
   if(conversation.jobId){
    host.innerHTML='<p>This enquiry is now linked to a job.</p><button type="button" class="action studio-enquiry-button" data-linked-job>Open job →</button>'
     +(canSendWhatsApp?'<button type="button" class="action studio-enquiry-button" data-send-whatsapp>Send via WhatsApp</button>':'');
    host.querySelector('[data-linked-job]').onclick=()=>{dialog.close();root.studioNavigate('workspaces',{jobId:conversation.jobId});};
    if(canSendWhatsApp)host.querySelector('[data-send-whatsapp]').onclick=openWhatsApp;
    return dialog;
   }
   const whatsapp=conversation.channel==='WhatsApp'
    ?await json('/api/conversations/'+id+'/whatsapp')
    :null;
   const whatsappFiles=whatsapp && (whatsapp.messages||[]).some(message=>message.attachmentId)
    ? await json('/api/conversations/'+id+'/attachments').catch(()=>[]) : [];
   const whatsappMessages=new Map((whatsapp?.messages||[]).map(message=>[message.messageId,message]));
   if(!dialog.isConnected)return dialog;
   const senders=whatsapp?[]:(identities.identities||[]).filter(identity=>['Workspace','Self'].includes(identity.type));
   const defaultSender=senders.find(identity=>identity.type===identities.defaultIdentity)
    ||senders.find(identity=>identity.isDefault)||senders[0];
   const workspaceSender=senders.find(identity=>identity.type==='Workspace');
   const selfSender=senders.find(identity=>identity.type==='Self');
   const contact=[conversation.contactName,conversation.contactAddress].filter(Boolean).join(' · ');
   const contentTag=canReply?'form':'div';
   const messageTime=new Intl.DateTimeFormat('en-JM',{dateStyle:'medium',timeStyle:'short',timeZone:'America/Jamaica'});
   host.innerHTML=`
    <${contentTag} class="studio-enquiry-content${canReply?' studio-enquiry-reply':''}"${canReply?' aria-label="Message composer"':''}>
    <header class="studio-enquiry-recipient">
     <h3>${esc(whatsapp?StudioWhatsAppReply.subject(conversation.subject):conversation.subject)}</h3>
     <p>${esc(contact||'Contact not supplied')}</p>
    </header>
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
        ${whatsapp?StudioWhatsAppReply.attachmentsFor(whatsappMessages.get(message.id),whatsappFiles):''}
       </article>`;
      }).join('')||'<p>No messages recorded.</p>'}</div>
     </details>
     ${canReply?`<div class="studio-compact-form studio-enquiry-composer">
      <h3>Reply</h3>
      <label><span class="sr-only">Reply message</span><textarea name="body" rows="3" required maxlength="${whatsapp?4096:10000}" placeholder="Write your reply…"></textarea></label>
      ${whatsapp?StudioWhatsAppReply.fields(whatsapp,{showTemplatesWhileOpen:false}):''}
      <p role="alert"></p>
     </div>`:'<p class="studio-enquiry-readonly">You do not have permission to reply to this enquiry.</p>'}
    </section>
    <footer class="studio-enquiry-footer">
     <div class="studio-enquiry-workflow-actions" role="group" aria-label="Enquiry actions"></div>
     ${canReply?`<div class="studio-enquiry-reply-actions">
        ${!whatsapp&&identities.canAttach===true?`<div class="studio-enquiry-attachments"><label class="studio-enquiry-attach studio-enquiry-button"><input class="sr-only" name="files" type="file" multiple>Attach files</label><small data-reply-files aria-live="polite"></small></div>`:''}
        <div class="studio-enquiry-send" role="group" aria-label="Send message">
         <button type="submit" class="primary studio-enquiry-button"${defaultSender?` title="${esc(defaultSender.label)}"`:''}>Send</button>
         <details class="studio-enquiry-send-options">
          <summary class="studio-enquiry-button" aria-label="More send options" title="More send options"><span aria-hidden="true">▾</span></summary>
          <div class="studio-enquiry-send-choices">
           <button type="button" value=""${defaultSender?` title="${esc(defaultSender.label)}"`:''}>Send</button>
           ${workspaceSender?`<button type="button" value="Workspace" title="${esc(workspaceSender.label)}">Send as Workspace</button>`:''}
           ${selfSender?`<button type="button" value="Self" title="${esc(selfSender.label)}">Send as Myself</button>`:''}
           ${canSendWhatsApp?'<button type="button" data-send-whatsapp>Send via WhatsApp</button>':''}
           <button type="button" value="Internal">Send as Internal Note</button>
          </div>
         </details>
        </div>
     </div>`:''}
    </footer>
    </${contentTag}>`;
   if(root.StudioInquiryAssociation){
    const associationHost=document.createElement('div');
    associationHost.hidden=true;
    host.append(associationHost);
    const association=await StudioInquiryAssociation.mount(associationHost,id,conversation,async()=>{dialog.close();changed();await openEnquiry(id);});
    if(!dialog.isConnected)return dialog;
    const actions=association?.querySelector('.inquiry-association-actions');
    if(actions){
     actions.querySelectorAll('[data-assign-client],[data-create],[data-job]').forEach(button=>button.remove());
     actions.querySelectorAll('button').forEach(button=>button.classList.add('studio-enquiry-button'));
     host.querySelector('.studio-enquiry-workflow-actions').append(actions);
    }
    associationHost.remove();
   }
   const form=host.querySelector('form.studio-enquiry-reply');
   if(form){
    const options=form.querySelector('.studio-enquiry-send-options');
    const toggle=options.querySelector('summary');
    const send=form.querySelector('button[type=submit]');
    const choices=[...options.querySelectorAll('button')];
    const uploads=new Map();
    const alert=form.querySelector('.studio-enquiry-composer [role=alert]');
    let mode='',sending=false;
    const whatsappReply=whatsapp?StudioWhatsAppReply.bind(form,whatsapp,{
     conversationId:id,
     replyToMessageId:messages.findLast(message=>message.externalMessageId)?.id,
     bodyLabel:form.elements.body.closest('label'),
     isInternal:()=>mode==='Internal',
     onChange:()=>updateSend(),
     showTemplatesWhileOpen:false
    }):null;
    const updateSend=()=>{
     const canSend=whatsappReply?.update()??true;
     send.disabled=sending||!canSend;
    };
    updateSend();
    choices.forEach(choice=>{
     choice.onclick=()=>{
      if(choice.hasAttribute('data-send-whatsapp')){
       options.open=false;
       openWhatsApp();
       return;
      }
      mode=choice.value;
      send.textContent=choice.textContent;
      send.title=choice.title;
      options.open=false;
      updateSend();
      (send.disabled ? form.elements.template : send).focus();
     };
    });
    form.elements.files?.addEventListener('change',()=>{
     const count=form.elements.files.files.length;
     form.querySelector('[data-reply-files]').textContent=count?`${count} file${count===1?'':'s'} selected`:'';
    });
    dialog.addEventListener('click',event=>{
     if(!options.contains(event.target))options.open=false;
    });
    options.onkeydown=event=>{
     if(event.key==='Escape'&&options.open){
      event.preventDefault();event.stopPropagation();options.open=false;toggle.focus();
     }
    };
    form.onsubmit=async event=>{
     event.preventDefault();
     updateSend();
     if(send.disabled)return;
     const isInternal=mode==='Internal';
     const sendingIdentity=isInternal?'Workspace':mode||defaultSender?.type||'Workspace';
     const visibility=isInternal?'Internal':'External';
     const files=Array.from(form.elements.files?.files||[]);
     studioReportError(alert,null);
     if(files.some(file=>uploads.has(file)&&uploads.get(file).visibility!==visibility)){
      studioReportError(alert,Error('These attachments were already submitted with a different visibility. Retry using the same send option or remove the attached files.'));
      return;
     }
     sending=true;
     send.disabled=true;
     choices.forEach(choice=>{choice.disabled=true;});
     options.open=false;
     try{
      for(const file of files){
       if(uploads.get(file)?.complete)continue;
       const upload={visibility,complete:false};
       uploads.set(file,upload);
       const data=new FormData();data.append('file',file);
       await json('/api/conversations/'+id+'/attachments?visibility='+visibility,{method:'POST',body:data});
       upload.complete=true;
      }
      const payload=await whatsappReply?.payload()??{body:form.elements.body.value,isInternal,sendingIdentity};
      await json('/api/conversations/'+id+'/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
      dialog.close();
      changed();
      if(isInternal)await openEnquiry(id);
     }catch(error){
      studioReportError(alert,error);
     }finally{
      sending=false;
      updateSend();
      choices.forEach(choice=>{choice.disabled=false;});
      if(form.isConnected&&!send.disabled)send.focus();
     }
    };
    if(focusReply)(form.elements.body.hidden ? form.elements.template : form.elements.body).focus();
   }
  }catch(error){if(dialog.isConnected){host.replaceChildren();const p=document.createElement('p');p.setAttribute('role','alert');p.textContent='Unable to load enquiry: '+error.message;const retry=document.createElement('button');retry.type='button';retry.textContent='Retry';retry.onclick=()=>{dialog.close();openEnquiry(id,{focusReply});};host.append(p,retry);}}
  return dialog;
 }
 root.StudioNextActions={load,get,peek,markup,mount,bind,activate,edit,openEnquiry,due,changed};
 const workflowEvents=new WeakSet();
 for(const target of [root,document])target.addEventListener('studio-workflow-changed',event=>{if(workflowEvents.has(event))return;workflowEvents.add(event);changed();});
})(window);

