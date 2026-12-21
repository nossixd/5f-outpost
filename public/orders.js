const orderById = id => document.getElementById(id);
const orderStatusLabels = { in_progress: 'W realizacji', completed: 'Zakończone' };
const orderDate = value => value && Number.isFinite(Date.parse(value))
  ? new Date(value).toLocaleString('pl-PL') : 'Brak danych';
const textOrDash = value => value == null || value === '' ? '—' : String(value);
let orders = [];
let ordersLoaded = false;
let ordersLoading = false;
let orderRefreshPending = false;
let selectedLocations = { pickup: null, delivery: null };
let creationPreview = null;
let creatingOrder = false;
let previewingRoute = false;
let previewMap = null;
let previewMapBaseLayer = null;
let previewRouteLayers = [];
const geocodeTimers = { pickup: null, delivery: null };
const geocodeRequestIds = { pickup: 0, delivery: 0 };

function orderElement(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function orderButton(text, className, handler) {
  const button = orderElement('button', text, className);
  button.type = 'button';
  button.addEventListener('click', event => {
    event.stopPropagation();
    handler();
  });
  return button;
}

function vehicleLabel(vehicle) {
  if (!vehicle) return [];
  const model = vehicle.model && vehicle.brand
    && vehicle.model.toLocaleLowerCase('pl-PL').startsWith(vehicle.brand.toLocaleLowerCase('pl-PL'))
    ? vehicle.model
    : [vehicle.brand, vehicle.model].filter(Boolean).join(' ');
  return [vehicle.registration, model || null].filter(Boolean);
}

function ordersStatusBadge(status) {
  return orderElement('span', orderStatusLabels[status] || 'Nieznany status', `orders-status orders-status-${status || 'unknown'}`);
}

function renderOrders() {
  const query = orderById('orders-search').value.trim().toLocaleLowerCase('pl-PL');
  const statusFilter = orderById('orders-status-filter').value;
  const visible = orders.filter(order => {
    const matchesQuery = !query || order.id.toLocaleLowerCase('pl-PL').includes(query);
    return matchesQuery && (statusFilter === 'all' || order.status === statusFilter);
  });
  const rows = visible.map(order => {
    const row = document.createElement('tr');
    row.tabIndex = 0;
    row.addEventListener('click', () => openOrderDetails(order.id));
    row.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openOrderDetails(order.id);
      }
    });

    const orderCell = orderElement('td');
    orderCell.append(orderElement('strong', order.id), orderElement('small', textOrDash(order.route)));
    const vehicleCell = orderElement('td');
    const vehicleValues = vehicleLabel(order.vehicle);
    vehicleCell.append(orderElement('strong', vehicleValues[0] || '—'));
    if (vehicleValues[1]) vehicleCell.append(orderElement('small', vehicleValues[1]));
    const statusCell = orderElement('td');
    statusCell.append(ordersStatusBadge(order.status));
    const etaCell = orderElement('td', order.eta ? orderDate(order.eta) : 'Brak danych');
    if (order.eta && order.etaReliable !== true) etaCell.append(orderElement('small', 'Niepotwierdzone'));
    const actions = orderElement('td');
    actions.append(orderButton('Szczegóły', 'secondary orders-row-action', () => openOrderDetails(order.id)));
    if (order.canViewRoute) {
      actions.append(orderButton(
        order.status === 'completed' ? 'Pokaż trasę historyczną' : 'Pokaż trasę',
        'orders-row-action',
        () => showRouteInMonitoring(order.id),
      ));
    }

    row.append(
      orderCell,
      orderElement('td', textOrDash(order.pickupAddress)),
      orderElement('td', textOrDash(order.deliveryAddress)),
      vehicleCell,
      statusCell,
      orderElement('td', orderDate(order.plannedAt)),
      etaCell,
      actions,
    );
    return row;
  });
  if (!rows.length) {
    const row = document.createElement('tr');
    const message = orders.length ? 'Brak zleceń spełniających kryteria.' : 'Brak zleceń w bazie.';
    const cell = orderElement('td', message, 'orders-empty');
    cell.colSpan = 8;
    row.append(cell);
    rows.push(row);
  }
  orderById('orders-table-body').replaceChildren(...rows);
  orderById('orders-stat-all').textContent = String(orders.length);
  orderById('orders-stat-progress').textContent = String(orders.filter(order => order.status === 'in_progress').length);
  orderById('orders-stat-completed').textContent = String(orders.filter(order => order.status === 'completed').length);
  orderById('orders-result-count').textContent = `${visible.length} z ${orders.length}`;
}

async function loadOrders() {
  if (ordersLoading) {
    orderRefreshPending = true;
    return;
  }
  ordersLoading = true;
  const refresh = orderById('orders-refresh');
  refresh.disabled = true;
  orderById('orders-error').textContent = '';
  orderById('orders-success').textContent = '';
  orderById('orders-empty-source').hidden = true;
  try {
    const response = await fetch('/api/orders');
    const data = await response.json();
    if (!response.ok) {
      if (response.status === 503 && /DATA_SOURCE=postgres/.test(data.error || '')) {
        orderById('orders-empty-source').textContent = data.error;
        orderById('orders-empty-source').hidden = false;
        orders = [];
        ordersLoaded = true;
        renderOrders();
        return;
      }
      throw new Error(data.error || 'Nie udało się pobrać zleceń.');
    }
    if (!Array.isArray(data.orders)) throw new Error('API zwróciło nieprawidłowy format danych zleceń.');
    orders = data.orders;
    ordersLoaded = true;
    renderOrders();
  } catch (error) {
    orderById('orders-error').textContent = error.message || 'Nie udało się pobrać zleceń.';
  } finally {
    ordersLoading = false;
    refresh.disabled = false;
    if (orderRefreshPending) {
      orderRefreshPending = false;
      loadOrders();
    }
  }
}

function createField(kind) {
  const prefix = kind === 'pickup' ? 'order-pickup' : 'order-delivery';
  return {
    query: orderById(`${prefix}-query`),
    search: orderById(`${prefix}-search`),
    candidates: orderById(`${prefix}-candidates`),
    selected: orderById(`${prefix}-selected`),
  };
}

function setCreateError(message) {
  orderById('order-create-error').textContent = message || '';
}

function clearPreviewDrawing() {
  if (!previewMap) return;
  for (const layer of previewRouteLayers) previewMap.removeLayer(layer);
  previewRouteLayers = [];
}

function invalidateCreationPreview(message = '') {
  const hadPreview = Boolean(creationPreview);
  creationPreview = null;
  orderById('order-route-preview').hidden = true;
  orderById('order-route-status').textContent = hadPreview ? message : '';
  orderById('order-route-map-status').textContent = '';
  clearPreviewDrawing();
  updateCreationButtons();
}

function updateCreationButtons() {
  const vehicleSelect = orderById('order-vehicle');
  const hasVehicle = Boolean(vehicleSelect.value)
    && vehicleSelect.selectedOptions[0]?.dataset.availability === 'available';
  const hasLocations = Boolean(selectedLocations.pickup && selectedLocations.delivery);
  orderById('order-preview-route').disabled = previewingRoute || creatingOrder || !hasVehicle || !hasLocations;
  orderById('order-create-submit').disabled = creatingOrder || previewingRoute || !creationPreview;
}

function fillCreationSelect(select, placeholder, items, labelFor, isDisabled = () => false) {
  const options = [orderElement('option', placeholder)];
  options[0].value = '';
  for (const item of items) {
    const option = orderElement('option', labelFor(item));
    option.value = String(item.id);
    option.disabled = isDisabled(item);
    if (item.availability) option.dataset.availability = item.availability;
    options.push(option);
  }
  select.replaceChildren(...options);
}

function formatVehicleOption(vehicle) {
  const info = vehicleLabel(vehicle).join(' · ');
  const stateLabels = { available: 'Dostępny', busy: 'Zajęty', inactive: 'Nieaktywny' };
  const state = stateLabels[vehicle.availability] || 'Status nieznany';
  const activeOrders = Array.isArray(vehicle.active_order_ids) ? vehicle.active_order_ids : [];
  const assignment = vehicle.availability === 'busy' && activeOrders.length
    ? ` (${activeOrders.join(', ')})` : '';
  return `${info || `Pojazd ID ${vehicle.id}`} · ${state}${assignment}`;
}

async function loadCreationOptions() {
  const vehicleSelect = orderById('order-vehicle');
  const vehicleStatus = orderById('order-vehicle-status');
  vehicleSelect.replaceChildren(orderElement('option', 'Ładowanie dostępnych pojazdów…'));
  vehicleSelect.firstChild.value = '';
  vehicleStatus.textContent = '';
  try {
    const response = await fetch('/api/orders/options');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Nie udało się pobrać opcji zlecenia.');
    if (!Array.isArray(data.vehicles) || !Array.isArray(data.drivers) || !Array.isArray(data.clients)) {
      throw new Error('API zwróciło nieprawidłowe opcje zlecenia.');
    }
    const availableCount = data.vehicles.filter(vehicle => vehicle.availability === 'available').length;
    const busyCount = data.vehicles.filter(vehicle => vehicle.availability === 'busy').length;
    const inactiveCount = data.vehicles.filter(vehicle => vehicle.availability === 'inactive').length;
    const placeholder = !data.vehicles.length
      ? 'Brak pojazdów w bazie'
      : availableCount ? 'Wybierz dostępny pojazd' : 'Brak dostępnych pojazdów';
    fillCreationSelect(
      vehicleSelect,
      placeholder,
      data.vehicles,
      formatVehicleOption,
      vehicle => vehicle.availability !== 'available',
    );
    if (!data.vehicles.length) {
      vehicleStatus.textContent = 'W bazie nie ma zarejestrowanych pojazdów.';
    } else if (!availableCount) {
      const counts = [];
      if (busyCount) counts.push(`zajęte: ${busyCount}`);
      if (inactiveCount) counts.push(`nieaktywne: ${inactiveCount}`);
      vehicleStatus.textContent = `Brak wolnych pojazdów (${counts.join(', ')}). Pojazdy pozostają widoczne, ale nie można ich przypisać.`;
    } else {
      vehicleStatus.textContent = `Dostępne pojazdy: ${availableCount}. Zajęte i nieaktywne są widoczne, ale niedostępne do wyboru.`;
    }
    fillCreationSelect(orderById('order-driver'), 'Bez przypisanego kierowcy', data.drivers,
      driver => driver.name || `Kierowca ID ${driver.id}`);
    fillCreationSelect(orderById('order-client'), 'Bez przypisanego klienta', data.clients,
      client => client.address ? `${client.name} · ${client.address}` : client.name);
    updateCreationButtons();
  } catch (error) {
    vehicleSelect.replaceChildren(orderElement('option', 'Nie udało się pobrać pojazdów'));
    vehicleSelect.firstChild.value = '';
    vehicleStatus.textContent = '';
    setCreateError(error.message || 'Nie udało się pobrać danych formularza.');
    updateCreationButtons();
  }
}

function renderGeocodeCandidates(kind, candidates) {
  const field = createField(kind);
  field.candidates.replaceChildren();
  if (!candidates.length) {
    field.candidates.append(orderElement('p', 'Brak propozycji. Doprecyzuj adres.', 'order-geocode-empty'));
    return;
  }
  const items = candidates.map(candidate => {
    const option = orderButton(candidate.label, 'order-geocode-candidate', () => {
      selectedLocations[kind] = {
        label: candidate.label,
        location: { lat: candidate.location.lat, lng: candidate.location.lng },
      };
      field.query.value = candidate.label;
      field.selected.textContent = `Wybrano: ${candidate.label}`;
      for (const item of field.candidates.querySelectorAll('[role="option"]')) {
        item.setAttribute('aria-selected', String(item === option));
      }
      invalidateCreationPreview('Lokalizacja została zmieniona. Wyznacz nowy podgląd trasy.');
      updateCreationButtons();
    });
    const locationDetails = [...new Set([candidate.city, candidate.region, candidate.country]
      .filter(value => typeof value === 'string' && value.trim()))];
    option.replaceChildren(orderElement('span', candidate.label));
    if (locationDetails.length) {
      option.append(orderElement('small', locationDetails.join(' · ')));
    }
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    return option;
  });
  field.candidates.replaceChildren(...items);
}

async function searchOrderLocation(kind) {
  const field = createField(kind);
  const query = field.query.value.trim();
  if (query.length < 2) {
    setCreateError('Wpisz co najmniej 2 znaki adresu lub miejscowości.');
    return;
  }
  if (geocodeTimers[kind]) clearTimeout(geocodeTimers[kind]);
  const requestId = ++geocodeRequestIds[kind];
  field.search.disabled = true;
  field.candidates.replaceChildren(orderElement('p', 'Wyszukiwanie lokalizacji…', 'order-geocode-empty'));
  setCreateError('');
  try {
    const response = await fetch('/api/routes/geocode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    const data = await response.json();
    if (requestId !== geocodeRequestIds[kind]) return;
    if (!response.ok) throw new Error(data.error || 'Geokodowanie nie powiodło się.');
    if (!Array.isArray(data.candidates)
      || data.candidates.some(item => typeof item.label !== 'string'
        || !Number.isFinite(item.location?.lat) || !Number.isFinite(item.location?.lng)
        || ['city', 'region', 'country'].some(key => item[key] != null && typeof item[key] !== 'string'))) {
      throw new Error('Geokoder zwrócił nieprawidłowe propozycje.');
    }
    renderGeocodeCandidates(kind, data.candidates);
  } catch (error) {
    if (requestId === geocodeRequestIds[kind]) {
      field.candidates.replaceChildren(orderElement('p', error.message || 'Nie udało się wyszukać lokalizacji.', 'order-geocode-empty'));
    }
  } finally {
    if (requestId === geocodeRequestIds[kind]) field.search.disabled = false;
  }
}

function addPreviewMapBaseLayer() {
  if (!previewMap || previewMapBaseLayer || !window.outpostMapStyle
    || !window.L || typeof window.L.maplibreGL !== 'function') return;
  try {
    const style = JSON.parse(JSON.stringify(window.outpostMapStyle));
    previewMapBaseLayer = window.L.maplibreGL({ style, attributionControl: false }).addTo(previewMap);
    previewMap.attributionControl.addAttribution(
      '<a href="https://openfreemap.org/">OpenFreeMap</a> · <a href="https://www.openmaptiles.org/">© OpenMapTiles</a> · <a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a> · OpenRouteService / HeiGIT',
    );
    previewMap.invalidateSize({ pan: false });
  } catch (error) {
    orderById('order-route-map-status').textContent = 'Nie udało się załadować podkładu mapy; geometria trasy pozostaje dostępna.';
    console.error('Nie udało się zainicjalizować mapy podglądu zlecenia.', error);
  }
}

function initializeOrderPreviewMap() {
  if (!window.L) {
    orderById('order-route-map-status').textContent = 'Nie udało się załadować Leaflet.';
    return;
  }
  if (!previewMap) {
    previewMap = window.L.map('order-route-preview-map', { minZoom: 4, zoomControl: true })
      .setView([52.1, 19.2], 6);
    previewMap.attributionControl.addAttribution(
      '<a href="https://openfreemap.org/">OpenFreeMap</a> · <a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a>',
    );
    document.addEventListener('outpost-map-ready', addPreviewMapBaseLayer);
  }
  addPreviewMapBaseLayer();
  if (window.outpostMapReady && window.outpostMapError) {
    orderById('order-route-map-status').textContent = 'Podkład mapy jest niedostępny; pokazano wyłącznie geometrię zwróconą przez routing.';
  }
}

function renderOrderRoutePreview(preview) {
  const coordinates = preview?.coordinates;
  if (!preview || typeof preview.token !== 'string' || !preview.token
    || !Array.isArray(coordinates) || coordinates.length < 2
    || coordinates.some(point => !Number.isFinite(point.lat) || !Number.isFinite(point.lng))) {
    throw new Error('Podgląd nie zawiera prawidłowej geometrii drogowej.');
  }
  if (preview.distanceKm <= 0 || !Number.isFinite(preview.distanceKm)
    || preview.durationMinutes <= 0 || !Number.isFinite(preview.durationMinutes)) {
    throw new Error('Podgląd nie zawiera prawidłowego dystansu lub czasu przejazdu.');
  }
  creationPreview = preview;
  orderById('order-route-distance').textContent = `${new Intl.NumberFormat('pl-PL', { maximumFractionDigits: 2 }).format(preview.distanceKm)} km`;
  const hours = Math.floor(preview.durationMinutes / 60);
  const remainingMinutes = preview.durationMinutes % 60;
  orderById('order-route-duration').textContent = hours
    ? `${hours} godz. ${remainingMinutes} min`
    : `${remainingMinutes} min`;
  orderById('order-route-preview').hidden = false;
  orderById('order-route-status').textContent = 'Rzeczywista trasa drogowa gotowa do zatwierdzenia.';
  initializeOrderPreviewMap();
  clearPreviewDrawing();
  if (previewMap) {
    const line = window.L.polyline(coordinates.map(point => [point.lat, point.lng]), {
      color: '#3B82F6',
      weight: 5,
      opacity: 0.95,
    }).addTo(previewMap);
    const origin = window.L.circleMarker(
      [selectedLocations.pickup.location.lat, selectedLocations.pickup.location.lng],
      { radius: 6, color: '#dcecff', weight: 2, fillColor: '#3B82F6', fillOpacity: 1 },
    ).addTo(previewMap);
    const destination = window.L.circleMarker(
      [selectedLocations.delivery.location.lat, selectedLocations.delivery.location.lng],
      { radius: 6, color: '#dcecff', weight: 2, fillColor: '#e5a353', fillOpacity: 1 },
    ).addTo(previewMap);
    previewRouteLayers = [line, origin, destination];
    previewMap.fitBounds(window.L.latLngBounds(coordinates.map(point => [point.lat, point.lng])), { padding: [28, 28] });
    setTimeout(() => previewMap.invalidateSize({ pan: false }), 0);
  }
  updateCreationButtons();
}

async function previewNewOrderRoute() {
  if (!selectedLocations.pickup || !selectedLocations.delivery || !orderById('order-vehicle').value) return;
  previewingRoute = true;
  invalidateCreationPreview();
  updateCreationButtons();
  orderById('order-route-status').textContent = 'Wyznaczanie trasy po drogach…';
  setCreateError('');
  try {
    const response = await fetch('/api/routes/new-orders/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        vehicleId: Number(orderById('order-vehicle').value),
        start: selectedLocations.pickup.location,
        destination: selectedLocations.delivery.location,
        startLabel: selectedLocations.pickup.label,
        destinationLabel: selectedLocations.delivery.label,
        preference: orderById('order-route-preference').value,
        confirmedLocations: true,
      }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Nie udało się wyznaczyć trasy.');
    renderOrderRoutePreview(data.preview);
  } catch (error) {
    invalidateCreationPreview();
    orderById('order-route-status').textContent = error.message || 'Nie udało się wyznaczyć trasy.';
    setCreateError(error.message || 'Nie udało się wyznaczyć trasy.');
  } finally {
    previewingRoute = false;
    updateCreationButtons();
  }
}

function orderDraftForCreate() {
  const plannedValue = orderById('order-planned-at').value;
  const plannedAt = new Date(plannedValue);
  if (!Number.isFinite(plannedAt.getTime())) throw new Error('Podaj planowany termin dostawy.');
  if (!creationPreview) throw new Error('Najpierw wyznacz podgląd trasy.');
  return {
    previewToken: creationPreview.token,
    vehicleId: Number(orderById('order-vehicle').value),
    driverId: orderById('order-driver').value ? Number(orderById('order-driver').value) : null,
    clientId: orderById('order-client').value ? Number(orderById('order-client').value) : null,
    pickupAddress: selectedLocations.pickup.label,
    deliveryAddress: selectedLocations.delivery.label,
    plannedAt: plannedAt.toISOString(),
    notes: orderById('order-notes').value.trim() || null,
    start: selectedLocations.pickup.location,
    destination: selectedLocations.delivery.location,
    startLabel: selectedLocations.pickup.label,
    destinationLabel: selectedLocations.delivery.label,
    confirmedLocations: true,
  };
}

async function createNewOrder() {
  if (creatingOrder || !creationPreview) return;
  let command;
  try {
    if (!orderById('order-create-form').checkValidity()) {
      orderById('order-create-form').reportValidity();
      return;
    }
    if (!selectedLocations.pickup || !selectedLocations.delivery) {
      throw new Error('Wybierz i potwierdź oba adresy.');
    }
    command = orderDraftForCreate();
  } catch (error) {
    setCreateError(error.message);
    return;
  }
  creatingOrder = true;
  updateCreationButtons();
  setCreateError('');
  orderById('order-route-status').textContent = 'Zapisywanie zlecenia i trasy…';
  try {
    const response = await fetch('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Nie udało się utworzyć zlecenia.');
    if (!data.order || typeof data.order.id !== 'string') throw new Error('Serwer nie zwrócił numeru utworzonego zlecenia.');
    orderById('order-create-dialog').close();
    orderById('orders-search').value = '';
    orderById('orders-status-filter').value = 'all';
    document.dispatchEvent(new CustomEvent('outpost-refresh-fleet'));
    await loadOrders();
    orderById('orders-success').textContent = `Utworzono zlecenie ${data.order.id}. Zapisano geometrię trasy.`;
  } catch (error) {
    invalidateCreationPreview('Zapis nie powiódł się. Przed ponowną próbą wyznacz nowy podgląd.');
    setCreateError(error.message || 'Nie udało się utworzyć zlecenia.');
  } finally {
    creatingOrder = false;
    updateCreationButtons();
  }
}

function openCreateOrderDialog() {
  orderById('order-create-form').reset();
  selectedLocations = { pickup: null, delivery: null };
  for (const kind of ['pickup', 'delivery']) {
    const field = createField(kind);
    field.candidates.replaceChildren();
    field.selected.textContent = 'Nie wybrano lokalizacji.';
    geocodeRequestIds[kind]++;
    if (geocodeTimers[kind]) clearTimeout(geocodeTimers[kind]);
  }
  invalidateCreationPreview();
  setCreateError('');
  orderById('order-route-map-status').textContent = '';
  orderById('order-create-dialog').showModal();
  loadCreationOptions();
}

function bindOrderCreation() {
  orderById('order-add').addEventListener('click', openCreateOrderDialog);
  orderById('order-create-close').addEventListener('click', () => orderById('order-create-dialog').close());
  orderById('order-create-cancel').addEventListener('click', () => orderById('order-create-dialog').close());
  orderById('order-create-form').addEventListener('submit', event => event.preventDefault());
  orderById('order-vehicle').addEventListener('change', () => {
    invalidateCreationPreview('Pojazd został zmieniony. Wyznacz nowy podgląd trasy.');
    updateCreationButtons();
  });
  orderById('order-route-preference').addEventListener('change', () => {
    invalidateCreationPreview('Kryterium trasy zostało zmienione. Wyznacz nowy podgląd.');
  });
  for (const kind of ['pickup', 'delivery']) {
    const field = createField(kind);
    field.search.addEventListener('click', () => searchOrderLocation(kind));
    field.query.addEventListener('input', () => {
      selectedLocations[kind] = null;
      field.selected.textContent = 'Nie wybrano lokalizacji.';
      field.candidates.replaceChildren();
      field.search.disabled = false;
      geocodeRequestIds[kind]++;
      if (geocodeTimers[kind]) clearTimeout(geocodeTimers[kind]);
      invalidateCreationPreview('Adres został zmieniony. Wybierz ponownie lokalizację i wyznacz trasę.');
      updateCreationButtons();
      if (field.query.value.trim().length >= 3) {
        geocodeTimers[kind] = setTimeout(() => searchOrderLocation(kind), 650);
      }
    });
  }
  orderById('order-preview-route').addEventListener('click', previewNewOrderRoute);
  orderById('order-create-submit').addEventListener('click', createNewOrder);
}

function appendDetail(fields, label, value) {
  fields.append(orderElement('dt', label), orderElement('dd', textOrDash(value)));
}

function routeDescription(route) {
  if (!route) return 'Brak aktywnej trasy';
  const details = [`Aktywna trasa ${route.id}`];
  if (route.distanceKm != null) details.push(`${route.distanceKm} km`);
  if (route.durationMinutes != null) details.push(`${route.durationMinutes} min`);
  if (!route.geometryAvailable) details.push('brak geometrii');
  return details.join(' · ');
}

function renderOrderDetails(order) {
  const fields = orderById('order-detail-fields');
  fields.replaceChildren();
  const vehicleValues = vehicleLabel(order.vehicle);
  const eta = order.eta
    ? `${orderDate(order.eta)}${order.etaReliable === true ? '' : ' · niepotwierdzone'}`
    : 'Brak danych';
  const details = [
    ['Numer zlecenia', order.id],
    ['Trasa', order.route],
    ['Załadunek', order.pickupAddress],
    ['Rozładunek', order.deliveryAddress],
    ['Klient', order.client?.name],
    ['Adres klienta', order.client?.address],
    ['Kierowca', order.driver],
    ['Pojazd', vehicleValues.join(' · ') || null],
    ['Status', orderStatusLabels[order.status] || 'Nieznany status'],
    ['Utworzono', orderDate(order.createdAt)],
    ['Planowana dostawa', orderDate(order.plannedAt)],
    ['ETA', eta],
    ['Aktywna trasa', routeDescription(order.activeRoute)],
    ['Zakończono', orderDate(order.completedAt)],
  ];
  for (const [label, value] of details) appendDetail(fields, label, value);

  const historyList = orderById('order-status-history');
  const historyEntries = (order.statusHistory || []).map(entry => {
    const item = orderElement('li');
    const transition = `${orderStatusLabels[entry.oldStatus] || textOrDash(entry.oldStatus)} → ${orderStatusLabels[entry.newStatus] || 'Nieznany status'}`;
    item.append(orderElement('strong', transition));
    item.append(orderElement('small', orderDate(entry.changedAt)));
    if (entry.description) item.append(orderElement('p', entry.description));
    if (entry.changedBy) item.append(orderElement('small', `Użytkownik: ${entry.changedBy}`));
    return item;
  });
  if (!historyEntries.length) historyEntries.push(orderElement('li', 'Brak historii statusów.', 'orders-history-empty'));
  historyList.replaceChildren(...historyEntries);

  const actions = [];
  if (order.canViewRoute) {
    actions.push(orderButton(
      order.status === 'completed' ? 'Pokaż trasę historyczną' : 'Pokaż trasę w monitoringu',
      'orders-row-action',
      () => {
      orderById('order-details-dialog').close();
      showRouteInMonitoring(order.id);
      },
    ));
  }
  orderById('order-detail-actions').replaceChildren(...actions);
}

async function openOrderDetails(id) {
  const dialog = orderById('order-details-dialog');
  orderById('order-detail-error').textContent = '';
  orderById('order-detail-fields').replaceChildren();
  orderById('order-status-history').replaceChildren();
  orderById('order-detail-actions').replaceChildren();
  dialog.showModal();
  try {
    const response = await fetch(`/api/orders/${encodeURIComponent(id)}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Nie udało się pobrać szczegółów zlecenia.');
    if (!data.order || data.order.id !== id) throw new Error('API zwróciło nieprawidłowe szczegóły zlecenia.');
    renderOrderDetails(data.order);
  } catch (error) {
    orderById('order-detail-error').textContent = error.message || 'Nie udało się pobrać szczegółów zlecenia.';
  }
}

function showRouteInMonitoring(orderId) {
  orderById('orders-view').hidden = true;
  orderById('fleet-view').hidden = false;
  orderById('delays-view').hidden = false;
  orderById('page-title').textContent = 'Monitorowanie tras';
  document.title = 'OUTPOST · Monitorowanie tras';
  orderById('orders-tab').classList.remove('active');
  orderById('orders-tab').removeAttribute('aria-current');
  orderById('complaints-tab').classList.remove('active');
  orderById('complaints-tab').removeAttribute('aria-current');
  orderById('delays-tab').classList.add('active');
  orderById('delays-tab').setAttribute('aria-current', 'page');
  if (window.location.hash !== '#monitoring') window.location.hash = '#monitoring';
  document.dispatchEvent(new CustomEvent('outpost-fleet-view-visible'));
  document.dispatchEvent(new CustomEvent('outpost-select-order', { detail: { orderId } }));
}

function showView(view) {
  const ordersView = view === 'orders';
  const complaintsView = view === 'complaints';
  orderById('orders-view').hidden = !ordersView;
  orderById('complaints-view').hidden = !complaintsView;
  orderById('fleet-view').hidden = ordersView || complaintsView;
  orderById('delays-view').hidden = ordersView || complaintsView;
  const title = ordersView ? 'Zlecenia' : complaintsView ? 'Zgłoszenia' : 'Monitorowanie tras';
  orderById('page-title').textContent = title;
  document.title = `OUTPOST · ${title}`;
  orderById('orders-tab').classList.toggle('active', ordersView);
  orderById('complaints-tab').classList.toggle('active', complaintsView);
  orderById('delays-tab').classList.toggle('active', !ordersView && !complaintsView);
  if (ordersView) orderById('orders-tab').setAttribute('aria-current', 'page');
  else orderById('orders-tab').removeAttribute('aria-current');
  if (complaintsView) orderById('complaints-tab').setAttribute('aria-current', 'page');
  else orderById('complaints-tab').removeAttribute('aria-current');
  if (ordersView) {
    orderById('delays-tab').removeAttribute('aria-current');
    if (!ordersLoaded) loadOrders();
  } else if (complaintsView) {
    orderById('delays-tab').removeAttribute('aria-current');
  } else if (!complaintsView) {
    orderById('delays-tab').setAttribute('aria-current', 'page');
    document.dispatchEvent(new CustomEvent('outpost-fleet-view-visible'));
  }
  if (complaintsView) document.dispatchEvent(new CustomEvent('outpost-complaints-view-visible'));
}

function bindOrderNavigation() {
  orderById('orders-tab').addEventListener('click', event => {
    event.preventDefault();
    if (window.location.hash !== '#orders') window.location.hash = '#orders';
    showView('orders');
  });
  orderById('delays-tab').addEventListener('click', event => {
    event.preventDefault();
    if (window.location.hash !== '#monitoring') window.location.hash = '#monitoring';
    showView('monitoring');
  });
  orderById('complaints-tab').addEventListener('click', event => {
    event.preventDefault();
    if (window.location.hash !== '#complaints') window.location.hash = '#complaints';
    showView('complaints');
  });
  window.addEventListener('hashchange', () => {
    const view = window.location.hash === '#orders' ? 'orders'
      : window.location.hash === '#complaints' ? 'complaints' : 'monitoring';
    showView(view);
  });
  orderById('orders-search').addEventListener('input', renderOrders);
  orderById('orders-status-filter').addEventListener('change', renderOrders);
  orderById('orders-refresh').addEventListener('click', loadOrders);
  if (window.location.hash === '#orders') showView('orders');
  else if (window.location.hash === '#complaints') showView('complaints');
}

bindOrderNavigation();
bindOrderCreation();
document.addEventListener('outpost-order-completed', () => {
  if (ordersLoaded) loadOrders();
  if (orderById('order-create-dialog').open) loadCreationOptions();
});
document.addEventListener('outpost-open-order-details', event => {
  if (!event.detail?.orderId) return;
  if (window.location.hash !== '#orders') window.location.hash = '#orders';
  showView('orders');
  openOrderDetails(event.detail.orderId);
});
