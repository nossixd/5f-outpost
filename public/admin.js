// Zakładki administratora: „Monitoring systemu” (zdrowie, metryki, alerty, logi)
// oraz „Użytkownicy” (lista, dodawanie, role, blokowanie kont).
(() => {
  const $ = id => document.getElementById(id);
  const el = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  };
  const btn = (text, className, handler) => {
    const node = el('button', text, className);
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
  };
  const when = value => (value ? new Date(value).toLocaleString('pl-PL') : '—');
  const duration = seconds => {
    const h = Math.floor(seconds / 3600); const m = Math.floor((seconds % 3600) / 60); const s = seconds % 60;
    return h ? `${h} h ${m} min` : m ? `${m} min ${s} s` : `${s} s`;
  };
  const VIEWS = { '#system': ['system-view', 'system-tab', 'Monitoring systemu'], '#users': ['users-view', 'users-tab', 'Użytkownicy'] };
  let monitoringTimer = null;

  async function api(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  }

  // ---------------- Nawigacja ----------------
  function applyView() {
    const target = VIEWS[window.location.hash];
    for (const [hash, [viewId, tabId]] of Object.entries(VIEWS)) {
      const active = hash === window.location.hash;
      $(viewId).hidden = !active;
      $(tabId).classList.toggle('active', active);
      if (active) $(tabId).setAttribute('aria-current', 'page'); else $(tabId).removeAttribute('aria-current');
    }
    clearInterval(monitoringTimer);
    if (!target) return;
    for (const id of ['orders-view', 'fleet-view', 'delays-view']) $(id).hidden = true;
    for (const id of ['orders-tab', 'delays-tab']) { $(id).classList.remove('active'); $(id).removeAttribute('aria-current'); }
    $('page-title').textContent = target[2];
    document.title = `OUTPOST · ${target[2]}`;
    if (window.location.hash === '#system') {
      loadMonitoring();
      monitoringTimer = setInterval(loadMonitoring, 5000);
    } else loadUsers();
  }
  window.addEventListener('hashchange', applyView);
  for (const id of ['orders-tab', 'delays-tab']) {
    $(id).addEventListener('click', () => {
      for (const [viewId, tabId] of Object.values(VIEWS)) { $(viewId).hidden = true; $(tabId).classList.remove('active'); }
      clearInterval(monitoringTimer);
    });
  }
  document.addEventListener('outpost-user', event => {
    if (event.detail.role === 'admin') applyView();
    else if (VIEWS[window.location.hash]) window.location.hash = '#monitoring';
  });

  // ---------------- Monitoring ----------------
  function stat(label, value, tone) {
    const card = el('article', undefined, `sys-stat${tone ? ` sys-${tone}` : ''}`);
    card.append(el('span', label), el('strong', value));
    return card;
  }
  function badge(text, tone) { return el('span', text, `sys-badge sys-${tone}`); }
  const severityTone = { critical: 'bad', warning: 'warn' };
  const statusTone = { up: 'ok', down: 'bad', disabled: 'muted', degraded: 'warn', ok: 'ok', closed: 'ok', open: 'bad', half_open: 'warn' };
  const levelTone = { error: 'bad', fatal: 'bad', warn: 'warn', info: 'muted', debug: 'muted' };

  async function loadMonitoring() {
    try {
      const data = await api(`/api/monitoring?level=${encodeURIComponent($('sys-log-level').value)}`);
      $('sys-error').textContent = '';
      renderMonitoring(data);
    } catch (error) {
      $('sys-error').textContent = `Nie udało się pobrać danych monitoringu: ${error.message}`;
    }
  }

  function renderMonitoring(data) {
    const w = data.window;
    $('sys-stats').replaceChildren(
      stat('Stan systemu', data.health.status === 'ok' ? 'Sprawny' : 'Zdegradowany', data.health.status === 'ok' ? 'ok' : 'bad'),
      stat('Czas działania', duration(data.uptimeSeconds)),
      stat('Żądania (5 min)', w.requests),
      stat('Błędy 5xx (5 min)', `${w.errors5xx} · ${w.errorRatePercent}%`, w.errors5xx ? 'bad' : null),
      stat('Czas odp. p95', `${w.p95LatencyMs} ms`, w.p95LatencyMs > 2000 ? 'warn' : null),
      stat('Aktywne sesje', data.sessions),
      stat('Pamięć (RSS)', `${data.process.rssMb} MB`),
      stat('Aktywne alerty', data.alerts.active.length, data.alerts.active.length ? 'bad' : 'ok'),
    );

    const deps = [];
    for (const [name, check] of Object.entries(data.health.checks)) {
      const row = el('tr');
      const state = el('td'); state.append(badge(check.status, statusTone[check.status] || 'muted'));
      row.append(el('td', name), state, el('td', check.details || '—'), el('td', when(check.checkedAt)));
      deps.push(row);
    }
    for (const breaker of data.breakers) {
      const row = el('tr');
      const state = el('td'); state.append(badge(`breaker: ${breaker.state}`, statusTone[breaker.state]));
      row.append(el('td', breaker.name), state, el('td', breaker.lastError || `kolejne błędy: ${breaker.failures}`), el('td', breaker.openedAt ? `otwarty ${when(breaker.openedAt)}` : '—'));
      deps.push(row);
    }
    if (!deps.length) { const row = el('tr'); const cell = el('td', 'Brak zarejestrowanych kontroli.'); cell.colSpan = 4; row.append(cell); deps.push(row); }
    $('sys-deps').replaceChildren(...deps);

    const alerts = data.alerts.history.map(alert => {
      const card = el('article', undefined, `sys-alert sys-alert-${alert.status}`);
      const head = el('div', undefined, 'sys-alert-head');
      head.append(badge(alert.severity === 'critical' ? 'KRYTYCZNY' : 'OSTRZEŻENIE', severityTone[alert.severity] || 'warn'),
        el('strong', alert.rule), badge({ active: 'aktywny', acknowledged: 'potwierdzony', resolved: 'rozwiązany' }[alert.status], alert.status === 'resolved' ? 'ok' : alert.status === 'active' ? 'bad' : 'warn'));
      card.append(head, el('p', alert.message),
        el('small', `Od: ${when(alert.firstSeenAt)} · ostatnio: ${when(alert.lastSeenAt)}${alert.resolvedAt ? ` · rozwiązano: ${when(alert.resolvedAt)}` : ''}${alert.acknowledgedBy ? ` · potwierdził: ${alert.acknowledgedBy}` : ''}`));
      if (alert.status === 'active') {
        card.append(btn('Potwierdź alert', 'secondary sys-small', async () => {
          try { await api(`/api/monitoring/alerts/${alert.id}/ack`, { method: 'POST', body: '{}' }); loadMonitoring(); } catch (error) { window.outpostToast?.(error.message); }
        }));
      }
      return card;
    });
    if (!alerts.length) alerts.push(el('p', 'Brak alertów – wszystkie reguły w normie.', 'empty-state'));
    $('sys-alerts').replaceChildren(...alerts);

    $('sys-routes').replaceChildren(...data.routes.map(route => {
      const row = el('tr');
      row.append(el('td', route.route), el('td', route.count), el('td', route.errors), el('td', `${route.avgMs} ms`), el('td', `${Math.round(route.maxMs)} ms`));
      return row;
    }));

    $('sys-logs').replaceChildren(...data.logs.map(entry => {
      const row = el('tr');
      const { time, level, event, msg, requestId, ...rest } = entry;
      const lvl = el('td'); lvl.append(badge(level.toUpperCase(), levelTone[level]));
      const details = { ...(msg ? { msg } : {}), ...rest };
      delete details.error?.stack;
      const detailCell = el('td', undefined, 'sys-log-details');
      detailCell.append(el('code', JSON.stringify(details)));
      row.append(el('td', new Date(time).toLocaleTimeString('pl-PL')), lvl, el('td', event), el('td', requestId ? requestId.slice(0, 8) : '—'), detailCell);
      return row;
    }));
    $('sys-simulation').hidden = !data.simulationEnabled;
  }

  async function simulate(type) {
    $('sys-sim-result').textContent = 'Wysyłam…';
    try {
      const response = await fetch('/api/monitoring/simulate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type }) });
      const data = await response.json().catch(() => ({}));
      $('sys-sim-result').textContent = `HTTP ${response.status} · ${data.error || data.msg || 'OK'}${data.requestId ? ` · requestId: ${data.requestId}` : ''}`;
    } catch (error) {
      $('sys-sim-result').textContent = `Błąd połączenia: ${error.message}`;
    }
    setTimeout(loadMonitoring, 400);
  }

  // ---------------- Użytkownicy ----------------
  async function loadUsers() {
    try {
      const { users, roles } = await api('/api/users');
      $('users-error').textContent = '';
      renderUsers(users, roles);
    } catch (error) {
      $('users-error').textContent = error.message;
    }
  }
  function renderUsers(users, roles) {
    const me = window.outpostUser?.id;
    $('users-table').replaceChildren(...users.map(user => {
      const row = el('tr');
      if (!user.active) row.className = 'user-inactive';
      const who = el('td'); who.append(el('strong', user.displayName), el('small', user.email));
      const roleCell = el('td');
      const select = el('select');
      select.setAttribute('aria-label', `Rola użytkownika ${user.email}`);
      for (const [value, role] of Object.entries(roles)) {
        const option = el('option', role.label); option.value = value; option.selected = value === user.role; select.append(option);
      }
      select.addEventListener('change', () => updateUser(user.id, { role: select.value }, () => { select.value = user.role; }));
      roleCell.append(select);
      const status = el('td'); status.append(badge(user.active ? 'aktywny' : 'zablokowany', user.active ? 'ok' : 'bad'));
      const login = el('td', [user.hasPassword ? 'hasło' : null, ...user.providers.map(p => `OAuth: ${p}`)].filter(Boolean).join(', ') || '—');
      const actions = el('td');
      if (user.id !== me) {
        actions.append(btn(user.active ? 'Zablokuj' : 'Odblokuj', user.active ? 'secondary sys-small danger' : 'secondary sys-small',
          () => updateUser(user.id, { active: !user.active })));
      } else actions.append(el('small', 'to Ty'));
      row.append(who, roleCell, status, login, el('td', when(user.lastLoginAt)), actions);
      return row;
    }));
  }
  async function updateUser(id, changes, revert) {
    $('users-error').textContent = '';
    try {
      await api(`/api/users/${id}`, { method: 'PATCH', body: JSON.stringify(changes) });
      $('users-success').textContent = 'Zapisano zmiany. Sesje użytkownika zostały unieważnione.';
    } catch (error) {
      $('users-error').textContent = error.message;
      revert?.();
    }
    loadUsers();
  }

  document.addEventListener('DOMContentLoaded', () => {
    $('sys-refresh').addEventListener('click', loadMonitoring);
    $('sys-log-level').addEventListener('change', loadMonitoring);
    for (const type of ['error', 'dependency', 'slow', 'unhandled', 'crash']) {
      $(`sim-${type}`).addEventListener('click', () => simulate(type));
    }
    $('sim-client').addEventListener('click', () => {
      $('sys-sim-result').textContent = 'Zgłoszono błąd JavaScript z przeglądarki.';
      setTimeout(() => { throw new Error('Symulowany błąd JavaScript w przeglądarce.'); });
      setTimeout(loadMonitoring, 800);
    });
    $('user-create-form').addEventListener('submit', async event => {
      event.preventDefault();
      $('users-error').textContent = ''; $('users-success').textContent = '';
      try {
        const { user } = await api('/api/users', {
          method: 'POST',
          body: JSON.stringify({
            email: $('user-email').value, firstName: $('user-first').value, lastName: $('user-last').value,
            role: $('user-role').value, password: $('user-password').value,
          }),
        });
        $('users-success').textContent = `Dodano użytkownika ${user.email} (${user.roleLabel}).`;
        event.target.reset();
        loadUsers();
      } catch (error) {
        $('users-error').textContent = error.message;
      }
    });
  });
})();
