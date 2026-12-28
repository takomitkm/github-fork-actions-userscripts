// smoke.mjs — stub-harness smoke test for auto-enable-actions-after-fork.user.js
//
// Run:  deno run -A --no-check scripts/smoke.mjs
//
// Not a browser test: DOM / extension APIs are stubbed. It drives the three
// phases through realistic sequences (stage-A intent -> stage-B target-URL
// confirmation -> background Actions page) and checks the guards that prevent
// false triggers and premature TTL start.

// deno-lint-ignore-file

import { readFileSync } from 'node:fs';

const srcRaw = readFileSync(
  new URL('../auto-enable-actions-after-fork.user.js', import.meta.url),
  'utf8',
);
// Compress the timers so the harness finishes in seconds.
const src = srcRaw
  .replace('taskTimeout: 60 * 60 * 1000,', 'taskTimeout: 500,')
  .replace('pendingTtl: 5 * 60 * 1000,', 'pendingTtl: 4000,')
  .replace('pendingMaxAge: 15 * 60 * 1000,', 'pendingMaxAge: 20000,')
  .replace('pollInterval: 5000,', 'pollInterval: 20,')
  .replace('postForkReadyDelay: 5000,', 'postForkReadyDelay: 30,')
  .replace('setInterval(checkFinished, 2000)', 'setInterval(checkFinished, 20)');
if (src === srcRaw
  || !src.includes('pendingTtl: 4000,')
  || !src.includes('pendingMaxAge: 20000,')
  || !src.includes('postForkReadyDelay: 30,')) {
  throw new Error('smoke: CONFIG replace failed (script changed?)');
}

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

// Repository identity used by the complete-repo-page stub below.
let repoOwner = 'me';
let repoName = 'r1';
// The upstream the current page claims to be forked of (octolytics parent).
// Driven per scenario so confirmForkLanding can be shown both accepting and
// rejecting a landing.
let parentNwo = 'up/r1';

Object.defineProperty(globalThis, 'location', {
  value: {
    origin: 'https://github.com',
    get pathname() { return path; },
    get hash() { return hash; },
    reload: () => { reloads.n += 1; },
  },
  configurable: true,
  writable: true,
});

// A full repo page needs route/identity meta, repo shell, nav with an Actions
// entry, and a rendered react-app. The stub only models the selectors the
// userscript actually queries (see inspectRepositoryPage / confirmForkLanding).
function metaAttrs(name) {
  switch (name) {
    case 'user-login': return { content: repoOwner };
    case 'octolytics-dimension-repository_nwo': return { content: `${repoOwner}/${repoName}` };
    case 'octolytics-dimension-repository_parent_nwo': return { content: parentNwo };
    case 'octolytics-dimension-repository_is_fork': return { content: 'true' };
    case 'hovercard-subject-tag': return { content: 'repository:12345' };
    case 'route-pattern': return { content: '/:user_id/:repository' };
    case 'route-controller': return { content: 'files' };
    case 'selected-link': return { value: 'repo_source' };
    default: return null;
  }
}

const embeddedEl = { getAttribute: () => 'react-app.embeddedData' };
const appEl = {
  getAttribute: () => 'true',
  querySelector: (sel) => (String(sel).includes('embeddedData') ? embeddedEl : null),
};
const contentEl = {
  id: 'repo-content-pjax-container',
  get innerText() { return bodyText; },
  get textContent() { return bodyText; },
  getAttribute: () => null,
  hasAttribute: () => false,
  querySelector: (sel) => {
    const s = String(sel);
    if (s.includes('aria-busy') || s.includes('progressbar') || s === 'progress') return null;
    if (s.includes('react-app[data-ssr="true"]')) return appEl;
    return null;
  },
};
const frameEl = { id: 'repo-content-turbo-frame', hasAttribute: () => false };
const mainEl = { id: 'js-repo-pjax-container' };
const nameLinkEl = {
  getAttribute: (n) => (n === 'href' ? `/${repoOwner}/${repoName}` : null),
};
const navEl = {
  getAttribute: () => 'Repository',
  querySelectorAll: () => [
    { getAttribute: () => `/${repoOwner}/${repoName}` },
    { getAttribute: () => `/${repoOwner}/${repoName}/actions` },
  ],
};

globalThis.document = {
  title: 'GitHub',
  readyState: 'complete',
  documentElement: {},
  addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  removeEventListener: () => {},
  querySelector(sel) {
    const s = String(sel);
    const meta = /^meta\[name="([^"]+)"\]$/.exec(s);
    if (meta) {
      const a = metaAttrs(meta[1]);
      return a ? { getAttribute: (n) => (a[n] != null ? a[n] : null) } : null;
    }
    if (s === 'main#js-repo-pjax-container') return mainEl;
    if (s === '#repo-content-pjax-container') return contentEl;
    if (s === 'turbo-frame#repo-content-turbo-frame') return frameEl;
    if (s === 'nav[aria-label="Repository"]') return navEl;
    if (s === '[data-testid="repo-name-link"]') return nameLinkEl;
    if (s.includes('form[action')) return null;
    if (s.includes('include-fragment')) return null;
    return null;
  },
  querySelectorAll: (sel) => (String(sel).includes('button') ? btns : []),
  getElementById: () => null,
  body: { get innerText() { return bodyText; }, get textContent() { return bodyText; } },
};
globalThis.window = { close: () => { winClosed = true; }, addEventListener: () => {} };

class MutationObserver {
  observe() {}
  disconnect() {}
}
globalThis.MutationObserver = MutationObserver;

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

// A. merely opening the fork page arms NOTHING (no page-source pending):
//    a real Create fork click/submit is required.
check('opening the fork page alone creates NO pending and NO formal task',
  !ssMap.has('ghfaa:pending') && !ssMap.has('ghfaa:task'));

// A2. intent recording on the fork page: still stage A only
path = '/up/r1/fork';
fireCreateForkClick();
const pending = JSON.parse(ssMap.get('ghfaa:pending'));
check('click records intent as stage-A pending (upstream only)',
  pending && pending.upstream === '/up/r1' && pending.source === 'click');
check('click alone still creates NO formal task', !ssMap.has('ghfaa:task'));

// B. non-trigger guards
path = '/up/r1';
bodyText = 'anything';
await sleep(150);
check('no trigger while still on the upstream repo page', openedTabs.length === 0 && !ssMap.has('ghfaa:task'));

path = '/me/r1';
bodyText = 'Forking me/r1. It should only take a few seconds.';
await sleep(150);
check('banner gate: formal task created at the confirmed landing', ssMap.has('ghfaa:task'));
check('no trigger while the fork in-progress banner is still shown', openedTabs.length === 0);

// B2. wrong identity landing: URL left /fork but is not a fork of up/r1
ssMap.delete('ghfaa:task');
ssMap.set('ghfaa:pending', JSON.stringify({ upstream: '/up/r1', source: 'click', armedAt: Date.now() }));
parentNwo = 'someone-else/other';   // the landed repo claims a different parent
path = '/me/other';
bodyText = 'me/other some other repository';
await sleep(150);
check('unrelated repo landing: no formal task from a bare URL change', !ssMap.has('ghfaa:task'));
check('unrelated repo landing: no Actions tab', openedTabs.length === 0);

// C. stale formal task is discarded (task TTL is 1h from creation)
ssMap.set('ghfaa:task', JSON.stringify({
  id: 'x', upstream: '/up/r1', owner: 'me', repo: 'r1',
  targetResolved: true, notFoundCount: 0, createdAt: Date.now() - 61 * 60 * 1000,
}));
await sleep(150);
check('stale task is discarded', !ssMap.has('ghfaa:task') && openedTabs.length === 0);

// D. the real redirect triggers exactly one background tab; the TTL starts
//    at the landing, after a long stage-A wait
parentNwo = 'up/r1';
repoOwner = 'me';
repoName = 'r1';
path = '/up/r1/fork';
fireCreateForkClick();
bodyText = 'r1 forked from up/r1 star 0';
path = '/me/r1';
bodyText = 'r1 forked from up/r1 star 0 Files README';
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
bodyText = "Workflows aren't being run on this forked repository " + 'z'.repeat(220);
btns = [{
  textContent: 'I understand my workflows, go ahead and enable them',
  disabled: false,
  getAttribute: () => null,
  getClientRects: () => [{}],
  click() {
    clicked = true;
    btns = [];   // official button is removed by the post-click render
    // The page must reach a POSITIVELY identified usable Actions state
    // (stable rendered text with real Actions UI markers) before success.
    bodyText = 'All workflows Workflow runs · GitHub — Actions page rendered normally '
      + '— commit history, workflow runs list, usage charts and navigation fill the rest of the page. '
      + 'x'.repeat(120);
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
if (typeof Deno !== 'undefined') Deno.exit(failures ? 1 : 0);
else process.exit(failures ? 1 : 0);
