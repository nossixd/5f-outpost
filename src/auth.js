// Użytkownicy, uwierzytelnianie (hasło + sesja w ciasteczku HttpOnly) i autoryzacja (role).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const {
  ValidationError, AuthenticationError, ForbiddenError, NotFoundError, ConflictError, RateLimitError,
} = require('./errors');

const scrypt = promisify(crypto.scrypt);
const SESSION_COOKIE = 'outpost_session';

const ROLES = {
  admin: { label: 'Administrator', permissions: ['read', 'operate', 'users:manage', 'monitoring:view'] },
  dispatcher: { label: 'Dyspozytor', permissions: ['read', 'operate'] },
  viewer: { label: 'Obserwator', permissions: ['read'] },
};

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}
async function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.startsWith('scrypt$')) return false;
  const [, salt, expected] = stored.split('$');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), 64);
  const expectedBuffer = Buffer.from(expected, 'base64');
  return expectedBuffer.length === actual.length && crypto.timingSafeEqual(expectedBuffer, actual);
}
function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128
    || !/[A-Za-ząćęłńóśźż]/.test(password) || !/\d/.test(password)) {
    throw new ValidationError('Hasło musi mieć 8–128 znaków oraz zawierać literę i cyfrę.');
  }
  return password;
}
function normalizeEmail(email) {
  if (typeof email !== 'string') throw new ValidationError('Podaj adres e-mail.');
  const value = email.trim().toLowerCase();
  if (value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new ValidationError('Nieprawidłowy adres e-mail.');
  return value;
}
function cleanName(value, label) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || value.trim().length > 100 || /[\u0000-\u001f\u007f<>]/.test(value)) {
    throw new ValidationError(`Nieprawidłowe pole: ${label}.`);
  }
  return value.trim();
}
function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName,
    displayName: [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email,
    role: user.role, roleLabel: ROLES[user.role]?.label || user.role,
    permissions: ROLES[user.role]?.permissions || [],
    active: user.active, providers: Object.keys(user.identities || {}),
    hasPassword: Boolean(user.passwordHash),
    createdAt: user.createdAt, lastLoginAt: user.lastLoginAt,
  };
}

/** Magazyn użytkowników w pamięci z opcjonalnym zapisem do pliku JSON. */
function createUserStore({ file = null, logger } = {}) {
  let users = [];
  let nextId = 1;
  if (file && fs.existsSync(file)) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      users = Array.isArray(data.users) ? data.users : [];
      nextId = Math.max(0, ...users.map(user => user.id)) + 1;
    } catch (error) {
      logger?.error('users.load_failed', { file, error });
    }
  }
  function persist() {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ users }, null, 2), { mode: 0o600 });
      fs.renameSync(temporary, file); // zapis atomowy – brak uszkodzonego pliku po awarii
    } catch (error) {
      logger?.error('users.persist_failed', { file, error });
    }
  }
  return {
    all: () => users.slice(),
    count: () => users.length,
    findById: id => users.find(user => user.id === id) || null,
    findByEmail: email => users.find(user => user.email === email) || null,
    findByIdentity: (provider, subject) => users.find(user => user.identities?.[provider] === subject) || null,
    insert(data) {
      const user = { id: nextId++, identities: {}, active: true, createdAt: new Date().toISOString(), lastLoginAt: null, ...data };
      users.push(user);
      persist();
      return user;
    },
    update(id, changes) {
      const user = users.find(item => item.id === id);
      if (!user) return null;
      Object.assign(user, changes);
      persist();
      return user;
    },
  };
}

function parseCookies(header = '') {
  const cookies = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index > 0) {
      try { cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim()); } catch { /* pomiń */ }
    }
  }
  return cookies;
}
function serializeCookie(name, value, { maxAge, secure = false, path: cookiePath = '/', sameSite = 'Lax' } = {}) {
  return [`${name}=${encodeURIComponent(value)}`, `Path=${cookiePath}`, 'HttpOnly', `SameSite=${sameSite}`,
    ...(maxAge !== undefined ? [`Max-Age=${maxAge}`] : []), ...(secure ? ['Secure'] : [])].join('; ');
}

function createAuth({
  logger,
  monitor,
  usersFile = null,
  seedUsers = true,
  sessionTtlMs = 8 * 60 * 60_000,
  idleTimeoutMs = 60 * 60_000,
  maxFailedAttempts = 5,
  lockoutMs = 5 * 60_000,
  secureCookies = false,
  now = Date.now,
} = {}) {
  const store = createUserStore({ file: usersFile, logger });
  const sessions = new Map(); // sha256(token) → sesja
  const failures = new Map(); // e-mail lub IP → { count, lockedUntil, first }
  let ready = Promise.resolve();

  if (seedUsers && store.count() === 0) {
    const seeds = [
      { email: 'admin@outpost.local', firstName: 'Anna', lastName: 'Administrator', role: 'admin', password: process.env.ADMIN_PASSWORD || 'Admin123!' },
      { email: 'dyspozytor@outpost.local', firstName: 'Jan', lastName: 'Kowalski', role: 'dispatcher', password: 'Dyspozytor123!' },
      { email: 'obserwator@outpost.local', firstName: 'Ola', lastName: 'Nowak', role: 'viewer', password: 'Obserwator123!' },
    ];
    ready = (async () => {
      for (const { password, ...user } of seeds) store.insert({ ...user, passwordHash: await hashPassword(password) });
    })().then(() => logger?.info('users.seeded', { count: seeds.length }));
  }

  const sessionKey = token => crypto.createHash('sha256').update(token).digest('hex');

  function createSession(user, { method, ip }) {
    const token = crypto.randomBytes(32).toString('base64url');
    const created = now();
    sessions.set(sessionKey(token), { userId: user.id, createdAt: created, lastSeenAt: created, method, ip });
    store.update(user.id, { lastLoginAt: new Date(created).toISOString() });
    logger?.info('auth.login_succeeded', { userId: user.id, email: user.email, method, ip });
    monitor?.recordEvent('auth.login_succeeded');
    return {
      token,
      cookie: serializeCookie(SESSION_COOKIE, token, { maxAge: Math.floor(sessionTtlMs / 1000), secure: secureCookies }),
    };
  }

  function sessionFromRequest(req) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token) return null;
    const key = sessionKey(token);
    const session = sessions.get(key);
    if (!session) return null;
    const current = now();
    if (current - session.createdAt > sessionTtlMs || current - session.lastSeenAt > idleTimeoutMs) {
      sessions.delete(key);
      logger?.info('auth.session_expired', { userId: session.userId });
      return null;
    }
    const user = store.findById(session.userId);
    if (!user || !user.active) {
      sessions.delete(key);
      return null;
    }
    session.lastSeenAt = current;
    return { key, session, user };
  }

  function checkLock(key) {
    const entry = failures.get(key);
    if (entry?.lockedUntil && entry.lockedUntil > now()) {
      throw new RateLimitError('Zbyt wiele nieudanych prób logowania. Konto zostało tymczasowo zablokowane.', {
        retryAfterSeconds: Math.ceil((entry.lockedUntil - now()) / 1000),
      });
    }
  }
  function registerFailure(key, limit = maxFailedAttempts) {
    const entry = failures.get(key) || { count: 0, first: now(), lockedUntil: 0 };
    if (now() - entry.first > lockoutMs) Object.assign(entry, { count: 0, first: now() });
    entry.count += 1;
    if (entry.count >= limit) {
      entry.lockedUntil = now() + lockoutMs;
      entry.count = 0;
      entry.first = now();
      logger?.warn('auth.account_locked', { key, lockSeconds: lockoutMs / 1000 });
    }
    failures.set(key, entry);
  }

  async function login({ email, password }, { ip }) {
    await ready;
    let normalized;
    try { normalized = normalizeEmail(email); } catch { normalized = String(email || '').slice(0, 100); }
    checkLock(`email:${normalized}`);
    checkLock(`ip:${ip}`);
    const user = store.findByEmail(normalized);
    const ok = user && user.active && typeof password === 'string' && await verifyPassword(password, user.passwordHash);
    if (!ok) {
      registerFailure(`email:${normalized}`);
      registerFailure(`ip:${ip}`, maxFailedAttempts * 4); // limit na adres IP jest luźniejszy (wiele kont za NAT)
      const reason = !user ? 'unknown_user' : !user.active ? 'disabled' : 'bad_password';
      logger?.warn('auth.login_failed', { email: normalized, ip, reason });
      monitor?.recordEvent('auth.login_failed');
      // Jednakowy komunikat – nie zdradzamy, czy konto istnieje.
      throw new AuthenticationError('Nieprawidłowy e-mail lub hasło.');
    }
    failures.delete(`email:${normalized}`);
    const session = createSession(user, { method: 'password', ip });
    return { user: publicUser(user), ...session };
  }

  /** Logowanie po udanym przepływie OAuth (tożsamość potwierdzona przez dostawcę). */
  async function loginWithIdentity({ provider, subject, email, name }, { ip, autoRegister = true, defaultRole = 'viewer' }) {
    await ready;
    let user = store.findByIdentity(provider, subject);
    const normalized = email ? normalizeEmail(email) : null;
    if (!user && normalized) {
      user = store.findByEmail(normalized);
      if (user) {
        store.update(user.id, { identities: { ...user.identities, [provider]: subject } });
        logger?.info('auth.identity_linked', { userId: user.id, provider });
      }
    }
    if (!user) {
      if (!autoRegister || !normalized) {
        logger?.warn('auth.oauth_rejected', { provider, email: normalized, reason: 'no_account' });
        throw new ForbiddenError('Brak konta OUTPOST dla tej tożsamości. Poproś administratora o dostęp.');
      }
      const [firstName = '', ...rest] = String(name || '').trim().split(/\s+/);
      user = store.insert({
        email: normalized, firstName: cleanName(firstName, 'imię'), lastName: cleanName(rest.join(' '), 'nazwisko'),
        role: defaultRole, passwordHash: null, identities: { [provider]: subject },
      });
      logger?.info('audit.user_registered', { userId: user.id, email: normalized, provider, role: defaultRole });
    }
    if (!user.active) {
      logger?.warn('auth.oauth_rejected', { provider, userId: user.id, reason: 'disabled' });
      throw new ForbiddenError('Konto jest zablokowane. Skontaktuj się z administratorem.');
    }
    const session = createSession(user, { method: `oauth:${provider}`, ip });
    return { user: publicUser(user), ...session };
  }

  function logout(req) {
    const current = sessionFromRequest(req);
    if (current) {
      sessions.delete(current.key);
      logger?.info('auth.logout', { userId: current.user.id });
    }
    return serializeCookie(SESSION_COOKIE, '', { maxAge: 0, secure: secureCookies });
  }

  function can(user, permission) {
    return Boolean(user && ROLES[user.role]?.permissions.includes(permission));
  }
  function requirePermission(user, permission) {
    if (!user) throw new AuthenticationError();
    if (!can(user, permission)) throw new ForbiddenError();
  }

  function revokeSessions(userId) {
    for (const [key, session] of sessions) if (session.userId === userId) sessions.delete(key);
  }
  function activeAdmins() {
    return store.all().filter(user => user.role === 'admin' && user.active).length;
  }

  async function createUser(input, actor) {
    await ready;
    if (!input || typeof input !== 'object') throw new ValidationError('Nieprawidłowe dane użytkownika.');
    const email = normalizeEmail(input.email);
    if (!ROLES[input.role]) throw new ValidationError('Nieprawidłowa rola. Dozwolone: admin, dispatcher, viewer.');
    if (store.findByEmail(email)) throw new ConflictError('Użytkownik o tym adresie e-mail już istnieje.');
    const user = store.insert({
      email, role: input.role,
      firstName: cleanName(input.firstName, 'imię'), lastName: cleanName(input.lastName, 'nazwisko'),
      passwordHash: await hashPassword(validatePassword(input.password)),
    });
    logger?.info('audit.user_created', { by: actor.id, userId: user.id, email, role: user.role });
    return publicUser(user);
  }

  function updateUser(id, changes, actor) {
    const user = store.findById(id);
    if (!user) throw new NotFoundError('Nie znaleziono użytkownika.');
    if (!changes || typeof changes !== 'object' || Object.keys(changes).some(key => !['role', 'active'].includes(key))) {
      throw new ValidationError('Można zmienić tylko pola role i active.');
    }
    if (changes.role !== undefined && !ROLES[changes.role]) throw new ValidationError('Nieprawidłowa rola.');
    if (changes.active !== undefined && typeof changes.active !== 'boolean') throw new ValidationError('Pole active musi być wartością logiczną.');
    const losesAdmin = user.role === 'admin' && user.active && (changes.active === false || (changes.role && changes.role !== 'admin'));
    if (losesAdmin && user.id === actor.id) throw new ConflictError('Nie możesz odebrać uprawnień administratora samemu sobie.');
    if (losesAdmin && activeAdmins() <= 1) throw new ConflictError('W systemie musi pozostać co najmniej jeden aktywny administrator.');
    store.update(id, changes);
    if (changes.active === false || changes.role) revokeSessions(id);
    logger?.info('audit.user_updated', { by: actor.id, userId: id, changes });
    return publicUser(user);
  }

  async function changePassword(user, { currentPassword, newPassword }) {
    const stored = store.findById(user.id);
    if (stored.passwordHash && !await verifyPassword(String(currentPassword || ''), stored.passwordHash)) {
      logger?.warn('auth.password_change_failed', { userId: user.id });
      throw new ValidationError('Aktualne hasło jest nieprawidłowe.');
    }
    store.update(user.id, { passwordHash: await hashPassword(validatePassword(newPassword)) });
    logger?.info('audit.password_changed', { userId: user.id });
  }

  return {
    ready: () => ready,
    login, loginWithIdentity, logout, can, requirePermission,
    userFromRequest: req => sessionFromRequest(req)?.user || null,
    publicUser,
    listUsers: () => store.all().map(publicUser),
    createUser, updateUser, changePassword,
    activeSessions: () => sessions.size,
    roles: ROLES,
  };
}

module.exports = { createAuth, hashPassword, verifyPassword, parseCookies, serializeCookie, ROLES, SESSION_COOKIE };
