import { createHash, randomUUID } from 'node:crypto';
import { fail } from './intake-store.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const leaseMs = 180_000;
const pdfLimit = 2 * 1024 * 1024;
const hashToken = token => createHash('sha256').update(token, 'ascii').digest('hex');

export class QuotationExchange {
  constructor(store, now = Date.now) {
    this.store = store;
    this.now = now;
    this.db = store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS quotation_publications(
        series_id TEXT PRIMARY KEY, quote_id TEXT NOT NULL, revision INTEGER NOT NULL,
        edit_version INTEGER NOT NULL, grant_hash TEXT UNIQUE, expires INTEGER NOT NULL,
        fresh_until INTEGER NOT NULL, view_json TEXT, pdf BLOB
      );
      CREATE TABLE IF NOT EXISTS quotation_customer_decisions(
        id TEXT PRIMARY KEY, series_id TEXT NOT NULL, quote_id TEXT NOT NULL,
        revision INTEGER NOT NULL, edit_version INTEGER NOT NULL, grant_hash TEXT NOT NULL,
        decision TEXT NOT NULL, received INTEGER NOT NULL, outcome TEXT, result_json TEXT,
        UNIQUE(quote_id, revision, edit_version, grant_hash)
      );
      CREATE INDEX IF NOT EXISTS quotation_decisions_pending
        ON quotation_customer_decisions(received,id) WHERE outcome IS NULL;
    `);
  }

  publish(seriesId, snapshot) {
    const { quoteId, revision, editVersion, grantHash = null, view = null } = snapshot;
    const observed = Date.parse(snapshot.observedAt);
    if (!uuid.test(seriesId) || !uuid.test(quoteId) || !Number.isSafeInteger(revision) || revision < 1 ||
        !Number.isSafeInteger(editVersion) || editVersion < 1)
      fail(400, 'invalid_quotation', 'Supply a valid quotation revision.');
    const expires = grantHash === null ? 0 : Date.parse(snapshot.expiresAt);
    const pdf = grantHash === null ? null : Buffer.from(String(snapshot.pdf || ''), 'base64');
    if (grantHash !== null && (!digest.test(grantHash) || !Number.isFinite(expires) ||
        !Number.isFinite(observed) || observed > this.now() + 5_000 ||
        !view || typeof view !== 'object' || Array.isArray(view) ||
        view.revision !== revision || !['AwaitingAcceptance', 'Accepted', 'Declined'].includes(view.status) ||
        pdf.length > pdfLimit || pdf.subarray(0, 5).toString('ascii') !== '%PDF-'))
      fail(400, 'invalid_quotation', 'Supply a valid quotation view, PDF and capability.');
    const viewJson = view === null ? null : JSON.stringify(view);
    const freshUntil = grantHash === null ? 0 : Math.min(expires, observed + leaseMs, this.now() + leaseMs);
    return this.store.transaction(() => {
      const current = this.db.prepare('SELECT * FROM quotation_publications WHERE series_id=?').get(seriesId);
      if (current && (revision < current.revision || (revision === current.revision && editVersion < current.edit_version)))
        return { applied: false };
      if (current && revision === current.revision && (quoteId !== current.quote_id ||
          (editVersion === current.edit_version && (grantHash !== current.grant_hash ||
            expires !== current.expires || viewJson !== current.view_json ||
            (pdf && !pdf.equals(current.pdf))))))
        fail(409, 'quotation_revision_conflict', 'This quotation revision has different published content.');
      this.db.prepare(`
        INSERT INTO quotation_publications VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(series_id) DO UPDATE SET quote_id=excluded.quote_id,revision=excluded.revision,
          edit_version=excluded.edit_version,grant_hash=excluded.grant_hash,expires=excluded.expires,
          fresh_until=CASE WHEN quotation_publications.revision=excluded.revision AND
            quotation_publications.edit_version=excluded.edit_version
            THEN max(quotation_publications.fresh_until,excluded.fresh_until) ELSE excluded.fresh_until END,
          view_json=excluded.view_json,pdf=excluded.pdf
      `).run(seriesId, quoteId, revision, editVersion, grantHash, expires, freshUntil, viewJson, pdf);
      return { applied: true };
    });
  }

  customer(capability, operation, decision) {
    if (!digest.test(capability)) fail(404, 'quotation_unavailable', 'Quotation link is unavailable.');
    const hash = hashToken(capability);
    return this.store.transaction(() => {
      const publication = this.db.prepare(`
        SELECT * FROM quotation_publications WHERE grant_hash=? AND expires>? AND fresh_until>?
      `).get(hash, this.now(), this.now());
      if (!publication) fail(404, 'quotation_unavailable', 'Quotation link is unavailable.');
      if (operation === 'pdf') return publication.pdf;
      const view = JSON.parse(publication.view_json);
      const pending = this.db.prepare(`
        SELECT * FROM quotation_customer_decisions
        WHERE quote_id=? AND revision=? AND edit_version=? AND grant_hash=?
      `).get(publication.quote_id, publication.revision, publication.edit_version, hash);
      if (operation === 'decision') {
        if (!['accept', 'decline'].includes(decision)) fail(400, 'invalid_decision', 'Select accept or decline.');
        if (pending && pending.decision !== decision)
          fail(409, 'decision_conflict', 'A different decision was already submitted.');
        if (!pending && view.status !== 'AwaitingAcceptance')
          fail(409, 'quotation_closed', 'This quotation is no longer awaiting a decision.');
        if (!pending) this.db.prepare(`
          INSERT INTO quotation_customer_decisions
            (id,series_id,quote_id,revision,edit_version,grant_hash,decision,received)
          VALUES (?,?,?,?,?,?,?,?)
        `).run(randomUUID(), publication.series_id, publication.quote_id,
          publication.revision, publication.edit_version, hash, decision, this.now());
      }
      if (pending?.outcome === 'applied') return { view: JSON.parse(pending.result_json), pending: false };
      if (pending?.outcome === 'rejected') return { view: { ...view, decisionStatus: 'Rejected' }, pending: false };
      const awaitingStudio = Boolean(pending || operation === 'decision');
      return { view: awaitingStudio ? { ...view, decisionStatus: 'Pending' } : view, pending: awaitingStudio };
    });
  }

  pending() {
    const items = this.db.prepare(`
      SELECT id,series_id AS seriesId,quote_id AS quoteId,revision,edit_version AS editVersion,
        grant_hash AS grantHash,decision,received
      FROM quotation_customer_decisions WHERE outcome IS NULL ORDER BY received,id LIMIT 50
    `).all();
    return { items };
  }

  acknowledge(id, result) {
    if (!['applied', 'rejected'].includes(result.outcome) ||
        (result.outcome === 'applied' && (!result.view || typeof result.view !== 'object' || Array.isArray(result.view))))
      fail(400, 'invalid_acknowledgment', 'Supply the quotation decision outcome.');
    const view = result.outcome === 'applied' ? JSON.stringify(result.view) : null;
    return this.store.transaction(() => {
      const item = this.db.prepare('SELECT outcome,result_json,decision FROM quotation_customer_decisions WHERE id=?').get(id);
      if (!item) fail(404, 'decision_unavailable', 'Quotation decision is unavailable.');
      if (result.outcome === 'applied' && result.view.status !== (item.decision === 'accept' ? 'Accepted' : 'Declined'))
        fail(400, 'invalid_acknowledgment', 'The quotation status does not match the decision.');
      if (item.outcome !== null && (item.outcome !== result.outcome || item.result_json !== view))
        fail(409, 'acknowledgment_conflict', 'This decision already has a different outcome.');
      if (item.outcome === null) this.db.prepare(
        'UPDATE quotation_customer_decisions SET outcome=?,result_json=? WHERE id=?'
      ).run(result.outcome, view, id);
      return { outcome: result.outcome };
    });
  }
}
