import { createIntakeApi } from './intake-api.mjs';
import { galleryIsAvailable } from './intake-store.mjs';
import { ClientAuthentication } from './client-auth.mjs';
import http from 'node:http';
import { sendGalleryArchive } from './gallery-delivery.mjs';
import { serveGalleryCommerce } from './gallery-commerce.mjs';
import { pipeline } from 'node:stream/promises';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('./public/', import.meta.url);
export function sign(secret, method, path, timestamp, nonce, body, key = '') {
  const digest = createHash('sha256').update(body).digest('hex');
  return createHmac('sha256', secret).update([method.toUpperCase(), path, timestamp, nonce, digest, key].join('\n')).digest('hex');
}
function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(JSON.stringify(value));
}
async function readBody(req, limit = 65536) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw Object.assign(new Error('Request is too large.'), { status: 413 }); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
function requireSameOrigin(req, url) {
  const origin = req.headers.origin;
  if (!origin || new URL(origin).host !== req.headers.host) throw Object.assign(new Error('Request origin was rejected.'), { status: 403 });
}
export function createServer(env = process.env) {
  const secret = env.SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error('Set SESSION_SECRET to at least 32 characters.');
  // The public site accepts contact-based requests, but will not authenticate
  // gallery viewers until a real, validated identity provider is configured.
  if(env.PUBLIC_DEMO_MODE==='true'||env.PUBLIC_REFERENCE_DEMO_MODE==='true')
    throw new Error('Mock gallery sign-in is removed.');
  const webHostname=String(env.PUBLIC_WEB_HOST||'web.bryanstudiosltd.com').toLowerCase();
  const apiHostname=String(env.PUBLIC_API_HOST||'api.bryanstudiosltd.com').toLowerCase();
  // Trust the validated Host header only. Never use X-Forwarded-Host to
  // construct OAuth redirects or to choose an authorization policy.
  const hostAllowlist=new Set((env.PUBLIC_ALLOWED_HOSTS||'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean));
  if(env.NODE_ENV==='production'&&!hostAllowlist.has(webHostname)||env.NODE_ENV==='production'&&!hostAllowlist.has(apiHostname))
    throw new Error('PUBLIC_ALLOWED_HOSTS must include both the web and API hostnames in production.');
  function hostname(req) {
    const raw=String(req.headers.host||'').toLowerCase();
    if(!raw||raw.includes('/')||raw.includes('\\')||raw.includes('@')||raw.includes(','))return null;
    try{
      const u=new URL('http://'+raw),host=u.hostname.toLowerCase();
      if(u.username||u.password||!host)return null;
      if(hostAllowlist.size)return hostAllowlist.has(host)?host:null;
      return env.NODE_ENV!=='production'&&['localhost','127.0.0.1','[::1]'].includes(host)?host:null;
    }catch{return null;}
  }
  function studioOrigin(name) {
    if (!env[name]) return null;
    const origin = new URL(env[name]);
    if (origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash ||
        (origin.protocol !== 'https:' && (origin.protocol !== 'http:' || env.NODE_ENV === 'production' ||
        !['localhost','127.0.0.1','[::1]'].includes(origin.hostname))))
      throw new Error(name + ' must be an HTTPS origin.');
    return origin;
  }
  const quotationApi = studioOrigin('STUDIO_QUOTATION_API_ORIGIN');
  const galleryApi = studioOrigin('STUDIO_GALLERY_API_ORIGIN');
  const galleryIntegration = env.STUDIO_GALLERY_API_CLIENT || '';
  const gallerySecret = env.STUDIO_GALLERY_API_SECRET || '';
  if (galleryApi && (!/^[A-Za-z0-9_-]{1,100}$/.test(galleryIntegration) || gallerySecret.length < 32))
    throw new Error('Configure a scoped Studio gallery credential with a secret of at least 32 characters.');

  const galleryCommerce = env.STUDIO_GALLERY_COMMERCE_ENABLED === 'true';
  if (galleryCommerce && (!galleryApi || env.NODE_ENV === 'production'))
    throw new Error('Gallery sandbox commerce requires an isolated site and a scoped Studio gallery connection.');

  const mockGallery = env.STUDIO_MOCK_GALLERY_PUBLICATION?.toLowerCase();
  if (mockGallery && (env.NODE_ENV === 'production' || !galleryApi || !/^[0-9a-f-]{36}$/.test(mockGallery)))
    throw new Error('Mock gallery checkout requires a non-production site, a demo publication and a scoped Studio credential.');

  async function studioGalleryRequest(path, method = 'GET', body = Buffer.alloc(0)) {
    const target = new URL(path, galleryApi);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = randomUUID();
    const signature = sign(gallerySecret, method, target.pathname + target.search, timestamp, nonce, body);
    const headers = {'X-Studio-Client':galleryIntegration, 'X-Studio-Timestamp':timestamp,
      'X-Studio-Nonce':nonce, 'X-Studio-Signature':signature};
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    return fetch(target, { method, headers, body: method === 'POST' ? body : undefined,
      redirect:'error', signal:AbortSignal.timeout(5000) });
  }

  async function authorizeDownload(publication, client, version) {
    if (!galleryApi) return false;
    const query = version ? '?version=' + encodeURIComponent(version) : '';
    const response = await studioGalleryRequest('/api/public/v1/gallery-downloads/' + publication + '/' + client + query);
    if (response.status === 403 || response.status === 404) return false;
    if (!response.ok) throw new Error('Studio gallery authorization is unavailable.');
    return (await response.json()).authorized === true;
  }

  async function syntheticDownload(original, hash) {
    if (!/^[0-9a-f]{64}$/.test(hash)) return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of original.stream ?? [original.content]) {
      size += chunk.length;
      if (size > 65536) return null;
      chunks.push(Buffer.from(chunk));
    }
    const bytes = Buffer.concat(chunks);
    return createHash('sha256').update(bytes).digest('hex') === hash ? bytes : null;
  }

  const intake=createIntakeApi(env,readBody,json);
  const clientAuth=new ClientAuthentication(env,intake.store);
  // Never enable authenticated client viewing in production without protected previews.
  if(env.NODE_ENV==='production'&&clientAuth.providers().length>0&&
     env.PUBLIC_WATERMARK_PROCESSING_ENABLED!=='true')
    throw new Error('Watermarked previews must be enabled before production client authentication.');
  if(env.NODE_ENV==='production'&&clientAuth.providers().length>0&&env.GALLERY_STORAGE_MODE!=='s3')
    throw new Error('Private S3 media storage must be configured for production client galleries.');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    try {
      const host=hostname(req);
      if(!host){json(res,421,{message:'Unrecognized website hostname.'});return;}
      if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200, { 'Cache-Control': 'no-store' }).end('ok'); return; }
      if (req.method === 'GET' && url.pathname === '/' && host===apiHostname) {
        json(res,200,{service:'Bryan\'s Studio API',status:'available'});return;
      }
      if (req.method === 'GET' && url.pathname === '/quotation/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
        res.end(await readFile(new URL('quotation.html', ROOT))); return;
      }
      const quotationSuffix = new Map([
        ['GET /api/customer-quotation', ''], ['GET /api/customer-quotation/pdf', '/pdf'],
        ['POST /api/customer-quotation/decision', '/decision']
      ]).get(req.method + ' ' + url.pathname);
      if (quotationSuffix !== undefined) {
        if (!quotationApi) { json(res, 503, { message: 'Quotation service is unavailable.' }); return; }
        const authorization = String(req.headers.authorization || '');
        if (!/^Bearer [0-9a-f]{64}$/i.test(authorization)) { json(res, 404, { message: 'Quotation link is unavailable.' }); return; }
        let body;
        if (req.method === 'POST') {
          requireSameOrigin(req, url);
          body = await readBody(req, 1024);
        }
        const upstream = await fetch(new URL('/api/public/v1/quotations' + quotationSuffix, quotationApi),
          { method: req.method, headers: { Authorization: authorization, 'Content-Type': 'application/json' },
            body, redirect: 'error', signal: AbortSignal.timeout(8000) });
        const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
          'Content-Type': upstream.ok && quotationSuffix === '/pdf' ? 'application/pdf' : 'application/json' };
        if (upstream.ok && quotationSuffix === '/pdf') {
          headers['Content-Disposition'] = 'attachment; filename="Studio-Quotation.pdf"';
          res.writeHead(200, headers);
          await pipeline(upstream.body, res);
        } else {
          let value;
          try { value = await upstream.json(); } catch { value = {}; }
          if (!upstream.ok) { json(res, upstream.status, { message: value.error || 'Quotation link is unavailable.' }); return; }
          json(res, upstream.status, value, headers);
        }
        return;
      }
      const staffPath = url.pathname.match(/^\/staff-gallery\/([0-9a-f-]{36})\/(.*)$/i);
      if(staffPath){
        if(host!==webHostname && env.NODE_ENV==='production'){json(res,404,{message:'Not found.'});return;}
        res.setHeader('Referrer-Policy','no-referrer');
        const [,id,route]=staffPath;
        if(route===''&&req.method==='GET'){
          res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
          res.end(await readFile(new URL('index.html',ROOT)));return;
        }
        if(route==='authorize'&&req.method==='POST'){
          requireSameOrigin(req,url);
          const body=JSON.parse((await readBody(req,1024)).toString());
          const session=intake.exchangeStaffGrant(id,body.token);
          if(!session){json(res,401,{code:'staff_preview_expired',message:'This staff preview link is expired or has already been opened. Open a new preview from Studio.'});return;}
          const secure=env.NODE_ENV==='production'||!['localhost','127.0.0.1','[::1]'].includes(host)?'; Secure':'';
          json(res,200,{authorized:true},{'Set-Cookie':`StudioStaffGallery=${session}; Path=/staff-gallery/${id}/api; HttpOnly; SameSite=Strict; Max-Age=300${secure}`});return;
        }
        if(req.method!=='GET'||!/^api(?:\/items\/[0-9a-f-]{36}\/(preview|thumbnail))?$/i.test(route)){
          json(res,404,{message:'Not found.'});return;
        }
      }
      if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(await readFile(new URL('index.html', ROOT))); return; }
      if (req.method === 'GET' && ['/styles.css', '/app.js', '/roster-editor.js', '/booking-session-card.js', '/gallery-commerce.js', '/workday-web.js', '/quotation.js'].includes(url.pathname)) {
        const type = url.pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=300' }); res.end(await readFile(new URL(url.pathname.slice(1), ROOT))); return;
      }
      // Only curated public assets are served here; private gallery media keeps its authenticated routes.
      if (req.method === 'GET' && (/^\/assets\/photography\/[a-z0-9-]+\.(webp|jpg)$/.test(url.pathname) || url.pathname === '/assets/brand.svg')) {
        let bytes;
        try { bytes = await readFile(new URL(url.pathname.slice(1), ROOT)); }
        catch (error) { if (error.code === 'ENOENT') { json(res, 404, { message: 'Asset not found.' }); return; } throw error; }
        const type = url.pathname.endsWith('.svg') ? 'image/svg+xml' : url.pathname.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
        res.end(bytes); return;
      }
      if(await clientAuth.handle(req,res,url,host,json))return;
      const user=clientAuth.current(req);
      if(req.method==='GET'&&url.pathname==='/api/session'){
        json(res,200,{demo:false,user:user?{name:user.name,email:user.email,provider:user.provider,linked:Boolean(user.clientId)}:null,
          authenticationAvailable:clientAuth.providers().length>0});return;
      }
      if(req.method==='GET'&&url.pathname==='/api/client-galleries'){
        if(!user||!user.clientId){json(res,401,{message:'Verified client identity linking is required.'});return;}
        const rows=intake.store.db.prepare('SELECT id,payload FROM galleries WHERE client_id=?').all(user.clientId);
        json(res,200,{items:rows.map(x=>JSON.parse(x.payload)).filter(x=>galleryIsAvailable(x)).map(x=>({reference:x.id,title:x.presentation?.title??x.title,expiresAt:x.expiresAt??null}))});return;
      }
      if(req.method==='POST'&&url.pathname==='/api/v1/client-link-proofs/redeem'){
        requireSameOrigin(req,url);
        if(!user){json(res,401,{message:'Sign in before linking a Studio Client ID.'});return;}
        const payload=JSON.parse((await readBody(req,4096)).toString());
        const linked=intake.store.redeemClientLinkChallenge(payload.code,user.provider,user.subject);
        json(res,200,{status:'Linked',verifiedAt:linked.verifiedAt});return;
      }
      if (await intake.handle(req,res,url)) return;
      if (['POST','PUT','DELETE'].includes(req.method)) requireSameOrigin(req, url);
      if(req.method==='POST'&&url.pathname==='/api/logout'){
        clientAuth.logout(req,res);return;
      }
      const paymentReturn = url.pathname.match(/^\/gallery-payment-return\/([0-9a-f-]{36})$/i);
      if(galleryCommerce && req.method==='GET' && paymentReturn){
        res.writeHead(303,{'Location':'/?gallery='+paymentReturn[1]+'&paymentReturn=1#galleries','Cache-Control':'no-store','Referrer-Policy':'no-referrer'}).end();return;
      }
      const galleryPath=staffPath ? '/api/galleries/'+staffPath[1]+staffPath[2].slice(3) : url.pathname;
      const galleryPage = galleryPath.match(/^\/api\/galleries\/([0-9a-f-]{36})$/i);
      const galleryItem = galleryPath.match(/^\/api\/galleries\/([0-9a-f-]{36})\/items\/([0-9a-f-]{36})\/(preview|thumbnail|download)$/i);
      const archiveDownload = url.pathname.match(/^\/api\/galleries\/([0-9a-f-]{36})\/download$/i);
      const selection = url.pathname.match(/^\/api\/galleries\/([0-9a-f-]{36})\/selections\/([0-9a-f-]{36})$/i);
      const submit = url.pathname.match(/^\/api\/galleries\/([0-9a-f-]{36})\/selections\/submit$/i);
      const proofLists = url.pathname.match(/^\/api\/galleries\/([0-9a-f-]{36})\/selections\/lists(?:\/([0-9a-f-]{36})(?:\/(submit|items\/([0-9a-f-]{36})))?)?$/i);
      const checkout = url.pathname.match(/^\/api\/galleries\/([0-9a-f-]{36})\/checkout(?:\/([0-9a-f-]{36}))?$/i);
      const shop = url.pathname.match(/^\/api\/galleries\/([0-9a-f-]{36})(\/store(?:\/orders(?:\/([0-9a-f-]{36})(?:\/(payment|reconcile|download))?)?)?)$/i);
      if(galleryPage||galleryItem||archiveDownload||selection||submit||proofLists||checkout||shop){
        const galleryId=(galleryPage||galleryItem||archiveDownload||selection||submit||proofLists||checkout||shop)[1];
        let gallery;
        if(staffPath){
          const session=String(req.headers.cookie||'').match(/(?:^|; *)StudioStaffGallery=([0-9a-f]{64})(?:;|$)/)?.[1];
          gallery=intake.readStaffGallery(galleryId,session);
          if(!gallery){json(res,401,{message:'Open a new staff preview from Studio.'});return;}
        }else{
          if(!user?.clientId){json(res,401,{message:'Verified client linkage required.'});return;}
          const row=intake.store.db.prepare('SELECT client_id,payload FROM galleries WHERE id=?').get(galleryId);
          if(!row||row.client_id!==user.clientId){json(res,404,{message:'Gallery not found.'});return;}
          gallery=JSON.parse(row.payload);
          if(!galleryIsAvailable(gallery)){
            const expired=gallery.published&&gallery.expiresAt&&Date.parse(gallery.expiresAt)<=Date.now();
            json(res,expired?410:404,{message:expired?'This gallery has expired. Contact the studio if you need access again.':'This gallery is unavailable. Contact the studio to check your gallery link.'});return;
          }
        }
        const isDemo = !staffPath && galleryId === mockGallery;
        const mockPath = '/api/public/v1/mock-gallery/' + galleryId + '/' + user?.clientId;
        function currentGallery(version, requireLegacyDownloads = false){
          if(clientAuth.current(req)?.clientId!==user?.clientId)return false;
          const row=intake.store.db.prepare('SELECT client_id,payload FROM galleries WHERE id=?').get(galleryId);
          if(!row||row.client_id!==user?.clientId)return false;
          const available=JSON.parse(row.payload);
          return galleryIsAvailable(available)&&(!requireLegacyDownloads||available.presentation?.downloadsAllowed!==false)&&
            (!version||available.items.some(item=>item.versionId===version));
        }
        async function openOriginal(version){
          const original=await intake.mediaStorage.get(galleryId,version,'original')??
            intake.store.db.prepare('SELECT content,type FROM media WHERE gallery_id=? AND id=?').get(galleryId,version);
          return original?.stream||original?.content?.length ? original : null;
        }
        if(shop){
          if(!galleryCommerce||isDemo||staffPath){json(res,404,{message:'Gallery store unavailable.'});return;}
          await serveGalleryCommerce({req,res,url,route:shop.slice(2),publication:galleryId,user,
            eligible:currentGallery,openPhoto:openOriginal,studio:studioGalleryRequest,readBody,json});
          return;
        }
        if(checkout){
          if(!isDemo){json(res,404,{message:'Checkout is unavailable.'});return;}
          if(!['GET','POST'].includes(req.method)){json(res,405,{message:'Method not allowed.'});return;}
          const path = checkout[2] ? mockPath + '/orders/' + checkout[2] : mockPath + '/';
          const body = req.method === 'POST' ? await readBody(req,4096) : undefined;
          const response = await studioGalleryRequest(path,req.method,body);
          const retryAfter = response.headers.get('Retry-After');
          json(res,response.status,await response.json(),retryAfter ? {'Retry-After':retryAfter} : {});return;
        }
        if(galleryPage&&req.method==='GET'){
          const requestedLimit = url.searchParams.get('limit');
          const after = url.searchParams.get('after');
          const hasPage = requestedLimit !== null || after !== null;
          const limit = requestedLimit === null ? 48 : Number(requestedLimit);
          const settings=gallery.presentation||{};
          const byId=new Map(gallery.items.map(item=>[item.versionId,item]));
          const ordered=settings.photoOrder?settings.photoOrder.map(id=>byId.get(id)):gallery.items;
          const start = after === null ? 0 : ordered.findIndex(item => item.versionId === after) + 1;
          if (hasPage && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (after !== null && start === 0))) {
            json(res,400,{message:'Invalid gallery page.'});return;
          }
          const items = hasPage ? ordered.slice(start, start + limit) : ordered;
          const nextCursor = hasPage && start + limit < ordered.length ? items.at(-1).versionId : null;
          const finalDeliveryAvailable=settings.downloadsAllowed!==false && !staffPath && !isDemo && await authorizeDownload(galleryId,user.clientId).catch(()=>false);
          let demoCheckout = null;
          if(isDemo){
            try {
              const response = await studioGalleryRequest(mockPath + '/');
              if(response.ok) demoCheckout = await response.json();
            } catch { /* Protected proofs remain available during a Studio outage. */ }
          }
          if(!staffPath&&!currentGallery()){json(res,404,{message:'Gallery unavailable.'});return;}
          const proof=staffPath?null:intake.store.galleryProof(galleryId,user.clientId);
          const selected=new Set(proof?.list.items.map(item=>item.versionId));
          json(res,200,{reference:galleryId,publicationId:galleryId,title:settings.title??gallery.title,
            clientName:gallery.clientName??null,sessionDate:gallery.sessionDate??null,staffPreview:Boolean(staffPath&&!gallery.published),coverVersionId:settings.coverVersionId??ordered[0]?.versionId,
            coverPosition:settings.coverPosition??'center',photoCount:ordered.length,
            collections:settings.collectionOrder??[...new Set(ordered.map(item=>item.collection).filter(Boolean))],
            expiresAt:gallery.expiresAt??null,finalDeliveryAvailable, ...(isDemo ? {demoCheckout} : {}),
            ...(galleryCommerce && !staffPath && !isDemo ? {galleryCommerce:true} : {}),
            items:items.map(({versionId,fileName,collection})=>({versionId,fileName,collection:collection??null,selected:selected.has(versionId)})),
            ...(hasPage && after === null ? {selectedVersions:[...selected]} : {}),
            ...(proof && after===null ? {proof} : {}),nextCursor});return;
        }
        if(archiveDownload&&req.method==='GET'){
          if(isDemo||gallery.presentation?.downloadsAllowed===false||!await authorizeDownload(galleryId,user.clientId)||!currentGallery(undefined,true)){
            json(res,403,{code:'gallery_download_unavailable',message:'This gallery is not available for download.'});return;
          }
          await sendGalleryArchive(res,gallery.items.map(item=>item.versionId),'Studio-Gallery.zip',async version=>{
            if(!currentGallery(version,true)||!await authorizeDownload(galleryId,user.clientId,version))return null;
            const original=await openOriginal(version);
            if(!currentGallery(version,true)){
              original?.stream?.destroy();
              return null;
            }
            return original;
          });
          return;
        }
        if(galleryItem&&req.method==='GET'){
          const version=galleryItem[2];
          if(!gallery.items.some(x=>x.versionId===version)){json(res,404,{message:'Photograph not found.'});return;}
          if(galleryItem[3]==='download'){
            if(gallery.presentation?.downloadsAllowed===false){json(res,403,{message:'Downloads are disabled for this gallery.'});return;}
            let authorized, hash;
            try {
              if(isDemo){
                const response = await studioGalleryRequest(mockPath + '/downloads/' + version);
                if(response.status !== 403 && response.status !== 404 && !response.ok)
                  throw new Error('Demo download authorization is unavailable.');
                if(response.ok) hash=(await response.json()).sha256;
                authorized=typeof hash==='string';
              } else authorized=await authorizeDownload(galleryId,user.clientId,version);
            }
            catch { json(res,503,{message:'Download authorization is temporarily unavailable. Try again shortly.'});return; }
            if(!authorized){json(res,403,{message:'This photograph is not available for download.'});return;}
            const latest=intake.store.db.prepare('SELECT client_id,payload FROM galleries WHERE id=?').get(galleryId);
            if(!latest || latest.client_id!==user.clientId || clientAuth.current(req)?.clientId!==user.clientId ||
                !galleryIsAvailable(JSON.parse(latest.payload)) || JSON.parse(latest.payload).presentation?.downloadsAllowed===false){
              json(res,404,{message:'Gallery is unavailable.'});return;
            }
            const legacy=intake.store.db.prepare('SELECT content,type FROM media WHERE gallery_id=? AND id=?').get(galleryId,version);
            const original=await intake.mediaStorage.get(galleryId,version,'original')||legacy;
            if(!original||(!original.stream&&!original.content?.length)){
              json(res,503,{message:'The original photograph is temporarily unavailable.'});return;
            }
            const demoBytes = isDemo ? await syntheticDownload(original, hash) : null;
            if(isDemo && !demoBytes){json(res,403,{message:'This original is unavailable in demo checkout.'});return;}
            res.writeHead(200,{'Content-Type':isDemo?'image/png':original.type,'Cache-Control':'private, no-store',
              'X-Content-Type-Options':'nosniff','Content-Disposition':'attachment'});
            if(isDemo) res.end(demoBytes);
            else if(original.stream) await pipeline(original.stream,res);
            else res.end(original.content);
            return;
          }
          const legacy=intake.store.db.prepare('SELECT content,type FROM gallery_previews WHERE gallery_id=? AND id=?').get(galleryId,galleryItem[2]);
          const preview=await intake.mediaStorage.get(galleryId,galleryItem[2],'preview')||legacy;
          if(!preview||(!preview.stream&&!preview.content?.length)){json(res,503,{message:'Protected preview is not ready.'});return;}
          res.writeHead(200,{'Content-Type':preview.type,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
          if(preview.stream)await pipeline(preview.stream,res);else res.end(preview.content);return;
        }
        if(proofLists){
          const [,publication,list,operation,version]=proofLists;
          if(req.method==='GET'&&!operation){
            json(res,200,intake.store.galleryProof(publication,user.clientId,list));return;
          }
          if((req.method==='POST'&&(!list||operation==='submit'))||(req.method==='PUT'&&list&&operation!=='submit')){
            const payload=JSON.parse((await readBody(req,16384)).toString());
            if(!payload||typeof payload!=='object'||Array.isArray(payload)){json(res,400,{message:'Invalid list details.'});return;}
            if(!currentGallery()){json(res,404,{message:'Gallery unavailable.'});return;}
            const store=intake.store;
            let result;
            if(operation==='submit')
              result=store.submitGallerySelections(user.provider+':'+user.subject,user.clientId,publication,
                String(req.headers['idempotency-key']||''),list,payload.draftVersion);
            else if(version)result=store.updateProofItem(publication,user.clientId,list,version,payload);
            else result=store.saveProofList(publication,user.clientId,list??payload.id,payload.name,!list);
            json(res,200,result);return;
          }
        }
        if(selection&&req.method==='PUT'){
          const payload=JSON.parse((await readBody(req,4096)).toString());
          if(typeof payload?.selected!=='boolean'){json(res,400,{message:'Invalid photograph selection.'});return;}
          if(!currentGallery()){json(res,404,{message:'Gallery unavailable.'});return;}
          const result=intake.store.updateProofItem(galleryId,user.clientId,galleryId,selection[2],{selected:payload.selected});
          json(res,200,{versionId:result.versionId,selected:result.selected});return;
        }
        if(submit&&req.method==='POST'){
          const result=intake.store.submitGallerySelections(user.provider+':'+user.subject,user.clientId,galleryId,
            String(req.headers['idempotency-key']||''));
          json(res,200,result);return;
        }
        json(res,405,{message:'Method not allowed.'});return;
      }
      json(res, 404, { message: 'Not found.' });
    } catch (error) {
      if (!res.headersSent) {
        const correlationId=randomUUID();
        if(!error.status||error.status>=500)console.error('Public site request failed',{correlationId,errorType:error.name,code:error.code||'service_unavailable'});
        json(res,error.status||503,{code:error.code||'service_unavailable',message:error.status?error.message:
          'The website could not complete this request. Share the reference with the studio if you need help.',
          fieldErrors:error.fields||{},correlationId},error.status===429?{'Retry-After':'60'}:{});
      }
      else res.end();
    }
  });
  server.on('close',()=>{intake.stopTimers();intake.workdayStore.close();intake.store.close();});
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const server = createServer();
  const host=process.env.HOST||'127.0.0.1',port=Number(process.env.PORT||8080);
  server.listen(port,host,()=>console.log(`Aegis Studio Public Site listening on ${host}:${port}`));
}


