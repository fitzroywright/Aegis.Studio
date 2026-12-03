const genericView=document.getElementById('genericView'),conversationView=document.getElementById('conversationView');
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=value=>new Intl.NumberFormat('en-JM',{style:'currency',currency:'JMD'}).format(Number(value||0));
function studioFinancials(job){const e=job.financialEvents||[];const charges=e.filter(x=>/^(charge|adjustment|discount|POS Sale|POS Refund)$/i.test(x.kind)).reduce((n,x)=>n+Number(x.amount),0),received=e.filter(x=>/^(payment|paymentconfirmation|deposit|refund|reversal|POS Sale|POS Refund)$/i.test(x.kind)).reduce((n,x)=>n+Number(x.amount),0);return {charges,received,balance:Math.max(0,charges-received)};}
let posLaunch=null;
async function json(url,options={}){const headers=new Headers(options.headers||{});if(posLaunch)headers.set('X-Studio-Pos-Launch',posLaunch.token);const r=await fetch(url,{...options,headers});if(!r.ok){let e;try{e=await r.json();}catch{}throw Object.assign(Error(e?.error||`Operation failed (${r.status}).`),{status:r.status});}return r.status===204?null:r.json();}
function showFrontDesk(){window.close();}
function posCompleted(){window.opener?.postMessage({type:'studio-pos-completed',jobId:posLaunch.jobId},location.origin);}
window.addEventListener('DOMContentLoaded',async()=>{try{
    const token=new URLSearchParams(location.search).get('launch');if(!token)throw Error('Start a financial action from Front Desk.');
    posLaunch=await json('/api/frontdesk/pos/launch/'+encodeURIComponent(token));document.getElementById('posOperationTitle').textContent=posLaunch.action.replace(/([a-z])([A-Z])/g,'$1 $2');
    if(posLaunch.action==='NewSale')throw Error('Open New Sale from the Front Desk page.');
    if(posLaunch.action==='TakePayment'){
        genericView.innerHTML='';
        openPosBalancePayment(posLaunch.jobId,posLaunch);
    }else if(posLaunch.action==='ViewReceipt'){genericView.innerHTML='<p>Receipt</p>';await showPosReceipt(posLaunch.saleId);}
    else if(posLaunch.action==='IssueRefund'){genericView.innerHTML='<h2>Request refund</h2><p>Submit the selected transaction for managerial approval.</p><button class="primary" id="refund">Request refund</button><p role="alert"></p>';document.getElementById('refund').onclick=async()=>{try{await refundPosSale(posLaunch.saleId);}catch(e){genericView.querySelector('[role=alert]').textContent=e.message;}};document.getElementById('refund').click();}
}catch(error){genericView.innerHTML=`<p role="alert">${esc(error.message)}</p>`;}});
