import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  AIRPORTS,
  DESTINATIONS,
  CABIN_TIERS,
  EXTRA_BAG_PRICE,
  searchFlights,
  computeQuote,
} from './flights.js';

import {
  applySecurityHeaders,
  createRateLimiter,
  findForbiddenCardData,
  generateBookingRef,
  isValidDate,
  isValidEmail,
  sanitizeText,
  verifyWebhookSignature,
} from './security.js';

import { createPaymentGateway } from './payment-gateway.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const BOOKINGS_FILE = path.join(DATA_DIR, 'bookings.json');

// Minimal .env loader (zero external dependencies)
function loadEnvFile() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile();

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 4173);
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || `http://localhost:${PORT},http://127.0.0.1:${PORT}`)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

const searchLimiter = createRateLimiter({ windowMs: 60_000, max: 60 });
const checkoutLimiter = createRateLimiter({ windowMs: 60_000, max: 15 });
const lookupLimiter = createRateLimiter({ windowMs: 60_000, max: 20 });

// In-memory idempotency cache (replace with Redis/PostgreSQL in multi-node production)
const IDEMPOTENCY_CACHE = new Map();
const MAX_BODY_BYTES = 64 * 1024;

function ensureDataStore() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(BOOKINGS_FILE)) fs.writeFileSync(BOOKINGS_FILE, '[]', 'utf8');
}

function readBookings() {
  ensureDataStore();
  try {
    return JSON.parse(fs.readFileSync(BOOKINGS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveBooking(record) {
  const all = readBookings();
  all.unshift(record);
  fs.writeFileSync(BOOKINGS_FILE, JSON.stringify(all.slice(0, 500), null, 2), 'utf8');
}

function getClientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return (forwarded || String(req.socket.remoteAddress || 'unknown')).slice(0, 64);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('INVALID_JSON');
    }
    return parsed;
  } catch {
    throw new Error('INVALID_JSON');
  }
}

function isOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (host) {
    try {
      const parsed = new URL(origin);
      if (parsed.host === String(host).split(',')[0].trim()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, 'index.html')) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  fs.stat(resolved, (err, stat) => {
    if (err || !stat.isFile()) {
      if (!path.extname(safePath)) {
        const indexFile = path.join(PUBLIC_DIR, 'index.html');
        fs.readFile(indexFile, (readErr, data) => {
          if (readErr) {
            sendJson(res, 404, { error: 'Not found' });
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
          res.end(data);
        });
        return;
      }
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const cache = ext === '.jpg' || ext === '.png' || ext === '.webp'
      ? 'public, max-age=86400'
      : 'no-cache';

    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': cache });
    fs.createReadStream(resolved).pipe(res);
  });
}

function timingSafeEqualLower(a, b) {
  const ba = Buffer.from(String(a || '').toLowerCase(), 'utf8');
  const bb = Buffer.from(String(b || '').toLowerCase(), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function formatSandboxGate(flightNumber) {
  const n = flightNumber.replace(/\D/g, '') || '12';
  const letter = ['A', 'B', 'C', 'D'][Number(n) % 4];
  const gateNum = (Number(n) % 28) + 2;
  return `${letter}${gateNum}`;
}

export function createAppServer(options = {}) {
  const gateway = options.gateway || createPaymentGateway(process.env);

  return http.createServer(async (req, res) => {
    applySecurityHeaders(res, {
      isProduction: IS_PRODUCTION,
      cspOrigins: gateway.cspOrigins,
    });

    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      sendJson(res, 400, { error: 'Malformed URL' });
      return;
    }

    const pathname = url.pathname;
    const method = req.method || 'GET';
    const ip = getClientIp(req);

    // Health check for hosting platforms
    if (pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, { status: 'ok', mode: gateway.mode, provider: gateway.provider });
      return;
    }

    // Public configuration (never exposes secret keys)
    if (pathname === '/api/config' && method === 'GET') {
      const paymentConfig = gateway.getPublicClientConfig();
      sendJson(res, 200, {
        ...paymentConfig,
        airports: AIRPORTS,
        destinations: DESTINATIONS,
        cabins: Object.values(CABIN_TIERS),
        extraBagPrice: EXTRA_BAG_PRICE,
      });
      return;
    }

    // Flight search
    if (pathname === '/api/flights' && method === 'GET') {
      const limit = searchLimiter(ip);
      if (!limit.allowed) {
        sendJson(res, 429, { error: 'Too many search requests. Please wait a moment.' }, { 'Retry-After': String(limit.retryAfterSec) });
        return;
      }

      const origin = sanitizeText(url.searchParams.get('origin'), 3).toUpperCase();
      const destination = sanitizeText(url.searchParams.get('destination'), 3).toUpperCase();
      const date = sanitizeText(url.searchParams.get('date'), 10);
      const returnDate = sanitizeText(url.searchParams.get('returnDate'), 10);

      if (!origin || !destination || origin === destination) {
        sendJson(res, 400, { error: 'Please select distinct origin and destination airports.' });
        return;
      }
      if (!isValidDate(date)) {
        sendJson(res, 400, { error: 'Please provide a valid departure date (YYYY-MM-DD).' });
        return;
      }
      if (returnDate && (!isValidDate(returnDate) || returnDate < date)) {
        sendJson(res, 400, { error: 'Return date must be valid and on or after departure date.' });
        return;
      }

      const outbound = searchFlights({ origin, destination, date });
      const inbound = returnDate ? searchFlights({ origin: destination, destination: origin, date: returnDate }) : [];
      sendJson(res, 200, { outbound, inbound });
      return;
    }

    // Authoritative server-side quote
    if (pathname === '/api/quote' && method === 'POST') {
      if (!isOriginAllowed(req)) {
        sendJson(res, 403, { error: 'Cross-origin request blocked.' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const cardHit = findForbiddenCardData(body);
        if (cardHit) {
          sendJson(res, 400, {
            error: 'Raw credit card data must never be sent to this server. Use tokenized checkout.',
            code: cardHit.reason,
          });
          return;
        }
        const quote = computeQuote({
          outboundFlightId: body.outboundFlightId,
          returnFlightId: body.returnFlightId || null,
          cabinId: body.cabinId || 'main',
          passengersCount: body.passengersCount || 1,
          seats: Array.isArray(body.seats) ? body.seats : [],
          extraBags: body.extraBags || 0,
        });
        sendJson(res, 200, quote);
      } catch (err) {
        sendJson(res, 400, { error: err.message === 'INVALID_JSON' ? 'Invalid JSON payload.' : err.message });
      }
      return;
    }

    // Provider-agnostic payment session creation
    if (pathname === '/api/payments/create-session' && method === 'POST') {
      if (!isOriginAllowed(req)) {
        sendJson(res, 403, { error: 'Cross-origin request blocked.' });
        return;
      }
      const limit = checkoutLimiter(ip);
      if (!limit.allowed) {
        sendJson(res, 429, { error: 'Too many payment attempts. Please retry shortly.' }, { 'Retry-After': String(limit.retryAfterSec) });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const cardHit = findForbiddenCardData(body);
        if (cardHit) {
          sendJson(res, 400, { error: 'Raw card data is rejected by server policy.', code: cardHit.reason });
          return;
        }
        const quote = computeQuote({
          outboundFlightId: body.outboundFlightId,
          returnFlightId: body.returnFlightId || null,
          cabinId: body.cabinId || 'main',
          passengersCount: body.passengersCount || 1,
          seats: Array.isArray(body.seats) ? body.seats : [],
          extraBags: body.extraBags || 0,
        });
        const idempotencyKey = sanitizeText(req.headers['idempotency-key'] || body.idempotencyKey || crypto.randomUUID(), 80);
        const session = await gateway.createPaymentSession({
          amountCents: quote.totalCents,
          currency: quote.currency,
          idempotencyKey,
          description: `AeroVia ${quote.outbound.flightNumber} ${quote.outbound.origin}-${quote.outbound.destination}`,
        });
        sendJson(res, 200, session);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message });
      }
      return;
    }

    // Complete booking using single-use payment token ONLY (never raw PAN/CVV!)
    if (pathname === '/api/bookings' && method === 'POST') {
      if (!isOriginAllowed(req)) {
        sendJson(res, 403, { error: 'Cross-origin request blocked by CSRF policy.' });
        return;
      }

      const limit = checkoutLimiter(ip);
      if (!limit.allowed) {
        sendJson(res, 429, { error: 'Too many checkout requests. Please wait and retry.' }, { 'Retry-After': String(limit.retryAfterSec) });
        return;
      }

      try {
        const body = await readJsonBody(req);

        // Hard PCI guard: reject ANY request containing raw card fields or Luhn-valid PANs
        const cardHit = findForbiddenCardData(body);
        if (cardHit) {
          sendJson(res, 400, {
            error: 'Security guard rejected this request because raw credit card information was detected. Only single-use payment tokens may touch the server.',
            code: cardHit.reason,
          });
          return;
        }

        const idempotencyKey = sanitizeText(req.headers['idempotency-key'] || body.idempotencyKey, 80);
        if (!idempotencyKey || idempotencyKey.length < 8) {
          sendJson(res, 400, { error: 'Missing required Idempotency-Key for safe duplicate-charge protection.' });
          return;
        }

        if (IDEMPOTENCY_CACHE.has(idempotencyKey)) {
          sendJson(res, 200, { ...IDEMPOTENCY_CACHE.get(idempotencyKey), idempotentReplay: true });
          return;
        }

        // Compute authoritative price server-side
        const quote = computeQuote({
          outboundFlightId: body.outboundFlightId,
          returnFlightId: body.returnFlightId || null,
          cabinId: body.cabinId || 'main',
          passengersCount: body.passengersCount || (Array.isArray(body.passengers) ? body.passengers.length : 1),
          seats: Array.isArray(body.seats) ? body.seats : [],
          extraBags: body.extraBags || 0,
        });

        // Validate passengers
        const rawPassengers = Array.isArray(body.passengers) ? body.passengers : [];
        if (rawPassengers.length !== quote.passengersCount) {
          sendJson(res, 400, { error: `Expected details for ${quote.passengersCount} passenger(s).` });
          return;
        }

        const passengers = rawPassengers.map((p, idx) => {
          const firstName = sanitizeText(p.firstName, 50);
          const lastName = sanitizeText(p.lastName, 50);
          const dob = sanitizeText(p.dob, 10);
          if (!firstName || !lastName) {
            throw new Error(`Passenger ${idx + 1} requires both first and last name.`);
          }
          if (!isValidDate(dob)) {
            throw new Error(`Passenger ${idx + 1} requires a valid date of birth.`);
          }
          return {
            firstName,
            lastName,
            dob,
            seat: quote.seats[idx]?.code || 'Assigned at check-in',
          };
        });

        const contactEmail = sanitizeText(body.contactEmail, 120);
        if (!isValidEmail(contactEmail)) {
          sendJson(res, 400, { error: 'Please provide a valid confirmation email address.' });
          return;
        }

        const billingPostal = sanitizeText(body.billingPostal, 16);
        if (!billingPostal || billingPostal.length < 3) {
          sendJson(res, 400, { error: 'Please provide a billing postal / ZIP code.' });
          return;
        }

        // Verify payment confirmation through active gateway adapter
        const paymentSummary = await gateway.verifyPaymentConfirmation(body, quote.totalCents);

        const bookingRef = generateBookingRef();
        const record = {
          bookingRef,
          status: 'CONFIRMED',
          createdAt: new Date().toISOString(),
          contactEmail,
          billingPostal,
          passengers,
          outbound: {
            flightNumber: quote.outbound.flightNumber,
            origin: quote.outbound.origin,
            originCity: quote.outbound.originCity,
            destination: quote.outbound.destination,
            destinationCity: quote.outbound.destinationCity,
            date: quote.outbound.date,
            departTime: quote.outbound.departTime,
            arriveTime: quote.outbound.arriveTime,
            durationLabel: quote.outbound.durationLabel,
            stops: quote.outbound.stops,
            aircraft: quote.outbound.aircraft,
            gate: formatSandboxGate(quote.outbound.flightNumber),
          },
          returnFlight: quote.returnFlight
            ? {
                flightNumber: quote.returnFlight.flightNumber,
                origin: quote.returnFlight.origin,
                originCity: quote.returnFlight.originCity,
                destination: quote.returnFlight.destination,
                destinationCity: quote.returnFlight.destinationCity,
                date: quote.returnFlight.date,
                departTime: quote.returnFlight.departTime,
                arriveTime: quote.returnFlight.arriveTime,
                durationLabel: quote.returnFlight.durationLabel,
                stops: quote.returnFlight.stops,
                aircraft: quote.returnFlight.aircraft,
                gate: formatSandboxGate(quote.returnFlight.flightNumber),
              }
            : null,
          cabinLabel: quote.cabin.label,
          extraBags: quote.extraBags,
          pricing: {
            currency: quote.currency,
            baseFareTotal: quote.baseFareTotal,
            seatFees: quote.seatFees,
            bagFees: quote.bagFees,
            taxesAndFees: quote.taxesAndFees,
            total: quote.total,
          },
          payment: paymentSummary,
          idempotencyKeyPrefix: idempotencyKey.slice(0, 12),
        };

        saveBooking(record);
        IDEMPOTENCY_CACHE.set(idempotencyKey, { booking: record });
        sendJson(res, 201, { booking: record });
      } catch (err) {
        if (err.message === 'PAYLOAD_TOO_LARGE') {
          sendJson(res, 413, { error: 'Request payload too large.' });
          return;
        }
        sendJson(res, err.statusCode || 400, {
          error: err.message === 'INVALID_JSON' ? 'Invalid JSON body.' : err.message,
          ...(err.code ? { code: err.code } : {}),
        });
      }
      return;
    }

    // Lookup itinerary (requires PNR + matching passenger last name)
    if (pathname.startsWith('/api/bookings/') && method === 'GET') {
      const limit = lookupLimiter(ip);
      if (!limit.allowed) {
        sendJson(res, 429, { error: 'Too many lookup attempts.' }, { 'Retry-After': String(limit.retryAfterSec) });
        return;
      }
      const ref = sanitizeText(pathname.slice('/api/bookings/'.length), 16).toUpperCase();
      const lastName = sanitizeText(url.searchParams.get('lastName'), 50);
      if (!/^AV-[A-Z0-9]{6}$/.test(ref) || !lastName) {
        sendJson(res, 400, { error: 'Provide booking reference (e.g. AV-8K4M2P) and passenger last name.' });
        return;
      }
      const all = readBookings();
      const found = all.find(
        (b) => b.bookingRef === ref && b.passengers.some((p) => timingSafeEqualLower(p.lastName, lastName))
      );
      if (!found) {
        sendJson(res, 404, { error: 'No matching reservation was found for that reference and last name.' });
        return;
      }
      sendJson(res, 200, { booking: found });
      return;
    }

    // Provider-agnostic signed webhook receiver (timing-safe HMAC-SHA256 verification on raw body)
    if (pathname === '/api/webhooks/payment' && method === 'POST') {
      try {
        const rawBody = await readRawBody(req);
        const signature = req.headers[gateway.webhookHeader];
        if (!gateway.webhookSecret) {
          sendJson(res, 501, { error: 'PAYMENT_WEBHOOK_SECRET is not configured in sandbox mode.' });
          return;
        }
        const ok = verifyWebhookSignature(rawBody, signature, gateway.webhookSecret);
        if (!ok) {
          sendJson(res, 400, { error: 'Invalid webhook signature.' });
          return;
        }
        const event = JSON.parse(rawBody);
        sendJson(res, 200, { received: true, type: event.type || 'unknown' });
      } catch {
        sendJson(res, 400, { error: 'Webhook verification failed.' });
      }
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'API endpoint not found.' });
      return;
    }

    serveStatic(req, res, pathname);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  ensureDataStore();
  const gateway = createPaymentGateway(process.env);
  const server = createAppServer({ gateway });
  server.listen(PORT, HOST, () => {
    console.log(`AeroVia running at http://${HOST}:${PORT}`);
    console.log(`Payment provider: ${gateway.provider.toUpperCase()} (${gateway.mode.toUpperCase()} mode)`);
  });
}
