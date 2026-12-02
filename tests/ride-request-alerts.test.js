const test = require('node:test');
const assert = require('node:assert/strict');
const {createRideRequestAlerts} = require('../services/rideRequestAlerts');
const ride = {Ride_ID_Pk: 25, Fare: 250};
const flush = () => new Promise(resolve => setImmediate(resolve));

test('initial dispatch, worker ticks and multiple sockets send one push per ride/driver', async () => {
    const sent = [];
    let queries = 0;
    const notify = createRideRequestAlerts({sendPush: async (...args) => {sent.push(args); return true;}});
    const conn = {query: async (_sql, ids) => {queries++; assert.deepEqual(ids, ['12']); return [[{id: 12, fcm_token: 'test-token'}]];}};
    await Promise.all([notify(conn, ride, [12, 12]), notify(conn, ride, [12])]);
    await flush();
    await notify(conn, ride, [12]);
    assert.equal(queries, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], 'test-token');
    assert.deepEqual(sent[0][3], {event: 'new_ride_request', ride_id: '25'});
});

test('no eligible targets means no lookup or push; missing tokens are retried after registration', async () => {
    let time = 100000, queries = 0, sends = 0;
    const notify = createRideRequestAlerts({now: () => time, sendPush: async () => {sends++; return true;}});
    const conn = {query: async () => {queries++; return [[{id: 12, fcm_token: queries > 1 ? 'token' : null}]];}};
    await notify(conn, ride, []);
    assert.equal(queries, 0);
    await notify(conn, ride, [12]); await flush();
    assert.equal(sends, 0);
    time += 31000;
    await notify(conn, ride, [12]); await flush();
    assert.equal(sends, 1);
});

test('a failed push can be retried without disrupting socket dispatch', async () => {
    let sends = 0;
    const notify = createRideRequestAlerts({sendPush: async () => {sends++; return sends > 1;}});
    const conn = {query: async () => [[{id: 12, fcm_token: 'token'}]]};
    await notify(conn, ride, [12]); await flush();
    await notify(conn, ride, [12]); await flush();
    assert.equal(sends, 2);
});
