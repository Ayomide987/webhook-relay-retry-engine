'use strict';
/** Smoke: real server + real local receiver, one signed delivery, then stop. */
const http = require('http');
const { WebhookEngine, verifySignature } = require('../src/engine');
const { createServer } = require('../src/server');

(async () => {
  const received = [];
  const receiver = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c);
    req.on('end', () => { received.push({ headers: req.headers, raw }); res.end('ok'); });
  });
  await new Promise(r => receiver.listen(0, '127.0.0.1', r));
  const engine = new WebhookEngine({ allowLocalhost: true, baseDelayMs: 50 });
  const app = createServer(engine);
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  const post = async (p, b) => (await fetch(base + p, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();

  const ep = await post('/api/endpoints',
    { url: `http://127.0.0.1:${receiver.address().port}/hook`, secret: 'smoke-secret', eventTypes: ['order.paid'] });
  const ev = await post('/api/events',
    { type: 'order.paid', payload: { orderId: 42, amount: 1000 }, idempotencyKey: 'smoke-1' });
  for (let i = 0; i < 50 && !received.length; i++) await new Promise(r => setTimeout(r, 100));
  const deliveries = await (await fetch(base + '/api/deliveries')).json();
  const metrics = await (await fetch(base + '/api/metrics')).json();
  const v = received.length && verifySignature({ secret: 'smoke-secret',
    timestamp: received[0].headers['x-webhook-timestamp'], body: received[0].raw,
    signature: received[0].headers['x-webhook-signature'] });
  console.log('endpoint:', ep.id, '| event:', ev.event.id, '| created:', ev.created);
  console.log('receiver got:', received.length, 'delivery; signature valid:', !!(v && v.ok));
  console.log('delivery status:', deliveries[0] && deliveries[0].status,
              '| attempts:', deliveries[0] && deliveries[0].attemptCount, '| metrics:', JSON.stringify(metrics));
  app.close(); receiver.close();
  process.exit(received.length === 1 && v.ok && deliveries[0].status === 'succeeded' ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
