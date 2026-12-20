const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../src/server');
const { createLogger } = require('../src/logger');
const { createMonitor } = require('../src/monitoring');
const { createAuth } = require('../src/auth');
const { createOAuthClient, createDemoProvider } = require('../src/oauth');
const { toHttpError, ValidationError } = require('../src/errors');
const { withRetry, createCircuitBreaker } = require('../src/resilience');

async function app(t, options = {}) {
  const logger = createLogger({ silent: true });
  const monitor = createMonitor({ logger, webhookUrl: null });
  const auth = createAuth({ logger, monitor, lockoutMs: 60_000 });
  await auth.ready();
  const oauth = createOAuthClient({ auth, logger });
  const server = createServer({
    mode: 'demo', logger, monitor, auth, oauth, oauthProvider: createDemoProvider({ logger }), allowSimulation: true, ...options,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email, password) => {
    const response = await fetch(`${base}/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
    });
    return { response, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  return { base, login, logger, monitor, auth };
}

test('uwierzytelnianie: bez sesji API zwraca 401, a strona główna przekierowuje do logowania', async t => {
  const { base } = await app(t);
  const api = await fetch(`${base}/api/delays`);
  assert.equal(api.status, 401);
  assert.equal((await api.json()).code, 'UNAUTHENTICATED');
  const page = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/login');
});

test('uwierzytelnianie: poprawne logowanie ustawia ciasteczko HttpOnly, złe hasło – 401 bez zdradzania kont', async t => {
  const { base, login } = await app(t);
  const bad = await login('dyspozytor@outpost.local', 'zlehaslo1');
  assert.equal(bad.response.status, 401);
  const unknown = await login('nieistnieje@outpost.local', 'zlehaslo1');
  assert.equal((await unknown.response.json()).error, (await bad.response.json()).error);
  const ok = await login('dyspozytor@outpost.local', 'Dyspozytor123!');
  assert.equal(ok.response.status, 200);
  assert.match(ok.response.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
  const me = await (await fetch(`${base}/api/me`, { headers: { cookie: ok.cookie } })).json();
  assert.equal(me.user.role, 'dispatcher');
  assert.equal(me.user.passwordHash, undefined);
});

test('autoryzacja: obserwator czyta dane, ale nie może ich zmieniać ani zarządzać kontami', async t => {
  const { base, login } = await app(t);
  const { cookie } = await login('obserwator@outpost.local', 'Obserwator123!');
  assert.equal((await fetch(`${base}/api/delays`, { headers: { cookie } })).status, 200);
  const patch = await fetch(`${base}/api/orders/TR-001`, {
    method: 'PATCH', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'approve' }),
  });
  assert.equal(patch.status, 403);
  assert.equal((await fetch(`${base}/api/users`, { headers: { cookie } })).status, 403);
  assert.equal((await fetch(`${base}/api/monitoring`, { headers: { cookie } })).status, 403);
});

test('autoryzacja: dyspozytor może zakończyć transport, a wylogowanie unieważnia sesję', async t => {
  const { base, login } = await app(t);
  const { cookie } = await login('dyspozytor@outpost.local', 'Dyspozytor123!');
  const done = await fetch(`${base}/api/orders/TR-001/complete`, {
    method: 'PATCH', headers: { cookie, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(done.status, 200);
  assert.equal((await done.json()).order.completedBy, 'Jan Kowalski');
  await fetch(`${base}/auth/logout`, { method: 'POST', headers: { cookie } });
  assert.equal((await fetch(`${base}/api/delays`, { headers: { cookie } })).status, 401);
});

test('bezpieczeństwo: blokada konta po 5 nieudanych próbach i alert monitoringu', async t => {
  const { login, monitor } = await app(t);
  const statuses = [];
  for (let i = 0; i < 6; i += 1) statuses.push((await login('admin@outpost.local', 'zlehaslo1')).response.status);
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
  const locked = await login('admin@outpost.local', 'Admin123!');
  assert.equal(locked.response.status, 429);
  assert.ok(Number(locked.response.headers.get('retry-after')) > 0);
  assert.ok(monitor.snapshot().alerts.active.some(alert => alert.rule === 'failed_logins'));
});

test('bezpieczeństwo: żądanie modyfikujące z obcego originu jest odrzucane (CSRF)', async t => {
  const { base, login } = await app(t);
  const { cookie } = await login('admin@outpost.local', 'Admin123!');
  const response = await fetch(`${base}/api/users`, {
    method: 'POST', headers: { cookie, Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 403);
});

test('użytkownicy: administrator dodaje konto, waliduje hasło i nie może odebrać sobie roli', async t => {
  const { base, login } = await app(t);
  const { cookie } = await login('admin@outpost.local', 'Admin123!');
  const headers = { cookie, 'Content-Type': 'application/json' };
  const weak = await fetch(`${base}/api/users`, { method: 'POST', headers, body: JSON.stringify({ email: 'a@b.pl', role: 'viewer', password: 'abc' }) });
  assert.equal(weak.status, 400);
  const created = await fetch(`${base}/api/users`, { method: 'POST', headers, body: JSON.stringify({ email: 'Ewa@Firma.pl', role: 'dispatcher', password: 'Haslo1234', firstName: 'Ewa' }) });
  assert.equal(created.status, 201);
  const { user } = await created.json();
  assert.equal(user.email, 'ewa@firma.pl');
  const duplicate = await fetch(`${base}/api/users`, { method: 'POST', headers, body: JSON.stringify({ email: 'ewa@firma.pl', role: 'viewer', password: 'Haslo1234' }) });
  assert.equal(duplicate.status, 409);
  const self = await fetch(`${base}/api/users/1`, { method: 'PATCH', headers, body: JSON.stringify({ role: 'viewer' }) });
  assert.equal(self.status, 409);
  const ewa = await login('ewa@firma.pl', 'Haslo1234');
  await fetch(`${base}/api/users/${user.id}`, { method: 'PATCH', headers, body: JSON.stringify({ active: false }) });
  assert.equal((await fetch(`${base}/api/me`, { headers: { cookie: ewa.cookie } })).status, 401);
});

test('OAuth 2.0: pełny przepływ Authorization Code + PKCE z dostawcą demonstracyjnym', async t => {
  const { base } = await app(t);
  const start = await fetch(`${base}/auth/oauth/demo/start`, { redirect: 'manual' });
  assert.equal(start.status, 302);
  const stateCookie = start.headers.get('set-cookie').split(';')[0];
  const authorizeUrl = new URL(start.headers.get('location'));
  assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(authorizeUrl.searchParams.get('state'));
  const consent = await fetch(authorizeUrl);
  assert.match(await consent.text(), /OUTPOST SSO/);
  const form = new URLSearchParams(authorizeUrl.searchParams);
  form.set('email', 'piotr@firma.pl'); form.set('name', 'Piotr Wiśniewski'); form.set('decision', 'allow');
  const decision = await fetch(`${base}/oauth-demo/authorize`, { method: 'POST', body: form, redirect: 'manual' });
  const callback = decision.headers.get('location');
  assert.match(callback, /\/auth\/oauth\/demo\/callback\?code=/);
  const done = await fetch(callback, { headers: { cookie: stateCookie }, redirect: 'manual' });
  assert.equal(done.headers.get('location'), '/');
  const session = done.headers.get('set-cookie').match(/outpost_session=[^;]+/)[0];
  const me = await (await fetch(`${base}/api/me`, { headers: { cookie: session } })).json();
  assert.deepEqual([me.user.email, me.user.role, me.user.providers], ['piotr@firma.pl', 'viewer', ['demo']]);
  // Ponowne użycie tego samego kodu/state jest odrzucane.
  const replay = await fetch(callback, { headers: { cookie: stateCookie }, redirect: 'manual' });
  assert.match(replay.headers.get('location'), /^\/login\?error=/);
});

test('OAuth 2.0: odmowa zgody wraca na stronę logowania z komunikatem', async t => {
  const { base } = await app(t);
  const start = await fetch(`${base}/auth/oauth/demo/start`, { redirect: 'manual' });
  const authorizeUrl = new URL(start.headers.get('location'));
  const form = new URLSearchParams(authorizeUrl.searchParams); form.set('decision', 'deny');
  const decision = await fetch(`${base}/oauth-demo/authorize`, { method: 'POST', body: form, redirect: 'manual' });
  const done = await fetch(decision.headers.get('location'), { headers: { cookie: start.headers.get('set-cookie').split(';')[0] }, redirect: 'manual' });
  assert.match(decodeURIComponent(done.headers.get('location')), /anulowane/);
});

test('obsługa wyjątków: błąd programistyczny → 500 z requestId, bez szczegółów; zalogowany ze stosem', async t => {
  const { base, login, logger } = await app(t);
  const { cookie } = await login('admin@outpost.local', 'Admin123!');
  const response = await fetch(`${base}/api/monitoring/simulate`, {
    method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'error' }),
  });
  assert.equal(response.status, 500);
  const body = await response.json();
  assert.equal(body.code, 'INTERNAL');
  assert.equal(body.requestId, response.headers.get('x-request-id'));
  assert.equal(JSON.stringify(body).includes('Symulowany'), false);
  const entry = logger.recent({ minLevel: 'error' }).find(item => item.event === 'http.error' && item.requestId === body.requestId);
  assert.match(entry.error.stack, /TypeError/);
});

test('obsługa wyjątków: mapowanie błędów bazy i aplikacji na kody HTTP', () => {
  assert.equal(toHttpError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })).status, 503);
  assert.equal(toHttpError(Object.assign(new Error('x'), { code: '23505' })).status, 409);
  assert.equal(toHttpError(new ValidationError('Złe dane')).body.error, 'Złe dane');
  assert.equal(toHttpError(new Error('tajne hasło')).body.error.includes('tajne'), false);
});

test('odtwarzanie po awarii: ponawianie z backoffem i wyłącznik obwodu', async () => {
  let calls = 0;
  const value = await withRetry(async () => { calls += 1; if (calls < 3) throw new Error('chwilowy'); return 'ok'; }, { retries: 2, wait: async () => {} });
  assert.deepEqual([value, calls], ['ok', 3]);
  await assert.rejects(withRetry(async () => { throw new Error('trwały'); }, { retries: 2, shouldRetry: () => false, wait: async () => {} }), /trwały/);

  let time = 0;
  const breaker = createCircuitBreaker({ name: 'test', failureThreshold: 2, resetTimeoutMs: 1000, now: () => time });
  const fail = () => breaker.exec(async () => { throw new Error('awaria'); });
  await assert.rejects(fail()); await assert.rejects(fail());
  assert.equal(breaker.status().state, 'open');
  await assert.rejects(breaker.exec(async () => 'nie wywołane'), { code: 'CIRCUIT_OPEN', statusCode: 503 });
  time = 1500;
  assert.equal(await breaker.exec(async () => 'działa'), 'działa');
  assert.equal(breaker.status().state, 'closed');
});

test('monitorowanie: alert wysokiego odsetka błędów, rozwiązanie i potwierdzenie', () => {
  const monitor = createMonitor({ webhookUrl: null });
  for (let i = 0; i < 4; i += 1) monitor.recordRequest({ method: 'GET', path: '/api/x', status: 500, durationMs: 10 });
  monitor.recordRequest({ method: 'GET', path: '/api/x', status: 200, durationMs: 10 });
  const alert = monitor.snapshot().alerts.active.find(item => item.rule === 'high_error_rate');
  assert.equal(alert.severity, 'critical');
  assert.equal(monitor.acknowledge(alert.id, 'admin@outpost.local').status, 'acknowledged');
  for (let i = 0; i < 30; i += 1) monitor.recordRequest({ method: 'GET', path: '/api/x', status: 200, durationMs: 10 });
  assert.equal(monitor.snapshot().alerts.history.find(item => item.id === alert.id).status, 'resolved');
  assert.match(monitor.prometheus(), /outpost_http_requests_total\{status="5xx"\} 4/);
});

test('monitorowanie: awaria zależności podnosi alert krytyczny, a /api/health zwraca 503', async t => {
  let up = false;
  const { base, monitor } = await app(t);
  monitor.registerCheck('postgres', async () => { if (!up) throw new Error('ECONNREFUSED'); return { status: 'up' }; });
  const down = await fetch(`${base}/api/health`);
  assert.equal(down.status, 503);
  assert.ok(monitor.snapshot().alerts.active.some(alert => alert.rule === 'dependency:postgres'));
  up = true;
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});

test('logowanie zdarzeń: format JSON i maskowanie danych wrażliwych', () => {
  const lines = [];
  const logger = createLogger({ output: { write: line => lines.push(line) } });
  logger.child({ requestId: 'abc' }).info('auth.test', { password: 'Sekret1', headers: { cookie: 'x', host: 'h' } });
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.event, 'auth.test');
  assert.equal(entry.requestId, 'abc');
  assert.equal(entry.password, '[REDACTED]');
  assert.equal(entry.headers.cookie, '[REDACTED]');
  assert.equal(entry.headers.host, 'h');
});
