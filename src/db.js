'use strict';

/**
 * Pool tai khoan VSPhone tren PostgreSQL.
 *
 * - Producer luu tai khoan vao day sau khi tao xong (created_at = luc luu).
 * - API lay tai khoan CU NHEST co tuoi >= minAgeSeconds va con han >= minRemainingSeconds,
 *   roi XOA NO LUON. Account con han < minRemainingSeconds khong bi lay.
 * - Tai khoan qua han (> maxAgeSeconds) KHONG bi xoa ma duoc chuyen sang bang buff
 *   (public.vsphone_buff) — day la nguon rieng cho API /buff, khong phai /register.
 * - Khi pool chinh chua day, account buff con han (< ttlDays) duoc keo ve pool chinh.
 *
 * THoi GIAN: moi quy dinh tuoi/xoa deu dung NOW() CUA POSTGRES trong SQL,
 * KHONG dung Date.now() cua may local (tranh lech dong ho / timezone).
 * created_at mac dinh cung la NOW() cua DB.
 */

function loadPg() {
  try {
    return require('pg');
  } catch (_) {
    throw new Error('Thieu module "pg". Chay: npm install pg');
  }
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

class AccountDB {
  constructor({
    connectionString,
    table = 'vsphone_pool',
    buffTable = 'vsphone_buff',
    buffUseTable = 'vsphone_buff_use',
    buffTtlDays = 7,
    log = console.log,
  } = {}) {
    this.connectionString = connectionString || process.env.DATABASE_URL || '';
    this.table = table;
    this.buffTable = buffTable;
    this.buffUseTable = buffUseTable;
    this.buffTtlDays = Math.max(1, Number(buffTtlDays) || 7);
    // Quote ten bang de tranh loi voi ten co ky tu dac biet / SQL injection tu config.
    this.qTable = quoteIdent(table);
    this.qBuffTable = quoteIdent(buffTable);
    this.qBuffUseTable = quoteIdent(buffUseTable);
    this.log = log;
    this.pool = null;
  }

  get enabled() {
    return !!this.connectionString;
  }

  async connect() {
    if (!this.enabled) throw new Error('Chua cau hinh DATABASE_URL / database.connectionString');
    const { Pool } = loadPg();
    this.pool = new Pool({
      connectionString: this.connectionString,
      max: 5,
      // Neon/pgBouncer co the dong connection idle som; xoay vong nhanh hon de tranh
      // loi "Connection terminated due to connection timeout".
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 15000,
    });
    await this.pool.query(`SELECT 1`);
    await this.createTable();
    this.log(`[db] da ket noi PostgreSQL, bang "${this.table}" san sang`);
    return this;
  }

  async createTable() {
    const sql = `
      CREATE TABLE IF NOT EXISTS ${this.qTable} (
        id          BIGSERIAL PRIMARY KEY,
        email       TEXT NOT NULL UNIQUE,
        password    TEXT,
        token       TEXT,
        user_id     BIGINT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`;
    await this.pool.query(sql);

    // Bang da co tu cac version truoc co the thieu cot -> auto migration.
    const { rows } = await this.pool.query(
      'SELECT column_name FROM information_schema.columns WHERE table_name = $1',
      [this.table],
    );
    const cols = new Set(rows.map((r) => r.column_name));
    if (!cols.has('token')) {
      await this.pool.query(`ALTER TABLE ${this.qTable} ADD COLUMN token TEXT`);
      // Doc cac ten cot cu neu co de khong mat token.
      const legacy = ['vstoken', 'api_token'].filter((c) => cols.has(c));
      if (legacy.length) {
        await this.pool.query(
          `UPDATE ${this.qTable} SET token = COALESCE(${legacy.map((c) => `"${c}"`).join(', ')}) WHERE token IS NULL`,
        );
      }
      this.log(`[db] da them cot token vao bang "${this.table}"`);
    }
    if (!cols.has('updated_at')) {
      await this.pool.query(
        `ALTER TABLE ${this.qTable} ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
      );
      this.log(`[db] da them cot updated_at vao bang "${this.table}"`);
    }

    const idx = `"${String(this.table).replace(/"/g, '""')}_created_at_idx"`;
    await this.pool.query(`CREATE INDEX IF NOT EXISTS ${idx} ON ${this.qTable} (created_at)`);

    // Bang buff (rieng, KHONG phai bang api /register):
    // - nhan account qua han tu pool chinh (thay vi bi xoa), va account tao moi khi pool chinh day.
    // - khong co gio cho "ready", khong cap so luong, khong xoa account qua han (7 ngay).
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.qBuffTable} (
        id          BIGSERIAL PRIMARY KEY,
        email       TEXT NOT NULL UNIQUE,
        password    TEXT,
        token       TEXT,
        user_id     BIGINT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    // Danh dau account da duoc buff cho 1 invite code (khong buff lai cho cung code).
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ${this.qBuffUseTable} (
        id          BIGSERIAL PRIMARY KEY,
        account_id  BIGINT NOT NULL,
        invite_code TEXT NOT NULL,
        used_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (account_id, invite_code)
      )`);
    const buffIdx = `${this.qBuffTable}_created_at_idx`.replace(/"/g, '');
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS "${buffIdx}" ON ${this.qBuffTable} (created_at)`,
    );
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS "${this.buffUseTable}_invite_code_idx" ON ${this.qBuffUseTable} (invite_code)`,
    );
  }

  /**
   * Luu 1 tai khoan moi. target='main' -> pool /register; target='buff' -> bang buff rieng.
   * created_at = thoi diem tao xong.
   */
  async save(account, { target = 'main' } = {}) {
    if (!this.pool) return false;
    const isBuff = target === 'buff';
    const table = isBuff ? this.qBuffTable : this.qTable;
    const label = isBuff ? this.buffTable : this.table;
    const q = `
      INSERT INTO ${table} (email, password, token, user_id)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (email) DO UPDATE SET
        password   = EXCLUDED.password,
        token      = EXCLUDED.token,
        user_id    = EXCLUDED.user_id,
        created_at = NOW(),
        updated_at = NOW()
      RETURNING id`;
    const uid = account.userId === null || account.userId === undefined ? null : Number(account.userId);
    const { rows } = await this.pool.query(q, [
      account.email,
      account.password || null,
      account.token || null,
      uid !== null && Number.isFinite(uid) ? uid : null,
    ]);
    this.log(`[db] da them ${account.email} vao ${label} (id=${rows[0] ? rows[0].id : '?'})`);
    return true;
  }

  /**
   * Account qua han cua pool chinh KHONG bi xoa nua ma duoc chuyen sang bang buff.
   * created_at duoc giu nguyen de tinh han 7 ngay cua buff.
   */
  async moveExpiredToBuff(maxAgeSeconds = 777600) {
    if (!this.pool) return 0;
    const q = `
      WITH picked AS (
        SELECT id, email, password, token, user_id, created_at
        FROM ${this.qTable}
        WHERE created_at < NOW() - (($1::int) || ' seconds')::interval
        FOR UPDATE SKIP LOCKED
      ),
      inserted AS (
        INSERT INTO ${this.qBuffTable} (email, password, token, user_id, created_at, updated_at)
        SELECT email, password, token, user_id, created_at, NOW()
        FROM picked
        ON CONFLICT (email) DO NOTHING
        RETURNING email
      )
      DELETE FROM ${this.qTable} AS t
      USING picked AS p
      WHERE t.id = p.id`;
    const { rowCount } = await this.pool.query(q, [maxAgeSeconds]);
    const n = Number(rowCount) || 0;
    if (n > 0) this.log(`[db] da chuyen ${n} tai khoan qua lu (>${maxAgeSeconds}s) sang ${this.buffTable}`);
    return n;
  }

  /** Alias giu tuong thich: cleanup = chuyen sang buff, khong xoa. */
  async cleanupStale(maxAgeSeconds = 777600) {
    return this.moveExpiredToBuff(maxAgeSeconds);
  }

  /**
   * Khi pool chinh chua day, keo account buff con han (<= ttlDays) ve pool chinh.
   * created_at duoc reset ve NOW() de account co lai vong doi 30p cua /register.
   */
  async replenishFromBuff(maxAccounts = 50, ttlDays = this.buffTtlDays) {
    if (!this.pool) return 0;
    const total = Number(await this.count()) || 0;
    const space = Math.max(0, Number(maxAccounts) - total);
    if (space <= 0) return 0;
    const q = `
      WITH picked AS (
        SELECT id, email, password, token, user_id
        FROM ${this.qBuffTable}
        WHERE created_at >= NOW() - (($2::int) || ' days')::interval
        ORDER BY created_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT $1
      ),
      inserted AS (
        INSERT INTO ${this.qTable} (email, password, token, user_id, created_at, updated_at)
        SELECT email, password, token, user_id, NOW(), NOW()
        FROM picked
        ON CONFLICT (email) DO NOTHING
        RETURNING email
      )
      DELETE FROM ${this.qBuffTable} AS b
      USING picked AS p
      WHERE b.id = p.id`;
    const { rowCount } = await this.pool.query(q, [space, ttlDays]);
    const n = Number(rowCount) || 0;
    if (n > 0) this.log(`[db] da dieu chuyen ${n} account tu ${this.buffTable} sang ${this.table} (con ${space} cho)`);
    return n;
  }

  /**
   * Lay 1 account tu BANG BUFF (khong doc bang chinh), con han <= ttlDays,
   * va chua tung duoc buff cho invite code nay. Dong thoi dat truoc (reserve)
   * bang cach insert vao bang use de 2 request khong lay trung 1 account.
   */
  async takeForBuff({ ttlDays = this.buffTtlDays, inviteCode = '' } = {}) {
    if (!this.pool || !inviteCode) return null;
    const q = `
      WITH picked AS (
        SELECT b.id, b.email, b.password, b.token, b.user_id, b.created_at
        FROM ${this.qBuffTable} b
        WHERE b.created_at >= NOW() - (($1::int) || ' days')::interval
          AND NOT EXISTS (
            SELECT 1 FROM ${this.qBuffUseTable} u
            WHERE u.account_id = b.id AND u.invite_code = $2
          )
        ORDER BY b.created_at ASC
        LIMIT 1
      ),
      reserved AS (
        INSERT INTO ${this.qBuffUseTable} (account_id, invite_code)
        SELECT id, $2 FROM picked
        ON CONFLICT (account_id, invite_code) DO NOTHING
        RETURNING account_id
      )
      SELECT p.* FROM picked p JOIN reserved r ON r.account_id = p.id`;
    const { rows } = await this.pool.query(q, [ttlDays, inviteCode]);
    if (!rows.length) return null;
    const row = rows[0];
    return {
      id: row.id,
      email: row.email,
      password: row.password || '',
      token: row.token || null,
      userId: row.user_id === null || row.user_id === undefined ? null : String(row.user_id),
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    };
  }

  /** Huy reservation khi login buff that bai de account van cho invite khac/lan thu lai. */
  async releaseBuffUse(accountId, inviteCode) {
    if (!this.pool) return 0;
    const { rowCount } = await this.pool.query(
      `DELETE FROM ${this.qBuffUseTable} WHERE account_id = $1 AND invite_code = $2`,
      [accountId, inviteCode],
    );
    return Number(rowCount) || 0;
  }

  /** Danh dau account vua dang ky bang invite code (chac chan khong buff lai cung code). */
  async markBuffUsed(email, inviteCode) {
    if (!this.pool || !email || !inviteCode) return 0;
    const { rowCount } = await this.pool.query(
      `INSERT INTO ${this.qBuffUseTable} (account_id, invite_code)
       SELECT id, $2 FROM ${this.qBuffTable} WHERE email = $1
       ON CONFLICT (account_id, invite_code) DO NOTHING`,
      [email, inviteCode],
    );
    return Number(rowCount) || 0;
  }

  /**
   * Lay tai khoan CU NHEST (ORDER BY created_at ASC) thoa:
   *   - tuoi >= minAgeSeconds            (mac dinh 5 phut)
   *   - con han >= minRemainingSeconds   (mac dinh 5 phut -> tuoi <= maxAge - 300)
   * ROI XOA NGAY KHOI DB (ngan 2 API call lay cung 1 account).
   * Account con han < 5 phut KHONG bi lay, cu de den maxAge roi bi cleanup xoa.
   * Moc thoi gian hoan toan lay tu NOW() cua DB, khong dung local time.
   */
  async takeOne({ minAgeSeconds = 300, maxAgeSeconds = 777600, minRemainingSeconds = 300 } = {}) {
    if (!this.pool) return null;
    await this.cleanupStale(maxAgeSeconds);
    // Tuoi toi da duoc lay = maxAge - minRemaining (VD 777600 - 300)s.
    const takeMaxAge = Math.max(minAgeSeconds, maxAgeSeconds - minRemainingSeconds);
    const q = `
      WITH picked AS (
        SELECT id, email, password, token, user_id, created_at
        FROM ${this.qTable}
        WHERE created_at <= NOW() - (($1::int) || ' seconds')::interval
          AND created_at >= NOW() - (($2::int) || ' seconds')::interval
        ORDER BY created_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      DELETE FROM ${this.qTable} AS t
      USING picked AS p
      WHERE t.id = p.id
      RETURNING p.email AS email, p.password AS password, p.token AS token,
                p.user_id AS user_id, p.created_at AS created_at`;
    const { rows } = await this.pool.query(q, [minAgeSeconds, takeMaxAge]);
    if (!rows.length) return null;
    const row = rows[0];
    this.log(`[db] da lay va xoa ${row.email} khoi pool (createdAt=${row.created_at})`);
    return {
      email: row.email,
      password: row.password || '',
      token: row.token || null,
      userId: row.user_id === null ? null : String(row.user_id),
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    };
  }

  /**
   * Thong ke pool (NOW() cua DB):
   *   total   - tong account (gioi han boi maxAccounts o producer)
   *   ready   - du 5p tuoi, con han >= 5p => API se lay cu nhat trong nhom nay
   *   fresh   - chua du 5p tuoi => chua duoc lay
   *   expiring- con han < 5p => KHONG lay, doi den maxAge roi bi xoa
   *   stale   - qua maxAge (se bi cleanup xoa)
   */
  async stats({ minAgeSeconds = 300, maxAgeSeconds = 777600, minRemainingSeconds = 300 } = {}) {
    if (!this.pool) return { total: 0, ready: 0, fresh: 0, expiring: 0, stale: 0 };
    const takeMaxAge = Math.max(minAgeSeconds, maxAgeSeconds - minRemainingSeconds);
    const { rows } = await this.pool.query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (
           WHERE created_at <= NOW() - (($1::int) || ' seconds')::interval
             AND created_at >= NOW() - (($2::int) || ' seconds')::interval
         )::int AS ready,
         COUNT(*) FILTER (
           WHERE created_at > NOW() - (($1::int) || ' seconds')::interval
         )::int AS fresh,
         COUNT(*) FILTER (
           WHERE created_at < NOW() - (($2::int) || ' seconds')::interval
             AND created_at >= NOW() - (($3::int) || ' seconds')::interval
         )::int AS expiring,
         COUNT(*) FILTER (
           WHERE created_at < NOW() - (($3::int) || ' seconds')::interval
         )::int AS stale
       FROM ${this.qTable}`,
      [minAgeSeconds, takeMaxAge, maxAgeSeconds],
    );
    const r = rows[0] || {};
    return {
      total: r.total || 0,
      ready: r.ready || 0,
      fresh: r.fresh || 0,
      expiring: r.expiring || 0,
      stale: r.stale || 0,
    };
  }

  async count() {
    if (!this.pool) return 0;
    const { rows } = await this.pool.query(`SELECT COUNT(*)::int AS n FROM ${this.qTable}`);
    return rows[0] ? rows[0].n : 0;
  }

  async countBuff() {
    if (!this.pool) return 0;
    const { rows } = await this.pool.query(`SELECT COUNT(*)::int AS n FROM ${this.qBuffTable}`);
    return rows[0] ? rows[0].n : 0;
  }

  /** Thong ke bang buff (de /health). Account qua han van duoc giu lai. */
  async buffStats({ ttlDays = this.buffTtlDays } = {}) {
    if (!this.pool) return { total: 0, valid: 0, expired: 0, used: 0, ttlDays };
    const { rows } = await this.pool.query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (
           WHERE created_at >= NOW() - (($1::int) || ' days')::interval
         )::int AS valid,
         COUNT(*) FILTER (
           WHERE created_at < NOW() - (($1::int) || ' days')::interval
         )::int AS expired,
         (SELECT COUNT(DISTINCT account_id)::int FROM ${this.qBuffUseTable})::int AS used
       FROM ${this.qBuffTable}`,
      [ttlDays],
    );
    const r = rows[0] || {};
    return {
      total: r.total || 0,
      valid: r.valid || 0,
      expired: r.expired || 0,
      used: r.used || 0,
      ttlDays,
    };
  }

  async close() {
    try {
      if (this.pool) await this.pool.end();
    } catch (_) {
      /* ignore */
    }
  }
}

module.exports = { AccountDB };
