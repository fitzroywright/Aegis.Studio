import { WhatsAppMediaStage } from './whatsapp-media.mjs';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { fail } from './intake-store.mjs';

const metaId = /^\d{1,32}$/;
const maximumBody = 3 * 1024 * 1024;
const digest = value => createHash('sha256').update(value).digest();
const hex = value => digest(value).toString('hex');
const asArray = value => Array.isArray(value) ? value : [];
const providerTime = value => typeof value === 'string' && /^\d{1,12}$/.test(value) &&
  Number(value) > 0 && Number(value) <= Math.floor(Date.now() / 1000) + 300 ? Number(value) : null;

export class WhatsAppExchange {
  constructor(store, env) {
    this.store = store;
    this.db = store.db;
    this.enabled = env.PUBLIC_WHATSAPP_WEBHOOK_ENABLED === 'true';
    if (!this.enabled) return;
    this.appSecret = env.PUBLIC_WHATSAPP_APP_SECRET;
    this.verifyToken = env.PUBLIC_WHATSAPP_VERIFY_TOKEN;
    this.rateWindow = { minute: -1, requests: 0 };
    const routes = JSON.parse(env.PUBLIC_WHATSAPP_SENDERS_JSON || '[]');
    if (typeof this.appSecret !== 'string' || this.appSecret.length < 16 ||
        typeof this.verifyToken !== 'string' || this.verifyToken.length < 16 ||
        !Array.isArray(routes) || routes.length === 0 ||
        routes.some(route => !metaId.test(route?.accountId ?? '') || !metaId.test(route?.phoneNumberId ?? '')))
      throw new Error('Configure the PublicSite WhatsApp verification credentials and allowed senders.');
    this.identities = new Set(routes.map(item => item.accountId + ':' + item.phoneNumberId));
    this.accounts = new Set(routes.map(item => item.accountId));
    // The database owns one queue. The provider account set identifies that queue across environments.
    this.installation = [...this.accounts].sort().join(':');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS whatsapp_exchange_owner(
        singleton INTEGER PRIMARY KEY CHECK (singleton=1), installation TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS whatsapp_external_events(
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        installation TEXT NOT NULL, account_id TEXT NOT NULL, phone_id TEXT,
        provider_key TEXT NOT NULL, kind TEXT NOT NULL, provider_at INTEGER,
        received_at INTEGER NOT NULL, state TEXT NOT NULL, acknowledged_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0, cycle_start INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL, UNIQUE(installation,account_id,phone_id,provider_key)
      );
      CREATE INDEX IF NOT EXISTS whatsapp_pending_sequence ON whatsapp_external_events(installation,sequence)
        WHERE state='Pending';
    `);
    this.db.prepare('INSERT OR IGNORE INTO whatsapp_exchange_owner VALUES(1,?)').run(this.installation);
    if (this.db.prepare('SELECT installation FROM whatsapp_exchange_owner WHERE singleton=1').get().installation !== this.installation)
      throw new Error('This PublicSite database belongs to a different WhatsApp installation.');
    this.media = new WhatsAppMediaStage(store, env);
    this.media.start();
    this.retention = setInterval(() => {
      try {
        this.db.prepare(`
          UPDATE whatsapp_external_events SET payload='{}'
          WHERE installation=? AND state='Acknowledged' AND acknowledged_at<? AND payload<>'{}'
        `).run(this.installation, Date.now()-30*24*60*60*1000);
      } catch { /* A temporary storage outage must not stop webhook reception. */ }
    }, 60*60*1000);
    this.retention.unref();
  }

  stop() { clearInterval(this.retention); this.media?.stop(); }

  requireEnabled() {
    if (!this.enabled) fail(404, 'whatsapp_unavailable', 'WhatsApp synchronization is unavailable.');
  }

  async webhook(req, res, url, readBody) {
    this.requireEnabled();
    res.setHeader('Cache-Control', 'no-store');
    const query = url.searchParams;
    if (req.method === 'GET') {
      const challenge = query.get('hub.challenge');
      if (query.getAll('hub.mode').length !== 1 || query.get('hub.mode') !== 'subscribe' ||
          query.getAll('hub.verify_token').length !== 1 || query.getAll('hub.challenge').length !== 1 ||
          !challenge || challenge.length > 128 ||
          !timingSafeEqual(digest(this.verifyToken), digest(query.get('hub.verify_token') ?? ''))) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(challenge);
      return;
    }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'GET, POST' }).end(); return; }

    const signature = req.headers['x-hub-signature-256'];
    if (typeof signature !== 'string' || !/^sha256=[a-fA-F0-9]{64}$/.test(signature)) {
      res.writeHead(403).end();
      return;
    }
    if (Number(req.headers['content-length']) > maximumBody) { res.writeHead(413).end(); return; }
    const raw = await readBody(req, maximumBody);
    if (!timingSafeEqual(createHmac('sha256', this.appSecret).update(raw).digest(), Buffer.from(signature.slice(7), 'hex'))) {
      res.writeHead(403).end();
      return;
    }
    const minute = Math.floor(Date.now() / 60_000);
    if (this.rateWindow.minute !== minute) this.rateWindow = { minute, requests: 0 };
    if (++this.rateWindow.requests > 1200) { res.writeHead(429, { 'Retry-After': '60' }).end(); return; }
    let envelope;
    try { envelope = JSON.parse(raw.toString('utf8')); }
    catch { res.writeHead(400).end(); return; }
    const events = this.events(envelope);
    if (events === null) { res.writeHead(403).end(); return; }
    const received = Date.now();
    try {
      this.store.transaction(() => {
        const insert = this.db.prepare(`
          INSERT INTO whatsapp_external_events(id,installation,account_id,phone_id,provider_key,kind,
            provider_at,received_at,state,payload) VALUES(?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(installation,account_id,phone_id,provider_key) DO NOTHING
        `);
        for (const item of events) {
          const id = randomUUID();
          const result = insert.run(id, this.installation, item.account, item.phone, item.key, item.kind,
            item.providerAt, received, item.kind === 'unsupported' ? 'Review' : 'Pending', JSON.stringify(item.envelope));
          if (result.changes && item.kind === 'message')
            this.media.queue(id, item.phone, item.envelope.entry[0].changes[0].value.messages[0]);
        }
      });
    } catch {
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200).end();
  }

  events(root) {
    if (root?.object !== 'whatsapp_business_account' || !asArray(root.entry).length) return null;
    const result = [];
    for (const entry of root.entry) {
      if (!this.accounts.has(entry?.id) || !asArray(entry.changes).length) return null;
      for (const change of entry.changes) {
        const value = change?.value;
        const phone = value?.metadata?.phone_number_id;
        if (phone != null && !this.identities.has(entry.id + ':' + phone)) return null;
        const emit = (kind, key, providerAt, filtered) => result.push({
          account: entry.id, phone: phone ?? '', kind, key, providerAt,
          envelope: { object: root.object, entry: [{ id: entry.id, changes: [{ field: change?.field ?? '', value: filtered }] }] }
        });
        if (change?.field !== 'messages' || !phone || value?.messaging_product !== 'whatsapp') {
          emit('unsupported', 'unsupported:' + hex(JSON.stringify(change ?? null)), null, value ?? {});
          continue;
        }
        const submit = (name, kind, item, key) => {
          const contacts = name === 'messages'
            ? asArray(value.contacts).filter(contact => contact?.wa_id === item?.from).slice(0,1) : [];
          emit(kind, key, providerTime(item?.timestamp), { metadata: { phone_number_id: phone },
            messaging_product: 'whatsapp', contacts, [name]: [item] });
        };
        for (const message of asArray(value.messages)) {
          const id = message?.id;
          if (typeof id === 'string' && id.length <= 512 && id.startsWith('wamid.') && providerTime(message?.timestamp) !== null)
            submit('messages', 'message', message, 'message:' + id);
          else
            submit('messages', 'unsupported', message, 'message-unsupported:' + hex(JSON.stringify(message)));
        }
        for (const status of asArray(value.statuses)) {
          const id = status?.id;
          const at = providerTime(status?.timestamp);
          if (typeof id === 'string' && id.length <= 512 && id.startsWith('wamid.') && at !== null &&
              ['sent','delivered','read','failed'].includes(status?.status))
            submit('statuses', 'status', status, ['status',id,status.status,at].join(':'));
          else
            submit('statuses', 'unsupported', status, 'status-unsupported:' + hex(JSON.stringify(status)));
        }
        if (!asArray(value.messages).length && !asArray(value.statuses).length)
          emit('unsupported', 'unsupported:' + hex(JSON.stringify(change)), null, value);
      }
    }
    return result;
  }

  pending(cursor) {
    this.requireEnabled();
    let after = 0;
    if (cursor) {
      const decoded = Buffer.from(cursor, 'base64url').toString('ascii');
      if (!/^\d{1,16}$/.test(decoded) || Buffer.from(decoded).toString('base64url') !== cursor ||
          !Number.isSafeInteger(Number(decoded))) fail(400, 'invalid_cursor', 'Invalid WhatsApp cursor.');
      after = Number(decoded);
    }
    const rows = this.db.prepare(`
      SELECT sequence,id,account_id AS accountId,phone_id AS phoneNumberId,kind,provider_at AS providerTimestamp,
        received_at AS receivedAt,attempts,payload,
        (select m.event_id from whatsapp_staged_media m where m.event_id=whatsapp_external_events.id) AS mediaId
      FROM whatsapp_external_events WHERE installation=? AND sequence>? AND state='Pending' AND retry_at<=?
      ORDER BY sequence LIMIT 21
    `).all(this.installation, after, Date.now());
    const hasMore = rows.length > 20;
    const page = rows.slice(0,20);
    return { accountIds: [...this.accounts].sort(), items: page.map(({ sequence, payload, ...item }) => ({
      ...item, envelope: JSON.parse(payload)
    })), hasMore, nextCursor: hasMore ? Buffer.from(String(page.at(-1).sequence)).toString('base64url') : null };
  }

  acknowledge(id, disposition, attempt) {
    this.requireEnabled();
    if (!['imported','retry','review'].includes(disposition) || !Number.isSafeInteger(attempt) || attempt < 0)
      fail(400, 'invalid_acknowledgment', 'Supply the event disposition and attempt.');
    return this.store.transaction(() => {
      const event = this.db.prepare('SELECT state,attempts,cycle_start FROM whatsapp_external_events WHERE installation=? AND id=?')
        .get(this.installation,id);
      if (!event) fail(404, 'event_unavailable', 'WhatsApp event is unavailable.');
      if (event.state !== 'Pending' || attempt !== event.attempts) return { state: event.state };
      const attempts = event.attempts + 1;
      const cycleAttempts = attempts - event.cycle_start;
      const state = disposition === 'imported' ? 'Acknowledged' : disposition === 'review' || cycleAttempts >= 8 ? 'Review' : 'Pending';
      this.db.prepare(`
        UPDATE whatsapp_external_events SET state=?,attempts=?,retry_at=?,acknowledged_at=? WHERE installation=? AND id=?
      `).run(state, attempts, state === 'Pending' ? Date.now() + Math.min(3600, 15 * (2 ** cycleAttempts)) * 1000 : 0,
        state === 'Acknowledged' ? Date.now() : null, this.installation, id);
      return { state };
    });
  }

  status() {
    this.requireEnabled();
    return this.db.prepare(`
      SELECT max(received_at) AS lastReceiptAt,min(received_at) FILTER(WHERE state='Pending') AS oldestPendingAt,
        count(*) FILTER(WHERE state='Pending') AS pendingCount,count(*) FILTER(WHERE state='Review') AS reviewCount,
        (select count(*) from whatsapp_staged_media where state='Pending') AS mediaBacklog,
        (select count(*) from whatsapp_staged_media where state='Review') AS mediaReviewCount,
        max(acknowledged_at) AS lastAcknowledgedAt FROM whatsapp_external_events WHERE installation=?
    `).get(this.installation);
  }

  review() {
    this.requireEnabled();
    return { items: this.db.prepare(`
      SELECT id,kind,received_at AS receivedAt,attempts FROM whatsapp_external_events
      WHERE installation=? AND state='Review' ORDER BY received_at,id LIMIT 50
    `).all(this.installation) };
  }

  retry(id) {
    this.requireEnabled();
    const result = this.db.prepare(`
      UPDATE whatsapp_external_events SET state='Pending',attempts=attempts+1,cycle_start=attempts+1,retry_at=0
      WHERE id=? AND installation=? AND state='Review' AND kind<>'unsupported'
    `).run(id,this.installation);
    if (!result.changes) fail(409,'event_not_retryable','This WhatsApp event is not available for retry.');
    return { state:'Pending' };
  }
}
