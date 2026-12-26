// smoke.mjs — stub-harness smoke test for auto-enable-actions-after-fork.user.js
//
// Run:  deno run -A --no-check scripts/smoke.mjs
//
// Not a browser test: DOM / extension APIs are stubbed. It drives the three
// phases through realistic sequences (intent -> redirect -> background
// Actions page) and checks the guards that prevent false triggers.

// deno-lint-ignore-file

import { readFileSync } from 'node:fs';

const srcRaw = readFileSync(
  new URL('../auto-enable-actions-after-fork.user.js', import.meta.url),
  'utf8',
);
// Compress the timers so the harness finishes in seconds.
const src = srcRaw
  .replace('pageTimeout: 90 * 1000,', 'pageTimeout: 3000,')
  .replace('pollInterval: 500,', 'pollInterval: 20,')
  .replace('setInterval(checkFinished, 2000)', 'setInterval(checkFinished, 20)');
if (src === srcRaw) throw new Error('smoke: CONFIG replace failed (script changed?)');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let path = '/up/r1/fork';
let hash = '';
let bodyText = '';
let clicked = false;
let winClosed = false;
let tabClosed = false;
const reloads = { n: 0 };
const openedTabs = [];
const listeners = {};
let btns = [];

const metaEl = { getAttribute: () => 'me' };

Object.defineProperty(globalThis, 'location', {
  value: {
    get pathname() { return path; },
    get hash() { return hash; },
    reload: () => { reloads.n += 1; },
  },
  configurable: true,
  writable: true,
});

globalThis.document = {
  addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  querySelector: (sel) => (String(sel).includes('user-login') ? metaEl : null),
  querySelectorAll: () => btns,
  getElementById: () => null,
  body: { get innerText() { return bodyText; } },
};
globalThis.window = { close: () => { winClosed = true; } };

const ssMap = new Map();
Object.defineProperty(globalThis, 'sessionStorage', {
  value: {
    getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
    setItem: (k, v) => { ssMap.set(k, v); },
    removeItem: (k) => { ssMap.delete(k); },
  },
  configurable: true,
  writable: true,
});

const gm = new Map();
globalThis.GM_setValue = (k, v) => { gm.set(k, structuredClone(v)); };
globalThis.GM_getValue = (k, d) => (gm.has(k) ? gm.get(k) : d);
globalThis.GM_addValueChangeListener = () => 1;
globalThis.GM_openInTab = (url, opts) => {
  openedTabs.push({ url, opts });
  return { close: () => { tabClosed = true; } };
};

let failures = 0;
function check(name, cond) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} - ${name}`);
  if (!cond) failures += 1;
}

function fireCreateForkClick() {
  const btn = { textContent: 'Create fork' };
  const event = {
    target: { closest: (sel) => (String(sel).includes('button') ? btn : null) },
  };
  for (const fn of listeners.click || []) fn(event);
}

// ---- boot (Phase 1 + 2; hash empty so Phase 3 stays dormant) ----
(0, eval)(src);

// A. intent recording on the fork page
path = '/up/r1/fork';
fireCreateForkClick();
const task = JSON.parse(ssMap.get('ghfaa:task'));
check('intent recorded with inferred owner (meta user-login)',
  task && task.owner === 'me' && task.repo === 'r1');
check('intent captures upstream repo', task && task.upstream === '/up/r1');

// B. non-trigger guards
path = '/up/r1';
bodyText = 'anything';
await sleep(150);
check('no trigger while still on the upstream repo page', openedTabs.length === 0);

path = '/other/r1';
await sleep(150);
check('no trigger on a different owner', openedTabs.length === 0);

path = '/me/notthis';
await sleep(150);
check('no trigger on a different repo', openedTabs.length === 0);

path = '/me/r1';
bodyText = 'quick setup page without the note';
await sleep(150);
check('no trigger while the "forked from" note is missing', openedTabs.length === 0);

// C. stale task is discarded
ssMap.set('ghfaa:task', JSON.stringify({ ...task, createdAt: Date.now() - 11 * 60 * 1000 }));
await sleep(150);
check('stale task is discarded', !ssMap.has('ghfaa:task') && openedTabs.length === 0);

// D. the real redirect triggers exactly one background tab
path = '/up/r1/fork';
fireCreateForkClick();
bodyText = 'r1 forked from up/r1 star 0';
path = '/me/r1';
await sleep(300);
check('background tab opened exactly once', openedTabs.length === 1);
check('opens the fork Actions page',
  openedTabs[0] && openedTabs[0].url.startsWith('https://github.com/me/r1/actions#'));
check('carries attempt id in the hash',
  openedTabs[0] && openedTabs[0].url.includes('#ghfaa='));
check('opened as a background tab (active:false)',
  openedTabs[0] && openedTabs[0].opts && openedTabs[0].opts.active === false);
check('intent consumed (SPA re-render safe)', !ssMap.has('ghfaa:task'));

// E. Phase 3 in the background tab
const attemptId = openedTabs[0].url.split('#ghfaa=')[1];
hash = `#ghfaa=${attemptId}`;
path = '/me/r1/actions';
bodyText = "Workflows aren't being run on this forked repository things";
btns = [{
  textContent: 'I understand my workflows, go ahead and enable them',
  disabled: false,
  getAttribute: () => null,
  getClientRects: () => [{}],
  click() {
    clicked = true;
    bodyText = 'Workflows page without any banner anymore and plenty of other text to look settled';
  },
}];
(0, eval)(src);

await sleep(700);
const rec = gm.get('ghfaa:attempts') && gm.get('ghfaa:attempts')[attemptId];
check('attempt recorded as done', rec && rec.status === 'done');
check('official enable button clicked', clicked === true);

await sleep(3200);
check('background tab gets closed', winClosed === true || tabClosed === true);

console.log(failures === 0 ? 'SMOKE: PASS' : `SMOKE: FAIL (${failures} failure(s))`);
// The script under test leaves setInterval pollers alive by design — exit explicitly.
Deno.exit(failures ? 1 : 0);
