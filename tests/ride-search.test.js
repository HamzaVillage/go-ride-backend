const test = require('node:test');
const assert = require('node:assert/strict');
const { getSearchState, getSearchConfig, dispatchRide } = require('../services/driverDispatch');
const { tickSearches } = require('../services/rideSearch');
const config = { minRadiusKm: 1, maxRadiusKm: 5, stepKm: 1, stageSeconds: 10 };
const ride = (age = 0) => ({ Ride_ID_Pk: 1, User_ID_Fk: 99, Driver_ID_Fk: null, Vehicle_Type: 'Mini', Ride_Status: 'Requested', Pickup_Lat: 24.86, Pickup_Lng: 67, Search_Age_Seconds: age });

test('search uses 5, 10 and 12 km stages and prompts after five minutes without expiring', () => {
    const bounds = {...config, minRadiusKm: 5, maxRadiusKm: 12};
    for (const [age, radius, prompt] of [[0,5,false],[90,12,false],[29,5,false],[30,10,false],[59,10,false],[60,12,false],[299,12,false],[300,12,true],[900,12,true]]) {
        const search = getSearchState(ride(age), bounds);
        assert.equal(search.radius_km, radius);
        assert.equal(search.exhausted, false);
        assert.equal(search.expansion_available, prompt);
        assert.equal(search.remaining_seconds, Math.max(0, 300 - age));
    }
});
test('fractional/equal DB bounds are respected and adding a category never shrinks radius', () => {
    const bounds = {...config, minRadiusKm: 0.75, maxRadiusKm: 2};
    assert.equal(getSearchState(ride(30), bounds).radius_km, 1.5);
    assert.equal(getSearchState(ride(60), bounds).radius_km, 2);
    assert.equal(getSearchState(ride(300), {...config, minRadiusKm: 2, maxRadiusKm: 2}).radius_km, 2);
    const continued = getSearchState({...ride(310), Search_Next_Prompt_Seconds: 610}, bounds);
    assert.equal(continued.radius_km, 2);
    assert.equal(continued.remaining_seconds, 300);
    assert.equal(continued.expansion_available, false);
});

test('invalid min/max configuration fails before dispatch', async () => {
    for (const min of [null, 0, -1, 6, 'bad']) {
        await assert.rejects(getSearchConfig({ query: async () => [[{ dispatch_radius_km: 5, dispatch_min_radius_km: min }]] }));
    }
});

test('a driver outside the current stage is notified only when the radius expands', async () => {
    const notifications = [];
    const socket = { id: 'driver', data: { driverPresence: { driverId: 10, userId: 10, vehicle_type: 'mini', lat: 24.88, lng: 67, updatedAt: Date.now() } } };
    const io = { in: () => ({ fetchSockets: async () => [socket] }), to: ids => ({ emit: () => notifications.push(ids) }) };
    const conn = { query: async () => [[{ id: 10 }]] };
    assert.equal(await dispatchRide(io, conn, ride(0), 'new_ride_request', {}, config), 0);
    assert.equal(await dispatchRide(io, conn, ride(60), 'new_ride_request', {}, config), 1);
    assert.equal(await dispatchRide(io, conn, ride(300), 'new_ride_request', {}, config), 1);
    assert.equal(notifications.length, 2);
});

test('five-minute prompt never cancels the original search, including after a worker restart', async () => {
    const events = [];
    const conn = { async query(sql) {
        if (sql.includes('FROM sysconfigsetup')) return [[{dispatch_min_radius_km: 5, dispatch_radius_km: 12}]];
        if (sql.includes('FROM ride_history r LEFT JOIN users')) return [[ride(900)]];
        assert.doesNotMatch(sql, /UPDATE/);
        throw new Error(sql);
    }};
    const io = {in: () => ({fetchSockets: async () => []}), to: () => ({emit: event => events.push(event)})};
    await tickSearches(conn, io, {cursor: 0, stages: new Map()});
    assert.deepEqual(events, []);
});

async function statusRequest({ owned = true, age = 0 } = {}) {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    let expired = false;
    let released = false;
    const conn = { release() { released = true; }, async query(sql, args) {
        if (sql.includes('FROM sysconfigsetup')) return [[{ dispatch_min_radius_km: 1, dispatch_radius_km: 5 }]];
        if (sql.startsWith('UPDATE')) { expired = true; return [{ affectedRows: 1 }]; }
        assert.match(sql, /Ride_ID_Pk = \? AND User_ID_Fk = \?/);
        assert.deepEqual(Array.from(args), ['1', 99]);
        return [owned ? [ride(age)] : []];
    } };
    const dependencies = {
        '../services/offers': require('../services/offers'),
        '../services/platformFee': require('../services/platformFee'),
        '../services/rideCompletionSettlement': require('../services/rideCompletionSettlement'),
        '../services/rideChatService': require('../services/rideChatService'),
        '../services/redisCache': require('../services/redisCache'),
        crypto: require('node:crypto'), '../services/rideSearch': require('../services/rideSearch'),
        '../services/rideCategoryModel': require('../services/rideCategoryModel'),
        '../services/driverDispatch': require('../services/driverDispatch'),
        '../db/Connect_Db': { getConnection: async () => conn },
        '../socket/socketManager': { getIO: () => ({ to: () => ({ emit() {} }) }) },
        '../services/pushNotificationService': {}, '../utils/driverHelper': {},
    };
    const context = { module: { exports: {} }, console, require(id) {
        if (!(id in dependencies)) throw new Error(`Unexpected dependency ${id}`);
        return dependencies[id];
    } };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../controller/rideController.js'), 'utf8'), context);
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
    await context.module.exports.getSearchStatus({ params: { rideId: '1' }, user: { userId: 99 } }, res);
    return { res, expired, released };
}

test('search status endpoint scopes lookup to the authenticated rider', async () => {
    const result = await statusRequest({ owned: false });
    assert.equal(result.res.statusCode, 404);
    assert.equal(result.expired, false);
    assert.equal(result.released, true);
});

test('search status endpoint reports current stage and remaining time', async () => {
    const result = await statusRequest({ age: 20 });
    assert.equal(result.res.body.search.radius_km, 1);
    assert.equal(result.res.body.search.remaining_seconds, 280);
    assert.equal(result.res.body.status, 'Requested');
    assert.equal(result.expired, false);
});

test('search status polling exposes category expansion without cancelling the ride', async () => {
    const result = await statusRequest({ age: 300 });
    assert.equal(result.res.body.status, 'Requested');
    assert.equal(result.res.body.no_driver_available, false);
    assert.equal(result.res.body.search.expansion_available, true);
    assert.equal(result.expired, false);
    assert.equal(result.released, true);
});

test('search status is still Requested at the former 90-second timeout', async () => {
    const result = await statusRequest({ age: 90 });
    assert.equal(result.res.body.status, 'Requested');
    assert.equal(result.res.body.search.remaining_seconds, 210);
    assert.equal(result.res.body.no_driver_available, false);
    assert.equal(result.expired, false);
});
