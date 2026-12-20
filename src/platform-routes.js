// Trasy „platformowe”: zdrowie, logowanie/wylogowanie, OAuth, użytkownicy,
// monitoring, zgłaszanie błędów z przeglądarki oraz strażnik uwierzytelniania.
// Zwraca true, jeżeli żądanie zostało obsłużone; false – przekazuje je dalej.
const { AppError, ValidationError, AuthenticationError, ForbiddenError, NotFoundError } = require('./errors');

const HTML_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const PUBLIC_ASSETS = new Set(['/login', '/login.js', '/style.css', '/favicon.ico']);

async function readBody(req, limit = 16_384) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > limit) throw new AppError(413, 'Zbyt duże żądanie.', { code: 'PAYLOAD_TOO_LARGE' });
  }
  return body;
}
async function readJson(req, limit) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new AppError(415, 'Wymagany format JSON.', { code: 'UNSUPPORTED_MEDIA' });
  let data;
  try { data = JSON.parse(await readBody(req, limit)); } catch (error) {
    if (error instanceof AppError) throw error;
    throw new ValidationError('Nieprawidłowy JSON.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ValidationError('Nieprawidłowe dane żądania.');
  return data;
}
async function readForm(req) {
  return new URLSearchParams(await readBody(req, 8192));
}
function redirect(res, location, cookies = []) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });
  res.end();
}
function html(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': HTML_CSP });
  res.end(body);
}
const clientIp = req => req.socket.remoteAddress || 'unknown';

async function handlePlatformRequest(req, res, url, send, ctx) {
  const { auth, oauth, oauthProvider, monitor, logger, isSameOriginRequest } = ctx;
  const { pathname } = url;
  const log = req.log || logger;

  // --- Zdrowie: publiczne (liveness/readiness dla load balancera lub supervisora) ---
  if (pathname === '/api/health' && req.method === 'GET') {
    const health = monitor ? await monitor.runChecks() : { status: 'ok', checks: {} };
    send(health.status === 'ok' ? 200 : 503, { ...health, mode: ctx.mode, time: new Date().toISOString() });
    return true;
  }

  if (!auth) return false; // Konta użytkowników wyłączone (np. w testach jednostkowych) – dawne zachowanie.

  const user = auth.userFromRequest(req);
  req.user = user;
  const mutating = !['GET', 'HEAD'].includes(req.method);
  if (mutating && (pathname.startsWith('/api/') || pathname.startsWith('/auth/')) && !isSameOriginRequest(req)) {
    throw new ForbiddenError('Żądanie musi pochodzić z tej aplikacji (ochrona CSRF).');
  }

  // --- Dostawca OAuth (demo) – serwer autoryzacji ---
  if (oauthProvider && pathname.startsWith('/oauth-demo/')) {
    if (pathname === '/oauth-demo/authorize' && req.method === 'GET') { html(res, 200, oauthProvider.authorizePage(url)); return true; }
    if (pathname === '/oauth-demo/authorize' && req.method === 'POST') {
      const result = oauthProvider.authorizeDecision(await readForm(req));
      if (result.html) html(res, 400, result.html);
      else redirect(res, result.location);
      return true;
    }
    if (pathname === '/oauth-demo/token' && req.method === 'POST') {
      const result = oauthProvider.token(await readForm(req));
      send(result.status, result.body);
      return true;
    }
    if (pathname === '/oauth-demo/userinfo' && req.method === 'GET') {
      const result = oauthProvider.userinfo(req.headers.authorization);
      send(result.status, result.body);
      return true;
    }
    throw new NotFoundError();
  }

  // --- Uwierzytelnianie ---
  if (pathname === '/auth/providers' && req.method === 'GET') {
    send(200, { providers: oauth ? oauth.providers() : [] });
    return true;
  }
  if (pathname === '/auth/login' && req.method === 'POST') {
    const body = await readJson(req, 4096);
    const result = await auth.login({ email: body.email, password: body.password }, { ip: clientIp(req) });
    send(200, { user: result.user }, { 'Set-Cookie': result.cookie });
    return true;
  }
  if (pathname === '/auth/logout' && req.method === 'POST') {
    send(200, { ok: true }, { 'Set-Cookie': auth.logout(req) });
    return true;
  }
  const oauthMatch = pathname.match(/^\/auth\/oauth\/([a-z]+)\/(start|callback)$/);
  if (oauthMatch && req.method === 'GET' && oauth) {
    const [, provider, step] = oauthMatch;
    try {
      if (step === 'start') {
        const { location, cookie } = oauth.start(provider, req);
        redirect(res, location, [cookie]);
      } else {
        const result = await oauth.callback(provider, req, url, clientIp(req));
        redirect(res, '/', [result.cookie, oauth.clearStateCookie()]);
      }
    } catch (error) {
      // Przepływ przeglądarkowy: zamiast JSON wracamy na stronę logowania z komunikatem.
      log.warn('oauth.failed', { provider, step, msg: error.message });
      redirect(res, `/login?error=${encodeURIComponent(error.statusCode && error.statusCode < 500 || error.code === 'UNAVAILABLE' ? error.message : 'Logowanie OAuth nie powiodło się.')}`, [oauth.clearStateCookie()]);
    }
    return true;
  }

  // --- Strażnik: strona główna i API wymagają sesji ---
  if (pathname === '/' && !user) { redirect(res, '/login'); return true; }
  if (pathname === '/login' && user) { redirect(res, '/'); return true; }
  if (PUBLIC_ASSETS.has(pathname) || !pathname.startsWith('/api/')) return false;
  if (!user) throw new AuthenticationError('Sesja wygasła lub nie jesteś zalogowany. Zaloguj się ponownie.');

  // --- Konto bieżącego użytkownika ---
  if (pathname === '/api/me' && req.method === 'GET') {
    send(200, { user: auth.publicUser(user) });
    return true;
  }
  if (pathname === '/api/me/password' && req.method === 'POST') {
    await auth.changePassword(user, await readJson(req, 4096));
    send(200, { ok: true });
    return true;
  }

  // --- Błędy JavaScript z przeglądarki (centralne logowanie frontendu) ---
  if (pathname === '/api/client-errors' && req.method === 'POST') {
    const body = await readJson(req, 8192);
    const text = value => (typeof value === 'string' ? value.slice(0, 1000) : undefined);
    log.error('client.error', {
      userId: user.id, message: text(body.message), source: text(body.source), stack: text(body.stack),
      page: text(body.page), kind: text(body.kind), userAgent: text(req.headers['user-agent']),
    });
    monitor?.recordEvent('client.error');
    send(202, { ok: true });
    return true;
  }

  // --- Administracja użytkownikami ---
  if (pathname === '/api/users' || pathname.startsWith('/api/users/')) {
    auth.requirePermission(user, 'users:manage');
    if (pathname === '/api/users' && req.method === 'GET') { send(200, { users: auth.listUsers(), roles: auth.roles }); return true; }
    if (pathname === '/api/users' && req.method === 'POST') { send(201, { user: await auth.createUser(await readJson(req, 4096), user) }); return true; }
    const match = pathname.match(/^\/api\/users\/(\d+)$/);
    if (match && req.method === 'PATCH') { send(200, { user: auth.updateUser(Number(match[1]), await readJson(req, 4096), user) }); return true; }
    throw new NotFoundError();
  }

  // --- Monitoring i alerty ---
  if (pathname === '/api/monitoring' || pathname.startsWith('/api/monitoring/') || pathname === '/api/metrics') {
    auth.requirePermission(user, 'monitoring:view');
    if (!monitor) throw new NotFoundError('Monitoring jest wyłączony.');
    if (pathname === '/api/metrics' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(monitor.prometheus());
      return true;
    }
    if (pathname === '/api/monitoring' && req.method === 'GET') {
      const level = ['debug', 'info', 'warn', 'error'].includes(url.searchParams.get('level')) ? url.searchParams.get('level') : 'info';
      send(200, {
        ...monitor.snapshot(),
        breakers: ctx.breakers ? ctx.breakers.map(breaker => breaker.status()) : [],
        sessions: auth.activeSessions(),
        logs: logger.recent({ limit: 80, minLevel: level }),
        simulationEnabled: ctx.allowSimulation,
      });
      return true;
    }
    const ack = pathname.match(/^\/api\/monitoring\/alerts\/([0-9a-f-]{36})\/ack$/);
    if (ack && req.method === 'POST') {
      const alert = monitor.acknowledge(ack[1], user.email);
      if (!alert) throw new NotFoundError('Nie znaleziono alertu.');
      send(200, { alert });
      return true;
    }
    if (pathname === '/api/monitoring/simulate' && req.method === 'POST') {
      if (!ctx.allowSimulation) throw new ForbiddenError('Symulacja awarii jest wyłączona (ALLOW_FAULT_SIMULATION).');
      const { type } = await readJson(req, 1024);
      log.warn('fault.simulated', { type, by: user.email });
      if (type === 'error') throw new TypeError('Symulowany błąd programistyczny (test obsługi wyjątków).');
      if (type === 'dependency') throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
      if (type === 'slow') { await new Promise(resolve => setTimeout(resolve, 2500)); send(200, { ok: true, delayedMs: 2500 }); return true; }
      if (type === 'crash') {
        // Niezłapany wyjątek poza obsługą żądania → proces kończy się kodem 1,
        // a supervisor (npm run start:supervised) uruchamia go ponownie.
        send(202, { ok: true, msg: 'Proces zostanie zatrzymany za 300 ms.' });
        setTimeout(() => { throw new Error('Symulowana krytyczna awaria procesu.'); }, 300);
        return true;
      }
      if (type === 'unhandled') {
        // Odrzucona obietnica bez obsługi – przechwyci ją globalny handler procesu (index.js).
        Promise.reject(new Error('Symulowane nieobsłużone odrzucenie obietnicy.'));
        send(202, { ok: true });
        return true;
      }
      throw new ValidationError('Nieznany typ symulacji. Dozwolone: error, dependency, slow, unhandled, crash.');
    }
    throw new NotFoundError();
  }

  // --- Autoryzacja pozostałych endpointów biznesowych wg roli ---
  auth.requirePermission(user, mutating ? 'operate' : 'read');
  return false;
}

module.exports = { handlePlatformRequest, readJson, readBody };
