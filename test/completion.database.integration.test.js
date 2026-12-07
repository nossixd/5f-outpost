const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
require('dotenv').config();
const { Pool } = require('pg');
const { createOrderStore } = require('../src/orders');
const { createFleetStore } = require('../src/fleet');
const { createRouteStore } = require('../src/route-store');

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgreSQL: zakończenie zwalnia pojazd, zachowuje trasę i umożliwia nowe przypisanie', {
  skip: connectionString ? false : 'Ustaw TEST_DATABASE_URL na bazę outpost_test.',
}, async t => {
  const pool = new Pool({ connectionString });
  const registration = `COMPLETE-${randomUUID()}`;
  const orderIds = [];
  let vehicleId = null;
  t.after(async () => {
    if (orderIds.length) {
      await pool.query(
        'DELETE FROM "order" WHERE legacy_order_id = ANY($1::text[]) AND vehicle_id = $2',
        [orderIds, vehicleId],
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
    'Test zakończenia może zapisywać wyłącznie w outpost_test.');

  const insertedVehicle = await pool.query(`
    INSERT INTO vehicle (registration_number, brand, model, active)
    VALUES ($1, 'Test', 'Completion truck', true)
    RETURNING vehicle_id`, [registration]);
  vehicleId = insertedVehicle.rows[0].vehicle_id;

  const store = createOrderStore('postgres', { pool });
  const fleetStore = createFleetStore({ pool });
  const routeStore = createRouteStore({ pool });
  const coordinates = [
    { lat: 52.52, lng: 13.405 },
    { lat: 52.1, lng: 12.8 },
    { lat: 53.55, lng: 9.993 },
  ];
  const draft = {
    vehicleId,
    pickupAddress: 'Berlin, Germany',
    deliveryAddress: 'Hamburg, Germany',
    startLabel: 'Berlin, Germany',
    destinationLabel: 'Hamburg, Germany',
    plannedAt: '2027-01-02T10:00:00.000Z',
    route: { coordinates, distanceKm: 287.93, durationMinutes: 228 },
  };
  const original = await store.createWithRoute(draft);
  orderIds.push(original.id);

  const absentUser = await pool.query(
    'SELECT NOT EXISTS (SELECT 1 FROM "app_user" WHERE user_id = 2147483647) AS absent',
  );
  assert.equal(absentUser.rows[0].absent, true);
  await assert.rejects(store.complete(original.id, 'Rollback test', 2147483647));
  const unchanged = await pool.query(`
    SELECT status, completed_at, completed_by
    FROM "order" WHERE legacy_order_id = $1`, [original.id]);
  assert.deepEqual(unchanged.rows[0], {
    status: 'in_progress',
    completed_at: null,
    completed_by: null,
  });
  const historyAfterFailure = await pool.query(`
    SELECT new_status FROM order_status_history
    WHERE order_id = (SELECT order_id FROM "order" WHERE legacy_order_id = $1)`,
  [original.id]);
  assert.deepEqual(historyAfterFailure.rows.map(row => row.new_status), ['in_progress']);

  const completionAttempts = await Promise.allSettled([
    store.complete(original.id, 'Dyspozytor testowy'),
    store.complete(original.id, 'Drugi dyspozytor'),
  ]);
  assert.equal(completionAttempts.filter(result => result.status === 'fulfilled').length, 1);
  const completionFailure = completionAttempts.find(result => result.status === 'rejected');
  assert.equal(completionFailure.reason.statusCode, 409);

  const completed = await pool.query(`
    SELECT order_id, vehicle_id, status, completed_at, completed_by
    FROM "order" WHERE legacy_order_id = $1`, [original.id]);
  assert.equal(completed.rows[0].vehicle_id, vehicleId);
  assert.equal(completed.rows[0].status, 'completed');
  assert.ok(completed.rows[0].completed_at);
  assert.equal(completed.rows[0].completed_by, 'Dyspozytor testowy');
  const completionHistory = await pool.query(`
    SELECT old_status, new_status, changed_by, description
    FROM order_status_history
    WHERE order_id = $1 AND new_status = 'completed'`, [completed.rows[0].order_id]);
  assert.deepEqual(completionHistory.rows, [{
    old_status: 'in_progress',
    new_status: 'completed',
    changed_by: null,
    description: 'Transport zakończony przez Dyspozytor testowy',
  }]);

  const released = await store.getCreationOptions();
  const releasedVehicle = released.vehicles.find(vehicle => vehicle.id === vehicleId);
  assert.equal(releasedVehicle.availability, 'available');
  assert.deepEqual(releasedVehicle.active_order_ids, []);

  const historicalOrder = await store.getForManagement(original.id);
  assert.equal(historicalOrder.vehicle.registration, registration);
  assert.equal(historicalOrder.canMonitorRoute, false);
  assert.equal(historicalOrder.canViewRoute, true);
  const historicalRoute = await routeStore.getOrderRoute(original.id);
  assert.equal(historicalRoute.status, 'completed');
  assert.deepEqual(historicalRoute.currentRoute.coordinates, coordinates);

  const creationAttempts = await Promise.allSettled([
    store.createWithRoute(draft),
    store.createWithRoute(draft),
  ]);
  assert.equal(creationAttempts.filter(result => result.status === 'fulfilled').length, 1);
  const creationFailure = creationAttempts.find(result => result.status === 'rejected');
  assert.equal(creationFailure.reason.statusCode, 409);
  const reassigned = creationAttempts.find(result => result.status === 'fulfilled').value;
  orderIds.push(reassigned.id);

  const assignmentCounts = await pool.query(`
    SELECT count(*) FILTER (WHERE status = 'completed')::int AS completed,
           count(*) FILTER (WHERE status = 'in_progress')::int AS active
    FROM "order" WHERE vehicle_id = $1`, [vehicleId]);
  assert.deepEqual(assignmentCounts.rows[0], { completed: 1, active: 1 });
  const reassignedVehicle = (await store.getCreationOptions()).vehicles
    .find(vehicle => vehicle.id === vehicleId);
  assert.equal(reassignedVehicle.availability, 'busy');
  assert.deepEqual(reassignedVehicle.active_order_ids, [reassigned.id]);

  const activeFleetVehicle = (await fleetStore.list())
    .find(vehicle => vehicle.registration === registration);
  assert.equal(activeFleetVehicle.order.id, reassigned.id);
  assert.equal(activeFleetVehicle.order.status, 'in_progress');
});
