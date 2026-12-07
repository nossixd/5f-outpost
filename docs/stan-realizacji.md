# Stan realizacji względem „Zajęcia 5 — Ocena 2”

## Historia 3 — zakończenie transportu (FR-01)

- Zaimplementowano wybór istniejącego zlecenia, podgląd statusu realizacji, przycisk
  zakończenia z potwierdzeniem oraz prezentację statusu i czasu zakończenia.
- Dodano `PATCH /api/orders/:id/complete`; nie przyjmuje tożsamości z przeglądarki.
  Demo jest ograniczone do połączeń lokalnych. PostgreSQL domyślnie odmawia operacji;
  jawny tryb demonstracyjny jest lokalny i nie zastępuje logowania.
- Dodano warunkowy atomowy zapis statusu i `completed_at`, migrację zachowującą dane,
  konflikt ponownego/równoczesnego zakończenia i odpowiedzi 400/403/404/409/503.
- Historia 3 realizuje zakończenie zlecenia transportowego w ramach FR-01, a nie
  obsługę zgłoszeń FR-03.
- Zakończenie jest objęte pełnym zestawem testów automatycznych. Test trwałości po
  restarcie wymaga `TEST_DATABASE_URL`; bieżące połączenie z `outpost_db` sprawdzono
  wyłącznie zapytaniami odczytującymi.

## Monitorowanie floty — FR-01

- Dodano jedną zakładkę „Monitorowanie tras” z funkcjami floty, API `GET /api/vehicles`, adapter PostgreSQL,
  zapytanie łączące pojazdy, trasy, lokalizacje i istniejące zlecenia oraz ocenę ETA
  przez FR-02.
- Migracja 004 tworzy trzy tabele i pięć symulowanych pojazdów z adresem, GPS,
  prędkością, trasą wielopunktową i powiązanym zleceniem; nie usuwa ani nie nadpisuje
  istniejących danych. Wiek lokalizacji powyżej 30 sekund jest sygnalizowany.
- Widok monitoringu przebudowano na szeroką mapę, panel szczegółów i tabelę aktywnych tras.
  Leaflet 1.9.4 zachowuje markery, polilinie i interakcje; MapLibre GL Leaflet renderuje
  ciemnogranatowe kafelki wektorowe OpenFreeMap z atrybucją OpenMapTiles i OpenStreetMap.
- Tabela i mapa aktywnych tras wymagają pojedynczego aktywnego zlecenia oraz geometrii
  powiązanej przez wewnętrzne `order_id`; marker identyfikuje pojazd po `vehicle_id`.
  Pozostałe pojazdy nadal są zwracane i liczone we flocie, ale nie są markerami aktywnych tras.
- Najnowsza pozycja GPS jest łączona po `vehicle_id`; zapis sprzed aktywnego zlecenia
  albo starszy niż 30 sekund jest oznaczany jako ostatnia znana pozycja z datą, a nie
  potwierdzenie bieżącej lokalizacji.
- Zapisane geometrie z PostgreSQL są opisane jako planowane; routing drogowy nie jest
  wywoływany podczas monitoringu ani nie jest udawany.
- Dodano backendowe, jawnie uruchamiane geokodowanie i routing ORS `driving-hgv`:
  weryfikacja punktów → podgląd `recommended`/`shortest` → osobne potwierdzenie.
  Geometria GeoJSON jest konwertowana do `{lat,lng}` i zapisywana jako nowy wiersz
  `route`; poprzedni rekord zostaje zachowany, a jego aktywność zmieniana jest
  transakcyjnie dopiero po zatwierdzeniu. Interfejs monitoringu nie został przebudowany
  ani nie otrzymał formularza routingu.
- `ORS_API_KEY` pozostaje po stronie backendu. Ograniczenia fizyczne pojazdu są
  opcjonalne, ponieważ aktualny ERD ich nie przechowuje; nie są podstawiane fikcyjne
  wartości. Dodano wymagane atrybucje dostawcy i dokumentację limitów hostowanego API.
- Testy jednostkowe ORS korzystają z atrap; integracyjny test zapisu/odczytu trasy
  jest ograniczony do bazy `outpost_test` i pomijany bez `TEST_DATABASE_URL`.
- Testy: **24 zaliczone, 0 błędów, 2 pominięte**; integracyjne testy PostgreSQL
  pominięto, aby nie uruchamiać ich migracji bez `outpost_test`. Weryfikacja
  przeglądarkowa potwierdziła mapę, markery, wybór tabeli i responsywny układ.
- Odczytowy `GET /api/vehicles` z istniejącej bazy `outpost_db` zwrócił 7 pojazdów:
  5 z aktywnym transportem i 2 bez zlecenia. Nie wykonano zapisów ani migracji.
- Dodano migrację 005 ERD. Nie uruchomiono jej na działającej bazie; przed wykonaniem
  wymagane są kopia zapasowa i świadome potwierdzenie operatora.

## Zakładka „Zlecenia” — tworzenie transportu

- Formularz pobiera wszystkie pojazdy, kierowców i klientów z ERD; wybór kierowcy i
  klienta jest opcjonalny. Pojazdy są oznaczone jako dostępne, zajęte lub nieaktywne;
  zajęte i nieaktywne są widoczne, ale nie można ich przypisać.
- Adresy są wyszukiwane przez backendowy geokoder ORS. Użytkownik wybiera dokładną
  propozycję dla załadunku i rozładunku, a dopiero potem jawnie uruchamia podgląd
  trasy. Geokoder priorytetyzuje Polskę przez Pelias `focus.point`, ale nie odcina
  wyników zagranicznych; propozycje pokazują miasto, region i kraj. Podgląd używa
  `driving-hgv`, wyświetla drogę, dystans i czas, nie tworzy tymczasowych wierszy i
  nie jest ponawiany przy odświeżaniu.
- Zlecenie musi użyć tego samego pojazdu i lokalizacji co podgląd. Backend jednorazowo
  konsumuje token, generuje numer `TR-...` pod blokadą PostgreSQL i w jednej
  transakcji zapisuje zlecenie, wpis historii oraz pełną geometrię `route_data`.
  Konflikt przypisania pojazdu/kierowcy lub błąd zapisu wycofuje transakcję.
- ERD nie ma statusu „zaplanowane” ani kolumny uwag. Początkowy status pozostaje
  `in_progress`, a uwagi są umieszczane w opisie początkowej historii statusu.
- Bieżące `.env` wskazuje `outpost_test`: odczyt wykazał pięć ciężarówek przypisanych
  po jednej do TR-001–TR-005 i brak Iveco. Odczyt osobnej bazy `outpost_db` wykazał
  siedem pojazdów, w tym dostępne Iveco S-Way oraz Volvo; nie zmieniano konfiguracji
  ani danych tej bazy.
- Testy pełne: **47 zaliczonych, 0 błędów, 4 pominięte**. Pominięte testy wymagają
  `TEST_DATABASE_URL` wskazującego `outpost_test`. Testy uruchomiono na atrapach;
  zapis integracyjny wykonano wyłącznie w `outpost_test` z usunięciem własnych
  tymczasowych rekordów. Nie wykonano migracji ani rzeczywistych żądań ORS.
- Przeglądarka zweryfikowała formularz, wybór lokalizacji, podgląd Leaflet i utworzenie
  `TR-006` z atrapami API; nie zapisano danych do PostgreSQL.

## Gotowe

- Monitorowanie tras i floty FR-01: jedno UI, API i mapa Leaflet/MapLibre z danymi z PostgreSQL,
  migracja starych tabel oraz ERD kompatybilna migracja 005.
- Historia 3 FR-01: interfejs, walidowane API, autoryzacja demonstracyjna, adaptery
  demo/PostgreSQL oraz idempotentna migracja.
- Historia 2 ze slajdu 18: oznaczenie ryzyka, powiadomienie w aplikacji, szczegóły,
  komunikat o niewystarczających danych. Widok przeglądarkowy i API.
- ADR-005–ADR-007 w ADR.md, specyfikacja i plan FR-02.
- Trzy alerty startowe, zatwierdzenie opóźnienia, odrzucenie niewiarygodnej prognozy
  z wymaganiem nowego ETA, daty decyzji i edycja ETA.
- Opis 4+1 i źródła diagramów dla zaimplementowanej historii: UML Component,
  Communication, Sequence, ERD i DFD w `docs/architektura.md`.
- Testy FR-02 oraz FR-01 uruchomione razem; testy trwałości wymagają osobnego
  `TEST_DATABASE_URL`.

## Czego jeszcze brakuje

Do materiałów na ocenę:

- Wyrenderowania źródeł UML do obrazów/PDF oraz sprawdzenia ich czytelności w prezentacji.
- Rozszerzenia projektu architektury i modelu danych na cały zakres FR-01–FR-04,
  jeżeli prowadzący wymaga diagramów całej aplikacji, a nie zrealizowanego wycinka.
- Uzgodnienia rozbieżności JavaScript (ADR i kod) / TypeScript (specyfikacja i konstytucja).
- Porównania widoku z dokładną makietą Figmy — plik graficzny nie był dostępny w
  bieżącym kontekście. Test trwałości po restarcie wymaga osobnego `TEST_DATABASE_URL`;
  nie przeprowadzono migracji na działającej bazie.
- Przeglądu zespołowego dokumentacji i rzeczywistego udziału AI przed oddaniem.

Do wdrożenia produkcyjnego (poza tą historią demonstracyjną):

- Dostawcy ETA i zasad oceny wiarygodności/aktualności danych; zatwierdzonego progu ryzyka.
- Uwierzytelniania i kontroli uprawnień (NFR-06), TLS (NFR-07).
- Pomiarów i potwierdzenia NFR-01–NFR-05 oraz NFR-10; kopii zapasowych i monitoringu.
- Źródła fizycznych lokalizacji GPS i automatycznego strumienia aktualizacji; obecna
  flota korzysta z pięciu statycznych, symulowanych pozycji w bazie.
- Pozostałych historii: rejestracji i obsługi zgłoszeń oraz raportów kosztów. Nie są
  wymagane do wykazania zrealizowanych historii.

Powiadomienia są wyliczane przy odczycie i prezentowane w aplikacji. Nie są wysyłane
przez e-mail/push i nie są automatycznie odświeżane w tle. Zapisywana jest ostatnia
decyzja z datą, bez pełnej historii zmian. Stan lokalny żyje do restartu procesu.

## Wykorzystanie AI

| Technologia AI | Obszar zastosowania | Rezultaty | Objętość pracy wykonanej z AI |
|---|---|---|---|
| OpenAI Codex (sesja asystenta; dokładna wersja modelu niepotwierdzona) | Analiza slajdów, implementacja FR-02, testy i dokumentacja | Kod serwera i interfejsu, ocena ryzyka, adaptery danych, testy, ADR i źródła diagramów | Niemal całość nowych zmian tej sesji przygotowana przez AI; nie jest to procent całego repozytorium ani pomiar czasu pracy zespołu |

Nie wykonano commitów ani pushowania. Praca pozostaje na gałęzi `nosal`.
