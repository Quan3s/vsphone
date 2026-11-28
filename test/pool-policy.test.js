'use strict';

const assert = require('assert');
const { AccountDB } = require('../src/db');
const { AccountProducer } = require('../src/producer');

(async () => {
  // --- db: lay cu nhat, tuoi >= 5p, con han >= 5p (tuoi <= 25p) ---
  const calls = [];
  const db = new AccountDB({ connectionString: 'postgres://fake', table: 'vsphone_pool' }, () => {});
  db.pool = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (/^DELETE FROM/i.test(sql.trim())) return { rowCount: 0 };
      return {
        rows: [{
          email: 'old@inboxkitten.com',
          password: 'pw',
          token: 't',
          user_id: '1',
          created_at: new Date().toISOString(),
        }],
      };
    },
  };

  const acc = await db.takeOne({ minAgeSeconds: 300, maxAgeSeconds: 1800, minRemainingSeconds: 300 });
  assert.strictEqual(acc.email, 'old@inboxkitten.com');
  const takeQuery = calls.filter((c) => /WITH picked AS/i.test(c.sql)).pop();
  assert.ok(takeQuery, 'phai co query lay account');
  assert.match(takeQuery.sql, /ORDER BY created_at ASC/);
  assert.deepStrictEqual(takeQuery.params, [300, 1500]);

  // --- stats: them nhom expiring (con han < 5p, chua qua 30p) ---
  const statsDb = new AccountDB({ connectionString: 'postgres://fake' }, () => {});
  statsDb.pool = {
    query: async (sql, params) => {
      assert.deepStrictEqual(params, [300, 1500, 1800]);
      return { rows: [{ total: 10, ready: 5, fresh: 2, expiring: 2, stale: 1 }] };
    },
  };
  const stats = await statsDb.stats({ minAgeSeconds: 300, maxAgeSeconds: 1800, minRemainingSeconds: 300 });
  assert.deepStrictEqual(stats, { total: 10, ready: 5, fresh: 2, expiring: 2, stale: 1 });

  // --- producer: pool day (50) thi tao account moi vao bang buff ---
  let producer;
  let countCalls = 0;
  let saveTarget = null;
  producer = new AccountProducer({
    registrar: {
      ensureAlive: async () => {},
      registerOne: async () => ({ email: 'buff@inboxkitten.com', password: 'pw' }),
      recyclePage: async () => {},
    },
    db: {
      count: async () => {
        countCalls++;
        return 50;
      },
      // Dung sau khi da luu de test van kiem tra duoc target cua lan cuoi.
      save: async (_account, opts) => { saveTarget = opts.target; producer.stop(); return true; },
    },
    maxAccounts: 50,
    delayMs: 1,
    log: () => {},
  });
  await producer.runForever();
  assert.strictEqual(producer.created, 1);
  assert.strictEqual(producer.createdForBuff, 1);
  assert.strictEqual(saveTarget, 'buff');
  assert.ok(producer.skipped >= 1);
  assert.ok(producer.lastSkipAt);

  console.log('pool-policy: OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
