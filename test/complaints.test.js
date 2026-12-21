const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createComplaintStore } = require('../src/complaints');
const { createServer } = require('../src/server');

class MemoryComplaintPool {
  constructor() {
    this.reports = [];
    this.events = [];
    this.nextReportId = 1;
    this.nextEventId = 1;
    this.orders = [
      {
        order_id: 7, legacy_order_id: 'TR-007', route: 'Warszawa → Kraków',
        pickup_address: 'Warszawa', delivery_address: 'Kraków',
        status: 'in_progress', client_id: 70, company_id: 99, recipient: 'Odbiorca A',
      },
      {
        order_id: 8, legacy_order_id: 'TR-008', route: 'Łódź → Poznań',
        pickup_address: 'Łódź', delivery_address: 'Poznań',
        status: 'completed', client_id: 80, company_id: 99, recipient: 'Odbiorca B',
      },
      {
        order_id: 9, legacy_order_id: 'TR-009', route: 'Gdańsk → Toruń',
        pickup_address: 'Gdańsk', delivery_address: 'Toruń',
        status: 'in_progress', client_id: null, company_id: 99, recipient: null,
      },
      {
        order_id: 10, legacy_order_id: 'TR-010', route: 'Wrocław → Opole',
        pickup_address: 'Wrocław', delivery_address: 'Opole',
        status: 'in_progress', client_id: 100, company_id: 100, recipient: 'Obcy odbiorca',
      },
    ];
  }

  async connect() {
    return { query: (sql, values) => this.query(sql, values), release() {} };
  }

  row(report) {
    const order = this.orders.find(item => item.order_id === report.order_id);
    return {
      ...report,
      created_by_name: 'Anna Pracownik',
      recipient_name: order?.recipient || null,
      order_number: order?.legacy_order_id,
      order_route: order?.route,
      closed_by_name: report.closed_by ? 'Anna Pracownik' : null,
    };
  }

  async query(sql, values = []) {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK)\s*$/i.test(sql)) return { rows: [], rowCount: 0 };
    if (sql.includes('SELECT company_id FROM "app_user"')) {
      const companyId = values[0] === 23 ? 99 : values[0] === 24 ? 100 : null;
      return { rows: companyId ? [{ company_id: companyId }] : [], rowCount: companyId ? 1 : 0 };
    }
    if (sql.includes('SELECT o.order_id, o.client_id')) {
      const order = this.orders.find(item => item.order_id === values[0]);
      if (order && values.length > 1 && order.company_id !== values[1]) {
        return { rows: [], rowCount: 0 };
      }
      return {
        rows: order ? [{ order_id: order.order_id, client_id: order.client_id }] : [],
        rowCount: order ? 1 : 0,
      };
    }
    if (sql.includes('INSERT INTO report_event')) {
      let event;
      if (sql.includes("'created'")) {
        event = {
          report_id: values[0], event_type: 'created', old_status: null,
          new_status: 'new', body: null, actor_user_id: values[1],
          actor_name: values[2], created_at: values[3],
        };
      } else if (sql.includes("'note_added'")) {
        event = {
          report_id: values[0], event_type: 'note_added', old_status: null,
          new_status: null, body: values[1], actor_user_id: values[2],
          actor_name: values[3], created_at: new Date(),
        };
      } else {
        event = {
          report_id: values[0], event_type: values[1], old_status: values[2],
          new_status: values[3], body: values[4], actor_user_id: values[5],
          actor_name: values[6], created_at: new Date(),
        };
      }
      event.event_id = this.nextEventId++;
      this.events.push(event);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO report (')) {
      const report = {
        report_id: this.nextReportId,
        ticket_number: `ZG-${String(this.nextReportId).padStart(3, '0')}`,
        order_id: values[0],
        created_by: values[1],
        report_type: values[2],
        description: values[3],
        status: 'new',
        recipient_id: values[4],
        title: values[5],
        priority: values[6],
        created_at: new Date(Date.now() + this.nextReportId),
        closed_at: null,
        closed_by: null,
        resolution_summary: null,
      };
      this.nextReportId += 1;
      this.reports.push(report);
      return { rows: [report], rowCount: 1 };
    }
    if (sql.includes('FROM report r JOIN "order" o') && sql.includes('FOR UPDATE OF r')) {
      const report = this.reports.find(item => item.ticket_number === values[0]);
      return {
        rows: report ? [{ report_id: report.report_id, status: report.status, company_id: 99 }] : [],
        rowCount: report ? 1 : 0,
      };
    }
    if (sql.includes("SET status = 'closed'")) {
      const report = this.reports.find(item => item.report_id === values[0]);
      Object.assign(report, {
        status: 'closed',
        resolution_summary: values[1],
        closed_at: new Date(),
        closed_by: values[2],
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('UPDATE report SET status = $2')) {
      const report = this.reports.find(item => item.report_id === values[0]);
      report.status = values[1];
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM report_event') && sql.includes('WHERE report_id = $1')) {
      const rows = this.events.filter(event => event.report_id === values[0])
        .sort((left, right) => left.created_at - right.created_at || left.event_id - right.event_id);
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('WHERE r.ticket_number = $1')) {
      const report = this.reports.find(item => item.ticket_number === values[0]);
      const order = report && this.orders.find(item => item.order_id === report.order_id);
      if (sql.includes('o.company_id = $2') && order?.company_id !== values[1]) {
        return { rows: [], rowCount: 0 };
      }
      const rows = report ? [this.row(report)] : [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('COUNT(*)::int AS count')) {
      const companyParameter = sql.match(/o\.company_id = \$(\d+)/);
      const company = companyParameter ? values[Number(companyParameter[1]) - 1] : null;
      const visible = this.reports.filter(report => {
        const order = this.orders.find(item => item.order_id === report.order_id);
        return company === null || order?.company_id === company;
      });
      const rows = [...new Set(visible.map(item => item.status))]
        .map(status => ({ status, count: visible.filter(item => item.status === status).length }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM "order" o') && sql.includes('AS recipient_id')) {
      const companyFilter = sql.match(/o\.company_id = \$(\d+)/);
      const company = companyFilter ? values[Number(companyFilter[1]) - 1] : null;
      const visibleOrders = this.orders.filter(order => company === null || order.company_id === company);
      return {
        rows: visibleOrders.map(order => ({
          order_id: order.order_id,
          order_number: order.legacy_order_id,
          route: order.route,
          pickup_address: order.pickup_address,
          delivery_address: order.delivery_address,
          status: order.status,
          recipient_id: order.client_id,
          recipient_name: order.recipient,
        })),
        rowCount: visibleOrders.length,
      };
    }
    if (sql.includes('FROM report r') && sql.includes('ORDER BY r.created_at')) {
      const positionParameter = sql.match(/POSITION\(\$(\d+)/);
      const statusParameter = sql.match(/r\.status = \$(\d+)/);
      const categoryParameter = sql.match(/r\.report_type = \$(\d+)/);
      const search = positionParameter ? values[Number(positionParameter[1]) - 1] : null;
      const status = statusParameter ? values[Number(statusParameter[1]) - 1] : null;
      const category = categoryParameter ? values[Number(categoryParameter[1]) - 1] : null;
      const companyParameter = sql.match(/o\.company_id = \$(\d+)/);
      const company = companyParameter ? values[Number(companyParameter[1]) - 1] : null;
      const rows = this.reports.filter(report => {
        const order = this.orders.find(item => item.order_id === report.order_id);
        const matchesSearch = !search || report.ticket_number.toLocaleLowerCase('pl-PL').includes(search)
          || order?.legacy_order_id.toLocaleLowerCase('pl-PL').includes(search);
        return matchesSearch && (!status || report.status === status)
          && (!category || report.report_type === category)
          && (company === null || order?.company_id === company);
      }).sort((left, right) => right.created_at - left.created_at)
        .map(report => this.row(report));
      return { rows, rowCount: rows.length };
    }
    throw new Error(`Nieoczekiwane zapytanie testowe: ${sql}`);
  }
}

async function listeningServer(t, options) {
  const server = createServer(options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

const actor = { role: 'customer_service', userId: 23, companyId: 99, displayName: 'Anna Pracownik' };
const payload = (orderId, overrides = {}) => ({
  orderId,
  recipientId: orderId === 7 ? 70 : orderId === 8 ? 80 : null,
  category: 'Opóźnienie dostawy',
  description: 'Odbiorca zgłasza opóźnienie dostawy.',
  ...overrides,
});

test('H3/H4 API: tworzenie, walidacja, filtrowanie, historia, notatki, status i zamknięcie', async t => {
  const pool = new MemoryComplaintPool();
  const store = createComplaintStore('postgres', { pool });
  const base = await listeningServer(t, {
    mode: 'postgres',
    complaintStore: store,
    authorizeCompletion: () => actor,
  });
  const post = (body, url = '/api/complaints') => fetch(`${base}${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  assert.equal((await post(payload(7, { category: '' }))).status, 400);
  assert.equal((await post(payload(7, { description: '   ' }))).status, 400);
  assert.equal((await post(payload(7, { recipientId: 80 }))).status, 400);
  assert.equal((await post(payload('TR-007'))).status, 400);
  assert.equal((await post(payload(10))).status, 409);
  assert.equal(pool.reports.length, 0);

  const createdResponse = await post(payload(7, { title: 'Opóźniona dostawa', priority: 'high' }));
  assert.equal(createdResponse.status, 201);
  const createdData = await createdResponse.json();
  assert.equal(createdData.id, 'ZG-001');
  assert.equal(createdData.complaint.status, 'new');
  assert.equal(createdData.complaint.order.id, 'TR-007');
  assert.equal(pool.reports[0].order_id, 7);
  assert.equal(createdData.complaint.recipient.name, 'Odbiorca A');
  assert.equal(createdData.complaint.createdBy, 'Anna Pracownik');
  assert.ok(Number.isFinite(Date.parse(createdData.complaint.createdAt)));
  assert.equal(createdData.complaint.history[0].author, 'Anna Pracownik');
  assert.equal(createdData.complaint.history[0].type, 'created');

  const secondResponse = await post(payload(8, {
    category: 'Awaria pojazdu',
    description: 'Pojazd wymaga sprawdzenia.',
  }));
  assert.equal(secondResponse.status, 201);
  assert.equal((await secondResponse.json()).id, 'ZG-002');

  const options = await (await fetch(`${base}/api/complaints/options`)).json();
  assert.equal(options.orders.length, 3);
  const activeOption = options.orders.find(item => item.number === 'TR-007');
  const completedOption = options.orders.find(item => item.number === 'TR-008');
  const noRecipientOption = options.orders.find(item => item.number === 'TR-009');
  assert.equal(activeOption.id, 7);
  assert.equal(activeOption.status, 'in_progress');
  assert.deepEqual(activeOption.recipient, { id: 70, name: 'Odbiorca A' });
  assert.equal(activeOption.pickupAddress, 'Warszawa');
  assert.equal(activeOption.deliveryAddress, 'Kraków');
  assert.equal(completedOption.status, 'completed');
  assert.equal(noRecipientOption.recipient, null);
  const emptyOptions = await createComplaintStore('postgres', {
    pool: Object.assign(new MemoryComplaintPool(), { orders: [] }),
  }).options(actor);
  assert.deepEqual(emptyOptions.orders, []);
  const emptyPool = Object.assign(new MemoryComplaintPool(), { orders: [] });
  const emptyBase = await listeningServer(t, {
    mode: 'postgres',
    complaintStore: createComplaintStore('postgres', { pool: emptyPool }),
    authorizeCompletion: () => actor,
  });
  const emptyOptionsResponse = await fetch(`${emptyBase}/api/complaints/options`);
  assert.equal(emptyOptionsResponse.status, 200);
  assert.deepEqual((await emptyOptionsResponse.json()).orders, []);
  const categoryFilter = await (await fetch(
    `${base}/api/complaints?status=new&category=${encodeURIComponent('Awaria pojazdu')}`,
  )).json();
  assert.deepEqual(categoryFilter.complaints.map(item => item.id), ['ZG-002']);
  const idSearch = await (await fetch(`${base}/api/complaints?query=ZG-001`)).json();
  assert.deepEqual(idSearch.complaints.map(item => item.id), ['ZG-001']);
  const resolvedCompany = await store.list({}, { role: 'dispatcher', userId: 23, displayName: 'Anna Pracownik' });
  assert.equal(resolvedCompany.counts.all, 2);
  const otherCompanyActor = { ...actor, userId: 24, companyId: 100, displayName: 'Inny Pracownik' };
  const otherCompany = await store.list({}, otherCompanyActor);
  assert.deepEqual(otherCompany.complaints, []);
  assert.equal(otherCompany.counts.all, 0);
  assert.equal(await store.get('ZG-001', otherCompanyActor), null);

  const matching = await (await fetch(`${base}/api/complaints?query=TR-007`)).json();
  assert.deepEqual(matching.complaints.map(item => item.id), ['ZG-001']);
  assert.equal(matching.complaints[0].category, 'Opóźnienie dostawy');
  assert.equal(matching.complaints[0].status, 'new');
  assert.equal(matching.counts.all, 2);

  const noRecipientResponse = await post(payload(9));
  assert.equal(noRecipientResponse.status, 201);
  const noRecipientComplaint = (await noRecipientResponse.json()).complaint;
  assert.equal(noRecipientComplaint.order.id, 'TR-009');
  assert.equal(noRecipientComplaint.recipient, null);
  assert.equal(pool.reports.at(-1).order_id, 9);
  assert.equal(pool.reports.at(-1).recipient_id, null);

  const started = await (await fetch(`${base}/api/complaints/ZG-001/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'in_progress' }),
  })).json();
  assert.equal(started.complaint.status, 'in_progress');
  assert.equal(started.complaint.history.at(-1).author, 'Anna Pracownik');
  assert.equal(started.complaint.history.at(-1).type, 'status_changed');
  assert.ok(Number.isFinite(Date.parse(started.complaint.history.at(-1).createdAt)));

  const noteResponse = await post({ text: 'Skontaktowano się z kierowcą.' }, '/api/complaints/ZG-001/notes');
  assert.equal(noteResponse.status, 200);
  const noted = await noteResponse.json();
  const noteEvent = noted.complaint.history.find(item => item.type === 'note_added');
  assert.equal(noteEvent.body, 'Skontaktowano się z kierowcą.');
  assert.equal(noteEvent.author, 'Anna Pracownik');
  assert.ok(Number.isFinite(Date.parse(noteEvent.createdAt)));

  const emptyClose = await fetch(`${base}/api/complaints/ZG-001/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'closed', summary: '   ' }),
  });
  assert.equal(emptyClose.status, 400);
  assert.equal(pool.reports[0].status, 'in_progress');

  const closedResponse = await fetch(`${base}/api/complaints/ZG-001/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'closed', summary: 'Dostawa zrealizowana po kontakcie z odbiorcą.' }),
  });
  assert.equal(closedResponse.status, 200);
  const closed = (await closedResponse.json()).complaint;
  assert.equal(closed.status, 'closed');
  assert.equal(closed.resolutionSummary, 'Dostawa zrealizowana po kontakcie z odbiorcą.');
  assert.equal(closed.closedBy, 'Anna Pracownik');
  assert.ok(Number.isFinite(Date.parse(closed.closedAt)));
  assert.equal(closed.history.at(-1).type, 'closed');
  assert.equal(closed.history.at(-1).author, 'Anna Pracownik');
  assert.deepEqual(closed.history.map(item => Date.parse(item.createdAt)),
    [...closed.history.map(item => Date.parse(item.createdAt))].sort((a, b) => a - b));

  const persisted = await createComplaintStore('postgres', { pool }).get('ZG-001');
  assert.equal(persisted.status, 'closed');
  assert.equal(persisted.history.length, 4);
  assert.equal(persisted.resolutionSummary, closed.resolutionSummary);

  const concurrentIds = await Promise.all([
    store.create(payload(7), actor),
    store.create(payload(7), actor),
  ]);
  assert.equal(new Set(concurrentIds).size, 2);
  assert.equal(pool.reports.length, 5);
});

test('H3/H4 API: odmawia dostępu bez uprawnionej tożsamości i nie zapisuje danych', async t => {
  const pool = new MemoryComplaintPool();
  const store = createComplaintStore('postgres', { pool });
  const denied = await listeningServer(t, {
    mode: 'postgres',
    complaintStore: store,
    authorizeCompletion: () => null,
  });
  assert.equal((await fetch(`${denied}/api/complaints`)).status, 403);
  assert.equal((await fetch(`${denied}/api/complaints`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload(7)),
  })).status, 403);
  assert.equal(pool.reports.length, 0);

  const wrongRole = await listeningServer(t, {
    mode: 'postgres',
    complaintStore: store,
    authorizeCompletion: () => ({ ...actor, role: 'driver' }),
  });
  assert.equal((await fetch(`${wrongRole}/api/complaints`)).status, 403);
});

test('widok zgłoszeń jest dynamiczny i zawiera funkcje H3 oraz H4', () => {
  const html = readFileSync('public/index.html', 'utf8');
  const script = readFileSync('public/complaints.js', 'utf8');
  const migration = readFileSync('src/database/migrations/006-complaints.sql', 'utf8');
  assert.match(html, /id="complaints-view"/);
  assert.match(html, /id="complaint-add"[^>]*>\+ Nowe zgłoszenie/);
  assert.match(html, /id="complaint-history"/);
  assert.equal([...html.matchAll(/<select id="complaint-order"/g)].length, 1);
  assert.doesNotMatch(html, /<select id="complaint-recipient"/);
  assert.match(html, /<input id="complaint-recipient"[^>]*readonly/);
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  const complaintIds = [...new Set([...script.matchAll(/complaintById\('([^']+)'\)/g)]
    .map(match => match[1]))];
  assert.deepEqual(complaintIds.filter(id => !htmlIds.has(id)), []);
  assert.match(script, /fetch\('\/api\/complaints'/);
  assert.match(script, /complaint-order-link/);
  assert.match(script, /Zamknij zgłoszenie/);
  assert.match(migration, /CREATE SEQUENCE IF NOT EXISTS report_ticket_number_seq/);
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS report_ticket_number_idx/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS report_event/);
});
