const express = require('express');
const mysql = require('mysql2/promise');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { createFoodRouter } = require('../routers/food');
const { createFoodLocalOps } = require('./foodLocalOps');
const { configureFoodLocal, database, socketPath } = require('./configureFoodLocal');
const { people, locations, bikePoint, fixtureRoute, seed } = require('./foodLocalFixtures');

async function createLocalFoodApp() {
  await configureFoodLocal();
  const pool = mysql.createPool({ socketPath, database, user: 'root', timezone: 'Z', connectionLimit: 10 });
  pool.on('connection', connection => connection.query("SET time_zone='+00:00'"));
  await seed(pool);
  process.env.JWT_SECRET = randomBytes(48).toString('hex');
  const app = express();
  app.use((req, res, next) => {
    if (!['localhost', '127.0.0.1'].includes(req.hostname)) return res.sendStatus(403);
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
  app.use('/local/ops', createFoodLocalOps(pool, food.orderService));
  app.use('/food', food.router);
  app.use(express.static(path.join(__dirname, 'food-local-web')));
  return { app, pool, tick: food.tick };
}

async function main() {
  const { app, pool, tick } = await createLocalFoodApp();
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
  }, 2500);
  const port = Number(process.env.FOOD_LOCAL_PORT || 4107);
  const server = app.listen(port, '127.0.0.1', () => console.log('Food local pilot: http://127.0.0.1:' + port));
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
