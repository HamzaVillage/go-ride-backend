const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const {createRideCallService} = require('../services/rideCallService');

// All data is connection-local TEMPORARY tables. These shadow the real names
// only for this connection and disappear on disconnect. Never touches user rides
// or the live global allowance; useful to validate MySQL/MariaDB before rollout.
async function verify(pool) {
    const conn = await pool.getConnection();
    try {
        const [version] = await conn.query('SELECT VERSION() AS version');
        const sql = await fs.readFile(path.join(__dirname, '../db/migrations/add_ride_calls.sql'), 'utf8');
        for (const statement of sql.replace(/--[^\n]*/g, '').split(';').map(value => value.trim()).filter(Boolean)) {
            await conn.query(statement.replace(/^CREATE TABLE IF NOT EXISTS/, 'CREATE TEMPORARY TABLE'));
        }
        await conn.query('CREATE TEMPORARY TABLE ride_history (Ride_ID_Pk INT PRIMARY KEY, User_ID_Fk INT, Driver_ID_Fk INT, Ride_Status VARCHAR(20)) ENGINE=InnoDB');
        await conn.query('CREATE TEMPORARY TABLE drivers (id INT PRIMARY KEY, User_ID_FK INT) ENGINE=InnoDB');
        await conn.query("INSERT INTO ride_history VALUES (1, 100001, 1, 'Accepted')");
        await conn.query('INSERT INTO drivers VALUES (1, 100002)');
        const service = createRideCallService({getConnection: async () => ({query: conn.query.bind(conn), beginTransaction: conn.beginTransaction.bind(conn), commit: conn.commit.bind(conn), rollback: conn.rollback.bind(conn), destroy() {}, release() {}})}, {enabled: true});
        const caller = {userId: 100001}, callee = {userId: 100002};
        const {call_id} = await service.create(caller, 'test-caller', {ride_id: 1, client_request_id: 'database_smoke_test_request'});
        await service.signal('offer', caller, 'test-caller', {call_id, description: {type: 'offer', sdp: 'test-offer'}});
        await service.signal('accept', callee, 'test-callee', {call_id, description: {type: 'answer', sdp: 'test-answer'}});
        await service.signal('connected', caller, 'test-caller', {call_id});
        await service.signal('connected', callee, 'test-callee', {call_id});
        await conn.query('UPDATE ride_calls SET accounted_at_ms = accounted_at_ms - 5000 WHERE id = ?', [call_id]);
        await service.signal('end', caller, 'test-caller', {call_id, reason: 'hangup'});
        const [calls] = await conn.query('SELECT billed_ms, state, offer_sdp FROM ride_calls WHERE id = ?', [call_id]);
        const [balance] = await conn.query('SELECT remaining_ms FROM app_call_balance WHERE id = 1');
        const [usage] = await conn.query('SELECT deducted_ms FROM ride_call_usage WHERE call_id = ?', [call_id]);
        const charged = Number(calls[0].billed_ms);
        assert.ok(charged >= 5000 && charged < 10000);
        assert.equal(Number(balance[0].remaining_ms), 60000000 - charged);
        assert.equal(Number(usage[0].deducted_ms), charged);
        assert.equal(calls[0].state, 'ended'); assert.equal(calls[0].offer_sdp, null);
        await service.signal('end', callee, 'test-callee', {call_id, reason: 'hangup'});
        const [again] = await conn.query('SELECT remaining_ms FROM app_call_balance WHERE id = 1');
        assert.equal(Number(again[0].remaining_ms), Number(balance[0].remaining_ms));
        return {passed: true, database_version: version[0].version, temporary_tables_only: true, billing_and_duplicate_hangup_verified: true};
    } finally {
        // Closing the connection is mandatory: do not return shadow tables to
        // the shared pool where an unrelated request might reuse them.
        conn.destroy();
    }
}
if (require.main === module) {
    if (!process.argv.includes('--temporary-tables')) console.log('Use --temporary-tables to verify schema and billing on connection-local temporary tables only.');
    else {
        const pool = require('../db/Connect_Db');
        verify(pool).then(result => console.log(JSON.stringify(result))).catch(error => {console.error(error.code || error.message); process.exitCode = 1;}).finally(() => pool.end());
    }
}
module.exports = {verify};
