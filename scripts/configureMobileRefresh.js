const fs = require("node:fs/promises"),
  path = require("node:path");
async function configure(pool, { apply = false } = {}) {
  if (!apply)
    return {
      read_only: true,
      message: "Use --apply to add mobile refresh-session storage.",
    };
  await pool.query(
    await fs.readFile(
      path.join(__dirname, "../db/migrations/add_mobile_refresh_sessions.sql"),
      "utf8"
    )
  );
  return { ready: true };
}
if (require.main === module) {
  if (!process.argv.includes("--apply")) configure(null).then(console.log);
  else {
    const pool = require("../db/Connect_Db");
    configure(pool, { apply: true })
      .then(console.log)
      .catch((e) => {
        console.error(e.code || e.message);
        process.exitCode = 1;
      })
      .finally(() => pool.end());
  }
}
module.exports = { configure };
