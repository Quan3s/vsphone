'use strict';

/**
 * Test dashboard / logs / restart ma khong can PostgreSQL that:
 * stub db/registrar/producer/mailbox + http.createServer truoc khi load server.js.
 */
const assert = require('assert');
const http = require('http');

// Kiem tra thu tu restart: dong browser truoc khi doi producer dung hẳn.
const restartOrder = [];

// --- logbus: ring buffer + dinh dang ---
const logbus = require('../src/logbus');
logbus.clear();
logbus.install();
console.log('first line', { a: 1 });
console.error('boom line', new Error('boom'));
const early = logbus.tail();
assert.ok(early.some((l) => l.text.includes('first line')));
assert.ok(early.some((l) => l.level === 'error' && l.text.includes('boom')));
// Log wrapper van goi console.warn that; tam tat stdout de test khong tra ve dung dan.
const origOut = process.stdout.write.bind(process.stdout);
const origErr = process.stderr.write.bind(process.stderr);
process.stdout.write = () => true;
process.stderr.write = () => true;
for (let i = 0; i < logbus.MAX_LINES + 50; i++) console.warn(`line-${i}`);
process.stdout.write = origOut;
process.stderr.write = origErr;
const tailed = logbus.tail(10);
assert.strictEqual(tailed.length, 10);
assert.strictEqual(tailed[9].text, `line-${logbus.MAX_LINES + 49}`);
assert.strictEqual(logbus.tail(99999).length, logbus.MAX_LINES);
// Ring buffer: dong cu bi day ra, 850 dong cuoi van con 800 dong moi nhat.
assert.ok(!logbus.tail(logbus.MAX_LINES).some((l) => l.text.includes('first line')));
logbus.clear();
assert.strictEqual(logbus.tail().length, 0);

// --- renderDashboard: co cac element can thiet ---
const { renderDashboard } = require('../src/dashboard');
const html = renderDashboard();
for (const needle of ['/restart', '/logs', 'x-api-key', 'Restart từ đầu', 'id="logs"', 'id="healthBadge"']) {
  assert.ok(html.includes(needle), `dashboard thieu ${needle}`);
}

// --- stub de load server.js ---
function stub(request, exports) {
  const resolved = require.resolve(request);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

class FakeDB {
  async connect() {}
  async close() {}
  async stats() { return { total: 0, ready: 0, fresh: 0, expiring: 0, stale: 0 }; }
  async buffStats() { return { total: 0, valid: 0, expired: 0, used: 0 }; }
  async cleanupStale() {}
  async takeOne() { return null; }
  async takeForBuff() { return null; }
  async save() {}
  async markBuffUsed() {}
  async releaseBuffUse() {}
}

class FakeRegistrar {
  constructor() {
    this.hybridEnabled = true;
    this.relaunchCount = 0;
    this.recycleCount = 0;
    this.lastRelaunchAt = null;
    this.pendingBuffInvite = '';
    this.resetCalls = 0;
  }
  isHealthy() { return true; }
  async reset() { this.resetCalls++; this.pendingBuffInvite = ''; restartOrder.push('reset'); }
  async close() {}
  async loginExisting() { return { apiCode: 200, token: 't' }; }
  async logout() {}
  async registerOne() { return { email: 'a@b.c', password: 'pw' }; }
  async newLightSession() { return this; }
  async newSession() { return this; }
  async closeContext() {}
}

class FakeProducer {
  constructor(cfg) {
    Object.assign(this, cfg);
    this.running = false;
    this.created = 0;
    this.failed = 0;
    this.consecutiveFailures = 0;
    this.skipped = 0;
    this.browserRestarts = 0;
    this.registering = false;
    this._resolve = null;
    this._stopped = Promise.resolve(true);
  }
  runForever() {
    this.running = true;
    this._stopped = new Promise((resolve) => { this._resolve = resolve; });
    return this._stopped;
  }
  stop() {
    this.running = false;
    // Mo phong step dang chay: phai mot luc nua moi thuc su dung.
    if (this._resolve) {
      const resolve = this._resolve;
      this._resolve = null;
      setTimeout(() => resolve(true), 10);
    }
  }
  waitUntilStopped() {
    restartOrder.push('wait');
    return this._stopped;
  }
  async recyclePage() {}
  async relaunch() { return false; }
}

stub('../src/db', { AccountDB: FakeDB });
stub('../src/registrar', { VSPhoneRegistrar: FakeRegistrar, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
stub('../src/producer', { AccountProducer: FakeProducer });
stub('../src/mailbox', { createMailbox: () => ({ create: async () => {}, address: 'a@b.c', waitForCode: async () => '123456' }) });

let handler = null;
const originalCreateServer = http.createServer;
http.createServer = (fn) => {
  handler = fn;
  return { listen(_port, cb) { if (cb) cb(); }, close() {} };
};

process.env.API_KEY = 'test-key';
process.env.API_KEYS = '';
process.env.PORT = '0';
require('../src/server');

function call(url, { method = 'GET', body = null, key = 'test-key' } = {}) {
  return new Promise((resolve, reject) => {
    const req = {
      url,
      method,
      headers: key ? { 'x-api-key': key } : {},
      async *[Symbol.asyncIterator]() {
        if (body != null) yield Buffer.from(JSON.stringify(body));
      },
    };
    const res = {
      statusCode: 200,
      headers: {},
      writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; },
      end(payload) { resolve({ status: this.statusCode, body: String(payload) }); },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}
const json = (r) => JSON.parse(r.body);

(async () => {
  const deadline = Date.now() + 5000;
  while (!handler && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(handler, 'server khong khoi dong');
  // Cho main() ket thuc db.connect()/registrar tao xong.
  await new Promise((r) => setTimeout(r, 50));

  const dash = await call('/');
  assert.strictEqual(dash.status, 200);
  assert.ok(dash.body.includes('VSPhone Pool Dashboard'));
  assert.ok(dash.body.includes('Restart từ đầu'));

  const dash2 = await call('/dashboard');
  assert.strictEqual(dash2.status, 200);

  const health0 = json(await call('/health'));
  assert.strictEqual(health0.ok, true);
  assert.ok(health0.restart, '/health phai co restart state');
  assert.strictEqual(health0.restart.count, 0);
  assert.strictEqual(health0.restart.restarting, false);
  assert.strictEqual(health0.browser.mode, 'hybrid-on-captcha');
  assert.ok(health0.producer && health0.producer.running === true);

  const noKey = await call('/logs', { key: '' });
  assert.strictEqual(noKey.status, 401);
  const logs = json(await call('/logs?lines=5'));
  assert.strictEqual(logs.ok, true);
  assert.ok(Array.isArray(logs.lines));

  const restartNoKey = await call('/restart', { method: 'POST', body: {} , key: '' });
  assert.strictEqual(restartNoKey.status, 401);
  const badMethod = await call('/restart', { method: 'GET' });
  assert.strictEqual(badMethod.status, 405);

  const restarted = json(await call('/restart', {
    method: 'POST',
    body: { reason: 'dashboard' },
  }));
  assert.strictEqual(restarted.ok, true, restarted.error || 'restart that bai');
  assert.strictEqual(restarted.count, 1);
  assert.ok(restarted.elapsedMs >= 10, 'restart phai doi step cu ket thuc, khong duoc tra ve ngay');
  assert.ok(
    restartOrder.indexOf('reset') >= 0 && restartOrder.indexOf('reset') < restartOrder.indexOf('wait'),
    'phai dong browser truoc khi doi producer dung',
  );

  const health1 = json(await call('/health'));
  assert.strictEqual(health1.restart.count, 1);
  assert.strictEqual(health1.restart.restarting, false);
  assert.strictEqual(health1.restart.lastReason, 'dashboard');
  assert.ok(health1.restart.lastAt);
  assert.ok(health1.producer.running === true, 'producer phai chay lai sau restart');

  // Restart lan 2 van tang count (chung to khong bi khoa boi lan truoc).
  const restarted2 = json(await call('/restart', { method: 'POST', body: {} }));
  assert.strictEqual(restarted2.ok, true, restarted2.error || 'restart lan 2 that bai');
  assert.strictEqual(restarted2.count, 2);

  http.createServer = originalCreateServer;
  console.log('dashboard: OK');
  process.exit(0);
})().catch((err) => {
  http.createServer = originalCreateServer;
  console.error(err);
  process.exit(1);
});
