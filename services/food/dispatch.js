const { coordinates, fail, one, rows } = require('./catalogue');
const { report, closeSystemCase, operationalCases } = require('./operations');
const { invalidateOrder } = require('./invalidation');
const { transaction, code, validCode } = require('./orders');

const activeRide = `SELECT Ride_ID_Pk FROM ride_history WHERE Driver_ID_Fk=?
  AND Ride_Status IN ('Accepted','Arrived','Started','Ongoing') LIMIT 1`;
const activeFood = `SELECT a.order_id FROM food_driver_assignments a JOIN food_orders o ON o.id=a.order_id
  WHERE a.driver_id=? AND o.status IN ('preparing','ready','picked_up') LIMIT 1`;
const approved = inline => `${inline}.status='active' AND ${inline}.Is_Available=1 AND LOWER(TRIM(${inline}.vehicle_type))='bike'`;
const fresh = "p.opted_in AND p.presence_at>UTC_TIMESTAMP(3)-INTERVAL 90 SECOND";
const driverDistance = 'ST_Distance_Sphere(POINT(p.longitude,p.latitude),POINT(b.longitude,b.latitude))';

function foodDispatch(pool, orders) {
  async function findBike(db, userId, lock = false) {
    return one(db, `SELECT d.id, ${fresh} AS online FROM drivers d JOIN food_driver_profiles p ON p.driver_id=d.id
      WHERE d.User_ID_FK=? AND p.active AND ${approved('d')} ORDER BY d.id LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`, [userId]);
  }

  async function bike(db, userId, lock = false) {
    const driver = await findBike(db, userId, lock);
    if (!driver) throw fail(403, 'An approved bike is required for food delivery.');
    return driver.id;
  }

  async function presence(userId, body) {
    if (typeof body.online !== 'boolean') throw fail(400, 'Specify availability.');
    const point = body.online ? coordinates(body) : null;
    return transaction(pool, async db => {
      const driverId = await bike(db, userId, true);
      const job = await one(db, activeFood, [driverId]);
      if (!body.online && job) throw fail(409, 'Finish your active food delivery before going offline.');
      await rows(db, `UPDATE food_driver_profiles SET opted_in=?,latitude=?,longitude=?,presence_at=UTC_TIMESTAMP(3)
        WHERE driver_id=?`, [body.online, point?.lat ?? null, point?.lng ?? null, driverId]);
      if (job && body.online) await invalidateOrder(db, job.order_id, 'driver_location');
      return { online: body.online };
    });
  }

  async function offerTick() {
    const unassigned = await rows(pool, `SELECT o.id,o.branch_id,
      TIMESTAMPDIFF(SECOND,o.ready_at,UTC_TIMESTAMP(3)) AS age_since_ready
      FROM food_orders o LEFT JOIN food_driver_assignments a ON a.order_id=o.id
      WHERE a.order_id IS NULL AND o.fulfillment_type='delivery' AND o.status IN ('preparing','ready')
      AND (o.dispatch_deadline_at IS NULL OR o.dispatch_deadline_at>UTC_TIMESTAMP(3))
      AND (o.status='ready' OR o.ready_at<=UTC_TIMESTAMP(3)+INTERVAL 8 MINUTE)
      ORDER BY o.ready_at,o.id LIMIT 100`);
    for (const order of unassigned) {
      const radius = order.age_since_ready >= 0 ? 4500 : 2500;
      const added = await rows(pool, `INSERT INTO food_driver_offers (order_id,driver_id,expires_at)
        SELECT ?,d.id,UTC_TIMESTAMP(3)+INTERVAL 35 SECOND
        FROM food_driver_profiles p JOIN drivers d ON d.id=p.driver_id JOIN food_branches b ON b.id=?
        LEFT JOIN food_driver_offers x ON x.order_id=? AND x.driver_id=d.id
        WHERE p.active AND ${approved('d')} AND ${fresh} AND x.order_id IS NULL
        AND ${driverDistance}<=?
        AND NOT EXISTS (SELECT 1 FROM ride_history r WHERE r.Driver_ID_Fk=d.id AND r.Ride_Status IN ('Accepted','Arrived','Started','Ongoing'))
        AND NOT EXISTS (SELECT 1 FROM food_driver_assignments fa JOIN food_orders fo ON fo.id=fa.order_id
          WHERE fa.driver_id=d.id AND fo.status IN ('preparing','ready','picked_up'))
        ORDER BY ${driverDistance}, d.id LIMIT 4
        ON DUPLICATE KEY UPDATE order_id=food_driver_offers.order_id`, [order.id, order.branch_id, order.id, radius]);
      if (added.affectedRows) await invalidateOrder(pool, order.id, 'offers_changed');
    }
  }

  async function eligibility(userId) {
    const driver = await findBike(pool, userId);
    return { eligible: Boolean(driver), online: Boolean(driver?.online) };
  }

  async function list(userId) {
    const driver = await findBike(pool, userId);
    if (!driver) throw fail(403, 'An approved bike is required for food delivery.');
    const driverId = driver.id;
    const [current, history, totals] = await Promise.all([
      one(pool, `SELECT o.id,o.status,o.total_minor,o.driver_payout_minor,o.ready_at,a.pickup_code,a.arrived_at,a.handoff_confirmed_at,
        b.name AS branch_name,b.address AS branch_address,b.latitude AS branch_latitude,b.longitude AS branch_longitude,
        o.delivery_address,o.delivery_latitude,o.delivery_longitude
        FROM food_driver_assignments a JOIN food_orders o ON o.id=a.order_id JOIN food_branches b ON b.id=o.branch_id
        WHERE a.driver_id=? AND o.status IN ('preparing','ready','picked_up') LIMIT 1`, [driverId]),
      rows(pool, `SELECT o.id,o.total_minor,o.driver_payout_minor,b.name AS branch_name,p.collected_at
        FROM food_driver_assignments a JOIN food_orders o ON o.id=a.order_id
        JOIN food_branches b ON b.id=o.branch_id JOIN food_payments p ON p.order_id=o.id
        WHERE a.driver_id=? AND o.status='delivered' ORDER BY p.collected_at DESC,o.id DESC LIMIT 20`, [driverId]),
      one(pool, `SELECT COUNT(*) AS completed,COALESCE(SUM(o.driver_payout_minor),0) AS payout_minor
        FROM food_driver_assignments a JOIN food_orders o ON o.id=a.order_id
        WHERE a.driver_id=? AND o.status='delivered'`, [driverId]),
    ]);
    const offers = current || !driver.online ? [] : await rows(pool, `SELECT o.id,o.ready_at,o.total_minor,o.driver_payout_minor,o.route_metres,f.expires_at,
      b.name AS branch_name,b.address AS branch_address,z.name AS delivery_zone
      FROM food_driver_offers f JOIN food_orders o ON o.id=f.order_id
      JOIN food_branches b ON b.id=o.branch_id JOIN food_service_zones z ON z.id=o.zone_id
      LEFT JOIN food_driver_assignments a ON a.order_id=o.id
      WHERE f.driver_id=? AND f.declined_at IS NULL AND f.expires_at>UTC_TIMESTAMP(3) AND a.order_id IS NULL AND o.status IN ('preparing','ready')
      AND (o.dispatch_deadline_at IS NULL OR o.dispatch_deadline_at>UTC_TIMESTAMP(3))
      ORDER BY f.expires_at,o.id LIMIT 30`, [driverId]);
    const cases = current ? await operationalCases(pool, current.id) : [];
    return {
      current: current ? { ...current, cases: cases.filter(issue => issue.reporter_type === 'driver') } : null,
      offers, history, online: Boolean(driver.online),
      completed_count: Number(totals.completed), payout_minor: Number(totals.payout_minor),
    };
  }

  async function decline(userId, orderId) {
    return transaction(pool, async db => {
      const driverId = await bike(db, userId, true);
      const offer = await one(db, 'SELECT order_id FROM food_driver_offers WHERE order_id=? AND driver_id=? FOR UPDATE', [orderId, driverId]);
      if (!offer) throw fail(404, 'Delivery offer not found.');
      await rows(db, 'UPDATE food_driver_offers SET declined_at=COALESCE(declined_at,UTC_TIMESTAMP(3)) WHERE order_id=? AND driver_id=?', [orderId, driverId]);
      await invalidateOrder(db, orderId, 'offers_changed');
      return { id: orderId, declined: true };
    });
  }

  async function accept(userId, orderId) {
    return transaction(pool, async db => {
      const driverId = await bike(db, userId, true);
      const order = await one(db, 'SELECT *,dispatch_deadline_at<=UTC_TIMESTAMP(3) AS dispatch_late FROM food_orders WHERE id=? FOR UPDATE', [orderId]);
      if (!order || order.fulfillment_type !== 'delivery' || !['preparing', 'ready'].includes(order.status)) {
        throw fail(409, 'This delivery offer is no longer available.');
      }
      const assignment = await one(db, 'SELECT driver_id FROM food_driver_assignments WHERE order_id=?', [orderId]);
      if (assignment?.driver_id === driverId) return { id: orderId, status: order.status };
      const offer = await one(db, `SELECT f.order_id FROM food_driver_offers f
        JOIN food_driver_profiles p ON p.driver_id=f.driver_id WHERE f.order_id=? AND f.driver_id=?
        AND ${fresh} AND f.declined_at IS NULL AND f.expires_at>UTC_TIMESTAMP(3)`, [orderId, driverId]);
      if (order.dispatch_late || assignment || !offer || await one(db, activeRide, [driverId]) || await one(db, activeFood, [driverId])) {
        throw fail(409, 'This delivery offer is unavailable or you already have an active job.');
      }
      if (require('../../utils/localDebugRuntime').localDebug() && await one(db, `SELECT t.id FROM city_to_city_trips t
        JOIN city_to_city_drivers d ON d.id=t.city_to_city_driver_id
        WHERE d.user_id=? AND t.status IN ('boarding','in_progress') LIMIT 1`, [userId])) {
        throw fail(409, 'Finish your city-to-city trip before accepting this delivery.');
      }
      await rows(db, 'INSERT INTO food_driver_assignments (order_id,driver_id,pickup_code) VALUES (?,?,?)', [orderId, driverId, code()]);
      await closeSystemCase(db, orderId, 'no_bike');
      await rows(db, "INSERT INTO food_order_events (order_id,actor_user_id,event_type) VALUES (?,?,'driver_assigned')", [orderId, userId]);
      await invalidateOrder(db, orderId, 'driver_assigned');
      return { id: orderId, status: order.status };
    });
  }

  async function progress(userId, orderId, action, body) {
    return transaction(pool, async db => {
      const driverId = await bike(db, userId, true);
      const order = await one(db, `SELECT o.*,a.pickup_code,a.arrived_at,a.handoff_confirmed_at FROM food_orders o
        JOIN food_driver_assignments a ON a.order_id=o.id WHERE o.id=? AND a.driver_id=? FOR UPDATE`, [orderId, driverId]);
      if (!order) throw fail(404, 'Assigned order not found.');
      if (action === 'issue') return report(db, order, 'driver', userId, body);
      if (action === 'arrive' && ['preparing', 'ready'].includes(order.status)) {
        if (!order.arrived_at) {
          await rows(db, 'UPDATE food_driver_assignments SET arrived_at=UTC_TIMESTAMP(3) WHERE order_id=?', [orderId]);
          await rows(db, "INSERT INTO food_order_events (order_id,actor_user_id,event_type) VALUES (?,?,'driver_arrived')", [orderId, userId]);
          await invalidateOrder(db, orderId, 'driver_arrived');
        }
        return { id: orderId, status: order.status, arrived: true };
      }
      if (action === 'pickup' && order.handoff_confirmed_at && validCode(body.code, order.pickup_code)) {
        if (order.status === 'picked_up') return { id: orderId, status: order.status };
        if (order.status === 'ready') return orders.updateState(db, order, 'picked_up', userId);
      }
      if (action === 'deliver' && validCode(body.code, order.handoff_code) && body.cash_received === true) {
        if (order.status === 'delivered') return { id: orderId, status: order.status };
        if (order.status === 'picked_up') return orders.updateState(db, order, 'delivered', userId);
      }
      throw fail(409, 'Check the current order status, handoff code and payment confirmation.');
    });
  }
  return { eligibility, presence, offerTick, list, accept, decline, progress };
}

module.exports = { foodDispatch };
