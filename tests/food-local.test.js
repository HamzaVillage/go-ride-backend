const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createLocalFoodApp } = require('../scripts/serveFoodLocal');
const { people } = require('../scripts/foodLocalFixtures');

test('local MariaDB food checkout, kitchen, bike delivery and self pickup', { skip: process.env.FOOD_LOCAL_TEST !== '1' }, async t => {
  const { app, pool, tick } = await createLocalFoodApp();
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await pool.end();
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const { tokens, locations, bikePoint } = await fetch(base + '/local/fixtures').then(response => response.json());

  async function api(role, route, body, status = 200) {
    const headers = { Authorization: 'Bearer ' + tokens[role] };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(base + '/food' + route, {
      method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result.data;
  }

  function basket(type, point = locations.nearby) {
    return {
      branch_id: 1, fulfillment_type: type, ...(type === 'delivery' ? { delivery: point } : {}),
      items: [{ item_id: 1, variant_id: 2, quantity: 1, modifier_ids: [1] }],
    };
  }

  const query = new URLSearchParams({ fulfillment_type: 'delivery', q: 'Zinger', lat: locations.nearby.lat, lng: locations.nearby.lng });
  assert.deepEqual((await api('customer', '/restaurants?' + query)).branches.map(branch => branch.id), [1]);
  query.set('lat', locations.tooFar.lat);
  assert.deepEqual((await api('customer', '/restaurants?' + query)).branches, []);
  await api('customer', '/quotes', basket('delivery', locations.tooFar), 409);
  assert.equal((await api('customer', '/branches/1/menu?fulfillment_type=pickup')).items[0].variants.length, 2);
  const menuAvailability = '/merchant/branches/1/menu/1/availability';
  await api('other', menuAvailability, { sold_out: true }, 403);
  await api('merchant', menuAvailability, { sold_out: true });
  await api('customer', '/quotes', basket('pickup'), 409);
  await api('merchant', menuAvailability, { sold_out: false });

  const deliveryQuote = await api('customer', '/quotes', basket('delivery'));
  assert.equal(deliveryQuote.total_minor, 95000);
  assert.equal(deliveryQuote.discount_minor, 15000);
  await api('other', '/orders', { quote_id: deliveryQuote.quote_id, idempotency_key: randomUUID() }, 409);
  const request = { quote_id: deliveryQuote.quote_id, idempotency_key: randomUUID() };
  const [first, repeated] = await Promise.all([api('customer', '/orders', request), api('customer', '/orders', request)]);
  assert.equal(first.id, repeated.id);
  const deliveryId = first.id;
  await api('other', '/orders/' + deliveryId, undefined, 404);
  await api('other', '/merchant/branches/1/inbox', undefined, 403);
  assert.ok((await api('merchant', '/merchant/branches/1/inbox')).some(order => order.id === deliveryId));

  const merchantPath = '/merchant/branches/1/orders/' + deliveryId;
  await api('merchant', merchantPath + '/accept', { prep_minutes: 5 });
  await api('merchant', merchantPath + '/ready', {});
  await api('car', '/driver/presence', { ...bikePoint, online: true }, 403);
  await api('bike', '/driver/presence', { ...bikePoint, online: true });
  await tick();
  const offers = await api('bike', '/driver/jobs');
  assert.ok(offers.offers.some(offer => offer.id === deliveryId && offer.delivery_address === undefined));
  await api('car', '/driver/offers/' + deliveryId + '/accept', {}, 403);
  await api('bike', '/driver/offers/' + deliveryId + '/accept', {});
  const jobs = await api('bike', '/driver/jobs');
  assert.equal(jobs.current.id, deliveryId);
  assert.equal(jobs.current.delivery_address, locations.nearby.address);
  await api('bike', '/driver/orders/' + deliveryId + '/pickup', { code: jobs.current.pickup_code });
  const inTransit = await api('customer', '/orders/' + deliveryId);
  assert.equal(inTransit.status, 'picked_up');
  await api('bike', '/driver/orders/' + deliveryId + '/deliver', { code: inTransit.handoff_code, cash_received: true });
  assert.equal((await api('customer', '/orders/' + deliveryId)).payment.state, 'collected');

  const pickupQuote = await api('customer', '/quotes', basket('pickup'));
  assert.equal(pickupQuote.total_minor, 85000);
  const pickup = await api('customer', '/orders', { quote_id: pickupQuote.quote_id, idempotency_key: randomUUID() });
  const pickupPath = '/merchant/branches/1/orders/' + pickup.id;
  await api('merchant', pickupPath + '/accept', { prep_minutes: 10 });
  await api('merchant', pickupPath + '/ready', {});
  await tick();
  assert.equal((await api('bike', '/driver/jobs')).offers.some(offer => offer.id === pickup.id), false);
  const ready = await api('customer', '/orders/' + pickup.id);
  await api('merchant', pickupPath + '/collect', { code: ready.handoff_code, cash_received: false }, 400);
  await api('merchant', pickupPath + '/collect', { code: ready.handoff_code, cash_received: true });
  assert.equal((await api('customer', '/orders/' + pickup.id)).status, 'collected');
  const [ledger] = await pool.execute('SELECT entry_type,amount_minor FROM food_ledger_entries WHERE order_id=?', [pickup.id]);
  assert.ok(ledger.some(entry => entry.entry_type === 'merchant_cash_collected' && entry.amount_minor === 85000));

  const lastQuote = await api('customer', '/quotes', basket('pickup'));
  const expired = await api('customer', '/orders', { quote_id: lastQuote.quote_id, idempotency_key: randomUUID() });
  await pool.execute('UPDATE food_orders SET response_by=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=? AND customer_id=?', [expired.id, people.customer]);
  await tick();
  const final = await api('customer', '/orders/' + expired.id);
  assert.equal(final.status, 'expired');
  assert.equal(final.payment.state, 'void');

  const branchName = 'Local test ' + randomUUID();
  const branchInput = {
    restaurant: 'Burger House', branch: branchName, address: 'Local pickup counter',
    lat: 31.5145, lng: 74.3467, delivery: false, pickup: true,
    delivery_metres: 4000, item: 'Test pickup sandwich', price_minor: 44000,
  };
  const opsRequest = role => fetch(base + '/local/ops/branches', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tokens[role], 'Content-Type': 'application/json' },
    body: JSON.stringify(branchInput),
  });
  assert.equal((await opsRequest('customer')).status, 403);
  const registered = await opsRequest('ops');
  assert.equal(registered.status, 201);
  const { data: branch } = await registered.json();
  assert.equal((await api('customer', '/branches/' + branch.id + '/menu?fulfillment_type=pickup')).items[0].price_minor, 44000);
  assert.ok((await api('merchant', '/merchant/branches')).some(entry => entry.id === branch.id));
  await api('customer', '/branches/' + branch.id + '/menu?fulfillment_type=delivery', undefined, 409);
});
