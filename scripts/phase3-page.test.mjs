// phase3-page.test.mjs — Phase-3 simplified browser-interaction tests
//
// Run:  deno run -A --no-check scripts/phase3-page.test.mjs
//   or: node scripts/phase3-page.test.mjs
//
// Phase 3 is browser interaction ONLY: no API probe, no backend permission
// verification. Outcomes:
//   'no-action-needed'  rendered page, no authorization button (not a failure)
//   'done'              enable button clicked once, page rendered normally
//   'failed'            clear failures (404 / navigated away / prompt persists)
//   'unknown'           state not recognizable (still loading / churning)
//
// Zero-dependency stub harness (same style as smoke.mjs). It drives the REAL
// userscript source into Phase 3 (location.hash = #ghfaa=<attempt>) with a
// controllable DOM stub. These are STUB tests, NOT browser E2E.

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const srcRaw = readFileSync(
  new URL('../auto-enable-actions-after-fork.user.js', import.meta.url),
  'utf8',
);

// Compress the timers so the suite finishes in a few seconds.
//   pageTimeout    90s -> 1200ms
//   verifyTimeout  30s -> 600ms   (limited post-click wait)
//   pollInterval    5s -> 10ms
//   reload delay    3s -> 30ms
//   finish close window delay -> 40ms
const src = srcRaw
  .replace('pageTimeout: 90 * 1000,', 'pageTimeout: 1200,')
  .replace('verifyTimeout: 30 * 1000,', 'verifyTimeout: 600,')
  .replace('pollInterval: 5000,', 'pollInterval: 10,')
  .replace('location.reload(), 3000', 'location.reload(), 30')
  .replace('setInterval(checkFinished, 2000)', 'setInterval(checkFinished, 20)')
  .replaceAll('2500);', '40);')
  .replaceAll('4000);', '40);')
  .replaceAll('3000);', '40);')
  .replaceAll('2000);', '40);');
if (src === srcRaw
  || !src.includes('pageTimeout: 1200,')
  || !src.includes('verifyTimeout: 600,')
  || !src.includes('pollInterval: 10,')
  || !src.includes('location.reload(), 30')
  || !src.includes(', 40);')) {
  throw new Error('phase3-page: CONFIG replace failed (script changed?)');
}

const WARNING = "Workflows aren't being run on this forked repository";
const ENABLE_LABEL = 'I understand my workflows, go ahead and enable them';
const NOT_FOUND = 'This is not the web page you are looking for';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
function check(name, cond) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} - ${name}`);
  if (!cond) failures += 1;
}

// Positive Actions-page evidence (markers observed on a real public Actions
// page); no banner / no enable button.
const CALM_NO_BANNER = 'All workflows Workflow runs · GitHub Actions page fully rendered ' + 'x'.repeat(220);
const NO_WORKFLOWS_PAGE = 'This repository does not have any workflows yet. '
  + 'All workflows Workflow runs Actions page rendered ' + 'y'.repeat(220);
const BANNER_PAGE = WARNING + ' ' + 'z'.repeat(220);

function createPageEnv(opts = {}) {
  const state = {
    attemptId: opts.attemptId || 'att-1',
    repo: opts.repo || 'me/r1',
    text: opts.text ?? '',
    readyState: opts.readyState ?? 'complete',
    title: opts.title ?? 'Actions · GitHub',
    buttons: opts.buttons ?? [],
    bodyThrow: !!opts.bodyThrow,
    churn: !!opts.churn,
    churnN: 0,
    clicks: 0,
    closed: 0,
    reloaded: 0,
  };
  const gm = new Map();
  const ssMap = new Map();
  const writes = [];
  const intervals = new Set();
  const timeouts = new Set();

  const churnText = () => {
    state.churnN += 1;
    return 'Actions page content ' + 'd'.repeat(180 + (state.churnN % 20) * 6);
  };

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
        get innerText() { return state.churn ? churnText() : state.text; },
        get textContent() { return state.churn ? churnText() : state.text; },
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
    GM_openInTab: () => ({ close() {} }),
  };

  gm.set('ghfaa:attempts', {
    [state.attemptId]: {
      status: 'opening',
      repo: state.repo,
      note: 'opened after fork redirect',
      clicked: false,
      t: Date.now(),
    },
  });

  vm.createContext(ctx);
  return {
    state,
    gm,
    ctx,
    writes,
    timers,
    run() { vm.runInContext(src, ctx); },
    attempt() {
      const map = gm.get('ghfaa:attempts') || {};
      return map[state.attemptId] ? JSON.parse(JSON.stringify(map[state.attemptId])) : null;
    },
    terminalWrites() {
      return writes.filter((w) => {
        const rec = w.key === 'ghfaa:attempts' && w.v && w.v[state.attemptId];
        return rec && ['done', 'failed', 'no-action-needed', 'unknown'].includes(rec.status);
      }).length;
    },
    everWrote(status) {
      return writes.some((w) => w.key === 'ghfaa:attempts' && w.v
        && w.v[state.attemptId] && w.v[state.attemptId].status === status);
    },
    ssHasReloadCounter() {
      return [...ssMap.keys()].some((k) => k.startsWith('ghfaa:reloads:'));
    },
  };
}

function makeEnableButton(env, on) {
  return [{
    textContent: ENABLE_LABEL,
    disabled: false,
    getAttribute: () => null,
    getClientRects: () => [{}],
    click() { env.state.clicks += 1; on(env.state); },
  }];
}

// ---------------------------------------------------------------------------
// 1. No authorization button on a rendered normal page -> finish normally as
//    'no-action-needed' (NOT a failure, no click, no waiting for a button).
// ---------------------------------------------------------------------------
{
  const env = createPageEnv({ text: CALM_NO_BANNER });
  try {
    env.run();
    await sleep(200);   // two stable polls
    const rec = env.attempt();
    check('no button: finishes as no-action-needed (not failed)',
      rec && rec.status === 'no-action-needed');
    check('no button: note explains nothing to do', /no authorization button/.test(rec.note || ''));
    check('no button: never reported as failed', !env.everWrote('failed'));
    check('no button: no click happened', env.state.clicks === 0 && rec.clicked === false);
    check('no button: single terminal write', env.terminalWrites() === 1);
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 2. Authorization button present -> clicked exactly once, click recorded,
//    page renders normally afterwards -> done.
// ---------------------------------------------------------------------------
{
  const env = createPageEnv({ text: BANNER_PAGE });
  env.state.buttons = makeEnableButton(env, (st) => {
    st.text = CALM_NO_BANNER;
    st.buttons = [];   // button removed after the click, as on the real page
  });
  try {
    env.run();
    await sleep(500);
    const rec = env.attempt();
    check('click: button clicked exactly once', env.state.clicks === 1);
    check('click: click recorded in attempt record', rec && rec.clicked === true);
    check('click: rendered normal page afterwards -> done', rec && rec.status === 'done'
      && /workflows enabled/.test(rec.note || ''));
    check('click: single terminal write', env.terminalWrites() === 1);
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 3. Click followed by banner still present -> limited wait expires ->
//    failed (never fake success); button not clicked again.
// ---------------------------------------------------------------------------
{
  const env = createPageEnv({ text: BANNER_PAGE });
  env.state.buttons = makeEnableButton(env, () => { /* banner remains */ });
  try {
    env.run();
    await sleep(900);   // past verifyTimeout (600ms)
    const rec = env.attempt();
    check('click + banner persists: failed honestly', rec && rec.status === 'failed'
      && /warning never went away/.test(rec.note || ''));
    check('click + banner persists: clicked only once (no repeat click)', env.state.clicks === 1);
    check('click + banner persists: no done ever written', !env.everWrote('done'));
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 4. Click leads to a 404 page -> clear failure, not success.
// ---------------------------------------------------------------------------
{
  const env = createPageEnv({ text: BANNER_PAGE });
  env.state.buttons = makeEnableButton(env, (st) => {
    st.text = NOT_FOUND;
    st.title = 'Page not found · GitHub';
  });
  try {
    env.run();
    await sleep(250);
    const rec = env.attempt();
    check('click -> 404: clear failure reported', rec && rec.status === 'failed'
      && /page went to 404/.test(rec.note || ''));
    check('click -> 404: never reported as done', !env.everWrote('done'));
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 5. Button disappears but the page is still loading -> not success; limited
//    wait; then when the page renders normally -> done.
// ---------------------------------------------------------------------------
{
  const env = createPageEnv({ text: BANNER_PAGE });
  env.state.buttons = makeEnableButton(env, (st) => {
    st.text = CALM_NO_BANNER;
    st.readyState = 'loading';   // banner gone, but page not rendered yet
    st.buttons = [];
  });
  try {
    env.run();
    await sleep(250);
    const mid = env.attempt();
    check('banner gone + still loading: not prematurely done',
      mid && mid.status === 'opening' && env.terminalWrites() === 0);
    env.state.readyState = 'complete';
    await sleep(300);
    const rec = env.attempt();
    check('banner gone + page renders: done', rec && rec.status === 'done');
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 6. Click followed by endless content churn -> unrecognizable -> 'unknown'
//    at timeout (never fake success).
// ---------------------------------------------------------------------------
{
  const env = createPageEnv({ text: BANNER_PAGE });
  env.state.buttons = makeEnableButton(env, (st) => { st.churn = true; });
  try {
    env.run();
    await sleep(900);   // past verifyTimeout (600ms)
    const rec = env.attempt();
    check('click + endless churn: unknown (never claimed success)',
      rec && rec.status === 'unknown');
    check('click + endless churn: no done ever written', !env.everWrote('done'));
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 7. Initial page still loading -> keep detecting, no premature verdict; then
//    a rendered page with no button -> no-action-needed.
// ---------------------------------------------------------------------------
{
  const env = createPageEnv({ text: 'Loading Actions…', readyState: 'loading' });
  try {
    env.run();
    await sleep(150);
    const early = env.attempt();
    check('loading: attempt stays opening (no premature finish)', early && early.status === 'opening');
    check('loading: no terminal write yet', env.terminalWrites() === 0);

    env.state.readyState = 'complete';
    env.state.text = CALM_NO_BANNER;
    await sleep(200);
    const rec = env.attempt();
    check('loading -> settled no button: no-action-needed',
      rec && rec.status === 'no-action-needed');
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 8. 404 page: reloads up to maxReloads (2), then fails.
// ---------------------------------------------------------------------------
{
  const env = createPageEnv({ text: NOT_FOUND, title: 'Page not found · GitHub' });
  try {
    env.run();
    await sleep(120);
    check('404 x1: one reload fired, attempt not terminal, reload counter armed',
      env.state.reloaded === 1 && env.attempt().status === 'opening' && env.ssHasReloadCounter());

    env.run();
    await sleep(120);
    check('404 x2: second reload fired, still not terminal',
      env.state.reloaded === 2 && env.attempt().status === 'opening');

    env.run();
    await sleep(120);
    const rec = env.attempt();
    check('404: reloaded exactly maxReloads (2) times, no more', env.state.reloaded === 2);
    check('404: fails after maxReloads', rec && rec.status === 'failed' && /still 404/.test(rec.note || ''));
    check('404: single terminal write', env.terminalWrites() === 1);
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 9. DOM read throws -> keep detecting, never crash, never false finish; at
//    pageTimeout the state is unrecognizable -> unknown.
// ---------------------------------------------------------------------------
{
  const env = createPageEnv({ bodyThrow: true, text: '' });
  try {
    env.run();
    await sleep(200);
    const mid = env.attempt();
    check('DOM read failure: attempt stays opening (no crash, no false verdict)',
      mid && mid.status === 'opening');
    check('DOM read failure: no terminal write yet', env.terminalWrites() === 0);
    await sleep(1200);   // past pageTimeout (1200ms)
    const rec = env.attempt();
    check('DOM read failure timeout: state unrecognizable -> unknown (not done)',
      rec && rec.status === 'unknown');
    check('DOM read failure: never claimed done', !env.everWrote('done'));
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 10. Initial page never renders within pageTimeout -> unknown, not done.
// ---------------------------------------------------------------------------
{
  const env = createPageEnv({ text: 'Still loading ' + 'c'.repeat(230), readyState: 'loading' });
  try {
    env.run();
    await sleep(1400);   // past pageTimeout (1200ms)
    const rec = env.attempt();
    check('long loading timeout: marked unknown', rec && rec.status === 'unknown');
    check('long loading timeout: no premature enabled verdict', env.terminalWrites() === 1
      && !env.everWrote('done'));
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 11. finish() idempotent / terminal settling: one terminal write, no further
//     detection after settle, window closed once.
// ---------------------------------------------------------------------------
{
  const env = createPageEnv({ text: CALM_NO_BANNER });
  try {
    env.run();
    await sleep(250);
    const rec = env.attempt();
    check('finish idempotent: exactly one terminal write', env.terminalWrites() === 1);
    check('finish idempotent: record is no-action-needed', rec && rec.status === 'no-action-needed');
    const rec1 = JSON.stringify(rec);
    const writes1 = env.terminalWrites();
    const closed1 = env.state.closed;
    check('finish idempotent: window closed exactly once', closed1 === 1);

    await sleep(300);
    const rec2 = env.attempt();
    check('finish idempotent: record unchanged after settle', JSON.stringify(rec2) === rec1);
    check('finish idempotent: no new terminal writes after settle', env.terminalWrites() === writes1);
    check('finish idempotent: still closed exactly once', env.state.closed === closed1);
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 12. Banner present WITHOUT a button on a rendered page is never misjudged as
//     complete; at pageTimeout the pending prompt state is not success.
// ---------------------------------------------------------------------------
{
  const env = createPageEnv({ text: BANNER_PAGE });
  try {
    env.run();
    await sleep(300);
    const mid = env.attempt();
    check('banner without button: not marked complete/no-action-needed early',
      mid && mid.status === 'opening' && env.terminalWrites() === 0);
    await sleep(1200);
    const rec = env.attempt();
    check('banner without button timeout: unrecognizable -> unknown (not done)',
      rec && rec.status === 'unknown' && !env.everWrote('done'));
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 13. New positive-evidence / regression cases (item 9.1).
// ---------------------------------------------------------------------------
// 13a. Explicit no-workflows Actions page -> no-action-needed (not failure).
{
  const env = createPageEnv({ text: NO_WORKFLOWS_PAGE });
  try {
    env.run();
    await sleep(400);
    const rec = env.attempt();
    check('no-workflows page: no-action-needed', rec && rec.status === 'no-action-needed'
      && /no workflows/.test(rec.note || ''));
  } finally {
    env.timers.cleanup();
  }
}

// 13b. Click -> banner gone + rendered text with NO positive Actions marker:
//      must NOT be success; ends unknown at verifyTimeout.
{
  const env = createPageEnv({ text: BANNER_PAGE });
  env.state.buttons = makeEnableButton(env, (st) => {
    st.text = 'Rendered page without warning but without any Actions markers ' + 'q'.repeat(220);
    st.buttons = [];
  });
  try {
    env.run();
    await sleep(900);
    const rec = env.attempt();
    check('click -> banner gone but no positive Actions evidence: unknown (not done)',
      rec && rec.status === 'unknown' && !env.everWrote('done'));
  } finally {
    env.timers.cleanup();
  }
}

// 13c. Enable button visible WITHOUT the known disabled banner -> not clicked,
//      not success (unrecognized prompt) -> unknown at timeout.
{
  const env = createPageEnv({ text: CALM_NO_BANNER });
  env.state.buttons = makeEnableButton(env, () => {});
  try {
    env.run();
    await sleep(1400);
    const rec = env.attempt();
    check('button without disabled banner: not clicked', env.state.clicks === 0);
    check('button without disabled banner: unknown (not done/no-action-needed)',
      rec && rec.status === 'unknown' && !env.everWrote('done'));
  } finally {
    env.timers.cleanup();
  }
}

// 13d. Unrelated button is ignored; a normal usable page ends no-action-needed.
{
  const env = createPageEnv({ text: CALM_NO_BANNER });
  env.state.buttons = [{
    textContent: 'Watch repository',
    disabled: false,
    getAttribute: () => null,
    getClientRects: () => [{}],
    click() { env.state.clicks += 1; },
  }];
  try {
    env.run();
    await sleep(400);
    const rec = env.attempt();
    check('unrelated button: not clicked', env.state.clicks === 0);
    check('unrelated button: normal usable page -> no-action-needed',
      rec && rec.status === 'no-action-needed');
  } finally {
    env.timers.cleanup();
  }
}

// 13e. Sign-in page is a clear error state -> failed, never done.
{
  const env = createPageEnv({ text: 'Sign in to GitHub ' + 's'.repeat(220), title: 'Sign in to GitHub · GitHub' });
  try {
    env.run();
    await sleep(200);
    const rec = env.attempt();
    check('sign-in page: clear failure, not done', rec && rec.status === 'failed'
      && !env.everWrote('done'));
  } finally {
    env.timers.cleanup();
  }
}

// 13f. Click removes the button but the disabled banner remains (first-time
//     authorization not completed) -> failed at verifyTimeout, never done.
{
  const env = createPageEnv({ text: BANNER_PAGE });
  env.state.buttons = makeEnableButton(env, (st) => { st.buttons = []; });
  try {
    env.run();
    await sleep(900);
    const rec = env.attempt();
    check('click -> button gone but banner still pending: failed (not done)',
      rec && rec.status === 'failed' && /warning never went away/.test(rec.note || '')
      && !env.everWrote('done'));
  } finally {
    env.timers.cleanup();
  }
}

// 13g. GM storage write throws on terminal result: must not crash and must not
//      pretend success was persisted (attempt record stays opening, not done).
{
  const env = createPageEnv({ text: CALM_NO_BANNER });
  env.ctx.GM_setValue = () => { throw new Error('storage down'); };
  try {
    env.run();
    await sleep(300);
    const rec = env.attempt();
    check('GM write failure: no crash and no fake persisted done',
      rec && rec.status === 'opening');
  } finally {
    env.timers.cleanup();
  }
}

// 13h. Corrupt attempt map at tab start: readAttempts tolerates it, tab does nothing.
{
  const env = createPageEnv({ text: CALM_NO_BANNER });
  env.gm.set('ghfaa:attempts', 'corrupted-not-an-object');
  try {
    env.run();
    await sleep(150);
    const map = env.gm.get('ghfaa:attempts');
    check('corrupt attempt map: tolerated, no terminal result written',
      map === 'corrupted-not-an-object' && env.terminalWrites() === 0);
  } finally {
    env.timers.cleanup();
  }
}

// 13i. Real GitHub banner uses a curly apostrophe ("Workflows aren’t ..."):
//      must still be recognized as the known disabled banner and click.
{
  const curlyBanner = 'Workflows aren’t being run on this forked repository ' + 'z'.repeat(220);
  const env = createPageEnv({ text: curlyBanner });
  env.state.buttons = makeEnableButton(env, (st) => {
    st.text = CALM_NO_BANNER;
    st.buttons = [];
  });
  try {
    env.run();
    await sleep(500);
    const rec = env.attempt();
    check('curly apostrophe banner: recognized and clicked once', env.state.clicks === 1);
    check('curly apostrophe banner: completes done', rec && rec.status === 'done');
  } finally {
    env.timers.cleanup();
  }
}

console.log(failures === 0 ? 'PHASE3 PAGE: PASS' : `PHASE3 PAGE: FAIL (${failures} failure(s))`);
if (typeof Deno !== 'undefined') Deno.exit(failures ? 1 : 0);
else process.exit(failures ? 1 : 0);
