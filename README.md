# OUTPOST

Lokalna aplikacja Node.js dla dyspozytorów transportu. Projekt zachowuje JavaScript,
natywne HTTP i PostgreSQL (`pg`); nie używa Express ani frameworka frontendowego.

Monitorowanie floty implementuje FR-01. Historia 3 implementuje również
**zakończenie zlecenia transportowego w ramach FR-01** — nie rejestrację ani zamykanie
zgłoszeń FR-03. Historia 2 obsługuje wykrywanie opóźnień (FR-02).

## Wymagania

- Node.js 22 lub nowszy.
- Tryb demo nie wymaga PostgreSQL.
- Tryb PostgreSQL wymaga serwera PostgreSQL, klienta `psql` i konfiguracji środowiska.

Leaflet nie wymaga klucza ani migracji mapowej. Monitoring PostgreSQL używa tabel
docelowego schematu ERD, który należy przygotować świadomie osobną migracją. Zachowaj
istniejący `.env`; testy migracji poniżej są ograniczone do osobnej bazy `outpost_test`
i nigdy nie uruchamiają migracji na `outpost_db`.

Jeżeli PostgreSQL nie jest zainstalowany, zainstaluj serwer PostgreSQL dla Windows
([instalator Windows](https://www.postgresql.org/download/windows/); wybierz także
Command Line Tools) i port 5432. Po instalacji sprawdź usługę i klienta w PowerShell:

```powershell
Get-Service *postgres*
psql --version
```

Jeśli `psql` nie jest w `PATH`, dodaj katalog `bin` właściwej wersji na czas bieżącej
sesji, np.:

```powershell
$env:Path = "C:\Program Files\PostgreSQL\17\bin;" + $env:Path
```

W razie potrzeby uruchom usługę jako administrator (`Start-Service postgresql-x64-17`;
użyj nazwy zwróconej przez `Get-Service`).

## Uruchomienie demonstracyjne

W terminalu PowerShell w VS Code:

```powershell
npm.cmd ci
$env:DATA_SOURCE = "demo"
npm.cmd start
```

Otwórz http://127.0.0.1:3000. Tryb demo ma cztery przykładowe zlecenia, obsługuje
historię 3 i FR-02. Zmiany demo są zachowane w pamięci do restartu. Dostęp
demonstracyjny do zakończenia transportu działa wyłącznie lokalnie; nie identyfikuje
rzeczywistego użytkownika. Monitoring floty wymaga `DATA_SOURCE=postgres`; w trybie
demo API celowo zwraca informację o braku bazy, zamiast używać tablic przykładowych
w przeglądarce.

W trybie PostgreSQL zakończenie transportu jest domyślnie zablokowane bez
autoryzatora. Dla lokalnego środowiska demonstracyjnego można jawnie ustawić
`DEMO_COMPLETION_AUTH=true`; przy domyślnym `HOST=127.0.0.1` dopuszcza to wyłącznie
lokalnego dyspozytora demonstracyjnego, nie administratora ani zdalnych klientów.
Żądanie musi też pochodzić z tego samego originu. Ta opcja nie zastępuje logowania
ani autoryzacji użytkowników w wdrożeniu współdzielonym/produkcyjnym — tam należy
podłączyć zaufany `authorizeCompletion`, który zwraca principal z rolą `dispatcher`.

## Obsługa błędów, monitorowanie, obserwowalność i bezpieczeństwo

| Obszar | Implementacja |
|---|---|
| Obsługa wyjątków | `src/errors.js` – hierarchia `AppError` (400/401/403/404/409/429/503), mapowanie błędów PostgreSQL; nieoczekiwane wyjątki → 500/503 z `requestId`, bez ujawniania szczegółów. Globalne `unhandledRejection`/`uncaughtException` w `index.js`, `clientError` serwera HTTP, błędy JS przeglądarki → `POST /api/client-errors` (`public/session.js`). |
| Error Recovery | `src/resilience.js` – ponawianie z wykładniczym backoffem i circuit breaker (OpenRouteService), ponawianie połączeń z PostgreSQL (`src/database/db.js`), łagodne zamykanie procesu, nadzorca `npm run start:supervised` (restart po awarii), ponawianie GET i baner offline w przeglądarce. |
| Logging | `src/logger.js` – logi JSON (konsola + `logs/outpost.log`), poziomy, `requestId` (nagłówek `X-Request-Id`), maskowanie haseł/tokenów/ciasteczek, zdarzenia audytowe `audit.*`, `auth.*`. |
| Monitoring i alerty | `src/monitoring.js` – metryki żądań (p95, odsetek 5xx), kontrole zdrowia (`GET /api/health`), reguły alertów (błędy 5xx, wolne odpowiedzi, nieudane logowania, błędy JS, pamięć, awaria zależności), webhook `ALERT_WEBHOOK_URL`, format Prometheus `GET /api/metrics`. Panel **Monitoring systemu** (administrator). |
| Użytkownicy i OAuth | `src/auth.js` – hasła scrypt, sesja w ciasteczku HttpOnly/SameSite, role admin/dispatcher/viewer (RBAC), blokada po 5 nieudanych próbach, ochrona CSRF (Origin). `src/oauth.js` – OAuth 2.0 Authorization Code + PKCE + state: GitHub (`GITHUB_CLIENT_ID/SECRET`) i lokalny dostawca demonstracyjny „OUTPOST SSO”. Panel **Użytkownicy** (administrator). |

Konta demonstracyjne (tworzone przy pierwszym uruchomieniu w `data/users.json`):
`admin@outpost.local / Admin123!`, `dyspozytor@outpost.local / Dyspozytor123!`,
`obserwator@outpost.local / Obserwator123!`. Zmień hasła po pierwszym logowaniu.

Logowanie przez GitHub: utwórz OAuth App (GitHub → Settings → Developer settings →
OAuth Apps), ustaw *Authorization callback URL* na
`http://127.0.0.1:3000/auth/oauth/github/callback` i wpisz `GITHUB_CLIENT_ID` oraz
`GITHUB_CLIENT_SECRET` w `.env`.

## Konfiguracja PostgreSQL w Windows

### 1. Utwórz bazę i użytkownika

Uruchom `psql -U postgres`, a w konsoli PostgreSQL (ustaw własne hasło przez bezpieczny
prompt `\password`, nie zapisuj go w repozytorium):

```sql
CREATE USER outpost_user WITH LOGIN;
\password outpost_user
CREATE DATABASE outpost OWNER outpost_user;
\q
```

Jeśli baza lub użytkownik już istnieją, pomiń ich tworzenie.

### 2. Skonfiguruj zmienne środowiskowe

W katalogu projektu utwórz lokalny plik `.env` na podstawie przykładu i uzupełnij
`DB_PASSWORD`:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
notepad .env
```

Jeżeli `.env` już istnieje, zachowaj jego ustawienia bazy i uzupełnij wyłącznie
brakujące zmienne; nie nadpisuj istniejących danych logowania. Ustaw
`DATA_SOURCE=postgres`, `DB_HOST=127.0.0.1`, `DB_PORT=5432`, nazwę istniejącej bazy,
użytkownika i hasło oraz `ORS_API_KEY` z panelu OpenRouteService. `.env` jest
ignorowany przez Git; nie dodawaj go do repozytorium. Klucz jest używany wyłącznie
przez backend i nigdy nie trafia do przeglądarki.

### Wyznaczanie zapisanej trasy na żądanie

Przed próbnym przeliczeniem ustaw `DB_NAME=outpost_test` w lokalnym `.env` i uruchom
aplikację ponownie. Endpointy routingu korzystają z `DB_NAME` aplikacji, a nie z
`TEST_DATABASE_URL`; upewnij się, że `outpost_test` ma przygotowany schemat ERD 005.
Nie wywołuj operacji `confirm` przy `DB_NAME=outpost_db`.

Obecna tabela ERD nie przechowuje wymiarów pojazdów ani dokładnych punktów załadunku
i rozładunku. Backend zwraca adresy oraz końce dotychczasowej geometrii do weryfikacji;
operator powinien wybrać dokładne lokalizacje przed wyznaczeniem nowej trasy. Geokodowanie
zwraca kandydatów, ale nie zapisuje ich automatycznie.

1. Pobierz kontekst zlecenia: `GET /api/routes/orders/TR-001/locations`.
2. Dla każdej nazwy/adresu wywołaj `POST /api/routes/geocode` z JSON-em
   `{"query":"Berlin, Germany"}` i wybierz właściwy wynik. Geokodowanie nie jest
   ograniczone do Polski; opcjonalne `countryCode` przyjmuje kod ISO alpha-3,
   np. `{"query":"Berlin","countryCode":"DEU"}`.
3. Wyznacz podgląd: `POST /api/routes/orders/TR-001/preview` z wybranymi punktami
   `{ "start": {"lat": 52.23, "lng": 21.01}, "destination": {"lat": 50.06, "lng": 19.94}, "confirmedLocations": true, "preference": "recommended" }`.
   Parametr `preference` może mieć wartość `recommended` albo `shortest`; druga oznacza
   optymalizację długości, nie czasu. Opcjonalne `restrictions` przyjmuje `length`,
   `width`, `height` (metry), `weight`, `axleload` (tony) i `hazmat` (boolean). Wysyłaj
   je tylko wtedy, gdy znane są rzeczywiste parametry konkretnej ciężarówki.
4. Sprawdź podgląd, dystans, czas i lokalizacje, a dopiero potem wywołaj
   `POST /api/routes/previews/{token}/confirm` z pustym obiektem JSON. Podgląd wygasa
   po 10 minutach. Samo odświeżanie monitoringu, otwarcie widoku i kliknięcie pojazdu
   nie wywołują usługi routingu.

Wyznaczanie/zapis wymaga `DATA_SOURCE=postgres`, lokalnego połączenia i tego samego
originu. Błędy usługi lub konflikty nie zmieniają zapisanej trasy. Zatwierdzenie
zapisuje nowy wiersz `route` z tablicą punktów `{lat,lng}`, kilometrami i minutami
oraz dezaktywuje poprzednią aktywną trasę w jednej transakcji. Poprzedni rekord
pozostaje w bazie. Nie ma formularza routingu w zakładce monitoringu.

ORS używa profilu `driving-hgv` i `vehicle_type: hgv`; wykorzystuje dostępne na mapie
ograniczenia dla pojazdów ciężarowych. Wymiary z ERD nie są znane, więc aplikacja ich
nie zgaduje. Obecne ograniczenia hostowanego Directions API obejmują 6 000 km i 50
waypointów na trasę. Limity liczby żądań zależą od planu/klucza i należy je sprawdzić
w bieżącym panelu HeiGIT; HTTP 429 jest obsługiwane bez automatycznych ponowień.
Zasady dostawcy i licencję sprawdź przed produkcyjnym wdrożeniem:
[Directions](https://giscience.github.io/openrouteservice/api-reference/endpoints/directions/),
[opcje routingu HGV](https://giscience.github.io/openrouteservice/api-reference/endpoints/directions/routing-options),
[geokoder](https://giscience.github.io/openrouteservice/api-reference/endpoints/geocoder/),
[limity hostowanego API](https://giscience.github.io/openrouteservice/hosted-api-restrictions)
i [API Playground / konto](https://openrouteservice.org/dev/#/api-docs) oraz
[warunki usługi](https://openrouteservice.org/terms-of-service/).
Host `api.openrouteservice.org` został zastąpiony przez `api.heigit.org`; obecne adresy
to `https://api.heigit.org/openrouteservice/v2/directions/...` i
`https://api.heigit.org/pelias/v1/search`, zgodnie z
[oficjalnym komunikatem migracyjnym HeiGIT](https://ask.openrouteservice.org/t/deprecating-api-openrouteservice-org-in-favour-of-api-heigit-org/7912).
Mapa zachowuje atrybucje OpenFreeMap, OpenMapTiles i OpenStreetMap; atrybucja
OpenRouteService / HeiGIT jest również widoczna.

### 3. Osobna baza testowa i migracja ERD

Nie uruchamiaj migracji 005 na `outpost_db` w ramach testów ani uruchamiania aplikacji.
Najpierw utwórz oddzielną bazę testową:

```powershell
createdb -h 127.0.0.1 -p 5432 -U outpost_user outpost_test
```

W katalogu głównym projektu przygotuj w `outpost_test` legacy schemat, na którym
testowana będzie migracja:

```powershell
psql -h 127.0.0.1 -p 5432 -U outpost_user -d outpost_test -v ON_ERROR_STOP=1 -f src/database/schema.sql
psql -h 127.0.0.1 -p 5432 -U outpost_user -d outpost_test -v ON_ERROR_STOP=1 -f src/database/migrations/003-complete-transport.sql
psql -h 127.0.0.1 -p 5432 -U outpost_user -d outpost_test -v ON_ERROR_STOP=1 -f src/database/migrations/004-fleet-monitoring.sql
```

Migracja 004 wprowadza pięć demonstracyjnych rekordów legacy do bazy testowej.
**Nie kopiuj ani nie uruchamiaj jej ponownie na bazie produkcyjnej z własnymi danymi.**
Ustaw `TEST_DATABASE_URL` w ignorowanym przez Git pliku `.env`, wskazując wyłącznie
dedykowaną bazę `outpost_test` (nie umieszczaj connection stringa w logach ani
repozytorium), po czym uruchom:

```powershell
psql -h 127.0.0.1 -p 5432 -U outpost_user -d outpost_test -v ON_ERROR_STOP=1 -f src/database/migrations/005-erd-schema.sql
npm.cmd test
```

Integracyjny test przed modyfikacją sprawdza, czy nazwa bazy zaczyna się od
`outpost_test`, ponownie uruchamia 005 i weryfikuje zachowanie pięciu pojazdów,
tras, GPS, statusów, decyzji i ETA. Konflikty migracji używają `DO NOTHING`, więc
ponowne uruchomienie nie nadpisuje nowszych danych docelowych starymi. Stare tabele
pozostają zachowane.

Migracja 003 dodaje status zakończenia. Migracja 004 tworzy tabele
`vehicles`, `vehicle_routes`, `vehicle_locations`, powiązania i pięć symulowanych
pojazdów z pozycjami, prędkością, adresem i geometrią trasy. Dane są dodawane przez
`ON CONFLICT DO NOTHING`. Wszystkie pojazdy demo są powiązane ze zleceniami
`TR-001`–`TR-005`; migracja dodaje brakujące `TR-004` i `TR-005` bez zmiany rekordów,
które już istnieją. Pozycje są symulowanymi zapisami bazy, nie danymi fizycznego GPS.

W zakładce „Monitorowanie tras” API `GET /api/vehicles` pobiera pozycję, trasę i aktualny
status zlecenia z docelowych tabel ERD. Tabela pokazuje też ocenę ETA z istniejącej logiki
FR-02. Pozycja starsza niż 30 sekund jest oznaczana jako nieaktualna; nie ma fizycznego
odbiornika ani automatycznego generatora nowych pomiarów.

Lista i liczniki są odświeżane bezpośrednio z tabeli `vehicle`. Pojazdy bez zlecenia
pozostają w danych floty i liczniku, ale nie otrzymują znacznika na mapie aktywnych
tras.

W odpowiedzi `GET /api/delays` pole `status` zachowuje dotychczasowe znaczenie oceny
ETA, a `transportStatus` opisuje wykonanie. Odpowiedź PATCH zakończenia zwraca
dodatkowo `order.status=completed` i `order.delayStatus` dla oceny ETA.

### Mapa Leaflet i OpenFreeMap

Widok „Monitorowanie tras” używa lokalnie serwowanego `leaflet@1.9.4` oraz
`maplibre-gl` z integracją MapLibre GL Leaflet do wyświetlania kafelków wektorowych
OpenFreeMap. Warstwa stylu jest granatowa, z przygaszonymi granicami i drogami oraz
wyróżnieniem wybranej, zapisanej geometrii. Nie są używane filtry CSS na kafelkach
rastrowych ani usługi routingu.

Publiczna instancja OpenFreeMap nie wymaga klucza ani rejestracji, nie deklaruje limitu
liczby żądań i dopuszcza użycie komercyjne, ale nie zapewnia SLA. Mapa wyświetla
atrybucję OpenFreeMap, OpenMapTiles i OpenStreetMap. CSP zezwala na pobieranie stylu,
kafelków i fontów wyłącznie z `tiles.openfreemap.org`; biblioteki JS są serwowane
lokalnie. Szczegóły: [OpenFreeMap](https://openfreemap.org/) i
[Quick Start](https://openfreemap.org/quick_start/).

Znaczniki i tabela aktywnych tras pokazują wyłącznie pojazdy z jednym aktywnym
zleceniem i zapisaną geometrią aktywnej trasy przypisaną do tego samego `order_id`.
Marker jest identyfikowany przez klucz `vehicle_id`, a trasa łączona przez klucz
`route.order_id`; identyfikatory legacy służą tylko do prezentacji. Kliknięcie
znacznika podświetla trasę i szczegóły jego własnego pojazdu. Pojazdy bez zlecenia,
zakończonego zlecenia lub geometrii pozostają w danych floty, lecz nie mają znacznika
aktywnej trasy. Brak geometrii nie powoduje rysowania odcinka prostego ani ponownego
wyznaczania trasy. GPS sprzed utworzenia bieżącego zlecenia oraz pomiar starszy niż
30 sekund są oznaczane jako ostatnia znana pozycja; interfejs pokazuje czas pomiaru
i nie traktuje go jako potwierdzenia położenia na nowej trasie.

### 4. Uruchom i sprawdź połączenie

Po migracji testowej uruchom aplikację jawnie na `outpost_test`, nie na
`outpost_db`:

```powershell
$env:DB_NAME = "outpost_test"
$env:DATA_SOURCE = "postgres"
npm.cmd start
```

Wartości `DB_HOST`, `DB_PORT`, `DB_USER` i `DB_PASSWORD` pochodzą z lokalnego `.env`;
nie wypisuj ich w terminalu ani logach. Domyślny host aplikacji to `127.0.0.1`, a port
`3000`. Autoryzacja zakończenia transportu pozostaje aktywna; bez skonfigurowanego
autoryzatora endpoint kończenia odpowiada HTTP 403. Integracyjny test używa wyłącznie
testowego autoryzatora i nie zmienia konfiguracji bezpieczeństwa aplikacji.

### 5. Sprawdź dane w bazie testowej

```powershell
psql -h 127.0.0.1 -p 5432 -U outpost_user -d outpost_test -c 'SELECT legacy_vehicle_id, registration_number FROM vehicle ORDER BY vehicle_id;'
psql -h 127.0.0.1 -p 5432 -U outpost_user -d outpost_test -c 'SELECT legacy_order_id, status, eta, decision FROM "order" ORDER BY order_id;'
```

Uruchom aplikację na `outpost_test`, a następnie sprawdź `GET /api/vehicles` i
`GET /api/delays`. Testy integracyjne w `npm.cmd test` dodatkowo potwierdzają update
ETA, kończenie i spójność między tymi endpointami.

Zakładka „Zlecenia” korzysta z `GET /api/orders` i `GET /api/orders/:id` do listy i
szczegółów oraz z `GET /api/orders/options` do pobrania dostępnych pojazdów, kierowców
i klientów. W trybie demo endpointy zwracają informację o wymaganym
`DATA_SOURCE=postgres`; nie podstawiają przykładowych rekordów.

Formularz pokazuje wszystkie pojazdy z bazy wraz ze stanem `Dostępny`, `Zajęty` albo
`Nieaktywny`; zajęte i nieaktywne pozycje są widoczne, lecz wyłączone. Dostępność jest
sprawdzana ponownie w transakcji przy tworzeniu, więc równoczesne żądania nie przypiszą
jednego pojazdu do dwóch aktywnych zleceń.

Geokoder preferuje lokalizacje w Polsce przez Pelias `focus.point`; to tylko
priorytetyzacja wyników, nie filtr kraju. Propozycje zawierają miejscowość, region i kraj,
a adresy zagraniczne nadal są dostępne. Formularz wymaga wybrania konkretnej propozycji,
a następnie wyznacza podgląd ORS przez `POST /api/routes/new-orders/preview`.
Podgląd nie tworzy tymczasowego zlecenia; token jest jednorazowy i wygasa po 10 minutach.
`POST /api/orders` ponownie sprawdza jego powiązanie z wybranym pojazdem i punktami,
a zlecenie, wpis historii statusu oraz geometria są zapisywane atomowo. Numer `TR-...`
jest nadawany przez backend z blokadą transakcyjną. Bieżący ERD dopuszcza wyłącznie
statusy `in_progress` i `completed`, dlatego nowe zlecenie otrzymuje `in_progress`;
uwagi trafiają do opisu początkowego wpisu historii, ponieważ tabela nie ma kolumny
`notes`.

Przed ręcznym sprawdzeniem tworzenia ustaw w lokalnym `.env` `DB_NAME=outpost_test`,
`DATA_SOURCE=postgres` i poprawny `ORS_API_KEY`, a następnie uruchom aplikację i użyj
zakładki „Zlecenia”. Nie uruchamiaj testowego zapisu przy `DB_NAME=outpost_db`.
Podgląd routingu wykonuje żądanie ORS dopiero po kliknięciu użytkownika; nie jest
uruchamiany przez odświeżanie listy ani monitoringu.

## Testy

```powershell
npm.cmd test
node db_test.js
```

Zestaw testów obejmuje logikę FR-02, HTTP i UI, konflikt współbieżny, status i czas
zakończenia, uprawnienia, błędne żądania oraz błąd bazy. Testy integracyjne PostgreSQL
są pomijane, jeżeli `TEST_DATABASE_URL` nie jest ustawiony. Aby je
uruchomić, ustaw `TEST_DATABASE_URL` w lokalnym `.env` na wcześniej przygotowaną
bazę `outpost_test`, a następnie ponownie uruchom `npm.cmd test`. Test zapisuje
wyłącznie rekordy o losowych identyfikatorach `IT-*` i usuwa tylko te rekordy.

Testy floty sprawdzają adapter PostgreSQL, świeżość GPS, aktywny endpoint pojazdów,
wybór wiersza i pojazdu, zapisane geometrie, lokalne zasoby MapLibre/Leaflet oraz CSP.
Testy zleceń obejmują powiązania ERD, formularz, walidację, numerację, powiązanie
podglądu z lokalizacjami i pojazdem oraz transakcyjny zapis z atrapą PostgreSQL.
Integracyjne testy zapisu do bazy wykonuj wyłącznie z `TEST_DATABASE_URL` wskazującym
dedykowaną bazę `outpost_test`.
Test integracyjny wymaga osobnej bazy `outpost_test` i jest pomijany bez
`TEST_DATABASE_URL`.

## Dokumentacja

- [Specyfikacja i plan historii 3 (FR-01)](specs/003-complete-transport/spec.md),
  [plan](specs/003-complete-transport/plan.md) i
  [zadania](specs/003-complete-transport/tasks.md).
- [Specyfikacja monitorowania floty FR-01](specs/004-fleet-monitoring/spec.md),
  [plan](specs/004-fleet-monitoring/plan.md) i
  [zadania](specs/004-fleet-monitoring/tasks.md).
- [Specyfikacja historii 2 (FR-02)](specs/002-delay-alerts/spec.md).
- [Decyzje architektoniczne](ADR.md), [architektura](docs/architektura.md) i
  [stan realizacji](docs/stan-realizacji.md).
