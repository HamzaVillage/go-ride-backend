const express = require('express');
const http = require('node:http');
const { defineLocalCore } = require('./serveGoRideDebug');
const mysql = require('mysql2/promise');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const { createFoodRealtime } = require('../services/food/realtime');
const { createFoodRouter } = require('../routers/food');
const { createFoodLocalOps } = require('./foodLocalOps');
const { configureFoodLocal, database, socketPath } = require('./configureFoodLocal');
const { people, locations, bikePoint, fixtureRoute, seed } = require('./foodLocalFixtures');

async function localSigningKey() {
  const file = path.join(path.dirname(socketPath), 'debug-session-key');
  try {
    const newKey = randomBytes(48).toString('hex');
    await fs.writeFile(file, newKey, { flag: 'wx', mode: 0o600 });
    return newKey;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const info = await fs.lstat(file);
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('Local session key must be a private regular file.');
  const key = await fs.readFile(file, 'utf8');
  if (!/^[\da-f]{96}$/.test(key)) throw new Error('Local session key is invalid.');
  return key;
}

async function createLocalFoodApp({ core = false } = {}) {
  await configureFoodLocal();
  const pool = mysql.createPool({ socketPath, database, user: 'root', timezone: 'Z', connectionLimit: 10, multipleStatements: true });
  pool.on('connection', connection => connection.query("SET time_zone='+00:00'"));
  await seed(pool);
  process.env.JWT_SECRET = core ? await localSigningKey() : randomBytes(48).toString('hex');
  const app = express();
  const server = http.createServer(app);
  app.use((req, res, next) => {
    if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
      !['localhost', '127.0.0.1', '10.0.2.2'].includes(req.hostname)) return res.sendStatus(403);
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '32kb' }));
  const food = createFoodRouter(pool, { routeFor: fixtureRoute });
  app.get('/local/fixtures', (req, res) => {
    const tokens = Object.fromEntries(Object.entries(people).map(([role, userId]) =>
      [role, jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '12h' })]));
    res.json({ tokens, locations, bikePoint });
  });
  app.get('/health/local', async (req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ success: true, mode: 'local', database, core });
    } catch {
      res.status(503).json({ success: false, mode: 'local' });
    }
  });
  app.get('/local/fixture-locations', (req, res) => res.json({ locations, bikePoint }));
  if (core) app.use('/admin/food-local', createFoodLocalOps(pool, food.orderService, { staff: true }));
  app.use('/local/ops', createFoodLocalOps(pool, food.orderService));
  app.use('/food', food.router);
  app.get('/', (req, res) => res.redirect('/food-pilot/'));
  app.use('/food-pilot', express.static(path.join(__dirname, 'food-local-web')));
  try {
    const io = core ? await defineLocalCore(app, server, pool, { socketPath, database }) : new Server(server);
    const realtime = createFoodRealtime(io, pool, people.ops);
    return { app, server, pool, tick: async () => { await food.tick(); await realtime.publish(); } };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

async function main() {
  const { server, pool, tick } = await createLocalFoodApp({ core: true });
  let running = false;
  const worker = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await tick();
    } catch (error) {
      console.error('Local Food worker:', error.code || error.message);
    } finally {
      running = false;
    }
  }, 1000);
  const port = Number(process.env.FOOD_LOCAL_PORT || 4107);
  server.listen(port, '127.0.0.1', () => console.log('Food local pilot: http://127.0.0.1:' + port));
  server.on('error', error => {
    clearInterval(worker);
    pool.end().catch(console.error);
    console.error(error.message);
    process.exitCode = 1;
  });
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { createLocalFoodApp };
