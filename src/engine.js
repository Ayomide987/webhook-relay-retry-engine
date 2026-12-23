'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const id = (p) => `${p}_${crypto.randomBytes(9).toString('hex')}`;

function signPayload(secret, timestamp, body) {
  return 'v1=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}
/** Receiver-side verification: constant-time compare + replay window. */
function verifySignature({ secret, timestamp, body, signature, now = Date.now(), toleranceSec = 300 }) {
  const ts = Number(timestamp);
  if (!secret || !Number.isFinite(ts) || typeof body !== 'string' || !signature) return { ok: false, reason: 'missing_fields' };
  if (Math.abs(Math.floor(now / 1000) - ts) > toleranceSec) return { ok: false, reason: 'stale_timestamp' };
  const expected = signPayload(secret, ts, body);
  const a = Buffer.from(expected), b = Buffer.from(String(signature));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
  return { ok: true };
}

function isPrivateIp(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === '::1' || h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb') ||
      h.startsWith('fc') || h.startsWith('fd') || h === '::') return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
         (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224;
}
function isLoopback(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\./.test(h);
}
/**
 * SSRF guard. Webhook endpoints are attacker-influenced URLs the server will
 * POST to, so by default loopback/private/link-local/metadata targets are
 * refused. allowLocalhost exists ONLY for local development/tests (receiving
 * on 127.0.0.1); it never unblocks private LAN or metadata addresses.
 * Limitation: this checks the literal host, not DNS resolution — production
 * must resolve, validate every A/AAAA answer, and pin/re-validate on redirect
 * (DNS-rebinding defence). Redirects are not followed by the transport.
 */
function validateEndpointUrl(raw, { allowLocalhost = false } = {}) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('invalid_url'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('url_protocol_not_allowed');
  const host = u.hostname.toLowerCase();
  if (host === 'metadata.google.internal' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('ssrf_blocked_host');
  }
  if (isLoopback(host)) {
    if (!allowLocalhost) throw new Error('ssrf_blocked_loopback');
    return u.toString();
  }
  if (isPrivateIp(host)) throw new Error('ssrf_blocked_private_ip');
  return u.toString();
}

function defaultTransport(url, { headers, body, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method: 'POST', headers, timeout: timeoutMs }, (res) => {
      res.resume(); res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

class WebhookEngine {
  constructor(opts = {}) {
    this.storePath = opts.storePath || null;          // null = in-memory (tests)
    this.allowLocalhost = !!opts.allowLocalhost;
    this.now = opts.now || (() => Date.now());
    this.random = opts.random || Math.random;
    this.transport = opts.transport || defaultTransport;
    this.schedule = opts.schedule || ((fn, ms) => setTimeout(fn, ms));
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.baseDelayMs = opts.baseDelayMs ?? 1000;
    this.maxDelayMs = opts.maxDelayMs ?? 60000;
    this.circuitThreshold = opts.circuitThreshold ?? 3;
    this.circuitCooldownMs = opts.circuitCooldownMs ?? 30000;
    this.inFlight = new Set();
    this.state = { endpoints: [], events: [], deliveries: [], idempotency: {} };
    if (this.storePath && fs.existsSync(this.storePath)) {
      this.state = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
    }
  }
  save() {
    if (!this.storePath) return;
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    const tmp = this.storePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.storePath);
  }
  registerEndpoint({ url, secret, eventTypes = ['*'] }) {
    const clean = validateEndpointUrl(url, { allowLocalhost: this.allowLocalhost });
    const ep = {
      id: id('ep'), url: clean,
      secret: secret || crypto.randomBytes(24).toString('hex'),
      eventTypes: Array.isArray(eventTypes) && eventTypes.length ? eventTypes : ['*'],
      createdAt: this.now(),
      circuit: { state: 'closed', consecutiveFailures: 0, openedAt: null },
    };
    this.state.endpoints.push(ep); this.save();
    return ep;
  }
  listEndpoints() {
    return this.state.endpoints.map(e => ({ ...e, secret: 'whsec_••••' + e.secret.slice(-4) }));
  }
  deleteEndpoint(epId) {
    const n = this.state.endpoints.length;
    this.state.endpoints = this.state.endpoints.filter(e => e.id !== epId);
    this.save(); return this.state.endpoints.length < n;
  }
  submitEvent({ type, payload = {}, idempotencyKey }) {
    if (!type) throw new Error('event_type_required');
    if (idempotencyKey && this.state.idempotency[idempotencyKey]) {
      const existing = this.state.events.find(e => e.id === this.state.idempotency[idempotencyKey]);
      return { event: existing, created: false, deliveries: this.state.deliveries.filter(d => d.eventId === existing.id) };
    }
    const event = { id: id('evt'), type, payload, createdAt: this.now(), idempotencyKey: idempotencyKey || null };
    this.state.events.push(event);
    if (idempotencyKey) this.state.idempotency[idempotencyKey] = event.id;
    const targets = this.state.endpoints.filter(e => e.eventTypes.includes('*') || e.eventTypes.includes(type));
    const deliveries = targets.map(ep => {
      const d = { id: id('dlv'), eventId: event.id, endpointId: ep.id, status: 'pending',
                  attemptCount: 0, attempts: [], nextAttemptAt: this.now(),
                  createdAt: this.now(), updatedAt: this.now() };
      this.state.deliveries.push(d); return d;
    });
    this.save();
    for (const d of deliveries) this.schedule(() => this.attempt(d.id), 0);
    return { event, created: true, deliveries };
  }
  backoffMs(attempt) { // attempt = 1-based number just failed; equal-jitter
    const capped = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
    return Math.round(capped * (0.5 + 0.5 * this.random()));
  }
  async attempt(deliveryId, { force = false } = {}) {
    const d = this.state.deliveries.find(x => x.id === deliveryId);
    if (!d || ['succeeded', 'dead'].includes(d.status) || this.inFlight.has(deliveryId)) return d;
    const ep = this.state.endpoints.find(e => e.id === d.endpointId);
    const event = this.state.events.find(e => e.id === d.eventId);
    if (!ep || !event) { d.status = 'dead'; d.updatedAt = this.now(); this.save(); return d; }

    if (!force && ep.circuit.state === 'open') {
      const elapsed = this.now() - ep.circuit.openedAt;
      if (elapsed < this.circuitCooldownMs) {
        d.nextAttemptAt = ep.circuit.openedAt + this.circuitCooldownMs;
        this.schedule(() => this.attempt(deliveryId), this.circuitCooldownMs - elapsed);
        this.save(); return d;
      }
      ep.circuit.state = 'half-open'; // one probe allowed through
    }
    this.inFlight.add(deliveryId);
    d.status = 'delivering'; d.attemptCount += 1; d.updatedAt = this.now();
    const body = JSON.stringify({ id: event.id, type: event.type, createdAt: event.createdAt, data: event.payload });
    const ts = Math.floor(this.now() / 1000);
    const headers = {
      'content-type': 'application/json',
      'x-webhook-id': d.id, 'x-webhook-event': event.type,
      'x-webhook-timestamp': String(ts),
      'x-webhook-signature': signPayload(ep.secret, ts, body),
      'x-webhook-attempt': String(d.attemptCount),
    };
    const started = this.now();
    let status = null, error = null;
    try { status = (await this.transport(ep.url, { headers, body })).status; }
    catch (e) { error = e.message; }
    const latencyMs = Math.max(0, this.now() - started);
    const ok = status !== null && status >= 200 && status < 300;
    d.attempts.push({ n: d.attemptCount, at: started, status, error, latencyMs, ok });
    this.inFlight.delete(deliveryId);

    if (ok) {
      d.status = 'succeeded'; d.nextAttemptAt = null;
      ep.circuit = { state: 'closed', consecutiveFailures: 0, openedAt: null };
    } else {
      ep.circuit.consecutiveFailures += 1;
      if (ep.circuit.state === 'half-open' || ep.circuit.consecutiveFailures >= this.circuitThreshold) {
        ep.circuit.state = 'open'; ep.circuit.openedAt = this.now();
      }
      if (d.attemptCount >= this.maxAttempts) {
        d.status = 'dead'; d.nextAttemptAt = null; // -> dead-letter list
      } else {
        d.status = 'pending';
        const delay = this.backoffMs(d.attemptCount);
        d.nextAttemptAt = this.now() + delay;
        this.schedule(() => this.attempt(deliveryId), delay);
      }
    }
    d.updatedAt = this.now(); this.save();
    return d;
  }
  /** Operator replay: resets the attempt budget, keeps history, bypasses an open breaker. */
  async replay(deliveryId) {
    const d = this.state.deliveries.find(x => x.id === deliveryId);
    if (!d) throw new Error('delivery_not_found');
    if (d.status === 'succeeded') throw new Error('already_succeeded');
    d.status = 'pending'; d.attemptCount = 0; d.replayedAt = this.now(); this.save();
    return this.attempt(deliveryId, { force: true });
  }
  listDeliveries() { return [...this.state.deliveries].reverse(); }
  deadLetters() { return this.state.deliveries.filter(d => d.status === 'dead'); }
  metrics() {
    const ds = this.state.deliveries;
    const done = ds.filter(d => ['succeeded', 'dead'].includes(d.status));
    const lat = ds.flatMap(d => d.attempts.map(a => a.latencyMs)).sort((a, b) => a - b);
    const p95 = lat.length ? lat[Math.min(lat.length - 1, Math.floor(0.95 * lat.length))] : null;
    const histogram = {};
    for (const d of ds) histogram[d.attempts.length] = (histogram[d.attempts.length] || 0) + 1;
    return {
      endpoints: this.state.endpoints.length, events: this.state.events.length,
      deliveries: ds.length, succeeded: ds.filter(d => d.status === 'succeeded').length,
      pending: ds.filter(d => ['pending', 'delivering'].includes(d.status)).length,
      dead: this.deadLetters().length,
      successRate: done.length ? +(ds.filter(d => d.status === 'succeeded').length / done.length).toFixed(4) : null,
      p95LatencyMs: p95, attemptsHistogram: histogram,
    };
  }
}
module.exports = { WebhookEngine, signPayload, verifySignature, validateEndpointUrl };
