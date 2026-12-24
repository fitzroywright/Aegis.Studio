const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');

const chrome = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(path => path && existsSync(path));
const studio = resolve(__dirname, '../../Aegis.Studio.Web/wwwroot');
const composePage = `<!doctype html><button type="button">Send via WhatsApp</button>
<script>
window.esc = String;
window.json = async (url, request) => {
    if (!request && url.endsWith('?originConversationId=email-fixture'))
        return {number:'+18765550101', senders:[{phoneNumberId:'100',label:'Studio'}]};
    const input = JSON.parse(request.body);
    if (input.originConversationId !== 'email-fixture' || input.number !== '+18765550101' || input.phoneNumberId !== '100')
        throw Error('Incorrect WhatsApp recipient or origin');
    return {conversationId:'whatsapp-fixture'};
};
</script>
<script src="/studio-dialog.js"></script><script src="/studio-whatsapp-reply.js"></script>
<script>
const button = document.querySelector('button');
button.onclick = () => StudioWhatsAppReply.compose({originConversationId:'email-fixture'}, id => {
    document.body.dataset.opened = id;
});
async function exercise() {
    const open = async () => {
        await button.onclick();
        return document.querySelector('dialog form');
    };
    const close = (form, action) => new Promise(resolve => {
        form.closest('dialog').addEventListener('close', resolve, {once:true});
        action();
    });
    const first = await open();
    if (!first?.elements.number.readOnly || first.elements.number.value !== '+18765550101')
        throw Error('Expected a saved customer phone');
    await close(first, () => first.querySelector('[data-studio-dialog-cancel]').click());
    if (document.querySelector('dialog') || document.body.dataset.opened)
        throw Error('Cancel should close the dialog without starting WhatsApp');
    const second = await open();
    await close(second, () => second.requestSubmit());
    if (document.querySelector('dialog') || document.body.dataset.opened !== 'whatsapp-fixture')
        throw Error('Expected the WhatsApp conversation to open');
    document.body.dataset.result = 'passed';
}
exercise().catch(error => { document.body.dataset.result = error.message; });
</script>`;

test('Chrome confirms the customer phone and opens WhatsApp separately from an email',
    {skip: !chrome && 'Set CHROME_BIN to run the WhatsApp browser test.', timeout: 25000}, async t => {
    const profile = await mkdtemp(join(tmpdir(), 'studio-whatsapp-chrome-'));
    const server = createServer(async (request, response) => {
        if (request.url === '/')
            return response.writeHead(200, {'Content-Type':'text/html'}).end(composePage);
        if (['/studio-dialog.js','/studio-whatsapp-reply.js'].includes(request.url))
            return response.writeHead(200, {'Content-Type':'application/javascript'}).end(await readFile(join(studio, request.url)));
        response.writeHead(404).end();
    });
    await new Promise((done, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', done);
    });
    const browser = spawn(chrome, ['--headless','--disable-gpu','--disable-background-networking','--no-first-run',
        ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), '--user-data-dir=' + profile,
        '--dump-dom','--virtual-time-budget=4000', 'http://127.0.0.1:' + server.address().port]);
    t.after(async () => {
        browser.kill();
        await new Promise(done => server.close(done));
        await rm(profile, {recursive:true, force:true, maxRetries:5, retryDelay:50});
    });
    let output = '', errors = '';
    browser.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    browser.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    const code = await new Promise((done, reject) => {
        browser.once('error', reject);
        browser.once('close', done);
    });
    assert.equal(code, 0, errors);
    assert.equal(output.match(/<body[^>]*data-result="([^"]+)"/)?.[1], 'passed');
});
