const { invalidateOrder } = require('./invalidation');
const { fail, one, rows } = require('./catalogue');

const reasons = {
  customer: new Set(['cancel_request', 'wrong_pin', 'missing_pin', 'damaged_order', 'incomplete_order', 'payment_issue']),
  merchant: new Set(['item_unavailable', 'damaged_order', 'incomplete_order', 'payment_issue']),
  driver: new Set(['wrong_pin', 'customer_unreachable', 'missing_pin', 'damaged_order', 'incomplete_order', 'payment_issue']),
};

function note(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 500) throw fail(400, 'Describe the issue in 1–500 characters.');
  return value.trim();
}

async function report(db, order, reporterType, reporterId, body) {
  if (!reasons[reporterType].has(body.reason)) throw fail(400, 'Choose a valid order issue.');
  if (body.reason === 'cancel_request' && !['preparing', 'ready', 'picked_up'].includes(order.status)) {
    throw fail(409, 'A cancellation request is unavailable at this stage.');
  }
  if (body.reason === 'item_unavailable' && !['preparing', 'ready'].includes(order.status)) {
    throw fail(409, 'Report an unavailable item before handoff.');
  }
  const result = await rows(db, `INSERT INTO food_order_cases
    (order_id,reason,reporter_type,reporter_id,note) VALUES (?,?,?,?,?)
    ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)`, [order.id, body.reason, reporterType, reporterId, note(body.note)]);
  await invalidateOrder(db, order.id, 'case_changed');
  return one(db, 'SELECT id,reason,status,created_at FROM food_order_cases WHERE id=?', [result.insertId]);
}

async function flag(db, orderId, reason) {
  await rows(db, `INSERT INTO food_order_cases (order_id,reason,reporter_type)
    VALUES (?,?,'system') ON DUPLICATE KEY UPDATE id=id`, [orderId, reason]);
  await invalidateOrder(db, orderId, 'case_changed');
}

async function closeSystemCase(db, orderId, reason) {
  await rows(db, `UPDATE food_order_cases SET status='resolved', resolution='auto_closed', resolved_at=UTC_TIMESTAMP(3)
    WHERE order_id=? AND reason=? AND reporter_type='system' AND status='open'`, [orderId, reason]);
}

function operationalCases(db, orderId) {
  return rows(db, `SELECT id,reason,reporter_type,status,resolution,created_at,resolved_at
    FROM food_order_cases WHERE order_id=? ORDER BY id`, [orderId]);
}

async function recordMissedOrder(db, order) {
  await flag(db, order.id, 'restaurant_unresponsive');
  const { missed } = await one(db, `SELECT COUNT(*) AS missed FROM food_orders o
    LEFT JOIN food_branch_operations bo ON bo.branch_id=o.branch_id
    WHERE o.branch_id=? AND o.status='expired'
    AND o.response_by>=UTC_TIMESTAMP(3)-INTERVAL 30 MINUTE
    AND (bo.checked_at IS NULL OR o.response_by>bo.checked_at)`, [order.branch_id]);
  if (missed >= 3) {
    await rows(db, `INSERT INTO food_branch_operations (branch_id,missed_order_pause) VALUES (?,TRUE)
      ON DUPLICATE KEY UPDATE missed_order_pause=TRUE`, [order.branch_id]);
  }
}

async function automatedCases(pool, transaction) {
  const deadlines = await rows(pool, `SELECT o.id,
    CASE WHEN o.status='awaiting_restaurant' THEN 'restaurant_unresponsive'
      WHEN o.fulfillment_type='pickup' THEN 'pickup_no_show' ELSE 'no_bike' END AS reason
    FROM food_orders o LEFT JOIN food_driver_assignments a ON a.order_id=o.id
    LEFT JOIN food_order_cases c ON c.order_id=o.id AND c.reporter_type='system' AND c.reporter_id=0
      AND c.reason=CASE WHEN o.status='awaiting_restaurant' THEN 'restaurant_unresponsive'
      WHEN o.fulfillment_type='pickup' THEN 'pickup_no_show' ELSE 'no_bike' END
    WHERE (c.id IS NULL OR (c.status='resolved' AND c.resolution='retry_dispatch' AND o.fulfillment_type='delivery'))
    AND ((o.status='awaiting_restaurant' AND o.response_by<=UTC_TIMESTAMP(3)+INTERVAL 30 SECOND)
      OR (o.status='ready' AND o.fulfillment_type='pickup' AND o.ready_at<=UTC_TIMESTAMP(3)-INTERVAL 30 MINUTE)
      OR (o.status='ready' AND o.fulfillment_type='delivery' AND a.order_id IS NULL
        AND o.dispatch_deadline_at<=UTC_TIMESTAMP(3)))
    ORDER BY o.id LIMIT 100`);
  for (const candidate of deadlines) {
    await transaction(pool, async db => {
      const order = await one(db, `SELECT *,
        response_by<=UTC_TIMESTAMP(3)+INTERVAL 30 SECOND AS merchant_late,
        ready_at<=UTC_TIMESTAMP(3)-INTERVAL 30 MINUTE AS pickup_late,
        dispatch_deadline_at<=UTC_TIMESTAMP(3) AS dispatch_late
        FROM food_orders WHERE id=? FOR UPDATE`, [candidate.id]);
      if (candidate.reason === 'restaurant_unresponsive' && order?.status === 'awaiting_restaurant' && order.merchant_late) {
        await flag(db, order.id, candidate.reason);
      }
      if (candidate.reason === 'pickup_no_show' && order?.status === 'ready' && order.fulfillment_type === 'pickup' && order.pickup_late) {
        await flag(db, order.id, candidate.reason);
      }
      if (candidate.reason === 'no_bike' && order?.status === 'ready' && order.fulfillment_type === 'delivery' && order.dispatch_late &&
        !await one(db, 'SELECT order_id FROM food_driver_assignments WHERE order_id=?', [order.id])) {
        await flag(db, order.id, candidate.reason);
        await rows(db, `UPDATE food_order_cases SET status='open',resolution=NULL,resolution_note=NULL,resolved_by=NULL,resolved_at=NULL
          WHERE order_id=? AND reason='no_bike' AND reporter_type='system' AND status='resolved' AND resolution='retry_dispatch'`, [order.id]);
      }
    });
  }
}

async function resolveCase(db, orderService, caseId, actorId, body) {
  const link = await one(db, 'SELECT order_id FROM food_order_cases WHERE id=?', [caseId]);
  if (!link) throw fail(404, 'Food case not found.');
  const order = await one(db, 'SELECT * FROM food_orders WHERE id=? FOR UPDATE', [link.order_id]);
  const issue = await one(db, 'SELECT * FROM food_order_cases WHERE id=? FOR UPDATE', [caseId]);
  const action = body.action;
  if (!['handled', 'retry_dispatch', 'cancel_order'].includes(action)) throw fail(400, 'Choose a valid resolution.');
  if (issue.status === 'resolved') {
    if (issue.resolution === action) return { id: caseId, status: 'resolved' };
    throw fail(409, 'This case has already been resolved.');
  }
  const detail = note(body.note);
  if (action === 'handled' && issue.reason === 'no_bike' && order.status === 'ready') {
    throw fail(409, 'Retry assignment or cancel the unassigned delivery.');
  }
  if (action === 'retry_dispatch') {
    if (issue.reason !== 'no_bike' || order.status !== 'ready' ||
      await one(db, 'SELECT order_id FROM food_driver_assignments WHERE order_id=?', [order.id])) {
      throw fail(409, 'This order is unavailable for a dispatch retry.');
    }
    await rows(db, 'UPDATE food_orders SET dispatch_deadline_at=UTC_TIMESTAMP(3)+INTERVAL 120 SECOND WHERE id=?', [order.id]);
    await rows(db, 'DELETE FROM food_driver_offers WHERE order_id=? AND expires_at<=UTC_TIMESTAMP(3)', [order.id]);
  }
  if (action === 'cancel_order') {
    if (!['preparing', 'ready', 'picked_up'].includes(order.status)) throw fail(409, 'This order is unavailable for Ops cancellation.');
    const payment = await one(db, 'SELECT state FROM food_payments WHERE order_id=? FOR UPDATE', [order.id]);
    if (payment?.state !== 'due') throw fail(409, 'Reconcile recorded payment before cancellation.');
    const { merchant_minor: merchant, platform_minor: platform } = body;
    if (![merchant, platform].every(amount => Number.isInteger(amount) && amount >= 0) || merchant + platform > order.subtotal_minor) {
      throw fail(400, 'Enter both prepared-food costs in paisa. Their sum must fit the item subtotal.');
    }
    if (order.status === 'picked_up' && body.custody_confirmed !== true) throw fail(400, 'Confirm the collected package has been accounted for.');
    await rows(db, `INSERT INTO food_order_cost_decisions
      (order_id,case_id,merchant_minor,platform_minor,recorded_by) VALUES (?,?,?,?,?)`, [order.id, caseId, merchant, platform, actorId]);
    await orderService.updateState(db, order, 'cancelled', actorId, detail);
  }
  await rows(db, `UPDATE food_order_cases SET status='resolved',resolution=?,resolution_note=?,resolved_by=?,
    resolved_at=UTC_TIMESTAMP(3) WHERE id=?`, [action, detail, actorId, caseId]);
  await rows(db, 'INSERT INTO food_order_events (order_id,actor_user_id,event_type,detail) VALUES (?,?,?,?)',
    [order.id, actorId, 'ops_' + action, detail]);
  await invalidateOrder(db, order.id, 'case_changed');
  return { id: caseId, status: 'resolved' };
}

module.exports = { report, operationalCases, recordMissedOrder, closeSystemCase, automatedCases, resolveCase };
