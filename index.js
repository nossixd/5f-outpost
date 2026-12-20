require('dotenv').config();
const path = require('node:path');
const { createServer } = require('./src/server');
const { createLogger } = require('./src/logger');
const { createMonitor } = require('./src/monitoring');
const { createAuth } = require('./src/auth');
const { createOAuthClient, createDemoProvider } = require('./src/oauth');
const { createCircuitBreaker } = require('./src/resilience');
const { createOpenRouteService } = require('./src/routing');

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
const mode = process.env.DATA_SOURCE || 'demo';

const logger = createLogger({
  level: process.env.LOG_LEVEL || 'info',
  file: process.env.LOG_FILE === 'off' ? null : path.resolve(process.env.LOG_FILE || 'logs/outpost.log'),
});
const monitor = createMonitor({ logger: logger.child({ component: 'monitor' }) });
const auth = createAuth({
  logger: logger.child({ component: 'auth' }),
  monitor,
  usersFile: process.env.USERS_FILE === 'off' ? null : path.resolve(process.env.USERS_FILE || 'data/users.json'),
  secureCookies: process.env.COOKIE_SECURE === 'true',
});
const oauthDemoEnabled = process.env.OAUTH_DEMO !== 'false';
const oauth = createOAuthClient({ auth, logger: logger.child({ component: 'oauth' }), publicUrl: process.env.PUBLIC_URL, demoProvider: oauthDemoEnabled });
const routingBreaker = createCircuitBreaker({
  name: 'OpenRouteService', failureThreshold: 3, resetTimeoutMs: 30_000,
  isFailure: error => [502, 504].includes(error.statusCode), logger,
});
const routingService = createOpenRouteService({
  retries: 2,
  breaker: routingBreaker,
  logger: { warn: (msg, details) => logger.warn('routing.provider_issue', { msg, details }) },
});

// Kontrole zdrowia zależności (podstawa alertów „dependency:*”).
if (mode === 'postgres') {
  monitor.registerCheck('postgres', async () => {
    const pool = require('./src/database/db');
    pool.logger = logger.child({ component: 'db' });
    const started = Date.now();
    await pool.query('SELECT 1');
    return { status: 'up', details: `SELECT 1 w ${Date.now() - started} ms` };
  });
}
monitor.registerCheck('openrouteservice', async () => {
  const status = routingBreaker.status();
  if (!process.env.ORS_API_KEY) return { status: 'disabled', details: 'brak ORS_API_KEY' };
  if (status.state === 'open') throw new Error(`wyłącznik obwodu otwarty (${status.lastError})`);
  return { status: 'up', details: `breaker: ${status.state}` };
});

const server = createServer({
  mode, logger, monitor, auth, oauth, routingService,
  oauthProvider: oauthDemoEnabled ? createDemoProvider({ logger: logger.child({ component: 'oauth-demo' }) }) : null,
  allowSimulation: process.env.ALLOW_FAULT_SIMULATION !== 'false',
  breakers: [routingBreaker],
});
server.on('error', error => {
  logger.fatal('server.start_failed', { error });
  process.exitCode = 1;
});
server.listen(port, host, () => {
  monitor.start();
  logger.info('server.started', { url: `http://${host}:${server.address().port}`, mode, pid: process.pid });
  console.log(`OUTPOST: http://${host}:${server.address().port}`);
});

let stopping = false;
async function shutdown(reason, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  logger.info('server.stopping', { reason });
  monitor.stop();
  // Twardy limit – gdyby zamykanie połączeń się zawiesiło.
  setTimeout(() => { logger.error('server.shutdown_timeout'); process.exit(exitCode || 1); }, 10_000).unref();
  server.close(async error => {
    if (error) {
      logger.error('server.close_failed', { error });
      process.exitCode = 1;
    }
    const databaseModule = require.cache[require.resolve('./src/database/db')];
    if (databaseModule) {
      try {
        await databaseModule.exports.end();
      } catch (poolError) {
        logger.error('db.pool_close_failed', { error: poolError });
        process.exitCode = 1;
      }
    }
    logger.info('server.stopped', { reason });
    await logger.close();
    process.exitCode = process.exitCode || exitCode;
  });
  server.closeAllConnections?.();
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

// Globalna obsługa wyjątków: odrzucona obietnica jest logowana, a proces działa dalej;
// niezłapany wyjątek oznacza niespójny stan – logujemy go i kończymy proces kodem 1,
// aby supervisor (npm run start:supervised) uruchomił aplikację ponownie.
process.on('unhandledRejection', reason => {
  logger.error('process.unhandled_rejection', { error: reason instanceof Error ? reason : { message: String(reason) } });
  monitor.recordEvent('process.unhandled_rejection');
});
process.on('uncaughtException', error => {
  logger.fatal('process.uncaught_exception', { error });
  shutdown('uncaughtException', 1);
});
