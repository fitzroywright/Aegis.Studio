function workspaceAdminPanel(id){let panel=document.getElementById(id);if(!panel){const dialog=studioDialog(id==='workspaceImportPanel'?'Import old email':'Managers, members & permissions','<section class="job-section"></section>');panel=dialog.querySelector('section');panel.id=id;}return panel;}
let workspaceAccessCache = [];
let studioRolesCache = [];

async function showWorkspaces(){return window.studioNavigate('workspace-management');}

async function createWorkspace() {
    const name = document.getElementById('workspaceName').value.trim();
    const managerUser=document.getElementById('workspaceManagerUser').value.trim();
    const managerDisplay=document.getElementById('workspaceManagerDisplay').value.trim()||managerUser;
    if (!name) return alert('Workspace name is required.');
    if (!managerUser) return alert('A Workspace Manager user name is required.');
    const workspace = await json('/api/admin/workspaces/', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ name, emailAddress:document.getElementById('workspaceEmail').value.trim()||null, routeKey:document.getElementById('workspaceRouteKey')?.value.trim()||null, isEnabled:true, sortOrder:0, defaultJobLead:document.getElementById('workspaceDefaultLead')?.value||managerUser }) });
    try{
        await json('/api/workspaces/'+workspace.id+'/managers/'+encodeURIComponent(managerUser),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({userName:managerUser,displayName:managerDisplay,isActive:true,permissions:null})});
    }catch(error){
        alert('Workspace was created, but its manager could not be assigned: '+error.message+' Assign the manager before using this workspace.');
    }
    await loadWorkspaces(); await showWorkspaces(); await manageWorkspaceMembers(workspace.id, workspace.name);
}

async function hydrateWorkspaceManagers(items){
    await Promise.all(items.map(async item=>{
        const target=[...genericView.querySelectorAll('[data-workspace-managers]')].find(node=>node.dataset.workspaceManagers===String(item.workspace.id));if(!target)return;
        const pencil=target.parentElement.querySelector('[data-workspace-pencil]');if(pencil)pencil.disabled=true;
        try{
            const managers=await json('/api/workspaces/'+encodeURIComponent(item.workspace.id)+'/managers');
            item.managers=managers;
            target.textContent=managers.length?managers.map(m=>m.displayName||m.userName).join(', '):'Manager required';target.classList.toggle('workspace-value-warning',!managers.length);
            target.dataset.empty=String(!managers.length);target.classList.toggle('risk',!managers.length);
            if(pencil)pencil.disabled=false;
        }catch{target.textContent='Manager status unavailable';}
    }));
}

// Each pencil edits the existing value node; saving changes only that field.
function bindWorkspaceCardEditing(card,item){
    if(!card)return;
    const workspace=item.workspace,id=encodeURIComponent(workspace.id),status=card.querySelector('[role=status]');
    let editing=null,saving=false,feedbackTimer=null;
    const showFeedback=(message,state='info')=>{
        clearTimeout(feedbackTimer);
        status.textContent=message;
        status.dataset.state=state;
        if(state==='success')feedbackTimer=setTimeout(()=>{if(status.isConnected&&status.dataset.state==='success'){status.textContent='';status.removeAttribute('data-state');}},3000);
    };
    const display=(key)=>key==='managers'?(item.managers||[]).map(m=>m.displayName||m.userName).join(', '):key==='isEnabled'?(workspace.isEnabled?'Yes':'No'):key==='icon'?(workspace.iconName||'folder'):key==='color'?(workspace.accentColor||'#b99750'):workspace[key]||'';
    const raw=(key)=>key==='managers'?(item.managers||[]).map(m=>m.userName).join(', '):display(key);
    const paint=(key,node)=>{
        const value=display(key),missing=!value||key==='managers'&&!(item.managers||[]).length;
        node.replaceChildren();node.dataset.empty=String(missing);
        node.classList.remove('workspace-value-danger','workspace-value-warning','workspace-value-caution','workspace-value-success');
        if(key==='isEnabled'){
            const toggle=document.createElement('button');toggle.type='button';toggle.className='workspace-enabled-toggle';toggle.setAttribute('role','switch');toggle.setAttribute('aria-checked',String(!!workspace.isEnabled));toggle.setAttribute('aria-label','Enable '+workspace.name+' workspace');toggle.disabled=!card.querySelector('[data-workspace-pencil="name"]');
            const thumb=document.createElement('span');thumb.className='workspace-enabled-toggle-thumb';thumb.setAttribute('aria-hidden','true');toggle.append(thumb);node.append(toggle);
            toggle.onclick=async()=>{
                if(saving||editing)return;
                saving=true;toggle.disabled=true;showFeedback('Saving…');
                try{
                    const latest=await json('/api/workspaces/'+id);
                    const payload={name:latest.name,emailAddress:latest.emailAddress,routeKey:latest.routeKey,isEnabled:!workspace.isEnabled,sortOrder:latest.sortOrder,defaultJobLead:latest.defaultJobLead};
                    const saved=await json('/api/workspaces/'+id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
                    Object.assign(workspace,payload,saved||{});paint('isEnabled',node);showFeedback('Saved','success');
                    void loadWorkspaces().then(()=>renderWorkspaceMenu()).catch(()=>{});
                }catch(cause){showFeedback(cause.message||'Could not update workspace.','error');toggle.disabled=false;}
                finally{saving=false;}
            };
            return;
        }
        if(key==='color'){
            const swatch=document.createElement('span');swatch.className='workspace-accent-swatch';swatch.style.backgroundColor=/^#[0-9a-f]{6}$/i.test(value)?value:'#b99750';swatch.title=value;swatch.setAttribute('aria-label','Accent color '+value);swatch.setAttribute('role','img');node.append(swatch);return;
        }
        if(key==='icon'){
            const icons={folder:'📁',camera:'📷',portrait:'🖼️',wedding:'💐',id:'🪪'};
            const symbol=document.createElement('span');symbol.className='workspace-icon-symbol';symbol.textContent=icons[value]||'📁';symbol.title=value;symbol.setAttribute('role','img');symbol.setAttribute('aria-label',value+' icon');node.append(symbol);return;
        }
        if(key==='managers'&&missing){node.textContent='Manager required';node.classList.add('workspace-value-warning');}
        else if(key==='emailAddress'){node.textContent=value||'Routing email required';node.classList.add(value?'workspace-value-success':'workspace-value-danger');}
        else if(key==='defaultJobLead'){node.textContent=value||'Job lead not set';if(!value)node.classList.add('workspace-value-caution');}
        else if(key==='isEnabled'){node.textContent=value;node.classList.add(workspace.isEnabled?'workspace-value-success':'workspace-value-danger');}
        else node.textContent=value||'Not set';
    };
    function finish(){
        if(!editing)return;const {key,node,button,cancel}=editing;editing.control?.remove();paint(key,node);node.removeAttribute('contenteditable');node.removeAttribute('role');node.removeAttribute('aria-label');node.removeAttribute('aria-invalid');node.onkeydown=node.onpaste=null;
        button.textContent='✎';button.setAttribute('aria-label','Edit '+button.dataset.label);button.title='Edit '+button.dataset.label;cancel.remove();editing=null;button.focus();
    }
    async function save(){
        if(!editing||saving)return;const {key,node}=editing,value=editing.control?editing.control.value:node.textContent.trim();
        if(value===raw(key)){finish();status.textContent='';return;}
        const error=message=>{status.textContent=message;node.setAttribute('aria-invalid','true');node.focus();};
        if(key==='name'&&(!value||value.length>200))return error('Enter a workspace name of 1 to 200 characters.');
        if(key==='emailAddress'&&value&&!/^[^\s@]+@[^\s@]+$/.test(value))return error('Enter a valid routing email address.');
        if(key==='isEnabled'&&!/^(yes|no)$/i.test(value))return error('Use Yes or No for Enabled.');
        if(key==='icon'&&!['folder','camera','portrait','wedding','id'].includes(value))return error('Use folder, camera, portrait, wedding or id.');
        if(key==='color'&&!/^#[0-9a-f]{6}$/i.test(value))return error('Use a six-digit hex color, such as #b99750.');
        if(key==='managers'&&!value)return error('At least one Workspace Manager is required.');
        saving=true;node.setAttribute('contenteditable','false');card.querySelectorAll('[data-workspace-pencil],[data-workspace-cancel]').forEach(button=>button.disabled=true);showFeedback('Saving…');
        try{
            if(key==='icon'||key==='color'){
                const appearance=await json('/api/workspaces/'+id+'/appearance');
                const payload={icon:appearance.icon,color:appearance.color,[key]:value};
                await json('/api/workspaces/'+id+'/appearance',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
                workspace.iconName=payload.icon;workspace.accentColor=payload.color;if(key==='color')card.style.setProperty('--workspace-card-accent',payload.color);
            }else if(key==='managers'){
                const employees=await json('/api/studio-employees?assignable=true'),previous=await json('/api/workspaces/'+id+'/managers');
                const users=[...new Set(value.split(',').map(name=>name.trim()).filter(Boolean).map(name=>name.toLowerCase()))];
                if(!users.length)throw Error('At least one Workspace Manager is required.');
                const people=users.map(user=>employees.find(person=>person.userName.toLowerCase()===user)||previous.find(person=>person.userName.toLowerCase()===user));
                if(people.some(person=>!person))throw Error('Enter existing staff user names separated by commas.');
                // Add replacements before reducing prior manager permissions; retain their membership.
                for(const person of people)if(!previous.some(prior=>prior.userName.toLowerCase()===person.userName.toLowerCase()))await json('/api/workspaces/'+id+'/managers/'+encodeURIComponent(person.userName),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({userName:person.userName,displayName:person.displayName||person.userName,isActive:true,permissions:null})});
                for(const person of previous)if(!users.includes(person.userName.toLowerCase()))await json('/api/workspaces/'+id+'/members/'+encodeURIComponent(person.userName),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({userName:person.userName,displayName:person.displayName,isActive:true,permissions:{...person.permissions,manageMembers:false}})});
                item.managers=people;
            }else{
                const latest=await json('/api/workspaces/'+id);
                if(key==='defaultJobLead'&&value&&value!==latest.defaultJobLead){const employees=await json('/api/studio-employees?assignable=true');if(!employees.some(person=>person.userName.toLowerCase()===value.toLowerCase()))throw Error('Enter an assignable staff user name for Default Job Lead.');}
                const payload={name:latest.name,emailAddress:latest.emailAddress,routeKey:latest.routeKey,isEnabled:latest.isEnabled,sortOrder:latest.sortOrder,defaultJobLead:latest.defaultJobLead,[key]:key==='isEnabled'?value.toLowerCase()==='yes':value||null};
                const saved=await json('/api/workspaces/'+id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});Object.assign(workspace,payload,saved||{});
            }
            if(card.isConnected){finish();showFeedback('Saved','success');}
            // Refresh shared navigation without replacing any card or another active edit.
            void loadWorkspaces().then(()=>renderWorkspaceMenu()).catch(()=>{});
        }catch(cause){if(card.isConnected){if(!editing?.control)node.setAttribute('contenteditable','true');error(cause.message||'Could not save. Your edit is retained.');}}
        finally{saving=false;card.querySelectorAll('[data-workspace-pencil],[data-workspace-cancel]').forEach(button=>button.disabled=button.dataset.workspacePencil==='managers'&&!item.managers);}
    }
    card.querySelectorAll('[data-workspace-value]').forEach(node=>paint(node.dataset.workspaceValue,node));
    card.querySelectorAll('[data-workspace-pencil]').forEach(button=>{
        button.dataset.label=button.title.replace(/^Edit /,'');
        button.onclick=()=>{
            if(saving)return;if(editing?.button===button){void save();return;}if(editing){status.textContent='Save or cancel the current edit first.';editing.node.focus();return;}
            const key=button.dataset.workspacePencil,node=card.querySelector('[data-workspace-value="'+key+'"]');
            const cancel=document.createElement('button');cancel.type='button';cancel.className='workspace-field-pencil';cancel.dataset.workspaceCancel='';cancel.textContent='×';cancel.title='Cancel edit';cancel.setAttribute('aria-label','Cancel '+button.dataset.label+' edit');cancel.onclick=()=>{if(!saving){finish();status.textContent='';}};button.after(cancel);
            editing={key,node,button,cancel};
            if(key==='color'||key==='icon'){
                const control=document.createElement(key==='color'?'input':'select');
                control.className='workspace-appearance-picker';
                control.setAttribute('aria-label',button.dataset.label);
                if(key==='color'){
                    control.type='color';control.value=/^#[0-9a-f]{6}$/i.test(raw(key))?raw(key):'#b99750';
                }else{
                    const icons=[['folder','▣ Folder'],['camera','📷 Camera'],['portrait','▤ Portrait'],['wedding','♡ Wedding'],['id','▦ ID']];
                    for(const [value,label] of icons){const option=document.createElement('option');option.value=value;option.textContent=label;control.append(option);}
                    control.value=raw(key);
                }
                editing.control=control;node.textContent='';node.append(control);
                button.textContent='✓';button.title='Save '+button.dataset.label;button.setAttribute('aria-label',button.title);
                status.textContent='Choose an option, then select ✓ to save.';
                control.onkeydown=event=>{if(event.key==='Escape'){event.preventDefault();finish();status.textContent='';}else if(event.key==='Enter'){event.preventDefault();void save();}};
                control.focus();return;
            }
            node.textContent=raw(key);node.setAttribute('contenteditable','true');node.setAttribute('role','textbox');node.setAttribute('aria-label',button.dataset.label);button.textContent='✓';button.title='Save '+button.dataset.label;button.setAttribute('aria-label',button.title);status.textContent=key==='managers'?'Enter staff user names, separated by commas. Enter to save; Escape to cancel.':key==='defaultJobLead'?'Enter a staff user name. Enter to save; Escape to cancel.':'Enter to save; Escape to cancel.';
            node.onkeydown=event=>{if(saving){event.preventDefault();return;}if(event.key==='Enter'){event.preventDefault();void save();}if(event.key==='Escape'){event.preventDefault();finish();status.textContent='';}};
            node.onpaste=event=>{event.preventDefault();const text=event.clipboardData?.getData('text/plain')||'';const selection=window.getSelection();if(selection.rangeCount&&node.contains(selection.anchorNode)&&node.contains(selection.focusNode)){const range=selection.getRangeAt(0);range.deleteContents();const inserted=document.createTextNode(text.replace(/[\r\n]+/g,' '));range.insertNode(inserted);range.setStartAfter(inserted);range.collapse(true);selection.removeAllRanges();selection.addRange(range);}};
            node.focus();const selection=window.getSelection(),range=document.createRange();range.selectNodeContents(node);selection.removeAllRanges();selection.addRange(range);
        };
    });
}

async function editWorkspace(id){
    let card=[...genericView.querySelectorAll('[data-workspace-card]')].find(node=>node.dataset.workspaceCard===String(id));
    if(!card){await showWorkspaces();card=[...genericView.querySelectorAll('[data-workspace-card]')].find(node=>node.dataset.workspaceCard===String(id));}
    card?.querySelector('[data-workspace-pencil="name"]')?.click();
}

const permissionLabels = [
    ['accessWorkspace','Access workspace'],['view','View work'],['replyRequester','Reply to requester'],['viewAttachments','View attachments'],['addAttachments','Add attachments'],['createJob','Create jobs'],['editJob','Edit jobs'],['manageSchedule','Manage schedule'],['manageProduction','Manage production'],['notifyMembers','Notify members'],['editWorkspace','Edit workspace'],['manageMembers','Manage members'],['sendAsSelf','Reply as Myself'],['adminWorkspace','Workspace administrator']
];

function permissionsForPreset(preset) {
    const none = Object.fromEntries(permissionLabels.map(([key]) => [key,false]));
    if (preset === 'view') return {...none,accessWorkspace:true,view:true,viewAttachments:true};
    if (preset === 'reply') return {...none,accessWorkspace:true,view:true,replyRequester:true,viewAttachments:true,addAttachments:true,createJob:true};
    if (preset === 'editor') return {...none,accessWorkspace:true,view:true,replyRequester:true,viewAttachments:true,addAttachments:true,createJob:true,editJob:true,manageSchedule:true,manageProduction:true,notifyMembers:true,sendAsSelf:true};
    if (preset === 'manager') return {...none,accessWorkspace:true,view:true,replyRequester:true,viewAttachments:true,addAttachments:true,createJob:true,editJob:true,manageSchedule:true,manageProduction:true,notifyMembers:true,editWorkspace:true,manageMembers:true,sendAsSelf:true};
    return Object.fromEntries(permissionLabels.map(([key]) => [key,true]));
}

async function manageWorkspaceMembers(workspaceId, workspaceName) {
    const panel = workspaceAdminPanel('workspaceMemberPanel');
    const members = await json(`/api/workspaces/${workspaceId}/members`);
    const roleOptions = studioRolesCache.filter(x => x.scope === 'Workspace' && x.isActive).map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
    panel.classList.remove('hidden');
    panel.innerHTML = `<h2>${esc(workspaceName)} — Members & permissions</h2><p class="muted">Assign a reusable role or a one-off permission preset.</p><div>${members.length ? members.map(member => renderMember(workspaceId, member)).join('') : '<p class="muted">No members yet.</p>'}</div><h3>Add or update member</h3><div class="pos-entry"><label>User name<input id="memberUserName" placeholder="domain user name"></label><label>Display name<input id="memberDisplayName"></label><label>Preset<select id="memberPreset"><option value="view">View only</option><option value="reply">Request handler</option><option value="editor">Workspace editor</option><option value="manager">Workspace Manager</option><option value="admin">Workspace admin</option></select></label><button class="primary" onclick="saveWorkspaceMember('${workspaceId}','${esc(workspaceName)}')">Save member</button></div>${roleOptions ? `<h3>Assign reusable role</h3><div class="pos-entry"><label>User name<input id="roleMemberUser"></label><label>Role<select id="workspaceRoleSelect">${roleOptions}</select></label><button class="primary" onclick="assignWorkspaceRole('${workspaceId}','${esc(workspaceName)}')">Assign role</button></div>` : ''}`;

}

function renderMember(workspaceId, member) {
    const permissions = permissionLabels.filter(([key]) => member.permissions[key]).map(([,label]) => label).join(', ');
    return `<div class="job-row"><div><b>${esc(studioFirstName(member))}</b><div class="meta">${member.isActive ? 'Active' : 'Inactive'}</div><div class="meta">${esc(permissions || 'No permissions')}</div></div><div><button class="action" onclick="notifyWorkspaceMember('${workspaceId}','${esc(member.userName)}','${esc(studioFirstName(member))}')">Notify</button><button class="action" onclick="editWorkspaceMember('${workspaceId}','${esc(member.userName)}','${esc(studioFirstName(member))}')">Permissions</button><button class="action" onclick="removeWorkspaceMember('${workspaceId}','${esc(member.userName)}')">Remove</button></div></div>`;
}

async function saveWorkspaceMember(workspaceId, workspaceName) {
    const userName = document.getElementById('memberUserName').value.trim(); if (!userName) return alert('User name is required.');
    const displayName = document.getElementById('memberDisplayName').value.trim() || userName;
    await putWorkspaceMember(workspaceId,userName,displayName,permissionsForPreset(document.getElementById('memberPreset').value));
    await manageWorkspaceMembers(workspaceId,workspaceName);
}

async function assignWorkspaceRole(workspaceId, workspaceName) {
    const userName = document.getElementById('roleMemberUser').value.trim(); if (!userName) return alert('User name is required.');
    const roleId = document.getElementById('workspaceRoleSelect').value;
    await json(`/api/security/workspaces/${workspaceId}/members/${encodeURIComponent(userName)}/role/${roleId}`, {method:'PUT'});
    await manageWorkspaceMembers(workspaceId,workspaceName);
}

async function editWorkspaceMember(workspaceId, userName, displayName) {
    const members=await json('/api/workspaces/'+encodeURIComponent(workspaceId)+'/members');
    const member=members.find(person=>person.userName.toLowerCase()===userName.toLowerCase());if(!member)return;
    const escape=StudioPage.escape;
    const dialog=studioDialog('Permissions — '+displayName,`<form class="subject-form"><fieldset><legend>Workspace permissions</legend>${permissionLabels.map(([key,label])=>`<label><input type="checkbox" name="${key}" ${member.permissions[key]?'checked':''}>${escape(label)}</label>`).join('')}</fieldset><p role="alert"></p><div class="dialog-actions"><button type="button" class="action" data-cancel>Cancel</button><button type="submit" class="primary">Save permissions</button></div></form>`);
    const form=dialog.querySelector('form');let saving=false;form.querySelector('[data-cancel]').onclick=()=>dialog.close();
    form.onsubmit=async event=>{
        event.preventDefault();if(saving)return;saving=true;form.querySelectorAll('button').forEach(button=>button.disabled=true);
        const permissions=Object.fromEntries(permissionLabels.map(([key])=>[key,form.elements.namedItem(key).checked]));
        try{await putWorkspaceMember(workspaceId,member.userName,member.displayName,permissions);dialog.close();const item=workspaceAccessCache.find(item=>String(item.workspace.id)===String(workspaceId));await manageWorkspaceMembers(workspaceId,item?.workspace.name||'Workspace');}
        catch(error){if(form.isConnected)form.querySelector('[role=alert]').textContent=error.message||'Could not save permissions.';}
        finally{saving=false;form.querySelectorAll('button').forEach(button=>button.disabled=false);}
    };
}

async function putWorkspaceMember(workspaceId,userName,displayName,permissions) {
    await json(`/api/workspaces/${workspaceId}/members/${encodeURIComponent(userName)}`, { method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ userName,displayName,isActive:true,permissions }) });
}

async function removeWorkspaceMember(workspaceId,userName) {
    if (!confirm(`Remove ${userName} from this workspace?`)) return;
    const response = await fetch(`/api/workspaces/${workspaceId}/members/${encodeURIComponent(userName)}`, {method:'DELETE'}); if (!response.ok) throw new Error(await response.text());
    const item = workspaceAccessCache.find(x => x.workspace.id === workspaceId); await manageWorkspaceMembers(workspaceId,item?.workspace?.name || 'Workspace');
}

async function notifyWorkspaceMember(workspaceId,userName,displayName) {
    const subject = prompt(`Notification subject for ${displayName}`, 'Workspace notification'); if (!subject) return;
    const body = prompt('Message'); if (!body) return;
    await json(`/api/workspaces/${workspaceId}/notifications`, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({userName,subject,body}) });
    alert(`Notification queued for ${displayName}. Their messaging preferences determine which enabled channels receive it.`);
}

function showMailboxImport(workspaceId, workspaceName) {
    const panel = workspaceAdminPanel('workspaceImportPanel');
    panel.innerHTML = `<h2>${esc(workspaceName)} — Import historical mailbox</h2><p class="muted">Imports messages and attachments directly into this workspace. Gmail, Yahoo and Hotmail/Outlook normally require an app password or provider token rather than the user's normal password.</p><div class="pos-entry"><label>Provider<select id="importProvider"><option>Gmail</option><option>Hotmail</option><option>Yahoo</option></select></label><label>Mailbox address<input id="importUser" type="email"></label><label>App password / token<input id="importSecret" type="password"></label><label>Folder<input id="importFolder" value="INBOX"></label><label>From date<input id="importFrom" type="date"></label><label>Maximum messages<input id="importMax" type="number" value="5000" min="1" max="50000"></label><button class="primary" onclick="runMailboxImport('${workspaceId}')">Import mailbox</button></div><div id="importResult" class="meta"></div>`;

}

async function runMailboxImport(workspaceId) {
    const result = document.getElementById('importResult'); result.textContent = 'Importing… this can take a while for a large mailbox.';
    try {
        const fromValue = document.getElementById('importFrom').value;
        const data = await json(`/api/workspaces/${workspaceId}/email-import`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider:document.getElementById('importProvider').value,userName:document.getElementById('importUser').value.trim(),secret:document.getElementById('importSecret').value,folder:document.getElementById('importFolder').value.trim()||null,fromUtc:fromValue ? new Date(fromValue).toISOString() : null,toUtc:null,maximumMessages:Number(document.getElementById('importMax').value)||5000})});
        result.textContent = `Imported ${data.importedMessages} messages and ${data.importedAttachments} attachments. ${data.duplicateMessages} duplicates skipped; ${data.failedMessages} failed.`;
    } catch (error) { result.textContent = error.message || error; }
}

let staffDirectoryState = null;

function renderStaffDirectoryTable(query='') {
    return `<table class="staff-editable-grid staff-directory-table"><caption class="sr-only">Staff directory. Select a person to edit.</caption><thead><tr><th><label class="staff-column-search"><span>Staff member</span><input type="search" data-staff-search aria-label="Search staff by name or email" placeholder="Search staff by name or email…" value="${esc(query)}" oninput="filterStudioStaff(this.value)"></label></th><th>Job Roles</th><th>Access Permissions</th><th>Status</th><th><span class="sr-only">Edit</span></th></tr></thead><tbody><tr><td colspan="5" role="status">Loading staff…</td></tr></tbody></table>`;
}

function renderEmployeeDirectorySection() {
    staffDirectoryState = null;
    return `<section class="staff-administration">
      <section id="staffPanel" class="staff-master-detail">
        <div class="staff-master">
          <div id="studioEmployeeList" class="staff-grid-scroll">${renderStaffDirectoryTable()}</div>
          <footer class="staff-grid-footer"><span data-staff-count class="muted"></span><span data-staff-approvals class="staff-approval-note" role="status"></span></footer>
        </div>
        <section class="staff-detail" aria-label="Staff editor" aria-live="polite"><p>Select a staff member to edit their details and roles.</p></section>
      </section>
    </section>`;
}

const staffAccessPermissionChoices=[
    ['studio.access','Use Studio'],['studio.jobs.view_all','View all jobs'],['studio.clients.reply','Reply to clients'],
    ['studio.jobs.notify_members','Notify job members'],['studio.billing.manage','Manage billing'],
    ['studio.tax.manage', 'Manage tax configuration'],['studio.discounts.manage', 'Manage discount rules'],['studio.promotions.manage', 'Manage promotions'],['studio.discounts.apply', 'Apply discounts'],['studio.discounts.approve', 'Approve discounts'],['studio.pricing.override', 'Override pricing'],['studio.quotations.create', 'Create quotations'],['studio.quotations.edit', 'Edit quotations'],['studio.quotations.revise', 'Revise quotations'],['studio.quotations.send', 'Send quotations'],['studio.quotations.accept', 'Record quotation acceptance'],['studio.quotations.cancel', 'Cancel quotations'],['studio.quotations.convert', 'Convert quotations'],['studio.reports.tax', 'View tax reports'],['studio.reports.discounts', 'View discount reports'],['studio.reports.quotations', 'View quotation reports'],['studio.reports.financial', 'View financial reports'],['studio.reports.export', 'Export financial reports'],
    ['studio.attachments.view','View client attachments'],
    ['studio.attachments.add','Add client attachments'],['studio.media.delete','Delete and restore media'],['studio.security.manage','Manage security'],...['view','create','edit','merge','archive','communications.view','communications.send','tasks.manage','financials.view','export','automations.manage'].map(key=>['studio.crm.'+key,{'view':'View clients','create':'Create clients','edit':'Edit clients','merge':'Merge clients','archive':'Archive clients','communications.view':'View client communications','communications.send':'Send client communications','tasks.manage':'Manage CRM tasks','financials.view':'View client financials','export':'Export client data','automations.manage':'Manage CRM automations'}[key]]),['*','Full administrative access']
];

function renderStaffAccessPermissionChoices(selected=[]){
    const values=new Set(selected);
    return `<div class="permission-grid">${staffAccessPermissionChoices.map(([key,label])=>`<label><input type="checkbox" data-access-permission value="${esc(key)}" ${values.has(key)?'checked':''}><span>${esc(label)}</span></label>`).join('')}</div>`;
}

function renderStaffAccessPermissionManager(roles){
    const forms=roles.map(role=>`<form class="staff-access-role-form" data-access-role="${esc(role.id)}" hidden><div class="staff-entry"><label>Name<input name="name" maxlength="100" required value="${esc(role.name)}"></label><label>Description<input name="description" maxlength="500" value="${esc(role.description||'')}"></label></div>${renderStaffAccessPermissionChoices(role.permissions)}<label class="staff-checkbox"><input name="isActive" type="checkbox" ${role.isActive!==false?'checked':''}><span>Available for assignment</span></label><div class="dialog-actions"><span data-row-status role="status"></span><button type="submit" class="primary">Save role</button></div></form>`).join('');
    return `<section class="staff-access-compact"><div class="staff-access-selector"><button type="button" data-select-access-role="new">+ New role</button>${roles.map(role=>`<button type="button" data-select-access-role="${esc(role.id)}">${esc(role.name)}</button>`).join('')}</div><div class="staff-access-editor"><form class="staff-access-role-form" data-create-access-role hidden><div class="staff-entry"><label>Name<input name="name" maxlength="100" required></label><label>Description<input name="description" maxlength="500"></label></div>${renderStaffAccessPermissionChoices(['studio.access'])}<label class="staff-checkbox"><input name="isActive" type="checkbox" checked><span>Available for assignment</span></label><div class="dialog-actions"><span data-row-status role="status"></span><button type="submit" class="primary">Create role</button></div></form>${forms}</div></section>`;
}

async function openStaffAccessPermissions(){
    if(staffDirectoryState?.saving||staffDirectoryState?.loading)return;
    if(staffDirectoryState?.dirty){genericView.querySelector('[data-editor-status]').textContent='Save or cancel your changes before managing access permissions.';return;}
    const dialog=studioDialog('Manage Access Permissions','<p role="status">Loading access roles…</p>'),host=dialog.querySelector('.studio-dialog-body');let changed=false;dialog.classList.add('staff-role-management-dialog');
    const payload=form=>({name:form.elements.name.value.trim(),description:form.elements.description.value.trim()||null,permissions:[...form.querySelectorAll('[data-access-permission]:checked')].map(input=>input.value),isActive:form.elements.isActive.checked});
    const load=async()=>{
        try{
            const roles=await json('/api/security/global-roles/');if(!dialog.isConnected)return;
            host.innerHTML=renderStaffAccessPermissionManager(roles);
            const selectRole=id=>{host.querySelectorAll('.staff-access-role-form').forEach(form=>form.hidden=(id==='new'?form.dataset.createAccessRole===undefined:form.dataset.accessRole!==id));host.querySelectorAll('[data-select-access-role]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.selectAccessRole===id)));};
            host.querySelectorAll('[data-select-access-role]').forEach(button=>button.onclick=()=>selectRole(button.dataset.selectAccessRole));
            selectRole(roles[0]?.id||'new');
            host.querySelectorAll('.staff-access-role-form').forEach(form=>form.onsubmit=async event=>{
                event.preventDefault();if(!form.reportValidity()||form.dataset.saving)return;
                const status=form.querySelector('[data-row-status]'),button=form.querySelector('[type=submit]'),id=form.dataset.accessRole;
                form.dataset.saving='true';button.disabled=true;status.textContent=id?'Saving…':'Creating…';
                try{await json(id?'/api/security/global-roles/'+encodeURIComponent(id):'/api/security/global-roles/',{method:id?'PUT':'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload(form))});changed=true;await load();}
                catch(error){status.textContent=error.message||(id?'Could not save this access role.':'Could not create the access role.');button.disabled=false;delete form.dataset.saving;}
            });
        }catch(error){host.innerHTML='<p role="alert"></p><button type="button" data-retry>Retry</button>';host.querySelector('[role=alert]').textContent=error.message||'Access roles could not be loaded.';host.querySelector('[data-retry]').onclick=load;}
    };
    dialog.addEventListener('close',()=>{if(changed)refreshStudioEmployees();},{once:true});await load();return dialog;
}

function mountStaffTokenEditor(holder,options,values,onchange,disabled=false){
    holder.tokenValues=new Set(values);
    holder.innerHTML=`<div class="staff-token-input"><div data-tokens></div><input type="text" aria-label="${holder.dataset.tokenKind==='job'?'Add Job Role':'Add access role'}" placeholder="${holder.dataset.tokenKind==='job'?'Add role…':'Add access role…'}" autocomplete="off" aria-expanded="false"></div><div class="staff-token-menu" hidden></div>`;
    const input=holder.querySelector('input'),menu=holder.querySelector('.staff-token-menu');
    const draw=()=>{
        holder.querySelector('[data-tokens]').innerHTML=[...holder.tokenValues].map(value=>{const option=options.find(option=>option.id===value);return `<button type="button" class="staff-role-badge" data-remove-token="${esc(value)}" aria-label="Remove ${esc(option?.label||value)}" ${disabled||(holder.dataset.tokenKind==='access'&&option?.disabled)?'disabled':''}>${esc(option?.label||value)}${option?.disabled?' (inactive)':''} <span aria-hidden="true">×</span></button>`;}).join('');
        input.disabled=disabled;
        menu.innerHTML=options.filter(option=>!option.disabled&&!holder.tokenValues.has(option.id)&&option.label.toLowerCase().includes(input.value.toLowerCase())).map(option=>`<button type="button" data-add-token="${esc(option.id)}">${esc(option.label)}</button>`).join('')||'<p>No matching roles.</p>';
    };
    const show=()=>{if(disabled)return;draw();menu.hidden=false;input.setAttribute('aria-expanded','true');};
    const hide=()=>{menu.hidden=true;input.setAttribute('aria-expanded','false');};
    input.onfocus=show;input.oninput=show;
    input.onkeydown=event=>{
        if(event.key==='Escape'){hide();event.preventDefault();}
        if(event.key==='Enter'){event.preventDefault();if(menu.hidden)show();else menu.querySelector('[data-add-token]')?.click();}
        if(event.key==='ArrowDown'){event.preventDefault();show();menu.querySelector('button')?.focus();}
        if(event.key==='Backspace'&&!input.value&&holder.tokenValues.size){const last=[...holder.tokenValues].pop();if(holder.dataset.tokenKind==='access'&&options.find(option=>option.id===last)?.disabled)return;holder.tokenValues.delete(last);onchange();draw();}
    };
    holder.onfocusout=event=>{if(!holder.contains(event.relatedTarget))hide();};
    holder.onclick=event=>{
        const remove=event.target.closest('[data-remove-token]'),add=event.target.closest('[data-add-token]');
        if(disabled||staffDirectoryState?.saving)return;
        if(remove){holder.tokenValues.delete(remove.dataset.removeToken);onchange();draw();input.focus();}
        if(add){holder.tokenValues.add(add.dataset.addToken);input.value='';onchange();draw();input.focus();hide();}
    };
    holder.refreshTokens=draw;draw();
}

async function renderJobRoleAdministration(current=()=>true,holder=genericView.querySelector('[data-job-role-admin]')) {
    if(!holder||!current())return;
    holder.innerHTML='<p role="status">Loading Job Roles…</p>';
    try{
        const roles=await json('/api/admin/job-roles');if(!holder.isConnected||!current())return;
        const row=(role,i)=>`<tr data-role-row="${i}"><td><input name="displayName" aria-label="Role name" required maxlength="200" value="${esc(role.displayName||'')}"></td><td><input name="code" aria-label="Role code" required maxlength="80" value="${esc(role.code||'')}" ${role.code?'readonly':''}></td><td><input name="canBePrimary" aria-label="Can be primary" type="checkbox" ${role.canBePrimary?'checked':''}></td><td><input name="isActive" aria-label="Active" type="checkbox" ${role.isActive!==false?'checked':''}></td><td><button type="button" data-save-role>Save</button><small data-job-role-status role="status"></small></td></tr>`;
        holder.innerHTML=`<div class="staff-grid-scroll"><table class="staff-editable-grid staff-compact-role-grid"><thead><tr><th>Name</th><th>Code</th><th>Primary</th><th>Active</th><th></th></tr></thead><tbody>${roles.map(row).join('')}</tbody></table></div><div class="staff-compact-footer"><button type="button" data-add-job-role>+ New role</button></div>`;
        const tbody=holder.querySelector('tbody');
        holder.querySelector('[data-add-job-role]').onclick=()=>{if(tbody.querySelector('[data-role-row="new"]'))return;tbody.insertAdjacentHTML('beforeend',row({displayName:'',code:'',canBePrimary:false,isActive:true},'new'));wire(tbody.lastElementChild);tbody.querySelector('[data-role-row="new"] input[name="displayName"]').focus();};
        function wire(tr){
            tr.querySelector('[data-save-role]').onclick=async()=>{
                if(tr.dataset.saving)return;
                const get=name=>tr.querySelector('[name="'+name+'"]');
                const payload={displayName:get('displayName').value.trim(),code:get('code').value.trim().toUpperCase(),canBePrimary:get('canBePrimary').checked,isActive:get('isActive').checked};
                const status=tr.querySelector('[data-job-role-status]');
                if(!payload.displayName||!payload.code){status.textContent='Name and code required';return;}
                if(tr.dataset.roleRow==='new'&&roles.some(r=>r.code.toUpperCase()===payload.code)){status.textContent='Code already exists';return;}
                tr.dataset.saving='true';tr.querySelector('[data-save-role]').disabled=true;status.textContent='Saving…';
                try{await json('/api/admin/job-roles',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});await renderJobRoleAdministration(current,holder);}
                catch(error){status.textContent=error.message||'Save failed';tr.querySelector('[data-save-role]').disabled=false;delete tr.dataset.saving;}
            };
        }
        tbody.querySelectorAll('[data-role-row]').forEach(wire);
    }catch(error){if(!holder.isConnected||!current())return;holder.innerHTML='<p role="alert"></p><button type="button">Retry</button>';holder.querySelector('p').textContent=error.message||'Could not load roles';holder.querySelector('button').onclick=()=>renderJobRoleAdministration(current,holder);}
}

async function refreshStudioEmployees(current=()=>true) {
    const holder = document.getElementById('studioEmployeeList');
    if (!holder || !current() || staffDirectoryState?.dirty || staffDirectoryState?.saving) return;
    if(staffDirectoryState)staffDirectoryState.loading=true;
    if(!holder.querySelector('.staff-directory-table'))holder.innerHTML=renderStaffDirectoryTable(staffDirectoryState?.query||'');
    holder.querySelector('tbody').innerHTML='<tr><td colspan="5" role="status">Loading staff…</td></tr>';
    genericView.querySelector('.staff-detail').textContent='Loading staff details…';
    const generation = (holder.staffGeneration || 0) + 1; holder.staffGeneration = generation;
    try {
        const [employees, accounts, roles, authentication, jobRoles, workers] = await Promise.all([
            json('/api/admin/studio-employees/'),
            json('/api/admin/security/accounts/'), json('/api/security/global-roles/'), json('/api/auth/options'), json('/api/admin/job-roles'), json('/api/admin/workers')
        ]);
        const memberships = await Promise.all(roles.map(role => json(`/api/security/global-roles/${encodeURIComponent(role.id)}/members`)));
        if (!current() || !holder.isConnected || holder.staffGeneration !== generation) return;
        for (const account of accounts) {
            let employee = employees.find(e => String(e.userName).toLowerCase() === String(account.loginName).toLowerCase());
            if (!employee) {
                employee = {userName:account.loginName, displayName:account.displayName, emailAddress:null, isActive:false, isAssignable:false, roles:[], source:'Authentication account', skills:[]};
                employees.push(employee);
            }
            employee.securityAccount = account;
        }
        const selected = staffDirectoryState?.selected;
        staffDirectoryState = {employees:employees.sort((a,b)=>(a.displayName||a.userName).localeCompare(b.displayName||b.userName)), roles, memberships, jobRoles, workers, demoAccountsEnabled:authentication?.demoAccountsEnabled===true&&authentication?.defaultSource==='Mock', selected:null, query:genericView.querySelector('[data-staff-search]')?.value||staffDirectoryState?.query||'', dirty:false, saving:false};
        drawStudioStaffList();
        const index = employees.findIndex(e=>e.userName===selected);
        openStaffEditor(index >= 0 ? index : employees.length ? 0 : null, true);
    } catch (error) {
        if (!current() || !holder.isConnected || holder.staffGeneration !== generation) return;
        if(staffDirectoryState)staffDirectoryState.loading=false;
        holder.innerHTML = '<p role="alert"></p><button type="button">Retry loading staff</button>';
        holder.querySelector('p').textContent = error.message || 'Staff could not be loaded.';
        holder.querySelector('button').onclick = () => refreshStudioEmployees(current);
    }
}

function staffInitials(employee) {
    return (employee.displayName || employee.userName).split(/[\s.]+/).filter(Boolean).slice(0,2).map(x=>x[0]).join('').toUpperCase();
}

function staffPhotoSourceLabel(source) {
    return {Studio:'Studio upload',ActiveDirectory:'Active Directory',EntraId:'Microsoft Entra ID'}[source]||source||'No photo';
}

function staffGlobalMembership(employee, index) {
    return staffDirectoryState.memberships[index].some(m=>m.isActive && String(m.userName).toLowerCase() === employee.userName.toLowerCase());
}

function drawStudioStaffList() {
    const state = staffDirectoryState; if (!state) return;
    const pending=state.employees.filter(e=>e.securityAccount?.status==='PendingAccess').length;
    genericView.querySelector('[data-staff-approvals]').textContent=pending?`${pending} staff awaiting approval — select a person to review access and roles.`:'';
    const query = state.query.toLowerCase();
    const rows = state.employees.map((employee,index)=>({employee,index})).filter(({employee:e})=>[e.displayName,e.emailAddress,e.userName].some(x=>String(x||'').toLowerCase().includes(query)));
    const holder=document.getElementById('studioEmployeeList');
    if(!holder.querySelector('.staff-directory-table'))holder.innerHTML=renderStaffDirectoryTable(state.query);
    holder.querySelector('tbody').innerHTML = rows.map(({employee:e,index})=>{
        const status=e.securityAccount?.status || 'Setup required';
        const roles=state.workers.filter(p=>p.userName.toLowerCase()===e.userName.toLowerCase()).map(p=>state.jobRoles.find(r=>r.code===p.jobRoleCode)?.displayName||p.jobRoleCode);
        const accessRoles=state.roles.map((role,i)=>({role,member:state.memberships[i]?.some(m=>m.isActive&&String(m.userName).toLowerCase()===e.userName.toLowerCase())})).filter(x=>x.member).map(x=>x.role.name);
        const accessSummary=accessRoles.length?accessRoles.map(role=>`<span class="staff-role-badge staff-access-role-badge">${esc(role)}</span>`).join(' '):'<span class="muted">No access role</span>';
        return `<tr data-staff-index="${index}" data-staff-user="${esc(e.userName)}" tabindex="0" aria-label="Select ${esc(e.displayName||e.userName)}" aria-selected="${state.selected===e.userName}"><td><button type="button" class="staff-person"><span class="staff-avatar" aria-hidden="true">${esc(staffInitials(e))}</span><span><strong>${esc(e.displayName||e.userName)}</strong><small>${esc(e.emailAddress||e.userName)}</small></span></button></td><td>${roles.map(role=>`<span class="staff-role-badge">${esc(role)}</span>`).join(' ')||'<span class="muted">—</span>'}</td><td>${accessSummary}</td><td><span class="staff-access-badge" data-state="${esc(status)}">${esc(status==='PendingAccess'?'Awaiting approval':status==='Active'&&!e.isActive?'Staff inactive':status)}</span></td><td><button type="button" class="staff-edit-link" aria-label="Edit ${esc(e.displayName||e.userName)}">•••</button></td></tr>`;
    }).join('')||'<tr><td colspan="5">No matching staff members.</td></tr>';
    const selectRow=row=>{
        if(!row||staffDirectoryState.selected===row.dataset.staffUser)return;
        const index=staffDirectoryState.employees.findIndex(employee=>employee.userName===row.dataset.staffUser);
        if(index>=0)openStaffEditor(index);
    };
    holder.onclick=event=>selectRow(event.target.closest('[data-staff-user]'));
    holder.onkeydown=event=>{
        if(!['Enter',' '].includes(event.key)||event.target.closest('button'))return;
        const row=event.target.closest('[data-staff-user]');if(!row)return;
        event.preventDefault();selectRow(row);
        [...holder.querySelectorAll('[data-staff-user]')].find(item=>item.dataset.staffUser===staffDirectoryState.selected)?.focus({preventScroll:true});
    };
    genericView.querySelector('[data-staff-count]').textContent = `${rows.length} of ${state.employees.length} staff members`;
}

function filterStudioStaff(value) {
    if (!staffDirectoryState) return;
    staffDirectoryState.query=value;if(!staffDirectoryState.loading)drawStudioStaffList();
}

function openStaffEditor(index, force=false) {
    const state=staffDirectoryState; if (!state || state.saving || state.loading) return;
    if (!force && state.dirty && !confirm('Discard unsaved staff changes?')) return;
    const employee=index===null?null:state.employees[index];
    state.selected=employee?.userName||null; state.dirty=false;
    const panel=genericView.querySelector('.staff-detail');
    if (!employee) {
        panel.innerHTML=`<h2>Add staff member</h2><form class="staff-person-form" data-new-staff><div class="staff-detail-card"><h3>Details</h3><div class="staff-field-pair"><label>User name<input id="employeeUserName" required autocomplete="off"></label><label>Display name<input id="employeeDisplayName" required></label></div><label>Email<input id="employeeEmail" type="email"></label><label>Sign-in method<select id="employeeAuthSource"><option value="ActiveDirectory">Active Directory</option><option value="EntraId">Microsoft Entra ID</option><option value="LocalDatabase">Local account</option>${state.demoAccountsEnabled?'<option value="Mock">Demo (no password)</option>':''}</select></label><p class="muted" data-signin-help></p><label data-local-password hidden>Initial password<input id="employeeLocalPassword" type="password" autocomplete="new-password" minlength="15" maxlength="256"></label><label>Available for job assignments<select id="employeeAssignable"><option value="true">Yes</option><option value="false">No</option></select></label><details data-identity-settings><summary>Advanced identity settings</summary><label>Directory / tenant ID<input id="employeeAuthScope" autocomplete="off"></label><label>Immutable user ID<input id="employeeAuthSubject" autocomplete="off"></label></details></div><p id="employeeAccountStatus" role="status"></p><div class="staff-detail-actions"><button type="button" class="primary staff-add-action" onclick="openStaffEditor(null)">+ Add staff</button><button type="button" data-cancel>Cancel</button><button type="submit" class="primary">Create staff account</button></div></form>`;
        const form=panel.querySelector('form'),source=form.querySelector('#employeeAuthSource');
        source.onchange=()=>{const local=source.value==='LocalDatabase';form.querySelector('[data-local-password]').hidden=!local;form.querySelector('#employeeLocalPassword').required=local;form.querySelector('#employeeLocalPassword').disabled=!local;if(!local)form.querySelector('#employeeLocalPassword').value='';const demo=source.value==='Mock';form.querySelector('[data-identity-settings]').hidden=demo;form.querySelectorAll('#employeeAuthScope,#employeeAuthSubject').forEach(input=>input.disabled=demo);form.querySelector('[data-signin-help]').textContent=demo?'Demo sign-in uses this user name with no password. Access must be approved and roles assigned separately.':local?'Uses a password managed by Studio.':'Uses the organisation’s directory account. Verified identity settings may be supplied now or linked later.';};if(state.demoAccountsEnabled)source.value='Mock';source.onchange();
        form.oninput=()=>state.dirty=true;
        form.onsubmit=async event=>{event.preventDefault();if(form.reportValidity())await saveStudioEmployee();};
        form.querySelector('[data-cancel]').onclick=()=>{if(state.employees.length)openStaffEditor(0);else if(!state.dirty||confirm('Discard unsaved staff changes?')){state.dirty=false;panel.innerHTML='<p>Select Add staff to create your first staff member.</p>';}};
        drawStudioStaffList();return;
    }
    const assignedJobRoles=state.workers.filter(p=>p.userName.toLowerCase()===employee.userName.toLowerCase()).map(p=>p.jobRoleCode);
    const account=employee.securityAccount;
    const demoBound=(account?.identities||[]).some(identity=>identity.providerKind==='Mock'&&identity.key?.providerId==='mock'&&identity.key?.scopeId==='Aegis.Studio');
    const provider=state.demoAccountsEnabled&&demoBound?'Demo':{ActiveDirectory:'Active Directory',EntraId:'Microsoft Entra ID',LocalDatabase:'Local account',Mock:'Demo'}[account?.providerKind]||account?.providerKind||'Not configured';
    panel.innerHTML=`<header class="staff-person-heading"><span class="staff-avatar" aria-hidden="true">${esc(staffInitials(employee))}</span><div><h2>${esc(employee.displayName||employee.userName)}</h2><p>Edit staff member · ${esc(employee.userName)}</p></div></header>
      <form class="staff-person-form"><div class="staff-card-grid"><section class="staff-detail-card"><h3>Details</h3><label>User name<input name="userName" readonly value="${esc(employee.userName)}"></label><div class="staff-field-pair"><label>Display name<input name="displayName" required value="${esc(employee.displayName||employee.userName)}"></label><label>Email<input name="email" type="email" value="${esc(employee.emailAddress||'')}"></label></div><label>Sign-in method<input name="signInMethod" readonly value="${esc(provider)}"></label><p class="muted">${state.demoAccountsEnabled&&demoBound?'Demo sign-in uses this user name with no password.':account?'Sign-in identity is managed under Advanced.':'Sign-in setup is required before this person can use assigned access permissions.'}</p>${state.demoAccountsEnabled&&account&&!demoBound&&!['Disabled','Suspended'].includes(account.status)?'<button type="button" data-enable-demo>Enable demo sign-in</button>':''}${account?`<label>Account status<select name="accountStatus">${['PendingAccess','Active','Suspended','Disabled'].map(s=>`<option value="${s}" ${s===account.status?'selected':''}>${s==='PendingAccess'?'Awaiting approval':s}</option>`).join('')}</select></label>`:'<button type="button" data-enroll>Set up sign-in</button>'}</section>
      <section class="staff-detail-card staff-photo-card"><h3>Photo</h3><div class="staff-photo-frame">${employee.photoUrl?`<img src="${esc(employee.photoUrl)}" alt="${esc(employee.displayName||employee.userName)}">`:`<span class="staff-photo-placeholder" aria-hidden="true">${esc(staffInitials(employee))}</span>`}</div><p class="muted">${employee.photoUrl?`Source: ${esc(staffPhotoSourceLabel(employee.photoSource))}`:'No staff photo is available.'}</p><input type="file" accept="image/jpeg,image/png,image/webp" data-staff-photo-file hidden><div class="staff-photo-actions"><button type="button" data-change-photo>${employee.photoUrl?'Change Photo':'Add Photo'}</button>${employee.photoSource==='Studio'?'<button type="button" data-remove-photo>Remove</button>':''}</div></section>
      <section class="staff-detail-card"><header class="staff-card-heading"><h3>Job Roles</h3><button type="button" class="staff-text-action" data-manage-job-roles>Manage Job Roles</button></header><div data-token-kind="job"></div><p class="muted">Select all roles this person can perform.</p><label class="staff-checkbox"><input name="isAssignable" type="checkbox" ${employee.isAssignable?'checked':''}><span>Available for job assignments</span></label></section>
      <section class="staff-detail-card"><header class="staff-card-heading"><h3>Access Permissions</h3><button type="button" class="staff-text-action" data-manage-access-permissions>Manage Access Permissions</button></header><div data-token-kind="access"></div><p class="muted">Controls what this person can see and change.</p>
      <details class="staff-advanced"><summary>Advanced</summary><label class="staff-checkbox"><input name="isActive" type="checkbox" ${employee.isActive?'checked':''}><span>Staff record active</span></label>${account?`<div class="staff-row-actions"><button type="button" data-identity-bind>Manage sign-in identity</button><button type="button" data-account-revoke>Revoke sessions</button>${account.providerKind==='LocalDatabase'?'<button type="button" data-account-recover>Account recovery</button>':''}</div>`:'<p>Complete sign-in setup to manage identity and recovery.</p>'}</details></section></div><p data-editor-status role="status"></p><div class="staff-detail-actions"><button type="button" class="primary staff-add-action" onclick="openStaffEditor(null)">+ Add staff</button><button type="button" data-cancel>Cancel</button><button type="submit" class="primary">Save changes</button></div></form>`;
    const form=panel.querySelector('form');
    form.oninput=()=>state.dirty=true;
    form.querySelector('[data-cancel]').onclick=()=>openStaffEditor(index);
    form.onsubmit=event=>{event.preventDefault();return saveStaffDetails(employee,form);};
    const bind=form.querySelector('[data-identity-bind]');if(bind)bind.onclick=()=>{if(!state.dirty||confirm('Discard unsaved staff changes?')){state.dirty=false;editStaffIdentity(account);}};
    const enableDemo=form.querySelector('[data-enable-demo]');if(enableDemo)enableDemo.onclick=async()=>{
        const status=form.querySelector('[data-editor-status]');
        if(state.dirty){status.textContent='Save or cancel your changes before enabling demo sign-in.';return;}
        if(state.saving)return;state.saving=true;const controls=[...form.querySelectorAll('input,select,button')].map(element=>({element,disabled:element.disabled}));controls.forEach(({element})=>element.disabled=true);status.textContent='Enabling demo sign-in…';
        try{await json('/api/admin/security/demo-accounts/',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userName:employee.userName,displayName:employee.displayName||employee.userName,accountId:account.id})});state.saving=false;await refreshStudioEmployees();}
        catch(error){status.textContent=error.message||'Could not enable demo sign-in. Try again.';}
        finally{state.saving=false;controls.forEach(({element,disabled})=>{if(element.isConnected)element.disabled=disabled;});}
    };
    const enroll=form.querySelector('[data-enroll]');if(enroll)enroll.onclick=()=>{openStaffEditor(null);const input=document.getElementById('employeeUserName');if(!input)return;input.value=employee.userName;input.readOnly=true;document.getElementById('employeeDisplayName').value=employee.displayName||employee.userName;document.getElementById('employeeEmail').value=employee.emailAddress||'';document.getElementById('employeeAssignable').value=String(employee.isAssignable);};
    mountStaffTokenEditor(form.querySelector('[data-token-kind=job]'),state.jobRoles.map(role=>({id:role.code,label:role.displayName,disabled:role.isActive===false})),assignedJobRoles,()=>state.dirty=true);
    mountStaffTokenEditor(form.querySelector('[data-token-kind=access]'),state.roles.map((role,i)=>({id:String(i),label:role.name,disabled:role.isActive===false})),state.roles.map((role,i)=>staffGlobalMembership(employee,i)?String(i):null).filter(x=>x!==null),()=>state.dirty=true);
    form.querySelector('[data-manage-job-roles]').onclick=async()=>{
        if(state.dirty){form.querySelector('[data-editor-status]').textContent='Save or cancel your changes before managing Job Roles.';return;}
        const d=studioDialog('Manage Job Roles','<section data-job-role-admin></section>');d.classList.add('staff-role-management-dialog');
        await renderJobRoleAdministration(()=>d.isConnected,d.querySelector('[data-job-role-admin]'));
        d.addEventListener('close',()=>refreshStudioEmployees(),{once:true});
    };
    form.querySelector('[data-manage-access-permissions]').onclick=openStaffAccessPermissions;
    const photoInput=form.querySelector('[data-staff-photo-file]'),changePhoto=form.querySelector('[data-change-photo]'),removePhoto=form.querySelector('[data-remove-photo]');
    photoInput.oninput=event=>event.stopPropagation();
    changePhoto.onclick=()=>{if(state.dirty){form.querySelector('[data-editor-status]').textContent='Save or cancel your changes before changing the photo.';return;}photoInput.click();};
    photoInput.onchange=async()=>{const file=photoInput.files?.[0];if(!file)return;const status=form.querySelector('[data-editor-status]');if(file.size>5*1024*1024){status.textContent='Choose a JPEG, PNG or WebP image no larger than 5 MB.';photoInput.value='';return;}const data=new FormData();data.append('file',file);changePhoto.disabled=true;status.textContent='Uploading photo…';try{await json('/api/admin/studio-employees/'+encodeURIComponent(employee.userName)+'/photo',{method:'POST',body:data});state.selected=employee.userName;await refreshStudioEmployees();}catch(error){status.textContent=error.message||'Could not upload the photo.';changePhoto.disabled=false;}finally{photoInput.value='';}};
    if(removePhoto)removePhoto.onclick=async()=>{if(state.dirty){form.querySelector('[data-editor-status]').textContent='Save or cancel your changes before removing the photo.';return;}if(!confirm('Remove the Studio photo? A directory photo will be shown if one is available.'))return;removePhoto.disabled=true;form.querySelector('[data-editor-status]').textContent='Removing photo…';try{await json('/api/admin/studio-employees/'+encodeURIComponent(employee.userName)+'/photo',{method:'DELETE'});state.selected=employee.userName;await refreshStudioEmployees();}catch(error){form.querySelector('[data-editor-status]').textContent=error.message||'Could not remove the photo.';removePhoto.disabled=false;}};
    const revoke=form.querySelector('[data-account-revoke]');if(revoke)revoke.onclick=async()=>{revoke.disabled=true;try{await json('/api/admin/security/accounts/'+encodeURIComponent(account.id)+'/revoke',{method:'POST'});form.querySelector('[data-editor-status]').textContent='Sessions revoked.';}catch(error){form.querySelector('[data-editor-status]').textContent=error.message;}finally{revoke.disabled=false;}};
    const recovery=form.querySelector('[data-account-recover]');if(recovery)recovery.onclick=async()=>{recovery.disabled=true;try{const proof=await json('/api/admin/security/accounts/'+encodeURIComponent(account.id)+'/recovery',{method:'POST'});const d=studioDialog('Local account recovery',`<p>This proof expires in 15 minutes and works once. Give it only to the verified account owner.</p><label>Recovery proof<input readonly value="${esc(proof.token)}"></label><button type="button" data-close>Close</button>`);d.querySelector('[data-close]').onclick=()=>d.close();}catch(error){form.querySelector('[data-editor-status]').textContent=error.message;}finally{recovery.disabled=false;}};
    drawStudioStaffList();
}

async function saveStaffDetails(employee,form) {
    const state=staffDirectoryState,status=form.querySelector('[data-editor-status]');
    if(state.saving||!form.reportValidity())return;
    const displayName=form.elements.displayName.value.trim();if(!displayName){status.textContent='Display name is required.';return;}
    const isActive=form.elements.isActive.checked,isAssignable=form.elements.isAssignable.checked;
    const desired=new Set([...form.querySelector('[data-token-kind=access]').tokenValues].map(Number));
    const roleCodes=[...form.querySelector('[data-token-kind=job]').tokenValues];
    const accountStatus=form.elements.accountStatus?.value;
    state.saving=true;form.querySelectorAll('input,select,button').forEach(el=>el.disabled=true);status.textContent='Saving…';
    try {
        const latest=(await json('/api/admin/studio-employees/')).find(e=>e.userName.toLowerCase()===employee.userName.toLowerCase());
        if(!latest&&!employee.securityAccount)throw Error('Staff member no longer exists. Reload the directory.');
        const payload={...(latest||employee),displayName,emailAddress:form.elements.email.value.trim()||null,isActive,isAssignable};delete payload.securityAccount;
        await json('/api/admin/studio-employees/'+encodeURIComponent(employee.userName),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
        Object.assign(employee,payload);
        const assigned=state.workers.filter(person=>person.userName.toLowerCase()===employee.userName.toLowerCase());
        if(roleCodes.length||assigned.length){
            const saved=await json('/api/admin/workers/'+encodeURIComponent(employee.userName)+'/roles',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({roleCodes})});
            state.workers=state.workers.filter(person=>person.userName.toLowerCase()!==employee.userName.toLowerCase()).concat(saved);
        }
        for(const [i,role] of state.roles.entries()) {
            if(role.isActive===false||desired.has(i)===staffGlobalMembership(employee,i))continue;
            const url=globalRoleMemberUrl(role.id,employee.userName);
            await json(url,desired.has(i)?{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({userName:employee.userName,displayName,isActive:true})}:{method:'DELETE'});
            state.memberships[i]=state.memberships[i].filter(m=>m.userName.toLowerCase()!==employee.userName.toLowerCase());
            if(desired.has(i))state.memberships[i].push({userName:employee.userName,displayName,isActive:true});
        }
        if(employee.securityAccount&&accountStatus!==employee.securityAccount.status){await json('/api/admin/security/accounts/'+encodeURIComponent(employee.securityAccount.id)+'/status',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({status:accountStatus})});employee.securityAccount.status=accountStatus;}
        state.dirty=false;status.textContent='Saved';if(form.isConnected){const heading=form.parentElement.querySelector('.staff-person-heading');heading.querySelector('h2').textContent=displayName;heading.querySelector('.staff-avatar').textContent=staffInitials(employee);drawStudioStaffList();}
    } catch(error) {status.textContent=(error.message||'Could not save.')+' Some earlier changes may have saved. Your edits are retained; retry to finish.';}
    finally {state.saving=false;form.querySelectorAll('input,select,button').forEach(el=>el.disabled=false);form.querySelectorAll('[data-token-kind]').forEach(editor=>editor.refreshTokens());}

}

async function saveStudioEmployee(){
    const userName=document.getElementById('employeeUserName').value.trim(),status=document.getElementById('employeeAccountStatus');
    if(!userName){status.textContent='User name is required.';return;}
    const form=status.closest('form'),button=form.querySelector('[type=submit]');if(button.disabled||staffDirectoryState?.saving)return;button.disabled=true;if(staffDirectoryState)staffDirectoryState.saving=true;status.textContent='Creating account…';
    try{
        const accounts=await json('/api/admin/security/accounts/'),existingAccount=accounts.find(a=>String(a.loginName).toLowerCase()===userName.toLowerCase());
        if(existingAccount && status.dataset.createdAccountId!==existingAccount.id)throw Error('This staff account already exists. Edit its directory row.');
        if(!existingAccount){const source=document.getElementById('employeeAuthSource').value,demo=source==='Mock',displayName=document.getElementById('employeeDisplayName').value.trim()||userName;
            if(demo&&!staffDirectoryState?.demoAccountsEnabled)throw Error('Demo enrollment is not available in this installation.');
            const payload=demo?{userName,displayName}:{userName,displayName,authenticationSource:source,scopeId:document.getElementById('employeeAuthScope').value.trim()||null,subjectId:document.getElementById('employeeAuthSubject').value.trim()||null,initialPassword:source==='LocalDatabase'?document.getElementById('employeeLocalPassword').value:null};
            const created=await json(demo?'/api/admin/security/demo-accounts/':'/api/admin/security/accounts/',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});status.dataset.createdAccountId=created.id;}
        document.getElementById('employeeLocalPassword').value='';
        const existing=(await json('/api/admin/studio-employees/')).find(e=>String(e.userName).toLowerCase()===userName.toLowerCase());
        const payload={userName,displayName:document.getElementById('employeeDisplayName').value.trim()||userName,emailAddress:document.getElementById('employeeEmail').value.trim()||null,isActive:existing?.isActive!==false,isAssignable:document.getElementById('employeeAssignable').value==='true',source:existing?.source||'Manual',externalId:existing?.externalId||null,skills:existing?.skills||[],workDayUserName:existing?.workDayUserName||null,lastSyncedAtUtc:existing?.lastSyncedAtUtc||null};
        await json('/api/admin/studio-employees/'+encodeURIComponent(userName),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
        status.textContent='Staff account created.';if(staffDirectoryState){staffDirectoryState.selected=userName;staffDirectoryState.dirty=false;staffDirectoryState.saving=false;}await refreshStudioEmployees();
    }catch(error){status.textContent=error.message||'Could not save. Your details are retained for retry.';}
    finally{button.disabled=false;if(staffDirectoryState)staffDirectoryState.saving=false;}
}

function editStaffIdentity(account){
    const d=studioDialog('Change sign-in method',`<form class="request-form"><p>Changing the sign-in method keeps ${esc(account.displayName)}'s Studio account, roles, permissions and history. Verify the new identity before saving.</p><label>Sign-in method<select name="source"><option value="ActiveDirectory">Active Directory</option><option value="EntraId">Microsoft Entra ID</option><option value="LocalDatabase">Local account</option></select></label><p class="muted" data-source-help></p><label data-directory-field>Directory / tenant ID<input name="scope" autocomplete="off"></label><label data-directory-field>Immutable user ID<input name="subject" autocomplete="off"></label><label data-local-field hidden>New local password<input name="password" type="password" autocomplete="new-password" minlength="15" maxlength="256"></label><label class="staff-checkbox"><input name="confirm" type="checkbox" required><span>I have verified this identity and understand that the previous sign-in binding will be removed.</span></label><div data-bindings><h3>Current bindings</h3>${(account.identities||[]).map((binding,i)=>`<p>${esc(binding.providerKind)} · ${esc(binding.key.subjectId)} <button type="button" data-unlink="${i}">Unlink</button></p>`).join('')||'<p class="muted">No linked identity.</p>'}</div><p role="alert"></p><div class="dialog-actions"><button type="submit" class="primary">Save sign-in method</button><button type="button" data-cancel>Cancel</button></div></form>`);
    const form=d.querySelector('form'),source=form.elements.source,help=form.querySelector('[data-source-help]'),directory=form.querySelectorAll('[data-directory-field]'),local=form.querySelector('[data-local-field]'),password=form.elements.password;
    const refreshFields=()=>{const isLocal=source.value==='LocalDatabase';directory.forEach(field=>{field.hidden=isLocal;field.querySelector('input').required=!isLocal;field.querySelector('input').disabled=isLocal;});local.hidden=!isLocal;password.required=isLocal;password.disabled=!isLocal;help.textContent=isLocal?'Studio will store the new password locally. The previous external identity will no longer sign in.':'Use the verified immutable directory or Entra identifier; email and user name do not prove identity.';};
    source.onchange=refreshFields;refreshFields();
    d.querySelector('[data-cancel]').onclick=()=>d.close();
    d.querySelectorAll('[data-unlink]').forEach(button=>button.onclick=async()=>{const key=account.identities[Number(button.dataset.unlink)].key;if(!confirm('Unlink this sign-in identity? The person may lose access until another identity is saved.'))return;try{await json('/api/admin/security/accounts/'+encodeURIComponent(account.id)+'/identities?'+new URLSearchParams({providerId:key.providerId,scopeId:key.scopeId,subjectId:key.subjectId}),{method:'DELETE'});d.close();await refreshStudioEmployees();}catch(error){d.querySelector('[role=alert]').textContent=error.message;}});
    form.onsubmit=async event=>{event.preventDefault();if(!form.reportValidity())return;const save=form.querySelector('[type=submit]');save.disabled=true;try{await json('/api/admin/security/accounts/'+encodeURIComponent(account.id)+'/identities',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({authenticationSource:source.value,scopeId:source.value==='LocalDatabase'?'Studio':form.elements.scope.value.trim(),subjectId:source.value==='LocalDatabase'?account.loginName:form.elements.subject.value.trim(),initialPassword:source.value==='LocalDatabase'?password.value:null})});d.close();await refreshStudioEmployees();}catch(error){form.querySelector('[role=alert]').textContent=error.message||'Could not change sign-in method.';save.disabled=false;}};
}

function renderStudioRoleEditor(){
    return `<section class="staff-editor"><h2>Create reusable role</h2><div class="staff-entry"><label>Name<input id="roleName"></label><label>Scope<select id="roleScope"><option>Job</option><option>Workspace</option></select></label><label>Description<input id="roleDescription"></label><label>Template<select id="roleTemplate"><option value="viewer">Viewer</option><option value="worker">Worker</option><option value="manager">Manager</option><option value="admin">Administrator (selected scope)</option></select></label><button type="button" class="primary" onclick="createStudioRole()">Create role</button></div></section>`;
}
function renderStudioRoleGrid(){
    return `<section class="staff-grid-section"><header><h2>Reusable security roles</h2><span>Name and description edits preserve existing permissions.</span></header><div id="securityRoleList" class="staff-grid-scroll"><table class="staff-editable-grid"><caption class="sr-only">Editable reusable security roles</caption><thead><tr><th>Name</th><th>Scope</th><th>Description</th><th>Active</th><th>Actions</th></tr></thead><tbody>${studioRolesCache.filter(x=>['Job','Workspace'].includes(x.scope)).map(x=>`<tr data-role-row="${esc(x.id)}"><td><input data-role-name aria-label="Name for role ${esc(x.name)}" value="${esc(x.name)}" required></td><td>${esc(x.scope)}</td><td><input data-role-description aria-label="Description for role ${esc(x.name)}" value="${esc(x.description||'')}"></td><td><input data-role-active type="checkbox" aria-label="Active role ${esc(x.name)}" ${x.isActive?'checked':''}></td><td><div class="staff-row-actions"><button type="button" class="action" onclick="saveStudioRoleRow(this)">Save</button><button type="button" class="action" onclick="deleteStudioRole(this.closest('[data-role-row]').dataset.roleRow)">Delete</button></div><span data-row-status role="status"></span></td></tr>`).join('')||'<tr><td colspan="5">No reusable roles yet.</td></tr>'}</tbody></table></div></section>`;
}

async function saveStudioRoleRow(button){
    const row=button.closest('[data-role-row]'),role=studioRolesCache.find(r=>String(r.id)===row.dataset.roleRow),status=row.querySelector('[data-row-status]');if(!role)return;
    const name=row.querySelector('[data-role-name]');if(!name.reportValidity()||!name.value.trim()){status.textContent='Role name is required.';return;}
    const payload={name:name.value.trim(),scope:role.scope,description:row.querySelector('[data-role-description]').value.trim()||null,isActive:row.querySelector('[data-role-active]').checked,permissionsJson:role.permissionsJson};
    row.querySelectorAll('input,button').forEach(el=>el.disabled=true);status.textContent='Saving…';
    try{const latest=(await json('/api/security/roles')).find(r=>String(r.id)===String(role.id));if(!latest)throw Error('Role no longer exists. Reload the roles.');payload.scope=latest.scope;payload.permissionsJson=latest.permissionsJson;await json('/api/security/roles/'+encodeURIComponent(role.id),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});Object.assign(role,payload);status.textContent='Saved';}catch(error){status.textContent=error.message||'Could not save. Your edits are retained.';}finally{row.querySelectorAll('input,button').forEach(el=>el.disabled=false);}
}

function roleTemplate(scope, template) {
    if (scope === 'Workspace') {
        if (template === 'viewer') return permissionsForPreset('view'); if (template === 'worker') return permissionsForPreset('reply'); if (template === 'manager') return permissionsForPreset('editor'); return permissionsForPreset('admin');
    }
    const keys=['accessJob','viewJob','viewConversation','replyRequester','viewAttachments','addAttachments','editJob','changeStatus','assignStaff','manageSchedule','manageProduction','viewFinancials','recordFinancialActivity','usePos','viewPosTransactions','refundVoidPos','notifyJobMembers','manageJobMembers','adminJob'];
    const p=Object.fromEntries(keys.map(k=>[k,false])); p.accessJob=p.viewJob=p.viewConversation=p.viewAttachments=true;
    if(template!=='viewer'){p.addAttachments=p.manageSchedule=p.manageProduction=p.notifyJobMembers=true;}
    if(template==='manager'||template==='admin'){Object.assign(p,{replyRequester:true,editJob:true,changeStatus:true,assignStaff:true,viewFinancials:true,recordFinancialActivity:true,usePos:true,viewPosTransactions:true,manageJobMembers:true});}
    if(template==='admin') Object.keys(p).forEach(k=>p[k]=true); return p;
}

async function createStudioRole() {
    const name=document.getElementById('roleName').value.trim(); if(!name)return alert('Role name is required.'); const scope=document.getElementById('roleScope').value; const permissions=roleTemplate(scope,document.getElementById('roleTemplate').value);
    await json('/api/security/roles',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,scope,description:document.getElementById('roleDescription').value.trim()||null,permissionsJson:JSON.stringify(permissions),isActive:true})}); document.getElementById('roleName')?.closest('dialog')?.close(); await studioNavigate('staff-roles');
}
async function deleteStudioRole(id){if(!confirm('Delete this reusable role? Existing members keep their copied permissions but lose the role link.'))return;const r=await fetch('/api/security/roles/'+id,{method:'DELETE'});if(!r.ok)throw new Error(await r.text());document.getElementById('securityRoleList')?.closest('dialog')?.close();await studioNavigate('staff-roles');}

function workflowActionMarkup(){
 return `<section class="commercial-step" data-workflow-action><label>Then do this<select data-action-type onchange="updateWorkflowAction(this.closest('[data-workflow-action]'))"><option value="CreateActivity">Create follow-up task</option><option value="NotifyJob">Notify job team</option><option value="NotifyRequester">Notify requester</option><option value="WaitMinutes">Wait</option></select></label><label data-action-title-label>Task title<input data-action-title value="Follow up on job" required maxlength="200"></label><label data-action-body-label hidden>Message<textarea data-action-body rows="3" maxlength="4000" disabled></textarea></label><label data-action-minutes-label>Due in minutes<input data-action-minutes type="number" min="0" max="525600" value="120" required></label><button type="button" class="fd-card-link" onclick="this.closest('[data-workflow-action]').remove()">Remove action</button></section>`;
}
function updateWorkflowAction(row){
 const type=row.querySelector('[data-action-type]').value,wait=type==='WaitMinutes',notify=type==='NotifyJob'||type==='NotifyRequester';
 const title=row.querySelector('[data-action-title]'),body=row.querySelector('[data-action-body]'),minutes=row.querySelector('[data-action-minutes]');
 row.querySelector('[data-action-title-label]').hidden=wait;title.disabled=wait;
 row.querySelector('[data-action-body-label]').hidden=!notify;body.disabled=!notify;body.required=notify;
 row.querySelector('[data-action-minutes-label]').hidden=notify;minutes.disabled=notify;minutes.min=wait?'1':'0';
 row.querySelector('[data-action-title-label]').firstChild.textContent=notify?'Subject':'Task title';
 row.querySelector('[data-action-minutes-label]').firstChild.textContent=wait?'Wait minutes':'Due in minutes';
}
function addWorkflowAction(){document.getElementById('workflowActionRows').insertAdjacentHTML('beforeend',workflowActionMarkup());}
function renderWorkflowSection() {
 return `<section class="job-section"><p class="muted">When an event happens, check an optional condition, then perform the actions below in order. Use Job Templates for the job’s work and Work Order Templates for production steps.</p><h2>Existing rules</h2><div id="workflowList"><p class="muted">Loading…</p></div><details><summary>Create automation rule</summary><form class="commercial-form" id="workflowForm" onsubmit="event.preventDefault();createWorkflowDefinition()"><label>Rule name<input id="workflowName" required maxlength="200" placeholder="e.g. Remind the team after a schedule change"></label><fieldset><legend>1. When</legend><label>Event<select id="workflowTrigger"><option value="JobStatusChanged">Job status changes</option><option value="ScheduleChanged">Schedule changes</option><option value="ProductionChanged">Production changes</option><option value="DeliveryChanged">Delivery changes</option></select></label></fieldset><fieldset><legend>2. If</legend><label>Job status matches<input id="workflowStatusCondition" placeholder="Any status (optional)"></label></fieldset><fieldset><legend>3. Then</legend><p>Actions run from top to bottom.</p><div id="workflowActionRows">${workflowActionMarkup()}</div><button type="button" class="action" onclick="addWorkflowAction()">Add action</button></fieldset><button type="submit" class="primary" data-workflow-save>Create rule</button><p role="alert" data-workflow-error></p><p role="status" data-workflow-saved></p></form></details><details><summary>Administration checks</summary><button type="button" class="action" onclick="runAuthorizationAudit()">Run endpoint audit</button><div id="authorizationAuditResult" class="meta"></div></details></section>`;
}
async function refreshWorkflowList(){
 const holder=document.getElementById('workflowList');if(!holder)return;const workflows=await json('/api/workflows/');
 const names={JobStatusChanged:'job status changes',ScheduleChanged:'schedule changes',ProductionChanged:'production changes',DeliveryChanged:'delivery changes',CreateActivity:'create follow-up task',NotifyJob:'notify job team',NotifyRequester:'notify requester',WaitMinutes:'wait'};
 holder.innerHTML=workflows.map(x=>{let condition={},actions=[];try{condition=JSON.parse(x.conditionsJson||'{}');actions=JSON.parse(x.actionsJson||'[]');}catch{}return `<div class="job-row"><div><b>${esc(x.name)}</b><div class="meta">When ${esc(names[x.triggerEvent]||x.triggerEvent)}${condition.jobStatus?' · If status is '+esc(condition.jobStatus):''}</div><div class="meta">Then ${actions.map(a=>esc(names[a.type]||a.type)).join(' → ')||'See rule details'} · ${x.isEnabled?'Enabled':'Disabled'}</div></div>${x.isEnabled?`<button type="button" class="action" onclick="deleteWorkflowDefinition('${esc(x.id)}')">Disable</button>`:''}</div>`;}).join('')||'<p class="muted">No automation rules yet. Create a rule below.</p>';
}
async function createWorkflowDefinition(){
 const form=document.getElementById('workflowForm'),button=form.querySelector('[data-workflow-save]'),error=form.querySelector('[data-workflow-error]');if(button.disabled)return;if(!form.reportValidity())return;
 error.textContent='';form.querySelector('[data-workflow-saved]').textContent='';
 const name=document.getElementById('workflowName').value.trim(),status=document.getElementById('workflowStatusCondition').value.trim();
 if(!name){error.textContent='Rule name is required.';return;}
 const actions=[...form.querySelectorAll('[data-workflow-action]')].map(row=>{const type=row.querySelector('[data-action-type]').value,title=row.querySelector('[data-action-title]').value.trim(),body=row.querySelector('[data-action-body]').value,minutes=Number(row.querySelector('[data-action-minutes]').value);return type==='WaitMinutes'?{type,minutes}:type==='CreateActivity'?{type,activityType:'Other',title,dueMinutes:minutes}:{type,subject:title,body};});
 if(!actions.length){error.textContent='Add at least one action.';return;}
 button.disabled=true;
 try{await json('/api/workflows/',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,description:null,triggerEvent:document.getElementById('workflowTrigger').value,conditionsJson:JSON.stringify(status?{jobStatus:status}:{}),actionsJson:JSON.stringify(actions),isEnabled:true})});form.reset();form.querySelector('#workflowActionRows').innerHTML=workflowActionMarkup();form.querySelector('[data-workflow-saved]').textContent='Rule created.';try{await refreshWorkflowList();}catch{error.textContent='Rule was created, but the list could not be refreshed. Reload the page before creating it again.';}}
 catch(e){error.textContent=e.message||'Unable to create rule.';}finally{button.disabled=false;}
}
async function deleteWorkflowDefinition(id){if(!confirm('Disable this automation rule?'))return;const r=await fetch('/api/workflows/'+id,{method:'DELETE'});if(!r.ok)throw new Error(await r.text());await refreshWorkflowList();}
async function runAuthorizationAudit(){const report=await json('/api/security/authorization-audit');document.getElementById('authorizationAuditResult').textContent=`Checked ${report.apiEndpointCount} API endpoints. Unapproved anonymous: ${report.unapprovedAnonymous.length ? report.unapprovedAnonymous.join(', ') : 'none'}.`;}

const workspaceNavigationButton = document.querySelector('.brand-button[data-view="workspaces"]');
if (workspaceNavigationButton) workspaceNavigationButton.onclick = () => showWorkspaces();

async function seedStudioDemoData(button) {
    if (!confirm('Load or upgrade the DEMO workspaces with gallery illustrations, versions, subjects, appointments and scheduled tasks? Existing demo data will be kept and duplicates skipped. The initial demo includes fictional deposits in account totals. Use a demo database.')) return;
    button.disabled = true;
    try {
        const result = await json('/api/admin/demo/seed', { method: 'POST' });
        await loadWorkspaces();
        await showWorkspaces();
        alert(result.message);
    } catch (error) {
        alert('Unable to load demo data: ' + (error.message || error));
    } finally {
        button.disabled = false;
    }
}

