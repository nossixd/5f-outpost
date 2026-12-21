const http = require('node:http');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { evaluateDelay, timestamp } = require('./delays');
const { createOrderStore, validateNewOrderDraft } = require('./orders');
const { createFleetStore } = require('./fleet');
const { createRouteStore } = require('./route-store');
const { createComplaintStore, categories, statuses, validActor } = require('./complaints');
const { createOpenRouteService, createRouteCoordinator } = require('./routing');
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/orders.js': ['orders.js', 'text/javascript; charset=utf-8'],
  '/complaints.js': ['complaints.js', 'text/javascript; charset=utf-8'],
  '/fleet.js': ['fleet.js', 'text/javascript; charset=utf-8'],
  '/fleet-map.js': ['fleet-map.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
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
  complaintStore = createComplaintStore(mode),
  fleetStore = createFleetStore(),
  authorizeCompletion,
  routeStore = createRouteStore(),
  routingService = createOpenRouteService(),
  routeCoordinator = createRouteCoordinator({ routeStore, routingService }),
  authorizeRouteUpdate = req => isLocalRequest(req),
  authorizeOrderCreation = req => isLocalRequest(req),
} = {}) {
  if (!['demo', 'postgres'].includes(mode)) throw new Error('DATA_SOURCE: dozwolone demo lub postgres.');
  const authorize = authorizeCompletion
    || (mode === 'demo' || process.env.DEMO_COMPLETION_AUTH === 'true'
      ? req => isLocalRequest(req) && isLoopbackHost(req)
        ? ({ role: 'dispatcher', userId: null, displayName: 'Dyspozytor demonstracyjny' })
        : null
      : () => null);
  const list = getOrders || (() => store.list());
  const snapshot = async () => ({ orders: (await list()).map(order => evaluateDelay(order, 5)) });
  return http.createServer(async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/api/complaints' || url.pathname.startsWith('/api/complaints/')) {
        if (mode !== 'postgres') {
          return send(503, { error: 'Zgłoszenia wymagają DATA_SOURCE=postgres i migracji 006.' });
        }
        const method = req.method;
        const optionsRoute = url.pathname === '/api/complaints/options' && method === 'GET';
        const listRoute = url.pathname === '/api/complaints' && method === 'GET';
        const createRoute = url.pathname === '/api/complaints' && method === 'POST';
        const detailMatch = url.pathname.match(/^\/api\/complaints\/([^/]+)$/);
        const noteMatch = url.pathname.match(/^\/api\/complaints\/([^/]+)\/notes$/);
        const statusMatch = url.pathname.match(/^\/api\/complaints\/([^/]+)\/status$/);
        const mutation = createRoute || method === 'POST' && noteMatch || method === 'PATCH' && statusMatch;
        if (!optionsRoute && !listRoute && !createRoute
          && !(method === 'GET' && detailMatch)
          && !(method === 'POST' && noteMatch)
          && !(method === 'PATCH' && statusMatch)) {
          return send(405, { error: 'Niedozwolona metoda lub ścieżka zgłoszenia.' });
        }
        if (mutation && !isSameOriginRequest(req)) {
          return send(403, { error: 'Zmiana zgłoszenia musi pochodzić z tej aplikacji.' });
        }
        const principal = await authorize(req);
        if (!principal) return send(403, { error: 'Brak uprawnienia do obsługi zgłoszeń.' });
        validActor(principal);
        if (optionsRoute) return send(200, await complaintStore.options(principal));
        if (listRoute) {
          const query = url.searchParams.get('query') || '';
          const status = url.searchParams.get('status') || 'all';
          const category = url.searchParams.get('category') || 'all';
          if (query.length > 200 || /[\u0000-\u001f\u007f]/.test(query)) {
            return send(400, { error: 'Nieprawidłowa fraza wyszukiwania.' });
          }
          if (status !== 'all' && !statuses.includes(status)) {
            return send(400, { error: 'Nieprawidłowy filtr statusu.' });
          }
          if (category !== 'all' && !categories.includes(category)) {
            return send(400, { error: 'Nieprawidłowy filtr kategorii.' });
          }
          return send(200, await complaintStore.list(
            { query: query.toLocaleLowerCase('pl-PL'), status, category }, principal));
        }
        if (req.method === 'POST' || req.method === 'PATCH') {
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
          if (createRoute) {
            const allowed = ['orderId', 'recipientId', 'category', 'description', 'title', 'priority'];
            if (Object.keys(command).some(key => !allowed.includes(key))) {
              return send(400, { error: 'Nieznane pole zgłoszenia.' });
            }
            const id = await complaintStore.create(command, principal);
            return send(201, { id, complaint: await complaintStore.get(id, principal) });
          }
          let ticketNumber;
          try { ticketNumber = decodeURIComponent((noteMatch || statusMatch)[1]); } catch {
            return send(400, { error: 'Nieprawidłowy numer zgłoszenia.' });
          }
          if (!/^ZG-[0-9]{3,}$/.test(ticketNumber)) {
            return send(400, { error: 'Nieprawidłowy numer zgłoszenia.' });
          }
          if (noteMatch) {
            if (Object.keys(command).some(key => key !== 'text')) {
              return send(400, { error: 'Nieznane pole notatki.' });
            }
            await complaintStore.addNote(ticketNumber, command.text, principal);
          } else {
            if (Object.keys(command).some(key => !['status', 'summary'].includes(key))) {
              return send(400, { error: 'Nieznane pole zmiany statusu.' });
            }
            await complaintStore.updateStatus(ticketNumber, command.status, command.summary, principal);
          }
          const complaint = await complaintStore.get(ticketNumber, principal);
          return complaint ? send(200, { complaint }) : send(404, { error: 'Nie znaleziono zgłoszenia.' });
        }
        let ticketNumber;
        try { ticketNumber = decodeURIComponent(detailMatch[1]); } catch {
          return send(400, { error: 'Nieprawidłowy numer zgłoszenia.' });
        }
        if (!/^ZG-[0-9]{3,}$/.test(ticketNumber)) {
          return send(400, { error: 'Nieprawidłowy numer zgłoszenia.' });
        }
        const complaint = await complaintStore.get(ticketNumber, principal);
        if (!complaint) return send(404, { error: 'Nie znaleziono zgłoszenia.' });
        return send(200, { complaint });
      }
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
  console.error('[OUTPOST] Żądanie zakończyło się błędem.');

  if (error.statusCode === 409) {
    return send(409, { error: error.message });
  }

  if ([400, 403, 422, 502].includes(error.statusCode)) {
    return send(error.statusCode, { error: error.message });
  }

  if ([404, 409, 429, 504].includes(error.statusCode)) {
    return send(error.statusCode, { error: error.message });
  }

  if (error.statusCode === 503) {
    return send(503, { error: error.message });
  }

  return send(503, {
    error: 'Nie udało się pobrać danych. Spróbuj ponownie.'
  });
}
  });
}
module.exports = { createServer };
