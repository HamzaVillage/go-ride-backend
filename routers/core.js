function mountCoreRoutes(app, pool, { local = false } = {}) {
    app.use('/auth', require('./auth'));
    app.use('/user', require('./users'));
    app.use('/fare', require('./fare'));
    app.use('/ride', require('./ride'));
    app.use('/address', require('./address'));
    app.use('/sysconfig', require('./sysConfig'));
    if (local) {
        app.post('/support/message', (req, res) => res.status(503).json({
            success: false, message: 'External email delivery is disabled in local debug.',
        }));
        app.use('/admin/settings/backup', (req, res) => res.status(503).json({
            success: false, message: 'Database backup exports are disabled in local debug.',
        }));
    }
    app.use('/support', require('./support'));
    app.use('/notification', require('./notification'));
    if (local) {
        app.use('/payment', (req, res) => res.status(503).json({
            success: false, message: 'External payment providers are disabled in local debug.',
        }));
    } else {
        app.use('/payment', require('./payment'));
    }
    app.use('/wallet', require('./wallet'));
    app.use('/admin', require('./admin').createAdminRouter(pool));
    app.use('/city-to-city', require('./cityToCity').createCityToCityRouter(pool));
}

module.exports = { mountCoreRoutes };
