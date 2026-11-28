'use strict';

const assert = require('assert');
const { VSPhoneApiClient, md5 } = require('../src/api-client');
const { VSPhoneRegistrar } = require('../src/registrar');

function jsonResponse(json, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(json),
  };
}

(async () => {
  // --- api client: header/body dung nhu web VSPhone ---
  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('/checkEmail')) return jsonResponse({ code: 200, data: true });
    if (url.includes('/login')) return jsonResponse({ code: 200, data: { token: 'tok', userId: 7 } });
    throw new Error(`unexpected url ${url}`);
  };

  const api = new VSPhoneApiClient({ apiBase: 'https://api.example/vsphone' }, () => {});
  assert.strictEqual(await api.checkEmail('a@inboxkitten.com'), true);
  assert.match(calls[0].url, /checkEmail\?mobilePhone=a%40inboxkitten\.com$/);
  assert.strictEqual(calls[0].opts.headers.clientType, 'web');
  assert.strictEqual(calls[0].opts.headers.requestsource, 'wechat-miniapp');

  const login = await api.login({
    email: 'a@inboxkitten.com',
    password: 'secret',
    verifyCode: '123456',
    channel: 'INVITE',
  });
  assert.strictEqual(login.data.token, 'tok');
  const loginBody = JSON.parse(calls[1].opts.body);
  assert.deepStrictEqual(loginBody, {
    mobilePhone: 'a@inboxkitten.com',
    loginType: 0,
    verifyCode: '123456',
    password: md5('secret'),
    channel: 'INVITE',
  });
  assert.strictEqual(calls[1].opts.headers.channel, 'INVITE');

  // --- HTTP 524/5xx tam thoi duoc thu lai, 4xx thi khong ---
  let attempts = 0;
  global.fetch = async () => {
    attempts++;
    if (attempts === 1) return { ok: false, status: 524, text: async () => '' };
    return jsonResponse({ code: 200, data: true });
  };
  const retried = await api.request('/api/user/checkEmail', {
    query: { mobilePhone: 'retry@inboxkitten.com' },
    retries: 2, retryBaseMs: 1,
  });
  assert.strictEqual(retried.data, true);
  assert.strictEqual(attempts, 2, '524 phai duoc thu lai 1 lan');

  attempts = 0;
  global.fetch = async () => {
    attempts++;
    return { ok: false, status: 400, text: async () => '{}' };
  };
  await assert.rejects(
    () => api.request('/api/user/login', { method: 'POST', body: {}, retries: 2, retryBaseMs: 1 }),
    /HTTP 400/,
  );
  assert.strictEqual(attempts, 1, '4xx khong duoc thu lai');
  global.fetch = originalFetch;

  // --- hybrid login: khong mo browser ---
  const reg = new VSPhoneRegistrar({ hybrid: true, loginUrl: 'https://cloud.vsphone.com/login' }, () => {});
  reg._api = {
    login: async ({ email, password, channel }) => {
      assert.strictEqual(email, 'b@inboxkitten.com');
      assert.strictEqual(password, 'pw');
      assert.strictEqual(channel, 'INVITE');
      return { code: 200, data: { token: 't-login', userId: 99 } };
    },
  };
  const logged = await reg.loginExisting({ email: 'b@inboxkitten.com', password: 'pw' }, { channel: 'INVITE' });
  assert.deepStrictEqual(logged, { token: 't-login', userId: '99', apiCode: 200 });
  assert.strictEqual(reg.browser, null, 'hybrid login khong duoc launch browser');

  // --- hybrid register: browser gui smsSend that, login van bang API thuan ---
  let smsCalls = 0;
  reg._api = {
    checkEmail: async () => true,
    // Khong duoc goi: goi lai tu Node bi VSPhone tra "Signature verification failed".
    smsSend: async () => { throw new Error('khong duoc goi api.smsSend'); },
    login: async (body) => {
      assert.strictEqual(body.verifyCode, '654321');
      assert.strictEqual(body.channel, 'INVITE');
      return { code: 200, data: { token: 't-reg', userId: 123 } };
    },
  };
  reg.requestSmsCode = async ({ email, channel }) => {
    smsCalls++;
    assert.strictEqual(email, 'c@inboxkitten.com');
    assert.strictEqual(channel, 'INVITE');
    return { code: 200, isRegister: true };
  };
  const mail = { waitForCode: async () => '654321' };
  const account = await reg.registerOne({
    email: 'c@inboxkitten.com',
    password: 'pw2',
    mailbox: mail,
    channel: 'INVITE',
  });
  assert.strictEqual(account.email, 'c@inboxkitten.com');
  assert.strictEqual(account.token, 't-reg');
  assert.strictEqual(account.userId, '123');
  assert.strictEqual(smsCalls, 1, 'phai gui ma qua browser 1 lan');

  console.log('hybrid-api: OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
