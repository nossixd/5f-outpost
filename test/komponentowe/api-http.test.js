// TESTY KOMPONENTOWE – serwer HTTP (src/server.js) + magazyn demo + ocena opóźnień.
// Uruchamiamy prawdziwy serwer na losowym porcie i wysyłamy do niego żądania HTTP,
// tak jak robi to przeglądarka. Baza PostgreSQL nie jest potrzebna (tryb demo).
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../../src/server');

let serwer;
let adres;

beforeEach(async () => {
  serwer = createServer({ mode: 'demo' });
  await new Promise(resolve => serwer.listen(0, '127.0.0.1', resolve));
  adres = `http://127.0.0.1:${serwer.address().port}`;
});
afterEach(() => new Promise(resolve => serwer.close(resolve)));

const patch = (sciezka, dane, naglowki = { 'Content-Type': 'application/json' }) =>
  fetch(adres + sciezka, { method: 'PATCH', headers: naglowki, body: JSON.stringify(dane) });
const znajdz = (dane, id) => dane.orders.find(o => o.id === id);

describe('Komponentowe: API /api/delays', () => {
  it('GET zwraca listę zleceń z obliczonym statusem opóźnienia', async () => {
    const odp = await fetch(`${adres}/api/delays`);
    assert.equal(odp.status, 200);
    assert.match(odp.headers.get('content-type'), /application\/json/);
    const dane = await odp.json();
    assert.equal(dane.orders.length, 4);
    assert.equal(znajdz(dane, 'TR-001').status, 'at_risk');
    assert.equal(znajdz(dane, 'TR-001').delayMinutes, 25);
    assert.equal(znajdz(dane, 'TR-004').status, 'missing_data');
  });

  it('serwuje stronę główną interfejsu', async () => {
    const odp = await fetch(`${adres}/`);
    assert.equal(odp.status, 200);
    assert.match(await odp.text(), /<html/i);
  });

  it('nieznany zasób zwraca 404', async () => {
    assert.equal((await fetch(`${adres}/nie-istnieje`)).status, 404);
  });
});

describe('Komponentowe: API PATCH /api/orders/:id – decyzje dyspozytora', () => {
  it('zatwierdzenie opóźnienia jest zapisane i widoczne w odpowiedzi', async () => {
    const odp = await patch('/api/orders/TR-001', { action: 'approve' });
    assert.equal(odp.status, 200);
    const tr = znajdz(await odp.json(), 'TR-001');
    assert.equal(tr.decision, 'approved');
    assert.equal(tr.notification, null);
  });

  it('zmiana jest trwała – kolejne GET zwraca zapisany stan', async () => {
    await patch('/api/orders/TR-002', { action: 'reject' });
    const dane = await (await fetch(`${adres}/api/delays`)).json();
    assert.equal(znajdz(dane, 'TR-002').status, 'eta_update_required');
  });

  it('podanie nowego ETA przelicza opóźnienie', async () => {
    const odp = await patch('/api/orders/TR-003', { action: 'reschedule', eta: '2026-11-02T16:02:00+01:00' });
    const tr = znajdz(await odp.json(), 'TR-003');
    assert.equal(tr.delayMinutes, 2);
    assert.equal(tr.status, 'on_time');
  });

  it('ETA bez strefy czasowej jest odrzucane (400)', async () => {
    const odp = await patch('/api/orders/TR-003', { action: 'reschedule', eta: '2026-11-02T16:02' });
    assert.equal(odp.status, 400);
  });

  it('nieznana akcja zwraca 400', async () => {
    assert.equal((await patch('/api/orders/TR-001', { action: 'usun' })).status, 400);
  });

  it('nieznane zlecenie zwraca 404', async () => {
    assert.equal((await patch('/api/orders/TR-999', { action: 'approve' })).status, 404);
  });

  it('zatwierdzenie bez wiarygodnego ETA zwraca konflikt 409', async () => {
    const odp = await patch('/api/orders/TR-004', { action: 'approve' });
    assert.equal(odp.status, 409);
    assert.match((await odp.json()).error, /zaktualizuj ETA/);
  });

  it('brak nagłówka JSON zwraca 415', async () => {
    const odp = await patch('/api/orders/TR-001', { action: 'approve' }, { 'Content-Type': 'text/plain' });
    assert.equal(odp.status, 415);
  });
});

describe('Komponentowe: API PATCH /api/orders/:id/complete – zakończenie transportu', () => {
  it('zakończenie zapisuje status, a ponowna próba daje 409', async () => {
    const odp = await patch('/api/orders/TR-001/complete', {});
    assert.equal(odp.status, 200);
    const dane = await odp.json();
    assert.equal(dane.order.status, 'completed');
    assert.ok(dane.order.completedAt);
    assert.equal((await patch('/api/orders/TR-001/complete', {})).status, 409);
  });

  it('żądanie z obcej domeny jest blokowane (403)', async () => {
    const odp = await patch('/api/orders/TR-001/complete', {},
      { 'Content-Type': 'application/json', Origin: 'https://zlosliwa-strona.example' });
    assert.equal(odp.status, 403);
  });
});

describe('Komponentowe: API – sygnalizowanie awarii źródła danych', () => {
  it('błąd źródła zwraca 503 bez szczegółów technicznych', async () => {
    await new Promise(resolve => serwer.close(resolve));
    serwer = createServer({ mode: 'demo', getOrders: async () => { throw new Error('password=tajne'); } });
    await new Promise(resolve => serwer.listen(0, '127.0.0.1', resolve));
    adres = `http://127.0.0.1:${serwer.address().port}`;
    const odp = await fetch(`${adres}/api/delays`);
    const tekst = await odp.text();
    assert.equal(odp.status, 503);
    assert.doesNotMatch(tekst, /tajne/);
  });
});
