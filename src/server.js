const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { evaluateDelay, timestamp } = require('./delays');
const { createOrderStore, validateNewOrderDraft } = require('./orders');
const { createFleetStore } = require('./fleet');
const { createRouteStore } = require('./route-store');
const { createOpenRouteService, createRouteCoordinator } = require('./routing');
const { silentLogger } = require('./logger');
const { toHttpError } = require('./errors');
const { handlePlatformRequest } = require('./platform-routes');
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/orders.js': ['orders.js', 'text/javascript; charset=utf-8'],
  '/fleet.js': ['fleet.js', 'text/javascript; charset=utf-8'],
  '/fleet-map.js': ['fleet-map.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/login': ['login.html', 'text/html; charset=utf-8'],
  '/login.js': ['login.js', 'text/javascript; charset=utf-8'],
  '/session.js': ['session.js', 'text/javascript; charset=utf-8'],
  '/admin.js': ['admin.js', 'text/javascript; charset=utf-8'],
  '/leaflet/leaflet.css': ['leaflet/dist/leaflet.css', 'text/css; charset=utf-8'],
  '/leaflet/leaflet.js': ['leaflet/dist/leaflet.js', 'text/javascript; charset=utf-8'],
  '/leaflet/images/marker-icon.png': ['leaflet/dist/images/marker-icon.png', 'image/png'],
  '/leaflet/images/marker-icon-2x.png': ['leaflet/dist/images/marker-icon-2x.png', 'image/png'],
  '/leaflet/images/marker-shadow.png': ['leaflet/dist/images/marker-shadow.png', 'image/png'],
  '/maplibre/maplibre-gl.css': ['maplibre-gl/dist/maplibre-gl.css', 'text/css; charset=utf-8'],
  '/maplibre/maplibre-gl.mjs': ['maplibre-gl/dist/maplibre-gl.mjs', 'text/javascript; charset=utf-8'],
  '/maplibre/maplibre-gl-worker.mjs': ['maplibre-gl/dist/maplibre-gl-worker.mjs', 'text/javascript; charset=utf-8'],
  '/maplibre/maplibre-gl-leaflet.js': ['@maplibre/maplibre-gl-leaflet/leaflet-maplibre-gl.js', 'text/javascript; charset=utf-8'],
};
function isLocalRequest(req) {
  const address = req.socket.remoteAddress;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}
function isLoopbackHost(req) {
  try {
    const hostname = new URL(`http://${req.headers.host}`).hostname.toLowerCase();
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname);
  } catch {
    return false;
  }
}
function isSameOriginRequest(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsedOrigin = new URL(origin);
    const requestProtocol = req.socket.encrypted ? 'https:' : 'http:';
    return parsedOrigin.protocol === requestProtocol && parsedOrigin.host === req.headers.host;
  } catch {
    return false;
  }
}
function createServer({
  mode = 'demo',
  getOrders,
  store = createOrderStore(mode),
  fleetStore = createFleetStore(),
  authorizeCompletion,
  routeStore = createRouteStore(),
  routingService = createOpenRouteService(),
  routeCoordinator = createRouteCoordinator({ routeStore, routingService }),
  authorizeRouteUpdate = req => isLocalRequest(req),
  authorizeOrderCreation = req => isLocalRequest(req),
  logger = silentLogger,
  monitor = null,
  auth = null,
  oauth = null,
  oauthProvider = null,
  allowSimulation = false,
  breakers = [],
} = {}) {
  if (!['demo', 'postgres'].includes(mode)) throw new Error('DATA_SOURCE: dozwolone demo lub postgres.');
  if (auth) {
    // Gdy włączone są konta użytkowników, o uprawnieniach decyduje rola zalogowanej osoby.
    authorizeRouteUpdate = req => auth.can(req.user, 'operate');
    authorizeOrderCreation = req => auth.can(req.user, 'operate');
    authorizeCompletion = req => (auth.can(req.user, 'operate')
      ? { role: 'dispatcher', userId: null, displayName: auth.publicUser(req.user).displayName }
      : null);
  }
  const authorize = authorizeCompletion
    || (mode === 'demo' || process.env.DEMO_COMPLETION_AUTH === 'true'
      ? req => isLocalRequest(req) && isLoopbackHost(req)
        ? ({ role: 'dispatcher', userId: null, displayName: 'Dyspozytor demonstracyjny' })
        : null
      : () => null);
  const list = getOrders || (() => store.list());
  const snapshot = async () => ({ orders: (await list()).map(order => evaluateDelay(order, 5)) });
  const platform = { mode, logger, monitor, auth, oauth, oauthProvider, allowSimulation, breakers, isSameOriginRequest };
  const server = http.createServer(async (req, res) => {
    const started = process.hrtime.bigint();
    const requestId = (typeof req.headers['x-request-id'] === 'string' && /^[\w-]{8,64}$/.test(req.headers['x-request-id']))
      ? req.headers['x-request-id'] : randomUUID();
    const log = logger.child({ requestId });
    req.requestId = requestId;
    req.log = log;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      const pathname = (req.url || '').split('?')[0];
      monitor?.recordRequest({ method: req.method, path: pathname, status: res.statusCode, durationMs, expected: res.expectedUnavailable });
      if (pathname.startsWith('/api/') || pathname.startsWith('/auth/') || res.statusCode >= 400) {
        log[res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info']('http.request', {
          method: req.method, path: pathname, status: res.statusCode, durationMs: Math.round(durationMs),
          userId: req.user?.id, ip: req.socket.remoteAddress,
        });
      }
    });
    const send = (status, data, headers = {}) => {
      if (res.headersSent) return;
      // 503 „funkcja wymaga PostgreSQL” w trybie demo to stan oczekiwany, nie awaria – nie wlicza się do alertów.
      res.expectedUnavailable = status === 503 && /DATA_SOURCE=postgres/.test(data?.error || '');
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
      res.end(JSON.stringify(data && status >= 400 && !data.requestId ? { ...data, requestId } : data));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (await handlePlatformRequest(req, res, url, send, platform)) return;
      const routeLocationsMatch = url.pathname.match(/^\/api\/routes\/orders\/([^/]+)\/locations$/);
      const routePreviewMatch = url.pathname.match(/^\/api\/routes\/orders\/([^/]+)\/preview$/);
      const routeConfirmMatch = url.pathname.match(/^\/api\/routes\/previews\/([0-9a-f-]{36})\/confirm$/i);
      const routeGeocodeRequest = req.method === 'POST' && url.pathname === '/api/routes/geocode';
      const newOrderRoutePreview = req.method === 'POST' && url.pathname === '/api/routes/new-orders/preview';
      const routeRequest = routeLocationsMatch
        || req.method === 'POST' && (routePreviewMatch || routeConfirmMatch || routeGeocodeRequest || newOrderRoutePreview);
      if (routeRequest) {
        if (mode !== 'postgres') return send(503, { error: 'Aktualizacja tras wymaga DATA_SOURCE=postgres.' });
        if (!isSameOriginRequest(req) || !await authorizeRouteUpdate(req)) {
          return send(403, { error: 'Brak uprawnienia do operacji na trasie.' });
        }
        if (routeLocationsMatch && req.method === 'GET') {
          let orderId;
          try { orderId = decodeURIComponent(routeLocationsMatch[1]); } catch {
            return send(400, { error: 'Nieprawidłowy identyfikator zlecenia.' });
          }
          if (!orderId || orderId.length > 128 || orderId.trim() !== orderId || /[\u0000-\u001f\u007f/]/.test(orderId)) {
            return send(400, { error: 'Nieprawidłowy identyfikator zlecenia.' });
          }
          return send(200, { order: await routeCoordinator.locations(orderId) });
        }
        if (req.method !== 'POST') return send(405, { error: 'Niedozwolona metoda.' });
        if (!req.headers['content-type']?.startsWith('application/json')) {
          return send(415, { error: 'Wymagany format JSON.' });
        }
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (Buffer.byteLength(body) > 16_384) return send(413, { error: 'Zbyt duże żądanie.' });
        }
        let command;
        try { command = JSON.parse(body); } catch { return send(400, { error: 'Nieprawidłowy JSON.' }); }
        if (!command || Array.isArray(command) || typeof command !== 'object') {
          return send(400, { error: 'Nieprawidłowe dane żądania.' });
        }
        if (routeGeocodeRequest) {
          if (Object.keys(command).some(key => !['query', 'countryCode'].includes(key))) {
            return send(400, { error: 'Nieznane pole żądania geokodowania.' });
          }
          return send(200, {
            candidates: await routeCoordinator.geocode(command.query, { countryCode: command.countryCode }),
          });
        }
        if (newOrderRoutePreview) {
          const allowed = ['vehicleId', 'start', 'destination', 'startLabel', 'destinationLabel',
            'preference', 'restrictions', 'confirmedLocations'];
          if (Object.keys(command).some(key => !allowed.includes(key))) {
            return send(400, { error: 'Nieznane pole podglądu nowego zlecenia.' });
          }
          return send(200, { preview: await routeCoordinator.previewNewOrder(command) });
        }
        if (routePreviewMatch) {
          if (Object.keys(command).some(key => !['start', 'destination', 'preference', 'restrictions', 'confirmedLocations'].includes(key))) {
            return send(400, { error: 'Nieznane pole żądania wyznaczenia trasy.' });
          }
          let orderId;
          try { orderId = decodeURIComponent(routePreviewMatch[1]); } catch {
            return send(400, { error: 'Nieprawidłowy identyfikator zlecenia.' });
          }
          if (!orderId || orderId.length > 128 || orderId.trim() !== orderId || /[\u0000-\u001f\u007f/]/.test(orderId)) {
            return send(400, { error: 'Nieprawidłowy identyfikator zlecenia.' });
          }
          return send(200, { preview: await routeCoordinator.preview(orderId, command) });
        }
        if (routeConfirmMatch) {
          if (Object.keys(command).length) return send(400, { error: 'Zatwierdzenie nie przyjmuje dodatkowych danych.' });
          return send(200, { route: await routeCoordinator.confirm(routeConfirmMatch[1]) });
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/orders') {
        if (mode !== 'postgres') return send(503, { error: 'Tworzenie zleceń wymaga DATA_SOURCE=postgres.' });
        if (!isSameOriginRequest(req) || !await authorizeOrderCreation(req)) {
          return send(403, { error: 'Brak uprawnienia do tworzenia zleceń.' });
        }
        if (!req.headers['content-type']?.startsWith('application/json')) {
          return send(415, { error: 'Wymagany format JSON.' });
        }
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (Buffer.byteLength(body) > 16_384) return send(413, { error: 'Zbyt duże żądanie.' });
        }
        let command;
        try { command = JSON.parse(body); } catch { return send(400, { error: 'Nieprawidłowy JSON.' }); }
        if (!command || Array.isArray(command) || typeof command !== 'object') {
          return send(400, { error: 'Nieprawidłowe dane zlecenia.' });
        }
        const allowed = ['previewToken', 'vehicleId', 'driverId', 'clientId',
          'pickupAddress', 'deliveryAddress', 'plannedAt', 'notes',
          'start', 'destination', 'startLabel', 'destinationLabel', 'confirmedLocations'];
        if (Object.keys(command).some(key => !allowed.includes(key))) {
          return send(400, { error: 'Nieznane pole zlecenia.' });
        }
        if (command.confirmedLocations !== true) {
          return send(400, { error: 'Potwierdź wybrane miejsca przed utworzeniem zlecenia.' });
        }
        const draft = validateNewOrderDraft(command);
        const route = routeCoordinator.consumeNewOrderPreview(command);
        const order = await store.createWithRoute({ ...draft, route });
        return send(201, { order });
      }
      const completionMatch = url.pathname.match(/^\/api\/orders\/([^/]+)\/complete$/);
      const orderMatch = url.pathname.match(/^\/api\/orders\/([^/]+)$/);
      if (req.method === 'PATCH' && (completionMatch || orderMatch)) {
        if (!req.headers['content-type']?.startsWith('application/json')) return send(415, { error: 'Wymagany format JSON.' });
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (Buffer.byteLength(body) > 8192) return send(413, { error: 'Zbyt duże żądanie.' });
        }
        let command;
        try { command = JSON.parse(body); } catch { return send(400, { error: 'Nieprawidłowy JSON.' }); }
        let id;
        try {
          id = decodeURIComponent((completionMatch || orderMatch)[1]);
        } catch {
          return send(400, { error: 'Nieprawidłowy identyfikator zlecenia.' });
        }
        if (!id || id.length > 128 || id.trim() !== id || /[\u0000-\u001f\u007f/]/.test(id)) {
          return send(400, { error: 'Nieprawidłowy identyfikator zlecenia.' });
        }
        if (completionMatch) {
          if (!command || Array.isArray(command) || typeof command !== 'object' || Object.keys(command).length !== 0) {
            return send(400, { error: 'Zakończenie nie przyjmuje dodatkowych danych.' });
          }
          if (!isSameOriginRequest(req)) {
            return send(403, { error: 'Żądanie zakończenia transportu musi pochodzić z tej aplikacji.' });
          }
          const principal = await authorize(req);
          if (!principal || principal.role !== 'dispatcher') {
            return send(403, { error: 'Brak uprawnienia do zakończenia transportu.' });
          }
          const userId = Number.isSafeInteger(principal.userId) && principal.userId > 0
            ? principal.userId : null;
          const displayName = typeof principal.displayName === 'string'
            && principal.displayName.trim().length > 0
            && principal.displayName.trim().length <= 256
            && !/[\u0000-\u001f\u007f]/.test(principal.displayName)
            ? principal.displayName.trim()
            : null;
          const stringUserId = typeof principal.userId === 'string'
            && principal.userId.trim().length > 0 && principal.userId.trim().length <= 256
            && !/[\u0000-\u001f\u007f]/.test(principal.userId)
            ? principal.userId.trim()
            : null;
          const completedBy = displayName || stringUserId || (userId ? String(userId) : 'Dyspozytor');
          const order = await store.complete(id, completedBy, userId);
          if (!order) return send(404, { error: 'Nie znaleziono zlecenia.' });
          const data = await snapshot();
          const current = data.orders.find(item => item.id === id) || order;
          return send(200, { ...data, order: { ...current, delayStatus: current.status, status: current.transportStatus } });
        }
        if (!command || !['approve', 'reject', 'reschedule'].includes(command.action)) return send(400, { error: 'Nieprawidłowa akcja.' });
        if (command.action === 'reschedule' && !Number.isFinite(timestamp(command.eta))) return send(400, { error: 'Podaj prawidłowy czas przyjazdu ze strefą czasową.' });
        if (!await store.update(id, command.action, command.eta)) return send(404, { error: 'Nie znaleziono zlecenia.' });
        return send(200, await snapshot());
      }
      if (req.method !== 'GET') return send(405, { error: 'Niedozwolona metoda.' });
      if (url.pathname === '/api/delays') return send(200, await snapshot());
      if (url.pathname === '/api/orders/options') {
        if (mode !== 'postgres') {
          return send(503, { error: 'Dane formularza wymagają DATA_SOURCE=postgres i skonfigurowanej bazy.' });
        }
        return send(200, await store.getCreationOptions());
      }
      if (url.pathname === '/api/orders') {
        if (mode !== 'postgres') {
          return send(503, { error: 'Lista zleceń wymaga DATA_SOURCE=postgres i skonfigurowanej bazy.' });
        }
        return send(200, { orders: await store.listForManagement() });
      }
      if (orderMatch) {
        if (mode !== 'postgres') {
          return send(503, { error: 'Szczegóły zlecenia wymagają DATA_SOURCE=postgres i skonfigurowanej bazy.' });
        }
        let id;
        try { id = decodeURIComponent(orderMatch[1]); } catch {
          return send(400, { error: 'Nieprawidłowy identyfikator zlecenia.' });
        }
        if (!id || id.length > 128 || id.trim() !== id || /[\u0000-\u001f\u007f/]/.test(id)) {
          return send(400, { error: 'Nieprawidłowy identyfikator zlecenia.' });
        }
        const order = await store.getForManagement(id);
        if (!order) return send(404, { error: 'Nie znaleziono zlecenia.' });
        return send(200, { order });
      }
      if (url.pathname === '/api/vehicles') {
        if (mode !== 'postgres') {
          return send(503, { error: 'Monitoring floty wymaga DATA_SOURCE=postgres i skonfigurowanej bazy.' });
        }
        return send(200, { vehicles: await fleetStore.list(), staleAfterSeconds: 30 });
      }
      const asset = assets[url.pathname];
      if (!asset) return send(404, { error: 'Nie znaleziono zasobu.' });
      const base = asset[0].startsWith('leaflet/') || asset[0].startsWith('maplibre-gl/') || asset[0].startsWith('@maplibre/')
        ? path.join(__dirname, '../node_modules')
        : path.join(__dirname, '../public');
      const body = await readFile(path.resolve(base, asset[0]));
      res.writeHead(200, { 'Content-Type': asset[1], 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://tiles.openfreemap.org; connect-src 'self' https://tiles.openfreemap.org; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
      res.end(body);
    } catch (error) {
      const mapped = toHttpError(error, requestId);
      log[mapped.level]('http.error', {
        method: req.method, path: (req.url || '').split('?')[0], status: mapped.status, code: mapped.body.code,
        // Stos wywołań tylko dla błędów nieoczekiwanych (5xx) – trafia do logu, nie do klienta.
        ...(mapped.status >= 500 ? { error } : { msg: error.message }),
      });
      if (res.headersSent) { res.destroy(); return; }
      return send(mapped.status, mapped.body, mapped.headers);
    }
  });
  // Błędy na poziomie protokołu (np. uszkodzone nagłówki) – odpowiedź 400 zamiast zerwania procesu.
  server.on('clientError', (error, socket) => {
    logger.warn('http.client_error', { code: error.code, msg: error.message });
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return server;
}
module.exports = { createServer };
