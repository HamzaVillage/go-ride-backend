const express = require('express');
const rateLimit = require('express-rate-limit');
const auth = require('../utils/authMiddleware');
const { orders, id, transaction } = require('../services/food/orders');
const { automatedCases } = require('../services/food/operations');
const { foodDispatch } = require('../services/food/dispatch');
const { method, one, rows } = require('../services/food/catalogue');

function createFoodRouter(pool, { routeFor }) {
  const router = express.Router();
  const orderService = orders(pool, routeFor);
  const dispatch = foodDispatch(pool, orderService);
  const handoffLimiter = rateLimit({
    windowMs: 60 * 1000, limit: 10,
    skip: req => !['handoff', 'collect', 'pickup', 'deliver'].includes(req.params.action), keyGenerator: req => 'food-user-' + req.foodUserId,
    handler: (req, res) => res.status(429).json({ success: false, message: 'Too many handoff attempts. Try again shortly.' }),
  });
  const respond = task => async (req, res) => {
    try {
      res.json({ success: true, data: await task(req, req.foodUserId) });
    } catch (error) {
      if (!error.status) console.error('Food API error:', error.code || error.message);
      res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Food is temporarily unavailable.' });
    }
  };
  router.use(auth, async (req, res, next) => {
    try {
      const userId = id(req.user.userId);
      if (!await one(pool, 'SELECT User_ID_Pk FROM users WHERE User_ID_Pk=? AND COALESCE(AccountDeleted,0)=0', [userId])) {
        return res.status(403).json({ success: false, message: 'An active GoRide account is required.' });
      }
      req.foodUserId = userId;
      next();
    } catch (error) {
      res.status(error.status ? 401 : 503).json({ success: false, message: 'Unable to verify your GoRide account.' });
    }
  });
  router.get('/restaurants', respond(req => orderService.catalog.restaurants(req.query)));
  router.get('/branches/:id/menu', respond(async (req, userId) => {
    const branchId = id(req.params.id);
    const branch = await orderService.catalog.branch(pool, branchId, method(req.query.fulfillment_type));
    const [items, highlights] = await Promise.all([
      orderService.catalog.menu(pool, branchId, branch.restaurant_id),
      orderService.catalog.menuHighlights(branchId, userId),
    ]);
    return { branch, items, highlights };
  }));
  router.post('/quotes', respond((req, userId) => orderService.quote(userId, req.body ?? {})));
  router.post('/orders', respond((req, userId) => orderService.place(userId, req.body ?? {})));
  router.get('/orders', respond((req, userId) => orderService.history(userId, req.query.before)));
  router.get('/orders/:id/tracking', respond((req, userId) => orderService.tracking(userId, id(req.params.id))));
  router.get('/orders/:id', respond((req, userId) => orderService.mine(userId, id(req.params.id))));
  router.post('/orders/:id/cancel', respond((req, userId) => orderService.cancel(userId, id(req.params.id))));
  router.post('/orders/:id/issues', respond((req, userId) => orderService.customerIssue(userId, id(req.params.id), req.body ?? {})));
  router.post('/merchant/branches/:branch/pause', respond((req, userId) => orderService.setBranchPause(userId, id(req.params.branch), req.body ?? {})));
  router.get('/merchant/branches', respond((req, userId) => rows(pool, `SELECT b.id,b.name,b.address,s.role,
    COALESCE(bo.pause_delivery,0) AS pause_delivery,COALESCE(bo.pause_pickup,0) AS pause_pickup,
    COALESCE(bo.missed_order_pause,0) AS missed_order_pause FROM food_branch_staff s
    JOIN food_branches b ON b.id=s.branch_id LEFT JOIN food_branch_operations bo ON bo.branch_id=b.id WHERE s.user_id=? ORDER BY b.id`, [userId])));
  router.get('/merchant/branches/:branch/menu', respond(async (req, userId) => {
    const branchId = id(req.params.branch);
    await orderService.staffBranch(pool, userId, branchId);
    const branch = await one(pool, 'SELECT restaurant_id FROM food_branches WHERE id=?', [branchId]);
    return orderService.catalog.menu(pool, branchId, branch.restaurant_id);
  }));
  router.post('/merchant/branches/:branch/menu/:item/availability', respond((req, userId) =>
    orderService.menuAvailability(userId, id(req.params.branch), id(req.params.item), req.body ?? {})));
  router.get('/merchant/branches/:branch/inbox', respond((req, userId) => orderService.inbox(userId, id(req.params.branch))));
  router.post('/merchant/branches/:branch/orders/:id/:action', handoffLimiter, respond((req, userId) =>
    orderService.merchant(userId, id(req.params.branch), id(req.params.id), req.params.action, req.body ?? {})));
  router.get('/driver/eligibility', respond((req, userId) => dispatch.eligibility(userId)));
  router.post('/driver/presence', respond((req, userId) => dispatch.presence(userId, req.body ?? {})));
  router.get('/driver/jobs', respond((req, userId) => dispatch.list(userId)));
  router.post('/driver/offers/:id/accept', respond((req, userId) => dispatch.accept(userId, id(req.params.id))));
  router.post('/driver/offers/:id/decline', respond((req, userId) => dispatch.decline(userId, id(req.params.id))));
  router.post('/driver/orders/:id/:action', handoffLimiter, respond((req, userId) =>
    dispatch.progress(userId, id(req.params.id), req.params.action, req.body ?? {})));

  return {
    router,
    orderService,
    tick: async () => {
      await orderService.expire();
      await automatedCases(pool, transaction);
      await dispatch.offerTick();
    },
  };
}

module.exports = { createFoodRouter };
