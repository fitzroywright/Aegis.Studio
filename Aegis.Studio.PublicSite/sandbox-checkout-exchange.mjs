import { randomUUID } from 'node:crypto';
import { fail } from './intake-store.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const digest = /^[0-9a-f]{64}$/i;
const scenarios = new Set(['success', 'delayed', 'timeout', 'declined', 'failed', 'cancelled']);
const snapshotLifetime = 90_000;

export class SandboxCheckoutExchange {
  constructor(store, publication, now = Date.now) {
    this.store = store;
    this.db = store.db;
    this.publication = publication;
    this.now = now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sandbox_checkout_events(
        id TEXT PRIMARY KEY, publication_id TEXT NOT NULL, client_id TEXT NOT NULL,
        event_key TEXT NOT NULL, kind TEXT NOT NULL, order_id TEXT, payload TEXT NOT NULL,
        received INTEGER NOT NULL, response_status INTEGER, response_json TEXT,
        UNIQUE(publication_id,client_id,event_key)
      );
      CREATE TABLE IF NOT EXISTS sandbox_checkout_snapshots(
        publication_id TEXT NOT NULL, client_id TEXT NOT NULL, received INTEGER NOT NULL,
        view_json TEXT NOT NULL, downloads_json TEXT NOT NULL,
        PRIMARY KEY(publication_id,client_id)
      );
      CREATE INDEX IF NOT EXISTS sandbox_checkout_pending ON sandbox_checkout_events(received,id)
        WHERE response_status IS NULL;
    `);
  }

  requireEnabled() {
    if (!this.publication) fail(404, 'checkout_unavailable', 'Checkout is unavailable.');
  }

  enqueue(client, key, kind, orderId, data) {
    const payload = JSON.stringify(data);
    return this.store.transaction(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO sandbox_checkout_events
          (id,publication_id,client_id,event_key,kind,order_id,payload,received)
        VALUES (?,?,?,?,?,?,?,?)
      `).run(randomUUID(), this.publication, client, key, kind, orderId, payload, this.now());
      const item = this.db.prepare(`
        SELECT * FROM sandbox_checkout_events WHERE publication_id=? AND client_id=? AND event_key=?
      `).get(this.publication, client, key);
      if (item.payload !== payload)
        fail(409, 'checkout_conflict', 'This checkout reference belongs to a different request.');
      return item;
    });
  }

  snapshot(client) {
    return this.db.prepare(`
      SELECT * FROM sandbox_checkout_snapshots WHERE publication_id=? AND client_id=? AND received>?
    `).get(this.publication, client, this.now() - snapshotLifetime);
  }

  view(client) {
    this.requireEnabled();
    const current = this.snapshot(client);
    if (!current || current.received < this.now() - 15_000)
      this.enqueue(client, 'view:' + Math.floor(this.now() / 15_000), 'view', null, {});
    return current ? JSON.parse(current.view_json) : null;
  }

  downloadHash(client, version) {
    const current = this.snapshot(client);
    return current ? JSON.parse(current.downloads_json)[version] : null;
  }

  checkout(client, method, orderId, data) {
    this.requireEnabled();
    if (orderId && !uuid.test(orderId)) fail(404, 'order_unavailable', 'Checkout is unavailable.');
    if (method === 'POST' && !orderId) {
      const { id, versions, coupon } = data;
      if (!uuid.test(id) || !Array.isArray(versions) || versions.length < 1 || versions.length > 3 ||
          !versions.every(version => uuid.test(version)) || new Set(versions).size !== versions.length ||
          (coupon != null && (typeof coupon !== 'string' || coupon.length > 80)))
        fail(400, 'invalid_cart', 'Choose available demo photographs and a valid coupon.');
      return this.response(this.enqueue(client, 'cart:' + id, 'cart', id, { id, versions: [...versions].sort(), coupon: coupon?.trim() || '' }));
    }
    if (method === 'POST') {
      if (!scenarios.has(data.scenario)) fail(400, 'invalid_scenario', 'Choose a valid simulation.');
      const order = this.latestOrder(client, orderId);
      if (!order || order.response_status !== 200) fail(404, 'order_unavailable', 'Checkout is unavailable.');
      return this.response(this.enqueue(client, 'simulation:' + orderId, 'simulation', orderId, { scenario: data.scenario }));
    }
    if (!orderId) return { status: 200, body: this.view(client) ?? { eligibleVersions: [], purchasedVersions: [], openOrder: null } };

    const order = this.latestOrder(client, orderId);
    if (!order) fail(404, 'order_unavailable', 'Checkout is unavailable.');
    const response = this.response(order);
    if (response.status === 200 && ['Processing', 'PendingVerification'].includes(response.body.status) &&
        order.received <= this.now() - 1_000) {
      this.enqueue(client, 'status:' + orderId + ':' + Math.floor(this.now() / 3_000), 'status', orderId, {});
    }
    return response;
  }

  latestOrder(client, id) {
    return this.db.prepare(`
      SELECT * FROM sandbox_checkout_events WHERE publication_id=? AND client_id=? AND order_id=?
      ORDER BY received DESC,rowid DESC LIMIT 1
    `).get(this.publication, client, id);
  }

  response(item) {
    if (item.response_status === null)
      return { status: 202, body: { id: item.order_id, status: 'AwaitingStudio' } };
    return { status: item.response_status, body: JSON.parse(item.response_json) };
  }

  pending() {
    this.requireEnabled();
    const events = this.db.prepare(`
      SELECT id,publication_id AS publicationId,client_id AS clientId,kind,order_id AS orderId,payload
      FROM sandbox_checkout_events WHERE publication_id=? AND response_status IS NULL ORDER BY received,rowid LIMIT 40
    `).all(this.publication);
    return { items: events.map(({ payload, ...event }) => ({ ...event, payload: JSON.parse(payload) })) };
  }

  acknowledge(id, result) {
    this.requireEnabled();
    const { status, body, view, downloads = {} } = result;
    const observed = Date.parse(result.observedAt);
    if (![200,400,403,404,409,503].includes(status) || !body || typeof body !== 'object' || Array.isArray(body) ||
        !downloads || typeof downloads !== 'object' || Array.isArray(downloads) ||
        !Object.entries(downloads).every(([version, hash]) => uuid.test(version) && digest.test(hash)) ||
        (view != null && (typeof view !== 'object' || Array.isArray(view) || !Number.isFinite(observed) || observed > this.now() + 5_000)))
      fail(400, 'invalid_acknowledgment', 'Supply a valid sandbox checkout result.');
    const bodyJson = JSON.stringify(body);
    return this.store.transaction(() => {
      const item = this.db.prepare('SELECT * FROM sandbox_checkout_events WHERE id=? AND publication_id=?').get(id, this.publication);
      if (!item) fail(404, 'event_unavailable', 'Sandbox event is unavailable.');
      if (item.response_status !== null) return { acknowledged: true };
      this.db.prepare('UPDATE sandbox_checkout_events SET response_status=?,response_json=? WHERE id=?').run(status, bodyJson, id);
      if (view) this.db.prepare(`
        INSERT INTO sandbox_checkout_snapshots VALUES(?,?,?,?,?)
        ON CONFLICT(publication_id,client_id) DO UPDATE SET received=excluded.received,
          view_json=excluded.view_json,downloads_json=excluded.downloads_json
        WHERE excluded.received >= sandbox_checkout_snapshots.received
      `).run(item.publication_id, item.client_id, Math.min(observed, this.now()), JSON.stringify(view), JSON.stringify(downloads));
      return { acknowledged: true };
    });
  }
}
