// ==UserScript==
// @name         Beatport Local FLAC Download (Hazel)
// @namespace    local.beatportdl.hazel
// @version      2.3.4
// @description  Adds local BeatportDL buttons for tracks, releases, playlists, and charts.
// @author       Gustavo
// @match        https://www.beatport.com/*
// @match        https://beatport.com/*
// @run-at       document-start
// @grant        unsafeWindow
// ==/UserScript==

(function () {
    'use strict';

    const INSTANCE_KEY = Symbol.for('tm.beatportdl.local.instance');
    const CORE_VERSION = '2.3.4';
    const loaderConfig = typeof globalThis.BEATPORTDL_CONFIG === 'object' && globalThis.BEATPORTDL_CONFIG
        ? globalThis.BEATPORTDL_CONFIG
        : {};
    if (globalThis[INSTANCE_KEY]) return;

    // An invalid private profile must never downgrade to localhost. Snapshot
    // both values from the loader; no endpoint or key comes from the page.
    const remoteMode = loaderConfig.remoteQueue !== undefined;
    const remoteQueue = (() => {
        const {baseURL, token} = loaderConfig.remoteQueue || {};
        if (typeof baseURL !== 'string' || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
        try {
            const url = new URL(baseURL);
            if (url.protocol !== 'https:' || url.port || baseURL !== url.origin + '/v1' ||
                !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname)) return null;
            return {baseURL, token};
        } catch { return null; }
    })();
    const localDestination = remoteMode ? 'iCloud Drive' : 'Local only';

    // Snapshot the executing loader, not the core header or a published release.
    function observedLoader() {
        const info = typeof GM_info !== 'undefined' && GM_info?.script;
        if (info?.name !== 'Beatport Local Download Loader' || info.namespace !== 'local.beatportdl.hazel.loader') return null;
        return installation(info);
    }
    function installation(info) {
        // Paired copies have a fourth numeric build component. It stays local.
        if (typeof info?.version !== 'string' || !/^(?:0|[1-9]\d{0,14})(?:\.(?:0|[1-9]\d{0,14})){2,3}$/.test(info.version)) return null;
        return {version:info.version, lastModified:Number.isSafeInteger(info.lastModified) && info.lastModified > 0 ? info.lastModified : 0};
    }
    function compareVersions(a, b) {
        const right = b.split('.').map(Number);
        const left = a.split('.').map(Number);
        return left[0]-right[0] || left[1]-right[1] || left[2]-right[2] || (left[3] || 0)-(right[3] || 0);
    }
    function newerInstallation(a, b) {
        if (!a || !b) return a || b;
        const dates = a.lastModified && b.lastModified && a.lastModified - b.lastModified;
        return (dates || compareVersions(a.version,b.version) || a.lastModified-b.lastModified) >= 0 ? a : b;
    }
    const runningLoader = observedLoader();

    // No helper, page context, caller-selected URL or executable response on this path.
    function publishedLoaderVersion() {
        const url = 'https://api.github.com/repos/gusthedev/beatport-local-downloader-userscript/contents/loader-version.txt?ref=main';
        return new Promise(resolve => {
            let request;
            const finish = value => { window.clearTimeout(timer); resolve(value); };
            const fail = () => finish(null);
            const timer = window.setTimeout(() => {
                fail();
                try { request?.abort(); } catch {}
            }, 12_000);
            try {
                request = GM_xmlhttpRequest({
                    method:'GET', url, anonymous:true, redirect:'error', nocache:true,
                    headers:{Accept:'application/vnd.github.raw+json'},
                    onerror:fail, onabort:fail, ontimeout:fail,
                    onload({status, responseText, finalUrl}) {
                        const text = responseText;
                        if (status !== 200 || (finalUrl && finalUrl !== url) || typeof text !== 'string' ||
                            text.length > 64 || !/^(?:0|[1-9]\d{0,14})(?:\.(?:0|[1-9]\d{0,14})){2}(?:\r?\n)?$/.test(text)) return fail();
                        finish(text.trimEnd());
                    }
                });
            } catch { fail(); }
        });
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
    // Prior local downloads still count for duplicate warnings, but they
    // aren't evidence that a file was written to iCloud Drive on the mini.
    // A v2 revision could be committed despite a dropped removal. Recheck once
    // on the next normal observation, keeping the existing per-item records.
    const DOWNLOAD_REVISION_KEY = remoteMode ? 'beatport.mini.downloadRevision.v3' : 'beatport.downloadRevision.v1';
    const downloadedMemory = new Map();
    const iconsByKey = new Map();
    const LOCAL_DEST_PREFIX = 'beatport.destinations.v1.';
    const DEST_PREFIX = remoteMode ? 'beatport.mini.record.v2.' : LOCAL_DEST_PREFIX;
    let jobStates = new Map();

    function destinationRecord(key) {
        return typeof GM_getValue === 'function' ? GM_getValue(DEST_PREFIX + key, null) : 0;
    }

    function destinationFlags(key, record = destinationRecord(key)) {
        if (Array.isArray(record)) return record[1] & 3;
        return Number(record ?? (remoteMode ? GM_getValue('beatport.mini.destinations.v1.' + key, 0) : 0)) & 3;
    }

    function displayedJob(entry) {
        if (!entry) return;
        return loaderConfig.localOnly ? entry.local || entry.library : entry.library || entry.local;
    }

    function routeName(mode) {
        return mode === 'local' ? localDestination : 'Venus';
    }

    function observedStatus(job) {
        return (!queueLastSnapshot && job.status !== 'failed' ? 'Last known: ' : '') + jobLabels[job.status];
    }

    function jobLabel(job) {
        const action = job.status !== 'failed' ? observedStatus(job)
            : job.import_only ? 'Retry Music import' : job.state === 'waiting_venus' ? 'Retry transfer' : 'Retry download';
        return action + ' · ' + routeName(job.mode);
    }

    const jobRank = {failed:1, waiting_venus:2, queued:3, downloading:4, processing:5};
    const jobLabels = {queued:'Queued', downloading:'Downloading', processing:'Processing', waiting_venus:'Waiting for Venus', failed:'Failed'};

    function updateJobIcons(snapshot) {
        const next = new Map();
        for (const rows of [snapshot.jobs, snapshot.active_overflow, snapshot.issues]) {
            for (const job of rows || []) {
                if (!job.media_key || !Object.hasOwn(jobRank, job.state)) continue;
                const mode = job.mode === 'local' ? 'local' : 'library';
                const entry = next.get(job.media_key) || {};
                const status = job.error ? 'failed' : job.state;
                const old = entry[mode], updated = Number(job.updated) || 0, id = job.id || '';
                // Active work wins only on its own route. Equal states use the
                // latest update and a stable ID, never the order of the rows.
                if (old && jobRank[old.status] > jobRank[status]) continue;
                if (old?.status === status && (old.updated > updated || (old.updated === updated && old.id >= id))) continue;
                entry[mode] = {id, mode, status, state:job.state, updated, failure_version:job.failure_version, import_only:job.import_only};
                next.set(job.media_key, entry);
            }
        }
        const previous = jobStates;
        jobStates = next;
        if (pendingIcon) renderDestinationChoices();
        for (const key of new Set([...previous.keys(), ...next.keys()])) {
            const before = previous.get(key), after = next.get(key);
            if (['local','library'].some(mode => before?.[mode]?.status !== after?.[mode]?.status ||
                before?.[mode]?.state !== after?.[mode]?.state || before?.[mode]?.import_only !== after?.[mode]?.import_only)) refreshKey(key);
        }
    }
    const AFTER_UNDO = Symbol('confirm download state after undo');
    let downloadSync = null;
    let pendingDownloadRevision = '';
    const SUBMISSION_DAYS = 90;
    const SUBMISSION_TTL = SUBMISSION_DAYS * 24 * 60 * 60 * 1000;
    const SUBMISSION_CLEANUP_KEY = 'beatport.submissionCleanup.v1';
    const SUBMISSION_CLEANUP_INTERVAL = 24 * 60 * 60 * 1000;
    const submissionMemory = new Map();
    let titleDirty = true;
    const JOB_DEBOUNCE_MS = 1500;
    const FEEDBACK_MS = 2500;
    const OBJECT_URL_LIFETIME_MS = 10000;
    const feedbackTimers = new WeakMap();
    const objectUrlTimers = new Map();
    const recentJobs = new Map();
    let activeHeading, activeTitleIcon, activeTitleParent, resizeObserver;
    let statusTimer = 0, titlePositionFrame = 0;

    const requestFrame = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame.bind(globalThis)
        : (callback) => window.setTimeout(callback, 16);

    function mediaKey(media) {
        return media ? `${media.type}:${media.id}` : '';
    }

    function isElementNode(value) {
        return value?.nodeType === 1;
    }

    function isCatalogType(type) {
        return type === 'artist' || type === 'label';
    }

    function getBeatportMediaUrl(value, { allowCatalog = false } = {}) {
        try {
            if (typeof value !== 'string') return null;
            const href = value.trim();
            if (!href || /^[#?]/.test(href)) return null;
            const url = new URL(href, location.href);
            const hostname = url.hostname.toLowerCase();
            const publicMatch = url.pathname.match(/^\/(track|release|playlist|chart|label|artist)\/[^/]+\/(\d+)\/?$/);
            const libraryPlaylistMatch = url.pathname.match(/^\/library\/playlists\/(\d+)\/?$/);

            if ((hostname !== 'beatport.com' && hostname !== 'www.beatport.com') ||
                (!publicMatch && !libraryPlaylistMatch)) {
                return null;
            }

            const type = libraryPlaylistMatch ? 'playlist' : publicMatch[1];
            // Catalogs are only eligible in explicitly confirmed pasted batches.
            if (!allowCatalog && isCatalogType(type)) return null;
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
            };
        } catch {
            return null;
        }
    }

    function getEligibleMedia(link) {
        if (link.closest(MARQUEE_COPY_SELECTOR) || !link.closest(`main, ${PLAYER_SELECTOR}`)) return null;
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
        return Boolean(element?.closest(`[${OWNED_ATTRIBUTE}]`));
    }

    function downloadTime(id, record = remoteMode && destinationRecord(id)) {
        if (!id) return 0;
        if (remoteMode && Array.isArray(record)) return validDownloadTime(record[0]);
        const key = DOWNLOAD_PREFIX + id;
        const saved = typeof GM_getValue === 'function' ? GM_getValue(key, 0) : 0;
        return Math.max(validDownloadTime(saved), downloadedMemory.get(key) || 0);
    }

    function hadLocalDownloadBeforeRemoval(id, record) {
        if (!remoteMode || !Array.isArray(record) || record.length !== 2 || record[0] !== 0 || record[1] !== 0) return false;
        // Only the old local helper wrote this flag. The shared timestamp alone
        // may belong to Venus, so never use it to restore a mark or force a job.
        const routes = GM_getValue(LOCAL_DEST_PREFIX + id, 0);
        return (routes === 1 || routes === 3) && validDownloadTime(GM_getValue(DOWNLOAD_PREFIX + id, 0)) > 0;
    }

    function validDownloadTime(value) {
        return Number.isSafeInteger(value) && value > 0 && value < 8640000000000000 ? value : 0;
    }

    const validMediaKey = id => typeof id === 'string' && /^(track|release|playlist|chart|label|artist):[0-9]{1,20}$/.test(id);

    function sameMiniRecord(saved, expected) {
        return Array.isArray(saved) && saved.length === 2 && saved[0] === expected[0] && saved[1] === expected[1];
    }

    // A Venus removal may leave an older iCloud copy. Keep its exact time
    // and routes together. Only explicit tombstones override old local marks.
    function syncMiniRecords(result, cachedRevision) {
        const records = new Map();
        for (const entry of result.downloads) {
            if (!Array.isArray(entry) || entry.length !== 2) return false;
            const [id, stamp] = entry, flags = result.destinations?.[id];
            // Imported records can predate destination tracking (flags = 0).
            if (!validMediaKey(id) || !validDownloadTime(stamp) || ![0,1,2,3].includes(flags) || records.has(id)) return false;
            records.set(id, [stamp, flags]);
        }
        for (const id of result.removed_keys) {
            if (!validMediaKey(id) || records.has(id)) return false;
            records.set(id, [0, 0]);
        }
        for (const [id, record] of records) {
            if (sameMiniRecord(destinationRecord(id), record)) continue;
            if (GM_getValue(DOWNLOAD_REVISION_KEY, '') !== cachedRevision) return false;
            GM_setValue(DEST_PREFIX + id, record);
            // A silent storage failure must leave this revision retryable.
            if (!sameMiniRecord(destinationRecord(id), record)) return false;
            refreshKey(id);
        }
        return true;
    }

    function syncDownloadedRecords(revision) {
        if (revision !== AFTER_UNDO && !/^[a-f0-9]{64}$/.test(revision || '')) return;
        if (downloadSync) {
            if (pendingDownloadRevision !== AFTER_UNDO) pendingDownloadRevision = revision;
            return;
        }
        const cachedRevision = typeof GM_getValue === 'function' ? GM_getValue(DOWNLOAD_REVISION_KEY, '') : '';
        if (cachedRevision === revision) return;
        let syncedRevision = '';
        // Normal queue reads and explicit undo are the only refresh triggers.
        downloadSync = helperRequest('/downloads', undefined, () => remoteMode).then(result => {
            if (!/^[a-f0-9]{64}$/.test(result.revision || '') || !Array.isArray(result.downloads)) return;
            if (remoteMode && (pendingDownloadRevision === AFTER_UNDO || GM_getValue(DOWNLOAD_REVISION_KEY, '') !== cachedRevision)) return;
            if (remoteMode && 'removed_keys' in result) {
                if (!Array.isArray(result.removed_keys) || !syncMiniRecords(result, cachedRevision)) return;
            } else for (const entry of result.downloads) {
                if (!Array.isArray(entry) || entry.length !== 2) continue;
                const [id, stamp] = entry;
                if (!validMediaKey(id) || !validDownloadTime(stamp)) continue;
                // Legacy replies cannot distinguish an old Venus mark from a
                // re-download. Only syncMiniRecords may replace an exact tuple.
                const record = destinationRecord(id);
                if (remoteMode && Array.isArray(record)) continue;
                const key = DOWNLOAD_PREFIX + id;
                const saved = typeof GM_getValue === 'function' ? GM_getValue(key, 0) : 0;
                const next = Math.max(stamp, validDownloadTime(saved), downloadedMemory.get(key) || 0);
                const flags = result.destinations?.[id];
                const oldFlags = destinationFlags(id, record);
                const routes = oldFlags | (Number.isInteger(flags) ? flags & 3 : 0);
                if (routes !== oldFlags && typeof GM_setValue === 'function') GM_setValue(DEST_PREFIX + id, routes);
                downloadedMemory.set(key, next);
                if (typeof GM_setValue === 'function' && saved !== next) GM_setValue(key, next);
                if (saved !== next || routes !== oldFlags) refreshKey(id);
            }
            // Do not replace a revision another tab committed during this read.
            if (typeof GM_setValue === 'function') {
                if (typeof GM_getValue === 'function' && GM_getValue(DOWNLOAD_REVISION_KEY, '') !== cachedRevision) return;
                GM_setValue(DOWNLOAD_REVISION_KEY, result.revision);
                if (remoteMode && GM_getValue(DOWNLOAD_REVISION_KEY, '') !== result.revision) return;
            }
            syncedRevision = result.revision;
        }).catch(() => { /* Keep confirmed cached marks when the helper sleeps. */ })
            .finally(() => {
                downloadSync = null;
                const pending = pendingDownloadRevision;
                pendingDownloadRevision = '';
                // Drain only a different observation, not a retry loop. The
                // response (or another tab's cache) may already satisfy it.
                if (pending === AFTER_UNDO || pending && pending !== revision && pending !== syncedRevision) syncDownloadedRecords(pending);
            });
    }

    function submissionTime(media) {
        const now = Date.now();
        const id = mediaKey(media);
        const value = Number(typeof GM_getValue === 'function' ? GM_getValue(SUBMISSION_PREFIX + id, 0) : submissionMemory.get(id));
        return value > 0 && now - value >= 0 && now - value < SUBMISSION_TTL ? value : 0;
    }

    function refreshSubmissionIcon(icon, text) {
        const media = icon._tmBeatportMedia;
        if (!media) return;
        const when = submissionTime(media);
        const id = mediaKey(media), record = destinationRecord(id);
        const downloaded = downloadTime(id, record);
        icon.classList.toggle('tm-beatportdl-local-submitted', Boolean(when));
        icon.classList.toggle('tm-beatportdl-local-downloaded', Boolean(downloaded));
        const flags = destinationFlags(id, record);
        const entry = jobStates.get(id);
        const job = displayedJob(entry), state = job?.status;
        const mark = { queued:'◷', downloading:'↓', processing:'⋯', waiting_venus:'⇢', failed:'!' }[state];
        icon.dataset.job = state || '';
        icon.dataset.saved = ['', localDestination, 'Venus', remoteMode ? 'iCloud Drive and Venus' : 'Local and Venus'][flags];
        if (!feedbackTimers.has(icon) && !icon._sending) {
            icon.disabled = false;
            const symbol = mark || (downloaded ? (flags === 1 ? remoteMode ? '✓☁' : '✓ᴸ' : '✓') : when ? '↻' : '⇩');
            if (icon.textContent !== symbol) icon.textContent = symbol;
        }
        // Link and page-title controls both follow the text they describe.
        // Keep that context here so submission refreshes cannot overwrite it.
        const name = text || mediaText(icon.previousElementSibling) || media.id;
        const description = media.type === 'release' ? 'full release' : media.type;
        const download = `${description} ${name} for ${remoteMode ? 'Mac mini' : 'local FLAC'} download`;
        const action = downloaded ? `Downloaded ${new Date(downloaded).toLocaleString()}; queue ${download} again`
            : when ? `Submitted ${new Date(when).toLocaleString()} (download not confirmed); queue ${download} again`
            : `Queue ${download}`;
        const status = job && jobLabel(job) + (state === 'failed' ? ' · see Issues for details' : '');
        const other = entry?.local && entry.library && (job === entry.local ? entry.library : entry.local);
        const alternate = other && routeName(other.mode) + ': ' + observedStatus(other);
        const context = state === 'failed' || other ? description + ' ' + name : action;
        icon.title = [status, alternate, icon.dataset.saved, context, 'Right-click for destination · Shift-click copies the URL'].filter(Boolean).join(' · ');
        icon.setAttribute('aria-label', icon.title);
    }

    function refreshSubmissionIcons() {
        for (const id of iconsByKey.keys()) refreshKey(id);
    }

    function refreshKey(id) {
        for (const icon of iconsByKey.get(id)?.icons || []) {
            if (icon.isConnected && mediaKey(icon._tmBeatportMedia) === id) refreshSubmissionIcon(icon);
        }
    }

    function watchSubmission(media, icon) {
        const id = mediaKey(media);
        if (!iconsByKey.has(id)) {
            const listeners = [];
            if (typeof GM_addValueChangeListener === 'function' && typeof GM_removeValueChangeListener === 'function') {
                for (const prefix of [SUBMISSION_PREFIX, DOWNLOAD_PREFIX, DEST_PREFIX]) {
                    listeners.push(GM_addValueChangeListener(prefix + id, () => refreshKey(id)));
                }
            }
            iconsByKey.set(id, { icons: new Set(), listeners });
        }
        iconsByKey.get(id).icons.add(icon);
    }

    function pruneSubmissionListeners() {
        for (const [id, { icons, listeners }] of iconsByKey) {
            for (const icon of icons) if (!icon.isConnected || mediaKey(icon._tmBeatportMedia) !== id) icons.delete(icon);
            if (icons.size) continue;
            for (const listener of listeners) GM_removeValueChangeListener(listener);
            iconsByKey.delete(id);
            submissionMemory.delete(id);
        }
    }

    function recordSubmission(media) {
        const id = mediaKey(media);
        if (typeof GM_setValue === 'function') GM_setValue(SUBMISSION_PREFIX + id, Date.now());
        else submissionMemory.set(id, Date.now());
        refreshKey(id);
    }

    function pruneSubmissionStorage() {
        const now = Date.now();
        if (typeof GM_listValues !== 'function' || typeof GM_deleteValue !== 'function'
            || typeof GM_getValue !== 'function') return;
        const last = Number(GM_getValue(SUBMISSION_CLEANUP_KEY, 0)) || 0;
        if (last > 0 && now >= last && now - last < SUBMISSION_CLEANUP_INTERVAL) return;
        for (const key of GM_listValues()) {
            if (!key.startsWith(SUBMISSION_PREFIX)) continue;
            const when = Number(GM_getValue(key, 0));
            if (!when || now - when >= SUBMISSION_TTL || when > now) GM_deleteValue(key);
        }
        // Share the cleanup timestamp across tabs; visible markers still check
        // their own exact expiry without enumerating all stored entries.
        if (typeof GM_setValue === 'function') GM_setValue(SUBMISSION_CLEANUP_KEY, now);
    }

    function clearFeedback(icon, reset = false) {
        const timer = feedbackTimers.get(icon);
        if (timer) window.clearTimeout(timer);
        feedbackTimers.delete(icon);
        icon.classList.remove('tm-beatportdl-local-queued', 'tm-beatportdl-local-error');
        if (reset) refreshSubmissionIcon(icon);
    }

    function setFeedback(icon, success) {
        clearFeedback(icon);
        icon.disabled = true;
        icon.textContent = success ? (downloadTime(mediaKey(icon._tmBeatportMedia)) ? '✓' : '…') : '!';
        icon.classList.toggle('tm-beatportdl-local-queued', success);
        icon.classList.toggle('tm-beatportdl-local-error', !success);
        const timer = window.setTimeout(() => clearFeedback(icon, true), FEEDBACK_MS);
        feedbackTimers.set(icon, timer);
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
        if (statusTimer) window.clearTimeout(statusTimer);
        status.classList.toggle('tm-beatportdl-status-error', !success);
        status.textContent = message;
        status.hidden = false;
        statusTimer = window.setTimeout(() => {
            status.hidden = true;
            statusTimer = 0;
        }, FEEDBACK_MS * 2);
    }

    function copyMediaUrl(media, icon) {
        try {
            if (typeof GM_setClipboard === 'function') GM_setClipboard(media.url, 'text');
            else if (navigator.clipboard?.writeText) navigator.clipboard.writeText(media.url);
            else return;
            setFeedback(icon, true);
            showStatus(`Copied ${media.type} URL`);
        } catch {
            setFeedback(icon, false);
            showStatus('Could not copy the Beatport URL', false);
        }
    }

    function handleMediaAction(event, icon, override) {
        const media = icon._tmBeatportMedia;
        if (!media?.url) return;
        if (event.shiftKey) return copyMediaUrl(media, icon);
        const id = mediaKey(media);
        const mode = override || (loaderConfig.localOnly ? 'local' : 'library');
        const entry = jobStates.get(id);
        // Only the ordinary icon falls back to a job on the other route.
        const issue = override ? entry?.[mode] : displayedJob(entry);
        if (issue?.status === 'failed') {
            if (issue.id && (issue.state === 'failed' || issue.state === 'waiting_venus')) {
                if (!retryPending(issue.id) && window.confirm(jobLabel(issue) + '?')) retryJob(issue);
            } else showStatus('Open the queue to check this failed job before retrying.', false);
            return;
        }
        if (issue?.mode === mode) {
            showStatus(jobLabel(issue) + (queueLastSnapshot ? '' : remoteMode ? ' · Use Reconnect to refresh.' : ' · Use Start / reconnect to refresh.'));
            return;
        }
        const record = destinationRecord(id);
        const downloaded = downloadTime(id, record);
        const flags = destinationFlags(id, record);
        const sameDestination = downloaded && (!flags || flags & (mode === 'local' ? 1 : 2));
        if (sameDestination && !window.confirm('This item was already downloaded. Download again?')) return;
        if (!downloaded) {
            if (hadLocalDownloadBeforeRemoval(id, record)) {
                if (!window.confirm('This item was previously downloaded locally. Download again?')) return;
            } else if (submissionTime(media) && !window.confirm(`This item was submitted in the last ${SUBMISSION_DAYS} days. Submit again?`)) return;
        }
        submitDownloadJob(media, icon, mode, !!sameDestination);
    }

    function createSafariMouseActivation(icon) {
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
                        if (valid) handleMediaAction(event, icon);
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
            ? createSafariMouseActivation(icon)
            : null;
        icon.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            if (safariMouse?.consumeClick(event)) return;
            handleMediaAction(event, icon);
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
        updateActionMarquee(parent);
        if (icon === activeTitleIcon) {
            activeTitleIcon = null;
            activeHeading = null;
        }
    }


    function claimJob(key) {
        const now = Date.now();
        const last = recentJobs.get(key);
        if (last && now - last.queuedAt < JOB_DEBOUNCE_MS) return null;
        const claim = {queuedAt:now};
        recentJobs.set(key, claim);
        for (const [oldKey, old] of recentJobs) {
            if (old.settled && now - old.queuedAt > JOB_DEBOUNCE_MS * 4) recentJobs.delete(oldKey);
        }
        return claim;
    }

    function revokeObjectUrl(objectUrl) {
        const timer = objectUrlTimers.get(objectUrl);
        if (timer) window.clearTimeout(timer);
        objectUrlTimers.delete(objectUrl);
        try {
            URL.revokeObjectURL(objectUrl);
        } catch {
            // The page may already be unloading.
        }
    }

    function cleanupObjectUrls() {
        for (const objectUrl of objectUrlTimers.keys()) revokeObjectUrl(objectUrl);
    }

    function submitDownloadJob(media, icon, mode, force) {
        const id = mediaKey(media);
        const key = id + ':' + mode;
        if (icon.disabled) return;
        const claim = claimJob(key);
        if (!claim) return;
        icon.disabled = true;
        icon._sending = media;
        queueMessage('Sending request…');
        queueAPI('/jobs', { urls: [media.url], mode, ...(force ? {force:true} : {}) }).then(result => {
            claim.settled = true;
            const outcome = result.outcomes?.[id];
            const target = routeName(mode);
            const message = outcome === 'saved' ? 'Already saved' : outcome === 'pending' ? 'Already queued'
                : result.added === 0 ? 'Nothing added' : outcome === 'retried' ? 'Retry queued' : 'Queued';
            if (result.added !== 0) recordSubmission(media);
            if (icon._sending === media) {
                icon._sending = null;
                if (result.added !== 0) setFeedback(icon, true);
                else refreshSubmissionIcon(icon);
            }
            if (recentJobs.get(key) === claim) {
                queueMessage(message);
                showStatus(message + ' · ' + target);
            }
            refreshQueueAfterAction();
        }).catch(error => {
            // Another control can claim the same item after the debounce window.
            if (recentJobs.get(key) === claim) {
                recentJobs.delete(key);
                queueMessage(error.message, true);
            }
            if (icon._sending === media) {
                icon._sending = null;
                setFeedback(icon, false);
            }
        });
    }

    function mediaButton(anchor, media, kind, text) {
        const title = kind === 'page';
        let icon = anchor.nextElementSibling;
        if (!icon?.classList.contains(ICON_CLASS) || icon.classList.contains(TITLE_ICON_CLASS) !== title) icon = null;
        // A stale control would retain another core's click listener.
        if (icon && icon.dataset.tmBeatportCoreVersion !== CORE_VERSION) {
            removeIcon(icon);
            icon = null;
        }
        if (!icon) {
            icon = document.createElement('button');
            icon.className = title ? ICON_CLASS + ' ' + TITLE_ICON_CLASS : ICON_CLASS;
            icon.setAttribute(OWNED_ATTRIBUTE, kind);
            icon.type = 'button';
            icon.dataset.tmBeatportCoreVersion = CORE_VERSION;
            bindMediaAction(icon);
            anchor.insertAdjacentElement('afterend', icon);
        }
        const id = mediaKey(media);
        if (icon.dataset.tmBeatportMediaKey !== id) {
            icon._sending = null;
            clearFeedback(icon);
        }
        icon.dataset.tmBeatportMediaKey = id;
        icon._tmBeatportMedia = media;
        watchSubmission(media, icon);
        refreshSubmissionIcon(icon, text);
        return icon;
    }

    const LINK_ICON = `.${ICON_CLASS}:not(.${TITLE_ICON_CLASS})`;

    function enhanceBeatportLinks(root = document) {
        const single = root.matches?.('a');
        const links = single ? [root] : root.querySelectorAll('a[href]');
        const stale = new Set(root.querySelectorAll(LINK_ICON));
        if (single && root.nextElementSibling?.matches(LINK_ICON)) stale.add(root.nextElementSibling);

        // Parse each link once. Pick a winner per media ID within its own row
        // before touching the DOM, so recycled rows never get duplicate actions.
        const selected = new Map(), rows = new Map();
        for (const link of links) {
            const media = getEligibleMedia(link);
            if (!media || link.querySelector('img, picture')) continue;
            const text = mediaText(link);
            if (!text) continue;
            const row = link.closest(ROW_SELECTOR);
            if (row) {
                if (!rows.has(row)) rows.set(row, new Map());
                const best = rows.get(row);
                const id = mediaKey(media);
                const score = Math.min(text.length, 80) + (link.querySelector('h1, h2, h3, h4') ? 200 : 0);
                const previous = best.get(id);
                if (previous && previous.score >= score) continue;
                if (previous) selected.delete(previous.link);
                best.set(id, { link, score });
            }
            selected.set(link, { media, text });
        }
        for (const [link, { media, text }] of selected) {
            stale.delete(link.nextElementSibling);
            const icon = mediaButton(link, media, 'link', text);
            updateActionMarquee(icon.parentElement);
        }
        stale.forEach(removeIcon);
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
        if (!media) return null;
        const preferredSelector = media.type === 'release'
            ? 'main h1[class*="ReleaseDetailCard-style__Name"]'
            : media.type === 'track'
                ? 'main h1[class*="TrackDetail"]'
                : `main h1[class*="${media.type[0].toUpperCase()}${media.type.slice(1)}"]`;
        return [...document.querySelectorAll(preferredSelector)].find(isVisibleHeading)
            || [...document.querySelectorAll('main h1')].find(isVisibleHeading);
    }

    function disconnectTitleResizeObserver() {
        resizeObserver?.disconnect();
        resizeObserver = null;
    }

    function removePageActions(except = null) {
        for (const icon of document.querySelectorAll(`.${TITLE_ICON_CLASS}`)) {
            if (icon !== except) removeIcon(icon);
        }
        if (activeTitleParent && activeTitleParent !== except?.parentElement) {
            activeTitleParent.classList.remove(TITLE_WRAP_CLASS);
        }
        for (const parent of document.querySelectorAll(`.${TITLE_WRAP_CLASS}`)) {
            if (parent !== except?.parentElement) parent.classList.remove(TITLE_WRAP_CLASS);
        }
        if (!except) {
            activeHeading = null;
            activeTitleIcon = null;
            activeTitleParent = null;
            disconnectTitleResizeObserver();
        }
    }

    function positionPageTitleIcon() {
        titlePositionFrame = 0;
        const heading = activeHeading;
        const icon = activeTitleIcon;
        const parent = activeTitleParent;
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
    }

    function scheduleTitlePosition() {
        if (!titlePositionFrame) titlePositionFrame = requestFrame(positionPageTitleIcon);
    }

    function observeTitleSize(heading, parent) {
        disconnectTitleResizeObserver();
        if (typeof ResizeObserver !== 'function') return;
        resizeObserver = new ResizeObserver(scheduleTitlePosition);
        resizeObserver.observe(heading);
        if (parent !== heading) resizeObserver.observe(parent);
    }

    function reconcilePageAction() {
        const media = getBeatportMediaUrl(location.href);
        const heading = findPageHeading(media);
        const parent = heading?.parentElement;

        if (!parent) {
            removePageActions();
            return;
        }

        const icon = mediaButton(heading, media, 'page');
        removePageActions(icon);
        const titleChanged = activeHeading !== heading || activeTitleParent !== parent;
        activeHeading = heading;
        activeTitleIcon = icon;
        activeTitleParent = parent;
        parent.classList.add(TITLE_WRAP_CLASS);
        if (titleChanged || !resizeObserver) observeTitleSize(heading, parent);
        scheduleTitlePosition();
    }

    let scanFrame = 0;
    const dirtyRoots = new Set();

    function scheduleScan(root) {
        if (root) dirtyRoots.add(root);
        if (!scanFrame) scanFrame = requestFrame(flushRoots);
    }

    function flushRoots() {
        scanFrame = 0;
        // Ancestor lookup avoids comparing every changed row with every other one.
        roots: for (const root of dirtyRoots) {
            if (!root.isConnected) continue;
            for (let parent = root.parentNode; parent; parent = parent.parentNode) {
                if (dirtyRoots.has(parent)) continue roots;
            }
            enhanceBeatportLinks(root);
        }
        dirtyRoots.clear();
        if (titleDirty || (activeHeading && (!activeHeading.isConnected || !activeTitleIcon?.isConnected))) {
            titleDirty = false;
            reconcilePageAction();
        }
        pruneSubmissionListeners();
    }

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
        if (activeHeading?.contains?.(target) || target?.matches?.('main h1')) return true;
        return [...(mutation.addedNodes || []), ...(mutation.removedNodes || [])].some(node =>
            !isOwnedNode(node) && isElementNode(node)
            && (node.matches?.('h1, main') || node.querySelector?.('h1')));
    }

    function handleMutations(mutations) {
        for (const mutation of mutations) {
            if (!titleDirty && titleMutation(mutation)) titleDirty = true;
            // Text and href changes affect the target; child lists can also
            // change a link's eligibility (for example, by adding artwork).
            const changed = mutation.type === 'childList'
                ? [...mutation.addedNodes, ...mutation.removedNodes].some(node => !isOwnedNode(node))
                : !isOwnedNode(mutation.target);
            if (changed) scheduleScan(mutationRoot(mutation.target));
        }
    }

    function installNavigationHooks() {
        const onNavigate = () => {
            removePageActions();
            titleDirty = true;
            scheduleScan();
        };
        try {
            for (const name of ['pushState', 'replaceState']) {
                const original = history[name];
                history[name] = function (...args) {
                    const before = location.href;
                    const result = Reflect.apply(original, this, args);
                    if (location.href !== before) onNavigate();
                    return result;
                };
            }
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
            .${ICON_CLASS}[data-job="waiting_venus"] { color:#271900!important;background:#ffc65a;opacity:1; }
            .${ICON_CLASS}[data-job="failed"] { background:#ff8179;opacity:1; }
            .${ICON_CLASS}[data-job="queued"],.${ICON_CLASS}[data-job="processing"],.${ICON_CLASS}[data-job="downloading"] { background:#c4e3ff;opacity:1; }
            .${ICON_CLASS}[data-saved="${localDestination}"] { font-size:10px; }
            main .${ICON_CLASS}:not(.${TITLE_ICON_CLASS}) { height:22px!important;min-height:22px!important;max-height:22px!important;
                width:22px!important;min-width:22px!important;max-width:22px!important;flex-basis:22px!important;
                border:3px solid transparent!important;background-clip:padding-box;margin-left:2px!important; }
            .${ICON_CLASS}:focus-visible { outline:2px solid #70ffc1;outline-offset:2px;opacity:1; }
            .${TITLE_WRAP_CLASS} { position: relative !important; }
            .${ICON_CLASS}.${TITLE_ICON_CLASS} {
                align-self: auto; left: var(--tm-beatportdl-title-left) !important; margin: 0 !important;
                position: absolute !important; top: var(--tm-beatportdl-title-top) !important; z-index: 2;
            }
            /* Keep action-bearing text stationary and truncate names, not their
               buttons. Never change the waveform, artwork, or player controls. */
            .${ACTION_MARQUEE_CLASS} { display: block !important; overflow: hidden !important; }
            .${ACTION_MARQUEE_CLASS} > ${MARQUEE_COPY_SELECTOR} { display: none !important; }
            .${ACTION_MARQUEE_CLASS} > :not(${MARQUEE_COPY_SELECTOR}) {
                display: flex !important; align-items: center; width: 100% !important; min-width: 0 !important;
                animation: none !important; transform: none !important;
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
        if (remoteMode) return;
        window.clearTimeout(queueSleepTimer);
        if (!queuePanel) return;
        const label = field('sleep');
        label.hidden = !queueLastSnapshot || !!queueLastSnapshot.active || !queueSleepAt;
        if (label.hidden) { label.textContent = ''; return; }
        const seconds = Math.max(0, Math.ceil((queueSleepAt - performance.now()) / 1000));
        label.textContent = `Helper sleeps in ${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
        if (field('panel').hidden || document.hidden || queuePageHidden) return;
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
        let limit = 200;
        for (const record of records) {
            if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
            const entries = Object.entries(record);
            limit = Math.max(limit, entries.length);
            for (const [id, stamp] of entries) {
                if (typeof stamp === 'number' && Number.isFinite(stamp) && stamp > 0) {
                    merged[id] = Math.max(merged[id] || 0, stamp);
                }
            }
        }
        // Bound historical churn, but never shrink an entire review (>200)
        // when it propagates to another tab or survives a reload.
        const entries = Object.entries(merged);
        if (entries.length > limit) {
            entries.sort((a,b) => b[1]-a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
            entries.length = limit;
        }
        return Object.fromEntries(entries);
    }

    function syncQueueErrorsSeen(reviewed, ...records) {
        let saved = {};
        try { if (typeof GM_getValue === 'function') saved = GM_getValue(QUEUE_ERROR_SEEN_KEY, {}); } catch {}
        queueErrorsSeen = mergeQueueErrorsSeen(queueErrorsSeen, saved, reviewed, ...records);
        // A newer resolved issue must not displace a still-visible, older one.
        if (modernQueue() && view === 'issues') {
            for (const [id, stamp] of Object.entries(reviewed)) {
                queueErrorsSeen[id] = Math.max(queueErrorsSeen[id] || 0, stamp);
            }
        }
        const entries = Object.entries(queueErrorsSeen);
        const same = saved && typeof saved === 'object' && !Array.isArray(saved)
            && Object.keys(saved).length === entries.length && entries.every(([id, stamp]) => saved[id] === stamp);
        // Read/merge before writing, then repair overlapping writes via the
        // listener below. GM storage has no atomic read/modify/write operation.
        if (!same) {
            try { if (typeof GM_setValue === 'function') GM_setValue(QUEUE_ERROR_SEEN_KEY, queueErrorsSeen); } catch {}
        }
    }

    function updateQueueAttention(...changes) {
        if (!queueLastSnapshot) {
            if (changes.length) syncQueueErrorsSeen({}, ...changes);
            return;
        }
        const open = !field('panel').hidden && !document.hidden && !queuePageHidden;
        const modern = modernQueue(), issues = queueLastSnapshot.issues;
        const historyOpen = !modern && field('history').open;
        const reviewed = Object.create(null), errors = [];
        for (const job of issues || queueLastSnapshot.jobs || []) {
            const stamp = Number(job.updated);
            if (!Number.isFinite(stamp) || stamp < queueErrorAlertsSince) continue;
            if (job.state === 'failed' || (job.state === 'waiting_venus' && job.error)) errors.push(job);
            else if (!modern || !issues) continue;
            if (open && (modern ? view === 'issues' : job.state !== 'failed' || historyOpen)) {
                reviewed[job.id] = Math.max(reviewed[job.id] || 0, stamp);
            }
        }
        syncQueueErrorsSeen(reviewed, ...changes);
        // A stale snapshot must not regress a newer acknowledgment. A later
        // failure of the same job still needs review when its timestamp advances.
        const unseen = errors.filter(job => !(queueErrorsSeen[job.id] >= (Number(job.updated) || 1))).length;
        const button = field('toggle');
        button.classList.toggle('needs-attention', !open && unseen > 0);
        const current = queueLastSnapshot.current_count ?? queueLastSnapshot.current.length;
        button.textContent = unseen ? `Downloads · ${unseen} to check` : 'Downloads' + (current ? ' · ' + current : '');
        button.title = unseen ? 'A download needs attention. Open ' + (modernQueue() ? 'Issues' : 'History') + ' to review.' : 'Open download queue';
        button.setAttribute('aria-label', button.textContent + ' · ' + button.dataset.destination);
    }

    let pairingEpoch = 0, requestOrder = 0, lastPairingOrder = 0, lastPairingState = '';
    function currentPairing(token) {
        if (remoteMode) return () => true; // The private profile is fixed for this tab.
        token ??= loaderConfig.getHelperToken() || '';
        const epoch = pairingEpoch;
        return () => epoch === pairingEpoch && token === (loaderConfig.getHelperToken() || '');
    }

    function pairingStatus(state, order = ++requestOrder) {
        if (!queuePanel || order < lastPairingOrder) return;
        lastPairingOrder = order;
        lastPairingState = state;
        if (state !== 'connected') field('online').textContent = '';
        if (remoteMode) {
            if (state !== 'connected') closeUndo();
            const labels = {
                checking:'Checking Mac mini…', connected:'Mac mini connected',
                login:'Sign in with Google, then reconnect to the Mac mini.',
                offline:'Mac mini unavailable. Reconnect to check the queue.',
                denied:'Mac mini access denied. Check your private installation.',
                invalid:'Invalid Mac mini profile. Update the private loader.'
            };
            field('pairing-status').textContent = labels[state];
            field('pairing-status').hidden = state === 'connected';
            field('login').hidden = state !== 'login';
            field('reconnect').hidden = ['connected','checking','invalid'].includes(state);
            return;
        }
        const labels = { connected:'Connected to local helper', saved:'Pairing saved · helper asleep or unavailable',
            missing:'This browser needs one-time setup', rejected:'Pairing needs repair · pair this browser again' };
        field('pairing-status').textContent = labels[state];
        field('pairing-status').hidden = state === 'connected';
        field('wake').hidden = state !== 'saved';
        field('auto-pair').hidden = state === 'connected' || state === 'saved';
    }

    function downloadWakeFile(name) {
        const link = document.createElement('a');
        const objectURL = URL.createObjectURL(new Blob(['Wake Beatport Queue\n'], { type:'text/plain' }));
        link.href = objectURL; link.download = name; link.style.display = 'none';
        document.documentElement.appendChild(link); link.click(); link.remove();
        const timer = window.setTimeout(() => revokeObjectUrl(objectURL), OBJECT_URL_LIFETIME_MS);
        objectUrlTimers.set(objectURL, timer);
    }

    async function requestBrowserPairing() {
        const now = Date.now();
        if (now - pairingRequestedAt < 10000) return;
        const agent = navigator.userAgent || '';
        const browser = /Chrome\//.test(agent) && !/Edg|OPR/.test(agent) ? 'chrome'
            : /Version\/.*Safari\//.test(agent) ? 'safari' : 'default';
        const agentWake = usesLaunchd();
        try {
            if (agentWake) {
                pairingRequestedAt = now;
                await requestLaunchd('/pair', { browser });
            } else {
                downloadWakeFile('beatportdl-wake-pair-' + browser + '-' + now + '.txt');
                pairingRequestedAt = now;
            }
            queueMessage('Opening the private installer' + (agentWake ? '' : ' through Hazel') +
                '. Approve Update in Tampermonkey, then reload Beatport. If it says Reinstall or warns about resetting settings, cancel.');
        } catch {
            queueMessage('Could not request setup. Run Install Beatport Loader.command from your local BeatportDL folder.', true);
        }
    }

    const miniReads = new Set(['/jobs','/summary','/health','/downloads']);
    const miniWrites = new Set(['/jobs','/browse','/pause','/resume','/cancel','/first','/send-to-venus',
        '/retry','/retry-failed','/history/clear-failed','/history/clear-completed','/undo/preview','/undo']);
    function miniRequest(path, data, isCurrent, issuesRevision, order) {
        const post = data !== undefined;
        if (!remoteQueue || !(post ? miniWrites : miniReads).has(path)) {
            return Promise.reject(new Error('Check your Mac mini installation.'));
        }
        const url = remoteQueue.baseURL + path;
        return new Promise((resolve, reject) => {
            // Tampermonkey uses fetch for manual redirects. Keep an independent
            // deadline and never follow a login redirect with a queue credential.
            let request, done = false;
            const finish = (state, error, result) => {
                if (done) return;
                done = true;
                window.clearTimeout(timer);
                // Ancillary reads can encounter an expired Access session,
                // but must not re-establish a disconnected queue by themselves.
                const ancillary = path === '/browse' || path === '/downloads' || path === '/undo/preview';
                if (state && isCurrent() && (!ancillary || state === 'login' || state === 'denied')) pairingStatus(state, order);
                if (error) reject(new Error(error));
                else resolve(result);
            };
            const offline = () => finish('offline', 'Mac mini did not respond. Reconnect to check the queue before retrying.');
            const login = () => finish('login', 'Sign in from Downloads, then reconnect.');
            const timer = window.setTimeout(() => {
                offline();
                try { request?.abort(); } catch {}
            }, path === '/undo/preview' || path === '/undo' ? 110000 : 15000);
            try {
                request = GM_xmlhttpRequest({
                    url, method:post ? 'POST' : 'GET', redirect:'manual', nocache:true,
                    headers:{Authorization:'Bearer ' + remoteQueue.token, Accept:'application/json',
                        ...(post ? {'Content-Type':'application/json'} : {}),
                        ...(path === '/summary' && issuesRevision ? {'X-Beatport-Issues':issuesRevision} : {})},
                    ...(post ? {data:JSON.stringify(data)} : {}),
                    onerror:offline, onabort:offline, ontimeout:offline,
                    onload({status, finalUrl, responseText}) {
                        if (status === 401 || status === 0 || (status >= 300 && status < 400) ||
                            (finalUrl && finalUrl !== url) || /^\s*</.test(responseText)) return login();
                        if (status === 403) return finish('denied', 'Mac mini access denied.');
                        if ((path === '/undo/preview' || path === '/undo') && [404,409,410,422].includes(status)) {
                            return finish(null, 'Download changed or could not be verified. Refresh History before trying again.');
                        }
                        if (status >= 500 || !Number.isInteger(status) || status < 200) return offline();
                        if (status >= 400) return finish(null, 'Mac mini refused the request. Check the queue before retrying.');
                        let value;
                        try { value = JSON.parse(responseText); } catch { return offline(); }
                        if (!value || typeof value !== 'object' || Array.isArray(value) ||
                            ((path === '/summary' || path === '/browse' || (!post && path === '/jobs')) && !Array.isArray(value.jobs)) ||
                            (post && path === '/jobs' && !(Number.isSafeInteger(value.added) && value.added >= 0))) return offline();
                        // A transfer creates a separate job. Never replay an ambiguous
                        // write: it may already be queued even if the receipt was lost.
                        if (path === '/send-to-venus' && (status !== 200 || value.accepted !== true ||
                            typeof value.id !== 'string' || !/^[a-f0-9]{32}$/.test(value.id) || value.id === data.id)) {
                            return finish(null, 'Transfer not confirmed. Check the queue before trying again.');
                        }
                        finish('connected', null, value);
                    },
                });
            } catch { offline(); }
        });
    }

    function helperRequest(path, data, isCurrent = () => true, issuesRevision = '', order = ++requestOrder) {
        if (remoteMode) return miniRequest(path, data, isCurrent, issuesRevision, order);
        const token = loaderConfig.getHelperToken() || '';
        const samePairing = currentPairing(token);
        const updatePairing = state => { if (isCurrent() && samePairing()) pairingStatus(state, order); };
        const connectionError = message => new Error(samePairing() && order >= lastPairingOrder ? message
            : 'Earlier request failed. Pairing or connection status changed; check the queue before trying again.');
        if (!token) {
            updatePairing('missing');
            return Promise.reject(new Error('Click Pair this browser for automatic setup.'));
        }
        return new Promise((resolve, reject) => GM_xmlhttpRequest({
            method: data === undefined ? 'GET' : 'POST', url: HELPER_URL + path,
            headers: { Authorization: 'Bearer ' + token, ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
                ...(path === '/summary' && issuesRevision ? {'X-Beatport-Issues':issuesRevision} : {}) },
            ...(data === undefined ? {} : { data: JSON.stringify(data) }), timeout: 6000,
            onload(response) {
                try {
                    let value;
                    try { value = JSON.parse(response.responseText); }
                    catch (error) { updatePairing('saved'); throw error; }
                    if (response.status === 403 && (!value.code || value.code === 'pairing_required')) {
                        updatePairing('rejected');
                        throw connectionError(value.error || 'Local helper refused pairing.');
                    }
                    else if (response.status >= 500) updatePairing('saved');
                    if (response.status >= 400) throw new Error(value.error || 'Local helper refused the request.');
                    updatePairing('connected');
                    resolve(value);
                } catch (error) { reject(error); }
            },
            onerror() { updatePairing('saved'); reject(connectionError('Helper asleep or unavailable. Use Start / reconnect.')); },
            ontimeout() { updatePairing('saved'); reject(connectionError('Helper did not respond. Accepted jobs stay saved; reconnect to check.')); },
        }));
    }

    function requestLaunchd(path, data = {}) {
        const token = loaderConfig.getHelperToken() || '';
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
        const samePairing = currentPairing();
        queueWaking = (async () => {
            if (!loaderConfig.getHelperToken()) { pairingStatus('missing'); throw new Error('Click Pair this browser for automatic setup.'); }
            try { await helperRequest('/health'); return; } catch (error) {
                if (!samePairing() || /pairing|refused/i.test(error.message)) throw error;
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
                if (!samePairing()) throw new Error('Pairing changed. Check the queue before trying again.');
                try { await helperRequest('/health'); return; } catch {}
            }
            throw new Error('Hazel did not start the helper. Check its Beatport rule and Downloads folder.');
        })().finally(() => { queueWaking = null; });
        return queueWaking;
    }

    async function queueAPI(path, data) {
        if (remoteMode) return helperRequest(path, data);
        // Never silently fall back to a TXT job: a response may have been lost
        // after acceptance. Database dedup makes an explicit retry safe.
        const samePairing = currentPairing();
        await wakeQueue();
        if (!samePairing()) throw new Error('Pairing changed. Check the queue before trying again.');
        return helperRequest(path, data);
    }

    function queueMessage(message, error = false) {
        if (!queuePanel) return;
        field('message').textContent = message;
        field('toggle').textContent = error ? 'Downloads !' : message === 'Queued' ? 'Downloads · queued' : 'Downloads';
        field('message').style.color = error ? '#ffb5a8' : '';
    }

    function setQueueOpen(open) {
        if (!queuePanel) return;
        if (field('panel').hidden === open) navigationEpoch++;
        if (!open) { closeUndo(); clearAccountFields(); browseEpoch++; browseKey = ''; }
        field('once').hidden = true;
        pendingIcon = null;
        field('toggle').hidden = open;
        field('panel').hidden = !open;
        field('toggle').setAttribute('aria-expanded', String(open));
        updateQueueAttention();
        updateHelperCountdown();
        if (open) {
            positionQueue();
            if (modernQueue()) field('close').focus({preventScroll:true});
            if (queueLastSnapshot) drawLists();
            checkLoaderOnOpen();
            pollQueue();
        }
    }

    const panelFields = new Map();
    function field(name) {
        if (!panelFields.has(name)) panelFields.set(name, queuePanel.querySelector('[data-' + name + ']'));
        return panelFields.get(name);
    }
    let view = 'queue', navigationEpoch = 0, browseEpoch = 0, browsePage = 0, browseKey = '', searchTimer;
    let pendingIcon = null, pendingBrowse = null;
    const modernQueue = () => queueLastSnapshot?.panel_version >= 2;

    let checkLoaderOnOpen;
    function bindLoaderSettings() {
        const settings = field('loader-settings'), button = field('check-loader'), status = field('loader-status');
        const installedKey = 'beatportLoader.observedInstall.v1', releaseKey = 'beatportLoader.publishedRelease.v1';
        const visible = () => settings.open && !settings.hidden && !field('panel').hidden && !document.hidden;
        const readInstall = () => installation(GM_getValue(installedKey, null));
        field('versions').textContent = 'Running loader ' + (runningLoader?.version || 'unknown') + ' · Active core ' + CORE_VERSION;
        const coreButton = field('check-core'), coreStatus = field('core-status');
        coreButton.hidden = typeof loaderConfig.checkSharedCore !== 'function';
        if (coreButton.hidden) coreStatus.textContent = 'Use Tampermonkey to check the shared core, or update the loader for an in-panel check.';
        else coreButton.addEventListener('click', () => {
            coreButton.disabled = true;
            coreStatus.textContent = 'Checking shared core…';
            const report = message => { coreStatus.textContent = message; coreButton.disabled = false; };
            try { loaderConfig.checkSharedCore(report); }
            catch { report('Could not check the shared core. Try again.'); }
        });
        button.disabled = !runningLoader;
        if (!runningLoader) { checkLoaderOnOpen = () => {}; return; }
        const lease = 20_000;
        const pending = record => record?.owner && Date.now() >= record.at && Date.now()-record.at < lease;
        let expiry;
        function render() {
            window.clearTimeout(expiry);
            if (!visible()) return;
            try {
                // Resolve local evidence against this tab last: a lower version
                // needs a later install date than the running version itself.
                const local = newerInstallation(readInstall(), observedLoader());
                const installed = newerInstallation(runningLoader, local);
                field('installed-loader').textContent = compareVersions(installed.version, runningLoader.version) !== 0
                    ? 'Loader ' + installed.version + ' installed. Reload this tab to use it.' : '';
                const record = GM_getValue(releaseKey, null);
                button.disabled = !!pending(record);
                if (button.disabled) expiry = window.setTimeout(render, record.at + lease - Date.now() + 1);
                const known = installation(record)?.version;
                status.textContent = button.disabled ? 'Checking loader…'
                    : record?.failed || record?.owner ? 'Could not check GitHub.' + (known ? ' Last known release: ' + known + '.' : '')
                    : !known ? '' : compareVersions(known, installed.version) > 0 && compareVersions(known, runningLoader.version) > 0
                        ? 'Loader ' + known + ' available. Check for updates in Tampermonkey.'
                        : 'Published loader: ' + known + '.';
            } catch { status.textContent = 'Loader check unavailable.'; button.disabled = false; }
        }
        async function check(manual) {
            if (!visible()) return;
            try {
                const last = GM_getValue(releaseKey, null), at = Date.now();
                const age = at - last?.at;
                if (pending(last) || (!manual && age >= 0 && age < 3_600_000)) return render();
                const owner = crypto.randomUUID(), version = installation(last)?.version || '';
                GM_setValue(releaseKey, {owner, at, version});
                render();
                // Let simultaneous claims from other tabs settle before issuing a request.
                await new Promise(resolve => window.setTimeout(resolve, 100));
                const owns = () => GM_getValue(releaseKey, null)?.owner === owner;
                if (!owns()) return render();
                if (!visible()) { GM_setValue(releaseKey, last); return render(); }
                const found = await publishedLoaderVersion();
                if (owns()) GM_setValue(releaseKey, {at, version:found || version, failed:!found});
                render();
            } catch { status.textContent = 'Loader check unavailable.'; button.disabled = false; }
        }
        try {
            const saved = readInstall();
            if (newerInstallation(saved, runningLoader) !== saved) GM_setValue(installedKey, runningLoader);
            for (const key of [installedKey,releaseKey]) GM_addValueChangeListener(key, render);
        } catch { /* Optional status hints must never block offline startup. */ }
        checkLoaderOnOpen = () => check(false);
        settings.addEventListener('toggle', checkLoaderOnOpen);
        button.addEventListener('click', () => check(true));
        document.addEventListener('visibilitychange', render);
        window.addEventListener('focus', render);
        window.addEventListener('pageshow', render);
    }

    function destinationChanged(selection, mode) {
        const shown = selection.jobs?.[mode], current = jobStates.get(selection.key)?.[mode];
        return shown?.id !== current?.id || shown?.status !== current?.status || shown?.state !== current?.state
            || shown?.failure_version !== current?.failure_version;
    }

    function renderDestinationChoices() {
        for (const button of field('once').querySelectorAll('[data-target]')) {
            const mode = button.dataset.target, job = pendingIcon.jobs?.[mode];
            const label = destinationChanged(pendingIcon, mode) ? 'Job changed · reopen menu'
                : job ? jobLabel(job) : mode === 'local' && !remoteMode ? 'Download locally' : 'Download to ' + routeName(mode);
            if (button.textContent !== label) button.textContent = label;
        }
    }

    function showDestinationMenu(icon) {
        const key = mediaKey(icon._tmBeatportMedia);
        const jobs = jobStates.get(key);
        pendingIcon = {icon, key, jobs};
        const menu = field('once');
        renderDestinationChoices();
        menu.hidden = false;
        const rect = icon.getBoundingClientRect();
        menu.style.left = Math.max(4, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px';
        menu.style.top = Math.max(4, Math.min(rect.bottom + 4, innerHeight - menu.offsetHeight - 8)) + 'px';
        menu.querySelector('button').focus();
    }

    function setView(next) {
        if (!modernQueue() && !field('nav').hidden) { queueMessage(remoteMode ? 'Reconnect to browse the Mac mini queue.' : 'Start the helper to browse your queue.'); return; }
        closeUndo();
        navigationEpoch++;
        view = next; browseEpoch++; browseKey = ''; browsePage = 0;
        field('scroll').scrollTop = 0;
        for (const button of queuePanel.querySelectorAll('[data-view]')) {
            button.setAttribute('aria-pressed', String(button.dataset.view === view));
        }
        field('history').open = view === 'history';
        if (view !== 'settings') clearAccountFields();
        if (queueLastSnapshot) drawLists();
        if (view === 'settings') { field('loader-settings').open = true; checkLoaderOnOpen(); }
        updateQueueAttention();
    }

    let undoEditor = null, undoSending = false;
    function closeUndo(focus = false) {
        if (!undoEditor) return;
        const {box, button} = undoEditor;
        undoEditor = null;
        box.remove();
        button.disabled = false;
        button.setAttribute('aria-expanded', 'false');
        if (focus) button.focus({preventScroll:true});
    }

    async function previewUndo(job, button) {
        if (undoSending || !button.isConnected || view !== 'history' || field('panel').hidden ||
            document.hidden || queuePageHidden || !queueLastSnapshot || lastPairingState !== 'connected') return;
        closeUndo();
        const box = document.createElement('div');
        box.dataset.undoEditor = '';
        box.innerHTML = '<small role="status">Checking Venus and Apple Music…</small><button type="button">Cancel</button>';
        const status = box.querySelector('small'), cancel = box.querySelector('button');
        const editor = undoEditor = {button, box};
        const current = () => undoEditor === editor && box.isConnected;
        button.disabled = true;
        button.setAttribute('aria-expanded','true');
        button.parentElement.append(box);
        cancel.addEventListener('click', () => { if (current()) closeUndo(true); });
        cancel.focus({preventScroll:true});
        try {
            const {files} = await helperRequest('/undo/preview', {id:job.id}, current);
            if (!current()) return;
            const valid = value => typeof value === 'string' && value.trim() && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value);
            if (!Array.isArray(files) || !files.length || files.length > job.undo_count ||
                !files.every(file => file?.mode === 'library' && file.music === true &&
                    valid(file.id) && valid(file.title) && valid(file.token)) ||
                new Set(files.map(file => file.id)).size !== files.length ||
                new Set(files.map(file => file.title.normalize().trim().replace(/\s+/g,' '))).size !== files.length) {
                throw new Error('No verified Venus file and Apple Music match. Nothing was removed.');
            }
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.dataset.undoConfirm = '';
            remove.textContent = 'Move to Trash';
            let selected;
            const choose = file => {
                selected = file;
                remove.disabled = !file;
                status.textContent = file
                    ? 'Move “' + file.title + '” on Venus to Trash and remove it from Apple Music, including synced playlists?'
                    : 'Choose one Venus track to remove.';
            };
            if (files.length > 1) {
                const picker = document.createElement('select');
                picker.setAttribute('aria-label','Venus track to remove');
                picker.add(new Option('Select a track…',''));
                for (const file of files) picker.add(new Option(file.title));
                picker.addEventListener('change', () => choose(files[picker.selectedIndex - 1]));
                box.prepend(picker);
            }
            choose(files.length === 1 ? files[0] : null);
            box.append(remove);
            remove.addEventListener('click', async () => {
                if (!current() || !selected || undoSending || document.hidden || queuePageHidden ||
                    !queueLastSnapshot || lastPairingState !== 'connected') return;
                undoSending = true;
                const {id:file_id, token} = selected;
                box.replaceChildren(status);
                status.textContent = 'Removing from Venus and Apple Music…';
                try {
                    const result = await helperRequest('/undo', {id:job.id, file_id, token});
                    if (result.removed !== true || !/^[a-f0-9]{64}$/.test(result.revision || '') ||
                        !validMediaKey(result.media_key) || (job.media_key?.startsWith('track:') && result.media_key !== job.media_key)) {
                        throw new Error('Removal not confirmed. Check History before trying again.');
                    }
                    showStatus('Moved to Trash on Venus · removed from Apple Music');
                } catch (error) {
                    showStatus(error.message, false);
                } finally {
                    undoSending = false;
                    if (current()) closeUndo(true);
                    browseKey = ''; browseEpoch++;
                    // Even a lost response may have committed. Reconcile from
                    // the server; never infer deletion or replay the mutation.
                    syncDownloadedRecords(AFTER_UNDO);
                    await refreshQueueAfterAction();
                }
            });
        } catch (error) {
            if (current()) { status.textContent = error.message; cancel.textContent = 'Close'; }
        }
    }

    function queueRow(job, history) {
        const row = document.createElement('article');
        const title = document.createElement('strong'); title.textContent = job.title;
        const mode = document.createElement('small');
        mode.hidden = job.state === 'completed';
        const local = job.mode === 'local' || job.local_exception;
        mode.textContent = local ? localDestination : 'Venus library';
        const state = document.createElement('div');
        const delivery = local ? remoteMode ? 'to iCloud Drive' : 'locally' : 'to Venus';
        const count = job.local_complete > 0
            ? (job.complete - job.local_complete) + ' to Venus · ' + job.local_complete + (remoteMode ? ' to iCloud Drive' : ' local')
            : job.complete + '/' + job.files + (job.files === 1 ? ' file' : ' files') + ' delivered ' + delivery;
        state.textContent = job.state === 'completed' && job.files > 0 && job.label !== 'Duplicate'
            ? (modernQueue() && job.files === 1 ? job.label : count) : job.label;
        const detail = document.createElement('small');
        detail.textContent = job.error || job.detail || '';
        detail.hidden = !detail.textContent;
        if (modernQueue() && !mode.hidden && job.state !== 'cancelled') {
            mode.hidden = true;
            state.textContent += ' · ' + (local ? localDestination : 'Venus');
        }
        if (remoteMode) {
            const music = {pending:'Music import pending', imported:'Imported into Music', hazel:'Hazel', failed:'Music import needs attention'};
            const status = Object.hasOwn(music, job.music_status) && music[job.music_status];
            if (status && !state.textContent.includes(status)) state.textContent += ' · ' + status;
        }
        if (history && remoteMode && job.state === 'completed' && job.mode === 'library' && !job.local_exception &&
            job.label !== 'Duplicate' && typeof job.id === 'string' && job.id &&
            Number.isSafeInteger(job.undo_count) && job.undo_count > 0) {
            const undo = document.createElement('button');
            undo.type = 'button';
            undo.dataset.undo = '';
            undo.title = 'Remove from Venus and Apple Music…';
            undo.setAttribute('aria-label', 'Remove from Venus and Apple Music: ' + job.title);
            undo.setAttribute('aria-expanded','false');
            undo.innerHTML = '<svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>';
            undo.addEventListener('click', () => previewUndo(job, undo));
            row.append(undo);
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
                if (path === '/send-to-venus' && destinationFlags(job.media_key) & 2) {
                    button.hidden = true;
                    return;
                }
                if (confirmText && !window.confirm(confirmText)) return;
                button.disabled = true;
                try {
                    if (path === '/retry') await retryJob(job);
                    else await panelAction(path, {id:job.id});
                }
                finally { button.disabled = false; }
            });
            row.append(button);
            return button;
        }
        if (job.state === 'failed' || job.state === 'waiting_venus' && job.error) {
            action(job.import_only ? 'Retry Music import' : job.state === 'waiting_venus' ? 'Retry transfer' : 'Retry this job', '/retry');
        }
        if (modernQueue() && job.state === 'queued') {
            action('Move to front','/first');
            if (job.can_cancel) action('Cancel','/cancel','Remove this pending job? No files will be deleted.');
        }
        if (job.can_send) {
            const send = action('Send to Venus','/send-to-venus',remoteMode
                ? 'Send the verified M4A to Venus and keep your iCloud Drive copy?'
                : 'Send the verified M4A to Venus and keep your local copy?');
            row._updateSend = () => { send.hidden = !!(destinationFlags(job.media_key) & 2); };
            row._mediaKey = job.media_key;
            row._updateSend();
        }
        row.dataset.state = job.state;
        return row;
    }

    // Only watch destinations on the rendered History page; a row may have
    // no corresponding Beatport link and can change without a new snapshot.
    const historyListeners = new Map();
    function watchHistoryDestinations(list) {
        if (undoEditor && !undoEditor.box.isConnected) closeUndo();
        const keys = new Set();
        for (const row of list.children) {
            if (!row._mediaKey) continue;
            row._updateSend();
            keys.add(row._mediaKey);
        }
        if (typeof GM_addValueChangeListener !== 'function' || typeof GM_removeValueChangeListener !== 'function') return;
        for (const [key, listener] of historyListeners) {
            if (!keys.has(key)) { GM_removeValueChangeListener(listener); historyListeners.delete(key); }
        }
        for (const key of keys) {
            if (historyListeners.has(key)) continue;
            historyListeners.set(key, GM_addValueChangeListener(DEST_PREFIX + key, () => {
                for (const row of list.children) if (row._mediaKey === key) row._updateSend();
            }));
        }
    }

    // Preserve focus, scroll and event handlers across identical snapshots.
    function renderRows(list, jobs, empty) {
        if (!jobs.length) {
            if (list.childElementCount || list.textContent !== empty) list.textContent = empty;
            if (list === field('history-jobs')) watchHistoryDestinations(list);
            return;
        }
        if (!list.childElementCount) list.textContent = '';
        const existing = new Map(Array.from(list.children, row => [row.dataset.id,row]));
        jobs.forEach((job,index) => {
            const id = job.id || String(index);
            const signature = JSON.stringify(job);
            let row = existing.get(id);
            if (!row || row._signature !== signature) {
                const next = queueRow(job, list === field('history-jobs'));
                next.dataset.id = id; next._signature = signature;
                if (row) row.replaceWith(next);
                row = next;
            }
            if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
            existing.delete(id);
        });
        for (const row of existing.values()) row.remove();
        if (list === field('history-jobs')) watchHistoryDestinations(list);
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
        const request = JSON.stringify(data);
        const key = JSON.stringify(view === 'queue'
            ? [request, snapshot.current_count, snapshot.jobs]
            : [request, snapshot.history_count, snapshot.download_revision, snapshot.issues_revision ?? snapshot.issues?.map(j=>[j.id,j.updated])]);
        // Progress can change faster than /browse completes. Allow this page to
        // paint, then coalesce intervening observations into one trailing read.
        // A different page, filter, view or action still supersedes it at once.
        if (pendingBrowse?.epoch === browseEpoch && pendingBrowse.request === request) {
            pendingBrowse.trailing = key !== browseKey;
            return;
        }
        if (key === browseKey) return;
        browseKey = key;
        const epoch = ++browseEpoch;
        const pending = pendingBrowse = {epoch, request, trailing:false};
        const list = field(view === 'queue' ? 'jobs' : 'history-jobs');
        try {
            const result = await helperRequest('/browse',data,()=>remoteMode && epoch === browseEpoch);
            if (epoch !== browseEpoch) return;
            if (!result.jobs.length && browsePage) { browsePage--; return browse(queueLastSnapshot); }
            renderRows(list,result.jobs,'No matching downloads.');
            field('previous').disabled = !browsePage;
            field('next').disabled = !result.more;
            field('page').textContent = 'Page ' + (browsePage + 1);
            field('pages').hidden = !result.more && !browsePage;
        } catch (error) {
            if (epoch === browseEpoch) { browseKey = ''; queueMessage(error.message,true); }
        } finally {
            if (pendingBrowse === pending) {
                pendingBrowse = null;
                if (pending.trailing && epoch === browseEpoch && queueLastSnapshot) browse(queueLastSnapshot);
            }
        }
    }

    function drawLists() {
        const snapshot = queueLastSnapshot;
        const { current, history } = snapshot;
        const total = snapshot.current_count ?? current.length;
        const count = snapshot.history_count ?? history.length;
        const enhanced = modernQueue();
        field('nav').hidden = !enhanced;
        field('loader-settings').hidden = enhanced && view !== 'settings';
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
        const ready = snapshot.waiting_count ?? current.filter(job => job.state === 'waiting_venus' && !job.error).length;
        if (!remoteMode) field('transfer').hidden = view !== 'queue' || !ready || !snapshot.venus || snapshot.active || snapshot.paused;
        if (view === 'history' || (view === 'queue' && total > 60)) {
            field('waiting').hidden = true;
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
        field('waiting-title').textContent = waiting.length + (snapshot.venus ? ' ready to transfer' : ' waiting for Venus')
            + (remoteMode ? ' · saved on Mac mini' : ' · saved on this Mac');
        if (field('waiting').open) renderRows(field('waiting-list'),waiting,'');
        field('waiting-note').textContent = snapshot.venus ? '' : (snapshot.note || '').replace(/^\d+ prepared job\(s\) saved locally\.\s*/,'');
    }

    function setQueueSnapshot(snapshot) {
        if (!snapshot) closeUndo();
        const changed = !!snapshot !== !!queueLastSnapshot;
        queueLastSnapshot = snapshot;
        if (!changed) return;
        // Keep the original menu targets: only the freshness of their labels changed.
        if (pendingIcon && !snapshot) renderDestinationChoices();
        for (const key of jobStates.keys()) refreshKey(key);
    }

    function renderQueue(snapshot) {
        // Reuse this partition on view changes, toggles and cross-tab updates.
        const current = [], history = [];
        for (const job of snapshot.jobs || []) {
            if (['queued','downloading','processing','waiting_venus'].includes(job.state)) current.push(job);
            else if (['completed','failed','cancelled'].includes(job.state)) history.push(job);
        }
        setQueueSnapshot({ ...snapshot, current, history });
        syncDownloadedRecords(snapshot.download_revision);
        updateJobIcons(snapshot);
        if (remoteMode) {
            field('online').textContent = ['Mac mini connected', snapshot.venus ? 'Venus connected' : 'Venus unavailable',
                snapshot.icloud === false ? 'iCloud Drive unavailable' : ''].filter(Boolean).join(' · ');
        } else {
            field('account-save').disabled = !!(accountSaving || snapshot.active);
            field('account-busy').hidden = !snapshot.active;
            queueSleepAt = typeof snapshot.idle_remaining === 'number' ? performance.now() + snapshot.idle_remaining * 1000 : 0;
            updateHelperCountdown();
            const connect = field('connect');
            connect.textContent = snapshot.venus ? 'Venus Connected' : modernQueue() ? 'Connect Venus' : 'Venus Disconnected';
            connect.disabled = !!snapshot.venus;
            field('venus').hidden = connect.hidden = !!snapshot.venus || (loaderConfig.localOnly && !snapshot.waiting_count);
            connect.title = snapshot.venus ? 'Venus is already connected.' : 'Click to connect to Venus.';
            field('online').textContent = snapshot.venus ? 'Venus connected' : 'Helper online';
        }
        field('pause').textContent = snapshot.paused ? 'Resume queue' : modernQueue() ? 'Pause after job' : 'Pause after current job';
        field('pause').hidden = !snapshot.paused && !snapshot.active && !snapshot.current_count;
        const note = snapshot.venus && snapshot.note === 'Venus connected' ? '' : snapshot.note;
        field('message').textContent = snapshot.paused ? 'Queue saved and paused.'
            : remoteMode ? '' : modernQueue() ? (!snapshot.venus && !snapshot.waiting_count && !loaderConfig.localOnly ? note : '')
            : note || (snapshot.active ? 'Working · safe to close this page.' : 'No active work · helper will exit automatically.');
        field('message').style.color = '';
        drawLists();
        updateQueueAttention();
    }

    function queueHasActiveWork() {
        return queueLastSnapshot && (queueLastSnapshot.active ||
            !queueLastSnapshot.paused && queueLastSnapshot.current.some(job => job.state !== 'waiting_venus'));
    }

    function suspendQueuePolling() {
        window.clearTimeout(queuePollTimer);
        window.clearTimeout(queueSleepTimer);
    }

    function resumeQueuePolling() {
        if (!queuePanel || document.hidden || queuePageHidden) return;
        if (!field('panel').hidden) updateQueueAttention();
        // A collapsed queue still observes active work for new failures. An
        // idle collapsed queue must not start a permanent polling loop.
        if (!field('panel').hidden || queueHasActiveWork() || queueRetryPending || queueRefreshPending) pollQueue();
    }

    async function pollQueue() {
        window.clearTimeout(queuePollTimer);
        if (queuePolling || !queuePanel || document.hidden || queuePageHidden) return;
        queuePolling = true;
        const refreshAfterAction = queueRefreshPending;
        queueRefreshPending = false;
        // A successful action during this read requires a later snapshot.
        const samePairing = currentPairing(), order = ++requestOrder;
        const isCurrent = () => !queueRefreshPending && samePairing();
        // Polls are single-flight. Once one starts, startup discovery can no
        // longer publish queue or connection state, even if this poll fails.
        queuePollStarted = true;
        try {
            const last = queueLastSnapshot;
            const revision = Array.isArray(last?.issues) && /^[a-f0-9]{64}$/.test(last.issues_revision || '') ? last.issues_revision : '';
            const snapshot = await helperRequest(modernQueue() ? '/summary' : '/jobs', undefined, isCurrent, revision, order);
            if (!isCurrent()) return;
            if (order < lastPairingOrder && lastPairingState !== 'connected') throw new Error('Superseded queue observation.');
            if (revision && snapshot.issues_revision === revision && !snapshot.issues) {
                snapshot.issues = last.issues;
                snapshot.retryable_count = last.issues.length;
            }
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
            // A later request already observed the helper. Retry current work as
            // needed, but do not paint the earlier outage over its connection state.
            if (order < lastPairingOrder) return;
            setQueueSnapshot(null);
            field('loader-settings').hidden = false; // Release checks also work while the helper sleeps.
            browseEpoch++; browseKey = '';
            field('online').textContent = '';
            field('pause').hidden = true;
            if (!remoteMode) {
                field('connect').hidden = field('transfer').hidden = field('venus').hidden = true;
                field('sleep').hidden = true;
                queueSleepAt = 0;
                window.clearTimeout(queueSleepTimer);
                field('sleep').textContent = 'Helper asleep or unavailable.';
            } else {
                queueRetryPending = false;
            }
            queueMessage(error.message);
        } finally {
            queuePolling = false;
            // The action may have joined an older read or finished while hidden.
            // Only a non-superseded follow-up settles its guard, even on error.
            if (refreshAfterAction && !queueRefreshPending) {
                for (const [id, phase] of pendingRetries) {
                    if (phase === 'refresh') pendingRetries.delete(id);
                }
            }
            // Coalesce actions completed during the read into one fresh GET.
            // Suspension retains this intent until observation can resume.
            if (!document.hidden && !queuePageHidden && queueRefreshPending) return pollQueue();
            if (!document.hidden && !queuePageHidden && queueRetryPending) {
                queuePollTimer = window.setTimeout(pollQueue, QUEUE_RETRY_DELAYS[queueRetryAttempt - 1]);
            }
            else if (!document.hidden && !queuePageHidden && queueHasActiveWork()) queuePollTimer = window.setTimeout(pollQueue, 1500);
            else if (!remoteMode && queueLastSnapshot?.idle_remaining > 0 && !field('panel').hidden && !document.hidden && !queuePageHidden) {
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

    const pendingRetries = new Map();
    function retryPending(id) {
        const busy = id === '*' ? pendingRetries.size : pendingRetries.has(id) || pendingRetries.has('*');
        if (!busy) return false;
        showStatus('Retry already in progress.');
        return true;
    }

    function retryJob(job) {
        // An old History or paginated Queue row can outlive the summary
        // that resolved its failure. Never reinterpret it as a new retry.
        const issues = queueLastSnapshot?.issues;
        if (Array.isArray(issues) && !issues.some(current => current.id === job.id &&
            (!job.failure_version || current.failure_version === job.failure_version))) {
            showStatus('Job changed. Check Issues before retrying.', false);
            return;
        }
        return panelAction('/retry', {id:job.id, failure_version:job.failure_version});
    }

    async function panelAction(path, data = {}) {
        const retry = path === '/retry' ? data.id : path === '/retry-failed' ? '*' : null;
        if (retry && retryPending(retry)) return;
        if (retry) pendingRetries.set(retry, 'sending');
        const navigation = navigationEpoch;
        try {
            const result = await queueAPI(path, data);
            if (retry && result?.accepted === false) {
                showStatus(data.failure_version || data.issues_revision ? 'Queue changed or already active. Check Issues.'
                    : retry === '*' ? 'No failed jobs left to retry.' : 'This job no longer needs retrying.');
            }
            browseKey = ''; browseEpoch++;
            if (path === '/send-to-venus') {
                if (navigation === navigationEpoch && !document.hidden && !queuePageHidden) setView('queue');
                showStatus('Transfer queued · original kept');
            }
            if (retry) pendingRetries.set(retry, 'refresh');
            await refreshQueueAfterAction();
        } catch (error) {
            if (retry) pendingRetries.delete(retry);
            queueMessage(error.message, true);
        }
    }

    function clearAccountFields() {
        if (remoteMode || !queuePanel) return;
        field('account-username').value = '';
        field('account-password').value = '';
    }

    async function saveBeatportAccount() {
        if (accountSaving || queueLastSnapshot?.active) return;
        const userField = field('account-username');
        const passField = field('account-password');
        const feedback = field('account-result');
        let username = userField.value.trim(), password = passField.value;
        if (!username || !password) { feedback.textContent = 'Enter both a username and password.'; return; }
        if (username.length > 256 || password.length > 4096 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(username + password)) {
            feedback.textContent = 'Use single-line credentials within the field limits.'; return;
        }
        accountSaving = true;
        field('account-save').disabled = true;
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
            field('account-save').disabled = !!queueLastSnapshot?.active;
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
            const media = /^https?:\/\//i.test(line.trim()) && getBeatportMediaUrl(line, { allowCatalog: true });
            if (!media || media.id.length > 20) { invalid.push(index + 1); continue; }
            if (unique.has(mediaKey(media))) duplicates++;
            else unique.set(mediaKey(media), media);
        }
        const problems = invalid.length ? 'Invalid lines: ' + invalid.slice(0,12).join(', ') + (invalid.length > 12 ? '…' : '') : '';
        summary.textContent = problems;
        if (!unique.size || unique.size > 5000) {
            summary.textContent = problems || 'Supply 1–5000 Beatport links.'; return;
        }
        if ((invalid.length || [...unique.values()].some(m => isCatalogType(m.type))) &&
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

    function createQueuePanel() {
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
            [data-toggle] { pointer-events:auto;display:block;margin-left:auto;font:600 12px system-ui;padding:9px 13px;background:#141e1b;border-color:#41514a;border-radius:22px;box-shadow:0 4px 14px #0004; }
            [data-toggle].needs-attention { background:#8b2424;border-color:#ff8989;color:#fff; }
            section { pointer-events:auto;display:flex;flex-direction:column;width:min(372px,calc(100vw - 16px));
              max-height:min(max(90px,calc(100dvh - 250px)),var(--queue-height,100dvh));overflow:auto;overscroll-behavior:contain;
              padding:0 14px 10px;margin-top:6px;border:1px solid #41534a;border-radius:15px;background:#151c1a;color:#eff7f2;font:13px/1.4 system-ui;box-shadow:0 6px 20px #0005; }
            header,.actions { display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:10px; }
            header strong { flex:1; } label,small { display:block; } small { color:#b9cbbf;overflow-wrap:anywhere; }
            select,input,textarea { max-width:100%;width:100%;margin:5px 0 9px; }
            input,textarea { background:#0e1712;color:#f0f7f3;border:1px solid #526258;border-radius:4px;padding:7px; }
            article { border-top:1px solid #36493d;padding:11px 0;overflow-wrap:anywhere; } article strong { font-weight:600;display:block;font-size:14px;line-height:1.35; }
            [data-message] { margin:8px 0; } details { margin-top:10px; } summary { cursor:pointer; }
            [data-toggle]::after { content:'  ·  ' attr(data-destination);white-space:pre;color:#8af0be; }
            [data-toggle][data-destination="${localDestination}"]::after { color:#ffdf9a; }
            [data-toggle].needs-attention::after { color:inherit; }
            [data-once] { position:fixed;pointer-events:auto;display:grid;gap:5px;padding:9px;background:#151d1a;
              border:1px solid #41514a;box-shadow:0 8px 22px #0007;border-radius:12px;font:13px system-ui; }
            [data-once] small { padding:0 4px; }
            section button { font-size:12px;padding:6px 9px;border-radius:8px;border:1px solid transparent;background:#29352f; }
            section button:hover:not(:disabled) { background:#364b42; } button:disabled { opacity:.55;cursor:default; }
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
            article:first-child { border-top:none; }
            article button { margin:5px 5px 0 0; }
            article [data-undo] { float:right;display:grid;place-items:center;margin:-3px 0 0 6px;width:26px;height:26px;
              padding:0;background:transparent;color:#9aada4; }
            article [data-undo]:is(:hover,:focus-visible):not(:disabled),article [data-undo-confirm]:not(:disabled) {
              background:#492c2c;color:#ffb4ab; }
            [data-undo-editor] { margin-top:8px;padding:9px;background:#222d28;border-radius:8px; }
            [data-undo-editor] small { color:#e3ebe6;font-size:12px; }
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
            <button data-target="library"></button><button data-target="local"></button>
          </div>
          <button type="button" data-toggle aria-expanded="false">Downloads</button>
          <section data-panel hidden aria-label="Beatport download queue">
            <div data-top>
              <header><strong>${remoteMode ? 'Mac mini downloads' : 'Downloads'}</strong><button data-side aria-label="Move panel to other side">⇄</button><button data-close aria-label="Collapse downloads">−</button></header>
              <div class="route">New downloads<div class="routes" role="group" aria-label="New download destination"><button data-route="library">Venus</button><button data-route="local">${localDestination}</button></div></div>
              <div data-nav hidden role="group" aria-label="Queue views">
                <button data-view="queue" aria-pressed="true">Queue <span data-queue-count></span></button>
                <button data-view="issues" aria-pressed="false">Issues <span data-issue-count></span></button>
                <button data-view="history" aria-pressed="false">History</button>
                <button data-view="settings" aria-pressed="false">More</button>
              </div>
            </div>
            <div data-scroll>
            <small data-pairing-status></small>
            ${remoteMode ? '<button data-login hidden>Sign in</button><button data-reconnect hidden>Reconnect</button>'
                : '<button type="button" data-auto-pair>Pair this browser</button>'}
            <div data-message role="status" aria-live="polite">${remoteMode ? '' : 'Start the helper to see your saved queue.'}</div>
            ${remoteMode ? '' : '<button data-wake>Start / reconnect</button>'}<button data-retry-failed hidden>Retry failed jobs</button>
            <div data-queue-body><div data-jobs></div>
              <details data-waiting hidden><summary data-waiting-title></summary><small data-waiting-note></small><div data-waiting-list></div></details>
              ${remoteMode ? '' : '<button data-transfer hidden>Transfer prepared files</button>'}
            </div>
            <div data-issues-body hidden><div data-issues></div></div>
            <details data-history><summary data-history-title>History</summary>
              <div class="actions"><button type="button" data-clear-completed hidden>Clear completed</button><button type="button" data-clear-failed hidden>Clear failed</button></div>
              <div data-filters hidden>
                <input type="search" data-search maxlength="120" placeholder="Search artist, track or release" aria-label="Search history">
                <select data-filter aria-label="Filter destination"><option value="">All destinations</option><option value="library">Venus</option><option value="local">${localDestination}</option></select>
                <div class="dates"><label>From<input type="date" data-from></label><label>Through<input type="date" data-until></label></div>
                <label><input type="checkbox" data-archive> Include cleared entries</label>
              </div>
              <div data-history-jobs></div>
            </details>
            <div data-pages hidden><button data-previous>Previous</button><span data-page></span><button data-next>Next</button></div>
            <details data-loader-settings><summary>Loader settings</summary>
              <small data-versions></small><small data-installed-loader role="status"></small>
              <button type="button" data-check-core>Check shared core now</button><small data-core-status role="status"></small>
              <button type="button" data-check-loader>Check loader now</button><small data-loader-status role="status"></small>
            </details>
            <div data-settings>
            <details><summary>Add a list of links</summary><label>One Beatport URL per line<textarea data-links rows="4"></textarea></label><button type="button" data-add>Queue list</button><small data-batch-result role="status"></small></details>
            ${remoteMode ? '<small>Account for both destinations: run Configure BeatportDL.command on the Mac mini.</small>' : `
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
              <label>Private pairing code<input data-token type="password" autocomplete="off" spellcheck="false"></label><button type="button" data-save>Save pairing</button></details>`}
            </div>
            </div>
            <div class="foot"><div><small data-online></small>${remoteMode ? '' : '<small data-sleep hidden></small><small data-venus hidden>Home Wi-Fi required</small>'}</div>
              ${remoteMode ? '' : '<button data-connect disabled hidden>Venus · not checked</button>'}<button data-pause hidden>Pause after current job</button></div>
          </section>`;
        bindLoaderSettings();
        if (remoteMode) {
            pairingStatus(remoteQueue ? 'checking' : 'invalid');
            field('login').addEventListener('click', () => {
                if (remoteQueue && lastPairingState === 'login') window.open(remoteQueue.baseURL + '/login', '_blank', 'noopener,noreferrer');
            });
            field('reconnect').addEventListener('click', pollQueue);
        } else {
            pairingStatus(loaderConfig.getHelperToken() ? 'saved' : 'missing');
            field('account-save').addEventListener('click', saveBeatportAccount);
            field('account').addEventListener('toggle', () => { if (!field('account').open) clearAccountFields(); });
            // Only credential inputs submit on Enter. Keep native summary toggling
            // and Save button keyboard activation (which dispatches a click).
            for (const name of ['account-username', 'account-password']) {
                field(name).addEventListener('keydown', event => {
                    if (event.key === 'Enter') { event.preventDefault(); saveBeatportAccount(); }
                });
            }
            field('auto-pair').addEventListener('click', requestBrowserPairing);
            field('repair-pair').addEventListener('click', requestBrowserPairing);
            field('transfer').addEventListener('click', () => panelAction('/connect'));
            field('connect').addEventListener('click', () => panelAction('/connect'));
        }
        field('history').addEventListener('toggle', () => updateQueueAttention());
        try {
            if (typeof GM_addValueChangeListener === 'function') {
                if (remoteMode) GM_addValueChangeListener(DOWNLOAD_REVISION_KEY, (_key, _old, revision, remote) => {
                    if (!remote || view !== 'history' || field('panel').hidden || document.hidden || queuePageHidden ||
                        !queueLastSnapshot || queueLastSnapshot.download_revision === revision ||
                        GM_getValue(DOWNLOAD_REVISION_KEY, '') !== revision) return;
                    browseEpoch++; browseKey = '';
                    refreshQueueAfterAction();
                });
                GM_addValueChangeListener(QUEUE_ERROR_SEEN_KEY, (_key, oldValue, newValue, remote) => {
                    if (!remote) return; // Our local state already includes this write.
                    // Include the overwritten value and read current storage too:
                    // notifications may arrive after another tab has written again.
                    updateQueueAttention(oldValue, newValue); // Repaint without polling the helper.
                });
            }
        } catch {}
        field('retry-failed').addEventListener('click', () => {
            if (retryPending('*')) return;
            const count = queueLastSnapshot?.retryable_count || 0;
            const issues_revision = queueLastSnapshot?.issues_revision;
            if (count && window.confirm(`Retry ${count} failed job(s), including older failures in saved history? Each keeps its original destination and resumes from its saved stage. Finished files will not be downloaded again.`)) panelAction('/retry-failed', {issues_revision});
        });
        for (const kind of ['completed','failed']) field(`clear-${kind}`).addEventListener('click', () => {
            if (window.confirm(`Clear ${kind} entries from history? Downloaded files, saved jobs and the retry log will be kept. Unfinished transfers stay visible.`)) panelAction(`/history/clear-${kind}`);
        });
        function displayRoute() {
            const local = loaderConfig.localOnly;
            const route = local ? 'local' : 'library';
            for (const button of routeButtons) {
                button.setAttribute('aria-pressed', String(button.dataset.route === route));
            }
            field('toggle').dataset.destination = routeName(route);
            for (const [key, entry] of jobStates) {
                if (entry.local && entry.library) refreshKey(key);
            }
            if (queueLastSnapshot) {
                if (!remoteMode) field('venus').hidden = field('connect').hidden = !!queueLastSnapshot.venus || (local && !queueLastSnapshot.waiting_count);
                updateQueueAttention();
            }
        }
        const routeButtons = queuePanel.querySelectorAll('[data-route]');
        for (const button of routeButtons) {
            button.addEventListener('click', () => loaderConfig.setLocalOnly(button.dataset.route === 'local'));
        }
        displayRoute();
        loaderConfig.onModeChange(displayRoute);
        for (const button of queuePanel.querySelectorAll('[data-view]')) {
            button.addEventListener('click', () => setView(button.dataset.view));
        }
        for (const button of queuePanel.querySelectorAll('[data-target]')) {
            button.addEventListener('click', event => {
                field('once').hidden = true;
                const selection = pendingIcon;
                pendingIcon = null;
                if (!selection || !selection.icon.isConnected || selection.key !== mediaKey(selection.icon._tmBeatportMedia)) return;
                const mode = button.dataset.target;
                if (destinationChanged(selection,mode)) {
                    showStatus('Job changed. Reopen the destination menu.', false);
                } else handleMediaAction(event, selection.icon, mode);
                selection.icon.focus({preventScroll:true});
            });
        }
        field('waiting').addEventListener('toggle', () => { if (queueLastSnapshot) drawLists(); });
        field('filters').addEventListener('input', () => {
            closeUndo();
            window.clearTimeout(searchTimer);
            browseEpoch++; browseKey = ''; browsePage = 0;
            searchTimer = window.setTimeout(() => {
                if (modernQueue() && view === 'history' && !field('panel').hidden) browse(queueLastSnapshot);
            },200);
        });
        for (const [key, step] of [['previous',-1],['next',1]]) field(key).addEventListener('click', () => {
            if (!modernQueue()) return;
            closeUndo();
            browsePage = Math.max(0,browsePage+step);
            browse(queueLastSnapshot);
        });
        const sideKey = 'beatport.panelSide.v1';
        function movePanel(left) {
            queueHost.style.right = left ? 'auto' : '8px'; queueHost.style.left = left ? '8px' : 'auto';
        }
        if (typeof GM_getValue === 'function') movePanel(GM_getValue(sideKey, 'right') === 'left');
        window.addEventListener('resize', positionQueue, {passive:true});
        field('toggle').addEventListener('click', () => setQueueOpen(field('panel').hidden));
        field('close').addEventListener('click', () => setQueueOpen(false));
        field('side').addEventListener('click', () => {
            const left = queueHost.style.right !== 'auto';
            movePanel(left);
            if (typeof GM_setValue === 'function') GM_setValue(sideKey, left ? 'left' : 'right');
        });
        if (!remoteMode) field('wake').addEventListener('click', () => {
            if (!loaderConfig.getHelperToken()) { pairingStatus('missing'); queueMessage('Click Pair this browser for automatic setup.', true); return; }
            wakeQueue().then(refreshQueueAfterAction).catch(error => queueMessage(error.message, true));
        });
        if (!remoteMode) field('save').addEventListener('click', () => {
            const token = field('token').value.trim();
            if (!/^[a-f0-9]{64}$/.test(token)) return queueMessage('Enter the 64-character private pairing code.', true);
            loaderConfig.setHelperToken(token); pairingEpoch++; browseEpoch++; browseKey = '';
            field('token').value = ''; field('pair').open = false;
            pairingStatus('saved');
            queueMessage('Paired. Click Start / reconnect.');
        });
        field('pause').addEventListener('click', () => panelAction(queueLastSnapshot?.paused ? '/resume' : '/pause'));
        field('add').addEventListener('click', queueBatch);
        // Typing in our controls must not trigger Beatport's keyboard player shortcuts.
        queuePanel.addEventListener('keydown', event => {
            if (event.key === 'Escape') undoEditor ? closeUndo(true) : setQueueOpen(false);
            event.stopPropagation();
        });
        window.addEventListener('pointerdown', event => {
            if (!event.composedPath().includes(queueHost) && (!field('panel').hidden || !field('once').hidden)) setQueueOpen(false);
        }, { passive:true });
        window.addEventListener('keydown', event => { if (event.key === 'Escape') setQueueOpen(false); });
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) { closeUndo(); suspendQueuePolling(); }
            else resumeQueuePolling();
        });
        window.addEventListener('pagehide', () => {
            closeUndo();
            clearAccountFields();
            queuePageHidden = true;
            suspendQueuePolling();
        }, { passive: true });
        window.addEventListener('pageshow', event => {
            queuePageHidden = false;
            if (event.persisted) resumeQueuePolling();
        }, { passive: true });
        document.documentElement.appendChild(queueHost);
        // Discover an already-awake helper without launching anything. This
        // avoids app prompts just because a new Beatport page was opened.
        if (remoteMode ? remoteQueue : loaderConfig.getHelperToken()) {
            const samePairing = currentPairing(), order = ++requestOrder;
            const isCurrent = () => !queuePollStarted && !queueRefreshPending && samePairing();
            helperRequest('/jobs', undefined, isCurrent, '', order).then(snapshot => {
                if (!isCurrent() || (order < lastPairingOrder && lastPairingState !== 'connected')) return;
                renderQueue(snapshot);
                if (queueHasActiveWork() && !document.hidden && !queuePageHidden) queuePollTimer = window.setTimeout(pollQueue,1500);
            }).catch(() => {});
        }
    }

    function start() {
        if (loaderConfig.helperEnabled !== true
            || [...(remoteMode ? [] : ['getHelperToken', 'setHelperToken']), 'setLocalOnly', 'onModeChange']
                .some(name => typeof loaderConfig[name] !== 'function')
            || typeof GM_xmlhttpRequest !== 'function') {
            throw new Error('Beatport core requires loader 1.6.3 or newer. Update the loader through your private installer, then reload Beatport.');
        }
        addIconStyles();
        pruneSubmissionStorage();
        createQueuePanel();
        window.addEventListener('focus', refreshSubmissionIcons);
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) refreshSubmissionIcons();
        });
        enhanceBeatportLinks();
        reconcilePageAction();
        titleDirty = false;

        new MutationObserver(handleMutations).observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['href'],
            characterData: true,
        });
        installNavigationHooks();
        window.addEventListener('resize', scheduleTitlePosition, { passive: true });
        window.addEventListener('pagehide', cleanupObjectUrls, { passive: true });
        document.fonts?.ready?.then(scheduleTitlePosition).catch?.(() => {});
        document.fonts?.addEventListener?.('loadingdone', scheduleTitlePosition);
    }

    if (document.documentElement) start();
    else document.addEventListener('DOMContentLoaded', start, { once: true });
    // A core that throws during startup must not appear active to the loader.
    globalThis[INSTANCE_KEY] = { showQueue: () => setQueueOpen(true) };
})();
