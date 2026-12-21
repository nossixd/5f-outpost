const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
require('dotenv').config();
const { createServer } = require('../src/server');
const { createComplaintStore } = require('../src/complaints');

const connectionString = process.env.TEST_DATABASE_URL;
const migration006 = readFileSync(path.join(__dirname, '../src/database/migrations/006-complaints.sql'), 'utf8');

async function openIsolatedTestPool() {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString });
  try {
    const { rows } = await pool.query('SELECT current_database() AS database_name');
    if (!/^outpost_test(?:_|$)/.test(rows[0].database_name)) {
      throw new Error('TEST_DATABASE_URL musi wskazywać wyłącznie dedykowaną bazę outpost_test.');
    }
  } catch (error) {
    await pool.end();
    throw error;
  }
  return pool;
}

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('PostgreSQL: H3/H4, historia, unikalne numery i autoryzacja w outpost_test', {
  skip: connectionString ? false : 'Ustaw TEST_DATABASE_URL na bazę outpost_test.',
}, async t => {
  const pool = await openIsolatedTestPool();
  let companyId;
  let clientId;
  let otherClientId;
  let userId;
  const orderIds = [];
  t.after(async () => {
    for (const orderId of orderIds) await pool.query('DELETE FROM "order" WHERE order_id = $1', [orderId]);
    if (clientId) await pool.query('DELETE FROM client WHERE client_id = $1', [clientId]);
    if (otherClientId) await pool.query('DELETE FROM client WHERE client_id = $1', [otherClientId]);
    if (userId) await pool.query('DELETE FROM "app_user" WHERE user_id = $1', [userId]);
    if (companyId) await pool.query('DELETE FROM company WHERE company_id = $1', [companyId]);
    await pool.end();
  });

  const prerequisite = await pool.query(`
    SELECT to_regclass('public.report') AS report,
           to_regclass('public."order"') AS orders,
           to_regclass('public.client') AS clients,
           to_regclass('public."app_user"') AS users`);
  if (Object.values(prerequisite.rows[0]).some(value => !value)) {
    t.skip('Najpierw przygotuj schemat ERD 005 w outpost_test.');
    return;
  }
  await pool.query(migration006);
  await pool.query(migration006);

  const unique = randomUUID();
  companyId = (await pool.query(
    'INSERT INTO company (name) VALUES ($1) RETURNING company_id', [`Test complaints ${unique}`],
  )).rows[0].company_id;
  clientId = (await pool.query(
    'INSERT INTO client (company_id, name) VALUES ($1, $2) RETURNING client_id',
    [companyId, `Odbiorca ${unique}`],
  )).rows[0].client_id;
  otherClientId = (await pool.query(
    'INSERT INTO client (company_id, name) VALUES ($1, $2) RETURNING client_id',
    [companyId, `Inny odbiorca ${unique}`],
  )).rows[0].client_id;
  userId = (await pool.query(`
    INSERT INTO "app_user" (company_id, email, first_name, last_name, role)
    VALUES ($1, $2, 'Test', 'Pracownik', 'customer_service')
    RETURNING user_id`, [companyId, `complaints-${unique}@example.invalid`])).rows[0].user_id;

  async function createOrder(recipientId, suffix, status = 'in_progress') {
    const number = `TR-TEST-${unique}-${suffix}`;
    const pickupAddress = `Załadunek ${suffix}`;
    const deliveryAddress = `Rozładunek ${suffix}`;
    const result = await pool.query(`
      INSERT INTO "order" (
        company_id, client_id, route, pickup_address, delivery_address, status, legacy_order_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING order_id`,
    [companyId, recipientId, `${pickupAddress} → ${deliveryAddress}`,
      pickupAddress, deliveryAddress, status, number]);
    orderIds.push(result.rows[0].order_id);
    return { id: result.rows[0].order_id, number };
  }

  const firstOrder = await createOrder(clientId, 'A');
  const secondOrder = await createOrder(otherClientId, 'B', 'completed');
  const noRecipientOrder = await createOrder(null, 'C');
  const server = createServer({
    mode: 'postgres',
    complaintStore: createComplaintStore('postgres', { pool }),
    authorizeCompletion: () => ({
      role: 'customer_service', userId, companyId, displayName: 'Test Pracownik',
    }),
  });
  const base = await listen(t, server);
  const create = (order, recipient, description) => fetch(`${base}/api/complaints`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orderId: order.id,
      recipientId: recipient,
      category: 'Opóźnienie dostawy',
      description,
    }),
  });

  assert.equal((await create(firstOrder, otherClientId, 'Nieprawidłowy odbiorca')).status, 400);
  assert.equal((await create(firstOrder, clientId, '')).status, 400);
  assert.equal((await create(firstOrder, clientId, '   ')).status, 400);
  const createdResponse = await create(firstOrder, clientId, 'Testowa dostawa jest opóźniona.');
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.match(created.id, /^ZG-[0-9]{3,}$/);
  assert.equal(created.complaint.order.id, firstOrder.number);
  assert.equal(created.complaint.recipient.id, clientId);
  assert.equal(created.complaint.status, 'new');
  assert.equal(created.complaint.createdBy, 'Test Pracownik');
  assert.ok(Number.isFinite(Date.parse(created.complaint.createdAt)));

  const concurrent = await Promise.all([
    create(firstOrder, clientId, 'Zgłoszenie równoległe pierwsze.'),
    create(firstOrder, clientId, 'Zgłoszenie równoległe drugie.'),
  ]);
  assert.deepEqual(concurrent.map(response => response.status), [201, 201]);
  const concurrentIds = await Promise.all(concurrent.map(async response => (await response.json()).id));
  assert.equal(new Set([created.id, ...concurrentIds]).size, 3);

  const optionsResponse = await fetch(`${base}/api/complaints/options`);
  assert.equal(optionsResponse.status, 200);
  const options = await optionsResponse.json();
  assert.equal(options.orders.length, 3);
  const activeOption = options.orders.find(order => order.number === firstOrder.number);
  const completedOption = options.orders.find(order => order.number === secondOrder.number);
  const noRecipientOption = options.orders.find(order => order.number === noRecipientOrder.number);
  assert.equal(activeOption.id, firstOrder.id);
  assert.equal(activeOption.status, 'in_progress');
  assert.equal(activeOption.pickupAddress, 'Załadunek A');
  assert.equal(activeOption.deliveryAddress, 'Rozładunek A');
  assert.equal(activeOption.recipient.id, clientId);
  assert.equal(completedOption.status, 'completed');
  assert.equal(completedOption.recipient.id, otherClientId);
  assert.equal(noRecipientOption.recipient, null);

  const unrelated = await create(secondOrder, otherClientId, 'Zgłoszenie innego transportu.');
  assert.equal(unrelated.status, 201);
  const noRecipientResponse = await create(noRecipientOrder, null, 'Zgłoszenie bez przypisanego odbiorcy.');
  assert.equal(noRecipientResponse.status, 201);
  const noRecipient = await noRecipientResponse.json();
  assert.equal(noRecipient.complaint.recipient, null);
  const savedNoRecipient = await pool.query(`
    SELECT order_id, recipient_id FROM report WHERE ticket_number = $1`, [noRecipient.id]);
  assert.equal(savedNoRecipient.rows[0].order_id, noRecipientOrder.id);
  assert.equal(savedNoRecipient.rows[0].recipient_id, null);

  const search = await (await fetch(
    `${base}/api/complaints?query=${encodeURIComponent(firstOrder.number)}`,
  )).json();
  assert.equal(search.complaints.length, 3);
  assert.ok(search.complaints.every(item => item.order.id === firstOrder.number));
  assert.ok(search.complaints.every(item => item.category === 'Opóźnienie dostawy' && item.status === 'new'));

  const startedResponse = await fetch(`${base}/api/complaints/${created.id}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'in_progress' }),
  });
  assert.equal(startedResponse.status, 200);
  const notedResponse = await fetch(`${base}/api/complaints/${created.id}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Skontaktowano się z kierowcą.' }),
  });
  assert.equal(notedResponse.status, 200);
  const note = (await notedResponse.json()).complaint.history.find(item => item.type === 'note_added');
  assert.equal(note.author, 'Test Pracownik');
  assert.ok(Number.isFinite(Date.parse(note.createdAt)));

  const emptyClose = await fetch(`${base}/api/complaints/${created.id}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'closed', summary: '' }),
  });
  assert.equal(emptyClose.status, 400);
  const closedResponse = await fetch(`${base}/api/complaints/${created.id}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'closed', summary: 'Odbiorca otrzymał towar po aktualizacji terminu.' }),
  });
  assert.equal(closedResponse.status, 200);
  const closed = (await closedResponse.json()).complaint;
  assert.equal(closed.status, 'closed');
  assert.equal(closed.closedBy, 'Test Pracownik');
  assert.ok(closed.closedAt);
  assert.equal(closed.history.at(-1).type, 'closed');
  assert.ok(closed.history.every((item, index, history) => index === 0
    || Date.parse(history[index - 1].createdAt) <= Date.parse(item.createdAt)));
  const refreshed = await createComplaintStore('postgres', { pool }).get(created.id);
  assert.equal(refreshed.status, 'closed');
  assert.equal(refreshed.history.length, 4);

  const deniedServer = createServer({
    mode: 'postgres',
    complaintStore: createComplaintStore('postgres', { pool }),
    authorizeCompletion: () => null,
  });
  const deniedBase = await listen(t, deniedServer);
  assert.equal((await fetch(`${deniedBase}/api/complaints`)).status, 403);
  assert.equal((await fetch(`${deniedBase}/api/complaints`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orderId: firstOrder.id,
      recipientId: clientId,
      category: 'Inne',
      description: 'Nie może zostać zapisane.',
    }),
  })).status, 403);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM report WHERE order_id = $1',
    [orderIds[0]])).rows[0].count, 3);
});
