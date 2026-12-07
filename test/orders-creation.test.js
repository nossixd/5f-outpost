const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createOrderStore, validateNewOrderDraft } = require('../src/orders');
const { createServer } = require('../src/server');

const draft = {
  vehicleId: 7,
  driverId: null,
  clientId: null,
  pickupAddress: 'Berlin, Germany',
  deliveryAddress: 'Hamburg, Germany',
  startLabel: 'Berlin, Germany',
  destinationLabel: 'Hamburg, Germany',
  plannedAt: '2027-01-02T10:00:00.000Z',
  notes: 'Fragile cargo',
};
const route = {
  coordinates: [
    { lat: 52.52, lng: 13.405 },
    { lat: 52.1, lng: 12.8 },
    { lat: 53.55, lng: 9.993 },
  ],
  distanceKm: 287.93,
  durationMinutes: 228,
};

function createTransactionPool({ failRouteInsert = false, vehicleBusy = false } = {}) {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (/SELECT vehicle_id, company_id/.test(sql)) {
        return { rows: [{
          vehicle_id: 7,
          company_id: 3,
          registration_number: 'B-OUTPOST',
          brand: 'MAN',
          model: 'TGX',
        }] };
      }
      if (/SELECT 1 FROM "order"/.test(sql)) {
        return vehicleBusy && /WHERE vehicle_id/.test(sql)
          ? { rows: [{ '?column?': 1 }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (/pg_advisory_xact_lock/.test(sql)) return { rows: [] };
      if (/COALESCE\(MAX\(SUBSTRING\(legacy_order_id/.test(sql)) {
        return { rows: [{ next_number: '6' }] };
      }
      if (/INSERT INTO "order"/.test(sql)) {
        return { rows: [{ order_id: 42, created_at: new Date('2027-01-01T10:00:00Z') }] };
      }
      if (/INSERT INTO order_status_history/.test(sql)) return { rows: [] };
      if (/INSERT INTO route/.test(sql)) {
        if (failRouteInsert) throw new Error('simulated route insert failure');
        return { rows: [{ route_id: 81, created_at: new Date('2027-01-01T10:00:00Z') }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    release() {},
  };
  return {
    queries,
    pool: { connect: async () => client },
  };
}

function createConcurrentVehiclePool() {
  let busy = false;
  let latestNumber = 5;
  let internalId = 50;
  let lockTail = Promise.resolve();
  return {
    async connect() {
      let releaseVehicleLock;
      return {
        async query(sql, params = []) {
          if (sql === 'BEGIN') return { rows: [] };
          if (sql === 'COMMIT' || sql === 'ROLLBACK') {
            if (releaseVehicleLock) {
              releaseVehicleLock();
              releaseVehicleLock = null;
            }
            return { rows: [] };
          }
          if (/SELECT vehicle_id, company_id/.test(sql)) {
            const previous = lockTail;
            let unlock;
            lockTail = new Promise(resolve => { unlock = resolve; });
            await previous;
            releaseVehicleLock = unlock;
            return { rows: [{
              vehicle_id: params[0],
              company_id: 3,
              registration_number: 'B-LOCK',
              brand: 'MAN',
              model: 'TGX',
            }] };
          }
          if (/SELECT 1 FROM "order"/.test(sql)) {
            return busy ? { rows: [{ '?column?': 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
          }
          if (/pg_advisory_xact_lock/.test(sql)) return { rows: [] };
          if (/COALESCE\(MAX\(SUBSTRING\(legacy_order_id/.test(sql)) {
            return { rows: [{ next_number: String(latestNumber + 1) }] };
          }
          if (/INSERT INTO "order"/.test(sql)) {
            busy = true;
            latestNumber++;
            return { rows: [{ order_id: ++internalId, created_at: new Date() }] };
          }
          if (/INSERT INTO order_status_history/.test(sql)) return { rows: [] };
          if (/INSERT INTO route/.test(sql)) return { rows: [{ route_id: ++internalId, created_at: new Date() }] };
          throw new Error(`Unexpected SQL: ${sql}`);
        },
        release() {
          if (releaseVehicleLock) releaseVehicleLock();
        },
      };
    },
  };
}

function listen(t, options) {
  const server = createServer(options);
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise(done => server.close(done)));
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

test('walidacja szkicu nowego zlecenia wymaga rzeczywistych danych i terminu ze strefą', () => {
  assert.deepEqual(validateNewOrderDraft(draft), draft);
  assert.throws(() => validateNewOrderDraft({ ...draft, vehicleId: 0 }), { statusCode: 400 });
  assert.throws(() => validateNewOrderDraft({ ...draft, pickupAddress: ' ' }), { statusCode: 400 });
  assert.throws(() => validateNewOrderDraft({ ...draft, plannedAt: 'not-a-date' }), { statusCode: 400 });
  assert.throws(() => validateNewOrderDraft({ ...draft, pickupAddress: 'Potsdam, Germany' }), { statusCode: 409 });
});

test('opcje formularza zwracają każdy pojazd z dostępnością i aktywnymi zleceniami', async () => {
  let vehicleQuery = '';
  const store = createOrderStore('postgres', {
    pool: {
      async query(sql) {
        if (/FROM vehicle v/.test(sql)) {
          vehicleQuery = sql;
          return {
            rows: [
              { id: 1, registration: 'WX 1', active: true, availability: 'busy', active_order_count: 1, active_order_ids: ['TR-001'] },
              { id: 2, registration: 'WX 2', active: true, availability: 'available', active_order_count: 0, active_order_ids: null },
              { id: 3, registration: 'WX 3', active: false, availability: 'inactive', active_order_count: 0, active_order_ids: null },
            ],
          };
        }
        if (/FROM driver d/.test(sql)) return { rows: [] };
        if (/FROM client/.test(sql)) return { rows: [] };
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    },
  });
  const options = await store.getCreationOptions();
  assert.equal(options.vehicles.length, 3);
  assert.deepEqual(options.vehicles.map(vehicle => vehicle.availability), ['busy', 'available', 'inactive']);
  assert.deepEqual(options.vehicles[0].active_order_ids, ['TR-001']);
  assert.match(vehicleQuery, /LEFT JOIN LATERAL/);
  assert.match(vehicleQuery, /o\.status = 'in_progress'/);
  assert.doesNotMatch(vehicleQuery, /WHERE v\.active = true/);
});

test('tworzenie zapisuje zlecenie, historię i geometrię w jednej transakcji z kolejnym numerem TR-006', async () => {
  const { pool, queries } = createTransactionPool();
  const store = createOrderStore('postgres', { pool });
  const created = await store.createWithRoute({ ...draft, route });
  const sql = queries.map(query => query.sql);
  assert.equal(created.id, 'TR-006');
  assert.equal(created.status, 'in_progress');
  assert.equal(created.activeRoute.geometryAvailable, true);
  assert.equal(sql[0], 'BEGIN');
  assert.ok(sql.some(statement => /pg_advisory_xact_lock/.test(statement)));
  assert.ok(sql.findIndex(statement => /pg_advisory_xact_lock/.test(statement))
    < sql.findIndex(statement => /COALESCE\(MAX\(SUBSTRING/.test(statement)));
  assert.ok(sql.some(statement => /INSERT INTO "order"/.test(statement)));
  assert.ok(sql.some(statement => /INSERT INTO order_status_history/.test(statement)));
  assert.ok(sql.includes('COMMIT'));
  const historyInsert = queries.find(query => /INSERT INTO order_status_history/.test(query.sql));
  assert.match(historyInsert.params[1], /Uwagi: Fragile cargo/);
  const routeInsert = queries.find(query => /INSERT INTO route/.test(query.sql));
  assert.equal(routeInsert.params[1], route.distanceKm);
  assert.equal(routeInsert.params[2], route.durationMinutes);
  assert.deepEqual(JSON.parse(routeInsert.params[3]), route.coordinates);
  assert.deepEqual(route.coordinates[0], { lat: 52.52, lng: 13.405 });
});

test('blokada transakcyjna szereguje równoczesne nadawanie numerów zleceń', async () => {
  let latestNumber = 5;
  let nextInternalId = 100;
  let lockTail = Promise.resolve();
  const pool = {
    async connect() {
      let releaseLock;
      return {
        async query(sql, params = []) {
          if (sql === 'BEGIN') return { rows: [] };
          if (sql === 'COMMIT' || sql === 'ROLLBACK') {
            if (releaseLock) {
              releaseLock();
              releaseLock = null;
            }
            return { rows: [] };
          }
          if (/SELECT vehicle_id, company_id/.test(sql)) {
            return { rows: [{
              vehicle_id: params[0],
              company_id: 3,
              registration_number: `B-${params[0]}`,
              brand: 'MAN',
              model: 'TGX',
            }] };
          }
          if (/SELECT 1 FROM "order"/.test(sql)) return { rows: [], rowCount: 0 };
          if (/pg_advisory_xact_lock/.test(sql)) {
            const previous = lockTail;
            let unlock;
            lockTail = new Promise(resolve => { unlock = resolve; });
            await previous;
            releaseLock = unlock;
            return { rows: [] };
          }
          if (/COALESCE\(MAX\(SUBSTRING\(legacy_order_id/.test(sql)) {
            return { rows: [{ next_number: String(latestNumber + 1) }] };
          }
          if (/INSERT INTO "order"/.test(sql)) {
            latestNumber = Number(params[8].slice(3));
            return { rows: [{ order_id: ++nextInternalId, created_at: new Date() }] };
          }
          if (/INSERT INTO order_status_history/.test(sql)) return { rows: [] };
          if (/INSERT INTO route/.test(sql)) return { rows: [{ route_id: ++nextInternalId, created_at: new Date() }] };
          throw new Error(`Unexpected SQL: ${sql}`);
        },
        release() {
          if (releaseLock) releaseLock();
        },
      };
    },
  };
  const store = createOrderStore('postgres', { pool });
  const [first, second] = await Promise.all([
    store.createWithRoute({ ...draft, vehicleId: 7, route }),
    store.createWithRoute({ ...draft, vehicleId: 8, route }),
  ]);
  assert.deepEqual([first.id, second.id].sort(), ['TR-006', 'TR-007']);
});

test('niepowodzenie zapisu geometrii wycofuje całą transakcję', async () => {
  const { pool, queries } = createTransactionPool({ failRouteInsert: true });
  const store = createOrderStore('postgres', { pool });
  await assert.rejects(store.createWithRoute({ ...draft, route }), /simulated route insert failure/);
  assert.ok(queries.some(query => query.sql === 'ROLLBACK'));
  assert.ok(!queries.some(query => query.sql === 'COMMIT'));
});

test('pojazd przypisany już do aktywnego transportu jest odrzucany bez zapisu', async () => {
  const { pool, queries } = createTransactionPool({ vehicleBusy: true });
  const store = createOrderStore('postgres', { pool });
  await assert.rejects(store.createWithRoute({ ...draft, route }), { statusCode: 409 });
  assert.ok(queries.some(query => query.sql === 'ROLLBACK'));
  assert.ok(!queries.some(query => /INSERT INTO/.test(query.sql)));
  assert.ok(!queries.some(query => query.sql === 'COMMIT'));
});

test('równoczesne próby przypisania tego samego pojazdu kończą się jednym sukcesem', async () => {
  const store = createOrderStore('postgres', { pool: createConcurrentVehiclePool() });
  const outcomes = await Promise.allSettled([
    store.createWithRoute({ ...draft, route }),
    store.createWithRoute({ ...draft, route }),
  ]);
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
  const rejected = outcomes.find(outcome => outcome.status === 'rejected');
  assert.equal(rejected.reason.statusCode, 409);
});

test('API udostępnia opcje, geokodowanie, podgląd i tworzenie bez tymczasowego zlecenia', async t => {
  const calls = [];
  const routeCoordinator = {
    async geocode(query) {
      calls.push(['geocode', query]);
      return [{ label: 'Berlin, Germany', location: { lat: 52.52, lng: 13.405 } }];
    },
    async previewNewOrder(command) {
      calls.push(['preview', command]);
      return { token: 'preview-1', coordinates: route.coordinates, distanceKm: route.distanceKm, durationMinutes: route.durationMinutes };
    },
    consumeNewOrderPreview(command) {
      calls.push(['consume', command.previewToken]);
      return route;
    },
  };
  const store = {
    async getCreationOptions() {
      calls.push(['options']);
      return {
        vehicles: [{
          id: 7,
          registration: 'B-OUTPOST',
          active: true,
          availability: 'available',
          active_order_count: 0,
          active_order_ids: [],
        }],
        drivers: [],
        clients: [],
      };
    },
    async createWithRoute(command) {
      calls.push(['create', command]);
      return { id: 'TR-006', status: 'in_progress' };
    },
  };
  const base = await listen(t, {
    mode: 'postgres',
    store,
    routeCoordinator,
    authorizeRouteUpdate: () => true,
    authorizeOrderCreation: () => true,
  });
  const optionsResponse = await fetch(`${base}/api/orders/options`);
  assert.equal(optionsResponse.status, 200);
  const creationOptions = await optionsResponse.json();
  assert.equal(creationOptions.vehicles[0].id, 7);
  assert.equal(creationOptions.vehicles[0].availability, 'available');
  const geocodeResponse = await fetch(`${base}/api/routes/geocode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'Berlin, Germany' }),
  });
  assert.equal(geocodeResponse.status, 200);
  const previewResponse = await fetch(`${base}/api/routes/new-orders/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      vehicleId: 7,
      start: { lat: 52.52, lng: 13.405 },
      destination: { lat: 53.55, lng: 9.993 },
      startLabel: 'Berlin, Germany',
      destinationLabel: 'Hamburg, Germany',
      confirmedLocations: true,
      preference: 'recommended',
    }),
  });
  assert.equal(previewResponse.status, 200);
  const crossOriginResponse = await fetch(`${base}/api/orders`, {
    method: 'POST',
    headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...draft, previewToken: 'invalid' }),
  });
  assert.equal(crossOriginResponse.status, 403);
  const createResponse = await fetch(`${base}/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...draft,
      previewToken: 'preview-1',
      start: { lat: 52.52, lng: 13.405 },
      destination: { lat: 53.55, lng: 9.993 },
      confirmedLocations: true,
    }),
  });
  assert.equal(createResponse.status, 201);
  assert.equal((await createResponse.json()).order.id, 'TR-006');
  assert.deepEqual(calls.map(call => call[0]), ['options', 'geocode', 'preview', 'consume', 'create']);
  assert.equal(calls.find(call => call[0] === 'create')[1].route, route);
});
