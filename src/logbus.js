'use strict';

/** Ring buffer log de dashboard hien nhung dong gan nhat. */

const MAX_LINES = 800;
const lines = [];
let installed = false;

function formatArg(arg) {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  try {
    return JSON.stringify(arg);
  } catch (_) {
    return String(arg);
  }
}

function push(level, args) {
  lines.push({
    ts: new Date().toISOString(),
    level,
    text: args.map(formatArg).join(' '),
  });
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
}

/** Boc console.log/warn/error de khong can sua tung module. */
function install() {
  if (installed) return;
  installed = true;
  const original = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };
  console.log = (...args) => { push('log', args); original.log(...args); };
  console.warn = (...args) => { push('warn', args); original.warn(...args); };
  console.error = (...args) => { push('error', args); original.error(...args); };
}

function tail(count = 200) {
  const n = Math.max(1, Math.min(MAX_LINES, Number(count) || 200));
  return lines.slice(-n);
}

function clear() {
  lines.length = 0;
}

module.exports = { install, tail, clear, MAX_LINES };
