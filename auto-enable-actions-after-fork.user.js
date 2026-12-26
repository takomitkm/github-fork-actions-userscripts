// ==UserScript==
// @name         GitHub - Auto Enable Actions After Fork
// @namespace    https://github.com/takomitkm
// @version      3.0.0
// @description  After you click "Create fork", waits until the new fork actually exists, opens its Actions page in a background tab (active:false), auto-clicks the official "enable workflows" button, then closes the tab. Never intercepts the fork itself. Works for every repository.
// @author       takomitkm
// @match        https://github.com/*
// @exclude      https://github.com/settings/*
// @run-at       document-idle
// @noframes
// @grant        GM_openInTab
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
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
 *   Phase 1  On any fork form page (/OWNER/REPO/fork), passive capture-phase
 *            listeners record the user's "Create fork" intent (form submit or
 *            button click, matched by button text — never by fragile CSS
 *            classes) into sessionStorage. GitHub's own fork behavior is not
 *            modified in any way.
 *
 *   Phase 2  A poller watches for the post-fork redirect to /OWNER/REPO.
 *            It fires only when owner + repo match what THIS tab submitted,
 *            the page really renders a "forked from" note (i.e. the fork
 *            exists), and the task is still fresh. It consumes the task
 *            immediately (SPA-safe), then opens the fork's Actions page in a
 *            background tab (GM_openInTab, active:false) and passes an
 *            attempt id via the URL hash.
 *
 *   Phase 3  The background tab waits for the "Workflows aren't being run on
 *            this forked repository" banner, clicks the official enable
 *            button (located by label text or the Primer tooltip-host
 *            pattern), verifies the banner disappears, reports the result
 *            through GM storage, and gets closed by the opener tab.
 *
 * Storage layout:
 *   sessionStorage "ghfaa:task"     — fork intent of this tab (dies with it)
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
        forkedFromText: 'forked from',

        taskTimeout: 10 * 60 * 1000,  // fork click -> fork page must appear within this
        pageTimeout: 90 * 1000,       // background tab: time to find the banner / settle
        verifyTimeout: 20 * 1000,     // after clicking enable: time to confirm banner gone
        attemptTTL: 15 * 60 * 1000,   // GM attempt records older than this get pruned
        pollInterval: 500,
        maxReloads: 2,                // reloads allowed when the Actions page 404s
    };

    const TASK_KEY = 'ghfaa:task';
    const ATTEMPTS_KEY = 'ghfaa:attempts';
    const HASH_PREFIX = '#ghfaa=';

    const log = (...args) => console.info('[Fork Auto Actions]', ...args);
    const normalize = (text) => (text || '').replace(/\s+/g, ' ').trim();
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const fresh = (t) => typeof t === 'number' && Date.now() - t < CONFIG.taskTimeout;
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
    // Phase 1: record the "Create fork" intent on fork form pages.
    // Listeners are attached once on document (capture phase) and gate on
    // the current pathname at event time, so they keep working across
    // GitHub's SPA (turbo) navigation.
    // ---------------------------------------------------------------

    function inferForkOwner(form) {
        // The Owner dropdown: a <select name="id"> whose selected option text
        // is the login. Falls back to the logged-in user meta tag.
        try {
            const scope = form || document;
            const select = scope.querySelector('select[name="id"], select[data-scoped-search-url]');
            if (select && select.selectedIndex >= 0) {
                const option = select.options[select.selectedIndex];
                const name = normalize(option && (option.textContent || ''));
                if (name && !/\s/.test(name)) return name;
            }
        } catch { /* keep falling back */ }
        const meta = document.querySelector('meta[name="user-login"]');
        return meta ? normalize(meta.getAttribute('content')) : '';
    }

    function recordForkIntent(form) {
        if (!CONFIG.forkPageRe.test(location.pathname)) return;

        const segments = location.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
        const upstream = `/${segments[0]}/${segments[1]}`;
        const task = {
            id: uuid(),
            upstream,
            owner: inferForkOwner(form) || segments[0],
            repo: segments[1],
            createdAt: Date.now(),
        };
        if (!task.owner || !task.repo) {
            log('Could not infer owner/repo for the fork intent; skipping.');
            return;
        }
        ss.set(TASK_KEY, task);
        log('Fork creation intent recorded:', `${task.owner}/${task.repo}`, `(${task.id})`);
    }

    document.addEventListener('submit', (event) => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement)) return;
        // Only a submitter actually labeled "Create fork" may record an intent.
        // This also rules out GitHub's "you already have a fork" form, whose
        // button is labeled differently.
        if (event.submitter) {
            const label = normalize(event.submitter.textContent || event.submitter.value || '');
            if (label !== CONFIG.createButtonText) return;
        }
        let actionPath = '';
        try {
            actionPath = new URL(form.getAttribute('action') || location.href, location.origin).pathname;
        } catch { actionPath = ''; }
        if (/\/fork\/?$/.test(actionPath)) recordForkIntent(form);
    }, true);

    document.addEventListener('click', (event) => {
        const target = event.target;
        const button = target && typeof target.closest === 'function'
            ? target.closest('button, input[type="submit"], [role="button"]')
            : null;
        if (!button) return;
        const label = normalize(button.textContent || button.value || '');
        if (label === CONFIG.createButtonText) recordForkIntent(null);
    }, true);

    // ---------------------------------------------------------------
    // Phase 2: wait for the post-fork redirect, then open the fork's
    // Actions page in a background tab.
    // ---------------------------------------------------------------

    function openActionsInBackground(task) {
        const attemptId = uuid();
        const base = `${task.owner}/${task.repo}`;
        writeAttempt(attemptId, {
            status: 'opening',
            repo: base,
            note: 'opened after fork redirect',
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
        const stopPolling = () => clearInterval(poller);

        const checkFinished = () => {
            const rec = readAttempts()[attemptId];
            if (rec && (rec.status === 'done' || rec.status === 'failed')) {
                log('Background task finished:', rec.status, rec.note || '');
                stopPolling();
                setTimeout(closeTab, 1500);
            }
        };
        GM_addValueChangeListener(ATTEMPTS_KEY, checkFinished);
        poller = setInterval(checkFinished, 2000);

        // Hard watchdog: the background tab must never linger forever.
        setTimeout(() => {
            const rec = readAttempts()[attemptId];
            if (!rec || rec.status === 'opening') {
                writeAttempt(attemptId, { status: 'failed', note: 'watchdog timeout' });
                stopPolling();
                closeTab();
            }
        }, CONFIG.pageTimeout + CONFIG.verifyTimeout + 15000);
    }

    function maybeOpenActions() {
        const task = ss.get(TASK_KEY);
        if (!task || typeof task !== 'object') return;
        if (!fresh(task.createdAt)) {
            ss.del(TASK_KEY);
            return; // keep polling: the same tab may fork another repo later
        }

        // Only react to the redirect for THIS fork click: the current page must
        // belong to the target repo predicted at click time...
        const segments = location.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
        if (segments.length < 2) return;
        const upstreamSegments = String(task.upstream || '').split('/').filter(Boolean);
        if (upstreamSegments.length === 2 &&
            segments[0] === upstreamSegments[0] && segments[1] === upstreamSegments[1]) {
            return; // still on the upstream repo (e.g. "fork queued" dialog)
        }
        if (segments[0] !== task.owner || segments[1] !== task.repo) return;
        if (segments[2] === 'actions') return; // the background tab's own page

        // ...and the fork must actually exist (GitHub renders a
        // "forked from ..." note on fork pages).
        const bodyText = normalize(document.body && document.body.innerText).toLowerCase();
        if (!bodyText.includes(CONFIG.forkedFromText)) return;

        // Consume the task first so SPA re-renders cannot double-fire.
        ss.del(TASK_KEY);
        openActionsInBackground(task);
    }

    setInterval(maybeOpenActions, CONFIG.pollInterval);

    // ---------------------------------------------------------------
    // Phase 3: the background tab on the fork's Actions page.
    // Entry is gated by the attempt id in the URL hash, so only the tab
    // opened for this attempt acts, and only on the right repository.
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

        const finish = (status, note, closeDelay) => {
            writeAttempt(attemptId, { status, note });
            log(status, note || '');
            // deno-lint-ignore no-window no-window-prefix
            setTimeout(() => { try { window.close(); } catch { /* best effort */ } }, closeDelay);
        };

        (async () => {
            const rec = readAttempts()[attemptId];
            if (!rec || rec.status !== 'opening' || !fresh(rec.t)) {
                log('No matching pending attempt for this tab; nothing to do.');
                return;
            }
            const expected = `/${rec.repo}/actions`;
            if (location.pathname.replace(/\/+$/, '') !== expected) {
                finish('failed', 'attempt repo does not match this page', 2000);
                return;
            }

            const reloadKey = `ghfaa:reloads:${attemptId}`;
            const deadline = Date.now() + CONFIG.pageTimeout;
            let calmTicks = 0;
            let lastLen = -1;

            while (Date.now() < deadline) {
                await sleep(CONFIG.pollInterval);

                // If this tab navigated somewhere else, stop touching buttons.
                const here = location.pathname.replace(/\/+$/, '');
                if (!(here === expected || here.startsWith(`${expected}/`))) {
                    finish('failed', 'tab navigated away from the Actions page', 2000);
                    return;
                }

                const text = normalize(document.body && document.body.innerText);
                // Page content still changing (turbo render, polling): the
                // "settled, no banner" conclusion must wait for real calm.
                if (Math.abs(text.length - lastLen) > 3) {
                    calmTicks = 0;
                    lastLen = text.length;
                }

                // Fork may still be materializing: retry the page a few times.
                if (text.includes(CONFIG.notFoundText) || /^Page not found/i.test(document.title || '')) {
                    const reloads = Number(ss.get(reloadKey) || 0);
                    if (reloads < CONFIG.maxReloads) {
                        ss.set(reloadKey, reloads + 1);
                        log('Actions page not ready (404); reloading in 3s.');
                        setTimeout(() => location.reload(), 3000);
                        return;
                    }
                    finish('failed', 'Actions page still 404 after reloads', 2000);
                    return;
                }

                if (text.includes(CONFIG.warningText)) {
                    calmTicks = 0;
                    const button = findEnableButton(document);
                    if (!button) continue;

                    log('Found the official enable button; clicking it.');
                    button.click();

                    const verifyDeadline = Date.now() + CONFIG.verifyTimeout;
                    while (Date.now() < verifyDeadline) {
                        await sleep(CONFIG.pollInterval);
                        const now = normalize(document.body && document.body.innerText);
                        if (!now.includes(CONFIG.warningText)) {
                            finish('done', 'workflows enabled', 2500);
                            return;
                        }
                    }
                    finish('failed', 'enable button clicked, but the warning never went away', 4000);
                    return;
                }

                // No banner and no 404: give the SPA time to render, then treat
                // "settled page without banner" as already-enabled/no-workflows.
                const rendered = document.readyState === 'complete' &&
                    text.length > 200;
                if (rendered) {
                    calmTicks += 1;
                    if (calmTicks >= 16) { // 16 * 500ms = 8s without any banner
                        finish('done', 'no disabled-workflow banner (already enabled or no workflows)', 2500);
                        return;
                    }
                }
            }

            finish('failed', 'timed out waiting for the authorization UI', 3000);
        })().catch((error) => {
            log('Unexpected error:', error);
            finish('failed', `unexpected error: ${error && error.message}`, 3000);
        });
    }
})();
