const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
test('Job Details registers one workflow renderer before consumers load',()=>{
 const context=vm.createContext({window:{StudioGraph:{esc:String},addEventListener(){}},document:{addEventListener(){}}});
 new vm.Script(fs.readFileSync(path.join(root,'job-details.js'),'utf8'),{filename:'job-details.js'}).runInContext(context);
 assert.equal(typeof context.window.StudioJobDetails.media,'function');
 new vm.Script(fs.readFileSync(path.join(root,'studio-next-actions.js'),'utf8'),{filename:'studio-next-actions.js'}).runInContext(context);
 assert.equal(typeof context.window.StudioNextActions.mount,'function');
 assert.equal(typeof context.window.StudioNextActions.activate,'function');
 assert.equal(context.window.StudioJobDetails.nextActionLink,undefined);
 assert.equal(context.window.StudioJobDetails.compact,undefined);
 assert.equal(context.window.StudioJobDetails.workflow,undefined);
});


test('finished-work review shows the exact submitted versions and recovers an unavailable thumbnail',async t=>{
 const {JSDOM}=require('jsdom');
 const dom=new JSDOM('<section></section>',{url:'https://studio.test',runScripts:'outside-only'});
 const w=dom.window,host=w.document.querySelector('section');
 t.after(()=>w.close());
 w.json=async()=>({data:{stage:'Awaiting Approval'},finishedSubmission:Array.from({length:40},(_,i)=>({versionId:'v-'+(i+1)}))});
 w.eval(fs.readFileSync(path.join(root,'job-details.js'),'utf8'));
 t.after(w.StudioJobDetails.mountFinishedWork(host,{id:'carter-event'},()=>true));
 await new Promise(setImmediate);
 const photos=host.querySelectorAll('[data-finished-content] img');
 assert.equal(photos.length,40);
 assert.equal(photos[0].getAttribute('src'),'/api/jobs/carter-event/versions/by-id/v-1/preview?size=thumbnail');
 assert.equal(photos[0].closest('a').getAttribute('href'),'/api/jobs/carter-event/versions/by-id/v-1/preview');
 assert.equal(photos[39].alt,'Submitted photograph 40');
 assert.ok(photos[39].closest('details'));
 photos[0].dispatchEvent(new w.Event('error'));
 assert.match(photos[0].src,/v-1\/preview\/fallback$/);
 photos[0].dispatchEvent(new w.Event('error'));
 assert.equal(photos[0].hidden,true);
 assert.equal(photos[0].nextElementSibling.hidden,false);
 const original=photos[0].closest('li').querySelector('[data-submitted-original]');
 assert.equal(original.hidden,false);
 assert.match(original.href,/v-1\/content$/);
});
