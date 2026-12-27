import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fail } from './intake-store.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const kinds = new Set(['view', 'order', 'cart', 'payment', 'reconcile', 'downloads']);

export class GalleryCommerceExchange {
  constructor(store, enabled) {
    this.store = store;
    this.db = store.db;
    this.enabled = enabled;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sandbox_gallery_commerce_events(
        id TEXT PRIMARY KEY, publication_id TEXT NOT NULL, client_id TEXT NOT NULL,
        event_key TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, received INTEGER NOT NULL,
        response_status INTEGER, response_json TEXT, observed INTEGER,
        UNIQUE(publication_id,client_id,event_key)
      );
      CREATE INDEX IF NOT EXISTS sandbox_gallery_commerce_pending ON sandbox_gallery_commerce_events(received,id)
        WHERE response_status IS NULL;
    `);
  }

  requireEnabled() {
    if (!this.enabled) fail(404, 'commerce_unavailable', 'Gallery store unavailable.');
  }

  async request(publication, client, kind, data, requestedId) {
    this.requireEnabled();
    if (!kinds.has(kind) || (requestedId !== null && !uuid.test(requestedId)))
      fail(400, 'invalid_exchange_request', 'Invalid gallery exchange request.');
    const payload = JSON.stringify(data);
    const periodicKey = Math.floor(Date.now() / 5_000);
    const key = kind === 'cart' ? kind + ':' + data.id
      : [kind, data.orderId ?? '', data.version ?? '', periodicKey].join(':');
    const item = this.store.transaction(() => {
      if (!requestedId) this.db.prepare(`
        INSERT OR IGNORE INTO sandbox_gallery_commerce_events
          (id,publication_id,client_id,event_key,kind,payload,received) VALUES(?,?,?,?,?,?,?)
      `).run(randomUUID(), publication, client, key, kind, payload, Date.now());
      const row = requestedId
        ? this.db.prepare('SELECT * FROM sandbox_gallery_commerce_events WHERE id=? AND publication_id=? AND client_id=?')
          .get(requestedId, publication, client)
        : this.db.prepare('SELECT * FROM sandbox_gallery_commerce_events WHERE publication_id=? AND client_id=? AND event_key=?')
          .get(publication, client, key);
      if (!row) fail(404, 'exchange_unavailable', 'Gallery exchange request is unavailable.');
      if (row.kind !== kind || row.payload !== payload)
        fail(409, 'exchange_conflict', 'This gallery exchange request has different details.');
      return row;
    });
    const deadline = Date.now() + 6_000;
    let result = item;
    while (result.response_status === null && Date.now() < deadline) {
      await delay(250);
      result = this.db.prepare('SELECT * FROM sandbox_gallery_commerce_events WHERE id=?').get(item.id);
    }
    if (result.response_status === null)
      return { status: 202, body: { exchangePending: true, exchangeId: item.id, message: 'Awaiting Studio confirmation.' } };
    if (kind === 'downloads' && (result.observed <= Date.now() - 30_000 ||
        (result.response_status === 200 && !(Date.parse(JSON.parse(result.response_json).authorizedUntil) > Date.now()))))
      return { status: 403, body: { message: 'Purchase download authorization expired.' } };
    return { status: result.response_status, body: JSON.parse(result.response_json) };
  }

  pending() {
    this.requireEnabled();
    const rows = this.db.prepare(`
      SELECT id,publication_id AS publicationId,client_id AS clientId,kind,payload
      FROM sandbox_gallery_commerce_events WHERE response_status IS NULL ORDER BY received,rowid LIMIT 40
    `).all();
    return { items: rows.map(({ payload, ...item }) => ({ ...item, payload: JSON.parse(payload) })) };
  }

  acknowledge(id, result) {
    this.requireEnabled();
    const observed = Date.parse(result.observedAt);
    if (![200,400,403,404,409,503].includes(result.status) || !result.body || typeof result.body !== 'object' ||
        Array.isArray(result.body) || !Number.isFinite(observed) || observed > Date.now() + 5_000)
      fail(400, 'invalid_acknowledgment', 'Supply a valid gallery exchange result.');
    return this.store.transaction(() => {
      const row = this.db.prepare('SELECT response_status FROM sandbox_gallery_commerce_events WHERE id=?').get(id);
      if (!row) fail(404, 'exchange_unavailable', 'Gallery exchange request is unavailable.');
      if (row.response_status === null)
        this.db.prepare('UPDATE sandbox_gallery_commerce_events SET response_status=?,response_json=?,observed=? WHERE id=?')
          .run(result.status, JSON.stringify(result.body), Math.min(observed, Date.now()), id);
      return { acknowledged: true };
    });
  }
}
