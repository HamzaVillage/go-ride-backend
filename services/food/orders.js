const { report, operationalCases, recordMissedOrder, closeSystemCase } = require('./operations');
const { invalidateOrder } = require('./invalidation');
const { randomUUID, randomInt, timingSafeEqual } = require('node:crypto');
const { catalogue, fail, id, method, coordinates, zones, eligibleZone, deliveryFee, rows, one } = require('./catalogue');

const uuid = value => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
const code = () => String(randomInt(100000, 1000000));
const validCode = (supplied, expected) => typeof supplied === 'string' && /^\d{6}$/.test(supplied) &&
  timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;

function text(value, limit, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.trim().length > limit || (required && !value.trim())) {
    throw fail(400, 'Check the address or notes length.');
  }
  return value.trim();
}

function basket(body) {
  const type = method(body.fulfillment_type);
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 30) throw fail(400, 'Add between 1 and 30 cart lines.');
  return {
    branch_id: id(body.branch_id), fulfillment_type: type,
    delivery: type === 'delivery' ? { ...coordinates(body.delivery), address: text(body.delivery?.address, 500, true) } : null,
    notes: text(body.notes, 500),
    items: body.items.map(line => {
      if (!line || !Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 20) throw fail(400, 'Choose a valid item quantity.');
      const modifiers = line.modifier_ids ?? [];
      if (!Array.isArray(modifiers) || modifiers.length > 30 || new Set(modifiers.map(id)).size !== modifiers.length) throw fail(400, 'Choose valid add-ons.');
      return { item_id: id(line.item_id), quantity: line.quantity, variant_id: line.variant_id == null ? null : id(line.variant_id), modifier_ids: modifiers.map(id) };
    }),
  };
}

function priceItems(menu, lines) {
  return lines.map(line => {
    const item = menu.find(entry => entry.id === line.item_id);
    if (!item || item.sold_out) throw fail(409, 'An item in your cart is no longer available.');
    const variant = item.variants.find(option => option.id === line.variant_id);
    if ((item.variants.length > 0 || line.variant_id !== null) && !variant) throw fail(400, 'Choose a valid item variant.');
    const options = variant ? [{ type: 'variant', name: variant.name, price_delta_minor: variant.price_delta_minor }] : [];
    let matched = 0;
    for (const group of item.groups) {
      const selected = group.options.filter(option => line.modifier_ids.includes(option.id));
      if (selected.length < group.min_choices || selected.length > group.max_choices) throw fail(400, 'Check the number of choices in ' + group.name + '.');
      matched += selected.length;
      options.push(...selected.map(option => ({ type: 'modifier', name: option.name, price_delta_minor: option.price_delta_minor })));
    }
    if (matched !== line.modifier_ids.length) throw fail(400, 'An add-on is unavailable for this item.');
    return {
      ...line, name: item.name, options, base_price_minor: item.price_minor,
      unit_price_minor: item.price_minor + options.reduce((sum, option) => sum + option.price_delta_minor, 0),
    };
  });
}

async function promotion(db, branchId, customerId, type, subtotal) {
  const campaigns = await rows(db, `SELECT p.*,
    (SELECT COUNT(*) FROM food_promotion_redemptions r
     WHERE r.promotion_id=p.id AND r.customer_id=? AND r.state IN ('reserved','consumed')) AS uses
    FROM food_promotions p WHERE p.branch_id=? AND p.active AND p.starts_at<=UTC_TIMESTAMP()
      AND p.ends_at>UTC_TIMESTAMP() AND (p.fulfillment_type IS NULL OR p.fulfillment_type=?)
      AND p.min_basket_minor<=? ORDER BY p.id`, [customerId, branchId, type, subtotal]);
  return campaigns.reduce((best, campaign) => {
    const discount = Math.min(campaign.cap_minor, Math.floor(subtotal * campaign.percent_off / 100));
    if (campaign.uses >= campaign.usage_per_customer || discount > campaign.budget_minor - campaign.reserved_minor || discount <= (best?.discount_minor ?? 0)) return best;
    return { id: campaign.id, name: campaign.name, funding: campaign.funding, discount_minor: discount };
  }, null);
}

async function transaction(pool, task) {
  const conn = await pool.getConnection();
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await conn.beginTransaction();
    const result = await task(conn);
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}

async function orderEvent(db, orderId, type, actorId, detail = null) {
  await rows(db, 'INSERT INTO food_order_events (order_id,event_type,actor_user_id,detail) VALUES (?,?,?,?)', [orderId, type, actorId, detail]);
  await invalidateOrder(db, orderId, type);
}

async function releaseOrder(db, orderId) {
  const redemption = await one(db, "SELECT * FROM food_promotion_redemptions WHERE order_id=? AND state='reserved' FOR UPDATE", [orderId]);
  if (redemption) {
    await rows(db, 'UPDATE food_promotions SET reserved_minor=reserved_minor-? WHERE id=?', [redemption.discount_minor, redemption.promotion_id]);
    await rows(db, "UPDATE food_promotion_redemptions SET state='released' WHERE order_id=?", [orderId]);
  }
  await rows(db, "UPDATE food_payments SET state='void' WHERE order_id=?", [orderId]);
}

async function completeOrder(db, order) {
  const cashEntry = order.fulfillment_type === 'delivery' ? 'driver_cod_collected' : 'merchant_cash_collected';
  const redemption = await one(db, "SELECT * FROM food_promotion_redemptions WHERE order_id=? AND state='reserved'", [order.id]);
  const entries = {
    [cashEntry]: order.total_minor, customer_paid: order.total_minor,
    item_gross: order.subtotal_minor, delivery_fee: order.delivery_fee_minor,
  };
  if (order.fulfillment_type === 'delivery') entries.driver_payout_due = order.driver_payout_minor;
  if (redemption) {
    entries[redemption.funding === 'merchant' ? 'merchant_discount' : 'platform_discount'] = redemption.discount_minor;
    await rows(db, "UPDATE food_promotion_redemptions SET state='consumed' WHERE order_id=?", [order.id]);
  }
  for (const [type, amount] of Object.entries(entries)) {
    await rows(db, 'INSERT INTO food_ledger_entries (order_id,entry_type,amount_minor) VALUES (?,?,?)', [order.id, type, amount]);
  }
  await rows(db, "UPDATE food_payments SET state='collected', collected_at=UTC_TIMESTAMP(3) WHERE order_id=?", [order.id]);
}

function orders(pool, routeFor) {
  const catalog = catalogue(pool, routeFor);

  async function price(db, customerId, input, verifiedRoute) {
    const branch = await catalog.branch(db, input.branch_id, input.fulfillment_type);
    let zone = null;
    if (input.delivery) {
      const foundZones = await zones(db, branch.id, input.delivery);
      if (!foundZones.length) throw fail(409, 'This address is outside the branch delivery zone.');
      if (!verifiedRoute) throw fail(503, 'Delivery routing is unavailable. Try again or choose Self Pickup.');
      zone = eligibleZone(branch, foundZones, verifiedRoute);
      if (!zone) throw fail(409, 'This address is outside the branch delivery limits.');
    }
    const items = priceItems(await catalog.menu(db, branch.id, branch.restaurant_id), input.items);
    const subtotal = items.reduce((sum, item) => sum + item.quantity * item.unit_price_minor, 0);
    if (subtotal > 10000000) throw fail(400, 'This basket exceeds the order limit.');
    const offer = await promotion(db, branch.id, customerId, input.fulfillment_type, subtotal);
    const fee = zone ? deliveryFee(zone, verifiedRoute) : 0;
    const discount = offer?.discount_minor || 0;
    return {
      items, subtotal_minor: subtotal, discount_minor: discount, delivery_fee_minor: fee,
      total_minor: subtotal - discount + fee, driver_payout_minor: zone?.driver_payout_minor ?? 0, offer, zone_id: zone?.id ?? null,
      route: verifiedRoute ?? null, prep_minutes: branch.prep_minutes,
    };
  }

  async function quote(customerId, body) {
    const input = basket(body);
    const branch = await catalog.branch(pool, input.branch_id, input.fulfillment_type);
    const route = input.delivery ? await routeFor(branch, input.delivery) : null;
    const pricing = await price(pool, customerId, input, route);
    const quoteId = randomUUID();
    await rows(pool, `INSERT INTO food_checkout_quotes (id,customer_id,payload,pricing,expires_at)
      VALUES (?,?,?,?,UTC_TIMESTAMP(3)+INTERVAL 3 MINUTE)`, [quoteId, customerId, JSON.stringify(input), JSON.stringify(pricing)]);
    return { quote_id: quoteId, ...pricing };
  }

  async function place(customerId, body) {
    if (!uuid(body.quote_id) || !uuid(body.idempotency_key)) throw fail(400, 'A valid quote and request key are required.');
    return transaction(pool, async conn => {
      await one(conn, 'SELECT User_ID_Pk FROM users WHERE User_ID_Pk=? FOR UPDATE', [customerId]);
      const existing = await one(conn, 'SELECT id,quote_id,status FROM food_orders WHERE customer_id=? AND idempotency_key=?', [customerId, body.idempotency_key]);
      if (existing) {
        if (existing.quote_id !== body.quote_id) throw fail(409, 'This request key was already used for another quote.');
        return { id: existing.id, status: existing.status };
      }
      const quoted = await one(conn, `SELECT payload,pricing,consumed_at,expires_at<=UTC_TIMESTAMP(3) AS expired
        FROM food_checkout_quotes WHERE id=? AND customer_id=? FOR UPDATE`, [body.quote_id, customerId]);
      if (!quoted || quoted.expired || quoted.consumed_at) throw fail(409, 'Refresh your quote before placing the order.');
      const input = parse(quoted.payload);
      const oldPricing = parse(quoted.pricing);
      const branch = await one(conn, 'SELECT capacity FROM food_branches WHERE id=? FOR UPDATE', [input.branch_id]);
      const { total } = await one(conn, `SELECT COUNT(*) AS total FROM food_orders
        WHERE branch_id=? AND status IN ('awaiting_restaurant','preparing','ready')`, [input.branch_id]);
      if (total >= branch.capacity) throw fail(409, 'This branch is at capacity. Please try again shortly.');
      const updated = await price(conn, customerId, input, oldPricing.route);
      if (JSON.stringify(updated) !== JSON.stringify(oldPricing)) throw fail(409, 'Your cart changed. Refresh the quote and confirm the new total.');
      const result = await rows(conn, `INSERT INTO food_orders
        (customer_id,branch_id,fulfillment_type,customer_notes,delivery_address,delivery_latitude,delivery_longitude,
         zone_id,route_metres,route_seconds,response_by,handoff_code,subtotal_minor,discount_minor,delivery_fee_minor,total_minor,driver_payout_minor,idempotency_key,quote_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3)+INTERVAL 120 SECOND,?,?,?,?,?,?,?,?)`, [
        customerId, input.branch_id, input.fulfillment_type, input.notes, input.delivery?.address ?? null,
        input.delivery?.lat ?? null, input.delivery?.lng ?? null, updated.zone_id, updated.route?.metres ?? null,
        updated.route?.seconds ?? null, code(), updated.subtotal_minor, updated.discount_minor,
        updated.delivery_fee_minor, updated.total_minor, updated.driver_payout_minor, body.idempotency_key, body.quote_id,
      ]);
      const orderId = result.insertId;
      if (updated.offer) {
        const offer = updated.offer;
        const reserved = await rows(conn, `UPDATE food_promotions SET reserved_minor=reserved_minor+?
          WHERE id=? AND budget_minor-reserved_minor>=?`, [offer.discount_minor, offer.id, offer.discount_minor]);
        if (!reserved.affectedRows) throw fail(409, 'The offer is no longer available. Refresh your quote.');
        await rows(conn, `INSERT INTO food_promotion_redemptions
          (order_id,promotion_id,customer_id,discount_minor,funding,state) VALUES (?,?,?,?,?,'reserved')`,
        [orderId, offer.id, customerId, offer.discount_minor, offer.funding]);
      }
      for (const item of updated.items) {
        const record = await rows(conn, `INSERT INTO food_order_items
          (order_id,item_id,name,quantity,base_price_minor,unit_price_minor) VALUES (?,?,?,?,?,?)`,
        [orderId, item.item_id, item.name, item.quantity, item.base_price_minor, item.unit_price_minor]);
        for (const option of item.options) {
          await rows(conn, `INSERT INTO food_order_item_options
            (order_item_id,option_type,name,price_delta_minor) VALUES (?,?,?,?)`,
          [record.insertId, option.type, option.name, option.price_delta_minor]);
        }
      }
      await rows(conn, 'INSERT INTO food_payments (order_id,method,amount_minor) VALUES (?,?,?)', [
        orderId, input.fulfillment_type === 'delivery' ? 'cod' : 'pay_at_pickup', updated.total_minor,
      ]);
      await rows(conn, 'UPDATE food_checkout_quotes SET consumed_at=UTC_TIMESTAMP(3) WHERE id=?', [body.quote_id]);
      await orderEvent(conn, orderId, 'placed', customerId);
      return { id: orderId, status: 'awaiting_restaurant' };
    });
  }

  async function orderDetail(order, { customer = false, merchant = false } = {}) {
    const [items, options, events, payment, branch, cases] = await Promise.all([
      rows(pool, 'SELECT id,name,quantity,unit_price_minor FROM food_order_items WHERE order_id=? ORDER BY id', [order.id]),
      rows(pool, `SELECT o.* FROM food_order_item_options o JOIN food_order_items i ON i.id=o.order_item_id
        WHERE i.order_id=? ORDER BY o.id`, [order.id]),
      rows(pool, 'SELECT event_type,created_at FROM food_order_events WHERE order_id=? ORDER BY id', [order.id]),
      one(pool, 'SELECT method,state,amount_minor FROM food_payments WHERE order_id=?', [order.id]),
      one(pool, 'SELECT id,name,address,latitude,longitude FROM food_branches WHERE id=?', [order.branch_id]),
      operationalCases(pool, order.id),
    ]);
    const { handoff_code: handoffCode, customer_id: customerId, idempotency_key: requestKey,
      quote_id: quoteId, driver_payout_minor: payout, delivery_address: address, delivery_latitude: lat, delivery_longitude: lng, ...summary } = order;
    const shareCode = customer && (order.fulfillment_type === 'pickup' ? order.status === 'ready' : order.status === 'picked_up');
    const assignment = merchant && order.fulfillment_type === 'delivery'
      ? await one(pool, 'SELECT arrived_at,handoff_confirmed_at FROM food_driver_assignments WHERE order_id=?', [order.id]) : null;
    return {
      ...summary, branch, payment, events, cases: cases.filter(issue => issue.reporter_type === 'system' ||
        issue.reporter_type === (customer ? 'customer' : 'merchant')), items: items.map(item => ({ ...item, options: options.filter(option => option.order_item_id === item.id) })),
      ...(shareCode ? { handoff_code: handoffCode } : {}),
      ...(customer ? { delivery_address: address, delivery_latitude: lat, delivery_longitude: lng } : {}),
      ...(assignment ? { driver_arrived_at: assignment.arrived_at, handoff_confirmed_at: assignment.handoff_confirmed_at } : {}),
    };
  }

  async function mine(customerId, orderId) {
    const found = await one(pool, 'SELECT * FROM food_orders WHERE id=? AND customer_id=?', [orderId, customerId]);
    if (!found) throw fail(404, 'Order not found.');
    return orderDetail(found, { customer: true });
  }

  async function tracking(customerId, orderId) {
    const order = await one(pool, `SELECT o.id,o.status,o.fulfillment_type,o.delivery_latitude,o.delivery_longitude,
      b.latitude AS branch_latitude,b.longitude AS branch_longitude,
      CASE WHEN o.status='picked_up' AND p.presence_at>UTC_TIMESTAMP(3)-INTERVAL 90 SECOND THEN p.latitude END AS driver_latitude,
      CASE WHEN o.status='picked_up' AND p.presence_at>UTC_TIMESTAMP(3)-INTERVAL 90 SECOND THEN p.longitude END AS driver_longitude
      FROM food_orders o JOIN food_branches b ON b.id=o.branch_id
      LEFT JOIN food_driver_assignments a ON a.order_id=o.id LEFT JOIN food_driver_profiles p ON p.driver_id=a.driver_id
      WHERE o.id=? AND o.customer_id=?`, [orderId, customerId]);
    if (!order || order.fulfillment_type !== 'delivery') throw fail(404, 'Delivery not found.');
    return order;
  }

  async function history(customerId, before) {
    return rows(pool, `SELECT o.id,o.fulfillment_type,o.status,o.total_minor,o.created_at,b.name AS branch_name
      FROM food_orders o JOIN food_branches b ON b.id=o.branch_id WHERE o.customer_id=? AND o.id<?
      ORDER BY o.id DESC LIMIT 20`, [customerId, before === undefined ? 4294967296 : id(before)]);
  }

  async function staffBranch(db, userId, branchId) {
    const access = await one(db, 'SELECT role FROM food_branch_staff WHERE branch_id=? AND user_id=?', [branchId, userId]);
    if (!access) throw fail(403, 'You do not have access to this restaurant branch.');
    return access;
  }

  async function menuAvailability(userId, branchId, itemId, body) {
    if (typeof body.sold_out !== 'boolean') throw fail(400, 'Set a valid sold-out status.');
    return transaction(pool, async db => {
      const access = await staffBranch(db, userId, branchId);
      if (access.role !== 'manager') throw fail(403, 'A branch manager is required.');
      await one(db, 'SELECT id FROM food_branches WHERE id=? FOR UPDATE', [branchId]);
      const item = await one(db, 'SELECT item_id FROM food_branch_menu_items WHERE branch_id=? AND item_id=?', [branchId, itemId]);
      if (!item) throw fail(404, 'Menu item not found at this branch.');
      await rows(db, 'UPDATE food_branch_menu_items SET sold_out=? WHERE branch_id=? AND item_id=?', [body.sold_out, branchId, itemId]);
      return { item_id: itemId, sold_out: body.sold_out };
    });
  }

  async function setBranchPause(userId, branchId, body) {
    return transaction(pool, async db => {
      const access = await staffBranch(db, userId, branchId);
      if (access.role !== 'manager') throw fail(403, 'A branch manager is required.');
      await one(db, 'SELECT id FROM food_branches WHERE id=? FOR UPDATE', [branchId]);
      if (body.resume_missed_orders === true) {
        await rows(db, `INSERT INTO food_branch_operations (branch_id,checked_at) VALUES (?,UTC_TIMESTAMP(3))
          ON DUPLICATE KEY UPDATE missed_order_pause=FALSE,checked_at=VALUES(checked_at)`, [branchId]);
      } else {
        const type = method(body.fulfillment_type);
        if (typeof body.paused !== 'boolean') throw fail(400, 'Specify whether this method is paused.');
        const column = type === 'delivery' ? 'pause_delivery' : 'pause_pickup';
        await rows(db, `INSERT INTO food_branch_operations (branch_id,${column}) VALUES (?,?)
          ON DUPLICATE KEY UPDATE ${column}=VALUES(${column})`, [branchId, body.paused]);
      }
      return { id: branchId };
    });
  }

  async function customerIssue(userId, orderId, body) {
    return transaction(pool, async db => {
      const order = await one(db, 'SELECT * FROM food_orders WHERE id=? AND customer_id=? FOR UPDATE', [orderId, userId]);
      if (!order) throw fail(404, 'Order not found.');
      return report(db, order, 'customer', userId, body);
    });
  }

  async function inbox(userId, branchId) {
    await staffBranch(pool, userId, branchId);
    const orders = await rows(pool, `SELECT * FROM food_orders WHERE branch_id=?
      AND status IN ('awaiting_restaurant','preparing','ready','picked_up') ORDER BY created_at,id LIMIT 100`, [branchId]);
    return Promise.all(orders.map(order => orderDetail(order, { merchant: true })));
  }

  async function updateState(db, order, state, actorId, detail, prepMinutes = null) {
    await rows(db, `UPDATE food_orders SET status=?,ready_at=CASE
      WHEN ?='ready' THEN UTC_TIMESTAMP(3) WHEN ? IS NULL THEN ready_at ELSE UTC_TIMESTAMP(3)+INTERVAL ? MINUTE END,
      dispatch_deadline_at=CASE WHEN ?='ready' AND fulfillment_type='delivery' THEN UTC_TIMESTAMP(3)+INTERVAL 120 SECOND
      ELSE dispatch_deadline_at END WHERE id=?`, [state, state, prepMinutes, prepMinutes, state, order.id]);
    if (['preparing', 'rejected', 'cancelled'].includes(state)) await closeSystemCase(db, order.id, 'restaurant_unresponsive');
    if (['collected', 'cancelled'].includes(state)) await closeSystemCase(db, order.id, 'pickup_no_show');
    if (state === 'cancelled') await closeSystemCase(db, order.id, 'no_bike');
    if (['rejected', 'cancelled', 'expired'].includes(state)) await releaseOrder(db, order.id);
    if (['collected', 'delivered'].includes(state)) await completeOrder(db, order);
    await orderEvent(db, order.id, state, actorId, detail);
    return { id: order.id, status: state };
  }

  async function merchant(userId, branchId, orderId, action, body) {
    return transaction(pool, async db => {
      await staffBranch(db, userId, branchId);
      const order = await one(db, `SELECT *,response_by<=UTC_TIMESTAMP(3) AS expired
        FROM food_orders WHERE id=? AND branch_id=? FOR UPDATE`, [orderId, branchId]);
      if (!order) throw fail(404, 'Order not found.');
      if (action === 'issue') return report(db, order, 'merchant', userId, body);
      if (action === 'accept' && order.status === 'awaiting_restaurant' && !order.expired) {
        const minutes = body.prep_minutes;
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 90) throw fail(400, 'Prep time must be between 1 and 90 minutes.');
        return updateState(db, order, 'preparing', userId, null, minutes);
      }
      if (action === 'reject' && order.status === 'awaiting_restaurant' && !order.expired) return updateState(db, order, 'rejected', userId, text(body.reason, 500, true));
      if (action === 'ready' && order.status === 'preparing') return updateState(db, order, 'ready', userId);
      if (action === 'handoff' && order.fulfillment_type === 'delivery' && order.status === 'ready') {
        const assignment = await one(db, 'SELECT pickup_code,arrived_at,handoff_confirmed_at FROM food_driver_assignments WHERE order_id=? FOR UPDATE', [order.id]);
        if (!assignment?.arrived_at || !validCode(body.code, assignment.pickup_code)) throw fail(400, 'Verify the arrived bike driver’s pickup code.');
        if (!assignment.handoff_confirmed_at) {
          await rows(db, 'UPDATE food_driver_assignments SET handoff_confirmed_at=UTC_TIMESTAMP(3) WHERE order_id=?', [order.id]);
          await orderEvent(db, order.id, 'branch_handoff_confirmed', userId);
        }
        return { id: order.id, status: order.status, handoff_confirmed: true };
      }
      if (action === 'collect' && order.fulfillment_type === 'pickup' && order.status === 'ready') {
        if (!validCode(body.code, order.handoff_code)) throw fail(400, 'Invalid collection code.');
        if (body.cash_received !== true) throw fail(400, 'Confirm payment at the counter.');
        return updateState(db, order, 'collected', userId);
      }
      throw fail(409, 'This action is unavailable for the current order status.');
    });
  }

  async function cancel(customerId, orderId) {
    return transaction(pool, async db => {
      const order = await one(db, 'SELECT * FROM food_orders WHERE id=? AND customer_id=? FOR UPDATE', [orderId, customerId]);
      if (!order) throw fail(404, 'Order not found.');
      if (order.status === 'cancelled') return { id: order.id, status: order.status };
      if (order.status !== 'awaiting_restaurant') throw fail(409, 'Contact support to cancel an accepted order.');
      return updateState(db, order, 'cancelled', customerId);
    });
  }

  async function expire() {
    const candidates = await rows(pool, "SELECT id,branch_id FROM food_orders WHERE status='awaiting_restaurant' AND response_by<=UTC_TIMESTAMP(3) ORDER BY response_by,id LIMIT 40");
    for (const candidate of candidates) {
      await transaction(pool, async db => {
        await one(db, 'SELECT id FROM food_branches WHERE id=? FOR UPDATE', [candidate.branch_id]);
        const order = await one(db, `SELECT * FROM food_orders WHERE id=? AND status='awaiting_restaurant'
          AND response_by<=UTC_TIMESTAMP(3) FOR UPDATE`, [candidate.id]);
        if (order) {
          await updateState(db, order, 'expired', null);
          await recordMissedOrder(db, order);
        }
      });
    }
  }
  return { quote, place, mine, tracking, history, inbox, merchant, menuAvailability, staffBranch, setBranchPause, customerIssue, cancel, expire, updateState, catalog };
}

module.exports = { orders, transaction, validCode, code, id };
