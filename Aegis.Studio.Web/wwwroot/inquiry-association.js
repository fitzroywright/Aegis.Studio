(function(root){
    'use strict';
    const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const api=(url,method,body)=>root.json(url,method?{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:undefined);
    function dialog(title,content){
        return studioDialog(title,`<form class="studio-compact-form inquiry-association-form">${content}<p role="alert" data-error></p></form>`,{size:'form'});
    }
    const error=(node,cause)=>node.querySelector('[data-error]').textContent=cause.message||'Unable to save. Please try again.';
    function submit(node,action,settled){
        const form=node.querySelector('form'),button=form.querySelector('[type=submit]');
        form.insertAdjacentHTML('beforeend',studioDialogActions(button.textContent));
        button.remove();
        form.querySelector('[data-studio-dialog-cancel]').onclick=()=>node.close();
        form.onsubmit=async event=>{event.preventDefault();const button=event.submitter||node.querySelector('[type=submit]');button.disabled=true;try{await action(event.target);node.close();}catch(cause){error(node,cause);}finally{button.disabled=false;settled?.();}};}
    const pending=new WeakMap();
    async function mount(host,id,conversation,reload){
        const whatsapp=conversation.channel==='WhatsApp';
        const revision={},initialHeader=host.querySelector('.detail-header,.message-conversation-header');pending.set(host,revision);
        let value;try{value=await api(`/api/conversations/${id}/association`);}catch{return;}
        if(!host.isConnected||pending.get(host)!==revision||(initialHeader&&!host.contains(initialHeader)))return;
        host.querySelector('[data-inquiry-association]')?.remove();
        const panel=document.createElement('section');panel.dataset.inquiryAssociation='';panel.className='inquiry-association';
        panel.innerHTML=`<div><strong>Client: ${esc(value.clientName||'Unassigned')}</strong><small>${esc(value.reference)}</small></div>${value.canEdit?`<div class="inquiry-association-actions"><button type="button" class="action" data-client${value.clientId?'':' data-assign-client'}>${value.clientId?'Change client':'Assign client'}</button>${value.clientId?'<button type="button" class="action" data-remove>Remove client association</button>':''}${!conversation.jobId&&value.canCreateJob?'<button type="button" class="action" data-create>Create job</button>':''}<button type="button" class="action" data-job>Job association</button>${whatsapp?'':'<button type="button" class="action" data-contact>Add alternate contact</button><button type="button" class="action" data-move>Move received email</button>'}</div>`:''}<details><summary>Association history</summary><div class="inquiry-association-history">${value.history.map(h=>`<p>${esc(h.action)} · ${esc(h.actor)} · ${esc(new Date(h.at).toLocaleString())}<br><small>${esc(h.previous)} → ${esc(h.next)}</small></p>`).join('')||'<p>No association changes.</p>'}</div></details>`;
        const header=host.querySelector('.detail-header,.message-conversation-header');if(header)header.after(panel);else host.prepend(panel);
        const refresh=async()=>{if(reload)await reload();else await mount(host,id,conversation);};
        if(!value.canEdit)return panel;
        panel.querySelector('[data-client]').onclick=()=>chooseClient(id,value,conversation,refresh);
        panel.querySelector('[data-remove]')?.addEventListener('click',async()=>{try{await api(`/api/conversations/${id}/association/client`,'PUT',{clientId:null});await refresh();}catch(cause){root.alert(cause.message);}});
        panel.querySelector('[data-create]')?.addEventListener('click',()=>createJob(id,conversation,refresh));
        panel.querySelector('[data-job]').onclick=()=>chooseJob(id,conversation,refresh);
        panel.querySelector('[data-contact]')?.addEventListener('click',()=>{const node=dialog('Add alternate contact','<p>This deliberately recognizes the address for future routing. It does not grant access to Studio.</p><label>Email<input name="address" type="email" required></label><button class="primary" type="submit">Add contact</button>');submit(node,async form=>{await api(`/api/conversations/${id}/association/contacts`,'POST',{address:form.elements.address.value});await refresh();});});
        panel.querySelector('[data-move]')?.addEventListener('click',()=>moveMessage(id,conversation,refresh));
        return panel;
    }
    async function chooseClient(id,value,conversation,refresh){
        const initials=name=>String(name||'').trim().split(/\s+/).filter(Boolean).slice(0,2).map(part=>part[0].toUpperCase()).join('')||'?';
        const contact=conversation.contactName||conversation.contactAddress||'Unknown contact';
        const node=dialog(value.clientId?'Change client':'Assign client',`<section class="inquiry-client-context" aria-label="Enquiry details">
            <span class="inquiry-client-avatar" aria-hidden="true">${esc(initials(contact))}</span>
            <div class="inquiry-client-context-details"><span class="inquiry-client-eyebrow">Enquiry contact</span><strong>${esc(contact)}</strong>
              ${conversation.contactAddress&&conversation.contactAddress!==contact?`<small>${esc(conversation.contactAddress)}</small>`:''}
              ${conversation.subject?`<span class="inquiry-client-subject">${esc(conversation.subject)}</span>`:''}</div>
            <div class="inquiry-client-current"><span class="inquiry-client-state" data-assigned="${Boolean(value.clientId)}">${value.clientId?'Assigned':'Unassigned'}</span><small>${esc(value.reference)}</small></div>
        </section>
        ${value.clientId?`<p class="inquiry-client-current-name">Current client: <strong>${esc(value.clientName||'Assigned client')}</strong></p>`:''}
        <label class="inquiry-client-search">Find an existing client<input name="query" type="search" placeholder="Search by name or email…" autocomplete="off" autofocus></label>
        <div class="inquiry-client-result-heading"><strong>Clients</strong><span role="status" data-result-count>Loading…</span></div>
        <div class="inquiry-client-results" role="group" aria-label="Choose an existing client" data-client-results aria-busy="true"></div>
        <p class="inquiry-client-match" data-match></p>
        ${!value.clientId?'<section class="inquiry-client-create" data-create-client-panel hidden><div><strong>New customer?</strong><small>Create a client using the enquiry contact details.</small></div><button type="button" class="action" data-new-client hidden>+ Create New Client</button></section>':''}
        <button class="primary" type="submit">${value.clientId?'Save client change':'Assign selected client'}</button>`);
        node.classList.add('inquiry-client-dialog');
        const form=node.querySelector('form'),results=node.querySelector('[data-client-results]'),count=node.querySelector('[data-result-count]');
        let revision=0,selectedId=value.clientId||'',loading=true,saving=false;
        const candidates=value.candidates||[];
        const candidateIds=new Set(candidates.map(c=>String(c.id)));
        const saveState=()=>{const save=form.querySelector('[type=submit]');if(save)save.disabled=saving||loading||!results.querySelector('input:checked');};
        results.addEventListener('change',()=>{selectedId=results.querySelector('input:checked')?.value||'';saveState();});
        const search=async()=>{
            const current=++revision,query=form.elements.query.value.trim();
            loading=true;results.setAttribute('aria-busy','true');results.replaceChildren();count.textContent='Searching…';node.querySelector('[data-error]').textContent='';saveState();
            try{
                const clients=await api(`/api/conversations/${id}/association/clients?query=${encodeURIComponent(query)}`);
                if(!node.isConnected||current!==revision)return;
                const matches=new Map();
                if(!query)for(const candidate of candidates)if(candidate.id&&candidate.name)matches.set(String(candidate.id),candidate);
                for(const client of clients)matches.set(String(client.id),client);
                const rows=[...matches.values()].sort((a,b)=>Number(candidateIds.has(String(b.id)))-Number(candidateIds.has(String(a.id))));
                results.innerHTML=rows.map(client=>`<label class="inquiry-client-choice"><input type="radio" name="client" value="${esc(client.id)}" ${String(client.id)===String(selectedId)?'checked':''}><span class="inquiry-client-avatar" aria-hidden="true">${esc(initials(client.name))}</span><span class="inquiry-client-choice-details"><strong>${esc(client.name)}</strong><small>${esc(client.email||'No email on file')}</small></span>${candidateIds.has(String(client.id))?'<span class="inquiry-client-sender-match">Sender match</span>':''}</label>`).join('')||'<p class="inquiry-client-empty">No clients found. Try another name or email.</p>';
                count.textContent=clients.length===50?`${rows.length} results · refine search`:`${rows.length} result${rows.length===1?'':'s'}`;
                if(!results.querySelector('input:checked'))selectedId='';
            }catch(cause){
                if(!node.isConnected||current!==revision)return;
                count.textContent='Search failed';results.innerHTML='<p class="inquiry-client-empty">Unable to load clients. Try your search again.</p>';error(node,cause);
            }finally{if(node.isConnected&&current===revision){loading=false;results.setAttribute('aria-busy','false');saveState();}}
        };
        node.querySelector('[data-match]').textContent=candidates.length>1?`${candidates.length} clients share this sender address. Staff selection is required.`:'The selected client’s stored email will not be changed.';
        form.elements.query.oninput=search;
        const associate=clientId=>api(`/api/conversations/${id}/association/client`,'PUT',{clientId});
        const create=node.querySelector('[data-new-client]');
        if(create&&root.StudioClients?.createForEnquiry){
            void (async()=>{try{
                const caps=await api('/api/crm/capabilities');
                if(!node.isConnected||!caps.permissions.includes('studio.crm.create')||!caps.permissions.includes('studio.crm.view'))return;
                create.hidden=false;node.querySelector('[data-create-client-panel]').hidden=false;
                create.onclick=async()=>{create.disabled=true;try{
                    const address=String(conversation.contactAddress||'').trim();
                    const email=/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)?address:'';
                    const phone=!email&&/^\+?[\d().\s-]{7,}$/.test(address)?address:'';
                    let associated=false;
                    await root.StudioClients.createForEnquiry({displayName:conversation.contactName||'',email,phone,primaryWorkspaceId:conversation.workspaceId},caps,async clientId=>{
                        if(!associated){await associate(clientId);associated=true;}
                        await refresh();node.close();
                    },candidates);
                }catch(cause){error(node,cause);}finally{create.disabled=false;}};
            }catch{/* Existing-client assignment remains available when CRM permissions cannot be loaded. */}})();
        }
        submit(node,async()=>{const clientId=results.querySelector('input:checked')?.value;if(saving||loading||!clientId)throw Error('Select a client before saving the association.');saving=true;form.elements.query.disabled=true;results.querySelectorAll('input').forEach(input=>input.disabled=true);if(create)create.disabled=true;try{await associate(clientId);await refresh();}finally{saving=false;form.elements.query.disabled=false;results.querySelectorAll('input').forEach(input=>input.disabled=false);if(create)create.disabled=false;}},saveState);
        saveState();await search();return node;
    }
    async function jobOptions(){const jobs=await api('/api/jobs');return (jobs.jobs||jobs).map(j=>`<option value="${esc(j.id)}">${esc(j.title)} · ${esc(j.clientName)}</option>`).join('');}
    async function createJob(id,conversation,refresh){
        const node=dialog('Create job from inquiry',`<p>The selected client and this conversation will carry into the job.</p><label>Job title<input name="title" value="${esc(conversation.subject)}" required></label><label>Event date<input name="date" type="date"></label><button class="primary" type="submit">Create job</button>`);
        submit(node,async form=>{await api(`/api/conversations/${id}/jobs`,'POST',{title:form.elements.title.value,eventDate:form.elements.date.value||null});await refresh();});
    }
    async function chooseJob(id,conversation,refresh){
        const node=dialog('Job association','<label>Job<select name="job"><option value="">No job</option></select></label><p>The original inquiry and messages are retained.</p><button class="primary" type="submit">Save association</button>');
        try{node.querySelector('select').insertAdjacentHTML('beforeend',await jobOptions());node.querySelector('select').value=conversation.jobId||'';}catch(cause){error(node,cause);}
        submit(node,async form=>{await api(`/api/conversations/${id}/association/job`,'PUT',{jobId:form.elements.job.value||null});await refresh();});
    }
    async function moveMessage(id,conversation,refresh){
        const received=conversation.messages.filter(m=>m.externalMessageId);
        const node=dialog('Move received email',`<label>Email<select name="message" required>${received.map(m=>`<option value="${esc(m.id)}">${esc(new Date(m.createdAt).toLocaleString())} · ${esc(m.body.slice(0,100))}</option>`).join('')}</select></label><label>Destination<select name="job"><option value="">New inquiry about separate work</option></select></label><p>The same message and its attachments move together. No copy is created.</p><button class="primary" type="submit">Move email</button>`);
        try{node.querySelector('[name=job]').insertAdjacentHTML('beforeend',await jobOptions());}catch(cause){error(node,cause);}
        submit(node,async form=>{await api(`/api/conversations/${id}/association/messages/${form.elements.message.value}/move`,'POST',{jobId:form.elements.job.value||null,newInquiry:!form.elements.job.value});await refresh();});
    }
    async function review(){
        const node=dialog('Email routing review','<div data-items>Loading…</div>');node.querySelector('form').onsubmit=e=>e.preventDefault();
        try{
            const items=await api('/api/email/routing-review');const list=node.querySelector('[data-items]');list.textContent='';
            if(!items.length)list.textContent='No email needs routing review.';
            for(const item of items){const row=document.createElement('article');row.className='message';row.innerHTML=`<h3>${esc(item.subject)}</h3><p><strong>${esc(item.failureReason)}</strong></p><p>${esc(item.fromName)} · ${esc(item.fromAddress)}</p><p>${esc(item.body)}</p><button class="action" type="button">Review association</button>`;row.querySelector('button').onclick=()=>confirmReview(item,()=>{node.close();return review();});list.append(row);}
        }catch(cause){error(node,cause);}
    }
    async function confirmReview(item,refresh){
        const node=dialog('Confirm email association','<label>Inquiry or job<select name="target"><option value="">Create a separate inquiry</option></select></label><label>Workspace for new inquiry<select name="workspace"></select></label><label><input type="checkbox" name="contact"> Deliberately add sender as an alternate contact</label><p>Reviewing this email does not send a reply or disclose private information.</p><button class="primary" type="submit">Confirm association</button>');
        try{
            const select=node.querySelector('[name=target]');
            for(const id of item.candidateConversations||[]){const inquiry=await api(`/api/conversations/${id}`);select.insertAdjacentHTML('beforeend',`<option value="inquiry:${esc(id)}">Inquiry: ${esc(inquiry.subject)}</option>`);}
            const jobs=await api('/api/jobs');for(const job of jobs.jobs||jobs)select.insertAdjacentHTML('beforeend',`<option value="job:${esc(job.id)}">Job: ${esc(job.title)} · ${esc(job.clientName)}</option>`);
            const workspaces=await api('/api/workspaces');node.querySelector('[name=workspace]').innerHTML='<option value="">Choose workspace…</option>'+(workspaces.workspaces||workspaces).map(w=>`<option value="${esc(w.id)}" ${w.id===item.routingWorkspaceId?'selected':''}>${esc(w.name)}</option>`).join('');
        }catch(cause){error(node,cause);}
        submit(node,async form=>{const [kind,id]=form.elements.target.value.split(':');await api(`/api/email/routing-review/${item.id}/confirm`,'POST',{conversationId:kind==='inquiry'?id:null,jobId:kind==='job'?id:null,workspaceId:form.elements.workspace.value||null,newInquiry:!kind,addContact:form.elements.contact.checked});await refresh();});
    }
    root.StudioInquiryAssociation={mount,review};
})(window);
