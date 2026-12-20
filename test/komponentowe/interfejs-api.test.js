// TESTY KOMPONENTOWE – interfejs dyspozytora (public/app.js) + serwer HTTP + magazyn demo.
// Kod przeglądarkowy app.js uruchamiamy w Node (moduł vm) z uproszczonym DOM-em,
// a jego wywołania fetch() trafiają do PRAWDZIWEGO serwera. Sprawdzamy więc cały
// przepływ: kliknięcie przycisku → żądanie HTTP → zapis w magazynie → odświeżony widok.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createServer } = require('../../src/server');

const kodAplikacji = readFileSync(path.join(__dirname, '../../public/app.js'), 'utf8');
const ID_ELEMENTOW = ['error', 'success', 'alerts', 'orders', 'details', 'detail-content', 'detail-actions',
  'detail-error', 'notifications', 'notification-list', 'notification-count', 'open-notifications', 'refresh',
  'eta-dialog', 'eta-order', 'eta-input', 'eta-error', 'eta-form', 'eta-cancel', 'complete-dialog',
  'complete-confirmation', 'complete-error', 'complete-confirm', 'complete-cancel'];

// Minimalna atrapa elementu DOM – tylko to, czego używa app.js.
function element() {
  return {
    children: [], listeners: {}, textContent: '', value: '', className: '',
    append(...n) { this.children.push(...n); },
    replaceChildren(...n) { this.children = n; },
    addEventListener(typ, fn) { this.listeners[typ] = fn; },
    checkValidity() { return !!this.value; },
    showModal() { this.open = true; },
    close() { this.open = false; },
  };
}

// Rekurencyjnie szuka przycisku o danym tekście (np. "Zatwierdź opóźnienie").
function przyciski(wezel, tekst, wynik = []) {
  if (wezel.textContent === tekst && wezel.listeners?.click) wynik.push(wezel);
  for (const dziecko of wezel.children || []) przyciski(dziecko, tekst, wynik);
  return wynik;
}

let serwer;
let ui;
let oczekujace;

// Czeka, aż wszystkie żądania fetch() wysłane przez interfejs zostaną obsłużone.
async function poczekajNaInterfejs() {
  while (oczekujace.size) await Promise.all([...oczekujace]);
  await new Promise(resolve => setImmediate(resolve));
}

beforeEach(async () => {
  serwer = createServer({ mode: 'demo' });
  await new Promise(resolve => serwer.listen(0, '127.0.0.1', resolve));
  const adres = `http://127.0.0.1:${serwer.address().port}`;
  ui = Object.fromEntries(ID_ELEMENTOW.map(id => [id, element()]));
  oczekujace = new Set();
  vm.runInNewContext(kodAplikacji, {
    document: { getElementById: id => ui[id], createElement: element, querySelectorAll: () => [] },
    fetch: (url, opcje) => {
      const zadanie = fetch(adres + url, opcje);
      const sledzone = zadanie.finally(() => oczekujace.delete(sledzone));
      oczekujace.add(sledzone);
      return zadanie;
    },
    Intl, Date, JSON, Number, String, encodeURIComponent, Promise,
  });
  await poczekajNaInterfejs();
});
afterEach(() => new Promise(resolve => serwer.close(resolve)));

describe('Komponentowe: interfejs ↔ API ↔ magazyn', () => {
  it('po starcie interfejs pobiera dane z API i pokazuje 3 alerty oraz 4 zlecenia', () => {
    assert.equal(ui['notification-count'].textContent, '3');
    assert.equal(ui.alerts.children.length, 3);
    assert.equal(ui.orders.children.length, 4);
    assert.equal(ui.error.textContent, '');
  });

  it('kliknięcie "Zatwierdź opóźnienie" zapisuje decyzję i zmniejsza liczbę alertów', async () => {
    przyciski(ui.alerts, 'Zatwierdź opóźnienie')[0].listeners.click();
    await poczekajNaInterfejs();
    assert.equal(ui['notification-count'].textContent, '2');
    const status = ui.orders.children[0].children[3].children[0].textContent;
    assert.equal(status, 'Opóźnienie potwierdzone · 25 min');
  });

  it('kliknięcie "Odrzuć prognozę" oznacza zlecenie do aktualizacji ETA', async () => {
    przyciski(ui.alerts, 'Odrzuć prognozę')[0].listeners.click();
    await poczekajNaInterfejs();
    assert.equal(ui.orders.children[0].children[2].textContent, 'Prognoza odrzucona');
    assert.equal(ui.orders.children[0].children[3].children[0].textContent, 'Wymaga aktualizacji ETA');
  });

  it('formularz zmiany czasu wysyła nowe ETA i usuwa alert', async () => {
    przyciski(ui.alerts, 'Zmień czas')[0].listeners.click(); // TR-001
    assert.equal(ui['eta-dialog'].open, true);
    ui['eta-input'].value = '2026-11-02T13:02:00.000Z'; // 2 min po planie (14:00 +01:00)
    ui['eta-form'].listeners.submit({ preventDefault() {} });
    await poczekajNaInterfejs();
    assert.equal(ui['eta-dialog'].open, false);
    assert.equal(ui['notification-count'].textContent, '2');
    assert.equal(ui.orders.children[0].children[3].children[0].textContent, 'W terminie');
  });

  it('zakończenie transportu pokazuje komunikat sukcesu i status "Zakończono"', async () => {
    przyciski(ui.orders, 'Zakończ transport')[0].listeners.click();
    assert.equal(ui['complete-dialog'].open, true);
    ui['complete-confirm'].listeners.click();
    await poczekajNaInterfejs();
    assert.match(ui.success.textContent, /^Transport TR-001 zakończono/);
    assert.equal(ui.orders.children[0].children[4].children[0].textContent, 'Zakończono');
  });

  it('konflikt z API (409) jest pokazany użytkownikowi w oknie potwierdzenia', async () => {
    // Inny dyspozytor kończy TR-001 bezpośrednio przez API, a nasz widok jest jeszcze nieodświeżony.
    const adres = `http://127.0.0.1:${serwer.address().port}`;
    await fetch(`${adres}/api/orders/TR-001/complete`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    przyciski(ui.orders, 'Zakończ transport')[0].listeners.click();
    ui['complete-confirm'].listeners.click();
    await poczekajNaInterfejs();
    assert.equal(ui['complete-error'].textContent, 'Transport został już zakończony.');
    assert.equal(ui['complete-dialog'].open, true); // okno zostaje otwarte
    assert.equal(ui.success.textContent, '');
  });

  it('pusty czas w formularzu ETA jest blokowany po stronie interfejsu (bez żądania do API)', () => {
    przyciski(ui.orders, 'Zmień czas')[3].listeners.click(); // TR-004
    ui['eta-input'].value = '';
    ui['eta-form'].listeners.submit({ preventDefault() {} });
    assert.equal(ui['eta-error'].textContent, 'Podaj prawidłowy czas przyjazdu.');
    assert.equal(oczekujace.size, 0);
  });
});
