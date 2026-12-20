// Strukturalny logger JSON (bez zależności zewnętrznych).
// Każde zdarzenie to jedna linia JSON: { time, level, event, msg, ...pola }.
// Ostatnie wpisy są trzymane w buforze pamięci (podgląd w panelu monitoringu),
// opcjonalnie dopisywane do pliku (LOG_FILE, domyślnie logs/outpost.log).
const fs = require('node:fs');
const path = require('node:path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, fatal: 50 };
const SENSITIVE = /pass(word)?|secret|token|authorization|cookie|api[-_]?key|code_verifier/i;

function redact(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 4) return '[…]';
  if (value instanceof Error) {
    return { name: value.name, message: value.message, code: value.code, statusCode: value.statusCode, stack: value.stack };
  }
  if (Array.isArray(value)) return value.slice(0, 50).map(item => redact(item, depth + 1));
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = SENSITIVE.test(key) ? '[REDACTED]' : redact(item, depth + 1);
  }
  return result;
}

function createLogger({
  level = process.env.LOG_LEVEL || 'info',
  file = null,
  bufferSize = 500,
  output = process.stdout,
  silent = false,
  baseFields = {},
} = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const buffer = [];
  const listeners = new Set();
  let stream = null;
  if (file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      stream = fs.createWriteStream(file, { flags: 'a' });
      stream.on('error', error => {
        stream = null;
        if (!silent) process.stderr.write(`[OUTPOST] Nie można zapisać logu do pliku: ${error.message}\n`);
      });
    } catch (error) {
      if (!silent) process.stderr.write(`[OUTPOST] Nie można otworzyć pliku logu: ${error.message}\n`);
    }
  }

  function write(levelName, event, fields = {}, inherited = {}) {
    if ((LEVELS[levelName] ?? 0) < threshold) return null;
    const { msg, ...rest } = fields instanceof Error ? { error: fields } : fields;
    const entry = {
      time: new Date().toISOString(),
      level: levelName,
      event,
      ...(msg ? { msg } : {}),
      ...redact({ ...baseFields, ...inherited, ...rest }),
    };
    buffer.push(entry);
    if (buffer.length > bufferSize) buffer.shift();
    const line = `${JSON.stringify(entry)}\n`;
    if (!silent) (LEVELS[levelName] >= LEVELS.error ? process.stderr : output).write(line);
    if (stream) stream.write(line);
    for (const listener of listeners) {
      try { listener(entry); } catch { /* słuchacz nie może przerwać logowania */ }
    }
    return entry;
  }

  function build(inherited) {
    const api = {};
    for (const name of Object.keys(LEVELS)) api[name] = (event, fields) => write(name, event, fields, inherited);
    api.child = fields => build({ ...inherited, ...fields });
    api.recent = ({ limit = 100, minLevel = 'debug' } = {}) => buffer
      .filter(entry => LEVELS[entry.level] >= (LEVELS[minLevel] ?? 0))
      .slice(-limit)
      .reverse();
    api.subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
    api.close = () => new Promise(resolve => (stream ? stream.end(resolve) : resolve()));
    // Zgodność z interfejsem console (np. routing.js wywołuje logger.warn(tekst, json)).
    api.log = (...args) => write('info', 'console', { msg: args.join(' ') }, inherited);
    return api;
  }
  return build({});
}

// Logger, który nic nie wypisuje – domyślny w testach i gdy nie przekazano loggera.
const silentLogger = createLogger({ silent: true, bufferSize: 200 });

module.exports = { createLogger, silentLogger, redact, LEVELS };
