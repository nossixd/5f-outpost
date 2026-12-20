// Hierarchia błędów aplikacji i mapowanie dowolnego wyjątku na odpowiedź HTTP.
class AppError extends Error {
  constructor(statusCode, message, { code, cause, details } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code || this.name;
    if (details) this.details = details;
  }
}
class ValidationError extends AppError { constructor(message, options) { super(400, message, { code: 'VALIDATION', ...options }); } }
class AuthenticationError extends AppError { constructor(message = 'Wymagane zalogowanie.', options) { super(401, message, { code: 'UNAUTHENTICATED', ...options }); } }
class ForbiddenError extends AppError { constructor(message = 'Brak uprawnień do tej operacji.', options) { super(403, message, { code: 'FORBIDDEN', ...options }); } }
class NotFoundError extends AppError { constructor(message = 'Nie znaleziono zasobu.', options) { super(404, message, { code: 'NOT_FOUND', ...options }); } }
class ConflictError extends AppError { constructor(message, options) { super(409, message, { code: 'CONFLICT', ...options }); } }
class RateLimitError extends AppError {
  constructor(message = 'Zbyt wiele prób. Spróbuj ponownie później.', { retryAfterSeconds, ...options } = {}) {
    super(429, message, { code: 'RATE_LIMITED', ...options });
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
class ServiceUnavailableError extends AppError { constructor(message = 'Usługa jest chwilowo niedostępna.', options) { super(503, message, { code: 'UNAVAILABLE', ...options }); } }

// Kody PostgreSQL: klasa 08 (połączenie), 57P (zamykanie serwera), 53 (zasoby).
const TRANSIENT_NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENOTFOUND', 'EPIPE', 'EAI_AGAIN']);
function isTransientDatabaseError(error) {
  const code = String(error?.code || '');
  return TRANSIENT_NETWORK_CODES.has(code) || code.startsWith('08') || code.startsWith('57P') || code.startsWith('53')
    || /Connection terminated|timeout exceeded when trying to connect/i.test(error?.message || '');
}
// Błędy programistyczne – nie są winą zależności, więc zwracamy 500, a nie 503.
function isProgrammingError(error) {
  return error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError || error instanceof SyntaxError;
}
const EXPOSED = new Set([400, 401, 403, 404, 405, 409, 413, 415, 422, 429, 502, 503, 504]);

/**
 * Zamienia wyjątek na { status, body, level }. Komunikaty błędów nieoczekiwanych
 * nie są ujawniane klientowi (mogą zawierać dane połączenia lub sekrety).
 */
function toHttpError(error, requestId) {
  const base = requestId ? { requestId } : {};
  if (error && EXPOSED.has(error.statusCode)) {
    return {
      status: error.statusCode,
      level: error.statusCode >= 500 ? 'error' : 'warn',
      headers: error.retryAfterSeconds ? { 'Retry-After': String(error.retryAfterSeconds) } : {},
      body: { error: error.message, code: error.code || `HTTP_${error.statusCode}`, ...base },
    };
  }
  if (error?.code === '23505') {
    return { status: 409, level: 'warn', headers: {}, body: { error: 'Rekord o takich danych już istnieje.', code: 'CONFLICT', ...base } };
  }
  if (error?.code === '23503') {
    return { status: 409, level: 'warn', headers: {}, body: { error: 'Operacja narusza powiązania danych.', code: 'CONFLICT', ...base } };
  }
  if (error?.code === '22P02') {
    return { status: 400, level: 'warn', headers: {}, body: { error: 'Nieprawidłowy format danych.', code: 'VALIDATION', ...base } };
  }
  if (isTransientDatabaseError(error)) {
    return { status: 503, level: 'error', headers: { 'Retry-After': '5' }, body: { error: 'Baza danych jest chwilowo niedostępna. Spróbuj ponownie za chwilę.', code: 'DB_UNAVAILABLE', ...base } };
  }
  if (isProgrammingError(error)) {
    return { status: 500, level: 'error', headers: {}, body: { error: 'Wewnętrzny błąd serwera. Zgłoś identyfikator żądania administratorowi.', code: 'INTERNAL', ...base } };
  }
  // Nieznana awaria źródła danych – bezpieczny, ogólny komunikat.
  return { status: 503, level: 'error', headers: { 'Retry-After': '5' }, body: { error: 'Nie udało się pobrać danych. Spróbuj ponownie.', code: 'UNAVAILABLE', ...base } };
}

module.exports = {
  AppError, ValidationError, AuthenticationError, ForbiddenError, NotFoundError, ConflictError,
  RateLimitError, ServiceUnavailableError, toHttpError, isTransientDatabaseError, isProgrammingError,
};
