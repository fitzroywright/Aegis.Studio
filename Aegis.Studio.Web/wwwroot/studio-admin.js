(() => {
    const entries = [
        {view:'business-calendar',icon:'i-calendar',label:'Business Calendar'},
        {view:'opening-hours',icon:'i-calendar',label:'Opening Hours'},
        {view:'staff-roles',icon:'i-people',label:'Staff and Roles'},
        {view:'taxes-discounts',icon:'i-pos',label:'Taxes and Discounts',permissions:['studio.tax.manage','studio.discounts.manage','studio.promotions.manage']},
        {view:'workspace-management',icon:'i-grid',label:'Workspaces',staff:true},
        {view:'job-templates',icon:'i-jobs',label:'Job Templates',parent:'templates',href:'/admin/job-templates'},
        {view:'work-order-templates',icon:'i-jobs',label:'Work Order Templates',parent:'templates',href:'/admin/work-order-templates'},
        {view:'session-plan-templates',icon:'i-calendar',label:'Session Plan Templates',parent:'templates'},
        {view:'quotation-templates',icon:'i-jobs',label:'Quotation Templates',parent:'templates'},
        {view:'workflow-automation',icon:'i-grid',label:'Workflow Automation',href:'/admin/workflow-automation'},
        {view:'intake-diagnostics',icon:'i-info',label:'Intake and Email Delivery',parent:'diagnostics',open:()=>window.openIntakeDiagnosticsPicker()},
        {view:'service-health',icon:'i-info',label:'Service Health',parent:'diagnostics',open:()=>openDiagnostic('Service Health','/api/admin/studio-status',serviceHealthMarkup)},
        {view:'website-sync',icon:'i-info',label:'Website Sync',parent:'diagnostics',open:()=>openDiagnostic('Website Sync','/api/studio/about',websiteSyncMarkup)},
        {view:'website-imports',icon:'i-info',label:'Website Imports',parent:'diagnostics',open:openWebsiteImports},
        {view:'operational-audit',icon:'i-info',label:'Operational Audit',parent:'diagnostics',open:()=>openDiagnostic('Operational Audit','/api/admin/operations/audit?count=100',
            rows=>rows.length?`<pre>${esc(JSON.stringify(rows,null,2))}</pre>`:'<p>No recent audit entries.</p>',{size:'wide'})},
        {view:'about',icon:'i-info',label:'About',staff:true,separatorBefore:true}
    ];
    function mountMenu(host){
        const menu=document.createElement('details');
        menu.className='studio-admin-menu';
        menu.innerHTML='<summary aria-label="Administration menu"><svg class="studio-navigation-icon" aria-hidden="true"><use href="#i-settings"></use></svg>Admin <span aria-hidden="true">⌄</span></summary><div class="studio-admin-popover" aria-label="Administration"></div>';
        const body=menu.querySelector('div');
        const submenus=new Map();
        for(const [key,label,icon] of [['templates','Templates','i-jobs'],['diagnostics','Diagnostics','i-info']]){
            const group=document.createElement('details');
            group.className='studio-admin-submenu';
            group.hidden=true;
            group.innerHTML=`<summary class="studio-admin-item"><svg class="studio-navigation-icon" aria-hidden="true"><use href="#${icon}"></use></svg><span>${label}</span><span class="studio-admin-chevron" aria-hidden="true">⌄</span></summary><div aria-label="${label}"></div>`;
            submenus.set(key,group);
        }
        const separator=document.createElement('hr');separator.className='studio-admin-separator';separator.hidden=true;
        const buttons=new Map();
        const closeGroups=()=>{for(const group of submenus.values())group.open=false;};
        const close=()=>{closeGroups();menu.open=false;};
        for(const entry of entries){
            if(entry.separatorBefore)body.append(separator);
            const button=document.createElement(entry.href?'a':'button');if(entry.href)button.href=entry.href;else button.type='button';button.className='studio-admin-item';const icon=document.createElementNS('http://www.w3.org/2000/svg','svg');icon.setAttribute('class','studio-navigation-icon');icon.setAttribute('viewBox','0 0 24 24');icon.setAttribute('fill','none');icon.setAttribute('stroke','currentColor');icon.setAttribute('stroke-width','1.6');icon.setAttribute('stroke-linecap','round');icon.setAttribute('stroke-linejoin','round');icon.setAttribute('aria-hidden','true');icon.setAttribute('focusable','false');const use=document.createElementNS('http://www.w3.org/2000/svg','use');use.setAttribute('href','#'+entry.icon);icon.append(use);const label=document.createElement('span');label.textContent=entry.label;button.append(icon,label);button.dataset.studioAdminView=entry.view;button.hidden=!entry.staff;
            button.onclick=()=>{
                if(button.hidden)return;
                close();
                if(entry.open)return entry.open().catch(error=>alert(error.message));
                if(!entry.href)window.studioNavigate?.(entry.view);
            };
            const group=submenus.get(entry.parent);
            if(group){
                if(!group.parentElement)body.append(group);
                group.querySelector('div').append(button);
            }else body.append(button);
            buttons.set(entry.view,button);
        }
        const authorize=async payload=>{
            const admin=(payload?.user||payload)?.isAdministrator===true,pending=window.StudioAccess?.pending();
            const permissions=pending||admin?[]:(await window.StudioCommercialUI?.permissions().catch(()=>[]))??[];
            for(const entry of entries)buttons.get(entry.view).hidden=pending?entry.view!=='about':
                !admin&&!entry.staff&&!entry.permissions?.some(permission=>permissions.includes(permission));
            for(const [key,group] of submenus){
                group.hidden=!entries.some(entry=>entry.parent===key&&!buttons.get(entry.view).hidden);
                if(group.hidden)group.open=false;
            }
            separator.hidden=buttons.get('about').hidden||!entries.some(entry=>entry.view!=='about'&&!buttons.get(entry.view).hidden);
        };
        Promise.resolve(window.studioSignedInUserReady||window.json?.('/api/auth/me')).then(authorize).catch(()=>{});
        menu.addEventListener('keydown',event=>{
            const active=document.activeElement,group=active?.closest('.studio-admin-submenu'),summary=group?.querySelector('summary');
            if(event.key==='Escape'&&menu.open){event.preventDefault();if(group?.open){group.open=false;summary.focus();}else{close();menu.querySelector('summary').focus();}}
            if(event.key==='ArrowRight'&&group&&active===summary){event.preventDefault();group.open=true;group.querySelector('button:not([hidden]),a:not([hidden])')?.focus();}
            if(event.key==='ArrowLeft'&&group){event.preventDefault();group.open=false;summary.focus();}
            if(event.key==='ArrowDown'||event.key==='ArrowUp'){
                event.preventDefault();menu.open=true;
                const visible=[...body.querySelectorAll('button,a[href],summary')].filter(el=>
                    !el.closest('[hidden]')&&!el.closest('.studio-admin-submenu:not([open]) > div'));
                const index=visible.indexOf(document.activeElement),direction=event.key==='ArrowDown'?1:-1;
                visible[index<0?(direction>0?0:visible.length-1):(index+direction+visible.length)%visible.length]?.focus();
            }
        });
        menu.addEventListener('toggle',()=>{if(!menu.open)closeGroups();});
        document.addEventListener('click',event=>{if(!menu.contains(event.target))close();});
        window.addEventListener('studio-view-changed',close);
        host.append(menu);
    }
    function formatDate(value){
        if(!value)return 'Not recorded';
        const date=new Date(value);
        return Number.isNaN(+date)?'Not recorded':date.toLocaleString('en-JM',{
            timeZone:'America/Jamaica',dateStyle:'medium',timeStyle:'short'
        })+' (Jamaica)';
    }
    function diagnosticDetails(fields){
        return `<dl>${fields.map(([label,value])=>`<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`;
    }
    function serviceHealthMarkup(status){
        const {storage,previews,messaging}=status;
        const storageState=storage.available?(storage.writable?'Writable':'Read only'):'Unavailable';
        return diagnosticDetails([
            ['Database',status.database],
            ['Storage',`${storage.provider} · ${storageState}`],
            ['Previews',`${previews.queued} queued · ${previews.failed} retrying · ${previews.unsupported} unsupported`],
            ['Messaging',`${messaging.queuedEmails} emails queued · ${messaging.failedNotifications} failed notices`],
            ['Gallery',status.galleryConfigured?'Configured':'Unconfigured'],
            ['Last checked',formatDate(status.checkedAtUtc)]
        ]);
    }
    function websiteSyncMarkup(status){
        return diagnosticDetails([
            ['Public website',status.publicSiteConfigured?'Configured':'Unconfigured'],
            ['Last successful sync',status.lastSuccessfulPublicSiteSyncAtUtc?formatDate(status.lastSuccessfulPublicSiteSyncAtUtc):'No successful sync recorded']
        ]);
    }
    function openDiagnostic(title,endpoint,render,{size='small',onAction}={}){
        const dialog=studioDialog(title,`<section class="studio-diagnostic">
            <div data-diagnostic-result role="status"></div>
            <div class="dialog-actions"><button type="button" class="action" data-refresh-diagnostic>Refresh</button></div>
        </section>`,{size});
        const result=dialog.querySelector('[data-diagnostic-result]');
        const refresh=dialog.querySelector('[data-refresh-diagnostic]');
        async function load(){
            refresh.disabled=true;
            result.textContent='Loading…';
            try{
                const data=await json(endpoint);
                if(dialog.open)result.innerHTML=render(data);
            }catch(error){
                if(dialog.open)result.textContent=error.message;
            }finally{
                refresh.disabled=false;
            }
        }
        if(onAction)result.addEventListener('click',async event=>{
            const button=event.target.closest('button[data-diagnostic-action]');
            if(!button)return;
            button.disabled=true;
            try{
                if(await onAction(button.dataset.diagnosticAction))await load();
            }catch(error){
                result.querySelector('[data-action-error]').textContent=error.message;
            }finally{button.disabled=false;}
        });
        refresh.onclick=load;
        return load();
    }
    function openWebsiteImports(){
        const endpoint='/api/admin/website-imports';
        return openDiagnostic('Website Imports',endpoint,rows=>{
            const entries=rows.map(row=>`<article class="task-card">
                <strong>${esc(row.disposition)}</strong>
                <p>${esc(row.eventType||'Website intake')} · ${esc(row.eventId)} · Revision ${esc(String(row.revision))}</p>
                ${row.detail?`<p>${esc(row.detail)}</p>`:''}
                ${row.rejectedAt?`<p>${esc(row.actor)} · ${esc(formatDate(row.rejectedAt))} · ${row.syncedAt?'PublicSite confirmed':'PublicSite sync pending'}</p>
                    <small>Correlation ${esc(row.correlationId)}</small>`:''}
                ${row.disposition==='Retry pending'?`<button type="button" class="action" data-diagnostic-action="${esc(row.eventId)}">Reject permanently</button>`:''}
            </article>`).join('');
            return '<p data-action-error role="alert"></p>'+(entries||'<p>No website imports recorded.</p>');
        },{size:'wide',onAction:async id=>{
            const decision=await studioDialogDecision('Reject website import permanently',
                '<p>This prevents further automatic import processing. The customer booking, source records and payments stay intact.</p>'+
                '<label>Rejection reason<textarea name="reason" rows="3" maxlength="1000" required></textarea></label>'+
                '<label><input type="checkbox" name="confirmed" required> Confirm permanent rejection</label>',
                'Reject permanently',{danger:true});
            if(!decision)return false;
            await json(endpoint+'/'+id+'/reject',{method:'POST',headers:{'Content-Type':'application/json'},
                body:JSON.stringify({confirmed:decision.confirmed==='on',reason:decision.reason})});
            return true;
        }});
    }
    const scopes=['intake:pull','intake:ack','gallery:access:pull','gallery:access:ack','booking:catalog:publish','booking:availability:publish','gallery:publish','gallery:selections:pull','gallery:selections:ack','client:link'];
    function keyForm(){return `<section class="api-key-form"><p class="api-key-purpose"><strong>What this is for:</strong> a server-to-server credential that lets the API Site securely exchange bookings, uploads and gallery data with Studio.</p><p class="api-key-how"><strong>How it is used:</strong> copy the generated values into the API Site’s <code>PUBLIC_API_KEYS_JSON</code> and Studio’s <code>PublicSite__IntegrationToken</code>. It is sent only in HTTPS requests—never browser code.</p><label>Integration ID<input data-api-key-id value="studio" maxlength="100" autocomplete="off"></label><button type="button" class="primary" data-api-key-generate>Generate key</button><p data-api-key-status role="status"></p><div data-api-key-result hidden><label>API Site credential<textarea data-api-key-credential readonly rows="4" spellcheck="false" autocomplete="off"></textarea></label><div class="api-key-actions"><button type="button" class="action" data-api-key-copy="credential">Copy API Site credential</button><button type="button" class="action" data-api-key-copy="setting">Copy Studio setting</button></div><label>Studio deployment setting<textarea data-api-key-setting readonly rows="1" spellcheck="false" autocomplete="off"></textarea></label><p class="api-key-warning">The secret is shown once and is not saved in Studio. Store it in both services, reload them, and keep separate development and production keys.</p></div></section>`;}
    function bindKeyForm(root){
        const field=name=>root.querySelector('[data-api-key-'+name+']'),status=field('status');
        field('generate').onclick=()=>{
            const id=field('id').value.trim();if(!/^[a-zA-Z0-9_-]{1,100}$/.test(id)){status.textContent='Use an ID with letters, numbers, hyphens or underscores.';return;}
            if(!window.crypto?.getRandomValues){status.textContent='Secure key generation is unavailable in this browser.';return;}
            const bytes=new Uint8Array(32);window.crypto.getRandomValues(bytes);const secret=Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('');bytes.fill(0);
            field('credential').value=JSON.stringify({id,secret,scopes},null,2);field('setting').value='PublicSite__IntegrationToken='+secret;field('result').hidden=false;status.textContent='Generated. Copy these values now; they are not saved in Studio. Provision both services to activate the key.';
        };
        root.querySelectorAll('[data-api-key-copy]').forEach(button=>button.onclick=async()=>{try{await navigator.clipboard.writeText(field(button.dataset.apiKeyCopy).value);status.textContent='Copied. Store this value securely in the deployment configuration.';}catch{status.textContent='Copy unavailable. Select and copy the value from the field.';}});
    }
    window.StudioAdmin={entries,mountMenu,keyForm,bindKeyForm,formatDate};
})();


