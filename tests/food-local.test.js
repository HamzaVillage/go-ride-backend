const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createLocalFoodApp } = require('../scripts/serveFoodLocal');
const { people } = require('../scripts/foodLocalFixtures');

test('local MariaDB food checkout, kitchen, bike delivery and self pickup', { skip: process.env.FOOD_LOCAL_TEST !== '1' }, async t => {
  const { server, pool, tick } = await createLocalFoodApp();
  server.listen(0, '127.0.0.1');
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
    const response = await fetch(base + (route.startsWith('/local/') ? route : '/food' + route), {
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

  await api('merchant', '/merchant/branches/1/pause', { resume_missed_orders: true });
  const approval = '/local/ops/bike-drivers/' + people.bike + '/approval';
  await api('customer', approval, { approved: false }, 403);
  await api('ops', '/local/ops/bike-drivers/' + people.car + '/approval', { approved: true }, 404);
  assert.equal((await api('ops', approval, { approved: true })).approved, true);
  const query = new URLSearchParams({ fulfillment_type: 'delivery', q: 'Zinger', lat: locations.nearby.lat, lng: locations.nearby.lng });
  const [burgerBranch] = (await api('customer', '/restaurants?' + query)).branches;
  assert.equal(burgerBranch.id, 1);
  assert.ok(burgerBranch.categories.includes('Burgers'));
  assert.equal(burgerBranch.offer.percent_off, 20);
  query.set('include_dishes', '1');
  const matched = await api('customer', '/restaurants?' + query);
  assert.deepEqual(matched.dishes.map(dish => [dish.branch_id, dish.name, dish.price_minor]), [[1, 'Zinger Burger', 85000]]);
  query.delete('include_dishes');
  query.delete('q');
  query.set('category', 'Rice Bowls');
  assert.deepEqual((await api('customer', '/restaurants?' + query)).branches.map(branch => branch.id), [910102]);
  query.delete('category');
  query.set('offers', '1');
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
  await api('ops', approval, { approved: false }, 409);
  assert.equal(jobs.current.delivery_address, locations.nearby.address);
  assert.equal(jobs.current.driver_payout_minor, 10000);
  assert.deepEqual(await api('car', '/driver/eligibility'), { eligible: false, online: false });
  await api('bike', '/driver/orders/' + deliveryId + '/pickup', { code: jobs.current.pickup_code }, 409);
  await api('bike', '/driver/orders/' + deliveryId + '/arrive', {});
  await api('merchant', merchantPath + '/handoff', { code: '000000' }, 400);
  await api('merchant', merchantPath + '/handoff', { code: jobs.current.pickup_code });
  await api('bike', '/driver/orders/' + deliveryId + '/pickup', { code: jobs.current.pickup_code });
  await api('other', '/orders/' + deliveryId + '/tracking', undefined, 404);
  const tracking = await api('customer', '/orders/' + deliveryId + '/tracking');
  assert.equal(Number(tracking.driver_latitude), bikePoint.lat);
  const driverIssue = await api('bike', '/driver/orders/' + deliveryId + '/issue', { reason: 'wrong_pin', note: 'Address confirmed with customer.' });
  assert.equal(driverIssue.status, 'open');
  const inTransit = await api('customer', '/orders/' + deliveryId);
  assert.equal(inTransit.status, 'picked_up');
  const receipt = { code: inTransit.handoff_code, cash_received: true };
  await api('bike', '/driver/orders/' + deliveryId + '/deliver', receipt);
  await api('bike', '/driver/orders/' + deliveryId + '/deliver', receipt);
  assert.equal((await api('customer', '/orders/' + deliveryId)).payment.state, 'collected');
  const reconciliationPath = '/local/ops/orders/' + deliveryId + '/reconcile';
  const count = { counted_minor: 95000, request_key: randomUUID() };
  await api('customer', reconciliationPath, count, 403);
  await api('ops', reconciliationPath, { counted_minor: 94000, request_key: randomUUID() }, 400);
  assert.equal((await api('ops', reconciliationPath, count)).matched, true);
  assert.equal((await api('ops', reconciliationPath, count)).matched, true);
  const [[recorded]] = await pool.execute('SELECT COUNT(*) AS total FROM food_cash_reconciliations WHERE order_id=?', [deliveryId]);
  assert.equal(recorded.total, 1);
  assert.equal((await api('bike', '/driver/jobs')).history[0].id, deliveryId);
  const [[commission]] = await pool.execute("SELECT amount_minor FROM food_ledger_entries WHERE order_id=? AND entry_type='driver_payout_due'", [deliveryId]);
  assert.equal(commission.amount_minor, 10000);
  const menuHighlights = (await api('customer', '/branches/1/menu?fulfillment_type=pickup')).highlights;
  assert.ok(menuHighlights.popular.includes(1));
  assert.ok(menuHighlights.recent.includes(1));

  const pickupQuote = await api('customer', '/quotes', basket('pickup'));
  assert.equal(pickupQuote.total_minor, 85000);
  const pickup = await api('customer', '/orders', { quote_id: pickupQuote.quote_id, idempotency_key: randomUUID() });
  const pickupPath = '/merchant/branches/1/orders/' + pickup.id;
  await api('merchant', pickupPath + '/accept', { prep_minutes: 10 });
  await api('merchant', pickupPath + '/ready', {});
  await tick();
  assert.equal((await api('bike', '/driver/jobs')).offers.some(offer => offer.id === pickup.id), false);
  await pool.execute("UPDATE food_orders SET ready_at=UTC_TIMESTAMP(3)-INTERVAL 31 MINUTE WHERE id=?", [pickup.id]);
  await tick();
  const ready = await api('customer', '/orders/' + pickup.id);
  assert.ok(ready.cases.some(issue => issue.reason === 'pickup_no_show' && issue.status === 'open'));
  await api('merchant', pickupPath + '/collect', { code: ready.handoff_code, cash_received: false }, 400);
  await api('merchant', pickupPath + '/collect', { code: ready.handoff_code, cash_received: true });
  const collected = await api('customer', '/orders/' + pickup.id);
  assert.equal(collected.status, 'collected');
  assert.ok(collected.cases.some(issue => issue.reason === 'pickup_no_show' && issue.status === 'resolved'));
  const [ledger] = await pool.execute('SELECT entry_type,amount_minor FROM food_ledger_entries WHERE order_id=?', [pickup.id]);
  assert.ok(ledger.some(entry => entry.entry_type === 'merchant_cash_collected' && entry.amount_minor === 85000));

  const pausePath = '/merchant/branches/1/pause';
  await api('other', pausePath, { fulfillment_type: 'pickup', paused: true }, 403);
  await api('merchant', pausePath, { fulfillment_type: 'pickup', paused: true });
  await api('customer', '/quotes', basket('pickup'), 409);
  const unassignedQuote = await api('customer', '/quotes', basket('delivery'));
  await api('merchant', pausePath, { fulfillment_type: 'pickup', paused: false });
  const unassigned = await api('customer', '/orders', { quote_id: unassignedQuote.quote_id, idempotency_key: randomUUID() });
  const unassignedPath = '/merchant/branches/1/orders/' + unassigned.id;
  await api('merchant', unassignedPath + '/accept', { prep_minutes: 5 });
  await api('merchant', unassignedPath + '/issue', { reason: 'item_unavailable', note: 'A requested option is unavailable.' });
  await api('merchant', unassignedPath + '/ready', {});
  const customerIssuePath = '/orders/' + unassigned.id + '/issues';
  const cancelReport = { reason: 'cancel_request', note: 'Please cancel the delayed order.' };
  await api('other', customerIssuePath, cancelReport, 404);
  const reported = await api('customer', customerIssuePath, cancelReport);
  const duplicate = await api('customer', customerIssuePath, cancelReport);
  assert.equal(reported.id, duplicate.id);

  await tick();
  assert.ok((await api('bike', '/driver/jobs')).offers.some(offer => offer.id === unassigned.id));
  await api('bike', '/driver/offers/' + unassigned.id + '/decline', {});
  assert.ok(!(await api('bike', '/driver/jobs')).offers.some(offer => offer.id === unassigned.id));
  await api('bike', '/driver/offers/' + unassigned.id + '/accept', {}, 409);

  const setDispatchLate = () => pool.execute("UPDATE food_orders SET dispatch_deadline_at=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?", [unassigned.id]);
  await setDispatchLate();
  await tick();
  const findBikeCase = async () => (await api('customer', '/orders/' + unassigned.id)).cases.find(issue => issue.reason === 'no_bike');
  const bikeCase = await findBikeCase();
  assert.equal(bikeCase.status, 'open');
  await api('bike', '/driver/offers/' + unassigned.id + '/accept', {}, 409);
  const resolvePath = '/local/ops/cases/' + bikeCase.id + '/resolve';
  await api('customer', resolvePath, { action: 'retry_dispatch', note: 'Retry.' }, 403);
  await api('ops', resolvePath, { action: 'retry_dispatch', note: 'Try again in the current zone.' });
  assert.equal((await findBikeCase()).status, 'resolved');
  await setDispatchLate();
  await tick();
  assert.equal((await findBikeCase()).status, 'open');
  const decision = { action: 'cancel_order', note: 'No bike after retry. Review with branch.', merchant_minor: 10000, platform_minor: 15000 };
  await api('ops', resolvePath, { ...decision, platform_minor: 1000000 }, 400);
  await api('ops', resolvePath, decision);
  await api('ops', resolvePath, decision);
  const cancelled = await api('customer', '/orders/' + unassigned.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.payment.state, 'void');
  const [[cost]] = await pool.execute('SELECT merchant_minor,platform_minor FROM food_order_cost_decisions WHERE order_id=?', [unassigned.id]);
  assert.deepEqual(cost, { merchant_minor: 10000, platform_minor: 15000 });
  const [[redemption]] = await pool.execute('SELECT state FROM food_promotion_redemptions WHERE order_id=?', [unassigned.id]);
  assert.equal(redemption.state, 'released');

  const lastQuote = await api('customer', '/quotes', basket('pickup'));
  const expired = await api('customer', '/orders', { quote_id: lastQuote.quote_id, idempotency_key: randomUUID() });
  await pool.execute('UPDATE food_orders SET response_by=UTC_TIMESTAMP(3)+INTERVAL 20 SECOND WHERE id=? AND customer_id=?', [expired.id, people.customer]);
  await tick();
  const late = await api('customer', '/orders/' + expired.id);
  assert.ok(late.cases.some(issue => issue.reason === 'restaurant_unresponsive' && issue.status === 'open'));
  assert.equal(late.status, 'awaiting_restaurant');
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
  const branchMenu = await api('customer', '/branches/' + branch.id + '/menu?fulfillment_type=pickup');
  assert.equal(branchMenu.items[0].price_minor, 44000);
  assert.ok((await api('merchant', '/merchant/branches')).some(entry => entry.id === branch.id));
  await api('customer', '/branches/' + branch.id + '/menu?fulfillment_type=delivery', undefined, 409);
  const newBranchBasket = { branch_id: branch.id, fulfillment_type: 'pickup', items: [{ item_id: branchMenu.items[0].id, quantity: 1 }] };
  for (let count = 0; count < 3; count += 1) {
    const { quote_id } = await api('customer', '/quotes', newBranchBasket);
    const missed = await api('customer', '/orders', { quote_id, idempotency_key: randomUUID() });
    await pool.execute('UPDATE food_orders SET response_by=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE id=?', [missed.id]);
    await tick();
  }
  await api('customer', '/quotes', newBranchBasket, 409);
  const pausedBranch = (await api('merchant', '/merchant/branches')).find(entry => entry.id === branch.id);
  assert.equal(pausedBranch.missed_order_pause, 1);
  await api('merchant', '/merchant/branches/' + branch.id + '/pause', { resume_missed_orders: true });
  assert.equal((await api('customer', '/quotes', newBranchBasket)).total_minor, 44000);
});
