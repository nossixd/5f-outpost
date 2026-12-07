const { evaluateDelay, timestamp } = require('./delays');
function approvalConflict() {
  const error = new Error('Nie można zatwierdzić opóźnienia bez wiarygodnej prognozy. Najpierw zaktualizuj ETA.');
  error.statusCode = 409; return error;
}
function completionConflict() {
  const error = new Error('Transport został już zakończony.');
  error.statusCode = 409;
  return error;
}
const initialOrders = [
  { id: 'TR-001', route: 'Warszawa → Kraków', plannedAt: '2026-11-02T14:00:00+01:00', eta: '2026-11-02T14:25:00+01:00', etaReliable: true, transportStatus: 'in_progress', completedAt: null, completedBy: null },
  { id: 'TR-002', route: 'Łódź → Poznań', plannedAt: '2026-11-02T15:00:00+01:00', eta: '2026-11-02T15:40:00+01:00', etaReliable: true, transportStatus: 'in_progress', completedAt: null, completedBy: null },
  { id: 'TR-003', route: 'Gdańsk → Toruń', plannedAt: '2026-11-02T16:00:00+01:00', eta: '2026-11-02T16:15:00+01:00', etaReliable: true, transportStatus: 'in_progress', completedAt: null, completedBy: null },
  { id: 'TR-004', route: 'Wrocław → Opole', plannedAt: '2026-11-02T17:00:00+01:00', eta: null, etaReliable: false, transportStatus: 'in_progress', completedAt: null, completedBy: null },
];
function mapDatabaseOrder(row) {
  return {
    id: row.id,
    route: row.route,
    plannedAt: row.planned_at?.toISOString() ?? null,
    eta: row.eta?.toISOString() ?? null,
    etaReliable: row.eta_reliable,
    decision: row.decision,
    decisionAt: row.decision_at?.toISOString() ?? null,
    transportStatus: row.status,
    completedAt: row.completed_at?.toISOString() ?? null,
    completedBy: row.completed_by ?? null,
  };
}
function asIsoString(value) {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function createOrderError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}
function requiredText(value, maxLength, label) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    throw createOrderError(400, `${label} jest wymagane (maksymalnie ${maxLength} znaków).`);
  }
  return value.trim();
}
function optionalId(value, label) {
  if (value == null || value === '') return null;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw createOrderError(400, `Nieprawidłowy identyfikator ${label}.`);
  }
  return value;
}
function validateNewOrderDraft(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw createOrderError(400, 'Nieprawidłowe dane zlecenia.');
  }
  const vehicleId = optionalId(input.vehicleId, 'pojazdu');
  if (!vehicleId) throw createOrderError(400, 'Wybierz pojazd.');
  const driverId = optionalId(input.driverId, 'kierowcy');
  const clientId = optionalId(input.clientId, 'klienta');
  const pickupAddress = requiredText(input.pickupAddress, 255, 'Miejsce załadunku');
  const deliveryAddress = requiredText(input.deliveryAddress, 255, 'Miejsce rozładunku');
  const startLabel = requiredText(input.startLabel, 255, 'Potwierdzone miejsce załadunku');
  const destinationLabel = requiredText(input.destinationLabel, 255, 'Potwierdzone miejsce rozładunku');
  if (pickupAddress !== startLabel || deliveryAddress !== destinationLabel) {
    throw createOrderError(409, 'Adresy zlecenia różnią się od lokalizacji użytych do podglądu trasy.');
  }
  if (typeof input.plannedAt !== 'string' || !Number.isFinite(timestamp(input.plannedAt))) {
    throw createOrderError(400, 'Podaj prawidłowy planowany termin ze strefą czasową.');
  }
  const notes = input.notes == null || input.notes === ''
    ? null : requiredText(input.notes, 2000, 'Uwagi');
  return {
    vehicleId,
    driverId,
    clientId,
    pickupAddress,
    deliveryAddress,
    startLabel,
    destinationLabel,
    plannedAt: input.plannedAt,
    notes,
  };
}
function validateNewOrderInput(input) {
  const draft = validateNewOrderDraft(input);
  const route = input.route;
  if (!route || typeof route !== 'object' || !Array.isArray(route.coordinates)
    || route.coordinates.length < 2 || route.coordinates.length > 20_000
    || !Number.isFinite(route.distanceKm) || route.distanceKm <= 0
    || !Number.isInteger(route.durationMinutes) || route.durationMinutes <= 0) {
    throw createOrderError(400, 'Brak prawidłowego podglądu trasy.');
  }
  const coordinates = route.coordinates.map((point, index) => {
    if (!point || typeof point !== 'object' || Array.isArray(point)
      || !Number.isFinite(point.lat) || point.lat < -90 || point.lat > 90
      || !Number.isFinite(point.lng) || point.lng < -180 || point.lng > 180) {
      throw createOrderError(400, `Nieprawidłowy punkt trasy (${index}).`);
    }
    return { lat: point.lat, lng: point.lng };
  });
  return {
    ...draft,
    route: {
      coordinates,
      distanceKm: route.distanceKm,
      durationMinutes: route.durationMinutes,
    },
  };
}
const managementOrderQuery = `
  SELECT COALESCE(o.legacy_order_id, o.order_id::text) AS id,
         o.order_id, o.route, o.pickup_address, o.delivery_address,
         o.created_at, o.planned_at, o.eta, o.eta_reliable, o.status,
         o.decision, o.decision_at, o.completed_at,
         c.name AS client_name, c.address AS client_address,
         COALESCE(NULLIF(BTRIM(d.driver_name), ''),
                  NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '')) AS driver_name,
         v.registration_number AS vehicle_registration, v.brand AS vehicle_brand,
         v.model AS vehicle_model, v.active AS vehicle_active,
         active_route.route_id AS active_route_id,
         active_route.legacy_route_id AS active_route_legacy_id,
         active_route.planned_distance AS active_route_distance,
         active_route.planned_duration AS active_route_duration,
         active_route.geometry_available AS active_route_geometry_available
  FROM "order" o
  LEFT JOIN client c ON c.client_id = o.client_id
  LEFT JOIN driver d ON d.driver_id = o.driver_id
  LEFT JOIN "app_user" u ON u.user_id = d.user_id
  LEFT JOIN vehicle v ON v.vehicle_id = o.vehicle_id
  LEFT JOIN LATERAL (
    SELECT r.route_id, r.legacy_route_id, r.planned_distance, r.planned_duration,
           CASE WHEN jsonb_typeof(r.route_data) = 'array'
             THEN jsonb_array_length(r.route_data) >= 2
             ELSE false
           END AS geometry_available
    FROM route r
    WHERE r.order_id = o.order_id AND r.active = true
    ORDER BY r.created_at DESC, r.route_id DESC
    LIMIT 1
  ) active_route ON true`;
function mapManagementOrder(row) {
  const hasActiveRoute = row.active_route_id != null;
  const geometryAvailable = row.active_route_geometry_available === true;
  return {
    id: row.id,
    route: row.route ?? null,
    pickupAddress: row.pickup_address ?? null,
    deliveryAddress: row.delivery_address ?? null,
    createdAt: asIsoString(row.created_at),
    plannedAt: asIsoString(row.planned_at),
    eta: asIsoString(row.eta),
    etaReliable: row.eta_reliable ?? null,
    status: row.status,
    decision: row.decision ?? null,
    decisionAt: asIsoString(row.decision_at),
    completedAt: asIsoString(row.completed_at),
    client: row.client_name ? { name: row.client_name, address: row.client_address ?? null } : null,
    driver: row.driver_name ?? null,
    vehicle: row.vehicle_registration ? {
      registration: row.vehicle_registration,
      brand: row.vehicle_brand ?? null,
      model: row.vehicle_model ?? null,
    } : null,
    activeRoute: hasActiveRoute ? {
      id: row.active_route_legacy_id ?? String(row.active_route_id),
      distanceKm: row.active_route_distance == null ? null : Number(row.active_route_distance),
      durationMinutes: row.active_route_duration == null ? null : Number(row.active_route_duration),
      geometryAvailable,
    } : null,
    canMonitorRoute: hasActiveRoute && geometryAvailable
      && row.status === 'in_progress' && row.vehicle_active === true,
    canViewRoute: hasActiveRoute && geometryAvailable,
  };
}
function createOrderStore(mode, { pool: suppliedPool } = {}) {
  const orders = structuredClone(initialOrders);
  const getPool = () => suppliedPool || require('./database/db');
  const orderIdPredicate = '(legacy_order_id = $1 OR (legacy_order_id IS NULL AND order_id::text = $1))';
  return {
    async listForManagement() {
      if (mode !== 'postgres') throw new Error('Lista zleceń wymaga DATA_SOURCE=postgres.');
      const { rows } = await getPool().query(
        `${managementOrderQuery}
         ORDER BY o.created_at DESC, o.order_id DESC`);
      return rows.map(mapManagementOrder);
    },
    async getForManagement(id) {
      if (mode !== 'postgres') throw new Error('Szczegóły zlecenia wymagają DATA_SOURCE=postgres.');
      const pool = getPool();
      const result = await pool.query(
        `${managementOrderQuery}
         WHERE (o.legacy_order_id = $1 OR (o.legacy_order_id IS NULL AND o.order_id::text = $1))`,
        [id]);
      if (!result.rowCount) return null;
      const order = mapManagementOrder(result.rows[0]);
      const history = await pool.query(
        `SELECT h.old_status, h.new_status, h.changed_at, h.description,
                NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS changed_by
         FROM order_status_history h
         LEFT JOIN "app_user" u ON u.user_id = h.changed_by
         WHERE h.order_id = $1
         ORDER BY h.changed_at DESC, h.history_id DESC`,
        [result.rows[0].order_id]);
      order.statusHistory = history.rows.map(entry => ({
        oldStatus: entry.old_status ?? null,
        newStatus: entry.new_status,
        changedAt: asIsoString(entry.changed_at),
        description: entry.description ?? null,
        changedBy: entry.changed_by ?? null,
      }));
      return order;
    },
    async getCreationOptions() {
      if (mode !== 'postgres') throw new Error('Dane formularza wymagają DATA_SOURCE=postgres.');
      const pool = getPool();
      const [vehicleResult, driverResult, clientResult] = await Promise.all([
        pool.query(`
          SELECT v.vehicle_id AS id, v.registration_number AS registration, v.brand, v.model,
                 v.active,
                 CASE
                   WHEN v.active = false THEN 'inactive'
                   WHEN active_orders.active_order_count > 0 THEN 'busy'
                   ELSE 'available'
                 END AS availability,
                 active_orders.active_order_count,
                 COALESCE(active_orders.active_order_ids, ARRAY[]::text[]) AS active_order_ids
          FROM vehicle v
          LEFT JOIN LATERAL (
            SELECT COUNT(*)::int AS active_order_count,
                   ARRAY_AGG(COALESCE(o.legacy_order_id, o.order_id::text) ORDER BY o.order_id)
                     AS active_order_ids
            FROM "order" o
            WHERE o.vehicle_id = v.vehicle_id AND o.status = 'in_progress'
          ) active_orders ON true
          ORDER BY v.registration_number, v.vehicle_id`),
        pool.query(`
          SELECT d.driver_id AS id,
                 COALESCE(NULLIF(BTRIM(d.driver_name), ''),
                          NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '')) AS name
          FROM driver d
          LEFT JOIN "app_user" u ON u.user_id = d.user_id
          WHERE NOT EXISTS (
            SELECT 1 FROM "order" o
            WHERE o.driver_id = d.driver_id AND o.status = 'in_progress'
          )
          ORDER BY name NULLS LAST, d.driver_id`),
        pool.query('SELECT client_id AS id, name, address FROM client ORDER BY name, client_id'),
      ]);
      return {
        vehicles: vehicleResult.rows,
        drivers: driverResult.rows,
        clients: clientResult.rows,
      };
    },
    async createWithRoute(input) {
      if (mode !== 'postgres') throw new Error('Tworzenie zleceń wymaga DATA_SOURCE=postgres.');
      const data = validateNewOrderInput(input);
      const pool = getPool();
      const client = await pool.connect();
      let transactionOpen = false;
      try {
        await client.query('BEGIN');
        transactionOpen = true;
        const vehicleResult = await client.query(`
          SELECT vehicle_id, company_id, registration_number, brand, model
          FROM vehicle
          WHERE vehicle_id = $1 AND active = true
          FOR UPDATE`, [data.vehicleId]);
        const vehicle = vehicleResult.rows[0];
        if (!vehicle) throw createOrderError(409, 'Wybrany pojazd nie jest dostępny.');
        const vehicleAssignment = await client.query(`
          SELECT 1 FROM "order"
          WHERE vehicle_id = $1 AND status = 'in_progress'
          LIMIT 1`, [data.vehicleId]);
        if (vehicleAssignment.rowCount) {
          throw createOrderError(409, 'Wybrany pojazd ma już transport w realizacji.');
        }

        let driver = null;
        if (data.driverId) {
          const driverResult = await client.query(`
            SELECT driver_id, company_id
            FROM driver
            WHERE driver_id = $1
            FOR UPDATE`, [data.driverId]);
          driver = driverResult.rows[0];
          if (!driver) throw createOrderError(409, 'Wybrany kierowca nie jest dostępny.');
          const driverAssignment = await client.query(`
            SELECT 1 FROM "order"
            WHERE driver_id = $1 AND status = 'in_progress'
            LIMIT 1`, [data.driverId]);
          if (driverAssignment.rowCount) {
            throw createOrderError(409, 'Wybrany kierowca ma już transport w realizacji.');
          }
        }

        let selectedClient = null;
        if (data.clientId) {
          const clientResult = await client.query(`
            SELECT client_id, company_id
            FROM client
            WHERE client_id = $1
            FOR KEY SHARE`, [data.clientId]);
          selectedClient = clientResult.rows[0];
          if (!selectedClient) throw createOrderError(409, 'Wybrany klient nie jest dostępny.');
        }
        const companyIds = [vehicle.company_id, driver?.company_id, selectedClient?.company_id]
          .filter(companyId => companyId != null).map(String);
        if (new Set(companyIds).size > 1) {
          throw createOrderError(409, 'Pojazd, kierowca i klient muszą należeć do tej samej firmy.');
        }
        const companyId = vehicle.company_id ?? driver?.company_id ?? selectedClient?.company_id ?? null;

        await client.query("SELECT pg_advisory_xact_lock(hashtext('outpost:order-number'))");
        const nextIdResult = await client.query(`
          SELECT (COALESCE(MAX(SUBSTRING(legacy_order_id FROM '^TR-([0-9]+)$')::numeric), 0) + 1)::text AS next_number
          FROM "order"
          WHERE legacy_order_id ~ '^TR-[0-9]+$'`);
        const orderId = `TR-${String(nextIdResult.rows[0].next_number).padStart(3, '0')}`;
        const routeName = `${data.pickupAddress} → ${data.deliveryAddress}`;
        const insertedOrder = await client.query(`
          INSERT INTO "order" (
            company_id, client_id, driver_id, vehicle_id,
            pickup_address, delivery_address, route, planned_at,
            eta, eta_reliable, status, legacy_order_id
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, false, 'in_progress', $9)
          RETURNING order_id, created_at`,
        [companyId, data.clientId, data.driverId, data.vehicleId,
          data.pickupAddress, data.deliveryAddress, routeName, data.plannedAt, orderId]);
        const internalOrderId = insertedOrder.rows[0].order_id;
        const description = data.notes
          ? `Zlecenie utworzone. Uwagi: ${data.notes}`
          : 'Zlecenie utworzone';
        await client.query(`
          INSERT INTO order_status_history (order_id, old_status, new_status, description)
          VALUES ($1, NULL, 'in_progress', $2)`,
        [internalOrderId, description]);
        const insertedRoute = await client.query(`
          INSERT INTO route (order_id, planned_distance, planned_duration, route_data, active)
          VALUES ($1, $2, $3, $4::jsonb, true)
          RETURNING route_id, created_at`,
        [internalOrderId, data.route.distanceKm, data.route.durationMinutes, JSON.stringify(data.route.coordinates)]);
        await client.query('COMMIT');
        transactionOpen = false;
        return {
          id: orderId,
          route: routeName,
          pickupAddress: data.pickupAddress,
          deliveryAddress: data.deliveryAddress,
          createdAt: asIsoString(insertedOrder.rows[0].created_at),
          plannedAt: asIsoString(data.plannedAt),
          eta: null,
          etaReliable: false,
          status: 'in_progress',
          client: selectedClient ? { id: data.clientId } : null,
          driver: data.driverId ? { id: data.driverId } : null,
          vehicle: {
            id: vehicle.vehicle_id,
            registration: vehicle.registration_number,
            brand: vehicle.brand,
            model: vehicle.model,
          },
          activeRoute: {
            id: String(insertedRoute.rows[0].route_id),
            distanceKm: data.route.distanceKm,
            durationMinutes: data.route.durationMinutes,
            geometryAvailable: true,
          },
          canMonitorRoute: true,
        };
      } catch (error) {
        if (transactionOpen) await client.query('ROLLBACK');
        if (error.code === '23505' && error.constraint === 'order_legacy_order_id_key') {
          throw createOrderError(409, 'Nie udało się przydzielić unikalnego numeru. Spróbuj ponownie.');
        }
        throw error;
      } finally {
        client.release();
      }
    },
    async list() {
      if (mode === 'demo') return structuredClone(orders);
      const { rows } = await getPool().query(
        `SELECT COALESCE(legacy_order_id, order_id::text) AS id, route, planned_at, eta,
                eta_reliable, decision, decision_at, status, completed_at, completed_by
         FROM "order" ORDER BY order_id`);
      return rows.map(mapDatabaseOrder);
    },
    async update(id, action, eta) {
      if (mode === 'demo') {
        const order = orders.find(order => order.id === id);
        if (!order) return false;
        if (action === 'approve' && evaluateDelay(order, 5).status !== 'at_risk') throw approvalConflict();
        if (action === 'reschedule') Object.assign(order, { eta, etaReliable: true, decision: null, decisionAt: null });
        else Object.assign(order, { decision: action === 'approve' ? 'approved' : 'rejected', decisionAt: new Date().toISOString(), etaReliable: action === 'approve' });
        return true;
      }
      const pool = getPool();
      if (action === 'approve') {
        const result = await pool.query(
          `UPDATE "order" SET decision = 'approved', decision_at = CURRENT_TIMESTAMP
           WHERE ${orderIdPredicate} AND eta_reliable = true AND decision IS DISTINCT FROM 'rejected'
           AND eta > planned_at + INTERVAL '5 minutes'`, [id]);
        if (result.rowCount > 0) return true;
        const existing = await pool.query(`SELECT order_id FROM "order" WHERE ${orderIdPredicate}`, [id]);
        if (!existing.rowCount) return false;
        throw approvalConflict();
      }
      const result = action === 'reschedule'
        ? await pool.query(`UPDATE "order" SET eta = $2, eta_reliable = true, decision = NULL, decision_at = NULL WHERE ${orderIdPredicate}`, [id, eta])
        : await pool.query(`UPDATE "order" SET decision = 'rejected', decision_at = CURRENT_TIMESTAMP, eta_reliable = false WHERE ${orderIdPredicate}`, [id]);
      return result.rowCount > 0;
    },
    async complete(id, completedBy = null, changedBy = null) {
      if (mode === 'demo') {
        const order = orders.find(item => item.id === id);
        if (!order) return null;
        if (order.transportStatus === 'completed') throw completionConflict();
        order.transportStatus = 'completed';
        order.completedAt = new Date().toISOString();
        order.completedBy = completedBy;
        return structuredClone(order);
      }

      const pool = getPool();
      const result = await pool.query(
        `WITH updated AS (
         UPDATE "order"
         SET status = 'completed', completed_at = CURRENT_TIMESTAMP, completed_by = $2
         WHERE ${orderIdPredicate} AND status = 'in_progress'
         RETURNING order_id, COALESCE(legacy_order_id, order_id::text) AS id, route,
                   planned_at, eta, eta_reliable, decision, decision_at, status,
                   completed_at, completed_by
         ), history AS (
           INSERT INTO order_status_history (
             order_id, changed_by, old_status, new_status, changed_at, description
           )
           SELECT order_id, $3, 'in_progress', 'completed', completed_at,
                  'Transport zakończony przez ' || $2
           FROM updated
           RETURNING history_id
         )
         SELECT updated.* FROM updated JOIN history ON true`,
        [id, completedBy, changedBy]);
      if (result.rowCount) return mapDatabaseOrder(result.rows[0]);

      const existing = await pool.query(`SELECT status FROM "order" WHERE ${orderIdPredicate}`, [id]);
      if (!existing.rowCount) return null;
      throw completionConflict();
    },
  };
}
module.exports = { createOrderStore, validateNewOrderDraft };
