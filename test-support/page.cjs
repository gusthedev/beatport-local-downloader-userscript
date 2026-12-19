const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');

const source = readFileSync(join(__dirname, '..', 'beatport-local-hazel.user.js'), 'utf8');

function page(t, html = '<main></main>', url = 'https://www.beatport.com/') {
    const { window: w } = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true });
    t.after(() => w.close());
    w.Range.prototype.getClientRects = () => [];
    let local = false, modeChange;
    w.BEATPORTDL_CONFIG = {
        helperEnabled: true, getHelperToken: () => '', setHelperToken() {},
        get localOnly() { return local; },
        setLocalOnly(value) { local = value; modeChange?.(); },
        onModeChange(fn) { modeChange = fn; },
    };
    w.GM_xmlhttpRequest = () => { throw new Error('Unexpected helper request'); };
    return w;
}

module.exports = { page, source };
