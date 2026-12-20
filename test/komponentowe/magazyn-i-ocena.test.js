// TESTY KOMPONENTOWE – współpraca magazynu zleceń (src/orders.js, tryb demo)
// z modułem oceny opóźnień (src/delays.js). Sprawdzamy, czy decyzja zapisana
// w magazynie jest poprawnie uwzględniana przy ponownej ocenie zleceń.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createOrderStore } = require('../../src/orders');
const { evaluateDelay } = require('../../src/delays');

let magazyn;
const ocena = async id => evaluateDelay((await magazyn.list()).find(o => o.id === id), 5);

describe('Komponentowe: magazyn demo + ocena opóźnień', () => {
  beforeEach(() => { magazyn = createOrderStore('demo'); });

  it('dane startowe dają 3 alerty i 1 zlecenie bez danych', async () => {
    const wyniki = (await magazyn.list()).map(o => evaluateDelay(o, 5));
    assert.equal(wyniki.filter(o => o.notification).length, 3);
    assert.equal(wyniki.find(o => o.id === 'TR-004').status, 'missing_data');
  });

  it('zatwierdzenie zapisuje decyzję i usuwa alert', async () => {
    assert.equal(await magazyn.update('TR-001', 'approve'), true);
    const wynik = await ocena('TR-001');
    assert.equal(wynik.decision, 'approved');
    assert.ok(wynik.decisionAt);
    assert.equal(wynik.notification, null);
  });

  it('odrzucenie prognozy wymusza aktualizację ETA', async () => {
    await magazyn.update('TR-002', 'reject');
    const wynik = await ocena('TR-002');
    assert.equal(wynik.status, 'eta_update_required');
    assert.equal(wynik.delayMinutes, null);
  });

  it('nowe ETA po odrzuceniu kasuje decyzję i ocenia zlecenie od nowa', async () => {
    await magazyn.update('TR-002', 'reject');
    await magazyn.update('TR-002', 'reschedule', '2026-11-02T15:03:00+01:00');
    const wynik = await ocena('TR-002');
    assert.equal(wynik.decision, null);
    assert.equal(wynik.delayMinutes, 3);
    assert.equal(wynik.status, 'on_time');
  });

  it('nie da się zatwierdzić opóźnienia bez wiarygodnego ETA (409)', async () => {
    await assert.rejects(magazyn.update('TR-004', 'approve'), { statusCode: 409 });
  });

  it('nieznane zlecenie zwraca false i nie zmienia danych', async () => {
    const przed = await magazyn.list();
    assert.equal(await magazyn.update('TR-999', 'approve'), false);
    assert.deepEqual(await magazyn.list(), przed);
  });

  it('zakończenie transportu jest zapisywane, a ponowne kończy się konfliktem', async () => {
    const zakonczone = await magazyn.complete('TR-003', 'Dyspozytor');
    assert.equal(zakonczone.transportStatus, 'completed');
    assert.equal(zakonczone.completedBy, 'Dyspozytor');
    await assert.rejects(magazyn.complete('TR-003'), { statusCode: 409 });
  });
});
