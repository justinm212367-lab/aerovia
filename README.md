# AeroVia — Safe Flight Booking Web App

A zero-dependency Node.js + HTML/CSS/JS flight booking web application built around a **provider-agnostic PCI-SAQ-A safe checkout architecture**.

## Security Architecture

- **Zero raw card data on your server:** `server/security.js` inspects every JSON API payload and rejects any forbidden card field (`cardNumber`, `cvv`, `pan`, etc.) or Luhn-valid 13–19 digit number with HTTP `400`.
- **Provider-agnostic payment gateway:** `server/payment-gateway.js` exposes a clean adapter interface (`getPublicClientConfig`, `createPaymentSession`, `verifyPaymentConfirmation`, `cspOrigins`). It runs in isolated **Sandbox Mode** by default and can be swapped to **Adyen**, **Braintree / PayPal**, **Square**, **Checkout.com**, or any other PCI-DSS Level 1 processor without changing booking logic.
- **Server-side pricing integrity:** Base fares, cabin multipliers, seat fees, baggage, and taxes are computed strictly on the server in `server/flights.js`. Client-submitted totals are ignored.
- **Idempotency & duplicate-charge protection:** Every checkout requires an `Idempotency-Key` header so retries or double-clicks return the original confirmation.
- **Signed webhooks:** `POST /api/webhooks/payment` verifies HMAC-SHA256 signatures with timing-safe comparison against the raw request body.
- **Hardened HTTP headers:** Strict `Content-Security-Policy` (`script-src 'self'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, CSRF origin checks, rate limiting, and `HSTS` in production.

## Quick Start

```bash
cp .env.example .env
npm run test:security
npm start
```

Open `http://localhost:4173`.

## Sandbox Test Cards

| Card Number | Outcome |
| --- | --- |
| `4242 4242 4242 4242` | Approved (masked to `Visa •••• 4242`) |
| `4000 0000 0000 3220` | Triggers 3D Secure (SCA) verification modal |
| `4000 0000 0000 0002` | Simulated bank decline (`402`) |

## Going Live with PayPal Safely

1. Deploy the full Node.js app over **HTTPS (TLS)** using **Railway**, **Fly.io**, or any container host with the included `Dockerfile` (a frontend-only sandbox preview is published on GitHub Pages from the `gh-pages` branch).
2. Create an app at [developer.paypal.com](https://developer.paypal.com) (**Sandbox** tab first), then set these environment variables on your host (never commit them to git):
   - `PAYMENT_PROVIDER=paypal`
   - `PAYPAL_ENV=sandbox` *(switch to `live` only after testing & business approval)*
   - `PAYPAL_CLIENT_ID=<your_client_id>`
   - `PAYPAL_CLIENT_SECRET=<your_client_secret>`
   - `PAYPAL_WEBHOOK_ID=<your_webhook_id>` *(optional, for `POST /api/webhooks/payment`)*
3. Replace the sample flight catalog in `server/flights.js` with a live airline/GDS API (such as Duffel or Amadeus) to issue real tickets.
4. Replace `data/bookings.json` and the in-memory idempotency/rate-limit stores with a persistent database (e.g. PostgreSQL + Redis).
