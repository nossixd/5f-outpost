const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createOpenRouteService, createRouteCoordinator } = require('../src/routing');
const { createRouteStore } = require('../src/route-store');
const { createServer } = require('../src/server');

const routeResponse = {
  features: [{
    geometry: {
      type: 'LineString',
      coordinates: [[21.0122, 52.2297], [20.5, 51.2], [19.945, 50.0647]],
    },
    properties: { summary: { distance: 300_000, duration: 14_400 } },
  }],
};

test('ORS: driving-hgv wysyła [longitude, latitude] i mapuje GeoJSON do Leaflet', async () => {
  let request;
  const service = createOpenRouteService({
    apiKey: 'test-secret',
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return { ok: true, status: 200, json: async () => routeResponse };
    },
  });
  const route = await service.directions({
    start: { lat: 52.2297, lng: 21.0122 },
    destination: { lat: 50.0647, lng: 19.945 },
    preference: 'shortest',
    restrictions: { height: 4, weight: 18 },
  });
  assert.match(request.url, /api\.heigit\.org\/openrouteservice\/v2\/directions\/driving-hgv\/geojson$/);
  assert.equal(request.options.headers.Authorization, 'test-secret');
  const body = JSON.parse(request.options.body);
  assert.deepEqual(body.coordinates, [[21.0122, 52.2297], [19.945, 50.0647]]);
  assert.equal(body.preference, 'shortest');
  assert.equal(body.options.vehicle_type, 'hgv');
  assert.deepEqual(body.options.profile_params.restrictions, { height: 4, weight: 18 });
  assert.deepEqual(route.coordinates[0], { lat: 52.2297, lng: 21.0122 });
  assert.deepEqual(route.coordinates[2], { lat: 50.0647, lng: 19.945 });
  assert.equal(route.distanceKm, 300);
  assert.equal(route.durationMinutes, 240);
  assert.equal(route.attribution, 'OpenRouteService / HeiGIT');
});

test('ORS: geokodowanie obsługuje lokalizacje europejskie i opcjonalny filtr kraju', async () => {
  const requestUrls = [];
  const service = createOpenRouteService({
    apiKey: 'test-secret',
    fetchImpl: async url => {
      requestUrls.push(new URL(String(url)));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          features: [{
            geometry: { coordinates: [13.405, 52.52] },
            properties: {
              label: 'Berlin, Germany',
              locality: 'Berlin',
              region: 'Berlin',
              country: 'Germany',
            },
          }],
        }),
      };
    },
  });
  const globalCandidates = await service.geocode('Berlin, Germany');
  const countryCandidates = await service.geocode('Berlin', { countryCode: 'deu' });
  assert.equal(requestUrls[0].origin, 'https://api.heigit.org');
  assert.equal(requestUrls[0].pathname, '/pelias/v1/search');
  assert.equal(requestUrls[0].searchParams.get('text'), 'Berlin, Germany');
  assert.equal(requestUrls[0].searchParams.has('boundary.country'), false);
  assert.equal(requestUrls[0].searchParams.get('focus.point.lat'), '52.1');
  assert.equal(requestUrls[0].searchParams.get('focus.point.lon'), '19.1');
  assert.equal(requestUrls[1].searchParams.get('boundary.country'), 'DEU');
  assert.equal(requestUrls[1].searchParams.has('focus.point.lat'), false);
  assert.deepEqual(globalCandidates, [{
    label: 'Berlin, Germany',
    city: 'Berlin',
    region: 'Berlin',
    country: 'Germany',
    location: { lat: 52.52, lng: 13.405 },
  }]);
  assert.deepEqual(countryCandidates, globalCandidates);
});

test('ORS: mapuje błędy HTTP i loguje bezpieczne diagnostyki bez klucza ani query', async () => {
  const logs = [];
  const statuses = [
    { status: 400, exposed: 422 },
    { status: 401, exposed: 503 },
    { status: 403, exposed: 503 },
    { status: 429, exposed: 429 },
    { status: 500, exposed: 502 },
    { status: 503, exposed: 502 },
  ];
  const service = createOpenRouteService({
    apiKey: 'test-secret',
    logger: { warn: (...args) => logs.push(args.join(' ')) },
    fetchImpl: async url => {
      const currentStatus = statuses.shift().status;
      return {
        ok: false,
        status: currentStatus,
        url: String(url),
        headers: { get: name => name === 'x-request-id' ? 'req-123' : null },
        json: async () => ({
          error: {
            code: 2010,
            message: 'Rejected key=test-secret while searching Berlin, Germany',
          },
        }),
      };
    },
  });
  for (const { status, exposed } of [
    { status: 400, exposed: 422 },
    { status: 401, exposed: 503 },
    { status: 403, exposed: 503 },
    { status: 429, exposed: 429 },
    { status: 500, exposed: 502 },
    { status: 503, exposed: 502 },
  ]) {
    await assert.rejects(service.geocode('Berlin, Germany'), error => {
      assert.equal(error.statusCode, exposed, `Upstream HTTP ${status}`);
      return true;
    });
  }
  assert.equal(logs.length, 6);
  for (const [index, status] of [400, 401, 403, 429, 500, 503].entries()) {
    const diagnostic = JSON.parse(logs[index].slice(logs[index].indexOf('{')));
    assert.equal(diagnostic.status, status);
    assert.equal(diagnostic.code, '2010');
    assert.equal(diagnostic.requestId, 'req-123');
    assert.doesNotMatch(logs[index], /test-secret|Berlin, Germany|Authorization/);
  }
});

test('ORS: 410 Gone zachowuje bezpieczny tytuł strony wycofanego endpointu w diagnostyce', async () => {
  const logs = [];
  const service = createOpenRouteService({
    apiKey: 'test-secret',
    logger: { warn: (...args) => logs.push(args.join(' ')) },
    fetchImpl: async url => ({
      ok: false,
      status: 410,
      url: `${String(url)}&api_key=test-secret`,
      headers: { get: name => name === 'content-type' ? 'text/html' : null },
      text: async () => '<html><head><title>Deprecated HeiGIT API URL</title></head><body>Use the new endpoint for Berlin</body></html>',
    }),
  });
  await assert.rejects(service.geocode('Berlin'), { statusCode: 422 });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Deprecated HeiGIT API URL/);
  assert.doesNotMatch(logs[0], /test-secret|Berlin|api_key/);
});

test('ORS: brak klucza, błąd sieci i błędna geometria nie zwracają trasy zastępczej', async () => {
  const noKey = createOpenRouteService({ apiKey: '', fetchImpl: async () => assert.fail('Nie oczekiwano żądania') });
  await assert.rejects(noKey.directions({
    start: { lat: 52, lng: 21 }, destination: { lat: 50, lng: 20 },
  }), { statusCode: 503 });

  const rateLimited = createOpenRouteService({
    apiKey: 'test-secret',
    logger: { warn() {} },
    fetchImpl: async () => ({ ok: false, status: 429 }),
  });
  await assert.rejects(rateLimited.directions({
    start: { lat: 52, lng: 21 }, destination: { lat: 50, lng: 20 },
  }), { statusCode: 429 });

  const invalidGeometry = createOpenRouteService({
    apiKey: 'test-secret',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ features: [{ geometry: { coordinates: [[181, 52], [20, 50]] }, properties: { summary: { distance: 1, duration: 1 } } }] }),
    }),
  });
  await assert.rejects(invalidGeometry.directions({
    start: { lat: 52, lng: 21 }, destination: { lat: 50, lng: 20 },
  }), { statusCode: 502 });
  await assert.rejects(invalidGeometry.directions({
    start: { lat: 91, lng: 21 }, destination: { lat: 50, lng: 20 },
  }), { statusCode: 400 });
  const timedOut = createOpenRouteService({
    apiKey: 'test-secret',
    timeoutMs: 1,
    fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }),
  });
  await assert.rejects(timedOut.directions({
    start: { lat: 52, lng: 21 }, destination: { lat: 50, lng: 20 },
  }), { statusCode: 504 });
});

test('routing: zapis jest oddzielony od preview i poprzednia trasa pozostaje przy błędzie ORS', async () => {
  let saves = 0;
  let directionsCalls = 0;
  const routeStore = {
    async getOrderRoute() {
      return {
        internalId: 7, id: 'TR-7', status: 'in_progress',
        currentRoute: { id: 12, coordinates: [{ lat: 52, lng: 21 }, { lat: 50, lng: 20 }] },
      };
    },
    async saveRoute() { saves++; return { id: 13 }; },
  };
  const coordinator = createRouteCoordinator({
    routeStore,
    routingService: {
      async geocode() { return []; },
      async directions() {
        directionsCalls++;
        if (directionsCalls > 1) throw Object.assign(new Error('routing unavailable'), { statusCode: 502 });
        return { coordinates: routeResponse.features[0].geometry.coordinates.map(([lng, lat]) => ({ lat, lng })), distanceKm: 300, durationMinutes: 240, durationSeconds: 14_400 };
      },
    },
  });
  await assert.rejects(coordinator.preview('TR-7', {
    start: { lat: 52, lng: 21 }, destination: { lat: 50, lng: 20 },
  }), { statusCode: 400 });
  const preview = await coordinator.preview('TR-7', {
    start: { lat: 52, lng: 21 }, destination: { lat: 50, lng: 20 }, confirmedLocations: true,
  });
  assert.equal(saves, 0);
  assert.equal(preview.coordinates.length, 3);
  await assert.rejects(coordinator.preview('TR-7', {
    start: { lat: 52, lng: 21 }, destination: { lat: 50, lng: 20 }, confirmedLocations: true,
  }), { statusCode: 502 });
  assert.equal(saves, 0);
  const saved = await coordinator.confirm(preview.token);
  assert.equal(saved.id, 13);
  assert.equal(saves, 1);
});

test('routing: podgląd nowego zlecenia nie zapisuje danych i wiąże token z lokalizacjami oraz pojazdem', async () => {
  let directions = 0;
  const routeStore = {
    async getAvailableVehicle(vehicleId) {
      assert.equal(vehicleId, 7);
      return { vehicle_id: 7 };
    },
  };
  const routingService = {
    async directions(input) {
      directions++;
      assert.equal(input.start.lng, 13.405);
      assert.equal(input.destination.lng, 9.993);
      return {
        coordinates: [
          { lat: 52.52, lng: 13.405 },
          { lat: 53.55, lng: 9.993 },
        ],
        distanceKm: 287.93,
        durationMinutes: 228,
        durationSeconds: 13_680,
      };
    },
  };
  const coordinator = createRouteCoordinator({ routeStore, routingService });
  const command = {
    vehicleId: 7,
    start: { lat: 52.52, lng: 13.405 },
    destination: { lat: 53.55, lng: 9.993 },
    startLabel: 'Berlin, Germany',
    destinationLabel: 'Hamburg, Germany',
    confirmedLocations: true,
    preference: 'recommended',
  };
  const preview = await coordinator.previewNewOrder(command);
  assert.equal(preview.coordinates.length, 2);
  assert.equal(preview.distanceKm, 287.93);
  assert.throws(() => coordinator.consumeNewOrderPreview({
    ...command,
    previewToken: preview.token,
    destination: { lat: 53.56, lng: 9.993 },
  }), { statusCode: 409 });
  const confirmed = coordinator.consumeNewOrderPreview({ ...command, previewToken: preview.token });
  assert.equal(confirmed.coordinates.length, 2);
  assert.equal(confirmed.durationMinutes, 228);
  assert.equal(directions, 1);
  assert.throws(
    () => coordinator.consumeNewOrderPreview({ ...command, previewToken: preview.token }),
    { statusCode: 404 },
  );
});

test('route store: zapis transakcyjny zachowuje poprzednią trasę po niepowodzeniu INSERT', async () => {
  let active = true;
  let rolledBack = false;
  const client = {
    async query(sql) {
      if (sql === 'BEGIN') return {};
      if (sql === 'COMMIT') return {};
      if (sql === 'ROLLBACK') { rolledBack = true; active = true; return {}; }
      if (/SELECT order_id, status/.test(sql)) return { rows: [{ order_id: 7, status: 'in_progress' }] };
      if (/SELECT route_id, route_data/.test(sql)) return { rows: [{ route_id: 12, route_data: [{ lat: 52, lng: 21 }, { lat: 50, lng: 20 }] }] };
      if (/UPDATE route SET active = false/.test(sql)) { active = false; return {}; }
      if (/INSERT INTO route/.test(sql)) throw new Error('simulated insert failure');
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    release() {},
  };
  const store = createRouteStore({ pool: { connect: async () => client } });
  await assert.rejects(store.saveRoute({
    orderInternalId: 7,
    expectedRouteId: 12,
    expectedRouteData: [{ lat: 52, lng: 21 }, { lat: 50, lng: 20 }],
    coordinates: [{ lat: 52, lng: 21 }, { lat: 51, lng: 20 }, { lat: 50, lng: 20 }],
    distanceKm: 300,
    durationMinutes: 240,
  }), /simulated insert failure/);
  assert.equal(rolledBack, true);
  assert.equal(active, true);
});

test('route store: konflikt odświeżonej trasy nie nadpisuje aktywnego rekordu', async () => {
  let changed = false;
  const client = {
    async query(sql) {
      if (sql === 'BEGIN' || sql === 'ROLLBACK') return {};
      if (/SELECT order_id, status/.test(sql)) return { rows: [{ order_id: 7, status: 'in_progress' }] };
      if (/SELECT route_id, route_data/.test(sql)) return { rows: [{ route_id: 99, route_data: [{ lat: 52, lng: 21 }, { lat: 50, lng: 20 }] }] };
      if (/UPDATE route|INSERT INTO route/.test(sql)) changed = true;
      throw new Error(`Unexpected SQL: ${sql}`);
    },
    release() {},
  };
  const store = createRouteStore({ pool: { connect: async () => client } });
  await assert.rejects(store.saveRoute({
    orderInternalId: 7,
    expectedRouteId: 12,
    expectedRouteData: [{ lat: 52, lng: 21 }, { lat: 50, lng: 20 }],
    coordinates: [{ lat: 52, lng: 21 }, { lat: 50, lng: 20 }],
    distanceKm: 300,
    durationMinutes: 240,
  }), { statusCode: 409 });
  assert.equal(changed, false);
});

test('HTTP routing: geokodowanie, preview i jawne potwierdzenie są osobnymi operacjami', async t => {
  let directions = 0;
  let saved = 0;
  let geocodeOptions;
  const routeStore = {
    async getOrderRoute(id) {
      assert.equal(id, 'TR-1');
      return {
        internalId: 7,
        id,
        status: 'in_progress',
        route: 'Warszawa → Kraków',
        currentRoute: { id: 12, coordinates: [{ lat: 52, lng: 21 }, { lat: 50, lng: 20 }] },
      };
    },
    async saveRoute() { saved++; return { id: 13 }; },
  };
  const routingService = {
    async geocode(query, options) {
      geocodeOptions = options;
      return [{ label: query, location: { lat: 52, lng: 21 } }];
    },
    async directions() {
      directions++;
      return {
        coordinates: [{ lat: 52, lng: 21 }, { lat: 51, lng: 20 }, { lat: 50, lng: 20 }],
        distanceKm: 300, durationMinutes: 240, durationSeconds: 14_400, attribution: 'OpenRouteService / HeiGIT',
      };
    },
  };
  const server = createServer({
    mode: 'postgres',
    routeStore,
    routingService,
    authorizeRouteUpdate: () => true,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const locations = await fetch(`${base}/api/routes/orders/TR-1/locations`);
  assert.equal(locations.status, 200);
  assert.equal((await locations.json()).order.currentRoute.coordinates.length, 2);
  const geocoded = await fetch(`${base}/api/routes/geocode`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'Berlin', countryCode: 'DEU' }),
  });
  assert.equal(geocoded.status, 200);
  assert.equal((await geocoded.json()).candidates[0].label, 'Berlin');
  assert.deepEqual(geocodeOptions, { countryCode: 'DEU' });
  const previewResponse = await fetch(`${base}/api/routes/orders/TR-1/preview`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      start: { lat: 52, lng: 21 }, destination: { lat: 50, lng: 20 }, confirmedLocations: true,
    }),
  });
  assert.equal(previewResponse.status, 200);
  const { preview } = await previewResponse.json();
  assert.equal(preview.coordinates.length, 3);
  assert.equal(preview.distanceKm, 300);
  assert.equal(saved, 0);
  const confirmResponse = await fetch(`${base}/api/routes/previews/${preview.token}/confirm`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(confirmResponse.status, 200);
  assert.equal(saved, 1);
  assert.equal(directions, 1);
});

test('HTTP routing: cross-origin mutation is rejected', async t => {
  const server = createServer({
    mode: 'postgres',
    authorizeRouteUpdate: () => true,
    routeStore: { async getOrderRoute() { assert.fail('Unauthorized request reached the store'); } },
    routingService: { async geocode() { assert.fail('Unauthorized request reached ORS'); } },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/routes/geocode`, {
    method: 'POST',
    headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'Warszawa' }),
  });
  assert.equal(response.status, 403);
});
