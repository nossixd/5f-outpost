// OAuth 2.0 – przepływ Authorization Code z PKCE (RFC 6749 + RFC 7636).
// Klient obsługuje dostawców: GitHub (gdy ustawiono GITHUB_CLIENT_ID/SECRET)
// oraz wbudowanego dostawcę demonstracyjnego „OUTPOST SSO” (działa lokalnie,
// bez rejestracji aplikacji – pozwala pokazać pełny przepływ).
const crypto = require('node:crypto');
const { ValidationError, AuthenticationError, NotFoundError, ServiceUnavailableError } = require('./errors');
const { parseCookies, serializeCookie } = require('./auth');

const STATE_COOKIE = 'outpost_oauth_state';
const base64url = buffer => buffer.toString('base64url');
const sha256 = value => crypto.createHash('sha256').update(value).digest();

function htmlEscape(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function createOAuthClient({ auth, logger, publicUrl, fetchImpl = globalThis.fetch, demoProvider = true, now = Date.now } = {}) {
  const pending = new Map(); // state → { provider, verifier, createdAt, redirectUri }
  const providers = {};

  if (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) {
    providers.github = {
      label: 'GitHub',
      clientId: process.env.GITHUB_CLIENT_ID,
      clientSecret: process.env.GITHUB_CLIENT_SECRET,
      authorizeUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      scope: 'read:user user:email',
      async profile(accessToken) {
        const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'User-Agent': 'outpost-app' };
        const user = await getJson('https://api.github.com/user', headers);
        let email = user.email;
        if (!email) {
          const emails = await getJson('https://api.github.com/user/emails', headers);
          email = emails.find(item => item.primary && item.verified)?.email;
        }
        return { subject: String(user.id), email, name: user.name || user.login };
      },
    };
  }
  if (demoProvider) {
    providers.demo = {
      label: 'OUTPOST SSO (demo)',
      clientId: 'outpost-web',
      clientSecret: DEMO_CLIENT_SECRET,
      authorizeUrl: '/oauth-demo/authorize',
      tokenUrl: '/oauth-demo/token',
      scope: 'openid email profile',
      async profile(accessToken, origin) {
        const user = await getJson(`${origin}/oauth-demo/userinfo`, { Authorization: `Bearer ${accessToken}` });
        return { subject: user.sub, email: user.email, name: user.name };
      },
    };
  }

  async function getJson(url, headers) {
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new ServiceUnavailableError(`Dostawca tożsamości zwrócił HTTP ${response.status}.`);
    return response.json();
  }

  function originOf(req) {
    return publicUrl || `http://${req.headers.host}`;
  }

  function prune() {
    for (const [state, entry] of pending) if (now() - entry.createdAt > 10 * 60_000) pending.delete(state);
  }

  /** Krok 1: przekierowanie do dostawcy z state (CSRF) i code_challenge (PKCE). */
  function start(providerName, req) {
    const provider = providers[providerName];
    if (!provider) throw new NotFoundError('Nieznany lub nieskonfigurowany dostawca OAuth.');
    prune();
    const state = base64url(crypto.randomBytes(24));
    const verifier = base64url(crypto.randomBytes(48));
    const origin = originOf(req);
    const redirectUri = `${origin}/auth/oauth/${providerName}/callback`;
    pending.set(state, { provider: providerName, verifier, createdAt: now(), redirectUri });
    const authorizeUrl = new URL(provider.authorizeUrl, origin);
    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: provider.clientId,
      redirect_uri: redirectUri,
      scope: provider.scope,
      state,
      code_challenge: base64url(sha256(verifier)),
      code_challenge_method: 'S256',
    }).toString();
    logger?.info('oauth.started', { provider: providerName });
    return {
      location: authorizeUrl.toString(),
      cookie: serializeCookie(STATE_COOKIE, state, { maxAge: 600, path: '/auth/oauth' }),
    };
  }

  /** Krok 2: powrót od dostawcy – weryfikacja state, wymiana kodu na token, profil, sesja. */
  async function callback(providerName, req, url, ip) {
    const provider = providers[providerName];
    if (!provider) throw new NotFoundError('Nieznany dostawca OAuth.');
    const state = url.searchParams.get('state');
    const cookieState = parseCookies(req.headers.cookie)[STATE_COOKIE];
    const entry = state && pending.get(state);
    pending.delete(state);
    if (url.searchParams.get('error')) {
      logger?.warn('oauth.denied', { provider: providerName, error: url.searchParams.get('error') });
      throw new AuthenticationError('Logowanie zostało anulowane u dostawcy tożsamości.');
    }
    if (!entry || entry.provider !== providerName || !cookieState || cookieState !== state) {
      logger?.warn('oauth.state_mismatch', { provider: providerName });
      throw new ValidationError('Nieprawidłowy lub wygasły parametr state (możliwa próba ataku CSRF). Spróbuj zalogować się ponownie.');
    }
    const code = url.searchParams.get('code');
    if (!code) throw new ValidationError('Brak kodu autoryzacji.');
    const origin = originOf(req);
    let token;
    try {
      const response = await fetchImpl(new URL(provider.tokenUrl, origin), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code, redirect_uri: entry.redirectUri,
          client_id: provider.clientId, client_secret: provider.clientSecret, code_verifier: entry.verifier,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      token = await response.json();
      if (!response.ok || !token.access_token) throw new Error(token.error_description || token.error || `HTTP ${response.status}`);
    } catch (error) {
      logger?.error('oauth.token_exchange_failed', { provider: providerName, error: error.message });
      throw new ServiceUnavailableError('Nie udało się wymienić kodu autoryzacji na token. Spróbuj ponownie.');
    }
    const profile = await provider.profile(token.access_token, origin);
    logger?.info('oauth.completed', { provider: providerName, subject: profile.subject });
    return auth.loginWithIdentity({ provider: providerName, ...profile }, {
      ip, autoRegister: process.env.OAUTH_AUTO_REGISTER !== 'false',
    });
  }

  return {
    providers: () => Object.entries(providers).map(([id, provider]) => ({ id, label: provider.label })),
    start,
    callback,
    clearStateCookie: () => serializeCookie(STATE_COOKIE, '', { maxAge: 0, path: '/auth/oauth' }),
  };
}

// ---------------------------------------------------------------------------
// Dostawca demonstracyjny (serwer autoryzacji) – tylko do pokazania przepływu.
const DEMO_CLIENT_SECRET = process.env.OAUTH_DEMO_CLIENT_SECRET || crypto.randomBytes(16).toString('hex');

function createDemoProvider({ logger, now = Date.now } = {}) {
  const codes = new Map();
  const tokens = new Map();

  function consentPage(params, message = '') {
    const hidden = Object.entries(params)
      .map(([key, value]) => `<input type="hidden" name="${htmlEscape(key)}" value="${htmlEscape(value)}">`).join('');
    return `<!doctype html><html lang="pl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>OUTPOST SSO · zgoda</title><link rel="stylesheet" href="/style.css"></head>
<body class="auth-body"><main class="auth-card">
<p class="eyebrow">DOSTAWCA TOŻSAMOŚCI (DEMO)</p><h1>OUTPOST SSO</h1>
<p>Aplikacja <strong>OUTPOST · Panel dyspozytora</strong> (client_id: <code>${htmlEscape(params.client_id)}</code>) prosi o dostęp do:
<br>• adresu e-mail • imienia i nazwiska</p>
${message ? `<p class="auth-error" role="alert">${htmlEscape(message)}</p>` : ''}
<form method="post" action="/oauth-demo/authorize" class="auth-form">${hidden}
<label for="email">E-mail konta u dostawcy</label><input id="email" name="email" type="email" required value="nowy.uzytkownik@firma.pl">
<label for="name">Imię i nazwisko</label><input id="name" name="name" type="text" required value="Piotr Wiśniewski">
<div class="auth-actions"><button name="decision" value="allow" type="submit">Zezwól</button><button name="decision" value="deny" type="submit" class="secondary">Odmów</button></div>
</form><p class="auth-hint">To lokalny serwer autoryzacji OAuth 2.0 do celów demonstracyjnych. W produkcji jego rolę pełni np. GitHub, Google lub Microsoft Entra ID.</p>
</main></body></html>`;
  }

  function validateClient(params) {
    if (params.client_id !== 'outpost-web') throw new ValidationError('Nieznany client_id.');
    let redirect;
    try { redirect = new URL(params.redirect_uri); } catch { throw new ValidationError('Nieprawidłowe redirect_uri.'); }
    if (redirect.pathname !== '/auth/oauth/demo/callback') throw new ValidationError('redirect_uri nie jest zarejestrowane dla tego klienta.');
    if (params.response_type !== 'code') throw new ValidationError('Obsługiwany jest tylko response_type=code.');
    if (params.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge || '')) {
      throw new ValidationError('Wymagane PKCE (code_challenge_method=S256).');
    }
    return redirect;
  }

  const PARAMS = ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method'];

  function authorizePage(url) {
    const params = Object.fromEntries(PARAMS.map(key => [key, url.searchParams.get(key) || '']));
    validateClient(params);
    return consentPage(params);
  }

  function authorizeDecision(form) {
    const params = Object.fromEntries(PARAMS.map(key => [key, form.get(key) || '']));
    const redirect = validateClient(params);
    if (form.get('decision') !== 'allow') {
      redirect.search = new URLSearchParams({ error: 'access_denied', state: params.state }).toString();
      logger?.info('oauth_demo.consent_denied');
      return { location: redirect.toString() };
    }
    const email = String(form.get('email') || '').trim().toLowerCase();
    const name = String(form.get('name') || '').trim().slice(0, 100);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !name) return { html: consentPage(params, 'Podaj prawidłowy e-mail oraz imię i nazwisko.') };
    const code = base64url(crypto.randomBytes(24));
    codes.set(code, { email, name, challenge: params.code_challenge, redirectUri: params.redirect_uri, expiresAt: now() + 60_000 });
    redirect.search = new URLSearchParams({ code, state: params.state }).toString();
    logger?.info('oauth_demo.code_issued', { email });
    return { location: redirect.toString() };
  }

  function token(form) {
    const fail = (error, description) => ({ status: 400, body: { error, error_description: description } });
    if (form.get('grant_type') !== 'authorization_code') return fail('unsupported_grant_type', 'Wymagane authorization_code.');
    if (form.get('client_id') !== 'outpost-web' || form.get('client_secret') !== DEMO_CLIENT_SECRET) {
      return { status: 401, body: { error: 'invalid_client' } };
    }
    const code = form.get('code');
    const entry = codes.get(code);
    codes.delete(code); // kod jednorazowy
    if (!entry || entry.expiresAt < now()) return fail('invalid_grant', 'Kod wygasł lub został już użyty.');
    if (entry.redirectUri !== form.get('redirect_uri')) return fail('invalid_grant', 'Niezgodne redirect_uri.');
    const verifier = form.get('code_verifier') || '';
    if (base64url(sha256(verifier)) !== entry.challenge) {
      logger?.warn('oauth_demo.pkce_failed');
      return fail('invalid_grant', 'Weryfikacja PKCE nie powiodła się.');
    }
    const accessToken = base64url(crypto.randomBytes(32));
    tokens.set(accessToken, { email: entry.email, name: entry.name, expiresAt: now() + 3600_000 });
    return { status: 200, body: { access_token: accessToken, token_type: 'Bearer', expires_in: 3600, scope: 'openid email profile' } };
  }

  function userinfo(authorization = '') {
    const accessToken = authorization.replace(/^Bearer\s+/i, '');
    const entry = tokens.get(accessToken);
    if (!entry || entry.expiresAt < now()) return { status: 401, body: { error: 'invalid_token' } };
    return { status: 200, body: { sub: `demo|${entry.email}`, email: entry.email, email_verified: true, name: entry.name } };
  }

  return { authorizePage, authorizeDecision, token, userinfo };
}

module.exports = { createOAuthClient, createDemoProvider, htmlEscape };
