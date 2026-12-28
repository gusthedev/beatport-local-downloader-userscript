const assert = require('node:assert/strict');
const test = require('node:test');
const { page, source } = require('../test-support/page.cjs');

function install(t, target) {
    const w = page(t);
    w.unsafeWindow = target;
    w.eval(source);
}

const safari27 = 'Mozilla/5.0 (Macintosh) AppleWebKit/625 Version/27.0 Safari/625';

function safariPlayerFixture({ active = false } = {}) {
    class Hls {}
    Hls.DefaultConfig = { preferManagedMediaSource: true };
    let destroyed = 0;
    class Adapter {
        constructor(media, context, onError) {
            this.media = media;
            this.context = context;
            this.onError = onError;
            this._hls = { constructor: Hls, config: { ...Hls.DefaultConfig } };
        }
        destroy() { destroyed += 1; }
    }
    const media = {}, audioContext = {}, onError = () => {};
    const adapter = new Adapter(media, audioContext, onError);
    const player = {
        _mediaElement: media, _audioContext: audioContext, _onError: onError,
        _audioAdapters: { HlsAdapter: adapter },
        getTrack() { return active ? { id: 1 } : undefined; },
    };
    const page = { navigator: { userAgent: safari27 }, MediaSource: class {} };
    return { page, player, adapter, Hls, destroyed: () => destroyed };
}

test('Safari 27 player published after document-start uses standard buffering from its first stream', t => {
    const f = safariPlayerFixture();
    install(t, f.page);
    f.page.BPPlayer = f.player;
    const replacement = f.player._audioAdapters.HlsAdapter;
    assert.notEqual(replacement, f.adapter);
    assert.equal(replacement._hls.config.preferManagedMediaSource, false);
    assert.equal(replacement.media, f.player._mediaElement);
    assert.equal(replacement.context, f.player._audioContext);
    assert.equal(replacement.onError, f.player._onError);
    assert.equal(f.destroyed(), 1);
    f.page.BPPlayer = f.player;
    install(t, f.page);
    assert.equal(f.destroyed(), 1);
    assert.equal(f.page.__beatportSafariPlaybackFix.applied, true);
});

test('Safari compatibility leaves active playback intact and configures subsequent HLS instances', t => {
    const f = safariPlayerFixture({ active: true });
    f.page.BPPlayer = f.player;
    install(t, f.page);
    assert.equal(f.player._audioAdapters.HlsAdapter, f.adapter);
    assert.equal(f.destroyed(), 0);
    assert.equal(f.Hls.DefaultConfig.preferManagedMediaSource, false);
});

test('Safari compatibility does not change Chrome, older Safari, or browsers without standard MediaSource', t => {
    for (const agent of [safari27.replace('27.0', '26.0'), 'Mozilla/5.0 Chrome/153.0 Safari/537.36']) {
        const f = safariPlayerFixture();
        f.page.navigator.userAgent = agent;
        install(t, f.page);
        assert.equal(f.page.__beatportSafariPlaybackFix, undefined);
        assert.equal(Object.getOwnPropertyDescriptor(f.page, 'BPPlayer'), undefined);
        assert.equal(f.Hls.DefaultConfig.preferManagedMediaSource, true);
    }
    const f = safariPlayerFixture();
    delete f.page.MediaSource;
    install(t, f.page);
    assert.equal(f.page.__beatportSafariPlaybackFix, undefined);
});

test('Safari compatibility preserves existing page-owned accessors and ignores incompatible players', t => {
    const f = safariPlayerFixture({ active: true });
    const getter = () => f.player;
    Object.defineProperty(f.page, 'BPPlayer', { get: getter, configurable: false });
    install(t, f.page);
    assert.equal(Object.getOwnPropertyDescriptor(f.page, 'BPPlayer').get, getter);
    const other = safariPlayerFixture();
    install(t, other.page);
    other.page.BPPlayer = {};
    assert.equal(other.page.__beatportSafariPlaybackFix.applied, false);
});

function linksPage(t, urls) {
    const w = page(t);
    const main = w.document.querySelector('main');
    for (const url of urls) {
        const a = w.document.createElement('a');
        a.href = url;
        a.textContent = 'Example';
        main.append(a);
    }
    w.eval(source);
    return w;
}

test('Shift-click copies canonical URLs for every supported Beatport route', t => {
    const cases = [
        ['/track/name/123?utm=x#player', 'track', '123', 'https://www.beatport.com/track/name/123'],
        ['https://beatport.com/release/title/456/', 'release', '456', 'https://www.beatport.com/release/title/456/'],
        ['/playlist/my-list/789', 'playlist', '789', 'https://www.beatport.com/playlist/my-list/789'],
        ['/chart/my-chart/10', 'chart', '10', 'https://www.beatport.com/chart/my-chart/10'],
        ['/library/playlists/13?x=1', 'playlist', '13', 'https://www.beatport.com/library/playlists/13'],
        ['http://user:secret@beatport.com:8080/track/title/14', 'track', '14', 'https://www.beatport.com/track/title/14'],
    ];

    const w = linksPage(t, cases.map(([url]) => url));
    const copied = [];
    w.GM_setClipboard = url => copied.push(url);
    const buttons = w.document.querySelectorAll('main button');
    assert.equal(buttons.length, cases.length);
    buttons.forEach((button, i) => {
        const [, type, id] = cases[i];
        assert.equal(button.dataset.tmBeatportMediaKey, type + ':' + id);
        button.dispatchEvent(new w.MouseEvent('click', { shiftKey: true }));
        assert.equal(button.disabled, true);
    });
    assert.deepEqual(copied, cases.map(([, , , url]) => url));
});

test('rejects unsupported hosts, malformed routes, and subresources', t => {
    const w = linksPage(t, [
        '', '#player', '?q=test', 'javascript:alert(1)',
        'https://evil.example/track/name/123',
        'https://www.beatport.com/track/name/not-a-number',
        'https://www.beatport.com/track/name/123/remix',
        'https://www.beatport.com/search?q=track',
    ]);
    assert.equal(w.document.querySelector('main button'), null);
});

test('nested changes share one frame and each candidate URL is parsed once', async t => {
    const w = page(t, '<main><article><a href="/track/old/1">Old</a></article></main>');
    const frames = [];
    w.requestAnimationFrame = fn => frames.push(fn);
    w.eval(source);
    let parses = 0;
    w.URL = class extends w.URL {
        constructor(...args) { super(...args); parses++; }
    };
    const link = w.document.querySelector('a');
    link.href = '/track/new/2';
    w.document.querySelector('main').append('Other');
    link.textContent = 'New';
    await Promise.resolve();
    assert.equal(frames.length, 1);
    frames.shift()();
    assert.equal(parses, 1);
    assert.equal(link.nextElementSibling.dataset.tmBeatportMediaKey, 'track:2');
});

test('history only schedules a scan when SPA navigation changes the URL', t => {
    const w = page(t), frames = [];
    w.requestAnimationFrame = fn => frames.push(fn);
    w.eval(source);
    w.history.pushState({}, '', '/');
    assert.equal(frames.length, 0);
    w.history.pushState({}, '', '/release/title/99');
    assert.equal(frames.length, 1);
    frames.shift()();
    w.history.replaceState({}, '', '/track/example/42');
    assert.equal(frames.length, 1);
});

test('evaluating the core twice keeps the original panel and loader command', t => {
    const w = linksPage(t, ['/track/test/12']);
    const key = Symbol.for('tm.beatportdl.local.instance');
    const first = w[key];
    w.eval(source);
    assert.equal(w[key], first);
    assert.equal(w.document.querySelectorAll('#tm-beatportdl-queue').length, 1);
    first.showQueue();
    assert.equal(w.document.querySelectorAll('main button').length, 1);
});

test('separate controls for one release share a 1.5 second debounce', t => {
    const w = linksPage(t, Array(2).fill('/release/example/322'));
    w.BEATPORTDL_CONFIG.getHelperToken = () => 'a'.repeat(64);
    w.GM_xmlhttpRequest = () => {}; // Keep the first request in flight.
    const [first, second] = w.document.querySelectorAll('main button');
    let now = 1000;
    w.Date.now = () => now;
    first.click();
    assert.equal(first.disabled, true);
    now = 1200;
    second.click();
    assert.equal(second.disabled, false);
    now = 2500;
    second.click();
    assert.equal(second.disabled, true);
});

test('a late failure preserves a newer duplicate-click guard but its own failure permits retry', async t => {
    const w = page(t, '<main>' + '<a href="/track/example/123">Example</a>'.repeat(3) + '</main>');
    let panel;
    const attach = w.Element.prototype.attachShadow;
    w.Element.prototype.attachShadow = function(options) { return panel = attach.call(this, options); };
    w.eval(source);
    const [first, second, third] = w.document.querySelectorAll('main button');
    const posts = [];
    let now = 1000;
    w.Date.now = () => now;
    w.BEATPORTDL_CONFIG.getHelperToken = () => 'a'.repeat(64);
    w.GM_xmlhttpRequest = request => {
        if (request.url.endsWith('/health')) request.onload({status:200, responseText:'{}'});
        else if (request.method === 'POST' && request.url.endsWith('/jobs')) posts.push(request);
        else assert.fail('Unexpected request');
    };
    const settle = () => new Promise(resolve => setImmediate(resolve));
    first.click();
    await settle();
    now += 1500;
    second.click();
    await settle();
    assert.equal(posts.length, 2);

    now++;
    posts[0].onerror();
    await settle();
    assert.equal(panel.querySelector('[data-message]').textContent, 'Sending request…');
    third.click();
    await settle();
    assert.equal(posts.length, 2, 'the older failure cannot clear the second request’s guard');

    posts[1].onerror();
    await settle();
    assert.match(panel.querySelector('[data-message]').textContent, /Helper asleep or unavailable/);
    third.click();
    await settle();
    assert.equal(posts.length, 3, 'the current failure releases the guard immediately');
});

test('stale buttons are replaced once, including duplicates', async t => {
    const w = page(t, '<main><a href="/track/test/1">Track</a><button class="tm-beatportdl-local-icon" data-tm-beatport-core-version="1.7.0"></button><button class="tm-beatportdl-local-icon"></button></main>');
    const old = w.document.querySelector('button');
    w.eval(source);
    const current = w.document.querySelector('button');
    assert.ok(!old.isConnected);
    assert.equal(w.document.querySelectorAll('main button').length, 1);
    const link = w.document.querySelector('a');
    link.textContent = 'New title';
    await new Promise(resolve => w.requestAnimationFrame(resolve));
    assert.equal(link.nextElementSibling, current);
    link.removeAttribute('href');
    await new Promise(resolve => w.requestAnimationFrame(resolve));
    assert.equal(current.isConnected, false);
});

test('recognizes anchors from a different window', t => {
    const w = page(t);
    const anchor = page(t).document.createElement('a');
    anchor.href = '/track/example/42';
    anchor.textContent = 'Track';
    w.document.querySelector('main').append(anchor);
    w.eval(source);
    assert.equal(anchor.nextElementSibling.dataset.tmBeatportMediaKey, 'track:42');
});

test('a multi-track release queues the whole album once or an individual track from its row', async t => {
    const album = 'https://www.beatport.com/release/example/42';
    const w = page(t, `<main>
        <h1 class="ReleaseDetailCard-style__Name-fixture">Example album</h1>
        <a href="/artist/example/9">Artist</a><a href="/label/example/10">Label</a>
        <article><a href="/track/first/1">First</a></article>
        <article><a href="/track/second/2">Second</a></article>
    </main>`, album + '?ref=list');
    w.eval(source);
    const requests = [];
    w.BEATPORTDL_CONFIG.getHelperToken = () => 'a'.repeat(64);
    w.GM_xmlhttpRequest = request => {
        if (request.url.endsWith('/health')) request.onload({status:200, responseText:'{}'});
        else if (request.method === 'POST' && request.url.endsWith('/jobs')) requests.push(JSON.parse(request.data).urls);
        else assert.fail('Unexpected request');
    };
    const buttons = [...w.document.querySelectorAll('main button')];
    assert.deepEqual(buttons.map(b => b.dataset.tmBeatportMediaKey), ['release:42', 'track:1', 'track:2']);
    assert.match(buttons[0].title, /full release Example album/);
    buttons[0].click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [[album]]);
    buttons[2].click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [[album], ['https://www.beatport.com/track/second/2']]);
});

test('repeated links get one button on the best text within each row', t => {
    const row = '<article><a href="/track/test/1">Short</a><a href="/track/test/1">Track Name (Extended Mix)</a></article>';
    const w = page(t, '<main>' + row + row + '</main>');
    w.eval(source);
    const buttons = w.document.querySelectorAll('article button');
    assert.equal(buttons.length, 2);
    for (const button of buttons) assert.equal(button.previousElementSibling.textContent, 'Track Name (Extended Mix)');
});
