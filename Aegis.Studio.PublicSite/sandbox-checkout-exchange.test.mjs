import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { IntakeStore } from './intake-store.mjs';
import { SandboxCheckoutExchange } from './sandbox-checkout-exchange.mjs';

test('sandbox checkout waits for Studio and scopes carts, simulated payments and original grants', () => {
  const database = new IntakeStore(':memory:');
  try {
    let now = Date.now();
    const publication = randomUUID(), client = randomUUID(), stranger = randomUUID(), photo = randomUUID(), order = randomUUID();
    const exchange = new SandboxCheckoutExchange(database, publication, () => now);
    const cart = { id: order, versions: [photo] };
    assert.equal(exchange.view(client), null);
    const [view] = exchange.pending().items;
    assert.equal(view.kind, 'view');
    const initial = { eligibleVersions: [photo], purchasedVersions: [], openOrder: null };
    exchange.acknowledge(view.id, { status: 200, body: initial, view: initial, observedAt: new Date(now).toISOString() });
    assert.deepEqual(exchange.view(client), initial);

    assert.deepEqual(exchange.checkout(client, 'POST', undefined, cart),
      { status: 202, body: { id: order, status: 'AwaitingStudio' } });
    assert.equal(exchange.checkout(client, 'POST', undefined, cart).status, 202);
    assert.throws(() => exchange.checkout(client, 'POST', undefined, { ...cart, coupon: 'OTHER' }), { status: 409 });
    assert.throws(() => exchange.checkout(stranger, 'GET', order), { status: 404 });
    assert.equal(exchange.pending().items.length, 1);
    const [create] = exchange.pending().items;
    const priced = { id: order, status: 'AwaitingPayment', total: 100, currency: 'JMD' };
    exchange.acknowledge(create.id, { status: 200, body: priced });
    assert.deepEqual(exchange.checkout(client, 'GET', order), { status: 200, body: priced });

    assert.throws(() => exchange.checkout(client, 'POST', order, { scenario: 'settlement' }), { status: 400 });
    assert.equal(exchange.checkout(client, 'POST', order, { scenario: 'success' }).status, 202);
    assert.equal(exchange.downloadHash(client, photo), undefined);
    const [pay] = exchange.pending().items;
    assert.equal(pay.kind, 'simulation');
    const captured = { ...priced, status: 'Captured' };
    const approved = { ...initial, purchasedVersions: [photo] };
    exchange.acknowledge(pay.id, { status: 200, body: captured, view: approved,
      observedAt: new Date(now).toISOString(), downloads: { [photo]: 'a'.repeat(64) } });
    assert.equal(exchange.checkout(client, 'GET', order).body.status, 'Captured');
    assert.equal(exchange.downloadHash(client, photo), 'a'.repeat(64));
    assert.equal(exchange.downloadHash(stranger, photo), null);
    now += 90_001;
    assert.equal(exchange.downloadHash(client, photo), null);
    assert.deepEqual(exchange.pending().items, []);
  } finally {
    database.close();
  }
});
