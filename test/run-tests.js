'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { WebhookEngine, signPayload, verifySignature, validateEndpointUrl } = require('../src/engine');

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('  ok -', name); }
  catch (e) { fail++; console.log('  FAIL -', name, '\n   ', e.message); }
}
const tick = () => new Promise(r => setImmediate(r));
async function flush(n = 5) { for (let i = 0; i < n; i++) await tick(); }

/** Deterministic clock + scheduler: timers fire only when advanced. */
function harness(opts = {}) {
  let now = 1_700_000_000_000; const timers = [];
  const engine = new WebhookEngine({
    now: () => now, random: () => 1, // jitter pinned: delay == capped backoff
    schedule: (fn, ms) => { timers.push({ fn, at: now + ms }); },
    baseDelayMs: 100, maxDelayMs: 10000, ...opts,
  });
  return { engine, timers,
    advance: async (ms) => { now += ms;
      for (const t of timers.filter(t => t.at <= now).sort((a, b) => a.at - b.at)) {
        timers.splice(timers.indexOf(t), 1); t.fn(); await flush();
      } await flush(); },
    setNow: (v) => { now = v; }, getNow: () => now };
}

(async () => {
  console.log('webhook-relay-retry-engine tests');

  await test('signature verifies; tamper and stale timestamp rejected', () => {
    const body = '{"id":"evt_1"}', ts = 1700000000;
    const sig = signPayload('s3cret', ts, body);
    assert.strictEqual(verifySignature({ secret: 's3cret', timestamp: ts, body, signature: sig, now: ts * 1000 }).ok, true);
    assert.strictEqual(verifySignature({ secret: 's3cret', timestamp: ts, body: body + 'x', signature: sig, now: ts * 1000 }).reason, 'bad_signature');
    assert.strictEqual(verifySignature({ secret: 's3cret', timestamp: ts, body, signature: sig, now: (ts + 3600) * 1000 }).reason, 'stale_timestamp');
    assert.strictEqual(verifySignature({ secret: 'wrong', timestamp: ts, body, signature: sig, now: ts * 1000 }).ok, false);
  });

  await test('idempotency: duplicate submission does not double-deliver', async () => {
    let calls = 0;
    const { engine, advance } = harness({ transport: async () => { calls++; return { status: 200 }; } });
    engine.registerEndpoint({ url: 'https://example.com/hook', secret: 's' });
    const a = engine.submitEvent({ type: 'order.paid', payload: { id: 1 }, idempotencyKey: 'k1' });
    const b = engine.submitEvent({ type: 'order.paid', payload: { id: 1 }, idempotencyKey: 'k1' });
    await advance(0);
    assert.strictEqual(a.created, true); assert.strictEqual(b.created, false);
    assert.strictEqual(a.event.id, b.event.id); assert.strictEqual(calls, 1);
    assert.strictEqual(engine.listDeliveries().length, 1);
  });

  await test('retry with exponential backoff, then success', async () => {
    const statuses = [500, 500, 200]; let calls = 0;
    const { engine, advance, timers } = harness({
      transport: async () => ({ status: statuses[calls++] }), maxAttempts: 5 });
    engine.registerEndpoint({ url: 'https://example.com/hook', secret: 's' });
    engine.submitEvent({ type: 'x', payload: {} });
    await advance(0);
    let d = engine.listDeliveries()[0];
    assert.strictEqual(d.status, 'pending'); assert.strictEqual(d.attemptCount, 1);
    assert.strictEqual(timers[0].at - 1700000000000, 100);       // 100ms first backoff
    await advance(100);
    d = engine.listDeliveries()[0]; assert.strictEqual(d.attemptCount, 2);
    await advance(200);                                          // 200ms second backoff
    d = engine.listDeliveries()[0];
    assert.strictEqual(d.status, 'succeeded'); assert.strictEqual(calls, 3);
    assert.deepStrictEqual(d.attempts.map(a => a.status), [500, 500, 200]);
  });

  await test('retry exhaustion lands in dead-letter list', async () => {
    const { engine, advance } = harness({
      transport: async () => ({ status: 503 }), maxAttempts: 3, circuitThreshold: 99 });
    engine.registerEndpoint({ url: 'https://example.com/hook', secret: 's' });
    engine.submitEvent({ type: 'x', payload: {} });
    await advance(0); await advance(100); await advance(200);
    const d = engine.listDeliveries()[0];
    assert.strictEqual(d.status, 'dead'); assert.strictEqual(d.attemptCount, 3);
    assert.strictEqual(engine.deadLetters().length, 1);
    assert.strictEqual(engine.metrics().dead, 1);
  });

  await test('circuit breaker opens, blocks, half-open probe closes it', async () => {
    let healthy = false, calls = 0;
    const { engine, advance } = harness({
      transport: async () => { calls++; return { status: healthy ? 200 : 500 }; },
      maxAttempts: 1, circuitThreshold: 2, circuitCooldownMs: 5000 });
    const ep = engine.registerEndpoint({ url: 'https://example.com/hook', secret: 's' });
    engine.submitEvent({ type: 'x', payload: {} }); await advance(0);
    engine.submitEvent({ type: 'x', payload: {} }); await advance(0);
    assert.strictEqual(ep.circuit.state, 'open'); assert.strictEqual(calls, 2);
    engine.submitEvent({ type: 'x', payload: {} }); await advance(0);
    assert.strictEqual(calls, 2, 'open breaker must not call the endpoint');
    healthy = true;
    await advance(5000); // cooldown -> half-open probe (the queued delivery)
    assert.strictEqual(ep.circuit.state, 'closed');
    assert.strictEqual(calls, 3);
    assert.ok(engine.listDeliveries().some(d => d.status === 'succeeded'));
  });

  await test('manual replay of a dead delivery succeeds after receiver recovers', async () => {
    let healthy = false;
    const { engine, advance } = harness({
      transport: async () => ({ status: healthy ? 200 : 500 }),
      maxAttempts: 2, circuitThreshold: 99 });
    engine.registerEndpoint({ url: 'https://example.com/hook', secret: 's' });
    engine.submitEvent({ type: 'x', payload: {} });
    await advance(0); await advance(100);
    const dead = engine.deadLetters()[0]; assert.ok(dead);
    healthy = true;
    const replayed = await engine.replay(dead.id);
    assert.strictEqual(replayed.status, 'succeeded');
    assert.strictEqual(engine.deadLetters().length, 0);
    assert.ok(replayed.attempts.length >= 3, 'history is kept across replay');
  });

  await test('SSRF guard blocks loopback/private/metadata; allowLocalhost only frees loopback', () => {
    for (const u of ['http://127.0.0.1:9000/', 'http://localhost/', 'http://10.0.0.5/',
                     'http://172.16.1.1/', 'http://192.168.1.1/', 'http://169.254.169.254/latest/meta-data/',
                     'http://metadata.google.internal/', 'http://[::1]/', 'file:///etc/passwd']) {
      assert.throws(() => validateEndpointUrl(u), /ssrf|protocol/, u);
    }
    assert.ok(validateEndpointUrl('https://example.com/hook'));
    assert.ok(validateEndpointUrl('http://127.0.0.1:9000/', { allowLocalhost: true }));
    assert.throws(() => validateEndpointUrl('http://10.0.0.5/', { allowLocalhost: true }), /ssrf/);
    const { engine } = harness({ transport: async () => ({ status: 200 }) });
    assert.throws(() => engine.registerEndpoint({ url: 'http://192.168.0.9/admin' }), /ssrf/);
  });

  await test('persistence survives restart incl. idempotency', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-'));
    const file = path.join(dir, 'data.json');
    let calls = 0;
    const mk = () => new WebhookEngine({ storePath: file, schedule: (fn) => fn(),
      transport: async () => { calls++; return { status: 200 }; } });
    const e1 = mk();
    e1.registerEndpoint({ url: 'https://example.com/hook', secret: 's' });
    e1.submitEvent({ type: 'x', payload: { a: 1 }, idempotencyKey: 'persist-k' });
    await flush();
    const e2 = mk(); // simulated restart
    assert.strictEqual(e2.listEndpoints().length, 1);
    assert.strictEqual(e2.listDeliveries()[0].status, 'succeeded');
    const dup = e2.submitEvent({ type: 'x', payload: { a: 1 }, idempotencyKey: 'persist-k' });
    await flush();
    assert.strictEqual(dup.created, false); assert.strictEqual(calls, 1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('metrics: success rate, p95, attempts histogram', async () => {
    const { engine, advance } = harness({ transport: async () => ({ status: 200 }) });
    engine.registerEndpoint({ url: 'https://example.com/hook', secret: 's' });
    engine.submitEvent({ type: 'x', payload: {} });
    engine.submitEvent({ type: 'y', payload: {} });
    await advance(0);
    const m = engine.metrics();
    assert.strictEqual(m.succeeded, 2); assert.strictEqual(m.successRate, 1);
    assert.strictEqual(m.attemptsHistogram[1], 2); assert.ok(m.p95LatencyMs !== null);
  });

  console.log(`\n${pass} passed, ${fail} failed, ${pass + fail} total`);
  process.exit(fail ? 1 : 0);
})();
