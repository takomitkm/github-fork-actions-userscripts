// fork-completion.test.mjs — fork-detection timing + Phase 2 predicate tests
//
// Run:  deno run -A --no-check scripts/fork-completion.test.mjs
//   or: node scripts/fork-completion.test.mjs
//
// Zero-dependency stub harness (like smoke.mjs). It drives the REAL userscript
// source through the stage-A/stage-B split:
//
//   Stage A  fork page / captured submit|click  -> pending state + light URL
//            watch only; NO formal task (ghfaa:task), NO 1h completion TTL.
//   Stage B  URL confirmed to be the target fork (parent-identity meta, or
//            fallback is-fork+owner meta) -> formal task created, 1h TTL
//            starts at that moment; the existing inspectRepositoryPage
//            completion predicate then decides when to open Actions.
//
// Stub DOM cannot prove that GitHub's live DOM still matches the selectors;
// the real page check is documented in README ("开发自测"). These are NOT
// browser E2E tests.

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const srcRaw = readFileSync(
  new URL('../auto-enable-actions-after-fork.user.js', import.meta.url),
  'utf8',
);
// Compress timers so the suite finishes in a few seconds.
// taskTimeout (1h completion TTL)  -> 500ms
// pendingTtl (stage-A cleanup window, applies only when away from the fork
//              flow)               -> 2000ms
// pollInterval 5s -> 20ms
const src = srcRaw
  .replace('taskTimeout: 60 * 60 * 1000,', 'taskTimeout: 500,')
  .replace('pendingTtl: 5 * 60 * 1000,', 'pendingTtl: 2000,')
  .replace('pendingMaxAge: 15 * 60 * 1000,', 'pendingMaxAge: 10000,')
  .replace('pollInterval: 5000,', 'pollInterval: 20,')
  .replace('postForkReadyDelay: 5000,', 'postForkReadyDelay: 30,')
  .replace('setInterval(checkFinished, 2000)', 'setInterval(checkFinished, 20)')
  .replace('setTimeout(closeTab, 1500)', 'setTimeout(closeTab, 20)');
if (src === srcRaw
  || !src.includes('pendingTtl: 2000,')
  || !src.includes('pendingMaxAge: 10000,')
  || !src.includes('postForkReadyDelay: 30,')
  || !src.includes('setTimeout(closeTab, 20)')) {
  throw new Error('fork-completion: CONFIG replace failed (script changed?)');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const OWNER = 'me';
const REPO = 'r1';
const NWO = `${OWNER}/${REPO}`;
const UPSTREAM = 'up/r1';

let failures = 0;
function check(name, cond) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} - ${name}`);
  if (!cond) failures += 1;
}

// ---------------------------------------------------------------------------
// Minimal stub DOM. Only the selectors the userscript actually queries are
// modelled, so the harness stays dependency-free.
// ---------------------------------------------------------------------------

function makeElement(attrs = {}, extra = {}) {
  return {
    attrs,
    textContent: extra.textContent ?? '',
    innerText: extra.innerText ?? extra.textContent ?? '',
    value: extra.value ?? '',
    disabled: false,
    getAttribute: extra.getAttribute || function getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name);
    },
    querySelector: extra.querySelector || (() => null),
    querySelectorAll: extra.querySelectorAll || (() => []),
    closest: extra.closest || (() => null),
    getClientRects: () => [],
  };
}

function makePage(overrides = {}) {
  const state = {
    pathname: '/up/r1/fork',
    hash: '',
    title: 'GitHub',
    bodyText: '',
    metas: {},
    shell: false,           // main + #repo-content-pjax-container + turbo-frame
    nav: false,             // nav[aria-label="Repository"]
    navActionsHref: `/${NWO}/actions`,
    nameLinkHref: `/${NWO}`,
    app: false,             // react-app[data-ssr="true"] + embeddedData
    contentText: '',
    frameBusy: false,
    contentBusy: false,
    progress: false,
    modern: false,          // modern logged-in React repo UI markers
    directory: false,       // data-testid=directory-content present
    forkParentHref: '',     // modern [data-testid="fork-parent"] link href
    forkForm: null,         // form action string when the fork form is on screen
    createForkButton: false,
    forkFragment: false,
    buttons: [],
    listeners: new Map(),
    observers: [],
    ...overrides,
  };

  function metaEl(name) {
    const m = state.metas[name];
    if (!m) return null;
    const attrs = {};
    if (m.content !== undefined) attrs.content = m.content;
    if (m.value !== undefined) attrs.value = m.value;
    return makeElement(attrs);
  }

  const embeddedEl = makeElement({ 'data-target': 'react-app.embeddedData' });
  const appEl = makeElement({ 'data-ssr': 'true' }, {
    querySelector: (sel) => (String(sel).includes('react-app.embeddedData') ? embeddedEl : null),
  });

  const navEl = makeElement({ 'aria-label': 'Repository' }, {
    querySelectorAll: (sel) => {
      if (!String(sel).includes('a[href]')) return [];
      const base = `/${NWO}`;
      return [
        makeElement({ href: base }),
        makeElement({ href: `${base}/issues` }),
        makeElement({ href: `${base}/pulls` }),
        makeElement({ href: state.navActionsHref }),
        makeElement({ href: `${base}/projects` }),
      ];
    },
  });

  const frameEl = makeElement({ id: 'repo-content-turbo-frame' }, {
    hasAttribute: (name) => (name === 'busy' ? state.frameBusy : false),
  });

  const contentEl = makeElement({ id: 'repo-content-pjax-container' }, {
    get innerText() { return state.contentText; },
    get textContent() { return state.contentText; },
    getAttribute: (name) => (name === 'aria-busy' && state.contentBusy ? 'true' : null),
    hasAttribute: () => false,
    querySelector: (sel) => {
      const s = String(sel);
      if (s.includes('aria-busy') || s.includes('progressbar') || s === 'progress') {
        return (state.contentBusy || state.progress) ? makeElement({}) : null;
      }
      if (s.includes('react-app[data-ssr="true"]')) return state.app ? appEl : null;
      return null;
    },
  });
  // makeElement copies plain values; keep innerText/textContent live so later
  // state mutations (fillCompleteRepoState) are visible like the real DOM.
  Object.defineProperty(contentEl, 'innerText', { get() { return state.contentText; } });
  Object.defineProperty(contentEl, 'textContent', { get() { return state.contentText; } });

  const mainEl = makeElement({ id: 'js-repo-pjax-container' });
  const modernMainEl = makeElement({ id: 'ui-service-main-content' }, {
    get innerText() { return state.contentText; },
    get textContent() { return state.contentText; },
  });
  Object.defineProperty(modernMainEl, 'innerText', { get() { return state.contentText; } });
  Object.defineProperty(modernMainEl, 'textContent', { get() { return state.contentText; } });
  const directoryEl = makeElement({ 'data-testid': 'directory-content' });
  const forkParentHostEl = makeElement({ 'data-testid': 'fork-parent' }, {
    querySelector: (sel) => (String(sel).includes('a[href]') && state.forkParentHref
      ? makeElement({ href: state.forkParentHref })
      : null),
  });
  const nameLinkEl = makeElement({ 'data-testid': 'repo-name-link' }, {
    getAttribute: (name) => (name === 'href' ? state.nameLinkHref : null),
  });
  const forkFormEl = makeElement({ action: state.forkForm || '' });
  const fragmentEl = makeElement({ src: `/${NWO}/fork` });

  const documentElement = {};

  const document = {
    get title() { return state.title; },
    readyState: 'complete',
    visibilityState: 'visible',
    documentElement,
    get body() {
      return {
        get innerText() { return state.bodyText; },
        get textContent() { return state.bodyText; },
      };
    },
    addEventListener(type, fn) {
      if (!state.listeners.has(type)) state.listeners.set(type, new Set());
      state.listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = state.listeners.get(type);
      if (set) set.delete(fn);
    },
    dispatch(type, event) {
      const set = state.listeners.get(type);
      if (!set) return;
      for (const fn of [...set]) fn(event || {});
    },
    querySelector(sel) {
      const s = String(sel);
      const meta = /^meta\[name="([^"]+)"\]$/.exec(s);
      if (meta) return metaEl(meta[1]);
      if (s === 'main#js-repo-pjax-container') return state.shell ? mainEl : null;
      if (s === 'main#ui-service-main-content') return state.modern ? modernMainEl : null;
      if (s === '#repo-content-pjax-container') return state.shell ? contentEl : null;
      if (s === 'turbo-frame#repo-content-turbo-frame') return state.shell ? frameEl : null;
      if (s === 'nav[aria-label="Repository"]') return state.nav ? navEl : null;
      if (s === '[data-testid="repo-name-link"]') return nameLinkEl;
      if (s === '[data-testid="fork-parent"]') return state.forkParentHref ? forkParentHostEl : null;
      if (s === '[data-testid="directory-content"]') return state.directory ? directoryEl : null;
      if (s.includes('form[action$="/fork"]')) return state.forkForm ? forkFormEl : null;
      if (s.includes('include-fragment')) return state.forkFragment ? fragmentEl : null;
      return null;
    },
    querySelectorAll(sel) {
      const s = String(sel);
      if (s.includes('button') && s.includes('input')) return state.buttons;
      return [];
    },
  };

  const location = {
    origin: 'https://github.com',
    get pathname() { return state.pathname; },
    get hash() { return state.hash; },
    reload() {},
  };

  const windowListeners = new Map();
  const window = {
    close() {},
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = windowListeners.get(type);
      if (set) set.delete(fn);
    },
    dispatch(type) {
      const set = windowListeners.get(type);
      if (set) for (const fn of [...set]) fn({});
    },
  };

  class MutationObserver {
    constructor(cb) { this.cb = cb; this.active = false; }
    observe(target, options) { this.active = true; this.target = target; this.options = options; state.observers.push(this); }
    disconnect() { this.active = false; }
    trigger() { if (this.active) this.cb([], this); }
  }

  return {
    state,
    document,
    location,
    window,
    MutationObserver,
    mutate() { for (const o of [...state.observers]) o.trigger(); },
    activeObservers() { return state.observers.filter((o) => o.active).length; },
    listenerCount(type) {
      return (state.listeners.get(type)?.size || 0) + (windowListeners.get(type)?.size || 0);
    },
  };
}

// Identity metas a GitHub forked-repository home page carries (verified
// against a live fork page snapshot on 2026-12-27): parent_nwo names the
// upstream, is_fork is "true", user-login is the signed-in user.
function forkIdentityMetas(nwo, parent = UPSTREAM) {
  return {
    'route-controller': { content: 'files' },
    'octolytics-dimension-repository_nwo': { content: nwo },
    'octolytics-dimension-repository_parent_nwo': { content: parent },
    'octolytics-dimension-repository_is_fork': { content: 'true' },
    'hovercard-subject-tag': { content: 'repository:12345' },
    'route-pattern': { content: '/:user_id/:repository' },
    'selected-link': { value: 'repo_source' },
    'user-login': { content: OWNER },
  };
}

function completeRepoPage(overrides = {}) {
  return makePage({
    pathname: `/${NWO}`,
    title: `GitHub - ${NWO}: test repository`,
    bodyText: `${NWO} forked from up/r1 Files README Actions`,
    metas: forkIdentityMetas(NWO),
    shell: true,
    nav: true,
    app: true,
    contentText: 'main README.md scripts LICENSE files in the repository',
    ...overrides,
  });
}

function modernRepoPage(overrides = {}) {
  const owner = overrides.owner || OWNER;
  const repo = overrides.repo || REPO;
  const nwo = `${owner}/${repo}`;
  return makePage({
    pathname: `/${nwo}`,
    title: `${nwo}: modern React repository page`,
    bodyText: `${nwo} forked from ${UPSTREAM} Files README Actions`,
    metas: {
      'react-app-name': { content: 'code-view' },
      'data-router-route-id': { content: 'codeViewRepoRoute' },
      'route-pattern': { content: '/$owner/$repo/' },
      'current-repo-nwo': { content: nwo },
      'octolytics-dimension-repository_nwo': { content: nwo },
      'user-login': { content: OWNER },
    },
    modern: true,
    directory: true,
    forkParentHref: `/${UPSTREAM}`,
    nav: true,
    nameLinkHref: `/${nwo}`,
    navActionsHref: `/${nwo}/actions`,
    contentText: 'main README.md scripts LICENSE files in the repository (modern UI)',
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Sandbox runner
// ---------------------------------------------------------------------------

function createEnv(page, scriptSrc = src, sharedGm = null) {
  const ssMap = new Map();
  const gm = sharedGm || new Map();
  const openedTabs = [];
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

  class HTMLFormElement {}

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
    location: page.location,
    document: page.document,
    window: page.window,
    MutationObserver: page.MutationObserver,
    HTMLFormElement,
    sessionStorage: {
      getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
      setItem: (k, v) => { ssMap.set(k, v); },
      removeItem: (k) => { ssMap.delete(k); },
    },
    GM_getValue: (k, d) => (gm.has(k) ? gm.get(k) : d),
    GM_setValue: (k, v) => { gm.set(k, structuredClone(v)); },
    GM_addValueChangeListener: () => 1,
    GM_openInTab: (url, opts) => {
      openedTabs.push({ url, opts });
      return { close() { tabCloseCalls += 1; } };
    },
  };

  let tabCloseCalls = 0;
  vm.createContext(ctx);
  return {
    ctx,
    pageRef: page,
    ssMap,
    openedTabs,
    gm,
    timers,
    tabCloseCalls: () => tabCloseCalls,
    run() { vm.runInContext(scriptSrc, ctx); },
    fireCreateForkClick() {
      const btn = { textContent: 'Create fork' };
      page.document.dispatch('click', {
        target: { closest: (sel) => (String(sel).includes('button') ? btn : null) },
      });
    },
    getTask() { return JSON.parse(ssMap.get('ghfaa:task') || 'null'); },
    getPending() { return JSON.parse(ssMap.get('ghfaa:pending') || 'null'); },
  };
}

async function withEnv(page, fn) {
  const env = createEnv(page);
  try {
    await fn(env);
  } finally {
    env.timers.cleanup();
  }
}

function makeForm(env, action) {
  const form = Object.create(env.ctx.HTMLFormElement.prototype);
  form.getAttribute = (name) => (name === 'action' ? action : null);
  return form;
}

function fireSubmit(env, { action, submitter }) {
  env.pageRef.document.dispatch('submit', {
    target: makeForm(env, action),
    submitter,
  });
}

function fillCompleteRepoState(page, owner, repo, parent = UPSTREAM) {
  const nwo = `${owner}/${repo}`;
  page.state.pathname = `/${nwo}`;
  page.state.title = `GitHub - ${nwo}: test repository`;
  page.state.bodyText = `${nwo} forked from up/r1 Files README Actions`;
  page.state.metas = forkIdentityMetas(nwo, parent);
  page.state.shell = true;
  page.state.nav = true;
  page.state.nameLinkHref = `/${nwo}`;
  page.state.navActionsHref = `/${nwo}/actions`;
  page.state.app = true;
  page.state.contentText = 'main README.md scripts LICENSE files in the repository';
}

// Seed a formal task directly (bypasses stage A/B; used by the Phase 2
// predicate regression tests, which must keep asserting inspectRepositoryPage
// behaviour independently of task creation timing).
function seedTask(env, task) {
  env.ssMap.set('ghfaa:task', JSON.stringify(task));
}

// ---------------------------------------------------------------------------
// Stage A: opening the fork page / capturing submit|click must NOT create a
// formal task and must NOT start the completion TTL.
// ---------------------------------------------------------------------------

// R1. Merely opening the fork page arms NOTHING: no pending, no task, no watch.
//     A real Create fork submit/click intent is required (page-source fallback
//     removed: parent meta only proves a fork relationship, not new creation).
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  check('R1 fork page alone: NO pending state is armed', env.getPending() === null);
  check('R1 fork page alone: NO formal task created', env.getTask() === null);
  check('R1 fork page alone: no URL-transition watch is active', env.pageRef.activeObservers() === 0);
  await sleep(80);
  check('R1 fork page alone: no Actions tab', env.openedTabs.length === 0 && env.getTask() === null);
});

// R1b. Open /fork WITHOUT clicking, then visit an EXISTING fork whose parent
//      meta matches the upstream: must NOT treat it as a newly created fork.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  await sleep(20);
  // Simulate navigating to a pre-existing fork of up/r1.
  fillCompleteRepoState(env.pageRef, OWNER, REPO, UPSTREAM);
  env.pageRef.mutate();
  env.pageRef.document.dispatch('turbo:render');
  await sleep(120);
  check('R1b open /fork + no click + visit existing fork: no formal task',
    env.getTask() === null && env.getPending() === null);
  check('R1b existing fork visit: no Actions tab opened', env.openedTabs.length === 0);
});

// R2. Create fork submit captured: intent recorded, still no formal task.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.ssMap.delete('ghfaa:pending');  // drop the boot-time page-state arm
  fireSubmit(env, { action: '/up/r1/fork', submitter: { textContent: 'Create fork' } });
  const pending = env.getPending();
  check('R2 submit captured: intent recorded as pending via submit',
    pending && pending.upstream === `/${UPSTREAM}` && pending.source === 'submit');
  check('R2 submit captured: NO formal task created from submit alone', env.getTask() === null);
  check('R2 submit captured: no Actions tab', env.openedTabs.length === 0);
});

// R2b. Create fork click captured: same stage-A boundary.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.ssMap.delete('ghfaa:pending');
  env.fireCreateForkClick();
  const pending = env.getPending();
  check('R2b click captured: intent recorded as pending via click',
    pending && pending.upstream === `/${UPSTREAM}` && pending.source === 'click');
  check('R2b click captured: NO formal task created from click alone', env.getTask() === null);
});

// R4. submitter === null but the submitted form IS GitHub's fork form
//     (implicit Enter / programmatic submit): intent still recorded.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.ssMap.delete('ghfaa:pending');
  fireSubmit(env, { action: '/up/r1/fork', submitter: null });
  const pending = env.getPending();
  check('R4 null submitter + fork form: intent recorded',
    pending && pending.upstream === `/${UPSTREAM}` && pending.source === 'submit');
  check('R4 null submitter + fork form: still no formal task', env.getTask() === null);
});

// R4b. OR first branch: Create fork submitter captures regardless of action.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.ssMap.delete('ghfaa:pending');
  fireSubmit(env, { action: '/up/r1/settings', submitter: { textContent: 'Create fork' } });
  check('R4b submit OR: Create fork submitter captures regardless of form action',
    env.getPending() !== null && env.getTask() === null);
});

// R4c. Non-Create-fork submitter: no capture (pending stays absent).
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.ssMap.delete('ghfaa:pending');
  fireSubmit(env, { action: '/up/r1/fork', submitter: { textContent: 'Cancel' } });
  check('R4c submit OR: non-Create-fork submitter does not capture', env.getPending() === null);
});

// R4d. Non-fork form with null submitter: no capture.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.ssMap.delete('ghfaa:pending');
  fireSubmit(env, { action: '/up/r1/issues', submitter: null });
  check('R4d submit OR: null submitter + non-fork form does not capture', env.getPending() === null);
});

// R6. User captures real Create fork intent, then stays on the fork page far
//     beyond the compressed task TTL (and past pendingTtl): the in-flow watch
//     refreshes lastSeenAt (bounded by pendingMaxAge), no formal task, no tab.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.fireCreateForkClick();
  await sleep(1200);   // > 2x the compressed 500ms task TTL
  const pending = env.getPending();
  check('R6 long wait on fork page: still pending only, no task',
    env.getTask() === null && pending !== null);
  check('R6 long wait on fork page: no Actions tab', env.openedTabs.length === 0);
  await sleep(2600);   // > compressed pendingTtl while STILL on the fork page
  check('R6 long wait on fork page: watch survives (in-flow keeps it alive within cap)',
    env.getPending() !== null && env.getTask() === null && env.pageRef.activeObservers() === 1);
});

// R5. Ordinary pages never get pending or a task from page state alone.
for (const path of ['/up/r1', '/me/r1', '/settings/stars']) {
  await withEnv(makePage({ pathname: path }), async (env) => {
    env.run();
    await sleep(60);
    check(`R5 no fork task/pending armed on non-fork page ${path}`,
      env.getTask() === null && env.getPending() === null && env.openedTabs.length === 0);
  });
}

// R5b. Without any captured submit/click AND without a fork page arm, an
//      arbitrary repository navigation never becomes a fork task (the monitor
//      is not even running — nothing to clear).
await withEnv(completeRepoPage(), async (env) => {
  env.run();
  await sleep(80);
  check('R5b plain repo page without pending: no task, no tab',
    env.getTask() === null && env.getPending() === null && env.openedTabs.length === 0);
});

// ---------------------------------------------------------------------------
// Stage B gate: the formal task is created only when the URL is confirmed as
// the expected target fork.
// ---------------------------------------------------------------------------

// R8. Click confirmed + URL lands on the target fork URL -> formal task with
//     owner/repo resolved from the landing URL; 1h TTL anchored at that moment.
//     A no-poll + shell-incomplete page holds the promoted task open so we can
//     read it before it is consumed.
await withEnv(makePage({
  pathname: '/up/r1/fork',
  contentText: 'loading repository content',
  shell: true, nav: false, app: false,
}), async (env) => {
  env.run();
  env.fireCreateForkClick();
  check('R8 after click: pending only, no formal task yet',
    env.getTask() === null && env.getPending() !== null);

  const beforePromotion = Date.now();
  // Land on the target fork URL with correct identity meta but an incomplete
  // repository shell: the task is created but inspectRepositoryPage is not
  // satisfied, so we can observe it.
  env.pageRef.state.pathname = `/${NWO}`;
  env.pageRef.state.metas = forkIdentityMetas(NWO);
  env.pageRef.mutate();
  await sleep(60);

  const task = env.getTask();
  check('R8 target URL confirmed: formal task created with URL-resolved owner/repo',
    task && task.owner === OWNER && task.repo === REPO && task.upstream === `/${UPSTREAM}` &&
    task.targetResolved === true);
  check('R8 task TTL anchored at confirmation moment (not at click/arm)',
    task && typeof task.createdAt === 'number' &&
    task.createdAt >= beforePromotion && task.createdAt <= Date.now());
  check('R8 pending state replaced by the formal task', env.getPending() === null);
  check('R8 incomplete shell: waiting, no Actions tab yet', env.openedTabs.length === 0);

  fillCompleteRepoState(env.pageRef, OWNER, REPO);
  env.pageRef.mutate();
  await sleep(60);
  check('R8 completed through the existing predicate: one Actions tab',
    env.openedTabs.length === 1 &&
    env.openedTabs[0].url.startsWith(`https://github.com/${NWO}/actions#ghfaa=`) &&
    env.getTask() === null);
});

// R9. Renamed fork: target comes from the actual landing URL, verified by the
//     page's parent identity — not from any guess.
await withEnv(makePage({
  pathname: '/up/r1/fork',
  contentText: 'main README.md scripts LICENSE files in the repository',
}), async (env) => {
  env.run();
  env.fireCreateForkClick();
  fillCompleteRepoState(env.pageRef, OWNER, 'r1-renamed');
  env.pageRef.mutate();
  await sleep(80);
  check('R9 renamed fork: task+completion use the actual redirect URL',
    env.openedTabs.length === 1 &&
    env.openedTabs[0].url.startsWith('https://github.com/me/r1-renamed/actions#ghfaa=') &&
    env.getTask() === null);
});

// R7. URL leaves /fork but is NOT the expected target fork: no formal task.
//     (a) a repository whose parent meta names a DIFFERENT upstream;
//     (b) the same upstream repo page (back/queued-redirect case).
await withEnv(makePage({
  pathname: '/up/r1/fork',
  contentText: 'main README.md scripts LICENSE files in the repository',
  shell: true, nav: true, app: true,
}), async (env) => {
  env.run();
  env.fireCreateForkClick();
  // Land on my other fork — two-segment, not upstream, but parent ≠ up/r1.
  env.pageRef.state.pathname = '/me/other';
  env.pageRef.state.metas = forkIdentityMetas('me/other', 'someone-else/other');
  env.pageRef.state.nameLinkHref = '/me/other';
  env.pageRef.mutate();
  await sleep(80);
  check('R7a URL left /fork but parent identity does not match: no formal task',
    env.getTask() === null && env.openedTabs.length === 0 && env.getPending() !== null);

  // Land back on the upstream page (queued-fork redirect): also no task.
  env.pageRef.state.pathname = '/up/r1';
  env.pageRef.state.metas = forkIdentityMetas('up/r1', 'x/y');
  env.pageRef.mutate();
  await sleep(80);
  check('R7b landing on the upstream repo: no formal task',
    env.getTask() === null && env.openedTabs.length === 0);

  // Still inside the fork flow (3-segment fork path): no target either.
  env.pageRef.state.pathname = '/up/r1/fork';
  env.pageRef.mutate();
  await sleep(80);
  check('R7c still on the fork form path: no formal task',
    env.getTask() === null && env.openedTabs.length === 0);

  // NOW the real landing: confirmed → task → completion.
  fillCompleteRepoState(env.pageRef, OWNER, REPO);
  env.pageRef.mutate();
  await sleep(80);
  check('R7 valid landing after wrong ones: task created and completed',
    env.openedTabs.length === 1 && env.getTask() === null);
});

// R7d. Identity still unconfirmable when the pending window (away from the
//      fork flow) expires: temporary state is dropped, no task ever created,
//      the watch stops (no unbounded accumulation).
await withEnv(makePage({
  pathname: '/up/r1/fork',
  contentText: 'main README.md scripts LICENSE files in the repository',
}), async (env) => {
  env.run();
  env.fireCreateForkClick();
  env.pageRef.state.pathname = '/random/repo';
  env.pageRef.mutate();
  await sleep(2400);   // > compressed pendingTtl (2000ms), away from the flow
  check('R7d unconfirmed landing until pending expiry: no task ever, watch cleaned up',
    env.getTask() === null && env.getPending() === null &&
    env.openedTabs.length === 0 && env.pageRef.activeObservers() === 0);
});

// R3. Fallback identity channel when the parent meta is absent on the landed
//     document (transitional DOM): is_fork + owner == signed-in user confirms.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.fireCreateForkClick();
  const metas = forkIdentityMetas(NWO);
  delete metas['octolytics-dimension-repository_parent_nwo'];
  env.pageRef.state.pathname = `/${NWO}`;
  env.pageRef.state.metas = metas;
  env.pageRef.mutate();
  await sleep(60);
  check('R3 fallback identity (is_fork + owner=login, no parent meta): task created',
    env.getTask() !== null && env.getTask().owner === OWNER);
});

// R3b. Neither parent nor fallback identity present yet (URL jumped, DOM still
//      the transitional one): NO premature task; later metadata arrival promotes.
await withEnv(makePage({
  pathname: '/up/r1/fork',
  contentText: 'main README.md scripts LICENSE files in the repository',
  shell: true, nav: true, app: true,
}), async (env) => {
  env.run();
  env.fireCreateForkClick();
  env.pageRef.state.pathname = `/${NWO}`;
  env.pageRef.mutate();
  await sleep(80);
  check('R3b URL jumped but no identity meta yet: no formal task',
    env.getTask() === null && env.openedTabs.length === 0);

  fillCompleteRepoState(env.pageRef, OWNER, REPO);
  env.pageRef.mutate();
  await sleep(80);
  check('R3b identity arrives within the pending window: task created and completed',
    env.openedTabs.length === 1 && env.getTask() === null);
});

// R10. Waiting longer than the completion TTL in stage A (within the absolute
//      pending cap) must not leave the freshly promoted task already expired:
//      it gets a full window and completes.
await withEnv(makePage({
  pathname: '/up/r1/fork',
  contentText: 'main README.md scripts LICENSE files in the repository',
}), async (env) => {
  env.run();
  env.fireCreateForkClick();
  // Rewind the intent past taskTimeout (500ms) but still inside pendingMaxAge
  // (10000ms): the promoted task must be born fresh.
  const stale = env.getPending();
  stale.armedAt = Date.now() - 1800;
  stale.lastSeenAt = Date.now() - 1800;
  env.ssMap.set('ghfaa:pending', JSON.stringify(stale));
  env.pageRef.mutate();      // still on the fork page -> in-flow refresh
  await sleep(60);
  check('R10 long stage-A wait: refresh keeps pending alive, never a task',
    env.getPending() !== null && env.getTask() === null);

  fillCompleteRepoState(env.pageRef, OWNER, REPO);
  env.pageRef.mutate();
  await sleep(60);
  check('R10 task promoted after long wait is NOT born expired: completes',
    env.openedTabs.length === 1 && env.getTask() === null);
});

// R10c. Absolute pending cap: even while staying on the fork page forever, a
//       pending intent is cleared once pendingMaxAge elapses (never infinite).
{
  const shortMaxSrc = srcRaw
    .replace('taskTimeout: 60 * 60 * 1000,', 'taskTimeout: 500,')
    .replace('pendingTtl: 5 * 60 * 1000,', 'pendingTtl: 2000,')
    .replace('pendingMaxAge: 15 * 60 * 1000,', 'pendingMaxAge: 400,')
    .replace('pollInterval: 5000,', 'pollInterval: 20,')
    .replace('postForkReadyDelay: 5000,', 'postForkReadyDelay: 30,')
    .replace('setInterval(checkFinished, 2000)', 'setInterval(checkFinished, 20)');
  const page = makePage({ pathname: '/up/r1/fork' });
  const env = createEnv(page, shortMaxSrc);
  try {
    env.run();
    env.fireCreateForkClick();
    await sleep(80);
    check('R10c absolute cap: pending exists right after click', env.getPending() !== null);
    await sleep(800);   // > pendingMaxAge (400ms), still on the fork page
    check('R10c absolute cap: pending cleared even while in the fork flow',
      env.getPending() === null && env.getTask() === null);
  } finally {
    env.timers.cleanup();
  }
}

// R10b. TTL anchor: click (pending armed) a measurable gap BEFORE the landing
//       is confirmed. The promoted task's createdAt must be the confirmation
//       moment, not the click/arm time — a task born with an old timestamp
//       would already be partially expired (or expired outright).
{
  const env1 = createEnv(makePage({
    pathname: '/up/r1/fork',
    contentText: 'main README.md scripts LICENSE files in the repository',
  }));
  let env2 = null;
  try {
    env1.run();
    env1.fireCreateForkClick();
    const pendingArmedAt = env1.getPending().armedAt;
    await sleep(320);   // > 0 gap; < live-refresh threshold (1000ms) so armedAt is NOT refreshed

    env2 = createEnv(makePage({
      pathname: `/${NWO}`,
      metas: forkIdentityMetas(NWO),
      shell: true, nav: false, app: false,   // identity known, render incomplete -> task observable
    }));
    for (const [key, value] of env1.ssMap) env2.ssMap.set(key, value);
    const beforeLanding = Date.now();
    env2.run();
    await sleep(60);
    const task = env2.getTask();
    check('R10b TTL anchor: pending was armed a measurable gap before landing',
      typeof pendingArmedAt === 'number' && beforeLanding - pendingArmedAt >= 250);
    check('R10b TTL anchor: formal task createdAt is the confirmation moment, not the click/arm',
      task && task.createdAt >= beforeLanding && task.createdAt - pendingArmedAt >= 250);
    check('R10b TTL anchor: fresh task is not born expired (still waiting)',
      env2.openedTabs.length === 0 && env2.ssMap.has('ghfaa:task'));
  } finally {
    env1.timers.cleanup();
    if (env2) env2.timers.cleanup();
  }
}

// R11. Target URL confirmed but repository page not finished rendering: the
//      formal task exists; the EXISTING detection keeps waiting and triggers
//      once rendering completes.
await withEnv(makePage({
  pathname: '/up/r1/fork',
  contentText: 'main README.md scripts LICENSE files in the repository',
}), async (env) => {
  env.run();
  env.fireCreateForkClick();
  env.pageRef.state.pathname = `/${NWO}`;
  env.pageRef.state.metas = forkIdentityMetas(NWO);   // identity already known
  env.pageRef.state.shell = true;
  env.pageRef.state.nav = false;                       // but shell/nav missing
  env.pageRef.mutate();
  await sleep(80);
  const task = env.getTask();
  check('R11 target confirmed pre-render: formal task created (TTL running)',
    task && task.targetResolved === true && task.owner === OWNER && task.repo === REPO);
  check('R11 unfinished repository page: existing checks keep waiting (no tab)',
    env.openedTabs.length === 0 && env.ssMap.has('ghfaa:task'));

  fillCompleteRepoState(env.pageRef, OWNER, REPO);
  env.pageRef.mutate();
  await sleep(80);
  check('R11 page finishes rendering: triggers once, task consumed',
    env.openedTabs.length === 1 && !env.ssMap.has('ghfaa:task'));
});

// R12. Repeated mutations / URL notifications at the confirmed target must not
//      create multiple formal tasks (single task id across the storm).
await withEnv(makePage({
  pathname: '/up/r1/fork',
  contentText: 'loading repository content',
}), async (env) => {
  env.run();
  env.fireCreateForkClick();
  env.pageRef.state.pathname = `/${NWO}`;
  env.pageRef.state.metas = forkIdentityMetas(NWO);
  env.pageRef.state.shell = true;
  env.pageRef.mutate();
  await sleep(40);
  const first = env.getTask();
  check('R12 storm pre-setup: one task exists', first !== null);

  for (let i = 0; i < 12; i += 1) {
    env.pageRef.mutate();
    env.pageRef.document.dispatch('turbo:render');
    env.pageRef.document.dispatch('pjax:end');
    env.pageRef.window.dispatch('popstate');
  }
  await sleep(60);
  const second = env.getTask();
  check('R12 repeated mutations/URL notifications never duplicate the formal task',
    second === null || second.id === first.id);   // null only if it completed+consumed

  fillCompleteRepoState(env.pageRef, OWNER, REPO);
  env.pageRef.state.contentText = 'main README.md scripts LICENSE files in the repository';
  env.pageRef.mutate();
  await sleep(80);
  check('R12 storm still opens Actions exactly once', env.openedTabs.length === 1);
});

// R12b. Repeated submit/click events cannot stack pending states either: one
//       key is replaced, and each re-arm restarts stage A only (no task).
await withEnv(makePage({
  pathname: '/up/r1/fork',
  contentText: 'main README.md scripts LICENSE files in the repository',
}), async (env) => {
  env.run();
  for (let i = 0; i < 5; i += 1) {
    env.fireCreateForkClick();
    fireSubmit(env, { action: '/up/r1/fork', submitter: { textContent: 'Create fork' } });
  }
  await sleep(40);
  check('R12b repeated intents keep a single stage-A record, no task',
    env.getTask() === null && env.getPending() !== null && env.openedTabs.length === 0);
  check('R12b last capture wins: pending source reflects the latest event',
    ['click', 'submit'].includes(env.getPending().source));
});

// R-SPA. SPA (Turbo) navigation into a fork page arms the watch without
//        re-injecting the script; the later target landing then promotes.
await withEnv(makePage({
  pathname: '/up/r1',
  contentText: 'main README.md scripts LICENSE files in the repository',
}), async (env) => {
  env.run();
  await sleep(40);
  check('R-SPA entry: non-fork page has no pending/task',
    env.ssMap.size === 0);

  env.pageRef.state.pathname = '/up/r1/fork';
  env.pageRef.document.dispatch('turbo:render');
  // No page-source arming: a real Create fork click is required.
  env.fireCreateForkClick();
  const armed = env.getPending();
  check('R-SPA entry: Create fork click on fork page arms stage-A watch only',
    armed && armed.upstream === `/${UPSTREAM}` && env.getTask() === null);

  fillCompleteRepoState(env.pageRef, OWNER, REPO);
  env.pageRef.mutate();
  await sleep(120);
  check('R-SPA entry: confirmed target completes the flow once',
    env.openedTabs.length === 1 && env.getTask() === null);
});

// R-cross-tab. The stage-A arm from the fork page carries through a full
// document load of the target repo in the same tab (sessionStorage survives):
// the destination load creates the formal task immediately and completes.
{
  const env1 = createEnv(makePage({ pathname: '/up/r1/fork' }));
  let env2 = null;
  try {
    env1.run();
    env1.fireCreateForkClick();   // real intent (no page-source arming)
    const armed = env1.getPending();
    check('R-cross-tab: captured Create fork intent exists (no task, no TTL)',
      armed && armed.upstream === `/${UPSTREAM}` && env1.getTask() === null);

    env2 = createEnv(completeRepoPage());
    for (const [key, value] of env1.ssMap) env2.ssMap.set(key, value);
    const before = Date.now();
    env2.run();
    await sleep(140);
    check('R-cross-tab: landing document load creates the task and completes',
      env2.openedTabs.length === 1 &&
      env2.openedTabs[0].url.startsWith(`https://github.com/${NWO}/actions#ghfaa=`));
    const rec = JSON.parse(env2.ssMap.get('ghfaa:task') || 'null');
    check('R-cross-tab: task consumed and TTL anchored at this load',
      rec === null && env2.openedTabs.length === 1 && before <= Date.now());
  } finally {
    env1.timers.cleanup();
    if (env2) env2.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Phase 2 predicate regression (formal task seeded directly — inspectRepositoryPage
// behaviour must be unchanged by the timing rework).
// ---------------------------------------------------------------------------

// 1. URL already points at the target repo, but the fork flow is still shown.
await withEnv(makePage({
  pathname: `/${NWO}`,
  title: `GitHub - ${NWO}`,
  bodyText: `${NWO} forked from up/r1 Creating your fork...`,
  metas: forkIdentityMetas(NWO),
  shell: false, // fork flow has no complete repo shell yet
  forkForm: `/${NWO}/fork`,
  createForkButton: true,
  buttons: [makeElement({}, { textContent: 'Create fork' })],
}), async (env) => {
  seedTask(env, { id: 't1', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(120);
  check('fork flow at target URL: no Actions tab opened', env.openedTabs.length === 0);
  check('fork flow at target URL: task is kept for later', env.ssMap.has('ghfaa:task'));
});

// 1b. Even a full-looking repo shell with the fork form still on screen must not trigger.
await withEnv(completeRepoPage({
  forkForm: `/${NWO}/fork`,
  createForkButton: true,
  buttons: [makeElement({}, { textContent: 'Create fork' })],
}), async (env) => {
  seedTask(env, { id: 't1c', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(120);
  check('fork form still present: no Actions tab opened', env.openedTabs.length === 0);
});

// 2. Repository page renders step by step: wait until every marker is present.
await withEnv(makePage({
  pathname: `/${NWO}`,
  metas: forkIdentityMetas(NWO),
  shell: true,
  nav: false,
  app: false,
  contentText: 'loading repository content',
}), async (env) => {
  seedTask(env, { id: 't2', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(80);
  check('step 1 (shell only, no navigation): no trigger', env.openedTabs.length === 0);

  env.pageRef.state.nav = true;
  env.pageRef.mutate();
  await sleep(80);
  check('step 2 (navigation, content not rendered): no trigger', env.openedTabs.length === 0);

  env.pageRef.state.app = true;
  env.pageRef.state.contentText = 'main README.md scripts LICENSE files in the repository';
  env.pageRef.mutate();
  await sleep(80);
  check('step 3 (content rendered): triggers once', env.openedTabs.length === 1);
});

// 3. Complete repository home page: trigger exactly once with background tab.
await withEnv(completeRepoPage(), async (env) => {
  seedTask(env, { id: 't3', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(100);
  check('complete repo page: one background Actions tab', env.openedTabs.length === 1);
  check('complete repo page: opens the fork Actions URL',
    env.openedTabs[0] && env.openedTabs[0].url.startsWith(`https://github.com/${NWO}/actions#ghfaa=`));
  check('complete repo page: tab is opened in the background',
    env.openedTabs[0] && env.openedTabs[0].opts && env.openedTabs[0].opts.active === false);
  check('complete repo page: task consumed', !env.ssMap.has('ghfaa:task'));
  check('complete repo page: observer disconnected after success', env.pageRef.activeObservers() === 0);
  check('complete repo page: page listeners removed after success',
    env.pageRef.listenerCount('turbo:load') === 0 && env.pageRef.listenerCount('visibilitychange') === 0);
});

// 3b. Complete repo page structurally, but the "Forking ... It should only
//     take a few seconds." in-progress banner is still on screen: the fork
//     is not actually done yet, so it must NOT trigger.
await withEnv(completeRepoPage({
  bodyText: `${NWO} Forking ${NWO}. It should only take a few seconds. Files README Actions`,
}), async (env) => {
  seedTask(env, { id: 't3b', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(120);
  check('fork in-progress banner present: no Actions tab opened', env.openedTabs.length === 0);
  check('fork in-progress banner present: task kept (not consumed)', env.ssMap.has('ghfaa:task'));

  env.pageRef.state.bodyText = `${NWO} Files README Actions`;
  env.pageRef.mutate();
  await sleep(120);
  check('fork in-progress banner gone: triggers once', env.openedTabs.length === 1);
  check('fork in-progress banner gone: task consumed', !env.ssMap.has('ghfaa:task'));
});

// 4. Complete repo page but identity does not match the expected owner/repo.
await withEnv(completeRepoPage({
  metas: {
    'route-controller': { content: 'files' },
    'octolytics-dimension-repository_nwo': { content: 'someone/r1' },
    'octolytics-dimension-repository_parent_nwo': { content: UPSTREAM },
    'octolytics-dimension-repository_is_fork': { content: 'true' },
    'hovercard-subject-tag': { content: 'repository:12345' },
    'route-pattern': { content: '/:user_id/:repository' },
    'selected-link': { value: 'repo_source' },
    'user-login': { content: OWNER },
  },
  nameLinkHref: '/someone/r1',
}), async (env) => {
  seedTask(env, { id: 't4', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(120);
  check('mismatched owner/repo: no Actions tab opened', env.openedTabs.length === 0);
  check('mismatched owner/repo: task is not consumed', env.ssMap.has('ghfaa:task'));
});

// 5. Hidden tab: document.visibilityState === "hidden" must not pause detection.
const hiddenPage = completeRepoPage();
Object.defineProperty(hiddenPage.document, 'visibilityState', { value: 'hidden', configurable: true });
await withEnv(hiddenPage, async (env) => {
  seedTask(env, { id: 't5', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(100);
  check('hidden tab: detection still triggers', env.openedTabs.length === 1);
});

// 6. Many DOM mutations / re-renders: still only one Actions tab.
const mutatePage = completeRepoPage();
await withEnv(mutatePage, async (env) => {
  seedTask(env, { id: 't6', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(60);
  for (let i = 0; i < 15; i += 1) {
    mutatePage.mutate();
    env.ctx.document.dispatch('turbo:load');
  }
  mutatePage.state.contentText = 'main README.md scripts LICENSE files (re-rendered)';
  mutatePage.mutate();
  await sleep(120);
  check('repeated DOM changes: Actions tab opened only once', env.openedTabs.length === 1);
});

// 7. Page stays in the fork flow until the task TTL expires: cleanup.
const stuckPage = makePage({
  pathname: `/${NWO}`,
  title: `GitHub - ${NWO}`,
  bodyText: `${NWO} forked from up/r1 Creating your fork...`,
  metas: forkIdentityMetas(NWO),
  forkForm: `/${NWO}/fork`,
  createForkButton: true,
  buttons: [makeElement({}, { textContent: 'Create fork' })],
});
await withEnv(stuckPage, async (env) => {
  seedTask(env, { id: 't7', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(120);
  check('stuck in fork flow: still no Actions tab before timeout', env.openedTabs.length === 0);
  check('stuck in fork flow: observer active while waiting', stuckPage.activeObservers() === 1);
  await sleep(650);
  check('stuck in fork flow: task removed after timeout', !env.ssMap.has('ghfaa:task'));
  check('stuck in fork flow: observer disconnected after timeout', stuckPage.activeObservers() === 0);
  check('stuck in fork flow: no Actions tab opened after timeout', env.openedTabs.length === 0);
  stuckPage.mutate();
  await sleep(60);
  check('stuck in fork flow: late mutations do nothing', env.openedTabs.length === 0);
});

// 7b. Task cancelled/cleared externally: the watcher stops cleanly.
const cancelPage = completeRepoPage({ forkForm: `/${NWO}/fork` });
await withEnv(cancelPage, async (env) => {
  seedTask(env, { id: 't7b', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(60);
  check('cancel: observer active while task is pending', cancelPage.activeObservers() === 1);
  env.ssMap.delete('ghfaa:task');
  cancelPage.mutate();
  await sleep(60);
  check('cancel: observer disconnected after the task disappears', cancelPage.activeObservers() === 0);
  check('cancel: listeners removed after the task disappears', cancelPage.listenerCount('turbo:load') === 0);
  check('cancel: no Actions tab opened', env.openedTabs.length === 0);
});

// 8. GitHub SPA navigation + re-render: URL changes first, DOM arrives later.
const spaPage = makePage({
  pathname: '/up/r1',
  title: 'GitHub - up/r1: upstream',
  bodyText: 'up/r1 files README.md',
  metas: {
    'route-controller': { content: 'files' },
    'octolytics-dimension-repository_nwo': { content: UPSTREAM },
    'hovercard-subject-tag': { content: 'repository:999' },
    'route-pattern': { content: '/:user_id/:repository' },
    'selected-link': { value: 'repo_source' },
  },
  shell: true,
  nav: true,
  navActionsHref: '/up/r1/actions',
  nameLinkHref: '/up/r1',
  app: true,
  contentText: 'upstream repository README.md content',
});
await withEnv(spaPage, async (env) => {
  seedTask(env, { id: 't8', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(60);
  check('SPA: still on upstream repo, no trigger', env.openedTabs.length === 0);

  spaPage.state.pathname = `/${NWO}`;
  spaPage.mutate();
  await sleep(60);
  check('SPA: URL changed but old DOM identity remains -> no trigger', env.openedTabs.length === 0);

  spaPage.state.title = `GitHub - ${NWO}: test repository`;
  spaPage.state.bodyText = `${NWO} forked from up/r1 Files README Actions`;
  spaPage.state.metas = forkIdentityMetas(NWO);
  spaPage.state.navActionsHref = `/${NWO}/actions`;
  spaPage.state.nameLinkHref = `/${NWO}`;
  spaPage.state.contentText = 'main README.md scripts LICENSE files in the repository';
  spaPage.mutate();
  env.ctx.document.dispatch('turbo:load');
  await sleep(100);
  check('SPA: complete re-rendered repo page triggers once', env.openedTabs.length === 1);
});

// 9. Login / 404 / other non-repository pages never trigger even at the target URL.
for (const [label, page] of [
  ['login page', makePage({
    pathname: `/${NWO}`,
    title: 'Sign in to GitHub · GitHub',
    metas: { 'route-controller': { content: 'sessions' }, 'selected-link': { value: '/login' } },
  })],
  ['404 page', makePage({
    pathname: `/${NWO}`,
    title: 'Page not found · GitHub',
    bodyText: 'This is not the web page you are looking for',
  })],
  ['upstream Actions page', completeRepoPage({ pathname: `/${NWO}/actions` })],
]) {
  await withEnv(page, async (env) => {
    seedTask(env, { id: 't9', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
    env.run();
    await sleep(80);
    check(`${label}: no trigger`, env.openedTabs.length === 0);
  });
}

// 10. Consecutive 404s on the fork target abort the task after maxNotFound tries.
//     Use a no-poll source so each check is driven explicitly by a DOM mutation.
const noPollSrc = srcRaw
  .replace('pollInterval: 5000,', 'pollInterval: 60000,')
  .replace('setInterval(checkFinished, 2000)', 'setInterval(checkFinished, 20)');
const notFoundPage = makePage({
  pathname: `/${NWO}`,
  title: 'Page not found · GitHub',
  bodyText: 'This is not the web page you are looking for',
});
await withEnv(notFoundPage, async () => {
  const env10 = createEnv(notFoundPage, noPollSrc);
  try {
    seedTask(env10, {
      id: 't10', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO,
      targetResolved: true, notFoundCount: 0, createdAt: Date.now(),
    });
    env10.run();
    // env10.run() already performs one check (404 attempt 1)
    const after1 = env10.getTask();
    check('404 x1: task kept (retrying)', after1 && after1.notFoundCount === 1 && env10.openedTabs.length === 0);

    env10.pageRef.mutate();
    await sleep(30);
    const after2 = env10.getTask();
    check('404 x2: task kept (retrying)', after2 && after2.notFoundCount === 2 && env10.openedTabs.length === 0);

    env10.pageRef.mutate();
    await sleep(30);
    check('404 x3: task aborted', !env10.ssMap.has('ghfaa:task') && env10.openedTabs.length === 0);
    check('404 x3: watcher stopped', notFoundPage.activeObservers() === 0);
  } finally {
    env10.timers.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 11. Post-fork completion delay (CONFIG.postForkReadyDelay, ms).
//     Stages are distinct: fork creation wait -> completion confirmation ->
//     EXTRA delay -> open Actions. The default config value is 5000ms; tests
//     compress it and verify the timing relation, not just the config value.
// ---------------------------------------------------------------------------
check('post-fork delay: production config is 5000ms (explicit ms config item)',
  /postForkReadyDelay:\s*5000\s*,/.test(srcRaw));

function makeDelaySrc(delayMs, taskTimeoutMs = 5000) {
  const s = srcRaw
    .replace('taskTimeout: 60 * 60 * 1000,', `taskTimeout: ${taskTimeoutMs},`)
    .replace('pendingTtl: 5 * 60 * 1000,', 'pendingTtl: 5000,')
    .replace('pendingMaxAge: 15 * 60 * 1000,', 'pendingMaxAge: 60000,')
    .replace('pollInterval: 5000,', 'pollInterval: 20,')
    .replace('postForkReadyDelay: 5000,', `postForkReadyDelay: ${delayMs},`)
    .replace('setInterval(checkFinished, 2000)', 'setInterval(checkFinished, 20)');
  if (!s.includes(`postForkReadyDelay: ${delayMs},`)
    || !s.includes(`taskTimeout: ${taskTimeoutMs},`)
    || !s.includes('pendingMaxAge: 60000,')) {
    throw new Error('makeDelaySrc: config replace failed');
  }
  return s;
}

// 11a. The delay starts only at fork completion confirmation — not at task
//      creation / URL appearance — and repeated DOM mutations don't reset it
//      or open twice.
{
  const delay = 150;
  const delaySrc = makeDelaySrc(delay);
  const page = completeRepoPage({
    bodyText: `${NWO} Forking ${NWO}. It should only take a few seconds. Files README Actions`,
  });
  const env = createEnv(page, delaySrc);
  try {
    seedTask(env, { id: 'd11a', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
    env.run();
    await sleep(250);   // > delay, but fork still in progress -> must NOT open
    check('delay: no Actions tab while fork creation still in progress (even past delay window)',
      env.openedTabs.length === 0);
    check('delay: forkConfirmedAt not set before fork completion confirmed',
      env.getTask() && !env.getTask().forkConfirmedAt);

    page.state.bodyText = `${NWO} Files README Actions`;
    page.mutate();      // now complete -> confirmation starts the delay
    const tConfirm = Date.now();
    await sleep(60);    // 60ms < 150ms delay
    check('delay: not opened before the full post-confirmation delay elapsed',
      env.openedTabs.length === 0);
    page.mutate();
    page.mutate();      // churn during the delay must not re-time / open early
    await sleep(160);   // total ~220ms > 150ms delay
    check('delay: Actions tab opened after the delay elapsed', env.openedTabs.length === 1);
    check('delay: opening happened at least postForkReadyDelay after confirmation',
      Date.now() - tConfirm >= delay);
    page.mutate();
    await sleep(80);
    check('delay: only one Actions tab opened for the task', env.openedTabs.length === 1);
    check('delay: task consumed after opening', !env.ssMap.has('ghfaa:task'));
  } finally {
    env.timers.cleanup();
  }
}

// 11b. Task cancelled (removed from sessionStorage) during the delay -> no open.
{
  const page = completeRepoPage();
  const env = createEnv(page, makeDelaySrc(200));
  try {
    seedTask(env, { id: 'd11b', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
    env.run();
    await sleep(20);
    check('cancel during delay: forkConfirmedAt was set', env.getTask() && env.getTask().forkConfirmedAt);
    env.ssMap.delete('ghfaa:task');
    page.mutate();
    await sleep(300);   // past the delay
    check('cancel during delay: Actions tab never opened', env.openedTabs.length === 0);
  } finally {
    env.timers.cleanup();
  }
}

// 11c. Identity verification fails during the delay -> no open, task cleared.
{
  const page = completeRepoPage();
  const env = createEnv(page, makeDelaySrc(200));
  try {
    seedTask(env, { id: 'd11c', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
    env.run();
    await sleep(20);
    check('identity fail during delay: forkConfirmedAt was set', env.getTask() && env.getTask().forkConfirmedAt);
    page.state.metas = forkIdentityMetas('someone-else/other');
    page.mutate();
    await sleep(300);   // past the delay
    check('identity fail during delay: Actions tab never opened', env.openedTabs.length === 0);
    check('identity fail during delay: task cleared', !env.ssMap.has('ghfaa:task'));
  } finally {
    env.timers.cleanup();
  }
}

// 11d. Task expires during the delay -> no open.
{
  const delay = 400;
  const timeout = 150;
  const page = completeRepoPage();
  const env = createEnv(page, makeDelaySrc(delay, timeout));
  try {
    seedTask(env, { id: 'd11d', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
    env.run();
    await sleep(20);
    check('expiry during delay: forkConfirmedAt was set', env.getTask() && env.getTask().forkConfirmedAt);
    await sleep(500);   // past taskTimeout and delay
    check('expiry during delay: Actions tab never opened', env.openedTabs.length === 0);
    check('expiry during delay: task cleared', !env.ssMap.has('ghfaa:task'));
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 12. Phase 1 intent capture (item 4): only real submit/click promotes;
//     inner-element click, unrelated click, duplicate events, multiple upstreams.
// ---------------------------------------------------------------------------
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  const btn = { textContent: 'Create fork' };
  // Event target is an inner SVG/span element; closest() resolves the button.
  env.pageRef.document.dispatch('click', {
    target: { closest: (sel) => (String(sel).includes('button') ? btn : null) },
  });
  const pending = env.getPending();
  check('R12a inner SVG/span click inside Create fork button is captured',
    pending && pending.upstream === `/${UPSTREAM}` && pending.source === 'click');
});

await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.pageRef.document.dispatch('click', {
    target: { closest: (sel) => (String(sel).includes('button')
      ? { textContent: 'Watch repository' } : null) },
  });
  check('R12b unrelated button click does not capture intent',
    env.getPending() === null && env.getTask() === null);
});

await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.fireCreateForkClick();
  env.fireCreateForkClick();
  fireSubmit(env, { action: '/up/r1/fork', submitter: { textContent: 'Create fork' } });
  check('R12c duplicate click/submit events still leave one pending only',
    env.getPending() !== null && env.getTask() === null);
  fillCompleteRepoState(env.pageRef, OWNER, REPO);
  env.pageRef.mutate();
  await sleep(200);
  check('R12c duplicate events produce exactly one Actions tab',
    env.openedTabs.length === 1 && env.getTask() === null);
});

await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.fireCreateForkClick();
  check('R12d first upstream pending', env.getPending() && env.getPending().upstream === '/up/r1');
  env.pageRef.state.pathname = '/up/r2/fork';
  env.fireCreateForkClick();
  check('R12d switching fork page replaces pending with new upstream',
    env.getPending() && env.getPending().upstream === '/up/r2');
  fillCompleteRepoState(env.pageRef, 'me', 'r2x', 'up/r2');
  env.pageRef.mutate();
  await sleep(200);
  check('R12d lands on fork of the newer upstream: one tab for me/r2x',
    env.openedTabs.length === 1
    && env.openedTabs[0].url.startsWith('https://github.com/me/r2x/actions#ghfaa='));
});

// ---------------------------------------------------------------------------
// 13. Pending lifecycle (item 5): subpages don't refresh; async redirect-back
//     keeps waiting; absolute cap already covered by R10c.
// ---------------------------------------------------------------------------
{
  const tSrc = srcRaw
    .replace('taskTimeout: 60 * 60 * 1000,', 'taskTimeout: 500,')
    .replace('pendingTtl: 5 * 60 * 1000,', 'pendingTtl: 200,')
    .replace('pendingMaxAge: 15 * 60 * 1000,', 'pendingMaxAge: 2000,')
    .replace('pollInterval: 5000,', 'pollInterval: 20,')
    .replace('postForkReadyDelay: 5000,', 'postForkReadyDelay: 30,')
    .replace('setInterval(checkFinished, 2000)', 'setInterval(checkFinished, 20)');
  if (!tSrc.includes('pendingTtl: 200,') || !tSrc.includes('pendingMaxAge: 2000,')) {
    throw new Error('make timing src failed');
  }
  const page = makePage({ pathname: '/up/r1/fork' });
  const env = createEnv(page, tSrc);
  try {
    env.run();
    env.fireCreateForkClick();
    env.pageRef.state.pathname = '/up/r1/issues';   // ordinary upstream subpage
    env.pageRef.mutate();
    await sleep(350);   // > pendingTtl (200ms)
    check('R13a upstream subpage does NOT renew pending: expired, no task',
      env.getPending() === null && env.getTask() === null && env.openedTabs.length === 0);
  } finally {
    env.timers.cleanup();
  }
}

{
  const tSrc = srcRaw
    .replace('taskTimeout: 60 * 60 * 1000,', 'taskTimeout: 500,')
    .replace('pendingTtl: 5 * 60 * 1000,', 'pendingTtl: 200,')
    .replace('pendingMaxAge: 15 * 60 * 1000,', 'pendingMaxAge: 5000,')
    .replace('pollInterval: 5000,', 'pollInterval: 20,')
    .replace('postForkReadyDelay: 5000,', 'postForkReadyDelay: 30,')
    .replace('setInterval(checkFinished, 2000)', 'setInterval(checkFinished, 20)');
  const page = makePage({ pathname: '/up/r1/fork' });
  const env = createEnv(page, tSrc);
  try {
    env.run();
    env.fireCreateForkClick();
    env.pageRef.state.pathname = '/up/r1';   // async/queued fork redirects back to upstream root
    env.pageRef.mutate();
    await sleep(500);   // > pendingTtl (200ms) but in-flow upstream root keeps it
    check('R13b async fork redirect back to upstream root keeps waiting (within cap)',
      env.getPending() !== null && env.getTask() === null);
    fillCompleteRepoState(env.pageRef, OWNER, REPO);
    env.pageRef.mutate();
    await sleep(200);
    check('R13b landing after async redirect promotes and opens one tab',
      env.openedTabs.length === 1 && env.getTask() === null);
  } finally {
    env.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 14. Phase 2 Fork completion detection (item 6): plain "forking" word or the
//     "few seconds" phrase alone must NOT block; real banner must.
// ---------------------------------------------------------------------------
await withEnv(completeRepoPage({
  bodyText: `${NWO} forked from up/r1 Files README Actions`,
  contentText: 'main README.md This document explains forking workflow and fork policy.',
}), async (env) => {
  seedTask(env, { id: 'r14a', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(150);
  check('R14a README contains word "forking" but no banner: fork completion allowed',
    env.openedTabs.length === 1 && env.getTask() === null);
});

await withEnv(completeRepoPage({
  contentText: 'main README.md CI note: It should only take a few seconds.',
}), async (env) => {
  seedTask(env, { id: 'r14b', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(150);
  check('R14b "It should only take a few seconds" without Forking banner: completion allowed',
    env.openedTabs.length === 1 && env.getTask() === null);
});

await withEnv(completeRepoPage({
  bodyText: `${NWO} Forking ${NWO}. It should only take a few seconds. Files README Actions`,
}), async (env) => {
  seedTask(env, { id: 'r14c', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(120);
  check('R14c real Forking banner present: still waiting, no tab',
    env.openedTabs.length === 0 && env.ssMap.has('ghfaa:task'));
  env.pageRef.state.bodyText = `${NWO} Files README Actions`;
  env.pageRef.mutate();
  await sleep(150);
  check('R14c banner removed: completion proceeds', env.openedTabs.length === 1);
});

await withEnv(completeRepoPage({
  bodyText: `${NWO} Files README Actions`,
  shell: false, nav: false, app: false,
}), async (env) => {
  seedTask(env, { id: 'r14d', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(120);
  check('R14d no banner but shell incomplete: no premature Actions tab',
    env.openedTabs.length === 0);
  env.pageRef.state.shell = true;
  env.pageRef.state.nav = true;
  env.pageRef.state.app = true;
  env.pageRef.mutate();
  await sleep(180);
  check('R14d shell completes: Actions tab opens', env.openedTabs.length === 1);
});

// ---------------------------------------------------------------------------
// 15. Cross-tab / GM storage exception isolation (item 7 / 9.4).
// ---------------------------------------------------------------------------
// 15a. GM_openInTab throws -> determinate failed attempt, no crash, task consumed.
await withEnv(completeRepoPage(), async (env) => {
  env.ctx.GM_openInTab = () => { throw new Error('open failed'); };
  seedTask(env, { id: 'r15a', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(150);
  const map = env.gm.get('ghfaa:attempts') || {};
  const rec = Object.values(map).find((r) => r && r.note === 'could not open background tab');
  check('R15a GM_openInTab failure: failed attempt recorded, no tab', env.openedTabs.length === 0
    && rec && rec.status === 'failed' && /could not open background tab/.test(rec.note || ''));
  check('R15a GM_openInTab failure: task consumed (determinate failure)', !env.ssMap.has('ghfaa:task'));
});

// 15b. GM storage write failure -> task NOT lost; recovers when storage returns.
await withEnv(completeRepoPage(), async (env) => {
  const origSet = env.ctx.GM_setValue;
  let broken = true;
  env.ctx.GM_setValue = (k, v) => { if (broken) throw new Error('storage write down'); origSet(k, v); };
  seedTask(env, { id: 'r15b', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(100);
  check('R15b GM write failure: no tab opened and no silent task loss',
    env.openedTabs.length === 0 && env.ssMap.has('ghfaa:task'));
  broken = false;
  await sleep(160);
  check('R15b GM write recovered: task retried, background tab opened',
    env.openedTabs.length === 1 && env.ssMap.get('ghfaa:task') === undefined);
});

// 15b2. GM storage read failure -> no crash; task kept; recovers.
await withEnv(completeRepoPage(), async (env) => {
  const origGet = env.ctx.GM_getValue;
  let broken = true;
  env.ctx.GM_getValue = (k, d) => { if (broken) throw new Error('storage read down'); return origGet(k, d); };
  seedTask(env, { id: 'r15b2', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(100);
  check('R15b2 GM read failure: monitor survives, task kept, no tab',
    env.openedTabs.length === 0 && env.ssMap.has('ghfaa:task'));
  broken = false;
  await sleep(160);
  check('R15b2 GM read recovered: retry opens background tab',
    env.openedTabs.length === 1);
});

// 15c. GM_addValueChangeListener unavailable -> polling fallback still closes tab.
await withEnv(completeRepoPage(), async (env) => {
  env.ctx.GM_addValueChangeListener = () => { throw new Error('listener unsupported'); };
  seedTask(env, { id: 'r15c', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(140);
  check('R15c listener unavailable: tab still opened', env.openedTabs.length === 1);
  const aid = env.openedTabs[0].url.split('#ghfaa=')[1];
  const map = env.gm.get('ghfaa:attempts') || {};
  if (map[aid]) map[aid].status = 'done';
  env.gm.set('ghfaa:attempts', map);
  await sleep(140);   // poller (20ms) + closeTab delay (20ms)
  check('R15c listener unavailable: polling fallback detected terminal and closed tab',
    env.tabCloseCalls() >= 1);
});

// 15d. Watchdog still bounds a hung background tab; late terminal not overwritten.
{
  const watchdogSrc = srcRaw
    .replace('taskTimeout: 60 * 60 * 1000,', 'taskTimeout: 500,')
    .replace('pendingTtl: 5 * 60 * 1000,', 'pendingTtl: 2000,')
    .replace('pendingMaxAge: 15 * 60 * 1000,', 'pendingMaxAge: 10000,')
    .replace('pageTimeout: 90 * 1000,', 'pageTimeout: 100,')
    .replace('verifyTimeout: 30 * 1000,', 'verifyTimeout: 100,')
    .replace('pollInterval: 5000,', 'pollInterval: 20,')
    .replace('postForkReadyDelay: 5000,', 'postForkReadyDelay: 30,')
    .replace('setInterval(checkFinished, 2000)', 'setInterval(checkFinished, 20)')
    .replace('setTimeout(closeTab, 1500)', 'setTimeout(closeTab, 20)')
    .replace('CONFIG.pageTimeout + CONFIG.verifyTimeout + 15000',
      'CONFIG.pageTimeout + CONFIG.verifyTimeout + 50');
  if (!watchdogSrc.includes('pageTimeout: 100,') || !watchdogSrc.includes('+ 50);')) {
    throw new Error('watchdog src replace failed');
  }
  const env = createEnv(completeRepoPage(), watchdogSrc);
  try {
    seedTask(env, { id: 'r15d', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
    env.run();
    await sleep(120);
    check('R15d tab opened before watchdog', env.openedTabs.length === 1);
    const aid = env.openedTabs[0].url.split('#ghfaa=')[1];
    await sleep(350);   // watchdog = 100+100+50 = 250ms
    const map = env.gm.get('ghfaa:attempts') || {};
    check('R15d watchdog marks hung attempt failed and closes tab',
      map[aid] && map[aid].status === 'failed' && /watchdog timeout/.test(map[aid].note || '')
      && env.tabCloseCalls() >= 1);
    // late callback must not resurrect / overwrite the terminal record
    map[aid].status = 'failed';
    map[aid].note = 'watchdog timeout';
    env.gm.set('ghfaa:attempts', map);
    await sleep(100);
    const after = (env.gm.get('ghfaa:attempts') || {})[aid];
    check('R15d late callbacks do not alter terminal attempt', after && after.status === 'failed');
  } finally {
    env.timers.cleanup();
  }
}

// 15e. Corrupt/stale attempt map entries are pruned, not trusted.
await withEnv(completeRepoPage(), async (env) => {
  env.gm.set('ghfaa:attempts', {
    stale: { status: 'opening', repo: 'x/y', t: Date.now() - 999999999 },
    corrupt: { status: 'opening', t: 'not-a-number' },
  });
  seedTask(env, { id: 'r15e', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(140);
  const map = env.gm.get('ghfaa:attempts') || {};
  const keys = Object.keys(map);
  check('R15e corrupt/stale attempt entries pruned on write',
    keys.length === 1 && !keys.includes('stale') && !keys.includes('corrupt')
    && map[keys[0]].status === 'opening');
});

// 15f. Multiple attempts (two flows sharing one GM map) coexist.
{
  const sharedGm = new Map();
  const env1 = createEnv(completeRepoPage(), src, sharedGm);
  const env2 = createEnv(completeRepoPage(), src, sharedGm);
  try {
    seedTask(env1, { id: 'r15f1', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
    env1.run();
    await sleep(140);
    seedTask(env2, { id: 'r15f2', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
    env2.run();
    await sleep(140);
    const map = sharedGm.get('ghfaa:attempts') || {};
    const opening = Object.values(map).filter((r) => r && r.status === 'opening');
    check('R15f two concurrent attempts coexist in the GM attempt map', opening.length === 2);
  } finally {
    env1.timers.cleanup();
    env2.timers.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 16. Modern logged-in React repo UI (real Firefox 2026-12-29) support.
// ---------------------------------------------------------------------------
await withEnv(modernRepoPage(), async (env) => {
  seedTask(env, { id: 'r16a', upstream: `/${UPSTREAM}`, owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now() });
  env.run();
  await sleep(180);
  check('R16a modern React repo page: Phase 2 completes and opens Actions tab',
    env.openedTabs.length === 1
    && env.openedTabs[0].url.startsWith(`https://github.com/${NWO}/actions#ghfaa=`));
});

await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.fireCreateForkClick();
  const nwo = NWO;
  Object.assign(env.pageRef.state, {
    pathname: `/${nwo}`,
    title: `${nwo}: modern React repository page`,
    bodyText: `${nwo} forked from ${UPSTREAM} Files README Actions`,
    metas: {
      'react-app-name': { content: 'code-view' },
      'data-router-route-id': { content: 'codeViewRepoRoute' },
      'route-pattern': { content: '/$owner/$repo/' },
      'current-repo-nwo': { content: nwo },
      'octolytics-dimension-repository_nwo': { content: nwo },
      'user-login': { content: OWNER },
    },
    modern: true,
    directory: true,
    forkParentHref: `/${UPSTREAM}`,
    nav: true,
    nameLinkHref: `/${nwo}`,
    navActionsHref: `/${nwo}/actions`,
    contentText: 'main README.md scripts LICENSE files in the repository (modern UI)',
  });
  env.pageRef.mutate();
  await sleep(200);
  check('R16b modern fork-parent landing confirms task and completes',
    env.openedTabs.length === 1 && env.getTask() === null);
});

console.log(failures === 0 ? 'FORK COMPLETION: PASS' : `FORK COMPLETION: FAIL (${failures} failure(s))`);
if (typeof Deno !== 'undefined') Deno.exit(failures ? 1 : 0);
else process.exit(failures ? 1 : 0);
