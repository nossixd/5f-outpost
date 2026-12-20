// Prosty nadzorca procesu (Error Recovery): uruchamia index.js i po awarii
// (kod wyjścia ≠ 0) restartuje aplikację z wykładniczym opóźnieniem.
// Uruchomienie: npm run start:supervised
const { spawn } = require('node:child_process');
const path = require('node:path');

const entry = path.join(__dirname, '..', 'index.js');
const MAX_RESTARTS_PER_MINUTE = 5;
let restarts = [];
let child = null;
let stopping = false;

function log(event, fields = {}) {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level: event.includes('crash') ? 'error' : 'info', event, component: 'supervisor', ...fields })}\n`);
}

function startChild() {
  child = spawn(process.execPath, [entry], { stdio: 'inherit', env: process.env });
  log('supervisor.child_started', { pid: child.pid });
  child.on('exit', (code, signal) => {
    if (stopping) return process.exit(code ?? 0);
    if (code === 0) { log('supervisor.child_exited', { code }); return process.exit(0); }
    const now = Date.now();
    restarts = restarts.filter(at => now - at < 60_000);
    if (restarts.length >= MAX_RESTARTS_PER_MINUTE) {
      log('supervisor.crash_loop', { restarts: restarts.length, msg: 'Zbyt wiele awarii w ciągu minuty – rezygnuję z restartu.' });
      return process.exit(1);
    }
    const delayMs = Math.min(10_000, 500 * 2 ** restarts.length);
    restarts.push(now);
    log('supervisor.child_crashed', { code, signal, restartInMs: delayMs, restartNo: restarts.length });
    setTimeout(startChild, delayMs);
  });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { stopping = true; child?.kill(signal); });
}
startChild();
