const { Router } = require('express');
const auth = require('../utils/authMiddleware');
const { fail, coordinates, rows, one } = require('../services/food/catalogue');
const { transaction, id } = require('../services/food/orders');
const { resolveCase } = require('../services/food/operations');
const { people } = require('./foodLocalFixtures');

function requiredText(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw fail(400, 'Check the branch and menu fields.');
  }
  return value.trim();
}

function createFoodLocalOps(pool, orderService, { staff = false } = {}) {
  const router = Router();
  if (staff) {
    const adminSession = require('../utils/adminSessionMiddleware');
    const { createAccessMiddleware } = require('../services/employeeAccess');
    router.use(adminSession, createAccessMiddleware(pool), (req, res, next) => {
      if (!req.access.is_super_admin) return res.status(403).json({ success: false, message: 'Local super-admin access is required.' });
      req.foodOpsActorId = req.user.employeeId;
      next();
    });
  } else {
    router.use(auth, (req, res, next) => {
      if (req.user.userId !== people.ops) return res.status(403).json({ success: false, message: 'Local Ops access is required.' });
      req.foodOpsActorId = req.user.userId;
      next();
    });
  }

  router.get('/', async (req, res) => {
    try {
      const [orders, entries, branches, cases] = await Promise.all([
        rows(pool, `SELECT o.id,o.fulfillment_type,o.status,o.total_minor,b.name AS branch,p.state AS payment_state,
          o.status='awaiting_restaurant' AND o.response_by<=UTC_TIMESTAMP(3)+INTERVAL 30 SECOND AS needs_response
          FROM food_orders o JOIN food_branches b ON b.id=o.branch_id JOIN food_payments p ON p.order_id=o.id
          ORDER BY o.id DESC LIMIT 50`),
        rows(pool, `SELECT entry_type,SUM(amount_minor) AS total FROM food_ledger_entries
          WHERE entry_type IN ('merchant_cash_collected','driver_cod_collected') GROUP BY entry_type`),
        rows(pool, `SELECT b.id,b.name,r.name AS restaurant,b.delivery_enabled,b.pickup_enabled,b.max_delivery_metres,
          COALESCE(bo.missed_order_pause,0) AS missed_order_pause
          FROM food_branches b JOIN food_restaurants r ON r.id=b.restaurant_id
          LEFT JOIN food_branch_operations bo ON bo.branch_id=b.id ORDER BY b.id LIMIT 100`),
        rows(pool, `SELECT c.id,c.order_id,c.reason,c.reporter_type,c.note,c.status,c.resolution,c.resolution_note,c.created_at,
          o.status AS order_status,o.subtotal_minor,b.name AS branch,cd.platform_minor,cd.merchant_minor
          FROM food_order_cases c JOIN food_orders o ON o.id=c.order_id JOIN food_branches b ON b.id=o.branch_id
          LEFT JOIN food_order_cost_decisions cd ON cd.case_id=c.id ORDER BY c.status,c.id DESC LIMIT 100`),
      ]);
      res.json({ success: true, data: { orders, branches, cases, ledger: Object.fromEntries(entries.map(entry => [entry.entry_type, Number(entry.total)])) } });
    } catch (error) {
      console.error('Local Food operations:', error.code || error.message);
      res.status(500).json({ success: false, message: 'Unable to load local Food operations.' });
    }
  });

  router.post('/cases/:id/resolve', async (req, res) => {
    try {
      const decision = await transaction(pool, db => resolveCase(db, orderService, id(req.params.id), req.foodOpsActorId, req.body ?? {}));
      res.json({ success: true, data: decision });
    } catch (error) {
      if (!error.status) console.error('Local Food case resolution:', error.code || error.message);
      res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Unable to resolve the case.' });
    }
  });

  router.post('/branches', async (req, res) => {
    try {
      const input = req.body ?? {};
      const restaurant = requiredText(input.restaurant, 160);
      const branch = requiredText(input.branch, 160);
      const address = requiredText(input.address, 255);
      const item = requiredText(input.item, 160);
      const point = coordinates(input);
      const { delivery, pickup, delivery_metres: deliveryMetres, price_minor: price } = input;
      if (typeof delivery !== 'boolean' || typeof pickup !== 'boolean' || (!delivery && !pickup)) throw fail(400, 'Enable at least one fulfillment method.');
      if (!Number.isInteger(deliveryMetres) || deliveryMetres < 2000 || deliveryMetres > 5000) throw fail(400, 'Choose a branch limit between 2 km and 5 km.');
      if (!Number.isInteger(price) || price < 1 || price > 10000000) throw fail(400, 'Choose a valid item price.');

      const created = await transaction(pool, async db => {
        const brand = await one(db, 'SELECT id FROM food_restaurants WHERE name=? AND active ORDER BY id LIMIT 1', [restaurant]);
        const restaurantId = brand?.id ?? (await rows(db, 'INSERT INTO food_restaurants (name) VALUES (?)', [restaurant])).insertId;
        const { insertId: branchId } = await rows(db, `INSERT INTO food_branches
          (restaurant_id,name,address,latitude,longitude,delivery_enabled,pickup_enabled,max_delivery_metres)
          VALUES (?,?,?,?,?,?,?,?)`, [restaurantId, branch, address, point.lat, point.lng, delivery, pickup, deliveryMetres]);
        await rows(db, "INSERT INTO food_branch_staff (branch_id,user_id,role) VALUES (?,?,'manager')", [branchId, people.merchant]);
        if (delivery) await rows(db, 'INSERT INTO food_branch_zones (branch_id,zone_id) VALUES (?,1)', [branchId]);
        for (const type of [delivery ? 'delivery' : null, pickup ? 'pickup' : null].filter(Boolean)) {
          for (let weekday = 1; weekday <= 7; weekday += 1) {
            await rows(db, "INSERT INTO food_branch_hours (branch_id,fulfillment_type,weekday,opens,closes) VALUES (?,?,?,'00:00:00','24:00:00')", [branchId, type, weekday]);
          }
        }
        const category = await one(db, "SELECT id FROM food_menu_categories WHERE restaurant_id=? AND name='Menu' ORDER BY id LIMIT 1", [restaurantId]);
        const categoryId = category?.id ?? (await rows(db, "INSERT INTO food_menu_categories (restaurant_id,name) VALUES (?,'Menu')", [restaurantId])).insertId;
        const { insertId: itemId } = await rows(db, 'INSERT INTO food_menu_items (category_id,name,price_minor) VALUES (?,?,?)', [categoryId, item, price]);
        await rows(db, 'INSERT INTO food_branch_menu_items (branch_id,item_id) VALUES (?,?)', [branchId, itemId]);
        return { id: branchId, name: branch };
      });
      res.status(201).json({ success: true, data: created });
    } catch (error) {
      if (!error.status) console.error('Local Food branch creation:', error.code || error.message);
      res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Unable to create the test branch.' });
    }
  });

  return router;
}

module.exports = { createFoodLocalOps };
