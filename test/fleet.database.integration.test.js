const { test } = require('node:test');
const assert = require('node:assert/strict');
require('dotenv').config();
const { Pool } = require('pg');
const { createFleetStore } = require('../src/fleet');

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgreSQL: aktywna pozycja symulowana pochodzi z trasy, nie ze starszego GPS', {
  skip: connectionString ? false : 'Ustaw TEST_DATABASE_URL na bazę outpost_test.',
}, async t => {
  const pool = new Pool({ connectionString });
  t.after(() => pool.end());
  const database = await pool.query('SELECT current_database() AS database_name');
  assert.equal(database.rows[0].database_name, 'outpost_test',
    'Test relacji floty działa wyłącznie w outpost_test.');

  const store = createFleetStore({ pool });
  const vehicles = await store.list();
  for (const vehicle of vehicles) {
    assert.ok(Number.isSafeInteger(vehicle.vehicleId));
    if (!vehicle.order) {
      assert.equal(vehicle.route, null);
      continue;
    }
    assert.equal(vehicle.order.status, 'in_progress');
    assert.equal(vehicle.order.activeOrderCount, 1);
    if (vehicle.route) {
      assert.equal(vehicle.route.orderId, vehicle.order.internalId);
      if (vehicle.route.coordinates) assert.ok(vehicle.route.coordinates.length >= 2);
    }
  }

  const tr007 = await pool.query(`
    SELECT v.vehicle_id, o.order_id,
           r.order_id AS route_order_id,
           g.recorded_at < o.created_at AS gps_predates_order,
           g.latitude AS gps_latitude, g.longitude AS gps_longitude
    FROM "order" o
    JOIN vehicle v ON v.vehicle_id = o.vehicle_id
    LEFT JOIN LATERAL (
      SELECT r.order_id
      FROM route r
      WHERE r.order_id = o.order_id AND r.active = true
      ORDER BY r.created_at DESC, r.route_id DESC
      LIMIT 1
    ) r ON true
    LEFT JOIN LATERAL (
      SELECT g.recorded_at, g.latitude, g.longitude
      FROM gps_location g
      WHERE g.vehicle_id = v.vehicle_id
      ORDER BY g.recorded_at DESC, g.location_id DESC
      LIMIT 1
    ) g ON true
    WHERE o.legacy_order_id = 'TR-007' AND o.status = 'in_progress'`);

  if (tr007.rowCount) {
    const record = tr007.rows[0];
    const vehicle = vehicles.find(item => item.vehicleId === record.vehicle_id);
    assert.ok(vehicle, 'Pojazd TR-007 powinien być pobrany przez vehicle_id.');
    assert.equal(vehicle.order.internalId, record.order_id);
    if (record.route_order_id !== null) {
      assert.equal(vehicle.route.orderId, record.route_order_id);
    }
    if (vehicle.route?.coordinates) {
      assert.deepEqual(vehicle.location, {
        latitude: vehicle.route.coordinates[0].lat,
        longitude: vehicle.route.coordinates[0].lng,
        source: 'simulated-route-start',
      });
    }
    if (record.gps_predates_order && vehicle.route?.coordinates) {
      assert.notDeepEqual(
        [vehicle.location.latitude, vehicle.location.longitude],
        [Number(record.gps_latitude), Number(record.gps_longitude)],
        'Stary pomiar GPS nie może sterować pozycją symulowaną.',
      );
    }
  }
});
