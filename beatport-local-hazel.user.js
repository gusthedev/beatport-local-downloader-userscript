// ==UserScript==
// @name         Beatport Local FLAC Download (Hazel)
// @namespace    local.beatportdl.hazel
// @version      2.1.1
// @description  Adds local BeatportDL buttons for tracks, releases, playlists, charts, labels, and artists.
// @author       Gustavo
// @match        https://www.beatport.com/*
// @match        https://beatport.com/*
// @run-at       document-start
// @grant        unsafeWindow
// ==/UserScript==

(function () {
    'use strict';

    const INSTANCE_KEY = Symbol.for('tm.beatportdl.local.instance');
    const CORE_VERSION = '2.1.1';
    const TEST_CONFIG = globalThis.__TM_BEATPORTDL_TEST_MODE__;
    const loaderConfig = typeof globalThis.BEATPORTDL_CONFIG === 'object' && globalThis.BEATPORTDL_CONFIG
        ? globalThis.BEATPORTDL_CONFIG
        : {};
    const existingInstance = globalThis[INSTANCE_KEY];

    if (existingInstance) {
        if (TEST_CONFIG) globalThis.__TM_BEATPORTDL_TEST_HOOKS__ = existingInstance.testHooks;
        return;
    }

    function isSafari27(agent = '') {
        const safariVersion = agent.match(/Version\/(\d+).*Safari\//);
        return Boolean(safariVersion && Number(safariVersion[1]) === 27
            && !/Chrome|Chromium|CriOS|Edg|OPR|FxiOS/.test(agent));
    }

    function installSafariPlaybackFix(page) {
        if (!isSafari27(page.navigator?.userAgent || '')
            || !page.MediaSource || page.__beatportSafariPlaybackFix) return;

        const state = { version: '1.0.1', applied: false };
        const seen = new WeakSet();
        function configure(player) {
            if (!player || typeof player !== 'object' || seen.has(player)) return;
            const adapter = player._audioAdapters?.HlsAdapter;
            const Hls = adapter?._hls?.constructor;
            if (!Hls?.DefaultConfig || !('preferManagedMediaSource' in Hls.DefaultConfig)) return;
            // Safari 27 can leave an out-of-buffer seek pending indefinitely
            // with ManagedMediaSource. Standard MediaSource passes the same seek.
            // Change only Beatport's HLS preference, not browser security settings.
            Hls.DefaultConfig.preferManagedMediaSource = false;
            // BPPlayer is published after its first adapters are constructed.
            // Replace only the unused HLS adapter; never interrupt an active track.
            if (typeof player.getTrack === 'function' && !player.getTrack()
                && adapter._hls.config?.preferManagedMediaSource !== false
                && typeof adapter.destroy === 'function' && typeof adapter.constructor === 'function') {
                const replacement = new adapter.constructor(player._mediaElement, player._audioContext, player._onError);
                adapter.destroy();
                player._audioAdapters.HlsAdapter = replacement;
            }
            seen.add(player);
            state.applied = true;
            console.info('[Beatport loader] Safari 27: standard media buffering enabled.');
        }
        function safelyConfigure(player) {
            try { configure(player); }
            catch (error) { console.warn('[Beatport loader] Safari playback configuration failed:', error); }
        }
        const descriptor = Object.getOwnPropertyDescriptor(page, 'BPPlayer');
        if (descriptor && (!descriptor.configurable || descriptor.get || descriptor.set)) {
            safelyConfigure(page.BPPlayer);
        } else {
            let player = descriptor?.value;
            Object.defineProperty(page, 'BPPlayer', {
                configurable: true,
                enumerable: descriptor?.enumerable ?? true,
                get() { return player; },
                set(value) { player = value; safelyConfigure(value); },
            });
            safelyConfigure(player);
        }
        page.__beatportSafariPlaybackFix = state;
    }

    try { installSafariPlaybackFix(typeof unsafeWindow === 'object' ? unsafeWindow : window); }
    catch (error) { console.warn('[Beatport loader] Safari playback compatibility unavailable:', error); }

    const ICON_CLASS = 'tm-beatportdl-local-icon';
    const TITLE_ICON_CLASS = 'tm-beatportdl-page-title-icon';
    const TITLE_WRAP_CLASS = 'tm-beatportdl-page-title-wrap';
    const LABEL_PARENT_CLASS = 'tm-beatportdl-label-parent';
    const ACTION_MARQUEE_CLASS = 'tm-beatportdl-action-marquee';
    const MARQUEE_COPY_SELECTOR = '[data-testid="marquee-pseudo"]';
    // Current player landmarks and shared rows across Beatport page types.
    const PLAYER_SELECTOR = '[data-testid="bp-player"], #bp-player';
    const ROW_SELECTOR = 'tr, li, article, [role="row"], [data-testid*="track" i], '
        + '[class*="Row-style__Stylized"]';
    const STATUS_ID = 'tm-beatportdl-status';
    const OWNED_ATTRIBUTE = 'data-tm-beatportdl-owned';
    const SUBMISSION_PREFIX = 'beatport.submitted.v1.';
    const DOWNLOAD_PREFIX = 'beatport.downloaded.v1.';
    const DOWNLOAD_REVISION_KEY = 'beatport.downloadRevision.v1';
    const downloadedMemory = new Map();
    const iconsByKey = new Map();
    const DEST_PREFIX = 'beatport.destinations.v1.';
    let jobStates = new Map();

    function destinationFlags(key) {
        return typeof GM_getValue === 'function' ? Number(GM_getValue(DEST_PREFIX + key, 0)) & 3 : 0;
    }

    function updateJobIcons(snapshot) {
        const next = new Map();
        for (const job of [...(snapshot.jobs || []), ...(snapshot.issues || [])]) {
            if (!job.media_key || next.has(job.media_key) || ['completed','cancelled'].includes(job.state)) continue;
            next.set(job.media_key, job.error ? 'failed' : job.state);
        }
        const previous = jobStates;
        jobStates = next;
        for (const key of new Set([...previous.keys(), ...next.keys()])) {
            if (previous.get(key) !== next.get(key)) refreshKey(key);
        }
    }
    let downloadSync = null;
    let pendingDownloadRevision = '';
    const SUBMISSION_DAYS = 90;
    const SUBMISSION_TTL = SUBMISSION_DAYS * 24 * 60 * 60 * 1000;
    const SUBMISSION_CLEANUP_KEY = 'beatport.submissionCleanup.v1';
    const SUBMISSION_CLEANUP_INTERVAL = 24 * 60 * 60 * 1000;
    let lastSubmissionCleanup = 0;
    const submissionMemory = new Map();
    const watchedSubmissions = new Map();
    let titleDirty = true;
    const JOB_DEBOUNCE_MS = 1500;
    const FEEDBACK_MS = 2500;
    const OBJECT_URL_LIFETIME_MS = 10000;
    const supportedPageTypes = new Set(['track', 'release', 'playlist', 'chart', 'label', 'artist']);
    const instance = {
        activeHeading: null,
        activeTitleIcon: null,
        activeTitleParent: null,
        confirmedLargeJobs: new Set(),
        feedbackTimers: new WeakMap(),
        objectUrlTimers: new Map(),
        recentJobs: new Map(),
        resizeObserver: null,
        statusTimer: 0,
        started: false,
        testHooks: null,
        titlePositionFrame: 0,
    };

    const requestFrame = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame.bind(globalThis)
        : (callback) => window.setTimeout(callback, 16);
    const cancelFrame = typeof cancelAnimationFrame === 'function'
        ? cancelAnimationFrame.bind(globalThis)
        : window.clearTimeout.bind(window);

    function mediaKey(media) {
        return media ? `${media.type}:${media.id}` : '';
    }

    function isElementNode(value) {
        return Boolean(value) && value.nodeType === 1
            && typeof value.querySelectorAll === 'function';
    }

    function isAnchorNode(value) {
        return isElementNode(value) && String(value.tagName || '').toUpperCase() === 'A';
    }

    function getBeatportMediaUrl(value) {
        try {
            if (typeof value !== 'string' || !value.trim() || /^[#?]/.test(value.trim())) return null;

            const url = new URL(value.trim(), location.href);
            const hostname = url.hostname.toLowerCase();
            const publicMatch = url.pathname.match(/^\/(track|release|playlist|chart|label|artist)\/[^/]+\/(\d+)\/?$/);
            const libraryPlaylistMatch = url.pathname.match(/^\/library\/playlists\/(\d+)\/?$/);

            if ((hostname !== 'beatport.com' && hostname !== 'www.beatport.com') ||
                (!publicMatch && !libraryPlaylistMatch)) {
                return null;
            }

            const type = libraryPlaylistMatch ? 'playlist' : publicMatch[1];
            const id = libraryPlaylistMatch ? libraryPlaylistMatch[1] : publicMatch[2];

            url.protocol = 'https:';
            url.username = '';
            url.password = '';
            url.hostname = 'www.beatport.com';
            url.port = '';
            url.search = '';
            url.hash = '';
            return {
                url: url.href,
                type,
                id,
                libraryPlaylist: Boolean(libraryPlaylistMatch),
            };
        } catch {
            return null;
        }
    }

    function getEligibleMedia(link) {
        if (!isAnchorNode(link)) return null;
        if (link.closest(MARQUEE_COPY_SELECTOR)) return null;
        if (!link.closest('main') && !link.closest(PLAYER_SELECTOR)) return null;
        return getBeatportMediaUrl(link.getAttribute('href'));
    }

    function mediaText(element) {
        if (!element) return '';
        if (!element.querySelector?.(MARQUEE_COPY_SELECTOR)) return element.textContent.trim();
        // Scrolling text has a decorative duplicate, not another media title.
        const copy = element.cloneNode(true);
        copy.querySelectorAll(MARQUEE_COPY_SELECTOR).forEach(node => node.remove());
        return copy.textContent.trim();
    }

    function isOwnedNode(node) {
        const element = isElementNode(node) ? node : node?.parentElement;
        return Boolean(element?.matches?.(`[${OWNED_ATTRIBUTE}]`) || element?.closest?.(`[${OWNED_ATTRIBUTE}]`));
    }

    function elementsMatching(root, selector) {
        if (!root) return [];
        const matches = isElementNode(root) && root.matches(selector) ? [root] : [];
        if (root.querySelectorAll) matches.push(...root.querySelectorAll(selector));
        return matches;
    }

    function pruneRoots(values) {
        const roots = Array.from(new Set(values)).filter((root) => root && root.isConnected !== false);
        return roots.filter((root, index) => !roots.some((candidate, candidateIndex) => (
            candidateIndex !== index && candidate !== root && candidate.contains?.(root)
        )));
    }

    function createFrameBatcher(flush, scheduleFrame = requestFrame) {
        const roots = new Set();
        let frame = 0;

        const run = () => {
            frame = 0;
            const nextRoots = pruneRoots(roots);
            roots.clear();
            flush(nextRoots);
        };

        return {
            schedule(root) {
                if (root) roots.add(root);
                if (!frame) frame = scheduleFrame(run);
            },
            flushNow() {
                if (frame) cancelFrame(frame);
                run();
            },
            pendingCount() {
                return roots.size;
            },
        };
    }

    function submissionKey(media) { return SUBMISSION_PREFIX + mediaKey(media); }

    function downloadTime(media) {
        if (!media) return 0;
        const key = DOWNLOAD_PREFIX + mediaKey(media);
        const saved = typeof GM_getValue === 'function' ? GM_getValue(key, 0) : 0;
        return Math.max(validDownloadTime(saved), downloadedMemory.get(key) || 0);
    }

    function validDownloadTime(value) {
        return Number.isSafeInteger(value) && value > 0 && value < 8640000000000000 ? value : 0;
    }

    function syncDownloadedRecords(revision) {
        if (!/^[a-f0-9]{64}$/.test(revision || '')) return;
        if (downloadSync) {
            pendingDownloadRevision = revision;
            return;
        }
        const cachedRevision = typeof GM_getValue === 'function' ? GM_getValue(DOWNLOAD_REVISION_KEY, '') : '';
        if (cachedRevision === revision) return;
        let syncedRevision = '';
        // Reuse normal queue observations; never wake/poll the helper just for
        // checkmarks. Per-ID monotonic writes avoid cross-tab lost updates.
        downloadSync = helperRequest('/downloads', undefined, () => false).then(result => {
            if (!/^[a-f0-9]{64}$/.test(result.revision || '') || !Array.isArray(result.downloads)) return;
            for (const entry of result.downloads) {
                if (!Array.isArray(entry) || entry.length !== 2) continue;
                const [id, stamp] = entry;
                if (typeof id !== 'string' || !/^(track|release|playlist|chart|label|artist):[0-9]{1,20}$/.test(id)
                    || !validDownloadTime(stamp)) continue;
                const key = DOWNLOAD_PREFIX + id;
                const saved = typeof GM_getValue === 'function' ? GM_getValue(key, 0) : 0;
                const next = Math.max(stamp, validDownloadTime(saved), downloadedMemory.get(key) || 0);
                const flags = result.destinations?.[id];
                const oldFlags = destinationFlags(id);
                const routes = oldFlags | (Number.isInteger(flags) ? flags & 3 : 0);
                if (routes !== oldFlags && typeof GM_setValue === 'function') GM_setValue(DEST_PREFIX + id, routes);
                downloadedMemory.set(key, next);
                if (typeof GM_setValue === 'function' && saved !== next) GM_setValue(key, next);
                if (saved !== next || routes !== oldFlags) refreshKey(id);
            }
            // Do not replace a revision another tab committed during this read.
            if (typeof GM_setValue === 'function'
                && (typeof GM_getValue !== 'function' || GM_getValue(DOWNLOAD_REVISION_KEY, '') === cachedRevision)) {
                GM_setValue(DOWNLOAD_REVISION_KEY, result.revision);
            }
            syncedRevision = result.revision;
        }).catch(() => { /* Keep confirmed cached marks when the helper sleeps. */ })
            .finally(() => {
                downloadSync = null;
                const pending = pendingDownloadRevision;
                pendingDownloadRevision = '';
                // Drain only a different observation, not a retry loop. The
                // response (or another tab's cache) may already satisfy it.
                if (pending && pending !== revision && pending !== syncedRevision) syncDownloadedRecords(pending);
            });
    }

    function submissionTime(media, now = Date.now()) {
        if (!media) return 0;
        const key = submissionKey(media);
        const raw = typeof GM_getValue === 'function' ? GM_getValue(key, 0) : submissionMemory.get(key);
        const value = Number(raw) || 0;
        return value > 0 && now - value >= 0 && now - value < SUBMISSION_TTL ? value : 0;
    }

    function refreshSubmissionIcon(icon) {
        const media = icon._tmBeatportMedia;
        if (!media) return;
        const when = submissionTime(media);
        const downloaded = downloadTime(media);
        icon.classList.toggle('tm-beatportdl-local-submitted', Boolean(when));
        icon.classList.toggle('tm-beatportdl-local-downloaded', Boolean(downloaded));
        const id = mediaKey(media);
        const flags = destinationFlags(id);
        const state = jobStates.get(id);
        const mark = { queued:'◷', downloading:'↓', processing:'⋯', waiting_venus:'⇢', failed:'!' }[state];
        icon.dataset.job = state || '';
        icon.dataset.saved = ['', 'Local only', 'Venus', 'Local and Venus'][flags];
        if (!instance.feedbackTimers.has(icon) && !icon._sending) {
            icon.disabled = false;
            icon.textContent = mark || (downloaded ? (flags === 1 ? '✓ᴸ' : '✓') : when ? '↻' : '⇩');
        }
        // Link and page-title controls both follow the text they describe.
        // Keep that context here so submission refreshes cannot overwrite it.
        const name = mediaText(icon.previousElementSibling) || media.id;
        const description = media.type === 'artist' || media.type === 'label' ? `${media.type} catalog`
            : media.type === 'release' ? 'full release' : media.type;
        const download = `${description} ${name} for local FLAC download`;
        const action = downloaded ? `Downloaded ${new Date(downloaded).toLocaleString()}; queue ${download} again`
            : when ? `Submitted ${new Date(when).toLocaleString()} (download not confirmed); queue ${download} again`
            : `Queue ${download}`;
        const status = {queued:'Queued',downloading:'Downloading',processing:'Processing',waiting_venus:'Waiting for Venus',failed:'Retry · see Issues for details'}[state];
        icon.title = [status, icon.dataset.saved, action, 'Right-click for destination · Shift-click copies the URL'].filter(Boolean).join(' · ');
        icon.setAttribute('aria-label', icon.title);
    }

    function refreshSubmissionIcons() {
        document.querySelectorAll?.(`.${ICON_CLASS}`).forEach(refreshSubmissionIcon);
    }

    function refreshKey(id) {
        for (const icon of iconsByKey.get(id) || []) {
            if (icon.isConnected && mediaKey(icon._tmBeatportMedia) === id) refreshSubmissionIcon(icon);
        }
    }

    function watchSubmission(media, icon) {
        const id = mediaKey(media);
        if (!iconsByKey.has(id)) iconsByKey.set(id, new Set());
        iconsByKey.get(id).add(icon);
        if (typeof GM_addValueChangeListener !== 'function'
            || typeof GM_removeValueChangeListener !== 'function') return;
        for (const key of [submissionKey(media), DOWNLOAD_PREFIX + mediaKey(media)]) {
            if (!watchedSubmissions.has(key)) watchedSubmissions.set(key, GM_addValueChangeListener(key, () => refreshKey(id)));
        }
    }

    function pruneSubmissionListeners() {
        for (const [id, icons] of iconsByKey) {
            for (const icon of icons) if (!icon.isConnected || mediaKey(icon._tmBeatportMedia) !== id) icons.delete(icon);
            if (!icons.size) iconsByKey.delete(id);
        }
        const visible = new Set();
        document.querySelectorAll(`.${ICON_CLASS}`).forEach(icon => {
            if (icon._tmBeatportMedia) {
                visible.add(submissionKey(icon._tmBeatportMedia));
                visible.add(DOWNLOAD_PREFIX + mediaKey(icon._tmBeatportMedia));
            }
        });
        for (const [key, listener] of watchedSubmissions) {
            if (!visible.has(key)) {
                GM_removeValueChangeListener(listener);
                watchedSubmissions.delete(key);
            }
        }
        for (const [key, when] of submissionMemory) {
            if (Date.now() - when >= SUBMISSION_TTL || !visible.has(key)) submissionMemory.delete(key);
        }
    }

    function recordSubmission(media, now = Date.now()) {
        const key = submissionKey(media);
        if (typeof GM_setValue !== 'function') submissionMemory.set(key, now);
        if (typeof GM_setValue === 'function') GM_setValue(key, now);
        refreshKey(mediaKey(media));
    }

    function pruneSubmissionStorage(now = Date.now()) {
        if (typeof GM_listValues !== 'function' || typeof GM_deleteValue !== 'function'
            || typeof GM_getValue !== 'function') return;
        const last = Number(GM_getValue(SUBMISSION_CLEANUP_KEY, lastSubmissionCleanup)) || 0;
        if (last > 0 && now >= last && now - last < SUBMISSION_CLEANUP_INTERVAL) return;
        for (const key of GM_listValues()) {
            if (!key.startsWith(SUBMISSION_PREFIX)) continue;
            const when = Number(GM_getValue(key, 0));
            if (!when || now - when >= SUBMISSION_TTL || when > now) GM_deleteValue(key);
        }
        // Share the cleanup timestamp across tabs; visible markers still check
        // their own exact expiry without enumerating all stored entries.
        lastSubmissionCleanup = now;
        if (typeof GM_setValue === 'function') GM_setValue(SUBMISSION_CLEANUP_KEY, now);
    }

    function clearFeedback(icon, reset = false) {
        const timer = instance.feedbackTimers.get(icon);
        if (timer) window.clearTimeout(timer);
        instance.feedbackTimers.delete(icon);
        if (reset) {
            icon.disabled = false;
            icon.textContent = '⇩';
            icon.classList.remove('tm-beatportdl-local-queued', 'tm-beatportdl-local-error');
            refreshSubmissionIcon(icon);
        }
    }

    function setFeedback(icon, success) {
        clearFeedback(icon);
        icon.disabled = true;
        icon.textContent = success ? (downloadTime(icon._tmBeatportMedia) ? '✓' : '…') : '!';
        icon.classList.toggle('tm-beatportdl-local-queued', success);
        icon.classList.toggle('tm-beatportdl-local-error', !success);
        const timer = window.setTimeout(() => clearFeedback(icon, true), FEEDBACK_MS);
        instance.feedbackTimers.set(icon, timer);
    }

    function showStatus(message, success = true) {
        let status = document.getElementById?.(STATUS_ID);
        if (!status) {
            status = document.createElement('div');
            status.id = STATUS_ID;
            status.setAttribute(OWNED_ATTRIBUTE, 'status');
            status.setAttribute('role', 'status');
            status.setAttribute('aria-live', 'polite');
            document.documentElement.appendChild(status);
        }
        if (instance.statusTimer) window.clearTimeout(instance.statusTimer);
        status.classList.toggle('tm-beatportdl-status-error', !success);
        status.textContent = message;
        status.hidden = false;
        instance.statusTimer = window.setTimeout(() => {
            status.hidden = true;
            instance.statusTimer = 0;
        }, FEEDBACK_MS * 2);
    }

    function confirmLargeJob(media) {
        if (!['artist', 'label'].includes(media?.type) || loaderConfig.confirmLargeJobs === false) return true;
        const key = mediaKey(media);
        if (instance.confirmedLargeJobs.has(key)) return true;
        const accepted = typeof window.confirm !== 'function' || window.confirm(
            `Queue this entire ${media.type} catalog? This can create a large BeatportDL job.`
        );
        if (accepted) instance.confirmedLargeJobs.add(key);
        return accepted;
    }

    function copyMediaUrl(media, icon) {
        if (!media?.url) return false;
        try {
            if (typeof GM_setClipboard === 'function') GM_setClipboard(media.url, 'text');
            else if (navigator.clipboard?.writeText) navigator.clipboard.writeText(media.url);
            else return false;
            setFeedback(icon, true);
            showStatus(`Copied ${media.type} URL`);
            return true;
        } catch {
            setFeedback(icon, false);
            showStatus('Could not copy the Beatport URL', false);
            return false;
        }
    }

    function handleMediaAction(event, media, icon, override) {
        if (event?.shiftKey) return copyMediaUrl(media, icon);
        const mode = override || (loaderConfig.localOnly ? 'local' : 'library');
        if (!override && jobStates.get(mediaKey(media)) === 'failed') {
            const issue = queueLastSnapshot?.issues?.find(job => job.media_key === mediaKey(media));
            if (issue) {
                const route = issue.mode === 'local' ? 'Local only' : 'Venus';
                const retry = issue.state === 'waiting_venus' ? 'Retry transfer' : 'Retry download';
                if (window.confirm(retry + ' · ' + route + '?')) panelAction('/retry',{id:issue.id});
                return false;
            }
        }
        const downloaded = downloadTime(media);
        const flags = destinationFlags(mediaKey(media));
        const sameDestination = downloaded && (!flags || flags & (mode === 'local' ? 1 : 2));
        if (sameDestination && !window.confirm('This item was already downloaded. Download again?')) return false;
        if (!downloaded && submissionTime(media) && !window.confirm(`This item was submitted in the last ${SUBMISSION_DAYS} days. Submit again?`)) return false;
        if (!confirmLargeJob(media)) return false;
        return submitDownloadJob(media, icon, mode, !!sameDestination);
    }

    function createSafariMouseActivation(icon, activate) {
        let press = null, suppressClick = false;
        const primaryMouse = event => event.isTrusted === true
            && event.pointerType === 'mouse' && event.button === 0 && event.isPrimary !== false;
        const moved = event => Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8;
        return {
            handle(event) {
                if (event.type === 'keydown' && ['Enter', ' '].includes(event.key)) {
                    press = null;
                    suppressClick = false;
                } else if (event.type === 'pointerdown') {
                    press = null;
                    suppressClick = false;
                    if (primaryMouse(event) && !icon.disabled && icon.isConnected) {
                        press = { id: event.pointerId, x: event.clientX, y: event.clientY,
                            key: mediaKey(icon._tmBeatportMedia) };
                    }
                } else if (press && event.isTrusted === true && event.pointerId === press.id) {
                    if (event.type === 'pointermove' && moved(event)
                        || ['pointerleave', 'pointercancel', 'lostpointercapture'].includes(event.type)) {
                        press = null;
                        suppressClick = true;
                    } else if (event.type === 'pointerup') {
                        const valid = primaryMouse(event) && !moved(event) && icon.contains(event.target)
                            && icon.isConnected && !icon.disabled && press.key === mediaKey(icon._tmBeatportMedia);
                        press = null;
                        // Set before activation: confirm() can block until long
                        // after pointerup, so time-based deduplication is unsafe.
                        suppressClick = true;
                        if (valid) activate(event);
                    }
                }
            },
            consumeClick(event) {
                // Keyboard/assistive and programmatic activation have detail 0.
                // A new pointerdown starts a new gesture even if Safari omitted
                // the previous click. Never suppress the next real mouse press.
                if (!suppressClick || event.isTrusted !== true || event.detail === 0) return false;
                suppressClick = false;
                return true;
            },
        };
    }

    function bindMediaAction(icon) {
        icon.addEventListener('contextmenu', event => {
            event.preventDefault(); event.stopPropagation();
            showDestinationMenu(icon);
        });
        icon.addEventListener('keydown', event => {
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault(); event.stopPropagation(); showDestinationMenu(icon);
            }
        });
        const safariMouse = isSafari27(globalThis.navigator?.userAgent || '')
            ? createSafariMouseActivation(icon, event => handleMediaAction(event, icon._tmBeatportMedia, icon))
            : null;
        icon.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            if (safariMouse?.consumeClick(event)) return;
            handleMediaAction(event, icon._tmBeatportMedia, icon);
        });
        // Keep native button focus/activation, but do not also play a table row
        // or toggle the player when Enter/Space activates a download control.
        for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'keydown', 'keyup']) {
            icon.addEventListener(type, event => {
                if (!type.startsWith('key') || event.key === 'Enter' || event.key === ' ') event.stopPropagation();
                safariMouse?.handle(event);
            });
        }
        if (safariMouse) {
            for (const type of ['pointermove', 'pointerleave', 'pointercancel', 'lostpointercapture']) {
                icon.addEventListener(type, event => safariMouse.handle(event));
            }
        }
    }

    function updateLabelParent(parent) {
        if (!parent?.classList) return;
        const hasLabelIcon = Array.from(parent.children || []).some((child) => (
            child.classList?.contains(ICON_CLASS) && child.classList.contains('tm-beatportdl-label-icon')
        ));
        parent.classList.toggle(LABEL_PARENT_CLASS, hasLabelIcon);
    }

    function updateActionMarquee(parent) {
        const marquee = parent?.closest?.('[data-testid="marquee-parent"]');
        if (!marquee) return;
        const hasAction = Array.from(marquee.querySelectorAll(`.${ICON_CLASS}`))
            .some(icon => !icon.closest(MARQUEE_COPY_SELECTOR));
        marquee.classList.toggle(ACTION_MARQUEE_CLASS, hasAction);
    }

    function removeIcon(icon) {
        if (!icon) return;
        const parent = icon.parentElement;
        clearFeedback(icon);
        icon.remove();
        updateLabelParent(parent);
        updateActionMarquee(parent);
        if (icon === instance.activeTitleIcon) {
            instance.activeTitleIcon = null;
            instance.activeHeading = null;
        }
    }

    function claimCurrentIcon(icon) {
        if (!icon || icon.dataset?.tmBeatportCoreVersion === CORE_VERSION) return icon;
        // A different userscript sandbox may have created this DOM node. Reusing
        // it would also reuse that older core's click listener, so replace it.
        removeIcon(icon);
        return null;
    }

    function claimJob(media, now = Date.now(), mode = '') {
        const key = mediaKey(media) && mediaKey(media) + ':' + mode;
        const lastQueued = instance.recentJobs.get(key);
        if (!key || (lastQueued !== undefined && now - lastQueued < JOB_DEBOUNCE_MS)) return false;
        instance.recentJobs.set(key, now);
        for (const [oldKey, queuedAt] of instance.recentJobs) {
            if (now - queuedAt > JOB_DEBOUNCE_MS * 4) instance.recentJobs.delete(oldKey);
        }
        return true;
    }

    function revokeObjectUrl(objectUrl) {
        const timer = instance.objectUrlTimers.get(objectUrl);
        if (timer) window.clearTimeout(timer);
        instance.objectUrlTimers.delete(objectUrl);
        try {
            URL.revokeObjectURL(objectUrl);
        } catch {
            // The page may already be unloading.
        }
    }

    function scheduleObjectUrlCleanup(objectUrl) {
        const timer = window.setTimeout(() => revokeObjectUrl(objectUrl), OBJECT_URL_LIFETIME_MS);
        instance.objectUrlTimers.set(objectUrl, timer);
    }

    function cleanupObjectUrls() {
        for (const objectUrl of Array.from(instance.objectUrlTimers.keys())) revokeObjectUrl(objectUrl);
    }

    function submitDownloadJob(media, icon, mode = loaderConfig.localOnly ? 'local' : 'library', force = false) {
        if (!media?.url || !icon || icon.disabled || !claimJob(media, Date.now(), mode)) return false;
        icon.disabled = icon._sending = true;
        ensureQueuePanel();
        queueMessage('Sending request…');
        queueAPI('/jobs', { urls: [media.url], mode, ...(force ? {force:true} : {}) }).then(result => {
            icon._sending = false;
            if (mediaKey(icon._tmBeatportMedia) !== mediaKey(media)) refreshSubmissionIcon(icon);
            const outcome = result.outcomes?.[mediaKey(media)];
            const target = mode === 'local' ? 'Local only' : 'Venus';
            const message = outcome === 'saved' ? 'Already saved' : outcome === 'pending' ? 'Already queued'
                : result.added === 0 ? 'Nothing added' : outcome === 'retried' ? 'Retry queued' : 'Queued';
            if (result.added !== 0) recordSubmission(media);
            if (mediaKey(icon._tmBeatportMedia) === mediaKey(media)) {
                if (result.added === 0) refreshSubmissionIcon(icon);
                else setFeedback(icon, true);
            }
            queueMessage(message);
            showStatus(message + ' · ' + target);
            refreshQueueAfterAction();
        }).catch(error => {
            icon._sending = false;
            if (mediaKey(icon._tmBeatportMedia) !== mediaKey(media)) refreshSubmissionIcon(icon);
            instance.recentJobs.delete(mediaKey(media) + ':' + mode);
            if (mediaKey(icon._tmBeatportMedia) === mediaKey(media)) setFeedback(icon, false);
            queueMessage(error.message, true);
        });
        return true;
    }

    function adjacentLinkIcons(link) {
        const icons = [];
        let sibling = link.nextElementSibling;
        while (sibling?.classList?.contains(ICON_CLASS) && !sibling.classList.contains(TITLE_ICON_CLASS)) {
            icons.push(sibling);
            sibling = sibling.nextElementSibling;
        }
        return icons;
    }

    function semanticItem(link) {
        return link.closest(ROW_SELECTOR);
    }

    function preferredMediaLink(link, media, rowCache = new Map()) {
        const item = semanticItem(link);
        if (!item) return link;
        if (!rowCache.has(item)) {
            const bestByMedia = new Map();
            for (const candidate of item.querySelectorAll('a[href]')) {
                const candidateMedia = getEligibleMedia(candidate);
                const text = mediaText(candidate);
                if (!candidateMedia || !text || candidate.querySelector('img, picture')) continue;
                const key = mediaKey(candidateMedia);
                const score = Math.min(text.length, 80) + (candidate.querySelector('h1, h2, h3, h4') ? 200 : 0);
                if (!bestByMedia.has(key) || score > bestByMedia.get(key).score) {
                    bestByMedia.set(key, { link: candidate, score });
                }
            }
            rowCache.set(item, bestByMedia);
        }
        return rowCache.get(item).get(mediaKey(media))?.link || link;
    }

    function enhanceLink(link, rowCache) {
        if (!isAnchorNode(link) || link.classList.contains(ICON_CLASS)) return;

        const media = getEligibleMedia(link);
        const icons = adjacentLinkIcons(link);
        const existingIcon = claimCurrentIcon(icons.shift() || null);
        icons.forEach(removeIcon);
        const containsArtwork = Boolean(link.querySelector('img, picture'));

        if (!media || !link.textContent.trim() || containsArtwork || preferredMediaLink(link, media, rowCache) !== link) {
            removeIcon(existingIcon);
            return;
        }

        const icon = existingIcon || document.createElement('button');
        if (!existingIcon) {
            icon.className = ICON_CLASS;
            icon.setAttribute(OWNED_ATTRIBUTE, 'link');
            icon.type = 'button';
            icon.textContent = '⇩';
            bindMediaAction(icon);
            link.insertAdjacentElement('afterend', icon);
        }

        if (icon._tmBeatportMedia && mediaKey(icon._tmBeatportMedia) !== mediaKey(media)) clearFeedback(icon, true);
        icon.classList.toggle('tm-beatportdl-label-icon', media.type === 'label');
        icon.dataset.tmBeatportCoreVersion = CORE_VERSION;
        icon.dataset.tmBeatportMediaKey = mediaKey(media);
        icon._tmBeatportMedia = media;
        updateLabelParent(icon.parentElement);
        updateActionMarquee(icon.parentElement);
        watchSubmission(media, icon);
        refreshSubmissionIcon(icon);
    }

    function reconcileLinkIcons(root) {
        for (const icon of elementsMatching(root, `.${ICON_CLASS}:not(.${TITLE_ICON_CLASS})`)) {
            const link = icon.previousElementSibling;
            if (!isAnchorNode(link) || adjacentLinkIcons(link)[0] !== icon) {
                removeIcon(icon);
                continue;
            }
            const media = getEligibleMedia(link);
            if (!media || !link.textContent.trim() || link.querySelector('img, picture')) removeIcon(icon);
            else if (icon.dataset.tmBeatportMediaKey !== mediaKey(media)) enhanceLink(link);
        }
    }

    function enhanceBeatportLinks(root = document, rowCache = new Map()) {
        if (isAnchorNode(root)) enhanceLink(root, rowCache);
        if (root.querySelectorAll) root.querySelectorAll('a[href]').forEach(link => enhanceLink(link, rowCache));
        reconcileLinkIcons(root);
    }

    function isVisibleHeading(heading) {
        if (!heading?.isConnected || heading.hidden || heading.closest('[hidden], [aria-hidden="true"]')) return false;
        if (typeof getComputedStyle === 'function') {
            const style = getComputedStyle(heading);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
        }
        return Boolean(heading.textContent.trim());
    }

    function findPageHeading(media) {
        if (!supportedPageTypes.has(media?.type)) return null;
        const preferredSelector = media.type === 'release'
            ? 'main h1[class*="ReleaseDetailCard-style__Name"]'
            : media.type === 'track'
                ? 'main h1[class*="TrackDetail"]'
                : `main h1[class*="${media.type[0].toUpperCase()}${media.type.slice(1)}"]`;
        const headings = [
            ...document.querySelectorAll(preferredSelector),
            ...document.querySelectorAll('main h1'),
        ];
        return Array.from(new Set(headings)).find(isVisibleHeading) || null;
    }

    function disconnectTitleResizeObserver() {
        instance.resizeObserver?.disconnect();
        instance.resizeObserver = null;
    }

    function removePageActions(except = null) {
        for (const icon of document.querySelectorAll(`.${TITLE_ICON_CLASS}`)) {
            if (icon !== except) removeIcon(icon);
        }
        if (instance.activeTitleParent && instance.activeTitleParent !== except?.parentElement) {
            instance.activeTitleParent.classList.remove(TITLE_WRAP_CLASS);
        }
        for (const parent of document.querySelectorAll(`.${TITLE_WRAP_CLASS}`)) {
            if (parent !== except?.parentElement) parent.classList.remove(TITLE_WRAP_CLASS);
        }
        if (!except) {
            instance.activeHeading = null;
            instance.activeTitleIcon = null;
            instance.activeTitleParent = null;
            disconnectTitleResizeObserver();
        }
    }

    function positionPageTitleIcon() {
        instance.titlePositionFrame = 0;
        const heading = instance.activeHeading;
        const icon = instance.activeTitleIcon;
        const parent = instance.activeTitleParent;
        if (!heading?.isConnected || !icon?.isConnected || !parent?.isConnected) return;

        const range = document.createRange();
        range.selectNodeContents(heading);
        const textRects = Array.from(range.getClientRects()).filter((rect) => rect.width && rect.height);
        const textRect = textRects[textRects.length - 1] || heading.getBoundingClientRect();
        const parentRect = parent.getBoundingClientRect();
        const iconSize = 16;
        const gap = 10;
        const maximumLeft = Math.max(0, parentRect.width - iconSize);
        const left = Math.min(maximumLeft, Math.max(0, textRect.right - parentRect.left + gap));
        const top = Math.max(0, textRect.top - parentRect.top + ((textRect.height - iconSize) / 2));

        icon.style.setProperty('--tm-beatportdl-title-left', `${left}px`);
        icon.style.setProperty('--tm-beatportdl-title-top', `${top}px`);
        range.detach?.();
    }

    function scheduleTitlePosition() {
        if (!instance.titlePositionFrame) instance.titlePositionFrame = requestFrame(positionPageTitleIcon);
    }

    function observeTitleSize(heading, parent) {
        disconnectTitleResizeObserver();
        if (typeof ResizeObserver !== 'function') return;
        instance.resizeObserver = new ResizeObserver(scheduleTitlePosition);
        instance.resizeObserver.observe(heading);
        if (parent !== heading) instance.resizeObserver.observe(parent);
    }

    function reconcilePageAction() {
        const media = getBeatportMediaUrl(location.href);
        const heading = findPageHeading(media);
        const parent = heading?.parentElement;

        if (!media || !supportedPageTypes.has(media.type) || !heading || !parent) {
            removePageActions();
            return;
        }

        const candidates = Array.from(document.querySelectorAll(`.${TITLE_ICON_CLASS}`));
        let icon = claimCurrentIcon(
            candidates.find((candidate) => candidate.previousElementSibling === heading) || null
        );
        if (!icon) {
            icon = document.createElement('button');
            icon.className = `${ICON_CLASS} ${TITLE_ICON_CLASS}`;
            icon.setAttribute(OWNED_ATTRIBUTE, 'page');
            icon.type = 'button';
            icon.textContent = '⇩';
            bindMediaAction(icon);
            heading.insertAdjacentElement('afterend', icon);
        }

        removePageActions(icon);
        const titleChanged = instance.activeHeading !== heading || instance.activeTitleParent !== parent;
        instance.activeHeading = heading;
        instance.activeTitleIcon = icon;
        instance.activeTitleParent = parent;
        parent.classList.add(TITLE_WRAP_CLASS);
        if (icon._tmBeatportMedia && mediaKey(icon._tmBeatportMedia) !== mediaKey(media)) clearFeedback(icon, true);
        icon.dataset.tmBeatportCoreVersion = CORE_VERSION;
        icon.dataset.tmBeatportMediaKey = mediaKey(media);
        icon._tmBeatportMedia = media;
        if (titleChanged || !instance.resizeObserver) observeTitleSize(heading, parent);
        watchSubmission(media, icon);
        refreshSubmissionIcon(icon);
        scheduleTitlePosition();
    }

    function flushRoots(roots) {
        const rowCache = new Map();
        for (const root of roots) enhanceBeatportLinks(root, rowCache);
        if (titleDirty || (instance.activeHeading && (!instance.activeHeading.isConnected || !instance.activeTitleIcon?.isConnected))) {
            titleDirty = false;
            reconcilePageAction();
        }
        pruneSubmissionListeners();
    }

    const batcher = createFrameBatcher(flushRoots);

    function mutationRoot(node) {
        if (node === document) return node;
        const element = isElementNode(node) ? node : node?.parentElement;
        // React can update a nested marquee span or just one cell of a row.
        // Reconcile the whole semantic row (once per frame), or its owning link,
        // so deduplication and checkmarks follow recycled links in either layout.
        return element?.closest?.(ROW_SELECTOR) || element?.closest?.('a[href]') || element || null;
    }

    function titleMutation(mutation) {
        const target = isElementNode(mutation.target) ? mutation.target : mutation.target?.parentElement;
        if (isOwnedNode(target)) return false;
        if (instance.activeHeading?.contains?.(target) || target?.matches?.('main h1')) return true;
        return [...(mutation.addedNodes || []), ...(mutation.removedNodes || [])].some(node =>
            !isOwnedNode(node) && isElementNode(node)
            && (node.matches?.('h1, main') || node.querySelector?.('h1')));
    }

    function handleMutations(mutations) {
        for (const mutation of mutations) {
            if (titleMutation(mutation)) titleDirty = true;
            if (mutation.type === 'attributes') {
                if (!isOwnedNode(mutation.target)) batcher.schedule(mutationRoot(mutation.target));
                continue;
            }
            if (mutation.type === 'characterData') {
                if (!isOwnedNode(mutation.target)) batcher.schedule(mutationRoot(mutation.target));
                continue;
            }

            // The changed parent covers additions, removals, and eligibility
            // changes such as artwork inserted into an already-enhanced link.
            if ([...mutation.addedNodes, ...mutation.removedNodes].some(node => !isOwnedNode(node))) {
                batcher.schedule(mutationRoot(mutation.target));
            }
        }
    }

    function wrapHistoryMethod(historyObject, name, onNavigate) {
        const original = historyObject?.[name];
        if (typeof original !== 'function') return null;
        const wrapped = function (...args) {
            const before = location.href;
            const result = Reflect.apply(original, this, args);
            if (location.href !== before) onNavigate();
            return result;
        };
        historyObject[name] = wrapped;
        return original;
    }

    function installNavigationHooks() {
        const onNavigate = () => {
            removePageActions();
            titleDirty = true;
            batcher.schedule();
        };
        try {
            wrapHistoryMethod(history, 'pushState', onNavigate);
            wrapHistoryMethod(history, 'replaceState', onNavigate);
        } catch {
            // Beatport navigation still produces DOM mutations and popstate events.
        }
        window.addEventListener('popstate', onNavigate, { passive: true });
    }

    function addIconStyles() {
        if (document.getElementById('tm-beatportdl-local-styles')) return;
        const style = document.createElement('style');
        style.id = 'tm-beatportdl-local-styles';
        style.setAttribute(OWNED_ATTRIBUTE, 'style');
        style.textContent = `
            .${ICON_CLASS} {
                align-items: center; align-self: center; appearance: none; background: #01ff95;
                border: 0 !important; border-radius: 50%; box-sizing: border-box !important;
                color: #09130f !important; cursor: pointer; display: inline-flex; flex: 0 0 16px !important;
                font: 800 12px/1 system-ui, sans-serif; height: 16px !important; inset: auto !important;
                justify-content: center; margin: 0 0 0 5px !important; max-height: 16px !important;
                max-width: 16px !important; min-height: 16px !important; min-width: 16px !important;
                opacity: 0.72; overflow: hidden; padding: 0 !important; position: static !important;
                transition: opacity 120ms ease, transform 120ms ease; vertical-align: middle;
                white-space: nowrap; width: 16px !important;
            }
            .${ICON_CLASS}.tm-beatportdl-local-submitted { background: #fff; opacity: 1; }
            .${ICON_CLASS}.tm-beatportdl-local-downloaded { background: #a6f3c8; opacity: 1; }
            .${ICON_CLASS}:hover, .${ICON_CLASS}:focus-visible { opacity: 1; transform: scale(1.12); }
            .${ICON_CLASS}:disabled { cursor: wait; }
            .${ICON_CLASS}.tm-beatportdl-local-queued { background: #ffffff; opacity: 1; }
            .${ICON_CLASS}.tm-beatportdl-local-error { background: #ff6b6b; opacity: 1; }
            .${ICON_CLASS}[data-tm-beatport-media-key^="artist:"],
            .${ICON_CLASS}[data-tm-beatport-media-key^="label:"] { opacity:.55; background:#b1c7bc; }
            .${ICON_CLASS}[data-job="waiting_venus"] { color:#271900!important;background:#ffc65a;opacity:1; }
            .${ICON_CLASS}[data-job="failed"] { background:#ff8179;opacity:1; }
            .${ICON_CLASS}[data-job="queued"],.${ICON_CLASS}[data-job="processing"],.${ICON_CLASS}[data-job="downloading"] { background:#c4e3ff;opacity:1; }
            .${ICON_CLASS}[data-saved="Local only"] { font-size:10px; }
            main .${ICON_CLASS}:not(.${TITLE_ICON_CLASS}) { height:22px!important;min-height:22px!important;max-height:22px!important;
                width:22px!important;min-width:22px!important;max-width:22px!important;flex-basis:22px!important;
                border:3px solid transparent!important;background-clip:padding-box;margin-left:2px!important; }
            .${ICON_CLASS}:focus-visible { outline:2px solid #70ffc1;outline-offset:2px;opacity:1; }
            .${TITLE_WRAP_CLASS} { position: relative !important; }
            .${ICON_CLASS}.${TITLE_ICON_CLASS} {
                align-self: auto; left: var(--tm-beatportdl-title-left) !important; margin: 0 !important;
                position: absolute !important; top: var(--tm-beatportdl-title-top) !important; z-index: 2;
            }
            .${LABEL_PARENT_CLASS} {
                align-items: center !important; display: flex !important; flex-flow: row nowrap !important;
            }
            .${LABEL_PARENT_CLASS} > a { flex: 0 1 auto !important; min-width: 0 !important; width: auto !important; }
            /* Keep action-bearing text stationary and truncate names, not their
               buttons. Never change the waveform, artwork, or player controls. */
            .${ACTION_MARQUEE_CLASS} { display: block !important; overflow: hidden !important; }
            .${ACTION_MARQUEE_CLASS} > ${MARQUEE_COPY_SELECTOR} { display: none !important; }
            .${ACTION_MARQUEE_CLASS} > :not(${MARQUEE_COPY_SELECTOR}) {
                display: flex !important; align-items: center; width: 100% !important; min-width: 0 !important;
                animation: none !important; transform: none !important;
            }
            .${ACTION_MARQUEE_CLASS} [class*="Player_artists__"] {
                display: flex !important; align-items: center; width: 100%; min-width: 0;
            }
            .${ACTION_MARQUEE_CLASS} a {
                flex: 0 1 auto !important; min-width: 0 !important; overflow: hidden !important;
                text-overflow: ellipsis; white-space: nowrap;
            }
            #${STATUS_ID} {
                background: #0b2018; border: 1px solid #01ff95; border-radius: 7px; bottom: 110px;
                color: #fff; font: 600 13px/1.35 system-ui, sans-serif; left: 50%; max-width: min(520px, 88vw);
                padding: 8px 12px; position: fixed; transform: translateX(-50%); z-index: 2147483647;
            }
            #${STATUS_ID}.tm-beatportdl-status-error { border-color: #ff6b6b; }
            #${STATUS_ID}[hidden] { display: none !important; }
        `;
        document.documentElement.appendChild(style);
    }

    const HELPER_URL = 'http://127.0.0.1:17854';
    // Only deliberate actions use this launchd-owned socket. All discovery,
    // history sync and polling stay on the non-activating status port above.
    const HELPER_WAKE_URL = 'http://127.0.0.1:17855';
    function usesLaunchd() {
        return typeof GM_getValue === 'function' && GM_getValue('beatportLoader.wakeTransport.v1', 'hazel') === 'launchd';
    }
    const QUEUE_RETRY_DELAYS = [1500, 3000, 6000, 12000];
    let queuePanel, queueHost, queuePollTimer = 0, queuePolling = false, queueWaking;
    let queueLastSnapshot = null;
    let queuePollStarted = false;
    let queueRefreshPending = false;
    let queueRetryPending = false, queueRetryAttempt = 0;
    let queuePageHidden = false;
    let pairingRequestedAt = 0;
    let accountSaving = false;
    let queueSleepAt = 0, queueSleepTimer = 0;

    function updateHelperCountdown() {
        window.clearTimeout(queueSleepTimer);
        if (!queuePanel) return;
        const label = queuePanel.querySelector('[data-sleep]');
        label.hidden = !queueLastSnapshot || !!queueLastSnapshot.active || !queueSleepAt;
        if (queueLastSnapshot?.active) { label.textContent = 'Helper stays awake while working.'; return; }
        if (!queueSleepAt || !queueLastSnapshot) return;
        const seconds = Math.max(0, Math.ceil((queueSleepAt - performance.now()) / 1000));
        label.textContent = `Helper sleeps in ${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
        if (queuePanel.querySelector('[data-panel]').hidden || document.hidden || queuePageHidden) return;
        if (seconds > 0) queueSleepTimer = window.setTimeout(updateHelperCountdown, 1000);
        else {
            label.textContent = 'Helper is going to sleep.';
            if (queueLastSnapshot.idle_remaining > 0) pollQueue();
        }
    }
    const QUEUE_ERROR_SEEN_KEY = 'beatportLoader.queueErrorsSeen.v1';
    const QUEUE_ERROR_START_KEY = 'beatportLoader.queueErrorAlertsSince.v1';
    let queueErrorsSeen = {};
    let queueErrorAlertsSince = Date.now() / 1000;
    try {
        if (typeof GM_getValue === 'function') queueErrorAlertsSince = Number(GM_getValue(QUEUE_ERROR_START_KEY, 0)) || queueErrorAlertsSince;
        if (typeof GM_setValue === 'function') GM_setValue(QUEUE_ERROR_START_KEY, queueErrorAlertsSince);
        const saved = typeof GM_getValue === 'function' ? GM_getValue(QUEUE_ERROR_SEEN_KEY, {}) : {};
        queueErrorsSeen = mergeQueueErrorsSeen(saved);
    } catch {}

    function mergeQueueErrorsSeen(...records) {
        const merged = Object.create(null);
        for (const record of records) {
            if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
            for (const [id, stamp] of Object.entries(record)) {
                if (typeof stamp === 'number' && Number.isFinite(stamp) && stamp > 0) {
                    merged[id] = Math.max(merged[id] || 0, stamp);
                }
            }
        }
        // Deterministic pruning also makes simultaneous capped writes converge.
        return Object.fromEntries(Object.entries(merged)
            .sort((a,b) => b[1]-a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0,200));
    }

    function syncQueueErrorsSeen(...records) {
        let saved = {};
        try { if (typeof GM_getValue === 'function') saved = GM_getValue(QUEUE_ERROR_SEEN_KEY, {}); } catch {}
        queueErrorsSeen = mergeQueueErrorsSeen(queueErrorsSeen, saved, ...records);
        const entries = Object.entries(queueErrorsSeen);
        const same = saved && typeof saved === 'object' && !Array.isArray(saved)
            && Object.keys(saved).length === entries.length && entries.every(([id, stamp]) => saved[id] === stamp);
        // Read/merge before writing, then repair overlapping writes via the
        // listener below. GM storage has no atomic read/modify/write operation.
        if (!same) {
            try { if (typeof GM_setValue === 'function') GM_setValue(QUEUE_ERROR_SEEN_KEY, queueErrorsSeen); } catch {}
        }
    }

    function updateQueueAttention() {
        if (!queuePanel || !queueLastSnapshot) return;
        const open = !queuePanel.querySelector('[data-panel]').hidden;
        const historyOpen = queuePanel.querySelector('[data-history]').open;
        const errors = (queueLastSnapshot.issues || queueLastSnapshot.jobs || []).filter(job =>
            Number(job.updated) >= queueErrorAlertsSince && (job.state === 'failed' || job.state === 'waiting_venus' && job.error));
        const reviewed = Object.create(null);
        for (const job of errors) {
            const stamp = Number(job.updated) || 1;
            if (open && (modernQueue() ? view === 'issues' : job.state !== 'failed' || historyOpen)) {
                reviewed[job.id] = Math.max(reviewed[job.id] || 0, stamp);
            }
        }
        syncQueueErrorsSeen(reviewed);
        // A stale snapshot must not regress a newer acknowledgment. A later
        // failure of the same job still needs review when its timestamp advances.
        const unseen = errors.filter(job => !(queueErrorsSeen[job.id] >= (Number(job.updated) || 1))).length;
        const button = queuePanel.querySelector('[data-toggle]');
        button.classList.toggle('needs-attention', !open && unseen > 0);
        const current = queueLastSnapshot.current_count ?? (queueLastSnapshot.jobs || []).filter(job => ['queued','downloading','processing','waiting_venus'].includes(job.state)).length;
        button.textContent = unseen ? `Downloads · ${unseen} to check` : 'Downloads' + (current ? ' · ' + current : '');
        button.title = unseen ? 'A download needs attention. Open ' + (modernQueue() ? 'Issues' : 'History') + ' to review.' : 'Open download queue';
        button.setAttribute('aria-label', button.textContent + ' · ' + button.dataset.destination);
    }

    function pairingStatus(state) {
        if (!queuePanel) return;
        const labels = { connected:'Connected to local helper', saved:'Pairing saved · helper asleep or unavailable',
            missing:'This browser needs one-time setup', rejected:'Pairing needs repair · pair this browser again' };
        field('pairing-status').textContent = labels[state];
        field('pairing-status').hidden = state === 'connected';
        field('wake').hidden = state !== 'saved';
        queuePanel.querySelector('[data-auto-pair]').hidden = state === 'connected' || state === 'saved';
    }

    function downloadWakeFile(name) {
        const link = document.createElement('a');
        const objectURL = URL.createObjectURL(new Blob(['Wake Beatport Queue\n'], { type:'text/plain' }));
        link.href = objectURL; link.download = name; link.style.display = 'none';
        document.documentElement.appendChild(link); link.click(); link.remove();
        scheduleObjectUrlCleanup(objectURL);
    }

    function requestBrowserPairing() {
        if (Date.now() - pairingRequestedAt < 10000) return;
        const agent = navigator.userAgent || '';
        const browser = /Chrome\//.test(agent) && !/Edg|OPR/.test(agent) ? 'chrome'
            : /Version\/.*Safari\//.test(agent) ? 'safari' : 'default';
        if (usesLaunchd()) {
            pairingRequestedAt = Date.now();
            requestLaunchd('/pair', { browser }).then(() => {
                queueMessage('Opening the private installer. Approve Update in Tampermonkey, then reload Beatport. If it says Reinstall or warns about resetting settings, cancel.');
            }).catch(() => queueMessage('Could not request setup. Run Install Beatport Loader.command from your local BeatportDL folder.', true));
            return;
        }
        try {
            downloadWakeFile('beatportdl-wake-pair-' + browser + '-' + Date.now() + '.txt');
            pairingRequestedAt = Date.now();
            queueMessage('Opening the private installer through Hazel. Approve Update in Tampermonkey, then reload Beatport. If it says Reinstall or warns about resetting settings, cancel. No code to copy.');
        } catch {
            queueMessage('Could not request setup. Run Install Beatport Loader.command from your local BeatportDL folder.', true);
        }
    }

    function helperRequest(path, data, isCurrent = () => true) {
        const updatePairing = state => { if (isCurrent()) pairingStatus(state); };
        const token = loaderConfig.getHelperToken?.() || '';
        if (!token) {
            updatePairing('missing');
            return Promise.reject(new Error('Click Pair this browser for automatic setup.'));
        }
        return new Promise((resolve, reject) => GM_xmlhttpRequest({
            method: data === undefined ? 'GET' : 'POST', url: HELPER_URL + path,
            headers: { Authorization: 'Bearer ' + token, ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
            ...(data === undefined ? {} : { data: JSON.stringify(data) }), timeout: 6000,
            onload(response) {
                try {
                    const value = JSON.parse(response.responseText);
                    if (response.status === 403 && (!value.code || value.code === 'pairing_required')) updatePairing('rejected');
                    if (response.status >= 400) throw new Error(value.error || 'Local helper refused the request.');
                    updatePairing('connected');
                    resolve(value);
                } catch (error) { reject(error); }
            },
            onerror() { updatePairing('saved'); reject(new Error('Helper asleep or unavailable. Use Start / reconnect.')); },
            ontimeout() { updatePairing('saved'); reject(new Error('Helper did not respond. Accepted jobs stay saved; reconnect to check.')); },
        }));
    }

    function requestLaunchd(path, data = {}) {
        const token = loaderConfig.getHelperToken?.() || '';
        return new Promise((resolve, reject) => GM_xmlhttpRequest({
            method: 'POST', url: HELPER_WAKE_URL + path,
            headers: { 'Content-Type': 'application/json', 'X-Beatport-Setup': '1', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
            data: JSON.stringify(data), timeout: 10000,
            onload(response) {
                try {
                    const value = JSON.parse(response.responseText);
                    if (response.status >= 400) throw new Error(value.error || 'Local helper refused the request.');
                    resolve(value);
                } catch (error) { reject(error); }
            },
            onerror() { reject(new Error('Could not start the local helper. Check its macOS installation.')); },
            ontimeout() { reject(new Error('Local helper startup timed out. Use Start / reconnect to try again.')); },
        }));
    }

    function wakeQueue() {
        if (queueWaking) return queueWaking;
        queueWaking = (async () => {
            if (!loaderConfig.getHelperToken?.()) { pairingStatus('missing'); throw new Error('Click Pair this browser for automatic setup.'); }
            try { await helperRequest('/health'); return; } catch (error) {
                if (/pairing|refused/i.test(error.message)) throw error;
            }
            if (usesLaunchd()) {
                queueMessage('Starting local helper…');
                await requestLaunchd('/wake');
                return;
            }
            // One transient wake file when asleep, never a per-track job file.
            downloadWakeFile('beatportdl-wake-' + Date.now() + '.txt');
            queueMessage('Starting local helper through Hazel…');
            for (let attempt = 0; attempt < 15; attempt++) {
                await new Promise(resolve => window.setTimeout(resolve, 1000));
                try { await helperRequest('/health'); return; } catch {}
            }
            throw new Error('Hazel did not start the helper. Check its Beatport rule and Downloads folder.');
        })().finally(() => { queueWaking = null; });
        return queueWaking;
    }

    async function queueAPI(path, data) {
        // Never silently fall back to a TXT job: a response may have been lost
        // after acceptance. Database dedup makes an explicit retry safe.
        await wakeQueue();
        return helperRequest(path, data);
    }

    function queueMessage(message, error = false) {
        if (!queuePanel) return;
        queuePanel.querySelector('[data-message]').textContent = message;
        queuePanel.querySelector('[data-toggle]').textContent = error ? 'Downloads !' : message === 'Queued' ? 'Downloads · queued' : 'Downloads';
        queuePanel.querySelector('[data-message]').style.color = error ? '#ffb5a8' : '';
    }

    function setQueueOpen(open) {
        if (!queuePanel) return;
        if (!open) { clearAccountFields(); browseEpoch++; browseKey = ''; }
        field('once').hidden = true;
        field('toggle').hidden = open;
        queuePanel.querySelector('[data-panel]').hidden = !open;
        queuePanel.querySelector('[data-toggle]').setAttribute('aria-expanded', String(open));
        updateQueueAttention();
        updateHelperCountdown();
        if (open) {
            positionQueue();
            if (modernQueue()) field('close').focus({preventScroll:true});
            if (queueLastSnapshot) drawLists(queueLastSnapshot);
            pollQueue();
        }
    }

    const field = name => queuePanel.querySelector('[data-' + name + ']');
    let view = 'queue', browseEpoch = 0, browsePage = 0, browseKey = '', searchTimer;
    let pendingIcon = null;
    const modernQueue = () => queueLastSnapshot?.panel_version >= 2;

    function showDestinationMenu(icon) {
        ensureQueuePanel();
        pendingIcon = {icon, key:mediaKey(icon._tmBeatportMedia)};
        const menu = field('once');
        menu.hidden = false;
        const rect = icon.getBoundingClientRect();
        menu.style.left = Math.max(4, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px';
        menu.style.top = Math.max(4, Math.min(rect.bottom + 4, innerHeight - menu.offsetHeight - 8)) + 'px';
        menu.querySelector('button').focus();
    }

    function setView(next) {
        if (!modernQueue() && !field('nav').hidden) { queueMessage('Start the helper to browse your queue.'); return; }
        view = next; browseEpoch++; browseKey = ''; browsePage = 0;
        field('scroll').scrollTop = 0;
        for (const button of queuePanel.querySelectorAll('[data-view]')) {
            button.setAttribute('aria-pressed', String(button.dataset.view === view));
        }
        field('history').open = view === 'history';
        if (view !== 'settings') clearAccountFields();
        if (queueLastSnapshot) drawLists(queueLastSnapshot);
        updateQueueAttention();
    }

    function queueRow(job) {
        const row = document.createElement('article');
        const title = document.createElement('strong'); title.textContent = job.title;
        const mode = document.createElement('small');
        mode.hidden = job.state === 'completed';
        mode.textContent = job.mode === 'local' || job.local_exception ? 'Local only' : 'Venus library';
        const state = document.createElement('div');
        const delivery = job.mode === 'local' || job.local_exception ? 'locally' : 'to Venus';
        const count = job.complete + '/' + job.files + (job.files === 1 ? ' file' : ' files') + ' delivered ' + delivery;
        state.textContent = job.state === 'completed' && job.files > 0 && job.label !== 'Duplicate'
            ? (modernQueue() && job.files === 1 ? job.label : count) : job.label;
        const detail = document.createElement('small');
        detail.textContent = job.error || job.detail || '';
        detail.hidden = !detail.textContent;
        if (modernQueue() && !mode.hidden && job.state !== 'cancelled') {
            mode.hidden = true;
            state.textContent += ' · ' + (job.mode === 'local' || job.local_exception ? 'Local only' : 'Venus');
        }
        row.append(title, mode, state, detail);
        if (job.files > 1 && job.state === 'processing') {
            const ready = job.ready ?? job.complete ?? 0;
            const bar = document.createElement('progress');
            bar.max = job.files; bar.value = ready; bar.setAttribute('aria-label','Files prepared');
            state.textContent += ' · ' + ready + '/' + job.files + ' ready';
            row.append(bar);
        }
        if (['completed','failed','cancelled'].includes(job.state) && job.updated) {
            const date = document.createElement('small'); date.textContent = new Date(job.updated * 1000).toLocaleString(); row.append(date);
        }
        function action(label, path, confirmText) {
            const button = document.createElement('button'); button.textContent = label;
            button.addEventListener('click', async () => {
                if (confirmText && !window.confirm(confirmText)) return;
                button.disabled = true;
                try { await panelAction(path, {id:job.id}); }
                finally { button.disabled = false; }
            });
            row.append(button);
        }
        if (job.state === 'failed' || job.state === 'waiting_venus' && job.error) {
            action(job.state === 'waiting_venus' ? 'Retry transfer' : 'Retry this job', '/retry');
        }
        if (modernQueue() && job.state === 'queued') {
            action('Move to front','/first');
            if (job.can_cancel) action('Cancel','/cancel','Remove this pending job? No files will be deleted.');
        }
        if (job.can_send && !(destinationFlags(job.media_key) & 2)) {
            action('Send to Venus','/send-to-venus','Send the verified M4A to Venus and keep your local copy?');
        }
        row.dataset.state = job.state;
        return row;
    }

    // Preserve focus, scroll and event handlers across identical snapshots.
    function renderRows(list, jobs, empty) {
        if (!jobs.length) {
            if (list.childElementCount || list.textContent !== empty) list.textContent = empty;
            return;
        }
        if (!list.childElementCount) list.textContent = '';
        const existing = new Map(Array.from(list.children, row => [row.dataset.id,row]));
        jobs.forEach((job,index) => {
            const id = job.id || String(index);
            const signature = JSON.stringify(job);
            let row = existing.get(id);
            if (!row || row._signature !== signature) {
                const next = queueRow(job);
                next.dataset.id = id; next._signature = signature;
                if (row) row.replaceWith(next);
                row = next;
            }
            if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
            existing.delete(id);
        });
        for (const row of existing.values()) row.remove();
    }

    function historyFilters() {
        const date = input => input.value ? new Date(input.value + 'T00:00:00') : null;
        const from = date(field('from')), until = date(field('until'));
        if (until) until.setDate(until.getDate()+1);
        return {query:field('search').value.trim(), mode:field('filter').value,
            from:from?.getTime()/1000 || 0, until:until?.getTime()/1000 || 0, archive:field('archive').checked};
    }

    async function browse(snapshot) {
        // Keep the helper's request shape without reading hidden History controls in Queue.
        const filters = view === 'history' ? historyFilters() : {query:'', mode:'', from:0, until:0, archive:false};
        const data = {view, offset:browsePage * 30, ...filters};
        const key = JSON.stringify([data, snapshot.history_count, snapshot.current_count, snapshot.download_revision,
            view === 'queue' ? snapshot.jobs : snapshot.issues?.map(j=>[j.id,j.updated])]);
        if (key === browseKey) return;
        browseKey = key;
        const epoch = ++browseEpoch;
        const list = field(view === 'queue' ? 'jobs' : 'history-jobs');
        try {
            const result = await helperRequest('/browse',data,()=>false);
            if (epoch !== browseEpoch) return;
            if (!result.jobs.length && browsePage) { browsePage--; return browse(snapshot); }
            renderRows(list,result.jobs,'No matching downloads.');
            field('previous').disabled = !browsePage;
            field('next').disabled = !result.more;
            field('page').textContent = 'Page ' + (browsePage + 1);
            field('pages').hidden = !result.more && !browsePage;
        } catch (error) {
            if (epoch === browseEpoch) { browseKey = ''; queueMessage(error.message,true); }
        }
    }

    function drawLists(snapshot) {
        const jobs = snapshot.jobs || [];
        const current = jobs.filter(job => ['queued','downloading','processing','waiting_venus'].includes(job.state));
        const history = jobs.filter(job => ['completed','failed','cancelled'].includes(job.state));
        const total = snapshot.current_count ?? current.length;
        const count = snapshot.history_count ?? history.length;
        const enhanced = modernQueue();
        field('nav').hidden = !enhanced;
        field('filters').hidden = !enhanced;
        field('history-title').textContent = 'History' + (count ? ' · latest ' + Math.min(10, history.length) + ' of ' + count : ' · empty');
        field('history-title').hidden = enhanced;
        field('clear-completed').hidden = !(snapshot.completed_history_count ?? history.filter(job => job.state !== 'failed').length);
        field('clear-failed').hidden = !(snapshot.failed_history_count ?? history.filter(job => job.state === 'failed').length);
        field('retry-failed').hidden = !(snapshot.retryable_count > 0) || (enhanced && view !== 'issues');
        field('retry-failed').textContent = 'Retry failed jobs (' + (snapshot.retryable_count || 0) + ')';
        field('queue-count').textContent = total || '';
        field('issue-count').textContent = snapshot.issues?.length || '';
        if (!enhanced) {
            field('history').hidden = field('queue-body').hidden = field('settings').hidden = false;
            renderRows(field('history-jobs'), history.slice(0,10),'No visible history.');
            const list = field('jobs');
            renderRows(list, current,'No current downloads.');
            if (total > current.length) {
                const more = document.createElement('small');
                more.textContent = 'Showing ' + current.length + ' of ' + total + ' current jobs.';
                list.append(more);
            }
            return;
        }
        if (field('panel').hidden) return;
        if (view !== 'history' && (view !== 'queue' || total <= 60) && browseKey) { browseKey = ''; browsePage = 0; browseEpoch++; }
        field('history').hidden = view !== 'history';
        field('settings').hidden = view !== 'settings';
        field('queue-body').hidden = view !== 'queue';
        field('issues-body').hidden = view !== 'issues';
        if (view === 'history' || (view === 'queue' && total > 60)) {
            field('waiting').hidden = field('transfer').hidden = true;
            browse(snapshot);
            return;
        }
        field('pages').hidden = true;
        if (view === 'issues') renderRows(field('issues'),snapshot.issues || [],'Nothing needs attention.');
        if (view !== 'queue') return;
        const waiting = current.filter(job => job.state === 'waiting_venus' && !job.error && job.label !== 'Transferring to Venus');
        const main = current.filter(job => job.state !== 'waiting_venus' || job.label === 'Transferring to Venus');
        renderRows(field('jobs'), main, waiting.length ? '' : 'No current downloads.');
        field('waiting').hidden = !waiting.length;
        field('waiting-title').textContent = waiting.length + (snapshot.venus ? ' ready to transfer' : ' waiting for Venus') + ' · saved on this Mac';
        if (field('waiting').open) renderRows(field('waiting-list'),waiting,'');
        field('waiting-note').textContent = snapshot.venus ? '' : (snapshot.note || '').replace(/^\d+ prepared job\(s\) saved locally\.\s*/,'');
        field('transfer').hidden = !waiting.length || !snapshot.venus || snapshot.active || snapshot.paused;
    }

    function renderQueue(snapshot) {
        queueLastSnapshot = snapshot;
        syncDownloadedRecords(snapshot.download_revision);
        updateJobIcons(snapshot);
        field('account-save').disabled = !!(accountSaving || snapshot.active);
        field('account-busy').hidden = !snapshot.active;
        queueSleepAt = typeof snapshot.idle_remaining === 'number' ? performance.now() + snapshot.idle_remaining * 1000 : 0;
        updateHelperCountdown();
        field('wake').hidden = true;
        field('venus').hidden = !!snapshot.venus || (loaderConfig.localOnly && !snapshot.waiting_count);
        const connect = field('connect');
        connect.textContent = snapshot.venus ? 'Venus Connected' : 'Venus Disconnected';
        connect.disabled = !!snapshot.venus;
        connect.hidden = !!snapshot.venus || (loaderConfig.localOnly && !snapshot.waiting_count);
        connect.title = snapshot.venus ? 'Venus is already connected.' : 'Click to connect to Venus.';
        if (modernQueue() && !snapshot.venus) connect.textContent = 'Connect Venus';
        field('pause').textContent = snapshot.paused ? 'Resume queue' : modernQueue() ? 'Pause after job' : 'Pause after current job';
        field('pause').hidden = !snapshot.paused && !snapshot.active && !snapshot.current_count;
        const note = snapshot.venus && snapshot.note === 'Venus connected' ? '' : snapshot.note;
        field('message').textContent = snapshot.paused ? 'Queue saved and paused.'
            : modernQueue() ? (!snapshot.venus && !snapshot.waiting_count && !loaderConfig.localOnly ? note : '')
            : note || (snapshot.active ? 'Working · safe to close this page.' : 'No active work · helper will exit automatically.');
        field('message').style.color = '';
        field('online').textContent = snapshot.venus ? 'Venus connected' : 'Helper online';
        drawLists(snapshot);
        updateQueueAttention();
    }

    function queueHasActiveWork() {
        return queueLastSnapshot && (queueLastSnapshot.active ||
            !queueLastSnapshot.paused && queueLastSnapshot.jobs.some(job => ['queued','downloading','processing'].includes(job.state)));
    }

    function suspendQueuePolling() {
        window.clearTimeout(queuePollTimer);
        window.clearTimeout(queueSleepTimer);
    }

    function resumeQueuePolling() {
        if (!queuePanel || document.hidden || queuePageHidden) return;
        // A collapsed queue still observes active work for new failures. An
        // idle collapsed queue must not start a permanent polling loop.
        if (!queuePanel.querySelector('[data-panel]').hidden || queueHasActiveWork() || queueRetryPending || queueRefreshPending) pollQueue();
    }

    async function pollQueue() {
        window.clearTimeout(queuePollTimer);
        if (queuePolling || !queuePanel || document.hidden || queuePageHidden) return;
        queuePolling = true;
        const refreshAfterAction = queueRefreshPending;
        queueRefreshPending = false;
        // A successful action during this read requires a later snapshot.
        const isCurrent = () => !queueRefreshPending;
        // Polls are single-flight. Once one starts, startup discovery can no
        // longer publish queue or connection state, even if this poll fails.
        queuePollStarted = true;
        try {
            const snapshot = await helperRequest(modernQueue() ? '/summary' : '/jobs', undefined, isCurrent);
            if (!isCurrent()) return;
            if (!document.hidden && !field('panel').hidden) positionQueue();
            queueRetryPending = false;
            queueRetryAttempt = 0;
            renderQueue(snapshot);
        } catch (error) {
            if (!isCurrent()) return;
            // Keep the intent to observe active work or a successful action,
            // not a stale snapshot. Bound retries so an unavailable helper can rest.
            queueRetryPending = (refreshAfterAction || queueHasActiveWork() || queueRetryPending) && queueRetryAttempt < QUEUE_RETRY_DELAYS.length;
            if (queueRetryPending) queueRetryAttempt++;
            queueLastSnapshot = null;
            browseEpoch++; browseKey = '';
            field('wake').hidden = !loaderConfig.getHelperToken?.();
            field('online').textContent = '';
            field('pause').hidden = field('connect').hidden = field('transfer').hidden = field('venus').hidden = true;
            field('sleep').hidden = true;
            queueSleepAt = 0;
            window.clearTimeout(queueSleepTimer);
            queuePanel.querySelector('[data-sleep]').textContent = 'Helper asleep or unavailable.';
            queueMessage(error.message);
        } finally {
            queuePolling = false;
            // Coalesce actions completed during the read into one fresh GET.
            // Suspension retains this intent until observation can resume.
            if (!document.hidden && !queuePageHidden && queueRefreshPending) return pollQueue();
            if (!document.hidden && !queuePageHidden && queueRetryPending) {
                queuePollTimer = window.setTimeout(pollQueue, QUEUE_RETRY_DELAYS[queueRetryAttempt - 1]);
            }
            else if (!document.hidden && !queuePageHidden && queueHasActiveWork()) queuePollTimer = window.setTimeout(pollQueue, 1500);
            else if (queueLastSnapshot?.idle_remaining > 0 && !queuePanel.querySelector('[data-panel]').hidden && !document.hidden && !queuePageHidden) {
                // Read the real deadline periodically: another tab may have
                // extended it. GET never keeps the helper awake.
                queuePollTimer = window.setTimeout(pollQueue, Math.min(10000, queueLastSnapshot.idle_remaining * 1000 + 250));
            }
        }
    }

    function refreshQueueAfterAction() {
        queueRefreshPending = true;
        queueRetryAttempt = 0;
        return pollQueue();
    }

    async function panelAction(path, data = {}) {
        try {
            await queueAPI(path, data);
            browseKey = ''; browseEpoch++;
            if (path === '/send-to-venus') { setView('queue'); showStatus('Transfer queued · original kept'); }
            await refreshQueueAfterAction();
        }
        catch (error) { queueMessage(error.message, true); }
    }

    function clearAccountFields() {
        if (!queuePanel) return;
        queuePanel.querySelector('[data-account-username]').value = '';
        queuePanel.querySelector('[data-account-password]').value = '';
    }

    async function saveBeatportAccount() {
        if (accountSaving || queueLastSnapshot?.active) return;
        const userField = queuePanel.querySelector('[data-account-username]');
        const passField = queuePanel.querySelector('[data-account-password]');
        const feedback = queuePanel.querySelector('[data-account-result]');
        let username = userField.value.trim(), password = passField.value;
        if (!username || !password) { feedback.textContent = 'Enter both a username and password.'; return; }
        if (username.length > 256 || password.length > 4096 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(username + password)) {
            feedback.textContent = 'Use single-line credentials within the field limits.'; return;
        }
        accountSaving = true;
        queuePanel.querySelector('[data-account-save]').disabled = true;
        feedback.textContent = 'Saving to the local downloader…';
        // Never put account credentials in GM storage, URLs, status, or logs.
        // Clear controls immediately; only this in-flight request holds them.
        clearAccountFields();
        try {
            const result = await queueAPI('/account', { username, password });
            if (!result.saved) throw new Error('Account update was not confirmed. Update the local helper and try again.');
            feedback.textContent = 'Saved for both download modes. The next download signs in again; failed jobs were not retried. Your website login is unchanged.';
            await refreshQueueAfterAction();
        } catch (error) {
            feedback.textContent = error.message;
        } finally {
            username = ''; password = '';
            accountSaving = false;
            queuePanel.querySelector('[data-account-save]').disabled = !!queueLastSnapshot?.active;
        }
    }

    function positionQueue() {
        if (!queueHost || field('panel').hidden) return;
        const player = document.querySelector(PLAYER_SELECTOR);
        const top = player?.getBoundingClientRect?.().top;
        const bottom = top > 100 && top <= innerHeight ? top : innerHeight - 100;
        queueHost.style.setProperty('--queue-height', Math.max(60,bottom - 106) + 'px');
    }

    async function queueBatch() {
        const input = field('links'), summary = field('batch-result'), add = field('add');
        const unique = new Map(), invalid = [];
        let duplicates = 0;
        for (const [index, line] of input.value.split(/\r?\n/).entries()) {
            if (!line.trim()) continue;
            const media = /^https?:\/\//i.test(line.trim()) && getBeatportMediaUrl(line);
            if (!media || media.id.length > 20) { invalid.push(index + 1); continue; }
            if (unique.has(mediaKey(media))) duplicates++;
            else unique.set(mediaKey(media), media);
        }
        const problems = invalid.length ? 'Invalid lines: ' + invalid.slice(0,12).join(', ') + (invalid.length > 12 ? '…' : '') : '';
        summary.textContent = problems;
        if (!unique.size || unique.size > 5000) {
            summary.textContent = problems || 'Supply 1–5000 Beatport links.'; return;
        }
        if ((invalid.length || [...unique.values()].some(m => m.type === 'artist' || m.type === 'label')) &&
            !window.confirm([problems,'Queue ' + unique.size + ' valid links, including any entire catalogs?'].filter(Boolean).join(' '))) return;
        const mode = loaderConfig.localOnly ? 'local' : 'library';
        add.disabled = input.disabled = true;
        try {
            const result = await queueAPI('/jobs',{urls:[...unique.values()].map(m=>m.url),mode});
            let pending = 0, saved = 0, retried = 0;
            for (const [key,media] of unique) {
                const outcome = result.outcomes?.[key];
                if (outcome === 'pending') pending++;
                if (outcome === 'saved') saved++;
                if (outcome === 'retried') retried++;
                if (outcome === 'queued' || outcome === 'retried') recordSubmission(media);
            }
            const added = result.added ?? unique.size;
            summary.textContent = [[added-retried,'queued'],[retried,'retried'],[pending,'already queued'],[saved,'already saved'],
                [duplicates,duplicates === 1 ? 'duplicate' : 'duplicates'],[invalid.length,'invalid'],[unique.size-added-pending-saved,'not added']]
                .filter(([n])=>n>0).map(([n,label])=>n+' '+label).join(' · ');
            const lines = input.value.split(/\r?\n/);
            input.value = invalid.map(n=>lines[n-1]).join('\n');
            refreshQueueAfterAction();
        } catch (error) { summary.textContent = error.message; }
        finally { add.disabled = input.disabled = false; }
    }

    function ensureQueuePanel() {
        if (queuePanel) return;
        queueHost = document.createElement('div');
        queueHost.id = 'tm-beatportdl-queue';
        queueHost.setAttribute(OWNED_ATTRIBUTE, 'queue');
        // Only the compact tab/panel intercepts clicks; there is no backdrop.
        queueHost.style.cssText = 'position:fixed;top:88px;right:8px;z-index:2147483645;pointer-events:none;';
        queuePanel = queueHost.attachShadow({ mode: 'closed' });
        queuePanel.innerHTML = `
          <style>
            :host { all:initial; }
            * { box-sizing:border-box; } [hidden] { display:none!important; }
            button,input,textarea,select { font:inherit; }
            button,select { color:#f0f7f3;background:#26352e;border:1px solid #526258;border-radius:6px;padding:7px 9px;cursor:pointer; }
            button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible { outline:2px solid #01ff95;outline-offset:2px; }
            [data-toggle] { pointer-events:auto;display:block;margin-left:auto;font:12px system-ui;padding:7px 9px; }
            [data-toggle].needs-attention { background:#8b2424;border-color:#ff8989;color:#fff; }
            section { pointer-events:auto;width:min(350px,calc(100vw - 24px));max-height:max(90px,calc(100dvh - 250px));overflow:auto;
              padding:14px;margin-top:6px;border:1px solid #41534a;border-radius:10px;background:#142019;color:#eff7f2;font:13px/1.4 system-ui;box-shadow:0 6px 20px #0005; }
            header,.actions { display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:10px; }
            [data-connect]:disabled { cursor:default; }
            [data-account-save]:disabled { cursor:default;opacity:.55; }
            header strong { flex:1; } label,small { display:block; } small { color:#b9cbbf;overflow-wrap:anywhere; }
            select,input,textarea { max-width:100%;width:100%;margin:5px 0 9px; }
            input,textarea { background:#0e1712;color:#f0f7f3;border:1px solid #526258;border-radius:4px;padding:7px; }
            article { border-top:1px solid #36493d;padding:10px 0;overflow-wrap:anywhere; } article strong { font-weight:600; }
            [data-message] { margin:8px 0; } details { margin-top:10px; } summary { cursor:pointer; }
            [data-toggle] { background:#141e1b;border-color:#41514a;font-weight:600;border-radius:22px;padding:9px 13px;box-shadow:0 4px 14px #0004; }
            [data-toggle]::after { content:'  ·  ' attr(data-destination);white-space:pre;color:#8af0be; }
            [data-toggle][data-destination="Local only"]::after { color:#ffdf9a; }
            [data-toggle].needs-attention::after { color:inherit; }
            [data-once] { position:fixed;pointer-events:auto;display:grid;gap:5px;padding:9px;background:#151d1a;
              border:1px solid #41514a;box-shadow:0 8px 22px #0007;border-radius:12px;font:13px system-ui; }
            [data-once] small { padding:0 4px; }
            section { width:min(372px,calc(100vw - 16px));padding:0 14px 10px;background:#151c1a;border-radius:15px;
              max-height:min(max(90px,calc(100dvh - 250px)),var(--queue-height,100dvh));overflow:auto;overscroll-behavior:contain; }
            section button { font-size:12px;padding:6px 9px;border-radius:8px;border:1px solid transparent;background:#29352f; }
            section button:hover:not(:disabled) { background:#364b42; } button:disabled { opacity:.55;cursor:default; }
            section { display:flex;flex-direction:column; }
            [data-top] { flex:none;background:#151c1a;padding:10px 0 0; }
            [data-scroll] { overflow:auto;overscroll-behavior:contain;min-height:44px;scrollbar-width:thin;scrollbar-color:#48564f transparent; }
            [data-scroll] > button:not([hidden]) { margin:5px 0; }
            [data-scroll] > button[data-wake] { color:#91f6bf; }
            [data-scroll] .actions { margin-top:8px; }
            .foot { flex:none; } .foot button { padding:6px 7px; }
            header strong { font-size:16px;letter-spacing:-.35px; }
            header button { background:none;font-size:14px;min-width:28px; }
            [data-nav],.route,.routes,.foot,.dates,[data-pages] { display:flex;align-items:center;gap:6px;flex-wrap:wrap; }
            .route,.foot { justify-content:space-between;font-size:12px;color:#b9c8c0; }
            .routes { padding:3px;gap:2px;border-radius:10px;background:#26312d; }
            .routes button { background:none; }
            .routes button[aria-pressed=true],article button,[data-connect] { background:#1a4332;color:#91f6bf; }
            [data-nav] { margin-top:5px;border-bottom:1px solid #314039;gap:12px; }
            [data-nav] button { background:none;padding:9px 0;border-radius:0;color:#afbeb7;border-bottom:2px solid transparent; }
            [data-nav] [aria-pressed=true] { color:#fff;border-bottom-color:#47eca1; }
            [data-nav] span:not(:empty) { background:#314039;color:#cdf7df;border-radius:6px;padding:2px 5px; }
            [data-nav] [data-issue-count]:not(:empty) { color:#ffaaa6;background:#4d2927; }
            [data-message]:empty,[data-online]:empty { display:none; }
            article { padding:11px 0; } article:first-child { border-top:none; }
            article strong { display:block;font-size:14px;line-height:1.35; }
            article button { margin:5px 5px 0 0; }
            article[data-state=failed] div,[data-issues] article div { color:#ffa09a; }
            article[data-state=processing] div,article[data-state=downloading] div { color:#79ebb1; }
            progress { appearance:none;display:block;width:100%;height:4px;margin-top:7px;border:0;border-radius:3px;overflow:hidden;background:#34433e; }
            progress::-webkit-progress-bar { background:#34433e; }
            progress::-webkit-progress-value { background:#50e5a2; }
            progress::-moz-progress-bar { background:#50e5a2; }
            @media(max-height:500px) { [data-top] { padding-top:4px; } section { display:block; } [data-scroll] { overflow:visible; } }
            [data-waiting] { padding:9px 0;color:#ecce8d; }
            .dates label { flex:1;min-width:105px; }
            [data-archive] { width:auto; }
            [data-pages] { justify-content:center; }
            .foot { margin-top:10px;border-top:1px solid #304139;padding-top:9px; }
            [data-queue-body]:not([hidden]) { padding-top:8px; }
            [data-online] { color:#a2dfbf; }
            [data-settings] { padding:5px 0; }
            @media(pointer:coarse) { button,select { min-height:44px;min-width:44px; } }
          </style>
          <div data-once hidden role="group" aria-label="Download once"><small>This download only</small>
            <button data-target="library">Download to Venus</button><button data-target="local">Download locally</button>
          </div>
          <button type="button" data-toggle aria-expanded="false">Downloads</button>
          <section data-panel hidden aria-label="Beatport download queue">
            <div data-top>
              <header><strong>Downloads</strong><button data-side aria-label="Move panel to other side">⇄</button><button data-close aria-label="Collapse downloads">−</button></header>
              <div class="route">New downloads<div class="routes" role="group" aria-label="New download destination"><button data-route="library">Venus</button><button data-route="local">Local only</button></div></div>
              <div data-nav hidden role="group" aria-label="Queue views">
                <button data-view="queue" aria-pressed="true">Queue <span data-queue-count></span></button>
                <button data-view="issues" aria-pressed="false">Issues <span data-issue-count></span></button>
                <button data-view="history" aria-pressed="false">History</button>
                <button data-view="settings" aria-pressed="false">More</button>
              </div>
            </div>
            <div data-scroll>
            <small data-pairing-status></small>
            <button type="button" data-auto-pair>Pair this browser</button>
            <div data-message role="status" aria-live="polite">Start the helper to see your saved queue.</div>
            <button data-wake>Start / reconnect</button><button data-retry-failed hidden>Retry failed jobs</button>
            <div data-queue-body><div data-jobs></div>
              <details data-waiting hidden><summary data-waiting-title></summary><small data-waiting-note></small><div data-waiting-list></div></details>
              <button data-transfer hidden>Transfer prepared files</button>
            </div>
            <div data-issues-body hidden><div data-issues></div></div>
            <details data-history><summary data-history-title>History</summary>
              <div class="actions"><button type="button" data-clear-completed hidden>Clear completed</button><button type="button" data-clear-failed hidden>Clear failed</button></div>
              <div data-filters hidden>
                <input type="search" data-search maxlength="120" placeholder="Search artist, track or release" aria-label="Search history">
                <select data-filter aria-label="Filter destination"><option value="">All destinations</option><option value="library">Venus</option><option value="local">Local only</option></select>
                <div class="dates"><label>From<input type="date" data-from></label><label>Through<input type="date" data-until></label></div>
                <label><input type="checkbox" data-archive> Include cleared entries</label>
              </div>
              <div data-history-jobs></div>
            </details>
            <div data-pages hidden><button data-previous>Previous</button><span data-page></span><button data-next>Next</button></div>
            <div data-settings>
            <details><summary>Add a list of links</summary><label>One Beatport URL per line<textarea data-links rows="4"></textarea></label><button type="button" data-add>Queue list</button><small data-batch-result role="status"></small></details>
            <details data-account><summary>Beatport account</summary>
              <small>Changes the local downloader only, for both download modes. Saved passwords are never displayed. Login is checked by your next download.</small>
              <small data-account-busy hidden>A job is running. Use Pause after current job, then save when it finishes.</small>
              <label>Beatport username<input data-account-username type="text" maxlength="256" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
              <label>Password<input data-account-password type="password" maxlength="4096" autocomplete="off" spellcheck="false"></label>
              <button type="button" data-account-save>Save downloader account</button>
              <small data-account-result role="status" aria-live="polite"></small>
            </details>
            <details data-pair><summary>Advanced connection settings</summary><button type="button" data-repair-pair>Pair this browser again</button>
              <small>Automatic setup opens your private local installer. Manual code entry is only a fallback.</small>
              <label>Private pairing code<input data-token type="password" autocomplete="off" spellcheck="false"></label><button type="button" data-save>Save pairing</button></details>
            </div>
            </div>
            <div class="foot"><div><small data-online></small><small data-sleep hidden></small><small data-venus hidden>Home Wi-Fi required</small></div>
              <button data-connect disabled hidden>Venus · not checked</button><button data-pause hidden>Pause after current job</button></div>
          </section>`;
        const find = selector => queuePanel.querySelector(selector);
        pairingStatus(loaderConfig.getHelperToken?.() ? 'saved' : 'missing');
        find('[data-account-save]').addEventListener('click', saveBeatportAccount);
        find('[data-account]').addEventListener('toggle', () => { if (!find('[data-account]').open) clearAccountFields(); });
        // Only credential inputs submit on Enter. Keep native summary toggling
        // and Save button keyboard activation (which dispatches a click).
        for (const selector of ['[data-account-username]', '[data-account-password]']) {
            find(selector).addEventListener('keydown', event => {
                if (event.key === 'Enter') { event.preventDefault(); saveBeatportAccount(); }
            });
        }
        find('[data-history]').addEventListener('toggle', updateQueueAttention);
        try {
            if (typeof GM_addValueChangeListener === 'function') {
                GM_addValueChangeListener(QUEUE_ERROR_SEEN_KEY, (_key, oldValue, newValue, remote) => {
                    if (!remote) return; // Our local state already includes this write.
                    // Include the overwritten value and read current storage too:
                    // notifications may arrive after another tab has written again.
                    syncQueueErrorsSeen(oldValue, newValue);
                    updateQueueAttention(); // Repaint cached status; never wake/poll the helper.
                });
            }
        } catch {}
        find('[data-retry-failed]').addEventListener('click', () => {
            const count = queueLastSnapshot?.retryable_count || 0;
            if (count && window.confirm(`Retry ${count} failed job(s), including older failures in saved history? Each keeps its original destination and resumes from its saved stage. Finished files will not be downloaded again.`)) panelAction('/retry-failed');
        });
        find('[data-auto-pair]').addEventListener('click', requestBrowserPairing);
        find('[data-repair-pair]').addEventListener('click', requestBrowserPairing);
        for (const kind of ['completed','failed']) find(`[data-clear-${kind}]`).addEventListener('click', () => {
            if (window.confirm(`Clear ${kind} entries from history? Downloaded files, saved jobs and the retry log will be kept. Unfinished transfers stay visible.`)) panelAction(`/history/clear-${kind}`);
        });
        function displayRoute() {
            const route = loaderConfig.localOnly ? 'local' : 'library';
            for (const button of queuePanel.querySelectorAll('[data-route]')) {
                button.setAttribute('aria-pressed', String(button.dataset.route === route));
            }
            field('toggle').dataset.destination = loaderConfig.localOnly ? 'Local only' : 'Venus';
            if (queueLastSnapshot) {
                field('venus').hidden = field('connect').hidden = !!queueLastSnapshot.venus || (loaderConfig.localOnly && !queueLastSnapshot.waiting_count);
                updateQueueAttention();
            }
        }
        for (const button of queuePanel.querySelectorAll('[data-route]')) {
            button.addEventListener('click', () => { loaderConfig.setLocalOnly(button.dataset.route === 'local'); displayRoute(); });
        }
        displayRoute();
        loaderConfig.onModeChange?.(displayRoute);
        for (const button of queuePanel.querySelectorAll('[data-view]')) {
            button.addEventListener('click', () => setView(button.dataset.view));
        }
        for (const button of queuePanel.querySelectorAll('[data-target]')) {
            button.addEventListener('click', event => {
                field('once').hidden = true;
                const selection = pendingIcon;
                pendingIcon = null;
                if (!selection || !selection.icon.isConnected || selection.key !== mediaKey(selection.icon._tmBeatportMedia)) return;
                handleMediaAction(event, selection.icon._tmBeatportMedia, selection.icon, button.dataset.target);
                selection.icon.focus({preventScroll:true});
            });
        }
        field('transfer').addEventListener('click', () => panelAction('/connect'));
        field('waiting').addEventListener('toggle', () => { if (queueLastSnapshot) drawLists(queueLastSnapshot); });
        field('filters').addEventListener('input', () => {
            window.clearTimeout(searchTimer);
            browseEpoch++; browseKey = ''; browsePage = 0;
            searchTimer = window.setTimeout(() => {
                if (modernQueue() && view === 'history' && !field('panel').hidden) browse(queueLastSnapshot);
            },200);
        });
        for (const [key, step] of [['previous',-1],['next',1]]) field(key).addEventListener('click', () => {
            if (!modernQueue()) return;
            browsePage = Math.max(0,browsePage+step);
            browse(queueLastSnapshot);
        });
        const sideKey = 'beatport.panelSide.v1';
        function movePanel(left) {
            queueHost.style.right = left ? 'auto' : '8px'; queueHost.style.left = left ? '8px' : 'auto';
        }
        if (typeof GM_getValue === 'function') movePanel(GM_getValue(sideKey, 'right') === 'left');
        window.addEventListener('resize', positionQueue, {passive:true});
        find('[data-toggle]').addEventListener('click', () => setQueueOpen(find('[data-panel]').hidden));
        find('[data-close]').addEventListener('click', () => setQueueOpen(false));
        find('[data-side]').addEventListener('click', () => {
            const left = queueHost.style.right !== 'auto';
            movePanel(left);
            if (typeof GM_setValue === 'function') GM_setValue(sideKey, left ? 'left' : 'right');
        });
        find('[data-wake]').addEventListener('click', () => {
            if (!loaderConfig.getHelperToken?.()) { pairingStatus('missing'); queueMessage('Click Pair this browser for automatic setup.', true); return; }
            wakeQueue().then(refreshQueueAfterAction).catch(error => queueMessage(error.message, true));
        });
        find('[data-save]').addEventListener('click', () => {
            const token = find('[data-token]').value.trim();
            if (!/^[a-f0-9]{64}$/.test(token)) return queueMessage('Enter the 64-character private pairing code.', true);
            loaderConfig.setHelperToken(token); find('[data-token]').value = ''; find('[data-pair]').open = false;
            pairingStatus('saved');
            queueMessage('Paired. Click Start / reconnect.');
        });
        find('[data-pause]').addEventListener('click', () => panelAction(queueLastSnapshot?.paused ? '/resume' : '/pause'));
        find('[data-connect]').addEventListener('click', () => panelAction('/connect'));
        find('[data-add]').addEventListener('click', queueBatch);
        // Typing in our controls must not trigger Beatport's keyboard player shortcuts.
        queuePanel.addEventListener('keydown', event => { if (event.key === 'Escape') setQueueOpen(false); event.stopPropagation(); });
        window.addEventListener('pointerdown', event => {
            if (!event.composedPath().includes(queueHost) && (!field('panel').hidden || !field('once').hidden)) setQueueOpen(false);
        }, { passive:true });
        window.addEventListener('keydown', event => { if (event.key === 'Escape') setQueueOpen(false); });
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) suspendQueuePolling();
            else resumeQueuePolling();
        });
        window.addEventListener('pagehide', () => {
            clearAccountFields();
            queuePageHidden = true;
            suspendQueuePolling();
        }, { passive: true });
        window.addEventListener('pageshow', event => {
            queuePageHidden = false;
            if (event.persisted) resumeQueuePolling();
        }, { passive: true });
        document.documentElement.appendChild(queueHost);
        instance.showQueue = () => setQueueOpen(true);
        // Discover an already-awake helper without launching anything. This
        // avoids app prompts just because a new Beatport page was opened.
        if (loaderConfig.getHelperToken?.()) {
            const isCurrent = () => !queuePollStarted && !queueRefreshPending;
            helperRequest('/jobs', undefined, isCurrent).then(snapshot => {
                if (!isCurrent()) return;
                renderQueue(snapshot);
                if (queueHasActiveWork() && !document.hidden && !queuePageHidden) queuePollTimer = window.setTimeout(pollQueue,1500);
            }).catch(() => {});
        }
    }

    function start() {
        if (instance.started) return;
        if (loaderConfig.helperEnabled !== true
            || ['getHelperToken', 'setHelperToken', 'setLocalOnly', 'onModeChange']
                .some(name => typeof loaderConfig[name] !== 'function')
            || typeof GM_xmlhttpRequest !== 'function') {
            throw new Error('Beatport core requires loader 1.6.3 or newer. Update the loader through your private installer, then reload Beatport.');
        }
        instance.started = true;
        addIconStyles();
        pruneSubmissionStorage();
        ensureQueuePanel();
        window.addEventListener('focus', refreshSubmissionIcons);
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) refreshSubmissionIcons();
        });
        enhanceBeatportLinks();
        reconcilePageAction();
        titleDirty = false;

        const observer = new MutationObserver(handleMutations);
        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['href'],
            characterData: true,
        });
        instance.observer = observer;
        installNavigationHooks();
        window.addEventListener('resize', scheduleTitlePosition, { passive: true });
        window.addEventListener('pagehide', cleanupObjectUrls, { passive: true });
        document.fonts?.ready?.then(scheduleTitlePosition).catch?.(() => {});
        document.fonts?.addEventListener?.('loadingdone', scheduleTitlePosition);
    }

    instance.testHooks = {
        isSafari27,
        createSafariMouseActivation,
        bindMediaAction,
        installSafariPlaybackFix,
        downloadTime,
        syncDownloadedRecords,
        submissionTime,
        recordSubmission,
        pruneSubmissionStorage,
        titleMutation,
        claimJob,
        cleanupObjectUrls,
        claimCurrentIcon,
        createFrameBatcher,
        submitDownloadJob,
        confirmLargeJob,
        copyMediaUrl,
        getBeatportMediaUrl,
        handleMutations,
        isAnchorNode,
        isElementNode,
        instance,
        mediaKey,
        preferredMediaLink,
        pruneRoots,
        wrapHistoryMethod,
    };

    if (TEST_CONFIG) globalThis.__TM_BEATPORTDL_TEST_HOOKS__ = instance.testHooks;
    if (TEST_CONFIG?.skipStart) {
        globalThis[INSTANCE_KEY] = instance;
        return;
    }
    if (document.documentElement) start();
    else document.addEventListener('DOMContentLoaded', start, { once: true });
    // Publish the singleton only after synchronous startup succeeds. If a newly
    // cached core throws during startup, the loader can still execute its rollback.
    globalThis[INSTANCE_KEY] = instance;
})();
