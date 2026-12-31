const { coordinates, fail, one, rows } = require('./catalogue');
const { report, closeSystemCase, operationalCases } = require('./operations');
const { transaction, code, validCode } = require('./orders');

const activeRide = `SELECT Ride_ID_Pk FROM ride_history WHERE Driver_ID_Fk=?
  AND Ride_Status IN ('Accepted','Arrived','Started','Ongoing') LIMIT 1`;
const activeFood = `SELECT a.order_id FROM food_driver_assignments a JOIN food_orders o ON o.id=a.order_id
  WHERE a.driver_id=? AND o.status IN ('preparing','ready','picked_up') LIMIT 1`;
const approved = inline => `${inline}.status='active' AND ${inline}.Is_Available=1 AND LOWER(TRIM(${inline}.vehicle_type))='bike'`;
const fresh = "p.opted_in AND p.presence_at>UTC_TIMESTAMP(3)-INTERVAL 90 SECOND";
const driverDistance = 'ST_Distance_Sphere(POINT(p.longitude,p.latitude),POINT(b.longitude,b.latitude))';

function foodDispatch(pool, orders) {
  async function bike(db, userId, lock = false) {
    const driver = await one(db, `SELECT d.id FROM drivers d JOIN food_driver_profiles p ON p.driver_id=d.id
      WHERE d.User_ID_FK=? AND p.active AND ${approved('d')} ORDER BY d.id LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`, [userId]);
    if (!driver) throw fail(403, 'An approved bike is required for food delivery.');
    return driver.id;
  }

  async function presence(userId, body) {
    if (typeof body.online !== 'boolean') throw fail(400, 'Specify availability.');
    const point = body.online ? coordinates(body) : null;
    return transaction(pool, async db => {
      const driverId = await bike(db, userId, true);
      await rows(db, `UPDATE food_driver_profiles SET opted_in=?,latitude=?,longitude=?,presence_at=UTC_TIMESTAMP(3)
        WHERE driver_id=?`, [body.online, point?.lat ?? null, point?.lng ?? null, driverId]);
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
      await rows(pool, `INSERT INTO food_driver_offers (order_id,driver_id,expires_at)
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
    }
  }

  async function list(userId) {
    const driverId = await bike(pool, userId);
    const current = await one(pool, `SELECT o.id,o.status,o.total_minor,o.ready_at,a.pickup_code,b.address AS branch_address,
      o.delivery_address,o.delivery_latitude,o.delivery_longitude
      FROM food_driver_assignments a JOIN food_orders o ON o.id=a.order_id JOIN food_branches b ON b.id=o.branch_id
      WHERE a.driver_id=? AND o.status IN ('preparing','ready','picked_up') LIMIT 1`, [driverId]);
    if (current) {
      const cases = await operationalCases(pool, current.id);
      return { current: { ...current, cases: cases.filter(issue => issue.reporter_type === 'driver') }, offers: [] };
    }
    const offers = await rows(pool, `SELECT o.id,o.ready_at,o.total_minor,o.route_metres,f.expires_at,
      b.name AS branch_name,b.address AS branch_address,z.name AS delivery_zone
      FROM food_driver_offers f JOIN food_orders o ON o.id=f.order_id
      JOIN food_branches b ON b.id=o.branch_id JOIN food_service_zones z ON z.id=o.zone_id
      LEFT JOIN food_driver_assignments a ON a.order_id=o.id
      WHERE f.driver_id=? AND f.expires_at>UTC_TIMESTAMP(3) AND a.order_id IS NULL AND o.status IN ('preparing','ready')
      AND (o.dispatch_deadline_at IS NULL OR o.dispatch_deadline_at>UTC_TIMESTAMP(3))
      ORDER BY f.expires_at,o.id LIMIT 30`, [driverId]);
    return { current: null, offers };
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
        AND ${fresh} AND f.expires_at>UTC_TIMESTAMP(3)`, [orderId, driverId]);
      if (order.dispatch_late || assignment || !offer || await one(db, activeRide, [driverId]) || await one(db, activeFood, [driverId])) {
        throw fail(409, 'This delivery offer is unavailable or you already have an active job.');
      }
      await rows(db, 'INSERT INTO food_driver_assignments (order_id,driver_id,pickup_code) VALUES (?,?,?)', [orderId, driverId, code()]);
      await closeSystemCase(db, orderId, 'no_bike');
      await rows(db, "INSERT INTO food_order_events (order_id,actor_user_id,event_type) VALUES (?,?,'driver_assigned')", [orderId, userId]);
      return { id: orderId, status: order.status };
    });
  }

  async function progress(userId, orderId, action, body) {
    return transaction(pool, async db => {
      const driverId = await bike(db, userId, true);
      const order = await one(db, `SELECT o.*,a.pickup_code FROM food_orders o
        JOIN food_driver_assignments a ON a.order_id=o.id WHERE o.id=? AND a.driver_id=? FOR UPDATE`, [orderId, driverId]);
      if (!order) throw fail(404, 'Assigned order not found.');
      if (action === 'issue') return report(db, order, 'driver', userId, body);
      if (action === 'pickup' && order.status === 'ready' && validCode(body.code, order.pickup_code)) {
        return orders.updateState(db, order, 'picked_up', userId);
      }
      if (action === 'deliver' && order.status === 'picked_up' && validCode(body.code, order.handoff_code) && body.cash_received === true) {
        return orders.updateState(db, order, 'delivered', userId);
      }
      throw fail(409, 'Check the current order status, handoff code and payment confirmation.');
    });
  }
  return { presence, offerTick, list, accept, progress };
}

module.exports = { foodDispatch };
