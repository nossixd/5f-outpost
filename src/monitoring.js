// Monitorowanie i alertowanie: metryki żądań HTTP, kontrole zdrowia zależności,
// reguły alertów z historią (aktywne / potwierdzone / rozwiązane) i opcjonalny webhook.
const { randomUUID } = require('node:crypto');

const WINDOW_MS = 5 * 60_000;

function normalizePath(pathname) {
  return pathname
    .split('/')
    .map(segment => (/^[0-9a-f-]{36}$/i.test(segment) || /\d/.test(segment) ? ':id' : segment))
    .join('/');
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function createMonitor({
  logger,
  now = Date.now,
  thresholds = {},
  webhookUrl = process.env.ALERT_WEBHOOK_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  const limits = {
    errorRatePercent: 20,
    minRequestsForErrorRate: 5,
    p95LatencyMs: 2000,
    failedLoginsPerWindow: 5,
    clientErrorsPerWindow: 10,
    memoryRssMb: 512,
    ...thresholds,
  };
  const startedAt = now();
  const totals = { requests: 0, byStatusClass: { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 }, byRoute: new Map() };
  let recent = []; // { at, status, durationMs }
  const events = new Map(); // nazwa zdarzenia → [znaczniki czasu]
  const eventTotals = new Map();
  const checks = new Map(); // nazwa → async () => { ok, details }
  const checkResults = new Map();
  const alerts = new Map(); // klucz reguły → alert
  const history = [];

  function prune() {
    const cutoff = now() - WINDOW_MS;
    if (recent.length && recent[0].at < cutoff) recent = recent.filter(item => item.at >= cutoff);
    for (const [name, list] of events) events.set(name, list.filter(at => at >= cutoff));
  }

  function recordRequest({ method, path, status, durationMs, expected = false }) {
    totals.requests += 1;
    const statusClass = `${Math.floor(status / 100)}xx`;
    totals.byStatusClass[statusClass] = (totals.byStatusClass[statusClass] || 0) + 1;
    const key = `${method} ${normalizePath(path)}`;
    const route = totals.byRoute.get(key) || { route: key, count: 0, errors: 0, totalMs: 0, maxMs: 0 };
    route.count += 1;
    if (status >= 500 && !expected) route.errors += 1;
    route.totalMs += durationMs;
    route.maxMs = Math.max(route.maxMs, durationMs);
    totals.byRoute.set(key, route);
    recent.push({ at: now(), status: expected ? 200 : status, durationMs });
    evaluate();
  }

  function recordEvent(name) {
    if (!events.has(name)) events.set(name, []);
    events.get(name).push(now());
    eventTotals.set(name, (eventTotals.get(name) || 0) + 1);
    evaluate();
  }

  function windowStats() {
    prune();
    const durations = recent.map(item => item.durationMs).sort((a, b) => a - b);
    const errors = recent.filter(item => item.status >= 500).length;
    return {
      requests: recent.length,
      errors5xx: errors,
      errorRatePercent: recent.length ? Math.round((errors / recent.length) * 1000) / 10 : 0,
      avgLatencyMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0,
      p95LatencyMs: Math.round(percentile(durations, 95)),
      maxLatencyMs: Math.round(durations.at(-1) || 0),
    };
  }

  function notify(alert, transition) {
    if (!webhookUrl || typeof fetchImpl !== 'function') return;
    fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'OUTPOST', transition, alert }),
      signal: AbortSignal.timeout(5000),
    }).catch(error => logger?.warn('alert.webhook_failed', { error: error.message }));
  }

  function raise(key, severity, message, value) {
    const existing = alerts.get(key);
    if (existing && existing.status !== 'resolved') {
      existing.lastSeenAt = new Date(now()).toISOString();
      existing.value = value;
      existing.message = message;
      return;
    }
    const alert = {
      id: randomUUID(), rule: key, severity, message, value,
      status: 'active',
      firstSeenAt: new Date(now()).toISOString(),
      lastSeenAt: new Date(now()).toISOString(),
      resolvedAt: null, acknowledgedBy: null,
    };
    alerts.set(key, alert);
    history.unshift(alert);
    if (history.length > 100) history.pop();
    logger?.[severity === 'critical' ? 'error' : 'warn']('alert.raised', { alertId: alert.id, rule: key, severity, msg: message, value });
    notify(alert, 'raised');
  }

  function resolve(key) {
    const alert = alerts.get(key);
    if (!alert || alert.status === 'resolved') return;
    alert.status = 'resolved';
    alert.resolvedAt = new Date(now()).toISOString();
    logger?.info('alert.resolved', { alertId: alert.id, rule: key });
    notify(alert, 'resolved');
  }

  function rule(key, condition, severity, message, value) {
    if (condition) raise(key, severity, message, value);
    else resolve(key);
  }

  function evaluate() {
    const stats = windowStats();
    rule('high_error_rate',
      stats.requests >= limits.minRequestsForErrorRate && stats.errorRatePercent > limits.errorRatePercent,
      'critical', `Odsetek błędów 5xx w ostatnich 5 min: ${stats.errorRatePercent}% (próg ${limits.errorRatePercent}%).`, stats.errorRatePercent);
    rule('slow_responses', stats.requests >= 3 && stats.p95LatencyMs > limits.p95LatencyMs,
      'warning', `Czas odpowiedzi p95: ${stats.p95LatencyMs} ms (próg ${limits.p95LatencyMs} ms).`, stats.p95LatencyMs);
    const failedLogins = events.get('auth.login_failed')?.length || 0;
    rule('failed_logins', failedLogins >= limits.failedLoginsPerWindow,
      'warning', `Nieudane logowania w ostatnich 5 min: ${failedLogins} (możliwa próba odgadnięcia hasła).`, failedLogins);
    const clientErrors = events.get('client.error')?.length || 0;
    rule('client_errors', clientErrors >= limits.clientErrorsPerWindow,
      'warning', `Błędy JavaScript w przeglądarkach w ostatnich 5 min: ${clientErrors}.`, clientErrors);
    const rssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
    rule('memory', rssMb > limits.memoryRssMb, 'warning', `Zużycie pamięci procesu: ${rssMb} MB (próg ${limits.memoryRssMb} MB).`, rssMb);
    for (const [name, result] of checkResults) {
      rule(`dependency:${name}`, result.status === 'down', 'critical',
        `Zależność „${name}” jest niedostępna: ${result.details || 'brak odpowiedzi'}.`, result.status);
    }
    return stats;
  }

  function registerCheck(name, check) { checks.set(name, check); }

  async function runChecks() {
    await Promise.all([...checks].map(async ([name, check]) => {
      const started = now();
      let result;
      try {
        const outcome = await Promise.race([
          check(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('przekroczono czas kontroli (3 s)')), 3000).unref()),
        ]);
        result = { status: outcome?.status || 'up', details: outcome?.details || null };
      } catch (error) {
        result = { status: 'down', details: error.message };
      }
      const previous = checkResults.get(name);
      if (previous && previous.status !== result.status) {
        logger?.[result.status === 'down' ? 'error' : 'info']('health.check_changed', { check: name, from: previous.status, to: result.status, details: result.details });
      }
      checkResults.set(name, { ...result, latencyMs: now() - started, checkedAt: new Date(now()).toISOString() });
    }));
    evaluate();
    return health();
  }

  function health() {
    const results = Object.fromEntries(checkResults);
    const statuses = Object.values(results).map(item => item.status);
    const status = statuses.includes('down') ? 'degraded' : 'ok';
    return { status, uptimeSeconds: Math.round((now() - startedAt) / 1000), checks: results };
  }

  function acknowledge(id, user) {
    const alert = history.find(item => item.id === id);
    if (!alert) return null;
    if (alert.status === 'active') alert.status = 'acknowledged';
    alert.acknowledgedBy = user;
    logger?.info('alert.acknowledged', { alertId: id, by: user });
    return alert;
  }

  function snapshot() {
    const memory = process.memoryUsage();
    return {
      startedAt: new Date(startedAt).toISOString(),
      uptimeSeconds: Math.round((now() - startedAt) / 1000),
      process: {
        pid: process.pid,
        node: process.version,
        rssMb: Math.round(memory.rss / 1024 / 1024),
        heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
      },
      totals: { requests: totals.requests, byStatusClass: totals.byStatusClass },
      window: { minutes: WINDOW_MS / 60_000, ...evaluate() },
      routes: [...totals.byRoute.values()]
        .map(route => ({ ...route, avgMs: Math.round(route.totalMs / route.count), totalMs: undefined }))
        .sort((a, b) => b.count - a.count).slice(0, 15),
      events: Object.fromEntries(eventTotals),
      health: health(),
      alerts: { active: history.filter(item => item.status !== 'resolved'), history: history.slice(0, 30) },
    };
  }

  // Format tekstowy Prometheusa (np. do podpięcia Grafany).
  function prometheus() {
    const lines = [
      '# HELP outpost_uptime_seconds Czas działania procesu.',
      '# TYPE outpost_uptime_seconds gauge',
      `outpost_uptime_seconds ${Math.round((now() - startedAt) / 1000)}`,
      '# HELP outpost_http_requests_total Liczba żądań HTTP wg klasy statusu.',
      '# TYPE outpost_http_requests_total counter',
      ...Object.entries(totals.byStatusClass).map(([cls, count]) => `outpost_http_requests_total{status="${cls}"} ${count}`),
      '# HELP outpost_http_request_p95_ms Czas odpowiedzi p95 w oknie 5 min.',
      '# TYPE outpost_http_request_p95_ms gauge',
      `outpost_http_request_p95_ms ${windowStats().p95LatencyMs}`,
      '# HELP outpost_events_total Zdarzenia aplikacyjne.',
      '# TYPE outpost_events_total counter',
      ...[...eventTotals].map(([name, count]) => `outpost_events_total{event="${name}"} ${count}`),
      '# HELP outpost_alerts_active Liczba aktywnych alertów.',
      '# TYPE outpost_alerts_active gauge',
      `outpost_alerts_active ${history.filter(item => item.status === 'active').length}`,
      '# HELP outpost_dependency_up Stan zależności (1 = działa).',
      '# TYPE outpost_dependency_up gauge',
      ...[...checkResults].map(([name, result]) => `outpost_dependency_up{name="${name}"} ${result.status === 'down' ? 0 : 1}`),
    ];
    return `${lines.join('\n')}\n`;
  }

  let timer = null;
  function start(intervalMs = 15_000) {
    if (timer) return;
    runChecks().catch(() => {});
    timer = setInterval(() => runChecks().catch(() => {}), intervalMs);
    timer.unref();
  }
  function stop() { clearInterval(timer); timer = null; }

  return { recordRequest, recordEvent, registerCheck, runChecks, health, snapshot, prometheus, acknowledge, evaluate, start, stop };
}

module.exports = { createMonitor, normalizePath };
