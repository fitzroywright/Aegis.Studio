const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{JSDOM}=require('jsdom');
const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
const application=fs.readFileSync(path.join(root,'app.js'),'utf8');
const requestHelper=application.slice(application.indexOf('async function studioResponseError('),application.indexOf('let workspaceLoadPromise'));

for(const status of [401,403])test('API denial retains HTTP '+status+' for revocation-aware consumers',async t=>{
 const dom=new JSDOM(fs.readFileSync(path.join(root,'index.html'),'utf8'),{url:'https://studio.test',runScripts:'outside-only'}),w=dom.window;t.after(()=>w.close());
 w.fetch=async()=>({ok:false,status,json:async()=>({error:'Access unavailable'})});
 w.eval(requestHelper);
 await assert.rejects(()=>w.json('/api/jobs'),error=>error.status===status&&error.message==='Access unavailable');
});

test('a structured gallery failure keeps its remedy and shows only allowlisted administrator diagnostics',async t=>{
 const dom=new JSDOM('<form><input value="unsaved receipt"><div role="alert"></div></form>',
  {url:'https://studio.test',runScripts:'outside-only'}),w=dom.window;t.after(()=>w.close());
 w.eval(requestHelper);
 w.eval(fs.readFileSync(path.join(root,'studio-dialog.js'),'utf8'));
 const body={kind:'system',code:'gallery_reference_version',error:'Studio could not open the gallery preview.',
  nextStep:'Ask a Studio administrator to deploy the matching Public Site release.',referenceId:'req-123',
  retryable:false,administratorRequired:true,
  diagnostics:{code:'gallery_reference_version',status:502,referenceId:'req-123',stack:'private stack'}};
 w.fetch=async()=>({ok:false,status:502,headers:new Map([['content-type','application/problem+json']]),json:async()=>body});
 const output=w.document.querySelector('[role=alert]');
 await assert.rejects(()=>w.json('/api/frontdesk/gallery'),error=>{
  w.studioReportError(output,error);
  return error.code==='gallery_reference_version'&&!error.retryable;
 });
 assert.match(output.textContent,/deploy the matching Public Site release/);
 assert.match(output.querySelector('details').textContent,/HTTP 502/);
 assert.doesNotMatch(output.textContent,/private stack|Please retry/);
 assert.equal(w.document.querySelector('input').value,'unsaved receipt');

 body.diagnostics=null;
 await assert.rejects(()=>w.json('/api/frontdesk/gallery'),error=>{w.studioReportError(output,error);return true;});
 assert.equal(output.querySelector('details'),null);
});

test('an unstructured gateway failure does not display the gateway response',async t=>{
 const dom=new JSDOM('',{url:'https://studio.test',runScripts:'outside-only'}),w=dom.window;t.after(()=>w.close());
 w.eval(requestHelper);
 w.fetch=async()=>({ok:false,status:503,headers:new Map(),json:async()=>({error:'Private gateway information'})});
 await assert.rejects(()=>w.json('/api/pos/sales',{method:'POST'}),error=>
  error.kind==='system'&&/Check the record/.test(error.message)&&!/Private gateway/.test(error.message));
});
