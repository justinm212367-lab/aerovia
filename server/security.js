import crypto from 'node:crypto';

// Defense-in-depth: Luhn checksum used to detect accidental raw credit card PANs in any API payload.
export function passesLuhn(digits) {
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

const FORBIDDEN_KEY_NAMES = new Set([
  'cardnumber',
  'card_number',
  'pan',
  'primaryaccountnumber',
  'primary_account_number',
  'cvv',
  'cvc',
  'cvv2',
  'cid',
  'securitycode',
  'security_code',
  'cardexpiry',
  'card_expiry',
  'expmonth',
  'exp_month',
  'expyear',
  'exp_year',
  'track1',
  'track2',
]);

// Recursively verifies a request body contains ZERO raw credit card fields or Luhn-valid PAN sequences.
export function findForbiddenCardData(value, path = '$') {
  if (value === null || value === undefined) return null;

  if (typeof value === 'string') {
    // Check for any 13-19 digit card-like sequence (allowing spaces or hyphens)
    const candidates = value.match(/(?:\d[ -]?){13,19}/g);
    if (candidates) {
      for (const raw of candidates) {
        const digits = raw.replace(/[ -]/g, '');
        if (passesLuhn(digits)) {
          return { path, reason: 'raw_pan_detected' };
        }
      }
    }
    return null;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbiddenCardData(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }

  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEY_NAMES.has(k.toLowerCase())) {
        return { path: `${path}.${k}`, reason: 'forbidden_card_field' };
      }
      const hit = findForbiddenCardData(v, `${path}.${k}`);
      if (hit) return hit;
    }
  }

  return null;
}

// Strict security headers following OWASP recommendations.
export function applySecurityHeaders(res, { isProduction = false, cspOrigins = {} } = {}) {
  const joinSources = (base, extras = []) => [base, ...extras].join(' ');
  const csp = [
    "default-src 'self'",
    `script-src ${joinSources("'self'", cspOrigins.script)}`,
    "style-src 'self' https://fonts.googleapis.com 'unsafe-inline'",
    "font-src 'self' https://fonts.gstatic.com data:",
    `img-src ${joinSources("'self' data:", cspOrigins.img)}`,
    `connect-src ${joinSources("'self'", cspOrigins.connect)}`,
    `frame-src ${cspOrigins.frame?.length ? joinSources("'self'", cspOrigins.frame) : "'none'"}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');

  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=(), payment=(self)');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

  if (isProduction) {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  }
}

// Simple in-memory sliding-window rate limiter (replace with Redis in multi-node production).
export function createRateLimiter({ windowMs = 60_000, max = 60 } = {}) {
  const buckets = new Map();

  // Periodic cleanup to keep memory bounded
  setInterval(() => {
    const now = Date.now();
    for (const [key, timestamps] of buckets.entries()) {
      const fresh = timestamps.filter((t) => now - t < windowMs);
      if (fresh.length === 0) buckets.delete(key);
      else buckets.set(key, fresh);
    }
  }, windowMs).unref();

  return function checkLimit(key) {
    const now = Date.now();
    const list = (buckets.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) {
      const retryAfterSec = Math.ceil((windowMs - (now - list[0])) / 1000);
      return { allowed: false, retryAfterSec };
    }
    list.push(now);
    buckets.set(key, list);
    return { allowed: true, remaining: max - list.length };
  };
}

// Verify signed payment webhook payload (t=<unix>,v1=<hex_hmac>) using timing-safe HMAC-SHA256.
// Protects against forged payment confirmations and replay attacks.
export function verifyWebhookSignature(rawBody, signatureHeader, webhookSecret, toleranceSec = 300) {
  if (!rawBody || !signatureHeader || !webhookSecret) return false;
  const parts = Object.fromEntries(
    String(signatureHeader)
      .split(',')
      .map((item) => item.split('='))
      .filter((pair) => pair.length === 2)
  );
  const timestamp = Number(parts.t);
  const sig = parts.v1;
  if (!timestamp || !sig) return false;

  const age = Math.abs(Math.floor(Date.now() / 1000) - timestamp);
  if (age > toleranceSec) return false;

  const signedPayload = `${timestamp}.${rawBody}`;
  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(signedPayload, 'utf8')
    .digest('hex');

  try {
    return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

export function generateBookingRef() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += alphabet[bytes[i] % alphabet.length];
  }
  return `AV-${code}`;
}

export function sanitizeText(str, maxLen = 80) {
  return String(str || '')
    .trim()
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .slice(0, maxLen);
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '').trim()) && String(email).length <= 120;
}

export function isValidDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return false;
  const dt = new Date(`${dateStr}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.toISOString().startsWith(dateStr);
}
