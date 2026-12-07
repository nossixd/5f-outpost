const { evaluateDelay } = require('./delays');

function isoDate(value) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function coordinate(value, minimum, maximum, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < minimum || number > maximum) {
    throw new Error(`Nieprawidłowa współrzędna ${name} w danych floty.`);
  }
  return number;
}

function mapFleetRow(row) {
  const coordinates = Array.isArray(row.route_coordinates) && row.route_coordinates.length >= 2
    ? row.route_coordinates : null;
  const routeCoordinates = coordinates?.map(point => ({
    lat: coordinate(point.lat, -90, 90, 'trasy'),
    lng: coordinate(point.lng, -180, 180, 'trasy'),
  })) || null;
  const routeDistanceKm = row.route_distance_km === null || row.route_distance_km === undefined
    ? null : Number(row.route_distance_km);
  const routeDurationMinutes = row.route_duration_minutes === null || row.route_duration_minutes === undefined
    ? null : Number(row.route_duration_minutes);
  if (routeDistanceKm !== null && (!Number.isFinite(routeDistanceKm) || routeDistanceKm <= 0)) {
    throw new Error(`Nieprawidłowy dystans trasy pojazdu ${row.vehicle_id}.`);
  }
  if (routeDurationMinutes !== null && (!Number.isInteger(routeDurationMinutes) || routeDurationMinutes < 0)) {
    throw new Error(`Nieprawidłowy czas trasy pojazdu ${row.vehicle_id}.`);
  }

  const order = row.order_id === null || row.order_id === undefined ? null : evaluateDelay({
    id: row.order_id,
    route: row.order_route,
    plannedAt: isoDate(row.planned_at),
    eta: isoDate(row.eta),
    etaReliable: row.eta_reliable,
    decision: row.decision,
    decisionAt: isoDate(row.decision_at),
  }, 5);
  const startingPoint = routeCoordinates?.[0] ?? null;

  return {
    id: row.vehicle_id,
    vehicleId: row.vehicle_pk ?? null,
    registration: row.registration,
    brand: row.brand,
    model: row.model,
    driver: row.driver_name || null,
    location: {
      latitude: startingPoint?.lat ?? null,
      longitude: startingPoint?.lng ?? null,
      source: startingPoint ? 'simulated-route-start' : null,
    },
    route: row.route_pk === null || row.route_pk === undefined ? null : {
      id: row.route_id,
      orderId: row.route_order_pk,
      name: row.route_name || row.order_route || 'Trasa planowana',
      coordinates: routeCoordinates,
      distanceKm: routeDistanceKm,
      durationMinutes: routeDurationMinutes,
    },
    order: order ? {
      id: row.order_id,
      internalId: row.order_pk,
      activeOrderCount: Number(row.active_order_count ?? 1),
      route: row.order_route,
      status: row.order_status,
      delayStatus: order.status,
      delayMinutes: order.delayMinutes,
      plannedAt: order.plannedAt,
      eta: order.eta,
      etaReliable: order.etaReliable,
      decision: order.decision,
      decisionAt: order.decisionAt,
      notification: order.notification,
    } : null,
  };
}

function createFleetStore({
  pool: suppliedPool,
} = {}) {
  const getPool = () => suppliedPool || require('./database/db');
  return {
    async list() {
      const { rows } = await getPool().query(`
        SELECT COALESCE(v.legacy_vehicle_id, v.vehicle_id::text) AS vehicle_id,
               v.vehicle_id AS vehicle_pk,
               v.registration_number AS registration, v.brand, v.model,
               COALESCE(r.legacy_route_id, r.route_id::text) AS route_id,
               r.route_id AS route_pk, r.order_id AS route_order_pk,
               o.route AS route_name, r.route_data AS route_coordinates,
               r.planned_distance AS route_distance_km,
               r.planned_duration AS route_duration_minutes,
               NULLIF(d.driver_name, '') AS driver_name,
               COALESCE(o.legacy_order_id, o.order_id::text) AS order_id,
               o.order_id AS order_pk, o.active_order_count,
               o.route AS order_route, o.status AS order_status,
               o.planned_at, o.eta, o.eta_reliable, o.decision, o.decision_at
        FROM vehicle v
        LEFT JOIN LATERAL (
          SELECT o.order_id, o.legacy_order_id, o.driver_id, o.route, o.status, o.planned_at,
                 o.eta, o.eta_reliable, o.decision, o.decision_at, o.created_at,
                 COUNT(*) OVER () AS active_order_count
          FROM "order" o
          WHERE o.vehicle_id = v.vehicle_id AND o.status = 'in_progress'
          ORDER BY o.created_at DESC, o.order_id DESC
          LIMIT 1
        ) o ON true
        LEFT JOIN driver d ON d.driver_id = o.driver_id
        LEFT JOIN LATERAL (
          SELECT r.route_id, r.order_id, r.legacy_route_id, r.route_data,
                 r.planned_distance, r.planned_duration
          FROM route r
          WHERE r.order_id = o.order_id AND r.active = true
          ORDER BY r.created_at DESC, r.route_id DESC
          LIMIT 1
        ) r ON true
        WHERE v.active = true
        ORDER BY v.vehicle_id`);
      return rows.map(mapFleetRow);
    },
  };
}

module.exports = { createFleetStore, mapFleetRow };
