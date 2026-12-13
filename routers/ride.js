const express = require('express');
const { withScreenAccess } = require('../services/employeeAccess');
const router = express.Router();
const adminAuthMiddleware = require('../utils/chatAdminAuthMiddleware');
const chat = require('../controller/rideChatController');
const rideController = require('../controller/rideController');
const authMiddleware = require('../utils/authMiddleware');

router.get('/chat/reports', withScreenAccess(adminAuthMiddleware, 'reports'), chat.noStore, chat.reports);
router.get('/chat/reports/:reportId', withScreenAccess(adminAuthMiddleware, 'reports'), chat.noStore, chat.reportDetail);
router.get('/:rideId/chat', authMiddleware, chat.noStore, chat.enabled, chat.history);
router.post('/:rideId/chat/messages', authMiddleware, chat.noStore, chat.enabled, chat.send);
router.post('/:rideId/chat/report', authMiddleware, chat.noStore, chat.enabled, chat.report);

const offers = require('../services/offers');
router.post('/offers/quote', authMiddleware, async (req,res) => { let c;try { const pool=require('../db/Connect_Db');const userId=offers.enabled()?await offers.personalUser(pool,req.user):req.user.userId;c=await pool.getConnection();res.json({success:true,data:await offers.riderQuote(c,userId,req.body.fare,req.body)}); } catch(e) { res.status(e.status||503).json({success:false,message:e.status?e.message:'Unable to verify the current offer.'}); } finally { c?.release(); } });

// Post a new ride (User)
router.post('/create', authMiddleware, rideController.createRide);
const noSearchCache = (req, res, next) => { res.set('Cache-Control', 'no-store, private'); next(); };
router.get('/search/:rideId', authMiddleware, noSearchCache, rideController.getSearchStatus);

const {createRideCategoryService} = require('../services/rideCategories');
const {getIO: searchIO} = require('../socket/socketManager');
const {dispatchRide: dispatchSearch} = require('../services/driverDispatch');
const categorySearch = createRideCategoryService({pool: require('../db/Connect_Db')});
const categoryAction = action => async (req, res) => {
    try { res.set('Cache-Control', 'no-store, private'); res.json({success: true, data: await action(req)}); }
    catch (error) {
        if (!error.status) console.error('Ride category action failed:', error.code || 'INTERNAL_ERROR');
        res.status(error.status || 503).json({success: false, message: error.status ? error.message : 'Unable to update the search. Please try again.'});
    }
};
router.get('/search/:rideId/categories', authMiddleware, categoryAction(req => categorySearch.list(req.user.userId, req.params.rideId)));
router.post('/search/:rideId/categories', authMiddleware, categoryAction(async req => {
    const quotes = req.body?.quotes || (req.body?.quote ? [req.body.quote] : []);
    const result = await categorySearch.addMany(req.user.userId, req.params.rideId, quotes);
    if (!result.already_added) {
        let conn;
        try {
            conn = await require('../db/Connect_Db').getConnection();
            await dispatchSearch(searchIO(), conn, result.ride, 'new_ride_request', {ride_id: result.ride.Ride_ID_Pk});
        } catch (error) { console.error('Added category dispatch deferred to worker:', error.code || 'DISPATCH_ERROR'); }
        finally { conn?.release(); }
    }
    return {already_added: result.already_added};
}));
router.post('/search/:rideId/continue', authMiddleware, categoryAction(async req => {
    await categorySearch.continue(req.user.userId, req.params.rideId, req.body?.revision);
    return {continued: true};
}));


// Get nearby rides (Driver)
router.get('/nearby-drivers', authMiddleware, rideController.getNearbyDrivers);
router.get('/nearby', authMiddleware, rideController.getNearbyRides);

// Cancel a ride (User/Driver)
router.post('/cancel', authMiddleware, rideController.cancelRide);

// Accept a ride (Driver)
router.post('/accept', authMiddleware, rideController.acceptRide);

// Mark arrival at pickup (Driver)
router.post('/mark-arrived', authMiddleware, rideController.markArrived);

// Start a ride (Driver)
router.post('/start', authMiddleware, rideController.startRide);

// Complete a ride (Driver)
router.post('/complete', authMiddleware, rideController.completeRide);

// Update ride fare (Rider)
router.post('/update-fare', authMiddleware, rideController.updateFare);

// Submit a review (User/Driver)
router.post('/review', authMiddleware, rideController.submitReview);

// Get driver profile (Driver)
router.get('/driver-profile', authMiddleware, rideController.getDriverProfile);

// Clear overdue (Driver) - after paying dues
router.post('/clear-overdue', authMiddleware, rideController.clearOverdue);

// Get driver earnings (Driver) - list + summary
router.get('/earnings', authMiddleware, rideController.getDriverEarnings);

// Get recent addresses (User)
router.get('/recent-addresses', authMiddleware, rideController.getRecentAddresses);

// Get ride history (User/Driver)
router.get('/history', authMiddleware, rideController.getRideHistory);

// Get active ride for ride recovery on app restart (User/Driver)
router.get('/active', authMiddleware, rideController.getActiveRide);

// Generate a shareable tracking link for a ride (User)
router.post('/share-link', authMiddleware, rideController.generateShareLink);

// Web redirect page for shared tracking links (clickable on WhatsApp/SMS)
router.get('/track/:token', rideController.trackRedirectPage);

// Public ride tracking JSON API (no auth) — used by the app's TrackRideScreen
router.get('/public/:token', rideController.getPublicRideTracking);

module.exports = router;
