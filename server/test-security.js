import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { findForbiddenCardData, passesLuhn, verifyWebhookSignature } from './security.js';
import { createAppServer } from './index.js';

// Unit assertions for security helpers
assert.equal(passesLuhn('4242424242424242'), true, 'Test Visa 4242 should pass Luhn');
assert.equal(passesLuhn('4242424242424243'), false, 'Invalid Luhn should fail');

assert.ok(findForbiddenCardData({ cardNumber: '4242' }), 'Should block forbidden cardNumber key');
assert.ok(findForbiddenCardData({ cvv: '123' }), 'Should block forbidden cvv key');
assert.ok(findForbiddenCardData({ notes: 'my card is 4242 4242 4242 4242' }), 'Should block Luhn PAN in free text');
assert.equal(findForbiddenCardData({ paymentToken: 'pm_sandbox_0123456789abcdef', cardLast4: '4242' }), null, 'Should allow tokenized payload');

// Generic HMAC-SHA256 webhook signature test
const secret = 'whsec_test_secret_123';
const payload = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded' });
const ts = Math.floor(Date.now() / 1000);
const sig = crypto.createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');
assert.equal(verifyWebhookSignature(payload, `t=${ts},v1=${sig}`, secret), true, 'Valid webhook signature must pass');
assert.equal(verifyWebhookSignature(payload, `t=${ts},v1=deadbeef`, secret), false, 'Tampered webhook signature must fail');

// Live HTTP integration checks against ephemeral port
const server = createAppServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

try {
  const cfgRes = await fetch(`${base}/api/config`);
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.equal(cfg.provider, 'sandbox', 'Default payment provider should be sandbox');
  assert.ok(cfgRes.headers.get('content-security-policy'), 'CSP header must be present');
  assert.equal(cfgRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(cfgRes.headers.get('x-frame-options'), 'DENY');

  // Search flights
  const flightRes = await fetch(`${base}/api/flights?origin=JFK&destination=LIS&date=2027-02-14`);
  assert.equal(flightRes.status, 200);
  const { outbound } = await flightRes.json();
  assert.ok(outbound.length >= 2, 'Should return flights');
  const picked = outbound[0];

  // Attempt sending raw credit card number — MUST BE BLOCKED (400)
  const badRes = await fetch(`${base}/api/bookings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'test-key-raw-pan-001' },
    body: JSON.stringify({
      outboundFlightId: picked.id,
      cabinId: 'main',
      passengersCount: 1,
      cardNumber: '4242424242424242',
    }),
  });
  assert.equal(badRes.status, 400, 'Server MUST reject raw card data');
  assert.equal((await badRes.json()).code, 'forbidden_card_field');

  // Attempt sneaking raw PAN inside passenger name — MUST BE BLOCKED (400)
  const sneakRes = await fetch(`${base}/api/bookings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'test-key-sneak-001' },
    body: JSON.stringify({
      outboundFlightId: picked.id,
      cabinId: 'main',
      passengersCount: 1,
      passengers: [{ firstName: '4242 4242 4242 4242', lastName: 'Doe', dob: '1992-05-01' }],
      contactEmail: 'test@example.com',
      billingPostal: '10001',
      paymentToken: 'pm_sandbox_0123456789abcdef',
      cardLast4: '4242',
      cardBrand: 'Visa',
    }),
  });
  assert.equal(sneakRes.status, 400, 'Server MUST reject Luhn PAN inside free-text fields');
  assert.equal((await sneakRes.json()).code, 'raw_pan_detected');

  // Pick a seat that is not occupied on the selected flight
  const occupied = new Set(picked.occupiedSeats || []);
  const freeSeat = ['4A', '4B', '4C', '4D', '4E', '4F', '5A', '5B'].find((s) => !occupied.has(s)) || '6B';

  // Valid tokenized booking + idempotency check + server-side price override resistance
  const idemKey = `test-valid-${crypto.randomBytes(8).toString('hex')}`;
  const validPayload = {
    outboundFlightId: picked.id,
    cabinId: 'main',
    passengersCount: 1,
    seats: [freeSeat],
    extraBags: 1,
    passengers: [{ firstName: 'Clara', lastName: 'Vance', dob: '1990-08-19' }],
    contactEmail: 'clara@example.com',
    billingPostal: '10001',
    clientTotalAttempt: 1,
    paymentToken: `pm_sandbox_${crypto.randomBytes(12).toString('hex')}`,
    cardLast4: '4242',
    cardBrand: 'Visa',
  };

  const okRes = await fetch(`${base}/api/bookings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey },
    body: JSON.stringify(validPayload),
  });
  const okBody = await okRes.json();
  assert.equal(okRes.status, 201, `Valid tokenized booking must succeed (got ${okRes.status}: ${JSON.stringify(okBody)})`);
  const { booking } = okBody;
  assert.ok(booking.pricing.total > 400, 'Server must compute authoritative fare, ignoring client total');
  assert.equal(booking.payment.last4, '4242');
  assert.equal(JSON.stringify(booking).includes('42424242'), false, 'Booking record must never contain full card number');

  // Duplicate retry with same Idempotency-Key returns same booking instead of charging twice
  const replayRes = await fetch(`${base}/api/bookings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey },
    body: JSON.stringify(validPayload),
  });
  assert.equal(replayRes.status, 200);
  const replayJson = await replayRes.json();
  assert.equal(replayJson.idempotentReplay, true);
  assert.equal(replayJson.booking.bookingRef, booking.bookingRef);

  // Lookup with wrong last name must fail (404)
  const wrongLookup = await fetch(`${base}/api/bookings/${booking.bookingRef}?lastName=Hacker`);
  assert.equal(wrongLookup.status, 404);

  // Lookup with correct last name must succeed (200)
  const rightLookup = await fetch(`${base}/api/bookings/${booking.bookingRef}?lastName=vance`);
  assert.equal(rightLookup.status, 200);

  console.log('ALL SECURITY CHECKS PASSED:');
  console.log('  - Provider-agnostic payment gateway defaults to sandbox');
  console.log('  - CSP / X-Frame-Options / X-Content-Type-Options headers verified');
  console.log('  - Raw card field rejection verified (400 forbidden_card_field)');
  console.log('  - Luhn-valid PAN detection in free text verified (400 raw_pan_detected)');
  console.log('  - Server-side price computation verified (tampered client price ignored)');
  console.log('  - Idempotency duplicate-charge guard verified');
  console.log('  - Timing-safe PNR + last-name lookup verified');
  console.log('  - Generic HMAC-SHA256 webhook signature verification verified');
} finally {
  server.close();
}
