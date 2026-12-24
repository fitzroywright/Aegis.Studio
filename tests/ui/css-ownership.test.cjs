const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),css=require('css-tree');
const root=path.resolve(__dirname,'../../Aegis.Studio.Web/wwwroot');
test('shared and page CSS have one declaration for each selector, property and responsive scope',()=>{
 for(const file of ['studio.css','css/pages/media-review.css','css/pages/session-plan.css','css/pages/session-plan-templates.css','css/pages/frontdesk-filters.css']){
 const ast=css.parse(fs.readFileSync(path.join(root,file),'utf8')),seen=new Set();
 function visit(list,scope=[]){list.forEach(node=>{
  if(node.type==='Atrule'&&node.block&&!/keyframes|font-face|property/.test(node.name))visit(node.block.children,[...scope,node.name+':'+(node.prelude?css.generate(node.prelude):'')]);
  if(node.type!=='Rule'||node.prelude.type!=='SelectorList')return;
  node.prelude.children.forEach(selector=>node.block.children.forEach(d=>{
   if(d.type!=='Declaration')return;
   const key=[scope.join('|'),css.generate(selector),d.property].join('\0');
   assert.equal(seen.has(key),false,'Edit the owning CSS rule instead of appending an override: '+css.generate(selector)+' / '+d.property);seen.add(key);
  }));
 });}
 visit(ast.children);
 }
});
test('retired inbox filter rail and obsolete Media controls have no presentation rules',()=>{
 const source=fs.readFileSync(path.join(root,'studio.css'),'utf8');
 assert.doesNotMatch(source,/\.studio-inbox-(?:filters|job-filters|table)(?![\w-])|\.studio-media-(?:destinations|upload-heading)(?![\w-])|\.studio-shared-(?:page-heading|heading-copy|heading-trail)(?![\w-])/);
 assert.match(fs.readFileSync(path.join(root,'css/pages/messages.css'),'utf8'),/\.studio-inbox-table-wrap/);assert.match(fs.readFileSync(path.join(root,'css/pages/media-review.css'),'utf8'),/\.studio-media-upload-actions/);assert.doesNotMatch(source,/\.studio-media-page|\.studio-inbox-center/);
});

test('grid row highlight and motion have one shared stylesheet owner',()=>{
 const row=/mw-today-job-row|workspace-wow-(?:row|main)|fd-speedbump-row|studio-inbox-message-row|pipeline-timeline-row|job-row|op-link-row|task-card|pos-catalog-item|studio-speedbump-row|mw-(?:status|session|task|pipeline|message|quick-link)-row|sj-table.*data-sj-job|commercial-grid.*tr/;
 for(const file of ['studio.css','css/pages/jobs-page.css','css/pages/commercial.css','css/pages/pos.css']){
  const ast=css.parse(fs.readFileSync(path.join(root,file),'utf8'));
  css.walk(ast,node=>{if(node.type!=='Rule')return;const selector=css.generate(node.prelude);if(!row.test(selector)||!/:hover|:focus-visible|:active/.test(selector))return;
   node.block.children.forEach(d=>{if(d.type==='Declaration')assert.equal(/^(background|background-color|transform|box-shadow|outline|outline-offset)$/.test(d.property),false,file+' must delegate row interaction to studio-rows.css: '+selector+' / '+d.property);});
  });
 }
 const rules=fs.readFileSync(path.join(root,'css/components/studio-rows.css'),'utf8');assert.match(rules,/--studio-row-highlight:#fff6df/);assert.match(rules,/prefers-reduced-motion:reduce/);assert.match(rules,/transform:none/);
});

test('Production filter and Overview styles each have one owning declaration',()=>{
 const ast=css.parse(fs.readFileSync(path.join(root,'css/components/studio-page.css'),'utf8'));
 const expected=new Map([
  ['.production-board-filters',['background','color','border','padding']],
  [css.generate(css.parse('.production-board-filters>input[type=search]',{context:'selectorList'})),['background','color','height','font-size']],
  ['.production-board-filters>select',['background','color','height','font-size']],
  [':is(.production-overview-entries,.production-attention-entries) .workload-indicator',['height','font-size','font-weight','padding']],
  [':is(.production-overview-entries,.production-attention-entries) .workload-indicator strong',['font-size','font-weight']]
 ]);
 const found=new Map([...expected.keys()].map(selector=>[selector,0]));
 ast.children.forEach(node=>{
  if(node.type!=='Rule')return;
  const selector=css.generate(node.prelude);
  if(!expected.has(selector))return;
  found.set(selector,found.get(selector)+1);
  const declarations=new Map();
  node.block.children.forEach(d=>{
   if(d.type!=='Declaration'||!expected.get(selector).includes(d.property))return;
   declarations.set(d.property,(declarations.get(d.property)||0)+1);
  });
  for(const property of expected.get(selector))assert.equal(declarations.get(property),1,selector+' must own one '+property+' declaration');
 });
 for(const [selector,count] of found)assert.equal(count,1,'Expected one owning rule for '+selector);
});


test('ordinary Studio components do not use thick leading-edge accent stripes',()=>{
 const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
 const files=[...html.matchAll(/<link\s+rel="stylesheet"\s+href="\/([^"?]+)/g)].map(m=>m[1]);
 assert.ok(files.length>=40);
 const exceptions=new Set(['.quoted-history pre','[data-studio-error-kind]:not(:empty)']);
 for(const file of files){
  const ast=css.parse(fs.readFileSync(path.join(root,file),'utf8'));
  css.walk(ast,node=>{
   if(node.type!=='Rule')return;
   const selector=css.generate(node.prelude);
   if(exceptions.has(selector))return;
   node.block.children.forEach(d=>{
    if(d.type!=='Declaration')return;
    const value=css.generate(d.value);
    if(/^(border-left|border-inline-start)(-width)?$/.test(d.property))
     assert.doesNotMatch(value,/^[2-9]\d*px\b/,file+' '+selector);
    if(d.property==='box-shadow')
     assert.doesNotMatch(value,/\binset\s+[2-9]\d*px\s+0(?:px)?(?:\s|$)/,file+' '+selector);
   });
  });
 }
 const rows=fs.readFileSync(path.join(root,'css/components/studio-rows.css'),'utf8');
 assert.match(rows,/outline:2px solid var\(--studio-row-focus\)/);
 const notifications=fs.readFileSync(path.join(root,'css/pages/notifications.css'),'utf8');
 assert.match(notifications,/\.notification-row\.is-unread \.notification-meta::before\{[^}]*border-radius:50%/);
});
