import { sendGalleryArchive, sendGalleryPhoto } from './gallery-delivery.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function serveGalleryCommerce({req,res,url,route,user,eligible,openPhoto,exchange,readBody,json}) {
  const [, order, operation] = route;
  if (order && !uuid.test(order)) { json(res,404,{message:'Gallery order not found.'}); return; }
  const exchangeId = url.searchParams.get('exchange');

  if (req.method === 'GET' && operation === 'download') {
    const version = url.searchParams.get('version');
    if (version !== null && (!uuid.test(version) || !eligible(version))) {
      json(res,404,{message:'Photograph not found.'}); return;
    }
    const result = await exchange('downloads', { orderId: order, version }, exchangeId);
    if (result.status !== 200) {
      json(res, result.status, result.body, result.status === 202 ? {'Retry-After':'3'} : {});
      return;
    }
    const versions = result.body.versions;
    if (!Array.isArray(versions) || versions.length > 50 || versions.some(id => !uuid.test(id)) ||
        new Set(versions).size !== versions.length) {
      json(res,503,{message:'This purchase download is unavailable.'});return;
    }
    const approved = versions.filter(id => (!version || id === version) && eligible(id));
    if (!approved.length) { json(res,403,{message:'This purchase download is unavailable.'});return; }
    const authorizedUntil = Date.parse(result.body.authorizedUntil);
    const open = async id => {
      if (!approved.includes(id) || !(authorizedUntil > Date.now()) || !eligible(id)) return null;
      const photo = await openPhoto(id);
      if (!(authorizedUntil > Date.now()) || !eligible(id)) {
        photo?.stream?.destroy();
        return null;
      }
      return photo;
    };
    if (approved.length === 1) {
      const photo = await open(approved[0]);
      if (!photo) { json(res,403,{message:'This photograph is unavailable.'});return; }
      await sendGalleryPhoto(res,photo);
    } else {
      await sendGalleryArchive(res,approved,'Bryans-Gallery-Purchase.zip',open);
    }
    return;
  }

  let result;
  if (!operation && req.method === 'GET' && (route[0] === '/store' || order))
    result = await exchange(order ? 'order' : 'view', order ? { orderId: order } : {}, exchangeId);
  else if (req.method === 'POST' && !order && route[0] === '/store/orders') {
    let cart;
    try { cart = JSON.parse((await readBody(req,32768)).toString()); }
    catch (error) {
      if (error.status) throw error;
      json(res,400,{message:'Supply a valid cart.'});return;
    }
    if (!cart || typeof cart !== 'object' || Array.isArray(cart) || !uuid.test(cart.id) || !user.email) {
      json(res,400,{message:'A linked account with a contact email and a valid cart is required.'});return;
    }
    result = await exchange('cart', { id: cart.id, lines: cart.lines, delivery: cart.delivery, email: user.email }, exchangeId);
  } else if (req.method === 'POST' && order && ['payment','reconcile'].includes(operation))
    result = await exchange(operation, { orderId: order }, exchangeId);
  else { json(res,405,{message:'Method not allowed.'});return; }

  if (!eligible()) { json(res,404,{message:'Gallery unavailable.'});return; }
  json(res,result.status,result.body,result.status === 202 ? {'Retry-After':'3'} : {});
}
