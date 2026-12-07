const fleetById = id => document.getElementById(id);
const executionLabels = { in_progress: 'W realizacji', completed: 'Zakończono' };
const delayLabels = {
  at_risk: 'Ryzyko opóźnienia',
  on_time: 'W terminie',
  missing_data: 'Brak danych ETA',
  eta_update_required: 'Wymaga aktualizacji ETA',
};
let fleetMap = null;
let markersLayer = null;
let routesLayer = null;
let selectedVehicleId = null;
let fleetVehicles = [];
let loading = false;
let pendingOrderId = null;
let historicalRoute = null;
let mapBaseLayerAdded = false;

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function formatDate(value) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toLocaleString('pl-PL') : 'Brak danych';
}

function formatNumber(value) {
  return value !== null && value !== undefined && Number.isFinite(Number(value))
    ? Number(value).toFixed(5)
    : 'Brak danych';
}

function vehicleModel(vehicle) {
  const brand = (vehicle.brand || '').trim();
  const model = (vehicle.model || '').trim();
  if (!brand) return model || 'Brak modelu';
  if (!model || model.toLocaleLowerCase('pl-PL').startsWith(brand.toLocaleLowerCase('pl-PL'))) {
    return model || brand;
  }
  return `${brand} ${model}`;
}

function setMapStatus(message) {
  const status = fleetById('fleet-map-status');
  if (status) status.textContent = message;
}

function popupContent(vehicle) {
  const content = document.createElement('div');
  const title = node('strong', `${vehicle.registration} · ${vehicleModel(vehicle)}`);
  const details = [
    `Zlecenie: ${vehicle.order.id}`,
    `Trasa: ${vehicle.order.route || vehicle.route.name}`,
    'Pozycja symulowana – początek trasy',
  ];
  content.append(title, ...details.map(text => node('p', text)));
  return content;
}

function routePoints(vehicle) {
  const coordinates = vehicle.route && vehicle.route.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length < 2) return [];
  return coordinates.map(point => [point.lat, point.lng]);
}

function renderRoutes() {
  if (!routesLayer) return;
  routesLayer.clearLayers();
  for (const vehicle of activeVehicles()) {
    const points = routePoints(vehicle);
    if (!points.length) continue;
    const isSelected = vehicle.vehicleId === selectedVehicleId;
    const route = window.L.polyline(points, {
      color: isSelected ? '#3B82F6' : '#586b86',
      weight: isSelected ? 5 : 3,
      opacity: isSelected ? 0.96 : selectedVehicleId ? 0.28 : 0.5,
      lineCap: 'round',
      lineJoin: 'round',
    }).addTo(routesLayer);
    route.on('click', () => selectVehicle(vehicle.vehicleId));
  }
  if (historicalRoute) {
    window.L.polyline(historicalRoute.points, {
      color: '#3B82F6',
      weight: 5,
      opacity: 0.96,
      lineCap: 'round',
      lineJoin: 'round',
    }).addTo(routesLayer);
  }
}

function appendDetail(list, label, value) {
  list.append(node('dt', label), node('dd', value));
}

function showVehicleDetails(vehicle) {
  const content = node('dl', undefined, 'fleet-details-grid');
  const order = vehicle.order;
  appendDetail(content, 'Numer zlecenia', order ? order.id : 'Brak aktywnego zlecenia');
  appendDetail(content, 'Trasa', order
    ? order.route || vehicle.route?.name || 'Brak danych trasy'
    : 'Brak aktywnego transportu');
  appendDetail(content, 'Pojazd', `${vehicle.registration} · ${vehicleModel(vehicle)}`);
  appendDetail(content, 'Kierowca', vehicle.driver || 'Brak danych');
  appendDetail(content, 'Status transportu', order
    ? executionLabels[order.status] || order.status
    : 'Brak aktywnego transportu');
  if (order) {
    appendDetail(content, 'Planowana dostawa', formatDate(order.plannedAt));
    appendDetail(content, 'ETA', order.etaReliable ? formatDate(order.eta) : 'Brak wiarygodnego ETA');
    appendDetail(content, 'Opóźnienie', Number.isFinite(order.delayMinutes) && order.delayMinutes > 0
      ? `${order.delayMinutes} min`
      : order.delayStatus === 'on_time' ? 'Brak' : delayLabels[order.delayStatus] || 'Brak danych');
  }
  appendDetail(content, 'Pozycja', vehicle.location.source === 'simulated-route-start'
    ? 'Pozycja symulowana – początek trasy'
    : 'Brak pozycji; trasa nie ma geometrii');
  appendDetail(content, 'Zapisana geometria', routePoints(vehicle).length
    ? 'Dostępna'
    : 'Brak zapisanej geometrii trasy');
  fleetById('fleet-details-content').replaceChildren(content);
  fleetById('fleet-details').hidden = false;
}

function activeVehicles() {
  return fleetVehicles.filter(vehicle => {
    const order = vehicle.order;
    const route = vehicle.route;
    return order
      && order.status === 'in_progress'
      && order.activeOrderCount === 1
      && route
      && route.orderId === order.internalId
      && routePoints(vehicle).length >= 2;
  });
}

function statusBadge(order) {
  const group = node('span', undefined, 'fleet-status-group');
  const transportStatus = executionLabels[order.status] || order.status || 'Brak danych';
  group.append(node('span', transportStatus, 'fleet-status-badge fleet-status-in_progress'));
  const delayLabel = delayLabels[order.delayStatus];
  if (delayLabel && order.delayStatus !== 'on_time') {
    const delay = Number.isFinite(order.delayMinutes) && order.delayMinutes > 0
      ? `${delayLabel} · +${order.delayMinutes} min`
      : delayLabel;
    group.append(node('span', delay, `fleet-status-badge fleet-status-${order.delayStatus}`));
  }
  return group;
}

function renderRoutesTable() {
  const active = activeVehicles();
  const rows = active.map(vehicle => {
    const order = vehicle.order;
    const row = node('tr', undefined, selectedVehicleId === vehicle.vehicleId ? 'selected' : '');
    row.setAttribute('aria-selected', String(selectedVehicleId === vehicle.vehicleId));
    row.addEventListener('click', () => selectVehicle(vehicle.vehicleId));

    const orderCell = node('td');
    orderCell.append(node('strong', order.id));
    const routeCell = node('td', order.route || vehicle.route?.name || 'Brak danych trasy');
    const driverCell = node('td', vehicle.driver || '—');
    const vehicleCell = node('td');
    vehicleCell.append(
      node('strong', vehicle.registration),
      node('small', vehicleModel(vehicle)),
    );
    const statusCell = node('td');
    statusCell.append(statusBadge(order));
    const etaCell = node('td', order.etaReliable ? formatDate(order.eta) : 'Brak wiarygodnego ETA');
    const actionsCell = node('td');
    const show = node('button', 'Pokaż na mapie', 'fleet-route-action secondary');
    show.type = 'button';
    show.addEventListener('click', event => {
      event.stopPropagation();
      selectVehicle(vehicle.vehicleId);
    });
    actionsCell.append(show);
    row.append(orderCell, routeCell, driverCell, vehicleCell, statusCell, etaCell, actionsCell);
    return row;
  });
  const activeWithoutGeometry = fleetVehicles.filter(vehicle =>
    vehicle.order?.status === 'in_progress' && !active.includes(vehicle));
  if (!rows.length && !activeWithoutGeometry.length) {
    const row = node('tr');
    const empty = node('td', 'Brak aktywnych transportów.', 'fleet-empty');
    empty.colSpan = 7;
    row.append(empty);
    rows.push(row);
  }
  if (activeWithoutGeometry.length) {
    const row = node('tr');
    const missingIds = activeWithoutGeometry.map(vehicle => vehicle.order.id).join(', ');
    const message = node('td', `Brak jednoznacznej aktywnej trasy z geometrią dla zleceń: ${missingIds}.`, 'fleet-empty');
    message.colSpan = 7;
    row.append(message);
    rows.push(row);
  }
  fleetById('fleet-routes').replaceChildren(...rows);
  fleetById('fleet-route-count').textContent = `${activeVehicles().length} aktywnych`;
}

function showAllVehicles() {
  selectedVehicleId = null;
  historicalRoute = null;
  setMapStatus('');
  fleetById('fleet-details').hidden = true;
  renderRoutes();
  renderRoutesTable();
  if (fleetMap && markersLayer) {
    for (const marker of markersLayer.getLayers()) marker.setOpacity(1);
    const bounds = markersLayer.getBounds();
    if (bounds.isValid()) fleetMap.fitBounds(bounds, { padding: [28, 28] });
  }
}

function selectVehicle(id) {
  const vehicle = fleetVehicles.find(item => item.vehicleId === id);
  if (!vehicle) return;
  if (!activeVehicles().includes(vehicle)) return;
  historicalRoute = null;
  setMapStatus('');
  selectedVehicleId = id;
  showVehicleDetails(vehicle);
  renderRoutes();
  renderRoutesTable();
  if (fleetMap) {
    const points = routePoints(vehicle);
    if (points.length) fleetMap.fitBounds(window.L.latLngBounds(points), { padding: [28, 28] });
  }
  for (const marker of markersLayer?.getLayers() || []) {
    marker.setOpacity(marker.vehicleId === id ? 1 : 0.45);
  }
  const marker = (markersLayer?.getLayers() || []).find(item => item.vehicleId === id);
  if (marker) marker.openPopup();
}

function selectOrder(orderId) {
  if (typeof orderId !== 'string' || !orderId) return;
  const activeOrder = fleetVehicles.find(item => item.order
    && item.order.id === orderId && item.order.status === 'in_progress');
  if (activeOrder && !activeVehicles().includes(activeOrder)) {
    pendingOrderId = null;
    fleetById('fleet-error').textContent = `Zlecenie ${orderId} nie ma jednoznacznej aktywnej trasy z geometrią.`;
    return;
  }
  const vehicle = activeVehicles().find(item => item.order.id === orderId);
  if (vehicle) {
    pendingOrderId = null;
    selectVehicle(vehicle.vehicleId);
    return;
  }
  if (loading) {
    pendingOrderId = orderId;
    return;
  }
  pendingOrderId = null;
  return showHistoricalRoute(orderId);
}

async function showHistoricalRoute(orderId) {
  fleetById('fleet-error').textContent = '';
  try {
    const response = await fetch(`/api/routes/orders/${encodeURIComponent(orderId)}/locations`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Nie udało się pobrać zapisanej trasy.');
    const order = data.order;
    const coordinates = order?.currentRoute?.coordinates;
    if (order?.status !== 'completed'
      || !Array.isArray(coordinates) || coordinates.length < 2
      || coordinates.some(point => !point
        || !Number.isFinite(point.lat) || point.lat < -90 || point.lat > 90
        || !Number.isFinite(point.lng) || point.lng < -180 || point.lng > 180)) {
      throw new Error('Dla zakończonego zlecenia nie ma poprawnej zapisanej geometrii trasy.');
    }
    historicalRoute = {
      orderId: order.id,
      points: coordinates.map(point => [point.lat, point.lng]),
    };
    selectedVehicleId = null;
    fleetById('fleet-details').hidden = true;
    for (const marker of markersLayer?.getLayers() || []) marker.setOpacity(1);
    renderRoutes();
    renderRoutesTable();
    setMapStatus(`Trasa historyczna zlecenia ${order.id}`);
    if (fleetMap) fleetMap.fitBounds(window.L.latLngBounds(historicalRoute.points), { padding: [28, 28] });
  } catch (error) {
    historicalRoute = null;
    renderRoutes();
    fleetById('fleet-error').textContent = error.message || 'Nie udało się pobrać zapisanej trasy.';
  }
}

function updateMap() {
  if (!fleetMap) return;
  markersLayer.clearLayers();
  for (const vehicle of activeVehicles()) {
    const points = routePoints(vehicle);
    if (!points.length) continue;
    const icon = window.L.divIcon({
      className: 'outpost-marker',
      html: '<span aria-hidden="true"></span>',
      iconSize: [26, 26],
      iconAnchor: [13, 13],
    });
    const marker = window.L.marker(points[0], { icon, keyboard: true }).addTo(markersLayer);
    marker.vehicleId = vehicle.vehicleId;
    marker.bindPopup(popupContent(vehicle));
    marker.on('click', () => selectVehicle(marker.vehicleId));
  }
  renderRoutes();
  if (historicalRoute && fleetMap) {
    fleetMap.fitBounds(window.L.latLngBounds(historicalRoute.points), { padding: [28, 28] });
  } else if (!selectedVehicleId) {
    const bounds = markersLayer.getBounds();
    if (bounds.isValid()) fleetMap.fitBounds(bounds, { padding: [28, 28] });
  }
}

function renderVehicles(vehicles) {
  fleetVehicles = vehicles;
  fleetById('fleet-count').textContent = `Pojazdy: ${vehicles.length}`;
  fleetById('active-transports').textContent = `Aktywne transporty: ${vehicles.filter(vehicle => vehicle.order?.status === 'in_progress').length}`;
  fleetById('unassigned-vehicles').textContent = `Bez zlecenia: ${vehicles.filter(vehicle => !vehicle.order).length}`;
  renderRoutesTable();
  updateMap();
  if (pendingOrderId) {
    const requestedOrderId = pendingOrderId;
    pendingOrderId = null;
    const activeOrder = fleetVehicles.find(vehicle => vehicle.order
      && vehicle.order.id === requestedOrderId && vehicle.order.status === 'in_progress');
    const requestedVehicle = activeVehicles().find(vehicle => vehicle.order.id === requestedOrderId);
    if (requestedVehicle) {
      selectVehicle(requestedVehicle.vehicleId);
      return;
    }
    if (activeOrder) {
      fleetById('fleet-error').textContent = `Zlecenie ${requestedOrderId} nie ma jednoznacznej aktywnej trasy z geometrią.`;
      return;
    }
    showHistoricalRoute(requestedOrderId);
  }
  if (selectedVehicleId) {
    const selected = fleetVehicles.find(vehicle => vehicle.vehicleId === selectedVehicleId);
    if (selected && activeVehicles().includes(selected)) selectVehicle(selected.vehicleId);
    else {
      selectedVehicleId = null;
      fleetById('fleet-details').hidden = true;
      renderRoutesTable();
      renderRoutes();
    }
  }
}

async function loadFleet() {
  if (loading) return;
  loading = true;
  fleetById('fleet-error').textContent = '';
  try {
    const response = await fetch('/api/vehicles');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Nie udało się pobrać floty.');
    if (!Array.isArray(data.vehicles)) throw new Error('API zwróciło nieprawidłowy format danych floty.');
    renderVehicles(data.vehicles);
  } catch (error) {
    fleetById('fleet-error').textContent = error.message || 'Nie udało się pobrać floty.';
  } finally {
    loading = false;
  }
}

function initializeMap() {
  if (fleetMap || !fleetById('fleet-map') || fleetById('fleet-view').hidden || !window.L) return;
  fleetMap = window.L.map('fleet-map', { minZoom: 4, zoomControl: true }).setView([52.1, 19.2], 6);
  fleetMap.attributionControl.addAttribution(
    '<a href="https://openfreemap.org/">OpenFreeMap</a> · <a href="https://www.openmaptiles.org/">© OpenMapTiles</a> · <a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a> · <a href="https://openrouteservice.org/">OpenRouteService / HeiGIT</a>',
  );
  markersLayer = window.L.featureGroup().addTo(fleetMap);
  routesLayer = window.L.featureGroup().addTo(fleetMap);
  if (window.outpostMapLayer) {
    window.outpostMapLayer.addTo(fleetMap);
    mapBaseLayerAdded = true;
    setMapStatus('');
  }
  updateMap();
}

function handleMapReady() {
  if (fleetById('fleet-view').hidden) return;
  initializeMap();
  if (fleetMap && window.outpostMapLayer && !mapBaseLayerAdded) {
    window.outpostMapLayer.addTo(fleetMap);
    mapBaseLayerAdded = true;
    setMapStatus('');
  } else if (!window.outpostMapLayer) {
    setMapStatus('Nie udało się załadować stylu mapy. Dane floty pozostają dostępne poniżej.');
  }
  updateMap();
}

if (fleetById('fleet-view')) {
  fleetById('fleet-show-all').addEventListener('click', showAllVehicles);
  fleetById('fleet-details-close').addEventListener('click', () => {
    fleetById('fleet-details').hidden = true;
  });
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('outpost-refresh-fleet', loadFleet);
    document.addEventListener('outpost-map-ready', handleMapReady);
    document.addEventListener('outpost-select-order', event => selectOrder(event.detail?.orderId));
    document.addEventListener('outpost-fleet-view-visible', () => {
      initializeMap();
      if (window.outpostMapReady) handleMapReady();
      if (fleetMap && typeof fleetMap.invalidateSize === 'function') fleetMap.invalidateSize({ pan: false });
    });
  }
  initializeMap();
  if (window.outpostMapReady) handleMapReady();
  loadFleet();
}
