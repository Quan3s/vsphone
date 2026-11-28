'use strict';

/**
 * Client goi truc tiep API web cua VSPhone.
 *
 * Luong hybrid:
 *  - checkEmail / smsSend / login: HTTP thuan, khong can page.
 *  - Rieng captcha Aliyun van can browser de chay SDK + solver, nhung chi lay
 *    `captchaVerifyParam` roi dong page; khong giu browser xuyen suot moi account.
 *
 * Khong bo qua captcha/risk gate: neu VSPhone yeu captcha, code se goi solver
 * that va gui ket qua captchaVerifyParam len server nhu browser that.
 */

const { createHash } = require('crypto');

const DEFAULT_BASE = 'https://api.vsphone.com/vsphone';
// buildAppVersionCode("3.11.241431") => "311241431" (chi chu so).
const DEFAULT_APP_VERSION = '311241431';
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function md5(text) {
  return createHash('md5').update(String(text)).digest('hex');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isRateLimited(res) {
  if (!res) return false;
  return res.code === 1014 || res.code === 500 || /too frequent/i.test(String(res.msg || ''));
}

class VSPhoneApiClient {
  constructor({
    apiBase = DEFAULT_BASE,
    appVersion = DEFAULT_APP_VERSION,
    locale = 'en',
    userId = '0',
    userAgent = DEFAULT_USER_AGENT,
    origin = 'https://cloud.vsphone.com',
  } = {}, log = console.log) {
    this.base = String(apiBase || DEFAULT_BASE).replace(/\/$/, '');
    this.appVersion = String(appVersion || DEFAULT_APP_VERSION).replace(/\D/g, '') || DEFAULT_APP_VERSION;
    this.locale = locale || 'en';
    this.userId = String(userId ?? '0');
    this.userAgent = userAgent;
    this.origin = origin;
    this.log = log;
  }

  headers(extra = {}) {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': this.locale,
      Referer: `${this.origin}/`,
      'User-Agent': this.userAgent,
      userId: this.userId,
      clientType: 'web',
      appVersion: this.appVersion,
      requestsource: 'wechat-miniapp',
      SupplierType: '0',
      ...extra,
    };
  }

  /**
   * 524/502/503/504 la gateway timeout tam thoi tu VSPhone. Thu lai ngan de
   * producer/warmup khong tinh la that bai that. Mac dinh KHONG retry; chi bat
   * o nhung endpoint duoc goi bang API thuan (checkEmail, login). Rieng
   * smsSend phai do browser page gui (route.fetch) — goi lai tu Node se sai
   * signature (2019).
   */
  async request(path, {
    method = 'GET', query, body, headers = {}, timeoutMs = 30000,
    retries = 0, retryBaseMs = 1000,
  } = {}) {
    let url = `${this.base}${path}`;
    if (query && Object.keys(query).length) {
      url += `?${new URLSearchParams(query).toString()}`;
    }
    for (let attempt = 1; ; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(url, {
          method,
          headers: this.headers(headers),
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: ctrl.signal,
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* giu text de debug */ }
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status} ${path} :: ${String(text).slice(0, 300)}`);
          err.status = res.status;
          throw err;
        }
        if (!json || typeof json !== 'object') {
          throw new Error(`Response khong phai JSON ${path} :: ${String(text).slice(0, 300)}`);
        }
        return json;
      } catch (err) {
        const status = err.status;
        const transient = status === 429 || status === 524
          || (status >= 500 && status < 600)
          || err.name === 'AbortError'
          || /fetch failed|network|ECONNRESET|ETIMEDOUT|socket hang up/i.test(String(err.message || ''));
        if (!transient || attempt > retries) throw err;
        const wait = retryBaseMs * (2 ** (attempt - 1));
        this.log(`[api] ${path} tam thoi that bai (${attempt}/${retries + 1}), thu lai sau ${wait}ms: ${err.message}`);
        await sleep(wait);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  /** GET /api/user/checkEmail — data=true nghi la email chua ton tai. */
  async checkEmail(email, { retries = 5, baseDelayMs = 60000, transientRetries = 2 } = {}) {
    for (let attempt = 1; attempt <= retries; attempt++) {
      const res = await this.request('/api/user/checkEmail', {
        query: { mobilePhone: email },
        retries: transientRetries,
        retryBaseMs: 1500,
      });
      if (res.code === 200) return res.data === true;
      if (isRateLimited(res)) {
        const wait = baseDelayMs * attempt;
        this.log(`[api] checkEmail bi rate-limit, nghi ${Math.round(wait / 1000)}s (${attempt}/${retries})`);
        await sleep(wait);
        continue;
      }
      throw new Error(`checkEmail loi: ${JSON.stringify(res)}`);
    }
    throw new Error('checkEmail bi chan tan so lien tuc');
  }

  /** POST /api/sms/smsSend — can captchaVerifyParam tu Aliyun solver. */
  async smsSend({ email, captchaVerifyParam }) {
    return this.request('/api/sms/smsSend', {
      method: 'POST',
      body: {
        smsType: 2,
        mobilePhone: email,
        captchaVerifyParam,
      },
    });
  }

  /**
   * POST /api/user/login.
   * Dang ky va login bang mat khau deu di chung endpoint nay:
   *  - loginType=0: email + password (md5)
   *  - loginType=1: mat khau (site dung cho code login)
   *  - verifyCode: chi co khi dang ky/code login.
   */
  async login({ email, password, verifyCode, channel = '', loginType = 0, transientRetries = 2 }) {
    const body = {
      mobilePhone: email,
      loginType,
      verifyCode: verifyCode || undefined,
      password: md5(password),
      channel: channel || 'web',
    };
    return this.request('/api/user/login', {
      method: 'POST',
      headers: channel ? { channel } : {},
      body,
      retries: transientRetries,
      retryBaseMs: 1500,
    });
  }

  async getUserInfo(token) {
    return this.request('/api/user/getUserInfo', {
      headers: token ? { Token: token } : {},
    });
  }
}

module.exports = { VSPhoneApiClient, md5, isRateLimited, DEFAULT_BASE, DEFAULT_APP_VERSION };
