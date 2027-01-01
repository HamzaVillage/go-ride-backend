const fs = require('node:fs/promises');
const path = require('node:path');
const { enableLocalDebug } = require('../utils/localDebugRuntime');
const { configureGoRideDebug, debugAccounts } = require('./configureGoRideDebug');

async function defineLocalCore(app, server, foodPool, { socketPath, database }) {
    await configureGoRideDebug(foodPool);
    const uploadRoot = path.join(path.dirname(socketPath), 'debug-uploads');
    await fs.mkdir(uploadRoot, { recursive: true });
    process.env.UPLOAD_DIR = path.join(uploadRoot, 'public');
    process.env.ADMIN_DRIVER_DOCUMENT_DIR = path.join(uploadRoot, 'driver-documents');
    process.env.BASE_UPLOAD_URL = 'http://127.0.0.1:' + Number(process.env.FOOD_LOCAL_PORT || 4107) + '/uploads/';
    enableLocalDebug({
        socketPath, database,
        otp: phone => {
            if ([debugAccounts.customerPhone, debugAccounts.bikePhone].includes(String(phone))) return debugAccounts.otp;
            throw Object.assign(new Error('Use a seeded GoRide local test phone.'), { status: 400, code: 'LOCAL_TEST_PHONE_REQUIRED' });
        },
    });

    const express = require('express');
    const pool = require('../db/Connect_Db');
    await pool.query('SELECT 1');
    await require('../create_wallet_tables').createWalletTables();
    app.use('/uploads', express.static(process.env.UPLOAD_DIR));
    require('../routers/core').mountCoreRoutes(app, pool, { local: true });
    const io = require('../socket/socketManager').initSocket(server);
    const stopChat = require('../services/rideChatService').startChatCleanup(pool);
    const stopSearch = require('../services/rideSearch').startRideSearchWorker(pool, io);
    server.once('close', () => {
        stopChat();
        stopSearch();
        pool.end().catch(console.error);
    });
    return io;
}

module.exports = { defineLocalCore };
