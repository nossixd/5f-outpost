const complaintById = id => document.getElementById(id);
const complaintStatusLabels = { new: 'Nowe', in_progress: 'W trakcie obsługi', closed: 'Zamknięte' };
const complaintOrderStatusLabels = { in_progress: 'W realizacji', completed: 'Zakończone' };
const complaintEventLabels = {
  created: 'Zgłoszenie utworzono',
  status_changed: 'Zmieniono status',
  note_added: 'Notatka',
  closed: 'Zamknięto zgłoszenie',
};
const complaintPriorityLabels = { low: 'Niski', normal: 'Normalny', high: 'Wysoki', urgent: 'Pilny' };
const complaintDate = value => value && Number.isFinite(Date.parse(value))
  ? new Date(value).toLocaleString('pl-PL') : 'Brak danych';
let complaintOptions = null;
let currentComplaint = null;
let listRequest = 0;
let savingComplaint = false;

function complaintElement(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function complaintButton(text, className, handler) {
  const button = complaintElement('button', text, className);
  button.type = 'button';
  button.addEventListener('click', event => {
    event.stopPropagation();
    handler();
  });
  return button;
}

function complaintStatusBadge(status) {
  return complaintElement('span', complaintStatusLabels[status] || 'Nieznany status',
    `orders-status orders-status-${status}`);
}

function renderComplaintList(data) {
  const rows = data.complaints.map(complaint => {
    const row = document.createElement('tr');
    row.tabIndex = 0;
    row.addEventListener('click', () => openComplaintDetails(complaint.id));
    row.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openComplaintDetails(complaint.id);
      }
    });
    const ticketCell = complaintElement('td');
    ticketCell.append(complaintElement('strong', complaint.id));
    if (complaint.title) ticketCell.append(complaintElement('small', complaint.title));
    const orderCell = complaintElement('td');
    orderCell.append(complaintElement('strong', complaint.order?.id || '—'));
    if (complaint.order?.route) orderCell.append(complaintElement('small', complaint.order.route));
    const recipientCell = complaintElement('td', complaint.recipient?.name || '—');
    const statusCell = complaintElement('td');
    statusCell.append(complaintStatusBadge(complaint.status));
    row.append(ticketCell, orderCell, recipientCell, complaintElement('td', complaint.category),
      statusCell, complaintElement('td', complaintDate(complaint.createdAt)));
    const actions = complaintElement('td');
    actions.append(complaintButton('Szczegóły', 'secondary orders-row-action',
      () => openComplaintDetails(complaint.id)));
    row.append(actions);
    return row;
  });
  if (!rows.length) {
    const row = document.createElement('tr');
    const cell = complaintElement('td', 'Brak zgłoszeń spełniających kryteria.', 'orders-empty');
    cell.colSpan = 7;
    row.append(cell);
    rows.push(row);
  }
  complaintById('complaints-table-body').replaceChildren(...rows);
  complaintById('complaint-count-all').textContent = String(data.counts.all || 0);
  complaintById('complaint-count-new').textContent = String(data.counts.new || 0);
  complaintById('complaint-count-progress').textContent = String(data.counts.in_progress || 0);
  complaintById('complaint-count-closed').textContent = String(data.counts.closed || 0);
  complaintById('complaints-result-count').textContent = `${data.complaints.length} zgłoszeń`;
}

async function loadComplaints() {
  const request = ++listRequest;
  complaintById('complaints-error').textContent = '';
  complaintById('complaints-source-note').hidden = true;
  const params = new URLSearchParams();
  const query = complaintById('complaints-search').value.trim();
  const status = complaintById('complaints-status-filter').value;
  const category = complaintById('complaints-category-filter').value;
  if (query) params.set('query', query);
  if (status !== 'all') params.set('status', status);
  if (category !== 'all') params.set('category', category);
  try {
    const response = await fetch(`/api/complaints?${params}`);
    const data = await response.json();
    if (!response.ok) {
      if (request === listRequest && response.status === 503) {
        complaintById('complaints-source-note').textContent = data.error || 'Zgłoszenia wymagają bazy PostgreSQL.';
        complaintById('complaints-source-note').hidden = false;
        complaintById('complaints-table-body').replaceChildren();
        return;
      }
      throw new Error(data.error || 'Nie udało się pobrać zgłoszeń.');
    }
    if (request === listRequest) renderComplaintList(data);
  } catch (error) {
    if (request === listRequest) complaintById('complaints-error').textContent = error.message;
  }
}

function fillSelect(select, placeholder, options, labelFor, valueFor = item => item) {
  const first = complaintElement('option', placeholder);
  first.value = '';
  select.replaceChildren(first, ...options.map(item => {
    const option = complaintElement('option', labelFor(item));
    option.value = String(valueFor(item));
    return option;
  }));
}

async function loadComplaintOptions() {
  let data = complaintOptions;
  if (!data) {
    const response = await fetch('/api/complaints/options');
    data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Nie udało się pobrać zleceń i odbiorców.');
    complaintOptions = data;
  }
  fillSelect(complaintById('complaints-category-filter'), 'Wszystkie kategorie', data.categories,
    category => category, category => category);
  const allCategory = complaintById('complaints-category-filter').options[0];
  allCategory.value = 'all';
  fillSelect(complaintById('complaint-category'), 'Wybierz kategorię', data.categories,
    category => category, category => category);
  const orderSelect = complaintById('complaint-order');
  fillSelect(orderSelect, data.orders.length ? 'Wybierz zlecenie' : 'Brak dostępnych zleceń',
    data.orders, order => {
      const pickup = order.pickupAddress || 'Brak danych';
      const delivery = order.deliveryAddress || 'Brak danych';
      const status = complaintOrderStatusLabels[order.status] || 'Status nieznany';
      return `${order.number} – ${pickup} → ${delivery} (${status})`;
    }, order => order.id);
  orderSelect.disabled = data.orders.length === 0;
  return data;
}

function updateRecipientOption() {
  const order = complaintOptions?.orders.find(item =>
    String(item.id) === complaintById('complaint-order').value);
  const recipient = complaintById('complaint-recipient');
  const recipientId = complaintById('complaint-recipient-id');
  if (!order) {
    recipient.value = 'Wybierz zlecenie transportowe, aby sprawdzić odbiorcę.';
    recipientId.value = '';
    return;
  }
  if (!order.recipient) {
    recipient.value = 'Brak odbiorcy przypisanego do tego zlecenia.';
    recipientId.value = '';
    return;
  }
  recipient.value = order.recipient.name;
  recipientId.value = String(order.recipient.id);
}

function resetComplaintForm() {
  complaintById('complaint-create-form').reset();
  complaintById('complaint-create-error').textContent = '';
  complaintById('complaint-recipient').value = 'Wybierz zlecenie transportowe, aby sprawdzić odbiorcę.';
  complaintById('complaint-recipient-id').value = '';
}

async function openCreateComplaint() {
  if (savingComplaint) return;
  resetComplaintForm();
  complaintById('complaint-create-dialog').showModal();
  try {
    await loadComplaintOptions();
    updateRecipientOption();
    if (!complaintOptions.orders.length) {
      complaintById('complaint-create-error').textContent =
        'Brak dostępnych zleceń transportowych. Zgłoszenie wymaga istniejącego zlecenia.';
    }
  } catch (error) {
    complaintById('complaint-create-error').textContent = error.message;
  }
}

function appendDetail(fields, label, value, className) {
  fields.append(complaintElement('dt', label), complaintElement('dd', value || '—', className));
}

function renderComplaintDetails(complaint) {
  currentComplaint = complaint;
  complaintById('complaint-details-title').textContent = complaint.id;
  const fields = complaintById('complaint-detail-fields');
  fields.replaceChildren();
  appendDetail(fields, 'Numer zgłoszenia', complaint.id);
  appendDetail(fields, 'Zlecenie transportowe', complaint.order?.id);
  appendDetail(fields, 'Odbiorca', complaint.recipient?.name);
  appendDetail(fields, 'Kategoria problemu', complaint.category);
  appendDetail(fields, 'Opis', complaint.description, 'complaint-long-value');
  if (complaint.title) appendDetail(fields, 'Tytuł', complaint.title);
  if (complaint.priority) appendDetail(fields, 'Priorytet', complaintPriorityLabels[complaint.priority] || complaint.priority);
  appendDetail(fields, 'Aktualny status', complaintStatusLabels[complaint.status] || complaint.status);
  appendDetail(fields, 'Data utworzenia', complaintDate(complaint.createdAt));
  if (complaint.status === 'closed') {
    appendDetail(fields, 'Podsumowanie rozwiązania', complaint.resolutionSummary, 'complaint-long-value');
    appendDetail(fields, 'Zamknięto', `${complaintDate(complaint.closedAt)} · ${complaint.closedBy || '—'}`);
  }
  const history = complaint.history.map(event => {
    const item = complaintElement('li', undefined, `complaint-history-entry complaint-event-${event.type}`);
    const heading = complaintElement('div', undefined, 'complaint-history-heading');
    heading.append(
      complaintElement('strong', complaintEventLabels[event.type] || 'Zdarzenie'),
      complaintElement('time', complaintDate(event.createdAt)),
    );
    item.append(heading);
    if (event.oldStatus || event.newStatus) {
      item.append(complaintElement('p',
        `${event.oldStatus ? `${complaintStatusLabels[event.oldStatus] || event.oldStatus} → ` : ''}${complaintStatusLabels[event.newStatus] || event.newStatus}`));
    }
    if (event.body) item.append(complaintElement('p', event.body));
    item.append(complaintElement('small', `Autor: ${event.author}`));
    return item;
  });
  if (!history.length) history.push(complaintElement('li', 'Brak zdarzeń w historii.', 'orders-empty'));
  complaintById('complaint-history').replaceChildren(...history);
  const closed = complaint.status === 'closed';
  complaintById('complaint-note').value = '';
  complaintById('complaint-note').disabled = closed;
  complaintById('complaint-note-submit').disabled = closed;
  complaintById('complaint-order-link').disabled = !complaint.order?.id;
  const actions = complaintById('complaint-status-actions');
  actions.replaceChildren();
  if (complaint.status === 'new') {
    actions.append(complaintButton('Rozpocznij obsługę', '', () => updateComplaintStatus('in_progress')));
  } else if (complaint.status === 'in_progress') {
    const summaryLabel = complaintElement('label', 'Podsumowanie rozwiązania (wymagane)', 'complaint-resolution-label');
    const summary = complaintElement('textarea');
    summary.id = 'complaint-resolution-summary';
    summary.maxLength = 4000;
    summary.required = true;
    summary.rows = 3;
    summaryLabel.append(summary);
    actions.append(summaryLabel, complaintButton('Zamknij zgłoszenie', '', () => {
      if (!summary.value.trim()) {
        summary.setCustomValidity('Uzupełnij podsumowanie rozwiązania.');
        summary.reportValidity();
        return;
      }
      summary.setCustomValidity('');
      updateComplaintStatus('closed', summary.value);
    }));
  }
}

async function openComplaintDetails(id) {
  complaintById('complaint-detail-error').textContent = '';
  complaintById('complaint-details-dialog').showModal();
  try {
    const response = await fetch(`/api/complaints/${encodeURIComponent(id)}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Nie udało się pobrać szczegółów zgłoszenia.');
    renderComplaintDetails(data.complaint);
  } catch (error) {
    complaintById('complaint-detail-error').textContent = error.message;
  }
}

async function updateComplaintStatus(status, summary) {
  if (!currentComplaint || savingComplaint) return;
  await saveComplaintAction(`/api/complaints/${encodeURIComponent(currentComplaint.id)}/status`,
    { status, summary });
}

async function saveComplaintAction(url, body, method = 'PATCH') {
  if (savingComplaint) return;
  savingComplaint = true;
  complaintById('complaint-detail-error').textContent = '';
  complaintById('complaints-error').textContent = '';
  try {
    const response = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Nie udało się zapisać zmiany.');
    if (data.complaint) renderComplaintDetails(data.complaint);
    await loadComplaints();
  } catch (error) {
    complaintById('complaint-detail-error').textContent = error.message;
  } finally {
    savingComplaint = false;
  }
}

complaintById('complaints-refresh').addEventListener('click', loadComplaints);
complaintById('complaints-search').addEventListener('input', loadComplaints);
complaintById('complaints-status-filter').addEventListener('change', loadComplaints);
complaintById('complaints-category-filter').addEventListener('change', loadComplaints);
complaintById('complaint-add').addEventListener('click', openCreateComplaint);
complaintById('complaint-order').addEventListener('change', updateRecipientOption);
complaintById('complaint-create-close').addEventListener('click', () => complaintById('complaint-create-dialog').close());
complaintById('complaint-create-cancel').addEventListener('click', () => complaintById('complaint-create-dialog').close());
complaintById('complaint-details-close').addEventListener('click', () => complaintById('complaint-details-dialog').close());
complaintById('complaint-order-link').addEventListener('click', () => {
  if (!currentComplaint?.order?.id) return;
  complaintById('complaint-details-dialog').close();
  document.dispatchEvent(new CustomEvent('outpost-open-order-details', {
    detail: { orderId: currentComplaint.order.id },
  }));
});
complaintById('complaint-create-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity() || savingComplaint) return;
  const command = {
    orderId: Number(complaintById('complaint-order').value),
    recipientId: complaintById('complaint-recipient-id').value
      ? Number(complaintById('complaint-recipient-id').value) : null,
    category: complaintById('complaint-category').value,
    description: complaintById('complaint-description').value,
    title: complaintById('complaint-title').value || null,
    priority: complaintById('complaint-priority').value || null,
  };
  savingComplaint = true;
  complaintById('complaint-create-error').textContent = '';
  try {
    const response = await fetch('/api/complaints', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Nie udało się utworzyć zgłoszenia.');
    complaintById('complaint-create-dialog').close();
    complaintById('complaints-search').value = '';
    complaintById('complaints-status-filter').value = 'all';
    complaintById('complaints-category-filter').value = 'all';
    await loadComplaints();
    complaintById('complaints-success').textContent = `Utworzono zgłoszenie ${data.id}.`;
    await openComplaintDetails(data.id);
  } catch (error) {
    complaintById('complaint-create-error').textContent = error.message;
  } finally {
    savingComplaint = false;
  }
});
complaintById('complaint-note-form').addEventListener('submit', event => {
  event.preventDefault();
  const note = complaintById('complaint-note');
  if (!note.value.trim()) {
    note.setCustomValidity('Wpisz treść notatki.');
    note.reportValidity();
    return;
  }
  note.setCustomValidity('');
  if (currentComplaint) {
    saveComplaintAction(`/api/complaints/${encodeURIComponent(currentComplaint.id)}/notes`,
      { text: note.value }, 'POST');
  }
});
document.addEventListener('outpost-complaints-view-visible', () => {
  loadComplaints();
  loadComplaintOptions().catch(error => {
    complaintById('complaints-error').textContent = error.message;
  });
});
if (window.location.hash === '#complaints') {
  loadComplaints();
  loadComplaintOptions().catch(error => {
    complaintById('complaints-error').textContent = error.message;
  });
}
