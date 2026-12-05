const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
const settle = () => new Promise(resolve => setImmediate(resolve));

function setup(t, fileName, read, {route='/api/attachments/file-1', pdfViewer=true} = {}) {
    const {window:w} = new JSDOM('<body><a target="_blank"><span>Attachment</span></a></body>', {
        url:'https://studio.test/', runScripts:'outside-only'
    });
    t.after(() => w.close());
    const link = w.document.querySelector('a');
    link.href = route;
    link.dataset.studioAttachmentName = fileName;
    w.esc = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;');
    w.studioResponseError = async response => Error('Attachment request failed (' + response.status + ')');
    w.fetch = read;
    Object.defineProperty(w.navigator, 'pdfViewerEnabled', {value:pdfViewer});
    w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    w.HTMLDialogElement.prototype.close = function () {
        this.open = false;
        this.dispatchEvent(new w.Event('close'));
    };
    const blobs = [], revoked = [];
    w.URL.createObjectURL = blob => { blobs.push(blob); return 'blob:studio-attachment'; };
    w.URL.revokeObjectURL = url => revoked.push(url);
    for (const file of ['studio-dialog.js','attachments.js'])
        w.eval(fs.readFileSync(path.join(root,file),'utf8'));
    let intercepted;
    w.document.addEventListener('click', event => {
        intercepted = event.defaultPrevented;
        event.preventDefault();
    });
    return {
        w, blobs, revoked, click:() => {
            link.firstElementChild.dispatchEvent(new w.MouseEvent('click',{bubbles:true,cancelable:true,button:0}));
            return intercepted;
        }
    };
}

test('PDF attachment opens in the preview and downloads only through the explicit link', async t => {
    const route = '/api/message-attachments/original-file';
    let signal;
    const {w,click,blobs,revoked} = setup(t,'Proofs.pdf',async (url,options) => {
        assert.equal(url,route);
        signal = options.signal;
        return {ok:true,blob:async () => new Blob(['%PDF-1.4'], {type:'application/octet-stream'})};
    },{route});
    assert.equal(click(),true);
    await settle();
    const dialog = w.document.querySelector('dialog');
    assert.equal(dialog.querySelector('iframe').src,'blob:studio-attachment');
    assert.equal(blobs[0].type,'application/pdf');
    const download = dialog.querySelector('[data-studio-attachment-download]');
    assert.equal(download.getAttribute('href'),route);
    assert.equal(download.download,'Proofs.pdf');
    dialog.close();
    assert.equal(signal.aborted,true);
    assert.deepEqual(revoked,['blob:studio-attachment']);
});

test('photos and text open in the same attachment dialog with safe rendering', async t => {
    const photo = setup(t,'Reference.JPG',async () => ({ok:true,blob:async () => new Blob(['image'],{type:'image/jpeg'})}));
    assert.equal(photo.click(),true);
    await settle();
    assert.equal(photo.w.document.querySelector('dialog img').alt,'Reference.JPG');
    const content = '<img src=x onerror=alert(1)>';
    const note = setup(t,'Notes.txt',async () => ({ok:true,blob:async () => new Blob([content],{type:'text/plain'})}));
    assert.equal(note.click(),true);
    await settle();
    assert.equal(note.w.document.querySelector('dialog pre').textContent,content);
    assert.equal(note.w.document.querySelector('dialog img'),null);
});

test('unsupported types keep the download link and failed previews do not download automatically', async t => {
    const unsupported = setup(t,'Archive.zip',()=>assert.fail('unsupported file should not be fetched'));
    assert.equal(unsupported.click(),false);
    assert.equal(unsupported.w.document.querySelector('dialog'),null);
    const setupResponse = (read, options) => setup(t,'Proofs.pdf',read,options);
    for (const preview of [
        setupResponse(async () => ({ok:false,status:403})),
        setupResponse(async () => ({ok:true,blob:async () => new Blob(['<html>'],{type:'text/html'})})),
        setupResponse(()=>assert.fail('unsupported browser should not fetch a PDF'),{pdfViewer:false})
    ]) {
        assert.equal(preview.click(),true);
        await settle();
        assert.equal(preview.w.document.querySelector('iframe'),null);
        assert.equal(preview.w.document.querySelector('[role=alert]').hidden,false);
        assert.equal(preview.w.document.querySelector('[data-studio-attachment-download]').download,'Proofs.pdf');
    }
});

test('closing while loading prevents late preview data from creating a URL', async t => {
    let finish;
    const request = new Promise(resolve => { finish = resolve; });
    const {w,click,blobs} = setup(t,'Reference.png',()=>request);
    assert.equal(click(),true);
    w.document.querySelector('dialog').close();
    finish({ok:true,blob:async () => new Blob(['image'],{type:'image/png'})});
    await settle();
    assert.deepEqual(blobs,[]);
});
