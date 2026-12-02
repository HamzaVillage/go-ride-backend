const test = require('node:test');
const assert = require('node:assert/strict');
const {snapshotRide, driverRideCategories, eligibleDriverCategories, driverCategoryRide} = require('../services/rideCategoryModel');
const {dispatchRide, nearbyDriverLocations, matchesRide} = require('../services/driverDispatch');
const mini = snapshotRide({Vehicle_Type: 'Mini', Fare: 400, Customer_Payable: 350, Rider_Discount: 50, Organization_Fee: 36.36});
const ac = snapshotRide({Vehicle_Type: 'AC', Fare: 740, Customer_Payable: 660, Rider_Discount: 80, Organization_Fee: 67.27});
const ride = selected => ({Ride_ID_Pk: 700, User_ID_Fk: 99, Driver_ID_Fk: null, Ride_Status: 'Requested', Vehicle_Type: 'Mini', Fare: 400, Pickup_Lat: 24.86, Pickup_Lng: 67, Search_Age_Seconds: 0, Search_Categories: JSON.stringify(selected)});
const presence = (id, type) => ({driverId: id, userId: id, vehicle_type: type, lat: 24.86, lng: 67, updatedAt: Date.now()});

test('only approved AC gains Mini eligibility; all other categories retain their own services', () => {
    assert.deepEqual(driverRideCategories(' AC '), ['ac', 'mini']);
    assert.deepEqual(eligibleDriverCategories('Mini'), ['mini', 'ac']);
    for (const type of ['mini', 'premium', 'bike', 'bike-delivery', 'auto-rickshaw']) assert.deepEqual(driverRideCategories(type), [type]);
    assert.equal(matchesRide(presence(10, 'ac'), ride([mini]), 5), true);
    assert.equal(matchesRide(presence(10, 'mini'), ride([ac]), 5), false);
    assert.equal(matchesRide(presence(10, 'premium'), ride([mini]), 5), false);
});

test('an AC driver offered Mini receives the stored Mini fare, discount and commission', () => {
    const offer = driverCategoryRide(ride([mini]), 'ac');
    assert.equal(offer.Vehicle_Type, 'Mini');
    assert.equal(offer.Fare, 400);
    assert.equal(offer.Customer_Payable, 350);
    assert.equal(offer.Organization_Fee, 36.36);
    assert.equal(driverCategoryRide(ride([mini, ac]), 'ac').Vehicle_Type, 'AC');
});

test('mixed search sends one preferred offer per socket and worker retries do not duplicate it', async () => {
    const sockets = [
        {id: 'mini-driver', data: {driverPresence: presence(810, 'mini')}},
        {id: 'ac-driver', data: {driverPresence: presence(820, 'ac')}},
    ];
    const events = [];
    const io = {in: room => ({fetchSockets: async () => sockets.filter(s => `vehicle:${s.data.driverPresence.vehicle_type}` === room)}), to: ids => ({emit: (event, payload) => events.push({ids, event, payload})})};
    const conn = {query: async sql => sql.startsWith('SELECT id, fcm_token') ? [[]] : [[{id: 810}, {id: 820}]]};
    const ledger = new Set(), config = {minRadiusKm: 5, maxRadiusKm: 12};
    assert.equal(await dispatchRide(io, conn, ride([mini, ac]), 'new_ride_request', {}, config, ledger), 2);
    assert.equal(await dispatchRide(io, conn, ride([mini, ac]), 'new_ride_request', {}, config, ledger), 0);
    assert.deepEqual(events.find(event => event.ids.includes('ac-driver')).payload.ride.Vehicle_Type, 'AC');
    assert.equal(events.filter(event => event.ids.includes('ac-driver')).length, 1);
    assert.equal(events.find(event => event.ids.includes('mini-driver')).payload.ride.Fare, 400);
});

test('Mini-only dispatch includes an AC socket without repricing its offer', async () => {
    let payload;
    const socket = {id: 'ac-only', data: {driverPresence: presence(830, 'ac')}};
    const io = {in: room => ({fetchSockets: async () => room === 'vehicle:ac' ? [socket] : []}), to: () => ({emit: (_event, data) => {payload = data;}})};
    const conn = {query: async sql => sql.startsWith('SELECT id, fcm_token') ? [[]] : [[{id: 830}]]};
    assert.equal(await dispatchRide(io, conn, ride([mini]), 'new_ride_request', {}, {minRadiusKm: 5, maxRadiusKm: 12}), 1);
    assert.equal(payload.ride.Vehicle_Type, 'Mini');
    assert.equal(payload.ride.Customer_Payable, 350);
});

test('Mini nearby-driver lookup includes eligible AC presence and checks its approved DB category', async () => {
    const socket = {id: 'ac-nearby', data: {driverPresence: presence(840, 'ac')}};
    const io = {in: room => ({fetchSockets: async () => room === 'vehicle:ac' ? [socket] : []})};
    const conn = {query: async (sql, args) => {
        assert.match(sql, /LOWER\(TRIM\(d.vehicle_type\)\) IN \(\?,\?\)/);
        assert.deepEqual(args, [840, 'mini', 'ac']);
        return [[{id: 840}]];
    }};
    const points = await nearbyDriverLocations(io, conn, 24.86, 67, 5, 'mini');
    assert.equal(points.length, 1);
    assert.equal(points[0].vehicle_type, 'ac');
    assert.equal(points[0].sessionId, 'ac-nearby');
});
