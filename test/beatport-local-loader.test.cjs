const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const loaderSource = fs.readFileSync(
    path.join(__dirname, '..', 'beatport-local-loader.user.js'),
    'utf8',
);
const { page, source: realCoreSource } = require('../test-support/page.cjs');
const SHARED_SCRIPT_URL = 'https://api.github.com/repos/gusthedev/beatport-local-downloader-userscript/contents/beatport-local-hazel.user.js?ref=main';

const STORAGE = {
    source: 'beatportLoader.sharedCore.source.v1',
    etag: 'beatportLoader.sharedCore.etag.v1',
    lastAttempt: 'beatportLoader.sharedCore.lastAttempt.v1',
    rejected: 'beatportLoader.sharedCore.rejectedSignature.v1',
    localOnly: 'beatportLoader.localOnly.v1',
    token: 'beatportLoader.helperToken.v1',
    pairingBuild: 'beatportLoader.pairingBuild.v1',
};

function core(version, body = '') {
    return `// ==UserScript==
// @name         Beatport Local FLAC Download (Hazel)
// @namespace    local.beatportdl.hazel
// @version      ${version}
// @description  Loader test fixture
// ${'validated fixture '.repeat(70)}
// ==/UserScript==
globalThis.__beatportCoreRuns = [...(globalThis.__beatportCoreRuns || []), '${version}'];
${body}
globalThis[Symbol.for('tm.beatportdl.local.instance')] = { version: '${version}' };`;
}

function installerSource(seed) {
    return loaderSource.replace("const INITIAL_HELPER_TOKEN = '';", () =>
        `const INITIAL_HELPER_TOKEN = ${JSON.stringify(seed)};`);
}

function runLoader({ storageValues = {}, storage = new Map(Object.entries(storageValues)),
    response = null, requestFailure = '', seed = '', version, browser } = {}) {
    const requests = [];
    const menus = new Map();
    const alerts = [];
    const listeners = new Map();
    let syntaxChecks = 0;
    const context = browser || {
        Function: function (source) { syntaxChecks++; return new Function(source); },
        console: { error() {}, info() {}, warn() {} },
        window: { alert: message => alerts.push(String(message)) },
    };
    Object.assign(context, {
        GM_getValue: (key, fallback) => storage.has(key) ? storage.get(key) : fallback,
        GM_setValue: (key, value) => storage.set(key, value),
        GM_deleteValue: (key) => storage.delete(key),
        GM_addValueChangeListener: (key, fn) => listeners.set(key, fn),
        GM_registerMenuCommand: (label, callback) => menus.set(label, callback),
        GM_xmlhttpRequest(request) {
            requests.push(request);
            if (requestFailure === 'network') request.onerror(new Error('offline'));
            else if (requestFailure === 'timeout') request.ontimeout();
            else if (response && requests.length === 1) request.onload(response);
        },
    });
    if (version) context.GM_info = {script:{version}};
    const script = seed ? installerSource(seed) : loaderSource;
    if (browser) {
        delete browser.BEATPORTDL_CONFIG;
        browser.eval(script);
    } else vm.runInNewContext(script, context, { filename: 'beatport-local-loader.user.js' });
    return { alerts, context, menus, requests, storage, listeners, syntaxChecks: () => syntaxChecks };
}

test('loader metadata permits the GitHub Contents API', () => {
    const published = fs.readFileSync(path.join(__dirname, '..', 'loader-version.txt'), 'utf8');
    assert.match(published, /^(?:0|[1-9]\d{0,14})(?:\.(?:0|[1-9]\d{0,14})){2}\n$/);
    assert.equal(published.trimEnd(), loaderSource.match(/^\/\/ @version\s+(\S+)/m)[1]);
    assert.match(loaderSource, /^\/\/\s*@connect\s+api\.github\.com\s*$/m);
    assert.doesNotMatch(loaderSource, /^\/\/\s*@connect\s+raw\.githubusercontent\.com\s*$/m);
});

test('remote enrollment isolates the local helper and ignores a legacy core', () => {
    const profile = {baseURL:'https://queue.example.test/v1',token:'b'.repeat(64)};
    const storage = new Map([
        ['beatportLoader.remoteQueue.v1',profile], [STORAGE.token,'a'.repeat(64)],
        [STORAGE.source,core('2.1.14')], [STORAGE.localOnly,true]
    ]);
    const first = runLoader({storage,response:{status:200,responseText:core('2.2.0')}});
    const cfg = first.context.BEATPORTDL_CONFIG;
    assert.equal(cfg.remoteQueue.baseURL,profile.baseURL);
    assert.ok(Object.isFrozen(cfg.remoteQueue));
    assert.equal(cfg.getHelperToken(),'');
    cfg.setHelperToken('other');
    assert.equal(storage.get(STORAGE.token),'a'.repeat(64));
    assert.deepEqual([...first.context.__beatportCoreRuns],['2.2.0']);
    assert.equal(first.requests.length,1);
    assert.equal(first.requests[0].url,SHARED_SCRIPT_URL);
    assert.ok(!JSON.stringify(first.requests).includes(profile.token));
    first.menus.get('Switch Venus / iCloud Drive')();
    const next = runLoader({storage});
    assert.equal(next.context.BEATPORTDL_CONFIG.localOnly,false);
    assert.equal(next.context.BEATPORTDL_CONFIG.remoteQueue.token,profile.token);
    next.menus.get('Show shared-core status')();
    assert.match(next.alerts[0],/New jobs: Venus/);
    assert.ok(!next.alerts[0].includes(profile.token));
});

test('broken remote profiles never silently revert to loopback or transmit credentials', () => {
    for (const baseURL of ['http://queue.example.test/v1','https://x@queue.example.test/v1',
        'https://queue.example.test/v1?other','https://127.0.0.1/v1','https://queue.example.test/../v1','']) {
        const {requests,context,menus} = runLoader({storageValues:{
            'beatportLoader.remoteQueue.v1':{baseURL,token:'c'.repeat(64)},[STORAGE.source]:core('2.2.0')
        }});
        assert.equal(context.BEATPORTDL_CONFIG,undefined);
        assert.deepEqual(requests,[]);
        assert.ok(menus.has('Repair queue connection'));
    }
});

test('private installer seeds or repairs pairing while public updates preserve it', () => {
    const key='beatportLoader.helperToken.v1', token='a'.repeat(64);
    assert.equal(runLoader({seed:token}).storage.get(key),token);
    assert.equal(runLoader({seed:token,storageValues:{[key]:'old-key'}}).storage.get(key),token);
    const existing=runLoader({seed:token,storageValues:{[key]:'old-key',[STORAGE.localOnly]:true,'beatportLoader.confirmLargeJobs.v1':false}});
    assert.equal(existing.storage.get(STORAGE.localOnly),true);
    assert.equal(existing.storage.get('beatportLoader.confirmLargeJobs.v1'),false);
    assert.equal(runLoader({storageValues:{[key]:token}}).storage.get(key),token);
    assert.equal(runLoader().storage.has(key),false);
});

test('a private build seeds once; a repair survives reloads, older installs and public updates', () => {
    const seed = 'a'.repeat(64), repair = 'b'.repeat(64);
    const storage = new Map([
        [STORAGE.localOnly, true], ['beatportLoader.confirmLargeJobs.v1', false],
        ['beatportLoader.wakeTransport.v1', 'launchd'], [STORAGE.lastAttempt, Date.now()],
    ]);
    const options = {storage, seed, version:'1.6.5.101'};
    const first = runLoader(options);
    const config = first.context.BEATPORTDL_CONFIG;
    assert.equal(config.getHelperToken(), seed);
    config.setHelperToken(repair);
    const saved = new Map(storage);
    for (const next of [options, {...options, version:'1.6.5.100'}, {storage}, options]) {
        const page = runLoader(next);
        assert.equal(page.context.BEATPORTDL_CONFIG.getHelperToken(), repair);
        assert.deepEqual(storage, saved);
        assert.equal(page.requests.length, 0);
    }
    assert.equal(storage.get(STORAGE.pairingBuild), 101);
    assert(!JSON.stringify([...storage]).includes(seed), 'no copy of the stale seed');
    assert.equal(config.localOnly, true);
    assert.equal(storage.get('beatportLoader.confirmLargeJobs.v1'), false, 'the retired preference is left intact');
    assert.equal(storage.get('beatportLoader.wakeTransport.v1'), 'launchd');
});

test('a newer private pairing build can deliberately rotate once, even after a public update', () => {
    const seed = 'a'.repeat(64), next = 'c'.repeat(64), repair = 'b'.repeat(64);
    const storage = new Map([[STORAGE.lastAttempt, Date.now()]]);
    const first = runLoader({storage, seed, version:'1.6.5.99'});
    first.context.BEATPORTDL_CONFIG.setHelperToken(repair);
    runLoader({storage, version:'1.6.6'});
    const rotated = {storage, seed:next, version:'1.6.6.100'};
    const current = runLoader(rotated);
    assert.equal(first.context.BEATPORTDL_CONFIG.getHelperToken(), next);
    current.context.BEATPORTDL_CONFIG.setHelperToken(repair);
    runLoader(rotated);
    assert.equal(storage.get(STORAGE.token), repair);
    runLoader({...rotated, version:'1.6.6.101'});
    assert.equal(storage.get(STORAGE.token), next, 'explicit re-pair with the same helper');
    runLoader({storage, seed, version:'1.6.5.99'});
    assert.equal(storage.get(STORAGE.token), next);
});

test('migration preserves an untracked valid repair and records a baseline for later rotation', () => {
    const seed = 'a'.repeat(64), repair = 'b'.repeat(64);
    const storage = new Map([[STORAGE.token,repair],[STORAGE.lastAttempt,Date.now()]]);
    for (const version of [undefined,'1.6.5','1.6.5.invalid','1.6.5.9007199254740992','1.6.5.101']) {
        runLoader({storage,seed,version});
        assert.equal(storage.get(STORAGE.token), repair);
    }
    assert.equal(storage.get(STORAGE.pairingBuild), 101);
    runLoader({storage,seed,version:'1.6.5.102'});
    assert.equal(storage.get(STORAGE.token), seed);
});

test('public or malformed seeds preserve pairing, its build marker and the cache', () => {
    const storage = new Map([
        [STORAGE.token,'b'.repeat(64)], [STORAGE.pairingBuild,101],
        [STORAGE.source,core('2.1.1')],
        [STORAGE.etag,'"fixture"'], [STORAGE.rejected,'unrelated'], [STORAGE.lastAttempt,Date.now()],
    ]);
    runLoader({storage});
    const saved = new Map(storage);
    for (const seed of ['', 'invalid', 'g'.repeat(64), 'a'.repeat(63)]) {
        runLoader({storage,seed,version:'1.6.5.102'});
        assert.deepEqual(storage, saved);
    }
    assert.match(loaderSource, /const INITIAL_HELPER_TOKEN = '';/);
});

test('the real panel saves a repair across private and public reloads without activating the helper', async t => {
    const seed = 'a'.repeat(64), repair = 'b'.repeat(64);
    const storage = new Map([
        [STORAGE.source, realCoreSource], [STORAGE.lastAttempt, Date.now()],
        ['beatportLoader.wakeTransport.v1', 'launchd'],
    ]);
    async function open(seed, version, expected) {
        const w = page(t);
        let panel;
        const attach = w.Element.prototype.attachShadow;
        w.Element.prototype.attachShadow = function (options) { return panel = attach.call(this, options); };
        const {requests} = runLoader({ browser:w, storage, seed, version,
            response:{status:403, responseText:'{"code":"pairing_required"}'} });
        await Promise.resolve();
        assert.equal(requests.length, 1);
        assert.equal(requests[0].method, 'GET');
        assert.equal(requests[0].url, 'http://127.0.0.1:17854/jobs');
        assert.equal(requests[0].headers.Authorization, 'Bearer ' + expected);
        return {panel, requests};
    }
    const {panel, requests} = await open(seed, '1.6.5.101', seed);
    const field = panel.querySelector('[data-token]');
    field.value = '  ' + repair + '  ';
    panel.querySelector('[data-save]').click();
    assert.equal(field.value, '');
    assert.equal(storage.get(STORAGE.token), repair);
    assert.equal(requests.length, 1, 'saving must not wake or contact the helper');
    await open(seed, '1.6.5.101', repair);
    await open('', '1.6.6', repair);
});

test('cold install fetches the public core, caches it and starts one working panel', t => {
    const browser = page(t, '<main><a href="/track/test/123">Track</a></main>');
    const harness = runLoader({
        browser,
        response: {
            status: 200,
            responseText: realCoreSource,
            responseHeaders: 'etag: "core-160"\r\n',
        },
    });

    assert.equal(browser.document.querySelectorAll('#tm-beatportdl-queue').length, 1);
    assert.equal(browser.document.querySelector('main button').dataset.tmBeatportMediaKey, 'track:123');
    assert.equal(harness.storage.get(STORAGE.source), realCoreSource);
    assert.equal(harness.storage.get(STORAGE.etag), '"core-160"');
    assert.equal(harness.requests.length, 1);
    assert.equal(harness.requests[0].url, SHARED_SCRIPT_URL);
    assert.equal(harness.requests[0].method, 'GET');
    assert.equal(harness.requests[0].headers.Accept, 'application/vnd.github.raw+json');
    assert.equal(harness.requests[0].headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.equal(harness.requests[0].headers['If-None-Match'], undefined);
    assert.equal(harness.requests[0].headers['Cache-Control'], undefined);
});

test('one offline cache starts once and retires the old copy without changing settings', () => {
    const source = core('2.1.1');
    const settings = {
        [STORAGE.source]: source, [STORAGE.etag]: '"current"', [STORAGE.lastAttempt]: Date.now(),
        [STORAGE.localOnly]: true, [STORAGE.token]: 'b'.repeat(64), [STORAGE.pairingBuild]: 101,
        'beatportLoader.wakeTransport.v1': 'launchd', 'beatportLoader.confirmLargeJobs.v1': false,
    };
    const h = runLoader({storageValues: {
        ...settings, 'beatportLoader.sharedCore.fallbackSource.v1': core('2.1.0'),
        'beatportLoader.sharedCore.startedSignature.v1': 'obsolete',
    }});
    assert.deepEqual([...h.context.__beatportCoreRuns], ['2.1.1']);
    assert.equal(h.syntaxChecks(), 1);
    assert.equal(h.requests.length, 0);
    assert.deepEqual(Object.fromEntries(h.storage), settings);
    h.menus.get('Show shared-core status')();
    assert.match(h.alerts.at(-1), /Active: 2\.1\.1\nCached: 2\.1\.1/);
    assert.doesNotMatch(h.alerts.at(-1), /Rollback|artist\/label/i);
    assert(!h.menus.has('Toggle artist/label confirmation'));
});

test('a warm update is cached for the next page without double execution', () => {
    const current = core('1.5.3');
    const next = core('1.6.0');
    const harness = runLoader({
        storageValues: {
            [STORAGE.source]: current,
            [STORAGE.etag]: '"core-153"',
            [STORAGE.lastAttempt]: 0,
        },
        response: {
            status: 200,
            responseText: next,
            responseHeaders: 'ETag: "core-160"\r\n',
        },
    });

    assert.deepEqual(Array.from(harness.context.__beatportCoreRuns), ['1.5.3']);
    assert.equal(harness.storage.get(STORAGE.source), next);
    assert.deepEqual([...harness.storage.values()].filter(v => v === current || v === next), [next]);
    assert.equal(harness.requests[0].headers['If-None-Match'], '"core-153"');
    assert.equal(harness.requests[0].url, SHARED_SCRIPT_URL);
    assert.equal(harness.requests[0].headers.Accept, 'application/vnd.github.raw+json');
});

test('network failure leaves the valid cached core active', () => {
    const current = core('1.5.3');
    const harness = runLoader({
        storageValues: {
            [STORAGE.source]: current,
            [STORAGE.lastAttempt]: 0,
        },
        requestFailure: 'network',
    });

    assert.deepEqual(Array.from(harness.context.__beatportCoreRuns), ['1.5.3']);
    assert.equal(harness.storage.get(STORAGE.source), current);
});

test('loader update metadata points to the loader, never the shared core', () => {
    const metadata = loaderSource.match(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/)?.[0] || '';
    assert.match(metadata, /@updateURL\s+https:\/\/raw\.githubusercontent\.com\/gusthedev\/beatport-local-downloader-userscript\/main\/beatport-local-loader\.user\.js/);
    assert.match(metadata, /@downloadURL\s+https:\/\/raw\.githubusercontent\.com\/gusthedev\/beatport-local-downloader-userscript\/main\/beatport-local-loader\.user\.js/);
    assert.doesNotMatch(metadata, /@(updateURL|downloadURL).*beatport-local-hazel\.user\.js/);
});

test('panel core check uses the loader cache, no popup, restart or helper request', t => {
    const w = page(t);
    let panel;
    const attach = w.Element.prototype.attachShadow;
    w.Element.prototype.attachShadow = function (options) { return panel = attach.call(this, options); };
    w.alert = () => assert.fail('No popup expected');
    const h = runLoader({browser:w, storageValues:{[STORAGE.source]:realCoreSource,[STORAGE.lastAttempt]:Date.now()}});
    const button = panel.querySelector('[data-check-core]'), status = panel.querySelector('[data-core-status]');
    const instance = w[Symbol.for('tm.beatportdl.local.instance')];
    assert.equal(button.hidden,false);
    assert.equal(h.requests.length,0);
    button.click(); button.click();
    assert.equal(h.requests.length,1);
    assert(h.requests[0].url.startsWith(SHARED_SCRIPT_URL + '&tm_refresh='));
    h.requests[0].onload({status:304});
    assert.match(status.textContent,/current/);
    button.click(); h.requests[1].onerror();
    assert.match(status.textContent,/cached core remains active/);
    button.click(); h.requests[2].onload({status:200,responseText:'invalid'});
    assert.equal(h.storage.get(STORAGE.source),realCoreSource);
    button.click(); h.requests[3].onload({status:200,responseText:core('2.9.9')});
    assert.match(status.textContent,/2\.9\.9.*Reload/);
    assert.equal(h.storage.get(STORAGE.source),core('2.9.9'));
    assert.equal(w[Symbol.for('tm.beatportdl.local.instance')],instance);
    assert.equal(button.disabled,false);
});

test('manual update bypasses local caches', () => {
    const current = core('1.6.0');
    const harness = runLoader({
        storageValues: {
            [STORAGE.source]: current,
            [STORAGE.etag]: '"core-160"',
            [STORAGE.lastAttempt]: Date.now(),
        },
    });
    assert.equal(harness.requests.length, 0);
    const beforeRefresh = Date.now();
    harness.menus.get('Check for shared-core updates now')();
    const afterRefresh = Date.now();
    assert.equal(harness.requests.length, 1);
    const request = harness.requests.at(-1);
    assert.ok(request.url.startsWith(`${SHARED_SCRIPT_URL}&tm_refresh=`));
    const url = new URL(request.url);
    assert.deepEqual([...url.searchParams.keys()], ['ref', 'tm_refresh']);
    assert.equal(url.searchParams.get('ref'), 'main');
    assert.match(url.searchParams.get('tm_refresh'), /^\d+$/);
    const refreshedAt = Number(url.searchParams.get('tm_refresh'));
    assert.ok(refreshedAt >= beforeRefresh && refreshedAt <= afterRefresh);
    assert.equal(request.headers.Accept, 'application/vnd.github.raw+json');
    assert.equal(request.headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.equal(request.headers['If-None-Match'], '"core-160"');
    assert.equal(request.headers['Cache-Control'], 'no-cache');
    assert.equal(request.headers.Pragma, 'no-cache');
    request.onload({ status: 304, responseHeaders: '' });
    assert.equal(harness.storage.get(STORAGE.source), current);
    assert.equal(harness.storage.get(STORAGE.etag), '"core-160"');
    assert.deepEqual(Array.from(harness.context.__beatportCoreRuns), ['1.6.0']);
    assert.match(harness.alerts.at(-1), /The shared core is current/);
});

test('local-only routing can be toggled immediately and persists', () => {
    const harness = runLoader({
        storageValues: {
            [STORAGE.source]: core('1.8.0'),
            [STORAGE.lastAttempt]: Date.now(),
        },
    });
    assert.equal(harness.context.BEATPORTDL_CONFIG.localOnly, false);
    harness.menus.get('Toggle local-only downloads')();
    assert.equal(harness.context.BEATPORTDL_CONFIG.localOnly, true);
    assert.equal(harness.storage.get(STORAGE.localOnly), true);
    harness.menus.get('Toggle local-only downloads')();
    assert.equal(harness.context.BEATPORTDL_CONFIG.localOnly, false);
});

test('non-initializing core is rejected instead of being marked active', () => {
    const silent = core('1.7.0').replace(
        "globalThis[Symbol.for('tm.beatportdl.local.instance')] = { version: '1.7.0' };",
        ''
    );
    const harness = runLoader({
        storageValues: {
            [STORAGE.source]: silent,
            [STORAGE.lastAttempt]: Date.now(),
        },
    });
    assert.equal(harness.storage.has(STORAGE.source), false);
    assert.equal(harness.context.__beatportCoreRuns[0], '1.7.0');
});

function beginUpdate(page) {
    const count = page.requests.length;
    page.menus.get('Check for shared-core updates now')();
    assert.equal(page.requests.length, count + 1);
    return page.requests.at(-1);
}

function manualUpdate(page, source) {
    beginUpdate(page).onload({ status: 200, responseText: source, responseHeaders: 'ETag: "next"\r\n' });
}

// Separate page globals, shared Tampermonkey storage and independently delivered responses.
function openTabs() {
    const storage = new Map([[STORAGE.source, core('1.0.0')], [STORAGE.lastAttempt, Date.now()]]);
    return {storage, a:runLoader({storage}), b:runLoader({storage})};
}

test('a late response cannot replace the newer source or ETag from another tab', () => {
    const {a,b,storage} = openTabs();
    const earlier = beginUpdate(a);
    const latest = core('1.2.0');
    manualUpdate(b, latest);
    earlier.onload({status:200, responseText:core('1.1.0'), responseHeaders:'ETag: "stale"'});
    assert.equal(storage.get(STORAGE.source), latest);
    assert.equal(storage.get(STORAGE.etag), '"next"');
});

test('overlapping checks prefer the newer request even if its response arrives last', () => {
    const {a,b,storage} = openTabs();
    const first = beginUpdate(a);
    const second = beginUpdate(b);
    const pending = core('1.2.0');
    first.onload({status:200, responseText:core('1.1.0')});
    second.onload({status:200, responseText:pending});
    assert.equal(storage.get(STORAGE.source), pending);
});

test('a throttled cold tab adopts the other tab’s update without a second request or hot swap', () => {
    const storage = new Map(), first = runLoader({storage}), second = runLoader({storage});
    assert.equal(second.requests.length, 0);
    const source = core('2.1.3');
    first.requests[0].onload({status:200,responseText:source});
    const receive = second.listeners.get(STORAGE.source);
    receive(STORAGE.source, undefined, source, true);
    storage.set(STORAGE.source,core('2.1.4'));
    receive(STORAGE.source, source, storage.get(STORAGE.source), true);
    assert.deepEqual([...second.context.__beatportCoreRuns], ['2.1.3']);
    assert.equal(second.requests.length,0);
});

for (const status of [200,304]) test('manual check distinguishes saved and active versions on HTTP '+status, () => {
    const storage = new Map(), first = runLoader({storage}), second = runLoader({storage});
    const source = core('2.1.3');
    first.requests[0].onload({status:200,responseText:source});
    beginUpdate(second).onload({status,responseText:source});
    assert.deepEqual([...second.context.__beatportCoreRuns],['2.1.3']);
    const newer = core('2.1.4');
    storage.set(STORAGE.source,newer);
    beginUpdate(second).onload({status,responseText:newer});
    assert.match(second.alerts.at(-1),/Cached: 2\.1\.4.*Active: 2\.1\.3.*Reload/);
    assert.deepEqual([...second.context.__beatportCoreRuns],['2.1.3']);
});

test('concurrent cold checks start each tab once with the first cached working core', () => {
    const storage = new Map();
    const first = runLoader({storage});
    const second = runLoader({storage});
    const secondRequest = beginUpdate(second);
    const source = core('1.0.0');
    first.requests[0].onload({status:200, responseText:source});
    secondRequest.onload({status:200, responseText:core('1.1.0')});
    for (const tab of [first, second]) assert.deepEqual([...tab.context.__beatportCoreRuns], ['1.0.0']);
    assert.equal(storage.get(STORAGE.source), source);
});

test('a failed startup clears partial state, rejects stale responses and accepts a fixed core', () => {
    const {a,b,storage} = openTabs();
    const broken = core('1.1.0') + "\nthrow new Error('failed after registration');";
    manualUpdate(a, broken);
    const pending = beginUpdate(b);
    const reload = runLoader({storage});
    assert.deepEqual([...reload.context.__beatportCoreRuns], ['1.1.0']);
    assert.equal(reload.context[Symbol.for('tm.beatportdl.local.instance')], undefined);
    pending.onload({status:200, responseText:broken, responseHeaders:'ETag: "stale"'});
    manualUpdate(a, broken);
    assert(!storage.has(STORAGE.source));
    assert(!storage.has(STORAGE.etag));
    assert(storage.has(STORAGE.rejected));
    const fixed = core('1.1.1');
    manualUpdate(reload, fixed);
    assert.equal(storage.get(STORAGE.source), fixed);
    assert.deepEqual([...reload.context.__beatportCoreRuns], ['1.1.0','1.1.1']);
});
