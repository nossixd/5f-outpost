// Sesja użytkownika i globalna obsługa błędów po stronie przeglądarki:
// - wylogowanie przy 401, ponawianie GET przy chwilowej awarii (502/503/504, brak sieci),
// - raportowanie niezłapanych błędów JS do serwera (/api/client-errors),
// - komunikaty (toast) i baner braku połączenia,
// - profil zalogowanej osoby, wylogowanie, zmiana hasła, widoczność zakładek wg roli.
(() => {
  const $ = id => document.getElementById(id);
  const originalFetch = window.fetch.bind(window);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  function toast(message, kind = 'error', timeoutMs = 6000) {
    let host = $('toasts');
    if (!host) {
      host = document.createElement('div');
      host.id = 'toasts';
      host.className = 'toasts';
      host.setAttribute('aria-live', 'assertive');
      document.body.append(host);
    }
    const item = document.createElement('div');
    item.className = `toast toast-${kind}`;
    item.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    item.textContent = message;
    host.append(item);
    setTimeout(() => item.remove(), timeoutMs);
  }
  window.outpostToast = toast;

  let redirecting = false;
  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const sameOrigin = url.startsWith('/');
    const method = (init.method || 'GET').toUpperCase();
    const retryable = sameOrigin && method === 'GET' && !url.startsWith('/api/health');
    for (let attempt = 0; ; attempt += 1) {
      try {
        const response = await originalFetch(input, init);
        if (sameOrigin && response.status === 401 && !url.startsWith('/auth/') && !redirecting) {
          redirecting = true;
          window.location.href = '/login?expired=1';
        }
        if (retryable && [502, 503, 504].includes(response.status) && attempt < 2) {
          await wait(400 * 2 ** attempt);
          continue;
        }
        if (sameOrigin && response.status >= 500) {
          const requestId = response.headers.get('X-Request-Id');
          toast(`Błąd serwera (HTTP ${response.status}).${requestId ? ` ID żądania: ${requestId.slice(0, 8)}` : ''}`);
        }
        return response;
      } catch (error) {
        if (!retryable || attempt >= 2) {
          if (sameOrigin) toast('Brak połączenia z serwerem. Sprawdź sieć i spróbuj ponownie.');
          throw error;
        }
        await wait(400 * 2 ** attempt);
      }
    }
  };

  // --- Raportowanie błędów JS (z ograniczeniem liczby zgłoszeń) ---
  let reported = [];
  function report(details) {
    const now = Date.now();
    reported = reported.filter(at => now - at < 60_000);
    if (reported.length >= 10) return;
    reported.push(now);
    originalFetch('/api/client-errors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...details, page: window.location.pathname + window.location.hash }),
    }).catch(() => {});
  }
  window.addEventListener('error', event => {
    report({ kind: 'error', message: event.message, source: `${event.filename}:${event.lineno}:${event.colno}`, stack: event.error?.stack });
    toast('Wystąpił nieoczekiwany błąd interfejsu. Zgłoszono go administratorowi.');
  });
  window.addEventListener('unhandledrejection', event => {
    report({ kind: 'unhandledrejection', message: String(event.reason?.message || event.reason), stack: event.reason?.stack });
  });
  window.outpostReportError = report;

  // --- Brak sieci ---
  function connectivity() {
    let banner = $('offline-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'offline-banner';
      banner.className = 'offline-banner';
      banner.setAttribute('role', 'alert');
      banner.textContent = 'Jesteś offline – dane mogą być nieaktualne. Połączenie zostanie wznowione automatycznie.';
      document.body.prepend(banner);
    }
    banner.hidden = navigator.onLine;
    if (navigator.onLine && connectivity.wasOffline) {
      toast('Połączenie przywrócone. Odświeżam dane…', 'success');
      document.getElementById('refresh')?.click();
    }
    connectivity.wasOffline = !navigator.onLine;
  }
  window.addEventListener('online', connectivity);
  window.addEventListener('offline', connectivity);

  // --- Profil i rola ---
  async function loadUser() {
    const response = await fetch('/api/me');
    if (!response.ok) return;
    const { user } = await response.json();
    window.outpostUser = user;
    document.body.dataset.role = user.role;
    const initials = user.displayName.split(/\s+/).map(part => part[0]).join('').slice(0, 2).toUpperCase();
    $('profile-avatar').textContent = initials;
    $('profile-name').textContent = user.displayName;
    $('profile-role').textContent = `${user.roleLabel} · ${user.email}`;
    for (const id of ['system-tab', 'users-tab']) $(id).hidden = user.role !== 'admin';
    $('readonly-banner').hidden = user.permissions.includes('operate');
    document.dispatchEvent(new CustomEvent('outpost-user', { detail: user }));
  }

  document.addEventListener('DOMContentLoaded', () => {
    connectivity();
    loadUser().catch(error => report({ kind: 'session', message: error.message, stack: error.stack }));
    $('logout').addEventListener('click', async () => {
      try { await fetch('/auth/logout', { method: 'POST' }); } finally { window.location.href = '/login?logout=1'; }
    });
    $('open-password').addEventListener('click', () => {
      $('password-form').reset();
      $('password-error').textContent = '';
      $('password-dialog').showModal();
    });
    $('password-cancel').addEventListener('click', () => $('password-dialog').close());
    $('password-form').addEventListener('submit', async event => {
      event.preventDefault();
      $('password-error').textContent = '';
      if ($('password-new').value !== $('password-repeat').value) {
        $('password-error').textContent = 'Nowe hasła nie są identyczne.';
        return;
      }
      const response = await fetch('/api/me/password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: $('password-current').value, newPassword: $('password-new').value }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { $('password-error').textContent = data.error || 'Nie udało się zmienić hasła.'; return; }
      $('password-dialog').close();
      toast('Hasło zostało zmienione.', 'success');
    });
  });
})();
