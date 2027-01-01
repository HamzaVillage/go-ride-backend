const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Controller-level concurrency tests with a transactional, row-locking DB double.
// These never connect to a database, SMS service or notification provider.
// Real InnoDB isolation/engine behavior must also be checked before deployment.
function fixture({ failUpdate = false, failCommit = false, wallet = 1000, presenceOverrides = {}, rideAgeSeconds = 0, categories = null, driverTypes = {}, activeFoodDriver = null } = {}) {
    const rides = new Map([1, 2].map(id => [id, {
        Ride_ID_Pk: id, User_ID_Fk: 99, Driver_ID_Fk: null,
        ...(categories ? {Fare: 400, Customer_Payable: 400, Rider_Discount: 0, Search_Categories: JSON.stringify(categories), Search_Revision: 0, Search_Next_Prompt_Seconds: 300} : {}),
        Search_Age_Seconds: rideAgeSeconds, Ride_Status: 'Requested', Vehicle_Type: 'mini', Pickup_Lat: 24.86, Pickup_Lng: 67.0,
    }]));
    const drivers = new Map([10, 20].map(id => [id, {
        id, User_ID_FK: id, status: 'active', vehicle_type: driverTypes[id] || 'mini', Is_Available: 1,
    }]));
    const locks = new Map();
    const events = [];
    const connections = [];
    const pool = { async getConnection() {
        const held = new Map();
        const writes = new Map();
        let active = false;
        async function lock(key) {
            if (held.has(key)) return;
            const previous = locks.get(key) || Promise.resolve();
            let unlock;
            const current = new Promise(resolve => { unlock = resolve; });
            locks.set(key, current);
            await previous;
            held.set(key, () => {
                unlock();
                if (locks.get(key) === current) locks.delete(key);
            });
        }
        function finish() {
            active = false;
            writes.clear();
            held.forEach(unlock => unlock());
            held.clear();
        }
        const conn = {
            released: false, rollbacks: 0, commits: 0,
            async beginTransaction() { assert.equal(active, false); active = true; },
            async commit() {
                assert.equal(active, true);
                if (failCommit) throw new Error('Simulated commit failure');
                writes.forEach((ride, id) => rides.set(id, { ...ride }));
                this.commits++;
                finish();
            },
            async rollback() { this.rollbacks++; finish(); },
            release() { assert.equal(active, false); this.released = true; },
            destroy() { finish(); this.released = true; },
            async query(sql, args = []) {
                if (sql.includes('FROM sysconfigsetup')) return [[{ dispatch_radius_km: 5, dispatch_min_radius_km: 1 }]];
                if (sql.includes('FROM ride_promotions')) return [[{discount_percent:20,max_discount:100,discount_base_limit:400}]];
                if (sql.startsWith('SELECT Search_Family')) return [[{Search_Family: 'car'}]];
                if (sql.includes('FROM fare_policy')) return [[]];
                if (sql.includes('FROM vehicle_fare_rate')) return [[
                    {Vehicle_Type:'Mini',Search_Family:'car',Is_Active:1,Base_Fare:100,Per_Km_Rate:20,Per_Minute_Rate:1,Fee_Percentage:10},
                    {Vehicle_Type:'AC',Search_Family:'car',Is_Active:1,Base_Fare:200,Per_Km_Rate:50,Per_Minute_Rate:1,Fee_Percentage:10},
                ]];
                const id = Number(args[0]);
                if (sql.includes('FROM food_driver_assignments')) {
                    assert.ok(held.has(`driver:${id}`));
                    return [id === activeFoodDriver ? [{ order_id: 9 }] : []];
                }
                if (sql.includes('FROM drivers')) {
                    if (sql.includes('FOR UPDATE')) {
                        assert.equal(active, true);
                        await lock(`driver:${id}`);
                    }
                    return [[...(drivers.has(id) ? [{ ...drivers.get(id) }] : [])]];
                }
                if (sql.includes('WHERE Driver_ID_Fk = ?')) {
                    return [[...rides.values()].filter(r => r.Driver_ID_Fk === id &&
                        ['Accepted', 'Arrived', 'Started', 'Ongoing'].includes(r.Ride_Status))];
                }
                if (sql.startsWith('SELECT')) {
                    const rideId = id;
                    if (sql.includes('FOR UPDATE')) {
                        assert.equal(active, true);
                        await lock(`ride:${rideId}`);
                    }
                    const ride = writes.get(rideId) || rides.get(rideId);
                    if (!ride) return [[]];
                    const row = { ...ride };
                    // MySQL returns the schema's exact column spelling unless aliased.
                    if (/User_ID_FK AS User_ID_Fk/.test(sql) && row.User_ID_FK !== undefined) row.User_ID_Fk = row.User_ID_FK;
                    return [[row]];
                }
                assert.equal(active, true, 'ride mutations must be transactional');
                if (failUpdate) throw new Error('Simulated write failure');
                if (sql.startsWith('UPDATE ride_promotions')) return [{affectedRows:1}];
                if (sql.startsWith('DELETE FROM ride_chat_messages')) return [{ affectedRows: 0 }];
                if (sql.startsWith('UPDATE ride_history SET Rider_Discount')) {
                    const rideId = Number(args[2]), ride = writes.get(rideId) || rides.get(rideId);
                    writes.set(rideId, {...ride, Rider_Discount: args[0], Customer_Payable: args[1]});
                } else if (sql.startsWith('UPDATE ride_history SET Vehicle_Type')) {
                    const rideId = Number(args.at(-1)), ride = writes.get(rideId) || rides.get(rideId);
                    const fields = ['Vehicle_Type','Fare','Distance','Duration','Base_Fare','Per_Km_Rate','Night_Charge','Peak_Hour_Surcharge','Waiting_Charges','Is_Peak_Hour','Is_Night_Ride','Fee_Percentage','Organization_Fee'];
                    writes.set(rideId, {...ride, ...Object.fromEntries(fields.map((field,index) => [field,args[index]]))});
                } else if (sql.startsWith('UPDATE ride_history SET Search_Categories')) {
                    const rideId = Number(args[2]), ride = writes.get(rideId) || rides.get(rideId);
                    writes.set(rideId, {...ride, Search_Categories: args[0], Search_Next_Prompt_Seconds: args[1], Search_Revision: Number(ride.Search_Revision || 0) + 1});
                } else if (sql.includes("Ride_Status = 'Accepted'")) {
                    assert.match(sql, /AND Ride_Status = 'Requested' AND Driver_ID_Fk IS NULL/);
                    assert.doesNotMatch(sql, /TIMESTAMPDIFF/);
                    const ride = writes.get(Number(args[1])) || rides.get(Number(args[1]));
                    if (!ride || ride.Ride_Status !== 'Requested' || ride.Driver_ID_Fk !== null) return [{ affectedRows: 0 }];
                    writes.set(ride.Ride_ID_Pk, { ...ride, Driver_ID_Fk: id, Ride_Status: 'Accepted' });
                } else if (sql.includes("Ride_Status = 'Cancelled'")) {
                    const ride = rides.get(Number(args[2]));
                    writes.set(ride.Ride_ID_Pk, { ...ride, Ride_Status: 'Cancelled', Cancelled_By: args[0] });
                } else {
                    throw new Error(`Unexpected query: ${sql}`);
                }
                return [{ affectedRows: 1 }];
            },
        };
        connections.push(conn);
        return conn;
    }};
    const dependencies = {
        '../services/offers': require('../services/offers'),
        '../services/platformFee': require('../services/platformFee'),
        '../services/rideCompletionSettlement': require('../services/rideCompletionSettlement'),
        '../services/rideChatService': require('../services/rideChatService'),
        '../services/redisCache': require('../services/redisCache'),
        '../services/rideSearch': require('../services/rideSearch'),
        crypto: require('node:crypto'),
        '../services/rideCategoryModel': require('../services/rideCategoryModel'),
        '../services/driverDispatch': require('../services/driverDispatch'),
        '../utils/localDebugRuntime': { localDebug: () => activeFoodDriver !== null },
        '../db/Connect_Db': pool,
        '../socket/socketManager': { getIO: () => ({ in: () => ({ fetchSockets: async () => [...drivers.values()].map(d => ({ data: { driverPresence: { driverId: d.id, userId: d.User_ID_FK, vehicle_type: d.vehicle_type, lat: 24.86, lng: 67.0, updatedAt: Date.now(), ...presenceOverrides } } })) }), to: room => ({ emit(event, payload) {
            assert.equal(rides.get(Number(payload.ride_id)).Ride_Status,
                event === 'ride_accepted' ? 'Accepted' : rides.get(Number(payload.ride_id)).Ride_Status);
            events.push({ room, event, payload });
        } }) }) },
        '../services/pushNotificationService': { notifyCustomer: async () => {}, notifyDriver: async () => {} },
        '../utils/driverHelper': { getDriverWalletBalance: async () => wallet, getVehicleMinWalletLimit: async () => 300 },
    };
    const context = { module: { exports: {} }, require(id) {
        if (!(id in dependencies)) throw new Error(`Unexpected dependency: ${id}`);
        return dependencies[id];
    }, console: { log() {}, warn() {}, error() {} } };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../controller/rideController.js'), 'utf8'), context);
    async function call(action, userId, rideId = 1, body = {}) {
        const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
        await context.module.exports[action]({ user: { userId, phone: `mock-${userId}` }, body: { ride_id: rideId, reason: 'Changed plans', ...body } }, res);
        return res;
    }
    return { pool, rides, drivers, events, connections, call, assertClean() {
        assert.equal(locks.size, 0);
        assert.ok(connections.every(c => c.released));
    } };
}

test('two drivers accepting concurrently produce one winner', async () => {
    const f = fixture();
    const results = await Promise.all([f.call('acceptRide', 10), f.call('acceptRide', 20)]);
    assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]);
    assert.equal(results.find(r => r.statusCode === 409).body.code, 'RIDE_UNAVAILABLE');
    assert.deepEqual(f.events.filter(e => e.event === 'ride_unavailable').map(e => e.room).sort(), ['vehicle:ac', 'vehicle:mini']);
    f.assertClean();
});

test('one driver cannot accept two different rides concurrently', async () => {
    const f = fixture();
    const results = await Promise.all([f.call('acceptRide', 10, 1), f.call('acceptRide', 10, 2)]);
    assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]);
    assert.equal(results.find(r => r.statusCode === 409).body.code, 'DRIVER_BUSY');
    assert.equal([...f.rides.values()].filter(r => r.Driver_ID_Fk === 10).length, 1);
    f.assertClean();
});

test('a bike holding a local Food order cannot also accept a ride', async () => {
    const f = fixture({ activeFoodDriver: 10, driverTypes: { 10: 'bike' } });
    const result = await f.call('acceptRide', 10);
    assert.equal(result.statusCode, 409);
    assert.equal(result.body.code, 'DRIVER_BUSY');
    assert.equal(f.rides.get(1).Ride_Status, 'Requested');
    f.assertClean();
});

for (const cancelFirst of [true, false]) {
    test(`accept/cancel race stays cancelled (cancel invoked first: ${cancelFirst})`, async () => {
        const f = fixture();
        const actions = cancelFirst ? [['cancelRide', 99], ['acceptRide', 10]] : [['acceptRide', 10], ['cancelRide', 99]];
        const results = await Promise.all(actions.map(([action, id]) => f.call(action, id)));
        assert.equal(results[actions.findIndex(([a]) => a === 'cancelRide')].statusCode, 200);
        assert.equal(f.rides.get(1).Ride_Status, 'Cancelled');
        f.assertClean();
    });
}

test('unrelated account cannot cancel a ride', async () => {
    const f = fixture();
    assert.equal((await f.call('cancelRide', 20)).statusCode, 403);
    assert.equal(f.rides.get(1).Ride_Status, 'Requested');
    assert.equal(f.events.length, 0);
    f.assertClean();
});

test('dual-role rider can cancel own booking but cannot accept it', async () => {
    const f = fixture();
    f.rides.get(1).User_ID_Fk = 10;
    assert.equal((await f.call('acceptRide', 10)).statusCode, 403);
    assert.equal((await f.call('cancelRide', 10)).statusCode, 200);
    f.assertClean();
});

test('assigned driver can cancel their ride', async () => {
    const f = fixture();
    assert.equal((await f.call('acceptRide', 10)).statusCode, 200);
    assert.equal((await f.call('cancelRide', 10)).statusCode, 200);
    assert.equal(f.rides.get(1).Cancelled_By, 'Driver');
    f.assertClean();
});

for (const failure of ['failUpdate', 'failCommit']) {
    test(`${failure} rolls back acceptance and emits no events`, async () => {
        const f = fixture({ [failure]: true });
        assert.equal((await f.call('acceptRide', 10)).statusCode, 500);
        assert.equal(f.rides.get(1).Ride_Status, 'Requested');
        assert.equal(f.events.length, 0);
        assert.equal(f.connections[0].rollbacks, 1);
        f.assertClean();
    });
}

test('insufficient wallet preserves current eligibility behavior and releases locks', async () => {
    const f = fixture({ wallet: 0 });
    const response = await f.call('acceptRide', 10);
    assert.equal(response.statusCode, 403);
    assert.equal(response.body.topup_required, true);
    f.assertClean();
});

for (const presenceOverrides of [{ lat: 30 }, { vehicle_type: 'bike' }, { updatedAt: 0 }]) {
    test(`acceptance rejects outside-radius, wrong-category or stale presence: ${JSON.stringify(presenceOverrides)}`, async () => {
        const f = fixture({ presenceOverrides });
        assert.equal((await f.call('acceptRide', 10)).statusCode, 409);
        assert.equal(f.rides.get(1).Ride_Status, 'Requested');
        assert.equal(f.events.length, 0);
        f.assertClean();
    });
}


test('acceptance enforces the expanding radius rather than the final maximum', async () => {
    const early = fixture({ presenceOverrides: { lat: 24.88 } });
    assert.equal((await early.call('acceptRide', 10)).statusCode, 409);
    early.assertClean();
    const expanded = fixture({ presenceOverrides: { lat: 24.88 }, rideAgeSeconds: 60 });
    assert.equal((await expanded.call('acceptRide', 10)).statusCode, 200);
    expanded.assertClean();
});

test('original category remains acceptable after the five-minute category prompt', async () => {
    const f = fixture({ rideAgeSeconds: 300 });
    assert.equal((await f.call('acceptRide', 10)).statusCode, 200);
    assert.equal(f.rides.get(1).Driver_ID_Fk, 10);
    f.assertClean();
});


test('rider can cancel a searching ride on production uppercase User_ID_FK schema', async () => {
    const f = fixture();
    const ride = f.rides.get(1);
    ride.User_ID_FK = 99;
    delete ride.User_ID_Fk;
    const response = await f.call('cancelRide', 99);
    assert.equal(response.statusCode, 200);
    assert.equal(f.rides.get(1).Ride_Status, 'Cancelled');
    assert.equal(f.rides.get(1).Cancelled_By, 'User');
    assert.ok(f.events.some(e => e.event === 'ride_unavailable'));
    f.assertClean();
});

test('uppercase ownership mapping still rejects unrelated searching-ride cancellation', async () => {
    const f = fixture();
    const ride = f.rides.get(1);
    ride.User_ID_FK = 99;
    delete ride.User_ID_Fk;
    assert.equal((await f.call('cancelRide', 20)).statusCode, 403);
    assert.equal(f.rides.get(1).Ride_Status, 'Requested');
    assert.equal(f.events.length, 0);
    f.assertClean();
});


test('owner cancellation retry succeeds without sending duplicate notifications', async () => {
    const f = fixture();
    assert.equal((await f.call('cancelRide', 99)).statusCode, 200);
    const count = f.events.length;
    const retry = await f.call('cancelRide', 99);
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.body.already_cancelled, true);
    assert.equal(f.events.length, count);
    f.assertClean();
});

test('owner can dismiss an already-expired search but completed rides remain protected', async () => {
    const f = fixture();
    f.rides.get(1).Ride_Status = 'Cancelled';
    f.rides.get(1).Cancellation_Reason = 'NO_DRIVER_AVAILABLE';
    assert.equal((await f.call('cancelRide', 99)).statusCode, 200);
    assert.equal((await f.call('cancelRide', 20)).statusCode, 403);
    f.rides.get(2).Ride_Status = 'Completed';
    assert.equal((await f.call('cancelRide', 99, 2)).statusCode, 400);
    assert.equal(f.rides.get(2).Ride_Status, 'Completed');
    assert.equal(f.events.length, 0);
    f.assertClean();
});


const {snapshotRide} = require('../services/rideCategoryModel');
const {createRideCategoryService} = require('../services/rideCategories');
const selectedFares = () => [
    snapshotRide({Vehicle_Type:'Mini',Fare:400,Distance:8,Duration:15,Customer_Payable:400,Fee_Percentage:10,Organization_Fee:36.36}),
    snapshotRide({Vehicle_Type:'AC',Fare:740,Distance:10,Duration:20,Customer_Payable:740,Fee_Percentage:10,Organization_Fee:67.27}),
    snapshotRide({Vehicle_Type:'Premium',Fare:1070,Distance:10,Duration:20,Customer_Payable:1070,Fee_Percentage:10,Organization_Fee:97.27}),
];
test('an approved AC driver can accept a Mini-only request at the Mini fare and commission', async () => {
    const f = fixture({categories: [selectedFares()[0]], driverTypes: {20: 'ac'}});
    const res = await f.call('acceptRide', 20, 1, {offer_category: 'Mini'});
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.ride.Vehicle_Type, 'Mini');
    assert.equal(res.body.ride.Fare, 400);
    assert.equal(res.body.ride.Customer_Payable, 400);
    assert.equal(res.body.ride.Organization_Fee, 36.36);
    assert.equal(f.drivers.get(20).vehicle_type, 'ac');
    f.assertClean();
});
test('a Mini driver cannot select an AC offer, even when both categories are searching', async () => {
    const f = fixture({categories: selectedFares()});
    const res = await f.call('acceptRide', 10, 1, {offer_category: 'AC', vehicle_type: 'AC'});
    assert.equal(res.statusCode, 409);
    assert.equal(f.rides.get(1).Driver_ID_Fk, null);
    f.assertClean();
});
test('an AC driver cannot upgrade a Mini-only customer booking to an unselected AC fare', async () => {
    const f = fixture({categories: [selectedFares()[0]], driverTypes: {20: 'ac'}});
    const res = await f.call('acceptRide', 20, 1, {offer_category: 'AC'});
    assert.equal(res.statusCode, 409);
    assert.equal(f.rides.get(1).Driver_ID_Fk, null);
    assert.equal(f.rides.get(1).Fare, 400);
    f.assertClean();
});
test('Mini and AC drivers racing for a Mini request produce one winner at the Mini price', async () => {
    const f = fixture({categories: [selectedFares()[0]], driverTypes: {20: 'ac'}});
    const results = await Promise.all([f.call('acceptRide', 20), f.call('acceptRide', 10)]);
    assert.deepEqual(results.map(result => result.statusCode).sort(), [200, 409]);
    assert.equal(f.rides.get(1).Vehicle_Type, 'Mini');
    assert.equal(f.rides.get(1).Fare, 400);
    f.assertClean();
});
test('accepting a displayed Mini offer does not silently switch to AC after category expansion', async () => {
    const f = fixture({categories: selectedFares(), driverTypes: {20: 'ac'}});
    const res = await f.call('acceptRide', 20, 1, {offer_category: 'Mini'});
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.ride.Vehicle_Type, 'Mini');
    assert.equal(res.body.ride.Fare, 400);
    f.assertClean();
});
test('an AC winner finalizes its quoted fare and removes the request from every selected category', async () => {
    const f = fixture({categories:selectedFares(),driverTypes:{20:'ac'},rideAgeSeconds:600});
    const res = await f.call('acceptRide',20);
    assert.equal(res.statusCode,200,JSON.stringify(res.body));
    assert.equal(res.body.ride.Fare,740); assert.equal(res.body.ride.Customer_Payable,740);
    assert.equal(res.body.ride.Distance,10); assert.equal(res.body.ride.Duration,20);
    assert.equal(res.body.ride.Vehicle_Type,'AC'); assert.equal(res.body.ride.Organization_Fee,67.27);
    assert.deepEqual(f.events.filter(e=>e.event==='ride_unavailable').map(e=>e.room).sort(),['vehicle:ac','vehicle:mini','vehicle:premium']);
    f.assertClean();
});
test('a Mini winner keeps the original confirmed fare after more categories were added', async () => {
    const f = fixture({categories:selectedFares(),rideAgeSeconds:900});
    const res = await f.call('acceptRide',10);
    assert.equal(res.statusCode,200,JSON.stringify(res.body)); assert.equal(res.body.ride.Fare,400);
    assert.equal(res.body.ride.Vehicle_Type,'Mini'); f.assertClean();
});
test('different-category drivers racing still produce exactly one winner and one final fare', async () => {
    const f = fixture({categories:selectedFares(),driverTypes:{20:'ac'},rideAgeSeconds:600});
    const results = await Promise.all([f.call('acceptRide',10),f.call('acceptRide',20)]);
    assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,409]);
    const ride = f.rides.get(1);
    assert.equal(ride.Fare,ride.Driver_ID_Fk===10?400:740); f.assertClean();
});
test('failed AC acceptance rolls back its fare and preserves the original booking', async () => {
    const f = fixture({categories:selectedFares(),driverTypes:{20:'ac'},rideAgeSeconds:600,failCommit:true});
    assert.equal((await f.call('acceptRide',20)).statusCode,500);
    assert.equal(f.rides.get(1).Fare,400); assert.equal(f.rides.get(1).Vehicle_Type,'mini');
    assert.equal(f.rides.get(1).Driver_ID_Fk,null); assert.equal(f.events.length,0); f.assertClean();
});
for (const action of ['acceptRide','cancelRide']) {
    test(`adding a category cannot resurrect or reprice a ride racing ${action}`, async () => {
        const f = fixture({categories:selectedFares().slice(0,1),rideAgeSeconds:300});
        const service = createRideCategoryService({pool:f.pool,secret:()=> 'fixture-secret',now:()=>Date.parse('2026-11-28T08:00:00Z'),route:async()=>({km:10,minutes:20})});
        const quote = (await service.list(99,1)).categories[0].quote;
        const result = await Promise.allSettled([service.add(99,1,quote), f.call(action,action==='acceptRide'?10:99)]);
        assert.equal(result[1].status,'fulfilled'); assert.equal(result[1].value.statusCode,200);
        if(result[0].status==='rejected')assert.equal(result[0].reason.status,409);
        const ride=f.rides.get(1);assert.equal(ride.Ride_Status,action==='acceptRide'?'Accepted':'Cancelled');
        assert.equal(ride.Fare,400); f.assertClean();
    });
}


test('a Premium winner finalizes the Premium fare rather than the original Mini price', async () => {
    const f=fixture({categories:selectedFares(),driverTypes:{20:'premium'},rideAgeSeconds:900});
    const res=await f.call('acceptRide',20);
    assert.equal(res.statusCode,200,JSON.stringify(res.body));assert.equal(res.body.ride.Fare,1070);
    assert.equal(res.body.ride.Vehicle_Type,'Premium');assert.equal(res.body.ride.Organization_Fee,97.27);f.assertClean();
});
test('an added category keeps its previewed rider discount when accepted', async () => {
    const snapshots=selectedFares().map(value=>({...value,discount_amount:80,customer_payable:value.fare-80}));
    const f=fixture({categories:snapshots,driverTypes:{20:'ac'},rideAgeSeconds:600});
    Object.assign(f.rides.get(1),{Rider_Offer_ID:7,Rider_Discount:80,Customer_Payable:320});
    const res=await f.call('acceptRide',20);
    assert.equal(res.statusCode,200,JSON.stringify(res.body));assert.equal(res.body.ride.Fare,740);
    assert.equal(res.body.ride.Customer_Payable,660);assert.equal(res.body.ride.Rider_Discount,80);f.assertClean();
});
