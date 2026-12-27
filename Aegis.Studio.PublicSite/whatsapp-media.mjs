import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fail } from './intake-store.mjs';

const run = promisify(execFile);
const MiB = 1024 * 1024;
const bounds = { image: 5 * MiB, audio: 16 * MiB, video: 16 * MiB, document: 32 * MiB };
const metaId = /^\d{1,32}$/;
const mime = value => (typeof value === 'string' ? value.split(';')[0].trim().toLowerCase() : '')
  .replace(/^application\/ogg$/,'audio/ogg');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const signature = (bytes, prefix) => bytes.subarray(0, Buffer.byteLength(prefix)).equals(Buffer.from(prefix));
const formats = new Map([
  ['image/jpeg',['image', bytes => bytes[0]===255 && bytes[1]===216 && bytes[2]===255 && bytes.at(-2)===255 && bytes.at(-1)===217]],
  ['image/png',['image', bytes => bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))]],
  ['video/mp4',['video', bytes => bytes.length>=12 && bytes.subarray(4,8).toString()==='ftyp']],
  ['video/3gpp',['video', bytes => bytes.length>=12 && bytes.subarray(4,8).toString()==='ftyp']],
  ['audio/mp4',['audio', bytes => bytes.length>=12 && bytes.subarray(4,8).toString()==='ftyp']],
  ['audio/ogg',['audio', bytes => signature(bytes,'OggS') && bytes.subarray(0,512).includes(Buffer.from('OpusHead'))]],
  ['audio/amr',['audio', bytes => signature(bytes,'#!AMR\n') || signature(bytes,'#!AMR-WB\n')]],
  ['audio/aac',['audio', bytes => bytes.length>=7 && bytes[0]===255 && (bytes[1]&246)===240]],
  ['audio/mpeg',['audio', bytes => signature(bytes,'ID3') || bytes.length>4 && bytes[0]===255 && (bytes[1]&224)===224]],
  ['application/pdf',['document', bytes => signature(bytes,'%PDF-') && bytes.subarray(-1024).includes(Buffer.from('%%EOF'))]],
  ['text/plain',['document', bytes => {
    if (bytes.includes(0)) return false;
    try { new TextDecoder('utf-8',{fatal:true}).decode(bytes); return true; }
    catch { return false; }
  }]]
]);
for (const type of ['msword','vnd.ms-excel','vnd.ms-powerpoint'])
  formats.set('application/'+type,['document',bytes=>bytes.subarray(0,8).equals(Buffer.from([208,207,17,224,161,177,26,225]))]);
for (const type of ['wordprocessingml.document','spreadsheetml.sheet','presentationml.presentation'])
  formats.set('application/vnd.openxmlformats-officedocument.'+type,['document',bytes=>bytes.subarray(0,4).equals(Buffer.from([80,75,3,4]))]);

class TerminalMediaError extends Error {}
const rejected = () => new TerminalMediaError('Media failed validation');
const providerHash = value => {
  if (typeof value !== 'string') return null;
  if (/^[a-f0-9]{64}$/i.test(value)) return value.toLowerCase();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) return null;
  const bytes = Buffer.from(value,'base64');
  return bytes.length===32 ? bytes.toString('hex') : null;
};
async function bounded(response, maximum) {
  if (!response.ok || !response.body) throw new Error('Provider unavailable');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maximum) throw rejected();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}

export class WhatsAppMediaStage {
  constructor(store, env, fetcher = fetch) {
    this.db = store.db;
    this.store = store;
    this.fetcher = fetcher;
    this.token = env.PUBLIC_WHATSAPP_MEDIA_ACCESS_TOKEN;
    this.scanner = env.MALWARE_SCANNER_PATH;
    this.graphVersion = env.PUBLIC_WHATSAPP_GRAPH_VERSION || 'v23.0';
    this.enabled = env.PUBLIC_WHATSAPP_MEDIA_STAGING_ENABLED === 'true';
    if (!/^v[0-9]+\.[0-9]+$/.test(this.graphVersion)) throw Error('Configure a valid WhatsApp Graph API version.');
    if (this.enabled && (!this.token || !this.scanner))
      throw Error('WhatsApp media staging requires an access token and a malware scanner.');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS whatsapp_staged_media(
        event_id TEXT PRIMARY KEY REFERENCES whatsapp_external_events(id),
        provider_id TEXT NOT NULL, phone_id TEXT NOT NULL, kind TEXT NOT NULL,
        media_type TEXT, expected_hash TEXT, state TEXT NOT NULL DEFAULT 'Pending',
        attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
        content BLOB, checksum TEXT, size INTEGER, imported_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS whatsapp_media_retry ON whatsapp_staged_media(state,retry_at);
    `);
  }

  queue(eventId, phone, message) {
    if (!this.enabled || !Object.hasOwn(bounds, message?.type)) return;
    const ref = message[message.type];
    if (!metaId.test(ref?.id ?? '')) return;
    this.db.prepare(`
      INSERT OR IGNORE INTO whatsapp_staged_media(event_id,provider_id,phone_id,kind,media_type,expected_hash)
      VALUES(?,?,?,?,?,?)
    `).run(eventId,ref.id,phone,message.type,mime(ref.mime_type) || null,providerHash(ref.sha256));
  }

  start() {
    if (!this.enabled) return;
    const tick = async () => {
      if (this.running) return;
      this.running = true;
      try {
        const items = this.db.prepare(`
          SELECT * FROM whatsapp_staged_media WHERE state='Pending' AND retry_at<=? ORDER BY retry_at,event_id LIMIT 4
        `).all(Date.now());
        for (const item of items) {
          if (this.stopped) break;
          await this.stage(item);
        }
        this.db.prepare(`
          UPDATE whatsapp_staged_media SET content=NULL,state='Expired'
          WHERE imported_at<? AND state='Ready'
        `).run(Date.now()-30*24*60*60*1000);
      } catch {
        // Failure is reflected in the backlog. Provider URLs and tokens are never logged.
      } finally { this.running = false; }
    };
    this.timer = setInterval(tick,5000);
    this.timer.unref();
  }

  stop() { this.stopped = true; clearInterval(this.timer); }

  async stage(item) {
    try {
      const headers = { Authorization:'Bearer '+this.token };
      const fetchOptions = { headers,redirect:'error',signal:AbortSignal.timeout(25_000) };
      const lookup = new URL('https://graph.facebook.com/'+this.graphVersion+'/'+item.provider_id);
      lookup.searchParams.set('phone_number_id',item.phone_id);
      const metadata = JSON.parse((await bounded(await this.fetcher(lookup,fetchOptions), 32_768)).toString('utf8'));
      const type = mime(metadata.mime_type);
      const format = formats.get(type);
      const expected = providerHash(metadata.sha256);
      if (metadata.id!==item.provider_id || !expected || (item.expected_hash && expected!==item.expected_hash) ||
          !format || format[0]!==item.kind || (item.media_type && item.media_type!==type) ||
          !Number.isSafeInteger(metadata.file_size) || metadata.file_size<1 || metadata.file_size>bounds[item.kind])
        throw rejected();
      const target = new URL(metadata.url);
      if (target.protocol!=='https:' || target.hostname!=='lookaside.fbsbx.com' || target.port ||
          target.username || target.password || target.hash) throw rejected();
      const response = await this.fetcher(target,{ ...fetchOptions,signal:AbortSignal.timeout(45_000) });
      const bytes = await bounded(response, bounds[item.kind]);
      const transportMime = mime(response.headers.get('content-type'));
      if ((transportMime!==type && transportMime!=='application/octet-stream') || bytes.length!==metadata.file_size ||
          sha(bytes)!==expected || !format[1](bytes)) throw rejected();
      const directory = await mkdtemp(join(tmpdir(),'whatsapp-stage-'));
      try {
        const file = join(directory,'attachment');
        await writeFile(file,bytes,{mode:0o600});
        try { await run(this.scanner,['--no-summary',file],{timeout:30000,maxBuffer:4096}); }
        catch (error) { if (error.code===1) throw rejected(); throw error; }
      } finally { await rm(directory,{recursive:true,force:true}); }
      if (!this.stopped)
        this.db.prepare(`UPDATE whatsapp_staged_media SET state='Ready',media_type=?,checksum=?,size=?,content=?
          WHERE event_id=? AND state='Pending'`).run(type,expected,bytes.length,bytes,item.event_id);
    } catch (error) {
      if (this.stopped) return;
      const attempts = item.attempts + 1;
      this.db.prepare(`UPDATE whatsapp_staged_media SET state=?,attempts=?,retry_at=? WHERE event_id=? AND state='Pending'`)
        .run(error instanceof TerminalMediaError || attempts>=16 ? 'Review' : 'Pending',attempts,
          Date.now()+Math.min(3600,10 * (2 ** attempts))*1000,item.event_id);
    }
  }

  get(id, installation, res) {
    const row = this.db.prepare(`
      SELECT m.state,m.content,m.media_type,m.checksum,m.size FROM whatsapp_staged_media m
      JOIN whatsapp_external_events e ON e.id=m.event_id WHERE m.event_id=? AND e.installation=?
    `).get(id,installation);
    if (!row || row.state==='Expired') fail(404,'media_unavailable','WhatsApp media is unavailable.');
    if (row.state==='Pending') fail(409,'media_pending','WhatsApp media is pending.');
    if (row.state!=='Ready' || !row.content) fail(422,'media_quarantined','WhatsApp media requires review.');
    res.writeHead(200,{'Content-Type':row.media_type,'Content-Length':row.size,'Cache-Control':'no-store',
      'X-Content-Type-Options':'nosniff','X-Content-SHA256':row.checksum});
    res.end(row.content);
  }

  acknowledge(id, installation) {
    const result = this.db.prepare(`
      UPDATE whatsapp_staged_media SET imported_at=coalesce(imported_at,?)
      WHERE state IN ('Ready','Expired') AND event_id=(SELECT id FROM whatsapp_external_events WHERE id=? AND installation=?)
    `).run(Date.now(),id,installation);
    if (!result.changes) fail(404,'media_unavailable','WhatsApp media is unavailable.');
    return { acknowledged:true };
  }
}
