(() => {
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(window.location.search);
  function show(id, text) { $(id).textContent = text; $(id).hidden = !text; }

  if (params.get('error')) show('login-error', params.get('error'));
  if (params.get('expired')) show('login-info', 'Sesja wygasła lub nie jesteś zalogowany. Zaloguj się ponownie.');
  if (params.get('logout')) show('login-info', 'Wylogowano.');

  $('login-form').addEventListener('submit', async event => {
    event.preventDefault();
    show('login-error', '');
    const email = $('login-email').value.trim();
    const password = $('login-password').value;
    if (!email || !password) { show('login-error', 'Podaj e-mail i hasło.'); return; }
    $('login-submit').disabled = true;
    try {
      const response = await fetch('/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const retry = response.headers.get('Retry-After');
        throw new Error(`${data.error || 'Logowanie nie powiodło się.'}${retry ? ` Spróbuj ponownie za ${retry} s.` : ''}`);
      }
      window.location.href = '/';
    } catch (error) {
      show('login-error', error instanceof TypeError ? 'Brak połączenia z serwerem. Sprawdź, czy aplikacja działa.' : error.message);
      $('login-password').value = '';
      $('login-password').focus();
    } finally {
      $('login-submit').disabled = false;
    }
  });

  fetch('/auth/providers').then(response => response.json()).then(({ providers = [] }) => {
    const container = $('oauth-providers');
    if (!providers.length) {
      container.append(Object.assign(document.createElement('p'), { textContent: 'Brak skonfigurowanych dostawców OAuth.', className: 'auth-hint' }));
      return;
    }
    for (const provider of providers) {
      const link = document.createElement('a');
      link.href = `/auth/oauth/${encodeURIComponent(provider.id)}/start`;
      link.className = `oauth-button oauth-${provider.id}`;
      link.textContent = `Zaloguj przez ${provider.label}`;
      container.append(link);
    }
  }).catch(() => show('login-error', 'Nie udało się pobrać listy dostawców OAuth.'));
})();
