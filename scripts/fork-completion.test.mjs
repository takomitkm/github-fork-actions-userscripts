// fork-completion.test.mjs — Phase 2 "complete repository page" tests
//
// Run:  deno run -A --no-check scripts/fork-completion.test.mjs
//   or: node scripts/fork-completion.test.mjs
//
// Zero-dependency stub harness (like smoke.mjs). It verifies the *logic* of the
// completion predicate, background-tab monitoring, dedupe and cleanup. Stub DOM
// cannot prove that GitHub's live DOM still matches the selectors; the real
// page check is documented in README ("开发自测").

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const srcRaw = readFileSync(
  new URL('../auto-enable-actions-after-fork.user.js', import.meta.url),
  'utf8',
);
// Compress timers so the suite finishes in a few seconds.
const src = srcRaw
  .replace('taskTimeout: 60 * 60 * 1000,', 'taskTimeout: 500,')
  .replace('pollInterval: 5000,', 'pollInterval: 20,')
  .replace('setInterval(checkFinished, 2000)', 'setInterval(checkFinished, 20)');
if (src === srcRaw) throw new Error('fork-completion: CONFIG replace failed (script changed?)');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const OWNER = 'me';
const REPO = 'r1';
const NWO = `${OWNER}/${REPO}`;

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

  const mainEl = makeElement({ id: 'js-repo-pjax-container' });
  const nameLinkEl = makeElement({ 'data-testid': 'repo-name-link' }, {
    getAttribute: (name) => (name === 'href' ? state.nameLinkHref : null),
  });
  const forkFormEl = makeElement({ action: state.forkForm || '' });
  const fragmentEl = makeElement({ src: `/${NWO}/fork` });

  const documentElement = {};

  const document = {
    title: state.title,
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
      if (s === '#repo-content-pjax-container') return state.shell ? contentEl : null;
      if (s === 'turbo-frame#repo-content-turbo-frame') return state.shell ? frameEl : null;
      if (s === 'nav[aria-label="Repository"]') return state.nav ? navEl : null;
      if (s === '[data-testid="repo-name-link"]') return nameLinkEl;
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

function completeRepoPage(overrides = {}) {
  return makePage({
    pathname: `/${NWO}`,
    title: `GitHub - ${NWO}: test repository`,
    bodyText: `${NWO} forked from up/r1 Files README Actions`,
    metas: {
      'route-controller': { content: 'files' },
      'octolytics-dimension-repository_nwo': { content: NWO },
      'hovercard-subject-tag': { content: 'repository:12345' },
      'route-pattern': { content: '/:user_id/:repository' },
      'selected-link': { value: 'repo_source' },
    },
    shell: true,
    nav: true,
    app: true,
    contentText: 'main README.md scripts LICENSE files in the repository',
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Sandbox runner
// ---------------------------------------------------------------------------

function createEnv(page, scriptSrc = src) {
  const ssMap = new Map();
  const gm = new Map();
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
      return { close() {} };
    },
  };

  vm.createContext(ctx);
  return {
    ctx,
    pageRef: page,
    ssMap,
    openedTabs,
    timers,
    run() { vm.runInContext(scriptSrc, ctx); },
    fireCreateForkClick() {
      const btn = { textContent: 'Create fork' };
      page.document.dispatch('click', {
        target: { closest: (sel) => (String(sel).includes('button') ? btn : null) },
      });
    },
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

function fillCompleteRepoState(page, owner, repo) {
  const nwo = `${owner}/${repo}`;
  page.state.pathname = `/${nwo}`;
  page.state.title = `GitHub - ${nwo}: test repository`;
  page.state.bodyText = `${nwo} forked from up/r1 Files README Actions`;
  page.state.metas = {
    'route-controller': { content: 'files' },
    'octolytics-dimension-repository_nwo': { content: nwo },
    'hovercard-subject-tag': { content: 'repository:12345' },
    'route-pattern': { content: '/:user_id/:repository' },
    'selected-link': { value: 'repo_source' },
  };
  page.state.shell = true;
  page.state.nav = true;
  page.state.nameLinkHref = `/${nwo}`;
  page.state.navActionsHref = `/${nwo}/actions`;
  page.state.app = true;
  page.state.contentText = 'main README.md scripts LICENSE files in the repository';
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// 0. Clicking Create fork immediately records the task (target unresolved yet) and starts watching.
await withEnv(makePage({
  pathname: '/up/r1/fork',
  metas: { 'user-login': { content: OWNER } },
}), async (env) => {
  env.run();
  env.fireCreateForkClick();
  const task = JSON.parse(env.ssMap.get('ghfaa:task') || 'null');
  check('click records task with upstream only (owner/repo not guessed at click time)',
    task && task.upstream === '/up/r1' && !task.owner && !task.repo && task.targetResolved === false);
  check('monitor starts as soon as the intent is recorded', env.pageRef.activeObservers() === 1);
});

// 0b. The fork target is resolved from the actual URL the browser navigates to,
//     not from the form. A renamed fork is detected via the real redirect URL.
await withEnv(makePage({
  pathname: '/up/r1/fork',
  metas: { 'user-login': { content: OWNER } },
  contentText: 'main README.md scripts LICENSE files in the repository',
}), async (env) => {
  env.run();
  env.fireCreateForkClick();

  // Simulate GitHub redirecting to the (possibly renamed) fork at /me/r1-renamed.
  env.pageRef.state.pathname = '/me/r1-renamed';
  env.pageRef.state.title = 'GitHub - me/r1-renamed';
  env.pageRef.state.bodyText = 'me/r1-renamed forked from up/r1 Files README Actions';
  env.pageRef.state.metas = {
    'route-controller': { content: 'files' },
    'octolytics-dimension-repository_nwo': { content: 'me/r1-renamed' },
    'hovercard-subject-tag': { content: 'repository:12345' },
    'route-pattern': { content: '/:user_id/:repository' },
    'selected-link': { value: 'repo_source' },
  };
  env.pageRef.state.shell = true;
  env.pageRef.state.nav = true;
  env.pageRef.state.nameLinkHref = '/me/r1-renamed';
  env.pageRef.state.navActionsHref = '/me/r1-renamed/actions';
  env.pageRef.state.app = true;
  env.pageRef.state.contentText = 'main README.md scripts LICENSE files in the repository';
  env.pageRef.mutate();
  await sleep(120);

  const task = JSON.parse(env.ssMap.get('ghfaa:task') || 'null');
  check('renamed fork: target resolved from the actual redirect URL (not the form)',
    task === null && env.openedTabs.length === 1 &&
    env.openedTabs[0].url.startsWith('https://github.com/me/r1-renamed/actions#ghfaa='));
});

// 1. URL already points at the target repo, but the fork flow is still shown.
await withEnv(makePage({
  pathname: `/${NWO}`,
  title: `GitHub - ${NWO}`,
  bodyText: `${NWO} forked from up/r1 Creating your fork...`,
  metas: {
    'route-controller': { content: 'files' },
    'octolytics-dimension-repository_nwo': { content: NWO },
    'hovercard-subject-tag': { content: 'repository:12345' },
    'route-pattern': { content: '/:user_id/:repository' },
    'selected-link': { value: 'repo_source' },
  },
  shell: false, // fork flow has no complete repo shell yet
  forkForm: `/${NWO}/fork`,
  createForkButton: true,
  buttons: [makeElement({}, { textContent: 'Create fork' })],
}), async (env) => {
  env.ssMap.set('ghfaa:task', JSON.stringify({
    id: 't1', upstream: '/up/r1', owner: OWNER, repo: REPO, createdAt: Date.now(),
  }));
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
  env.ssMap.set('ghfaa:task', JSON.stringify({
    id: 't1c', upstream: '/up/r1', owner: OWNER, repo: REPO, createdAt: Date.now(),
  }));
  env.run();
  await sleep(120);
  check('fork form still present: no Actions tab opened', env.openedTabs.length === 0);
});

// 2. Fork page renders step by step: wait until every marker is present.
await withEnv(makePage({
  pathname: `/${NWO}`,
  metas: {
    'route-controller': { content: 'files' },
    'octolytics-dimension-repository_nwo': { content: NWO },
    'hovercard-subject-tag': { content: 'repository:12345' },
    'route-pattern': { content: '/:user_id/:repository' },
    'selected-link': { value: 'repo_source' },
  },
  shell: true,
  nav: false,
  app: false,
  contentText: 'loading repository content',
}), async (env) => {
  env.ssMap.set('ghfaa:task', JSON.stringify({
    id: 't2', upstream: '/up/r1', owner: OWNER, repo: REPO, createdAt: Date.now(),
  }));
  env.run();
  await sleep(80);
  check('step 1 (shell only, no navigation): no trigger', env.openedTabs.length === 0);

  // step 2: navigation appears, but repo content is still not rendered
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
  env.ssMap.set('ghfaa:task', JSON.stringify({
    id: 't3', upstream: '/up/r1', owner: OWNER, repo: REPO, createdAt: Date.now(),
  }));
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
  env.ssMap.set('ghfaa:task', JSON.stringify({
    id: 't3b', upstream: '/up/r1', owner: OWNER, repo: REPO, createdAt: Date.now(),
  }));
  env.run();
  await sleep(120);
  check('fork in-progress banner present: no Actions tab opened', env.openedTabs.length === 0);
  check('fork in-progress banner present: task kept (not consumed)', env.ssMap.has('ghfaa:task'));

  // Once the banner text disappears, the same page triggers.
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
    'hovercard-subject-tag': { content: 'repository:12345' },
    'route-pattern': { content: '/:user_id/:repository' },
    'selected-link': { value: 'repo_source' },
  },
  nameLinkHref: '/someone/r1',
}), async (env) => {
  env.ssMap.set('ghfaa:task', JSON.stringify({
    id: 't4', upstream: '/up/r1', owner: OWNER, repo: REPO, createdAt: Date.now(),
  }));
  env.run();
  await sleep(120);
  check('mismatched owner/repo: no Actions tab opened', env.openedTabs.length === 0);
  check('mismatched owner/repo: task is not consumed', env.ssMap.has('ghfaa:task'));
});

// 5. Hidden tab: document.visibilityState === "hidden" must not pause detection.
const hiddenPage = completeRepoPage();
Object.defineProperty(hiddenPage.document, 'visibilityState', { value: 'hidden', configurable: true });
await withEnv(hiddenPage, async (env) => {
  env.ssMap.set('ghfaa:task', JSON.stringify({
    id: 't5', upstream: '/up/r1', owner: OWNER, repo: REPO, createdAt: Date.now(),
  }));
  env.run();
  await sleep(100);
  check('hidden tab: detection still triggers', env.openedTabs.length === 1);
});

// 6. Many DOM mutations / re-renders: still only one Actions tab.
const mutatePage = completeRepoPage();
await withEnv(mutatePage, async (env) => {
  env.ssMap.set('ghfaa:task', JSON.stringify({
    id: 't6', upstream: '/up/r1', owner: OWNER, repo: REPO, createdAt: Date.now(),
  }));
  env.run();
  await sleep(60);
  for (let i = 0; i < 15; i += 1) {
    mutatePage.mutate();
    env.ctx.document.dispatch('turbo:load');
  }
  // Simulate a full SPA re-render that shows the complete page again.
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
  metas: {
    'route-controller': { content: 'files' },
    'octolytics-dimension-repository_nwo': { content: NWO },
  },
  forkForm: `/${NWO}/fork`,
  createForkButton: true,
  buttons: [makeElement({}, { textContent: 'Create fork' })],
});
await withEnv(stuckPage, async (env) => {
  env.ssMap.set('ghfaa:task', JSON.stringify({
    id: 't7', upstream: '/up/r1', owner: OWNER, repo: REPO, createdAt: Date.now(),
  }));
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
  env.ssMap.set('ghfaa:task', JSON.stringify({
    id: 't7b', upstream: '/up/r1', owner: OWNER, repo: REPO, createdAt: Date.now(),
  }));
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
    'octolytics-dimension-repository_nwo': { content: 'up/r1' },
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
  env.ssMap.set('ghfaa:task', JSON.stringify({
    id: 't8', upstream: '/up/r1', owner: OWNER, repo: REPO, createdAt: Date.now(),
  }));
  env.run();
  await sleep(60);
  check('SPA: still on upstream repo, no trigger', env.openedTabs.length === 0);

  // Turbo updates the URL first while the old (upstream) DOM is still mounted.
  spaPage.state.pathname = `/${NWO}`;
  spaPage.mutate();
  await sleep(60);
  check('SPA: URL changed but old DOM identity remains -> no trigger', env.openedTabs.length === 0);

  // Then the new repository page is rendered into the DOM.
  spaPage.state.title = `GitHub - ${NWO}: test repository`;
  spaPage.state.bodyText = `${NWO} forked from up/r1 Files README Actions`;
  spaPage.state.metas = {
    'route-controller': { content: 'files' },
    'octolytics-dimension-repository_nwo': { content: NWO },
    'hovercard-subject-tag': { content: 'repository:12345' },
    'route-pattern': { content: '/:user_id/:repository' },
    'selected-link': { value: 'repo_source' },
  };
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
    env.ssMap.set('ghfaa:task', JSON.stringify({
      id: 't9', upstream: '/up/r1', owner: OWNER, repo: REPO, targetResolved: true, createdAt: Date.now(),
    }));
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
await withEnv(notFoundPage, async (env) => {
  const env10 = createEnv(notFoundPage, noPollSrc);
  try {
    env10.ssMap.set('ghfaa:task', JSON.stringify({
      id: 't10', upstream: '/up/r1', owner: OWNER, repo: REPO,
      targetResolved: true, notFoundCount: 0, createdAt: Date.now(),
    }));
    env10.run();
    // env10.run() already performs one check (404 attempt 1)
    const after1 = JSON.parse(env10.ssMap.get('ghfaa:task') || 'null');
    check('404 x1: task kept (retrying)', after1 && after1.notFoundCount === 1 && env10.openedTabs.length === 0);

    env10.pageRef.mutate();
    await sleep(30);
    const after2 = JSON.parse(env10.ssMap.get('ghfaa:task') || 'null');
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
// Submit intent capture (OR logic) and page-state URL detection
// ---------------------------------------------------------------------------

// 11a. Create fork button as submitter captures the fork intent.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.ssMap.delete('ghfaa:task'); // drop the boot-time page-state arm
  fireSubmit(env, { action: '/up/r1/fork', submitter: { textContent: 'Create fork' } });
  const task = JSON.parse(env.ssMap.get('ghfaa:task') || 'null');
  check('submit OR: Create fork submitter captures intent', task && task.upstream === '/up/r1');
});

// 11b. OR, first branch alone: a Create fork submitter captures even when the
//      form action path is not /fork.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.ssMap.delete('ghfaa:task');
  fireSubmit(env, { action: '/up/r1/settings', submitter: { textContent: 'Create fork' } });
  check('submit OR: Create fork submitter captures regardless of form action', env.ssMap.has('ghfaa:task'));
});

// 11c. event.submitter === null, but the submitted form is GitHub's fork form.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.ssMap.delete('ghfaa:task');
  fireSubmit(env, { action: '/up/r1/fork', submitter: null });
  const task = JSON.parse(env.ssMap.get('ghfaa:task') || 'null');
  check('submit OR: null submitter + fork form captures intent', task && task.upstream === '/up/r1');
});

// 11d. Submitter exists but is not the Create fork button -> no capture.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.ssMap.delete('ghfaa:task');
  fireSubmit(env, { action: '/up/r1/fork', submitter: { textContent: 'Cancel' } });
  check('submit OR: non-Create-fork submitter does not capture', !env.ssMap.has('ghfaa:task'));
});

// 11e. Non-fork form with a null submitter -> no capture.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  env.ssMap.delete('ghfaa:task');
  fireSubmit(env, { action: '/up/r1/issues', submitter: null });
  check('submit OR: null submitter + non-fork form does not capture', !env.ssMap.has('ghfaa:task'));
});

// 12a. Ordinary GitHub pages never get a fork task from page state alone.
for (const path of ['/up/r1', '/me/r1']) {
  await withEnv(makePage({ pathname: path }), async (env) => {
    env.run();
    await sleep(60);
    check(`page state: no fork task armed on non-fork page ${path}`,
      !env.ssMap.has('ghfaa:task') && env.openedTabs.length === 0);
  });
}

// 12b. Submit listener never captures (no submit event reaches it), but the
//      page-state arm still detects the target URL after the redirect document
//      loads in the same tab (sessionStorage survives).
{
  const env1 = createEnv(makePage({ pathname: '/up/r1/fork' }));
  let env2 = null;
  try {
    env1.run();
    const armed = JSON.parse(env1.ssMap.get('ghfaa:task') || 'null');
    check('no-submit capture: fork page state arms URL-transition watch',
      armed && armed.upstream === '/up/r1' && !armed.owner && !armed.repo);

    env2 = createEnv(completeRepoPage());
    for (const [key, value] of env1.ssMap) env2.ssMap.set(key, value);
    env2.run();
    await sleep(120);
    check('no-submit capture: destination URL starts existing repo detection',
      env2.openedTabs.length === 1 &&
      env2.openedTabs[0].url.startsWith(`https://github.com/${NWO}/actions#ghfaa=`));
    check('no-submit capture: task consumed after detection', !env2.ssMap.has('ghfaa:task'));
  } finally {
    env1.timers.cleanup();
    if (env2) env2.timers.cleanup();
  }
}

// 12c. URL still inside the fork flow -> keep waiting, no target detection.
await withEnv(makePage({ pathname: '/up/r1/fork' }), async (env) => {
  env.run();
  await sleep(80);
  let task = JSON.parse(env.ssMap.get('ghfaa:task') || 'null');
  check('fork-flow URL: target not resolved while on /up/r1/fork',
    task && task.targetResolved === false && !task.owner && !task.repo && env.openedTabs.length === 0);

  env.pageRef.state.pathname = '/me/r1/fork';
  env.pageRef.mutate();
  await sleep(80);
  task = JSON.parse(env.ssMap.get('ghfaa:task') || 'null');
  check('fork-flow URL: three-segment fork path still does not resolve a target',
    task && task.targetResolved === false && env.openedTabs.length === 0);
});

// 12d. URL jumps to the target repo -> existing Repository page detection runs.
await withEnv(makePage({
  pathname: '/up/r1/fork',
  contentText: 'main README.md scripts LICENSE files in the repository',
}), async (env) => {
  env.run();
  fillCompleteRepoState(env.pageRef, OWNER, REPO);
  env.pageRef.mutate();
  await sleep(120);
  check('URL jump: existing Repository detection triggers once', env.openedTabs.length === 1);
  check('URL jump: Actions tab targets the new repo',
    env.openedTabs[0] && env.openedTabs[0].url.startsWith(`https://github.com/${NWO}/actions#ghfaa=`));
  check('URL jump: task consumed', !env.ssMap.has('ghfaa:task'));
});

// 12e. URL already jumped, but the Repository page has not finished rendering:
//      the existing detection keeps waiting and triggers once it completes.
await withEnv(makePage({
  pathname: '/up/r1/fork',
  // contentEl's text is snapshotted when makePage() builds the stub.
  contentText: 'main README.md scripts LICENSE files in the repository',
}), async (env) => {
  env.run();
  env.pageRef.state.pathname = `/${NWO}`;
  env.pageRef.state.metas = {
    'route-controller': { content: 'files' },
    'octolytics-dimension-repository_nwo': { content: NWO },
  };
  env.pageRef.state.shell = true;
  env.pageRef.state.nav = false;
  env.pageRef.state.app = false;
  env.pageRef.state.contentText = 'loading repository content';
  env.pageRef.mutate();
  await sleep(100);
  let task = JSON.parse(env.ssMap.get('ghfaa:task') || 'null');
  check('URL jump before render: target owner/repo resolved from URL',
    task && task.targetResolved === true && task.owner === OWNER && task.repo === REPO);
  check('URL jump before render: existing checks keep waiting (no tab)',
    env.openedTabs.length === 0 && env.ssMap.has('ghfaa:task'));

  fillCompleteRepoState(env.pageRef, OWNER, REPO);
  env.pageRef.mutate();
  await sleep(120);
  check('URL jump before render: triggers once after page finishes rendering',
    env.openedTabs.length === 1 && !env.ssMap.has('ghfaa:task'));
});

// 12f. SPA (Turbo) navigation into a fork page arms the watch without the
//      script being re-injected, then detects the target URL.
await withEnv(makePage({
  pathname: '/up/r1',
  contentText: 'main README.md scripts LICENSE files in the repository',
}), async (env) => {
  env.run();
  await sleep(40);
  check('SPA entry: non-fork page has no task', !env.ssMap.has('ghfaa:task'));

  env.pageRef.state.pathname = '/up/r1/fork';
  env.pageRef.document.dispatch('turbo:render');
  const armed = JSON.parse(env.ssMap.get('ghfaa:task') || 'null');
  check('SPA entry: turbo:render on fork page arms URL watch',
    armed && armed.upstream === '/up/r1' && armed.targetResolved === false);

  fillCompleteRepoState(env.pageRef, OWNER, REPO);
  env.pageRef.mutate();
  await sleep(120);
  check('SPA entry: target URL jump triggers existing detection once',
    env.openedTabs.length === 1 && !env.ssMap.has('ghfaa:task'));
});

console.log(failures === 0 ? 'FORK COMPLETION: PASS' : `FORK COMPLETION: FAIL (${failures} failure(s))`);
if (typeof Deno !== 'undefined') Deno.exit(failures ? 1 : 0);
else process.exit(failures ? 1 : 0);
