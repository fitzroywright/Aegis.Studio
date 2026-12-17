/* Owns the editable public session catalog and opening-hours grids. */
window.StudioBookingSessions=(()=>{
    const locations=[['BK','Kings Plaza'],['BE','East Queen Street']];
    const days=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    const esc=value=>window.StudioPage.escape(value);
    const clone=value=>JSON.parse(JSON.stringify(value));
    const editableSession=row=>({...clone(row),promotion:row.promotion??null,price:String(row.priceMinor/100),deposit:String(row.depositMinor/100)});
    function html(options={}){return `<section class="booking-sessions" aria-label="Booking session configuration">${options.embedded?'':`<nav class="booking-tabs" aria-label="Booking settings"><button type="button" data-booking-tab="sessions" aria-pressed="true">Services &amp; Sessions</button><button type="button" data-booking-tab="hours" aria-pressed="false">Opening Hours</button></nav>`}<div class="booking-toolbar"><span data-booking-count></span><button type="button" class="action" data-booking-reload>Reload</button><button type="button" class="action" data-booking-add ${options.embedded?'hidden':''}>＋ Add service</button><button type="button" class="primary" data-booking-save disabled>Save changes</button></div><p class="booking-help" data-booking-help></p><p class="booking-feedback" role="status" data-booking-status>Loading booking settings...</p><div class="booking-catalog-workspace"><div class="booking-grid-scroll" data-booking-grid></div><section class="booking-details" data-booking-editor hidden aria-label="Selected session details"></section></div><footer class="booking-grid-footer" data-booking-footer></footer></section>`;}
    async function mount(host,current,options={}){
        const root=host.querySelector('.booking-sessions');if(!root)return;
        const feedback=root.querySelector('[data-booking-status]');const workspace=root.querySelector('.booking-catalog-workspace');if(feedback&&workspace)workspace.after(feedback);
        const live=()=>current()&&root.isConnected;
        const field=name=>root.querySelector('[data-booking-'+name+']')||host.closest('.st-page')?.querySelector('[data-booking-'+name+']');
        const state={tab:'sessions',sessions:[],hours:[],workspaces:[],resourceTypes:['Photographer'],loaded:{sessions:false,hours:false},dirty:{sessions:false,hours:false},errors:{},search:'',category:'',location:'',filter:'',selected:null,detailBaseline:null,selectedHour:0,hourLocation:'BK',saving:false,revision:null,addingSessionId:null,selectionBeforeAdd:null,uploading:false,promotionOpen:false,previewOpen:false,sync:null};
        let loadRevision=0;const persisted=new Map();
        const status=message=>{if(live()){const target=field('status');target.textContent=message;target.hidden=!message;}};
        const dirty=()=>{state.dirty[state.tab]=true;controls();status('Unsaved changes');};
        function controls(){
            field('save').disabled=state.saving||state.uploading||!state.loaded[state.tab]||!state.dirty[state.tab];
            const detailSave=field('editor').querySelector('[type=submit]');if(detailSave)detailSave.disabled=field('save').disabled;
            field('add').disabled=state.saving||state.uploading||!state.loaded[state.tab];field('add').textContent=state.tab==='sessions'?'＋ Add service':'＋ Add opening window';
            // Column filters live inside the sessions table and are absent on Opening Hours.
            // Their visibility follows the table; do not access removed toolbar controls.
            root.querySelectorAll('[data-booking-tab]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.bookingTab===state.tab)));
            field('count').textContent=state.tab==='sessions'?'':state.hours.length+' opening windows';
            options.onSummary?.({hours:state.hours,hoursLoaded:state.loaded.hours,dirtyHours:state.dirty.hours,dirtySessions:state.dirty.sessions,revision:state.revision});
            field('help').textContent=state.tab==='sessions'?'Online booking switches save immediately. Use Save changes for other catalog edits.':'Weekly opening windows in Jamaica time. Omit closed days. Add another window for a split day; windows at the same location must not overlap. Save hours separately from session types.';
        }
        function paintGrid(){
            if(!live())return;controls();
            if(!state.loaded[state.tab]){field('grid').innerHTML='<p class="booking-empty" role="alert">'+esc(state.errors[state.tab]||'Loading…')+'</p>';field('footer').textContent='';return;}
            if(state.tab==='sessions'){
                const categories=[...new Set(state.sessions.map(row=>row.category||'').filter(Boolean))].sort();
                
                const rows=state.sessions.filter(row=>(row.name+' '+row.description+' '+(row.category||'')).toLowerCase().includes(state.search.toLowerCase())&&
                    (!state.category||row.category===state.category)&&(!state.location||row.locations.includes(state.location))&&
                    (!state.filter||state.filter==='online'&&row.isActive&&row.isPublished||state.filter==='unpublished'&&!row.isPublished||state.filter==='inactive'&&!row.isActive));
                field('grid').innerHTML=`<table class="booking-grid booking-session-grid"><caption class="sr-only">Services and booking sessions. Select a service to edit its details.</caption><thead><tr><th><label class="catalog-column-filter catalog-service-filter"><span>Service</span><input type="search" data-booking-search placeholder="Search services…" aria-label="Search services" value="${esc(state.search)}"></label></th><th><label class="catalog-column-filter catalog-select-only"><select data-booking-category aria-label="Filter service category"><option value="">All categories</option>${categories.map(name=>`<option value="${esc(name)}" ${state.category===name?'selected':''}>${esc(name)}</option>`).join('')}</select></label></th><th class="catalog-price-column">Price (JMD)</th><th>Online</th><th><label class="catalog-column-filter catalog-select-only"><select data-booking-filter aria-label="Filter service status"><option value="">All statuses</option><option value="online" ${state.filter==='online'?'selected':''}>Bookable online</option><option value="unpublished" ${state.filter==='unpublished'?'selected':''}>Not published</option><option value="inactive" ${state.filter==='inactive'?'selected':''}>Inactive</option></select></label></th><th></th></tr></thead><tbody>${rows.map(row=>`<tr data-booking-session="${esc(row.id)}" aria-selected="${state.selected===row.id}" tabindex="0"><td><strong>${esc(row.name||'New service')}</strong></td><td>${esc(row.category||'—')}</td><td class="catalog-price-column">${Number(row.price).toLocaleString('en-JM',{minimumFractionDigits:2,maximumFractionDigits:2})}</td><td><input class="booking-toggle" type="checkbox" data-field="isPublished" role="switch" aria-label="Online booking for ${esc(row.name||'new service')}" title="Saves immediately" ${row.isPublished?'checked':''}></td><td><span class="catalog-record-status" data-catalog-status="${row.isActive?'active':'inactive'}">${row.isActive?'Active':'Inactive'}</span></td><td><details class="booking-row-menu"><summary aria-label="Actions for ${esc(row.name||'new service')}">⋯</summary><div><button type="button" class="action" data-booking-details>Details</button><button type="button" class="booking-remove" data-booking-remove>Remove</button></div></details></td></tr>`).join('')||'<tr><td colspan="6" class="booking-empty">No services match the filters.</td></tr>'}</tbody></table>`;
                {const footer=field('footer');let note=footer.querySelector('[data-booking-footer-note]');if(!note){note=document.createElement('span');note.dataset.bookingFooterNote='';footer.prepend(note);}note.textContent=(rows.length===state.sessions.length?state.sessions.length:rows.length+' of '+state.sessions.length)+' services · '+rows.filter(row=>row.isActive&&row.isPublished).length+' bookable online';}
                if(state.selected&&!rows.some(row=>row.id===state.selected))field('editor').hidden=true;
                else paintDetails();
                field('save').hidden=!field('editor').hidden;
            }else{
                field('save').hidden=true;
                const code=state.hourLocation;
                const locName=locations.find(x=>x[0]===code)?.[1]||code;
                const rows=state.hours.map((row,index)=>({row,index})).filter(x=>x.row.locationCode===code);
                const displayTime=value=>{if(!value)return 'Closed';const m=/^(\d{2}):(\d{2})/.exec(value);if(!m)return value;const h=Number(m[1]);return String(h%12||12).padStart(2,'0')+':'+m[2]+' '+(h<12?'AM':'PM');};
                field('grid').innerHTML=`<div class="booking-hours-location-bar"><label>Location <select data-hours-location>${locations.map(([value,name])=>`<option value="${esc(value)}" ${code===value?'selected':''}>${esc(name)}</option>`).join('')}</select></label><button type="button" class="action" data-add-location>＋ Add location</button></div><div class="booking-hours-table-wrap"><table class="booking-hours-week-table"><thead><tr><th>Day</th><th>Opens</th><th>Closes</th><th>Slot interval</th><th>Status</th></tr></thead><tbody>${days.map((day,index)=>{const entries=rows.filter(x=>Number(x.row.dayOfWeek)===index).sort((a,b)=>a.row.opensAt.localeCompare(b.row.opensAt));const first=entries[0];return `<tr data-hour-day="${index}" tabindex="0" aria-selected="${first?.index===state.selectedHour}"><td><span class="booking-day-check ${first?'is-open':''}">${first?'✓':''}</span><strong>${day}</strong></td><td>${first?displayTime(first.row.opensAt):'Closed'}</td><td>${first?displayTime(first.row.closesAt):'Closed'}</td><td>${first?esc(first.row.slotStepMinutes)+' min':'—'}</td><td><span class="booking-status-dot ${first?'is-active':''}"></span>${first?'Open':'Closed'}${entries.length>1?' · '+entries.length+' windows':''}</td></tr>`}).join('')}</tbody></table></div>`;
                const current=state.hours[state.selectedHour];
                if(!current||current.locationCode!==code)state.selectedHour=rows.find(x=>Number(x.row.dayOfWeek)===(state.hourDay??0))?.index??-1;
                const selectedHour=state.hours[state.selectedHour],editor=field('editor');
                editor.hidden=false;
                const selectedDay=selectedHour?Number(selectedHour.dayOfWeek):(state.hourDay??0);
                const selectedEntries=rows.filter(x=>Number(x.row.dayOfWeek)===selectedDay);
                editor.innerHTML=`<form class="booking-hour-detail-form"><header class="booking-editor-heading"><strong>▦　${esc(days[selectedDay])} — ${esc(locName)}</strong></header><div class="booking-hours-editor-layout"><div class="booking-hours-editor-fields"><div class="booking-hours-time-fields"><label>Opens *<input type="time" name="opensAt" value="${esc(selectedHour?.opensAt||'09:00')}" required ${selectedHour?'':'disabled'}></label><label>Closes *<input type="time" name="closesAt" value="${esc(selectedHour?.closesAt||'17:00')}" required ${selectedHour?'':'disabled'}></label></div><label>Booking start interval *<select name="slotStepMinutes" ${selectedHour?'':'disabled'}>${[5,10,15,20,30,45,60,90,120,180,240].map(n=>`<option value="${n}" ${Number(selectedHour?.slotStepMinutes||30)===n?'selected':''}>${n} minutes</option>`).join('')}</select></label><div class="booking-hour-options"><strong>Daily opening periods</strong><small>${selectedEntries.length?selectedEntries.length+' period(s) for this day':'This location is closed on this day.'}</small><div class="booking-hour-window-actions"><button type="button" class="action" data-hour-add-window>＋ Add period</button>${selectedHour?'<button type="button" class="action" data-hour-remove>Remove period</button>':''}</div></div></div><aside class="booking-hours-postit" aria-label="About windows, slots and bookings"><span class="booking-hours-pin" aria-hidden="true"></span><h3>About Windows, Slots and Bookings</h3><div class="booking-hours-note-item"><span aria-hidden="true">◷</span><div><strong>Opening Window (Daily Opening Period)</strong><p>A continuous period when the studio accepts bookings (e.g. 10:00 AM – 3:00 PM). You can add multiple periods per day (e.g. 9:00 AM – 12:00 PM and 1:00 PM – 5:00 PM).</p></div></div><div class="booking-hours-note-item"><span aria-hidden="true">▦</span><div><strong>Slot Interval (Booking Start Interval)</strong><p>How often a booking can start (e.g. every 30 minutes). This does not set the session duration.</p></div></div><div class="booking-hours-note-item"><span aria-hidden="true">▣</span><div><strong>Session Duration</strong><p>How long each photography session takes (e.g. 15, 30 or 60 minutes), defined in Services &amp; Sessions.</p></div></div></aside></div><div class="booking-hour-actions"><button type="button" class="action" data-hour-cancel>Cancel</button><button type="submit" class="primary" ${state.dirty.hours?'':'disabled'}>Save changes</button></div></form>`;
                field('grid').querySelector('[data-hours-location]').onchange=event=>{state.hourLocation=event.target.value;state.selectedHour=-1;state.hourDay=0;paintGrid();};
                field('grid').querySelector('[data-add-location]').onclick=async()=>{const result=await studioDialogDecision('New location','<label>Location name<input name="location" required minlength="2" maxlength="100" autofocus></label>','Create Location');if(!result||!live())return;const trimmed=result.location.trim();if(trimmed.length<2||trimmed.length>100){status('Enter a location name between 2 and 100 characters.');return;}try{const location=await json('/api/admin/public-booking/locations',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:'',name:trimmed})});if(!live())return;locations.push([location.code,location.name]);locations.sort((a,b)=>a[1].localeCompare(b[1]));state.hourLocation=location.code;state.hourDay=0;state.selectedHour=-1;paintGrid();status('Location created: '+location.name+'. Configure its opening hours.');}catch(error){status(error.message||'Could not create location.');}};
                field('grid').querySelectorAll('[data-hour-day]').forEach(tr=>{const choose=()=>{const day=Number(tr.dataset.hourDay);const found=state.hours.findIndex(x=>x.locationCode===state.hourLocation&&Number(x.dayOfWeek)===day);state.selectedHour=found;state.hourDay=day;paintGrid();};tr.onclick=choose;tr.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();choose();}};});
                const hourDay=selectedDay;
                if(!selectedHour&&state.hourDay!=null){editor.querySelector('.booking-editor-heading strong').textContent='▦　'+days[hourDay]+' — '+locName;}
                editor.querySelectorAll('input,select').forEach(input=>input.onchange=()=>{if(!selectedHour)return;selectedHour[input.name]=input.value;dirty();paintGrid();});
                editor.querySelector('form').onsubmit=e=>{e.preventDefault();field('save').click();};
                editor.querySelector('[data-hour-add-window]').onclick=()=>{state.hours.push({locationCode:code,dayOfWeek:hourDay,opensAt:'09:00',closesAt:'17:00',slotStepMinutes:30});state.selectedHour=state.hours.length-1;state.hourDay=hourDay;dirty();paintGrid();};
                editor.querySelector('[data-hour-remove]')?.addEventListener('click',()=>{if(!confirm('Remove this opening window?'))return;state.hours.splice(state.selectedHour,1);state.selectedHour=-1;dirty();paintGrid();});
                editor.querySelector('[data-hour-cancel]').onclick=()=>{if(state.dirty.hours){if(!confirm('Discard unsaved opening-hours changes?'))return;void load();}else paintGrid();};
                field('grid').querySelectorAll('[data-hour-day]').forEach(tr=>{tr.setAttribute('aria-selected',String(Number(tr.dataset.hourDay)===hourDay));});
                field('footer').textContent=state.hours.length+' opening windows · America/Jamaica';
            }
        }
        async function load(){
            const turn=++loadRevision;
            status('Loading booking settings…');state.loaded={sessions:false,hours:false};paintGrid();
            const results=await Promise.allSettled([json('/api/admin/public-booking/session-types/'),json('/api/admin/public-booking/hours'),json('/api/admin/public-booking/session-types/workspaces'),json('/api/schedule/resources'),json('/api/admin/public-booking/locations')]);
            if(!live()||turn!==loadRevision)return;
            const [catalog,hours,workspaces,resources,locationResult]=results;
            if(locationResult.status==='fulfilled'&&Array.isArray(locationResult.value)){locations.splice(0,locations.length,...locationResult.value.map(x=>[x.code,x.name]));if(!locations.some(x=>x[0]===state.hourLocation))state.hourLocation=locations[0]?.[0]||'BK';const filter=field('location');if(filter)filter.innerHTML='<option value="">All locations</option>'+locations.map(([code,name])=>`<option value="${esc(code)}">${esc(name)}</option>`).join('');}
            if(catalog.status==='fulfilled'&&Array.isArray(catalog.value.sessionTypes)){
                persisted.clear();state.sessions=catalog.value.sessionTypes.map(editableSession);for(const row of state.sessions)persisted.set(row.id,clone(row));state.revision=catalog.value.revision;state.loaded.sessions=true;
            }else state.errors.sessions='Session types could not be loaded. Use Reload to retry.';
            if(hours.status==='fulfilled'&&Array.isArray(hours.value)){state.hours=clone(hours.value);state.loaded.hours=true;}else state.errors.hours='Opening hours could not be loaded. Use Reload to retry.';
            state.workspaces=workspaces.status==='fulfilled'&&Array.isArray(workspaces.value)?workspaces.value:[];
            if(resources.status==='fulfilled'&&Array.isArray(resources.value))state.resourceTypes=[...new Set(['Photographer',...resources.value.filter(row=>row.isActive).map(row=>row.resourceType)])];
            state.dirty={sessions:false,hours:false};state.selected=state.sessions[0]?.id||null;state.detailBaseline=null;paintGrid();status(state.errors[state.tab]&&!state.loaded[state.tab]?state.errors[state.tab]:'');
        }
        function sessionPayload(){
            const names=new Set();
            return state.sessions.map(row=>{
                const {price,deposit,...saved}=row;const p=Math.round(Number(price)*100),d=Math.round(Number(deposit)*100),name=row.name.trim();
                if(!name||names.has(name)||name.length>160)throw Error('Use a unique name for every session (up to 160 characters).');names.add(name);
                if(price===''||deposit===''||!Number.isSafeInteger(p)||!Number.isSafeInteger(d)||p<0||d<0||d>p)throw Error(name+': deposit must be between zero and the JMD price.');
                if(!Number.isInteger(Number(row.durationMinutes))||Number(row.durationMinutes)<15||Number(row.durationMinutes)>1440)throw Error(name+': duration must be 15–1440 whole minutes.');
                if((row.category||'').length>80)throw Error(name+': category must be at most 80 characters.');
                if(!row.locations.length)throw Error(name+': select at least one location.');
                return {...saved,name,durationMinutes:Number(row.durationMinutes),priceMinor:p,depositMinor:d,currency:'JMD'};
            });
        }
        const clock=value=>{const parts=/^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);return parts&&Number(parts[1])<24&&Number(parts[2])<60&&Number(parts[3]||0)<60?Number(parts[1])*3600+Number(parts[2])*60+Number(parts[3]||0):NaN;};
        function hoursPayload(){
            const rows=state.hours.map(row=>({...row,dayOfWeek:Number(row.dayOfWeek),slotStepMinutes:Number(row.slotStepMinutes)}));
            for(const row of rows)if(!Number.isFinite(clock(row.opensAt))||!Number.isFinite(clock(row.closesAt))||clock(row.closesAt)<=clock(row.opensAt)||!Number.isInteger(row.slotStepMinutes)||row.slotStepMinutes<5||row.slotStepMinutes>240)throw Error('Each opening window needs a closing time after opening and a slot interval of 5–240 whole minutes.');
            const ordered=[...rows].sort((a,b)=>(a.locationCode+a.dayOfWeek).localeCompare(b.locationCode+b.dayOfWeek)||clock(a.opensAt)-clock(b.opensAt));
            for(let i=1;i<ordered.length;i++){const a=ordered[i-1],b=ordered[i];if(a.locationCode===b.locationCode&&a.dayOfWeek===b.dayOfWeek&&clock(b.opensAt)<clock(a.closesAt))throw Error('Opening windows for the same location and weekday cannot overlap.');}
            return rows;
        }
        field('save').onclick=async()=>{
            if(state.saving||state.uploading||!state.loaded[state.tab]||!state.dirty[state.tab])return;
            let payload;try{if(state.tab==='sessions')readDetails();payload=state.tab==='sessions'?sessionPayload():hoursPayload();}catch(error){status(error.message);return;}
            const tab=state.tab;state.saving=true;root.querySelectorAll('button,input,select,textarea').forEach(control=>control.disabled=true);status('Saving…');
            try{
                const result=await json(tab==='sessions'?'/api/admin/public-booking/session-types/':'/api/admin/public-booking/hours',{method:'PUT',headers:{'Content-Type':'application/json','If-Match':String(state.revision)},body:JSON.stringify(payload)});
                if(!live())return;
                if(tab==='sessions'){if(!Array.isArray(result.sessionTypes))throw Error('Unexpected catalog response. Reload to verify the saved state.');state.sessions=result.sessionTypes.map(editableSession);persisted.clear();for(const row of state.sessions)persisted.set(row.id,clone(row));}
                state.revision=result.revision;state.dirty[tab]=false;state.detailBaseline=null;state.addingSessionId=null;state.selectionBeforeAdd=null;status(tab==='sessions'?'Session types saved in Studio. API Site publication will retry when enabled.':'Opening hours saved in Studio.');
            }catch(error){status('Save failed: '+error.message);}
            finally{if(live()){state.saving=false;root.querySelectorAll('button,input,select,textarea').forEach(control=>control.disabled=false);paintGrid();}}
        };
        async function publish(row,control){
            const desired=control.checked;
            if(state.saving||state.uploading){control.checked=row.isPublished;return;}
            if(!persisted.has(row.id)){control.checked=row.isPublished;status('Save this new service before changing online booking.');return;}
            try{readDetails();}catch(error){control.checked=row.isPublished;status(error.message);return;}
            state.saving=true;root.querySelectorAll('button,input,select,textarea').forEach(input=>input.disabled=true);
            status('Saving online booking setting...');
            try{
                const result=await json('/api/admin/public-booking/session-types/'+encodeURIComponent(row.id)+'/publication',{
                    method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({isPublished:desired,expectedRevision:state.revision})
                });
                if(!live())return;
                if(result.sessionType?.id!==row.id||result.sessionType.isPublished!==desired||!Number.isSafeInteger(result.revision))throw Error('Unexpected response. Reload to check the saved online booking setting.');
                row.isPublished=desired;persisted.set(row.id,editableSession(result.sessionType));state.revision=result.revision;
                status('Online booking turned '+(desired?'on':'off')+' in Studio. Website sync runs automatically when enabled. Other unsaved edits are preserved.');
            }catch(error){if(live())status('Online booking could not be confirmed: '+error.message+' Reload to verify before retrying.');}
            finally{if(live()){state.saving=false;root.querySelectorAll('button,input,select,textarea').forEach(input=>input.disabled=false);paintGrid();}}
        }
        const selectTab=tab=>{if(state.saving||state.uploading)return false;try{if(state.tab==='sessions')readDetails();}catch(error){status(error.message);return false;}state.tab=tab==='hours'?'hours':'sessions';paintGrid();status(state.dirty[state.tab]?'Unsaved changes':state.loaded[state.tab]?'':state.errors[state.tab]);return true;};
        root.querySelectorAll('[data-booking-tab]').forEach(button=>button.onclick=()=>selectTab(button.dataset.bookingTab));
        field('grid').addEventListener('input',event=>{
            if(state.uploading||!event.target.matches('[data-booking-search]'))return;
            try{readDetails();}catch(error){status(error.message);return;}
            const caret=event.target.selectionStart;state.search=event.target.value;paintGrid();
            const input=field('search');if(input){input.focus();input.setSelectionRange(caret,caret);}
        });
        field('grid').addEventListener('change',event=>{
            if(state.uploading)return;
            const name=event.target.matches('[data-booking-category]')?'category':event.target.matches('[data-booking-location]')?'location':event.target.matches('[data-booking-filter]')?'filter':null;
            if(!name)return;
            try{readDetails();}catch(error){status(error.message);return;}
            state[name]=event.target.value;paintGrid();
        });
        field('reload').onclick=()=>{if(state.uploading)return;if((state.dirty.sessions||state.dirty.hours)&&!confirm('Discard unsaved booking settings and reload?'))return;void load();};
        field('add').onclick=()=>{
            if(state.uploading)return;
            try{if(state.tab==='sessions')readDetails();}catch(error){status(error.message);return;}
            if(state.tab==='sessions'){state.selectionBeforeAdd=state.selected;state.search='';state.category='';state.location='';state.filter='';for(const name of ['search','category','location','filter']){const control=field(name);if(control)control.value='';}state.sessions.push({id:crypto.randomUUID(),name:'',description:'',durationMinutes:60,setupBufferMinutes:0,cleanupBufferMinutes:0,price:'0',deposit:'0',priceMinor:0,depositMinor:0,currency:'JMD',locations:['BK'],resourceRequirements:{Photographer:1},isActive:true,isPublished:false,defaultWorkspaceId:null,category:'',promotion:null});state.selected=state.sessions.at(-1).id;state.addingSessionId=state.selected;state.detailBaseline=null;}
            else{state.hours.push({locationCode:state.hourLocation,dayOfWeek:state.hourDay??1,opensAt:'09:00',closesAt:'17:00',slotStepMinutes:30});state.selectedHour=state.hours.length-1;}
            dirty();paintGrid();const row=field('grid').querySelector('tbody tr:last-child');row?.querySelector('input,select')?.focus();row?.scrollIntoView?.({block:'nearest'});
        };
        field('grid').addEventListener('input',event=>{
            const control=event.target;
            if(control.dataset.field!=='isPublished')return;
            const id=control.closest('[data-booking-session]')?.dataset.bookingSession;
            const row=state.sessions.find(item=>item.id===id);
            if(row)void publish(row,control);
        });
        field('grid').addEventListener('keydown',event=>{if((event.key==='Enter'||event.key===' ')&&event.target.matches('tr[data-booking-session]')){event.preventDefault();event.target.click();}});
        field('grid').addEventListener('click',event=>{
            if(state.saving||state.uploading)return;
            const row=event.target.closest('tr');if(!row)return;
            if(event.target.closest('[data-booking-remove]')){
                if(!confirm('Remove this '+(state.tab==='sessions'?'session type':'opening window')+'? The removal takes effect when you save changes.'))return;
                if(state.tab==='sessions')state.sessions=state.sessions.filter(item=>item.id!==row.dataset.bookingSession);else state.hours.splice(Number(row.dataset.bookingHour),1);dirty();paintGrid();
            }else if(state.tab==='sessions'){
                try{readDetails();}catch(error){status(error.message);return;}
                if(state.selected!==row.dataset.bookingSession){state.selected=row.dataset.bookingSession;state.detailBaseline=null;state.promotionOpen=false;state.previewOpen=false;}
                field('grid').querySelectorAll('[data-booking-session]').forEach(item=>item.setAttribute('aria-selected',String(item.dataset.bookingSession===state.selected)));
                if(event.target.closest('[data-booking-details]')||!event.target.closest('input,button,details,summary'))paintDetails();
            }
        });
        const promotionBase = row => '/api/admin/public-booking/session-types/'+encodeURIComponent(row.id)+'/promotion-media';
        const mediaUrl = (row, asset) => promotionBase(row)+'/'+asset.id+'/'+asset.version;
        const dateDisplay = value => {
            if(!value)return '';
            const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Jamaica',year:'numeric',month:'2-digit',
                day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(value));
            const date=Object.fromEntries(parts.map(({type,value})=>[type,value]));
            return `${date.year}-${date.month}-${date.day}T${date.hour}:${date.minute}:${date.second}`;
        };
        function promotionFields(promo={}){
            promo??={};
            return `<details class="booking-promotion" data-promotion ${state.promotionOpen?'open':''}><summary>Advertising &amp; Promotion</summary>
              <p class="booking-promotion-status" role="status" data-promotion-status></p>
              <details class="booking-promotion-preview" data-promotion-preview ${state.previewOpen?'open':''}><summary>Customer advertisement preview</summary><div data-promotion-card></div></details>
              <div class="booking-promotion-fields">
                <label class="booking-promotion-wide">Promotional headline<input name="promotionHeadline" maxlength="160" value="${esc(promo.headline||'')}"></label>
                <label>Marketing description<textarea name="promotionDescription" rows="2" maxlength="2000">${esc(promo.description||'')}</textarea></label>
                <label>Package inclusions (one per line)<textarea name="promotionInclusions" rows="2" maxlength="3219">${esc(promo.inclusions?.join('\n')||'')}</textarea></label>
                <label>Promotional price (JMD)<input name="promotionPrice" type="number" min="0" step=".01" value="${promo.priceMinor==null?'':promo.priceMinor/100}"></label>
                <label>Display order<input name="promotionOrder" type="number" min="0" max="10000" step="1" value="${promo.displayOrder??''}"></label>
                <label>Starts (Jamaica time)<input name="promotionStart" type="datetime-local" step="1" value="${esc(dateDisplay(promo.startsAt))}"></label>
                <label>Ends (Jamaica time)<input name="promotionEnd" type="datetime-local" step="1" value="${esc(dateDisplay(promo.endsAt))}"></label>
                <label class="booking-promotion-featured"><input type="checkbox" name="promotionFeatured" ${promo.featured?'checked':''}> Featured session</label>
                <label class="booking-promotion-featured booking-promotion-wide"><input type="checkbox" name="promotionHomepageBanner" ${promo.homepageBanner?'checked':''}> Use the cover image and headline on the website homepage</label>
                <p class="booking-promotion-hint booking-promotion-wide">Enable online booking for the banner to appear. If several banners overlap, the lowest display order wins.</p>
              </div>
              <div class="booking-promotion-media" data-promotion-media></div>
              <label>Audio transcript<textarea name="promotionTranscript" rows="2" maxlength="5000">${esc(promo.audioTranscript||'')}</textarea></label>
              <p role="status" data-promotion-upload-status></p>
            </details>`;
        }
        function readPromotion(form, existing){
            const control=name=>form.elements['promotion'+name];
            const value=name=>control(name).value.trim();
            const date=name=>{
                const stamp=value(name);
                if(!stamp)return null;
                return new Date((stamp.length===16?stamp+':00':stamp)+'-05:00').toISOString();
            };
            const {image=null,audio=null,samples:photos}=existing||{};
            const samples=photos??[];
            const promo={image,audio,samples,headline:value('Headline')||null,description:value('Description')||null,
                audioTranscript:value('Transcript')||null,inclusions:value('Inclusions').split(/\r?\n/).map(x=>x.trim()).filter(Boolean),
                priceMinor:value('Price')===''?null:Math.round(Number(value('Price'))*100),startsAt:date('Start'),endsAt:date('End'),
                featured:control('Featured').checked,...(control('HomepageBanner').checked ? {homepageBanner:true} : {}),displayOrder:value('Order')===''?null:Number(value('Order'))};
            return Object.values(promo).some(item=>Array.isArray(item)?item.length:Boolean(item))||promo.priceMinor===0||promo.displayOrder===0?promo:null;
        }
        let syncTimer, syncLoading=false;
        async function refreshPromotionSync(){
            if(syncLoading||!live()||!state.promotionOpen)return;
            syncLoading=true;
            clearTimeout(syncTimer);
            try{state.sync=await json('/api/admin/public-booking/session-types/synchronization');}
            catch{state.sync=null;}
            finally{syncLoading=false;}
            if(!live()||!state.promotionOpen)return;
            field('editor').querySelector('form')?.dispatchEvent(new Event('promotionsync'));
            if(state.sync)syncTimer=setTimeout(refreshPromotionSync,15000);
        }
        function bindPromotion(form,row,detailsChanged){
            const section=form.querySelector('[data-promotion]');
            const preview=section.querySelector('[data-promotion-preview]');
            const media=section.querySelector('[data-promotion-media]');
            const feedback=section.querySelector('[data-promotion-upload-status]');
            const syncMessage=section.querySelector('[data-promotion-status]');
            const expandedAsset=(asset, image)=>{
                if(!asset)return null;
                const url=mediaUrl(row,asset);
                return {...asset,url,...(image?{thumbnailUrl:url+'?thumbnail=true'}:{})};
            };
            function paintPreview(){
                if(!preview.open||!window.StudioBookingSessionCard)return;
                const p=row.promotion||{};
                const promotion={...p,image:expandedAsset(p.image,true),audio:expandedAsset(p.audio,false),samples:p.samples?.map(asset=>expandedAsset(asset,true))};
                const card=window.StudioBookingSessionCard.render({...row,name:form.elements.name.value||'Photography session',
                    priceMinor:Math.round(Number(form.elements.price.value)*100),depositMinor:Math.round(Number(form.elements.deposit.value)*100),promotion},
                    {locationName:code=>locations.find(([id])=>id===code)?.[1],preview:true});
                preview.querySelector('[data-promotion-card]').replaceChildren(card);
            }
            function paintStatus(){
                const saved=persisted.get(row.id);
                const online=saved?.isActive&&saved?.isPublished;
                const now=Date.now(),promo=saved?.promotion;
                const schedule=promo?.startsAt&&Date.parse(promo.startsAt)>now?' · Scheduled':
                    promo?.endsAt&&Date.parse(promo.endsAt)<=now?' · Expired':'';
                const sync=state.sync?.revision===state.revision?state.sync.status:state.sync?.status==='Disabled'?'Disabled':state.sync?'Pending':'Unavailable';
                syncMessage.textContent=(online?'Online booking enabled':'Unpublished')+schedule+' · Website sync: '+sync;
            }
            function paintMedia(){
                const {image,audio,samples:photos}=row.promotion||{};
                const samples=photos??[];
                const picker=(label,key,asset,index)=>{
                    const isAudio=key==='audio', url=asset?mediaUrl(row,asset):'';
                    const accept=isAudio?'.mp3,.aac,audio/mpeg,audio/aac':'.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp';
                    return `<div class="booking-promotion-asset" data-kind="${key}" data-index="${index??''}">
                      ${asset&&!isAudio?`<img src="${esc(url+'?thumbnail=true')}" alt="${esc(asset.altText||'')}">`:''}
                      <label>${label}<input type="file" accept="${accept}" data-promotion-file></label>
                      ${asset&&isAudio?`<audio controls preload="none" src="${esc(url)}" aria-label="Advertising audio preview"></audio>`:''}
                      ${asset&&!isAudio?`<label>Alternative text<input type="text" maxlength="240" data-promotion-alt value="${esc(asset.altText||'')}"></label>`:''}
                      ${asset?`<button class="action" type="button" data-promotion-remove aria-label="Remove ${label.toLowerCase().replace('replace ','')}">Remove</button>`:''}
                    </div>`;
                };
                media.innerHTML=picker(image?'Replace advertising image':'Advertising image','image',image)
                    +picker(audio?'Replace advertising audio':'Advertising audio','audio',audio)
                    +samples.map((asset,index)=>picker('Replace sample photograph '+(index+1),'samples',asset,index)).join('')
                    +(samples.length<8?picker('Add sample photograph','samples',null,samples.length):'');
            }
            const assetSlot=target=>{
                const {kind,index}=target.closest('[data-kind]').dataset;
                const promotion=row.promotion||{};
                const asset=kind==='samples'?promotion.samples?.[index]:promotion[kind];
                return {kind,index,asset};
            };
            function setAsset({kind,index},asset){
                row.promotion??={};
                if(kind==='samples'){
                    row.promotion.samples??=[];
                    if(asset)row.promotion.samples[index]=asset;
                    else row.promotion.samples.splice(index,1);
                }else row.promotion[kind]=asset;
                paintMedia();
                detailsChanged();
            }
            media.addEventListener('input',event=>{
                if(!event.target.matches('[data-promotion-alt]'))return;
                const {asset}=assetSlot(event.target);
                asset.altText=event.target.value;
                const img=event.target.closest('[data-kind]').querySelector('img');
                img.alt=asset.altText;
            });
            media.addEventListener('click',event=>{
                if(state.uploading||!event.target.closest('[data-promotion-remove]'))return;
                setAsset(assetSlot(event.target),null);
            });
            media.addEventListener('change',async event=>{
                const file=event.target.matches('[data-promotion-file]')&&event.target.files[0];
                if(!file||state.uploading)return;
                const slot=assetSlot(event.target);
                const ext=file.name.split('.').at(-1).toLowerCase();
                const types={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',mp3:'audio/mpeg',aac:'audio/aac'};
                const type=types[ext];
                if(!type||(slot.kind==='audio')!==type.startsWith('audio/')){
                    feedback.textContent=slot.kind==='audio'?'Choose an MP3 or AAC file.':'Choose a JPEG, PNG or WebP file.';
                    event.target.value='';
                    return;
                }
                const declared={'audio/mp3':'audio/mpeg','audio/x-aac':'audio/aac','image/jpg':'image/jpeg'}[file.type]||file.type;
                if(declared&&declared!=='application/octet-stream'&&declared!==type){
                    feedback.textContent='The file extension and detected media type do not match.';
                    event.target.value='';
                    return;
                }
                state.uploading=true;controls();event.target.disabled=true;
                feedback.textContent='Preparing media…';
                try{
                    const saved=await json(promotionBase(row)+(slot.asset?'?replace='+slot.asset.id:''),{
                        method:'POST',headers:{'Content-Type':type},body:file});
                    if(!live()||!form.isConnected)return;
                    if(slot.asset?.altText)saved.altText=slot.asset.altText;
                    setAsset(slot,saved);
                    feedback.textContent='Media ready. Save changes to include it in the session.';
                }catch(error){if(form.isConnected)feedback.textContent=error.message;}
                finally{
                    state.uploading=false;
                    if(live()){controls();event.target.value='';event.target.disabled=false;}
                }
            });
            section.ontoggle=()=>{if(!form.isConnected)return;state.promotionOpen=section.open;if(section.open)void refreshPromotionSync();};
            preview.ontoggle=()=>{if(!form.isConnected)return;state.previewOpen=preview.open;paintPreview();};
            form.addEventListener('promotionchange',paintPreview);
            form.addEventListener('promotionsync',paintStatus);
            paintMedia();paintStatus();paintPreview();
            if(section.open)void refreshPromotionSync();
        }
        function paintDetails(){
            const row=state.sessions.find(item=>item.id===state.selected),editor=field('editor');
            editor.hidden=!row;if(!row)return;
            state.detailBaseline??=clone(row);
            editor.innerHTML=`<form class="booking-detail-form"><div class="booking-detail-scroll"><section class="booking-detail-basic"><div class="booking-editor-basics"><label class="booking-name-field">Service name<input name="name" maxlength="160" required value="${esc(row.name)}"></label><label class="booking-category-field">Category<input name="category" maxlength="80" value="${esc(row.category||'')}"></label><label class="booking-status-editor"><input class="booking-toggle" type="checkbox" role="switch" name="isActive" aria-label="Service active" ${row.isActive?'checked':''}><span>Active</span></label><label class="booking-online-indicator"><input class="booking-toggle" type="checkbox" role="switch" aria-label="Allow online booking" data-detail-published ${row.isPublished?'checked':''}><span>Online booking</span></label></div></section>${promotionFields(row.promotion)}<div class="booking-detail-content booking-detail-layout"><div class="booking-detail-description"><label>Client description<textarea name="description" rows="2" maxlength="1000">${esc(row.description)}</textarea></label></div><section class="booking-detail-section booking-section-timing"><label>Setup (min)<input name="setup" aria-label="Setup minutes" type="number" min="0" max="480" step="1" value="${row.setupBufferMinutes}" required></label><label>Cleanup (min)<input name="cleanup" aria-label="Cleanup minutes" type="number" min="0" max="480" step="1" value="${row.cleanupBufferMinutes}" required></label><label>Duration (min)<input name="durationMinutes" type="number" min="15" max="1440" step="1" required value="${esc(row.durationMinutes)}"></label></section><section class="booking-detail-section booking-section-routing"><label>Routing workspace<select name="workspace"><option value="">Unassigned — Front Desk review</option>${state.workspaces.map(item=>`<option value="${esc(item.id)}" ${row.defaultWorkspaceId===item.id?'selected':''}>${esc(item.name)}</option>`).join('')}${row.defaultWorkspaceId&&!state.workspaces.some(item=>item.id===row.defaultWorkspaceId)?`<option value="${esc(row.defaultWorkspaceId)}" selected>Current workspace (details unavailable)</option>`:''}</select></label></section><section class="booking-detail-section booking-section-pricing"><label>Price (JMD)<input name="price" type="number" min="0" step=".01" required value="${esc(row.price)}"></label><label>Deposit (JMD)<input name="deposit" type="number" min="0" step=".01" required value="${esc(row.deposit)}"></label></section><section class="booking-detail-section booking-section-resources"><div class="booking-resources"><label class="booking-section-label">Required resources</label><datalist id="bookingResourceTypes">${state.resourceTypes.map(type=>`<option value="${esc(type)}">`).join('')}</datalist><div data-resource-rows></div><button type="button" class="action" data-resource-add>＋ Add requirement</button></div></section><section class="booking-detail-section booking-section-locations"><label class="booking-section-label" for="booking-location-add">Locations</label><div class="booking-location-token-editor"><div class="booking-location-tokens" data-location-tokens></div><select id="booking-location-add" data-location-add aria-label="Add service location"><option value="">＋ Add location…</option>${locations.filter(([code])=>!row.locations.includes(code)).map(([code,label])=>`<option value="${esc(code)}">${esc(label)}</option>`).join('')}</select></div></section></div></div><footer class="booking-details-actions"><small>${row.locations.length?'Locations: '+row.locations.map(code=>locations.find(x=>x[0]===code)?.[1]||code).join(' and '):'Choose a location.'} · ${row.isActive&&row.isPublished?'Enabled for online booking':'Not currently bookable online'}. Saves include all session edits.</small><button type="button" class="action booking-details-add" data-details-add>＋ Add service</button><span class="booking-detail-footer-spacer"></span><button type="button" class="action" data-details-cancel>Cancel</button><button type="submit" class="primary" ${state.saving||!state.dirty.sessions?'disabled':''}>Save changes</button><p role="alert"></p></footer></form>`;
            const form=editor.querySelector('form'),rows=form.querySelector('[data-resource-rows]');
            bindPromotion(form,row,detailsChanged);
            const taxArea=form.querySelector('.booking-section-pricing');
            const link=document.createElement('label');
            link.textContent='Catalogue pricing';
            const product=document.createElement('select');
            product.name='catalogueItemId';
            product.append(new Option('Manual session price',''),...(row.catalogueItemId?[new Option('Linked catalogue item',row.catalogueItemId,true,true)]:[]));
            link.append(product);
            taxArea.prepend(link);
            form.elements.price.readOnly=Boolean(row.catalogueItemId);
            link.onfocusin=async()=>{
                if(product.dataset.loaded)return;
                product.dataset.loaded='true';
                try{
                    const list=await json('/api/pos/catalog');
                    if(!form.isConnected)return;
                    product.replaceChildren(new Option('Manual session price',''),...list.map(item=>
                        new Option(item.name,item.id,false,item.id===row.catalogueItemId)));
                    if(row.catalogueItemId&&!list.some(item=>item.id===row.catalogueItemId))
                        product.add(new Option('Linked item unavailable',row.catalogueItemId,true,true));
                }catch{delete product.dataset.loaded;}
            };
            product.onchange=()=>{form.elements.price.readOnly=Boolean(product.value);};
            if(row.tax?.recorded){
                const tax=document.createElement('small');
                tax.textContent='Tax included '+(row.tax.taxMinor/100).toLocaleString('en-JM',{style:'currency',currency:'JMD'});
                taxArea.append(tax);
            }
            form.querySelector('[data-details-add]').onclick=()=>field('add').click();
            const selectedLocations=new Set(row.locations||[]);
            const tokens=form.querySelector('[data-location-tokens]'),picker=form.querySelector('[data-location-add]');
            const paintLocations=()=>{
                tokens.innerHTML=[...selectedLocations].map(code=>`<span class="booking-location-token">${esc(locations.find(item=>item[0]===code)?.[1]||code)}<button type="button" data-remove-location="${esc(code)}" aria-label="Remove location">×</button></span>`).join('');
                picker.innerHTML='<option value="">＋ Add location…</option>'+locations.filter(([code])=>!selectedLocations.has(code)).map(([code,label])=>`<option value="${esc(code)}">${esc(label)}</option>`).join('');
            };
            paintLocations();
            picker.onchange=()=>{if(picker.value){selectedLocations.add(picker.value);paintLocations();detailsChanged();}};
            tokens.onclick=event=>{const button=event.target.closest('[data-remove-location]');if(!button)return;selectedLocations.delete(button.dataset.removeLocation);paintLocations();detailsChanged();};
            const add=(type='',count=1)=>{const wrap=document.createElement('div');wrap.className='booking-resource-row';wrap.innerHTML=`<label>Resource type<input data-resource-type list="bookingResourceTypes" value="${esc(type)}" maxlength="80" required></label><label>Count<input data-resource-count type="number" min="0" max="20" value="${count}" required></label><button type="button" class="action">Remove</button>`;wrap.querySelector('button').onclick=()=>{wrap.remove();detailsChanged();};rows.append(wrap);};
            Object.entries(row.resourceRequirements||{}).forEach(([type,count])=>add(type,count));
            form.querySelector('[data-resource-add]').onclick=()=>{add();dirty();};
            function detailsChanged(event){
                if(event?.target.matches('input[type=file],[data-detail-published]'))return;
                try{readDetails();form.querySelector('.booking-details-actions [role=alert]').textContent='';}
                catch(error){form.querySelector('.booking-details-actions [role=alert]').textContent=error.message;}
                dirty();
                form.dispatchEvent(new Event('promotionchange'));
            }
            const online=form.querySelector('[data-detail-published]');
            online.onchange=()=>{void publish(row,online);};
            form.addEventListener('input',detailsChanged);form.addEventListener('change',detailsChanged);
            form.onsubmit=event=>{event.preventDefault();field('save').click();};
            form.querySelector('[data-details-cancel]').onclick=()=>{if(state.uploading)return;if(state.addingSessionId===row.id){state.sessions=state.sessions.filter(item=>item.id!==row.id);state.selected=state.sessions.some(item=>item.id===state.selectionBeforeAdd)?state.selectionBeforeAdd:state.sessions[0]?.id||null;state.addingSessionId=null;state.selectionBeforeAdd=null;state.detailBaseline=null;state.dirty.sessions=state.sessions.some(item=>JSON.stringify(item)!==JSON.stringify(persisted.get(item.id)))||state.sessions.length!==persisted.size;paintGrid();status('Add service cancelled.');return;}if(state.detailBaseline)Object.assign(row,clone(state.detailBaseline));else if(persisted.has(row.id))Object.assign(row,clone(persisted.get(row.id)));state.detailBaseline=null;state.dirty.sessions=state.sessions.length!==persisted.size||state.sessions.some(item=>JSON.stringify(item)!==JSON.stringify(persisted.get(item.id)));paintGrid();controls();status('Changes to this service reverted.');};
        }
        function readDetails(){
            const editor=field('editor');if(editor.hidden)return;
            const row=state.sessions.find(item=>item.id===state.selected),form=editor.querySelector('form');if(!row||!form)return;
            row.promotion=readPromotion(form,row.promotion);
            const rules={};for(const wrap of form.querySelector('[data-resource-rows]').children){const type=wrap.querySelector('[data-resource-type]').value.trim(),count=Number(wrap.querySelector('[data-resource-count]').value);if(wrap.querySelector('[data-resource-count]').value===''||!/^[A-Za-z0-9._-]{1,80}$/.test(type)||Object.hasOwn(rules,type)||!Number.isInteger(count)||count<0||count>20)throw Error('Use unique resource types and whole-number counts from 0 to 20.');Object.defineProperty(rules,type,{value:count,enumerable:true,writable:true});}
            const setup=Number(form.elements.setup.value),cleanup=Number(form.elements.cleanup.value);
            if(form.elements.setup.value===''||form.elements.cleanup.value===''||!Number.isInteger(setup)||!Number.isInteger(cleanup)||setup<0||cleanup<0||setup>480||cleanup>480)throw Error('Buffers must be whole minutes from 0 to 480.');
            const name=form.elements.name.value.trim(),duration=Number(form.elements.durationMinutes.value),price=form.elements.price.value,deposit=form.elements.deposit.value;if(!name||!Number.isInteger(duration)||duration<15||duration>1440||price===''||deposit==='')throw Error('Enter a service name, valid duration, price and deposit.');const selectedLocations=[...form.querySelectorAll('[data-location-tokens] [data-remove-location]')].map(button=>button.dataset.removeLocation);if(!selectedLocations.length)throw Error('Choose at least one location.');Object.assign(row,{name,category:form.elements.category.value.trim(),durationMinutes:duration,price,deposit,locations:selectedLocations,description:form.elements.description.value,setupBufferMinutes:setup,cleanupBufferMinutes:cleanup,defaultWorkspaceId:form.elements.workspace.value||null,catalogueItemId:form.elements.catalogueItemId?.value||null,resourceRequirements:rules,isActive:form.elements.isActive.checked});
        }
        await load();
        return {selectTab,isSaving:()=>state.saving||state.uploading,add:()=>{if(!state.saving)field('add').click();},reload:()=>field('reload').click()};
    }
    return {html,mount};
})();
