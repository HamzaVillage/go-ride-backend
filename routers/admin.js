const { createAdminOffers } = require('../services/adminOffers');
const { createAdminOtpCodes } = require('../services/adminOtpCodes');
const { createDriverRegistrationRouter } = require('./adminDriverRegistration');
const express = require('express');
const { createSettingsRouter } = require('./adminSettings');
const { createAccessMiddleware } = require('../services/employeeAccess');
const { createEmployeeRouter } = require('./adminEmployees');
const { createAdminFranchisesService } = require('../services/adminFranchises');
const { createAdminDirectoriesService } = require('../services/adminDirectories');
const { createDriverProfileRouter } = require('./adminDriverProfiles');
const { createAdminCityToCityRouter } = require('./adminCityToCityDrivers');
const { createAdminCityToCitySettings } = require('../services/adminCityToCitySettings');
const { createAdminFranchiseMembers } = require('../services/adminFranchiseMembers');
const { createAdminRiderProfiles } = require('../services/adminRiderProfiles');
const adminSession = require('../utils/adminSessionMiddleware');
const { createAdminDriversService } = require('../services/adminDrivers');
const { createAdminOverviewService } = require('../services/adminOverview');
function createAdminRouter(pool, { backup } = {}) {
    const router = express.Router(); const service = createAdminDriversService(pool);
    const offers = createAdminOffers(pool);
    const otpCodes = createAdminOtpCodes(pool);
    const overview = createAdminOverviewService(pool);
    const support = require('../services/adminSupport').createAdminSupport(pool);
    const directories = createAdminDirectoriesService(pool);
    const franchises = createAdminFranchisesService(pool);
    const riderProfiles = createAdminRiderProfiles(pool);
    const intercity = createAdminCityToCitySettings(pool), members = createAdminFranchiseMembers(pool);
    router.use((req, res, next) => { res.set('Cache-Control', 'no-store, private'); next(); }, adminSession);
    const respond = action => async (req, res) => {
        try { res.json({ success:true, data:await action(req) }); }
        catch (err) {
            if (!err.status) console.error('Admin request failed:', err.code || 'INTERNAL_ERROR');
            res.status(err.status || 500).json({ success:false, message:err.status ? err.message : 'Unable to complete this request. Please try again.' });
        }
    };
    router.get('/me', createAccessMiddleware(pool), respond(req => req.access));
    router.use('/employees', createAccessMiddleware(pool, 'employees'), createEmployeeRouter(pool));
    router.use((req, res, next) => {
        const screen = { 'otp-codes': 'otp_codes', 'city-to-city-drivers': 'city_to_city_drivers', 'city-to-city-fares': 'city_to_city_fares', 'city-to-city-routes': 'city_to_city_routes', 'city-to-city-calculator': 'city_to_city_calculator', 'franchise-members': 'franchise_members', offers: 'offers', drivers: 'drivers', overview: 'overview', rides: 'rides', riders: 'riders', franchises: 'franchises', support: 'support', settings: 'settings' }[req.path.split('/')[1]];
        if (!screen) return res.status(404).json({ success: false, message: 'Unknown admin endpoint.' });
        const walletRoute = req.method === 'POST' &&
            /^\/(drivers|city-to-city-drivers)\/[^/]+\/topups(?:\/[^/]+\/(review))?\/?$/i.exec(req.path);
        const walletAction = walletRoute ? (walletRoute[2] ? 'can_edit' : 'can_add') : undefined;
        return createAccessMiddleware(pool, screen, undefined, walletAction)(req, res, next);
    });
    router.get('/otp-codes', respond(req => otpCodes.list(req.user.employeeId, req.query)));
    router.get('/offers', respond(req => offers.list(req.user.employeeId)));
    router.post('/offers', respond(req => offers.save(req.user.employeeId,null,req.body)));
    router.patch('/offers/:id', respond(req => offers.save(req.user.employeeId,req.params.id,req.body)));
    router.get('/offers/:id/usage', respond(req => offers.usage(req.user.employeeId,req.params.id,req.query.page)));
    router.get('/city-to-city-fares', respond(() => intercity.services()));
    router.patch('/city-to-city-fares/:id', respond(req => intercity.save('services',req.params.id,req.user.employeeId,req.body)));
    router.get('/city-to-city-routes', respond(() => intercity.routes()));
    router.post('/city-to-city-routes', respond(req => intercity.createRoute(req.user.employeeId,req.body)));
    router.patch('/city-to-city-routes/:id', respond(req => intercity.save('routes',req.params.id,req.user.employeeId,req.body)));
    router.get('/city-to-city-calculator', respond(async () => ({...(await intercity.routes()),services:await intercity.services()})));
    router.post('/city-to-city-calculator', respond(req => intercity.preview(req.body)));
    router.get('/franchise-members', respond(req => members.list(req.user.employeeId,req.query)));
    router.post('/franchise-members', respond(req => members.create(req.user.employeeId,req.body)));
    router.put('/franchise-members/scope', respond(req => members.assign(req.user.employeeId,req.body)));
    router.use('/settings', createSettingsRouter(pool, { backup }));
    router.use('/drivers', createDriverRegistrationRouter(pool, 'normal'));
    router.use('/city-to-city-drivers', createDriverRegistrationRouter(pool, 'city_to_city'));
    router.use('/drivers', createDriverProfileRouter(pool));
    router.use('/city-to-city-drivers', createAdminCityToCityRouter(pool));
    router.get('/drivers', respond(req => service.list(req.query,req.access.franchise?.id)));
    router.get('/franchises', respond(req => franchises.list(req.query,req.access.franchise?.id)));
    router.post('/franchises', respond(req => franchises.create(req.user.employeeId,req.body)));
    router.patch('/franchises/:id', respond(req => franchises.update(req.params.id,req.user.employeeId,req.body)));
    router.get('/riders/:id', respond(req => riderProfiles.detail(req.params.id)));
    router.patch('/riders/:id', respond(req => riderProfiles.update(req.params.id,req.user.employeeId,req.body)));
    router.get('/franchises/:id', respond(req => franchises.get(req.params.id)));
    router.get('/rides', respond(req => directories.rides(req.query,req.access.franchise?.id)));
    router.get('/riders', respond(req => directories.riders(req.query,req.access.franchise?.id)));
    router.get('/support', respond(req => support.list(req.query)));
    router.post('/support/verify', respond(req => support.verify(req.user.employeeId,req.body)));
    router.post('/support', respond(req => support.create(req.user.employeeId,req.body)));
    router.patch('/support/:source/:id', respond(req => support.change(req.user.employeeId,req.params.source,req.params.id,req.body)));
    router.get('/overview', respond(req => overview.get(req.query,req.access)));
    router.get('/drivers/:driverId/wallet', respond(req => service.wallet(req.params.driverId, req.query)));
    router.post('/drivers/:driverId/topups', respond(req => service.topup(req.params.driverId, req.user.employeeId, req.body, req.get('Idempotency-Key'))));
    return router;
}
module.exports = { createAdminRouter };
