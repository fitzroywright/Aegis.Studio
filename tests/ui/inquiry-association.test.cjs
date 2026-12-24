const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {JSDOM}=require('jsdom');
const source=fs.readFileSync(path.join(__dirname,'../../Aegis.Studio.Web/wwwroot/inquiry-association.js'),'utf8');
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
function fixture(overrides={}){
    const dom=new JSDOM('<main><div class="message-conversation-header"></div></main>',{runScripts:'outside-only'});
    const w=dom.window;w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
    w.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new w.Event('close'));};
    w.esc=value=>String(value);
    w.eval(fs.readFileSync(path.join(__dirname,'../../Aegis.Studio.Web/wwwroot/studio-dialog.js'),'utf8'));
    const calls=[];let association={clientId:null,clientName:null,reference:'AEGIS-REFERENCE',candidates:[],canEdit:true,history:[],...overrides};
    w.json=async(url,options)=>{calls.push({url,options});if(url.endsWith('/association/client')){association={...association,clientId:JSON.parse(options.body).clientId,clientName:null};return association;}if(url.includes('/association/clients'))return [{id:'client-1',name:'A <client>',email:'client@example.test'}];if(url.endsWith('/association'))return association;if(url==='/api/jobs')return[];return{};};
    w.StudioPage={escape:value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))};
    w.eval(fs.readFileSync(path.join(__dirname,'../../Aegis.Studio.Web/wwwroot/clients.js'),'utf8'));
    w.eval(source);return {w,calls,host:w.document.querySelector('main'),close:()=>w.close()};
}
test('unassigned inquiries expose client assignment and keep dangerous text escaped',async()=>{
    const f=fixture({clientName:'<img src=x onerror=alert(1)>'});try{await f.w.StudioInquiryAssociation.mount(f.host,'inquiry',{messages:[]});assert.match(f.host.textContent,/Assign client/);assert.equal(f.host.querySelector('img'),null);assert.match(f.host.textContent,/AEGIS-REFERENCE/);}finally{f.close();}
});
test('staff can find and select a client without selecting search input on each keystroke',async()=>{
    const f=fixture();try{await f.w.StudioInquiryAssociation.mount(f.host,'inquiry',{messages:[]});f.host.querySelector('[data-client]').click();await tick();const input=f.w.document.querySelector('[name=query]');input.value='Cli';input.setSelectionRange(3,3);input.dispatchEvent(new f.w.Event('input'));await tick();assert.equal(input.selectionStart,3);assert.equal(input.selectionEnd,3);const form=input.form;form.querySelector('[name=client][value="client-1"]').click();form.dispatchEvent(new f.w.Event('submit',{cancelable:true}));await tick();const save=f.calls.find(c=>c.url.endsWith('/association/client'));assert.equal(JSON.parse(save.options.body).clientId,'client-1');}finally{f.close();}
});
test('multiple email matches require a choice and do not save automatically',async()=>{
    const f=fixture({candidates:[{id:'one'},{id:'two'}]});try{await f.w.StudioInquiryAssociation.mount(f.host,'inquiry',{messages:[]});f.host.querySelector('[data-client]').click();await tick();assert.match(f.w.document.querySelector('dialog').textContent,/2 clients share/);assert.equal(f.calls.filter(c=>c.options?.method==='PUT').length,0);}finally{f.close();}
});
test('removing a client writes an explicit null association',async()=>{
    const f=fixture({clientId:'client-1',clientName:'Client'});try{await f.w.StudioInquiryAssociation.mount(f.host,'inquiry',{messages:[]});f.host.querySelector('[data-remove]').click();await tick();const save=f.calls.find(c=>c.options?.method==='PUT');assert.equal(JSON.parse(save.options.body).clientId,null);}finally{f.close();}
});
test('read-only staff see history without association actions',async()=>{
    const f=fixture({canEdit:false,history:[{action:'Automatic client match',actor:'Studio',previous:'null',next:'client-1',at:'2026-10-18T12:00:00Z'}]});try{await f.w.StudioInquiryAssociation.mount(f.host,'inquiry',{messages:[]});assert.equal(f.host.querySelector('button'),null);assert.match(f.host.textContent,/Automatic client match/);}finally{f.close();}
});
test('unfamiliar-sender review displays the hold and sends nothing automatically',async()=>{
    const f=fixture();f.w.json=async url=>{f.calls.push({url});return[{id:'review',subject:'New email',failureReason:'Reference matched—unrecognized sender',fromName:'Unknown',fromAddress:'unknown@example.test',body:'Please help'}];};try{await f.w.StudioInquiryAssociation.review();assert.match(f.w.document.querySelector('dialog').textContent,/Reference matched—unrecognized sender/);assert.deepEqual(f.calls.map(c=>c.url),['/api/email/routing-review']);}finally{f.close();}
});
test('late inquiry responses cannot mount controls onto another conversation',async()=>{
    const f=fixture();let finish;f.w.json=()=>new Promise(resolve=>{finish=resolve;});try{
        const request=f.w.StudioInquiryAssociation.mount(f.host,'old-inquiry',{messages:[]});
        f.host.innerHTML='<div class="message-conversation-header">Another conversation</div>';
        finish({clientId:null,clientName:null,reference:'OLD',candidates:[],canEdit:true,history:[]});await request;
        assert.equal(f.host.querySelector('[data-inquiry-association]'),null);
    }finally{f.close();}
});

function creationFixture({permissions=['studio.crm.view','studio.crm.create'],matches=[],failAssociation=false}={}){
    const f=fixture(),original=f.w.json;
    let failed=false;
    f.w.json=async(url,options)=>{
        if(url==='/api/crm/capabilities'){f.calls.push({url});return {permissions,types:['Individual','Business'],statuses:['Active','Prospect'],sources:[]};}
        if(url==='/api/workspaces'){f.calls.push({url});return [{id:'workspace-1',name:'Studio'}];}
        if(url.startsWith('/api/crm/clients?')){f.calls.push({url});return {items:matches};}
        if(url==='/api/crm/clients'&&options?.method==='POST'){f.calls.push({url,options});return {id:'new-client'};}
        if(url.endsWith('/association/client')&&failAssociation&&!failed){failed=true;f.calls.push({url,options});throw Error('Association unavailable');}
        return original(url,options);
    };
    return f;
}
async function openAssignment(f,conversation={}){
    await f.w.StudioInquiryAssociation.mount(f.host,'inquiry',{messages:[],contactName:'New Customer',contactAddress:'new@example.test',workspaceId:'workspace-1',...conversation});
    f.host.querySelector('[data-client]').click();await tick();
    return f.w.document.querySelector('[data-new-client]');
}
async function openCreation(f,conversation){
    const button=await openAssignment(f,conversation);
    assert.equal(button.hidden,false);button.click();await tick();
    return f.w.document.querySelector('.crm-client-editor');
}
const sendForm=(f,form)=>form.dispatchEvent(new f.w.Event('submit',{cancelable:true}));
test('new client is prefilled, saved through CRM and associated without navigation',async()=>{
    const f=creationFixture();try{
        const form=await openCreation(f);
        assert.equal(form.elements.displayName.value,'New Customer');
        assert.equal(form.elements.email.value,'new@example.test');
        assert.equal(form.elements.primaryWorkspaceId.value,'workspace-1');
        form.elements.phone.value='8765550100';
        sendForm(f,form);await tick();await tick();
        const create=f.calls.find(c=>c.url==='/api/crm/clients'&&c.options?.method==='POST');
        assert.equal(JSON.parse(create.options.body).phone,'8765550100');
        const associate=f.calls.find(c=>c.url.endsWith('/association/client'));
        assert.equal(JSON.parse(associate.options.body).clientId,'new-client');
        assert.equal(f.w.document.querySelectorAll('dialog').length,0);
        assert.equal(f.host.querySelector('[data-client]').textContent,'Change client');
    }finally{f.close();}
});
test('possible duplicate must be reviewed before an explicit separate-client creation',async()=>{
    const f=creationFixture({matches:[{id:'existing',displayName:'Existing Customer',email:'new@example.test'}]});try{
        const form=await openCreation(f);sendForm(f,form);await tick();
        assert.match(form.querySelector('[role=alert]').textContent,/Possible existing clients: Existing Customer/);
        assert.equal(f.calls.filter(c=>c.options?.method==='POST').length,0);
        assert.match(form.querySelector('[type=submit]').textContent,/Create separate client/);
        sendForm(f,form);await tick();await tick();
        assert.equal(f.calls.filter(c=>c.url==='/api/crm/clients'&&c.options?.method==='POST').length,1);
    }finally{f.close();}
});
test('association retry reuses the newly saved client',async()=>{
    const f=creationFixture({failAssociation:true});try{
        const form=await openCreation(f);sendForm(f,form);await tick();await tick();
        assert.match(form.querySelector('[role=alert]').textContent,/Client was created/);
        assert.match(form.querySelector('[type=submit]').textContent,/Retry client association/);
        assert.equal(form.elements.displayName.disabled,true);
        sendForm(f,form);await tick();await tick();
        assert.equal(f.calls.filter(c=>c.url==='/api/crm/clients'&&c.options?.method==='POST').length,1);
        assert.equal(f.calls.filter(c=>c.url.endsWith('/association/client')).length,2);
        assert.equal(f.w.document.querySelectorAll('dialog').length,0);
    }finally{f.close();}
});
test('staff without CRM create permission retain existing-client assignment only',async()=>{
    const f=creationFixture({permissions:['studio.crm.view']});try{
        const button=await openAssignment(f);assert.equal(button.hidden,true);
        assert.equal(f.w.document.querySelector('.crm-client-editor'),null);
    }finally{f.close();}
});
test('phone enquiries prefill telephone and cancellation does not create or associate',async()=>{
    const f=creationFixture();try{
        const form=await openCreation(f,{contactAddress:'+1 876 555 0100'});
        assert.equal(form.elements.phone.value,'+1 876 555 0100');
        assert.equal(form.elements.email.value,'');
        form.querySelector('[data-studio-dialog-cancel]').click();
        assert.equal(f.calls.filter(c=>c.options?.method==='POST'||c.options?.method==='PUT').length,0);
        assert.ok(f.w.document.querySelector('[name=query]'));
    }finally{f.close();}
});

test('client picker displays the enquiry, prioritizes sender matches and requires deliberate selection',async()=>{
    const f=fixture({candidates:[{id:'matched',name:'Matched Customer',email:'sender@example.test'}]});
    try{
        await f.w.StudioInquiryAssociation.mount(f.host,'inquiry',{messages:[],contactName:'<img src=x>',contactAddress:'sender@example.test',subject:'Family portrait'});
        f.host.querySelector('[data-client]').click();await tick();
        const dialog=f.w.document.querySelector('.inquiry-client-dialog'),form=dialog.querySelector('form');
        assert.match(dialog.querySelector('.inquiry-client-context').textContent,/Enquiry contact.*<img src=x>.*sender@example.test.*Family portrait/s);
        assert.equal(dialog.querySelector('img'),null);
        assert.equal(form.querySelector('input[type=radio]').value,'matched');
        assert.match(form.querySelector('.inquiry-client-choice').textContent,/Matched Customer.*sender@example.test.*Sender match/s);
        assert.equal(form.querySelector('[type=submit]').disabled,true);
        assert.equal(form.querySelector('input:checked'),null);
        form.querySelector('input[type=radio]').click();
        assert.equal(form.querySelector('[type=submit]').disabled,false);
        sendForm(f,form);await tick();
        assert.equal(JSON.parse(f.calls.find(c=>c.options?.method==='PUT').options.body).clientId,'matched');
    }finally{f.close();}
});
test('search failure and empty results prevent stale client assignment',async()=>{
    const f=fixture(),api=f.w.json;
    f.w.json=async(url,options)=>{
        if(url.includes('/association/clients?query=missing'))return [];
        if(url.includes('/association/clients?query=failed'))throw Error('Search unavailable');
        return api(url,options);
    };
    try{
        await f.w.StudioInquiryAssociation.mount(f.host,'inquiry',{messages:[]});f.host.querySelector('[data-client]').click();await tick();
        const form=f.w.document.querySelector('.inquiry-client-dialog form'),query=form.elements.query;
        form.querySelector('input[type=radio]').click();assert.equal(form.querySelector('[type=submit]').disabled,false);
        query.value='missing';query.dispatchEvent(new f.w.Event('input'));await tick();
        assert.match(form.querySelector('[data-client-results]').textContent,/No clients found/);
        assert.equal(form.querySelector('[type=submit]').disabled,true);
        query.value='failed';query.dispatchEvent(new f.w.Event('input'));await tick();
        assert.match(form.querySelector('[data-error]').textContent,/Search unavailable/);
        assert.equal(form.querySelector('[type=submit]').disabled,true);
        assert.equal(f.calls.filter(c=>c.options?.method==='PUT').length,0);
    }finally{f.close();}
});
test('change-client picker highlights the current linked client',async()=>{
    const f=fixture({clientId:'client-1',clientName:'A client'});try{
        await f.w.StudioInquiryAssociation.mount(f.host,'inquiry',{messages:[]});f.host.querySelector('[data-client]').click();await tick();
        const dialog=f.w.document.querySelector('.inquiry-client-dialog');
        assert.match(dialog.querySelector('.inquiry-client-current-name').textContent,/Current client: A client/);
        assert.equal(dialog.querySelector('input:checked').value,'client-1');
        assert.equal(dialog.querySelector('[data-new-client]'),null);
    }finally{f.close();}
});
