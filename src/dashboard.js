'use strict';

/** Dashboard don gian, khong phu thuoc CDN: status + log + nut restart. */
function renderDashboard() {
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>VSPhone Pool Dashboard</title>
<style>
  :root { color-scheme: dark; --bg:#0b1020; --card:#151d33; --line:#26324d; --text:#e8edf7; --muted:#93a1bd; --ok:#3ddc97; --warn:#ffb84d; --err:#ff6b6b; --accent:#6c8cff; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
  header { padding:18px 22px; border-bottom:1px solid var(--line); display:flex; gap:16px; align-items:center; flex-wrap:wrap; }
  h1 { font-size:18px; margin:0; font-weight:650; letter-spacing:.2px; }
  .badge { border:1px solid var(--line); border-radius:999px; padding:3px 10px; color:var(--muted); font-size:12px; }
  .badge.ok { color:var(--ok); border-color:#245d46; }
  .badge.err { color:var(--err); border-color:#633; }
  .spacer { flex:1; }
  label { color:var(--muted); font-size:12px; }
  input[type=password] { background:#0e1528; border:1px solid var(--line); color:var(--text); border-radius:8px; padding:8px 10px; width:210px; }
  button { background:var(--accent); color:white; border:0; border-radius:8px; padding:9px 14px; font-weight:600; cursor:pointer; }
  button.secondary { background:#222d47; }
  button.danger { background:#b73a4b; }
  button:disabled { opacity:.5; cursor:not-allowed; }
  main { padding:20px 22px; max-width:1400px; margin:0 auto; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:14px; margin-bottom:18px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px 16px; }
  .card h2 { margin:0 0 10px; font-size:13px; color:var(--muted); font-weight:600; text-transform:uppercase; letter-spacing:.6px; }
  .kv { display:flex; justify-content:space-between; gap:12px; padding:3px 0; }
  .kv span:first-child { color:var(--muted); }
  .kv b { font-variant-numeric:tabular-nums; font-weight:600; }
  .controls { display:flex; gap:10px; align-items:center; flex-wrap:wrap; margin-bottom:14px; }
  .notice { border-radius:10px; padding:10px 14px; margin-bottom:14px; border:1px solid var(--line); background:#111a2e; color:var(--muted); }
  .notice.busy { border-color:#5b4b22; color:var(--warn); }
  .notice.error { border-color:#633; color:var(--err); }
  .logs-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; }
  pre { background:#080d1a; border:1px solid var(--line); border-radius:10px; padding:12px; max-height:420px; overflow:auto; white-space:pre-wrap; word-break:break-word; font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace; }
  .errline { color:var(--err); }
  .warnline { color:var(--warn); }
  .modal { position:fixed; inset:0; background:rgba(0,0,0,.65); display:none; align-items:center; justify-content:center; padding:20px; z-index:10; }
  .modal.open { display:flex; }
  .modal-box { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:22px; max-width:460px; width:100%; }
  .modal-box h3 { margin:0 0 8px; font-size:17px; }
  .modal-actions { display:flex; justify-content:flex-end; gap:10px; margin-top:18px; }
  .toast { position:fixed; right:20px; bottom:20px; background:#1b2740; border:1px solid var(--line); border-radius:10px; padding:10px 14px; display:none; z-index:20; }
</style>
</head>
<body>
<header>
  <h1>VSPhone Pool Dashboard</h1>
  <span id="modeBadge" class="badge">dang tai...</span>
  <span id="healthBadge" class="badge">--</span>
  <div class="spacer"></div>
  <label for="apiKey">API key</label>
  <input id="apiKey" type="password" autocomplete="off" placeholder="x-api-key">
  <button id="refreshBtn" class="secondary">Refresh</button>
  <button id="restartBtn" class="danger">Restart từ đầu</button>
</header>
<main>
  <div id="notice" class="notice">Sẵn sàng. Nhấn <b>Restart từ đầu</b> khi producer/browser lỗi.</div>
  <div class="grid">
    <div class="card"><h2>Producer</h2><div id="producerBox"></div></div>
    <div class="card"><h2>Pool /register</h2><div id="poolBox"></div></div>
    <div class="card"><h2>Browser</h2><div id="browserBox"></div></div>
    <div class="card"><h2>Buff /invite</h2><div id="buffBox"></div></div>
  </div>
  <div class="card">
    <div class="logs-head">
      <h2 style="margin:0">Log gần đây</h2>
      <div><label for="logLines">Số dòng </label><input id="logLines" type="number" min="20" max="800" value="150" style="width:70px;background:#0e1528;border:1px solid var(--line);color:var(--text);border-radius:6px;padding:5px"></div>
    </div>
    <pre id="logs">(chưa có log — cần API key để xem)</pre>
  </div>
</main>
<div id="modal" class="modal">
  <div class="modal-box">
    <h3>Xác nhận restart?</h3>
    <p>Hệ thống sẽ <b>dừng producer, warmup, hàng đợi buff và đóng browser</b>, reset bộ đếm rồi chạy lại từ đầu. Account đã lưu trong PostgreSQL không bị xoá.</p>
    <div class="modal-actions">
      <button id="cancelRestart" class="secondary">Huỷ</button>
      <button id="confirmRestart" class="danger">Restart ngay</button>
    </div>
  </div>
</div>
<div id="toast" class="toast"></div>
<script>
(() => {
  const KEY = 'vsphone_dashboard_api_key';
  const $ = (id) => document.getElementById(id);
  const keyInput = $('apiKey');
  const notice = $('notice');
  const restartBtn = $('restartBtn');
  const logsEl = $('logs');
  let restartCount = null;
  let busy = false;

  const saved = localStorage.getItem(KEY) || '';
  const fromUrl = new URLSearchParams(location.search).get('apikey') || '';
  keyInput.value = fromUrl || saved;
  if (fromUrl) localStorage.setItem(KEY, fromUrl);

  function esc(v) { return String(v ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
  function setNotice(text, cls = '') { notice.textContent = text; notice.className = 'notice ' + cls; }
  function toast(text) { const t = $('toast'); t.textContent = text; t.style.display = 'block'; setTimeout(() => { t.style.display = 'none'; }, 2600); }
  function kv(k, v) { return '<div class="kv"><span>' + esc(k) + '</span><b>' + esc(v) + '</b></div>'; }
  function apiKey() { return keyInput.value.trim(); }

  async function api(path, opts = {}) {
    const headers = { 'x-api-key': apiKey(), ...(opts.headers || {}) };
    const res = await fetch(path + (path.includes('?') ? '&' : '?') + 'apikey=' + encodeURIComponent(apiKey()), {
      ...opts,
      headers,
    });
    let json = null;
    try { json = await res.json(); } catch (_) {}
    if (!res.ok) throw new Error((json && json.error) || ('HTTP ' + res.status));
    return json;
  }

  async function loadHealth() {
    try {
      const res = await fetch('/health');
      const h = await res.json();
      render(h);
      return h;
    } catch (e) {
      $('healthBadge').textContent = 'health lỗi';
      $('healthBadge').className = 'badge err';
      return null;
    }
  }

  function render(h) {
    const restart = h.restart || {};
    restartCount = restart.count ?? restartCount;
    const mode = (h.browser && h.browser.mode) || '?';
    $('modeBadge').textContent = 'mode: ' + mode;
    $('modeBadge').className = 'badge';

    const p = h.producer;
    if (p && typeof p === 'object') {
      $('healthBadge').textContent = p.running ? 'producer chạy' : 'producer dừng';
      $('healthBadge').className = 'badge ' + (p.running ? 'ok' : 'err');
      $('producerBox').innerHTML =
        kv('running', p.running ? 'yes' : 'no') +
        kv('created', p.created) + kv('failed', p.failed) +
        kv('liên tiếp lỗi', p.consecutiveFailures) +
        kv('skipped', p.skipped) +
        kv('browser restarts', p.browserRestarts) +
        kv('last error', p.lastError || '-') +
        kv('last success', p.lastSuccessAt || '-');
    } else {
      $('producerBox').innerHTML = kv('producer', String(p));
      $('healthBadge').textContent = 'producer ' + String(p);
      $('healthBadge').className = 'badge';
    }

    const pool = h.pool || {};
    $('poolBox').innerHTML = kv('total', pool.total) + kv('ready', pool.ready) +
      kv('fresh', pool.fresh) + kv('expiring', pool.expiring) +
      kv('stale', pool.stale) + kv('max', pool.maxAccounts);

    const b = h.browser || {};
    $('browserBox').innerHTML = kv('healthy', b.healthy === true ? 'yes' : b.healthy === false ? 'no' : '-') +
      kv('relaunches', b.relaunches) + kv('recycles', b.recycles) +
      kv('RSS', (b.rssMb || 0) + ' MB') + kv('last relaunch', b.lastRelaunchAt || '-');

    const buff = h.buff || {};
    $('buffBox').innerHTML = kv('enabled', buff.enabled ? 'yes' : 'no') +
      kv('total', buff.total) + kv('valid', buff.valid) +
      kv('expired', buff.expired) + kv('used', buff.used) +
      kv('warmup queue', (h.warmup && h.warmup.queued) || 0);

    if (restart.restarting) setNotice('Đang restart... vui lòng đợi.', 'busy');
    else if (busy) setNotice('Restart hoàn tất.', '');
    else if (restart.lastError) setNotice('Restart lỗi trước đó: ' + restart.lastError, 'error');
    else if (!busy && restart.count != null) setNotice('Lần restart gần nhất: ' + (restart.lastAt || '-') + ' (' + (restart.lastReason || '-') + ')', '');
  }

  async function loadLogs() {
    if (!apiKey()) { logsEl.textContent = '(nhấn API key để xem log)'; return; }
    try {
      const n = Math.max(20, Math.min(800, Number($('logLines').value) || 150));
      const data = await api('/logs?lines=' + n);
      logsEl.innerHTML = (data.lines || []).map((l) =>
        '<span class="' + (l.level === 'error' ? 'errline' : l.level === 'warn' ? 'warnline' : '') + '">' +
        esc(l.ts + ' [' + l.level + '] ' + l.text) + '</span>'
      ).join('\\n');
      logsEl.scrollTop = logsEl.scrollHeight;
    } catch (e) {
      if (/api key/i.test(e.message)) logsEl.textContent = '(API key sai)';
    }
  }

  async function doRestart() {
    if (busy) return;
    if (!apiKey()) { toast('Cần nhập API key'); keyInput.focus(); return; }
    busy = true;
    restartBtn.disabled = true;
    const before = restartCount || 0;
    setNotice('Đang gửi lệnh restart...', 'busy');
    try {
      await api('/restart', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'dashboard' }) });
      const deadline = Date.now() + 180000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000));
        const h = await loadHealth();
        const r2 = h && h.restart;
        if (r2 && r2.count > before && !r2.restarting) break;
      }
      toast('Đã restart từ đầu');
      await loadLogs();
    } catch (e) {
      setNotice('Restart lỗi: ' + e.message, 'error');
      toast('Restart lỗi');
    } finally {
      busy = false;
      restartBtn.disabled = false;
      await loadHealth();
    }
  }

  keyInput.addEventListener('change', () => { localStorage.setItem(KEY, keyInput.value.trim()); loadLogs(); });
  $('refreshBtn').addEventListener('click', () => { loadHealth(); loadLogs(); });
  restartBtn.addEventListener('click', () => { $('modal').classList.add('open'); });
  $('cancelRestart').addEventListener('click', () => { $('modal').classList.remove('open'); });
  $('confirmRestart').addEventListener('click', () => { $('modal').classList.remove('open'); doRestart(); });
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) $('modal').classList.remove('open'); });

  loadHealth();
  loadLogs();
  setInterval(loadHealth, 5000);
  setInterval(loadLogs, 4000);
})();
</script>
</body>
</html>`;
}

module.exports = { renderDashboard };
