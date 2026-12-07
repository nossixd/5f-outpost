const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createOrderStore } = require('../src/orders');
const { createServer } = require('../src/server');

function managementRow(overrides = {}) {
  return {
    id: 'TR-005',
    order_id: 5,
    route: 'Berlin → Hamburg',
    pickup_address: null,
    delivery_address: null,
    created_at: new Date('2026-01-01T10:00:00Z'),
    planned_at: new Date('2026-01-02T10:00:00Z'),
    eta: new Date('2026-01-02T11:00:00Z'),
    eta_reliable: false,
    status: 'in_progress',
    decision: null,
    decision_at: null,
    completed_at: null,
    client_name: null,
    client_address: null,
    driver_name: 'Anna Kowalska',
    vehicle_registration: 'WX 0005',
    vehicle_brand: 'MAN',
    vehicle_model: 'TGX',
    vehicle_active: true,
    active_route_id: 5,
    active_route_legacy_id: 'TR-005-ROUTE',
    active_route_distance: '287.93',
    active_route_duration: 228,
    active_route_geometry_available: true,
    ...overrides,
  };
}

function listeningServer(t, options) {
  const server = createServer(options);
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise(done => server.close(done)));
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

test('adapter zleceń odczytuje powiązania ERD i nie uzupełnia brakujących danych', async () => {
  let queryText = '';
  const store = createOrderStore('postgres', {
    pool: {
      async query(sql) {
        queryText = sql;
        return { rows: [managementRow()] };
      },
    },
  });
  const [order] = await store.listForManagement();
  assert.equal(order.id, 'TR-005');
  assert.equal(order.route, 'Berlin → Hamburg');
  assert.equal(order.pickupAddress, null);
  assert.equal(order.deliveryAddress, null);
  assert.equal(order.client, null);
  assert.equal(order.driver, 'Anna Kowalska');
  assert.deepEqual(order.vehicle, { registration: 'WX 0005', brand: 'MAN', model: 'TGX' });
  assert.deepEqual(order.activeRoute, {
    id: 'TR-005-ROUTE',
    distanceKm: 287.93,
    durationMinutes: 228,
    geometryAvailable: true,
  });
  assert.equal(order.canMonitorRoute, true);
  assert.equal(order.canViewRoute, true);
  assert.match(queryText, /FROM "order" o/);
  assert.match(queryText, /LEFT JOIN client c/);
  assert.match(queryText, /LEFT JOIN driver d/);
  assert.match(queryText, /LEFT JOIN vehicle v/);
  assert.match(queryText, /LEFT JOIN LATERAL/);
  assert.match(queryText, /r\.active = true/);
});

test('szczegóły zlecenia zawierają historię statusów i odczyt nie wykonuje zapisów', async () => {
  const queries = [];
  const store = createOrderStore('postgres', {
    pool: {
      async query(sql, params) {
        queries.push(sql);
        if (sql.includes('FROM order_status_history')) {
          assert.deepEqual(params, [5]);
          return {
            rows: [{
              old_status: 'in_progress',
              new_status: 'completed',
              changed_at: new Date('2026-02-01T12:00:00Z'),
              description: 'Transport zakończony',
              changed_by: 'Jan Kowalski',
            }],
          };
        }
        return { rows: [managementRow({ status: 'completed', canMonitorRoute: false })], rowCount: 1 };
      },
    },
  });
  const order = await store.getForManagement('TR-005');
  assert.equal(order.status, 'completed');
  assert.equal(order.canMonitorRoute, false);
  assert.equal(order.canViewRoute, true);
  assert.deepEqual(order.statusHistory, [{
    oldStatus: 'in_progress',
    newStatus: 'completed',
    changedAt: '2026-02-01T12:00:00.000Z',
    description: 'Transport zakończony',
    changedBy: 'Jan Kowalski',
  }]);
  assert.equal(queries.length, 2);
  assert.ok(queries.every(query => /^\s*SELECT/i.test(query)));
});

test('GET API listy i szczegółów działa wyłącznie w trybie PostgreSQL', async t => {
  const row = managementRow();
  const store = createOrderStore('postgres', {
    pool: {
      async query(sql, params) {
        if (sql.includes('FROM order_status_history')) return { rows: [] };
        if (params && params[0] !== 'TR-005') return { rows: [], rowCount: 0 };
        return { rows: [row], rowCount: 1 };
      },
    },
  });
  const base = await listeningServer(t, { mode: 'postgres', store });
  const scriptResponse = await fetch(`${base}/orders.js`);
  assert.equal(scriptResponse.status, 200);
  assert.match(await scriptResponse.text(), /function renderOrders/);
  const listResponse = await fetch(`${base}/api/orders`);
  assert.equal(listResponse.status, 200);
  assert.equal((await listResponse.json()).orders[0].id, 'TR-005');
  const detailResponse = await fetch(`${base}/api/orders/TR-005`);
  assert.equal(detailResponse.status, 200);
  assert.equal((await detailResponse.json()).order.id, 'TR-005');
  assert.equal((await fetch(`${base}/api/orders/missing`)).status, 404);

  const demo = await listeningServer(t, { mode: 'demo' });
  const unavailable = await fetch(`${demo}/api/orders`);
  assert.equal(unavailable.status, 503);
  assert.match((await unavailable.json()).error, /DATA_SOURCE=postgres/);
  assert.equal((await fetch(`${demo}/api/orders/TR-001`)).status, 503);
});

test('widok zleceń pobiera dane dynamicznie i udostępnia formularz tworzenia', () => {
  const html = readFileSync('public/index.html', 'utf8');
  const script = readFileSync('public/orders.js', 'utf8');
  assert.match(html, /id="orders-view"/);
  assert.match(html, /Zlecenia transportowe/);
  assert.match(html, /id="order-add"/);
  assert.match(html, /id="order-details-dialog"/);
  assert.match(script, /fetch\('\/api\/orders'\)/);
  assert.match(script, /fetch\(`\/api\/orders\/\$\{encodeURIComponent\(id\)\}`\)/);
  assert.match(script, /function ordersStatusBadge/);
  assert.doesNotMatch(script, /function statusBadge/);
  assert.match(script, /fetch\('\/api\/orders\/options'\)/);
  assert.match(script, /fetch\('\/api\/routes\/new-orders\/preview'/);
  assert.match(script, /fetch\('\/api\/orders'/);
  assert.match(script, /function bindOrderCreation/);
  assert.match(script, /outpost-order-completed/);
  assert.match(script, /Pokaż trasę historyczną/);
  assert.doesNotMatch(script, /TR-00[1-5]/);
});
