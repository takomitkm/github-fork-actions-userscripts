// ==UserScript==
// @name         GitHub - Auto Enable Actions After Fork
// @namespace    https://github.com/takomitkm
// @version      3.7.0
// @description  After you click "Create fork", waits until the new fork is a complete GitHub repository page AND the "Forking ... It should only take a few seconds" banner is gone (the 1-hour window starts only once the browser has actually landed on the target repository URL), then waits an extra postForkReadyDelay (5000ms) after that confirmation before opening the fork's Actions page in a background tab (active:false). On the Actions page (browser interaction only, no backend permission verification): if a stable disabled-workflows page with the official enable button is shown it clicks the button once, then requires a positive stable Actions-page state for done; if no authorization button is needed it finishes as no-action-needed. Never intercepts the fork itself. Works for every repository.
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
 *            user's REAL "Create fork" intent (form submit or button click,
 *            incl. clicks on inner SVG/span via closest(), matched by button
 *            text — never by fragile CSS classes) as lightweight PENDING state
 *            in sessionStorage. Merely opening a fork page arms NOTHING: no
 *            page-source pending (parent meta only proves a fork RELATION, not
 *            that this flow created it, so a later visit to an existing fork
 *            must never promote). NO formal task is created here and the
 *            1-hour completion TTL does NOT run: time spent sitting on the
 *            fork page costs nothing. A submit counts when (a) its submitter
 *            is the "Create fork" button, or (b) event.submitter is null and
 *            the submitted form is confirmed to be the fork form. Pending has
 *            an absolute cap (pendingMaxAge) plus an away-from-flow grace
 *            (pendingTtl); only the fork form and upstream root count as in
 *            flow — ordinary upstream subpages never refresh it. The pending
 *            state only stores the upstream page; the fork target (owner/repo)
 *            is NOT guessed. GitHub's own fork behavior is not modified.
 *
 *   Stage B (waiting for the fork to be created) — the formal task is created
 *            only once BOTH conditions are confirmed: a real submit/click
 *            intent was captured (source 'submit' or 'click'), and the URL has
 *            actually left the fork flow and landed on a repository that is
 *            NOT the upstream and whose identity says it is this fork
 *            (octolytics parent meta = the upstream repo; fallback: the
 *            repository belongs to the signed-in user). At that moment — not
 *            at fork-page open, click, or submit — the task record
 *            (owner/repo resolved from the landing URL) is written and the
 *            1-hour TTL clock starts. An ordinary repository navigation without
 *            any real pending intent can never start a task.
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
 *            verification. Explicit page states: loading / error / disabled
 *            ('authorization-required') / no-workflows / usable / unknown.
 *              - confirm known disabled banner + official enable button +
 *                stable text BEFORE clicking; click ONCE (recorded clicked:true)
 *              - post-click: only a stable POSITIVELY identified usable Actions
 *                page (or explicit no-workflows) -> 'done'. Banner/button
 *                disappearing alone is NEVER success; loading / error / other
 *                prompts / unknown -> not success. Prompt still shown after
 *                verifyTimeout -> 'failed'; still loading/unrecognizable ->
 *                'unknown'
 *              - already-usable or no-workflows page without a button ->
 *                'no-action-needed' (not a failure)
 *              - 404 page -> reload up to maxReloads, then fail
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
        // Positive Actions-page evidence for the post-enable / already-enabled
        // state. Observed on a real public Actions page on 2026-12-29
        // (octocat/Hello-World/actions): title "All Workflow Runs · GitHub" and
        // visible text "All workflows" / "Workflow runs". Whether these exact
        // markers are also present on a freshly-enabled FORK (with and without
        // workflow files) still needs real-browser manual verification — see
        // README 手动测试清单. Text matching only; no invented CSS selectors.
        actionsReadyMarkers: ['all workflows', 'workflow runs'],
        noWorkflowsRe: /\bno workflows\b|does not have any workflows|\bhas no workflows\b/i,
        signInTitleRe: /^Sign in to GitHub\b/i,
        // GitHub shows an in-progress banner like
        //   "Forking owner/repo. It should only take a few seconds."
        // while the fork is being created. The primary fork-flow markers are
        // structural (the /fork form, the "Create fork" control, the
        // include-fragment[src*="/fork"] progress poll — all checked separately
        // in inspectRepositoryPage). This combined-phrase regex is only the text
        // fallback for the banner, and it deliberately requires "forking" and
        // "it should only take a few seconds" to appear together: a README that
        // merely contains the word "forking" (or the phrase on its own) must NOT
        // block completion. The full banner is still caught here (double check).
        forkInProgressRe: /\bforking\s+[a-z0-9_.-]+\/[a-z0-9_.-]+[.!?]?\s+it should only take a few seconds\b/i,

        taskTimeout: 60 * 60 * 1000,  // target URL confirmed -> complete repository page must appear within this (1h)
        // Pending (stage A) lifecycle — kept SEPARATE from the formal task and
        // its 1h TTL. pendingTtl is the grace window AFTER the tab leaves the
        // fork flow (short, to catch the redirect while the target renders);
        // pendingMaxAge is an ABSOLUTE cap measured from the intent, so pending
        // can never live forever even if the user keeps browsing the upstream.
        pendingTtl: 5 * 60 * 1000,    // away-from-fork-flow grace window (NOT the 1h completion clock)
        pendingMaxAge: 15 * 60 * 1000, // absolute lifetime of a stage-A intent (ms)
        pageTimeout: 90 * 1000,       // background tab: time to find the action UI / settle
        verifyTimeout: 30 * 1000,     // after clicking enable: bounded wait for the post-click navigation/render to settle (see pageStableReads)
        // Phase 3 page stability: the number of CONSECUTIVE reads whose
        // normalized text is identical before a "rendered" conclusion is trusted.
        // With the real pollInterval (5s) this is 2 x 5s = 10s of calm — NOT the
        // "16 ticks ≈ 8s" the removed code mislabelled (16 x 5s is 80s).
        pageStableReads: 2,
        postForkReadyDelay: 5000,     // ms EXTRA wait AFTER fork completion is confirmed, BEFORE opening the Actions tab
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
    // Normalize typographic quotes to ASCII as well: GitHub's real fork banner
    // renders "Workflows aren’t ..." with a curly apostrophe (U+2019), while
    // the configured banner text uses a straight one. Without this the known
    // disabled banner is not matched and Phase 3 falls into 'unknown'.
    const normalize = (text) => (text || '')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/\s+/g, ' ')
        .trim();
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

    // GM attempt map, shared across tabs. Every GM call is exception-isolated:
    // one throwing GM API must never break the fork monitor, and a corrupt or
    // expired map must never be trusted. readAttempts() always returns a plain
    // object (pruning expired/corrupt entries); writeAttempt() returns whether
    // the write actually succeeded so callers can fail honestly instead of
    // pretending a result was recorded.
    function readAttempts() {
        let value = null;
        try {
            value = GM_getValue(ATTEMPTS_KEY, null);
        } catch (error) {
            log('GM_getValue failed while reading attempts:', error);
            return {};
        }
        if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
        const now = Date.now();
        const map = {};
        for (const key of Object.keys(value)) {
            const rec = value[key];
            if (!rec || typeof rec !== 'object' || typeof rec.t !== 'number') continue;
            if (now - rec.t > CONFIG.attemptTTL) continue;
            map[key] = rec;
        }
        return map;
    }

    function writeAttempt(id, patch) {
        const now = Date.now();
        let source = null;
        try {
            source = GM_getValue(ATTEMPTS_KEY, null);
        } catch (error) {
            log('GM_getValue failed while writing attempt:', error);
            return false;
        }
        let map = {};
        if (source && typeof source === 'object' && !Array.isArray(source)) {
            for (const key of Object.keys(source)) {
                const rec = source[key];
                if (!rec || typeof rec !== 'object' || typeof rec.t !== 'number') continue;
                if (now - rec.t > CONFIG.attemptTTL) continue;
                map[key] = rec;
            }
        }
        map[id] = {
            ...(map[id] && typeof map[id] === 'object' ? map[id] : {}),
            ...patch,
            t: now,
        };
        try {
            GM_setValue(ATTEMPTS_KEY, map);
            return true;
        } catch (error) {
            log('GM_setValue failed while writing attempt:', error);
            return false;
        }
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

    // Is the tab still inside the fork flow for this pending?
    // Only two states count as "in flow":
    //   - the fork FORM page for THIS upstream (/OWNER/REPO/fork);
    //   - the upstream repository ROOT (the queued/async fork can redirect
    //     back to /OWNER/REPO before landing on the new fork).
    // Ordinary upstream subpages (issues, pulls, actions, blob, …) are NOT
    // the fork flow — they must not refresh pending forever.
    function isInForkFlow(pending, pathname) {
        const here = String(pathname || '').replace(/\/+$/, '');
        const upstream = String(pending.upstream || '').replace(/\/+$/, '');
        if (!upstream) return false;
        if (here === upstream) return true;
        if (!CONFIG.forkPageRe.test(here)) return false;
        const segments = here.split('/').filter(Boolean);
        return segments.length === 3 && `/${segments[0]}/${segments[1]}` === upstream;
    }

    // Pending lifecycle (separate from the formal task's 1h TTL):
    //   absolute cap  = armedAt + pendingMaxAge (never extended)
    //   away window   = lastSeenAt + pendingTtl  (only applies once the tab
    //                   has left the fork flow; in-flow refreshes lastSeenAt)
    // Fresh = not past the absolute cap AND (in flow OR still within the
    // away window). An expired pending can never create a formal task.
    function freshPending(pending, now = Date.now()) {
        if (typeof pending.armedAt !== 'number') return false;
        if (now - pending.armedAt >= CONFIG.pendingMaxAge) return false;
        if (isInForkFlow(pending, location.pathname)) return true;
        const lastSeen = typeof pending.lastSeenAt === 'number' ? pending.lastSeenAt : pending.armedAt;
        return now - lastSeen < CONFIG.pendingTtl;
    }

    // Recording an intent only writes stage-A pending state. A new intent
    // replaces any previous pending (one fork flow per tab at a time) and
    // drops a formal task the tab has navigated away from; it never starts
    // the completion TTL by itself. Only REAL user intents are recorded:
    // source 'submit' or 'click'. There is deliberately NO source:'page'
    // arm: merely opening /OWNER/REPO/fork must never create a pending that
    // could later promote (an existing fork's parent meta only proves a fork
    // RELATION, not that it was created by this flow). Prefer no misfire.
    function recordForkIntent(source) {
        const upstream = forkUpstream();
        if (!upstream) return;
        if (source !== 'submit' && source !== 'click') return;
        const pending = {
            upstream,       // the page where Create fork was clicked/submitted
            source,         // 'submit' | 'click'
            armedAt: Date.now(),      // absolute cap anchor (never extended)
            lastSeenAt: Date.now(),   // refreshed only while in the fork flow
        };
        ss.del(TASK_KEY);          // this tab left any previous fork flow
        stopForkMonitor();
        ss.set(PENDING_KEY, pending);
        log('Fork creation intent recorded via', source,
            '(stage A — no formal task, no 1h TTL yet):', upstream,
            '— the 1h watch starts only when the target repository URL is confirmed');
        startPendingWatch();
    }

    // Resume a REAL captured intent watch after SPA navigation / reload.
    // Never arms pending from page state alone (no page-source fallback).
    function resumeForkWatch() {
        const pending = readPending();
        if (pending && freshPending(pending)) {
            if (!monitor.running) startPendingWatch();
            else scheduleForkCheck();
        }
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

    // GitHub navigations are SPA (Turbo/pjax) and do not re-inject the script.
    // On navigation events only RESUME an already-captured real intent watch;
    // never arm pending from page state alone (avoids the existing-fork misfire).
    for (const type of ['turbo:render', 'pjax:end']) {
        document.addEventListener(type, () => resumeForkWatch(), true);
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
    // 2026-12-26/29. GitHub serves two repository UI shapes:
    //   old/classic pages: route-controller/files, octolytics nwo + parent meta,
    //                      main#js-repo-pjax-container, #repo-content-pjax-container,
    //                      turbo-frame#repo-content-turbo-frame, react-app[data-ssr]
    //   modern React UI (seen while logged in): react-app-name=code-view,
    //                      data-router-route-id=codeViewRepoRoute, current-repo-nwo,
    //                      main#ui-service-main-content, data-testid=fork-parent,
    //                      data-testid=directory-content, data-testid=repo-name-link
    // Both shapes are supported; only semantic hooks (meta, ids, data-testid,
    // aria-label) are used, never hashed CSS class names.
    const REPO_ROUTE_PATTERN = '/:user_id/:repository';
    const REPO_ROUTE_PATTERN_MODERN = '/$owner/$repo/';

    function isModernRepoUi() {
        return metaContent('react-app-name') === 'code-view'
            || metaContent('data-router-route-id') === 'codeViewRepoRoute'
            || Boolean(document.querySelector('main#ui-service-main-content'));
    }

    function currentRepoNwo() {
        return metaContent('octolytics-dimension-repository_nwo') || metaContent('current-repo-nwo');
    }

    function forkParentPathFromDom() {
        try {
            const host = document.querySelector('[data-testid="fork-parent"]');
            if (!host) return '';
            const link = host.querySelector('a[href]');
            return link ? pathOfHref(link.getAttribute('href')) : '';
        } catch { return ''; }
    }

    function forkParentPath() {
        const meta = metaContent('octolytics-dimension-repository_parent_nwo');
        if (meta) return `/${meta}`;
        return forkParentPathFromDom();
    }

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

        // 1. Repository route + identity metadata (classic or modern React UI).
        const modern = isModernRepoUi();
        const nwo = currentRepoNwo();
        if (!sameRepo(nwo, `${task.owner}/${task.repo}`)) {
            return { complete: false, state: 'identity-mismatch', detail: `page identity is "${nwo || 'missing'}"` };
        }
        if (!modern) {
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
        } else {
            const routeId = metaContent('data-router-route-id');
            const appName = metaContent('react-app-name');
            const pattern = metaContent('route-pattern');
            if (routeId && routeId !== 'codeViewRepoRoute'
                && appName !== 'code-view'
                && pattern !== REPO_ROUTE_PATTERN_MODERN) {
                return { complete: false, state: 'not-repo-route', detail: 'modern route meta does not describe a repository home' };
            }
            const parentPath = forkParentPath();
            if (parentPath && !sameRepo(parentPath, task.upstream)) {
                return { complete: false, state: 'identity-mismatch', detail: `fork parent is "${parentPath}"` };
            }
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
        const oldMain = document.querySelector('main#js-repo-pjax-container');
        const oldContent = document.querySelector('#repo-content-pjax-container');
        const oldFrame = document.querySelector('turbo-frame#repo-content-turbo-frame');
        const newMain = document.querySelector('main#ui-service-main-content');
        const nav = document.querySelector('nav[aria-label="Repository"]');
        const oldShell = Boolean(oldMain && oldContent && oldFrame && nav);
        const newShell = Boolean(modern && newMain && nav);
        if (!oldShell && !newShell) {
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
        //    placeholder). Classic home pages ship an SSR react-app with
        //    embeddedData inside #repo-content-pjax-container; the modern React
        //    UI renders inside main#ui-service-main-content with a directory
        //    content table.
        let contentText = '';
        if (oldShell) {
            if (oldFrame.hasAttribute('busy') || oldContent.getAttribute('aria-busy') === 'true' ||
                oldContent.querySelector('[aria-busy="true"], progress, [role="progressbar"]')) {
                return { complete: false, state: 'repo-content-loading', detail: 'repository content is still loading' };
            }
            const app = oldContent.querySelector('react-app[data-ssr="true"]');
            const embedded = app && app.querySelector('script[data-target="react-app.embeddedData"]');
            contentText = normalize(oldContent.innerText || oldContent.textContent || '');
            if (!app || !embedded || contentText.length < 20) {
                return { complete: false, state: 'repo-content-not-rendered', detail: 'repository content is not rendered yet' };
            }
        } else {
            contentText = normalize(newMain.innerText || newMain.textContent || '');
            const directory = document.querySelector('[data-testid="directory-content"]');
            if (contentText.length < 40 || (!directory && contentText.length < 200)) {
                return { complete: false, state: 'repo-content-not-rendered', detail: 'repository content is not rendered yet' };
            }
        }

        // 5. Double-check that the fork has actually finished: a repo-looking
        //    page can already be mounted while GitHub is still showing the
        //    "Forking <owner>/<repo>. It should only take a few seconds."
        //    in-progress banner. Require the contextual banner phrase (both
        //    halves together, see CONFIG.forkInProgressRe): plain body text
        //    that merely contains the word "forking" (e.g. a README) or the
        //    "few seconds" phrase alone must NOT block completion.
        const forkInProgressText = `${bodyText} ${contentText}`;
        const forkBanner = CONFIG.forkInProgressRe.exec(forkInProgressText);
        if (forkBanner) {
            return { complete: false, state: 'fork-in-progress', detail: `fork in-progress banner still present ("${normalize(forkBanner[0])}")` };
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
        const parentPath = forkParentPath();
        if (parentPath) return sameRepo(parentPath, pending.upstream);
        const parentMeta = metaContent('octolytics-dimension-repository_parent_nwo');
        if (parentMeta) return sameRepo(parentMeta, upstreamNwo);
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
        // Absolute cap: a pending intent can never live forever, even while
        // the tab keeps sitting in the fork flow.
        if (now - pending.armedAt >= CONFIG.pendingMaxAge) {
            ss.del(PENDING_KEY);
            log('Fork URL watch reached its absolute maximum lifetime; pending state cleared (no task was ever created).');
            stopForkMonitor();
            return null;
        }
        // Still inside this upstream's fork flow: fork form for this upstream,
        // or the upstream repo ROOT (the async/queued fork may redirect back
        // there before landing on the new fork). Ordinary upstream subpages
        // (issues/pulls/actions/blob…) are NOT in flow and never refresh this.
        if (isInForkFlow(pending, location.pathname)) {
            pending.lastSeenAt = now;
            ss.set(PENDING_KEY, pending);
            if (monitor.lastState !== 'awaiting-target-url') {
                monitor.lastState = 'awaiting-target-url';
                log(`Stage A: watching for the fork target URL (currently ${location.pathname})`);
            }
            return null;
        }
        // Away from the fork flow: the landing must be confirmed within the
        // away window (measured from the last time we saw the tab in flow),
        // otherwise the intent is stale and the temporary state is dropped —
        // no formal task was ever created, so nothing else needs cleaning up.
        if (!freshPending(pending, now)) {
            ss.del(PENDING_KEY);
            log('Fork URL watch expired before the browser navigated to a confirmed target repository URL; pending state cleared (no task was ever created).');
            stopForkMonitor();
            return null;
        }
        // Only REAL submit/click intents may ever promote. (No source:'page'
        // pending is created anymore; keep the guard for old stored records.)
        if (pending.source === 'submit' || pending.source === 'click') {
            if (confirmForkLanding(pending)) return promotePendingToTask(pending);
        }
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
        // Open the background Actions attempt BEFORE consuming the task, so a
        // GM storage failure (writeAttempt returning false) leaves the task in
        // place for a later retry instead of silently dropping it.
        log(`Post-fork ${CONFIG.postForkReadyDelay}ms delay complete: opening Actions for ${task.owner}/${task.repo}`);
        const opened = openActionsInBackground(task);
        if (opened === 'storage-failed') {
            // Keep task + monitor alive; the next monitor tick will retry.
            monitor.lastState = 'open-storage-retry';
            return;
        }
        // 'opened' or determinate 'open-failed' (failure already recorded):
        // consume the task and stop the monitor so SPA re-renders / observer
        // callbacks can never open a second Actions tab.
        ss.del(TASK_KEY);
        monitor.done = true;
        stopForkMonitor();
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
        if (pending) {
            const lastSeen = typeof pending.lastSeenAt === 'number' ? pending.lastSeenAt : pending.armedAt;
            return Math.min(pending.armedAt + CONFIG.pendingMaxAge, lastSeen + CONFIG.pendingTtl);
        }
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
        const recorded = writeAttempt(attemptId, {
            status: 'opening',
            repo: base,
            note: 'opened after fork redirect',
            clicked: false,   // set true if the enable button is actually clicked in Phase 3
        });
        if (!recorded) {
            // GM storage is unreliable: the cross-tab handshake cannot work.
            // Do NOT pretend it started; callers may retry while the task is
            // still present instead of silently losing the task.
            log('GM attempt storage unavailable; background Actions attempt not started (will retry).');
            return 'storage-failed';
        }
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
            if (!writeAttempt(attemptId, { status: 'failed', note: 'could not open background tab' })) {
                log('Could not persist the open-failure result either (GM storage unavailable).');
            }
            log('Could not open background Actions tab; attempt marked failed.');
            return 'open-failed';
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
            if (typeof GM_addValueChangeListener === 'function') {
                listenerId = GM_addValueChangeListener(ATTEMPTS_KEY, checkFinished) || 0;
            }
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
        return 'opened';
    }

    // A tab that reloads while a fork flow is still in progress resumes the
    // matching watch: a fresh formal task continues phase 2; a fresh pending
    // record continues stage A (and promotes immediately if this load already
    // landed on the target URL). Reloading directly onto a fork form page with
    // NO captured submit/click intent arms nothing — pending is never created
    // from page state alone. Stale records are cleared, never carried forward.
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
            const persisted = writeAttempt(attemptId, { status, note });
            if (!persisted) {
                log('Could not persist terminal attempt status (GM storage unavailable):', status);
            }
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
            let lastText = null;
            let stableTicks = 0;

            // Read the current page text/title/rendered-ness. A DOM read
            // failure degrades to domOk:false (unknown) — it never throws out
            // of the loop and never counts toward any success.
            function readPageState() {
                try {
                    const text = normalize(document.body && document.body.innerText);
                    const pageTitle = document.title || '';
                    return {
                        domOk: true,
                        text,
                        pageTitle,
                        rendered: document.readyState === 'complete' && text.length > 200,
                    };
                } catch {
                    return { domOk: false, text: '', pageTitle: '', rendered: false };
                }
            }

            const is404 = (reading) => reading.text.includes(CONFIG.notFoundText)
                || /^Page not found/i.test(reading.pageTitle);

            const remainsOnActionsPage = () => {
                const here = location.pathname.replace(/\/+$/, '');
                return here === expected || here.startsWith(`${expected}/`);
            };

            const findButtonSafe = () => {
                try { return findEnableButton(document); } catch { return null; }
            };

            // Stability uses the ACTUAL normalized text (not just its length):
            // consecutive identical readings count as calm. `stable == 1` on the
            // first rendered read, so pageStableReads:2 needs 2 consecutive
            // identical polls (at real pollInterval 5s that is 10s — NOT the
            // removed code's mislabelled "16 ticks ≈ 8s" which was 80s).
            function noteStability(reading) {
                if (!reading.rendered) {
                    lastText = null;
                    stableTicks = 0;
                    return 0;
                }
                if (reading.text === lastText) stableTicks += 1;
                else {
                    lastText = reading.text;
                    stableTicks = 1;
                }
                return stableTicks;
            }

            // Explicit page states (positive evidence only; no fabricated
            // selectors — everything is text/title/readyState based):
            //   'loading'               not readyState complete / DOM too small
            //   'error'                 404 page or sign-in prompt
            //   'authorization-required' the known disabled-workflows banner
            //   'no-workflows'          rendered Actions page with explicit no-workflow text
            //   'usable'                rendered Actions page with positive Actions UI markers
            //   'unknown'               rendered but nothing above matches (never success)
            function classifyActionsPage(reading, button) {
                if (!reading.domOk) return 'unknown';
                if (is404(reading)) return 'error';
                if (CONFIG.signInTitleRe.test(reading.pageTitle)) return 'error';
                if (!reading.rendered) return 'loading';
                const lower = reading.text.toLowerCase();
                if (lower.includes(CONFIG.warningText.toLowerCase())) return 'authorization-required';
                // An enable-like button WITHOUT the known disabled banner is an
                // unrecognized prompt: never click it and never claim success.
                if (button) return 'unknown';
                if (CONFIG.noWorkflowsRe.test(lower)) return 'no-workflows';
                if (CONFIG.actionsReadyMarkers.some((marker) => lower.includes(marker))) return 'usable';
                return 'unknown';
            }

            // Limited post-click wait: after the click the page must reach a
            // POSITIVELY-identified usable Actions state (or explicit no-workflows)
            // with stable text — not merely "the banner/button disappeared".
            //   clear completion -> 'done'
            //   clear failure    -> 'failed' (404 / navigated away / prompt persists / error)
            //   still loading    -> wait up to verifyTimeout
            //   unrecognizable   -> 'unknown' (never fake success)
            async function waitForPostClickOutcome() {
                const verifyDeadline = Date.now() + CONFIG.verifyTimeout;
                let verifyLastText = null;
                let verifyStable = 0;
                let lastReading = null;
                let lastState = 'unknown';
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
                    if (CONFIG.signInTitleRe.test(reading.pageTitle)) {
                        finish('failed', 'enable button clicked, but the page became a sign-in/error page', 4000);
                        return;
                    }
                    const button2 = findButtonSafe();
                    const state2 = classifyActionsPage(reading, button2);
                    lastState = state2;
                    if (state2 === 'usable' || state2 === 'no-workflows') {
                        if (reading.text === verifyLastText) verifyStable += 1;
                        else {
                            verifyLastText = reading.text;
                            verifyStable = 1;
                        }
                        if (verifyStable >= CONFIG.pageStableReads) {
                            finish('done',
                                state2 === 'no-workflows'
                                    ? 'workflows enabled (Actions page shows no workflows)'
                                    : 'workflows enabled (Actions page rendered normally)',
                                2500);
                            return;
                        }
                    } else {
                        verifyStable = 0;
                        verifyLastText = reading.text;
                    }
                    // loading / authorization-required / unknown -> keep waiting (bounded).
                }
                if (terminated || disposed) return;
                if (lastState === 'authorization-required'
                    || (lastReading && lastReading.text.toLowerCase().includes(CONFIG.warningText.toLowerCase()))) {
                    finish('failed', 'enable button clicked, but the warning never went away', 4000);
                    return;
                }
                finish('unknown',
                    'enable button clicked, but the page did not reach a confirmed usable Actions state',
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

                const button = findButtonSafe();
                const pageState = classifyActionsPage(reading, button);
                const stable = noteStability(reading);

                if (pageState === 'error') {
                    finish('failed', 'Actions page is an error/sign-in page', 3000);
                    return;
                }

                // Confirm the page really shows the disabled-workflows state
                // (known banner + official button) and is stable BEFORE clicking.
                if (pageState === 'authorization-required') {
                    if (!button) continue;               // prompt without a button: never guess
                    if (stable < CONFIG.pageStableReads) continue;
                    log('Found the official enable button on a stable disabled-workflows page; clicking it.');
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

                // Positive usable / explicit no-workflows page with no button to
                // press: nothing for the script to do (NOT a failure, not a
                // backend "enabled" claim).
                if ((pageState === 'usable' || pageState === 'no-workflows')
                    && stable >= CONFIG.pageStableReads) {
                    finish('no-action-needed',
                        pageState === 'no-workflows'
                            ? 'no workflows on the Actions page; nothing to do'
                            : 'no authorization button on a rendered Actions page; nothing to do',
                        2500);
                    return;
                }
                // loading / unknown / not yet stable -> keep detecting (pageTimeout bounds it).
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
