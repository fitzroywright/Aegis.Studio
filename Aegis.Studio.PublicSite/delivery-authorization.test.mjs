import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { IntakeStore } from './intake-store.mjs';
import { GalleryDeliveryGrants } from './gallery-delivery-grants.mjs';
import { QuotationExchange } from './quotation-exchange.mjs';

test('expired delivery grants fail closed and old updates cannot undo revocation', () => {
  const store = new IntakeStore(':memory:');
  try {
    let now = Date.now();
    const grants = new GalleryDeliveryGrants(store, () => now);
    const publication = randomUUID(), client = randomUUID(), version = randomUUID();
    store.db.prepare('INSERT INTO galleries(id,client_id,payload) VALUES(?,?,?)')
      .run(publication,client,JSON.stringify({ published: true, items: [{versionId:version}] }));
    const data = { clientId: client, generation: 1, expiresAt: new Date(now + 60_000).toISOString(), versionIds: [version] };
    assert.equal(grants.publish(publication, data).applied, true);
    assert.equal(grants.permits(publication, client, version), true);
    assert.equal(grants.permits(publication, randomUUID(), version), false);
    now += 60_001;
    assert.equal(grants.permits(publication, client, version), false);
    assert.equal(grants.publish(publication, { ...data, generation: 3, versionIds: [] }).applied, true);
    assert.equal(grants.publish(publication, { ...data, generation: 2, expiresAt: new Date(now+5000).toISOString() }).applied, false);
    assert.equal(grants.permits(publication, client, version), false);
  } finally { store.close(); }
});

test('a delayed quotation refresh cannot extend the authoritative observation window', () => {
  const store = new IntakeStore(':memory:');
  try {
    let now = Date.now();
    const quotes = new QuotationExchange(store, () => now);
    const series = randomUUID(), quoteId = randomUUID(), token = randomBytes(32).toString('hex');
    const snapshot = { quoteId, revision: 1, editVersion: 2, observedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 600_000).toISOString(), grantHash: createHash('sha256').update(token).digest('hex'),
      view: { revision: 1, status: 'AwaitingAcceptance' }, pdf: Buffer.from('%PDF-1.4').toString('base64') };
    assert.equal(quotes.publish(series, snapshot).applied, true);
    now += 179_000;
    assert.equal(quotes.publish(series, snapshot).applied, true);
    assert.equal(quotes.customer(token, 'view').view.status, 'AwaitingAcceptance');
    now += 2000;
    assert.throws(() => quotes.customer(token, 'view'), { status: 404 });
  } finally { store.close(); }
});
