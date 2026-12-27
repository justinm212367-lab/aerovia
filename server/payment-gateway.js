import crypto from 'node:crypto';
import { verifyWebhookSignature } from './security.js';

// Payment gateway adapter layer.
// Keeps booking logic decoupled from any specific PCI-DSS processor.
// Supports:
//   - "sandbox" (default): isolated browser tokenization for zero-setup testing
//   - "paypal": official PayPal Orders v2 REST API (supports PayPal + Card checkout)
//
// Zero raw card numbers or CVVs ever enter this server in either mode.

const ALLOWED_SANDBOX_BRANDS = new Set(['Visa', 'Mastercard', 'American Express', 'Discover', 'Card']);

function sanitize(value, maxLen = 80) {
  return String(value || '')
    .trim()
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .slice(0, maxLen);
}

function createSandboxAdapter(webhookSecret, webhookHeader) {
  return {
    id: 'sandbox',
    mode: 'sandbox',
    webhookConfigured: Boolean(webhookSecret),
    cspOrigins: { script: [], frame: [], connect: [], img: [] },

    getPublicClientConfig() {
      return {
        mode: 'sandbox',
        provider: 'sandbox',
        publicKey: null,
        paypalEnv: null,
      };
    },

    async createPaymentSession({ amountCents, currency }) {
      return {
        mode: 'sandbox',
        provider: 'sandbox',
        sessionId: `ps_sandbox_${crypto.randomBytes(10).toString('hex')}`,
        amountCents,
        currency,
      };
    },

    async verifyPaymentConfirmation(payload) {
      const token = sanitize(payload.paymentToken, 80);
      if (!/^pm_sandbox_[a-f0-9]{16,40}$/.test(token)) {
        const err = new Error('Invalid or missing single-use payment token.');
        err.statusCode = 400;
        throw err;
      }

      const last4 = sanitize(payload.cardLast4, 4);
      const brand = sanitize(payload.cardBrand, 20);
      if (!/^\d{4}$/.test(last4) || !ALLOWED_SANDBOX_BRANDS.has(brand)) {
        const err = new Error('Invalid masked payment metadata.');
        err.statusCode = 400;
        throw err;
      }

      if (payload.sandboxOutcome === 'declined') {
        const err = new Error('Your card was declined by the issuing bank (sandbox test decline). No charge was made.');
        err.statusCode = 402;
        err.code = 'card_declined';
        throw err;
      }

      return {
        provider: 'sandbox',
        mode: 'sandbox',
        paymentReferenceId: `pay_sandbox_${crypto.randomBytes(10).toString('hex')}`,
        paymentTokenUsed: token,
        brand,
        last4,
        threeDSecure: Boolean(payload.threeDSecureVerified),
      };
    },

    async verifyWebhook(req, rawBody) {
      if (!webhookSecret) return { configured: false, valid: false };
      const signature = req.headers[webhookHeader];
      return {
        configured: true,
        valid: verifyWebhookSignature(rawBody, signature, webhookSecret),
      };
    },
  };
}

function createPayPalAdapter(env) {
  const clientId = sanitize(env.PAYPAL_CLIENT_ID || env.PAYMENT_PUBLIC_KEY || '', 200);
  const clientSecret = sanitize(env.PAYPAL_CLIENT_SECRET || env.PAYMENT_SECRET_KEY || '', 200);
  const paypalEnv = sanitize(env.PAYPAL_ENV || 'sandbox', 16).toLowerCase() === 'live' ? 'live' : 'sandbox';
  const webhookId = sanitize(env.PAYPAL_WEBHOOK_ID || env.PAYMENT_WEBHOOK_SECRET || '', 120);

  if (!clientId || !clientSecret) {
    throw new Error(
      'PAYMENT_PROVIDER=paypal requires PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET environment variables.'
    );
  }

  const baseUrl = paypalEnv === 'live'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com';

  // In-memory OAuth2 access token cache
  let cachedToken = null;
  let cachedExpiresAt = 0;

  async function getAccessToken() {
    if (cachedToken && Date.now() < cachedExpiresAt) {
      return cachedToken;
    }

    const auth = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
    const res = await fetch(`${baseUrl}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      const err = new Error('Could not authenticate with PayPal API. Check PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET.');
      err.statusCode = 502;
      throw err;
    }

    cachedToken = data.access_token;
    cachedExpiresAt = Date.now() + Math.max(60, Number(data.expires_in || 300) - 60) * 1000;
    return cachedToken;
  }

  async function callPayPal(pathname, { method = 'GET', body = null, requestId = null } = {}) {
    const token = await getAccessToken();
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    if (requestId) {
      headers['PayPal-Request-Id'] = requestId;
    }
    const res = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  return {
    id: 'paypal',
    mode: 'paypal',
    webhookConfigured: Boolean(webhookId),
    cspOrigins: {
      script: ['https://*.paypal.com', 'https://*.paypalobjects.com'],
      frame: ['https://*.paypal.com', 'https://*.paypalobjects.com'],
      connect: ['https://*.paypal.com', 'https://*.paypalobjects.com'],
      img: ['https://*.paypal.com', 'https://*.paypalobjects.com'],
    },

    getPublicClientConfig() {
      return {
        mode: 'paypal',
        provider: 'paypal',
        publicKey: clientId,
        paypalEnv,
      };
    },

    async createPaymentSession({ amountCents, currency = 'USD', idempotencyKey, description }) {
      const value = (Number(amountCents) / 100).toFixed(2);
      const { ok, data } = await callPayPal('/v2/checkout/orders', {
        method: 'POST',
        requestId: idempotencyKey || crypto.randomUUID(),
        body: {
          intent: 'CAPTURE',
          purchase_units: [
            {
              description: sanitize(description || 'AeroVia flight booking', 120),
              amount: {
                currency_code: String(currency).toUpperCase(),
                value,
              },
            },
          ],
          application_context: {
            shipping_preference: 'NO_SHIPPING',
            user_action: 'PAY_NOW',
          },
        },
      });

      if (!ok || !data.id) {
        const err = new Error(data?.message || 'Could not create PayPal order.');
        err.statusCode = 502;
        throw err;
      }

      return {
        mode: 'paypal',
        provider: 'paypal',
        paypalEnv,
        orderId: data.id,
        sessionId: data.id,
        amountCents,
        currency,
      };
    },

    async verifyPaymentConfirmation(payload, expectedAmountCents) {
      const orderId = sanitize(payload.paypalOrderId, 40).toUpperCase();
      if (!/^[A-Z0-9]{8,32}$/.test(orderId)) {
        const err = new Error('Valid PayPal order ID is required.');
        err.statusCode = 400;
        throw err;
      }

      // Attempt server-side capture using idempotency key derived from order ID
      let captureRes = await callPayPal(`/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
        method: 'POST',
        requestId: `capture-${orderId}`,
      });

      // If order was already captured, fetch it so retries stay idempotent
      if (!captureRes.ok) {
        const issue = captureRes.data?.details?.[0]?.issue || '';
        if (issue === 'ORDER_ALREADY_CAPTURED') {
          captureRes = await callPayPal(`/v2/checkout/orders/${encodeURIComponent(orderId)}`, { method: 'GET' });
        } else {
          const err = new Error(captureRes.data?.message || 'PayPal payment capture failed or was declined.');
          err.statusCode = 402;
          throw err;
        }
      }

      const order = captureRes.data;
      if (order.status !== 'COMPLETED') {
        const err = new Error(`PayPal order is not completed (status: ${order.status || 'UNKNOWN'}).`);
        err.statusCode = 402;
        throw err;
      }

      const capture = order.purchase_units?.[0]?.payments?.captures?.[0];
      if (!capture || capture.status !== 'COMPLETED') {
        const err = new Error('PayPal payment capture did not complete.');
        err.statusCode = 402;
        throw err;
      }

      const capturedCents = Math.round(Number(capture.amount?.value || 0) * 100);
      if (capturedCents !== expectedAmountCents) {
        const err = new Error('Captured PayPal amount does not match server-calculated fare.');
        err.statusCode = 400;
        throw err;
      }

      const card = order.payment_source?.card;
      const brand = card?.brand
        ? card.brand.charAt(0).toUpperCase() + card.brand.slice(1).toLowerCase()
        : 'PayPal';
      const last4 = card?.last_digits || 'WALLET';

      return {
        provider: 'paypal',
        mode: paypalEnv,
        paymentReferenceId: capture.id || orderId,
        paypalOrderId: orderId,
        brand,
        last4,
        threeDSecure: Boolean(card?.authentication_result?.liability_shift === 'POSSIBLE'),
      };
    },

    async verifyWebhook(req, rawBody) {
      if (!webhookId) return { configured: false, valid: false };

      let webhookEvent;
      try {
        webhookEvent = JSON.parse(rawBody);
      } catch {
        return { configured: true, valid: false };
      }

      const { ok, data } = await callPayPal('/v1/notifications/verify-webhook-signature', {
        method: 'POST',
        body: {
          auth_algo: req.headers['paypal-auth-algo'] || '',
          cert_url: req.headers['paypal-cert-url'] || '',
          transmission_id: req.headers['paypal-transmission-id'] || '',
          transmission_sig: req.headers['paypal-transmission-sig'] || '',
          transmission_time: req.headers['paypal-transmission-time'] || '',
          webhook_id: webhookId,
          webhook_event: webhookEvent,
        },
      });

      return {
        configured: true,
        valid: ok && data.verification_status === 'SUCCESS',
      };
    },
  };
}

export function createPaymentGateway(env = process.env) {
  const requested = sanitize(env.PAYMENT_PROVIDER || 'sandbox', 32).toLowerCase();
  const webhookSecret = env.PAYMENT_WEBHOOK_SECRET || '';
  const webhookHeader = sanitize(env.PAYMENT_WEBHOOK_SIGNATURE_HEADER || 'x-payment-signature', 64).toLowerCase();

  if (requested === 'sandbox') {
    return createSandboxAdapter(webhookSecret, webhookHeader);
  }
  if (requested === 'paypal') {
    return createPayPalAdapter(env);
  }

  throw new Error(
    `Unsupported PAYMENT_PROVIDER "${requested}". Supported values: "sandbox", "paypal".`
  );
}
