import { sendGalleryArchive, sendGalleryPhoto } from './gallery-delivery.mjs';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function serveGalleryCommerce({req,res,url,route,publication,user,eligible,openPhoto,studio,readBody,json}) {
  const base='/api/public/v1/gallery-commerce/'+publication+'/'+user.clientId;
  const [,order,operation]=route;
  if(order&&!uuid.test(order)){json(res,404,{message:'Gallery order not found.'});return;}
  const purchase=order?'/orders/'+order:'';

  if(req.method==='GET'&&operation==='download'){
    const requested=url.searchParams.get('version');
    if(requested!==null&&(!uuid.test(requested)||!eligible(requested))){
      json(res,404,{message:'Photograph not found.'});return;
    }
    async function versions(version) {
      const path=base+purchase+'/downloads'+(version?'?version='+encodeURIComponent(version):'');
      const response=await studio(path);
      if(!response.ok)return {status:response.status, ids:[]};
      const data=await response.json();
      if(!Array.isArray(data.versions)||data.versions.length>50||data.versions.some(id=>!uuid.test(id))||
          new Set(data.versions).size!==data.versions.length)return {status:503,ids:[]};
      return {status:200,ids:data.versions.filter(id=>(!version||id===version)&&eligible(id))};
    }
    const approved=await versions(requested);
    if(!approved.ids.length){
      json(res,approved.status===200?403:approved.status,{message:'This purchase download is unavailable.'});return;
    }
    const open=async version=>{
      if(!eligible(version)||!(await versions(version)).ids.includes(version))return null;
      const photo=await openPhoto(version);
      if(!eligible(version)){
        photo?.stream?.destroy();
        return null;
      }
      return photo;
    };
    if(approved.ids.length===1){
      const photo=await open(approved.ids[0]);
      if(!photo){json(res,403,{message:'This photograph is unavailable.'});return;}
      await sendGalleryPhoto(res,photo);
    }else await sendGalleryArchive(res,approved.ids,'Bryans-Gallery-Purchase.zip',open);
    return;
  }

  let response;
  if(!operation&&req.method==='GET'&&(route[0]==='/store'||order))
    response=await studio(base+(purchase||'/'));
  else if(req.method==='POST'&&!order&&route[0]==='/store/orders'){
    const body=JSON.parse((await readBody(req,32768)).toString());
    if(!body||typeof body!=='object'||Array.isArray(body)||!user.email){
      json(res,400,{message:'A linked account with a contact email and a valid cart is required.'});return;
    }
    response=await studio(base+'/orders','POST',Buffer.from(JSON.stringify({
      id:body.id,lines:body.lines,delivery:body.delivery,email:user.email
    })));
  }else if(req.method==='POST'&&order&&['payment','reconcile'].includes(operation))
    response=await studio(base+purchase+'/'+operation,'POST',Buffer.from('{}'));
  else {json(res,405,{message:'Method not allowed.'});return;}
  if(!eligible()){json(res,404,{message:'Gallery unavailable.'});return;}
  if(!response.ok){
    const retryAfter=response.headers.get('Retry-After');
    const details=await response.json().catch(()=>({}));
    json(res,response.status,{message:details.message||'The gallery store is unavailable.'},
      retryAfter?{'Retry-After':retryAfter}:{});
    return;
  }
  json(res,response.status,await response.json());
}
