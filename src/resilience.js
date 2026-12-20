// Mechanizmy odtwarzania po awarii: ponawianie z wykładniczym opóźnieniem
// oraz wyłącznik obwodu (circuit breaker) dla zależności zewnętrznych.
const { ServiceUnavailableError } = require('./errors');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function withRetry(operation, {
  retries = 2,
  baseDelayMs = 200,
  maxDelayMs = 3000,
  shouldRetry = () => true,
  onRetry = () => {},
  wait = sleep,
} = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= retries || !shouldRetry(error)) throw error;
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt) * (0.5 + Math.random() / 2);
      attempt += 1;
      onRetry(error, attempt, Math.round(delay));
      await wait(delay);
    }
  }
}

/**
 * Stany: closed (normalnie) → open (szybka odmowa po N błędach) →
 * half_open (po czasie resetTimeoutMs jedno próbne wywołanie) → closed.
 */
function createCircuitBreaker({
  name,
  failureThreshold = 5,
  resetTimeoutMs = 30_000,
  isFailure = () => true,
  logger,
  now = Date.now,
} = {}) {
  let state = 'closed';
  let failures = 0;
  let openedAt = 0;
  let lastError = null;
  let trialInFlight = false;

  function transition(next, fields = {}) {
    if (state === next) return;
    const previous = state;
    state = next;
    const level = next === 'open' ? 'error' : 'info';
    logger?.[level]('circuit.state_changed', { breaker: name, from: previous, to: next, ...fields });
  }

  async function exec(operation) {
    if (state === 'open') {
      if (now() - openedAt >= resetTimeoutMs) transition('half_open');
      else {
        throw new ServiceUnavailableError(`Usługa ${name} jest tymczasowo wyłączona po serii błędów. Spróbuj ponownie za ${Math.ceil((resetTimeoutMs - (now() - openedAt)) / 1000)} s.`, { code: 'CIRCUIT_OPEN' });
      }
    }
    if (state === 'half_open') {
      if (trialInFlight) throw new ServiceUnavailableError(`Usługa ${name} jest testowana po awarii. Spróbuj ponownie za chwilę.`, { code: 'CIRCUIT_OPEN' });
      trialInFlight = true;
    }
    try {
      const result = await operation();
      failures = 0;
      lastError = null;
      transition('closed');
      return result;
    } catch (error) {
      if (isFailure(error)) {
        failures += 1;
        lastError = error.message;
        if (state === 'half_open' || failures >= failureThreshold) {
          openedAt = now();
          transition('open', { failures, error: error.message });
        }
      }
      throw error;
    } finally {
      trialInFlight = false;
    }
  }

  return {
    exec,
    status: () => ({ name, state, failures, lastError, openedAt: openedAt ? new Date(openedAt).toISOString() : null }),
    reset: () => { failures = 0; lastError = null; transition('closed'); },
  };
}

module.exports = { withRetry, createCircuitBreaker, sleep };
