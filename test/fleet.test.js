const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createServer } = require('../src/server');
const { createFleetStore, mapFleetRow } = require('../src/fleet');

const now = Date.parse('2026-11-16T18:00:00.000Z');

function databaseRow(index = 0, ageMs = 0) {
  return {
    vehicle_id: `VH-00${index + 1}`,
    vehicle_pk: index + 1,
    registration: `WX 000${index}`,
    brand: 'Demo',
    model: 'Demo truck',
    driver_name: 'Anna Kowalska',
    street: 'Aleje Jerozolimskie',
    city: 'Warszawa',
    country: 'Polska',
    latitude: 40.7128 + index / 100,
    longitude: -74.006 + index / 100,
    speed_kmh: 62.5 + index,
    location_updated_at: new Date(now - ageMs),
    route_id: `VR-00${index + 1}`,
    route_pk: 101 + index,
    route_order_pk: 201 + index,
    route_name: 'Warszawa → Kraków',
    route_coordinates: [{ lat: 52.2297 + index / 10, lng: 21.0122 + index / 10 }, { lat: 50.0647, lng: 19.945 }],
    order_id: `TR-00${index + 1}`,
    order_pk: 201 + index,
    active_order_count: '1',
    order_created_at: new Date(now - 60_000),
    order_route: 'Warszawa → Kraków',
    order_status: 'in_progress',
    planned_at: new Date(now),
    eta: new Date(now + 20 * 60_000),
    eta_reliable: true,
    decision: null,
    decision_at: null,
  };
}

async function listeningServer(t, options) {
  const server = createServer(options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('FR-01: adapter PostgreSQL zwraca pojazdy i dane aktywnej trasy ERD', async t => {
  const rows = Array.from({ length: 5 }, (_, index) => databaseRow(index, index * 10_000));
  let queryText = '';
  const fleetStore = createFleetStore({
    pool: { async query(sql) { queryText = sql; return { rows }; } },
  });
  const base = await listeningServer(t, { mode: 'postgres', fleetStore });
  const response = await fetch(`${base}/api/vehicles`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.vehicles.length, 5);
  assert.equal(data.vehicles[0].location.source, 'simulated-route-start');
  assert.equal(data.vehicles[0].location.latitude, 52.2297);
  assert.equal(data.vehicles[0].location.longitude, 21.0122);
  assert.equal(data.vehicles[0].vehicleId, 1);
  assert.equal(data.vehicles[0].order.id, 'TR-001');
  assert.equal(data.vehicles[0].order.internalId, 201);
  assert.equal(data.vehicles[0].route.orderId, 201);
  assert.equal(data.vehicles[0].driver, 'Anna Kowalska');
  assert.equal(data.vehicles[0].route.coordinates.length, 2);
  assert.match(queryText, /FROM vehicle v/);
  assert.doesNotMatch(queryText, /gps_location/);
  assert.match(queryText, /FROM route r/);
  assert.match(queryText, /FROM vehicle v/);
  assert.match(queryText, /LEFT JOIN LATERAL/);
  assert.match(queryText, /o\.status = 'in_progress'/);
  assert.match(queryText, /LEFT JOIN driver d ON d\.driver_id = o\.driver_id/);
  assert.match(queryText, /WHERE v\.active = true/);
});

test('FR-01: pojazd bez aktywnej trasy nie ma symulowanej pozycji', async t => {
  const row = {
    ...databaseRow(),
    vehicle_id: 'VH-NEW',
    registration: 'WX NEW01',
    brand: 'Iveco',
    model: 'S-Way',
    street: null,
    city: null,
    country: null,
    latitude: null,
    longitude: null,
    speed_kmh: null,
    location_updated_at: null,
    route_id: null,
    route_pk: null,
    route_order_pk: null,
    route_name: null,
    route_coordinates: null,
    order_id: null,
    order_pk: null,
    active_order_count: null,
    order_created_at: null,
    order_route: null,
    order_status: null,
    planned_at: null,
    eta: null,
    eta_reliable: null,
    decision: null,
    decision_at: null,
  };
  const fleetStore = createFleetStore({ pool: { async query() { return { rows: [row] }; } } });
  const base = await listeningServer(t, { mode: 'postgres', fleetStore });
  const response = await fetch(`${base}/api/vehicles`);
  assert.equal(response.status, 200);
  const { vehicles } = await response.json();
  assert.equal(vehicles.length, 1);
  assert.equal(vehicles[0].brand, 'Iveco');
  assert.equal(vehicles[0].order, null);
  assert.equal(vehicles[0].route, null);
  assert.equal(vehicles[0].location.latitude, null);
  assert.equal(vehicles[0].location.longitude, null);
  assert.equal(vehicles[0].location.source, null);
});

test('FR-01: pozycja symulowana pochodzi z trasy niezależnie od starszego GPS', () => {
  const vehicle = mapFleetRow({
    ...databaseRow(),
    latitude: 40.7128,
    longitude: -74.006,
    location_updated_at: new Date(now - 60_000),
    order_created_at: new Date(now - 30_000),
  });
  assert.deepEqual(vehicle.location, {
    latitude: 52.2297,
    longitude: 21.0122,
    source: 'simulated-route-start',
  });
  assert.equal(vehicle.vehicleId, 1);
  assert.equal(vehicle.route.orderId, vehicle.order.internalId);
});

test('FR-01: brak geometrii albo aktywnego zlecenia nie daje aktywnej trasy', () => {
  const noGeometry = mapFleetRow({
    ...databaseRow(),
    route_coordinates: null,
  });
  const completed = mapFleetRow({
    ...databaseRow(),
    order_status: 'completed',
  });
  const noOrder = mapFleetRow({
    ...databaseRow(),
    order_id: null,
    order_pk: null,
    active_order_count: null,
    order_status: null,
    order_created_at: null,
    route_id: null,
    route_pk: null,
    route_order_pk: null,
    route_coordinates: null,
  });
  assert.equal(noGeometry.route.coordinates, null);
  assert.equal(noGeometry.location.latitude, null);
  assert.equal(noGeometry.location.source, null);
  assert.equal(completed.order.status, 'completed');
  assert.equal(noOrder.order, null);
});

test('FR-01: tryb demo nie tworzy fikcyjnej listy pojazdów', async t => {
  const demo = await listeningServer(t, { mode: 'demo' });
  const response = await fetch(`${demo}/api/vehicles`);
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /DATA_SOURCE=postgres/);
});

test('frontend: monitoring używa Leaflet i ciemnego stylu wektorowego bez formularza routingu', () => {
  const index = readFileSync('public/index.html', 'utf8');
  const fleet = readFileSync('public/fleet.js', 'utf8');
  const mapStyle = readFileSync('public/fleet-map.js', 'utf8');
  const css = readFileSync('public/style.css', 'utf8');
  const server = readFileSync('src/server.js', 'utf8');
  assert.match(index, /leaflet\.css/);
  assert.match(index, /leaflet\.js/);
  assert.match(index, /id="fleet-view"/);
  assert.match(index, /id="fleet-routes"/);
  assert.match(index, /id="fleet-details"/);
  assert.match(index, /id="refresh"/);
  assert.match(index, /id="delays-view" class="fleet-operations"/);
  assert.doesNotMatch(index, /fleet-vehicles|Wyznacz trasę|geokod/);
  assert.doesNotMatch(index, /Monitoring floty/);
  assert.doesNotMatch(index, /Google Maps|googleapis|AdvancedMarkerElement|InfoWindow/);
  assert.match(fleet, /L\.map/);
  assert.match(fleet, /L\.polyline/);
  assert.match(fleet, /L\.popup|bindPopup/);
  assert.match(fleet, /L\.featureGroup/);
  assert.match(fleet, /\/api\/routes\/orders\/\$\{encodeURIComponent\(orderId\)\}\/locations/);
  assert.doesNotMatch(fleet, /\/api\/routes\/orders\/.*\/preview|\/api\/routes\/previews\/|openrouteservice\.org\/geocode/);
  assert.match(fleet, /fitBounds/);
  assert.match(fleet, /bindPopup\(popupContent\(vehicle\)\)/);
  assert.match(fleet, /element\.textContent = value/);
  assert.doesNotMatch(fleet, /bindPopup\(\s*`/);
  assert.match(fleet, /renderRoutesTable/);
  assert.match(fleet, /outpost-refresh-fleet/);
  assert.match(mapStyle, /tiles\.openfreemap\.org\/styles\/dark/);
  assert.match(mapStyle, /#172235/);
  assert.match(mapStyle, /#455c78/);
  assert.match(fleet, /OpenRouteService \/ HeiGIT/);
  assert.match(mapStyle, /setWorkerUrl/);
  assert.match(css, /#3b82f6/i);
  assert.match(css, /@media\(max-width:650px\)/);
  assert.doesNotMatch(server, /routes\.googleapis\.com|GOOGLE_/);
  assert.match(server, /img-src[^;]*tiles\.openfreemap\.org/);
  assert.match(server, /connect-src[^;]*tiles\.openfreemap\.org/);
  assert.match(server, /worker-src 'self' blob:/);
  assert.match(index, /id="unassigned-vehicles"/);
});

function fleetFixture({ id, order = null, route = null, gps = null }) {
  const vehicleId = Number(id.replace(/\D/g, '')) || 0;
  const internalOrderId = order ? (order.internalId ?? 100 + vehicleId) : null;
  return {
    id,
    vehicleId,
    registration: `REG-${id}`,
    brand: 'Test',
    model: 'Truck',
    driver: id === 'VH-1' ? 'Anna Kowalska' : null,
    location: {
      latitude: route?.coordinates?.[0]?.lat ?? null,
      longitude: route?.coordinates?.[0]?.lng ?? null,
      source: route?.coordinates?.length >= 2 ? 'simulated-route-start' : null,
    },
    route: route ? { ...route, orderId: route.orderId ?? internalOrderId } : null,
    order: order ? { ...order, internalId: internalOrderId, activeOrderCount: order.activeOrderCount ?? 1 } : null,
  };
}

test('interfejs monitoringu: tylko aktywne geometrie mają znaczniki, wybór zachowuje vehicle_id', async () => {
  const ids = ['fleet-view', 'refresh', 'fleet-show-all', 'fleet-details-close', 'fleet-error', 'fleet-count',
    'active-transports', 'unassigned-vehicles', 'fleet-route-count', 'fleet-routes', 'fleet-details',
    'fleet-details-content', 'fleet-map', 'fleet-map-status'];
  const elements = Object.fromEntries(ids.map(id => [id, {
    children: [], listeners: {}, textContent: '', disabled: false, hidden: false,
    attributes: {}, className: '',
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    addEventListener(event, callback) { this.listeners[event] = callback; },
    setAttribute(name, value) { this.attributes[name] = value; },
  }]));
  const markerLayers = [];
  const markers = [];
  const polylines = [];
  let fitBoundsCount = 0;
  let mapInitCount = 0;
  const map = {
    attributionControl: { addAttribution() {} },
    setView() { return this; },
    fitBounds() { fitBoundsCount++; },
  };
  const featureGroup = () => {
    const group = {
      layers: [],
      addTo() { markerLayers.push(this); return this; },
      addLayer(layer) { this.layers.push(layer); return this; },
      clearLayers() { this.layers = []; },
      getLayers() { return this.layers; },
      getBounds() { return { isValid: () => this.layers.length > 0 }; },
    };
    return group;
  };
  const leaflet = {
    map: () => { mapInitCount++; return map; },
    featureGroup,
    divIcon: options => options,
    marker: position => {
      const marker = {
        position,
        addTo(group) { group.addLayer(this); return this; },
        bindPopup(content) { this.popup = content; return this; },
        on(event, handler) { this.handlers = this.handlers || {}; this.handlers[event] = handler; return this; },
        setOpacity() {},
        openPopup() {},
      };
      markers.push(marker);
      return marker;
    },
    polyline: (points, options) => ({
      points, options,
      addTo(group) { polylines.push(this); group.addLayer(this); return this; },
      on() { return this; },
    }),
    latLngBounds: points => points,
  };
  let vehicles = [
    fleetFixture({
      id: 'VH-1',
      order: { id: 'TR-1', route: 'Warszawa → Kraków', status: 'in_progress', eta: new Date(now).toISOString(), etaReliable: true, delayStatus: 'at_risk', delayMinutes: 14 },
      route: { id: 'RT-1', name: 'Warszawa → Kraków', coordinates: [{ lat: 52, lng: 21 }, { lat: 50, lng: 20 }] },
      gps: { latitude: 51.7592, longitude: 19.455 },
    }),
    fleetFixture({ id: 'VH-2', gps: { latitude: 51, longitude: 19 } }),
  ];
  let requests = 0;
  const document = {
    getElementById: id => elements[id],
    createElement: () => ({
      children: [], textContent: '', className: '', attributes: {}, listeners: {},
      append(...items) { this.children.push(...items); },
      addEventListener(event, callback) { this.listeners = this.listeners || {}; this.listeners[event] = callback; },
      setAttribute(name, value) { this.attributes[name] = value; },
    }),
    listeners: {},
    addEventListener(event, callback) { this.listeners[event] = callback; },
  };
  elements['fleet-view'].hidden = true;
  const vm = require('node:vm');
  vm.runInNewContext(readFileSync('public/fleet.js', 'utf8'), {
    document,
    window: { L: leaflet, outpostMapReady: true, outpostMapLayer: { addTo() {} } },
    fetch: async url => {
      if (url === '/api/vehicles') {
        requests++;
        return { ok: true, json: async () => ({ vehicles }) };
      }
      assert.equal(url, '/api/routes/orders/TR-OLD/locations');
      return {
        ok: true,
        json: async () => ({
          order: {
            id: 'TR-OLD',
            status: 'completed',
            currentRoute: { coordinates: [{ lat: 52, lng: 21 }, { lat: 50, lng: 20 }] },
          },
        }),
      };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 1);
  assert.equal(mapInitCount, 0);
  elements['fleet-view'].hidden = false;
  document.listeners['outpost-fleet-view-visible']();
  assert.equal(mapInitCount, 1);
  assert.equal(elements['fleet-count'].textContent, 'Pojazdy: 2');
  assert.equal(elements['active-transports'].textContent, 'Aktywne transporty: 1');
  assert.equal(elements['unassigned-vehicles'].textContent, 'Bez zlecenia: 1');
  assert.equal(elements['fleet-route-count'].textContent, '1 aktywnych');
  assert.equal(elements['fleet-routes'].children.length, 1);
  assert.equal(elements['fleet-routes'].children[0].children[2].textContent, 'Anna Kowalska');
  const statusBadges = elements['fleet-routes'].children[0].children[4].children[0].children;
  assert.equal(statusBadges[0].textContent, 'W realizacji');
  assert.equal(statusBadges[1].textContent, 'Ryzyko opóźnienia · +14 min');
  assert.equal(markerLayers[0].getLayers().length, 1);
  assert.equal(markerLayers[1].getLayers().length, 1);
  assert.equal(markers[0].vehicleId, 1);
  assert.deepEqual(Array.from(markers[0].position), [52, 21]);
  assert.equal(markers[0].popup.children[1].textContent, 'Zlecenie: TR-1');
  assert.equal(markers[0].popup.children[2].textContent, 'Trasa: Warszawa → Kraków');
  assert.match(markers[0].popup.children[3].textContent, /Pozycja symulowana – początek trasy/);
  assert.doesNotMatch(markers[0].popup.children.map(item => item.textContent).join(' '), /GPS|Ostatni pomiar/);

  vehicles = [
    ...vehicles,
    fleetFixture({
      id: 'VH-3',
      order: { id: 'TR-3', route: 'Kraków → Gdańsk', status: 'in_progress', etaReliable: false },
      route: { id: 'RT-3', name: 'Route 3', coordinates: [{ lat: 50.0647, lng: 19.945 }, { lat: 54.352, lng: 18.646 }] },
      gps: { latitude: 52.2297, longitude: 21.0122 },
    }),
    fleetFixture({
      id: 'VH-4',
      order: { id: 'TR-4', status: 'in_progress' },
      route: { id: 'RT-4', name: 'No geometry', coordinates: null },
      gps: { latitude: 52, longitude: 19 },
    }),
    fleetFixture({
      id: 'VH-5',
      order: { id: 'TR-5', status: 'completed' },
      route: { id: 'RT-5', name: 'Completed', coordinates: [{ lat: 50, lng: 18 }, { lat: 51, lng: 18 }] },
      gps: { latitude: 50, longitude: 18 },
    }),
  ];
  document.listeners['outpost-refresh-fleet']();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 2);
  assert.equal(elements['fleet-count'].textContent, 'Pojazdy: 5');
  assert.equal(elements['active-transports'].textContent, 'Aktywne transporty: 3');
  assert.equal(elements['unassigned-vehicles'].textContent, 'Bez zlecenia: 1');
  assert.equal(elements['fleet-routes'].children.length, 3);
  assert.equal(markerLayers[0].getLayers().length, 2);
  assert.deepEqual(markerLayers[0].getLayers().map(marker => marker.vehicleId), [1, 3]);
  assert.deepEqual(markers.slice(-2).map(marker => marker.vehicleId), [1, 3]);
  assert.deepEqual(markers.slice(-2).map(marker => Array.from(marker.position)), [[52, 21], [50.0647, 19.945]]);
  assert.match(elements['fleet-routes'].children[2].children[0].textContent, /TR-4/);
  elements['fleet-routes'].children[0].listeners.click();
  assert.equal(elements['fleet-details'].hidden, false);
  assert.equal(elements['fleet-details-content'].children[0].children.some(item => item.textContent === 'Anna Kowalska'), true);
  assert.equal(polylines[polylines.length - 2].options.color, '#3B82F6');
  assert.equal(polylines[polylines.length - 1].options.color, '#586b86');
  assert.ok(fitBoundsCount > 0);
  elements['fleet-show-all'].listeners.click();
  assert.equal(elements['fleet-details'].hidden, true);
  assert.equal(polylines[polylines.length - 1].options.opacity, 0.5);

  markers[markers.length - 1].handlers.click();
  assert.equal(elements['fleet-details-content'].children[0].children.some(item => item.textContent === 'TR-3'), true);
  assert.equal(elements['fleet-details-content'].children[0].children.some(item => item.textContent === 'Kraków → Gdańsk'), true);
  assert.equal(elements['fleet-details-content'].children[0].children.some(item => item.textContent === 'Pozycja symulowana – początek trasy'), true);
  assert.equal(polylines[polylines.length - 1].points[0][0], 50.0647);
  assert.equal(polylines[polylines.length - 1].options.color, '#3B82F6');

  await document.listeners['outpost-select-order']({ detail: { orderId: 'TR-OLD' } });
  assert.equal(elements['fleet-map-status'].textContent, 'Trasa historyczna zlecenia TR-OLD');
  assert.equal(polylines[polylines.length - 1].options.color, '#3B82F6');
  assert.equal(polylines[polylines.length - 1].points.length, 2);
  assert.ok(fitBoundsCount > 1);

  const otherVehicles = vehicles.filter(vehicle => vehicle.id !== 'VH-1');
  vehicles = [
    fleetFixture({
      id: 'VH-1',
      order: { id: 'TR-007', route: 'Warszawa → Kraków', status: 'completed' },
      route: { id: 'RT-007', name: 'Warszawa → Kraków', coordinates: [{ lat: 52.2297, lng: 21.0122 }, { lat: 50.0647, lng: 19.945 }] },
      gps: { latitude: 51.7592, longitude: 19.455 },
    }),
    ...otherVehicles,
  ];
  document.listeners['outpost-refresh-fleet']();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(markerLayers[0].getLayers().map(marker => marker.vehicleId), [3]);

  vehicles = [
    fleetFixture({
      id: 'VH-1',
      order: { id: 'TR-008', route: 'Kraków → Gdańsk', status: 'in_progress' },
      route: { id: 'RT-008', name: 'Kraków → Gdańsk', coordinates: [{ lat: 50.0647, lng: 19.945 }, { lat: 54.352, lng: 18.646 }] },
      gps: { latitude: 52.2297, longitude: 21.0122 },
    }),
    ...otherVehicles,
  ];
  document.listeners['outpost-refresh-fleet']();
  await new Promise(resolve => setImmediate(resolve));
  const reusedMarker = markers.filter(marker => marker.vehicleId === 1).at(-1);
  assert.deepEqual(Array.from(reusedMarker.position), [50.0647, 19.945]);
  assert.equal(reusedMarker.popup.children[1].textContent, 'Zlecenie: TR-008');
  assert.equal(reusedMarker.popup.children[2].textContent, 'Trasa: Kraków → Gdańsk');
});

test('serwer: serwuje lokalne zasoby MapLibre i Leaflet z CSP dla OpenFreeMap', async t => {
  const base = await listeningServer(t, { mode: 'demo' });
  const old = await fetch(`${base}/monitoring-floty.html`);
  assert.equal(old.status, 404);
  const leaflet = await fetch(`${base}/leaflet/leaflet.css`);
  assert.equal(leaflet.status, 200);
  assert.match(leaflet.headers.get('content-type'), /text\/css/);
  const maplibre = await fetch(`${base}/maplibre/maplibre-gl.mjs`);
  assert.equal(maplibre.status, 200);
  assert.match(maplibre.headers.get('content-type'), /text\/javascript/);
  assert.match(maplibre.headers.get('content-security-policy'), /worker-src 'self' blob:/);
  const worker = await fetch(`${base}/maplibre/maplibre-gl-worker.mjs`);
  assert.equal(worker.status, 200);
  const plugin = await fetch(`${base}/maplibre/maplibre-gl-leaflet.js`);
  assert.equal(plugin.status, 200);
  const fleetMap = await fetch(`${base}/fleet-map.js`);
  assert.equal(fleetMap.status, 200);
});
