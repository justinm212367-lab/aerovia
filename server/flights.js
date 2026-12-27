// Authoritative server-side airport, route, and fare catalog.
// Client NEVER dictates flight prices or taxes — totals are computed strictly on the server.

export const AIRPORTS = [
  { code: 'JFK', city: 'New York', name: 'John F. Kennedy Intl', country: 'United States' },
  { code: 'ATL', city: 'Atlanta', name: 'Hartsfield-Jackson Intl', country: 'United States' },
  { code: 'SFO', city: 'San Francisco', name: 'San Francisco Intl', country: 'United States' },
  { code: 'LAX', city: 'Los Angeles', name: 'Los Angeles Intl', country: 'United States' },
  { code: 'HND', city: 'Tokyo', name: 'Haneda Intl', country: 'Japan' },
  { code: 'LIS', city: 'Lisbon', name: 'Humberto Delgado Airport', country: 'Portugal' },
  { code: 'KEF', city: 'Reykjavik', name: 'Keflavik Intl', country: 'Iceland' },
  { code: 'LHR', city: 'London', name: 'Heathrow Airport', country: 'United Kingdom' },
  { code: 'CDG', city: 'Paris', name: 'Charles de Gaulle', country: 'France' },
];

export const AIRPORT_MAP = new Map(AIRPORTS.map((a) => [a.code, a]));

export const DESTINATIONS = [
  {
    code: 'HND',
    city: 'Tokyo',
    country: 'Japan',
    origin: 'SFO',
    fromPrice: 684,
    duration: '11h 15m',
    tagline: 'Nonstop Dreamliner service over the Pacific',
    image: '/images/dest-tokyo.jpg',
  },
  {
    code: 'LIS',
    city: 'Lisbon',
    country: 'Portugal',
    origin: 'JFK',
    fromPrice: 468,
    duration: '7h 05m',
    tagline: 'Overnight flights arriving for morning coffee',
    image: '/images/dest-lisbon.jpg',
  },
  {
    code: 'KEF',
    city: 'Reykjavik',
    country: 'Iceland',
    origin: 'JFK',
    fromPrice: 389,
    duration: '5h 40m',
    tagline: 'Direct Nordic crossings year-round',
    image: '/images/dest-reykjavik.jpg',
  },
  {
    code: 'JFK',
    city: 'New York',
    country: 'United States',
    origin: 'LAX',
    fromPrice: 214,
    duration: '5h 22m',
    tagline: 'Frequent daily transcontinental departures',
    image: '/images/dest-nyc.jpg',
  },
];

export const CABIN_TIERS = {
  lite: {
    id: 'lite',
    label: 'Economy Lite',
    multiplier: 1.0,
    includedBags: 0,
    seatChoiceIncluded: false,
    changeable: false,
    summary: 'Personal item & carry-on. Seat & checked bags optional.',
  },
  main: {
    id: 'main',
    label: 'Main Cabin',
    multiplier: 1.24,
    includedBags: 1,
    seatChoiceIncluded: true,
    changeable: true,
    summary: '1 checked bag, standard seat selection, free flight changes.',
  },
  business: {
    id: 'business',
    label: 'Business',
    multiplier: 2.45,
    includedBags: 2,
    seatChoiceIncluded: true,
    changeable: true,
    summary: 'Lie-flat or wide cabin seat, 2 bags, priority boarding & lounge.',
  },
};

export const EXTRA_BAG_PRICE = 45;
export const EXTRA_LEGROOM_FEE = 45;
export const STANDARD_SEAT_FEE = 18;
export const BUSINESS_SEAT_UPGRADE = 120;

// Occupied seats deterministically seeded per flight number so map looks realistic
export function getOccupiedSeats(flightNumber) {
  const all = [
    '1A', '1D', '2C', '2F',
    '3B', '3E',
    '4A', '4B', '4E', '5C', '5D', '5F', '6A', '6F',
    '7B', '7C', '8D', '8E', '9A', '9F', '10B', '10C', '11E', '12A',
  ];
  let hash = 0;
  for (let i = 0; i < flightNumber.length; i++) {
    hash = (hash * 31 + flightNumber.charCodeAt(i)) % 997;
  }
  return all.filter((_, idx) => (idx + hash) % 3 === 0 || (idx === 2 && hash % 2 === 0));
}

export function getSeatMetadata(seatCode, cabinId) {
  const match = /^([1-9]|1[0-2])([A-F])$/.exec(String(seatCode || '').toUpperCase());
  if (!match) return null;
  const row = Number(match[1]);
  const col = match[2];
  const isBusinessRow = row <= 2;
  const isExtraLegroom = row === 3 || row === 7;
  const isWindow = col === 'A' || col === 'F';
  const isAisle = col === 'C' || col === 'D';

  let fee = 0;
  let type = 'Standard';
  if (isBusinessRow) {
    type = 'Business Cabin';
    fee = cabinId === 'business' ? 0 : BUSINESS_SEAT_UPGRADE;
  } else if (isExtraLegroom) {
    type = 'Extra Legroom';
    fee = cabinId === 'business' ? 0 : EXTRA_LEGROOM_FEE;
  } else if (isWindow || isAisle) {
    type = isWindow ? 'Window' : 'Aisle';
    fee = cabinId === 'lite' ? STANDARD_SEAT_FEE : 0;
  } else {
    type = 'Middle';
    fee = 0;
  }

  return { code: `${row}${col}`, row, col, type, fee, isBusinessRow, isExtraLegroom };
}

// Curated core flight catalog (any origin-destination pair is supported by generating consistent deterministic flights)
const BASE_SCHEDULES = [
  { origin: 'JFK', dest: 'LIS', base: 468, durationMin: 425, stops: 0, aircraft: 'Airbus A321neo LR', depart: '20:15', arrive: '08:20+1', num: 'AV 204' },
  { origin: 'JFK', dest: 'LIS', base: 432, durationMin: 565, stops: 1, stopCity: 'PDL', aircraft: 'Airbus A320neo', depart: '17:40', arrive: '08:05+1', num: 'AV 212' },
  { origin: 'JFK', dest: 'LIS', base: 518, durationMin: 420, stops: 0, aircraft: 'Boeing 787-9', depart: '22:30', arrive: '10:30+1', num: 'AV 208' },

  { origin: 'SFO', dest: 'HND', base: 684, durationMin: 675, stops: 0, aircraft: 'Boeing 787-9 Dreamliner', depart: '11:45', arrive: '15:00+1', num: 'AV 801' },
  { origin: 'SFO', dest: 'HND', base: 742, durationMin: 660, stops: 0, aircraft: 'Airbus A350-900', depart: '16:20', arrive: '19:20+1', num: 'AV 805' },
  { origin: 'SFO', dest: 'HND', base: 628, durationMin: 830, stops: 1, stopCity: 'LAX', aircraft: 'Boeing 777-300ER', depart: '08:15', arrive: '14:05+1', num: 'AV 811' },

  { origin: 'JFK', dest: 'KEF', base: 389, durationMin: 340, stops: 0, aircraft: 'Boeing 757-200', depart: '21:10', arrive: '06:50+1', num: 'AV 614' },
  { origin: 'JFK', dest: 'KEF', base: 422, durationMin: 335, stops: 0, aircraft: 'Airbus A321neo LR', depart: '19:30', arrive: '05:05+1', num: 'AV 618' },
  { origin: 'JFK', dest: 'KEF', base: 356, durationMin: 470, stops: 1, stopCity: 'BOS', aircraft: 'Airbus A320neo', depart: '15:45', arrive: '03:35+1', num: 'AV 622' },

  { origin: 'LAX', dest: 'JFK', base: 214, durationMin: 322, stops: 0, aircraft: 'Airbus A321T', depart: '07:30', arrive: '15:52', num: 'AV 102' },
  { origin: 'LAX', dest: 'JFK', base: 248, durationMin: 318, stops: 0, aircraft: 'Boeing 787-9', depart: '11:15', arrive: '19:33', num: 'AV 106' },
  { origin: 'LAX', dest: 'JFK', base: 189, durationMin: 425, stops: 1, stopCity: 'ORD', aircraft: 'Airbus A320neo', depart: '13:40', arrive: '23:45', num: 'AV 114' },

  { origin: 'ATL', dest: 'LHR', base: 540, durationMin: 505, stops: 0, aircraft: 'Airbus A350-900', depart: '19:05', arrive: '08:30+1', num: 'AV 302' },
  { origin: 'ATL', dest: 'CDG', base: 572, durationMin: 515, stops: 0, aircraft: 'Boeing 787-9', depart: '17:50', arrive: '08:25+1', num: 'AV 318' },
  { origin: 'ATL', dest: 'JFK', base: 142, durationMin: 138, stops: 0, aircraft: 'Airbus A220-300', depart: '09:10', arrive: '11:28', num: 'AV 044' },
];

const FLIGHT_CACHE = new Map();

function makeFlightId(origin, dest, date, num) {
  return `${num.replace(/\s+/g, '')}-${origin}-${dest}-${date}`;
}

export function formatDuration(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${h}h ${String(m).padStart(2, '0')}m`;
}

function addMinutesToTime(hhmm, delta) {
  const [h, m] = hhmm.split(':').map(Number);
  const total = h * 60 + m + delta;
  const days = Math.floor(total / 1440);
  const rem = ((total % 1440) + 1440) % 1440;
  const nh = String(Math.floor(rem / 60)).padStart(2, '0');
  const nm = String(rem % 60).padStart(2, '0');
  return days > 0 ? `${nh}:${nm}+${days}` : `${nh}:${nm}`;
}

function estimateBaseFare(origin, dest) {
  const intl = new Set(['HND', 'LIS', 'KEF', 'LHR', 'CDG']);
  const oIntl = intl.has(origin);
  const dIntl = intl.has(dest);
  if (oIntl && dIntl) return 495;
  if (origin === 'HND' || dest === 'HND') return 710;
  if (oIntl || dIntl) return 460;
  return 218;
}

function estimateDurationMin(origin, dest) {
  const key = [origin, dest].sort().join('-');
  const map = {
    'ATL-JFK': 138,
    'ATL-LAX': 285,
    'ATL-SFO': 310,
    'ATL-LHR': 505,
    'ATL-CDG': 515,
    'ATL-LIS': 495,
    'ATL-KEF': 410,
    'ATL-HND': 810,
    'JFK-LAX': 322,
    'JFK-SFO': 350,
    'JFK-LHR': 420,
    'JFK-CDG': 445,
    'JFK-LIS': 425,
    'JFK-KEF': 340,
    'JFK-HND': 840,
    'LAX-SFO': 85,
    'LAX-LHR': 625,
    'LAX-CDG': 650,
    'LAX-HND': 705,
    'SFO-HND': 675,
    'SFO-LHR': 610,
    'CDG-LHR': 80,
    'KEF-LHR': 195,
    'LIS-LHR': 165,
    'CDG-LIS': 155,
  };
  return map[key] || 340;
}

function hashPair(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function searchFlights({ origin, destination, date }) {
  const o = String(origin || '').toUpperCase().trim();
  const d = String(destination || '').toUpperCase().trim();
  if (!AIRPORT_MAP.has(o) || !AIRPORT_MAP.has(d) || o === d) {
    return [];
  }

  let templates = BASE_SCHEDULES.filter((f) => f.origin === o && f.dest === d);

  if (templates.length === 0) {
    // Check reverse route first so round-trips feel authentic
    const reverse = BASE_SCHEDULES.filter((f) => f.origin === d && f.dest === o);
    if (reverse.length > 0) {
      templates = reverse.map((f, idx) => ({
        origin: o,
        dest: d,
        base: f.base + (idx === 0 ? 12 : -8),
        durationMin: f.durationMin + 15,
        stops: f.stops,
        stopCity: f.stopCity,
        aircraft: f.aircraft,
        depart: ['08:40', '13:20', '19:55'][idx % 3],
        arrive: addMinutesToTime(['08:40', '13:20', '19:55'][idx % 3], f.durationMin + 15),
        num: `AV ${Number(f.num.split(' ')[1]) + 1}`,
      }));
    } else {
      const seed = hashPair(`${o}-${d}`);
      const base = estimateBaseFare(o, d);
      const dur = estimateDurationMin(o, d);
      const hub = (o === 'JFK' || d === 'JFK') ? 'ATL' : 'JFK';
      templates = [
        {
          origin: o,
          dest: d,
          base: base + (seed % 29),
          durationMin: dur,
          stops: 0,
          aircraft: dur > 420 ? 'Boeing 787-9 Dreamliner' : 'Airbus A321neo',
          depart: '08:25',
          arrive: addMinutesToTime('08:25', dur),
          num: `AV ${400 + (seed % 390)}`,
        },
        {
          origin: o,
          dest: d,
          base: Math.max(98, base - 38 + (seed % 19)),
          durationMin: dur + 115,
          stops: 1,
          stopCity: hub,
          aircraft: 'Airbus A320neo',
          depart: '12:10',
          arrive: addMinutesToTime('12:10', dur + 115),
          num: `AV ${402 + (seed % 390)}`,
        },
        {
          origin: o,
          dest: d,
          base: base + 54 + (seed % 23),
          durationMin: Math.max(60, dur - 12),
          stops: 0,
          aircraft: dur > 420 ? 'Airbus A350-900' : 'Airbus A220-300',
          depart: '18:45',
          arrive: addMinutesToTime('18:45', Math.max(60, dur - 12)),
          num: `AV ${406 + (seed % 390)}`,
        },
      ];
    }
  }

  // Gentle date variance so switching dates updates fares naturally
  const dateSeed = hashPair(date || '2027-02-14') % 28;
  return templates.map((t, idx) => {
    const id = makeFlightId(o, d, date, t.num);
    const baseFare = Math.round(t.base + (idx % 2 === 0 ? dateSeed : -Math.round(dateSeed / 2)));
    const record = {
      id,
      flightNumber: t.num,
      origin: o,
      originCity: AIRPORT_MAP.get(o).city,
      destination: d,
      destinationCity: AIRPORT_MAP.get(d).city,
      date,
      departTime: t.depart,
      arriveTime: t.arrive,
      durationMin: t.durationMin,
      durationLabel: formatDuration(t.durationMin),
      stops: t.stops,
      stopCity: t.stopCity || null,
      aircraft: t.aircraft,
      baseFare,
      occupiedSeats: getOccupiedSeats(t.num),
      co2Kg: Math.round(t.durationMin * 0.78),
    };
    FLIGHT_CACHE.set(id, record);
    return record;
  });
}

export function getFlightById(id) {
  if (FLIGHT_CACHE.has(id)) return FLIGHT_CACHE.get(id);
  // Reconstruct deterministically if server restarted
  const parts = String(id || '').split('-');
  if (parts.length < 6) return null;
  const [, origin, dest, y, m, d] = parts;
  const date = `${y}-${m}-${d}`;
  const results = searchFlights({ origin, destination: dest, date });
  return results.find((f) => f.id === id) || null;
}

// Compute authoritative fare breakdown strictly server-side
export function computeQuote({ outboundFlightId, returnFlightId, cabinId, passengersCount, seats = [], extraBags = 0 }) {
  const outbound = getFlightById(outboundFlightId);
  if (!outbound) {
    throw new Error('Selected outbound flight was not found.');
  }

  const returnFlight = returnFlightId ? getFlightById(returnFlightId) : null;
  if (returnFlightId && !returnFlight) {
    throw new Error('Selected return flight was not found.');
  }

  const cabin = CABIN_TIERS[cabinId];
  if (!cabin) {
    throw new Error('Invalid cabin class.');
  }

  const pax = Number(passengersCount);
  if (!Number.isInteger(pax) || pax < 1 || pax > 6) {
    throw new Error('Passenger count must be between 1 and 6.');
  }

  const bags = Number(extraBags);
  if (!Number.isInteger(bags) || bags < 0 || bags > pax * 3) {
    throw new Error('Invalid checked baggage count.');
  }

  const outboundPerPax = Math.round(outbound.baseFare * cabin.multiplier);
  const returnPerPax = returnFlight ? Math.round(returnFlight.baseFare * cabin.multiplier) : 0;
  const baseFareTotal = (outboundPerPax + returnPerPax) * pax;

  const occupied = new Set(outbound.occupiedSeats);
  const seenSeats = new Set();
  let seatFees = 0;
  const validatedSeats = [];

  for (const s of seats) {
    const meta = getSeatMetadata(s, cabinId);
    if (!meta) throw new Error(`Invalid seat code: ${s}`);
    if (occupied.has(meta.code)) throw new Error(`Seat ${meta.code} is already occupied.`);
    if (seenSeats.has(meta.code)) throw new Error(`Duplicate seat selection: ${meta.code}`);
    seenSeats.add(meta.code);
    seatFees += meta.fee;
    validatedSeats.push(meta);
  }

  const bagFees = bags * EXTRA_BAG_PRICE;
  const taxesAndFees = Math.round((baseFareTotal * 0.112 + 24.5 * pax) * 100) / 100;
  const total = Math.round((baseFareTotal + seatFees + bagFees + taxesAndFees) * 100) / 100;

  return {
    currency: 'USD',
    outbound,
    returnFlight,
    cabin,
    passengersCount: pax,
    baseFareTotal,
    outboundPerPax,
    returnPerPax,
    seatFees,
    seats: validatedSeats,
    extraBags: bags,
    bagFees,
    taxesAndFees,
    total,
    totalCents: Math.round(total * 100),
  };
}
