const fs = require('node:fs/promises');
const path = require('node:path');
async function configure(pool, { apply = false } = {}) {
    const [tables] = await pool.query(
        "SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('ride_history','drivers','users')"
    );
    for (const name of ['ride_history', 'drivers', 'users']) {
        if (
            !tables.some(
                (row) =>
                    row.TABLE_NAME === name &&
                    String(row.ENGINE).toLowerCase() === 'innodb'
            )
        ) {
            throw new Error(
                `${name} must use InnoDB for atomic ride creation, category changes and acceptance. No engine conversion is performed by this setup.`
            );
        }
    }
    if (!apply) return { read_only: true, engines_ready: true };
    const sql = await fs.readFile(
        path.join(__dirname, '../db/migrations/add_ride_search_categories.sql'),
        'utf8'
    );
    // MariaDB DDL commits independently. Statements are additive/idempotent so
    // setup can be rerun after an interrupted installation.
    for (const statement of sql
        .replace(/^\s*--.*$/gm, '')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean))
        await pool.query(statement);
    // A compound trigger is one SQL statement; do not split its internal ';'.
    const guard = await fs.readFile(
        path.join(__dirname, '../db/migrations/guard_persistent_ride_search.sql'),
        'utf8'
    );
    await pool.query(guard);
    return { ready: true };
}
async function main() {
    if (
        !process.argv.includes('--apply') &&
        !process.argv.includes('--check')
    ) {
        console.log(
            'Use --check for an engine preflight, or --apply to add persisted ride search categories and vehicle-family metadata. No balances, fares or min/max radii are changed.'
        );
        return;
    }
    const pool = require('../db/Connect_Db');
    try {
        console.log(
            await configure(pool, { apply: process.argv.includes('--apply') })
        );
        console.log(
            'Review vehicle_fare_rate.Search_Family assignments before rollout.'
        );
    } finally {
        await pool.end();
    }
}
if (require.main === module)
    main().catch((error) => {
        console.error('Ride search setup failed:', error.code || error.message);
        process.exitCode = 1;
    });
module.exports = { configure };
