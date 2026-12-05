const assert = require('node:assert/strict');
const {createHash, randomBytes, randomUUID} = require('node:crypto');
const {mkdtemp, readFile, rm} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {test} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const {JSDOM} = require('jsdom');

const project = path.resolve(__dirname,'../../Aegis.Studio.PublicSite');

async function waitFor(ready) {
    for(let attempt=0;attempt<100;attempt++){
        if(ready())return;
        await delay(10);
    }
    assert.fail('The private gallery did not reach the expected state');
}

for(const width of [1280,390])test(`client can maintain independent proofing lists and notes in the ${width}px DOM fixture`,async t=>{
    const directory = await mkdtemp(path.join(tmpdir(),'public-proofing-ui-'));
    const db = path.join(directory,'site.sqlite');
    const [{createServer},{IntakeStore}] = await Promise.all([
        import(path.join(project,'server.mjs')),import(path.join(project,'intake-store.mjs'))
    ]);
    const server = createServer({INTAKE_DB_PATH:db,SESSION_SECRET:randomBytes(32).toString('hex')});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const store = new IntakeStore(db);
    t.after(async()=>{
        await new Promise(resolve=>server.close(resolve));
        store.close();
        await rm(directory,{recursive:true,force:true});
    });

    const origin = 'http://127.0.0.1:'+server.address().port;
    const client = randomUUID(), gallery = randomUUID(), version = randomUUID(), subject = 'proofing-customer';
    const token = randomBytes(32).toString('hex');
    const draft = {id:gallery,clientId:client,title:'Private portraits',items:[{versionId:version,fileName:'Family.jpg'}]};
    store.stageGallery(draft);
    store.db.prepare('UPDATE galleries SET payload=? WHERE id=?').run(JSON.stringify({...draft,published:true}),gallery);
    store.redeemClientLinkChallenge(store.createClientLinkChallenge(client).code,'google',subject);
    store.db.prepare('INSERT INTO client_auth_sessions VALUES(?,?,?,?,?,?)')
        .run(createHash('sha256').update(token).digest('hex'),'google',subject,'Gallery customer',null,Date.now()+60000);

    const html=await readFile(path.join(project,'public/index.html'),'utf8');
    const dom=new JSDOM(html,{url:origin+'/#galleries',runScripts:'outside-only'});
    t.after(()=>dom.window.close());
    const {window}=dom, {document}=window;
    const $=id=>document.getElementById(id);
    Object.defineProperty(window,'innerWidth',{value:width});
    window.AbortSignal=AbortSignal;
    window.fetch=(input,options)=>fetch(new URL(input,origin),{
        ...options,headers:{...options?.headers,Origin:origin,Cookie:'bryans_client_session='+token}
    });
    window.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
    window.HTMLDialogElement.prototype.close=function(){
        this.removeAttribute('open');this.dispatchEvent(new window.Event('close'));
    };
    for(const asset of ['roster-editor.js','booking-session-card.js','gallery-commerce.js','app.js']){
        const js=await readFile(path.join(project,'public',asset),'utf8');
        if(asset==='app.js')await window.eval('(async()=>{'+js+'})()');
        else window.eval(js);
    }
    await waitFor(()=>!$('gallery-proof-controls').hidden);
    const picker=$('gallery-proof-list'), name=$('gallery-proof-name'), review=$('gallery-proof-review');
    const receipt=$('selection-result'), heart=()=>document.querySelector('.private-gallery-favourite');
    async function addList(text) {
        $('gallery-proof-new').click();
        name.elements.listName.value=text;
        name.requestSubmit();
        await waitFor(()=>picker.selectedOptions[0].textContent===text&&!picker.disabled);
        return picker.value;
    }
    async function choose(id){
        picker.value=id;
        picker.dispatchEvent(new window.Event('change',{bubbles:true}));
        await waitFor(()=>!picker.disabled);
    }
    async function selectPhoto(){
        heart().click();
        await waitFor(()=>heart().getAttribute('aria-pressed')==='true');
    }
    async function saveNote(form,note){
        form.querySelector('textarea').value=note;
        form.requestSubmit();
        await waitFor(()=>form.querySelector('[role="status"]').textContent==='Note saved.');
    }
    async function submit(revision){
        $('submit-selections').click();
        await waitFor(()=>receipt.textContent===`Revision ${revision} sent to Studio.`&&!picker.disabled);
    }

    const album=await addList('Album Picks');
    await selectPhoto();
    document.querySelector('.private-gallery-open').click();
    const note=$('gallery-viewer-note');
    assert.equal(note.hidden,false);
    note.open=true;
    await saveNote(note.querySelector('form'),'<plain text> Leave the trees');
    $('gallery-viewer-close').click();
    $('gallery-favourites').click();
    assert.equal(review.hidden,false);
    assert.equal(review.querySelector('textarea').value,'<plain text> Leave the trees');
    await submit(1);

    const prints=await addList('Prints');
    assert.equal(heart().getAttribute('aria-pressed'),'false');
    await selectPhoto();
    $('gallery-favourites').click();
    await saveNote(review.querySelector('form'),'Print matte');
    await submit(1);

    await choose(album);
    assert.equal(review.querySelector('textarea').value,'<plain text> Leave the trees');
    $('gallery-proof-rename').click();
    name.elements.listName.value='Wedding Album';
    name.requestSubmit();
    await waitFor(()=>picker.selectedOptions[0].textContent==='Wedding Album'&&!picker.disabled);
    await saveNote(review.querySelector('form'),'Crop tighter');
    await submit(2);
    const history=$('gallery-proof-history');
    assert.match(history.textContent,/Wedding Album · Revision 2/);
    assert.match(history.textContent,/Album Picks · Revision 1/);
    await choose(prints);
    assert.equal(review.querySelector('textarea').value,'Print matte');
    assert.doesNotMatch(history.textContent,/Revision 2/);
    assert.deepEqual(store.gallerySelectionFeed().items.map(item=>item.items[0].note),[
        '<plain text> Leave the trees','Print matte','Crop tighter'
    ]);
    assert.equal($('gallery-store').hidden,true);
    assert.equal($('gallery-download').hidden,true);
});

test('Studio job panel displays the submitted note as text and copies the exact filenames',async t=>{
    const dom=new JSDOM('<main></main>',{url:'https://studio.test',runScripts:'outside-only'});
    const {window}=dom, host=window.document.querySelector('main');
    t.after(()=>dom.window.close());
    const job=randomUUID(), reference=randomUUID(), version=randomUUID();
    const filename=' Leading space, "portrait".JPG', note='<img src=x onerror=alert(1)>\nKeep the background.';
    let copied;
    Object.defineProperty(window.navigator,'clipboard',{value:{writeText:async value=>{copied=value;}}});
    window.json=async url=>url.endsWith('/client-selections')?[{
        reference,clientName:'Test client',listName:'Album Picks',revision:2,submittedAt:'2026-01-01T12:00:00Z',
        items:[{fileName:filename,note,versionId:version,isCurrent:false,
            thumbnailUrl:`/api/jobs/${job}/versions/by-id/${version}/preview?size=thumbnail`}]
    }]:{data:{stage:'Completed',sessions:[],history:[],submissions:[]}};
    window.eval(await readFile(path.join(project,'../Aegis.Studio.Web/wwwroot/connected-workflow.js'),'utf8'));
    await window.StudioWorkflow.render(host,job);
    const panel=host.querySelector('[data-wf-selections]');
    panel.open=true;
    await waitFor(()=>panel.querySelector('[data-copy-filenames]'));
    assert.match(panel.textContent,/Album Picks · Revision 2 · Test client/);
    const photo=panel.querySelector('.workflow-proof-photos li');
    assert.equal(photo.querySelector('strong').textContent,filename);
    assert.equal(photo.querySelector('p').textContent,note);
    assert.equal(photo.querySelectorAll('img').length,1);
    assert.match(photo.textContent,/Selected version is no longer current/);
    assert.equal(panel.querySelector('a[download]').getAttribute('href'),`/api/jobs/${job}/client-selections/${reference}/csv`);
    await panel.querySelector('[data-copy-filenames]').onclick();
    assert.equal(copied,filename);
});
