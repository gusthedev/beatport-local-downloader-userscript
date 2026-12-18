const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const loaderSource = fs.readFileSync(
    path.join(__dirname, '..', 'beatport-local-loader.user.js'),
    'utf8',
);
const realCoreSource = fs.readFileSync(
    path.join(__dirname, '..', 'beatport-local-hazel.user.js'),
    'utf8',
);
const SHARED_SCRIPT_URL = 'https://api.github.com/repos/gusthedev/beatport-local-downloader-userscript/contents/beatport-local-hazel.user.js?ref=main';

const STORAGE = {
    source: 'beatportLoader.sharedCore.source.v1',
    fallback: 'beatportLoader.sharedCore.fallbackSource.v1',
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
    response = null, requestFailure = '', seed = '', version } = {}) {
    const requests = [];
    const menus = new Map();
    const alerts = [];
    let syntaxChecks = 0;
    const context = {
        Function: function (source) { syntaxChecks++; return new Function(source); },
        Date,
        Element: class {},
        HTMLAnchorElement: class {},
        URL,
        __TM_BEATPORTDL_TEST_MODE__: { skipStart: true },
        cancelAnimationFrame() {},
        clearTimeout() {},
        console: { error() {}, info() {}, warn() {} },
        document: {},
        location: { href: 'https://www.beatport.com/' },
        requestAnimationFrame() { return 1; },
        setTimeout() { return 1; },
        window: { alert: (message) => alerts.push(String(message)) },
        GM_getValue: (key, fallback) => storage.has(key) ? storage.get(key) : fallback,
        GM_setValue: (key, value) => storage.set(key, value),
        GM_deleteValue: (key) => storage.delete(key),
        GM_registerMenuCommand: (label, callback) => menus.set(label, callback),
        GM_setClipboard() {},
        GM_xmlhttpRequest(request) {
            requests.push(request);
            if (requestFailure === 'network') request.onerror(new Error('offline'));
            else if (requestFailure === 'timeout') request.ontimeout();
            else if (response && requests.length === 1) request.onload(response);
        },
    };
    context.globalThis = context;
    if (version) context.GM_info = {script:{version}};
    vm.runInNewContext(seed ? installerSource(seed) : loaderSource,
        context, { filename: 'beatport-local-loader.user.js' });
    return { alerts, context, menus, requests, storage, syntaxChecks: () => syntaxChecks };
}

test('loader metadata permits the GitHub Contents API', () => {
    assert.match(loaderSource, /^\/\/\s*@connect\s+api\.github\.com\s*$/m);
    assert.doesNotMatch(loaderSource, /^\/\/\s*@connect\s+raw\.githubusercontent\.com\s*$/m);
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
    assert.equal(config.confirmLargeJobs, false);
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

test('public or malformed seeds never change pairing, its build marker or rollback data', () => {
    const storage = new Map([
        [STORAGE.token,'b'.repeat(64)], [STORAGE.pairingBuild,101],
        [STORAGE.source,core('2.1.1')], [STORAGE.fallback,core('2.1.0')],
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
    const { JSDOM } = require('jsdom');
    const seed = 'a'.repeat(64), repair = 'b'.repeat(64);
    const storage = new Map([
        [STORAGE.source, realCoreSource], [STORAGE.lastAttempt, Date.now()],
        ['beatportLoader.wakeTransport.v1', 'launchd'],
    ]);
    async function open(source, version, expected) {
        const {window:w} = new JSDOM('<main></main>', {
            url:'https://www.beatport.com/', runScripts:'outside-only', pretendToBeVisual:true,
        });
        t.after(() => w.close());
        let panel;
        const attach = w.Element.prototype.attachShadow;
        w.Element.prototype.attachShadow = function (options) { return panel = attach.call(this, options); };
        w.GM_info = {script:{version}};
        w.GM_getValue = (key, fallback) => storage.has(key) ? storage.get(key) : fallback;
        w.GM_setValue = (key, value) => storage.set(key, value);
        w.GM_deleteValue = key => storage.delete(key);
        w.GM_listValues = () => [...storage.keys()];
        w.GM_registerMenuCommand = () => {};
        const requests = [];
        w.GM_xmlhttpRequest = request => {
            requests.push(request);
            request.onload({status:403, responseText:'{"code":"pairing_required"}'});
        };
        w.eval(source);
        await Promise.resolve();
        assert.equal(requests.length, 1);
        assert.equal(requests[0].method, 'GET');
        assert.equal(requests[0].url, 'http://127.0.0.1:17854/jobs');
        assert.equal(requests[0].headers.Authorization, 'Bearer ' + expected);
        return {panel, requests};
    }
    const privateLoader = installerSource(seed);
    const {panel, requests} = await open(privateLoader, '1.6.5.101', seed);
    const field = panel.querySelector('[data-token]');
    field.value = '  ' + repair + '  ';
    panel.querySelector('[data-save]').click();
    assert.equal(field.value, '');
    assert.equal(storage.get(STORAGE.token), repair);
    assert.equal(requests.length, 1, 'saving must not wake or contact the helper');
    await open(privateLoader, '1.6.5.101', repair);
    await open(loaderSource, '1.6.6', repair);
});

test('cold first install fetches current-branch raw source, caches, and starts the core once', () => {
    const source = core('1.6.0');
    const harness = runLoader({
        response: {
            status: 200,
            responseText: source,
            responseHeaders: 'etag: "core-160"\r\n',
        },
    });

    assert.deepEqual(Array.from(harness.context.__beatportCoreRuns), ['1.6.0']);
    assert.equal(harness.storage.get(STORAGE.source), source);
    assert.equal(harness.storage.get(STORAGE.etag), '"core-160"');
    assert.equal(harness.requests.length, 1);
    assert.equal(harness.requests[0].url, SHARED_SCRIPT_URL);
    assert.equal(harness.requests[0].method, 'GET');
    assert.equal(harness.requests[0].headers.Accept, 'application/vnd.github.raw+json');
    assert.equal(harness.requests[0].headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.equal(harness.requests[0].headers['If-None-Match'], undefined);
    assert.equal(harness.requests[0].headers['Cache-Control'], undefined);
});

test('cold first install can validate and start the real published-core candidate', () => {
    const harness = runLoader({
        response: {
            status: 200,
            responseText: realCoreSource,
            responseHeaders: 'etag: "real-core"\r\n',
        },
    });

    assert.equal(typeof harness.context.__TM_BEATPORTDL_TEST_HOOKS__.getBeatportMediaUrl, 'function');
    assert.equal(harness.storage.get(STORAGE.source), realCoreSource);
    assert.equal(harness.requests.length, 1);
});

test('fresh cache starts synchronously without a GitHub request', () => {
    const source = core('1.5.3');
    const harness = runLoader({
        storageValues: {
            [STORAGE.source]: source,
            [STORAGE.lastAttempt]: Date.now(),
        },
    });

    assert.deepEqual(Array.from(harness.context.__beatportCoreRuns), ['1.5.3']);
    assert.equal(harness.requests.length, 0);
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
    assert.equal(harness.storage.get(STORAGE.fallback), current);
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

test('runtime failure restores and executes the rollback core', () => {
    const broken = core('1.6.0', "throw new Error('runtime failure');");
    const fallback = core('1.5.3');
    const harness = runLoader({
        storageValues: {
            [STORAGE.source]: broken,
            [STORAGE.fallback]: fallback,
            [STORAGE.lastAttempt]: Date.now(),
        },
    });

    assert.deepEqual(Array.from(harness.context.__beatportCoreRuns), ['1.6.0', '1.5.3']);
    assert.equal(harness.storage.get(STORAGE.source), fallback);
    assert.equal(harness.storage.has(STORAGE.fallback), false);
    assert.equal(harness.storage.has(STORAGE.rejected), true);
});

test('loader update metadata points to the loader, never the shared core', () => {
    const metadata = loaderSource.match(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/)?.[0] || '';
    assert.match(metadata, /@updateURL\s+https:\/\/raw\.githubusercontent\.com\/gusthedev\/beatport-local-downloader-userscript\/main\/beatport-local-loader\.user\.js/);
    assert.match(metadata, /@downloadURL\s+https:\/\/raw\.githubusercontent\.com\/gusthedev\/beatport-local-downloader-userscript\/main\/beatport-local-loader\.user\.js/);
    assert.doesNotMatch(metadata, /@(updateURL|downloadURL).*beatport-local-hazel\.user\.js/);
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


test('a rejected update remains rejected after another page starts the restored core', () => {
    const broken = core('9.0.0', "throw new Error('broken');");
    const good = core('8.0.0');
    const first = runLoader({ storageValues: {
        [STORAGE.source]: broken, [STORAGE.fallback]: good, [STORAGE.lastAttempt]: Date.now()
    }});
    const rejected = first.storage.get(STORAGE.rejected);
    assert.ok(rejected);
    const second = runLoader({ storageValues: { ...Object.fromEntries(first.storage), [STORAGE.lastAttempt]: 0 },
        response: { status: 200, responseText: broken, responseHeaders: '' }
    });
    assert.equal(second.storage.get(STORAGE.source), good);
    assert.equal(second.storage.get(STORAGE.rejected), rejected);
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

test('consecutive downloads before reload keep the running core for offline rollback', () => {
    const good = core('1.0.0');
    const pending = core('1.1.0', "throw new Error('never started');");
    const broken = core('1.2.0', "throw new Error('broken');");
    const page = runLoader({
        storageValues: { [STORAGE.source]: good, [STORAGE.lastAttempt]: 0 },
        response: { status: 200, responseText: pending }
    });
    manualUpdate(page, broken);
    assert.deepEqual(Array.from(page.context.__beatportCoreRuns), ['1.0.0']);
    assert.equal(page.storage.get(STORAGE.source), broken);
    page.menus.get('Show shared-core status')();
    assert.match(page.alerts.at(-1), /Rollback: 1\.0\.0/);

    const reload = runLoader({ storageValues: Object.fromEntries(page.storage), requestFailure: 'network' });
    assert.deepEqual(Array.from(reload.context.__beatportCoreRuns), ['1.2.0', '1.0.0']);
    assert.equal(reload.storage.get(STORAGE.source), good);
    assert.equal(reload.storage.has(STORAGE.fallback), false);
    assert.equal(reload.storage.has(STORAGE.etag), false);
    assert.ok(reload.storage.get(STORAGE.rejected));
    assert.equal(reload.requests.length, 0);
});

test('a successfully started update becomes the next rollback even after a repeated download', () => {
    const second = core('1.1.0');
    const first = runLoader({ storageValues: { [STORAGE.source]: core('1.0.0'), [STORAGE.lastAttempt]: Date.now() } });
    manualUpdate(first, second);
    const page = runLoader({ storageValues: Object.fromEntries(first.storage) });
    const broken = core('1.2.0', "throw new Error('broken');");
    manualUpdate(page, broken);
    manualUpdate(page, broken);
    assert.deepEqual(Array.from(page.context.__beatportCoreRuns), ['1.1.0']);
    assert.equal(page.storage.get(STORAGE.fallback), second);
    const reload = runLoader({ storageValues: Object.fromEntries(page.storage) });
    assert.deepEqual(Array.from(reload.context.__beatportCoreRuns), ['1.2.0', '1.1.0']);
    assert.equal(reload.storage.get(STORAGE.source), second);
});

// Separate page globals, shared Tampermonkey storage and independently delivered responses.
function openTabs() {
    const good = core('1.0.0');
    const settings = {
        [STORAGE.localOnly]: true,
        'beatportLoader.helperToken.v1': 'fixture',
        'beatportLoader.wakeTransport.v1': 'launchd',
        'beatportLoader.confirmLargeJobs.v1': false,
    };
    const storage = new Map(Object.entries({
        ...settings, [STORAGE.source]: good, [STORAGE.fallback]: core('0.9.0'), [STORAGE.lastAttempt]: Date.now(),
    }));
    return {good, storage, settings, a:runLoader({storage}), b:runLoader({storage})};
}

test('two tabs staging bad updates never promote an unstarted candidate, even with the same version', () => {
    const {a,b,storage,good,settings} = openTabs();
    const first = core('1.0.0', "throw new Error('different source');");
    const last = core('1.2.0', "throw new Error('broken');");
    manualUpdate(a, first);
    manualUpdate(b, last);
    assert.equal(storage.get(STORAGE.fallback), good);
    assert.equal(storage.get(STORAGE.source), last);
    const offline = runLoader({storage, requestFailure:'network'});
    assert.deepEqual([...offline.context.__beatportCoreRuns], ['1.2.0','1.0.0']);
    assert.equal(offline.requests.length, 0);
    assert.equal(storage.get(STORAGE.source), good);
    assert(!storage.has(STORAGE.etag));
    manualUpdate(a, last);
    assert.equal(storage.get(STORAGE.source), good, 'an old tab cannot re-save the rejected update');
    for (const [key,value] of Object.entries(settings)) assert.equal(storage.get(key), value);
});

test('an older tab uses the successful startup in a newer tab, not its own active or pending source', () => {
    const {a,b,storage} = openTabs();
    const confirmed = core('1.1.0');
    manualUpdate(a, confirmed);
    const request = beginUpdate(b);
    const fresh = runLoader({storage});
    assert.deepEqual([...fresh.context.__beatportCoreRuns], ['1.1.0']);
    request.onload({status:200, responseText:core('1.2.0')});
    assert.equal(storage.get(STORAGE.fallback), confirmed);
    manualUpdate(a, core('1.3.0', "throw new Error('broken');"));
    assert.equal(storage.get(STORAGE.fallback), confirmed);
    const reload = runLoader({storage});
    assert.deepEqual([...reload.context.__beatportCoreRuns], ['1.3.0','1.1.0']);
    assert.equal(storage.get(STORAGE.source), confirmed);
    assert.deepEqual([...a.context.__beatportCoreRuns], ['1.0.0']);
});

test('a late response cannot replace the newer source, ETag or rollback from another tab', () => {
    const {a,b,storage,good} = openTabs();
    const earlier = beginUpdate(a);
    const latest = core('1.2.0');
    manualUpdate(b, latest);
    earlier.onload({status:200, responseText:core('1.1.0'), responseHeaders:'ETag: "stale"'});
    assert.equal(storage.get(STORAGE.source), latest);
    assert.equal(storage.get(STORAGE.etag), '"next"');
    assert.equal(storage.get(STORAGE.fallback), good);
});

test('overlapping checks prefer the newer request even if its response arrives last', () => {
    const {a,b,storage,good} = openTabs();
    const first = beginUpdate(a);
    const second = beginUpdate(b);
    const pending = core('1.2.0');
    first.onload({status:200, responseText:core('1.1.0')});
    second.onload({status:200, responseText:pending});
    assert.equal(storage.get(STORAGE.source), pending);
    assert.equal(storage.get(STORAGE.fallback), good);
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
    assert(!storage.has(STORAGE.fallback));
});

test('a partially initialized singleton cannot suppress offline rollback', () => {
    const {a,storage,good} = openTabs();
    manualUpdate(a, core('1.1.0') + "\nthrow new Error('failed after registration');");
    const reload = runLoader({storage});
    assert.deepEqual([...reload.context.__beatportCoreRuns], ['1.1.0','1.0.0']);
    assert.equal(storage.get(STORAGE.source), good);
    reload.menus.get('Show shared-core status')();
    assert.match(reload.alerts.at(-1), /Active: 1\.0\.0/);
});

test('withdrawing a pending release keeps the original rollback, not the untried download', () => {
    const {a,b,storage,good} = openTabs();
    const original = storage.get(STORAGE.fallback);
    manualUpdate(a, core('1.1.0'));
    manualUpdate(b, good);
    assert.equal(storage.get(STORAGE.source), good);
    assert.equal(storage.get(STORAGE.fallback), original);
});

test('a request pending during rollback cannot put a failed source back into the cache', () => {
    const {a,b,storage,good} = openTabs();
    const broken = core('1.1.0', "throw new Error('broken');");
    manualUpdate(a, broken);
    const pending = beginUpdate(b);
    runLoader({storage});
    pending.onload({status:200, responseText:core('1.2.0'), responseHeaders:'ETag: "stale"'});
    assert.equal(storage.get(STORAGE.source), good);
    assert(!storage.has(STORAGE.fallback));
    assert(!storage.has(STORAGE.etag));
    assert(storage.has(STORAGE.rejected));
});

test('warm startup validates cached source only once', () => {
    const h = runLoader({ storageValues: { [STORAGE.source]: core('9.0.0'), [STORAGE.lastAttempt]: Date.now() } });
    assert.equal(h.syntaxChecks(), 1);
    assert.equal(h.requests.length, 0);
});
