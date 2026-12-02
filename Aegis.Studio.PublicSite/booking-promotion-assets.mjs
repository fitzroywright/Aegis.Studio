import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import { S3ObjectStorage } from './s3-object-storage.mjs';
import { activePromotion, promotionAssets, validPromotionAudio } from './booking-promotion.mjs';
import { fail } from './intake-store.mjs';

const day = 86400000;
const keyOf = (id,version) => `${id}/${version}`;

export class BookingPromotionAssets {
  constructor(env, store, galleryStorage) {
    this.store = store;
    const mode = env.BOOKING_MEDIA_STORAGE_MODE || (env.GALLERY_STORAGE_MODE === 's3' ? 's3' : env.NODE_ENV === 'production' ? 'disabled' : 'sqlite');
    const bucket = env.BOOKING_MEDIA_S3_BUCKET || env.GALLERY_S3_BUCKET;
    const region = env.BOOKING_MEDIA_S3_REGION || env.AWS_REGION;
    this.prefix = env.BOOKING_MEDIA_S3_PREFIX || 'booking-promotion';
    const galleryPrefix = galleryStorage?.prefix;
    if (mode === 's3') {
      if (!bucket || !region || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(this.prefix) ||
          (galleryStorage?.s3 && bucket === galleryStorage.bucket &&
            (this.prefix === galleryPrefix || this.prefix.startsWith(galleryPrefix+'/') || galleryPrefix.startsWith(this.prefix+'/'))))
        throw Error('Configure a separate booking promotion storage namespace and S3 region.');
      this.objects = new S3ObjectStorage({bucket,region,endpoint:env.BOOKING_MEDIA_S3_ENDPOINT,
        forcePathStyle:env.BOOKING_MEDIA_S3_FORCE_PATH_STYLE === 'true',timeoutMs:30000});
    }
    if (!['s3','sqlite','disabled'].includes(mode) || (mode === 'sqlite' && env.NODE_ENV === 'production'))
      throw Error('Booking media storage must use S3 or be disabled in production.');
    this.mode = mode;
    this.audioLimit = Number(env.BOOKING_MEDIA_MAX_AUDIO_BYTES ?? 10*1024*1024);
    if (!Number.isSafeInteger(this.audioLimit) || this.audioLimit < 1 || this.audioLimit > 25*1024*1024)
      throw Error('BOOKING_MEDIA_MAX_AUDIO_BYTES must be 1–26214400.');
  }

  async upload(req, readBody, id, version, variant) {
    if (this.mode === 'disabled') fail(503,'booking_media_disabled','Booking media storage is unavailable.');
    const type = req.headers['content-type'];
    const image = type === 'image/webp';
    if ((!image && !['audio/mpeg','audio/aac'].includes(type)) || (variant === 'thumbnail' && !image))
      fail(415,'invalid_booking_media','Publish optimized WebP images or MP3/AAC audio.');
    const limit = image ? 4*1024*1024 : this.audioLimit;
    if (Number(req.headers['content-length']) > limit) fail(413,'booking_media_too_large','Advertising asset exceeds the configured limit.');
    const bytes = await readBody(req,limit);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const db = this.store.db;
    const find = db.prepare('SELECT * FROM booking_promotion_assets WHERE id=? AND version=? AND variant=?');
    const checkExisting = row => {
      if (row && (row.content_hash !== hash || row.content_type !== type || row.state === 'deleting'))
        fail(409,'booking_asset_conflict','This advertising asset version is immutable or is being removed.');
      return row?.state === 'ready';
    };
    const touch = () => db.prepare('UPDATE booking_promotion_assets SET updated_at=? WHERE id=? AND version=? AND variant=?')
      .run(this.store.now().getTime(),id,version,variant);
    if (checkExisting(find.get(id,version,variant))) { touch(); return; }
    if (image) {
      const edge = variant === 'thumbnail' ? 400 : 1600;
      try {
        const source = sharp(bytes,{limitInputPixels:edge*edge,failOn:'warning'});
        const info = await source.metadata();
        if (info.format !== 'webp' || info.width > edge || info.height > edge || (info.pages ?? 1) !== 1 ||
            info.exif || info.xmp || info.iptc) throw Error();
        await source.raw().toBuffer();
      } catch {
        fail(400,'invalid_booking_media','Advertising photographs must be valid, optimized WebP images.');
      }
    } else if (!validPromotionAudio(type,bytes)) {
      fail(400,'invalid_booking_media','Advertising audio must match the declared MP3 or AAC type.');
    }

    if (this.store.transaction(() => {
      if (checkExisting(find.get(id,version,variant))) { touch(); return true; }
      db.prepare(`INSERT INTO booking_promotion_assets(id,version,variant,content_type,content_hash,byte_length,state,updated_at)
        VALUES(?,?,?,?,?,?,'staged',?) ON CONFLICT(id,version,variant) DO UPDATE SET state='staged',updated_at=excluded.updated_at`)
        .run(id,version,variant,type,hash,bytes.length,this.store.now().getTime());
      return false;
    })) return;

    if (this.objects) await this.objects.put(`${this.prefix}/${keyOf(id,version)}/${variant}`,type,bytes);
    db.prepare(`UPDATE booking_promotion_assets SET state='ready',local_bytes=?,updated_at=?
      WHERE id=? AND version=? AND variant=? AND state IN ('staged','ready')`)
      .run(this.objects ? null : bytes,this.store.now().getTime(),id,version,variant);
  }

  async serve(req,res,id,version,variant) {
    const now = this.store.now().getTime();
    const allowed = this.store.getBookingCatalog().sessionTypes.some(session => {
      const promotion = session.active && activePromotion(session.promotion,now);
      if (!promotion) return false;
      const assets = variant === 'thumbnail' ? [promotion.image,...promotion.samples].filter(Boolean) : promotionAssets(promotion);
      return assets.some(asset => asset.id === id && asset.version === version);
    });
    const row = allowed && this.store.db.prepare(`SELECT content_type,byte_length,local_bytes FROM booking_promotion_assets
      WHERE id=? AND version=? AND variant=? AND state='ready'`).get(id,version,variant);
    if (!row || this.mode === 'disabled') fail(404,'not_found','Advertising asset unavailable.');

    const headers = {'Content-Type':row.content_type,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store',
      'Access-Control-Allow-Origin':'*','Accept-Ranges':'bytes'};
    const size = row.byte_length;
    let start = 0, end = size-1;
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match?.[1]) {
        start = Number(match[1]);
        if (match[2]) end = Math.min(Number(match[2]),end);
      } else if (match?.[2]) {
        start = Math.max(0,size-Number(match[2]));
      } else {
        start = size;
      }
      if (start > end) {
        res.writeHead(416,{...headers,'Content-Range':`bytes */${size}`}).end();
        return;
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    headers['Content-Length'] = end-start+1;
    const status = range ? 206 : 200;
    if (req.method === 'HEAD') return res.writeHead(status,headers).end();
    if (row.local_bytes) return res.writeHead(status,headers).end(row.local_bytes.subarray(start,end+1));
    if (!this.objects) fail(503,'booking_media_unavailable','Advertising asset storage is unavailable.');
    const {Body} = await this.objects.get(`${this.prefix}/${keyOf(id,version)}/${variant}`,range ? `bytes=${start}-${end}` : undefined);
    if (!Body) fail(503,'booking_media_unavailable','Advertising asset storage is unavailable.');
    res.writeHead(status,headers);
    await pipeline(Body,res);
  }

  async prune() {
    if (this.mode === 'disabled' || this.cleaning) return;
    this.cleaning = true;
    try {
      const db = this.store.db;
      const now = this.store.now().getTime();
      const rows = this.store.transaction(() => {
        const referenced = new Set(this.store.getBookingCatalog().sessionTypes.flatMap(x =>
          promotionAssets(x.promotion).map(asset => keyOf(asset.id,asset.version))));
        const remove = db.prepare("UPDATE booking_promotion_assets SET state='deleting',updated_at=? WHERE id=? AND version=? AND variant=?");
        const stale = db.prepare(`SELECT id,version,variant,local_bytes IS NULL AS remote FROM booking_promotion_assets
          WHERE (updated_at<=? AND state IN ('ready','staged')) OR (updated_at<=? AND state='deleting')
          ORDER BY updated_at`).iterate(now-day,now-60*60*1000);
        const batch = [];
        for (const row of stale) {
          if (referenced.has(keyOf(row.id,row.version))) continue;
          batch.push(row);
          if (batch.length === 100) break;
        }
        for (const row of batch) remove.run(now,row.id,row.version,row.variant);
        return batch;
      });
      for (const {id,version,variant,remote} of rows) {
        if (remote && !this.objects) continue;
        try {
          if (remote) await this.objects.delete(`${this.prefix}/${keyOf(id,version)}/${variant}`);
          db.prepare("UPDATE booking_promotion_assets SET state='removed',local_bytes=NULL WHERE id=? AND version=? AND variant=? AND state='deleting'")
            .run(id,version,variant);
        } catch (error) {
          console.error('Booking advertising media cleanup will retry',error.name);
        }
      }
    } finally {
      this.cleaning = false;
    }
  }
}
