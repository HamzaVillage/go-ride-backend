const test = require('node:test');
const assert = require('node:assert/strict');
const { configure } = require('../scripts/configureRideSearchCategories');
function fixture(engine = 'InnoDB') {
    const writes = [];
    return {
        writes,
        pool: {
            query: async (sql) => {
                if (sql.startsWith('SELECT TABLE_NAME'))
                    return [
                        [
                            ...['ride_history', 'drivers', 'users'].map(
                                (TABLE_NAME) => ({ TABLE_NAME, ENGINE: engine })
                            )
                        ]
                    ];
                writes.push(sql);
                return [{}];
            }
        }
    };
}
test('category migration preflight is read-only and rejects nontransactional tables before mutations', async () => {
    const f = fixture();
    assert.equal((await configure(f.pool)).read_only, true);
    assert.equal(f.writes.length, 0);
    const bad = fixture('MyISAM');
    await assert.rejects(configure(bad.pool, { apply: true }), /InnoDB/);
    assert.equal(bad.writes.length, 0);
});
test('migration adds category storage, family grouping, search index and legacy expiry guard; existing prices/radii are preserved', async () => {
    const f = fixture();
    assert.equal((await configure(f.pool, { apply: true })).ready, true);
    const sql = f.writes.join('\n');
    assert.match(sql, /ADD COLUMN IF NOT EXISTS Search_Categories JSON NULL/);
    assert.match(sql, /Search_Next_Prompt_Seconds INT NOT NULL DEFAULT 300/);
    assert.match(sql, /ADD INDEX IF NOT EXISTS idx_ride_search_dispatch/);
    assert.match(sql, /WHERE Search_Family IS NULL/);
    const guard = f.writes.find(value => value.includes('CREATE TRIGGER'));
    assert.match(guard, /CREATE TRIGGER IF NOT EXISTS guard_persistent_ride_search/);
    assert.match(guard, /OLD.Search_Categories IS NOT NULL/);
    assert.match(guard, /OLD.Ride_Status = 'Requested'/);
    assert.match(guard, /OLD.Driver_ID_Fk IS NULL/);
    assert.match(guard, /NEW.Cancelled_By = 'System'/);
    assert.match(guard, /NEW.Cancellation_Reason = 'NO_DRIVER_AVAILABLE'/);
    assert.match(guard, /SIGNAL SQLSTATE '45000'/);
    assert.doesNotMatch(
        sql,
        /\bDROP\b|\bDELETE\b|\bTRUNCATE\b|ENGINE\s*=|Base_Fare|Per_Km_Rate|dispatch_radius|wallet/i
    );
});
