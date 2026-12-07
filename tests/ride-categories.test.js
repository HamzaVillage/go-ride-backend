const test = require('node:test');
const assert = require('node:assert/strict');
const { createRideCategoryService } = require('../services/rideCategories');
const {
    snapshotRide,
    rideCategories,
    categoryRide
} = require('../services/rideCategoryModel');
const { getSearchState } = require('../services/driverDispatch');
const { DEFAULT_POLICY } = require('../services/farePolicy');
function fixture({ age = 300, family = 'car', promotion = false } = {}) {
    const initial = {
        Vehicle_Type: 'Mini',
        Fare: 400,
        Customer_Payable: promotion ? 320 : 400,
        Rider_Discount: promotion ? 80 : 0,
        Base_Fare: 100,
        Per_Km_Rate: 20,
        Fee_Percentage: 10,
        Organization_Fee: 36.36
    };
    const state = {
        ride: {
            ...initial,
            Ride_ID_Pk: 1,
            User_ID_Fk: 99,
            Driver_ID_Fk: null,
            Ride_Status: 'Requested',
            Pickup_Lat: 24.86,
            Pickup_Lng: 67,
            Drop_Lat: 24.9,
            Drop_Lng: 67.1,
            Search_Age_Seconds: age,
            Search_Revision: 0,
            Search_Next_Prompt_Seconds: 300,
            Search_Categories: JSON.stringify([snapshotRide(initial)]),
            Rider_Offer_ID: promotion ? 7 : null
        },
        family,
        now: Date.parse('2026-11-28T08:00:00Z'),
        routeCalls: 0,
        writes: [],
        queries: [],
        rollbacks: 0
    };
    const rate = (name, base, km, min, Search_Family = 'car') => ({
        Vehicle_Type: name,
        Base_Fare: base,
        Per_Km_Rate: km,
        Per_Minute_Rate: min,
        Fee_Percentage: 10,
        Minimum_Distance: 1,
        Maximum_Distance: 100,
        Is_Active: 1,
        Search_Family
    });
    state.rates = [
        rate('Mini', 100, 20, 1),
        rate('AC', 200, 50, 1),
        rate('Premium', 300, 70, 2),
        rate('Bike', 50, 5, 1, 'bike')
    ];
    let tail = Promise.resolve();
    const pool = {
        async getConnection() {
            let releaseLock,
                pending,
                active = false;
            return {
                async beginTransaction() {
                    active = true;
                },
                async commit() {
                    if (pending) state.ride = pending;
                    active = false;
                    releaseLock?.();
                },
                async rollback() {
                    state.rollbacks++;
                    pending = null;
                    active = false;
                    releaseLock?.();
                },
                release() {
                    assert.equal(active, false);
                },
                async query(sql, args = []) {
                    state.queries.push(sql);
                    if (sql.includes('FROM sysconfigsetup'))
                        return [
                            [
                                {
                                    dispatch_min_radius_km: 5,
                                    dispatch_radius_km: 12
                                }
                            ]
                        ];
                    if (sql.includes('FROM fare_policy'))
                        return [
                            [
                                {
                                    policy_json: {
                                        ...DEFAULT_POLICY,
                                        peak_enabled: false,
                                        night_enabled: false
                                    }
                                }
                            ]
                        ];
                    if (sql.includes('FROM ride_promotions'))
                        return [
                            [
                                {
                                    discount_percent: 20,
                                    max_discount: 100,
                                    discount_base_limit: 400
                                }
                            ]
                        ];
                    if (sql.startsWith('SELECT Search_Family'))
                        return [[{ Search_Family: state.family }]];
                    if (sql.includes('FROM vehicle_fare_rate'))
                        return [
                            state.rates.filter(
                                (r) => r.Is_Active && r.Search_Family === 'car'
                            )
                        ];
                    if (
                        sql.startsWith('SELECT') &&
                        sql.includes('FROM ride_history')
                    ) {
                        if (sql.includes('FOR UPDATE')) {
                            const previous = tail;
                            tail = new Promise((resolve) => {
                                releaseLock = resolve;
                            });
                            await previous;
                        }
                        return [[{ ...state.ride }]];
                    }
                    assert.equal(active, true);
                    pending = { ...state.ride };
                    if (
                        sql.startsWith(
                            'UPDATE ride_history SET Search_Categories'
                        )
                    ) {
                        pending.Search_Categories = args[0];
                        pending.Search_Next_Prompt_Seconds = args[1];
                        pending.Search_Revision++;
                    } else if (
                        sql.startsWith(
                            'UPDATE ride_history SET Search_Next_Prompt'
                        )
                    ) {
                        pending.Search_Next_Prompt_Seconds = args[0];
                        pending.Search_Revision++;
                    } else throw new Error(sql);
                    state.writes.push(sql);
                    return [{ affectedRows: 1 }];
                }
            };
        }
    };
    const service = createRideCategoryService({
        pool,
        secret: () => 'fixture-secret',
        now: () => state.now,
        route: async () => {
            state.routeCalls++;
            return { km: 10, minutes: 20 };
        }
    });
    return { state, service };
}

test('quotes are based on DB category pricing and one server-verified route; Mini fare is preserved', async () => {
    const f = fixture();
    const result = await f.service.list(99, 1);
    assert.deepEqual(
        result.categories.map((c) => [c.label, c.fare]),
        [
            ['AC', 740],
            ['Premium', 1070]
        ]
    );
    assert.equal(result.selected_categories[0].fare, 400);
    assert.equal(f.state.routeCalls, 1);
    assert.equal(f.state.writes.length, 0);
    assert.equal(result.search.radius_km, 12);
});
test('adding categories is cumulative, keeps old confirmed prices and never resets the radius', async () => {
    const f = fixture();
    const ac = (await f.service.list(99, 1)).categories[0];
    await f.service.add(99, 1, ac.quote);
    assert.deepEqual(
        rideCategories(f.state.ride).map((c) => c.fare),
        [400, 740]
    );
    assert.equal(f.state.ride.Search_Next_Prompt_Seconds, 600);
    assert.equal(
        getSearchState(f.state.ride, { minRadiusKm: 5, maxRadiusKm: 12 })
            .radius_km,
        12
    );
    f.state.ride.Search_Age_Seconds = 600;
    const choices = await f.service.list(99, 1);
    assert.deepEqual(
        choices.categories.map((c) => c.label),
        ['Premium']
    );
    await f.service.add(99, 1, choices.categories[0].quote);
    assert.deepEqual(
        rideCategories(f.state.ride).map((c) => c.label),
        ['Mini', 'AC', 'Premium']
    );
    assert.equal(categoryRide(f.state.ride, 'mini').Fare, 400);
    assert.equal(categoryRide(f.state.ride, 'ac').Fare, 740);
    assert.equal(categoryRide(f.state.ride, 'ac').Distance, 10);
    assert.equal(categoryRide(f.state.ride, 'ac').Duration, 20);
    assert.equal(categoryRide(f.state.ride, 'premium').Fare, 1070);
    assert.equal(categoryRide(f.state.ride, 'bike'), null);
});
test('duplicate concurrent adds write once and do not extend the prompt repeatedly', async () => {
    const f = fixture();
    const quote = (await f.service.list(99, 1)).categories[0].quote;
    const result = await Promise.all([
        f.service.add(99, 1, quote),
        f.service.add(99, 1, quote)
    ]);
    assert.deepEqual(result.map((r) => r.already_added).sort(), [false, true]);
    assert.equal(rideCategories(f.state.ride).length, 2);
    assert.equal(f.state.writes.length, 1);
    assert.equal(f.state.ride.Search_Revision, 1);
});
test('category quotes cannot be forged, replayed on another rider/ride, or silently repriced', async () => {
    const f = fixture();
    const quote = (await f.service.list(99, 1)).categories[0].quote;
    await assert.rejects(f.service.add(99, 1, quote + 'x'), { status: 400 });
    await assert.rejects(f.service.add(100, 1, quote), { status: 403 });
    await assert.rejects(f.service.add(99, 2, quote), { status: 403 });
    f.state.rates[1].Base_Fare += 100;
    await assert.rejects(f.service.add(99, 1, quote), { status: 409 });
    assert.equal(rideCategories(f.state.ride).length, 1);
    f.state.now += 120001;
    await assert.rejects(f.service.add(99, 1, quote), { status: 409 });
});
test('category options are available immediately while ownership and acceptance gates stay enforced', async () => {
    const f = fixture({ age: 299 });
    assert.equal((await f.service.list(99, 1)).categories.length, 2);
    f.state.ride.Search_Age_Seconds = 300;
    await assert.rejects(f.service.list(100, 1), { status: 404 });
    const quote = (await f.service.list(99, 1)).categories[0].quote;
    f.state.ride.Ride_Status = 'Accepted';
    f.state.ride.Driver_ID_Fk = 10;
    await assert.rejects(f.service.add(99, 1, quote), { status: 409 });
    assert.equal(f.state.writes.length, 0);
});
test('only active, in-range, car-family options can be added', async () => {
    const f = fixture();
    f.state.rates[1].Is_Active = 0;
    f.state.rates[2].Maximum_Distance = 5;
    assert.deepEqual((await f.service.list(99, 1)).categories, []);
    const bike = fixture({ family: 'bike' });
    assert.deepEqual((await bike.service.list(99, 1)).categories, []);
    assert.equal(bike.state.routeCalls, 0);
});
test('reserved rider discounts are previewed consistently without reserving multiple offers', async () => {
    const f = fixture({ promotion: true });
    const quote = (await f.service.list(99, 1)).categories[0];
    assert.equal(quote.discount_amount, 80);
    assert.equal(quote.customer_payable, 660);
    await f.service.add(99, 1, quote.quote);
    assert.equal(categoryRide(f.state.ride, 'ac').Customer_Payable, 660);
    assert.equal(categoryRide(f.state.ride, 'mini').Customer_Payable, 320);
    assert.equal(
        f.state.queries.some((sql) =>
            /INSERT INTO ride_promotions|UPDATE ride_promotions/.test(sql)
        ),
        false
    );
});
test('continue works after all categories and is idempotent without removing selections', async () => {
    const f = fixture();
    await f.service.continue(99, 1, 0);
    await f.service.continue(99, 1, 0);
    assert.equal(f.state.ride.Search_Next_Prompt_Seconds, 600);
    assert.equal(f.state.writes.length, 1);
    assert.equal(rideCategories(f.state.ride)[0].fare, 400);
    await assert.rejects(f.service.continue(99, 1, '1'), { status: 400 });
});

test('invalid stored discounts and fees cannot be projected into driver offers', () => {
    const snapshot = snapshotRide({
        Vehicle_Type: 'AC',
        Fare: 740,
        Customer_Payable: 740
    });
    for (const override of [
        { discount_amount: -10, customer_payable: 750 },
        { discount_amount: 800, customer_payable: -60 },
        { organization_fee: -1 },
        { organization_fee: 800 },
        { fare: Infinity }
    ])
        assert.throws(
            () =>
                categoryRide(
                    { Search_Categories: [{ ...snapshot, ...override }] },
                    'ac'
                ),
            /Invalid stored category fare/
        );
});


test('both remaining car categories can be added immediately while preserving the original search', async () => {
 const f=fixture({age:0});
 const first=await f.service.list(99,1);
 await f.service.add(99,1,first.categories[0].quote);
 const second=await f.service.list(99,1);
 assert.equal(second.categories.length,1);
 await f.service.add(99,1,second.categories[0].quote);
 assert.equal(rideCategories(f.state.ride).length,3);
 assert.equal(f.state.ride.Ride_Status,'Requested');
 assert.equal(f.state.ride.Ride_ID_Pk,1);
 assert.equal(rideCategories(f.state.ride)[0].fare,400);
});
