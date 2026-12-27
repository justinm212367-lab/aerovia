import crypto from 'node:crypto';

// Provider-agnostic payment gateway interface.
// Keeps booking logic completely decoupled from any specific PCI-DSS processor
// (Adyen, Braintree/PayPal, Square, Checkout.com, Authorize.Net, etc.).
//
// In default "sandbox" mode, single-use pm_sandbox_* tokens are generated
// purely inside the browser and verified here without any raw card data ever
// entering the server. To plug in a live PCI Level 1 provider, implement the
// adapter contract below and select it via PAYMENT_PROVIDER=<provider>.

const ALLOWED_SANDBOX_BRANDS = new Set(['Visa', 'Mastercard', 'American Express', 'Discover', 'Card']);

function sanitize(value, maxLen = 80) {
  return String(value || '')
    .trim()
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .slice(0, maxLen);
}

const sandboxAdapter = {
  id: 'sandbox',
  mode: 'sandbox',
  cspOrigins: { script: [], frame: [], connect: [] },

  getPublicClientConfig() {
    return {
      mode: 'sandbox',
      provider: 'sandbox',
      publicKey: null,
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
};

export function createPaymentGateway(env = process.env) {
  const requested = sanitize(env.PAYMENT_PROVIDER || 'sandbox', 32).toLowerCase();
  const webhookSecret = env.PAYMENT_WEBHOOK_SECRET || '';
  const webhookHeader = sanitize(env.PAYMENT_WEBHOOK_SIGNATURE_HEADER || 'x-payment-signature', 64).toLowerCase();

  // Register custom provider adapters here (e.g. adyen, braintree, square, checkout).
  // Each adapter must implement:
  //   - getPublicClientConfig() -> safe browser config (never secret keys!)
  //   - createPaymentSession({ amountCents, currency, idempotencyKey, description })
  //   - verifyPaymentConfirmation(payload, expectedAmountCents)
  //   - cspOrigins: { script: string[], frame: string[], connect: string[] }
  const ADAPTERS = {
    sandbox: sandboxAdapter,
  };

  const adapter = ADAPTERS[requested];
  if (!adapter) {
    throw new Error(
      `Unsupported PAYMENT_PROVIDER "${requested}". Implement its adapter in server/payment-gateway.js or set PAYMENT_PROVIDER=sandbox.`
    );
  }

  return {
    provider: adapter.id,
    mode: adapter.mode,
    webhookSecret,
    webhookHeader,
    cspOrigins: adapter.cspOrigins,
    getPublicClientConfig: () => adapter.getPublicClientConfig(),
    createPaymentSession: (args) => adapter.createPaymentSession(args),
    verifyPaymentConfirmation: (payload, expectedAmountCents) =>
      adapter.verifyPaymentConfirmation(payload, expectedAmountCents),
  };
}
