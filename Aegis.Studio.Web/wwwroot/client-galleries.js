window.StudioClientGalleries = (() => {
    const endpoint = client => '/api/frontdesk/clients/'+encodeURIComponent(client)+'/galleries';
    const post = (url,body) => json(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const act = (client,id,action,requestId=crypto.randomUUID(),reason) =>
        post(endpoint(client)+'/'+encodeURIComponent(id)+'/actions',{action,requestId,reason});

    async function openTab(getUrl) {
        const tab=window.open('about:blank','_blank');
        if(!tab)throw Error('Your browser blocked the gallery tab. Allow pop-ups for Studio and open the gallery again.');
        tab.opener=null;
        try{const {url}=await getUrl();tab.location.replace(url);}
        catch(error){tab.close();throw error;}
    }

    const dates=new Intl.DateTimeFormat('en-GB',{
        day:'numeric',month:'short',year:'numeric',timeZone:'America/Jamaica'
    });
    const date=value=>value&&Number.isFinite(Date.parse(value))?dates.format(new Date(value.length===10?value+'T12:00:00-05:00':value)):'—';

    function markup(client,{compact=false,heading=false,showTitle=true}={}) {
        if(!client)return '';
        return `<section class="client-gallery-list ${compact?'fd-context-section fd-client-galleries':''}" ${compact?'data-fd-client-galleries="'+esc(client)+'"':''}>
            ${heading?`<div class="fd-context-title">${showTitle?'<h3>Client Galleries</h3>':''}<a href="#client-galleries" data-fd-view-galleries hidden>View All Client Galleries</a></div>`:''}
            <div data-gallery-items data-fd-gallery-list>Loading galleries…</div>
            <div data-gallery-feed-status role="status" hidden></div>
            <button class="action" type="button" data-retry hidden>Refresh Galleries</button>
            <form class="studio-compact-form" data-gallery-operation hidden></form>
            <div role="status" data-gallery-feedback data-fd-gallery-status></div>
        </section>`;
    }

    function actions(gallery,compact) {
        return [
            ['prepare','Prepare Gallery',gallery.canPrepare],
            ['preview','Preview Gallery',gallery.canPreview],
            ['publish','Publish Gallery',gallery.canPublish],
            ['open',compact?'Open Gallery':'View Live Gallery',gallery.canOpen],
            ['copy',compact?'Copy Client Link':'Copy Customer Link',gallery.canCopy],
            ['email',compact?'Send Gallery Link by Email':'Send Gallery Link',gallery.canSend],
            ['whatsapp','Send via WhatsApp',compact&&gallery.canWhatsApp],
            ['instructions','Resend Access Instructions',compact&&gallery.canSend],
            ['manage','Manage Gallery',gallery.canManage],
            ['withdraw','Withdraw Gallery',gallery.canWithdraw]
        ].filter(([, ,enabled])=>enabled);
    }

    function renderRow(g,compact,jobId) {
        const statusClass=compact?' status-pill':'';
        const thumbnail=g.thumbnailUrl?.startsWith('/api/jobs/')
            ? `<img alt="" loading="lazy" decoding="async" src="${esc(g.thumbnailUrl)}">` : '';
        return `<article class="client-gallery-row">
          <div class="client-gallery-thumb" aria-hidden="true">${thumbnail}</div>
          <div class="client-gallery-info">
            <div class="fd-context-title"><strong>${esc(g.title)}</strong><span class="client-gallery-state${statusClass}" data-gallery-state="${g.isLive?'live':g.canPublish?'ready':'pending'}">${esc(g.status)}</span></div>
            <p class="fd-context-reference">Job · ${esc(g.jobTitle)} · ${g.photoCount} ${g.photoCount===1?'photograph':'photographs'}</p>
            <dl class="client-gallery-dates">
             <div><dt>Session date</dt><dd>${date(g.sessionDate)}</dd></div>
             <div><dt>Published</dt><dd>${date(g.publishedAtUtc)}</dd></div>
             ${g.expiresAt?`<div><dt>Expires</dt><dd>${date(g.expiresAt)}</dd></div>`:''}
            </dl>
            ${g.blockedReason?`<p class="muted">${esc(g.blockedReason)}</p>`:''}
            <div class="client-gallery-actions fd-gallery-actions">
              ${actions(g,compact).map(([action,label])=>`<button type="button" class="action${action==='prepare'?' primary':''}" data-gallery-action="${action}" data-gallery-id="${esc(g.id)}">${label}</button>`).join('')}
              ${!jobId&&g.jobId?`<button type="button" class="action" data-job="${esc(g.jobId)}">Open Associated Job</button>`:''}
            </div>
          </div></article>`;
    }

    function mount(host,client,{compact=false,summary=false,jobId,excludeId,hideEmpty=false,onViewAll,onChange}={}) {
        const items=host.querySelector('[data-gallery-items]'), feedback=host.querySelector('[data-gallery-feedback]');
        const feedStatus=host.querySelector('[data-gallery-feed-status]'), form=host.querySelector('[data-gallery-operation]');
        const dialog=host.closest('dialog'), more=host.querySelector('[data-fd-view-galleries]');
        const retry=host.querySelector('[data-retry]');
        retry.onclick=()=>void refresh();
        const active=()=>host.isConnected&&(!dialog||dialog.open);
        let rows=[],snapshot='',timer,busy=false,pending=false,revision=0;
        dialog?.addEventListener('close',()=>clearTimeout(timer),{once:true});
        if(more)more.onclick=event=>{event.preventDefault();onViewAll?.();};
        async function refresh(){
            clearTimeout(timer);
            if(!active()||busy||!form.hidden)return;
            let repeat=true;
            const request=++revision;
            try{
                const response=await json(endpoint(client)+(jobId?'?jobId='+encodeURIComponent(jobId):''));
                if(!active()||busy||!form.hidden||request!==revision)return;
                rows=(response.items||[]).filter(item=>item.id!==excludeId&&(!jobId||item.jobId===jobId));
                if(more)more.hidden=rows.length<2;
                host.hidden=hideEmpty&&rows.length===0&&response.statusAvailable!==false;
                const staged=rows.find(g=>g.canPublish)||rows.find(g=>g.canPrepare), live=rows.find(g=>g.isLive);
                const visible=summary?[staged||live||rows[0],staged&&live].filter(Boolean):rows;
                const next=JSON.stringify(visible);
                if(next!==snapshot){
                    snapshot=next;
                    items.innerHTML=visible.map(row=>renderRow(row,compact,jobId)).join('')||'<p class="client-gallery-empty muted">No accessible galleries for this client.</p>';
                    for(const img of items.querySelectorAll('img'))img.onerror=()=>img.remove();
                }
                feedStatus.hidden=response.statusAvailable!==false;
                feedStatus.textContent=feedStatus.hidden?'':response.statusMessage||'The reference site could not confirm current gallery status.';
                retry.hidden=feedStatus.hidden;
            }catch(error){
                if(!active()||request!==revision)return;
                repeat=![401,403,404].includes(error.status);
                if(!repeat||!snapshot){
                    items.innerHTML='';
                    rows=[];
                    snapshot='';
                }
                feedStatus.hidden=false;
                retry.hidden=!repeat;
                studioReportError(feedStatus,error);
            }finally{
                if(repeat&&active()&&!busy&&form.hidden&&request===revision){
                    timer=setTimeout(refresh,pending||rows.some(row=>row.status==='Preparing')?5000:15000);
                    pending=false;
                }
            }
        }

        function confirm(label,fields,submit){
            form.innerHTML=`${fields}<div class="dialog-actions"><button type="button" data-gallery-cancel>Cancel</button><button type="submit" class="primary">${esc(label)}</button></div>`;
            form.hidden=false;
            form.querySelector('[data-gallery-cancel]').onclick=()=>{form.hidden=true;void refresh();};
            form.querySelector('textarea,input,select,button').focus();
            form.onsubmit=async event=>{
                event.preventDefault();
                if(busy)return;
                const save=form.querySelector('button[type=submit]');
                save.disabled=busy=true;
                try{
                    studioReportError(feedback,null);
                    await submit();
                    form.hidden=true;
                }catch(error){studioReportError(feedback,error);}
                finally{save.disabled=busy=false;if(form.hidden)void refresh();}
            };
        }

        items.onclick=async event=>{
            const job=event.target.closest('[data-job]');
            if(job){
                try{await window.openWorkspaceJob(job.dataset.job);}catch(error){studioReportError(feedback,error);}
                return;
            }
            const button=event.target.closest('[data-gallery-action]');
            if(!button||busy)return;
            const gallery=rows.find(item=>item.id===button.dataset.galleryId);
            if(!gallery)return;
            const action=button.dataset.galleryAction, requestId=crypto.randomUUID();
            const run=(reason)=>act(client,gallery.id,action,requestId,reason);
            const changed=message=>{feedback.textContent=message;onChange?.();window.StudioNextActions?.changed?.();};
            button.disabled=busy=true;
            revision++;
            try{
                studioReportError(feedback,null);
                if(['open','preview'].includes(action))await openTab(run);
                else if(action==='whatsapp'){
                    confirm('Send Gallery Link',`<p>Send the private sign-in link for <strong>${esc(gallery.title)}</strong> to the client on WhatsApp?</p>`,async()=>{
                        await run();changed('WhatsApp message queued. Check Unified Inbox for delivery status.');
                    });
                }
                else if(action==='copy'){
                    const link=run();
                    try{
                        if(navigator.clipboard?.write&&typeof ClipboardItem==='function'){
                            await navigator.clipboard.write([new ClipboardItem({'text/plain':link.then(({url})=>new Blob([url],{type:'text/plain'}))})]);
                        }else{
                            const {url}=await link;
                            await navigator.clipboard.writeText(url);
                        }
                        feedback.textContent='Customer link copied.';
                    }catch{
                        const {url}=await link;
                        feedback.textContent='Customer link: '+url;
                    }
                }else if(action==='email'||action==='instructions'){
                    confirm('Send Gallery Link',`<p>Send a private sign-in link for <strong>${esc(gallery.title)}</strong> to the client’s saved email address?</p>`,async()=>{
                        await run();changed('Email queued. Check Job Messages for delivery status.');
                    });
                }else if(action==='withdraw'){
                    confirm('Withdraw Gallery','<p>Customers will lose access to this link. Studio retains the photographs and publication history.</p><label>Reason<textarea name="reason" required maxlength="1000"></textarea></label>',async()=>{
                        await run(form.elements.reason.value);changed('Gallery withdrawn.');
                    });
                }else if(action==='manage'){
                    const editor=await settingsEditor(client,gallery.id);
                    if(!active())return;
                    confirm('Save Gallery Settings',editor.fields,async()=>{
                        await editor.save(form);changed('Gallery settings saved.');
                    });
                    editor.bind(form);
                }else{
                    await run();
                    pending=action==='prepare';
                    changed(pending?'Gallery preparation started.':'Gallery published.');
                }
            }catch(error){studioReportError(feedback,error);}
            finally{button.disabled=busy=false;if(form.hidden)void refresh();}
        };
        return refresh();
    }

    async function settingsEditor(client,id){
        const url=endpoint(client)+'/'+encodeURIComponent(id)+'/presentation';
        const {settings,items}=await post(url,{});
        const names=new Map(items.map(item=>[item.versionId,item.fileName]));
        const option=(value,label,selected=false)=>`<option value="${esc(value)}"${selected?' selected':''}>${esc(label)}</option>`;
        const ordering=(key,label,values,text)=>values.length<2?'':`<fieldset>
            <legend>${label}</legend><select name="${key}" size="4" aria-label="${label}">${values.map(value=>option(value,text(value))).join('')}</select>
            <button type="button" data-reorder="-1">Move up</button> <button type="button" data-reorder="1">Move down</button></fieldset>`;
        const expiry=settings.expiresAt?new Date(Date.parse(settings.expiresAt)-new Date(settings.expiresAt).getTimezoneOffset()*60000).toISOString().slice(0,16):'';
        const fields=`<label>Gallery display title<input name="title" maxlength="160" required value="${esc(settings.title)}"></label>
            <label>Cover photograph<select name="coverVersionId">${option('','Automatic',!settings.coverVersionId)}
            ${items.map(item=>option(item.versionId,item.fileName,item.versionId===settings.coverVersionId)).join('')}</select></label>
            <label>Cover position<select name="coverPosition">${['center','top','bottom'].map(place=>option(place,place[0].toUpperCase()+place.slice(1),place===settings.coverPosition)).join('')}</select></label>
            ${ordering('photoOrder','Photograph order',settings.photoOrder,id=>names.get(id))}
            ${ordering('collectionOrder','Collection order',settings.collectionOrder,value=>value)}
            <label><input type="checkbox" name="downloadsAllowed" ${settings.downloadsAllowed?'checked':''}> Allow eligible customer downloads</label>
            <label>Gallery expires at (local time)<input type="datetime-local" name="expiresAt" value="${expiry}"></label>
            <small>Gallery access requires the client’s linked account. Studio’s access policy applies.</small>`;
        const bind=form=>{
            for(const control of form.querySelectorAll('[data-reorder]'))control.onclick=()=>{
                const list=control.closest('fieldset').querySelector('select'),item=list.selectedOptions[0],up=control.dataset.reorder==='-1';
                const neighbor=up?item?.previousElementSibling:item?.nextElementSibling;
                if(neighbor)list.insertBefore(up?item:neighbor,up?neighbor:item);
                if(item)item.selected=true;
            };
        };
        const save=form=>{
            const data=new FormData(form);
            const order=name=>form.elements[name]?Array.from(form.elements[name].options,item=>item.value):settings[name];
            const changedExpiry=data.get('expiresAt');
            return post(url,{settings:{title:data.get('title'),coverVersionId:data.get('coverVersionId')||null,
                coverPosition:data.get('coverPosition'),photoOrder:order('photoOrder'),collectionOrder:order('collectionOrder'),
                downloadsAllowed:data.has('downloadsAllowed'),expiresAt:changedExpiry&&changedExpiry!==expiry?new Date(changedExpiry).toISOString():null}});
        };
        return {fields,bind,save};
    }

    return {markup,mount,act,openTab,settingsEditor};
})();
