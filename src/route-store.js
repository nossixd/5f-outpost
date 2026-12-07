function routeConflict(message) {
  const error = new Error(message);
  error.statusCode = 409;
  return error;
}

function createRouteStore({ pool: suppliedPool } = {}) {
  const getPool = () => suppliedPool || require('./database/db');
  const orderPredicate = '(legacy_order_id = $1 OR (legacy_order_id IS NULL AND order_id::text = $1))';

  return {
    async getAvailableVehicle(vehicleId) {
      const { rows } = await getPool().query(`
        SELECT v.vehicle_id, COALESCE(v.legacy_vehicle_id, v.vehicle_id::text) AS public_vehicle_id,
               v.registration_number
        FROM vehicle v
        WHERE v.vehicle_id = $1 AND v.active = true
          AND NOT EXISTS (
            SELECT 1 FROM "order" o
            WHERE o.vehicle_id = v.vehicle_id AND o.status = 'in_progress'
          )
        LIMIT 1`, [vehicleId]);
      return rows[0] || null;
    },
    async getOrderRoute(orderId) {
      const pool = getPool();
      const { rows } = await pool.query(`
        SELECT order_id, COALESCE(legacy_order_id, order_id::text) AS public_order_id,
               pickup_address, delivery_address, route, status
        FROM "order"
        WHERE ${orderPredicate}
        ORDER BY order_id
        LIMIT 1`, [orderId]);
      if (!rows.length) return null;
      const order = rows[0];
      const activeRoute = await pool.query(`
        SELECT route_id, route_data
        FROM route
        WHERE order_id = $1 AND active = true
        ORDER BY created_at DESC, route_id DESC
        LIMIT 1`, [order.order_id]);
      const current = activeRoute.rows[0];
      return {
        internalId: order.order_id,
        id: order.public_order_id,
        route: order.route,
        pickupAddress: order.pickup_address,
        deliveryAddress: order.delivery_address,
        status: order.status,
        currentRoute: current ? {
          id: current.route_id,
          coordinates: Array.isArray(current.route_data) ? current.route_data : null,
        } : null,
      };
    },

    async saveRoute({ orderInternalId, expectedRouteId, expectedRouteData, coordinates, distanceKm, durationMinutes }) {
      const pool = getPool();
      const client = await pool.connect();
      let transactionOpen = false;
      try {
        await client.query('BEGIN');
        transactionOpen = true;
        const orderResult = await client.query(
          `SELECT order_id, status FROM "order" WHERE order_id = $1 FOR UPDATE`,
          [orderInternalId]);
        if (!orderResult.rows.length) {
          const error = new Error('Nie znaleziono zlecenia.');
          error.statusCode = 404;
          throw error;
        }
        if (orderResult.rows[0].status !== 'in_progress') {
          throw routeConflict('Nie można zmienić trasy zakończonego transportu.');
        }
        const routeResult = await client.query(`
          SELECT route_id, route_data
          FROM route
          WHERE order_id = $1 AND active = true
          ORDER BY created_at DESC, route_id DESC
          LIMIT 1
          FOR UPDATE`, [orderInternalId]);
        const current = routeResult.rows[0] || null;
        const currentId = current?.route_id ?? null;
        const currentData = current && Array.isArray(current.route_data) ? current.route_data : null;
        if (currentId !== expectedRouteId
          || JSON.stringify(currentData) !== JSON.stringify(expectedRouteData)) {
          throw routeConflict('Trasa została zmieniona po utworzeniu podglądu. Wyznacz ją ponownie.');
        }
        if (current) {
          await client.query('UPDATE route SET active = false WHERE route_id = $1', [current.route_id]);
        }
        const inserted = await client.query(`
          INSERT INTO route (order_id, planned_distance, planned_duration, route_data, active)
          VALUES ($1, $2, $3, $4::jsonb, true)
          RETURNING route_id, planned_distance, planned_duration, route_data, created_at`,
        [orderInternalId, distanceKm, durationMinutes, JSON.stringify(coordinates)]);
        await client.query('COMMIT');
        transactionOpen = false;
        return {
          id: inserted.rows[0].route_id,
          distanceKm: Number(inserted.rows[0].planned_distance),
          durationMinutes: inserted.rows[0].planned_duration,
          coordinates: inserted.rows[0].route_data,
          createdAt: inserted.rows[0].created_at,
        };
      } catch (error) {
        if (transactionOpen) await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

module.exports = { createRouteStore };
