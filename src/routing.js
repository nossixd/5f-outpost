const { randomUUID } = require('node:crypto');
const { withRetry } = require('./resilience');

const ORS_ROUTING_BASE_URL = 'https://api.heigit.org/openrouteservice';
const ORS_GEOCODER_BASE_URL = 'https://api.heigit.org/pelias/v1';
const MAX_GEOMETRY_POINTS = 20_000;

function routeError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function validatePoint(point, label) {
  if (!point || typeof point !== 'object' || Array.isArray(point)
    || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)
    || point.lat < -90 || point.lat > 90 || point.lng < -180 || point.lng > 180) {
    throw routeError(400, `Nieprawidłowe współrzędne punktu ${label}.`);
  }
  return { lat: point.lat, lng: point.lng };
}

function validateRestrictions(restrictions) {
  if (restrictions === undefined) return undefined;
  if (!restrictions || typeof restrictions !== 'object' || Array.isArray(restrictions)) {
    throw routeError(400, 'Nieprawidłowe ograniczenia pojazdu.');
  }
  const allowed = new Set(['length', 'width', 'height', 'weight', 'axleload', 'hazmat']);
  if (Object.keys(restrictions).some(key => !allowed.has(key))) {
    throw routeError(400, 'Nieznany parametr ograniczeń pojazdu.');
  }
  const result = {};
  for (const key of ['length', 'width', 'height', 'weight', 'axleload']) {
    if (restrictions[key] === undefined) continue;
    if (!Number.isFinite(restrictions[key]) || restrictions[key] <= 0 || restrictions[key] > 100) {
      throw routeError(400, `Nieprawidłowa wartość ograniczenia ${key}.`);
    }
    result[key] = restrictions[key];
  }
  if (restrictions.hazmat !== undefined) {
    if (typeof restrictions.hazmat !== 'boolean') {
      throw routeError(400, 'Parametr hazmat musi mieć wartość true lub false.');
    }
    result.hazmat = restrictions.hazmat;
  }
  return result;
}

function validateGeometry(coordinates) {
  if (!Array.isArray(coordinates) || coordinates.length < 2 || coordinates.length > MAX_GEOMETRY_POINTS) {
    throw routeError(502, 'Usługa routingu zwróciła nieprawidłową geometrię.');
  }
  return coordinates.map((coordinate, index) => {
    if (!Array.isArray(coordinate) || coordinate.length < 2
      || !Number.isFinite(coordinate[0]) || !Number.isFinite(coordinate[1])
      || coordinate[0] < -180 || coordinate[0] > 180
      || coordinate[1] < -90 || coordinate[1] > 90) {
      throw routeError(502, `Usługa routingu zwróciła nieprawidłowy punkt geometrii (${index}).`);
    }
    return { lat: coordinate[1], lng: coordinate[0] };
  });
}

function sanitizeDiagnostic(value, secrets) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  let text = String(value);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 3) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  text = text
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot);/gi, ' ')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b(authorization|api[_ -]?key|access[_ -]?token|password|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, 300) : undefined;
}

function providerDiagnostic(payload, response, secrets, rawBody) {
  const providerError = payload?.error;
  const code = providerError && typeof providerError === 'object'
    ? providerError.code
    : payload?.code;
  const message = providerError && typeof providerError === 'object'
    ? providerError.message
    : typeof providerError === 'string' ? providerError : payload?.message;
  const requestId = response.headers?.get?.('x-request-id')
    || response.headers?.get?.('x-correlation-id');
  const contentType = response.headers?.get?.('content-type');
  return {
    status: response.status,
    endpoint: new URL(response.url || ORS_ROUTING_BASE_URL).pathname,
    contentType: sanitizeDiagnostic(contentType, secrets),
    code: sanitizeDiagnostic(code, secrets),
    message: sanitizeDiagnostic(message || rawBody, secrets),
    requestId: sanitizeDiagnostic(requestId, secrets),
  };
}

async function readErrorPayload(response) {
  if (typeof response.text === 'function') {
    try {
      const rawBody = await response.text();
      try {
        return { payload: JSON.parse(rawBody), rawBody };
      } catch {
        return { payload: null, rawBody };
      }
    } catch {
      return { payload: null, rawBody: undefined };
    }
  }
  try {
    return { payload: await response.json(), rawBody: undefined };
  } catch {
    return { payload: null, rawBody: undefined };
  }
}

function createOpenRouteService({
  apiKey = process.env.ORS_API_KEY,
  fetchImpl = globalThis.fetch,
  baseUrl = ORS_ROUTING_BASE_URL,
  geocoderBaseUrl = ORS_GEOCODER_BASE_URL,
  timeoutMs = 12_000,
  logger = console,
  retries = 0,
  breaker = null,
} = {}) {
  // Odtwarzanie po awarii: błędy przejściowe (502/504/brak połączenia) są ponawiane
  // z wykładniczym opóźnieniem, a seria błędów otwiera wyłącznik obwodu (breaker).
  const transient = error => [502, 504].includes(error.statusCode);
  function request(url, options = {}) {
    const attempt = () => withRetry(() => requestOnce(url, options), {
      retries,
      shouldRetry: transient,
      onRetry: (error, attemptNo, delayMs) => logger.warn('[OUTPOST] OpenRouteService retry', JSON.stringify({ attempt: attemptNo, delayMs, status: error.statusCode })),
    });
    return breaker ? breaker.exec(attempt) : attempt();
  }
  async function requestOnce(url, options = {}) {
    if (!apiKey) throw routeError(503, 'Brak konfiguracji ORS_API_KEY.');
    if (typeof fetchImpl !== 'function') throw routeError(503, 'Brak obsługi połączeń HTTPS w Node.js.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        ...options,
        headers: { Authorization: apiKey, ...(options.headers || {}) },
        signal: controller.signal,
      });
      if (!response.ok) {
        const { payload, rawBody } = await readErrorPayload(response);
        const requestUrl = new URL(url);
        const sensitiveValues = [apiKey, ...requestUrl.searchParams.values()];
        const diagnostic = providerDiagnostic(payload, response, sensitiveValues, rawBody);
        logger.warn('[OUTPOST] OpenRouteService request failed', JSON.stringify(diagnostic));
        if (response.status >= 400 && response.status < 500
          && response.status !== 401 && response.status !== 403
          && response.status !== 408 && response.status !== 429) {
          throw routeError(422, `OpenRouteService odrzucił żądanie (HTTP ${response.status}). Sprawdź parametry routingu.`);
        }
        if (response.status === 401 || response.status === 403) {
          throw routeError(503, `OpenRouteService odrzucił klucz API lub uprawnienia (HTTP ${response.status}).`);
        }
        if (response.status === 408 || response.status === 504) {
          throw routeError(504, `OpenRouteService przekroczył czas obsługi żądania (HTTP ${response.status}).`);
        }
        if (response.status === 429) {
          throw routeError(429, 'Przekroczono limit zapytań OpenRouteService (HTTP 429).');
        }
        if (response.status >= 500) {
          throw routeError(502, `OpenRouteService jest chwilowo niedostępny (HTTP ${response.status}).`);
        }
        throw routeError(502, `OpenRouteService zwrócił nieoczekiwany status HTTP ${response.status}.`);
      }
      try {
        return await response.json();
      } catch {
        throw routeError(502, 'OpenRouteService zwrócił nieprawidłową odpowiedź.');
      }
    } catch (error) {
      if (error.statusCode) throw error;
      if (error.name === 'AbortError') throw routeError(504, 'Przekroczono czas oczekiwania na OpenRouteService.');
      throw routeError(502, 'Nie udało się połączyć z OpenRouteService.');
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async geocode(query, { countryCode } = {}) {
      if (typeof query !== 'string' || query.trim().length < 2 || query.trim().length > 200) {
        throw routeError(400, 'Wyszukiwany adres musi mieć od 2 do 200 znaków.');
      }
      if (countryCode !== undefined
        && (typeof countryCode !== 'string' || !/^[a-z]{3}$/i.test(countryCode))) {
        throw routeError(400, 'Kod kraju musi mieć trzy litery (ISO 3166-1 alpha-3), np. DEU.');
      }
      const url = new URL('search', `${geocoderBaseUrl.replace(/\/+$/, '')}/`);
      url.searchParams.set('text', query.trim());
      if (countryCode) url.searchParams.set('boundary.country', countryCode.toUpperCase());
      else {
        url.searchParams.set('focus.point.lat', '52.1');
        url.searchParams.set('focus.point.lon', '19.1');
      }
      url.searchParams.set('size', '5');
      const payload = await request(url, { method: 'GET' });
      if (!Array.isArray(payload.features)) {
        throw routeError(502, 'OpenRouteService zwrócił nieprawidłowe wyniki geokodowania.');
      }
      return payload.features.slice(0, 5).map(feature => {
        const coordinates = feature?.geometry?.coordinates;
        if (!Array.isArray(coordinates) || coordinates.length < 2) {
          throw routeError(502, 'OpenRouteService zwrócił nieprawidłowe współrzędne geokodowania.');
        }
        if (!Number.isFinite(coordinates[0]) || !Number.isFinite(coordinates[1])
          || coordinates[0] < -180 || coordinates[0] > 180
          || coordinates[1] < -90 || coordinates[1] > 90) {
          throw routeError(502, 'OpenRouteService zwrócił nieprawidłowe współrzędne geokodowania.');
        }
        const point = validatePoint({ lat: coordinates[1], lng: coordinates[0] }, 'geokodowania');
        const properties = feature?.properties;
        const label = properties?.label;
        if (typeof label !== 'string' || !label.trim()) {
          throw routeError(502, 'OpenRouteService zwrócił wynik geokodowania bez nazwy.');
        }
        const city = properties.locality || properties.localadmin || null;
        const region = properties.region || properties.county || null;
        const country = properties.country || null;
        return {
          label: label.trim(),
          city: typeof city === 'string' && city.trim() ? city.trim() : null,
          region: typeof region === 'string' && region.trim() ? region.trim() : null,
          country: typeof country === 'string' && country.trim() ? country.trim() : null,
          location: point,
        };
      });
    },

    async directions({ start, destination, preference = 'recommended', restrictions }) {
      const origin = validatePoint(start, 'początkowego');
      const target = validatePoint(destination, 'docelowego');
      if (!['recommended', 'shortest'].includes(preference)) {
        throw routeError(400, 'Kryterium trasy musi być recommended lub shortest.');
      }
      const vehicleRestrictions = validateRestrictions(restrictions);
      const options = { vehicle_type: 'hgv' };
      if (vehicleRestrictions && Object.keys(vehicleRestrictions).length) {
        options.profile_params = { restrictions: vehicleRestrictions };
      }
      const payload = await request(`${baseUrl}/v2/directions/driving-hgv/geojson`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          coordinates: [
            [origin.lng, origin.lat],
            [target.lng, target.lat],
          ],
          preference,
          options,
        }),
      });
      const feature = payload?.features?.[0];
      const geometry = validateGeometry(feature?.geometry?.coordinates);
      const distanceMeters = feature?.properties?.summary?.distance;
      const durationSeconds = feature?.properties?.summary?.duration;
      if (!Number.isFinite(distanceMeters) || distanceMeters <= 0
        || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        throw routeError(502, 'OpenRouteService nie zwrócił prawidłowych parametrów trasy.');
      }
      return {
        coordinates: geometry,
        distanceKm: distanceMeters / 1000,
        durationSeconds,
        durationMinutes: Math.ceil(durationSeconds / 60),
        attribution: typeof payload.metadata?.attribution === 'string'
          ? payload.metadata.attribution
          : 'OpenRouteService / HeiGIT',
      };
    },
  };
}

function createRouteCoordinator({ routeStore, routingService, now = Date.now, previewTtlMs = 10 * 60_000 }) {
  const previews = new Map();

  function getPreview(token) {
    const preview = previews.get(token);
    if (!preview || preview.expiresAt <= now()) {
      previews.delete(token);
      throw routeError(404, 'Podgląd trasy nie istnieje lub wygasł. Wyznacz trasę ponownie.');
    }
    return preview;
  }

  return {
    async locations(orderId) {
      const order = await routeStore.getOrderRoute(orderId);
      if (!order) throw routeError(404, 'Nie znaleziono zlecenia.');
      return order;
    },

    async geocode(query, options) {
      return routingService.geocode(query, options);
    },

    async preview(orderId, input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || input.confirmedLocations !== true) {
        throw routeError(400, 'Potwierdź lokalizacje załadunku i rozładunku przed wyznaczeniem trasy.');
      }
      const order = await routeStore.getOrderRoute(orderId);
      if (!order) throw routeError(404, 'Nie znaleziono zlecenia.');
      if (order.status !== 'in_progress') throw routeError(409, 'Nie można zmienić trasy zakończonego transportu.');
      const start = validatePoint(input.start, 'początkowego');
      const destination = validatePoint(input.destination, 'docelowego');
      const preference = input.preference === undefined ? 'recommended' : input.preference;
      const restrictions = validateRestrictions(input.restrictions);
      for (const [previewToken, pending] of previews) {
        if (pending.expiresAt <= now()) previews.delete(previewToken);
      }
      if (previews.size >= 256) throw routeError(429, 'Zbyt wiele oczekujących podglądów tras.');
      const result = await routingService.directions({ start, destination, preference, restrictions });
      const token = randomUUID();
      const expiresAt = now() + previewTtlMs;
      const preview = {
        token,
        expiresAt: new Date(expiresAt).toISOString(),
        kind: 'route',
        orderId: order.id,
        distanceKm: result.distanceKm,
        durationMinutes: result.durationMinutes,
        durationSeconds: result.durationSeconds,
        coordinates: result.coordinates,
        attribution: result.attribution,
      };
      previews.set(token, {
        expiresAt,
        orderInternalId: order.internalId,
        expectedRouteId: order.currentRoute?.id ?? null,
        expectedRouteData: order.currentRoute?.coordinates ?? null,
        route: result,
      });
      return preview;
    },

    async previewNewOrder(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || input.confirmedLocations !== true) {
        throw routeError(400, 'Wybierz i potwierdź miejsca załadunku oraz rozładunku.');
      }
      if (!Number.isSafeInteger(input.vehicleId) || input.vehicleId <= 0) {
        throw routeError(400, 'Wybierz dostępny pojazd.');
      }
      const startLabel = typeof input.startLabel === 'string' ? input.startLabel.trim() : '';
      const destinationLabel = typeof input.destinationLabel === 'string' ? input.destinationLabel.trim() : '';
      if (!startLabel || startLabel.length > 255 || !destinationLabel || destinationLabel.length > 255) {
        throw routeError(400, 'Potwierdź prawidłowe adresy załadunku i rozładunku.');
      }
      const start = validatePoint(input.start, 'początkowego');
      const destination = validatePoint(input.destination, 'docelowego');
      const preference = input.preference === undefined ? 'recommended' : input.preference;
      if (!['recommended', 'shortest'].includes(preference)) {
        throw routeError(400, 'Kryterium trasy musi być recommended lub shortest.');
      }
      const restrictions = validateRestrictions(input.restrictions);
      if (typeof routeStore.getAvailableVehicle !== 'function') {
        throw routeError(503, 'Nie można zweryfikować dostępności pojazdu.');
      }
      const vehicle = await routeStore.getAvailableVehicle(input.vehicleId);
      if (!vehicle) throw routeError(409, 'Wybrany pojazd nie jest już dostępny.');
      for (const [previewToken, pending] of previews) {
        if (pending.expiresAt <= now()) previews.delete(previewToken);
      }
      if (previews.size >= 256) throw routeError(429, 'Zbyt wiele oczekujących podglądów tras.');
      const result = await routingService.directions({ start, destination, preference, restrictions });
      const token = randomUUID();
      const expiresAt = now() + previewTtlMs;
      previews.set(token, {
        kind: 'new-order',
        expiresAt,
        vehicleId: input.vehicleId,
        start,
        destination,
        startLabel,
        destinationLabel,
        route: result,
      });
      return {
        token,
        expiresAt: new Date(expiresAt).toISOString(),
        vehicleId: input.vehicleId,
        start: { label: startLabel, location: start },
        destination: { label: destinationLabel, location: destination },
        distanceKm: result.distanceKm,
        durationMinutes: result.durationMinutes,
        durationSeconds: result.durationSeconds,
        coordinates: result.coordinates,
        attribution: result.attribution,
      };
    },

    consumeNewOrderPreview(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || typeof input.previewToken !== 'string' || !input.previewToken) {
        throw routeError(400, 'Wyznacz trasę przed utworzeniem zlecenia.');
      }
      const preview = getPreview(input.previewToken);
      if (preview.kind !== 'new-order') {
        throw routeError(409, 'Ten podgląd nie dotyczy nowego zlecenia.');
      }
      const start = validatePoint(input.start, 'początkowego');
      const destination = validatePoint(input.destination, 'docelowego');
      const startLabel = typeof input.startLabel === 'string' ? input.startLabel.trim() : '';
      const destinationLabel = typeof input.destinationLabel === 'string' ? input.destinationLabel.trim() : '';
      if (preview.vehicleId !== input.vehicleId
        || preview.start.lat !== start.lat || preview.start.lng !== start.lng
        || preview.destination.lat !== destination.lat || preview.destination.lng !== destination.lng
        || preview.startLabel !== startLabel || preview.destinationLabel !== destinationLabel) {
        throw routeError(409, 'Dane zlecenia lub pojazd zmieniły się po podglądzie. Wyznacz trasę ponownie.');
      }
      previews.delete(input.previewToken);
      return {
        coordinates: preview.route.coordinates,
        distanceKm: preview.route.distanceKm,
        durationMinutes: preview.route.durationMinutes,
      };
    },

    async confirm(token) {
      const preview = getPreview(token);
      if (preview.kind === 'new-order') {
        throw routeError(400, 'Podgląd nowego zlecenia należy zatwierdzić przez utworzenie zlecenia.');
      }
      const saved = await routeStore.saveRoute({
        orderInternalId: preview.orderInternalId,
        expectedRouteId: preview.expectedRouteId,
        expectedRouteData: preview.expectedRouteData,
        coordinates: preview.route.coordinates,
        distanceKm: preview.route.distanceKm,
        durationMinutes: preview.route.durationMinutes,
      });
      previews.delete(token);
      return saved;
    },
  };
}

module.exports = {
  createOpenRouteService,
  createRouteCoordinator,
  validatePoint,
  validateGeometry,
  validateRestrictions,
};
