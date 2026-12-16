const fs = require('node:fs/promises');
const path = require('node:path');
async function configure(pool, {apply = false} = {}) {
    if (!apply) return {read_only: true, message: 'Use --apply to create calling tables and seed ONE global 1000-minute pool. Reruns do not top up.'};
    const sql = await fs.readFile(path.join(__dirname, '../db/migrations/add_ride_calls.sql'), 'utf8');
    // The shared mysql pool intentionally has multipleStatements disabled.
    for (const statement of sql.replace(/--[^\n]*/g, '').split(';').map(s => s.trim()).filter(Boolean)) await pool.query(statement);
    return {ready: true, balance_scope: 'entire_app', existing_balance_preserved: true};
}
if (require.main === module) {
    if (!process.argv.includes('--apply')) configure(null).then(console.log);
    else {
        const pool = require('../db/Connect_Db');
        configure(pool, {apply: true}).then(console.log).catch(error => {console.error(error.code || error.message); process.exitCode = 1;}).finally(() => pool.end());
    }
}
module.exports = {configure};
