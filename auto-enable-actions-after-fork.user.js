// ==UserScript==
// @name         GitHub - Auto Enable Actions After Fork
// @namespace    https://github.com/takomitkm
// @version      3.6.0
// @description  After you click "Create fork", waits until the new fork is a complete GitHub repository page AND the "Forking ... It should only take a few seconds" banner is gone (the 1-hour window starts only once the browser has actually landed on the target repository URL), then waits an extra postForkReadyDelay (5000ms) after that confirmation before opening the fork's Actions page in a background tab (active:false). On the Actions page: if the official "enable workflows" button is present it clicks it once and waits for the page to settle (no backend verification); if there is no authorization button it finishes as no-action-needed. Never intercepts the fork itself. Works for every repository.
// @author       takomitkm
// @match        https://github.com/*
// @exclude      https://github.com/settings/*
// @run-at       document-idle
// @noframes
// @grant        GM_openInTab
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @icon         https://github.githubassets.com/favicons/favicon.svg
// @license      Apache-2.0
// @homepageURL  https://github.com/takomitkm/github-fork-actions-userscripts
// @supportURL   https://github.com/takomitkm/github-fork-actions-userscripts/issues
// @updateURL    https://raw.githubusercontent.com/takomitkm/github-fork-actions-userscripts/main/auto-enable-actions-after-fork.user.js
// @downloadURL  https://raw.githubusercontent.com/takomitkm/github-fork-actions-userscripts/main/auto-enable-actions-after-fork.user.js
// ==/UserScript==

/*
 * Three phases (details in README.md):
 *
 * Phase 1 is split into two stages with different clocks:
 *
 *   Stage A (waiting for the fork navigation) — on a fork form page
 *            (/OWNER/REPO/fork), passive capture-phase listeners record the
 *            user's "Create fork" intent (form submit or button click, matched
 *            by button text — never by fragile CSS classes) as lightweight
 *            PENDING state in sessionStorage, and being on a fork page arms a
 *            lightweight URL-transition watch on its own (page-state
 *            detection), so a missed submit listener can never prevent the
 *            redirect from being detected. NO formal task is created here and
 *            the 1-hour completion TTL does NOT run: time spent sitting on the
 *            fork page costs nothing. A submit counts when (a) its submitter
 *            is the "Create fork" button, or (b) event.submitter is null and
 *            the submitted form is confirmed to be the fork form. The pending
 *            state only stores the upstream page; the fork target
 *            (owner/repo) is NOT guessed. GitHub's own fork behavior is not
 *            modified in any way.
 *
 *   Stage B (waiting for the fork to be created) — the formal task is created
 *            only once BOTH conditions are confirmed: an intent was captured
 *            (Create fork submit/click, or a pending armed from the fork page
 *            itself), and the URL has actually left the fork flow and landed
 *            on a repository that is NOT the upstream and whose identity says
 *            it is this fork (octolytics parent meta = the upstream repo;
 *            fallback: the repository belongs to the signed-in user). At that
 *            moment — not at fork-page open, click, or submit — the task
 *            record (owner/repo resolved from the landing URL) is written and
 *            the 1-hour TTL clock starts. An ordinary repository navigation
 *            without any pending intent can never start a task.
 *
 *   Phase 2  A MutationObserver plus a polling fallback (starts at 5s, backs
 *            off to 10s/20s/30s/60s for long forks, aborts at 1h measured from
 *            the target-URL confirmation) verify the landed page. URL +
 *            owner/repo are necessary but NOT sufficient: GitHub can already
 *            show /OWNER/REPO while the tab still displays the fork-creation
 *            flow. Fork creation is CONFIRMED only when the current document
 *            is a complete GitHub repository home page (repository route meta,
 *            repository shell + navigation + rendered repo content, identity
 *            meta matching the resolved owner/repo) AND the fork form /
 *            fork-progress UI is gone AND the "Forking <owner>/<repo>. It
 *            should only take a few seconds." in-progress banner is no longer
 *            present. Three consecutive 404s on the target repo also abort.
 *            Stages stay distinct: fork creation wait -> fork completion
 *            confirmation -> EXTRA postForkReadyDelay (5000ms, starts only at
 *            confirmation, not at URL appearance / earlier waiting) -> open
 *            the Actions tab -> Phase 3 interaction. The task is consumed only
 *            when the Actions tab opens (SPA-safe), and the delay is armed at
 *            most once per task; cancellation / expiry / identity failure
 *            during the delay prevents opening. Works while the tab is hidden.
 *
 *   Phase 3  Browser interaction ONLY — no API, no backend permission
 *            verification. The background tab follows the Actions page:
 *              - no authorization button (page rendered) -> finish as
 *                'no-action-needed' (not a failure)
 *              - official enable button present -> click ONCE (record
 *                clicked:true), then wait a limited time for navigation /
 *                render: rendered Actions page without the pending-auth
 *                banner and without a clear error -> 'done'; 404 / navigated
 *                away / prompt still shown -> 'failed'; still loading or
 *                unrecognizable -> 'unknown' (never fake success)
 *              - 404 page -> reload up to maxReloads, then fail
 *            The banner/button disappearing alone is never treated as
 *            success (a loading or error page is not success), but no extra
 *            backend permission check is made after the click either.
 *            finish() is idempotent; 'done', 'failed', 'no-action-needed' and
 *            'unknown' are all terminal; `terminated` / `disposed` make late
 *            results no-ops; `disposed` covers the reload handoff.
 *
 * Storage layout:
 *   sessionStorage "ghfaa:pending"  — stage-A fork intent + URL watch state (dies with the tab)
 *   sessionStorage "ghfaa:task"     — formal fork task, created only at target-URL confirmation
 *   GM storage     "ghfaa:attempts" — cross-tab map { [attemptId]: record }
 */

(() => {
    'use strict';

    // ---------------------------------------------------------------
    // Config
    // ---------------------------------------------------------------

    const CONFIG = {
        forkPageRe: /^\/[^/]+\/[^/]+\/fork\/?$/,

        warningText: "Workflows aren't being run on this forked repository",
        enableButtonText: 'I understand my workflows, go ahead and enable them',
        createButtonText: 'Create fork',
        notFoundText: 'This is not the web page you are looking for',
        // GitHub shows an in-progress banner like
        //   "Forking owner/repo. It should only take a few seconds."
        // while the fork is being created. A repo-looking page can already be
        // on screen while this banner is still up, so the fork is only truly
        // ready when both anchors are absent from the page text.
        forkInProgressAnchors: ['forking', 'it should only take a few seconds'],

        taskTimeout: 60 * 60 * 1000,  // target URL confirmed -> complete repository page must appear within this (1h)
        pendingTtl: 30 * 60 * 1000,   // stage A only: how long a fork-page intent stays valid while waiting for the navigation (NOT the 1h completion clock)
        pageTimeout: 90 * 1000,       // background tab: time to find the action UI / settle
        verifyTimeout: 20 * 1000,     // after clicking enable: limited wait for the page to navigate/render into its post-click state
        postForkReadyDelay: 5000,     // ms of EXTRA wait AFTER fork completion is confirmed, BEFORE opening the Actions tab (starts only at completion confirmation)
        attemptTTL: 15 * 60 * 1000,   // GM attempt records older than this get pruned
        pollInterval: 5000,           // fallback poll starts at 5s; MutationObserver drives the fast path
        pollBackoff: [                // for long forks, back off the fallback poll
            { afterMs: 60 * 1000, intervalMs: 10 * 1000 },
            { afterMs: 5 * 60 * 1000, intervalMs: 20 * 1000 },
            { afterMs: 15 * 60 * 1000, intervalMs: 30 * 1000 },
            { afterMs: 30 * 60 * 1000, intervalMs: 60 * 1000 },
        ],
        maxNotFound: 3,               // abort after this many consecutive 404 checks on the target repo
        maxReloads: 2,                // reloads allowed when the Actions page 404s
    };

    const TASK_KEY = 'ghfaa:task';
    const PENDING_KEY = 'ghfaa:pending';
    const ATTEMPTS_KEY = 'ghfaa:attempts';
    const HASH_PREFIX = '#ghfaa=';
    // Attempt statuses that end the background tab's work. 'no-action-needed'
    // (normal page without the enable button) and 'unknown' (state could not
    // be recognised) are terminal too, so the opener stops polling and the
    // watchdog does not overwrite them with a fake failure.
    const TERMINAL_STATUSES = new Set(['done', 'failed', 'no-action-needed', 'unknown']);
    const isTerminalStatus = (status) => TERMINAL_STATUSES.has(status);

    const log = (...args) => console.info('[Fork Auto Actions]', ...args);
    const normalize = (text) => (text || '').replace(/\s+/g, ' ').trim();
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const freshAttempt = (t, now = Date.now()) => typeof t === 'number' && now - t < CONFIG.attemptTTL;
    const uuid = () => (crypto.randomUUID
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

    // sessionStorage can throw in some privacy modes — never let it break us.
    const ss = {
        get(key) {
            try { return JSON.parse(sessionStorage.getItem(key) || 'null'); }
            catch { return null; }
        },
        set(key, value) {
            try { sessionStorage.setItem(key, JSON.stringify(value)); }
            catch { /* storage unavailable; task tracking degrades gracefully */ }
        },
        del(key) {
            try { sessionStorage.removeItem(key); }
            catch { /* ignore */ }
        },
    };

    // GM attempt map, shared across tabs.
    function readAttempts() {
        const value = GM_getValue(ATTEMPTS_KEY, null);
        return value && typeof value === 'object' ? value : {};
    }

    function writeAttempt(id, patch) {
        const map = readAttempts();
        const now = Date.now();
        for (const key of Object.keys(map)) {
            const rec = map[key];
            if (!rec || typeof rec.t !== 'number' || now - rec.t > CONFIG.attemptTTL) {
                delete map[key];
            }
        }
        map[id] = { ...(map[id] || {}), ...patch, t: now };
        GM_setValue(ATTEMPTS_KEY, map);
    }

    // ---------------------------------------------------------------
    // Stage A (phase 1): record the "Create fork" intent on fork form pages
    // and keep a lightweight URL-transition watch. This stage never creates
    // the formal task and never starts the 1h completion TTL — time spent
    // sitting on the fork page must not burn the fork-completion wait. The
    // formal task (phase 2) is created only when the URL is confirmed to have
    // landed on the target new repository (stage B gate below).
    // Listeners are attached once on document (capture phase) and gate on
    // the current pathname at event time, so they keep working across
    // GitHub's SPA (turbo) navigation.
    // ---------------------------------------------------------------

    function forkUpstream() {
        if (!CONFIG.forkPageRe.test(location.pathname)) return '';
        const segments = pathSegments();
        return `/${segments[0]}/${segments[1]}`;
    }

    function readPending() {
        const pending = ss.get(PENDING_KEY);
        return pending && typeof pending === 'object' && typeof pending.armedAt === 'number'
            ? pending
            : null;
    }

    function freshPending(pending, now = Date.now()) {
        return now - pending.armedAt < CONFIG.pendingTtl;
    }

    // Recording an intent only writes stage-A pending state. A new intent
    // replaces any previous pending (one fork flow per tab at a time) and
    // drops a formal task the tab has navigated away from; it never starts
    // the completion TTL by itself.
    function recordForkIntent(source) {
        const upstream = forkUpstream();
        if (!upstream) return;
        const pending = {
            upstream,       // the page where Create fork was clicked (or armed from)
            source,         // 'submit' | 'click' | 'page'
            armedAt: Date.now(),
        };
        ss.del(TASK_KEY);          // this tab left any previous fork flow
        stopForkMonitor();
        ss.set(PENDING_KEY, pending);
        if (source === 'page') {
            log('Fork page armed for URL-transition watch (stage A — no formal task, no 1h TTL yet):', upstream);
        } else {
            log('Fork creation intent recorded via', source,
                '(stage A — no formal task, no 1h TTL yet):', upstream,
                '— the 1h watch starts only when the target repository URL is confirmed');
        }
        startPendingWatch();
    }

    // Page-state detection: being on a fork form page arms the lightweight
    // URL-transition watch on its own, so a missed submit/click listener can
    // still identify the later navigation (stage B additionally verifies the
    // landing page really is a fork of this upstream). This creates pending
    // state only — never a formal task, never the 1h TTL.
    function armForkPageWatch() {
        const upstream = forkUpstream();
        if (!upstream) return;
        if (ss.get(TASK_KEY)) return;   // a formal task is in flight; leave it alone
        const pending = readPending();
        if (pending && freshPending(pending) && pending.upstream === upstream) {
            if (!monitor.running) startPendingWatch();
            else scheduleForkCheck();
            return;
        }
        // No pending yet, an expired one, or a different fork page (the user
        // switched the fork source): arm fresh pending for THIS upstream.
        recordForkIntent('page');
    }

    // Is the submitted form GitHub's fork form? Its action is the fork page
    // path (/OWNER/REPO/fork). Used when a submission carries no submitter.
    function isForkForm(form) {
        let actionPath = '';
        try {
            actionPath = new URL(form.getAttribute('action') || location.href, location.origin).pathname;
        } catch { actionPath = ''; }
        return CONFIG.forkPageRe.test(actionPath);
    }

    document.addEventListener('submit', (event) => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement)) return;

        // OR logic — never reject a submission just because submitter is null:
        //   - submitter present: only the "Create fork" button captures the
        //     intent (this also rules out GitHub's "you already have a fork"
        //     form, whose button is labeled differently);
        //   - submitter === null: the submission is still valid (implicit
        //     Enter-key submission or programmatic submit), so capture when
        //     the submitted form itself is confirmed to be GitHub's fork form.
        // Either branch records stage-A intent only — no task, no 1h TTL.
        if (event.submitter) {
            const label = normalize(event.submitter.textContent || event.submitter.value || '');
            if (label !== CONFIG.createButtonText) return;
            recordForkIntent('submit');
            return;
        }
        if (isForkForm(form)) recordForkIntent('submit');
    }, true);

    document.addEventListener('click', (event) => {
        const target = event.target;
        const button = target && typeof target.closest === 'function'
            ? target.closest('button, input[type="submit"], [role="button"]')
            : null;
        if (!button) return;
        const label = normalize(button.textContent || button.value || '');
        // Click alone is intent only; the task waits for the URL confirmation.
        if (label === CONFIG.createButtonText) recordForkIntent('click');
    }, true);

    // GitHub navigations are SPA (Turbo/pjax) and do not re-inject the script,
    // so re-check fork-page state on navigation events. The handler only arms
    // the stage-A watch on fork pages and never creates tasks for any other page.
    for (const type of ['turbo:render', 'pjax:end']) {
        document.addEventListener(type, () => armForkPageWatch(), true);
    }

    // ---------------------------------------------------------------
    // Phase 2: once the URL is confirmed to have landed on the target new
    // repository (stage B gate), the formal task exists with its 1h TTL
    // started; wait until the tab shows a complete repository page, then open
    // the fork's Actions page in a background tab. While only stage-A pending
    // state exists, the same watch runs in "pending" mode: it observes URL
    // transitions but creates no task and burns no completion TTL.
    // ---------------------------------------------------------------

    // Structural markers below were checked against live github.com pages on
    // 2026-12-26 (repository home + forked repository home). They are semantic
    // hooks (ids, route meta tags, data-testid, aria-label), not hashed CSS
    // class names, so Primer class renames do not break them.
    const REPO_ROUTE_PATTERN = '/:user_id/:repository';

    const monitor = {
        observer: null,
        pollTimer: 0,
        expiryTimer: 0,
        openTimer: 0,
        listeners: [],
        running: false,
        done: false,
        lastState: '',
        scheduled: false,
    };

    function pathSegments() {
        return location.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
    }

    function sameRepo(a, b) {
        return String(a || '').toLowerCase() === String(b || '').toLowerCase();
    }

    function metaContent(name) {
        const el = document.querySelector(`meta[name="${name}"]`);
        return el ? normalize(el.getAttribute('content') || '') : '';
    }

    function metaValue(name) {
        const el = document.querySelector(`meta[name="${name}"]`);
        return el ? normalize(el.getAttribute('value') || el.getAttribute('content') || '') : '';
    }

    function pathOfHref(href) {
        if (!href) return '';
        try {
            return new URL(href, location.origin || 'https://github.com').pathname.replace(/\/+$/, '');
        } catch { return ''; }
    }

    function hasCreateForkControl() {
        const candidates = document.querySelectorAll(
            'button, input[type="submit"], input[type="button"], [role="button"]'
        );
        for (const el of candidates) {
            const label = normalize(el.textContent || el.value || '');
            if (label === CONFIG.createButtonText) return true;
        }
        return false;
    }

    // Is the current document a *complete* repository home page for the
    // expected owner/repo? URL + owner/repo alone are not enough: GitHub may
    // already show /OWNER/REPO while the fork flow is still on screen.
    function inspectRepositoryPage(task) {
        const segments = pathSegments();
        if (segments.length !== 2) {
            return { complete: false, state: 'not-repo-home', detail: `path ${location.pathname} is not a repository home` };
        }
        if (!sameRepo(segments[0], task.owner) || !sameRepo(segments[1], task.repo)) {
            return { complete: false, state: 'other-repo', detail: `path ${location.pathname} is not ${task.owner}/${task.repo}` };
        }

        // Login page, 404 page and other non-repository pages.
        if (metaContent('route-controller') === 'sessions') {
            return { complete: false, state: 'login-page', detail: 'GitHub sign-in page' };
        }
        const title = normalize(document.title || '');
        if (/^Page not found/i.test(title)) {
            return { complete: false, state: 'not-found', detail: 'GitHub 404 page' };
        }
        const bodyText = normalize(document.body && document.body.innerText);
        if (bodyText.includes(CONFIG.notFoundText)) {
            return { complete: false, state: 'not-found', detail: 'GitHub 404 page' };
        }

        // 1. Repository route + identity metadata. These <meta> tags are
        //    emitted by GitHub's repository controller, not by the fork flow.
        const nwo = metaContent('octolytics-dimension-repository_nwo');
        if (!sameRepo(nwo, `${task.owner}/${task.repo}`)) {
            return { complete: false, state: 'identity-mismatch', detail: `page identity is "${nwo || 'missing'}"` };
        }
        const subject = metaContent('hovercard-subject-tag');
        if (!subject.startsWith('repository:')) {
            return { complete: false, state: 'identity-mismatch', detail: 'hovercard-subject-tag is not a repository' };
        }
        if (metaContent('route-pattern') !== REPO_ROUTE_PATTERN || metaContent('route-controller') !== 'files') {
            return { complete: false, state: 'not-repo-route', detail: 'route meta does not describe a repository home' };
        }
        if (metaValue('selected-link') !== 'repo_source') {
            return { complete: false, state: 'not-repo-home', detail: `selected-link is "${metaValue('selected-link') || 'missing'}"` };
        }

        // 2. Fork form / fork-progress UI must be gone.
        if (document.querySelector('form[action$="/fork"], form[action*="/fork/"]') || hasCreateForkControl()) {
            return { complete: false, state: 'fork-flow-form', detail: 'fork creation form is still on the page' };
        }
        if (document.querySelector('include-fragment[src*="/fork"], poll-include-fragment[src*="/fork"]')) {
            return { complete: false, state: 'fork-flow-pending', detail: 'fork progress fragment is still on the page' };
        }

        // 3. Complete repository shell: main container, repository navigation
        //    with an Actions entry, repo header linking to this exact repo.
        const main = document.querySelector('main#js-repo-pjax-container');
        const content = document.querySelector('#repo-content-pjax-container');
        const frame = document.querySelector('turbo-frame#repo-content-turbo-frame');
        const nav = document.querySelector('nav[aria-label="Repository"]');
        if (!main || !content || !frame || !nav) {
            return { complete: false, state: 'incomplete-repo-shell', detail: 'repository page shell is not rendered yet' };
        }
        const nameLink = document.querySelector('[data-testid="repo-name-link"]');
        if (!nameLink || !sameRepo(pathOfHref(nameLink.getAttribute('href')), `/${task.owner}/${task.repo}`)) {
            return { complete: false, state: 'repo-header-mismatch', detail: 'repository header does not link to the expected repo' };
        }
        const expectedActions = `/${task.owner}/${task.repo}/actions`.toLowerCase();
        let navHasActions = false;
        for (const link of nav.querySelectorAll('a[href]')) {
            if (pathOfHref(link.getAttribute('href')).toLowerCase() === expectedActions) {
                navHasActions = true;
                break;
            }
        }
        if (!navHasActions) {
            return { complete: false, state: 'repo-nav-incomplete', detail: 'repository navigation has no Actions entry' };
        }

        // 4. Repository content must be rendered (not a loading / progress
        //    placeholder). Live repository home pages ship an SSR react-app
        //    with embeddedData inside #repo-content-pjax-container.
        if (frame.hasAttribute('busy') || content.getAttribute('aria-busy') === 'true' ||
            content.querySelector('[aria-busy="true"], progress, [role="progressbar"]')) {
            return { complete: false, state: 'repo-content-loading', detail: 'repository content is still loading' };
        }
        const app = content.querySelector('react-app[data-ssr="true"]');
        const embedded = app && app.querySelector('script[data-target="react-app.embeddedData"]');
        const contentText = normalize(content.innerText || content.textContent || '');
        if (!app || !embedded || contentText.length < 20) {
            return { complete: false, state: 'repo-content-not-rendered', detail: 'repository content is not rendered yet' };
        }

        // 5. Double-check that the fork has actually finished: a repo-looking
        //    page can already be mounted while GitHub is still showing the
        //    "Forking <owner>/<repo>. It should only take a few seconds."
        //    in-progress banner. Treat any such anchor as "still forking".
        const forkInProgressText = (bodyText + ' ' + contentText).toLowerCase();
        const forkAnchor = CONFIG.forkInProgressAnchors.find((anchor) => forkInProgressText.includes(anchor));
        if (forkAnchor) {
            return { complete: false, state: 'fork-in-progress', detail: `fork in-progress banner still present ("${forkAnchor}")` };
        }

        return { complete: true, state: 'complete-repo-page' };
    }

    // Stage B gate: has the URL actually landed on the target new repository
    // (not the fork flow, not the upstream, and verifiably THIS fork)? Leaving
    // /fork alone is not enough — the landing page's identity must match the
    // expected fork:
    //   - exactly a two-segment repository path (not /O/R/fork, /O/R/forks, …);
    //   - not the upstream repo the fork was started from;
    //   - the page's octolytics parent meta names the upstream repo — the one
    //     reliable "this is the fork of <upstream>" signal GitHub emits on
    //     every forked repository page;
    //   - only when the parent meta is missing entirely (transitional DOM),
    //     fall back to "is a fork AND owned by the signed-in user" — never an
    //     arbitrary repository.
    // Returns true only after the formal task has been created by the caller.
    function confirmForkLanding(pending) {
        const segments = pathSegments();
        if (segments.length !== 2) return false;
        const current = `/${segments[0]}/${segments[1]}`;
        if (sameRepo(current, pending.upstream)) return false;
        const upstreamNwo = pending.upstream.replace(/^\//, '');
        const parent = metaContent('octolytics-dimension-repository_parent_nwo');
        if (parent) return sameRepo(parent, upstreamNwo);
        const login = metaContent('user-login');
        return Boolean(login) &&
            metaContent('octolytics-dimension-repository_is_fork') === 'true' &&
            sameRepo(segments[0], login);
    }

    // Create the formal task at the moment the target URL is confirmed. The
    // 1-hour completion TTL starts here — not at fork-page open, click, or
    // submit — and the (possibly long) stage-A waiting time is not counted.
    function promotePendingToTask(pending) {
        const segments = pathSegments();
        const task = {
            id: uuid(),
            upstream: pending.upstream,
            owner: segments[0],      // resolved from the actual landing URL
            repo: segments[1],
            targetResolved: true,
            notFoundCount: 0,
            createdAt: Date.now(),   // start of the 1h completion window
        };
        ss.del(PENDING_KEY);
        ss.set(TASK_KEY, task);
        monitor.lastState = '';
        armExpiry();
        log('Target repository URL confirmed:', `${task.owner}/${task.repo}`,
            `(fork of ${task.upstream}) — formal task created; the 1h completion TTL starts now.`);
        return task;
    }

    // Stage-A check: watch for the navigation from the fork flow to the target
    // repository. Never creates a task unless confirmForkLanding passes; clears
    // stale pending state so it cannot accumulate forever.
    function checkPendingNavigation(now = Date.now()) {
        const pending = readPending();
        if (!pending) {
            if (!ss.get(TASK_KEY)) stopForkMonitor();
            return null;
        }
        // Still inside this upstream's fork flow (fork form, fork variants, or
        // the upstream page a queued fork redirects back to): the user's wait
        // is live, so the watch stays armed — stage A must never consume the
        // completion TTL, and an idle-open fork page is not a stale record.
        const here = location.pathname || '';
        if (here === pending.upstream || here.startsWith(`${pending.upstream}/`)) {
            if (now - pending.armedAt >= 1000) {
                pending.armedAt = now;
                ss.set(PENDING_KEY, pending);
            }
            if (monitor.lastState !== 'awaiting-target-url') {
                monitor.lastState = 'awaiting-target-url';
                log(`Stage A: watching for the fork target URL (currently ${location.pathname})`);
            }
            return null;
        }
        // Away from the fork flow: the landing must be confirmed within the
        // pending window (page identity may still be rendering), otherwise the
        // intent is stale and the temporary state is dropped — no formal task
        // was ever created, so nothing else needs cleaning up.
        if (!freshPending(pending, now)) {
            ss.del(PENDING_KEY);
            log('Fork URL watch expired before the browser navigated to a confirmed target repository URL; pending state cleared (no task was ever created).');
            stopForkMonitor();
            return null;
        }
        if (confirmForkLanding(pending)) return promotePendingToTask(pending);
        if (monitor.lastState !== 'unconfirmed-url') {
            monitor.lastState = 'unconfirmed-url';
            log(`Stage A: ${location.pathname} is not a confirmed fork of ${pending.upstream} (wrong path or unverified identity) — no formal task yet.`);
        }
        return null;
    }

    function abortForkTask(reason) {
        ss.del(TASK_KEY);
        ss.del(PENDING_KEY);
        log(reason);
        stopForkMonitor();
    }

    // -----------------------------------------------------------------
    // Post-fork completion delay (CONFIG.postForkReadyDelay, in ms).
    // The stages are deliberately distinct — never merged into one timeout:
    //   1. fork creation wait          — stage A/B + monitor until complete repo page
    //   2. fork completion confirmed   — inspectRepositoryPage.complete === true;
    //                                    recorded as task.forkConfirmedAt = now
    //   3. post-completion delay       — task.forkConfirmedAt + postForkReadyDelay;
    //                                    nothing opens before this exact moment
    //   4. open the Actions tab        — openActionsInBackground(task)
    //   5. Phase 3 page interaction    — the background tab's own state machine
    // The wait is armed at most once per task (monitor.openTimer guard), and
    // it is an EXTRA wait: it does not shorten or consume the 1h taskTimeout.
    // -----------------------------------------------------------------
    function armPostReadyOpen(task) {
        if (monitor.openTimer) return;   // one wait per task; never duplicate
        const dueAt = Number(task.forkConfirmedAt) + CONFIG.postForkReadyDelay;
        const delay = Math.max(0, dueAt - Date.now());
        monitor.openTimer = setTimeout(() => {
            monitor.openTimer = 0;
            completePostReadyOpen(task.id);
        }, delay);
    }

    function completePostReadyOpen(taskId) {
        if (!monitor.running || monitor.done) return;
        const task = ss.get(TASK_KEY);
        if (!task || typeof task !== 'object' || task.id !== taskId) {
            // Task cancelled/cleared during the delay: never open Actions.
            log('Post-fork wait cancelled: task no longer present; Actions tab will not open.');
            stopForkMonitor();
            return;
        }
        const now = Date.now();
        if (typeof task.createdAt !== 'number' || now - task.createdAt >= CONFIG.taskTimeout) {
            abortForkTask('Fork task expired during the post-completion wait; task cleared.');
            return;
        }
        const dueAt = Number(task.forkConfirmedAt) + CONFIG.postForkReadyDelay;
        if (now < dueAt) {   // never open early (clock granularity / early call)
            armPostReadyOpen(task);
            return;
        }
        // Re-validate identity at the moment of opening: if the page is no
        // longer the confirmed fork (navigated away / identity mismatch),
        // do not open the Actions tab.
        const result = inspectRepositoryPage(task);
        if (!result.complete) {
            abortForkTask(`Fork target ${task.owner}/${task.repo} is no longer confirmed (${result.state}); Actions tab will not open.`);
            return;
        }
        // Consume the task before opening anything, so SPA re-renders and
        // MutationObserver callbacks can never open a second Actions tab.
        ss.del(TASK_KEY);
        monitor.done = true;
        stopForkMonitor();
        log(`Post-fork ${CONFIG.postForkReadyDelay}ms delay complete: opening Actions for ${task.owner}/${task.repo}`);
        openActionsInBackground(task);
    }

    function checkForkTask() {
        if (!monitor.running || monitor.done) return;
        const now = Date.now();

        let task = ss.get(TASK_KEY);
        if (!task || typeof task !== 'object') {
            // No formal task yet: stage A. Promote only on target-URL
            // confirmation; stop when nothing is left to watch.
            task = checkPendingNavigation(now);
            if (!task) return;
        }

        if (typeof task.createdAt !== 'number' || now - task.createdAt >= CONFIG.taskTimeout) {
            abortForkTask('Fork task timed out before a complete repository page appeared; task cleared.');
            return;
        }

        const result = inspectRepositoryPage(task);
        if (!result.complete) {
            if (result.state === 'not-found') {
                task.notFoundCount = (Number(task.notFoundCount) || 0) + 1;
                ss.set(TASK_KEY, task);
                log(`Fork target ${task.owner}/${task.repo} is not reachable (404 attempt ${task.notFoundCount}/${CONFIG.maxNotFound}).`);
                if (task.notFoundCount >= CONFIG.maxNotFound) {
                    abortForkTask(`Fork target ${task.owner}/${task.repo} is not reachable after ${task.notFoundCount} attempts; aborting.`);
                    return;
                }
            } else if (Number(task.notFoundCount)) {
                task.notFoundCount = 0;
                ss.set(TASK_KEY, task);
            }
            if (result.state !== monitor.lastState) {
                monitor.lastState = result.state;
                log(`Still waiting (${result.state}): ${result.detail}`);
            }
            return;
        }

        // Fork creation is now CONFIRMED complete (inspectRepositoryPage
        // returned complete). Start the extra postForkReadyDelay wait which
        // runs AFTER this confirmation — it is not part of the fork-creation
        // wait and never starts before this point. The Actions tab opens only
        // after the full delay has elapsed (completePostReadyOpen).
        if (!task.forkConfirmedAt) {
            task.forkConfirmedAt = now;
            ss.set(TASK_KEY, task);
            log(`Fork creation confirmed complete: ${task.owner}/${task.repo} — waiting ${CONFIG.postForkReadyDelay}ms after completion before opening Actions.`);
            armPostReadyOpen(task);
            return;
        }
        if (now < task.forkConfirmedAt + CONFIG.postForkReadyDelay) {
            armPostReadyOpen(task);   // still inside the required delay; never open early
            return;
        }
        completePostReadyOpen(task.id);
    }

    function scheduleForkCheck() {
        if (!monitor.running || monitor.done || monitor.scheduled) return;
        monitor.scheduled = true;
        const run = () => {
            monitor.scheduled = false;
            checkForkTask();
        };
        if (typeof queueMicrotask === 'function') queueMicrotask(run);
        else Promise.resolve().then(run);
    }

    // Poll delay grows with elapsed time since the formal task started:
    // 5s at first, then 10s / 20s / 30s / 60s as the fork takes longer (the
    // task itself is aborted at 1h from that start). Stage A (pending) polls
    // at the base interval — its own lifetime is governed by pendingTtl,
    // which is not the completion window.
    function pollIntervalFor(task) {
        let interval = CONFIG.pollInterval;
        const elapsed = Date.now() - (Number(task.createdAt) || Date.now());
        for (const step of CONFIG.pollBackoff) {
            if (elapsed >= step.afterMs) interval = step.intervalMs;
        }
        return interval;
    }

    function scheduleNextPoll() {
        if (!monitor.running || monitor.done) return;
        const task = ss.get(TASK_KEY);
        const pending = task && typeof task === 'object' ? null : readPending();
        if (!(task && typeof task === 'object') && !pending) return;
        const delay = task && typeof task === 'object' ? pollIntervalFor(task) : CONFIG.pollInterval;
        if (monitor.pollTimer) return;   // a poll chain is already scheduled
        monitor.pollTimer = setTimeout(() => {
            monitor.pollTimer = 0;
            if (!monitor.running || monitor.done) return;
            checkForkTask();
            scheduleNextPoll();
        }, delay);
    }

    function stopForkMonitor() {
        if (monitor.observer) {
            try { monitor.observer.disconnect(); } catch { /* ignore */ }
            monitor.observer = null;
        }
        if (monitor.pollTimer) { clearTimeout(monitor.pollTimer); monitor.pollTimer = 0; }
        if (monitor.expiryTimer) { clearTimeout(monitor.expiryTimer); monitor.expiryTimer = 0; }
        if (monitor.openTimer) { clearTimeout(monitor.openTimer); monitor.openTimer = 0; }
        for (const { target, type, fn } of monitor.listeners) {
            try { target.removeEventListener(type, fn, true); } catch { /* ignore */ }
        }
        monitor.listeners = [];
        monitor.running = false;
        monitor.scheduled = false;
    }

    // One deadline for whichever record is live: the formal task's 1h
    // completion window, or the stage-A pending cleanup window. Re-checked
    // against storage at fire time, never assumed from the arming moment.
    function nextDeadline() {
        const task = ss.get(TASK_KEY);
        if (task && typeof task === 'object' && typeof task.createdAt === 'number') {
            return task.createdAt + CONFIG.taskTimeout;
        }
        const pending = readPending();
        if (pending) return pending.armedAt + CONFIG.pendingTtl;
        return 0;
    }

    function armExpiry() {
        if (monitor.expiryTimer) { clearTimeout(monitor.expiryTimer); monitor.expiryTimer = 0; }
        const deadline = nextDeadline();
        if (!deadline) return;
        monitor.expiryTimer = setTimeout(() => {
            monitor.expiryTimer = 0;
            checkForkTask();   // aborts a stale task / clears stale pending / promotes on landing
            if (monitor.running && !monitor.done) {
                armExpiry();
                scheduleNextPoll();
            }
        }, Math.max(0, deadline - Date.now()) + 50);
    }

    function startWatch() {
        if (monitor.running) {
            scheduleForkCheck();
            return;
        }
        monitor.running = true;
        monitor.done = false;
        monitor.lastState = '';

        // Primary: DOM mutations (works in hidden tabs; not subject to timer
        // throttling). Polling below is only a fallback for missed mutations
        // and for the expiry check.
        if (typeof MutationObserver === 'function' && document.documentElement) {
            try {
                monitor.observer = new MutationObserver(scheduleForkCheck);
                monitor.observer.observe(document.documentElement, {
                    childList: true,
                    subtree: true,
                    characterData: true,
                });
            } catch { monitor.observer = null; }
        }

        const onPageEvent = () => scheduleForkCheck();
        const docEvents = ['turbo:load', 'turbo:render', 'turbo:frame-load', 'pjax:end', 'pageshow', 'visibilitychange'];
        for (const type of docEvents) {
            document.addEventListener(type, onPageEvent, true);
            monitor.listeners.push({ target: document, type, fn: onPageEvent });
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('popstate', onPageEvent);
            monitor.listeners.push({ target: window, type: 'popstate', fn: onPageEvent });
        }

        armExpiry();
        checkForkTask();
        if (monitor.running && !monitor.done) scheduleNextPoll();
    }

    // Start (or refresh) the watch. The same monitor serves both stages and
    // picks its behaviour from storage on every check: no formal task yet
    // means stage A (pending), a live task means the completion phase.
    function startPendingWatch() {
        if (readPending()) startWatch();
    }

    function startForkMonitor() {
        const task = ss.get(TASK_KEY);
        if (task && typeof task === 'object') startWatch();
    }

    function openActionsInBackground(task) {
        const attemptId = uuid();
        const base = `${task.owner}/${task.repo}`;
        writeAttempt(attemptId, {
            status: 'opening',
            repo: base,
            note: 'opened after fork redirect',
            clicked: false,   // set true if the enable button is actually clicked in Phase 3
        });
        log(`Fork page reached: ${base} — opening Actions in a background tab.`);

        let tab = null;
        try {
            tab = GM_openInTab(`https://github.com/${base}/actions${HASH_PREFIX}${attemptId}`, {
                active: false,
                insert: true,
                setParent: true,
            });
        } catch (error) {
            log('GM_openInTab threw:', error);
        }
        if (!tab) {
            writeAttempt(attemptId, { status: 'failed', note: 'could not open background tab' });
            return;
        }

        const closeTab = () => { try { tab.close(); } catch { /* ignore */ } };
        let poller = 0;
        let listenerId = 0;
        let watchdog = 0;
        let stopped = false;
        const stopPolling = () => { if (poller) { clearInterval(poller); poller = 0; } };
        // Idempotent teardown: every channel (value-change listener, poller,
        // watchdog) is removed exactly once, whichever finishes first. After
        // stopAll, no late attempt update can schedule anything again.
        const stopAll = () => {
            if (stopped) return;
            stopped = true;
            stopPolling();
            if (listenerId && typeof GM_removeValueChangeListener === 'function') {
                try { GM_removeValueChangeListener(listenerId); } catch { /* ignore */ }
                listenerId = 0;
            }
            if (watchdog) { clearTimeout(watchdog); watchdog = 0; }
        };

        const checkFinished = () => {
            if (stopped) return;
            const rec = readAttempts()[attemptId];
            if (rec && isTerminalStatus(rec.status)) {
                log('Background task finished:', rec.status, rec.note || '');
                stopAll();
                setTimeout(closeTab, 1500);
            }
        };
        try {
            listenerId = GM_addValueChangeListener(ATTEMPTS_KEY, checkFinished) || 0;
        } catch { listenerId = 0; }
        poller = setInterval(checkFinished, 2000);

        // Hard watchdog: the background tab must never linger forever.
        watchdog = setTimeout(() => {
            watchdog = 0;
            if (stopped) return;
            const rec = readAttempts()[attemptId];
            if (!rec || rec.status === 'opening') {
                writeAttempt(attemptId, { status: 'failed', note: 'watchdog timeout' });
                stopAll();
                closeTab();
            }
        }, CONFIG.pageTimeout + CONFIG.verifyTimeout + 15000);
    }

    // A tab that reloads while a fork flow is still in progress resumes the
    // matching watch: a fresh formal task continues phase 2; a fresh pending
    // record continues stage A (and promotes immediately if this load already
    // landed on the target URL). A tab that loads directly on a fork form page
    // arms the URL-transition watch from page state even when no submit/click
    // event was captured. Stale records are cleared, never carried forward.
    if (!(location.hash || '').startsWith(HASH_PREFIX)) {
        const savedTask = ss.get(TASK_KEY);
        const savedPending = readPending();
        const now = Date.now();
        if (savedTask && typeof savedTask === 'object' && typeof savedTask.createdAt === 'number' &&
            now - savedTask.createdAt < CONFIG.taskTimeout) {
            ss.del(PENDING_KEY);
            startForkMonitor();
        } else {
            if (savedTask && typeof savedTask === 'object') ss.del(TASK_KEY);
            if (savedPending && !freshPending(savedPending, now)) ss.del(PENDING_KEY);
            armForkPageWatch();
            startPendingWatch();
        }
    }

    // ---------------------------------------------------------------
    // Phase 3: the background tab on the fork's Actions page.
    // Browser interaction ONLY — no body/permission API probe, no backend
    // verification that Actions is enabled. The job is to attempt GitHub's
    // first-time Actions authorization interaction, not to prove backend
    // permission state. Entry is gated by the attempt id in the URL hash,
    // so only the tab opened for this attempt acts, and only on the right
    // repository.
    //
    // Outcomes (all terminal; finish() is idempotent):
    //   'no-action-needed' — rendered Actions page, no authorization button
    //                        (nothing to click; NOT a failure)
    //   'done'             — button found -> clicked once (clicked:true) and
    //                        the page rendered normally afterwards without
    //                        the pending-authorization banner / a clear error
    //   'failed'           — clear failures: 404 after reloads, navigated
    //                        away, click revealed 404, or the prompt was
    //                        still shown after the limited verifyTimeout
    //   'unknown'          — state could not be recognized (still loading /
    //                        churning / DOM read failure at timeout); never
    //                        fake success
    // 404 pages still reload up to maxReloads (existing behaviour).
    // `terminated` / `disposed` make late results no-ops; disposed covers
    // the reload handoff, where the attempt stays open but this instance
    // stops acting on it.
    // ---------------------------------------------------------------

    function findEnableButton(root) {
        const candidates = root.querySelectorAll(
            'button, [role="button"], input[type="button"], input[type="submit"], a'
        );
        for (const el of candidates) {
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
            if (el.getClientRects().length === 0) continue;
            const label = normalize(el.textContent || el.value || '');
            if (label === CONFIG.enableButtonText) return el;
            // Primer tooltip-host pattern: the visible label lives in an
            // aria-describedby tooltip, not inside the button element.
            const tipIds = el.getAttribute('aria-describedby');
            if (!label && tipIds) {
                for (const tipId of tipIds.split(/\s+/)) {
                    const tip = document.getElementById(tipId);
                    if (tip && normalize(tip.textContent) === CONFIG.enableButtonText) return el;
                }
            }
        }
        return null;
    }

    if ((location.hash || '').startsWith(HASH_PREFIX)) {
        const attemptId = location.hash.slice(HASH_PREFIX.length);

        // First terminal verdict wins: finish() is idempotent, and the
        // `terminated` / `disposed` flags below make every late result
        // (post-click tick, timer) a no-op. disposed covers the reload
        // handoff, where the attempt stays open but this script instance
        // stops acting on it.
        let terminated = false;
        let disposed = false;
        const finish = (status, note, closeDelay) => {
            if (terminated) return;
            terminated = true;
            writeAttempt(attemptId, { status, note });
            log(status, note || '');
            // deno-lint-ignore no-window no-window-prefix
            setTimeout(() => { try { window.close(); } catch { /* best effort */ } }, closeDelay);
        };

        (async () => {
            const rec = readAttempts()[attemptId];
            if (!rec || rec.status !== 'opening' || !freshAttempt(rec.t)) {
                log('No matching pending attempt for this tab; nothing to do.');
                disposed = true;
                return;
            }
            const expected = `/${rec.repo}/actions`;
            if (location.pathname.replace(/\/+$/, '') !== expected) {
                finish('failed', 'attempt repo does not match this page', 2000);
                return;
            }

            const reloadKey = `ghfaa:reloads:${attemptId}`;
            const deadline = Date.now() + CONFIG.pageTimeout;
            let lastLen = -1;
            let stableTicks = 0;

            // Read the current page text/title/rendered-ness. A DOM read
            // failure degrades to the empty reading (unknown) — it never
            // throws out of the loop and never counts toward any success.
            function readPageState() {
                try {
                    const text = normalize(document.body && document.body.innerText);
                    const pageTitle = document.title || '';
                    return {
                        text,
                        pageTitle,
                        rendered: document.readyState === 'complete' && text.length > 200,
                    };
                } catch {
                    return { text: '', pageTitle: '', rendered: false };
                }
            }

            const is404 = (reading) => reading.text.includes(CONFIG.notFoundText)
                || /^Page not found/i.test(reading.pageTitle);

            const remainsOnActionsPage = () => {
                const here = location.pathname.replace(/\/+$/, '');
                return here === expected || here.startsWith(`${expected}/`);
            };

            // Track whether the rendered content is stable between readings
            // (two consecutive polls with ~same text). Used only to avoid
            // concluding from a single mid-render/DOM-churn snapshot.
            function trackStability(reading) {
                if (reading.rendered && Math.abs(reading.text.length - lastLen) <= 3) {
                    stableTicks += 1;
                } else {
                    stableTicks = 0;
                }
                lastLen = reading.text.length;
                return stableTicks;
            }

            // Limited post-click wait: after the click the page may navigate
            // or re-render. Completion is a RENDERED expected Actions page
            // with no pending-authorization banner and no clear error — NOT
            // "the banner/button disappeared" alone (a loading or 404 page is
            // not success). No backend permission verification is performed.
            //   clear completion -> 'done'
            //   clear failure    -> 'failed' (404 / navigated away / prompt persists)
            //   still loading    -> wait up to verifyTimeout
            //   unrecognizable   -> 'unknown' (never fake success)
            async function waitForPostClickOutcome() {
                const verifyDeadline = Date.now() + CONFIG.verifyTimeout;
                let verifyLastLen = -1;
                let verifyStable = 0;
                let lastReading = null;
                while (!terminated && !disposed && Date.now() < verifyDeadline) {
                    await sleep(CONFIG.pollInterval);
                    if (terminated || disposed) return;
                    if (!remainsOnActionsPage()) {
                        finish('failed', 'tab navigated away from the Actions page', 2000);
                        return;
                    }
                    const reading = readPageState();
                    lastReading = reading;
                    if (is404(reading)) {
                        finish('failed', 'enable button clicked, but the page went to 404', 4000);
                        return;
                    }
                    if (!reading.rendered) {   // still loading: limited wait
                        verifyStable = 0;
                        verifyLastLen = reading.text.length;
                        continue;
                    }
                    if (reading.text.includes(CONFIG.warningText)) {
                        // Still showing the authorization prompt: not complete.
                        // Keep waiting (limited), never report success.
                        verifyStable = 0;
                        verifyLastLen = reading.text.length;
                        continue;
                    }
                    if (Math.abs(reading.text.length - verifyLastLen) <= 3) {
                        verifyStable += 1;
                    } else {
                        verifyStable = 0;
                    }
                    verifyLastLen = reading.text.length;
                    if (verifyStable >= 1) {
                        // Rendered expected Actions page, no prompt, no error.
                        finish('done', 'workflows enabled', 2500);
                        return;
                    }
                }
                if (terminated || disposed) return;
                if (lastReading && lastReading.rendered && lastReading.text.includes(CONFIG.warningText)) {
                    finish('failed', 'enable button clicked, but the warning never went away', 4000);
                    return;
                }
                finish('unknown',
                    'enable button clicked, but the page state was not recognizable (still loading or churning)',
                    4000);
            }

            while (!terminated && !disposed && Date.now() < deadline) {
                await sleep(CONFIG.pollInterval);
                if (terminated || disposed) return;

                // If this tab navigated somewhere else, stop touching buttons.
                if (!remainsOnActionsPage()) {
                    finish('failed', 'tab navigated away from the Actions page', 2000);
                    return;
                }

                const reading = readPageState();

                // Fork may still be materializing: retry the page a few times.
                // A 404 is an inconclusive page state, not a success/failure verdict.
                if (is404(reading)) {
                    const reloads = Number(ss.get(reloadKey) || 0);
                    if (reloads < CONFIG.maxReloads) {
                        ss.set(reloadKey, reloads + 1);
                        log('Actions page not ready (404); reloading in 3s.');
                        disposed = true;   // hand the attempt to the reloaded document
                        setTimeout(() => location.reload(), 3000);
                        return;
                    }
                    finish('failed', 'Actions page still 404 after reloads', 2000);
                    return;
                }

                const stable = trackStability(reading);

                // 2.2 Found the authorization button: click ONCE, record that
                // the click actually ran, then wait for navigation/render.
                let button = null;
                try { button = findEnableButton(document); } catch { button = null; }
                if (button) {
                    log('Found the official enable button; clicking it.');
                    try {
                        button.click();
                    } catch (error) {
                        log('Enable button click threw:', error);
                        finish('failed', 'enable button click failed', 4000);
                        return;
                    }
                    writeAttempt(attemptId, { clicked: true });
                    await waitForPostClickOutcome();
                    return;
                }

                // 2.1 No authorization button present.
                if (reading.rendered) {
                    if (reading.text.includes(CONFIG.warningText)) {
                        // Explicit "enable workflows" prompt is visible but no
                        // button is available yet: never misjudge this as done.
                        continue;
                    }
                    if (stable >= 1) {
                        finish('no-action-needed',
                            'no authorization button on the Actions page; nothing to do',
                            2500);
                        return;
                    }
                }
                // Still loading / not yet stable -> keep detecting (pageTimeout bounds it).
            }

            if (!terminated && !disposed) {
                finish('unknown', 'timed out waiting for a recognizable Actions page state', 3000);
            }
        })().catch((error) => {
            log('Unexpected error:', error);
            finish('failed', `unexpected error: ${error && error.message}`, 3000);
        });
    }
})();
