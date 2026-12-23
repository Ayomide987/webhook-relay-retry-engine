'use strict';
const http = require('http');
const path = require('path');
const { WebhookEngine } = require('./engine');
const dashboard = require('./dashboard');

function createServer(engine) {
  const receiverLog = [];
  const send = (res, code, body, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  const readBody = (req) => new Promise((resolve) => {
    let data = ''; req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
  });

  return http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && u.pathname === '/') return send(res, 200, dashboard, 'text/html');
      if (req.method === 'GET' && u.pathname === '/api/health') return send(res, 200, { ok: true, lab: true });
      if (req.method === 'POST' && u.pathname === '/receiver') { // built-in demo receiver
        let raw = ''; req.on('data', c => raw += c);
        return req.on('end', () => {
          receiverLog.unshift({ at: Date.now(), event: req.headers['x-webhook-event'],
            signature: req.headers['x-webhook-signature'], body: raw });
          send(res, 200, { received: true });
        });
      }
      if (req.method === 'GET' && u.pathname === '/api/receiver-log') return send(res, 200, receiverLog.slice(0, 20));
      if (req.method === 'POST' && u.pathname === '/api/endpoints') {
        const b = await readBody(req);
        const ep = engine.registerEndpoint(b);
        return send(res, 201, { ...ep, note: 'Store the secret now; list views mask it.' });
      }
      if (req.method === 'GET' && u.pathname === '/api/endpoints') return send(res, 200, engine.listEndpoints());
      const del = u.pathname.match(/^\/api\/endpoints\/(.+)$/);
      if (req.method === 'DELETE' && del) return send(res, 200, { deleted: engine.deleteEndpoint(del[1]) });
      if (req.method === 'POST' && u.pathname === '/api/events') {
        const b = await readBody(req);
        const r = engine.submitEvent({ type: b.type, payload: b.payload,
          idempotencyKey: b.idempotencyKey || req.headers['idempotency-key'] });
        return send(res, r.created ? 202 : 200,
          { event: r.event, created: r.created, deliveries: r.deliveries.map(d => d.id) });
      }
      if (req.method === 'GET' && u.pathname === '/api/deliveries') return send(res, 200, engine.listDeliveries());
      if (req.method === 'GET' && u.pathname === '/api/dlq') return send(res, 200, engine.deadLetters());
      if (req.method === 'GET' && u.pathname === '/api/metrics') return send(res, 200, engine.metrics());
      const rep = u.pathname.match(/^\/api\/deliveries\/(.+)\/replay$/);
      if (req.method === 'POST' && rep) return send(res, 200, await engine.replay(rep[1]));
      return send(res, 404, { error: 'not_found' });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 4180);
  const engine = new WebhookEngine({
    storePath: process.env.DATA_FILE || path.join(__dirname, '..', 'data', 'webhooks.json'),
    allowLocalhost: process.env.ALLOW_LOCALHOST === 'true',
  });
  // Lab server: binds loopback only, no auth. Do not expose publicly as-is.
  createServer(engine).listen(port, '127.0.0.1', () =>
    console.log(`Webhook relay lab: http://127.0.0.1:${port} (allowLocalhost=${engine.allowLocalhost})`));
}
module.exports = { createServer };
