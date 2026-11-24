'use strict';

const assert = require('assert');
const { AccountDB } = require('../src/db');
const { AccountProducer } = require('../src/producer');
const { VSPhoneRegistrar } = require('../src/registrar');

(async () => {
  const quiet = () => {};
  const now = new Date().toISOString();

  // --- takeForBuff: chi doc bang buff, khong dung bang /register, han 7 ngay ---
  const calls = [];
  const db = new AccountDB(
    { connectionString: 'postgres://fake', table: 'vsphone_pool', buffTtlDays: 7 },
    quiet,
  );
  db.pool = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (/FROM "vsphone_buff" b/.test(sql)) {
        return {
          rows: [{
            id: 7,
            email: 'buff@inboxkitten.com',
            password: 'pw',
            token: 't',
            user_id: 1,
            created_at: now,
          }],
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const picked = await db.takeForBuff({ inviteCode: 'ABC' });
  assert.strictEqual(picked.email, 'buff@inboxkitten.com');
  const takeQuery = calls.filter((c) => /reserved AS/i.test(c.sql)).pop();
  assert.match(takeQuery.sql, /FROM "vsphone_buff" b/);
  assert.match(takeQuery.sql, /NOT EXISTS/);
  assert.match(takeQuery.sql, /u\.invite_code = \$2/);
  assert.match(takeQuery.sql, /ON CONFLICT \(account_id, invite_code\) DO NOTHING/);
  assert.doesNotMatch(takeQuery.sql, /"vsphone_pool"/);
  assert.deepStrictEqual(takeQuery.params, [7, 'ABC']);

  // Khong co invite -> khong query gi ca.
  assert.strictEqual(await db.takeForBuff({ inviteCode: '' }), null);
  assert.strictEqual(calls.length, 1);

  // --- chuyen account qua han tu pool chinh sang buff (khong xoa) ---
  await db.moveExpiredToBuff(1800);
  const moveQuery = calls.filter((c) => /INSERT INTO "vsphone_buff"/.test(c.sql)).pop();
  assert.match(moveQuery.sql, /FROM "vsphone_pool"/);
  assert.match(moveQuery.sql, /ON CONFLICT \(email\) DO NOTHING/);
  assert.deepStrictEqual(moveQuery.params, [1800]);

  // --- keo buff con han ve pool chinh, reset created_at = NOW() ---
  const replenishCalls = [];
  const db2 = new AccountDB(
    { connectionString: 'postgres://fake', table: 'vsphone_pool', buffTtlDays: 7 },
    quiet,
  );
  db2.pool = {
    query: async (sql, params) => {
      replenishCalls.push({ sql, params });
      if (/SELECT COUNT\(\*\)/.test(sql)) return { rows: [{ n: 40 }] };
      return { rows: [], rowCount: 10 };
    },
  };
  const moved = await db2.replenishFromBuff(50, 7);
  assert.strictEqual(moved, 10);
  const replenishQuery = replenishCalls.filter((c) => /INSERT INTO "vsphone_pool"/.test(c.sql)).pop();
  assert.match(replenishQuery.sql, /FROM "vsphone_buff"/);
  assert.match(replenishQuery.sql, /NOW\(\), NOW\(\)/);
  assert.match(replenishQuery.sql, /LIMIT \$1/);
  assert.deepStrictEqual(replenishQuery.params, [10, 7]);

  // --- producer: reconcile chay truoc khi quyet dinh tao vao bang nao ---
  const steps = [];
  const recon = new AccountProducer({
    registrar: { ensureAlive: async () => {}, registerOne: async () => ({}), recyclePage: async () => {} },
    db: {
      moveExpiredToBuff: async (n) => { steps.push(`expired:${n}`); return 2; },
      replenishFromBuff: async (n, days) => { steps.push(`replenish:${n}:${days}`); return 3; },
      count: async () => 50,
      save: async (_a, opts) => { steps.push(`save:${opts.target}`); return true; },
    },
    maxAccounts: 50,
    maxAgeSeconds: 1800,
    buffTtlDays: 7,
    delayMs: 1,
    log: quiet,
  });
  recon.stop();
  await recon.reconcileTables();
  await recon.step(0, 'buff');
  assert.deepStrictEqual(steps, ['expired:1800', 'replenish:50:7', 'save:buff']);
  assert.strictEqual(recon.movedToBuff, 2);
  assert.strictEqual(recon.movedFromBuff, 3);

  // --- loginExisting: inject channel vao request login, KHONG doi sang che do dang ky ---
  const reg = Object.create(VSPhoneRegistrar.prototype);
  // Test nay kiem tra duong full-browser (co inject channel tren request).
  reg.cfg = { loginUrl: 'https://cloud.vsphone.com/login', hybrid: false };
  reg.log = quiet;
  let visited = null;
  let routePattern = null;
  let routeHandler = null;
  reg.page = {
    goto: async (url) => { visited = url; },
    reload: async () => {},
    evaluate: async () => 'token',
    waitForSelector: async () => {},
    fill: async () => {},
    click: async () => {},
    unroute: async () => {},
    route: async (pattern, handler) => { routePattern = pattern; routeHandler = handler; },
  };
  reg.waitForApi = async () => ({ code: 200 });
  reg.typeInto = async () => {};
  reg.ensureTosChecked = async () => {};
  reg.readPageError = async () => '';
  await reg.loginExisting({ email: 'a@b.com', password: 'pw' }, { channel: 'INVITE-1' });
  assert.strictEqual(visited, 'https://cloud.vsphone.com/login');
  assert.strictEqual(routePattern, '**/api/user/login');
  let continued = null;
  await routeHandler({
    request: () => ({
      headers: () => ({ 'content-type': 'application/json' }),
      postData: () => JSON.stringify({ loginType: 1, password: 'x', channel: 'web' }),
    }),
    continue: async (opts) => { continued = opts; },
  });
  assert.strictEqual(continued.headers.channel, 'INVITE-1');
  assert.strictEqual(JSON.parse(continued.postData).channel, 'INVITE-1');

  // --- registerOne dung ?channel= de chuyen sang che do DANG KY (cong invite) ---
  let registerVisited = null;
  reg.page.goto = async (url) => { registerVisited = url; };
  await reg.checkEmail('new@b.com', { url: 'https://cloud.vsphone.com/login?channel=INV-2' });
  assert.strictEqual(registerVisited, 'https://cloud.vsphone.com/login?channel=INV-2');

  // --- /buff co gan invite muont hon luc submit (producer dang tao account) ---
  let dynamicHandler = null;
  await reg.injectLoginChannel(reg.page, () => reg.pendingBuffInvite || '');
  // route() da duoc goi trong injectLoginChannel; lay handler moi nhat.
  dynamicHandler = routeHandler;
  reg.pendingBuffInvite = 'INV-LATE';
  let dynamicContinued = null;
  await dynamicHandler({
    request: () => ({
      headers: () => ({}),
      postData: () => JSON.stringify({ loginType: 0, channel: 'web' }),
    }),
    continue: async (opts) => { dynamicContinued = opts; },
  });
  assert.strictEqual(dynamicContinued.headers.channel, 'INV-LATE');
  assert.strictEqual(JSON.parse(dynamicContinued.postData).channel, 'INV-LATE');
  reg.pendingBuffInvite = '';

  // --- producer: account bi /buff chim lua -> luu vao buff + tra cho request ---
  const claimSteps = [];
  let claimed = null;
  const claiming = new AccountProducer({
    registrar: {
      ensureAlive: async () => {},
      recyclePage: async () => {},
      registerOne: async () => ({ email: 'claim@x.com', password: 'pw', _buffInvite: 'INV-CLAIM' }),
    },
    db: {
      save: async (_a, opts) => { claimSteps.push(`save:${opts.target}`); return true; },
      markBuffUsed: async (email, invite) => { claimSteps.push(`used:${email}:${invite}`); return 1; },
    },
    maxAccounts: 50,
    delayMs: 1,
    log: quiet,
  });
  claiming.onBuffClaim = async (account, invite) => { claimed = `${account.email}:${invite}`; };
  await claiming.step(0, 'main');
  assert.deepStrictEqual(claimSteps, ['save:buff', 'used:claim@x.com:INV-CLAIM']);
  assert.strictEqual(claimed, 'claim@x.com:INV-CLAIM');
  assert.strictEqual(claiming.createdForBuff, 1);
  assert.strictEqual(claiming.created, 0);

  console.log('buff-policy: OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
