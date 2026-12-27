// actions-probe.test.mjs — Phase-3 Actions-enabled double-probe tests
//
// Run:  deno run -A --no-check scripts/actions-probe.test.mjs
//   or: node scripts/actions-probe.test.mjs
//
// Zero-dependency stub harness (same style as smoke.mjs /
// fork-completion.test.mjs). It drives the REAL userscript source into
// Phase 3 (location.hash = #ghfaa=<attempt>) with:
//   - a controllable GM_xmlhttpRequest stub  -> the API probe
//     (GET /repos/{owner}/{repo}/actions/permissions)
//   - a controllable DOM stub                -> the page probe
//     (existing Actions-page detection: disabled banner vs. settled page)
// and asserts the OR combination, the parallel scheduling, the
// termination-on-enabled cleanup and the late-response guards.
//
// These are STUB tests, NOT browser E2E: the stub cannot prove what a live
// github.com/session returns; the real-API observation is recorded in the
// README ("Actions 启用状态双探测") and the script comment.

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const srcRaw = readFileSync(
  new URL('../auto-enable-actions-after-fork.user.js', import.meta.url),
  'utf8',
);

// Compress the timers so the suite finishes in a few seconds.
// pageTimeout 90s -> 1200ms, verifyTimeout 20s -> 300ms,
// pollInterval 5s -> 20ms, apiProbeTimeout 8s -> 150ms.
const src = srcRaw
  .replace('pageTimeout: 90 * 1000,', 'pageTimeout: 1200,')
  .replace('verifyTimeout: 20 * 1000,', 'verifyTimeout: 300,')
  .replace('pollInterval: 5000,', 'pollInterval: 20,')
  .replace('apiProbeTimeout: 8000,', 'apiProbeTimeout: 150,')
  .replace('setInterval(checkFinished, 2000)', 'setInterval(checkFinished, 20)');
if (src === srcRaw) throw new Error('actions-probe: CONFIG replace failed (script changed?)');

const WARNING = "Workflows aren't being run on this forked repository";
const ENABLE_LABEL = 'I understand my workflows, go ahead and enable them';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
function check(name, cond) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} - ${name}`);
  if (!cond) failures += 1;
}

function createProbeEnv(opts = {}) {
  const state = {
    attemptId: opts.attemptId || 'att-1',
    repo: opts.repo || 'me/r1',
    text: opts.text ?? '',
    readyState: opts.readyState ?? 'complete',
    title: opts.title ?? 'Actions · GitHub',
    buttons: opts.buttons ?? [],
    bodyThrow: !!opts.bodyThrow,
    apiHandler: opts.api || (() => {}),
    closed: 0,
    reloaded: 0,
  };
  const gm = new Map();
  const ssMap = new Map();
  const apiRequests = [];
  const writes = [];
  const intervals = new Set();
  const timeouts = new Set();

  const timers = {
    setInterval(fn, ms) {
      const id = setInterval(fn, ms);
      intervals.add(id);
      return id;
    },
    clearInterval(id) { intervals.delete(id); clearInterval(id); },
    setTimeout(fn, ms) {
      const id = setTimeout(() => { timeouts.delete(id); fn(); }, ms);
      timeouts.add(id);
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); clearTimeout(id); },
    cleanup() {
      for (const id of intervals) clearInterval(id);
      for (const id of timeouts) clearTimeout(id);
      intervals.clear();
      timeouts.clear();
    },
  };

  const location = {
    origin: 'https://github.com',
    get pathname() { return opts.pathname || `/${state.repo}/actions`; },
    get hash() { return `#ghfaa=${state.attemptId}`; },
    reload() { state.reloaded += 1; },
  };

  const document = {
    get title() { return state.title; },
    get readyState() { return state.readyState; },
    documentElement: {},
    addEventListener() {},
    removeEventListener() {},
    get body() {
      if (state.bodyThrow) throw new Error('page DOM read failure');
      return {
        get innerText() { return state.text; },
        get textContent() { return state.text; },
      };
    },
    querySelector() { return null; },
    querySelectorAll(sel) {
      const s = String(sel);
      if (s.includes('button') && s.includes('input')) return state.buttons;
      return [];
    },
    getElementById() { return null; },
  };

  const window = {
    close() { state.closed += 1; },
    addEventListener() {},
    removeEventListener() {},
  };

  class HTMLFormElement {}
  class MutationObserver {
    observe() {}
    disconnect() {}
  }

  const ctx = {
    console: {
      info: (...a) => { if (process.env.FORK_DEBUG) console.log('  [script]', ...a); },
      log() {}, error() {},
    },
    URL,
    crypto: webcrypto,
    structuredClone,
    queueMicrotask,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    location,
    document,
    window,
    MutationObserver,
    HTMLFormElement,
    sessionStorage: {
      getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
      setItem: (k, v) => { ssMap.set(k, v); },
      removeItem: (k) => { ssMap.delete(k); },
    },
    GM_getValue: (k, d) => (gm.has(k) ? gm.get(k) : d),
    GM_setValue: (k, v) => { writes.push({ key: k, v: structuredClone(v) }); gm.set(k, structuredClone(v)); },
    GM_addValueChangeListener: () => 1,
    GM_removeValueChangeListener: () => {},
    GM_xmlhttpRequest: (req) => {
      apiRequests.push(req);
      const idx = apiRequests.length - 1;
      try { state.apiHandler(req, idx, state); } catch { /* ignore */ }
    },
    GM_openInTab: () => ({ close() {} }),
  };

  // Seed the attempt map exactly like openActionsInBackground does.
  gm.set('ghfaa:attempts', {
    [state.attemptId]: {
      status: 'opening',
      repo: state.repo,
      note: 'opened after fork redirect',
      t: Date.now(),
    },
  });

  vm.createContext(ctx);
  return {
    state,
    gm,
    writes,
    apiRequests,
    timers,
    run() { vm.runInContext(src, ctx); },
    attempt() {
      const map = gm.get('ghfaa:attempts') || {};
      return map[state.attemptId] ? JSON.parse(JSON.stringify(map[state.attemptId])) : null;
    },
    terminalWrites() {
      return writes.filter((w) => {
        const rec = w.key === 'ghfaa:attempts' && w.v && w.v[state.attemptId];
        return rec && (rec.status === 'done' || rec.status === 'failed');
      }).length;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. API enabled + page unknown -> immediately terminated.
// ---------------------------------------------------------------------------
{
  const env = createProbeEnv({
    text: 'Loading Actions…',
    readyState: 'loading',           // not rendered -> page probe = unknown
    api: (req) => req.onload({ status: 200, responseText: JSON.stringify({ enabled: true }) }),
  });
  try {
    env.run();
    await sleep(150);
    const rec = env.attempt();
    check('API enabled + page unknown: terminated immediately (done, API probe)',
      rec && rec.status === 'done' && /API probe/.test(rec.note || ''));
    check('API enabled + page unknown: single terminal write', env.terminalWrites() === 1);
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 2. API unknown + page enabled -> immediately terminated.
// ---------------------------------------------------------------------------
{
  const env = createProbeEnv({
    text: 'All workflows ' + 'x'.repeat(220),   // rendered, calm, no banner -> page enabled
    readyState: 'complete',
    api: (req) => req.onload({ status: 401, responseText: '{"message":"Requires authentication"}' }),
  });
  try {
    env.run();
    await sleep(500);
    const rec = env.attempt();
    check('API unknown + page enabled: terminated via page probe',
      rec && rec.status === 'done' && /no disabled-workflow banner/.test(rec.note || ''));
    check('API unknown + page enabled: single terminal write', env.terminalWrites() === 1);
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 3-6. The "continue detection" combinations must NOT terminate the task.
// ---------------------------------------------------------------------------
const continueCases = [
  ['API disabled + page disabled', {
    api: (req) => req.onload({ status: 200, responseText: '{"enabled":false}' }),
    text: WARNING + ' ' + 'w'.repeat(220),
    readyState: 'complete',
  }],
  ['API unknown + page disabled', {
    api: (req) => req.onerror(),
    text: WARNING + ' ' + 'w'.repeat(220),
    readyState: 'complete',
  }],
  ['API disabled + page unknown', {
    api: (req) => req.onload({ status: 200, responseText: '{"enabled":false}' }),
    text: 'Loading…',
    readyState: 'loading',
  }],
  ['both unknown', {
    api: (req) => req.onerror(),
    text: 'Loading…',
    readyState: 'loading',
  }],
];
for (const [label, o] of continueCases) {
  const env = createProbeEnv({ ...o, buttons: [] });
  try {
    env.run();
    await sleep(180);
    const rec = env.attempt();
    check(`${label}: continue detection (attempt stays opening, no premature finish)`,
      rec && rec.status === 'opening');
    check(`${label}: polling continues (>= 2 API probes fired)`, env.apiRequests.length >= 2);
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 7. API request failure must not affect the original page detection.
// ---------------------------------------------------------------------------
{
  let clicked = false;
  const longNoBanner = 'Repository actions page rendered ' + 'y'.repeat(220);
  const env = createProbeEnv({
    text: WARNING + ' ' + 'z'.repeat(220),
    readyState: 'complete',
    api: (req) => req.onerror(),   // API always fails -> unknown
  });
  env.state.buttons = [{
    textContent: ENABLE_LABEL,
    disabled: false,
    getAttribute: () => null,
    getClientRects: () => [{}],
    click() { clicked = true; env.state.text = longNoBanner; },
  }];
  try {
    env.run();
    await sleep(300);
    const rec = env.attempt();
    check('API failure: original page detection still clicks and completes',
      clicked === true && rec && rec.status === 'done' && /workflows enabled/.test(rec.note || ''));
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 8. Page-detection failure must not affect the API probe.
// ---------------------------------------------------------------------------
{
  const env = createProbeEnv({
    bodyThrow: true,   // DOM read throws -> page probe degrades to unknown
    api: (req) => req.onload({ status: 200, responseText: '{"enabled":true}' }),
  });
  try {
    env.run();
    await sleep(150);
    const rec = env.attempt();
    check('page detection failure: API probe still detects enabled and terminates',
      rec && rec.status === 'done' && /API probe/.test(rec.note || ''));
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 9. Concurrent polling: no duplicate requests, no duplicate cleanup.
// ---------------------------------------------------------------------------
{
  const env = createProbeEnv({
    text: 'Loading…',
    readyState: 'loading',
    api: () => { /* hold: never answer yet */ },
  });
  try {
    env.run();
    await sleep(220);   // ~10 poll ticks while the first request is still pending
    check('concurrent polling: only one API request in flight',
      env.apiRequests.length === 1);
    const req = env.apiRequests[0];
    req.onload({ status: 200, responseText: '{"enabled":true}' });
    await sleep(80);
    const rec = env.attempt();
    check('concurrent polling: enabled result terminates exactly once',
      rec && rec.status === 'done' && env.terminalWrites() === 1);
    await sleep(150);
    check('concurrent polling: no extra requests or terminal writes after termination',
      env.apiRequests.length === 1 && env.terminalWrites() === 1);
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 10. Late API response after the task terminated triggers nothing.
// ---------------------------------------------------------------------------
{
  const env = createProbeEnv({
    text: 'All workflows ' + 'x'.repeat(220),   // page probe alone will confirm enabled
    readyState: 'complete',
    api: () => { /* hold: answer only after termination */ },
  });
  try {
    env.run();
    await sleep(500);   // > 16 calm ticks (~320ms): page probe terminates the attempt
    const before = env.attempt();
    check('late API: page probe alone terminated the attempt first',
      before && before.status === 'done' && /no disabled-workflow banner/.test(before.note || ''));
    const beforeWrites = env.terminalWrites();
    const pending = env.apiRequests[0];
    check('late API: a request really was still pending at termination', !!pending);
    pending.onload({ status: 200, responseText: '{"enabled":true}' });
    await sleep(100);
    const after = env.attempt();
    check('late API after termination: no effect (record unchanged, no duplicate cleanup)',
      env.terminalWrites() === beforeWrites &&
      after.status === before.status && after.note === before.note);
  } finally {
    env.timers.cleanup();
  }
}

console.log(failures === 0 ? 'ACTIONS PROBE: PASS' : `ACTIONS PROBE: FAIL (${failures} failure(s))`);
if (typeof Deno !== 'undefined') Deno.exit(failures ? 1 : 0);
else process.exit(failures ? 1 : 0);
