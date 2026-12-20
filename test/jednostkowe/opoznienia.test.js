// TESTY JEDNOSTKOWE – moduł src/delays.js
// Testujemy pojedyncze funkcje w izolacji: bez serwera HTTP, bez bazy danych, bez przeglądarki.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { evaluateDelay, timestamp } = require('../../src/delays');

// Pomocnicza fabryka zlecenia – każdy test nadpisuje tylko to, co go interesuje.
const zlecenie = (zmiany = {}) => ({
  id: 'TR-100',
  route: 'Warszawa → Kraków',
  plannedAt: '2026-11-02T14:00:00+01:00',
  eta: '2026-11-02T14:00:00+01:00',
  etaReliable: true,
  ...zmiany,
});

describe('Jednostkowe: timestamp() – parsowanie dat', () => {
  it('akceptuje datę ISO ze strefą Z', () => {
    assert.equal(timestamp('2026-11-02T13:00:00Z'), Date.UTC(2026, 10, 2, 13, 0, 0));
  });

  it('akceptuje datę ISO z przesunięciem +01:00', () => {
    assert.equal(timestamp('2026-11-02T14:00:00+01:00'), Date.UTC(2026, 10, 2, 13, 0, 0));
  });

  it('odrzuca datę bez strefy czasowej (zwraca NaN)', () => {
    assert.ok(Number.isNaN(timestamp('2026-11-02T14:00:00')));
  });

  it('odrzuca tekst, null, liczbę i undefined', () => {
    for (const wartosc of ['jutro', null, 1730552400000, undefined, '']) {
      assert.ok(Number.isNaN(timestamp(wartosc)), `powinno być NaN dla: ${wartosc}`);
    }
  });
});

describe('Jednostkowe: evaluateDelay() – obliczanie opóźnienia', () => {
  it('liczy opóźnienie w minutach jako różnicę ETA i planu', () => {
    const wynik = evaluateDelay(zlecenie({ eta: '2026-11-02T14:25:00+01:00' }), 5);
    assert.equal(wynik.delayMinutes, 25);
    assert.equal(wynik.status, 'at_risk');
  });

  it('wcześniejszy przyjazd daje opóźnienie 0, a nie wartość ujemną', () => {
    const wynik = evaluateDelay(zlecenie({ eta: '2026-11-02T13:30:00+01:00' }), 5);
    assert.equal(wynik.delayMinutes, 0);
    assert.equal(wynik.status, 'on_time');
  });

  it('porównuje poprawnie daty w różnych strefach czasowych', () => {
    // 13:10 UTC == 14:10 +01:00 → 10 minut opóźnienia względem 14:00 +01:00
    const wynik = evaluateDelay(zlecenie({ eta: '2026-11-02T13:10:00Z' }), 5);
    assert.equal(wynik.delayMinutes, 10);
  });
});

describe('Jednostkowe: evaluateDelay() – próg pięciu minut', () => {
  it('dokładnie 5 minut NIE jest jeszcze ryzykiem opóźnienia', () => {
    const wynik = evaluateDelay(zlecenie({ eta: '2026-11-02T14:05:00+01:00' }), 5);
    assert.equal(wynik.status, 'on_time');
    assert.equal(wynik.notification, null);
  });

  it('5 minut i 1 sekunda przekracza próg i tworzy alert', () => {
    const wynik = evaluateDelay(zlecenie({ eta: '2026-11-02T14:05:01+01:00' }), 5);
    assert.equal(wynik.status, 'at_risk');
    assert.deepEqual(wynik.notification, {
      id: 'delay-TR-100', orderId: 'TR-100', message: 'Ryzyko opóźnienia: TR-100',
    });
  });

  it('odrzuca nieprawidłowy próg (ujemny, > 1440, NaN, tekst)', () => {
    for (const prog of [-1, 1441, NaN, '5', Infinity]) {
      assert.throws(() => evaluateDelay(zlecenie(), prog), RangeError, `próg: ${prog}`);
    }
  });

  it('akceptuje skrajne wartości progu 0 i 1440', () => {
    assert.doesNotThrow(() => evaluateDelay(zlecenie(), 0));
    assert.doesNotThrow(() => evaluateDelay(zlecenie(), 1440));
  });
});

describe('Jednostkowe: evaluateDelay() – brakujące i błędne dane', () => {
  it('brak ETA → status missing_data, bez zgadywania opóźnienia', () => {
    const wynik = evaluateDelay(zlecenie({ eta: null, etaReliable: false }), 5);
    assert.equal(wynik.status, 'missing_data');
    assert.equal(wynik.delayMinutes, null);
    assert.equal(wynik.notification, null);
  });

  it('ETA oznaczone jako niewiarygodne → missing_data, nawet gdy jest późno', () => {
    const wynik = evaluateDelay(zlecenie({ eta: '2026-11-02T18:00:00+01:00', etaReliable: false }), 5);
    assert.equal(wynik.status, 'missing_data');
  });

  it('błędny format daty planu → missing_data', () => {
    const wynik = evaluateDelay(zlecenie({ plannedAt: '02.11.2026 14:00' }), 5);
    assert.equal(wynik.status, 'missing_data');
    assert.equal(wynik.delayMinutes, null);
  });

  it('nie modyfikuje przekazanego obiektu (funkcja czysta)', () => {
    const wejscie = zlecenie({ eta: '2026-11-02T14:30:00+01:00' });
    const kopia = structuredClone(wejscie);
    evaluateDelay(wejscie, 5);
    assert.deepEqual(wejscie, kopia);
  });
});

describe('Jednostkowe: evaluateDelay() – skutki decyzji dyspozytora', () => {
  it('zatwierdzone opóźnienie: status at_risk, ale bez ponownego alertu', () => {
    const wynik = evaluateDelay(zlecenie({ eta: '2026-11-02T14:40:00+01:00', decision: 'approved' }), 5);
    assert.equal(wynik.status, 'at_risk');
    assert.equal(wynik.delayMinutes, 40);
    assert.equal(wynik.notification, null);
  });

  it('odrzucona prognoza: wymaga aktualizacji ETA i nie liczy opóźnienia', () => {
    const wynik = evaluateDelay(zlecenie({ eta: '2026-11-02T14:40:00+01:00', decision: 'rejected' }), 5);
    assert.equal(wynik.status, 'eta_update_required');
    assert.equal(wynik.etaReliable, false);
    assert.equal(wynik.delayMinutes, null);
    assert.equal(wynik.notification.message, 'Wymaga aktualizacji ETA: TR-100');
  });
});
