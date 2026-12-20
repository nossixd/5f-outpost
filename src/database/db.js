require("dotenv").config();
const { Pool } = require("pg");
const { withRetry } = require("../resilience");
const { isTransientDatabaseError } = require("../errors");

const required = ["DB_HOST", "DB_NAME", "DB_USER", "DB_PASSWORD"];
const missing = required.filter(name => process.env[name] === undefined || process.env[name] === "");
const port = process.env.DB_PORT === undefined ? 5432 : Number(process.env.DB_PORT);
if (missing.length || !Number.isInteger(port) || port < 1 || port > 65535) {
  const details = missing.length ? ` Brak: ${missing.join(", ")}.` : "";
  const invalidPort = !Number.isInteger(port) || port < 1 || port > 65535
    ? " DB_PORT musi być liczbą z zakresu 1–65535."
    : "";
  throw new Error(`Nieprawidłowa konfiguracja PostgreSQL.${details}${invalidPort}`);
}

const pool = new Pool({
  host: process.env.DB_HOST,
  port,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
});

// Bez tego handlera błąd bezczynnego połączenia (np. restart PostgreSQL) zakończyłby proces.
pool.logger = null;
pool.on("error", error => {
  if (pool.logger) pool.logger.error("db.idle_client_error", { code: error.code, msg: error.message });
  else console.error("[OUTPOST] Błąd bezczynnego połączenia PostgreSQL:", error.message);
});

// Odtwarzanie po awarii: tylko błędy NAWIĄZANIA połączenia są ponawiane
// (zapytanie nie dotarło do bazy, więc ponowienie jest bezpieczne także dla zapisów).
const isConnectError = error => isTransientDatabaseError(error)
  && ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH"].includes(error.code)
  || /timeout exceeded when trying to connect/i.test(error?.message || "");
const rawQuery = pool.query.bind(pool);
const rawConnect = pool.connect.bind(pool);
const retryOptions = {
  retries: 2,
  baseDelayMs: 300,
  shouldRetry: isConnectError,
  onRetry: (error, attempt, delayMs) => pool.logger?.warn("db.retry", { attempt, delayMs, code: error.code }),
};
pool.query = (...args) => (typeof args.at(-1) === "function" ? rawQuery(...args) : withRetry(() => rawQuery(...args), retryOptions));
pool.connect = (...args) => (args.length ? rawConnect(...args) : withRetry(() => rawConnect(), retryOptions));

module.exports = pool;
