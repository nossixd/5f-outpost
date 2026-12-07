const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { createOrderStore } = require('../src/orders');
const { createRouteStore } = require('../src/route-store');

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgreSQL: wolny pojazd może dostać nowe zlecenie i zapisaną geometrię w outpost_test', {
  skip: connectionString ? false : 'Ustaw TEST_DATABASE_URL na bazę outpost_test.',
}, async t => {
  const pool = new Pool({ connectionString });
  let vehicleId = null;
  let createdOrderId = null;
  const registration = `TEST-${randomUUID()}`;
  t.after(async () => {
    if (createdOrderId && vehicleId) {
      await pool.query(
        'DELETE FROM "order" WHERE legacy_order_id = $1 AND vehicle_id = $2',
        [createdOrderId, vehicleId],
      );
    }
    if (vehicleId) {
      await pool.query(
        'DELETE FROM vehicle WHERE vehicle_id = $1 AND registration_number = $2',
        [vehicleId, registration],
      );
    }
    await pool.end();
  });

  const database = await pool.query('SELECT current_database() AS database_name');
  assert.equal(database.rows[0].database_name, 'outpost_test',
    'Test tworzący dane może działać wyłącznie w outpost_test.');
  const sequence = await pool.query(`
    SELECT COALESCE(MAX(SUBSTRING(legacy_order_id FROM '^TR-([0-9]+)$')::numeric), 0)::text AS current_number
    FROM "order"
    WHERE legacy_order_id ~ '^TR-[0-9]+$'`);
  const expectedOrderId = `TR-${String(Number(sequence.rows[0].current_number) + 1).padStart(3, '0')}`;

  const insertedVehicle = await pool.query(`
    INSERT INTO vehicle (registration_number, brand, model, active)
    VALUES ($1, 'Test', 'Temporary vehicle', true)
    RETURNING vehicle_id`, [registration]);
  vehicleId = insertedVehicle.rows[0].vehicle_id;

  const store = createOrderStore('postgres', { pool });
  const options = await store.getCreationOptions();
  const availableVehicle = options.vehicles.find(vehicle => vehicle.id === vehicleId);
  assert.ok(availableVehicle);
  assert.equal(availableVehicle.availability, 'available');
  assert.deepEqual(availableVehicle.active_order_ids, []);

  const coordinates = [
    { lat: 52.52, lng: 13.405 },
    { lat: 52.1, lng: 12.8 },
    { lat: 53.55, lng: 9.993 },
  ];
  const created = await store.createWithRoute({
    vehicleId,
    pickupAddress: 'Berlin, Germany',
    deliveryAddress: 'Hamburg, Germany',
    startLabel: 'Berlin, Germany',
    destinationLabel: 'Hamburg, Germany',
    plannedAt: '2027-01-02T10:00:00.000Z',
    route: { coordinates, distanceKm: 287.93, durationMinutes: 228 },
  });
  createdOrderId = created.id;
  assert.equal(created.id, expectedOrderId);
  assert.equal(created.activeRoute.geometryAvailable, true);

  const reloadedOrder = await store.getForManagement(created.id);
  assert.equal(reloadedOrder.id, created.id);
  assert.equal(reloadedOrder.activeRoute.geometryAvailable, true);
  const routeStore = createRouteStore({ pool });
  const reloadedRoute = await routeStore.getOrderRoute(created.id);
  assert.deepEqual(reloadedRoute.currentRoute.coordinates, coordinates);
});
