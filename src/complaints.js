const categories = [
  'Opóźnienie dostawy',
  'Awaria pojazdu',
  'Problem z załadunkiem',
  'Problem z rozładunkiem',
  'Uszkodzenie towaru',
  'Problem z dokumentami',
  'Inne',
];
const statuses = ['new', 'in_progress', 'closed'];
const priorities = ['low', 'normal', 'high', 'urgent'];

function complaintError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function requiredText(value, maxLength, label) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    throw complaintError(400, `${label} jest wymagane (maksymalnie ${maxLength} znaków).`);
  }
  return value.trim();
}

function optionalText(value, maxLength, label) {
  if (value === null || value === undefined || value === '') return null;
  return requiredText(value, maxLength, label);
}

function validateCreate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw complaintError(400, 'Nieprawidłowe dane zgłoszenia.');
  }
  if (!Number.isSafeInteger(input.orderId) || input.orderId <= 0) {
    throw complaintError(400, 'Wybierz prawidłowe zlecenie transportowe.');
  }
  const recipientId = input.recipientId ?? null;
  if (recipientId !== null && (!Number.isSafeInteger(recipientId) || recipientId <= 0)) {
    throw complaintError(400, 'Nieprawidłowy odbiorca powiązany ze zleceniem.');
  }
  if (!categories.includes(input.category)) throw complaintError(400, 'Wybierz prawidłową kategorię zgłoszenia.');
  const description = requiredText(input.description, 4000, 'Opis problemu');
  const title = optionalText(input.title, 200, 'Tytuł');
  const priority = input.priority === null || input.priority === undefined || input.priority === ''
    ? null : input.priority;
  if (priority !== null && !priorities.includes(priority)) {
    throw complaintError(400, 'Wybierz prawidłowy priorytet.');
  }
  return { orderId: input.orderId, recipientId, category: input.category, description, title, priority };
}

function validActor(actor) {
  const role = actor?.role;
  if (!['dispatcher', 'customer_service'].includes(role)) {
    throw complaintError(403, 'Brak uprawnienia do obsługi zgłoszeń.');
  }
  const displayName = typeof actor.displayName === 'string'
    && actor.displayName.trim().length > 0
    && actor.displayName.trim().length <= 256
    && !/[\u0000-\u001f\u007f]/.test(actor.displayName)
    ? actor.displayName.trim()
    : null;
  const userIdText = typeof actor.userId === 'string'
    && actor.userId.trim().length > 0 && actor.userId.trim().length <= 256
    && !/[\u0000-\u001f\u007f]/.test(actor.userId)
    ? actor.userId.trim()
    : null;
  const numericUserId = typeof actor.userId === 'string' && /^\d+$/.test(actor.userId)
    ? Number(actor.userId) : actor.userId;
  const actorUserId = Number.isSafeInteger(numericUserId) && numericUserId > 0 ? numericUserId : null;
  const actorName = displayName || userIdText || (actorUserId ? `Użytkownik ${actorUserId}` : null);
  if (!actorName) throw complaintError(403, 'Brak tożsamości uwierzytelnionego użytkownika.');
  if (actor.companyId !== null && actor.companyId !== undefined
    && (!Number.isSafeInteger(actor.companyId) || actor.companyId <= 0)) {
    throw complaintError(403, 'Nieprawidłowa firma użytkownika.');
  }
  return {
    actorUserId,
    actorName,
    companyId: actor.companyId ?? null,
    demo: actorUserId === null && (actor.userId === null || actor.userId === undefined) && role === 'dispatcher'
      && displayName === 'Dyspozytor demonstracyjny',
  };
}

async function actorCompanyId(db, actorData) {
  if (actorData.actorUserId !== null) {
    const result = await db.query('SELECT company_id FROM "app_user" WHERE user_id = $1',
      [actorData.actorUserId]);
    if (!result.rowCount) throw complaintError(403, 'Nie znaleziono uwierzytelnionego użytkownika.');
    if (actorData.companyId !== null && result.rows[0].company_id !== actorData.companyId) {
      throw complaintError(403, 'Firma principalu nie zgadza się z kontem użytkownika.');
    }
    return result.rows[0].company_id;
  }
  if (actorData.companyId !== null) return actorData.companyId;
  if (actorData.demo) return null;
  throw complaintError(403, 'Brak uprawnienia do zleceń firmy użytkownika.');
}

function iso(value) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapComplaint(row) {
  return {
    id: row.ticket_number,
    category: row.report_type,
    description: row.description,
    title: row.title ?? null,
    priority: row.priority ?? null,
    status: row.status,
    createdAt: iso(row.created_at),
    createdBy: row.created_by_name || row.created_by_label || null,
    recipient: row.recipient_name ? { id: row.recipient_id, name: row.recipient_name } : null,
    order: row.order_id === null || row.order_id === undefined
      ? null : { id: row.order_number, route: row.order_route },
    resolutionSummary: row.resolution_summary ?? null,
    closedAt: row.closed_at ? iso(row.closed_at) : null,
    closedBy: row.closed_by_name ?? row.closed_by_label ?? null,
  };
}

const complaintSelect = `
  SELECT r.report_id, r.order_id, r.ticket_number, r.report_type, r.description, r.title,
         r.priority, r.status, r.created_at, r.created_by, r.recipient_id,
         r.resolution_summary, r.closed_at, r.closed_by,
         COALESCE(NULLIF(BTRIM(CONCAT_WS(' ', created_user.first_name, created_user.last_name)), ''),
                  CASE WHEN r.created_by IS NOT NULL THEN 'Użytkownik ' || r.created_by::text END,
                  created_event.actor_name) AS created_by_name,
         recipient.name AS recipient_name,
         COALESCE(o.legacy_order_id, o.order_id::text) AS order_number,
         o.route AS order_route,
         COALESCE(NULLIF(BTRIM(CONCAT_WS(' ', closed_user.first_name, closed_user.last_name)), ''),
                  CASE WHEN r.closed_by IS NOT NULL THEN 'Użytkownik ' || r.closed_by::text END,
                  closed_event.actor_name) AS closed_by_name
  FROM report r
  JOIN "order" o ON o.order_id = r.order_id
  LEFT JOIN client recipient ON recipient.client_id = r.recipient_id
  LEFT JOIN "app_user" created_user ON created_user.user_id = r.created_by
  LEFT JOIN "app_user" closed_user ON closed_user.user_id = r.closed_by
  LEFT JOIN LATERAL (
    SELECT event.actor_name FROM report_event event
    WHERE event.report_id = r.report_id AND event.event_type = 'created'
    ORDER BY event.event_id LIMIT 1
  ) created_event ON true
  LEFT JOIN LATERAL (
    SELECT event.actor_name FROM report_event event
    WHERE event.report_id = r.report_id AND event.event_type = 'closed'
    ORDER BY event.event_id DESC LIMIT 1
  ) closed_event ON true`;

function createComplaintStore(mode, { pool: suppliedPool } = {}) {
  const getPool = () => suppliedPool || require('./database/db');
  return {
    async list({ query = '', status = 'all', category = 'all' } = {}, actor) {
      if (mode !== 'postgres') throw complaintError(503, 'Zgłoszenia wymagają DATA_SOURCE=postgres.');
      const pool = getPool();
      const actorData = actor ? validActor(actor) : null;
      const companyId = actorData ? await actorCompanyId(pool, actorData) : null;
      const filters = [];
      const values = [];
      if (companyId !== null) {
        values.push(companyId);
        filters.push(`o.company_id = $${values.length}`);
      }
      if (query) {
        values.push(query.toLocaleLowerCase('pl-PL'));
        filters.push(`(POSITION($${values.length} IN LOWER(r.ticket_number)) > 0
          OR POSITION($${values.length} IN LOWER(COALESCE(o.legacy_order_id, o.order_id::text))) > 0)`);
      }
      if (status !== 'all') {
        values.push(status);
        filters.push(`r.status = $${values.length}`);
      }
      if (category !== 'all') {
        values.push(category);
        filters.push(`r.report_type = $${values.length}`);
      }
      const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
      const { rows } = await pool.query(
        `${complaintSelect} ${where} ORDER BY r.created_at DESC, r.report_id DESC`, values);
      const countResult = companyId === null
        ? await pool.query(`
          SELECT status, COUNT(*)::int AS count
          FROM report
          GROUP BY status`)
        : await pool.query(`
          SELECT r.status, COUNT(*)::int AS count
          FROM report r
          JOIN "order" o ON o.order_id = r.order_id
          WHERE o.company_id = $1
          GROUP BY r.status`, [companyId]);
      const counts = { all: 0, new: 0, in_progress: 0, closed: 0 };
      for (const row of countResult.rows) {
        if (statuses.includes(row.status)) counts[row.status] = Number(row.count);
        counts.all += Number(row.count);
      }
      return { complaints: rows.map(mapComplaint), counts };
    },
    async options(actor) {
      if (mode !== 'postgres') throw complaintError(503, 'Zlecenia i odbiorcy wymagają DATA_SOURCE=postgres.');
      const pool = getPool();
      const actorData = actor ? validActor(actor) : null;
      const companyId = actorData ? await actorCompanyId(pool, actorData) : null;
      const companyFilter = companyId === null ? '' : 'WHERE o.company_id = $1';
      const { rows } = await pool.query(`
        SELECT o.order_id, COALESCE(o.legacy_order_id, o.order_id::text) AS order_number,
               o.route, o.pickup_address, o.delivery_address, o.status,
               c.client_id AS recipient_id, c.name AS recipient_name
        FROM "order" o
        LEFT JOIN client c ON c.client_id = o.client_id
        ${companyFilter}
        ORDER BY o.created_at DESC, o.order_id DESC`,
      companyId === null ? [] : [companyId]);
      return {
        orders: rows.map(row => ({
          id: row.order_id,
          number: row.order_number,
          route: row.route,
          pickupAddress: row.pickup_address,
          deliveryAddress: row.delivery_address,
          status: row.status,
          recipient: row.recipient_id === null ? null : { id: row.recipient_id, name: row.recipient_name },
        })),
        categories,
        priorities,
      };
    },
    async get(ticketNumber, actor) {
      if (mode !== 'postgres') throw complaintError(503, 'Zgłoszenia wymagają DATA_SOURCE=postgres.');
      const pool = getPool();
      const actorData = actor ? validActor(actor) : null;
      const companyId = actorData ? await actorCompanyId(pool, actorData) : null;
      const companyFilter = companyId === null ? '' : ' AND o.company_id = $2';
      const values = companyId === null ? [ticketNumber] : [ticketNumber, companyId];
      const result = await pool.query(
        `${complaintSelect} WHERE r.ticket_number = $1${companyFilter}`, values);
      if (!result.rowCount) return null;
      const complaint = mapComplaint(result.rows[0]);
      const history = await pool.query(`
        SELECT event_type, old_status, new_status, body, actor_name, created_at
        FROM report_event
        WHERE report_id = $1
        ORDER BY created_at ASC, event_id ASC`, [result.rows[0].report_id]);
      complaint.history = history.rows.map(event => ({
        type: event.event_type,
        oldStatus: event.old_status ?? null,
        newStatus: event.new_status ?? null,
        body: event.body ?? null,
        author: event.actor_name,
        createdAt: iso(event.created_at),
      }));
      return complaint;
    },
    async create(input, actor) {
      if (mode !== 'postgres') throw complaintError(503, 'Tworzenie zgłoszeń wymaga DATA_SOURCE=postgres.');
      const data = validateCreate(input);
      const actorData = validActor(actor);
      const { actorUserId, actorName } = actorData;
      const client = await getPool().connect();
      let transactionOpen = false;
      try {
        await client.query('BEGIN');
        transactionOpen = true;
        const companyId = await actorCompanyId(client, actorData);
        const companyFilter = companyId === null ? '' : ' AND o.company_id = $2';
        const orderResult = await client.query(`
          SELECT o.order_id, o.client_id
          FROM "order" o
          WHERE o.order_id = $1
          ${companyFilter}
          FOR KEY SHARE OF o`, companyId === null ? [data.orderId] : [data.orderId, companyId]);
        const order = orderResult.rows[0];
        if (!order) throw complaintError(409, 'Nie znaleziono zlecenia lub brak do niego dostępu.');
        if (data.recipientId !== null && order.client_id !== data.recipientId) {
          throw complaintError(400, 'Wybrany odbiorca nie jest przypisany do tego zlecenia.');
        }
        const inserted = await client.query(`
          INSERT INTO report (
            order_id, created_by, report_type, description, status, recipient_id, title, priority
          )
          VALUES ($1, $2, $3, $4, 'new', $5, $6, $7)
          RETURNING report_id, ticket_number, created_at`,
        [order.order_id, actorUserId, data.category, data.description,
          order.client_id, data.title, data.priority]);
        const report = inserted.rows[0];
        await client.query(`
          INSERT INTO report_event (report_id, event_type, new_status, actor_user_id, actor_name, created_at)
          VALUES ($1, 'created', 'new', $2, $3, $4)`,
        [report.report_id, actorUserId, actorName, report.created_at]);
        await client.query('COMMIT');
        transactionOpen = false;
        return report.ticket_number;
      } catch (error) {
        if (transactionOpen) await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    async addNote(ticketNumber, text, actor) {
      if (mode !== 'postgres') throw complaintError(503, 'Notatki wymagają DATA_SOURCE=postgres.');
      const body = requiredText(text, 4000, 'Treść notatki');
      const client = await getPool().connect();
      let transactionOpen = false;
      try {
        await client.query('BEGIN');
        transactionOpen = true;
        const actorData = validActor(actor);
        const { actorUserId, actorName } = actorData;
        const companyId = await actorCompanyId(client, actorData);
        const result = await client.query(`
          SELECT r.report_id, r.status, o.company_id
          FROM report r JOIN "order" o ON o.order_id = r.order_id
          WHERE r.ticket_number = $1 FOR UPDATE OF r`, [ticketNumber]);
        const report = result.rows[0];
        if (!report) throw complaintError(404, 'Nie znaleziono zgłoszenia.');
        if (companyId !== null && report.company_id !== companyId) {
          throw complaintError(404, 'Nie znaleziono zgłoszenia.');
        }
        if (report.status === 'closed') throw complaintError(409, 'Nie można dodać notatki do zamkniętego zgłoszenia.');
        await client.query(`
          INSERT INTO report_event (report_id, event_type, body, actor_user_id, actor_name)
          VALUES ($1, 'note_added', $2, $3, $4)`,
        [report.report_id, body, actorUserId, actorName]);
        await client.query('COMMIT');
        transactionOpen = false;
      } catch (error) {
        if (transactionOpen) await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    async updateStatus(ticketNumber, nextStatus, summary, actor) {
      if (mode !== 'postgres') throw complaintError(503, 'Zmiana statusu wymaga DATA_SOURCE=postgres.');
      if (!statuses.includes(nextStatus) || nextStatus === 'new') {
        throw complaintError(400, 'Nieprawidłowy status docelowy.');
      }
      const resolution = nextStatus === 'closed' ? requiredText(summary, 4000, 'Podsumowanie rozwiązania') : null;
      const client = await getPool().connect();
      let transactionOpen = false;
      try {
        await client.query('BEGIN');
        transactionOpen = true;
        const actorData = validActor(actor);
        const { actorUserId, actorName } = actorData;
        const companyId = await actorCompanyId(client, actorData);
        const result = await client.query(`
          SELECT r.report_id, r.status, o.company_id
          FROM report r JOIN "order" o ON o.order_id = r.order_id
          WHERE r.ticket_number = $1 FOR UPDATE OF r`, [ticketNumber]);
        const report = result.rows[0];
        if (!report) throw complaintError(404, 'Nie znaleziono zgłoszenia.');
        if (companyId !== null && report.company_id !== companyId) {
          throw complaintError(404, 'Nie znaleziono zgłoszenia.');
        }
        const allowed = report.status === 'new' && nextStatus === 'in_progress'
          || report.status === 'in_progress' && nextStatus === 'closed';
        if (!allowed) throw complaintError(409, 'Niedozwolona zmiana statusu zgłoszenia.');
        if (nextStatus === 'closed') {
          await client.query(`
            UPDATE report
            SET status = 'closed', resolution_summary = $2, closed_at = CURRENT_TIMESTAMP, closed_by = $3
            WHERE report_id = $1`, [report.report_id, resolution, actorUserId]);
        } else {
          await client.query(`UPDATE report SET status = $2 WHERE report_id = $1`,
            [report.report_id, nextStatus]);
        }
        await client.query(`
          INSERT INTO report_event (
            report_id, event_type, old_status, new_status, body, actor_user_id, actor_name
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [report.report_id, nextStatus === 'closed' ? 'closed' : 'status_changed',
          report.status, nextStatus, resolution, actorUserId, actorName]);
        await client.query('COMMIT');
        transactionOpen = false;
      } catch (error) {
        if (transactionOpen) await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

module.exports = { createComplaintStore, categories, statuses, priorities, validActor };
