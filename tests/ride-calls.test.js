const test = require('node:test');
const assert = require('node:assert/strict');
const {planCallCharges} = require('../services/callAccounting');
const {createRideCallService} = require('../services/rideCallService');
const {configure} = require('../scripts/configureRideCalls');

function fixture(balance = 1000 * 60000) {
    let state = {balance, calls: [], usage: {}, rides: [
        {Ride_ID_Pk: 1, customer_id: 11, driver_user_id: 21, Ride_Status: 'Accepted'},
        {Ride_ID_Pk: 2, customer_id: 12, driver_user_id: 22, Ride_Status: 'Started'},
        {Ride_ID_Pk: 3, customer_id: 13, driver_user_id: 21, Ride_Status: 'Accepted'},
    ]};
    let now = 1000000, tail = Promise.resolve(), failure = false, connections = 0;
    const published = [];
    const pool = {async getConnection() {
        connections++;
        let local, unlock, open = false;
        return {
            async beginTransaction() {open = true;},
            async commit() {assert.equal(open, true); state = local; open = false; unlock();},
            async rollback() {open = false; unlock?.();},
            release() {assert.equal(open, false); connections--;},
            destroy() {open = false; unlock?.(); connections--;},
            async query(sql, args = []) {
                if (sql === 'SELECT remaining_ms FROM app_call_balance WHERE id = 1 FOR UPDATE') {
                    const previous = tail; tail = new Promise(resolve => {unlock = resolve;});
                    await previous; local = structuredClone(state);
                    return [[{remaining_ms: local.balance}]];
                }
                assert.ok(open && local, 'must hold the shared balance lock');
                if (sql.includes('AS now_ms')) return [[{now_ms: now}]];
                if (sql === "SELECT * FROM ride_calls WHERE state <> 'ended' FOR UPDATE") return [local.calls.filter(call => call.state !== 'ended').map(call => ({...call}))];
                if (sql.includes('FROM ride_history WHERE')) return [local.rides.filter(ride => args[0].map(String).includes(String(ride.Ride_ID_Pk))).map(ride => ({...ride}))];
                if (sql.includes('FROM ride_history r')) return [local.rides.filter(ride => String(ride.Ride_ID_Pk) === String(args[0])).map(ride => ({...ride}))];
                if (sql.includes('FROM ride_calls WHERE caller_user_id')) return [local.calls.filter(call => Number(call.caller_user_id) === Number(args[0]) && call.client_request_id === args[1]).map(call => ({...call}))];
                if (sql === 'SELECT * FROM ride_calls WHERE id = ?') return [local.calls.filter(call => call.id === args[0]).map(call => ({...call}))];
                if (sql.startsWith('INSERT INTO ride_calls ')) {
                    const columns = sql.match(/\(([^)]+)\)/)[1].split(',').map(s => s.trim());
                    local.calls.push(Object.fromEntries(columns.map((column, index) => [column, args[index]])));
                    return [{affectedRows: 1}];
                }
                if (sql.startsWith('UPDATE ride_calls SET ')) {
                    const columns = sql.split(' SET ')[1].split(' WHERE ')[0].split(',').map(part => part.split('=')[0].trim());
                    const call = local.calls.find(row => row.id === args.at(-1));
                    columns.forEach((column, index) => {call[column] = args[index];});
                    return [{affectedRows: 1}];
                }
                if (sql.startsWith('INSERT INTO ride_call_usage')) {
                    if (failure) throw new Error('Injected ledger failure');
                    local.usage[args[0]] = args[1]; return [{affectedRows: 1}];
                }
                if (sql === 'UPDATE app_call_balance SET remaining_ms = ? WHERE id = 1') {local.balance = args[0]; return [{affectedRows: 1}];}
                throw new Error(`Unexpected SQL: ${sql}`);
            },
        };
    }};
    const service = createRideCallService(pool, {enabled: true, iceServers: () => [{urls: 'turn:test.invalid'}], publish: event => published.push(event)});
    const user = userId => ({userId});
    const socket = userId => `socket-${userId}`;
    async function start(rideId = 1, caller = 11, callee = 21) {
        const created = await service.create(user(caller), socket(caller), {ride_id: rideId, client_request_id: `request_${rideId}_${caller}`});
        const call_id = created.call_id;
        await service.signal('offer', user(caller), socket(caller), {call_id, description: {type: 'offer', sdp: 'test offer'}});
        await service.signal('accept', user(callee), socket(callee), {call_id, description: {type: 'answer', sdp: 'test answer'}});
        await service.signal('connected', user(caller), socket(caller), {call_id});
        await service.signal('connected', user(callee), socket(callee), {call_id});
        return call_id;
    }
    async function advanceLive(ms, participants = [11, 21]) {
        while (ms > 0) {
            const step = Math.min(10000, ms); now += step; ms -= step;
            for (const id of participants) {
                const call = state.calls.find(row => row.state !== 'ended' && [row.caller_user_id, row.callee_user_id].includes(id));
                if (call) await service.signal('heartbeat', user(id), socket(id), {call_id: call.id});
            }
            await service.tick();
        }
    }
    return {service, user, socket, start, advanceLive, state: () => state, published, advance: ms => {now += ms;}, fail: value => {failure = value;}, clean: () => assert.equal(connections, 0)};
}

test('1000 minutes is a single app pool; a five-minute call leaves 995', async () => {
    const f = fixture(); const call_id = await f.start();
    await f.advanceLive(5 * 60000);
    await f.service.signal('end', f.user(11), f.socket(11), {call_id, reason: 'hangup', duration: 0, balance: 999999});
    assert.equal(f.state().balance, 995 * 60000);
    assert.equal(f.state().usage[call_id], 5 * 60000);
    assert.equal(f.state().calls[0].state, 'ended'); f.clean();
});

test('two overlapping five-minute calls use ten minutes from the SAME pool', async () => {
    const f = fixture(); await f.start(); await f.start(2, 12, 22);
    await f.advanceLive(5 * 60000, [11, 21, 12, 22]);
    assert.equal(f.state().balance, 990 * 60000);
    assert.equal(Object.values(f.state().usage).reduce((sum, value) => sum + value, 0), 10 * 60000); f.clean();
});

test('ringing, missed, declined and one-sided media confirmation are not charged', async () => {
    const f = fixture();
    const {call_id} = await f.service.create(f.user(11), f.socket(11), {ride_id: 1, client_request_id: 'request_no_audio'});
    await f.service.signal('offer', f.user(11), f.socket(11), {call_id, description: {type: 'offer', sdp: 'offer'}});
    f.advance(10000); await f.service.signal('accept', f.user(21), f.socket(21), {call_id, description: {type: 'answer', sdp: 'answer'}});
    await f.service.signal('connected', f.user(11), f.socket(11), {call_id});
    f.advance(26000); await f.service.tick();
    assert.equal(f.state().balance, 1000 * 60000);
    assert.deepEqual(f.state().usage, {});
    assert.equal(f.state().calls[0].end_reason, 'connection_failed'); f.clean();
});

test('simultaneous hangups and repeated end requests deduct only once', async () => {
    const f = fixture(); const call_id = await f.start(); f.advance(5000);
    await Promise.all([11, 21, 11].map(id => f.service.signal('end', f.user(id), f.socket(id), {call_id, reason: 'hangup'})));
    assert.equal(f.state().balance, 1000 * 60000 - 5000);
    assert.equal(f.state().usage[call_id], 5000);
    assert.equal(f.published.filter(event => event.event === 'ride_call:ended' && event.data.reason === 'hangup').length, 1); f.clean();
});

test('shared exhaustion never overdraws; ends all calls and blocks new calls', async () => {
    const f = fixture(15000); await f.start(); await f.start(2, 12, 22);
    f.advance(10000); await Promise.all([f.service.tick(), f.service.tick()]);
    assert.equal(f.state().balance, 0);
    assert.deepEqual(Object.values(f.state().usage).sort(), [7500, 7500]);
    assert.ok(f.state().calls.every(call => call.state === 'ended' && call.end_reason === 'balance_exhausted'));
    await assert.rejects(f.service.create(f.user(11), f.socket(11), {ride_id: 1, client_request_id: 'request_empty_pool'}), {code: 'BALANCE_EMPTY'}); f.clean();
});

test('ledger failure rolls back balance, usage and call termination; retry remains exact', async () => {
    const f = fixture(); const call_id = await f.start(); f.advance(5000); f.fail(true);
    const eventsBefore = f.published.length;
    await assert.rejects(f.service.signal('end', f.user(11), f.socket(11), {call_id}), /ledger failure/);
    assert.equal(f.state().balance, 1000 * 60000); assert.equal(f.state().calls[0].state, 'connected');
    assert.equal(f.published.length, eventsBefore);
    f.fail(false); await f.service.signal('end', f.user(11), f.socket(11), {call_id});
    assert.equal(f.state().usage[call_id], 5000); f.clean();
});

test('participants and devices are authorized; concurrent create cannot double-book a driver', async () => {
    const f = fixture();
    await assert.rejects(f.service.create(f.user(99), 'intruder', {ride_id: 1, client_request_id: 'request_intruder'}), {code: 'CALL_FORBIDDEN'});
    const results = await Promise.allSettled([
        f.service.create(f.user(11), f.socket(11), {ride_id: 1, client_request_id: 'request_rider_one'}),
        f.service.create(f.user(13), f.socket(13), {ride_id: 3, client_request_id: 'request_rider_two'}),
    ]);
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(results.filter(item => item.status === 'rejected' && item.reason.code === 'CALL_BUSY').length, 1);
    const call = f.state().calls[0];
    await assert.rejects(f.service.signal('end', f.user(99), 'intruder', {call_id: call.id}), {code: 'CALL_FORBIDDEN'});
    await assert.rejects(f.service.signal('end', f.user(call.caller_user_id), 'other-device', {call_id: call.id}), {code: 'CALL_OTHER_DEVICE'}); f.clean();
});

test('disconnect and ride completion settle connected time and stop billing', async () => {
    for (const cause of ['disconnect', 'ride_end']) {
        const f = fixture(); const call_id = await f.start(); f.advance(4000);
        if (cause === 'disconnect') await f.service.disconnect(f.socket(11));
        else {f.state().rides[0].Ride_Status = 'Completed'; await f.service.tick();}
        const balance = f.state().balance; f.advance(50000); await f.service.tick();
        assert.equal(balance, 1000 * 60000 - 4000); assert.equal(f.state().balance, balance);
        assert.equal(f.state().usage[call_id], 4000); f.clean();
    }
});

test('dead devices cannot accumulate unlimited charges after a crash/restart', async () => {
    const f = fixture(); const call_id = await f.start(); f.advance(120000); await f.service.tick();
    assert.equal(f.state().usage[call_id], 25000);
    assert.equal(f.state().calls[0].end_reason, 'connection_lost');
    f.advance(120000); await f.service.tick(); assert.equal(f.state().usage[call_id], 25000); f.clean();
});

test('fractional minutes are exact milliseconds; small concurrent balances preserve every unit', () => {
    const calls = [1, 2, 3].map(id => ({id, state: 'connected', accounted_at_ms: 1000, caller_seen_ms: 1000, callee_seen_ms: 1000, ride_status: 'Started'}));
    const plan = planCallCharges(calls, 1001, 2000);
    assert.equal(plan.entries.reduce((sum, entry) => sum + entry.debit, 0), 1001);
    assert.equal(plan.remaining, 0);
    assert.ok(plan.entries.every(entry => entry.reason === 'balance_exhausted'));
});

test('clock moving backwards never rewinds an accounted interval', () => {
    const call = {state: 'connected', accounted_at_ms: 2000, caller_seen_ms: 2000, callee_seen_ms: 2000, ride_status: 'Started'};
    const plan = planCallCharges([call], 60000, 1500);
    assert.equal(plan.debit, 0); assert.equal(plan.entries[0].until, 2000);
    assert.equal(planCallCharges([call], 60000, 2500).debit, 500);
});

test('cold-start recipient retrieves its live offer/ICE only; ending scrubs signaling', async () => {
    const f = fixture();
    const {call_id} = await f.service.create(f.user(11), f.socket(11), {ride_id: 1, client_request_id: 'cold_start_request'});
    await f.service.signal('offer', f.user(11), f.socket(11), {call_id, description: {type: 'offer', sdp: 'offer for cold start'}});
    await f.service.signal('ice', f.user(11), f.socket(11), {call_id, candidate: {candidate: 'candidate:test', sdpMid: '0', sdpMLineIndex: 0}});
    const recovered = await f.service.signal('resume', f.user(21), 'new-recipient-socket', {call_id});
    assert.equal(recovered.description.sdp, 'offer for cold start'); assert.equal(recovered.candidates.length, 1);
    await assert.rejects(f.service.signal('resume', f.user(99), 'intruder', {call_id}), {code: 'CALL_FORBIDDEN'});
    await f.service.signal('end', f.user(11), f.socket(11), {call_id});
    assert.equal(f.state().calls[0].offer_sdp, null); assert.equal(f.state().calls[0].caller_ice, null); f.clean();
});

test('socket signaling uses the authenticated identity and hides internal errors', async () => {
    const {registerRideCallRealtime} = require('../services/rideCallRealtime');
    const handlers = {}, seen = [];
    const socket = {id: 'authenticated-socket', connected: true, user: {userId: 11}, on(event, fn) {handlers[event] = fn;}};
    const service = {async configuration(user) {seen.push(user); return {enabled: true, balance_scope: 'app', ice_servers: []};},
        async create(user, socketId, data) {seen.push({user, socketId, data}); return {call_id: 'server-derived-id'};},
        async signal() {throw new Error('private database details');}, async disconnect() {}};
    registerRideCallRealtime(socket, service);
    let result;
    await handlers['ride_call:config']({userId: 999}, reply => {result = reply;});
    assert.equal(result.balance_scope, 'app'); assert.deepEqual(seen[0], {userId: 11});
    await handlers['ride_call:create']({userId: 999, ride_id: 1}, reply => {result = reply;});
    assert.equal(seen[1].user.userId, 11); assert.equal(seen[1].socketId, socket.id);
    assert.equal(result.call_id, 'server-derived-id');
    await handlers['ride_call:ice']({}, reply => {result = reply;});
    assert.equal(result.success, false); assert.equal(result.code, 'CALL_ERROR');
    assert.ok(!result.message.includes('database'));
});

test('schema setup requires explicit apply, seeds only a singleton and never refills on rerun', async () => {
    assert.equal((await configure(null)).read_only, true);
    const statements = [];
    await configure({query: async sql => {statements.push(sql);}}, {apply: true});
    assert.equal(statements.filter(sql => sql.startsWith('CREATE TABLE')).length, 4);
    assert.match(statements.find(sql => sql.startsWith('INSERT IGNORE')), /VALUES \(1, 1000 \* 60000\)/);
    assert.ok(statements.every(sql => !/^UPDATE|^ALTER|^DROP/.test(sql)));
});
