import { fail, galleryIsAvailable } from './intake-store.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxValidity = 120_000;

export class GalleryDeliveryGrants {
  constructor(store, now = Date.now) {
    this.store = store;
    this.db = store.db;
    this.now = now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS gallery_delivery_grants(
        gallery_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, generation INTEGER NOT NULL,
        expires INTEGER NOT NULL, versions_json TEXT NOT NULL
      );
    `);
  }

  publish(id, { clientId, generation, expiresAt, versionIds }) {
    const expires = Date.parse(expiresAt);
    if (!uuid.test(id) || !uuid.test(clientId) || !Number.isSafeInteger(generation) || generation < 1 ||
        !Array.isArray(versionIds) || versionIds.length > 5000 || !versionIds.every(version => uuid.test(version)) ||
        new Set(versionIds).size !== versionIds.length ||
        !Number.isFinite(expires) || (versionIds.length && (expires <= this.now() || expires > this.now() + maxValidity)))
      fail(400, 'invalid_delivery_grant', 'Supply a valid gallery grant with a short expiration.');
    const versions = JSON.stringify([...versionIds].sort());
    return this.store.transaction(() => {
      const previous = this.db.prepare('SELECT * FROM gallery_delivery_grants WHERE gallery_id=?').get(id);
      if (previous?.generation > generation) return { applied: false };
      if (previous?.generation === generation) {
        if (previous.client_id !== clientId || previous.versions_json !== versions || previous.expires !== expires)
          fail(409, 'delivery_grant_conflict', 'This delivery grant generation has different content.');
        return { applied: true };
      }
      if (versionIds.length) {
        const row = this.db.prepare('SELECT client_id,payload FROM galleries WHERE id=?').get(id);
        if (!row || row.client_id !== clientId) fail(404, 'gallery_unavailable', 'Gallery is unavailable.');
        const gallery = JSON.parse(row.payload);
        if (!galleryIsAvailable(gallery) || gallery.previewOnly)
          fail(409, 'gallery_unavailable', 'Gallery is unavailable for final delivery.');
        const allowed = new Set(gallery.items.map(item => item.versionId));
        if (!versionIds.every(version => allowed.has(version)))
          fail(409, 'delivery_asset_unavailable', 'A granted version is absent from the gallery.');
      }
      this.db.prepare(`
        INSERT INTO gallery_delivery_grants VALUES(?,?,?,?,?)
        ON CONFLICT(gallery_id) DO UPDATE SET client_id=excluded.client_id,generation=excluded.generation,
          expires=excluded.expires,versions_json=excluded.versions_json
      `).run(id, clientId, generation, expires, versions);
      return { applied: true };
    });
  }

  permits(id, clientId, version) {
    const row = this.db.prepare(`
      SELECT versions_json FROM gallery_delivery_grants WHERE gallery_id=? AND client_id=? AND expires>?
    `).get(id, clientId, this.now());
    if (!row) return false;
    const versions = JSON.parse(row.versions_json);
    return version === undefined ? versions.length > 0 : versions.includes(version);
  }
}
