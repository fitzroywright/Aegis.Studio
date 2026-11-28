const genericView=document.getElementById('genericView'),conversationView=document.getElementById('conversationView');
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=value=>new Intl.NumberFormat('en-JM',{style:'currency',currency:'JMD'}).format(Number(value||0));
function studioFinancials(job){const e=job.financialEvents||[];const charges=e.filter(x=>/^(charge|adjustment|discount|POS Sale|POS Refund)$/i.test(x.kind)).reduce((n,x)=>n+Number(x.amount),0),received=e.filter(x=>/^(payment|deposit|refund|reversal|POS Sale|POS Refund)$/i.test(x.kind)).reduce((n,x)=>n+Number(x.amount),0);return {charges,received,balance:Math.max(0,charges-received)};}
let posLaunch=null;
function studioDialog(title,body){const d=document.createElement('dialog');d.innerHTML=`<header><h2>${esc(title)}</h2><button type="button" data-close>Close</button></header>${body}`;document.body.append(d);d.querySelector('[data-close]').onclick=()=>d.close();d.addEventListener('close',()=>d.remove(),{once:true});d.showModal();return d;}

async function json(url,options={}){const headers=new Headers(options.headers||{});if(posLaunch)headers.set('X-Studio-Pos-Launch',posLaunch.token);const r=await fetch(url,{...options,headers});if(!r.ok){let e;try{e=await r.json();}catch{}throw Error(e?.error||`Operation failed (${r.status}).`);}return r.status===204?null:r.json();}
function showFrontDesk(){window.close();}
function posCompleted(){window.studioPosDirty=false;sessionStorage.removeItem('studio-pos-draft:'+posLaunch.token);window.opener?.postMessage({type:'studio-pos-completed',jobId:posLaunch.jobId},location.origin);}
window.addEventListener('beforeunload',e=>{if(window.studioPosDirty){e.preventDefault();e.returnValue='';}});
function persistPosWindowDraft(){if(!posLaunch)return;window.studioPosDirty=posDraftLines.length>0||posDraftTenders.length>0;sessionStorage.setItem('studio-pos-draft:'+posLaunch.token,JSON.stringify({lines:posDraftLines,tenders:posDraftTenders,clientRequestId:posClientRequestId,createdSale:posCreatedSale}));}
window.addEventListener('DOMContentLoaded',async()=>{try{
    const token=new URLSearchParams(location.search).get('launch');if(!token)throw Error('Start a financial action from Front Desk.');
    posLaunch=await json('/api/frontdesk/pos/launch/'+encodeURIComponent(token));document.getElementById('posOperationTitle').textContent=posLaunch.action.replace(/([a-z])([A-Z])/g,'$1 $2');
    if(['NewSale','TakePayment'].includes(posLaunch.action)){
        const saved=sessionStorage.getItem('studio-pos-draft:'+posLaunch.token);await openPosTransaction(posLaunch.jobId,posLaunch.action==='TakePayment');
        if(saved){const state=JSON.parse(saved);posDraftLines=state.lines;posDraftTenders=state.tenders;posClientRequestId=state.clientRequestId;posCreatedSale=state.createdSale;renderPosDraft();}
        if(posLaunch.action==='NewSale'&&!saved){const agreement=await json(`/api/jobs/${posLaunch.jobId}/commercial/agreement`);posDraftLines=agreement.filter(a=>!a.saleLineId).map(a=>({agreementId:a.id,catalogItemId:a.catalogItemId,description:a.name,code:posCatalog.find(p=>p.id===a.catalogItemId)?.code||'',quantity:a.quantity,unitPrice:a.unitPrice,specifications:a.specifications}));renderPosDraft();}
    }else if(posLaunch.action==='ViewReceipt'){genericView.innerHTML='<p>Receipt</p>';await showPosReceipt(posLaunch.saleId);}
    else if(posLaunch.action==='IssueRefund'){posJobId=posLaunch.jobId;genericView.innerHTML='<h2>Issue Refund</h2><p>Refund the selected transaction.</p><button class="primary" id="refund">Issue Refund</button><p role="alert"></p>';document.getElementById('refund').onclick=async()=>{try{await refundPosSale(posLaunch.saleId);}catch(e){genericView.querySelector('[role=alert]').textContent=e.message;}};document.getElementById('refund').click();}
    else if(posLaunch.action==='CloseRegister'){
        const register=await json('/api/pos/register/open/StudioWeb');genericView.innerHTML=`<h2>Close Register</h2><form class="commercial-form"><label>Counted cash<input name="cash" type="number" min="0" step=".01" required></label><label>Reconciliation note<textarea name="note"></textarea></label><button class="primary">Close Register</button><p role="alert"></p></form>`;genericView.querySelector('form').oninput=()=>{window.studioPosDirty=true;};genericView.querySelector('form').onsubmit=async e=>{e.preventDefault();try{await json(`/api/pos/register/${register.id}/close`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({countedCash:Number(e.target.elements.cash.value),note:e.target.elements.note.value})});posCompleted();genericView.innerHTML='<h2>Register closed</h2>';}catch(error){genericView.querySelector('[role=alert]').textContent=error.message;}};
    }
}catch(error){genericView.innerHTML=`<p role="alert">${esc(error.message)}</p>`;}});
