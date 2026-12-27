'use strict';

// Safe HTML escaper for any dynamic string interpolated into templates
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function money(amount) {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: amount % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(Number(amount || 0));
}

function moneyExact(amount) {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(amount || 0));
}

function passesLuhn(digits) {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (dbl) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function detectCardBrand(digits) {
  if (/^4/.test(digits)) return 'Visa';
  if (/^(5[1-5]|2[2-7])/.test(digits)) return 'Mastercard';
  if (/^3[47]/.test(digits)) return 'American Express';
  if (/^(6011|65|64[4-9])/.test(digits)) return 'Discover';
  return 'Card';
}

function randomHex(bytes = 12) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function formatDateInput(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatPrettyDate(iso) {
  if (!iso) return '';
  const dt = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

// Application state
const state = {
  config: null,
  tripType: 'roundtrip',
  step: 'flights',
  search: { origin: 'JFK', destination: 'LIS', date: formatDateInput(28), returnDate: formatDateInput(35), passengersCount: 1 },
  outboundList: [],
  inboundList: [],
  stopFilter: 'all',
  sortBy: 'price',
  selectedOutboundId: null,
  selectedInboundId: null,
  cabinId: 'main',
  seats: [],
  extraBags: 0,
  passengers: [{ firstName: '', lastName: '', dob: '1992-05-14' }],
  contactEmail: '',
  billingPostal: '',
  quote: null,
  idempotencyKey: `idem_${randomHex(12)}`,
  latestBooking: null,
  showPayload: false,
  pendingThreeDS: null,
};

const $ = (id) => document.getElementById(id);

// Navigation helpers
function switchView(viewName) {
  const isHome = viewName === 'home' || viewName === 'routes';
  $('view-home').classList.toggle('hidden', !isHome);
  $('view-booking').classList.toggle('hidden', viewName !== 'booking');
  $('view-manage').classList.toggle('hidden', viewName !== 'manage');
  $('view-security').classList.toggle('hidden', viewName !== 'security');

  document.querySelectorAll('.nav-link').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });

  if (viewName === 'routes') {
    $('routes-anchor').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

function setBookingStep(step) {
  state.step = step;
  const order = ['flights', 'passengers', 'checkout', 'confirm'];
  const idx = order.indexOf(step);

  order.forEach((name, i) => {
    const panel = $(`step-panel-${name}`);
    const tab = $(`step-tab-${name}`);
    panel.classList.toggle('hidden', name !== step);
    tab.classList.toggle('active', name === step);
    tab.classList.toggle('completed', i < idx);
  });

  if (step === 'passengers') {
    renderPassengerForms();
    renderSeatMap();
  }
  if (step === 'checkout') {
    syncCheckoutDefaults();
    updatePayloadPreview();
  }

  refreshSummary();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function showError(id, msg) {
  const el = $(id);
  if (!el) return;
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
  } else {
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

// Initialize app config & home controls
async function init() {
  const res = await fetch('/api/config');
  state.config = await res.json();

  const badge = $('payment-mode-badge');
  if (state.config.mode === 'paypal') {
    const isLive = state.config.paypalEnv === 'live';
    badge.textContent = isLive ? 'PayPal Live' : 'PayPal Sandbox';
    badge.classList.add('live');
    initPayPalCheckout(state.config.publicKey, state.config.paypalEnv);
  } else {
    badge.textContent = 'Sandbox Mode';
  }

  populateAirports();
  renderDestinations();
  bindEvents();

  $('search-depart').value = state.search.date;
  $('search-return').value = state.search.returnDate;
  $('search-depart').min = formatDateInput(1);
  $('search-return').min = formatDateInput(1);
}

function initPayPalCheckout(clientId, paypalEnv) {
  if (!clientId) return;

  const isLive = paypalEnv === 'live';
  const notice = $('checkout-mode-notice');
  notice.className = isLive ? 'notice-bar secure' : 'notice-bar sandbox';
  notice.innerHTML = isLive
    ? '<div><strong>PayPal Live Checkout active:</strong> Pay with Debit/Credit Card or PayPal Wallet inside PayPal\'s hosted checkout. Card details never touch AeroVia servers.</div>'
    : '<div><strong>PayPal Sandbox active:</strong> Use a PayPal Sandbox buyer account or test card inside the PayPal button flow. No real money is charged.</div>';

  $('hosted-frame-title').textContent = 'PayPal Hosted Checkout (Card & Wallet)';
  $('card-brand-pill').textContent = 'PAYPAL';
  $('test-cards-bar').classList.add('hidden');
  $('sandbox-card-fields').innerHTML = '<div id="paypal-buttons-container" class="span-2" style="min-height: 92px; padding-top: 4px;">Loading PayPal checkout…</div>';
  $('pay-submit-btn').classList.add('hidden');

  const script = document.createElement('script');
  script.src = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(clientId)}&currency=USD&intent=capture&components=buttons&enable-funding=card,venmo`;
  script.async = true;
  script.onload = () => {
    const mount = $('paypal-buttons-container');
    if (!window.paypal || !mount) return;
    mount.innerHTML = '';

    window.paypal.Buttons({
      style: {
        layout: 'vertical',
        color: 'blue',
        shape: 'rect',
        label: 'pay',
        height: 44,
      },
      async createOrder() {
        showError('checkout-error', '');
        const res = await fetch('/api/payments/create-session', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': state.idempotencyKey,
          },
          body: JSON.stringify({
            outboundFlightId: state.selectedOutboundId,
            returnFlightId: state.tripType === 'roundtrip' ? state.selectedInboundId : null,
            cabinId: state.cabinId,
            passengersCount: state.search.passengersCount,
            seats: state.seats,
            extraBags: state.extraBags,
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.orderId) {
          throw new Error(data.error || 'Could not start PayPal checkout.');
        }
        return data.orderId;
      },
      async onApprove(data) {
        const postal = ($('billing-postal').value || '').trim() || '00000';
        state.billingPostal = postal;
        await submitTokenizedBooking({ paypalOrderId: data.orderID });
      },
      onCancel() {
        showError('checkout-error', 'PayPal checkout was canceled. No charge was made.');
      },
      onError(err) {
        showError('checkout-error', err?.message || 'PayPal encountered an error. Please try again.');
      },
    }).render('#paypal-buttons-container');
  };
  script.onerror = () => {
    const mount = $('paypal-buttons-container');
    if (mount) mount.textContent = 'Could not load PayPal SDK. Check your PayPal Client ID and network settings.';
  };
  document.head.appendChild(script);
}

function populateAirports() {
  const originEl = $('search-origin');
  const destEl = $('search-destination');
  const optionsHtml = state.config.airports
    .map((a) => `<option value="${esc(a.code)}">${esc(a.city)} (${esc(a.code)}) — ${esc(a.country)}</option>`)
    .join('');
  originEl.innerHTML = optionsHtml;
  destEl.innerHTML = optionsHtml;
  originEl.value = state.search.origin;
  destEl.value = state.search.destination;
}

function renderDestinations() {
  const grid = $('destinations-grid');
  grid.innerHTML = state.config.destinations
    .map(
      (d) => `
      <button type="button" class="dest-card" data-origin="${esc(d.origin)}" data-dest="${esc(d.code)}">
        <div class="dest-media">
          <img src="${esc(d.image)}" alt="${esc(d.city)}, ${esc(d.country)} skyline" loading="lazy">
        </div>
        <div class="dest-body">
          <div class="dest-top">
            <span class="dest-city">${esc(d.city)}</span>
            <span class="dest-price">from ${money(d.fromPrice)}</span>
          </div>
          <div class="dest-route">${esc(d.origin)} → ${esc(d.code)} · ${esc(d.duration)}</div>
          <div class="dest-tagline">${esc(d.tagline)}</div>
        </div>
      </button>`
    )
    .join('');

  grid.querySelectorAll('.dest-card').forEach((card) => {
    card.addEventListener('click', () => {
      $('search-origin').value = card.dataset.origin;
      $('search-destination').value = card.dataset.dest;
      runSearch();
    });
  });
}

function bindEvents() {
  $('nav-brand-btn').addEventListener('click', () => switchView('home'));
  document.querySelectorAll('.nav-link').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('trip-roundtrip-btn').addEventListener('click', () => setTripType('roundtrip'));
  $('trip-oneway-btn').addEventListener('click', () => setTripType('oneway'));

  $('swap-airports-btn').addEventListener('click', () => {
    const o = $('search-origin').value;
    const d = $('search-destination').value;
    $('search-origin').value = d;
    $('search-destination').value = o;
  });

  $('flight-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    runSearch();
  });

  $('modify-search-btn').addEventListener('click', () => switchView('home'));
  $('back-to-home-btn').addEventListener('click', () => switchView('home'));

  $('filter-all-btn').addEventListener('click', () => setStopFilter('all'));
  $('filter-nonstop-btn').addEventListener('click', () => setStopFilter('0'));
  $('sort-flights-select').addEventListener('change', (e) => {
    state.sortBy = e.target.value;
    renderFlightLists();
  });

  $('continue-to-passengers-btn').addEventListener('click', () => {
    if (!state.selectedOutboundId) return;
    if (state.tripType === 'roundtrip' && state.inboundList.length > 0 && !state.selectedInboundId) return;
    setBookingStep('passengers');
  });

  $('back-to-flights-btn').addEventListener('click', () => setBookingStep('flights'));
  $('back-to-passengers-btn').addEventListener('click', () => setBookingStep('passengers'));

  $('bag-minus-btn').addEventListener('click', () => {
    state.extraBags = Math.max(0, state.extraBags - 1);
    $('bag-count-display').textContent = String(state.extraBags);
    refreshQuote();
  });
  $('bag-plus-btn').addEventListener('click', () => {
    const max = state.search.passengersCount * 3;
    state.extraBags = Math.min(max, state.extraBags + 1);
    $('bag-count-display').textContent = String(state.extraBags);
    refreshQuote();
  });

  $('continue-to-checkout-btn').addEventListener('click', () => {
    if (!validatePassengersStep()) return;
    // Generate fresh idempotency key for a new checkout attempt
    state.idempotencyKey = `idem_${randomHex(12)}`;
    setBookingStep('checkout');
  });

  // Stepper navigation (only allow clicking completed or current steps)
  ['flights', 'passengers', 'checkout'].forEach((name) => {
    $(`step-tab-${name}`).addEventListener('click', () => {
      if (state.step === 'confirm') return;
      if (name === 'flights' && state.outboundList.length) setBookingStep('flights');
      if (name === 'passengers' && state.selectedOutboundId) setBookingStep('passengers');
      if (name === 'checkout' && state.selectedOutboundId && validatePassengersStep()) setBookingStep('checkout');
    });
  });

  // Test card quick-fill buttons (sandbox only)
  $('fill-card-visa').addEventListener('click', () => fillTestCard('4242 4242 4242 4242', '09/29', '424'));
  $('fill-card-3ds').addEventListener('click', () => fillTestCard('4000 0000 0000 3220', '11/28', '829'));
  $('fill-card-decline').addEventListener('click', () => fillTestCard('4000 0000 0000 0002', '04/30', '112'));

  // Live formatting & brand detection inside sandbox card input
  if ($('card-number')) {
    $('card-number').addEventListener('input', (e) => {
      const digits = e.target.value.replace(/\D/g, '').slice(0, 16);
      e.target.value = digits.replace(/(\d{4})(?=\d)/g, '$1 ');
      $('card-brand-pill').textContent = digits ? detectCardBrand(digits).toUpperCase() : 'CARD';
      $('card-number-err').classList.add('hidden');
      updatePayloadPreview();
    });
  }

  if ($('card-expiry')) {
    $('card-expiry').addEventListener('input', (e) => {
      let digits = e.target.value.replace(/\D/g, '').slice(0, 4);
      if (digits.length >= 3) digits = `${digits.slice(0, 2)}/${digits.slice(2)}`;
      e.target.value = digits;
      $('card-expiry-err').classList.add('hidden');
    });
  }

  if ($('card-cvc')) {
    $('card-cvc').addEventListener('input', (e) => {
      e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4);
      $('card-cvc-err').classList.add('hidden');
    });
  }

  $('billing-postal').addEventListener('input', (e) => {
    state.billingPostal = e.target.value.trim();
    updatePayloadPreview();
  });

  $('toggle-payload-btn').addEventListener('click', () => {
    state.showPayload = !state.showPayload;
    $('payload-preview').classList.toggle('hidden', !state.showPayload);
    $('payload-toggle-label').textContent = state.showPayload ? 'Hide' : 'Show';
    $('toggle-payload-btn').setAttribute('aria-expanded', String(state.showPayload));
    updatePayloadPreview();
  });

  $('checkout-form').addEventListener('submit', handleCheckoutSubmit);

  // 3DS Modal buttons
  $('threeds-cancel-btn').addEventListener('click', () => {
    $('threeds-modal').classList.add('hidden');
    state.pendingThreeDS = null;
    $('pay-submit-btn').disabled = false;
    $('pay-submit-btn').textContent = 'Authorize & book flight';
    showError('checkout-error', '3D Secure verification was canceled. Your card was not charged.');
  });

  $('threeds-approve-btn').addEventListener('click', async () => {
    const code = $('threeds-code').value.trim();
    if (!/^\d{6}$/.test(code)) {
      $('threeds-code').focus();
      return;
    }
    const pending = state.pendingThreeDS;
    state.pendingThreeDS = null;
    $('threeds-modal').classList.add('hidden');
    if (pending) {
      await submitTokenizedBooking({ ...pending, threeDSecureVerified: true });
    }
  });

  // Manage trip lookup
  $('lookup-form').addEventListener('submit', handleLookupSubmit);
}

function setTripType(type) {
  state.tripType = type;
  const isRound = type === 'roundtrip';
  $('trip-roundtrip-btn').classList.toggle('active', isRound);
  $('trip-oneway-btn').classList.toggle('active', !isRound);
  $('trip-roundtrip-btn').setAttribute('aria-selected', String(isRound));
  $('trip-oneway-btn').setAttribute('aria-selected', String(!isRound));
  $('return-date-field').classList.toggle('hidden', !isRound);
  $('search-grid').classList.toggle('oneway', !isRound);
}

function setStopFilter(val) {
  state.stopFilter = val;
  $('filter-all-btn').classList.toggle('active', val === 'all');
  $('filter-nonstop-btn').classList.toggle('active', val === '0');
  renderFlightLists();
}

function fillTestCard(num, exp, cvc) {
  $('card-number').value = num;
  $('card-expiry').value = exp;
  $('card-cvc').value = cvc;
  const digits = num.replace(/\D/g, '');
  $('card-brand-pill').textContent = detectCardBrand(digits).toUpperCase();
  $('card-number-err').classList.add('hidden');
  $('card-expiry-err').classList.add('hidden');
  $('card-cvc-err').classList.add('hidden');
  updatePayloadPreview();
}

async function runSearch() {
  showError('search-error', '');
  const origin = $('search-origin').value;
  const destination = $('search-destination').value;
  const date = $('search-depart').value;
  const returnDate = state.tripType === 'roundtrip' ? $('search-return').value : '';
  const passengersCount = Number($('search-passengers').value);

  if (origin === destination) {
    showError('search-error', 'Please choose two different airports.');
    return;
  }
  if (!date) {
    showError('search-error', 'Please select a departure date.');
    return;
  }
  if (state.tripType === 'roundtrip' && (!returnDate || returnDate < date)) {
    showError('search-error', 'Return date must be on or after your departure date.');
    return;
  }

  const params = new URLSearchParams({ origin, destination, date });
  if (returnDate) params.set('returnDate', returnDate);

  const btn = $('search-submit-btn');
  btn.disabled = true;
  btn.textContent = 'Searching…';

  try {
    const res = await fetch(`/api/flights?${params.toString()}`);
    const data = await res.json();
    if (!res.ok) {
      showError('search-error', data.error || 'Could not load flights.');
      return;
    }

    state.search = { origin, destination, date, returnDate, passengersCount };
    state.outboundList = data.outbound || [];
    state.inboundList = data.inbound || [];
    state.selectedOutboundId = state.outboundList[0]?.id || null;
    state.selectedInboundId = state.inboundList[0]?.id || null;
    state.seats = [];
    state.extraBags = 0;

    // Resize passengers array cleanly
    while (state.passengers.length < passengersCount) {
      state.passengers.push({ firstName: '', lastName: '', dob: '1993-07-22' });
    }
    state.passengers = state.passengers.slice(0, passengersCount);

    renderFlightLists();
    renderCabinOptions();
    await refreshQuote();

    switchView('booking');
    setBookingStep('flights');
  } catch {
    showError('search-error', 'Network error while searching flights.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Search Flights';
  }
}

function sortAndFilterFlights(list) {
  let out = [...list];
  if (state.stopFilter === '0') {
    out = out.filter((f) => f.stops === 0);
  }
  if (state.sortBy === 'price') out.sort((a, b) => a.baseFare - b.baseFare);
  if (state.sortBy === 'duration') out.sort((a, b) => a.durationMin - b.durationMin);
  if (state.sortBy === 'depart') out.sort((a, b) => a.departTime.localeCompare(b.departTime));
  return out;
}

function renderFlightCard(flight, isSelected, dataAttr) {
  const cabin = state.config.cabins.find((c) => c.id === state.cabinId);
  const pricePerPax = Math.round(flight.baseFare * (cabin ? cabin.multiplier : 1));
  const stopText = flight.stops === 0 ? 'Nonstop' : `1 stop (${flight.stopCity})`;
  const stopCls = flight.stops === 0 ? 'flight-stops' : 'flight-stops with-stop';

  return `
    <article class="flight-card ${isSelected ? 'selected' : ''}">
      <div>
        <div class="flight-route-row">
          <div class="flight-time-block">
            <div class="flight-time">${esc(flight.departTime)}</div>
            <div class="flight-airport">${esc(flight.origin)}</div>
          </div>
          <div class="flight-line-wrap">
            <span class="flight-duration">${esc(flight.durationLabel)}</span>
            <div class="flight-line"></div>
            <span class="${stopCls}">${esc(stopText)}</span>
          </div>
          <div class="flight-time-block">
            <div class="flight-time">${esc(flight.arriveTime)}</div>
            <div class="flight-airport">${esc(flight.destination)}</div>
          </div>
        </div>
        <div class="flight-meta">
          <span class="mono">${esc(flight.flightNumber)}</span>
          <span>·</span>
          <span>${esc(flight.aircraft)}</span>
          <span>·</span>
          <span>${flight.co2Kg} kg CO₂e</span>
        </div>
      </div>

      <div class="flight-price-col">
        <div class="flight-price">${money(pricePerPax)}</div>
        <div class="flight-price-sub">per traveler</div>
      </div>

      <button type="button" class="btn ${isSelected ? 'btn-dark' : 'btn-secondary'} btn-sm" ${dataAttr}="${esc(flight.id)}">
        ${isSelected ? 'Selected' : 'Select'}
      </button>
    </article>`;
}

function renderFlightLists() {
  const { origin, destination, date, returnDate } = state.search;
  $('results-heading').textContent = `Outbound · ${origin} to ${destination}`;
  $('results-subheading').textContent = `${formatPrettyDate(date)} · ${state.search.passengersCount} traveler(s)`;

  const filteredOut = sortAndFilterFlights(state.outboundList);
  const outContainer = $('outbound-flight-list');
  if (filteredOut.length === 0) {
    outContainer.innerHTML = '<div style="padding:20px; color:var(--ink-muted); font-size:14px;">No nonstop flights match this filter. Try viewing all flights.</div>';
  } else {
    outContainer.innerHTML = filteredOut
      .map((f) => renderFlightCard(f, f.id === state.selectedOutboundId, 'data-select-outbound'))
      .join('');
    outContainer.querySelectorAll('[data-select-outbound]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        state.selectedOutboundId = btn.dataset.selectOutbound;
        state.seats = [];
        renderFlightLists();
        await refreshQuote();
      });
    });
  }

  const inboundPanel = $('inbound-panel');
  if (state.tripType === 'roundtrip' && state.inboundList.length > 0) {
    inboundPanel.classList.remove('hidden');
    $('inbound-heading').textContent = `Return · ${destination} to ${origin}`;
    $('inbound-subheading').textContent = formatPrettyDate(returnDate);
    const filteredIn = sortAndFilterFlights(state.inboundList);
    const inContainer = $('inbound-flight-list');
    inContainer.innerHTML = filteredIn
      .map((f) => renderFlightCard(f, f.id === state.selectedInboundId, 'data-select-inbound'))
      .join('');
    inContainer.querySelectorAll('[data-select-inbound]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        state.selectedInboundId = btn.dataset.selectInbound;
        renderFlightLists();
        await refreshQuote();
      });
    });
  } else {
    inboundPanel.classList.add('hidden');
  }
}

function renderCabinOptions() {
  const outbound = state.outboundList.find((f) => f.id === state.selectedOutboundId) || state.outboundList[0];
  const inbound = state.tripType === 'roundtrip' ? state.inboundList.find((f) => f.id === state.selectedInboundId) : null;
  const baseSum = (outbound?.baseFare || 0) + (inbound?.baseFare || 0);

  const grid = $('cabin-options-grid');
  grid.innerHTML = state.config.cabins
    .map((c) => {
      const est = Math.round(baseSum * c.multiplier);
      const active = c.id === state.cabinId;
      return `
        <button type="button" class="cabin-card ${active ? 'active' : ''}" data-cabin-id="${esc(c.id)}">
          <div class="cabin-card-head">
            <span class="cabin-name">${esc(c.label)}</span>
            <span class="cabin-price">${money(est)}</span>
          </div>
          <div class="cabin-desc">${esc(c.summary)}</div>
        </button>`;
    })
    .join('');

  grid.querySelectorAll('[data-cabin-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.cabinId = btn.dataset.cabinId;
      renderCabinOptions();
      renderFlightLists();
      await refreshQuote();
    });
  });
}

async function refreshQuote() {
  if (!state.selectedOutboundId) return;
  try {
    const res = await fetch('/api/quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        outboundFlightId: state.selectedOutboundId,
        returnFlightId: state.tripType === 'roundtrip' ? state.selectedInboundId : null,
        cabinId: state.cabinId,
        passengersCount: state.search.passengersCount,
        seats: state.seats,
        extraBags: state.extraBags,
      }),
    });
    if (!res.ok) return;
    state.quote = await res.json();
    refreshSummary();
    updatePayloadPreview();
  } catch {
    // Keep last known quote
  }
}

function buildSummaryHtml() {
  const q = state.quote;
  if (!q) return '';

  const returnRow = q.returnFlight
    ? `<div class="summary-route">
         <div><strong>${esc(q.returnFlight.origin)} → ${esc(q.returnFlight.destination)}</strong><br><span>${esc(q.returnFlight.date)} · ${esc(q.returnFlight.flightNumber)}</span></div>
         <span class="mono">${esc(q.returnFlight.departTime)}</span>
       </div>`
    : '';

  return `
    <div class="panel">
      <h3 class="panel-title" style="font-size:17px;">Trip summary</h3>
      <p class="panel-subtitle" style="margin-bottom:14px;">${esc(q.cabin.label)} · ${q.passengersCount} traveler(s)</p>

      <div class="summary-route">
        <div><strong>${esc(q.outbound.origin)} → ${esc(q.outbound.destination)}</strong><br><span>${esc(q.outbound.date)} · ${esc(q.outbound.flightNumber)}</span></div>
        <span class="mono">${esc(q.outbound.departTime)}</span>
      </div>
      ${returnRow}

      <div class="summary-lines">
        <div class="summary-line"><span>Base fare (${q.passengersCount} pax)</span><span class="mono">${moneyExact(q.baseFareTotal)}</span></div>
        <div class="summary-line"><span>Seat selection${q.seats.length ? ` (${q.seats.map((s) => esc(s.code)).join(', ')})` : ''}</span><span class="mono">${moneyExact(q.seatFees)}</span></div>
        <div class="summary-line"><span>Extra bags (${q.extraBags})</span><span class="mono">${moneyExact(q.bagFees)}</span></div>
        <div class="summary-line"><span>Taxes &amp; airport fees</span><span class="mono">${moneyExact(q.taxesAndFees)}</span></div>
      </div>

      <div class="summary-total">
        <span class="summary-total-label">Server-verified total</span>
        <span class="summary-total-value">${moneyExact(q.total)}</span>
      </div>

      <ul class="summary-checks">
        <li>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
          Price locked &amp; verified server-side
        </li>
        <li>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
          Zero raw card data leaves browser
        </li>
        <li>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
          24-hour free cancellation window
        </li>
      </ul>
    </div>`;
}

function refreshSummary() {
  const html = buildSummaryHtml();
  ['summary-slot-flights', 'summary-slot-passengers', 'summary-slot-checkout'].forEach((id) => {
    const slot = $(id);
    if (slot) slot.innerHTML = html;
  });
}

function renderPassengerForms() {
  const container = $('passengers-form-container');
  container.innerHTML = state.passengers
    .map(
      (p, idx) => `
      <div class="pax-card">
        <div class="pax-card-head">
          <span class="pax-title">Traveler ${idx + 1}</span>
          <span class="pax-seat-badge">${state.seats[idx] ? `Seat ${esc(state.seats[idx])}` : 'No seat picked'}</span>
        </div>
        <div class="form-grid">
          <div class="field">
            <label for="pax-first-${idx}">First &amp; middle name</label>
            <input id="pax-first-${idx}" data-pax-idx="${idx}" data-pax-field="firstName" type="text" class="input" placeholder="Clara" value="${esc(p.firstName)}" required>
          </div>
          <div class="field">
            <label for="pax-last-${idx}">Last name</label>
            <input id="pax-last-${idx}" data-pax-idx="${idx}" data-pax-field="lastName" type="text" class="input" placeholder="Vance" value="${esc(p.lastName)}" required>
          </div>
          <div class="field">
            <label for="pax-dob-${idx}">Date of birth</label>
            <input id="pax-dob-${idx}" data-pax-idx="${idx}" data-pax-field="dob" type="date" class="input" value="${esc(p.dob)}" required>
          </div>
        </div>
      </div>`
    )
    .join('');

  container.querySelectorAll('[data-pax-idx]').forEach((input) => {
    input.addEventListener('input', (e) => {
      const i = Number(e.target.dataset.paxIdx);
      state.passengers[i][e.target.dataset.paxField] = e.target.value;
    });
  });

  $('contact-email').value = state.contactEmail;
  $('contact-email').oninput = (e) => {
    state.contactEmail = e.target.value;
  };

  const cabin = state.config.cabins.find((c) => c.id === state.cabinId);
  $('baggage-included-note').textContent = `${cabin.label} includes ${cabin.includedBags} checked bag(s) per traveler.`;
  $('bag-price-label').textContent = `${money(state.config.extraBagPrice)} per additional bag`;
  $('bag-count-display').textContent = String(state.extraBags);
}

function renderSeatMap() {
  const outbound = state.outboundList.find((f) => f.id === state.selectedOutboundId);
  if (!outbound) return;
  const occupied = new Set(outbound.occupiedSeats || []);
  const cols = ['A', 'B', 'C', 'D', 'E', 'F'];

  let html = '<div class="seat-col-headers"><span>A</span><span>B</span><span>C</span><span></span><span>D</span><span>E</span><span>F</span></div>';
  html += '<div class="cabin-divider">Business Cabin</div>';

  for (let row = 1; row <= 12; row++) {
    if (row === 3) {
      html += '<div class="cabin-divider">Main Cabin · Extra Legroom</div>';
    } else if (row === 4) {
      html += '<div class="cabin-divider">Main Cabin</div>';
    }

    html += '<div class="seat-row">';
    for (let i = 0; i < cols.length; i++) {
      if (i === 3) html += `<div class="row-num">${row}</div>`;
      const code = `${row}${cols[i]}`;
      const isOcc = occupied.has(code);
      const isSel = state.seats.includes(code);
      const cls = ['seat-btn'];
      if (row <= 2) cls.push('business');
      else if (row === 3 || row === 7) cls.push('extra');
      if (isSel) cls.push('selected');
      html += `<button type="button" class="${cls.join(' ')}" data-seat="${code}" ${isOcc ? 'disabled' : ''} aria-label="Seat ${code}${isOcc ? ' occupied' : ''}">${code}</button>`;
    }
    html += '</div>';
  }

  const map = $('seat-map-container');
  map.innerHTML = html;

  map.querySelectorAll('[data-seat]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const code = btn.dataset.seat;
      const existing = state.seats.indexOf(code);
      if (existing >= 0) {
        state.seats.splice(existing, 1);
      } else if (state.seats.length < state.search.passengersCount) {
        state.seats.push(code);
      } else {
        // Replace oldest selection so single-traveler switching feels effortless
        state.seats.shift();
        state.seats.push(code);
      }
      renderSeatMap();
      renderPassengerForms();
      await refreshQuote();
    });
  });
}

function validatePassengersStep() {
  showError('passengers-error', '');
  for (let i = 0; i < state.passengers.length; i++) {
    const p = state.passengers[i];
    if (!p.firstName.trim() || !p.lastName.trim()) {
      showError('passengers-error', `Please enter first and last name for Traveler ${i + 1}.`);
      return false;
    }
    if (!p.dob) {
      showError('passengers-error', `Please enter date of birth for Traveler ${i + 1}.`);
      return false;
    }
  }
  const email = $('contact-email').value.trim();
  state.contactEmail = email;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    showError('passengers-error', 'Please enter a valid confirmation email address.');
    return false;
  }
  return true;
}

function syncCheckoutDefaults() {
  const first = state.passengers[0];
  if (!$('card-name').value.trim() && first?.firstName) {
    $('card-name').value = `${first.firstName} ${first.lastName}`.trim();
  }
  if (state.quote) {
    $('pay-submit-btn').textContent = `Authorize ${moneyExact(state.quote.total)} & book`;
  }
}

function buildSanitizedPreviewPayload() {
  const base = {
    outboundFlightId: state.selectedOutboundId,
    returnFlightId: state.tripType === 'roundtrip' ? state.selectedInboundId : null,
    cabinId: state.cabinId,
    passengersCount: state.search.passengersCount,
    seats: state.seats,
    extraBags: state.extraBags,
    contactEmail: state.contactEmail || 'traveler@example.com',
    billingPostal: state.billingPostal || $('billing-postal')?.value || '10001',
    idempotencyKey: state.idempotencyKey,
  };

  if (state.config?.mode === 'paypal') {
    return {
      ...base,
      // NOTICE: Zero card number, zero expiry, zero CVC — handled entirely by PayPal!
      paypalOrderId: '<created_by_paypal_sdk_on_approve>',
    };
  }

  const digits = ($('card-number')?.value || '').replace(/\D/g, '');
  const last4 = digits.length >= 4 ? digits.slice(-4) : '4242';
  const brand = digits ? detectCardBrand(digits) : 'Visa';

  return {
    ...base,
    // NOTICE: Zero card number, zero expiry, zero CVC!
    paymentToken: 'pm_sandbox_<generated_on_submit>',
    cardBrand: brand,
    cardLast4: last4,
  };
}

function updatePayloadPreview() {
  if (!state.showPayload) return;
  $('payload-preview').textContent = JSON.stringify(buildSanitizedPreviewPayload(), null, 2);
}

async function handleCheckoutSubmit(e) {
  e.preventDefault();
  showError('checkout-error', '');

  if (state.config?.mode === 'paypal') {
    return; // PayPal Checkout Buttons handle order creation and approval
  }

  const postal = $('billing-postal').value.trim();
  state.billingPostal = postal;
  if (postal.length < 3) {
    showError('checkout-error', 'Please enter your billing ZIP or postal code.');
    return;
  }

  const payBtn = $('pay-submit-btn');

  // Safe isolated Sandbox Tokenization flow
  // (When plugging in a live PCI-DSS Level 1 processor, tokenize inside that provider's
  // hosted iframe/SDK and pass only the single-use confirmation token to /api/bookings.)
  const rawDigits = $('card-number').value.replace(/\D/g, '');
  const expiry = $('card-expiry').value.trim();
  const cvc = $('card-cvc').value.trim();

  let hasErr = false;
  if (!passesLuhn(rawDigits)) {
    $('card-number-err').textContent = 'Enter a valid test card number (try clicking Visa •••• 4242 above).';
    $('card-number-err').classList.remove('hidden');
    hasErr = true;
  }
  const expMatch = /^(\d{2})\/(\d{2})$/.exec(expiry);
  if (!expMatch || Number(expMatch[1]) < 1 || Number(expMatch[1]) > 12) {
    $('card-expiry-err').textContent = 'Use MM/YY format.';
    $('card-expiry-err').classList.remove('hidden');
    hasErr = true;
  }
  if (!/^\d{3,4}$/.test(cvc)) {
    $('card-cvc-err').textContent = 'Enter 3 or 4 digits.';
    $('card-cvc-err').classList.remove('hidden');
    hasErr = true;
  }
  if (hasErr) return;

  const brand = detectCardBrand(rawDigits);
  const last4 = rawDigits.slice(-4);
  const is3DS = rawDigits === '4000000000003220';
  const isDecline = rawDigits === '4000000000000002';

  // Immediately tokenize in-memory and wipe raw card input fields
  const oneTimeToken = `pm_sandbox_${randomHex(14)}`;
  $('card-number').value = '';
  $('card-expiry').value = '';
  $('card-cvc').value = '';

  payBtn.disabled = true;
  payBtn.textContent = 'Tokenizing securely…';

  const tokenPayload = {
    paymentToken: oneTimeToken,
    cardBrand: brand,
    cardLast4: last4,
    sandboxOutcome: isDecline ? 'declined' : 'approved',
    threeDSecureVerified: false,
  };

  if (is3DS) {
    state.pendingThreeDS = tokenPayload;
    $('threeds-card-label').textContent = `${brand} •••• ${last4}`;
    $('threeds-amount-label').textContent = moneyExact(state.quote?.total || 0);
    $('threeds-modal').classList.remove('hidden');
    return;
  }

  await submitTokenizedBooking(tokenPayload);
}

async function submitTokenizedBooking(tokenPayload) {
  const payBtn = $('pay-submit-btn');
  const payload = {
    outboundFlightId: state.selectedOutboundId,
    returnFlightId: state.tripType === 'roundtrip' ? state.selectedInboundId : null,
    cabinId: state.cabinId,
    passengersCount: state.search.passengersCount,
    seats: state.seats,
    extraBags: state.extraBags,
    passengers: state.passengers.map((p) => ({
      firstName: p.firstName.trim(),
      lastName: p.lastName.trim(),
      dob: p.dob,
    })),
    contactEmail: state.contactEmail.trim(),
    billingPostal: state.billingPostal.trim(),
    ...tokenPayload,
  };

  try {
    const res = await fetch('/api/bookings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': state.idempotencyKey,
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      showError('checkout-error', data.error || 'Payment could not be completed.');
      payBtn.disabled = false;
      syncCheckoutDefaults();
      return;
    }

    state.latestBooking = data.booking;
    renderConfirmation(data.booking);
    setBookingStep('confirm');
  } catch {
    showError('checkout-error', 'Network error completing booking. Please retry safely.');
    payBtn.disabled = false;
    syncCheckoutDefaults();
  }
}

function buildBoardingPassHtml(b) {
  const paxNames = b.passengers.map((p) => `${esc(p.firstName)} ${esc(p.lastName)} (${esc(p.seat)})`).join(', ');
  return `
    <div class="boarding-pass">
      <div class="bp-header">
        <div>
          <div class="bp-brand">AeroVia · E-Ticket &amp; Boarding Pass</div>
          <div style="font-size:12.5px; color:rgba(255,255,255,0.72); margin-top:2px;">${esc(b.cabinLabel)} · ${esc(b.outbound.aircraft)}</div>
        </div>
        <div style="text-align:right;">
          <div class="bp-pnr-label">Booking Reference</div>
          <div class="bp-pnr">${esc(b.bookingRef)}</div>
        </div>
      </div>

      <div class="bp-body">
        <div class="bp-route">
          <div>
            <div class="bp-code">${esc(b.outbound.origin)}</div>
            <div class="bp-city">${esc(b.outbound.originCity)} · ${esc(b.outbound.departTime)}</div>
          </div>
          <div class="bp-line">
            <span class="bp-line-label">${esc(b.outbound.flightNumber)} · ${esc(b.outbound.durationLabel)}</span>
          </div>
          <div style="text-align:right;">
            <div class="bp-code">${esc(b.outbound.destination)}</div>
            <div class="bp-city">${esc(b.outbound.destinationCity)} · ${esc(b.outbound.arriveTime)}</div>
          </div>
        </div>

        <div class="bp-grid">
          <div><div class="bp-item-label">Date</div><div class="bp-item-val">${esc(b.outbound.date)}</div></div>
          <div><div class="bp-item-label">Gate</div><div class="bp-item-val">${esc(b.outbound.gate)}</div></div>
          <div><div class="bp-item-label">Status</div><div class="bp-item-val" style="color:var(--success);">${esc(b.status)}</div></div>
          <div><div class="bp-item-label">Total Paid</div><div class="bp-item-val">${moneyExact(b.pricing.total)}</div></div>
        </div>

        <div style="margin-bottom:18px; font-size:13.5px; color:var(--ink-secondary);">
          <strong style="color:var(--ink);">Travelers:</strong> ${paxNames}
        </div>

        ${b.returnFlight ? `
          <div style="padding:12px 14px; background:var(--surface-subtle); border:1px solid var(--border); border-radius:8px; margin-bottom:18px; font-size:13px;">
            <strong>Return:</strong> <span class="mono">${esc(b.returnFlight.flightNumber)}</span> · ${esc(b.returnFlight.origin)} → ${esc(b.returnFlight.destination)} on ${esc(b.returnFlight.date)} (${esc(b.returnFlight.departTime)} – ${esc(b.returnFlight.arriveTime)})
          </div>
        ` : ''}

        <div class="bp-payment-strip">
          <span>Payment: <strong class="mono">${b.payment.last4 === 'WALLET' ? esc(b.payment.brand) + ' Wallet' : esc(b.payment.brand) + ' •••• ' + esc(b.payment.last4)}</strong>${b.payment.threeDSecure ? ' · 3DS Verified' : ''}</span>
          <span class="mono" style="color:var(--ink-muted);">${esc(b.payment.paymentReferenceId || b.payment.paymentIntentId || '')}</span>
        </div>
      </div>
    </div>`;
}

function renderConfirmation(booking) {
  const container = $('confirmation-content');
  container.innerHTML = `
    <div class="confirm-banner">
      <div class="confirm-check" aria-hidden="true">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
      </div>
      <div>
        <h2>Your flight is confirmed</h2>
        <p>Receipt sent to <strong>${esc(booking.contactEmail)}</strong>. Only masked card digits are retained.</p>
      </div>
    </div>
    ${buildBoardingPassHtml(booking)}
    <div class="action-row no-print">
      <button type="button" class="btn btn-secondary" id="print-ticket-btn">Print / Save Itinerary</button>
      <button type="button" class="btn btn-primary" id="book-another-btn">Book another flight</button>
    </div>`;

  $('print-ticket-btn').addEventListener('click', () => window.print());
  $('book-another-btn').addEventListener('click', () => {
    switchView('home');
    setBookingStep('flights');
  });
}

async function handleLookupSubmit(e) {
  e.preventDefault();
  showError('lookup-error', '');
  $('lookup-result').innerHTML = '';

  const ref = $('lookup-ref').value.trim().toUpperCase();
  const lastName = $('lookup-lastname').value.trim();
  if (!ref || !lastName) {
    showError('lookup-error', 'Enter both booking reference and last name.');
    return;
  }

  try {
    const res = await fetch(`/api/bookings/${encodeURIComponent(ref)}?lastName=${encodeURIComponent(lastName)}`);
    const data = await res.json();
    if (!res.ok) {
      showError('lookup-error', data.error || 'Reservation not found.');
      return;
    }
    $('lookup-result').innerHTML = buildBoardingPassHtml(data.booking);
  } catch {
    showError('lookup-error', 'Could not reach the server. Please try again.');
  }
}

init();
