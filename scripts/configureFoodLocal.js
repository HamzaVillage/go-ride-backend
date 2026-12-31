const fs = require('node:fs/promises');
const path = require('node:path');
const mysql = require('mysql2/promise');

const socketPath = process.env.FOOD_LOCAL_DB_SOCKET || '/private/tmp/goride-food-local/db.sock';
const database = 'goride_food_local';

async function connectLocalDatabase() {
  if (!(await fs.stat(socketPath)).isSocket()) {
    throw new Error('Food local database requires a Unix socket.');
  }
  return mysql.createConnection({
    socketPath, user: 'root', timezone: 'Z', multipleStatements: true,
  });
}

async function configureFoodLocal() {
  const db = await connectLocalDatabase();
  try {
    await db.query("SET time_zone = '+00:00'");
    await db.query('CREATE DATABASE IF NOT EXISTS goride_food_local CHARACTER SET utf8mb4');
    await db.changeUser({ database });
    const schema = await fs.readFile(path.join(__dirname, '../db.sql'), 'utf8');
    const [[base]] = await db.query(
      "SELECT COUNT(*) AS present FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('users','drivers')",
    );
    if (base.present === 0) await db.query(schema);
    else if (base.present !== 2) throw new Error('Incomplete local GoRide schema.');

    const sql = await fs.readFile(path.join(__dirname, '../db/migrations/add_food_delivery.sql'), 'utf8');
    await db.query(sql);
    const [[result]] = await db.query(
      "SELECT COUNT(*) AS tables_installed FROM information_schema.tables WHERE table_schema = DATABASE() AND LEFT(table_name,5) = 'food_'",
    );
    return result;
  } finally {
    await db.end();
  }
}

if (require.main === module) {
  configureFoodLocal().then(console.log).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { configureFoodLocal, database, socketPath };
