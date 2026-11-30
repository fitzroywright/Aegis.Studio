(() => {
 const root=window;
 const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Jamaica'}).format(new Date());
 const stamp=v=>v?new Date(v).toLocaleString('en-JM',{timeZone:'America/Jamaica',dateStyle:'medium',timeStyle:'short'}):'—';
 const value=v=>v==null?'—':esc(money(v));
 let day=today(),selected='',revision=0;
 const live=()=>document.body.dataset.studioView==='register';
 const write=async(url,body)=>{
  const launch=await authorizeFrontDeskPos('CloseRegister',{});
  return json(url,{method:'POST',headers:{'Content-Type':'application/json','X-Studio-Pos-Launch':launch.token},body:JSON.stringify(body)});
 };
 function openDialog(){
  const d=studioDialog('Open register','<form class="subject-form"><label>Register<input value="StudioWeb" readonly></label><label>Opening float (JMD)<input name="float" type="number" min="0" max="999999999" step=".01" required autofocus></label><p role="alert"></p><button class="primary" type="submit">Open register</button></form>');
  const f=d.querySelector('form');
  f.onsubmit=async e=>{e.preventDefault();const b=f.querySelector('button');b.disabled=true;try{const s=await write('/api/pos/register/open',{terminalId:'StudioWeb',openingFloat:Number(f.elements.float.value)});selected=s.id;day=today();d.close();if(live())await render();}catch(error){f.querySelector('[role=alert]').textContent=error.message;b.disabled=false;}};
 }
 function countDialog(s,manager){
  const d=studioDialog('Count cash','<form class="subject-form"><p>Enter your physical cash count before reviewing the POS reconciliation.</p><label>Counted cash (JMD)<input name="cash" type="number" min="0" step=".01" required autofocus></label><p role="alert"></p><button class="primary" type="submit">Review count</button></form>');
  const f=d.querySelector('form');
  f.onsubmit=async e=>{e.preventDefault();const b=f.querySelector('button');b.disabled=true;try{
   const snapshot=await json('/api/pos/register/'+s.id+'/reconciliation');
   const count=Number(f.elements.cash.value),variance=Math.round((count-Number(snapshot.expectedCash))*100)/100;
   d.close();
   const review=studioDialog('Register reconciliation','<form class="subject-form"><p>POS tenders only. Booking deposits and other cash movements may be excluded. This is a preliminary comparison, not a complete cash reconciliation.</p><dl class="fd-money"><div><dt>Expected (POS only)</dt><dd>'+value(snapshot.expectedCash)+'</dd></div><div><dt>Counted</dt><dd>'+value(count)+'</dd></div><div><dt>Variance (POS only)</dt><dd>'+value(variance)+'</dd></div></dl><p>Final closing from this screen is unavailable until all cash flows are attributed to register sessions.</p><button class="action" type="button" data-done>Done</button></form>');
   review.querySelector('[data-done]').onclick=()=>review.close();
  }catch(error){f.querySelector('[role=alert]').textContent=error.message;b.disabled=false;}};
 }
 async function render(){
  const run=++revision;
  conversationView.classList.add('hidden');genericView.classList.remove('hidden');
  genericView.innerHTML='<p role="status">Loading register sessions…</p>';
  const data=await json('/api/pos/register/sessions?date='+encodeURIComponent(day));
  if(run!==revision||!live())return;
  const sessions=data.sessions||[];
  if(!sessions.some(s=>s.id===selected))selected=(sessions.find(s=>!s.closedAtUtc)||sessions[0])?.id||'';
  const paint=()=>{
   const s=sessions.find(x=>x.id===selected);
   genericView.innerHTML='<section class="fd-reception fd-unified-work" aria-label="Register"><div class="fd-service-desk"><section class="fd-appointment-list"><header class="fd-grid-toolbar"><div class="fd-new-actions"><button type="button" class="primary" data-open '+(data.terminalOpen?'disabled':'')+'>Open register</button><button type="button" class="action" data-refresh>Refresh</button><button type="button" class="action" data-transactions>Transactions</button></div><label>Business date <input type="date" data-day value="'+esc(day)+'"></label></header><div class="fd-appointment-scroll"><table class="fd-next-table"><thead><tr><th>Register</th><th>Cashier</th><th>Opened</th><th>Opening float</th><th>Closed</th><th>Variance</th><th>Status</th></tr></thead><tbody>'+sessions.map(x=>'<tr tabindex="0" aria-selected="'+(x.id===selected)+'" data-session="'+esc(x.id)+'"><td><strong>'+esc(x.terminalId)+'</strong></td><td>'+esc(x.cashierUserId)+'</td><td>'+esc(stamp(x.openedAtUtc))+'</td><td>'+value(x.openingFloat)+'</td><td>'+esc(stamp(x.closedAtUtc))+'</td><td>'+value(x.variance)+'</td><td>'+esc(x.status)+'</td></tr>').join('')+(sessions.length?'':'<tr><td colspan="7">No register sessions for this date.</td></tr>')+'</tbody></table></div></section><section class="fd-selected-request fd-context-panel" aria-label="Register details">'+(s?'<header class="fd-customer-heading"><div><h2>'+esc(s.terminalId)+'</h2><p>'+esc(s.status)+' · '+esc(s.cashierUserId)+'</p></div></header><section class="fd-context-section"><h3>Register session</h3><dl class="fd-context-facts"><div><dt>Opened</dt><dd>'+esc(stamp(s.openedAtUtc))+'</dd></div><div><dt>Opening float</dt><dd>'+value(s.openingFloat)+'</dd></div><div><dt>Closed</dt><dd>'+esc(stamp(s.closedAtUtc))+'</dd></div></dl></section><section class="fd-context-section"><h3>POS reconciliation</h3><p data-summary role="status">Loading tender summary…</p>'+(s.closedAtUtc?'':'<button class="primary" data-count>Count and reconcile</button>')+'<p class="muted">POS tender totals only. Booking deposits, cash movements and daily finalization are not yet supported by this reconciliation.</p></section>':'<section class="fd-context-section"><h3>Register status</h3><p>'+(data.terminalOpen?'Register is open under another cashier.':'No register is open.')+'</p></section>')+'</section></div></section>';
   const q=sel=>genericView.querySelector(sel);
   q('[data-open]').onclick=openDialog;q('[data-refresh]').onclick=()=>render().catch(e=>alert(e.message));
   q('[data-transactions]').onclick=()=>{studioReportActive.finance='completed';root.studioNavigate('finance');};
   q('[data-day]').onchange=e=>{day=e.target.value||today();selected='';render().catch(error=>alert(error.message));};
   genericView.querySelectorAll('[data-session]').forEach(row=>{const choose=()=>{selected=row.dataset.session;paint();};row.onclick=choose;row.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();choose();}};});
   if(s){const summary=q('[data-summary]');q('[data-count]')?.addEventListener('click',()=>countDialog(s,data.canManage));
    json('/api/pos/register/'+s.id+'/reconciliation').then(r=>{if(!summary.isConnected)return;summary.outerHTML='<dl class="fd-money"><div><dt>POS tenders</dt><dd>'+value(r.grossSales)+'</dd></div><div><dt>POS refunds</dt><dd>'+value(r.refundTotal)+'</dd></div>'+(s.closedAtUtc?'<div><dt>Expected cash (POS only)</dt><dd>'+value(s.expectedCash)+'</dd></div><div><dt>Counted</dt><dd>'+value(s.countedCash)+'</dd></div><div><dt>Variance</dt><dd>'+value(s.variance)+'</dd></div>':'')+'</dl>';}).catch(error=>{if(summary.isConnected)summary.textContent=error.message;});
   }
  };paint();
 }
 root.StudioRegister={render};
})();
