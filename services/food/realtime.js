const jwt = require('jsonwebtoken');
const { rows, one } = require('./catalogue');
const { transaction } = require('./orders');

function createFoodRealtime(io, pool, localOpsId) {
  const live = io.of('/food-live');
  live.use(async (socket, next) => {
    const { token, surface } = socket.handshake.auth ?? {};
    const deny = () => next(new Error('Food subscription is unavailable.'));
    try {
      const identity = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
      if (identity.auth_type === 'staff') {
        if (surface !== 'ops') return deny();
        const { getAccess } = require('../employeeAccess');
        const access = await getAccess(pool, identity.employeeId);
        if (!access.is_super_admin) return deny();
        socket.data.rooms = ['food:ops'];
      } else {
        const userId = Number(identity.userId);
        const user = await one(pool, 'SELECT User_ID_Pk FROM users WHERE User_ID_Pk=? AND COALESCE(AccountDeleted,0)=0', [userId]);
        if (!user) return deny();
        switch (surface) {
          case 'customer':
            socket.data.rooms = ['food:customer:' + userId];
            break;
          case 'merchant': {
            const branches = await rows(pool, 'SELECT branch_id FROM food_branch_staff WHERE user_id=?', [userId]);
            if (!branches.length) return deny();
            socket.data.rooms = branches.map(branch => 'food:branch:' + branch.branch_id);
            break;
          }
          case 'bike': {
            const driver = await one(pool, `SELECT d.id FROM food_driver_profiles p JOIN drivers d ON d.id=p.driver_id
              WHERE d.User_ID_FK=? AND d.status='active' AND d.Is_Available=1 AND LOWER(TRIM(d.vehicle_type))='bike' AND p.active LIMIT 1`, [userId]);
            if (!driver) return deny();
            socket.data.rooms = ['food:bike:' + driver.id];
            break;
          }
          case 'ops':
            if (userId !== localOpsId) return deny();
            socket.data.rooms = ['food:ops'];
            break;
          default:
            return deny();
        }
      }
      return next();
    } catch {
      return deny();
    }
  });
  live.on('connection', async socket => {
    await socket.join(socket.data.rooms);
    socket.emit('food:ready');
  });

  async function publish() {
    const pending = await transaction(pool, async db => {
      const events = await rows(db, `SELECT id,order_id,event_type FROM food_outbox_events
        WHERE processed_at IS NULL AND available_at<=UTC_TIMESTAMP(3) ORDER BY id LIMIT 80 FOR UPDATE`);
      if (!events.length) return [];
      const orders = [...new Set(events.map(event => event.order_id))];
      const marks = orders.map(() => '?').join(',');
      const [audience, offers] = await Promise.all([
        rows(db, `SELECT o.id, o.customer_id, o.branch_id,a.driver_id
          FROM food_orders o LEFT JOIN food_driver_assignments a ON a.order_id=o.id WHERE o.id IN (${marks})`, orders),
        rows(db, `SELECT order_id,driver_id FROM food_driver_offers WHERE order_id IN (${marks})`, orders),
      ]);
      const byOrder = new Map(audience.map(order => [order.id, order]));
      const driverRooms = new Map();
      for (const offer of offers) {
        if (!driverRooms.has(offer.order_id)) driverRooms.set(offer.order_id, []);
        driverRooms.get(offer.order_id).push('food:bike:' + offer.driver_id);
      }
      await rows(db, `UPDATE food_outbox_events SET processed_at=UTC_TIMESTAMP(3)
        WHERE id IN (${events.map(() => '?').join(',')})`, events.map(event => event.id));
      return events.map(event => {
        const { customer_id, branch_id, driver_id } = byOrder.get(event.order_id);
        const rooms = ['food:customer:' + customer_id];
        if (event.event_type !== 'driver_location') {
          rooms.push('food:branch:' + branch_id, 'food:ops', ...(driverRooms.get(event.order_id) ?? []));
          if (driver_id) rooms.push('food:bike:' + driver_id);
        }
        return { rooms, type: event.event_type };
      });
    });
    for (const { rooms, type } of pending) live.to(rooms).emit('food:changed', { type });
  }

  return { publish };
}

module.exports = { createFoodRealtime };
