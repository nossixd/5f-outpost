const { test } = require('node:test');
const assert = require('node:assert/strict');
require('dotenv').config();
const { createRouteStore } = require('../src/route-store');

const connectionString = process.env.TEST_DATABASE_URL;

async function openIsolatedTestPool() {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString });
  try {
    const { rows } = await pool.query('SELECT current_database() AS database_name');
    if (!/^outpost_test(?:_|$)/.test(rows[0].database_name)) {
      throw new Error('TEST_DATABASE_URL musi wskazywać wyłącznie dedykowaną bazę outpost_test.');
    }
  } catch (error) {
    await pool.end();
    throw error;
  }
  return pool;
}

test('PostgreSQL: potwierdzona geometria trasy jest zapisana i odczytywana z outpost_test', {
  skip: connectionString ? false : 'Ustaw TEST_DATABASE_URL na osobnej bazie outpost_test.',
}, async t => {
  const pool = await openIsolatedTestPool();
  let orderId;
  t.after(async () => {
    if (orderId) await pool.query('DELETE FROM "order" WHERE order_id = $1', [orderId]);
    await pool.end();
  });
  const schema = await pool.query(`SELECT to_regclass('public.route') AS route, to_regclass('public."order"') AS orders`);
  if (!schema.rows[0].route || !schema.rows[0].orders) {
    t.skip('Najpierw przygotuj schemat ERD 005 wyłącznie w outpost_test.');
    return;
  }
  const insertedOrder = await pool.query(
    `INSERT INTO "order" (route, status) VALUES ('Test route integration', 'in_progress') RETURNING order_id`,
  );
  orderId = insertedOrder.rows[0].order_id;
  const oldCoordinates = [{ lat: 52.2297, lng: 21.0122 }, { lat: 50.0647, lng: 19.945 }];
  const oldRoute = await pool.query(
    'INSERT INTO route (order_id, route_data, active) VALUES ($1, $2::jsonb, true) RETURNING route_id',
    [orderId, JSON.stringify(oldCoordinates)],
  );
  const newCoordinates = [
    { lat: 52.2297, lng: 21.0122 },
    { lat: 51.2, lng: 20.5 },
    { lat: 50.0647, lng: 19.945 },
  ];
  const writer = createRouteStore({ pool });
  const saved = await writer.saveRoute({
    orderInternalId: orderId,
    expectedRouteId: oldRoute.rows[0].route_id,
    expectedRouteData: oldCoordinates,
    coordinates: newCoordinates,
    distanceKm: 300.12,
    durationMinutes: 240,
  });
  assert.deepEqual(saved.coordinates, newCoordinates);
  const restartedReader = createRouteStore({ pool });
  const readBack = await restartedReader.getOrderRoute(String(orderId));
  assert.deepEqual(readBack.currentRoute.coordinates, newCoordinates);
  const routes = await pool.query(
    'SELECT active, planned_distance, planned_duration FROM route WHERE order_id = $1 ORDER BY route_id',
    [orderId],
  );
  assert.deepEqual(routes.rows.map(row => row.active), [false, true]);
  assert.equal(Number(routes.rows[1].planned_distance), 300.12);
  assert.equal(routes.rows[1].planned_duration, 240);
});
