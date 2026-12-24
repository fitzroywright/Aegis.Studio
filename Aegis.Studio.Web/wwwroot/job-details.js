/* Job Details components own their DOM and API requests. Production keeps its own gallery. */
(function(root){
 'use strict';
 const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const put=(url,body)=>json(url,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 function workflowAction(view){
  const tasks=new Map((view?.tasks||[]).map(task=>[task.nodeId,task]));
  const states=new Map((view?.evaluation?.nodes||[]).map(node=>[node.id,node]));
  const order=(view?.tasks||[]).map(task=>task.nodeId);
  const open=order.map(id=>({id,task:tasks.get(id),status:states.get(id)?.status||'Unknown'})).filter(x=>x.task&&!['Completed','Skipped','Inactive','Cancelled'].includes(x.status));
  const current=open.find(x=>x.status==='InProgress')||open.find(x=>x.status==='Available')||open[0]||null;
  return current?{nodeId:current.id,task:current.task,status:current.status}:null;
 }
 // Time in Stage comes from the persisted job transition, including waiting stages.
 function stageAge(view,now=Date.now()){
  const data=view?.data||view;
  let started=Date.parse(data?.enteredAt||'');
  if(!Number.isFinite(started)){
   const recorded=(data?.history||[]).filter(item=>item.new_stage===data.stage).map(item=>Date.parse(item.entered_at_utc||'')).filter(Number.isFinite);
   if(recorded.length)started=Math.max(...recorded);
  }
  if(!Number.isFinite(started)||!Number.isFinite(now))return 'Timing unavailable';
  const minutes=Math.floor(Math.max(0,now-started)/60000),days=Math.floor(minutes/1440),hours=Math.floor(minutes%1440/60);
  return days?`${days}d ${hours}h`:minutes>=60?`${hours}h ${minutes%60}m`:minutes?`${minutes}m`:'Less than a minute';
 }
 const photoVersionUrl=(job,asset)=>`/api/jobs/${encodeURIComponent(job.id)}/versions/by-id/${encodeURIComponent(asset.versionId)}`;
 const photoPreview=(job,asset)=>photoVersionUrl(job,asset)+'/preview';
  function bindImages(container,{recover=false,onUnavailable}={}){
   container.querySelectorAll('img').forEach(img=>{
    const unavailable=()=>{
     img.hidden=true;
     if(img.nextElementSibling)img.nextElementSibling.hidden=false;
     onUnavailable?.(img);
    };
    img.onerror=recover?()=>{
     img.onerror=unavailable;
     const preview=new URL(img.src);
     preview.search='';
     img.src=preview.href+'/fallback';
    }:unavailable;
   });
  }
  const isPreviewable=asset=>String(asset.contentType||asset.mimeType||'').startsWith('image/')||/\.(3fr|arw|cr2|cr3|crw|dng|erf|fff|iiq|kdc|mos|mrw|nef|nrw|orf|pef|raf|raw|rw2|rwl|sr2|srf|srw|x3f)$/i.test(String(asset.fileName||asset.name||''));
  const photoPicture=(job,asset,large=false)=>isPreviewable(asset)?`<img ${large?'':'loading="lazy"'} src="${photoPreview(job,asset)}${large?'':'?size=thumbnail'}" alt="${escape(asset.fileName)}"><span class="jd-preview-fallback" hidden>Preview ${escape(asset.previewStatus||'unavailable')}<br>Original file is retained</span>`:'<span class="jd-preview-fallback">▤ Document</span>';
  function sendClientPhotos(job,assets,onDone=()=>{},publishedGallery=false){
   const versions=assets.map(a=>a.approvedVersionId||a.versionId);
   if(!assets.length||assets.some(a=>!a.approvedVersionId)){onDone('Select approved photographs.');return;}
   const galleryOnly=assets.length>10;
   const fileMethods=publishedGallery||galleryOnly?'':'<option value="Email">Email attachments</option><option value="Link">Email expiring download link</option>';
   const instructions=publishedGallery?'The client opens the private gallery with their linked account.':galleryOnly
    ? 'Select exactly the photos in the published gallery. Email attachments and individual download links support up to 10 photos.'
    : 'If email attachments exceed the limit, Studio uses a private download link when configured. Gallery sharing requires an exact match with a published gallery.';
   const requestId=crypto.randomUUID();
   const dialog=studioDialog('Send to Client',`<form class="studio-compact-form">
      <div class="studio-dialog-context"><strong>${escape(job.clientName||'Client')} · ${escape(job.title)}</strong></div>
      <details class="studio-dialog-disclosure"><summary>${assets.length} approved photograph${assets.length===1?'':'s'} selected</summary><ul>${assets.map(a=>'<li>'+escape(a.approvedFileName||a.fileName)+'</li>').join('')}</ul></details>
      <div class="studio-dialog-pair">
        <label>Delivery method<select name="method" autofocus>${fileMethods}<option value="Gallery">Email private gallery sign-in link</option><option value="WhatsApp">Prepare WhatsApp gallery link</option></select></label>
        <label>Image quality<select name="quality"><option value="Full">Full-resolution JPEG</option><option value="Compressed">Compressed JPEG (2048 px)</option><option value="Proof">Watermarked proof</option></select></label>
      </div>
      <label>Subject<input name="subject" required maxlength="200" value="Your photographs"></label>
      <label>Message<textarea name="body" rows="3" required maxlength="10000">Good day, your requested photographs are ready.</textarea></label>
      <small>${instructions}</small><p role="alert"></p>${studioDialogActions('Queue email to client')}
   </form>`,{size:'form'});
   const form=dialog.querySelector('form'),button=form.querySelector('[type=submit]'),status=form.querySelector('[role=alert]');
   form.elements.method.onchange=()=>{form.elements.quality.disabled=form.elements.method.value!=='Email';button.textContent=form.elements.method.value==='WhatsApp'?'Prepare share link':'Queue email to client';};
   form.elements.method.onchange();
   let payload=null;
   form.onsubmit=async event=>{
    event.preventDefault();if(button.disabled)return;
    if(!payload)payload={requestId,versionIds:versions,subject:form.elements.subject.value,body:form.elements.body.value,quality:form.elements.quality.value,method:form.elements.method.value};
    button.disabled=true;form.elements.subject.readOnly=true;form.elements.body.readOnly=true;form.elements.quality.disabled=true;form.elements.method.disabled=true;
    try{
     const result=await json(`/api/messages/jobs/${job.id}/send-photos`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
     if(result.status==='SharePrepared'&&typeof result.shareUrl==='string'&&result.shareUrl.startsWith('https://wa.me/?text=')){
      status.textContent='Share prepared. Open WhatsApp and select the verified client yourself; Studio has not sent the message.';
      const link=document.createElement('a');link.href=result.shareUrl;link.target='_blank';link.rel='noopener noreferrer';link.textContent='Open WhatsApp';form.append(link);
      button.textContent='Recorded';onDone(status.textContent);return;
     }
     status.textContent=result.status==='Queued'
      ? result.deliveryMethod==='Link'?'Email with private download link queued. Check Job Messages for delivery status.':'Email queued. Check Job Messages for delivery status.'
      : 'Recorded in Job Messages; delivery requires attention.';
     button.textContent='Recorded';
     onDone(status.textContent);
    }catch(error){status.textContent=error.message;button.disabled=false;button.textContent='Retry same request';}
   };
  }
  function mountFinishedWork(host,job,current,{inline=false,initialView}={}){
   const base=`/api/jobs/${job.id}`;
   const endpoint=base+'/media/publication';
   const live=()=>host.isConnected&&current();
   let view,pollTimer, publication, pending={}, operationId, previousRevision, tracking=false;
   const post=(url,body)=>json(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
   host.innerHTML=`<div class="${inline?'jd-inline-workflow':'studio-compact-form'}">
    <p role="status" data-publication-status>Loading finished work…</p>
    <progress aria-label="Gallery preparation progress" data-publication-progress hidden></progress>
    <div data-finished-content></div>
    <div class="${inline?'jd-inline-workflow-buttons':'dialog-actions'}" data-finished-actions></div>
    <form class="studio-compact-form" data-finished-form hidden></form>
    <div role="alert" data-publication-error></div>
   </div>`;
   const status=host.querySelector('[data-publication-status]'),error=host.querySelector('[data-publication-error]');
   const content=host.querySelector('[data-finished-content]'),actions=host.querySelector('[data-finished-actions]');
   const form=host.querySelector('[data-finished-form]');
   const progress=host.querySelector('[data-publication-progress]');
   function button(label,run,primary=false){
    const control=document.createElement('button');
    control.type='button';control.className=primary?'primary':'action';control.textContent=label;
    control.onclick=async()=>{control.disabled=true;studioReportError(error,null);try{await run();}catch(problem){studioReportError(error,problem);}finally{control.disabled=false;}};
    actions.append(control);
   }
   async function command(fields,holder=pending){
    await root.StudioWorkflow.command(job.id,fields,holder,view.data.revision);
    pending={};form.hidden=true;
    if(!inline)await load();
   }
   function enter(label,fields,run){
    form.innerHTML=fields+`<button type="submit" class="primary">${label}</button>`;
    form.hidden=false;form.querySelector('input,textarea,select')?.focus();
    form.onsubmit=async event=>{
     event.preventDefault();const save=form.querySelector('[type=submit]');save.disabled=true;studioReportError(error,null);
     try{await run(new FormData(form));}catch(problem){studioReportError(error,problem);}finally{save.disabled=false;}
    };
   }
   function review(){
    const stage=view.data.stage;
    if(view.productionBlocker)status.textContent=view.productionBlocker;
    else if(stage==='Awaiting Approval')status.textContent=view.finishedSubmission?.length
     ? `Review ${view.finishedSubmission.length} submitted photographs.`
     : 'Viewing the submitted photographs requires job attachment access.';
    else status.textContent=view.canReview?'Submit the current production output for quality review.':'A Production Manager or Studio Administrator can submit finished work.';
    if(!inline&&view.finishedSubmission?.length)
     button('Review submitted photographs',()=>openGallery(job,{current:live,submitted:true}));
    if(stage==='Active Production'&&view.canReview&&!view.productionBlocker)
     button('Submit Finished Work',()=>command({action:'submit-finished'}),true);
    if(stage==='Awaiting Approval'&&view.canReview){
     if(view.finishedSubmission&&!view.productionBlocker)button('Approve Finished Work',()=>command({action:'approve-finished'}),true);
     if(!view.canRecover)button('Request Rework',()=>enter('Request Rework','<label>Required corrections<textarea name="reason" required maxlength="4000"></textarea></label>',data=>command({action:'request-changes',reason:data.get('reason')})));
    }else if(stage==='Awaiting Approval'&&view.finishedSubmission){
     content.insertAdjacentHTML('beforeend','<p>A Production Manager or Studio Administrator with job edit access can approve or request rework.</p>');
    }
   }
   function delivery(){
    const digital=publication?.state==='Published'&&publication.notified;
    const requirements=(view.data.deliveryRequirements||[]).filter(d=>d.required&&!d.waived&&!d.delivered_at_utc);
    const requiresGallery=requirements.some(d=>d.required_method==='Gallery');
    enter('Record Delivery',`<label>Method<select name="method">${digital?'<option>Gallery</option>':''}${requiresGallery?'':'<option>Collection</option><option>Courier</option>'}</select></label>
     <label>Receipt or delivery reference<input name="reference" required></label>
     ${requirements.map(d=>`<label><input type="checkbox" name="delivered" value="${escape(d.id)}" required> Confirm delivery of ${escape(d.title)}</label>`).join('')}`,async data=>{
     await command({action:'deliver',method:data.get('method'),reference:data.get('reference'),deliveryRequirementIds:data.getAll('delivered')});
    });
   }
   async function gallerySettings(client,id){
    const editor=await StudioClientGalleries.settingsEditor(client,id);
    if(!live())return;
    enter('Save Gallery Settings',editor.fields+'<button type="button" data-settings-cancel>Cancel</button>',async()=>{
     await editor.save(form);
     form.hidden=true;await load();status.textContent='Gallery settings saved.';
    });
    editor.bind(form);
    form.querySelector('[data-settings-cancel]').onclick=()=>{form.hidden=true;};
   }
   async function gallery(){
    const [summary,publications]=await Promise.all([json(base+'/workflow'),json(endpoint+'s')]);
    if(!live())return;
    publication=publications.find(item=>item.isCurrent);
    const state=publication?.state;
    const configured=summary.galleryProvider==='Manifest'&&summary.galleryPushEnabled;
    const canPrepare=summary.actions?.includes('publish');
    const total=publication?.totalPhotoCount;
    const transferred=publication?.transferredPhotoCount;
    const hasCount=Number.isInteger(total)&&total>0&&Number.isInteger(transferred);
    const count=hasCount?` ${transferred} of ${total} photographs transferred.`:'';
    progress.removeAttribute('value');
    if(hasCount){progress.max=total;progress.value=transferred;}
    const messages={Pending:`Transferring the approved gallery to the Public Site.${count}`,
     Failed:`Gallery transfer failed.${count} Studio will retry. If this persists, check Public Site credentials and stored media.`,
     PendingReview:'The approved gallery is ready for preview and publication.',
     Published:publication?.notified?'Gallery live. Customer notification queued.':'Gallery live. Notify the customer before recording digital delivery.',
     Revoked:'Gallery access was revoked. Contact a Studio Administrator to review this publication.'};
    status.textContent=view.productionBlocker||messages[state]||(canPrepare
     ? configured?'Prepare the approved photographs for review on the Public Site.':'Enable the Manifest provider and Public Site gallery transfer in Studio.'
     : 'Gallery preparation requires quality approval and permission to prepare the gallery.');
    if(!publication&&canPrepare&&configured&&!view.productionBlocker)button('Prepare Client Gallery',async()=>{
     operationId??=crypto.randomUUID();
     status.textContent='Preparing approved photographs…';
     await post(endpoint,{action:'publish',expectedRevision:summary.revision,operationId});
     root.StudioNextActions?.changed();
     await load();
    },true);
    if(publication?.previewClientId){
     const client=publication.previewClientId;
     if(state==='PendingReview'||state==='Published')button('Gallery Settings',()=>gallerySettings(client,publication.id));
     if(state==='PendingReview'){
      button('Preview Gallery',()=>frontDeskOpenGallery(client,publication.id,'preview'));
      button('Publish Gallery',async()=>{
       await frontDeskGalleryAction(client,publication.id,'publish');
       root.StudioNextActions?.changed();await load();
      },true);
     }
     if(state==='Published'){
      button('View Live Gallery',()=>frontDeskOpenGallery(client,publication.id,'open'));
      if(window.StudioGalleryCommerce && await window.StudioGalleryCommerce.options() && live())
       button('Gallery Store',()=>window.StudioGalleryCommerce.openStore(job.id,publication.id));
      if(!publication.notified)button('Notify Customer',()=>enter('Queue Email','<p>Send the private gallery sign-in link to the client’s saved email address.</p>',async()=>{
       const id=publication.id;
       pending.notification??=crypto.randomUUID();
       const result=await frontDeskGalleryAction(client,id,'email',pending.notification);
       if(result.status!=='Queued')throw Error('Studio could not queue the email. Check the client’s address and Job Messages.');
       delete pending.notification;
       form.hidden=true;root.StudioNextActions?.changed();await load();
      }),true);
     }
    }else if(state==='PendingReview'||state==='Published'){
     content.textContent='Preview, publication and customer notification require Front Desk or Studio Administrator access to the client and job.';
    }
    if(job.clientId&&publications.some(item=>item.id!==publication?.id)&&root.StudioClientGalleries){
     content.insertAdjacentHTML('beforeend',StudioClientGalleries.markup(job.clientId));
     void StudioClientGalleries.mount(content.lastElementChild,job.clientId,
      {jobId:job.id,excludeId:publication?.id,hideEmpty:true});
    }
    const requiresGallery=view.data.deliveryRequirements?.some(d=>d.required_method==='Gallery'&&!d.delivered_at_utc&&!d.waived);
    if(view.canDeliver&&view.data.stage==='Ready for Delivery'&&!view.productionBlocker&&(!requiresGallery||publication?.notified))
     button(publication?.notified?'Record Delivery':'Record Physical Delivery',delivery,Boolean(publication?.notified));
    const wasTracking=tracking;
    tracking=state==='Pending'||state==='Failed';
    if(wasTracking!==tracking||state==='PendingReview')root.StudioNextActions?.changed();
    if(tracking)schedulePoll();
   }
   function schedulePoll(){
    progress.hidden=false;
    pollTimer=setTimeout(()=>{if(live())void load();},5000);
   }
   async function load(initial){
    clearTimeout(pollTimer);
    try{
     view=initial||await json(base+'/connected-workflow');
     if(!live())return;
     if(previousRevision!==view.data.revision){operationId=null;previousRevision=view.data.revision;}
     actions.replaceChildren();content.replaceChildren();progress.hidden=true;
     if(['Active Production','Awaiting Approval'].includes(view.data.stage))review();
     else if(!inline)await gallery();
     if(view.canRecover)button('Return to Production',()=>enter('Return to Production',
      '<label>Recovery reason<textarea name="reason" required maxlength="4000"></textarea></label>',
      data=>command({action:'recover-finished',reason:data.get('reason')})));
     if(view.canDemoPreview&&!publication?.previewClientId)
      button('Open Demo Preview',()=>openGalleryTab(()=>post(base+'/media/demo-gallery-preview',{})));
     if(!actions.childElementCount)button('Refresh Status',load);
    }catch(problem){
     if(!live())return;
     const polling=tracking&&problem.retryable!==false;
     status.textContent=polling?'Gallery status is temporarily unavailable. Studio will retry.':'Finished work status is unavailable.';
     studioReportError(error,problem);actions.replaceChildren();
     if(polling)schedulePoll();else button('Refresh Status',load);
    }
   }
   void load(initialView);
   return ()=>clearTimeout(pollTimer);
  }
  function openClientGallery(job,current){
   const dialog=studioDialog('Client Gallery','<section data-finished-work></section>',{size:'form'});
   const dispose=mountFinishedWork(dialog.querySelector('[data-finished-work]'),job,()=>dialog.open&&current());
   dialog.addEventListener('close',dispose,{once:true});
   return dialog;
  }
  async function managePhotoLinks(job){
   const dialog=studioDialog('Photo download links','<div data-photo-links></div>');
   const host=dialog.querySelector('[data-photo-links]');
   const endpoint=`/api/messages/jobs/${job.id}/photo-links`;
   function schedulePoll(){
    progress.hidden=false;
    pollTimer=setTimeout(()=>{if(live())void load();},5000);
   }
   async function load(){
    try{
     const items=await json(endpoint);host.replaceChildren();
     if(!items.length){host.textContent='No individual download links.';return;}
     for(const item of items){
      const row=document.createElement('p'),label=document.createElement('span');
      label.textContent=`Expires ${new Date(item.expiresAt).toLocaleString()} · ${item.downloadCount} download requests${item.revokedAt?' · Revoked':''} `;
      row.append(label);
      if(!item.revokedAt){const button=document.createElement('button');button.type='button';button.textContent='Revoke';button.onclick=async()=>{if(!await studioDialogDecision('Revoke download link','<p>The recipient will no longer be able to use this link.</p>','Revoke Link',{danger:true}))return;button.disabled=true;try{await json(endpoint+'/'+item.id+'/revoke',{method:'POST'});await load();}catch(e){host.textContent=e.message;}};row.append(button);}
      host.append(row);
     }
    }catch(e){host.textContent=e.message;}
   }
   await load();
  }
  function createGallery(job,{asset=null,data,canEdit,current,onSelect=()=>{},onSaved=async()=>{},favourites=new Set(),submitted=false}){
   if(asset&&!isPreviewable(asset))return;
   const dialog=studioDialog(asset?.fileName||job.title,`<section class="job-detail-selected-file jd-photo-dialog"><div class="jd-gallery-topline"><div class="jd-gallery-intro"><p>${escape(job.clientName||'')}${job.eventDate?' · '+escape(new Date(String(job.eventDate).includes('T')?job.eventDate:job.eventDate+'T12:00:00').toLocaleDateString(undefined,{day:'numeric',month:'long',year:'numeric'})):''}</p></div><div class="jd-gallery-actions"><button type="button" data-photo-grid>← Gallery</button><button type="button" data-gallery-favourites aria-pressed="false" title="Favourites for this visit">♡ Favourites</button>${canEdit?'<button type="button" data-gallery-select aria-pressed="false">Select photos</button>':''}<button type="button" data-photo-favourite aria-pressed="false" title="Favourite for this visit">♡ Favourite</button><a data-photo-download download aria-label="Download original">↓ Download</a><button type="button" data-photo-details aria-expanded="false">Details</button><button type="button" data-gallery-expand aria-label="Toggle fullscreen" aria-pressed="false">⛶</button></div></div><div class="jd-gallery-browser"><nav class="jd-gallery-tabs" aria-label="Gallery collections"></nav><div class="jd-gallery-mosaic" aria-label="${submitted?'Submitted photographs':'Job photographs'}"></div></div><header class="jd-card-heading" hidden></header><div class="job-detail-selected-content" hidden></div><nav class="jd-photo-filmstrip" aria-label="Photo thumbnails" hidden></nav><footer class="jd-popup-footer"><span data-gallery-status role="status" aria-live="polite"></span><span data-gallery-selected></span><button type="button" data-gallery-more>Load more</button><button type="button" data-gallery-retry hidden>Retry</button>${canEdit?'<button type="button" data-gallery-download disabled>Download selected</button><button type="button" data-gallery-send disabled>Send to Client</button>':''}</footer></section>`);
   dialog.classList.add('jd-photo-viewer');
   dialog.setAttribute('aria-label',submitted?'Submitted photographs':job.title+' gallery');
   const picture=(photo,large=false)=>photoPicture(job,photo,large);
   const content=dialog.querySelector('.job-detail-selected-content'),abort=new AbortController(),chosen=new Set();
   let items=[],cursor='',more=true,index=-1,busy=true,shown=asset,error='',mode=asset?'photo':'grid',activeCollection='',favouritesOnly=false,selecting=false,details=false,exporting=false;
   const live=()=>current()&&dialog.isConnected;
   const q=selector=>dialog.querySelector(selector);
   const discard=()=>content.dataset.dirty!=='true'||confirm('Discard unsaved file details and view another photo?');
   function renderGrid(){
    if(!live())return;
    const collections=[...new Set(items.map(photo=>photo.collection||'Unclassified'))];
    q('.jd-gallery-tabs').innerHTML=['',...collections].map(name=>`<button type="button" data-gallery-collection="${escape(name)}" aria-pressed="${name===activeCollection}">${escape(name||'All photographs')} <span>${items.filter(photo=>!name||(photo.collection||'Unclassified')===name).length}${more?'+':''}</span></button>`).join('');
    const visible=items.filter(photo=>(!activeCollection||(photo.collection||'Unclassified')===activeCollection)&&(!favouritesOnly||favourites.has(photo.id)));
    const grid=q('.jd-gallery-mosaic'),scroller=q('.jd-gallery-browser'),scroll=scroller.scrollTop;
    grid.innerHTML=visible.map(photo=>`<button type="button" class="jd-gallery-tile" data-gallery-photo="${escape(photo.id)}" aria-label="${escape(photo.fileName)}" aria-pressed="${chosen.has(photo.id)}">${picture(photo)}<span class="jd-gallery-tile-caption">${escape(photo.fileName)}</span><span class="jd-gallery-tick" ${chosen.has(photo.id)?'':'hidden'}>✓</span></button>`).join('')||`<p class="jd-empty">${busy?'Loading photographs…':favouritesOnly?'No favourites in this collection. Open a photograph and choose Favourite.':'No photographs in this collection.'}</p>`;
    scroller.scrollTop=scroll;bindImages(grid,{recover:submitted});
   }
   function renderFilmstrip(){
    q('.jd-photo-filmstrip').innerHTML=items.map(photo=>`<button type="button" data-gallery-photo="${escape(photo.id)}" aria-label="View ${escape(photo.fileName)}" aria-current="${photo.id===shown?.id}">${picture(photo)}</button>`).join('');
    bindImages(q('.jd-photo-filmstrip'));
    q('.jd-photo-filmstrip [aria-current="true"]')?.scrollIntoView({block:'nearest',inline:'nearest'});
   }
   const update=()=>{
    if(!live())return;
    dialog.dataset.galleryMode=mode;dialog.dataset.details=String(details);
    q('.jd-gallery-browser').hidden=mode!=='grid';content.hidden=mode!=='photo';
    q('.jd-card-heading').hidden=mode!=='photo';q('.jd-photo-filmstrip').hidden=mode!=='photo';
    q('.jd-gallery-intro').hidden=mode!=='grid';
    for(const selector of ['[data-photo-grid]','[data-photo-favourite]','[data-photo-download]','[data-photo-details]'])q(selector).hidden=mode!=='photo';
    for(const selector of ['[data-gallery-favourites]','[data-gallery-select]']){const el=q(selector);if(el)el.hidden=mode!=='grid';}
    q('[data-photo-details]').setAttribute('aria-expanded',String(details));
    q('.jd-photo-inspector')?.toggleAttribute('hidden',!details);
    q('.studio-dialog-heading h2').textContent=mode==='grid'?job.title:shown?.fileName||job.title;
    q('[data-gallery-favourites]').setAttribute('aria-pressed',String(favouritesOnly));
    q('[data-gallery-select]')?.setAttribute('aria-pressed',String(selecting));
    q('[data-gallery-selected]').textContent=chosen.size?`${chosen.size} selected`:'';
    q('[data-gallery-status]').textContent=error||(busy?'Loading photographs…':`${items.length}${more?'+':''} photographs${favouritesOnly?' · Favourites for this visit':''}`);
    q('[data-gallery-more]').hidden=!more||mode!=='grid';q('[data-gallery-more]').disabled=busy;
    q('[data-gallery-retry]').hidden=!error;
    const send=q('[data-gallery-send]');if(send){send.disabled=busy||exporting||(mode==='photo'?!shown:!chosen.size);send.textContent=mode==='photo'?'Send photograph to Client':'Send selected to Client';}
    const download=q('[data-gallery-download]');if(download){download.hidden=mode!=='grid';download.disabled=busy||exporting||!chosen.size;download.textContent=exporting?'Preparing download…':'Download selected';}
    if(mode==='photo'&&shown){
     q('.jd-photo-inspector').inert=busy;
     q('[data-photo-previous]').disabled=busy||index<=0;
     q('[data-photo-next]').disabled=busy||index<0||(!more&&index>=items.length-1);
     q('[data-photo-position]').textContent=error||(busy?'Loading photos…':index<0?'Photo unavailable in this job':`${shown.fileName} · Photo ${index+1}${more?'':' of '+items.length}`);
     q('[data-photo-retry]').hidden=!error;
     q('[data-photo-download]').href=photoVersionUrl(job,shown)+'/content';
     q('[data-photo-download]').download=shown.fileName;
     q('[data-photo-favourite]').setAttribute('aria-pressed',String(favourites.has(shown.id)));
     q('[data-photo-favourite]').textContent=favourites.has(shown.id)?'♥ Favourite':'♡ Favourite';
    }
   };
   const show=photo=>{shown=photo;mode='photo';onSelect(photo);renderPhotoDetails(job,photo,content,{data,canEdit,onSaved});renderFilmstrip();update();};
   async function readPage(){
    const params=new URLSearchParams({limit:'100'});if(submitted)params.set('submitted','true');if(cursor)params.set('after',cursor);
    const snapshot=await json(`/api/jobs/${job.id}/media?${params}`,{signal:abort.signal});
    if(!live())return;
    const batch=snapshot.assets||[],next=batch.at(-1)?.id;
    if(snapshot.hasMore&&(!next||next===cursor))throw Error('Studio could not load the next photo page. Reopen the gallery to refresh its photo list.');
    const known=new Set(items.map(photo=>photo.id));items.push(...batch.filter(photo=>isPreviewable(photo)&&!known.has(photo.id)));
    cursor=next||cursor;more=!!snapshot.hasMore;
   }
   async function initialize(){
    if(!live()||busy&&items.length)return;
    busy=true;error='';update();
    try{
     do{await readPage();index=items.findIndex(photo=>photo.id===shown?.id);}while(live()&&shown&&index<0&&more);
     if(index>=0)items[index]=shown;
    }catch(e){if(live())error='Unable to load photos: '+e.message;}
    finally{busy=false;if(live()){renderGrid();renderFilmstrip();update();}}
   }
   async function move(direction){
    if(busy||index<0||(direction<0&&index===0)||(direction>0&&!more&&index===items.length-1)||!discard())return;
    busy=true;error='';update();
    try{
     const next=index+direction;
     while(live()&&next>=items.length&&more)await readPage();
     if(live()&&items[next]){index=next;show(items[index]);}
    }catch(e){if(live())error='Unable to load photos: '+e.message;}
    finally{busy=false;update();if(live()){const button=q(direction<0?'[data-photo-previous]':'[data-photo-next]');(button.disabled?q('.jd-selected-preview'):button).focus();}}
   }
   dialog.addEventListener('click',async event=>{
    const button=event.target.closest('button');if(!button)return;
    if(button.matches('[data-photo-previous]'))void move(-1);
    if(button.matches('[data-photo-next]'))void move(1);
    if(button.matches('[data-photo-retry],[data-gallery-retry]')){if(mode==='grid'||index<0)void initialize();else void move(1);}
    if(button.matches('[data-gallery-more]')&&!busy)void initialize();
    if(button.matches('[data-photo-grid]')&&discard()){content.dataset.dirty='false';mode='grid';renderGrid();update();q('.jd-gallery-tabs button')?.focus();}
    if(button.matches('[data-photo-details]')){details=!details;update();}
    if(button.matches('[data-gallery-favourites]')){favouritesOnly=!favouritesOnly;renderGrid();update();}
    if(button.matches('[data-photo-favourite]')&&shown){if(favourites.has(shown.id))favourites.delete(shown.id);else favourites.add(shown.id);update();}
    if(button.matches('[data-gallery-select]')){selecting=!selecting;update();}
    if(button.matches('[data-gallery-collection]')){activeCollection=button.dataset.galleryCollection;renderGrid();update();}
    if(button.matches('[data-gallery-photo]')&&!busy){
     const photo=items.find(item=>item.id===button.dataset.galleryPhoto);if(!photo)return;
     if(mode==='grid'&&selecting){if(chosen.has(photo.id))chosen.delete(photo.id);else chosen.add(photo.id);button.setAttribute('aria-pressed',String(chosen.has(photo.id)));button.querySelector('.jd-gallery-tick').hidden=!chosen.has(photo.id);update();}
     else if(discard()){index=items.indexOf(photo);show(photo);q('.jd-selected-preview').focus();}
    }
    if(button.matches('[data-gallery-expand]')){
     try{if(document.fullscreenElement===dialog)await document.exitFullscreen();else await dialog.requestFullscreen();}catch{error='Fullscreen is unavailable in this browser.';update();}
    }
    if(button.matches('[data-gallery-send]')&&canEdit&&!busy){sendClientPhotos(job,mode==='photo'?[shown]:items.filter(photo=>chosen.has(photo.id)),message=>{error=message;update();});}
    if(button.matches('[data-gallery-download]')&&canEdit&&chosen.size&&!exporting){
     exporting=true;error='';update();
     try{
      const response=await fetch(`/api/jobs/${job.id}/media/export`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({assets:[...chosen]}),signal:abort.signal});
      if(!response.ok)throw Error(await response.text());
      const blob=await response.blob();if(!live())return;
      const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download='studio-gallery-selection.zip';link.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
     }catch(e){if(live())error='Download failed: '+e.message;}
     finally{exporting=false;update();}
    }
   });
   const fullscreen=()=>{if(live())q('[data-gallery-expand]').setAttribute('aria-pressed',String(document.fullscreenElement===dialog));};
   document.addEventListener('fullscreenchange',fullscreen);
   const routeObserver=new MutationObserver(()=>{if(dialog.isConnected&&!current())dialog.close();});
   routeObserver.observe(document.body,{attributes:true,attributeFilter:['data-studio-view'],childList:true,subtree:true});
   dialog.addEventListener('keydown',event=>{
    if(mode!=='photo'||event.target.closest('input,textarea,select,[contenteditable="true"]'))return;
    if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();void move(event.key==='ArrowLeft'?-1:1);}
   });
   q('[data-close]').onclick=()=>{if(discard())dialog.close();};
   dialog.addEventListener('cancel',event=>{if(!discard())event.preventDefault();});
   dialog.addEventListener('close',()=>{abort.abort();routeObserver.disconnect();document.removeEventListener('fullscreenchange',fullscreen);},{once:true});
   if(asset)show(asset);else{renderGrid();update();}void initialize();return dialog;
  }
  async function versions(job,asset){
   const dialog=studioDialog('Versions & history','<p role="status">Loading versions…</p>'),body=dialog.querySelector('.studio-dialog-body');
   try{const history=await json(`/api/jobs/${job.id}/versions/${encodeURIComponent(asset.assetKey)}`);if(!dialog.isConnected)return;body.innerHTML=history.map(version=>`<article class="task-card"><a href="/api/jobs/${job.id}/versions/by-id/${version.id}/content">${escape(version.fileName)} · v${escape(version.versionNumber)}</a><small>${escape(studioFirstName(version.createdBy))} · ${escape(new Date(version.createdAtUtc).toLocaleString())}</small><p>${escape(version.note||'')}</p></article>`).join('')||'<p>No version history available.</p>';}
   catch(error){if(dialog.isConnected)body.textContent=error.message;}
  }
  function renderPhotoDetails(job,asset,selectedHost,{data,canEdit,onSaved}){
   selectedHost.dataset.dirty='false';
   const picture=(photo,large=false)=>photoPicture(job,photo,large);
   const collections=[...new Set(['Unclassified',...(data.collections||[]),asset.collection||'Unclassified'])];
   const heading=selectedHost.closest('.job-detail-selected-file').querySelector('.jd-card-heading');
   heading.innerHTML=`<p class="jd-selected-file-meta">${escape((asset.contentType||'File').replace('image/','').toUpperCase())} · ${escape(formatBytes(asset.sizeBytes||0))} · v${escape(asset.version||1)}</p><span class="jd-preview-mode">Full image · Fit to window</span>`;
   let tags=[...new Set(asset.tags||[])];
   const tagInputId='jd-photo-tags-'+asset.id;
   const photoStatuses=['Photographed','Needs Sorting','Needs Editing','Needs Review','Needs Approval','Needs Retake','Ready','Ready for Production','Needs Print','Needs QC','Needs Delivery','Completed','Blocked'];
   const currentStatus=asset.status||'Needs Sorting';
   const availableStatuses=photoStatuses.includes(currentStatus)?photoStatuses:[currentStatus,...photoStatuses];
   selectedHost.innerHTML=`<figure class="jd-selected-preview" tabindex="0" aria-label="Full photograph"><button type="button" class="jd-photo-arrow" data-photo-previous aria-label="Previous photo" title="Previous photo (Left arrow)">‹</button><div class="jd-preview-image">${picture(asset,true)}</div><button type="button" class="jd-photo-arrow" data-photo-next aria-label="Next photo" title="Next photo (Right arrow)">›</button><figcaption class="jd-photo-navigation"><span data-photo-position role="status" aria-live="polite"></span><button type="button" data-photo-retry hidden>Retry</button></figcaption></figure><div class="jd-photo-inspector"><form class="jd-file-form"><h3>File details</h3><div class="jd-file-fields"><label>Photo status<select name="status" aria-label="Photo production status" ${canEdit?'':'disabled'}>${availableStatuses.map(status=>`<option value="${escape(status)}" ${status===currentStatus?'selected':''}>${escape(status)}</option>`).join('')}</select></label><label>Collection<select name="collection" ${canEdit?'':'disabled'}>${collections.map(name=>`<option ${name===(asset.collection||'Unclassified')?'selected':''}>${escape(name)}</option>`).join('')}</select></label><label>Subjects<select data-subject-picker name="subjects" multiple size="5" ${canEdit?'':'disabled'} aria-label="File subjects">${StudioSubjectPicker.options(data.subjects||[],asset.subjects||[])}</select></label></div><label for="${escape(tagInputId)}">Tags</label><div class="jd-tag-editor"><div class="jd-tag-tokens" role="list" aria-label="Photo tags"></div><input id="${escape(tagInputId)}" type="text" data-tag-input placeholder="Add tags; Enter or comma" aria-label="Add photo tags" ${canEdit?'':'disabled'}></div>${canEdit?'<button type="submit" class="jd-save">Save file details</button>':''}<p role="alert"></p></form><div class="jd-file-links"><a href="/api/jobs/${job.id}/versions/by-id/${asset.versionId}/content" download="${escape(asset.fileName)}">Download original</a><button type="button" data-versions>Version history</button>${canEdit?'<button type="button" data-retry-preview>Regenerate preview</button>':''}</div></div>`;
   bindImages(selectedHost);
   selectedHost.querySelector('[data-versions]').onclick=()=>versions(job,asset);
   const form=selectedHost.querySelector('form');
   form.addEventListener('input',()=>selectedHost.dataset.dirty='true');form.addEventListener('change',()=>selectedHost.dataset.dirty='true');
   const tokens=form.querySelector('.jd-tag-tokens'),tagInput=form.querySelector('[data-tag-input]');
   const renderTags=()=>{
    tokens.innerHTML=tags.map((tag,index)=>`<span class="jd-tag-token" role="listitem">${escape(tag)}${canEdit?`<button type="button" data-remove-tag="${index}" aria-label="Remove tag ${escape(tag)}">×</button>`:''}</span>`).join('');
    tokens.querySelectorAll('[data-remove-tag]').forEach(button=>button.onclick=()=>{tags.splice(Number(button.dataset.removeTag),1);selectedHost.dataset.dirty='true';renderTags();tagInput.focus();});
   };
   const addTags=()=>{
    if(!canEdit)return;
    if(!tagInput.value.trim())return true;
    const additions=tagInput.value.split(/[,\n]/).map(value=>value.trim()).filter(Boolean),next=[...tags];
    for(const tag of additions)if(!next.some(value=>value.toLowerCase()===tag.toLowerCase()))next.push(tag);
    if(next.length>50||next.some(value=>value.length>80)){form.querySelector('[role=alert]').textContent='Use at most 50 tags, with up to 80 characters per tag.';return false;}
    tags=next;selectedHost.dataset.dirty='true';tagInput.value='';form.querySelector('[role=alert]').textContent='';renderTags();return true;
   };
   renderTags();tagInput.onkeydown=event=>{if(event.key==='Enter'||event.key===','){event.preventDefault();addTags();}};

   form.onsubmit=async event=>{
    event.preventDefault();if(!canEdit||addTags()===false)return;const button=form.querySelector('[type=submit]');button.disabled=true;
    try{const changes={status:form.elements.status.value,collection:form.elements.collection.value,subjects:Array.from(form.elements.subjects.selectedOptions,o=>o.value),assignedTo:asset.assignedTo||null,captureAtUtc:asset.captureAtUtc||null,tags};await put(`/api/jobs/${job.id}/media/assets/${asset.id}`,changes);Object.assign(asset,changes);selectedHost.dataset.dirty='false';await onSaved();}
    catch(error){if(form.isConnected)form.querySelector('[role=alert]').textContent=error.message;}
    finally{if(button.isConnected)button.disabled=false;}
   };
   const retry=selectedHost.querySelector('[data-retry-preview]');if(retry)retry.onclick=async()=>{retry.disabled=true;try{await json(`/api/jobs/${job.id}/versions/by-id/${asset.versionId}/preview/retry`,{method:'POST'});if(retry.isConnected)retry.textContent='Preview queued';}catch(error){if(form.isConnected)form.querySelector('[role=alert]').textContent=error.message;retry.disabled=false;}};
  }
 let standaloneGallery=null,galleryRequest=0;
 async function openGallery(job,{data,current=()=>true,submitted=false}={}){
  const request=++galleryRequest;standaloneGallery?.close();
  const [snapshot,access]=await Promise.all([data||json(`/api/jobs/${job.id}/media?limit=12${submitted?'&submitted=true':''}`),json(`/api/jobs/${job.id}/access`)]);
  if(!current()||request!==galleryRequest)return null;
  const dialog=createGallery(job,{data:snapshot,canEdit:!!(access.permissions||access).manageProduction,current,submitted});
  standaloneGallery=dialog;dialog.addEventListener('close',()=>{if(standaloneGallery===dialog)standaloneGallery=null;},{once:true});return dialog;
 }
 async function media(job,host,selectedHost,isCurrent,onCounts,stage=job.status){
  let disposed=false,request=0,selectedId='',data=null,canEdit=false,uploading=false,list=false;
  let pendingBatch=null,photoDialog=null,selectionDialog=null,publicationDialog=null;const favourites=new Set(),selected=new Set();
  let submitted=stage==='Awaiting Approval',thumbnailSize='medium',pageSize=24;
  let collection='',subject='',assetId='',after='',page=1,mediaSearch='';const previous=[];
  const focus=root.studioMediaFocus?.jobId===job.id?root.studioMediaFocus:root.studioMediaPage?.[job.id];
  if(focus){subject=focus.subjectId||'';assetId=focus.assetId||'';root.studioMediaFocus=null;}
  const current=()=>!disposed&&isCurrent()&&host.isConnected;
  const announce=message=>{if(!current())return;let output=host.querySelector('[data-media-result]');if(!output){output=document.createElement('p');output.className='jd-media-result';output.dataset.mediaResult='';output.setAttribute('role','status');host.append(output);}output.textContent=message;if(pendingBatch&&!uploading)retryButton();};
  const picture=(asset,large=false)=>photoPicture(job,asset,large);
  const collectionNames=()=>[...new Set([...(data.collections||[]),...(data.subjects||[]).map(person=>person.collection),...data.assets.map(asset=>asset.collection),'Unclassified'].filter(Boolean))];
  function select(asset){
   selectedId=asset.id;selected.clear();selected.add(asset.id);syncSelection();
  }
  function syncSelection(){
   host.querySelectorAll('[data-jd-asset]').forEach(tile=>{const active=selected.has(tile.dataset.jdAsset);tile.classList.toggle('selected',active);tile.setAttribute('aria-pressed',String(active));});
   const count=host.querySelector('[data-selection-count]');if(count)count.textContent=selected.size+' selected';
   for(const button of host.querySelectorAll('[data-assign-selected],[data-move-selected],[data-send-selected]'))button.disabled=!selected.size||uploading||Boolean(pendingBatch);
  }
  function openPreview(asset=null){
   photoDialog?.close();
   photoDialog=createGallery(job,{asset,data,canEdit,current,onSelect:select,onSaved:load,favourites,submitted});
  }
  function renderTiles(){
   const query=mediaSearch.trim().toLocaleLowerCase();
   const assets=data.assets.filter(asset=>!query||asset.fileName.toLocaleLowerCase().includes(query));
   const grid=host.querySelector('.jd-contact-sheet');grid.classList.toggle('list',list);grid.dataset.thumbnailSize=thumbnailSize;
   grid.innerHTML=assets.map(asset=>{
    const tile=`<button type="button" class="jd-photo ${selected.has(asset.id)?'selected':''}" data-jd-asset="${escape(asset.id)}" aria-pressed="${selected.has(asset.id)}"><span class="jd-photo-image">${picture(asset)}</span><strong>${escape(asset.fileName)}</strong><small>${escape(asset.collection||'Unclassified')}</small><span class="jd-photo-status">${escape(asset.status||'Needs sorting')}</span></button>`;
    if(!submitted||!isPreviewable(asset))return tile;
    const original=photoVersionUrl(job,asset)+'/content';
    return `<div class="jd-contact-sheet-item">${tile}<a class="jd-link jd-contact-sheet-download" href="${original}" download data-submitted-original hidden>Download original</a></div>`;
   }).join('')||'<p class="jd-empty">'+(query?'No photographs match this page search.':submitted?'No photographs available in the current submission.':'No media here. Drop photos or use Upload to add them.')+'</p>';
   bindImages(grid,{recover:submitted,onUnavailable:img=>{
    const download=img.closest('.jd-contact-sheet-item')?.querySelector('[data-submitted-original]');
    if(download)download.hidden=false;
   }});
   grid.querySelectorAll('[data-jd-asset]').forEach(tile=>{const asset=data.assets.find(a=>a.id===tile.dataset.jdAsset);tile.onclick=()=>{selectedId=asset.id;if(selected.has(asset.id))selected.delete(asset.id);else selected.add(asset.id);syncSelection();};tile.ondblclick=()=>openPreview(asset);tile.onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();openPreview(asset);}};});
   syncSelection();
  }
  async function change(changes){
   if(uploading||pendingBatch){host.querySelector('[data-collection]').value=collection;host.querySelector('[data-job-subject]').value=subject;announce('Finish or retry the current upload before changing its destination.');return;}
   if('collection' in changes){collection=changes.collection;if(collection&&data.subjects.find(s=>s.id===subject)?.collection!==collection)subject='';}
   if('subject' in changes)subject=changes.subject;
   after='';page=1;previous.length=0;assetId='';selectedId='';selected.clear();await load();
  }
  function draw(){
   const collections=collectionNames();
   const retained=[...selected].filter(id=>data.assets.some(asset=>asset.id===id));selected.clear();retained.forEach(id=>selected.add(id));
   host.innerHTML=`<header class="jd-gallery-toolbar"><h2>${submitted?'Submitted photographs':'All Media'}</h2><div class="jd-gallery-actions" role="group" aria-label="Media actions"><button type="button" class="jd-tool-button" data-open-gallery aria-haspopup="dialog">Gallery</button><button type="button" class="jd-tool-button" data-client-gallery aria-haspopup="dialog">Client Gallery</button></div><div class="jd-gallery-filters" role="group" aria-label="Media filters"><input type="search" data-media-search aria-label="Search this page by filename" placeholder="Search this page" value="${escape(mediaSearch)}"><select data-collection aria-label="Filter media by collection"><option value="">All collections</option>${collections.map(name=>`<option ${name===collection?'selected':''}>${escape(name)}</option>`).join('')}</select><select data-subject-picker data-job-subject aria-label="Filter media by subject"><option value="">All subjects</option>${StudioSubjectPicker.options(data.subjects,subject)}<option value="__details">Subject details…</option></select></div><div class="jd-gallery-actions" role="group" aria-label="Job actions"><span class="jd-drop-hint">⇧ Drop photos or folders to upload</span><div class="jd-view-controls"><button type="button" data-grid aria-label="Grid view" aria-pressed="${!list}">▦</button><button type="button" data-list aria-label="List view" aria-pressed="${list}">☰</button></div><select data-thumbnail-size aria-label="Thumbnail size" title="Thumbnail size" ${list?'disabled':''}>${['small','medium','large'].map(size=>`<option value="${size}" ${size===thumbnailSize?'selected':''}>${size[0].toUpperCase()+size.slice(1)}</option>`).join('')}</select>${canEdit?'<button type="button" class="jd-upload" data-add>＋ Upload</button><input type="file" data-files multiple hidden>':''}</div></header><div class="jd-gallery-workspace"><div class="jd-gallery-main"><div class="jd-media-selection" aria-label="Selected photographs"><span data-selection-count aria-live="polite">${selected.size} selected</span>${canEdit?'<button type="button" class="jd-link" data-assign-selected>Assign subject</button><button type="button" class="jd-link" data-move-selected>Move</button><button type="button" class="jd-link" data-send-selected>Send to Client</button><button type="button" class="jd-link" data-photo-links-manage>Download links</button>':''}<button type="button" class="jd-link" data-clear-selected>Clear</button></div><div class="jd-contact-sheet" tabindex="0" aria-label="Job photos and upload target"></div><footer class="jd-gallery-footer"><span>Showing ${data.assets.length?(page-1)*pageSize+1:0}–${(page-1)*pageSize+data.assets.length} of ${data.totalAssets??data.assets.length}</span><div><button type="button" data-previous ${previous.length?'':'disabled'} aria-label="Previous media page">‹</button><span>Page ${page}</span><button type="button" data-next ${data.hasMore?'':'disabled'} aria-label="Next media page">›</button><label>Per page <select data-page-size aria-label="Photographs per page">${[24,48,96].map(size=>`<option value="${size}" ${size===pageSize?'selected':''}>${size}</option>`).join('')}</select></label></div></footer></div></div><p class="jd-media-result" role="status" data-media-result></p>`;
   renderTiles();
   host.querySelector('[data-media-search]').oninput=event=>{mediaSearch=event.target.value;renderTiles();};
   if(typeof host.studioOpenTasks==='function'){
    const tasks=document.createElement('button');
    tasks.type='button';tasks.className='jd-tool-button';tasks.dataset.jobTasks='';tasks.textContent='Tasks';
    tasks.onclick=event=>host.studioOpenTasks(event);
    host.querySelector('.jd-gallery-actions[aria-label="Job actions"]').append(tasks);
   }
   host.querySelector('[data-open-gallery]').onclick=()=>openPreview();
   host.querySelector('[data-client-gallery]').onclick=()=>{publicationDialog?.close();publicationDialog=openClientGallery(job,current);};
   host.querySelector('[data-collection]').value=collection;
   host.querySelector('[data-collection]').onchange=e=>change({collection:e.target.value});
   const subjectControl=host.querySelector('[data-job-subject]');
   subjectControl.onchange=async()=>{if(subjectControl.value==='__details'){subjectControl.value=subject;await host.studioOpenSubjects?.();return;}await change({subject:subjectControl.value});};
   host.querySelector('[data-clear-selected]').onclick=()=>{selected.clear();selectedId='';syncSelection();};
   const assign=host.querySelector('[data-assign-selected]');if(assign)assign.onclick=()=>editSelection(false);
   const links=host.querySelector('[data-photo-links-manage]');if(links)links.onclick=()=>managePhotoLinks(job);
   const send=host.querySelector('[data-send-selected]');if(send)send.onclick=()=>sendClientPhotos(job,data.assets.filter(asset=>selected.has(asset.id)),announce);
   const move=host.querySelector('[data-move-selected]');if(move)move.onclick=()=>editSelection(true);
   const sessionButton=document.createElement('button');sessionButton.type='button';sessionButton.className='jd-tool-button';sessionButton.dataset.jobSessionPlan='';sessionButton.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18m4 5h4m-4 3h7"/></svg><span>Session Plan</span>';sessionButton.onclick=()=>root.studioNavigate('session-plan',{jobId:job.id});host.querySelector('.jd-gallery-actions[aria-label="Job actions"]')?.append(sessionButton);
   for(const [selector,value] of [['[data-grid]',false],['[data-list]',true]])host.querySelector(selector).onclick=()=>{list=value;renderTiles();host.querySelector('[data-thumbnail-size]').disabled=list;host.querySelector('[data-grid]').setAttribute('aria-pressed',String(!list));host.querySelector('[data-list]').setAttribute('aria-pressed',String(list));};
   host.querySelector('[data-previous]').onclick=async()=>{if(uploading||pendingBatch){announce('Finish or retry the current upload before changing pages.');return;}selected.clear();selectedId='';after=previous.pop()||'';page--;await load();};
   const thumbnailControl=host.querySelector('[data-thumbnail-size]');
   thumbnailControl.onchange=()=>{
    thumbnailSize=thumbnailControl.value;
    host.querySelector('.jd-contact-sheet').dataset.thumbnailSize=thumbnailSize;
   };
   const pageSizeControl=host.querySelector('[data-page-size]');
   pageSizeControl.onchange=async()=>{
    if(uploading||pendingBatch){pageSizeControl.value=String(pageSize);announce('Finish or retry the current upload before changing pages.');return;}
    pageSize=Number(pageSizeControl.value);after='';page=1;previous.length=0;
    await load();host.querySelector('[data-page-size]')?.focus();
   };
   host.querySelector('[data-next]').onclick=async()=>{if(uploading||pendingBatch){announce('Finish or retry the current upload before changing pages.');return;}selected.clear();selectedId='';previous.push(after);after=data.assets.map(a=>a.id).sort().at(-1)||'';page++;await load();};
   if(canEdit){
    const files=host.querySelector('[data-files]');host.querySelector('[data-add]').onclick=()=>files.click();files.onchange=()=>upload(Array.from(files.files));
    host.ondragover=e=>{if(e.dataTransfer?.types?.includes('Files')){e.preventDefault();host.classList.add('jd-drag-over');}};
    host.ondragleave=e=>{if(!host.contains(e.relatedTarget))host.classList.remove('jd-drag-over');};
    host.ondrop=async e=>{e.preventDefault();host.classList.remove('jd-drag-over');try{await upload(await studioDroppedPhotos(e.dataTransfer));}catch(error){announce(error.message);}};
   }
   syncSelection();
  }
  function editSelection(move){
   if(!current()||!canEdit||!selected.size||uploading||pendingBatch)return;
   const assets=data.assets.filter(asset=>selected.has(asset.id)),jobId=job.id;
   const choices=collectionNames();
   selectionDialog?.close();
   const dialog=studioDialog(move?'Move selected photographs':'Assign subjects',`<form class="jd-file-form"><p>${assets.length} selected photograph${assets.length===1?'':'s'}. ${move?'Subject assignments are retained.':'Replaces the subjects assigned to these photographs.'}</p><label>${move?'Collection':'Subjects'}<select name="target" ${move?'':'multiple size="8"'} required>${move?choices.map(name=>`<option value="${escape(name)}">${escape(name)}</option>`).join(''):StudioSubjectPicker.options(data.subjects||[],[])}</select></label><button type="submit" class="jd-save">Save changes</button><p role="alert"></p></form>`);
   selectionDialog=dialog;dialog.addEventListener('close',()=>{if(selectionDialog===dialog)selectionDialog=null;},{once:true});
   const form=dialog.querySelector('form'),saved=new Set();
   form.onsubmit=async event=>{
    event.preventDefault();if(!current()||!canEdit)return;
    const button=form.querySelector('[type=submit]');button.disabled=true;
    const values=Array.from(form.elements.target.selectedOptions,option=>option.value);
    if(!values.length){form.querySelector('[role=alert]').textContent='Choose a destination.';button.disabled=false;return;}
    try{
     for(const asset of assets){
      if(!current())return;
      if(saved.has(asset.id))continue;
      const changes={status:asset.status,collection:move?values[0]:asset.collection||'Unclassified',subjects:move?asset.subjects:values,assignedTo:asset.assignedTo||null,captureAtUtc:asset.captureAtUtc||null,tags:asset.tags||[]};
      await put(`/api/jobs/${jobId}/media/assets/${asset.id}`,changes);saved.add(asset.id);Object.assign(asset,changes);
     }
     dialog.close();if(current())await load();
    }catch(error){if(dialog.isConnected){form.querySelector('[role=alert]').textContent=`${saved.size} of ${assets.length} saved. ${error.message} Retry to finish the remaining photographs.`;form.elements.target.disabled=saved.size>0;}}
    finally{if(button.isConnected)button.disabled=false;}
   };
  }

  function restrict(){
   canEdit=false;data=null;selected.clear();photoDialog?.close();selectionDialog?.close();publicationDialog?.close();host.ondrop=null;host.ondragover=null;
   const detail=host.closest('#detailPane');if(detail){delete detail.dataset.mediaCount;delete detail.dataset.subjectCount;detail.dataset.productionEnabled='false';}
   root.StudioAccess.render(host,{kind:'section',title:'job media',description:'Your role does not allow you to view photographs or attachments for this job. You can continue working with the job information available to you.'});
  }
  async function load(){
   const version=++request;
   host.setAttribute('aria-busy','true');
   try{
    const q=new URLSearchParams({limit:String(pageSize)});if(submitted)q.set('submitted','true');for(const [name,value] of Object.entries({collection,subjectId:subject,assetId,after}))if(value)q.set(name,value);
    const access=await json(`/api/jobs/${job.id}/access`);
    if(!current()||version!==request)return;
    if((access.permissions||access).viewAttachments===false){restrict();return;}
    const snapshot=await json(`/api/jobs/${job.id}/media?${q}`);
    if(!current()||version!==request)return;
    data=snapshot;canEdit=!!(access.permissions||access).manageProduction;draw();
    const counts=Object.values(data.collectionCounts||{});onCounts(counts.length?counts.reduce((a,b)=>a+Number(b),0):data.totalAssets??data.assets.length,data.totalSubjects??data.subjects.length,access.permissions||access);
   }catch(error){if(current()&&version===request){if(error?.status===403){restrict();return;}host.innerHTML='<p role="alert"></p><button type="button" class="jd-save">Retry</button>';host.querySelector('p').textContent=error.message;host.querySelector('button').onclick=load;}}
   finally{if(current()&&version===request)host.removeAttribute('aria-busy');}
  }
  async function upload(files,target=collection||data?.gallery?.default_collection||'Unclassified'){
   if(!canEdit||uploading||!files.length)return;uploading=true;syncSelection();
   try{
    if(pendingBatch)throw Error('Retry the pending batch before adding more files.');
    const view=await json(`/api/jobs/${job.id}/shoot-sessions`),sessions=view||[];
    let sessionId=sessions[0]?.id||null;
    if(sessions.length>1){
     sessionId=await new Promise(resolve=>{const d=studioDialog('Choose upload session',`<form><label>Session<select name="session">${sessions.map(s=>`<option value="${escape(s.id)}">${escape(s.title)}</option>`).join('')}</select></label><button type="submit" class="primary">Upload</button></form>`);d.addEventListener('close',()=>resolve(null),{once:true});d.querySelector('form').onsubmit=e=>{e.preventDefault();resolve(e.currentTarget.elements.session.value);d.close();};});
     if(!sessionId)return;
    }
    pendingBatch={declaration:{batchId:crypto.randomUUID(),sessionId,subjectId:subject||null,collection:target,files:files.map(file=>({uploadId:crypto.randomUUID(),fileName:file.name,sizeBytes:file.size}))},files};
    await sendBatch();
   }catch(error){announce(error.message);if(pendingBatch)retryButton();}finally{uploading=false;syncSelection();}
  }
  function retryButton(){
   const output=host.querySelector('[data-media-result]');if(!output||output.querySelector('button'))return;
   const b=document.createElement('button');b.type='button';b.className='jd-save';b.textContent='Retry original batch';output.append(b);
   b.onclick=async()=>{if(uploading)return;uploading=true;b.disabled=true;try{await sendBatch();}catch(e){announce(e.message);retryButton();}finally{uploading=false;syncSelection();}};
  }
  async function sendBatch(){
   const batch=pendingBatch;
   await json(`/api/jobs/${job.id}/media/upload-batches`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(batch.declaration)});
   let completed=0;const failed=[];
   for(let i=0;i<batch.files.length;i++){
    const file=batch.files[i];announce(`Uploading ${i+1}/${batch.files.length}: ${file.name}`);
    try{const form=new FormData();form.append('file',file);form.append('uploadId',batch.declaration.files[i].uploadId);await json(`/api/jobs/${job.id}/media/uploads`,{method:'POST',body:form});completed++;}catch(e){failed.push(file.name+': '+e.message);}
   }
   if(!failed.length)pendingBatch=null;
   if(current()){await load();announce(`${completed}/${batch.files.length} stored.`+(failed.length?' Failed: '+failed.join('; '):''));if(failed.length)retryButton();}
  }
  async function importRoster(){
   if(!canEdit)return;
   await root.studioNavigate('session-plan',{jobId:job.id});
  }

  function setStage(stage){
   const showSubmitted=stage==='Awaiting Approval';
   if(showSubmitted===submitted)return;
   submitted=showSubmitted;
   photoDialog?.close();
   collection='';subject='';assetId='';after='';page=1;previous.length=0;selectedId='';selected.clear();
   return load();
  }
  const controller={setStage,reload:()=>{const focus=root.studioMediaFocus?.jobId===job.id?root.studioMediaFocus:root.studioMediaPage?.[job.id];if(focus?.subjectId!==undefined){subject=focus.subjectId||'';root.studioMediaFocus=null;after='';page=1;previous.length=0;}return load();},upload:()=>host.querySelector('[data-add]')?.click(),importRoster,dispose:()=>{disposed=true;request++;photoDialog?.close();selectionDialog?.close();publicationDialog?.close();host.ondrop=null;host.ondragover=null;}};
  host.studioJobMedia?.dispose();host.studioJobMedia=controller;
  await load();return controller;
 }
 root.StudioJobDetails={media,openGallery,openClientGallery,mountFinishedWork,workflowAction,stageAge};
})(window);


