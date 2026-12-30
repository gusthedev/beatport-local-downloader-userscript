// ==UserScript==
// @name         Beatport Local Download Loader
// @namespace    local.beatportdl.hazel.loader
// @version      1.7.0
// @description  Loads the shared Beatport userscript maintained on GitHub.
// @author       Gustavo
// @match        https://www.beatport.com/*
// @match        https://beatport.com/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_listValues
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_removeValueChangeListener
// @grant        GM_addValueChangeListener
// @grant        GM_setClipboard
// @grant        unsafeWindow
// @connect      api.github.com
// @connect      127.0.0.1
// @updateURL    https://raw.githubusercontent.com/gusthedev/beatport-local-downloader-userscript/main/beatport-local-loader.user.js
// @downloadURL  https://raw.githubusercontent.com/gusthedev/beatport-local-downloader-userscript/main/beatport-local-loader.user.js
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    const LOCAL_ONLY_KEY = 'beatportLoader.localOnly.v1';
    const HELPER_TOKEN_KEY = 'beatportLoader.helperToken.v1';
    const PAIRING_BUILD_KEY = 'beatportLoader.pairingBuild.v1';
    // A locally paired installer may seed this value once. Public copies never contain a token.
    const INITIAL_HELPER_TOKEN = '';
    function applyInstallerPairing() {
        const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        if (!valid(INITIAL_HELPER_TOKEN)) return;

        // Only the private installer issues a fourth version component. On migration
        // an existing valid value may be a manual repair, so first learn the build.
        const version = typeof GM_info === 'undefined' ? '' : GM_info?.script?.version;
        const build = Number(/^[0-9]+\.[0-9]+\.[0-9]+\.([0-9]+)$/.exec(version)?.[1]);
        const previous = GM_getValue(PAIRING_BUILD_KEY, 0);
        const known = Number.isSafeInteger(previous) && previous > 0;
        const numbered = Number.isSafeInteger(build) && build > 0;
        if (known && (!numbered || build < previous)) return;

        const saved = GM_getValue(HELPER_TOKEN_KEY, '');
        const rotation = known && build > previous;
        if (!valid(saved) || (rotation && saved !== INITIAL_HELPER_TOKEN)) {
            GM_setValue(HELPER_TOKEN_KEY, INITIAL_HELPER_TOKEN);
        }
        if (numbered && (!known || rotation)) GM_setValue(PAIRING_BUILD_KEY, build);
    }
    // A private enrollment may provision one device-specific queue. Never
    // derive an origin from the page, a URL parameter, or a server response.
    const profile = GM_getValue('beatportLoader.remoteQueue.v1', null);
    let remoteQueue;
    if (profile !== null) {
        if (typeof profile?.baseURL !== 'string'
            || !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/v1$/.test(profile.baseURL)
            || typeof profile.token !== 'string' || !/^[a-f0-9]{64}$/.test(profile.token)) {
            GM_registerMenuCommand('Repair queue connection', () =>
                window.alert('Remote configuration is invalid. Repeat private enrollment. No jobs were sent.'));
            console.error('[Beatport loader] Invalid remote queue profile; local fallback disabled.');
            return;
        }
        remoteQueue = Object.freeze({baseURL: profile.baseURL, token: profile.token});
    } else {
        applyInstallerPairing();
    }

    const modeListeners = new Set();
    function announceMode() { modeListeners.forEach(callback => callback()); }
    if (typeof GM_addValueChangeListener === 'function') {
        GM_addValueChangeListener(LOCAL_ONLY_KEY, (_key, _old, _value, remote) => { if (remote) announceMode(); });
    }
    globalThis.BEATPORTDL_CONFIG = Object.freeze({
        helperEnabled: true,
        remoteQueue,
        getHelperToken() { return remoteQueue ? '' : GM_getValue(HELPER_TOKEN_KEY, ''); },
        setHelperToken(value) { if (!remoteQueue) GM_setValue(HELPER_TOKEN_KEY, value); },
        checkSharedCore(report) { checkForSharedCoreUpdate({manual:true, report}); },
        setLocalOnly(value) {
            GM_setValue(LOCAL_ONLY_KEY, value === true);
            announceMode();
        },
        onModeChange(callback) { modeListeners.add(callback); },
        get localOnly() {
            return GM_getValue(LOCAL_ONLY_KEY, false) === true;
        },
    });

    // The raw.githubusercontent.com edge can serve an older branch revision for
    // several minutes. GitHub's contents API with the raw media type resolves
    // the current branch ref directly.
    const SHARED_SCRIPT_URL = 'https://api.github.com/repos/gusthedev/beatport-local-downloader-userscript/contents/beatport-local-hazel.user.js?ref=main';
    const UPDATE_INTERVAL = 60 * 60 * 1000;
    const EMPTY_CACHE_RETRY_INTERVAL = 5 * 60 * 1000;
    const REQUEST_TIMEOUT = 15_000;
    const INSTANCE_KEY = Symbol.for('tm.beatportdl.local.instance');
    const STORAGE = Object.freeze({
        source: 'beatportLoader.sharedCore.source.v1',
        etag: 'beatportLoader.sharedCore.etag.v1',
        lastAttempt: 'beatportLoader.sharedCore.lastAttempt.v1',
        rejectedSignature: 'beatportLoader.sharedCore.rejectedSignature.v1',
    });

    // Drop the old second cache without touching pairing or preferences.
    for (const key of ['beatportLoader.sharedCore.fallbackSource.v1', 'beatportLoader.sharedCore.startedSignature.v1']) {
        if (GM_getValue(key, null) != null) GM_deleteValue(key);
    }

    let activeSource = '';
    let updateInFlight = false;

    function metadataValue(source, key) {
        const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return String(source || '').match(new RegExp(`^//\\s*@${escapedKey}\\s+(.+?)\\s*$`, 'm'))?.[1] || '';
    }

    function sharedCoreVersion(source) {
        return metadataValue(source, 'version') || 'unknown version';
    }

    function isValidSharedCore(source) {
        if (typeof source !== 'string' || source.length < 1_000 || source.length > 500_000) return false;
        if (metadataValue(source, 'name') !== 'Beatport Local FLAC Download (Hazel)') return false;
        if (metadataValue(source, 'namespace') !== 'local.beatportdl.hazel') return false;
        if (!/^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(metadataValue(source, 'version'))) return false;
        if (remoteQueue) {
            const [major, minor] = sharedCoreVersion(source).split('.').map(Number);
            if (!(major > 2 || (major === 2 && minor >= 2))) return false;
        }

        try {
            new Function(source);
            return true;
        } catch {
            return false;
        }
    }

    function sourceSignature(source) {
        let hash = 0x811c9dc5;
        for (let index = 0; index < source.length; index += 1) {
            hash ^= source.charCodeAt(index);
            hash = Math.imul(hash, 0x01000193);
        }
        return `${source.length}:${(hash >>> 0).toString(16).padStart(8, '0')}`;
    }

    function discardCachedCore() {
        GM_deleteValue(STORAGE.source);
        GM_deleteValue(STORAGE.etag);
    }

    function readCachedSource() {
        const source = GM_getValue(STORAGE.source, '');
        if (!source || source === activeSource || isValidSharedCore(source)) return source;
        discardCachedCore();
        console.warn('[Beatport loader] Discarded an invalid cached core.');
        return '';
    }

    // Callers validate source when reading the cache or receiving an update.
    function executeSharedCore(source, label) {
        if (globalThis[INSTANCE_KEY]) return true;
        if (activeSource) return false;
        try {
            eval(`${source}\n//# sourceURL=beatport-local-hazel.user.js`);
            if (!globalThis[INSTANCE_KEY]) throw new Error('The shared core returned without initializing.');
        } catch (error) {
            // A failed core may have registered a partial instance before throwing.
            Reflect.deleteProperty(globalThis, INSTANCE_KEY);
            GM_setValue(STORAGE.rejectedSignature, sourceSignature(source));
            console.error(`[Beatport loader] Could not start the ${label}.`, error);
            return false;
        }
        activeSource = source;
        if (GM_getValue(STORAGE.rejectedSignature, '') === sourceSignature(source)) {
            GM_deleteValue(STORAGE.rejectedSignature);
        }
        return true;
    }

    function startCachedCore() {
        const source = readCachedSource();
        if (!source || executeSharedCore(source, 'cached shared core')) return;
        // Don't delete a newer version installed by another tab while this one started.
        if (GM_getValue(STORAGE.source, '') === source) discardCachedCore();
    }

    function responseHeader(response, headerName) {
        const target = headerName.toLowerCase();
        for (const line of String(response.responseHeaders || '').split(/\r?\n/)) {
            const separator = line.indexOf(':');
            if (separator < 0 || line.slice(0, separator).trim().toLowerCase() !== target) continue;
            return line.slice(separator + 1).trim();
        }
        return '';
    }

    function notify(message) {
        window.alert(`[Beatport loader] ${message}`);
    }

    function reportCurrent(source, report) {
        const version = sharedCoreVersion(source);
        if (activeSource === source) report(`The shared core is current (${version}).`);
        else report(`Cached: ${version}. Active: ${activeSource ? sharedCoreVersion(activeSource) : 'none'}. Reload this tab to use the cached core.`);
    }

    function cacheSharedCore(nextSource, response) {
        GM_setValue(STORAGE.source, nextSource);

        const nextEtag = responseHeader(response, 'etag');
        if (nextEtag) GM_setValue(STORAGE.etag, nextEtag);
        else GM_deleteValue(STORAGE.etag);
    }

    function checkForSharedCoreUpdate({ manual = false, report = notify } = {}) {
        if (updateInFlight) {
            if (manual) report('An update check is already running.');
            return;
        }

        // A different tab may have filled an empty cache since this tab loaded.
        if (manual && !activeSource) startCachedCore();
        updateInFlight = true;
        // Order overlapping checks, including two manual checks in the same millisecond.
        const attempt = Math.max(Date.now(), (Number(GM_getValue(STORAGE.lastAttempt, 0)) || 0) + 1);
        GM_setValue(STORAGE.lastAttempt, attempt);

        const previousSource = readCachedSource();
        const etag = previousSource ? GM_getValue(STORAGE.etag, '') : '';
        const headers = {
            Accept: 'application/vnd.github.raw+json',
            'X-GitHub-Api-Version': '2022-11-28',
            ...(etag ? { 'If-None-Match': etag } : {})
        };
        if (manual) {
            headers['Cache-Control'] = 'no-cache';
            headers.Pragma = 'no-cache';
        }

        function fail(message, error) {
            updateInFlight = false;
            const suffix = activeSource ? ' The cached core remains active.' : '';
            console.warn(`[Beatport loader] ${message}${suffix}`, error || '');
            if (manual) report(`${message}${suffix}`);
        }

        const request = {
            method: 'GET',
            url: manual ? `${SHARED_SCRIPT_URL}&tm_refresh=${Date.now()}` : SHARED_SCRIPT_URL,
            headers,
            timeout: REQUEST_TIMEOUT,
            onload(response) {
                updateInFlight = false;

                // Ignore late responses. Concurrent first installs start the first working download.
                if ((previousSource && GM_getValue(STORAGE.lastAttempt, 0) !== attempt) ||
                    GM_getValue(STORAGE.source, '') !== previousSource) {
                    if (!activeSource) startCachedCore();
                    if (manual) report('Another tab updated the cache or started a newer check. Check shared-core status.');
                    return;
                }

                if (response.status === 304 && previousSource) {
                    if (manual) reportCurrent(previousSource, report);
                    return;
                }
                if (response.status !== 200) {
                    fail(`GitHub returned HTTP ${response.status}.`);
                    return;
                }

                const nextSource = response.responseText;
                if (!isValidSharedCore(nextSource)) {
                    fail('GitHub returned an invalid shared core; it was not saved.');
                    return;
                }

                const version = sharedCoreVersion(nextSource);
                if (sourceSignature(nextSource) === GM_getValue(STORAGE.rejectedSignature, '')) {
                    fail(`Shared core ${version} failed to start previously and was not saved again.`);
                    return;
                }

                const changed = nextSource !== previousSource;
                const startNow = !activeSource && !previousSource;
                if (startNow && !executeSharedCore(nextSource, 'downloaded shared core')) {
                    fail(`Shared core ${version} could not start and was not saved.`);
                    return;
                }

                cacheSharedCore(nextSource, response);

                if (manual) {
                    if (startNow) report(`Shared core ${version} was saved and started.`);
                    else if (changed) report(`Shared core ${version} was saved. Reload the page to use it.`);
                    else reportCurrent(nextSource, report);
                } else if (changed && previousSource) {
                    console.info(`[Beatport loader] Shared core ${version} cached for the next page load.`);
                }
            },
            onerror(error) {
                fail('The shared core update check failed.', error);
            },
            ontimeout() {
                fail('The shared core update check timed out.');
            },
            onabort() { fail('The shared core update check was cancelled.'); },
        };
        try { GM_xmlhttpRequest(request); }
        catch (error) { fail('The shared core update check failed.', error); }
    }

    GM_registerMenuCommand('Check for shared-core updates now', () => {
        checkForSharedCoreUpdate({ manual: true });
    });

    GM_registerMenuCommand('Show shared-core status', () => {
        const cached = readCachedSource();
        const lastAttempt = Number(GM_getValue(STORAGE.lastAttempt, 0)) || 0;
        const details = [
            `Active: ${activeSource ? sharedCoreVersion(activeSource) : 'none'}`,
            `Cached: ${cached ? sharedCoreVersion(cached) : 'none'}`,
            remoteQueue ? `New jobs: ${globalThis.BEATPORTDL_CONFIG.localOnly ? 'iCloud Drive' : 'Venus'}`
                : `Local-only downloads: ${globalThis.BEATPORTDL_CONFIG.localOnly ? 'yes' : 'no'}`,
            `Last update check: ${lastAttempt ? new Date(lastAttempt).toLocaleString() : 'never'}`,
        ];
        notify(details.join('\n'));
    });

    GM_registerMenuCommand(remoteQueue ? 'Switch Venus / iCloud Drive' : 'Toggle local-only downloads', () => {
        const next = !globalThis.BEATPORTDL_CONFIG.localOnly;
        globalThis.BEATPORTDL_CONFIG.setLocalOnly(next);
        if (remoteQueue) return notify(`New jobs will go to ${next ? 'iCloud Drive' : 'Venus'}.`);
        notify(next
            ? 'Local-only downloads are enabled. New jobs will be converted and left in the local-only Downloads folder.'
            : 'Local-only downloads are disabled. New jobs will use the normal library workflow.');
    });
    GM_registerMenuCommand('Show Beatport download queue', () => {
        globalThis[INSTANCE_KEY]?.showQueue?.();
    });

    // First-load requests are throttled across tabs. An idle second tab
    // should adopt the successful result without replacing a running instance.
    if (typeof GM_addValueChangeListener === 'function') {
        GM_addValueChangeListener(STORAGE.source, (_key, _old, value, remote) => {
            if (remote && value && !activeSource) startCachedCore();
        });
    }
    startCachedCore();

    const lastAttempt = Number(GM_getValue(STORAGE.lastAttempt, 0)) || 0;
    const retryInterval = activeSource ? UPDATE_INTERVAL : EMPTY_CACHE_RETRY_INTERVAL;
    if (Date.now() - lastAttempt >= retryInterval) {
        checkForSharedCoreUpdate();
    }
})();
