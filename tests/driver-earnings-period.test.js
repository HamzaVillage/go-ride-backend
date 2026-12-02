const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

async function earnings(query = {}, registered = true) {
    const queries = [];
    let released = false;
    let connected = false;
    const conn = {
        release() { released = true; },
        async query(sql, params) {
            queries.push({sql, params: Array.from(params)});
            if (sql.includes('FROM drivers')) return [registered ? [{id: 12, User_ID_FK: 20, vehicle_type: 'Mini'}] : []];
            if (sql.includes('COUNT(*)')) return [[{total_rides: 80, total_earning: '7500.50'}]];
            return [[{Earning_ID_Pk: 1, Driver_Earning: 100}]];
        },
    };
    const deps = {
        '../db/Connect_Db': {getConnection: async () => { connected = true; return conn; }},
        '../socket/socketManager': {}, '../services/pushNotificationService': {},
        '../utils/driverHelper': {getDriverWalletBalance: async () => 1000, getVehicleMinWalletLimit: async () => 300},
        crypto: require('node:crypto'),
    };
    const context = {module: {exports: {}}, console: {error() {}}, require: id => id in deps ? deps[id] : require(path.resolve(__dirname, '..', 'controller', id))};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../controller/rideController.js'), 'utf8'), context);
    const res = {statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; }};
    await context.module.exports.getDriverEarnings({user: {userId: 20, phone: '03000000000'}, query}, res);
    return {res, queries, released, connected};
}

for (const [period, expression] of [
    ['day', /CURDATE\(\) \+ INTERVAL 1 DAY/],
    ['week', /WEEKDAY\(CURDATE\(\)\).*INTERVAL 7 DAY/],
    ['month', /DATE_FORMAT\(CURDATE\(\), '%Y-%m-01'\).*INTERVAL 1 MONTH/],
]) {
    test(`${period} applies identical calendar boundaries to list and full net earnings total`, async () => {
        const result = await earnings({period, limit: '50', offset: '50', driver_id: 999});
        const [, list, total] = result.queries;
        assert.match(list.sql, expression);
        assert.match(total.sql, expression);
        assert.match(list.sql, /e.Earned_At >= .*e.Earned_At </);
        assert.equal(list.sql.split('WHERE e.Driver_ID_Fk = ?')[1].split('ORDER BY')[0].trim(), total.sql.split('WHERE e.Driver_ID_Fk = ?')[1].trim());
        assert.deepEqual(list.params, [12, 50, 50]);
        assert.deepEqual(total.params, [12]);
        assert.doesNotMatch(total.sql, /LIMIT|OFFSET/);
        assert.match(total.sql, /SUM\(e.Driver_Earning\)/);
        assert.equal(result.res.body.summary.total_earning, 7500.5);
        assert.equal(result.res.body.summary.total_rides, 80);
        assert.equal(result.res.body.summary.wallet_balance, 1000);
        assert.equal(result.res.body.period, period);
        assert.equal(result.released, true);
    });
}

test('existing callers without period retain all-time totals', async () => {
    const {queries, res} = await earnings();
    assert.equal(res.body.period, 'all');
    assert.doesNotMatch(queries[2].sql, /CURDATE|Earned_At/);
});

test('invalid periods are rejected before connecting to the database', async () => {
    for (const period of ['bad', "day' OR 1=1", ['day'], '__proto__']) {
        const result = await earnings({period});
        assert.equal(result.res.statusCode, 400);
        assert.equal(result.connected, false);
    }
});

test('unregistered users cannot access earnings and connections are released', async () => {
    const result = await earnings({period: 'day'}, false);
    assert.equal(result.res.statusCode, 403);
    assert.equal(result.queries.length, 1);
    assert.equal(result.released, true);
});
