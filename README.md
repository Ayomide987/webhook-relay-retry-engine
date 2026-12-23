# Webhook Relay & Retry Engine

**Portfolio lab** by **Ayomide Titus Alonge** (Ibadan, Nigeria) — Lab #5 in a
public portfolio series. This is a lab project built to demonstrate backend
and API-security engineering; it is not presented as client work.

Signed webhook fan-out with idempotency, exponential backoff with jitter,
per-endpoint circuit breakers, a dead-letter queue, manual replay and a live
dashboard. **Node.js built-ins only — zero dependencies.**

## The problem

When a product emits events (`order.paid`, `user.created`), other systems need
to hear about them over HTTP. Receivers go down, time out, deploy, and return
500s. A naive `fetch()` loses events; a naive retry loop hammers a struggling
receiver and can double-deliver. Real webhook systems (Stripe, GitHub, Slack)
solve this with signing, idempotency, backoff, circuit breaking and a
dead-letter queue. This lab implements that core, end to end, small enough to
read in one sitting.

## Architecture

```
 producer                ┌──────────────────────────────────────────────┐
 ────────  POST /api/events (Idempotency-Key)                          │
                         │  WebhookEngine                                │
                         │   ├─ idempotency map ── duplicate? return    │
                         │   │                     original, no fan-out │
                         │   ├─ fan-out to endpoints subscribed to type │
                         │   ├─ sign: HMAC-SHA256("timestamp.body")     │
                         │   ├─ attempt ──2xx──▶ succeeded              │
                         │   │     └─fail─▶ backoff+jitter retry        │
                         │   │     └─exhausted─▶ dead-letter queue     │
                         │   ├─ circuit breaker per endpoint            │
                         │   │     closed → open → half-open probe      │
                         │   └─ JSON store (atomic write) / in-memory   │
                         └──────┬───────────────┬──────────────┬────────┘
                                ▼               ▼              ▼
                           receiver A      receiver B     receiver C
                         (verify signature + timestamp window)

 dashboard (same server, no CDN): endpoints · deliveries · DLQ · replay · metrics
```

## Delivery guarantees — stated precisely

- **At-least-once.** A delivery may arrive more than once (e.g. receiver
  processed it but the response was lost). Receivers must dedupe on
  `x-webhook-id`. **Exactly-once over HTTP is not claimed — it is not
  achievable in general.**
- **Idempotent submission.** Re-submitting an event with the same
  idempotency key returns the original event and does not fan out again.
- **No ordering guarantee.** Retries and per-endpoint breakers mean events can
  arrive out of order; payloads carry `createdAt` so receivers can reconcile.
- **Bounded effort.** Max attempts (default 5), then the delivery moves to
  the dead-letter list for operator replay instead of retrying forever.

## How a delivery works

1. Register an endpoint: URL, signing secret (generated if omitted, shown
   once, masked in list views), subscribed event types (`*` = all).
2. Submit an event. One delivery is created per matching endpoint.
3. Each attempt POSTs JSON with headers:
   `x-webhook-id`, `x-webhook-event`, `x-webhook-timestamp`,
   `x-webhook-attempt`, and
   `x-webhook-signature: v1=<HMAC-SHA256(secret, "timestamp.body")>`.
4. 2xx = success. Anything else (or timeout/network error) schedules a retry:
   `delay = min(maxDelay, base · 2^(attempt-1)) · (0.5 + 0.5·random)`
   (equal jitter, so many failing endpoints don't retry in lockstep).
5. After N consecutive failures an endpoint's **circuit breaker opens**:
   deliveries queue instead of hammering it. After a cooldown, one
   **half-open probe** is allowed; success closes the breaker, failure
   re-opens it.
6. Exhausted deliveries land in the **dead-letter queue**; an operator can
   **replay** them from the API/dashboard (attempt budget resets, history is
   kept, replay deliberately bypasses an open breaker).

Receivers verify with the exported helper — constant-time comparison plus a
5-minute replay window:

```js
const { verifySignature } = require('./src/engine');
const ok = verifySignature({ secret, timestamp: req.headers['x-webhook-timestamp'],
  body: rawBody, signature: req.headers['x-webhook-signature'] }).ok;
```

## Security decisions

- **SSRF guard.** Endpoint URLs are user-influenced addresses the server will
  POST to — a classic SSRF vector. Loopback, private (10/8, 172.16/12,
  192.168/16), link-local/metadata (169.254.169.254,
  `metadata.google.internal`), `.local`/`.internal` hosts and non-HTTP(S)
  schemes are refused by default. `ALLOW_LOCALHOST=true` frees **loopback
  only**, for local development/tests, and must never be enabled in
  production. Redirects are not followed.
- **Signing + replay window** so receivers can authenticate deliveries and
  reject captured-and-resent ones.
- **Secrets** are generated with `crypto.randomBytes`, returned once at
  registration, masked afterwards. No real secrets in this repo
  (`.env.example` holds placeholders only).
- **Lab server binds `127.0.0.1` and has no auth** — deliberate for a local
  lab; documented as not safe to expose publicly as-is.

## Run it

Requires Node ≥ 18. No `npm install` — there are no dependencies.

```bash
npm test                                  # 9 tests, deterministic, no network
npm run smoke                             # real server + local receiver, 1 signed delivery
ALLOW_LOCALHOST=true npm start            # dashboard at http://127.0.0.1:4180
```

In the dashboard, click **“Demo: register local receiver + send test event”**
to watch a signed delivery land in the built-in receiver log, or register any
public HTTPS endpoint. State persists to `data/webhooks.json` (gitignored)
and survives restarts; tests run in-memory with an injected clock/scheduler.

API: `POST /api/endpoints`, `GET /api/endpoints`, `DELETE /api/endpoints/:id`,
`POST /api/events` (body or `Idempotency-Key` header), `GET /api/deliveries`,
`GET /api/dlq`, `POST /api/deliveries/:id/replay`, `GET /api/metrics`,
`GET /api/health`.

Metrics include success rate, p95 attempt latency and an attempts histogram.

## Tests

`npm test` — **9 passed, 0 failed** at time of writing, covering: signature
verify/tamper/stale-timestamp, idempotency, backoff-then-success (exact
100 ms → 200 ms schedule under a fake clock), exhaustion to DLQ, circuit
breaker open → blocked → half-open → closed, manual replay, SSRF guard
(loopback/private/metadata, allow-localhost scope), persistence across
restart including idempotency, and metrics. The transport, clock, scheduler
and jitter source are injected, so tests are fast and deterministic with no
external network.

## Limitations (honest list)

- **Single node.** In-process timers; a restart resumes from the JSON store
  but in-flight attempts are retried, not resumed mid-request.
- **JSON file store** — fine for a lab, not concurrent-writer safe.
- **SSRF guard checks the literal host**, not DNS answers; production needs
  resolve-and-validate with rebinding defence.
- No auth/multi-tenancy, no per-endpoint rate limiting, no payload size
  limits beyond the API body cap, no signing-key rotation yet.

## Production next steps

Move deliveries onto a real queue (e.g. Postgres-backed jobs or SQS/Redis),
store state in Postgres with row-level claiming for multiple workers, add
DNS-validating SSRF defence, signing-key rotation with dual-secret overlap,
per-endpoint concurrency/rate limits, delivery SLOs/alerting on DLQ depth,
and an authenticated admin API.

## Interview talking points

- Why at-least-once + receiver dedupe beats pretending exactly-once exists.
- Why jitter matters when many endpoints fail together (thundering herd).
- Circuit breaker vs. backoff: backoff spaces *one* delivery's retries; the
  breaker protects a *sick endpoint* from all deliveries at once.
- Why the timestamp is inside the signed string (replay protection), and why
  signature comparison must be constant-time.
- Idempotency at submission vs. dedupe at delivery — two different layers.
- What breaks first at scale (timers, JSON store) and the migration path.

## Author

Ayomide Titus Alonge — founder-builder, Ibadan, Nigeria. Portfolio lab series;
see the main portfolio for shipped / in-build / lab / concept labelling.
