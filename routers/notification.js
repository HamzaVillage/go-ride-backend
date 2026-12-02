const express = require('express');
const { withScreenAccess } = require('../services/employeeAccess');
const router = express.Router();
const notificationController = require('../controller/notificationController');
const adminAuthMiddleware = require('../utils/adminAuthMiddleware');
router.use((_req,res,next)=>{res.set('Cache-Control','no-store, private');next();});
router.get('/options', withScreenAccess(adminAuthMiddleware, 'notifications'), notificationController.options);
router.post('/preview', withScreenAccess(adminAuthMiddleware, 'notifications'), notificationController.preview);

// Protected admin endpoint for push notifications
router.post('/send', withScreenAccess(adminAuthMiddleware, 'notifications'), notificationController.sendNotification);

module.exports = router;
