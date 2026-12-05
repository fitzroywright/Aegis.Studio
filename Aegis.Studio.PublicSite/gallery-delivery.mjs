import archiver from 'archiver';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';

const privateHeaders = {
  'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff'
};
const extensions = {'image/jpeg':'jpg','image/png':'png','image/webp':'webp'};

export function sendGalleryPhoto(res, original, type=original.type) {
  res.writeHead(200, {...privateHeaders,'Content-Type':type,'Content-Disposition':'attachment'});
  return original.stream ? pipeline(original.stream,res) : res.end(original.content);
}

export async function sendGalleryArchive(res, versions, filename, open) {
  const archive = archiver('zip',{store:true});
  const closed = new AbortController();
  res.once('close',()=>closed.abort());
  res.writeHead(200,{...privateHeaders,'Content-Type':'application/zip','Content-Disposition':`attachment; filename="${filename}"`});
  const transfer=pipeline(archive,res);
  transfer.catch(()=>{});
  try {
    for(const [index,version] of versions.entries()){
      if(res.destroyed)throw new Error('Gallery archive connection closed.');
      const photo=await open(version);
      if(!photo)throw new Error('A gallery photograph is unavailable.');
      if(res.destroyed){
        photo.stream?.destroy();
        throw new Error('Gallery archive connection closed.');
      }
      const saved=once(archive,'entry',{signal:AbortSignal.any([AbortSignal.timeout(120000),closed.signal])});
      archive.append(photo.stream??Buffer.from(photo.content),{name:`Photograph-${index+1}.${extensions[photo.type]||'photo'}`});
      await saved;
    }
    await archive.finalize();
    await transfer;
  } catch (error) {
    archive.destroy(error);
    await transfer.catch(()=>{});
  }
}
