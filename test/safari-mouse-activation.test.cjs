const { page, source } = require('../test-support/page.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const safari27 = 'Mozilla/5.0 (Macintosh) Version/27.0 Safari/605.1.15';

function setup(t, agent = safari27, localOnly = false) {
    const w = page(t, '<main><a href="/track/test/123">Track</a></main>');
    Object.defineProperty(w.navigator, 'userAgent', { value: agent });
    w.BEATPORTDL_CONFIG.setLocalOnly(localOnly);
    w.GM_getValue = (key, fallback) => key.startsWith('beatport.downloaded.') ? Date.now() : fallback;
    const calls = [], listeners = new Map();
    w.confirm = message => { calls.push(message); return false; };
    w.GM_setClipboard = url => calls.push(url);
    // jsdom cannot dispatch trusted events. Capture the actual button listeners
    // during startup, then replay WebKit's event sequence at that boundary.
    const proto = w.HTMLButtonElement.prototype, add = proto.addEventListener;
    proto.addEventListener = function(type, fn, options) {
        if (this.classList.contains('tm-beatportdl-local-icon')) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        }
        add.call(this, type, fn, options);
    };
    w.eval(source);
    delete proto.addEventListener;
    w.BEATPORTDL_CONFIG.getHelperToken = () => 'a'.repeat(64);
    const icon = w.document.querySelector('main button');
    const event = (type, fields = {}) => ({ type, target: icon, isTrusted: true, pointerType: 'mouse',
        isPrimary: true, button: 0, pointerId: 1, clientX: 20, clientY: 30, detail: 1,
        preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...fields });
    function dispatch(type, fields) {
        const value = event(type, fields);
        for (const listener of listeners.get(type) || []) listener(value);
        return value;
    }
    return { w, icon, calls, dispatch, listeners, url: w.document.querySelector('a').href };
}

test('Safari mouse release activates once even when WebKit omits click', t => {
    const h = setup(t);
    h.dispatch('pointerdown'); h.dispatch('pointerup');
    assert.equal(h.calls.length, 1);
    assert.match(h.calls[0], /Download again/);
    h.dispatch('pointerup');
    assert.equal(h.calls.length, 1, 'a second release without a new press does nothing');
    h.dispatch('pointerdown'); h.dispatch('pointerup');
    assert.equal(h.calls.length, 2, 'the next gesture works even if the previous click never arrived');
});

test('keyboard, assistive, and programmatic clicks keep their normal activation path', t => {
    const h = setup(t); h.dispatch('pointerdown'); h.dispatch('pointerup');
    h.dispatch('click', { detail: 0 });
    h.dispatch('click', { isTrusted: false });
    h.dispatch('keydown', { key: 'Enter' });
    h.dispatch('click');
    assert.equal(h.calls.length, 4);
});

test('only trusted primary mouse gestures receive Safari release activation', t => {
    for (const fields of [{ isTrusted: false }, { button: 1 }, { button: 2 },
        { pointerType: 'touch' }, { pointerType: 'pen' }, { isPrimary: false }]) {
        const h = setup(t); h.dispatch('pointerdown', fields); h.dispatch('pointerup', fields);
        assert.equal(h.calls.length, 0, JSON.stringify(fields));
        h.dispatch('click');
        assert.equal(h.calls.length, 1);
    }
});

test('a release requires a matching press and pointer', t => {
    const h = setup(t); h.dispatch('pointerup');
    h.dispatch('pointerdown'); h.dispatch('pointerup', { pointerId: 2 });
    assert.equal(h.calls.length, 0);
    h.dispatch('pointerup'); assert.equal(h.calls.length, 1);
});

test('dragging beyond the threshold cancels activation even after returning to the icon', t => {
    const h = setup(t); h.dispatch('pointerdown'); h.dispatch('pointermove', { clientX: 29 });
    h.dispatch('pointermove'); h.dispatch('pointerup');
    assert.equal(h.calls.length, 0);
    h.dispatch('click'); assert.equal(h.calls.length, 0);
    h.dispatch('pointerdown'); h.dispatch('pointerup', { clientX: 28 });
    assert.equal(h.calls.length, 1, 'small pointer jitter is allowed');
});

test('leaving, cancelling, and losing pointer capture cancel the gesture', t => {
    for (const type of ['pointerleave', 'pointercancel', 'lostpointercapture']) {
        const h = setup(t); h.dispatch('pointerdown'); h.dispatch(type); h.dispatch('pointerup');
        assert.equal(h.calls.length, 0, type);
        h.dispatch('click'); assert.equal(h.calls.length, 0);
    }
});

test('disabled, detached, recycled, or released-outside buttons cannot activate', async t => {
    for (const { change, outside } of [
        { change: h => { h.icon.disabled = true; } },
        { change: h => h.icon.remove() },
        { change: async h => {
            h.w.document.querySelector('a').href = '/track/recycled/456';
            await new Promise(resolve => h.w.requestAnimationFrame(resolve));
        } },
        { outside: true },
    ]) {
        const h = setup(t); h.dispatch('pointerdown'); await change?.(h);
        h.dispatch('pointerup', { target: outside ? h.w.document.body : h.icon });
        assert.equal(h.calls.length, 0);
        h.dispatch('click'); assert.equal(h.calls.length, 0);
    }
    const h = setup(t); h.icon.disabled = true; h.dispatch('pointerdown');
    h.icon.disabled = false; h.dispatch('pointerup'); assert.equal(h.calls.length, 0);
});

test('Shift pressed during an existing gesture still reaches the copy action', t => {
    const h = setup(t); h.dispatch('pointerdown'); h.dispatch('keydown', { key: 'Shift' });
    h.dispatch('pointerup', { shiftKey: true });
    assert.deepEqual(h.calls, [h.url]);
});

test('real action binding copies once and preserves player event isolation', t => {
    const h = setup(t); let copied = 0;
    h.w.GM_setClipboard = url => { assert.equal(url, h.url); copied++; };
    assert.equal(h.dispatch('pointerdown').stopped, true);
    assert.equal(h.dispatch('pointerup', { shiftKey: true }).stopped, true);
    assert.equal(copied, 1);
    const click = h.dispatch('click', { shiftKey: true });
    assert.equal(click.prevented, true); assert.equal(click.stopped, true);
    assert.equal(copied, 1, 'native click must not copy or submit a second time');
});

test('real action binding keeps repeat-download confirmation and never reopens it for the native click', t => {
    const h = setup(t);
    for (const count of [1, 2]) {
        h.dispatch('pointerdown'); h.dispatch('pointerup'); h.dispatch('click');
        assert.equal(h.calls.length, count, 'only a new gesture can ask again after cancellation');
    }
});

for (const localOnly of [false, true]) {
    test(`accepted Safari release submits exactly once in ${localOnly ? 'local' : 'library'} mode`, async t => {
        const h = setup(t, safari27, localOnly), requests = [];
        let prompts = 0;
        h.w.confirm = () => { prompts++; return true; };
        h.w.GM_xmlhttpRequest = request => {
            requests.push(request);
            request.onload({ status: 200, responseText: JSON.stringify({ accepted: true, jobs: [], active: false }) });
        };
        h.dispatch('pointerdown'); h.dispatch('pointerup');
        for (let i = 0; i < 12; i++) await Promise.resolve();
        h.dispatch('click');
        const submissions = requests.filter(request => request.method === 'POST' && request.url.endsWith('/jobs'));
        assert.equal(prompts, 1, 'the following click cannot reopen an accepted confirmation');
        assert.equal(submissions.length, 1);
        assert.deepEqual(JSON.parse(submissions[0].data), {
            urls: [h.url], mode: localOnly ? 'local' : 'library', force:true,
        });
    });
}

test('only Safari 27 gets mouse-release activation; Chrome and other Safari versions retain click', t => {
    for (const agent of ['Mozilla/5.0 Chrome/150.0 Safari/537.36', safari27.replace('27.0', '26.0'),
        safari27.replace('27.0', '28.0'), safari27 + ' CriOS/150.0', safari27 + ' FxiOS/150.0']) {
        const h = setup(t, agent); let copies = 0; h.w.GM_setClipboard = () => copies++;
        h.dispatch('pointerdown'); h.dispatch('pointerup', { shiftKey: true });
        assert.equal(copies, 0); assert.equal(h.listeners.has('pointermove'), false);
        h.dispatch('click', { shiftKey: true }); assert.equal(copies, 1);
    }
});
