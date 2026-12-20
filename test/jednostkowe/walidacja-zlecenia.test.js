// TESTY JEDNOSTKOWE – walidacja szkicu nowego zlecenia (src/orders.js → validateNewOrderDraft)
// Funkcja czysta: nie łączy się z bazą, tylko sprawdza i normalizuje dane wejściowe.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { validateNewOrderDraft } = require('../../src/orders');

const poprawnySzkic = (zmiany = {}) => ({
  vehicleId: 3,
  driverId: 2,
  clientId: null,
  pickupAddress: 'Warszawa, ul. Prosta 1',
  deliveryAddress: 'Kraków, ul. Długa 5',
  startLabel: 'Warszawa, ul. Prosta 1',
  destinationLabel: 'Kraków, ul. Długa 5',
  plannedAt: '2026-12-10T08:00:00+01:00',
  notes: '',
  ...zmiany,
});

// Sprawdza, że walidacja rzuca błąd z odpowiednim kodem HTTP.
const oczekujBledu = (dane, kod) => assert.throws(
  () => validateNewOrderDraft(dane),
  error => error.statusCode === kod,
);

describe('Jednostkowe: validateNewOrderDraft()', () => {
  it('przyjmuje poprawny szkic i zwraca znormalizowane dane', () => {
    const wynik = validateNewOrderDraft(poprawnySzkic({ notes: '  kruche  ' }));
    assert.equal(wynik.vehicleId, 3);
    assert.equal(wynik.clientId, null);
    assert.equal(wynik.notes, 'kruche');
  });

  it('puste uwagi zamienia na null', () => {
    assert.equal(validateNewOrderDraft(poprawnySzkic()).notes, null);
  });

  it('wymaga wybrania pojazdu (400)', () => {
    oczekujBledu(poprawnySzkic({ vehicleId: null }), 400);
  });

  it('odrzuca nieprawidłowy identyfikator kierowcy (400)', () => {
    oczekujBledu(poprawnySzkic({ driverId: -1 }), 400);
    oczekujBledu(poprawnySzkic({ driverId: '2' }), 400);
  });

  it('wymaga adresu załadunku (400)', () => {
    oczekujBledu(poprawnySzkic({ pickupAddress: '   ' }), 400);
  });

  it('odrzuca adres dłuższy niż 255 znaków (400)', () => {
    const dlugi = 'a'.repeat(256);
    oczekujBledu(poprawnySzkic({ pickupAddress: dlugi, startLabel: dlugi }), 400);
  });

  it('wykrywa niezgodność adresu z lokalizacją z podglądu trasy (409)', () => {
    oczekujBledu(poprawnySzkic({ deliveryAddress: 'Gdańsk' }), 409);
  });

  it('wymaga terminu ze strefą czasową (400)', () => {
    oczekujBledu(poprawnySzkic({ plannedAt: '2026-12-10T08:00:00' }), 400);
  });

  it('odrzuca brak danych i tablicę zamiast obiektu (400)', () => {
    oczekujBledu(null, 400);
    oczekujBledu([], 400);
  });
});
