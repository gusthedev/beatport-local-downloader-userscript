const { page, source } = require('../test-support/page.cjs');
const { once } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');
const SEEN_KEY = 'beatportLoader.queueErrorsSeen.v1';
const ALERTS_SINCE_KEY = 'beatportLoader.queueErrorAlertsSince.v1';

// Separate JS realms share serialized GM storage. Notifications are queued so
// tests can overlap writes and deliver remote changes after a tab becomes stale.
function sharedStorage(initial = {}) {
    const values = new Map(Object.entries(initial)), listeners = new Map(), pending = [], writes = [];
    let nextId = 1;
    const copy = value => value === undefined ? value : JSON.parse(JSON.stringify(value));
    return {
        writes,
        get: key => copy(values.get(key)),
        attach(w) {
            let staleSeen;
            w.GM_getValue = (key, fallback) => {
                if (key === SEEN_KEY && staleSeen !== undefined) {
                    const value = staleSeen; staleSeen = undefined; return copy(value);
                }
                return copy(values.has(key) ? values.get(key) : fallback);
            };
            w.GM_setValue = (key, value) => {
                const oldValue = copy(values.get(key)), newValue = copy(value);
                values.set(key, newValue); writes.push({key, value:newValue});
                for (const [id, listener] of listeners) {
                    if (listener.key === key) pending.push({id, key, oldValue, newValue, remote:listener.w !== w});
                }
            };
            w.GM_addValueChangeListener = (key, fn) => {
                const id = nextId++; listeners.set(id, {key, fn, w}); return id;
            };
            w.GM_removeValueChangeListener = id => listeners.delete(id);
            return {
                // Model two read/modify/write operations reading the same value.
                staleSeenRead(value) { staleSeen = copy(value); },
                detach() { for (const [id, listener] of listeners) if (listener.w === w) listeners.delete(id); },
            };
        },
        flush({reverse = false} = {}) {
            let delivered = 0;
            while (pending.length) {
                assert(++delivered < 1000, 'storage listeners must converge without an echo loop');
                const event = reverse ? pending.pop() : pending.shift();
                listeners.get(event.id)?.fn(event.key, copy(event.oldValue), copy(event.newValue), event.remote);
            }
        },
    };
}

function setup(t, storage = sharedStorage(), {deferJobs = false, deferDownloads = false, deferActions = false, script, remoteQueue, respond} = {}) {
    const w = page(t, '<main><h1>Track</h1><article><a href="/track/example/123">Example</a></article><button id="player">Play</button></main>',
        'https://www.beatport.com/track/example/123');
    const requests = [], downloads = [], revoked = [];
    let shadow, snapshot = {jobs:[],active:false,paused:false,venus:false};
    let downloadRecords = {revision:'a'.repeat(64),downloads:[]};
    const attach = w.Element.prototype.attachShadow;
    w.Element.prototype.attachShadow = function(options) { shadow = attach.call(this, options); return shadow; };
    w.URL.createObjectURL = () => 'blob:fixture';
    w.URL.revokeObjectURL = value => revoked.push(value);
    w.HTMLAnchorElement.prototype.click = function() { downloads.push({href:this.href,download:this.download}); };
    if (remoteQueue !== undefined) {
        w.BEATPORTDL_CONFIG.remoteQueue = remoteQueue;
        delete w.BEATPORTDL_CONFIG.getHelperToken;
        delete w.BEATPORTDL_CONFIG.setHelperToken;
    } else w.BEATPORTDL_CONFIG.getHelperToken = () => 'a'.repeat(64);
    w.GM_xmlhttpRequest = request => {
        requests.push(request);
        if (respond) return respond(request);
        const queueRead = request.url.endsWith('/jobs') && request.method === 'GET';
        if (queueRead && deferJobs) return;
        if (request.url.endsWith('/downloads') && deferDownloads) return;
        if (request.method === 'POST' && deferActions) return;
        request.onload({status:200,responseText:JSON.stringify(queueRead ? snapshot : request.url.endsWith('/downloads') ? downloadRecords : request.url.endsWith('/account') ? {saved:true} : {accepted:true})});
    };
    const storageTab = storage.attach(w);
    if (script) w.GM_info = {script};
    w.eval(source);
    t.after(storageTab.detach);
    const q = selector => shadow.querySelector(selector);
    return {
        w, shadow, q, requests, downloads, revoked, storageTab,
        open: () => q('[data-toggle]').click(),
        close: () => q('[data-close]').click(),
        setDownloads(value) { downloadRecords = value; },
        setSnapshot(value) { snapshot = {...snapshot, ...value}; },
        async settle() { for (let i=0; i<12; i++) await Promise.resolve(); },
    };
}

const miniProfile = Object.freeze({baseURL:'https://queue.example.test/v1',token:'e'.repeat(64)});
function mini(t, {profile=miniProfile, storage=sharedStorage(), initial={}, reply}={}) {
    const data = {panel_version:2,jobs:[],issues:[],active:false,paused:false,venus:true,icloud:true,...initial};
    const opened = [];
    const h = setup(t,storage,{remoteQueue:profile,respond(r) {
        const path = r.url.slice(miniProfile.baseURL.length);
        if (reply?.(r,path)) return;
        const value = r.method === 'GET' ? data : path === '/jobs' ? {added:1} : {accepted:true};
        r.onload({status:200,finalUrl:r.url,responseText:JSON.stringify(value)});
    }});
    h.w.open = (...args) => opened.push(args);
    t.after(() => {
        for (const request of h.requests) {
            assert.ok(request.url.startsWith(miniProfile.baseURL + '/'));
            assert.equal(request.redirect,'manual');
            assert.equal(request.headers.Authorization,'Bearer ' + miniProfile.token);
            assert.doesNotMatch(request.url,/\/(?:account|connect|pair|wake|install|login)$/);
            assert(!request.data?.includes(miniProfile.token));
        }
        assert.deepEqual(h.downloads,[]);
        assert(!h.shadow.textContent.includes(miniProfile.token));
    });
    return {...h,data,opened,storage};
}

test('Mac mini profile uses iCloud Drive and Venus without local setup, access or wake paths',async t=>{
    const h = mini(t,{initial:{idle_remaining:60}});
    await h.settle(); h.open(); await h.settle();
    assert.match(h.q('[data-online]').textContent,/Mac mini connected/);
    assert.match(h.q('[data-settings]').textContent,/Configure BeatportDL\.command on the Mac mini/);
    assert.equal(h.q('[data-account],[data-pair],[data-token],[data-auto-pair],[data-wake],[data-connect],[data-transfer],[data-sleep],[data-venus]'),null);
    assert.equal(h.q('[data-filter] option[value=local]').textContent,'iCloud Drive');
    assert.equal(h.q('[data-route=local]').textContent,'iCloud Drive');
    h.q('[data-route=local]').click();
    assert.equal(h.q('[data-toggle]').dataset.destination,'iCloud Drive');
    const choice = onceMenu(h,'local');
    assert.equal(choice.textContent,'Download to iCloud Drive');
    choice.click(); await h.settle();
    assert.equal(h.requests[0].url,miniProfile.baseURL+'/jobs');
    assert.equal(h.requests[1].url,miniProfile.baseURL+'/summary');
    assert.equal(h.requests[2].url,miniProfile.baseURL+'/jobs');
    assert.equal(JSON.parse(h.requests[2].data).mode,'local');
    assert.equal(h.requests[3].url,miniProfile.baseURL+'/summary');
    assert.deepEqual(h.opened,[]);
    assert(!h.storage.writes.some(write=>JSON.stringify(write).includes(miniProfile.token)));
});

test('Mac mini profile errors fail closed, including on a deliberate job submission', async t=>{
    const bad = ['http://queue.example.test/v1','https://user:pass@queue.example.test/v1','https://queue.example.test/v1/',
        'https://queue.example.test/v1?x','https://queue.example.test/v1#x','https://queue.example.test/../v1',
        'https://127.0.0.1/v1','https://queue.example.test:1234/v1'];
    for (const profile of [null,{}, {...miniProfile,token:'bad'}, ...bad.map(baseURL=>({...miniProfile,baseURL}))]) {
        const h = mini(t,{profile});
        h.open(); h.w.document.querySelector('article button').click(); await h.settle();
        assert.match(h.q('[data-pairing-status]').textContent,/Invalid Mac mini profile/);
        assert.deepEqual(h.requests,[]);
    }
});

test('Mac mini Access challenges never open a page until explicit sign-in; reconnect reloads the queue', async t=>{
    for (const response of [
        {status:401},{status:302},{status:0},{status:200,responseText:'  <html>Login</html>'},
        {status:200,finalUrl:'https://other.example.test/login',responseText:'{"jobs":[]}'},
    ]) {
        let blocked = true;
        const h = mini(t,{reply(r) {
            if (blocked) { r.onload(response); return true; }
        }});
        await h.settle(); h.open(); await h.settle();
        assert.equal(h.q('[data-login]').hidden,false);
        assert.equal(h.q('[data-reconnect]').hidden,false);
        assert.equal(h.q('[data-loader-settings]').hidden,false);
        assert.deepEqual(h.opened,[]);
        h.q('[data-login]').click();
        assert.deepEqual(h.opened,[[miniProfile.baseURL+'/login','_blank','noopener,noreferrer']]);
        blocked = false;
        h.q('[data-reconnect]').click(); await h.settle();
        assert.match(h.q('[data-online]').textContent,/Mac mini connected/);
        assert.equal(h.q('[data-login]').hidden,true);
        h.q('[data-login]').click(); assert.equal(h.opened.length,1);
        assert(h.requests.every(r=>r.method==='GET'));
    }
});

test('Mac mini offline, denied and malformed replies do not echo secrets or mark ambiguous jobs submitted', async t=>{
    for (const send of [
        r=>r.onerror(),r=>r.ontimeout(),r=>r.onabort(),r=>{throw Error(miniProfile.token);},
        r=>r.onload({status:403,responseText:JSON.stringify({error:miniProfile.token})}),
        r=>r.onload({status:503,responseText:miniProfile.token}),
        r=>r.onload({status:200,responseText:miniProfile.token}),
        r=>r.onload({status:200,responseText:'{}'}),
    ]) {
        const h=mini(t,{reply(r){send(r);return true;}});
        await h.settle(); h.open(); await h.settle();
        assert.equal(h.q('[data-login]').hidden,true);
        assert.equal(h.q('[data-reconnect]').hidden,false);
        assert.equal(h.q('[data-loader-settings]').hidden,false);
        h.w.document.querySelector('article button').click(); await h.settle();
        assert.equal(h.storage.get('beatport.submitted.v1.track:123'),undefined);
        assert.equal(h.requests.filter(r=>r.method==='POST').length,1);
        assert.deepEqual(h.opened,[]);
    }
});

test('Mac mini sign-in expiry during History offers sign-in without launching it',async t=>{
    const h=mini(t,{initial:{history_count:1},reply(r,path){
        if(path!=='/browse') return false;
        r.onload({status:401}); return true;
    }});
    await h.settle(); h.open(); await h.settle();
    h.q('[data-view=history]').click(); await h.settle();
    assert.equal(h.q('[data-login]').hidden,false);
    assert.deepEqual(h.opened,[]);
});

test('Mac mini Music import failures retry by original ID; history distinguishes delivery and import', async t=>{
    const issue={...trackJob('library','failed','work'),label:'Music import needs attention',error:'Check Music',
        failure_version:'103',music_status:'failed',import_only:true};
    const history=[
        {id:'1',mode:'local',files:1,state:'completed',label:'Saved to iCloud Drive',music_status:'not_applicable'},
        {id:'2',mode:'library',files:1,state:'completed',label:'Delivered to Venus',music_status:'pending'},
        {id:'3',mode:'library',files:1,state:'completed',label:'Imported into Music',music_status:'imported'},
        {id:'4',mode:'library',files:2,state:'completed',complete:2,local_complete:1,music_status:'hazel'},
    ];
    const h=mini(t,{initial:{issues:[issue],retryable_count:1,history_count:4},reply(r,path){
        if (path!=='/browse') return false;
        r.onload({status:200,responseText:JSON.stringify({jobs:history,more:false})});
        return true;
    }});
    await h.settle(); h.open(); await h.settle();
    assert.match(h.w.document.querySelector('article button').title,/Retry Music import/);
    h.q('[data-view=issues]').click();
    const retry=h.q('[data-issues] article button');
    assert.equal(retry.textContent,'Retry Music import');
    retry.click(); await h.settle();
    assert.deepEqual(h.requests.filter(r=>r.method==='POST').map(r=>[r.url,JSON.parse(r.data)]),
        [[miniProfile.baseURL+'/retry',{id:'work',failure_version:'103'}]]);
    h.q('[data-view=history]').click(); await h.settle();
    assert.deepEqual(Array.from(h.shadow.querySelectorAll('[data-history-jobs] article div'),row=>row.textContent),
        ['Saved to iCloud Drive','Delivered to Venus · Music import pending','Imported into Music','1 to Venus · 1 to iCloud Drive · Hazel']);
});

const undoJob = {id:'delivery',mode:'library',title:'Test EP',state:'completed',label:'Delivered to Venus',
    music_status:'imported',undo_count:1,media_key:'track:123',files:1};
const undoFile = {id:'copy-a',mode:'library',title:'Artist – Track A',music:true,token:'one-use-proof'};
const replyJSON = (r, value) => r.onload({status:200,responseText:JSON.stringify(value)});

async function undoHistory(t, {jobs=[undoJob], files=[undoFile], reply, ...options}={}) {
    const h = mini(t, {initial:{history_count:jobs.length},...options,reply(r,path) {
        if (reply?.(r,path)) return true;
        if (path === '/browse') replyJSON(r,{jobs,more:false});
        else if (path === '/undo/preview') replyJSON(r,{files});
        else return false;
        return true;
    }});
    await h.settle(); h.open(); await h.settle();
    h.q('[data-view=history]').click(); await h.settle();
    t.after(() => {
        assert(!h.shadow.innerHTML.includes(undoFile.token));
        assert(!JSON.stringify(h.storage.writes).includes(undoFile.token));
        assert(h.requests.every(r => !r.url.includes(undoFile.token)));
    });
    return h;
}

test('undo is a quiet History-only control for server-verified Venus jobs, never iCloud or local helpers',async t=>{
    const jobs = [undoJob,...[{undo_count:undefined},{mode:'local'},{local_exception:true},{state:'failed'},
        {label:'Duplicate'},{undo_count:0},{undo_count:'1'},{state:'queued'}].map((variant,i)=>({...undoJob,...variant,id:'j'+i}))];
    const h = await undoHistory(t,{jobs,initial:{jobs:[{...undoJob,state:'queued'}],issues:[undoJob]}});
    assert.equal(h.shadow.querySelectorAll('[data-undo]').length,1);
    const trigger = h.q('[data-history-jobs] [data-undo]');
    assert.match(trigger.getAttribute('aria-label'), /Venus and Apple Music: Test EP/);
    assert.equal(trigger.textContent,'');
    assert(trigger.querySelector('svg'));
    assert(!h.requests.some(r=>r.url.includes('/undo')));
    const old = enhanced(t,{history_count:1},path=>path==='/browse'?{jobs:[undoJob]}:null);
    await old.settle();old.q('[data-view=history]').click();await old.settle();
    assert.equal(old.q('[data-undo]'),null);
});

test('preview names one verified track; cancel, Escape and a detached confirm never send undo',async t=>{
    const h = await undoHistory(t);
    for (const cancel of ['Cancel','Escape','filter','collapse','history']) {
        h.q('[data-undo]').click(); await h.settle();
        const confirm = h.q('[data-undo-confirm]');
        assert.match(h.q('[data-undo-editor]').textContent,/Artist – Track A.*Venus.*Trash.*Apple Music/);
        if (cancel === 'Cancel') h.q('[data-undo-editor] button').click();
        if (cancel === 'Escape') confirm.dispatchEvent(new h.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        if (cancel === 'filter') h.q('[data-search]').dispatchEvent(new h.w.Event('input',{bubbles:true}));
        if (cancel === 'collapse') { h.close(); h.open(); await h.settle(); }
        if (cancel === 'history') h.q('[data-view=queue]').click();
        assert.equal(h.q('[data-undo-editor]'),null);
        confirm.click();
    }
    assert.equal(h.requests.filter(r=>r.url.endsWith('/undo')).length,0);
});

test('an album requires an explicit track selection; double click sends exactly one receipt and refreshes both lists',async t=>{
    const files = [undoFile,{...undoFile,id:'copy-b',title:'B <img src=x>',token:'proof-b'}];
    const jobs = [{...undoJob,files:2,undo_count:2}];
    let commit;
    const h = await undoHistory(t,{jobs,files,reply(r,path){
        if (path === '/undo') { commit = r; return true; }
        if (path === '/downloads') {
            replyJSON(r,{revision:revisionB,downloads:[],destinations:{},removed_keys:['track:123']});return true;
        }
    }});
    h.q('[data-undo]').click(); await h.settle();
    assert.deepEqual(JSON.parse(h.requests.at(-1).data),{id:undoJob.id});
    const picker = h.q('[data-undo-editor] select'), confirm = h.q('[data-undo-confirm]');
    assert.equal(confirm.disabled,true);
    picker.selectedIndex = 2; picker.dispatchEvent(new h.w.Event('change'));
    assert.equal(confirm.disabled,false);
    assert.equal(h.q('[data-undo-editor] img'),null);
    confirm.click();confirm.click();
    assert.deepEqual(JSON.parse(commit.data),{id:undoJob.id,file_id:'copy-b',token:'proof-b'});
    assert.equal(h.requests.filter(r=>r.url.endsWith('/undo')).length,1);
    jobs.length=0;
    h.data.download_revision=revisionB;
    replyJSON(commit,{removed:true,media_key:'track:123',revision:revisionB});
    await h.settle();
    assert.equal(h.q('[data-undo]'),null);
    assert.equal(h.q('[data-history-jobs]').textContent,'No matching downloads.');
    assert.equal(downloadRequests(h).length,1);
    assert.match(h.w.document.querySelector('#tm-beatportdl-status').textContent,/removed from Apple Music/);
});

test('unverified, stale, mixed and malformed previews cannot trigger a removal',async t=>{
    const h = await undoHistory(t,{jobs:[{...undoJob,undo_count:2}],reply:(_,path)=>path==='/undo/preview'});
    for (const files of [[],[null],[{...undoFile,mode:'local'}],[{...undoFile,music:false}],
        [{...undoFile,token:''}],[{...undoFile,title:'x\ny'}],[undoFile,undoFile],
        [undoFile,{...undoFile,id:'other',title:' '+undoFile.title}]]) {
        h.q('[data-undo]').click();replyJSON(h.requests.at(-1),{files});await h.settle();
        assert.equal(h.q('[data-undo-confirm]'),null);
        h.q('[data-undo-editor] button').click();
    }
    h.q('[data-undo]').click();
    const late=h.requests.at(-1);
    h.q('[data-view=settings]').click();
    replyJSON(late,{files:[undoFile]});await h.settle();
    assert.equal(h.q('[data-undo-editor]'),null);
    assert(!h.requests.some(r=>r.url.endsWith('/undo')));
});

test('an uncertain undo never replays or claims success and reconciles server status',async t=>{
    for (const respond of [r=>r.ontimeout(),r=>replyJSON(r,{removed:false}),r=>r.onload({status:409}),
        r=>replyJSON(r,{removed:true}),r=>replyJSON(r,{removed:true,revision:revisionB,media_key:'track:999'})]) {
        const h=await undoHistory(t,{reply(r,path){
            if (path!=='/undo') return false;
            respond(r);return true;
        }});
        h.q('[data-undo]').click();await h.settle();
        h.q('[data-undo-confirm]').click();await h.settle();
        assert.equal(h.requests.filter(r=>r.url.endsWith('/undo')).length,1);
        assert.equal(downloadRequests(h).length,1);
        assert.equal(h.requests.filter(r=>r.url.endsWith('/browse')).length,2);
        assert.equal(h.q('[data-undo-editor]'),null);
        assert.doesNotMatch(h.w.document.querySelector('#tm-beatportdl-status').textContent,/removed from Apple Music/);
    }
});

test('undo invalidates an older in-flight download read and preserves zero-route legacy entries',async t=>{
    const stamp=Date.now();
    const h=await undoHistory(t,{initial:{download_revision:revisionA,history_count:1},reply(r,path){
        if (path==='/downloads') return true;
        if (path!=='/undo') return false;
        h.data.download_revision=revisionB;
        replyJSON(r,{removed:true,media_key:'track:123',revision:revisionB});return true;
    }});
    h.q('[data-undo]').click();await h.settle();
    h.q('[data-undo-confirm]').click();await h.settle();
    const icon=h.w.document.querySelector('article button');
    replyJSON(downloadRequests(h)[0],{revision:revisionA,downloads:[['track:123',stamp]],destinations:{'track:123':2},removed_keys:[]});
    await h.settle();
    assert.equal(icon.dataset.saved,'');
    assert.equal(downloadRequests(h).length,2);
    replyJSON(downloadRequests(h)[1],{revision:revisionB,downloads:[['track:456',stamp],['track:123',stamp]],
        destinations:{'track:456':0,'track:123':1},removed_keys:[]});
    await h.settle();assert.equal(icon.dataset.saved,'iCloud Drive');
});

test('a confirmed undo in another tab retires an open preview without polling idle panels',async t=>{
    const jobs=[undoJob], storage=sharedStorage();
    const options={storage,jobs,initial:{download_revision:revisionA,history_count:1},reply(r,path){
        if (path==='/downloads') {
            replyJSON(r,{revision:jobs.length ? revisionA : revisionB,downloads:[],removed_keys:jobs.length ? [] : ['track:123']});
            return true;
        }
        if (path!=='/undo') return false;
        jobs.length=0;
        for (const tab of [a,b]) tab.data.download_revision=revisionB;
        replyJSON(r,{removed:true,media_key:'track:123',revision:revisionB});return true;
    }};
    const a=await undoHistory(t,options),b=await undoHistory(t,options),idle=mini(t,{storage});
    await idle.settle();storage.flush();
    const reads=idle.requests.length;
    for (const tab of [a,b]) { tab.q('[data-undo]').click();await tab.settle(); }
    const stale=b.q('[data-undo-confirm]');
    a.q('[data-undo-confirm]').click();await a.settle();storage.flush();await b.settle();
    assert.equal(b.q('[data-undo-editor]'),null);
    assert.equal(b.q('[data-undo]'),null);
    stale.click();assert(!b.requests.some(r=>r.url.endsWith('/undo')));
    assert.equal(idle.requests.length,reads);
});

test('Mac mini preserves old duplicate warnings without treating local copies as iCloud saves',async t=>{
    const stamp=Date.now(), revision='c'.repeat(64);
    const storage=sharedStorage({'beatport.downloaded.v1.track:123':stamp,'beatport.destinations.v1.track:123':1,
        'beatport.downloadRevision.v1':revision});
    const h=mini(t,{storage,reply(r,path){
        if(path!=='/downloads') return false;
        r.onload({status:200,responseText:JSON.stringify({downloads:[['track:123',stamp]],destinations:{'track:123':1},revision})});
        return true;
    }});
    await h.settle();
    const icon=h.w.document.querySelector('article button');
    assert.match(icon.title,/Downloaded/);
    assert.equal(icon.dataset.saved,'');
    let prompts=0;
    h.w.confirm=()=>{prompts++;return false;};
    icon.click(); assert.equal(prompts,1);
    h.data.download_revision=revision;
    h.open(); await h.settle();
    assert.equal(icon.dataset.saved,'iCloud Drive');
    h.q('[data-route=local]').click();
    icon.click(); assert.equal(prompts,2);
    assert(h.requests.every(r=>r.method==='GET'));
});

function enhanced(t,initial={},respond=()=>null,storage=sharedStorage()) {
    const h=setup(t,storage);
    const data={panel_version:2,active:false,paused:false,jobs:[],issues:[],...initial};
    const original=h.w.GM_xmlhttpRequest;
    h.w.GM_xmlhttpRequest=r=>{
        const route=new URL(r.url).pathname;
        const reply=respond(route,r) ?? (r.method==='GET' && ['/jobs','/summary'].includes(route) ? data : null);
        if (!reply) return original(r);
        h.requests.push(r);
        r.onload({status:200,responseText:JSON.stringify(reply)});
    };
    h.open();
    return {...h,data};
}

test('older loaders keep queue access with a manual menu hint instead of a dead core button', async t=>{
    const h=enhanced(t);
    await h.settle();
    assert.equal(h.q('[data-check-core]').hidden,true);
    assert.match(h.q('[data-core-status]').textContent,/Tampermonkey/);
});

test('a resolved History failure cannot retry again while the replacement page is outstanding',async t=>{
    const job={...trackJob('library','failed','work'),error:'failed',failure_version:'101'};
    const h=enhanced(t,{issues:[job],retryable_count:1,history_count:1},p=>p==='/browse'?{jobs:[job],more:false}:null);
    await h.settle();
    h.q('[data-view=history]').click(); await h.settle();
    const later=[],send=h.w.GM_xmlhttpRequest;
    h.w.GM_xmlhttpRequest=r=>r.url.endsWith('/browse')?later.push(r):send(r);
    const retry=h.q('[data-history-jobs] button');
    Object.assign(h.data,{jobs:[trackJob('library','queued','work')],current_count:1,issues:[],retryable_count:0,history_count:0});
    retry.click(); await h.settle();
    assert.equal(later.length,1);
    retry.click(); await h.settle();
    assert.deepEqual(h.requests.filter(r=>r.url.endsWith('/retry')).map(r=>JSON.parse(r.data)),[{id:'work',failure_version:'101'}]);
    later[0].onload({status:200,responseText:'{"jobs":[],"more":false}'});
    await h.settle(); assert(!retry.isConnected);
});

test('failure versions bind retries to the displayed issue, including menu and bulk retries',async t=>{
    const job={...trackJob('library','failed','work'),error:'failed',failure_version:'103'};
    const h=enhanced(t,{issues:[job],retryable_count:1,issues_revision:'c'.repeat(64)});
    await h.settle();h.w.confirm=()=>true;
    const choice=onceMenu(h,'library');
    job.failure_version='104'; h.data.issues_revision='d'.repeat(64);
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));await h.settle();
    choice.click();await h.settle();
    assert.equal(actionPosts(h).length,0);
    h.w.document.querySelector('article button').click();await h.settle();
    h.q('[data-view=issues]').click(); h.q('[data-retry-failed]').click(); await h.settle();
    assert.deepEqual(actionPosts(h).map(r=>JSON.parse(r.data)),[{id:'work',failure_version:'104'},{issues_revision:'d'.repeat(64)}]);
});

test('progress churn coalesces behind a slow page without starving it or reviving it after navigation',async t=>{
    const job={...trackJob('library','downloading','work'),title:'First'};
    const h=enhanced(t,{current_count:61,jobs:[job],active:true},p=>p==='/browse'?{jobs:[job],more:true}:null);
    await h.settle();
    const pending=[],send=h.w.GM_xmlhttpRequest;
    h.w.GM_xmlhttpRequest=r=>r.url.endsWith('/browse')?pending.push(r):send(r);
    h.q('[data-next]').click(); await h.settle();
    for(let i=1;i<=4;i++){
        job.detail=i+' loaded';
        h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));await h.settle();
    }
    assert.equal(pending.length,1);
    const reply=(r,title)=>r.onload({status:200,responseText:JSON.stringify({jobs:[{...job,id:'31',title}],more:true})});
    reply(pending[0],'Second page'); await h.settle();
    assert.equal(h.q('[data-page]').textContent,'Page 2');
    assert.equal(h.q('[data-jobs] strong').textContent,'Second page');
    assert.equal(pending.length,2);
    h.q('[data-view=history]').click();await h.settle();
    reply(pending[2],'History'); reply(pending[1],'Obsolete'); await h.settle();
    assert.equal(h.q('[data-history-jobs] strong').textContent,'History');
    assert.equal(h.q('[data-jobs] strong').textContent,'Second page');
});

test('mixed album counts and cross-tab Venus delivery update independent of Beatport links',async t=>{
    const storage=sharedStorage();
    const mixed={id:'album',title:'Album',mode:'library',files:2,complete:2,local_complete:1,state:'completed'};
    const local={id:'song',title:'Song',mode:'local',state:'completed',can_send:true,media_key:'track:999'};
    const h=enhanced(t,{history_count:2},p=>p==='/browse'?{jobs:[mixed,local],more:false}:null,storage);
    await h.settle(); h.q('[data-view=history]').click(); await h.settle();
    assert.equal(h.q('[data-history-jobs] article div').textContent,'1 to Venus · 1 local');
    const send=h.q('[data-history-jobs] button');
    assert.equal(send.hidden,false);
    const tab=setup(t,storage);
    tab.w.GM_setValue('beatport.destinations.v1.track:999',3);storage.flush();
    assert.equal(send.hidden,true);
    send.click();await h.settle();
    assert(!h.requests.some(r=>r.url.endsWith('/send-to-venus')));
});

test('a zero-add result is not marked submitted or misreported as queued',async t=>{
    const storage=sharedStorage();
    const h=enhanced(t,{},(path,r)=>path==='/jobs' && r.method==='POST'
        ? {accepted:true,added:0,outcomes:{'track:123':'saved'}} : null,storage);
    await h.settle();
    const button=h.w.document.querySelector('article button');
    button.click(); await h.settle();
    assert.match(h.w.document.body.parentElement.textContent,/Already saved · Venus/);
    assert.equal(button.disabled,false);
    assert.doesNotMatch(button.title,/Submitted/);
    assert(!storage.writes.some(change=>change.key.includes('submission.v1.track:123')));
});

test('compact queue keeps keyboard focus, lists archived issues, and loads history only when requested',async t=>{
    const failed={id:'1'.repeat(32),media_key:'track:123',title:'Timed out',updated:Date.now()/1000+2,state:'failed',mode:'local',label:'Needs attention'};
    const h=enhanced(t,{active:true,issues:[failed],retryable_count:1,history_count:0},p=>p==='/browse'?{jobs:[],more:false}:null);
    await h.settle();
    assert.equal(h.q('[data-issue-count]').textContent,'1');
    assert.equal(h.w.document.querySelector('article button').textContent,'!');
    h.q('[data-view=issues]').click();
    const retry=h.q('[data-issues] button');retry.focus();
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));await h.settle();
    assert.equal(h.shadow.activeElement,retry);
    assert.equal(h.requests.filter(r=>r.url.endsWith('/browse')).length,0);
    h.q('[data-view=history]').click();await h.settle();
    assert.equal(h.requests.filter(r=>r.url.endsWith('/browse')).length,1);
    h.close();
    assert(!h.q('[data-toggle]').classList.contains('needs-attention'));
    assert.equal(h.q('[data-toggle]').dataset.destination,'Venus');
});

test('destination override queues only that track locally and does not switch the preference',async t=>{
    const storage=sharedStorage();
    const h=enhanced(t,{},()=>null,storage);await h.settle();
    const icon=h.w.document.querySelector('article button');
    icon.dispatchEvent(new h.w.MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
    assert.equal(h.q('[data-once]').hidden,false);
    h.q('[data-target=local]').click();await h.settle();
    const post=h.requests.find(r=>r.method==='POST'&&r.url.endsWith('/jobs'));
    assert.equal(JSON.parse(post.data).mode,'local');
    assert.equal(h.w.BEATPORTDL_CONFIG.localOnly,false);
    h.q('[data-route=local]').click();assert.equal(h.q('[data-toggle]').dataset.destination,'Local only');
    h.q('[data-side]').click();
    assert.equal(storage.get('beatport.panelSide.v1'),'left');
    const other=setup(t,storage);
    assert.equal(other.w.document.getElementById('tm-beatportdl-queue').style.left,'8px');
});

function onceMenu(h, mode) {
    const icon = h.w.document.querySelector('article button');
    icon.dispatchEvent(new h.w.MouseEvent('contextmenu', {bubbles:true,cancelable:true}));
    assert.equal(h.q('[data-once]').hidden, false);
    return h.q('[data-target=' + mode + ']');
}

test('one-time Venus retries a prepared transfer by ID before any repeat-download prompt', async t => {
    const transfer = {...trackJob('library','waiting_venus','prepared'), error:'offline'};
    const storage = sharedStorage({'beatport.downloaded.v1.track:123':Date.now(),'beatport.destinations.v1.track:123':2});
    const h = enhanced(t, {jobs:[trackJob('local','downloading','active'),transfer],issues:[transfer]},()=>null,storage);
    await h.settle();
    h.w.BEATPORTDL_CONFIG.setLocalOnly(true);
    const prompts = [];
    h.w.confirm = message => { prompts.push(message); return prompts.length === 2; };
    const button = onceMenu(h,'library');
    button.click();
    await h.settle();
    assert.equal(actionPosts(h).length,0);
    onceMenu(h,'library').click();
    await h.settle();
    assert.deepEqual(prompts, Array(2).fill('Retry transfer · Venus?'));
    assert.equal(button.textContent,'Retry transfer · Venus');
    assert.deepEqual(actionPosts(h).map(r=>[new URL(r.url).pathname,JSON.parse(r.data)]),[['/retry',{id:transfer.id}]]);
    assert.equal(h.w.BEATPORTDL_CONFIG.localOnly,true);
});

test('one-time retries choose only the requested route, including a failed copy after disconnection', async t => {
    const local = trackJob('local','failed','local');
    const copy = trackJob('library','failed','copy',2);
    const h = enhanced(t,{issues:[local,trackJob('library','failed','older'),copy]});
    await h.settle();
    const restore = failQueueRequests(h);
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
    await h.settle();
    restore();
    h.w.confirm = () => true;
    for (const mode of ['local','library']) {
        onceMenu(h,mode).click();
        await h.settle();
    }
    assert.deepEqual(actionPosts(h).map(r=>[new URL(r.url).pathname,JSON.parse(r.data)]),
        [['/retry',{id:local.id}],['/retry',{id:copy.id}]]);
    assert.equal(h.w.BEATPORTDL_CONFIG.localOnly,false);
});

test('one-time active choices show status without submitting or retrying another route', async t => {
    const h = enhanced(t,{active_overflow:[trackJob('local','queued','active')],issues:[trackJob('library','failed','other')]});
    await h.settle();
    h.w.confirm = () => assert.fail('unexpected confirmation');
    const button = onceMenu(h,'local');
    button.click();
    await h.settle();
    assert.equal(actionPosts(h).length,0);
    assert.equal(button.textContent,'Queued · Local only');
    assert.match(h.w.document.documentElement.textContent,/Queued · Local only/);
});

test('a disconnected active route is last-known, not a live status or a new submission', async t => {
    const h = enhanced(t,{jobs:[trackJob('library','downloading','live')],issues:[trackJob('local','failed','other')]});
    await h.settle();
    const icon = h.w.document.querySelector('article button');
    const button = onceMenu(h,'library');
    const restore = failQueueRequests(h);
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
    await h.settle();
    restore();
    h.w.confirm = () => assert.fail('a stale active status should not prompt for another job');
    assert.match(icon.title,/Last known: Downloading · Venus/);
    assert.equal(button.textContent,'Last known: Downloading · Venus');
    button.click();
    assert.match(h.w.document.getElementById('tm-beatportdl-status').textContent,/Last known: Downloading · Venus.*reconnect/);
    icon.click();
    await h.settle();
    assert.equal(actionPosts(h).length,0);
    assert.equal(h.downloads.length,0);
    assert.equal(onceMenu(h,'local').textContent,'Retry download · Local only');
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
    await h.settle();
    assert.match(icon.title,/^Downloading · Venus/);
    assert.equal(button.textContent,'Downloading · Venus');
});

test('stale retry feedback refreshes the original route without resubmitting', async t => {
    const h = enhanced(t,{issues:[trackJob('library','failed','mine')]}, path => {
        if (path !== '/retry') return;
        h.data.issues = [];
        h.data.jobs = [trackJob('library','queued','mine')];
        return {accepted:false};
    });
    await h.settle();
    h.w.confirm = () => true;
    onceMenu(h,'library').click();
    await h.settle();
    assert.equal(actionPosts(h).length,1);
    assert.equal(onceMenu(h,'library').textContent,'Queued · Venus');
    assert.match(h.w.document.getElementById('tm-beatportdl-status')?.textContent || '',/no longer needs retry/i);
});

test('retry clicks share a pending job guard across controls but not destinations', async t => {
    const h = setup(t,sharedStorage(),{deferActions:true});
    h.setSnapshot({jobs:[trackJob('library','failed','a'),trackJob('local','failed','b')]});
    h.open(); await h.settle();
    let prompts = 0;
    h.w.confirm = () => { prompts++; return true; };
    const icon = h.w.document.querySelector('article button');
    icon.click();
    onceMenu(h,'library').click();
    onceMenu(h,'local').click();
    await h.settle();
    const ids = () => actionPosts(h).map(request => JSON.parse(request.data).id);
    assert.deepEqual(ids(),['a','b']);
    assert.equal(prompts,2);
    await respondAction(h,0,503);
    icon.click();
    await h.settle();
    assert.deepEqual(ids(),['a','b','a']);
    await respondAction(h,1);
    await respondAction(h,2);
});

test('retry-all and targeted retries never prompt over each other', async t => {
    const h = setup(t,sharedStorage(),{deferActions:true});
    h.setSnapshot({retryable_count:1,jobs:[trackJob('local','failed','one')]});
    h.open(); await h.settle();
    let prompts = 0;
    h.w.confirm = () => { prompts++; return true; };
    const all = h.q('[data-retry-failed]');
    onceMenu(h,'local').click();
    all.click();
    await h.settle();
    assert.equal(prompts,1);
    await respondAction(h,0);
    all.click();
    onceMenu(h,'local').click();
    all.click();
    await h.settle();
    assert.equal(prompts,2);
    assert.deepEqual(actionPosts(h).map(r=>new URL(r.url).pathname),['/retry','/retry-failed']);
    actionPosts(h)[1].onload({status:200,responseText:'{"accepted":false}'});
    await h.settle();
    assert.match(h.w.document.getElementById('tm-beatportdl-status').textContent,/No failed jobs left/);
});

test('an open menu never revives outdated status after reconnect', async t => {
    const h = enhanced(t,{jobs:[trackJob('local','queued','old')]});
    await h.settle();
    const button = onceMenu(h,'local');
    const restore = failQueueRequests(h);
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
    await h.settle();
    restore();
    h.data.jobs = [];
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
    await h.settle();
    assert.match(button.textContent,/Job changed/);
    button.click();
    await h.settle();
    assert.equal(actionPosts(h).length,0);
    assert.equal(onceMenu(h,'local').textContent,'Download locally');
});

test('one-time new destination never inherits a failure from the other route', async t => {
    const h = enhanced(t,{issues:[trackJob('library','failed','other')]});
    await h.settle();
    h.w.confirm = () => assert.fail('unexpected confirmation');
    onceMenu(h,'local').click();
    await h.settle();
    assert.deepEqual(actionPosts(h).map(r=>[new URL(r.url).pathname,JSON.parse(r.data).mode]),[['/jobs','local']]);
    assert.equal(h.w.BEATPORTDL_CONFIG.localOnly,false);
});

test('one-time stale menu cannot replace a retry with a new download or a different job', async t => {
    const h = enhanced(t,{issues:[trackJob('library','failed','old')]});
    await h.settle();
    h.w.confirm = () => true;
    for (const issues of [[trackJob('library','failed','new')],[]]) {
        const button = onceMenu(h,'library');
        h.data.issues = issues;
        h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
        await h.settle();
        button.click();
        await h.settle();
    }
    assert.equal(actionPosts(h).length,0);
    assert.equal(onceMenu(h,'library').textContent,'Download to Venus');
});

test('manually pasted catalogs always require confirmation even with the legacy icon prompt disabled',async t=>{
    const h=enhanced(t,{},(path,r)=>path==='/jobs'&&r.method==='POST'?{added:2}:null);
    await h.settle();
    h.w.BEATPORTDL_CONFIG.confirmLargeJobs=false;
    const urls=['https://www.beatport.com/artist/example/1','https://www.beatport.com/label/example/2'];
    h.q('[data-links]').value=urls.join('\n');
    let prompts=0;
    h.w.confirm=message=>{assert.match(message,/entire catalogs/);return ++prompts===2;};
    const submissions=()=>h.requests.filter(r=>r.method==='POST'&&r.url.endsWith('/jobs'));
    h.q('[data-add]').click();await h.settle();
    assert.equal(submissions().length,0);
    h.q('[data-add]').click();await h.settle();
    assert.deepEqual(submissions().map(r=>JSON.parse(r.data).urls),[urls]);
});

test('batch counts distinct media, saved items, duplicates and rejected lines',async t=>{
    const h=enhanced(t,{},(path,r)=>path==='/jobs'&&r.method==='POST'
        ? {added:1,outcomes:{'track:123':'queued','track:456':'saved'}}:null);
    await h.settle();h.w.confirm=()=>true;
    h.q('[data-links]').value=['https://www.beatport.com/track/name/123?x=1','https://beatport.com/track/other/123','oops','https://www.beatport.com/track/two/456'].join('\n');
    h.q('[data-add]').click();await h.settle();
    assert.equal(h.q('[data-batch-result]').textContent,'1 queued · 1 already saved · 1 duplicate · 1 invalid');
    assert.equal(h.q('[data-links]').value,'oops');
    assert.equal(JSON.parse(h.requests.find(r=>r.method==='POST'&&r.url.endsWith('/jobs')).data).urls.length,2);
});

test('verified destinations survive sleep and change without erasing the checkmark',async t=>{
    const storage=sharedStorage();
    let revision=revisionA;
    const h=enhanced(t,{download_revision:revisionA},p=>p==='/downloads'
        ? {revision,downloads:[['track:123',Date.now()]],destinations:{'track:123':revision===revisionA?1:2}} : null,storage);
    await h.settle();
    const offline=setup(t,storage);
    assert.equal(offline.w.document.querySelector('article button').textContent,'✓ᴸ');
    assert.equal(h.w.document.querySelector('article button').dataset.saved,'Local only');
    revision=revisionB;
    h.data.download_revision=revisionB;
    h.close(); h.open(); await h.settle();
    assert.equal(h.w.document.querySelector('article button').dataset.saved,'Local and Venus');
    assert.equal(h.w.document.querySelector('article button').textContent,'✓');
});

test('failed icon retries its original job without changing the default',async t=>{
    const issue={id:'9'.repeat(32),media_key:'track:123',mode:'local',state:'failed',error:'Timed out'};
    const h=enhanced(t,{issues:[issue]}); await h.settle();
    h.w.confirm=message=>message.includes('Local only');
    h.w.document.querySelector('article button').click(); await h.settle();
    assert.deepEqual(JSON.parse(h.requests.find(r=>r.url.endsWith('/retry')).data),{id:issue.id});
    assert(!h.requests.some(r=>r.method==='POST'&&r.url.endsWith('/jobs')));
});

for (const mode of ['local', 'library']) {
    for (const first of ['local', 'library']) {
        test(`dual failures retry ${mode} with ${first} first, even after reordering`, async t => {
            const local = {id:'local-job', media_key:'track:123', mode:'local', state:'failed', error:'Timed out'};
            const venus = {...local, id:'venus-job', mode:'library'};
            const rows = first === 'local' ? [local, venus] : [venus, local];
            const h = enhanced(t, {jobs:rows, issues:rows});
            await h.settle();
            h.q('[data-route=' + mode + ']').click();
            const icon = h.w.document.querySelector('article button');
            const prompts = [];
            h.w.confirm = message => { prompts.push(message); return prompts.length === 2; };
            icon.click();
            h.data.jobs = [];
            h.data.issues = [...rows].reverse();
            h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
            await h.settle();
            icon.click();
            await h.settle();
            const label = 'Retry download · ' + (mode === 'local' ? 'Local only' : 'Venus');
            assert.deepEqual(prompts, [label + '?', label + '?']);
            assert.ok(icon.title.startsWith(label));
            assert.equal(icon.getAttribute('aria-label'), icon.title);
            assert.deepEqual(actionPosts(h).map(r => [new URL(r.url).pathname, JSON.parse(r.data)]),
                [['/retry', {id:mode === 'local' ? local.id : venus.id}]]);
        });
    }
}

function trackJob(mode, state, id, updated = 1) {
    return {id, mode, state, updated, media_key:'track:123', title:'Example'};
}

for (const mode of ['local', 'library']) {
    for (const state of ['queued', 'downloading', 'processing']) {
        test(`${mode} ${state} never hides the other destination's retry after reordering`, async t => {
            const active = trackJob(mode, state, 'active');
            const failed = trackJob(mode === 'local' ? 'library' : 'local', 'failed', 'failure');
            const h = enhanced(t, {jobs:[active, failed], issues:[failed]});
            await h.settle();
            const icon = h.w.document.querySelector('article button');
            const route = mode === 'local' ? 'Venus' : 'Local only';
            const prompts = [];
            h.w.confirm = msg => { prompts.push(msg); return true; };
            for (const jobs of [[active, failed], [failed, active]]) {
                h.data.jobs = jobs;
                h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
                await h.settle();
                h.q('[data-route=' + mode + ']').click();
                assert.equal(icon.dataset.job, state);
                assert.ok(icon.title.includes(route + ': Failed'));
                icon.click();
                await h.settle();
                h.q('[data-route=' + failed.mode + ']').click();
                assert.equal(icon.textContent, '!');
                assert.ok(icon.title.startsWith('Retry download · ' + route));
                assert.equal(icon.title, icon.getAttribute('aria-label'));
                icon.click();
                await h.settle();
            }
            assert.deepEqual(prompts, Array(2).fill('Retry download · ' + route + '?'));
            assert.deepEqual(actionPosts(h).map(r => [new URL(r.url).pathname, JSON.parse(r.data)]),
                Array(2).fill(['/retry', {id:failed.id}]));
        });
    }
}

test('each route uses the latest failure and stable ID ties, not row order', async t => {
    const other = trackJob('local', 'failed', 'local');
    const old = trackJob('library', 'failed', 'z', 1);
    const recent = trackJob('library', 'failed', 'a', 2);
    const transfer = {...trackJob('library', 'waiting_venus', 'b', 2), error:'Transfer failed'};
    const h = enhanced(t, {jobs:[old], issues:[other, old, recent, transfer]});
    await h.settle();
    const icon = h.w.document.querySelector('article button');
    h.w.confirm = () => true;
    for (const rows of [[old, recent, transfer], [transfer, recent, old], [{...recent,updated:3}, transfer]]) {
        h.data.issues = [other, ...rows];
        h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
        await h.settle();
        icon.click();
        await h.settle();
    }
    assert.deepEqual(actionPosts(h).map(r => JSON.parse(r.data).id), ['b','b','a']);
    assert.match(icon.title, /^Retry download · Venus/);
});

test('moving a job past the preview keeps both routes, even with cached Issues', async t => {
    const active = trackJob('local', 'queued', 'active');
    const transfer = {...trackJob('library', 'waiting_venus', 'transfer'), error:'Transfer failed'};
    const rows = Array.from({length:60}, (_,i) => ({...active,id:String(i),media_key:'track:' + i}));
    const h = enhanced(t, {current_count:62, jobs:[...rows.slice(0,59), active],
        issues_revision:'a'.repeat(64), issues:[transfer]}, path => path === '/browse' ? {jobs:[],more:false} : null);
    await h.settle();
    const icon = h.w.document.querySelector('article button');
    h.w.BEATPORTDL_CONFIG.setLocalOnly(true);
    assert.equal(icon.textContent,'◷');
    delete h.data.issues;
    h.data.jobs = rows;
    h.data.active_overflow = [{media_key:active.media_key, mode:active.mode, state:active.state}];
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
    await h.settle();
    assert.equal(icon.textContent,'◷');
    assert.match(icon.title, /Venus: Failed/);
    h.w.BEATPORTDL_CONFIG.setLocalOnly(false);
    assert.match(icon.title, /^Retry transfer · Venus/);
    h.w.confirm = () => true;
    icon.click();
    await h.settle();
    assert.deepEqual(h.requests.filter(r => r.url.endsWith('/retry')).map(r => JSON.parse(r.data)), [{id:transfer.id}]);
    delete h.data.active_overflow;
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
    await h.settle();
    h.w.BEATPORTDL_CONFIG.setLocalOnly(true);
    assert.match(icon.title, /^Retry transfer · Venus/);
    assert.doesNotMatch(icon.title, /Local only: Queued/);
});

test('dual failures follow destination changes offline and fall back to the remaining failure', async t => {
    const local = {id:'local-job', media_key:'track:123', mode:'local', state:'failed', error:'Timed out'};
    const transfer = {...local, id:'transfer', mode:'library', state:'waiting_venus'};
    const h = enhanced(t, {jobs:[transfer], issues:[local, transfer]});
    await h.settle();
    const icon = h.w.document.querySelector('article button');
    assert.match(icon.title, /^Retry transfer · Venus/);
    const restore = failQueueRequests(h);
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
    await h.settle();
    h.w.BEATPORTDL_CONFIG.setLocalOnly(true);
    assert.match(icon.title, /^Retry download · Local only/);
    h.w.BEATPORTDL_CONFIG.setLocalOnly(false);
    assert.match(icon.title, /^Retry transfer · Venus/);
    restore();
    h.data.jobs = [];
    h.data.issues = [local];
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
    await h.settle();
    assert.match(icon.title, /^Retry download · Local only/);
    assert.equal(h.w.BEATPORTDL_CONFIG.localOnly, false);
});

for (const state of ['failed','waiting_venus']) {
    test(`failed icon retains its original ${state} retry target after a status outage`, async t => {
        const issue = {id:'original',media_key:'track:123',mode:'local',state,error:'Fixture failure'};
        const h = enhanced(t, {issues:[issue]});
        await h.settle();
        const restore = failQueueRequests(h);
        h.w.document.dispatchEvent(new h.w.Event('visibilitychange')); await h.settle();
        restore();
        const icon = h.w.document.querySelector('article button');
        assert.equal(icon.textContent, '!');
        let prompt;
        h.w.confirm = message => { prompt = message; return true; };
        icon.click(); await h.settle();
        assert.equal(prompt, (state === 'failed' ? 'Retry download' : 'Retry transfer') + ' · Local only?');
        assert.deepEqual(actionPosts(h).map(r => [new URL(r.url).pathname, JSON.parse(r.data)]), [['/retry',{id:issue.id}]]);
        assert.equal(h.w.BEATPORTDL_CONFIG.localOnly,false);
    });
}

test('history search is paged and ignores late responses when changing views',async t=>{
    const h=enhanced(t,{history_count:45},path=>path==='/browse'?{jobs:[{id:'x',title:'First',state:'completed'}],more:true}:null);
    await h.settle();const clock=queueClock(h);
    h.q('[data-view=history]').click();await h.settle();
    assert.equal(h.q('[data-pages]').hidden,false);
    h.q('[data-next]').click();await h.settle();
    assert.equal(JSON.parse(h.requests.at(-1).data).offset,30);
    const search=h.q('[data-search]'); search.value='test';
    h.q('[data-filter]').value='local'; h.q('[data-archive]').checked=true;
    h.q('[data-from]').value='2026-11-09';h.q('[data-until]').value='2026-11-09';
    let pending;
    h.w.GM_xmlhttpRequest=request=>{pending=request;};
    search.dispatchEvent(new h.w.Event('input',{bubbles:true}));
    await clock.tick(200);
    const body=JSON.parse(pending.data);
    assert.equal(body.query,'test');assert.equal(body.mode,'local');assert.equal(body.offset,0);
    assert.equal(body.archive,true);assert(body.until>body.from);
    h.q('[data-view=queue]').click();
    pending.onload({status:200,responseText:JSON.stringify({jobs:[{title:'Late history'}]})});
    await h.settle();assert.doesNotMatch(h.q('[data-history-jobs]').textContent,/Late history/);
});

test('a 61-job Queue pages independently of History and preserves its filters on return', async t => {
    const jobs = Array.from({length:61}, (_,i) => ({
        id:String(i), title:'Queued ' + i, state:'queued', mode:i % 2 ? 'local' : 'library'
    }));
    const bodies = [];
    const h = enhanced(t, {current_count:jobs.length, history_count:1}, (path, request) => {
        if (path !== '/browse') return;
        const body = JSON.parse(request.data);
        bodies.push(body);
        if (body.view === 'history') return {jobs:[{id:'old', title:'Remix', state:'completed', mode:'local'}], more:false};
        return {jobs:jobs.slice(body.offset, body.offset + 30), more:body.offset + 30 < jobs.length};
    }, sharedStorage({[LAUNCHD_MODE]:'launchd'}));
    await h.settle();
    const clock = queueClock(h);
    const unfiltered = {view:'queue', offset:0, query:'', mode:'', from:0, until:0, archive:false};
    assert.deepEqual(bodies.at(-1), unfiltered);

    h.q('[data-view=history]').click(); await h.settle();
    const search = h.q('[data-search]');
    search.value = '  Remix  ';
    h.q('[data-filter]').value = 'local';
    h.q('[data-from]').value = '2026-11-01';
    h.q('[data-until]').value = '2026-11-02';
    h.q('[data-archive]').checked = true;
    search.dispatchEvent(new h.w.Event('input', {bubbles:true}));
    await clock.tick(200);
    const filtered = {view:'history', offset:0, query:'Remix', mode:'local', archive:true,
        from:new Date(2026,10,1).getTime()/1000, until:new Date(2026,10,3).getTime()/1000};
    assert.deepEqual(bodies.at(-1), filtered);

    h.q('[data-view=queue]').click(); await h.settle();
    assert.deepEqual(bodies.at(-1), unfiltered);
    for (const offset of [30, 60]) {
        h.q('[data-next]').click(); await h.settle();
        assert.deepEqual(bodies.at(-1), {...unfiltered, offset});
    }
    assert.equal(h.q('[data-jobs] strong').textContent, 'Queued 60');
    assert.equal(h.q('[data-next]').disabled, true);
    h.q('[data-previous]').click(); await h.settle();
    assert.deepEqual(bodies.at(-1), {...unfiltered, offset:30});

    h.q('[data-view=history]').click(); await h.settle();
    assert.deepEqual(bodies.at(-1), filtered);
    assert.equal(search.value, '  Remix  ');
    assert.equal(h.w.BEATPORTDL_CONFIG.localOnly, false);
    assert(h.requests.every(r => new URL(r.url).port === '17854'));
    assert.equal(h.downloads.length, 0);
});

test('a Queue growing past 60 ignores a pending History search and its late response', async t => {
    const h = enhanced(t, {current_count:60}, path => path === '/browse' ? {jobs:[], more:false} : null);
    await h.settle();
    const clock = queueClock(h);
    assert(!h.requests.some(r => r.url.endsWith('/browse')));
    h.q('[data-view=history]').click(); await h.settle();
    const pending = [];
    const respond = h.w.GM_xmlhttpRequest;
    h.w.GM_xmlhttpRequest = r => r.url.endsWith('/browse') ? pending.push(r) : respond(r);
    const search = h.q('[data-search]');
    search.value = 'Old track';
    search.dispatchEvent(new h.w.Event('input', {bubbles:true}));
    await clock.tick(200);
    h.q('[data-view=queue]').click(); await h.settle();
    assert.equal(pending.length, 1, '60 current jobs still use the summary');
    h.data.current_count = 61;
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange')); await h.settle();
    assert.equal(pending.length, 2);
    const [history, queue] = pending;
    assert.equal(JSON.parse(history.data).query, 'Old track');
    assert.equal(JSON.parse(queue.data).query, '');
    queue.onload({status:200, responseText:JSON.stringify({jobs:[{id:'new', title:'Current', state:'queued'}], more:true})});
    await h.settle();
    history.onload({status:200, responseText:JSON.stringify({jobs:[{id:'old', title:'Old track', state:'completed'}], more:false})});
    await h.settle();
    assert.equal(h.q('[data-jobs] strong').textContent, 'Current');
    assert.equal(h.q('[data-pages]').hidden, false);
    assert.equal(h.q('[data-next]').disabled, false);
    assert.doesNotMatch(h.q('[data-history-jobs]').textContent, /Old track/);
});

test('a legacy helper still shows a large Queue and recent History without browsing', async t => {
    const h = setup(t);
    h.setSnapshot({current_count:61, jobs:[
        {id:'one', title:'Current', state:'queued', mode:'library'},
        {id:'old', title:'Previous', state:'completed', mode:'local'}
    ]});
    h.open(); await h.settle();
    assert.match(h.q('[data-jobs]').textContent, /Showing 1 of 61 current jobs/);
    assert.match(h.q('[data-history-jobs]').textContent, /Previous/);
    assert.equal(h.q('[data-filters]').hidden, true);
    assertQueueReadsOnly(h);
});

// Changing .open and dispatching an event by hand bypasses summary activation
// and can leave a second toggle queued after the assertion.
async function clickSummary(details) {
    const wasOpen = details.open;
    const toggled = once(details, 'toggle', {signal: AbortSignal.timeout(2000)});
    details.querySelector('summary').click();
    await toggled;
    assert.equal(details.open, !wasOpen);
}

test('Transfer stays available across paginated queues even when all prepared files are off page',async t=>{
    const jobs=Array.from({length:60},(_,i)=>({id:String(i),title:'Track '+i,state:'queued'}));
    const h=enhanced(t,{current_count:61,jobs,waiting_count:1,venus:true},
        route=>route==='/browse'?{jobs:jobs.slice(0,30),more:true}:null);
    await h.settle();
    assert.equal(h.q('[data-transfer]').hidden,false);
    h.q('[data-next]').click();await h.settle();
    assert.equal(h.q('[data-transfer]').hidden,false);
    h.data.paused=true;
    h.q('[data-transfer]').click();await h.settle();
    assert.equal(h.requests.filter(r=>r.url.endsWith('/connect')).length,1);
    assert.equal(h.q('[data-transfer]').hidden,true);
});

test('revision-aware compact polling keeps issues until the helper reports a change',async t=>{
    const revision='a'.repeat(64);
    let changed=false;
    const h=enhanced(t,{issues:[failure('pending',100)],issues_revision:revision,retryable_count:1},(path,r)=>{
        if(path!=='/summary') return null;
        assert.equal(r.headers['X-Beatport-Issues'],revision);
        return {panel_version:2,jobs:[],issues_revision:changed?'b'.repeat(64):revision,
            ...(changed?{issues:[],retryable_count:0}:{})};
    });
    await h.settle();
    h.q('[data-view=issues]').click();
    for(const count of [1,0]){
        changed=!count;
        h.close();h.open();await h.settle();
        assert.equal(h.q('[data-issues]').children.length,count);
        assert.equal(h.q('[data-retry-failed]').hidden,!count);
    }
    assert.equal(h.requests.filter(r=>r.url.endsWith('/summary')).length,2);
    assert(!h.requests.some(r=>r.method==='POST'));
});

test('groups waiting files and sends only job identifiers for pending actions',async t=>{
    const jobs=['queued','waiting_venus','waiting_venus'].map((state,i)=>({id:String(i).repeat(32),state,title:'Example '+i,mode:'library',can_cancel:i===0}));
    const h=enhanced(t,{jobs,current_count:3,waiting_count:2,paused:true});
    await h.settle();
    assert.equal(h.q('[data-jobs]').children.length,1);
    assert.match(h.q('[data-waiting-title]').textContent,/2 waiting/);
    await clickSummary(h.q('[data-waiting]'));
    assert.equal(h.q('[data-waiting-list]').children.length,2);
    h.q('[data-jobs] button').click();await h.settle();
    h.w.confirm=()=>true;h.q('[data-jobs] button:last-child').click();await h.settle();
    for (const path of ['/first','/cancel']) assert.deepEqual(JSON.parse(h.requests.find(r=>r.url.endsWith(path)).data),{id:jobs[0].id});
});

async function miniTransfer(t) {
    const job={id:'a'.repeat(32),state:'completed',mode:'local',title:'Example',can_send:true,media_key:'track:123'};
    let transfer;
    const h=mini(t,{initial:{history_count:1},reply(r,path){
        if (path==='/browse') r.onload({status:200,responseText:JSON.stringify({jobs:[job],more:false})});
        else if (path==='/send-to-venus') transfer=r;
        else return false;
        return true;
    }});
    await h.settle(); h.open(); await h.settle();
    h.w.confirm=()=>true;
    h.q('[data-route=local]').click();
    h.q('[data-view=history]').click(); await h.settle();
    const button=h.q('[data-history-jobs] button');
    button.click(); button.click(); await h.settle();
    assert.equal(button.disabled,true);
    assert.deepEqual(JSON.parse(transfer.data),{id:job.id});
    t.after(()=>{
        assert.deepEqual(h.requests.filter(r=>r.method==='POST' && !r.url.endsWith('/browse')),[transfer]);
        assert.equal(h.w.BEATPORTDL_CONFIG.localOnly,true);
        assert.deepEqual(h.opened,[]);
    });
    return {...h,button,status:()=>h.w.document.querySelector('#tm-beatportdl-status')?.textContent,
        async finish(value,extra={}) {
            transfer.onload({status:200,finalUrl:transfer.url,responseText:JSON.stringify(value),...extra});
            await h.settle();
        }};
}

const transferAck={accepted:true,id:'b'.repeat(32)};
for (const [name,response,extra] of [
    ['rejected',{accepted:false}], ['rejected with ID',{...transferAck,accepted:false,error:miniProfile.token}],
    ['missing acceptance',{id:transferAck.id}],
    ['empty',{}], ['non-boolean',{...transferAck,accepted:'true'}],
    ['missing ID',{accepted:true}], ['malformed ID',{accepted:true,id:'invalid'}],
    ['non-string ID',{accepted:true,id:[transferAck.id]}], ['unexpected status',transferAck,{status:202}],
    ['echoed source ID',{accepted:true,id:'a'.repeat(32)}],
]) {
    test('remote Send to Venus: '+name+' response cannot announce success or leave History',async t=>{
        const h=await miniTransfer(t);
        await h.finish(response,extra);
        assert.notEqual(h.status(),'Transfer queued · original kept');
        assert.equal(h.q('[data-view=history]').getAttribute('aria-pressed'),'true');
        assert.match(h.q('[data-message]').textContent,/not confirmed.*check the queue/i);
        assert.equal(h.button.disabled,false);
        assert.equal(h.q('[data-login]').hidden,true);
    });
}

test('remote Send to Venus: a new job receipt refreshes Queue and respects later navigation',async t=>{
    for (const navigate of [false,true]) {
        const h=await miniTransfer(t);
        if (navigate) h.q('[data-view=settings]').click();
        const reads=()=>h.requests.filter(r=>r.url.endsWith('/summary')).length;
        const before=reads();
        await h.finish(transferAck);
        assert.equal(h.status(),'Transfer queued · original kept');
        assert.equal(h.q(navigate?'[data-view=settings]':'[data-view=queue]').getAttribute('aria-pressed'),'true');
        assert.equal(reads(),before+1);
    }
});

test('remote Send to Venus: a redirected receipt cannot acknowledge the transfer',async t=>{
    const h=await miniTransfer(t);
    await h.finish(transferAck,{finalUrl:'https://other.example.test/login'});
    assert.equal(h.q('[data-login]').hidden,false);
    assert.equal(h.q('[data-view=history]').getAttribute('aria-pressed'),'true');
    assert.equal(h.status(),undefined);
});

test('Send to Venus routes by ID only, preserves default and never posts a new URL',async t=>{
    const job={id:'a'.repeat(32),state:'completed',mode:'local',title:'A track',can_send:true};
    const h=enhanced(t,{},p=>p==='/browse'?{jobs:[job],more:false}:null);
    await h.settle();h.w.confirm=()=>true;
    h.q('[data-route=local]').click();h.q('[data-view=history]').click();await h.settle();
    h.q('[data-history-jobs] button').click();await h.settle();
    assert.deepEqual(JSON.parse(h.requests.find(r=>r.url.endsWith('/send-to-venus')).data),{id:job.id});
    assert.equal(h.w.BEATPORTDL_CONFIG.localOnly,true);
    assert(!h.requests.some(r=>r.method==='POST'&&r.url.endsWith('/jobs')));
});

test('a delayed transfer respects later navigation and does not clear unsaved account fields', async t => {
    const job = {id:'original',state:'completed',mode:'local',title:'Example',can_send:true};
    const h = enhanced(t,{},p => p === '/browse' ? {jobs:[job],more:false} : null);
    await h.settle();
    let transfer;
    const original = h.w.GM_xmlhttpRequest;
    h.w.GM_xmlhttpRequest = r => r.url.endsWith('/send-to-venus') ? (transfer=r) : original(r);
    h.w.confirm = () => true;
    h.q('[data-view=history]').click(); await h.settle();
    h.q('[data-history-jobs] button').click(); await h.settle();
    h.q('[data-view=settings]').click();
    await clickSummary(h.q('[data-account]'));
    h.q('[data-account-username]').value = 'fixture';
    h.q('[data-account-password]').value = 'unsaved';
    const before = h.requests.filter(r => r.url.endsWith('/summary')).length;
    transfer.onload({status:200,responseText:'{"accepted":true}'}); await h.settle();
    assert.equal(h.w.document.querySelector('#tm-beatportdl-status').textContent,'Transfer queued · original kept');
    assert.equal(h.q('[data-view=settings]').getAttribute('aria-pressed'),'true');
    assert.equal(h.q('[data-account-username]').value,'fixture');
    assert.equal(h.q('[data-account-password]').value,'unsaved');
    assert.equal(h.requests.filter(r => r.url.endsWith('/summary')).length, before+1);
    assert(!h.requests.some(r => r.url.endsWith('/account')));
});

test('confirmed downloads backfill cleared history and survive sleeping helper and new pages', async t => {
    const storage=sharedStorage(),h=setup(t,storage),revision='b'.repeat(64),stamp=Date.now()-180*86400000;
    h.setDownloads({revision,downloads:[['track:123',stamp],['track:456',stamp]]});
    h.setSnapshot({download_revision:revision,jobs:[],history_count:0,history_cleared:true});
    h.open();await h.settle();
    const icon=h.w.document.querySelector('article button');
    assert.equal(icon.textContent,'✓');assert.match(icon.title,/Downloaded/);
    assert.equal(storage.get('beatport.downloaded.v1.track:123'),stamp);
    assert.equal(h.requests.filter(r=>r.url.endsWith('/downloads')).length,1);
    h.close();h.open();await h.settle();
    assert.equal(h.requests.filter(r=>r.url.endsWith('/downloads')).length,1,'unchanged revision needs no second record fetch');
    assert.equal(icon.textContent,'✓');
    const offline=setup(t,storage);offline.w.GM_xmlhttpRequest=request=>request.onerror();
    offline.open();await offline.settle();
    assert.equal(offline.w.document.querySelector('article button').textContent,'✓');
    let prompt='';offline.w.confirm=message=>{prompt=message;return false;};
    offline.w.document.querySelector('article button').click();assert.match(prompt,/already downloaded/);
    assert.equal(offline.downloads.length,0,'cache and lookup do not create wake files');
});

test('download cache learns list downloads and merges separate browser tabs without losing marks', async t => {
    const storage=sharedStorage(),a=setup(t,storage),b=setup(t,storage),stamp=Date.now();
    a.setDownloads({revision:'a'.repeat(64),downloads:[['track:123',stamp]]});
    a.setSnapshot({download_revision:'a'.repeat(64)});a.open();await a.settle();storage.flush();
    assert.equal(b.w.document.querySelector('article button').textContent,'✓');
    b.setDownloads({revision:'b'.repeat(64),downloads:[['track:456',stamp]]});
    b.setSnapshot({download_revision:'b'.repeat(64)});b.open();await b.settle();storage.flush();
    assert.equal(storage.get('beatport.downloaded.v1.track:123'),stamp);
    assert.equal(storage.get('beatport.downloaded.v1.track:456'),stamp);
    const link=b.w.document.querySelector('article a');link.href='/track/list-item/456';link.textContent='List item';
    await new Promise(resolve=>b.w.setTimeout(resolve,30));
    assert.equal(link.nextElementSibling.textContent,'✓','later DOM/navigation also uses cached ID records');
});

for (const succeeds of [true, false]) for (const busy of [true, false]) {
    test(`a late ${succeeds ? 'accepted' : 'failed'} job cannot change a recycled ${busy ? 'busy' : 'idle'} track button`, async t => {
        const storage=sharedStorage(),h=setup(t,storage,{deferActions:true});
        await h.settle();
        const link=h.w.document.querySelector('article a'),icon=link.nextElementSibling;
        icon.click();await h.settle();
        const request=h.requests.find(r=>r.method==='POST'&&r.url.endsWith('/jobs'));
        assert(request);
        link.href='/track/next/456';link.textContent='Next track';
        await new Promise(resolve=>h.w.requestAnimationFrame(resolve));await h.settle();
        assert.equal(icon.disabled,false); assert.equal(icon.textContent,'⇩');
        if (busy) {
            icon.click(); await h.settle();
            assert.equal(actionPosts(h).length,2);
        }
        request.onload({status:succeeds?200:400,responseText:JSON.stringify(succeeds?{accepted:true}:{error:'Fixture rejection'})});
        await h.settle();
        h.w.dispatchEvent(new h.w.Event('focus'));
        assert.equal(icon.disabled,busy); assert.equal(icon.textContent,'⇩');
        assert.equal(icon.dataset.tmBeatportMediaKey,'track:456');
        assert.equal(Boolean(storage.get('beatport.submitted.v1.track:123')),succeeds);
        assert.equal(storage.get('beatport.submitted.v1.track:456'),undefined);
        if (busy) {
            actionPosts(h)[1].onload({status:200,responseText:'{"accepted":true}'});
            await h.settle();
            assert.ok(storage.get('beatport.submitted.v1.track:456'));
        }
    });
}

test('submissions, failures, partial transfers, and malformed records cannot claim completion', async t => {
    const stamp=Date.now(),storage=sharedStorage({'beatport.submitted.v1.track:123':stamp});
    const h=setup(t,storage);
    assert.equal(h.w.document.querySelector('article button').textContent,'↻');
    h.setSnapshot({download_revision:'c'.repeat(64),jobs:[failure('old',100)]});
    h.setDownloads({revision:'c'.repeat(64),downloads:[['track:123','123'],['track:123',-1],['__proto__',stamp],['track:456',stamp]]});
    h.open();await h.settle();
    assert.equal(h.w.document.querySelector('article button').textContent,'↻');
    assert.equal(storage.get('beatport.downloaded.v1.track:123'),undefined);
    assert.equal(storage.get('beatport.downloaded.v1.track:456'),stamp);
});

test('failed record sync preserves cache and retries on the next existing queue observation', async t => {
    const stamp=Date.now(),storage=sharedStorage({'beatport.downloaded.v1.track:123':stamp}),h=setup(t,storage);
    const original=h.w.GM_xmlhttpRequest;
    h.w.GM_xmlhttpRequest=request=>request.url.endsWith('/downloads')?request.onerror():original(request);
    h.setSnapshot({download_revision:'d'.repeat(64)});h.open();await h.settle();
    assert.equal(storage.get('beatport.downloadRevision.v1'),undefined);
    assert.equal(h.w.document.querySelector('article button').textContent,'✓');
    h.w.GM_xmlhttpRequest=original;h.setDownloads({revision:'d'.repeat(64),downloads:[['track:456',stamp]]});
    h.close();h.open();await h.settle();
    assert.equal(storage.get('beatport.downloaded.v1.track:456'),stamp);
    assert.equal(storage.get('beatport.downloaded.v1.track:123'),stamp);
});

const DOWNLOAD_REVISION_KEY = 'beatport.downloadRevision.v1';
const revisionA = 'a'.repeat(64), revisionB = 'b'.repeat(64), revisionC = 'c'.repeat(64), revisionD = 'd'.repeat(64);
const downloadRequests = h => h.requests.filter(request => request.url.endsWith('/downloads'));

// Observe each revision through the panel while /downloads remains in flight.
async function observe(h, ...revisions) {
    for (const download_revision of revisions) {
        h.setSnapshot({download_revision});
        h.open();
        await h.settle();
        h.close();
    }
}

async function respondDownloads(h, index, revision, downloads = []) {
    const request = downloadRequests(h)[index];
    assert(request, `expected download record request ${index}`);
    request.onload({status:200, responseText:JSON.stringify({revision, downloads})});
    await h.settle();
}

test('overlapping download revisions sync the latest records without another queue observation', async t => {
    const storage = sharedStorage(), h = setup(t, storage, {deferDownloads:true});
    await h.settle();
    const stamp = Date.now();
    await observe(h, revisionA, revisionB);
    assert.equal(downloadRequests(h).length, 1, 'record requests stay single-flight');
    await respondDownloads(h, 0, revisionA, [['track:456', stamp]]);
    assert.equal(downloadRequests(h).length, 2, 'the newer revision must be drained automatically');
    await respondDownloads(h, 1, revisionB, [['track:123', stamp]]);
    assert.equal(storage.get(DOWNLOAD_REVISION_KEY), revisionB);
    assert.equal(storage.get('beatport.downloaded.v1.track:456'), stamp);
    assert.equal(h.w.document.querySelector('article button').textContent, '✓');
    await observe(h, revisionB);
    assert.equal(downloadRequests(h).length, 2, 'the cached revision needs no further request');
    assert.equal(queueReads(h).length, 4, 'only startup and the three requested observations');
    assert.equal(h.downloads.length, 0);
});

for (const persistent of [true, false]) {
    test(`a download response already containing the pending revision avoids a second read (${persistent ? 'stored' : 'memory-only'})`, async t => {
        const h = setup(t, sharedStorage(), {deferDownloads:true});
        await h.settle();
        if (!persistent) {
            delete h.w.GM_getValue;
            delete h.w.GM_setValue;
        }
        await observe(h, revisionA, revisionB, revisionC, revisionC);
        await respondDownloads(h, 0, revisionC, [['track:123', Date.now()]]);
        assert.equal(downloadRequests(h).length, 1);
        assert.equal(h.w.document.querySelector('article button').textContent, '✓');
        assert.equal(h.downloads.length, 0);
    });
}

test('duplicate or invalid observations do not refetch a successful newer download response', async t => {
    const storage = sharedStorage(), h = setup(t, storage, {deferDownloads:true});
    await h.settle();
    const clock = queueClock(h);
    await observe(h, revisionA, revisionA, 'invalid', undefined);
    await respondDownloads(h, 0, revisionB);
    assert.equal(storage.get(DOWNLOAD_REVISION_KEY), revisionB);
    assert.equal(downloadRequests(h).length, 1, 'revisions are opaque hashes, not a target to poll until equal');
    await observe(h, revisionB);
    assert.equal(downloadRequests(h).length, 1);
    assert.deepEqual(clock.delays(), []);
});

test('repeated download revision changes coalesce to the latest observation on each read', async t => {
    const storage = sharedStorage(), h = setup(t, storage, {deferDownloads:true});
    await h.settle();
    const clock = queueClock(h), stamp = Date.now();
    await observe(h, revisionA, revisionB, revisionC, 'malformed');
    assert.equal(downloadRequests(h).length, 1);
    await respondDownloads(h, 0, revisionA, [['track:123', stamp]]);
    assert.equal(downloadRequests(h).length, 2);
    await observe(h, revisionC, revisionD, revisionD);
    assert.equal(downloadRequests(h).length, 2);
    await respondDownloads(h, 1, revisionC, [['track:123', stamp - 100], ['track:456', stamp]]);
    assert.equal(downloadRequests(h).length, 3);
    await respondDownloads(h, 2, revisionD, [['track:789', stamp]]);
    await observe(h, revisionD);
    assert.equal(downloadRequests(h).length, 3);
    assert.equal(storage.get(DOWNLOAD_REVISION_KEY), revisionD);
    for (const id of ['123', '456', '789']) assert.equal(storage.get('beatport.downloaded.v1.track:' + id), stamp);
    assert.equal(h.w.document.querySelector('article button').textContent, '✓');
    assert.deepEqual(clock.delays(), []);
    assert.equal(h.downloads.length, 0);
});

test('the final idle queue revision drains after active polling stops', async t => {
    const storage = sharedStorage(), h = setup(t, storage, {deferDownloads:true});
    await h.settle();
    const clock = queueClock(h), stamp = Date.now();
    h.setSnapshot({active:true, download_revision:revisionA, jobs:[{id:'work', state:'downloading'}]});
    h.open();
    await h.settle();
    h.close();
    assert.deepEqual(clock.delays(), [1500]);
    h.setSnapshot({active:false, idle_remaining:0, download_revision:revisionB, jobs:[]});
    await clock.tick(1500);
    assert.deepEqual(clock.delays(), [], 'the idle collapsed queue stops polling');
    const queueReads = h.requests.filter(request => request.url.endsWith('/jobs')).length;
    await respondDownloads(h, 0, revisionA);
    assert.equal(downloadRequests(h).length, 2);
    await respondDownloads(h, 1, revisionB, [['track:123', stamp]]);
    assert.equal(storage.get(DOWNLOAD_REVISION_KEY), revisionB);
    assert.equal(h.w.document.querySelector('article button').textContent, '✓');
    assert.equal(h.requests.filter(request => request.url.endsWith('/jobs')).length, queueReads);
    assert.deepEqual(clock.delays(), []);
    assert(h.requests.every(request => request.method === 'GET' && /\/(jobs|downloads)$/.test(request.url)));
    assert.equal(h.downloads.length, 0, 'sync never creates a Hazel wake file');
});

for (const startupFirst of [true, false]) {
    test(`out-of-order startup revision ${startupFirst ? 'before' : 'after'} foreground records cannot schedule stale sync`, async t => {
        const storage = sharedStorage(), h = setup(t, storage, {deferJobs:true, deferDownloads:true});
        const clock = queueClock(h);
        h.open();
        h.close();
        await respondQueue(h, 1, {download_revision:revisionB, idle_remaining:0});
        if (startupFirst) await respondQueue(h, 0, {download_revision:revisionA});
        await respondDownloads(h, 0, revisionB, [['track:123', Date.now()]]);
        if (!startupFirst) await respondQueue(h, 0, {download_revision:revisionA});
        assert.equal(storage.get(DOWNLOAD_REVISION_KEY), revisionB);
        assert.equal(downloadRequests(h).length, 1);
        assert.equal(h.w.document.querySelector('article button').textContent, '✓');
        assert.deepEqual(clock.delays(), []);
        assert.equal(h.downloads.length, 0);
    });
}

for (const reverse of [true, false]) {
    test(`out-of-order download responses across tabs preserve the cache and monotonic marks (${reverse ? 'reverse' : 'forward'} notifications)`, async t => {
        const storage = sharedStorage(), a = setup(t, storage, {deferDownloads:true}), b = setup(t, storage, {deferDownloads:true});
        await a.settle(); await b.settle();
        const stamp = Date.now();
        await observe(a, revisionA);
        await observe(b, revisionB);
        await respondDownloads(b, 0, revisionB, [['track:123', stamp], ['track:789', stamp]]);
        await observe(a, revisionB); // Cached remotely while A is still in flight.
        await respondDownloads(a, 0, revisionA, [['track:123', stamp - 100], ['track:456', stamp - 100]]);
        storage.flush({reverse});
        assert.equal(storage.get(DOWNLOAD_REVISION_KEY), revisionB, 'a late response cannot clobber another tab\'s committed revision');
        assert.equal(storage.get('beatport.downloaded.v1.track:123'), stamp);
        assert.equal(storage.get('beatport.downloaded.v1.track:456'), stamp - 100);
        assert.equal(storage.get('beatport.downloaded.v1.track:789'), stamp);
        for (const h of [a, b]) {
            assert.equal(h.w.document.querySelector('article button').textContent, '✓');
            assert.equal(downloadRequests(h).length, 1, 'another tab already satisfied the pending revision');
            assert.equal(h.downloads.length, 0);
        }
    });
}

for (const kind of ['network', 'timeout', 'http', 'malformed']) {
    test(`overlapping sync survives ${kind} failures, stops when asleep, and recovers on observation`, async t => {
        const stamp = Date.now(), storage = sharedStorage({'beatport.downloaded.v1.track:123':stamp});
        const h = setup(t, storage, {deferDownloads:true});
        await h.settle();
        const clock = queueClock(h);
        await observe(h, revisionA, revisionB, revisionC);
        const fail = request => {
            if (kind === 'network') request.onerror();
            else if (kind === 'timeout') request.ontimeout();
            else if (kind === 'http') request.onload({status:503, responseText:'{"error":"Unavailable"}'});
            else request.onload({status:200, responseText:JSON.stringify({revision:revisionC, downloads:null})});
        };
        fail(downloadRequests(h)[0]);
        await h.settle();
        assert.equal(downloadRequests(h).length, 2, 'the latest distinct observation gets one follow-up attempt');
        await observe(h, revisionC);
        fail(downloadRequests(h)[1]);
        await h.settle();
        assert.equal(downloadRequests(h).length, 2, 'a repeated revision cannot turn failure into an automatic retry loop');
        assert.equal(storage.get(DOWNLOAD_REVISION_KEY), undefined);
        assert.equal(h.w.document.querySelector('article button').textContent, '✓');
        assert.deepEqual(clock.delays(), []);
        await observe(h, revisionC);
        assert.equal(downloadRequests(h).length, 3, 'a normal queue observation recovers after failure');
        await respondDownloads(h, 2, revisionC, [['track:123', stamp - 100], ['track:456', stamp]]);
        assert.equal(storage.get(DOWNLOAD_REVISION_KEY), revisionC);
        assert.equal(storage.get('beatport.downloaded.v1.track:123'), stamp);
        assert.equal(storage.get('beatport.downloaded.v1.track:456'), stamp);
        await observe(h, revisionC);
        assert.equal(downloadRequests(h).length, 3);
        assert.deepEqual(clock.delays(), []);
        assert(h.requests.every(request => request.method === 'GET' && /\/(jobs|downloads)$/.test(request.url)));
        assert.equal(h.downloads.length, 0);
    });
}

test('account settings send credentials only to the authenticated local helper and clear them', async t => {
    const h=setup(t),stored=[];h.w.GM_setValue=(key,value)=>stored.push([key,value]);
    h.open();await h.settle();
    const user=h.q('[data-account-username]'),pass=h.q('[data-account-password]');
    assert.equal(user.value,'');assert.equal(pass.value,'');assert.equal(pass.type,'password');
    user.value='  fixture-account  ';pass.value=' fixture: # password ';
    const save=h.q('[data-account-save]');save.click();save.click();
    assert.equal(user.value,'');assert.equal(pass.value,'');await h.settle();
    const sent=h.requests.filter(r=>r.url.endsWith('/account'));assert.equal(sent.length,1);
    assert.equal(sent[0].url,'http://127.0.0.1:17854/account');assert.equal(sent[0].method,'POST');
    assert.equal(sent[0].headers.Authorization,'Bearer '+'a'.repeat(64));
    assert.deepEqual(JSON.parse(sent[0].data),{username:'fixture-account',password:' fixture: # password '});
    assert(!JSON.stringify(stored).includes('fixture: # password'));
    assert(!h.shadow.textContent.includes('fixture: # password'));
    assert.match(h.q('[data-account-result]').textContent,/next download signs in again/);
    assert(!h.requests.some(r=>r.url.endsWith('/retry-failed')||r.url.endsWith('/resume')));
});

test('closing the account disclosure clears unsaved fields without sending them', async t => {
    const h = enhanced(t);
    await h.settle();
    h.q('[data-view=settings]').click();
    const details = h.q('[data-account]');
    await clickSummary(details);
    const user = h.q('[data-account-username]'), pass = h.q('[data-account-password]');
    user.value = 'fixture';
    pass.value = 'unsaved';
    await clickSummary(details);
    assert.equal(user.value, '');
    assert.equal(pass.value, '');
    assert(!h.requests.some(r => r.url.endsWith('/account')));
});

function accountKey(h, target, key) {
    target.focus();
    const event = new h.w.KeyboardEvent('keydown', {key, bubbles:true, composed:true, cancelable:true});
    target.dispatchEvent(event);
    return event;
}

for (const key of ['Enter', ' ']) {
    test(`account summary leaves ${JSON.stringify(key)} activation to the browser without submitting`, async t => {
        const h=setup(t);h.open();await h.settle();
        const details=h.q('[data-account]'),summary=details.querySelector('summary');
        const user=h.q('[data-account-username]'),pass=h.q('[data-account-password]');
        const feedback=h.q('[data-account-result]');
        for (const open of [false,true]) {
            details.open=open;
            for (const populated of [false,true]) {
                user.value=populated?'fixture-account':'';pass.value=populated?'fixture-secret':'';
                const event=accountKey(h,summary,key);
                await h.settle();
                // jsdom does not synthesize native keyboard activation. The
                // handler must leave it uncanceled so browsers can toggle.
                assert.equal(event.defaultPrevented,false);
                assert.equal(feedback.textContent,'');
                assert.equal(user.value,populated?'fixture-account':'');
                assert.equal(pass.value,populated?'fixture-secret':'');
                assert(!h.requests.some(r=>r.url.endsWith('/account')));
            }
        }
    });
}

for (const field of ['username','password']) {
    test(`Enter in the account ${field} submits once and clears credentials privately`, async t => {
        const storage=sharedStorage(),h=setup(t,storage);
        h.open();await h.settle();
        h.q('[data-account]').open=true;
        const user=h.q('[data-account-username]'),pass=h.q('[data-account-password]');
        const target=h.q(`[data-account-${field}]`);
        user.value='  fixture-account  ';pass.value=' fixture: # password ';
        assert.equal(accountKey(h,target,' ').defaultPrevented,false);
        assert(!h.requests.some(r=>r.url.endsWith('/account')));
        assert.equal(accountKey(h,target,'Enter').defaultPrevented,true);
        assert.equal(user.value,'');assert.equal(pass.value,'');
        // Repeated Enter while a save is in flight must not post again, even
        // if fields have been refilled before the first response settles.
        user.value='fixture-account';pass.value='fixture-second-secret';
        accountKey(h,target,'Enter');
        await h.settle();
        const sent=h.requests.filter(r=>r.url.endsWith('/account'));
        assert.equal(sent.length,1);
        assert.equal(sent[0].url,'http://127.0.0.1:17854/account');assert.equal(sent[0].method,'POST');
        assert.equal(sent[0].headers.Authorization,'Bearer '+'a'.repeat(64));
        assert.deepEqual(JSON.parse(sent[0].data),{username:'fixture-account',password:' fixture: # password '});
        assert(!JSON.stringify(storage.writes).includes('fixture'));
        assert.equal(h.w.localStorage.length,0);assert.equal(h.w.sessionStorage.length,0);
        assert(!h.shadow.textContent.includes(' fixture: # password '));
        assert(!h.requests.some(r=>r.url.endsWith('/retry-failed')||r.url.endsWith('/resume')));
        h.close();
        assert.equal(user.value,'');assert.equal(pass.value,'');
    });
}

for (const key of ['Enter', ' ']) {
    test(`account Save button uses native ${JSON.stringify(key)} activation without a keydown submission`, async t => {
        const h=setup(t);h.open();await h.settle();
        h.q('[data-account]').open=true;
        h.q('[data-account-username]').value='fixture-account';
        h.q('[data-account-password]').value='fixture-secret';
        const save=h.q('[data-account-save]');
        assert.equal(accountKey(h,save,key).defaultPrevented,false);
        assert(!h.requests.some(r=>r.url.endsWith('/account')));
        // Model the native click separately: jsdom has no keyboard defaults.
        save.click();await h.settle();
        assert.equal(h.requests.filter(r=>r.url.endsWith('/account')).length,1);
    });
}

test('running jobs disable credential changes and collapsing clears unsaved fields', async t => {
    const h=setup(t);h.setSnapshot({active:true});h.open();await h.settle();
    const user=h.q('[data-account-username]'),pass=h.q('[data-account-password]');
    user.value='fixture';pass.value='fixture-secret';
    assert.equal(h.q('[data-account-save]').disabled,true);
    assert.equal(h.q('[data-account-busy]').hidden,false);
    h.q('[data-account-save]').click();
    accountKey(h,user,'Enter');accountKey(h,pass,'Enter');await h.settle();
    assert(!h.requests.some(r=>r.url.endsWith('/account')));
    h.close();assert.equal(user.value,'');assert.equal(pass.value,'');
});

test('invalid account fields are not submitted and failed requests do not retain secrets', async t => {
    const h=setup(t);h.open();await h.settle();
    const user=h.q('[data-account-username]'),pass=h.q('[data-account-password]');
    user.value='fixture';h.q('[data-account-save]').click();await h.settle();
    assert(!h.requests.some(r=>r.url.endsWith('/account')));
    const original=h.w.GM_xmlhttpRequest;
    h.w.GM_xmlhttpRequest=request=>request.url.endsWith('/account')?request.onerror():original(request);
    pass.value='fixture-secret';h.q('[data-account-save]').click();await h.settle();
    assert.equal(pass.value,'');assert.equal(user.value,'');
    assert.doesNotMatch(h.q('[data-account-result]').textContent,/fixture-secret/);
    assert.match(h.q('[data-account-result]').textContent,/asleep or unavailable/);
});

test('manual retry controls require confirmation for all failures and offer transfer-only retry', async t => {
    const h=setup(t);
    h.setSnapshot({retryable_count:2,jobs:[{id:'a',title:'Prepared',state:'waiting_venus',mode:'library',label:'Transfer needs attention',error:'fixture'}]});
    h.open();await h.settle();
    const retryAll=h.q('[data-retry-failed]');
    assert.equal(retryAll.hidden,false);assert.match(retryAll.textContent,/2/);
    h.w.confirm=()=>false;retryAll.click();await h.settle();
    assert(!h.requests.some(r=>r.url.endsWith('/retry-failed')));
    let prompt='';h.w.confirm=message=>{prompt=message;return true;};retryAll.click();await h.settle();
    assert.match(prompt,/older failures/);assert.match(prompt,/saved stage/);
    assert(h.requests.some(r=>r.url.endsWith('/retry-failed')));
    const retry=h.q('[data-jobs] button');assert.equal(retry.textContent,'Retry transfer');
    retry.click();await h.settle();
    assert(h.requests.some(r=>r.url.endsWith('/retry')&&JSON.parse(r.data).id==='a'));
});

test('new failures turn the collapsed button red until History is reviewed', async t => {
    const h=setup(t),button=h.q('[data-toggle]');
    const updated=Date.now()/1000+1;
    h.setSnapshot({jobs:[{id:'a',title:'New failure',state:'failed',mode:'local',label:'Needs attention',updated,error:'fixture'}]});
    button.click();await h.settle();h.close();
    assert.equal(button.classList.contains('needs-attention'),true);assert.match(button.textContent,/1 to check/);
    button.click();await h.settle();
    const history=h.q('[data-history]');
    await clickSummary(history);
    h.close();
    assert.equal(button.classList.contains('needs-attention'),false);
    // A genuinely new failure on the same job must notify again after retry.
    h.setSnapshot({jobs:[{id:'a',title:'Failed again',state:'failed',updated:updated+1,error:'fixture'}]});
    button.click();history.open=false;await h.settle();h.close();
    assert.equal(button.classList.contains('needs-attention'),true);
});

const failure = (id, updated) => ({id, updated, title:id, state:'failed', error:'fixture'});
async function showFailures(h, jobs) {
    h.setSnapshot({jobs});
    h.open();
    await h.settle();
}
function reviewHistory(h) {
    const history = h.q('[data-history]');
    history.open = true;
    history.dispatchEvent(new h.w.Event('toggle'));
}

test('remote History review clears collapsed attention without polling or waking the helper', async t => {
    const storage = sharedStorage({[ALERTS_SINCE_KEY]:50});
    const a = setup(t, storage), b = setup(t, storage);
    await showFailures(a, [failure('a', 100)]);
    await showFailures(b, [failure('a', 100)]);
    const button = b.q('[data-toggle]');
    b.close();
    assert.equal(button.classList.contains('needs-attention'), true);
    assert.match(button.textContent, /1 to check/);
    assert.equal(storage.get(SEEN_KEY), undefined, 'opening the panel alone does not review failed History');
    const requests = [a.requests.length, b.requests.length];
    reviewHistory(a); storage.flush();
    assert.equal(button.classList.contains('needs-attention'), false);
    assert.equal(button.textContent, 'Downloads');
    assert.equal(button.title, 'Open download queue');
    assert.equal(b.q('[data-panel]').hidden, true);
    assert.equal(b.q('[data-history]').open, false);
    assert.deepEqual([a.requests.length, b.requests.length], requests);
    assert([...a.requests, ...b.requests].every(r => r.method === 'GET'));
    assert.equal(a.downloads.length + b.downloads.length, 0);
    assert.equal(storage.writes.filter(write => write.key === SEEN_KEY).length, 1, 'no echo writes for equal state');
});

test('a stale tab reads and merges stored acknowledgments before reviewing another failure', async t => {
    const storage = sharedStorage({[ALERTS_SINCE_KEY]:50});
    const a = setup(t, storage), b = setup(t, storage);
    await showFailures(a, [failure('a', 100)]);
    await showFailures(b, [failure('b', 101)]);
    reviewHistory(a);
    // B has received no value-change notification yet.
    reviewHistory(b);
    assert.deepEqual(storage.get(SEEN_KEY), {a:100, b:101});
    storage.flush();
    assert.deepEqual(storage.get(SEEN_KEY), {a:100, b:101});
});

for (const reverse of [false, true]) {
    test(`concurrent acknowledgments converge with ${reverse ? 'reversed' : 'ordered'} notifications`, async t => {
        const storage = sharedStorage({[ALERTS_SINCE_KEY]:50});
        const a = setup(t, storage), b = setup(t, storage);
        await showFailures(a, [failure('a', 100), failure('same', 110)]);
        await showFailures(b, [failure('b', 101), failure('same', 105)]);
        a.storageTab.staleSeenRead({}); reviewHistory(a);
        b.storageTab.staleSeenRead({}); reviewHistory(b);
        assert.deepEqual(storage.get(SEEN_KEY), {b:101, same:105}, 'both writes started from the same old value');
        storage.flush({reverse});
        assert.deepEqual(storage.get(SEEN_KEY), {a:100, b:101, same:110});
        for (const h of [a, b]) {
            h.close();
            assert.equal(h.q('[data-toggle]').classList.contains('needs-attention'), false);
            assert.equal(h.q('[data-toggle]').textContent, 'Downloads');
        }
        storage.flush({reverse});
        const writes = storage.writes.length;
        storage.flush();
        assert.equal(storage.writes.length, writes);
        assert(storage.writes.filter(write => write.key === SEEN_KEY).length <= 4, 'repair converges in a bounded number of writes');
    });
}

test('a new failure after retry needs a new review and an older tab cannot lower its acknowledgment', async t => {
    const storage = sharedStorage({[ALERTS_SINCE_KEY]:50});
    const a = setup(t, storage), b = setup(t, storage);
    await showFailures(a, [failure('same', 100)]);
    await showFailures(b, [failure('same', 100)]);
    b.close();
    reviewHistory(a); storage.flush();
    a.setSnapshot({jobs:[{id:'same', title:'Retrying', state:'queued'}], paused:true});
    a.q('[data-history-jobs] button').click(); await a.settle();
    assert(a.requests.some(r => r.method === 'POST' && r.url.endsWith('/retry')));
    a.q('[data-history]').open = false;
    a.close();
    await showFailures(a, [failure('same', 120)]);
    a.close();
    const button = a.q('[data-toggle]');
    assert.equal(button.classList.contains('needs-attention'), true);
    assert.match(button.textContent, /1 to check/);
    assert.deepEqual(storage.get(SEEN_KEY), {same:100});
    button.click(); await a.settle(); reviewHistory(a); storage.flush();
    assert.deepEqual(storage.get(SEEN_KEY), {same:120});
    // B still has the pre-retry failure snapshot, but reviewing it must not
    // downgrade the watermark or make that older failure look unseen again.
    b.open(); await b.settle(); reviewHistory(b);
    b.close(); storage.flush();
    assert.deepEqual(storage.get(SEEN_KEY), {same:120});
    assert.equal(b.q('[data-toggle]').classList.contains('needs-attention'), false);
});

test('a full Issues review survives reload beyond 200 jobs and a fresh failure still alerts',async t=>{
    const storage=sharedStorage({[ALERTS_SINCE_KEY]:50});
    const issues=Array.from({length:221},(_,i)=>failure('issue'+i,100+i));
    const h=enhanced(t,{issues},undefined,storage);await h.settle();
    h.q('[data-view=issues]').click();h.close();
    assert.equal(h.q('[data-toggle]').textContent,'Downloads');
    const b=enhanced(t,{issues},undefined,storage);await b.settle();b.close();
    assert.equal(b.q('[data-toggle]').textContent,'Downloads');
    issues[0]=failure('issue0',500);
    b.open();await b.settle();b.close();
    assert.equal(b.q('[data-toggle]').textContent,'Downloads · 1 to check');
});

test('concurrent merges keep the newest 200 entries with a stable tie-break at the cap', async t => {
    const initial = Object.fromEntries(Array.from({length:199}, (_, i) => ['old' + i, 100]));
    const storage = sharedStorage({[ALERTS_SINCE_KEY]:50, [SEEN_KEY]:initial});
    const a = setup(t, storage), b = setup(t, storage);
    await showFailures(a, [failure('z', 100), failure('new', 200)]);
    await showFailures(b, [failure('a', 100)]);
    a.storageTab.staleSeenRead(initial); reviewHistory(a);
    b.storageTab.staleSeenRead(initial); reviewHistory(b);
    storage.flush({reverse:true});
    const seen = storage.get(SEEN_KEY);
    assert.equal(Object.keys(seen).length, 200);
    assert.equal(seen.new, 200); assert.equal(seen.a, 100);
    assert.equal(seen.z, undefined);
    assert.equal(seen.old99, undefined);
    assert(storage.writes.filter(write => write.key === SEEN_KEY).every(write => Object.keys(write.value).length <= 200));
    const c = setup(t, storage);
    await showFailures(c, [failure('new', 200), failure('a', 100)]);
    c.close();
    assert.equal(c.q('[data-toggle]').classList.contains('needs-attention'), false);
});

test('remote acknowledgment preserves historical suppression and transfer review semantics', async t => {
    const storage = sharedStorage({[ALERTS_SINCE_KEY]:50});
    const a = setup(t, storage), b = setup(t, storage);
    const jobs = [failure('historical', 1), failure('failed', 100),
        {...failure('transfer', 101), state:'waiting_venus'}];
    await showFailures(b, jobs);
    // The visible current transfer is reviewed without expanding History.
    assert.deepEqual(storage.get(SEEN_KEY), {transfer:101});
    b.close();
    await showFailures(a, jobs); reviewHistory(a); storage.flush();
    assert.deepEqual(storage.get(SEEN_KEY), {transfer:101, failed:100});
    assert.equal(b.q('[data-toggle]').textContent, 'Downloads · 1');
    assert.equal(b.q('[data-toggle]').classList.contains('needs-attention'), false);
    // An expanded History inside a collapsed panel does not review new errors.
    reviewHistory(b); storage.flush();
    assert.equal(b.q('[data-panel]').hidden, true);
});

for (const active of [true, false]) {
    test(`remote review leaves ${active ? 'active' : 'idle'} polling timers unchanged`, async t => {
        const storage = sharedStorage({[ALERTS_SINCE_KEY]:50});
        const a = setup(t, storage), b = setup(t, storage);
        await Promise.all([a.settle(), b.settle()]);
        const timerCalls = [];
        b.w.setTimeout = (fn, delay) => { timerCalls.push(['set', delay]); return timerCalls.length; };
        b.w.clearTimeout = id => timerCalls.push(['clear', id]);
        b.setSnapshot({active, idle_remaining:active ? null : 180});
        await showFailures(b, [failure('a', 100)]);
        assert.deepEqual(timerCalls.filter(([kind]) => kind === 'set').map(([, delay]) => delay), active ? [1500] : [1000, 10000]);
        const before = [...timerCalls], requests = b.requests.length;
        await showFailures(a, [failure('a', 100)]); reviewHistory(a); storage.flush();
        assert.deepEqual(timerCalls, before);
        assert.equal(b.requests.length, requests);
        assert.equal(b.downloads.length, 0);
        assert.equal(b.q('[data-toggle]').textContent, 'Downloads');
    });
}

test('duplicate jobs appear in History without retry or error attention', async t => {
    const h=setup(t);h.setSnapshot({retryable_count:0,jobs:[{id:'a',title:'Existing track',state:'completed',label:'Duplicate',detail:'Existing file kept',updated:Date.now()/1000+1}]});
    h.open();await h.settle();
    assert.match(h.q('[data-history-jobs]').textContent,/Duplicate/);
    assert.equal(h.q('[data-history-jobs] button'),null);
    assert.equal(h.q('[data-retry-failed]').hidden,true);
    h.close();
    assert.equal(h.q('[data-toggle]').classList.contains('needs-attention'),false);
});

test('completed rows combine count and destination into one delivery line', async t => {
    const h=setup(t);h.setSnapshot({jobs:[
        {id:'a',title:'Single',mode:'library',state:'completed',label:'Delivered to Venus',files:1,complete:1},
        {id:'b',title:'Batch',mode:'local',state:'completed',label:'Saved locally',files:3,complete:3}]});
    h.open();await h.settle();
    const rows=h.shadow.querySelectorAll('[data-history-jobs] article');
    assert.equal(rows[0].querySelector('small').hidden,true);
    assert.match(rows[0].textContent,/1\/1 file delivered to Venus/);
    assert.equal(rows[1].querySelector('small').hidden,true);
    assert.match(rows[1].textContent,/3\/3 files delivered locally/);
});

test('history offers independent completed and failed clearing', async t => {
    const h=setup(t);h.setSnapshot({completed_history_count:2,failed_history_count:1});
    h.open();await h.settle();
    assert.equal(h.q('[data-clear-completed]').hidden,false);
    assert.equal(h.q('[data-clear-failed]').hidden,false);
    h.w.confirm=()=>true;h.q('[data-clear-failed]').click();await h.settle();
    assert(h.requests.some(r=>r.url.endsWith('/history/clear-failed')));
    assert(!h.requests.some(r=>r.url.endsWith('/history/clear-completed')));
});

test('idle countdown displays minutes and seconds without sending keepalive requests', async t => {
    const h=setup(t);h.setSnapshot({idle_remaining:272});
    h.open();await h.settle();
    assert.equal(h.q('[data-sleep]').textContent,'Helper sleeps in 4:32');
    assert.equal(h.requests.filter(r=>r.method==='POST').length,0);
    h.setSnapshot({active:true,idle_remaining:null});
    h.close();h.open();await h.settle();
    assert.equal(h.q('[data-sleep]').hidden,true);
    assert.equal(h.q('[data-sleep]').textContent,'');
});

test('Start reconnect observes the queue without resuming or retrying', async t => {
    const h=setup(t);h.q('[data-wake]').click();await h.settle();
    assert(h.requests.some(r=>r.method==='GET'&&r.url.endsWith('/health')));
    assert(!h.requests.some(r=>r.method==='POST'&&r.url.endsWith('/resume')));
    assert(!h.requests.some(r=>r.url.endsWith('/retry-failed')));
});

test('queue starts collapsed, has no backdrop and stays above the player area', async t => {
    const h=setup(t),host=h.w.document.getElementById('tm-beatportdl-queue');
    assert.equal(h.q('[data-panel]').hidden,true);
    assert.equal(host.style.pointerEvents,'none');assert.equal(host.style.top,'88px');
    assert.match(h.q('style').textContent,/100dvh - 250px/);
    assert.equal(h.w.document.getElementById('tm-beatportdl-mode'),null);
    h.open();await h.settle();
    assert.equal(h.q('[data-panel]').hidden,false);
    h.w.document.getElementById('player').dispatchEvent(new h.w.Event('pointerdown',{bubbles:true,composed:true}));
    assert.equal(h.q('[data-panel]').hidden,true);
});

test('panel can move sides and never intercepts keyboard playback outside it', t => {
    const h=setup(t),host=h.w.document.getElementById('tm-beatportdl-queue');
    h.q('[data-side]').click();assert.equal(host.style.left,'8px');
    let keys=0;h.w.addEventListener('keydown',()=>keys++);
    h.q('[data-links]').dispatchEvent(new h.w.KeyboardEvent('keydown',{key:' ',bubbles:true,composed:true}));
    assert.equal(keys,0);
    h.w.document.getElementById('player').dispatchEvent(new h.w.KeyboardEvent('keydown',{key:' ',bubbles:true}));
    assert.equal(keys,1);
});

for(const localOnly of [false,true]) test(`direct jobs retain ${localOnly?'local':'library'} mode and never generate TXT files`, async t => {
    const h=setup(t);h.open();await h.settle();
    h.w.BEATPORTDL_CONFIG.setLocalOnly(localOnly);
    assert.equal(h.q('[data-route][aria-pressed="true"]').dataset.route,localOnly?'local':'library');
    const icon=h.w.document.querySelector('article button');icon.click();icon.click();
    // A destination change while the helper responds only affects later jobs.
    h.w.BEATPORTDL_CONFIG.setLocalOnly(!localOnly);await h.settle();
    const post=h.requests.find(r=>r.method==='POST');assert(post);
    assert.equal(h.requests.filter(r=>r.method==='POST').length,1);
    assert.equal(JSON.parse(post.data).mode,localOnly?'local':'library');assert.equal(JSON.parse(post.data).urls[0],'https://www.beatport.com/track/example/123');
    assert.equal(post.headers.Authorization,'Bearer '+'a'.repeat(64));assert.equal(h.downloads.length,0);
});

test('sleeping helper uses one Hazel wake file before direct submission and releases its URL', async t=>{
    const h=setup(t);await h.settle();const clock=queueClock(h);
    const respond=h.w.GM_xmlhttpRequest;let awake=false;
    h.w.GM_xmlhttpRequest=request=>request.url.endsWith('/health')&&!awake?request.onerror():respond(request);
    h.w.document.querySelector('article button').click();
    h.q('[data-wake]').click();await h.settle();
    assert.equal(h.downloads.length,1,'concurrent wake requests share one file');
    assert.match(h.downloads[0].download,/^beatportdl-wake-\d+\.txt$/);
    assert.equal(h.requests.filter(r=>r.method==='POST').length,0);
    awake=true;await clock.tick(1000);
    assert.equal(h.requests.filter(r=>r.method==='POST'&&r.url.endsWith('/jobs')).length,1);
    assert.equal(h.downloads.length,1,'no per-track TXT after wake');
    h.w.dispatchEvent(new h.w.Event('pagehide'));
    assert.deepEqual(h.revoked,['blob:fixture']);
    assert(!clock.delays().includes(10000),'URL cleanup timer is cancelled');
});

test('untrusted job titles are text and successful delivery does not claim Music import', async t => {
    const h=setup(t);h.setSnapshot({jobs:[{id:'a'.repeat(32),title:'<img src=x onerror=alert(1)>',state:'completed',mode:'library',label:'Delivered to Venus',files:1,complete:1}]});
    h.open();await h.settle();
    assert.equal(h.q('img'),null);assert.match(h.shadow.textContent,/1\/1 file delivered to Venus/);
    assert.doesNotMatch(h.shadow.textContent,/Apple Music importing|handled remotely by the Mac mini/);
});

test('failed submission never silently falls back to Hazel text files', async t => {
    const h=setup(t);h.open();await h.settle();
    h.w.GM_xmlhttpRequest=request=>request.onload({status:403,responseText:'{"error":"Helper pairing required."}'});
    h.w.document.querySelector('article button').click();await h.settle();
    assert.equal(h.downloads.length,0);assert.match(h.q('[data-message]').textContent,/pairing required/);
});

test('an awake helper never needs a wake file even after reconnecting', async t => {
    const h=setup(t);await h.settle();
    h.q('[data-wake]').click();await h.settle();
    h.q('[data-wake]').click();await h.settle();
    assert.equal(h.downloads.length,0);
});

const LAUNCHD_MODE = 'beatportLoader.wakeTransport.v1';
const isActivation = request => new URL(request.url).port === '17855';

test('launchd discovery, open panels, polling and restored tabs never use the activation socket', async t => {
    const h=setup(t, sharedStorage({[LAUNCHD_MODE]:'launchd'}));
    await h.settle();
    const clock=queueClock(h);
    h.setSnapshot({active:true, idle_remaining:null});
    h.open();await h.settle();
    await clock.tick(1500);
    h.setSnapshot({active:false,idle_remaining:0});
    await clock.tick(1500);
    h.w.GM_xmlhttpRequest=request=>{h.requests.push(request);request.onerror();};
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));await h.settle();
    assert(h.requests.length >= 3);
    assert(h.requests.every(request=>!isActivation(request)), 'all passive reads stay on the non-activating port');
    assert.equal(h.downloads.length,0);
});

test('launchd coalesces explicit wake requests and submits directly without a trigger file', async t => {
    const h=setup(t, sharedStorage({[LAUNCHD_MODE]:'launchd'}));await h.settle();
    const respond=h.w.GM_xmlhttpRequest;
    let activation;
    h.w.GM_xmlhttpRequest=request=>{
        if(request.url.endsWith('/health')){h.requests.push(request);request.onerror();}
        else if(isActivation(request)){h.requests.push(request);activation=request;}
        else respond(request);
    };
    h.w.document.querySelector('article button').click();
    h.q('[data-wake]').click();await h.settle();
    assert.equal(h.requests.filter(isActivation).length,1);
    assert.equal(activation.url,'http://127.0.0.1:17855/wake');
    assert.equal(activation.method,'POST');
    assert.equal(activation.headers.Authorization,'Bearer '+'a'.repeat(64));
    activation.onload({status:200,responseText:'{"ok":true}'});await h.settle();
    assert.equal(h.requests.filter(r=>r.method==='POST'&&r.url.endsWith('/jobs')).length,1);
    assert.equal(h.downloads.length,0);
});

test('launchd startup failure never falls back to Hazel or submits a job', async t => {
    const h=setup(t, sharedStorage({[LAUNCHD_MODE]:'launchd'}));await h.settle();
    h.w.GM_xmlhttpRequest=request=>{h.requests.push(request);request.onerror();};
    h.w.document.querySelector('article button').click();await h.settle();
    assert.equal(h.requests.filter(isActivation).length,1);
    assert.equal(h.requests.filter(r=>r.method==='POST'&&r.url.endsWith('/jobs')).length,0);
    assert.equal(h.downloads.length,0);
    assert.match(h.q('[data-message]').textContent,/macOS installation/);
});

test('launchd pairing is explicit, debounced and opens the requesting browser without a file', async t => {
    const h=setup(t, sharedStorage({[LAUNCHD_MODE]:'launchd'}));await h.settle();
    h.w.BEATPORTDL_CONFIG.getHelperToken=()=>'';
    Object.defineProperty(h.w.navigator,'userAgent',{value:'Mozilla/5.0 Version/27.0 Safari/605.1.15'});
    h.q('[data-repair-pair]').click();
    h.q('[data-repair-pair]').click();await h.settle();
    const requests=h.requests.filter(isActivation);
    assert.equal(requests.length,1);
    assert.equal(requests[0].url,'http://127.0.0.1:17855/pair');
    assert.equal(JSON.parse(requests[0].data).browser,'safari');
    assert.equal(requests[0].headers['X-Beatport-Setup'],'1');
    assert.equal(h.downloads.length,0);
});

test('historical failures stay collapsed, capped at ten, and do not set an error badge', async t => {
    const h=setup(t);
    h.setSnapshot({history_count:1000,jobs:Array.from({length:30},(_,i)=>({id:String(i),title:'Old track '+i,state:'failed',mode:'local',label:'Needs attention',updated:1,error:'Old failure'}))});
    h.open();await h.settle();
    assert.equal(h.q('[data-history]').open,false);
    assert.equal(h.q('[data-history-jobs]').children.length,10);
    assert.match(h.q('[data-history-title]').textContent,/latest 10 of 1000/);
    assert.equal(h.q('[data-toggle]').textContent,'Downloads');
    assert.equal(h.q('[data-jobs]').textContent,'No current downloads.');
});

test('current jobs remain separate and clear history preserves logs without an undo control', async t => {
    const h=setup(t);h.setSnapshot({jobs:[{id:'a',title:'Current',state:'processing',mode:'library',label:'Converting'},
        {id:'b',title:'Old',state:'completed',mode:'local',label:'Saved locally'}]});
    h.open();await h.settle();
    assert.equal(h.q('[data-jobs]').children.length,1);
    assert.equal(h.q('[data-toggle]').textContent,'Downloads · 1');
    h.w.confirm=()=>false;h.q('[data-clear-completed]').click();await h.settle();
    assert.equal(h.requests.filter(r=>r.method==='POST').length,0);
    let prompt='';h.w.confirm=message=>{prompt=message;return true;};h.q('[data-clear-completed]').click();await h.settle();
    assert(h.requests.some(r=>r.url.endsWith('/history/clear-completed')));
    assert.match(prompt,/retry log will be kept/);assert.doesNotMatch(prompt,/undo/i);
    assert.equal(h.q('[data-restore-history]'),null);
    assert.doesNotMatch(h.shadow.textContent,/Undo clear/);
});

test('Venus status button is disabled when connected and connects when disconnected', async t => {
    const h=setup(t);
    h.setSnapshot({venus:true,note:'Venus connected'});
    h.open();await h.settle();
    assert.equal(h.q('[data-venus]').hidden,true);
    const status=h.q('[data-connect]');
    assert.equal(status.hidden,true);assert.equal(status.disabled,true);
    assert.equal(h.q('[data-online]').textContent,'Venus connected');
    assert.equal(status.textContent,'Venus Connected');
    assert.doesNotMatch(h.q('[data-message]').textContent,/Venus connected/);
    const requests=h.requests.length;status.click();await h.settle();assert.equal(h.requests.length,requests);
    h.setSnapshot({venus:false,note:''});h.open();h.open();await h.settle();
    assert.equal(status.disabled,false);assert.equal(status.textContent,'Venus Disconnected');
    assert.equal(h.q('[data-venus]').hidden,false);
    status.click();await h.settle();assert(h.requests.some(r=>r.method==='POST'&&r.url.endsWith('/connect')));
});

test('paired browser has clear connection status and no prominent setup prompt', async t => {
    const h=setup(t);await h.settle();
    assert.equal(h.q('[data-pairing-status]').textContent,'Connected to local helper');
    assert.equal(h.q('[data-auto-pair]').hidden,true);
    assert.equal(h.q('[data-pair]').open,false);
});

test('automatic pairing needs no key and targets the requesting browser with one wake file', async t => {
    const h=setup(t);await h.settle();h.w.BEATPORTDL_CONFIG.getHelperToken=()=>'';
    Object.defineProperty(h.w.navigator,'userAgent',{value:'Mozilla/5.0 Chrome/150.0 Safari/537.36'});
    h.q('[data-wake]').click();await h.settle();
    assert.equal(h.q('[data-auto-pair]').hidden,false);
    h.q('[data-auto-pair]').click();h.q('[data-auto-pair]').click();
    assert.equal(h.downloads.length,1);
    assert.match(h.downloads[0].download,/^beatportdl-wake-pair-chrome-\d+\.txt$/);
    assert.match(h.q('[data-message]').textContent,/Approve Update in Tampermonkey/);
    assert.match(h.q('[data-message]').textContent,/resetting settings, cancel/);
    assert.equal(h.requests.filter(r=>r.method==='POST').length,0);
});

test('Safari pairing uses Safari and a rejected key shows a repair action', async t => {
    const h=setup(t);await h.settle();
    Object.defineProperty(h.w.navigator,'userAgent',{value:'Mozilla/5.0 Version/27.0 Safari/605.1.15'});
    h.w.GM_xmlhttpRequest=request=>request.onload({status:403,responseText:'{"error":"Helper pairing required."}'});
    h.open();await h.settle();
    assert.equal(h.q('[data-auto-pair]').hidden,false);
    assert.match(h.q('[data-pairing-status]').textContent,/needs repair/);
    h.q('[data-auto-pair]').click();
    assert.match(h.downloads[0].download,/^beatportdl-wake-pair-safari-/);
});

test('a browser-origin rejection is not mislabeled as broken pairing', async t => {
    const h=setup(t);await h.settle();
    h.w.GM_xmlhttpRequest=request=>request.onload(request.method==='POST'
        ? {status:403,responseText:JSON.stringify({code:'origin_rejected',error:'Browser request origin rejected; the pairing key is valid.'})}
        : {status:200,responseText:'{"ok":true}'});
    h.q('[data-connect]').click();await h.settle();
    assert.match(h.q('[data-message]').textContent,/pairing key is valid/);
    assert.equal(h.q('[data-auto-pair]').hidden,true);
    assert.doesNotMatch(h.q('[data-pairing-status]').textContent,/needs repair/);
});

for (const result of ['success','rejection','network error']) {
    test(`replaced pairing ignores a stale ${result} from the previous credential`, async t => {
        const h = setup(t, sharedStorage(), {deferJobs:true});
        let token = 'a'.repeat(64);
        h.w.BEATPORTDL_CONFIG.getHelperToken = () => token;
        h.w.BEATPORTDL_CONFIG.setHelperToken = value => { token=value; };
        h.open(); // Startup discovery and the foreground status read both use the old pairing.
        h.q('[data-token]').value = 'b'.repeat(64);
        h.q('[data-save]').click();
        for (const r of queueReads(h).reverse()) {
            if (result === 'network error') r.onerror();
            else if (result === 'rejection') r.onload({status:403,responseText:'{"code":"pairing_required","error":"Previous key refused"}'});
            else r.onload({status:200,responseText:'{"jobs":[{"id":"old","state":"queued","title":"Stale work"}]}'});
            await h.settle();
        }
        assert.match(h.q('[data-pairing-status]').textContent,/Pairing saved/);
        assert.equal(h.q('[data-wake]').hidden,false);
        assert.match(h.q('[data-message]').textContent,/Paired\. Click Start/);
        assert.doesNotMatch(h.q('[data-jobs]').textContent,/Stale work/);
        h.q('[data-wake]').click(); await h.settle();
        const read=queueReads(h).at(-1);
        assert.equal(read.headers.Authorization,'Bearer ' + token);
        read.onload({status:200,responseText:'{"jobs":[]}'}); await h.settle();
        assert.equal(h.q('[data-pairing-status]').hidden,true);
    });
}

test('a late status success cannot undo a newer action connection failure', async t => {
    const h = setup(t, sharedStorage(), {deferJobs:true,deferActions:true});
    await respondQueueRead(h,0,{});
    h.open();
    h.q('[data-connect]').click(); await h.settle();
    actionPosts(h)[0].onerror(); await h.settle();
    await respondQueueRead(h,1,{});
    assert.match(h.q('[data-pairing-status]').textContent,/helper asleep or unavailable/);
    assert.equal(h.q('[data-online]').textContent,'');
    assert.equal(h.q('[data-wake]').hidden,false,'the older poll cannot hide reconnect');
    assert.equal(h.q('[data-auto-pair]').hidden,true);
});

test('an old status rejection cannot replace a newer successful health check', async t => {
    const h = setup(t, sharedStorage(), {deferJobs:true,deferActions:true});
    await respondQueueRead(h,0,{});
    h.open();
    h.q('[data-connect]').click(); await h.settle(); // Health succeeded; the actual action is outstanding.
    queueReads(h)[1].onload({status:403,responseText:'{"code":"pairing_required","error":"Old refusal"}'});
    await h.settle();
    assert.equal(h.q('[data-pairing-status]').textContent,'Connected to local helper');
    assert.equal(h.q('[data-wake]').hidden,true);
    assert.doesNotMatch(h.q('[data-message]').textContent,/refusal|pairing|Earlier request/i);
    assert.equal(actionPosts(h).length,1);
});

test('changing pairing during the pre-action health check never reroutes a mutation to the replacement key', async t => {
    const h = setup(t); await h.settle();
    let token = 'a'.repeat(64), health;
    h.w.BEATPORTDL_CONFIG.getHelperToken = () => token;
    h.w.BEATPORTDL_CONFIG.setHelperToken = value => { token=value; };
    const respond = h.w.GM_xmlhttpRequest;
    h.w.GM_xmlhttpRequest = r => r.url.endsWith('/health') ? (health=r) : respond(r);
    h.q('[data-connect]').click(); await h.settle();
    h.q('[data-token]').value = 'b'.repeat(64); h.q('[data-save]').click();
    health.onload({status:200,responseText:'{"ok":true}'}); await h.settle();
    assert.equal(actionPosts(h).length,0);
    assert.equal(h.downloads.length,0);
    assert.match(h.q('[data-pairing-status]').textContent,/Pairing saved/);
});

// Control only window timers; lifecycle tests never wait on wall-clock polling.
function queueClock(h) {
    let nextId = 1;
    const timers = new Map();
    h.w.setTimeout = (fn, delay) => { const id = nextId++; timers.set(id, {fn, delay}); return id; };
    h.w.clearTimeout = id => timers.delete(id);
    return {
        delays: () => [...timers.values()].map(timer => timer.delay),
        async tick(delay) {
            const entry = [...timers].find(([, timer]) => timer.delay === delay);
            assert(entry, `expected a ${delay}ms timer`);
            timers.delete(entry[0]); entry[1].fn(); await h.settle();
        },
    };
}

const releaseURL = 'https://api.github.com/repos/gusthedev/beatport-local-downloader-userscript/contents/loader-version.txt?ref=main';
async function releaseTab(t, storage, version, lastModified = 0, identity = {}) {
    const script = {name:'Beatport Local Download Loader', namespace:'local.beatportdl.hazel.loader', version, lastModified, ...identity};
    const h = setup(t, storage, {script});
    const releases = [], original = h.w.GM_xmlhttpRequest;
    h.w.GM_xmlhttpRequest = r => {
        if (r.url === releaseURL) { releases.push(r); return {abort() { r.onabort(); }}; }
        return original(r);
    };
    h.setSnapshot({panel_version:2, issues:[]});
    h.open(); await h.settle();
    const clock = queueClock(h);
    const more = () => h.q('[data-view=settings]').click();
    const manual = () => h.q('[data-check-loader]').click();
    const message = () => h.q('[data-loader-status]').textContent;
    const notice = () => h.q('[data-installed-loader]').textContent;
    return {...h, clock, releases, more, manual, message, notice};
}

test('Settings distinguishes the active core, private loader build, available release and locally observed update', async t => {
    const storage = sharedStorage();
    const tab = await releaseTab(t, storage, '1.6.7.100', 100);
    assert.equal(tab.releases.length, 0);
    tab.more(); await tab.clock.tick(100);
    assert.equal(tab.q('[data-versions]').textContent,
        'Running loader 1.6.7.100 · Active core ' + source.match(/^\/\/ @version\s+(\S+)/m)[1]);
    const r = tab.releases[0];
    assert.equal(r.method, 'GET'); assert.equal(r.url, releaseURL);
    assert.equal(r.anonymous, true); assert.equal(r.redirect, 'error');
    assert.deepEqual({...r.headers}, {Accept:'application/vnd.github.raw+json'});
    for (const key of ['data','cookie','user','password']) assert(!(key in r));
    r.onload({status:200, responseText:'1.6.10\n'}); await tab.settle();
    assert.match(tab.message(), /1\.6\.10 available/); assert.equal(tab.notice(), '');
    const other = await releaseTab(t, storage, '1.6.10', 101);
    storage.flush({reverse:true});
    assert.match(tab.notice(), /1\.6\.10 installed\. Reload/);
    assert.match(tab.q('[data-versions]').textContent, /Running loader 1\.6\.7\.100/);
    other.more(); assert(!other.clock.delays().includes(100)); // same installation, no second check
    const restored = await releaseTab(t, storage, '1.6.7.100', 102);
    restored.more();
    storage.flush({reverse:true}); assert.equal(tab.notice(), '');
    assert.equal(restored.notice(), '');
    assert.match(other.notice(), /1\.6\.7\.100 installed\. Reload/);
    assert.equal(other.message(), 'Published loader: 1.6.10.');
    assert.match(restored.message(), /1\.6\.10 available/);
    await releaseTab(t, storage, '1.6.10', 103);
    other.w.dispatchEvent(new other.w.Event('pageshow'));
    assert.equal(other.notice(), '');
    assert(tab.requests.every(r => r.method === 'GET')); assert.equal(tab.downloads.length, 0);
});

test('stale starts cannot erase a higher loader when dates are missing or tied', async t => {
    const storage = sharedStorage();
    const old = await releaseTab(t, storage, '1.6.7');
    old.more();
    const higher = await releaseTab(t, storage, '1.6.8');
    higher.more();
    storage.flush();
    assert.match(old.notice(), /1\.6\.8 installed/);
    for (const stamp of [0,100]) {
        const stale = await releaseTab(t, storage, '1.6.7', stamp);
        stale.more();
        storage.flush({reverse:true});
        assert.match(stale.notice(), /1\.6\.8 installed/);
        assert.match(old.notice(), /1\.6\.8 installed/);
        assert.equal(higher.notice(), '');
        await releaseTab(t, storage, '1.6.8', 100);
    }
    assert.deepEqual(storage.get('beatportLoader.observedInstall.v1'), {version:'1.6.8',lastModified:100});
});

test('only a later local date confirms a private build downgrade, even offline', async t => {
    const h = await releaseTab(t, sharedStorage(), '1.6.7.75', 200);
    h.more(); await h.clock.tick(100);
    h.releases[0].onload({status:200,responseText:'1.6.6'}); await h.settle();
    assert.equal(h.notice(),'');
    for (const lastModified of [undefined,-1,100,200,300]) {
        Object.assign(h.w.GM_info.script, {version:'1.6.7.60',lastModified});
        h.w.dispatchEvent(new h.w.Event('focus'));
        assert.equal(h.notice(),lastModified === 300 ? 'Loader 1.6.7.60 installed. Reload this tab to use it.' : '');
    }
    h.manual(); await h.clock.tick(100);
    h.releases[1].onerror(); await h.settle();
    assert.match(h.message(), /Could not check GitHub/);
    assert.match(h.notice(), /1\.6\.7\.60 installed\. Reload/);
    assert.equal(h.releases.length,2);
});

test('a saved downgrade needs dates on both installations and never follows a stale observation', async t => {
    const storage = sharedStorage();
    const dated = await releaseTab(t, storage, '1.6.10', 200);
    const undated = await releaseTab(t, storage, '1.6.10');
    dated.more(); undated.more();
    for (const lastModified of [0,100,200,300]) {
        dated.w.GM_setValue('beatportLoader.observedInstall.v1',{version:'1.6.9',lastModified});
        storage.flush({reverse:true});
        assert.equal(dated.notice().includes('Reload'),lastModified === 300);
        assert.equal(undated.notice(),'');
    }
});

test('overlapping Settings opens share an attempt, manual bypasses the hour, time passing alone never polls', async t => {
    const storage = sharedStorage();
    const a = await releaseTab(t, storage, '1.6.7'), b = await releaseTab(t, storage, '1.6.7');
    let now = 1_800_000_000_000;
    a.w.Date.now = b.w.Date.now = () => now;
    a.more(); b.more();
    await a.clock.tick(100); assert(!b.clock.delays().includes(100));
    a.releases[0].onload({status:200, responseText:'1.6.7'}); await a.settle(); storage.flush();
    b.manual(); await b.clock.tick(100); b.releases[0].onerror(); await b.settle(); storage.flush();
    assert.match(a.message(), /Could not check GitHub.*Last known release: 1.6.7/);
    now += 3_599_999; a.close(); a.open(); assert(!a.clock.delays().includes(100));
    now++; assert.equal(a.releases.length, 1); // no hourly timer
    a.close(); a.open(); await a.clock.tick(100); assert.equal(a.releases.length, 2);
});

test('closing settings before dispatch cancels the claim; resume reads a private build update without a request', async t => {
    const storage = sharedStorage(), tab = await releaseTab(t, storage, '1.6.7.12', 10);
    tab.more(); tab.close(); await tab.clock.tick(100); assert.equal(tab.releases.length, 0);
    tab.open(); await tab.clock.tick(100); tab.releases[0].onload({status:200,responseText:'1.6.7'}); await tab.settle();
    assert.equal(tab.notice(), ''); assert.equal(tab.message(), 'Published loader: 1.6.7.');
    await releaseTab(t, storage, '1.6.7.13', 11);
    tab.w.dispatchEvent(new tab.w.Event('pageshow')); // remote storage notifications not delivered
    assert.match(tab.notice(), /1.6.7.13 installed/); assert.equal(tab.releases.length, 1);
});

test('bad, redirected, oversized and timed-out metadata never becomes an installation or executable code', async t => {
    const tab = await releaseTab(t, sharedStorage(), '1.6.7');
    tab.more(); await tab.clock.tick(100);
    tab.releases[0].onload({status:200,responseText:'1.6.8\r\n'}); await tab.settle();
    for (const response of [{status:404,responseText:'9.9.9'}, {status:200,finalUrl:'https://example.invalid/',responseText:'9.9.9'},
        ...['1.2.3.4','01.2.3', '1.2.3 extra', '1.2.3\n\n', '9'.repeat(80), 'window.badRelease = true', null].map(responseText=>({status:200,responseText}))]) {
        tab.manual(); await tab.clock.tick(100); tab.releases.at(-1).onload(response); await tab.settle();
        assert.match(tab.message(), /Could not check GitHub.*1\.6\.8/); assert.equal(tab.notice(), '');
    }
    tab.manual(); await tab.clock.tick(100); await tab.clock.tick(12000);
    tab.releases.at(-1).onload({status:200,responseText:'9.9.9'}); await tab.settle();
    assert.match(tab.message(), /Could not check GitHub.*1\.6\.8/); assert.equal(tab.w.badRelease, undefined);
});

test('sleeping helper and unavailable GitHub do not block cached settings; another identity cannot check', async t => {
    const tab = await releaseTab(t, sharedStorage(), '1.6.7');
    tab.w.GM_xmlhttpRequest = r => { assert.equal(r.method, 'GET'); r.onerror(); };
    tab.close(); tab.open(); await tab.settle();
    const details = tab.q('[data-loader-settings]');
    assert(!details.hidden); details.open = true; details.dispatchEvent(new tab.w.Event('toggle'));
    await tab.clock.tick(100); assert.match(tab.message(), /Could not check GitHub/);
    assert.match(tab.q('[data-versions]').textContent,/Running loader 1.6.7/);
    const foreign = await releaseTab(t, sharedStorage(), '9.0.0', 0, {namespace:'another.script'});
    foreign.more(); foreign.manual();
    assert(foreign.q('[data-check-loader]').disabled); assert.equal(foreign.releases.length, 0);
    assert(!foreign.clock.delays().includes(100));
});

function failQueueRequests(h, kind = 'network') {
    const respond = h.w.GM_xmlhttpRequest;
    h.w.GM_xmlhttpRequest = request => {
        h.requests.push(request);
        if (kind === 'timeout') request.ontimeout();
        else if (kind === 'http') request.onload({status:503, responseText:'{"error":"Temporarily unavailable"}'});
        else request.onerror();
    };
    return () => { h.w.GM_xmlhttpRequest = respond; };
}

function assertQueueReadsOnly(h) {
    assert(h.requests.every(request => request.method === 'GET' && request.url.endsWith('/jobs')));
    assert.equal(h.downloads.length, 0, 'observation must never create a Hazel wake file');
}

async function respondQueue(h, index, snapshot) {
    const request = h.requests[index];
    assert(request, `expected queue request ${index}`);
    request.onload({status:200, responseText:JSON.stringify({active:false, paused:false, jobs:[], ...snapshot})});
    await h.settle();
}

const queueReads = h => h.requests.filter(request => request.method === 'GET' && request.url.endsWith('/jobs'));
const respondQueueRead = (h, index, snapshot) => respondQueue(h, h.requests.indexOf(queueReads(h)[index]), snapshot);
const actionPosts = h => h.requests.filter(request => request.method === 'POST');
async function respondAction(h, index, status = 200) {
    const request = actionPosts(h)[index];
    assert(request, `expected action request ${index}`);
    request.onload({status, responseText:JSON.stringify(status === 200 ? {accepted:true} : {error:'Action refused'})});
    await h.settle();
}

for (const endpoint of ['/jobs','/summary']) {
    for (const action of ['/retry','/retry-failed']) {
        test(`retry guard: ${action} spans an older ${endpoint} and its follow-up`, async t => {
            const h = setup(t, sharedStorage(), {deferJobs:true, deferActions:true});
            const snapshot = updated => {
                const job = trackJob('library','failed','work',updated);
                return {jobs:[job], retryable_count:1, ...(endpoint === '/summary' ? {panel_version:2,issues:[job]} : {})};
            };
            await respondQueueRead(h,0,snapshot(1));
            const reads = [], send = h.w.GM_xmlhttpRequest;
            h.w.GM_xmlhttpRequest = request => {
                if (request.method !== 'GET' || !request.url.endsWith(endpoint)) return send(request);
                reads.push(h.requests.length);
                h.requests.push(request);
            };
            h.open();
            let prompts = 0;
            h.w.confirm = () => { prompts++; return true; };
            const all = h.q('[data-retry-failed]');
            const target = action === '/retry' ? h.w.document.querySelector('article button') : all;
            target.click(); await h.settle();
            await respondAction(h,0);
            for (let i = 0; i < 2; i++) {
                assert.equal(reads.length,i + 1);
                onceMenu(h,'library').click();
                all.click(); await h.settle();
                assert.equal(prompts,1);
                assert.equal(actionPosts(h).length,1);
                await respondQueue(h,reads[i],snapshot(i + 1));
            }
            target.click(); await h.settle();
            assert.equal(prompts,2,'a fresh failure on the same job must be retryable');
            assert.deepEqual(actionPosts(h).map(r=>new URL(r.url).pathname),[action,action]);
        });
    }
}

test('retry guard: a second destination supersedes the first refresh without unlocking either job', async t => {
    const h = setup(t,sharedStorage(),{deferJobs:true,deferActions:true});
    const local = trackJob('local','failed','download');
    const venus = {...trackJob('library','waiting_venus','transfer'),error:'offline'};
    const failed = {jobs:[local,venus],retryable_count:2};
    await respondQueueRead(h,0,failed);
    h.w.confirm = () => true;
    const retry = async mode => { onceMenu(h,mode).click(); await h.settle(); };
    const ids = () => actionPosts(h).map(r => JSON.parse(r.data).id);
    await retry('local');
    await respondAction(h,0); // First post-action read starts.
    await retry('library');
    assert.deepEqual(ids(),['download','transfer']);
    await respondAction(h,1);
    assert.equal(queueReads(h).length,2,'the second action must not start a parallel read');
    await respondQueueRead(h,1,failed);
    assert.equal(queueReads(h).length,3);
    await retry('local');
    await retry('library');
    assert.deepEqual(ids(),['download','transfer'],'both guards last through the replacement read');
    await respondQueueRead(h,2,{jobs:[{...local,state:'queued'},{...venus,updated:2}]});
    await retry('local');
    await retry('library');
    assert.deepEqual(ids(),['download','transfer','transfer'],'only the newly failed transfer can retry');
});

test('retry guard: a suspended bulk retry survives a stale timeout and recovers passively after disconnection', async t => {
    const h = setup(t,sharedStorage(),{deferJobs:true,deferActions:true}), clock = queueClock(h);
    await respondQueueRead(h,0,{jobs:[trackJob('local','failed','work')],retryable_count:1});
    h.open(); // Hold the older status read.
    h.w.confirm = () => true;
    const all = h.q('[data-retry-failed]');
    all.click(); await h.settle();
    h.w.dispatchEvent(new h.w.PageTransitionEvent('pagehide',{persisted:true}));
    await respondAction(h,0);
    queueReads(h)[1].ontimeout(); await h.settle();
    assert.equal(queueReads(h).length,2,'no reads while suspended');
    h.w.dispatchEvent(new h.w.PageTransitionEvent('pageshow',{persisted:true}));
    assert.equal(queueReads(h).length,3);
    onceMenu(h,'local').click();
    all.click(); await h.settle();
    assert.equal(actionPosts(h).length,1,'neither retry control can resubmit before the refresh');
    queueReads(h)[2].onerror(); await h.settle();
    await clock.tick(1500);
    await respondQueueRead(h,3,{jobs:[],retryable_count:0});
    assert.equal(all.hidden,true);
    assert.deepEqual(actionPosts(h).map(r=>new URL(r.url).pathname),['/retry-failed']);
    assert(!h.requests.some(isActivation));
    assert.equal(h.downloads.length,0);
});

test('retry guard: a failed refresh releases only retries whose POST already finished', async t => {
    const h = setup(t, sharedStorage(), {deferJobs:true, deferActions:true});
    const failed = mode => trackJob(mode,'failed',mode);
    await respondQueueRead(h,0,{jobs:[failed('local'),failed('library')]});
    h.w.confirm = () => true;
    const send = async mode => { onceMenu(h,mode).click(); await h.settle(); };
    const ids = () => actionPosts(h).map(r=>JSON.parse(r.data).id);
    await send('local');
    await send('library');
    await respondAction(h,0);
    queueReads(h)[1].onerror(); await h.settle();
    await send('library');
    assert.deepEqual(ids(),['local','library']);
    await send('local');
    assert.deepEqual(ids(),['local','library','local']);
    assert.equal(h.downloads.length,0);
});

test('retry guard: an accepted retry waits for the first refresh after page restore', async t => {
    const h = setup(t, sharedStorage(), {deferJobs:true, deferActions:true});
    await respondQueueRead(h,0,{jobs:[trackJob('library','failed','work')]});
    h.w.confirm = () => true;
    const icon = h.w.document.querySelector('article button');
    icon.click(); await h.settle();
    h.w.dispatchEvent(new h.w.PageTransitionEvent('pagehide',{persisted:true}));
    await respondAction(h,0);
    assert.equal(queueReads(h).length,1);
    h.w.dispatchEvent(new h.w.PageTransitionEvent('pageshow',{persisted:true}));
    assert.equal(queueReads(h).length,2);
    icon.click(); await h.settle();
    assert.equal(actionPosts(h).length,1);
    await respondQueueRead(h,1,{jobs:[trackJob('library','failed','work',2)]});
    icon.click(); await h.settle();
    assert.equal(actionPosts(h).length,2);
});

test('successful retry during a pending read drains a fresh queue read after stale idle completion', async t => {
    const h = setup(t, sharedStorage(), {deferJobs:true}), clock = queueClock(h);
    await respondQueueRead(h, 0, {jobs:[failure('work', 100)]});
    h.open();
    h.q('[data-history-jobs] button').click();
    await h.settle();
    h.close();
    assert(h.requests.some(request => request.method === 'POST' && request.url.endsWith('/retry')));
    assert.equal(queueReads(h).length, 2, 'the existing queue read stays single-flight');
    await respondQueueRead(h, 1, {idle_remaining:0});
    assert.equal(queueReads(h).length, 3, 'successful retry must not lose its refresh to the stale idle response');
    await respondQueueRead(h, 2, {active:true, jobs:[{id:'work', title:'Retrying work', state:'queued'}]});
    assert.match(h.q('[data-jobs]').textContent, /Retrying work/);
    assert.deepEqual(clock.delays(), [1500]);
    await clock.tick(1500);
    await respondQueueRead(h, 3, {idle_remaining:0});
    assert.deepEqual(clock.delays(), [], 'idle completion ends observation');
    assert.equal(h.downloads.length, 0, 'status refresh never wakes the helper');
});

for (const [name, selector, endpoint, initial, fresh] of [
    ['Retry all', '[data-retry-failed]', '/retry-failed', {retryable_count:1}, {active:true}],
    ['Pause', '[data-pause]', '/pause', {}, {paused:true}],
    ['Resume', '[data-pause]', '/resume', {paused:true}, {active:true}],
    ['Clear completed', '[data-clear-completed]', '/history/clear-completed', {completed_history_count:1}, {}],
    ['Clear failed', '[data-clear-failed]', '/history/clear-failed', {failed_history_count:1}, {}],
    ['Connect', '[data-connect]', '/connect', {}, {venus:true}],
    ['Add list', '[data-add]', '/jobs', {}, {active:true}],
    ['Save account', '[data-account-save]', '/account', {}, {}],
    ['Download track', null, '/jobs', {}, {active:true}],
]) {
    test(`${name} coalesces its refresh behind a pending queue read`, async t => {
        const h = setup(t, sharedStorage(), {deferJobs:true}), clock = queueClock(h);
        await respondQueueRead(h, 0, {history_count:1, jobs:[failure('old', 100)], ...initial});
        h.w.confirm = () => true;
        h.q('[data-links]').value = 'https://www.beatport.com/track/example/123';
        h.q('[data-account-username]').value = 'fixture';
        h.q('[data-account-password]').value = 'fixture';
        h.open();
        if (selector) h.q(selector).click();
        else h.w.document.querySelector('article button').click();
        await h.settle();
        h.close();
        assert(actionPosts(h).some(request => request.url.endsWith(endpoint)));
        assert.equal(queueReads(h).length, 2);
        await respondQueueRead(h, 1, {idle_remaining:0, download_revision:revisionA, note:'Obsolete snapshot'});
        assert.equal(queueReads(h).length, 3);
        assert.doesNotMatch(h.q('[data-message]').textContent, /Obsolete snapshot/);
        assert.equal(downloadRequests(h).length, 0, 'obsolete queue data must not start a download-record sync');
        await respondQueueRead(h, 2, {history_count:0, note:'Updated after action', ...fresh});
        assert.equal(h.q('[data-history-title]').textContent, 'History · empty');
        assert.equal(h.q('[data-message]').textContent, fresh.paused ? 'Queue saved and paused.' : 'Updated after action');
        assert.equal(h.q('[data-pause]').textContent, fresh.paused ? 'Resume queue' : 'Pause after current job');
        assert.equal(h.q('[data-connect]').disabled, !!fresh.venus);
        if (fresh.active) {
            await clock.tick(1500);
            await respondQueueRead(h, 3, {idle_remaining:0});
        }
        // Download feedback uses unrelated UI timers; it must not wake the helper.
        if (selector) assert.deepEqual(clock.delays(), []);
        assert.equal(actionPosts(h).length, 1);
        assert.equal(h.downloads.length, 0);
    });
}

test('overlapping successful actions coalesce per read and a later action drains again', async t => {
    const h = setup(t, sharedStorage(), {deferJobs:true, deferActions:true}), clock = queueClock(h);
    await respondQueueRead(h, 0, {});
    h.open();
    for (let i = 0; i < 3; i++) h.q('[data-pause]').click();
    await h.settle();
    for (const index of [2, 0, 1]) await respondAction(h, index);
    assert.equal(queueReads(h).length, 2, 'actions must not run concurrent queue reads');
    await respondQueueRead(h, 1, {note:'Stale first read'});
    assert.equal(queueReads(h).length, 3, 'three completed actions need only one fresh read');
    h.q('[data-pause]').click(); await h.settle();
    await respondAction(h, 3);
    await respondQueueRead(h, 2, {note:'Stale second read'});
    assert.equal(queueReads(h).length, 4, 'an action during the drain still needs a later read');
    await respondQueueRead(h, 3, {paused:true});
    assert.equal(h.q('[data-message]').textContent, 'Queue saved and paused.');
    assert.deepEqual(clock.delays(), []);
    assert.equal(h.downloads.length, 0);
});

test('ordinary overlapping observations do not request a trailing refresh', async t => {
    const h = setup(t, sharedStorage(), {deferJobs:true}), clock = queueClock(h);
    await respondQueueRead(h, 0, {});
    h.open();
    for (let i = 0; i < 3; i++) h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
    await respondQueueRead(h, 1, {});
    assert.equal(queueReads(h).length, 2);
    assert.deepEqual(clock.delays(), []);
    assertQueueReadsOnly(h);
});

for (const kind of ['network', 'timeout', 'http']) {
    test(`failed ${kind} action does not queue a refresh or retry the mutation`, async t => {
        const h = setup(t, sharedStorage(), {deferJobs:true, deferActions:true}), clock = queueClock(h);
        await respondQueueRead(h, 0, {});
        h.open();
        h.q('[data-pause]').click(); await h.settle();
        const request = actionPosts(h)[0];
        if (kind === 'http') await respondAction(h, 0, 503);
        else { request[kind === 'timeout' ? 'ontimeout' : 'onerror'](); await h.settle(); }
        assert.match(h.q('[data-message]').textContent, /Action refused|Helper asleep|Helper did not respond/);
        assert.equal(h.q('[data-toggle]').textContent, 'Downloads !');
        await respondQueueRead(h, 1, {});
        assert.equal(queueReads(h).length, 2, 'failed actions do not invalidate the outstanding read');
        assert.deepEqual(clock.delays(), []);
        assert.equal(actionPosts(h).length, 1);
        assert.equal(h.downloads.length, 0);
    });
}

test('a failed action cannot cancel a successful action awaiting fresh status', async t => {
    const h = setup(t, sharedStorage(), {deferJobs:true, deferActions:true}), clock = queueClock(h);
    await respondQueueRead(h, 0, {});
    h.open();
    h.q('[data-pause]').click(); h.q('[data-connect]').click();
    await h.settle();
    await respondAction(h, 0); await respondAction(h, 1, 503);
    await respondQueueRead(h, 1, {});
    assert.equal(queueReads(h).length, 3);
    await respondQueueRead(h, 2, {paused:true});
    assert.equal(h.q('[data-pause]').textContent, 'Resume queue');
    assert.deepEqual(clock.delays(), []);
});

for (const kind of ['network', 'timeout', 'http', 'malformed']) {
    test(`action refresh survives ${kind} read failures, recovers, and returns to idle`, async t => {
        const h = setup(t, sharedStorage(), {deferJobs:true}), clock = queueClock(h);
        await respondQueueRead(h, 0, {});
        h.open();
        h.q('[data-pause]').click(); await h.settle();
        h.close();
        async function fail(index) {
            const request = queueReads(h)[index];
            if (kind === 'network') request.onerror();
            else if (kind === 'timeout') request.ontimeout();
            else request.onload({status:kind === 'http' ? 503 : 200, responseText:kind === 'http' ? '{"error":"Unavailable"}' : '{'});
            await h.settle();
        }
        await fail(1);
        assert.equal(queueReads(h).length, 3, 'the failed pre-action read still drains the pending refresh');
        assert.deepEqual(clock.delays(), []);
        await fail(2);
        assert.deepEqual(clock.delays(), [1500], 'the failed action refresh retains a bounded observation retry');
        await clock.tick(1500); await fail(3);
        assert.deepEqual(clock.delays(), [3000]);
        await clock.tick(3000);
        await respondQueueRead(h, 4, {paused:true, idle_remaining:180});
        assert.equal(h.q('[data-pause]').textContent, 'Resume queue');
        assert.equal(h.q('[data-pairing-status]').textContent, 'Connected to local helper');
        assert.deepEqual(clock.delays(), [], 'an idle collapsed helper gets no further requests');
        assert.equal(actionPosts(h).length, 1, 'recovery never repeats the action');
        assert.equal(h.downloads.length, 0);
    });
}

test('action refresh retries stop after four attempts and a later action can recover', async t => {
    const h = setup(t, sharedStorage(), {deferJobs:true}), clock = queueClock(h);
    await respondQueueRead(h, 0, {});
    h.q('[data-pause]').click(); await h.settle();
    queueReads(h)[1].onerror(); await h.settle();
    let index = 2;
    for (const delay of [1500, 3000, 6000, 12000]) {
        assert.deepEqual(clock.delays(), [delay]);
        await clock.tick(delay);
        queueReads(h)[index++].onerror(); await h.settle();
    }
    assert.equal(queueReads(h).length, 6, 'initial discovery plus failed refresh and four retries');
    assert.deepEqual(clock.delays(), []);
    h.w.dispatchEvent(new h.w.PageTransitionEvent('pagehide', {persisted:true}));
    h.w.dispatchEvent(new h.w.PageTransitionEvent('pageshow', {persisted:true}));
    await h.settle();
    assert.equal(queueReads(h).length, 6, 'restoration does not replenish exhausted action retries');
    h.q('[data-pause]').click(); await h.settle();
    queueReads(h)[6].onerror(); await h.settle();
    assert.deepEqual(clock.delays(), [1500], 'a new successful action gets its own bounded refresh budget');
    await clock.tick(1500); await respondQueueRead(h, 7, {paused:true});
    assert.deepEqual(clock.delays(), []);
    assert.equal(actionPosts(h).length, 2);
    assert.equal(h.downloads.length, 0);
});

test('remote acknowledgment survives a stale action response and a fresh failure still alerts', async t => {
    const storage = sharedStorage({[ALERTS_SINCE_KEY]:50});
    const a = setup(t, storage), b = setup(t, storage, {deferJobs:true}), clock = queueClock(b);
    await showFailures(a, [failure('same', 100)]);
    await respondQueueRead(b, 0, {jobs:[failure('same', 100)]});
    b.open();
    b.q('[data-history-jobs] button').click(); await b.settle();
    b.close();
    reviewHistory(a); storage.flush();
    const button = b.q('[data-toggle]');
    await respondQueueRead(b, 1, {jobs:[failure('same', 120)]});
    assert.equal(button.classList.contains('needs-attention'), false, 'a superseded response cannot raise stale failure attention');
    await respondQueueRead(b, 2, {jobs:[failure('same', 130)]});
    assert.equal(button.classList.contains('needs-attention'), true);
    assert.match(button.textContent, /1 to check/);
    assert.deepEqual(storage.get(SEEN_KEY), {same:100});
    assert.deepEqual(clock.delays(), []);
});

test('discovery of active work follows progress even after reloading a collapsed tab', async t => {
    const h = setup(t, sharedStorage(), {deferJobs:true});
    const clock = queueClock(h), button = h.q('[data-toggle]');
    await respondQueue(h, 0, {active:true, current_count:2, jobs:[{id:'work', title:'Discovered work', state:'downloading'}]});
    assert.match(h.q('[data-jobs]').textContent, /Discovered work/);
    assert.equal(button.textContent, 'Downloads · 2');
    assert.equal(h.q('[data-pairing-status]').textContent, 'Connected to local helper');
    assert.deepEqual(clock.delays(), [1500]);
    assert.equal(h.requests.length, 1);
    button.click(); h.close();
    h.requests[1].onerror(); await h.settle();
    assert.deepEqual(clock.delays(), [1500], 'accepted discovery can establish active work for recovery');
    assertQueueReadsOnly(h);
});

for (const startupFirst of [true, false]) {
    test(`startup discovery ${startupFirst ? 'before' : 'after'} the foreground response preserves the latest idle queue`, async t => {
        const h = setup(t, sharedStorage({[ALERTS_SINCE_KEY]:50}), {deferJobs:true});
        const clock = queueClock(h), button = h.q('[data-toggle]');
        button.click(); h.close();
        assert.equal(h.requests.length, 2);
        const startup = {active:true, current_count:8, jobs:[{id:'old', title:'Old work', state:'downloading'}]};
        const foreground = {idle_remaining:0, current_count:0, history_count:7, retryable_count:1,
            jobs:[failure('Latest failure', 100)]};
        if (startupFirst) {
            await respondQueue(h, 0, startup);
            assert.doesNotMatch(h.q('[data-jobs]').textContent, /Old work/,
                'starting the foreground request immediately supersedes discovery');
        }
        await respondQueue(h, 1, foreground);
        if (!startupFirst) await respondQueue(h, 0, startup);
        assert.equal(h.q('[data-jobs]').textContent, 'No current downloads.');
        assert.match(h.q('[data-history-jobs]').textContent, /Latest failure/);
        assert.equal(h.q('[data-history-title]').textContent, 'History · latest 1 of 7');
        assert.equal(h.q('[data-retry-failed]').textContent, 'Retry failed jobs (1)');
        assert.equal(button.textContent, 'Downloads · 1 to check');
        assert.equal(button.classList.contains('needs-attention'), true);
        assert.deepEqual(clock.delays(), []);
        h.w.document.dispatchEvent(new h.w.Event('visibilitychange')); await h.settle();
        assert.equal(h.requests.length, 2, 'a late startup snapshot must not revive collapsed idle polling');
        assertQueueReadsOnly(h);
    });
}

test('late startup idle data cannot replace active counts or prevent recovery and later failure attention', async t => {
    const h = setup(t, sharedStorage({[ALERTS_SINCE_KEY]:50}), {deferJobs:true});
    const clock = queueClock(h), button = h.q('[data-toggle]');
    button.click(); h.close();
    await respondQueue(h, 1, {active:true, current_count:3, jobs:[{id:'work', title:'Current work', state:'processing'}]});
    await respondQueue(h, 0, {jobs:[failure('Old failure', 90)]});
    assert.match(h.q('[data-jobs]').textContent, /Current work/);
    assert.match(h.q('[data-jobs]').textContent, /Showing 1 of 3 current jobs/);
    assert.equal(button.textContent, 'Downloads · 3');
    assert.equal(button.classList.contains('needs-attention'), false);
    assert.deepEqual(clock.delays(), [1500]);
    await clock.tick(1500); h.requests[2].onerror(); await h.settle();
    assert.deepEqual(clock.delays(), [1500], 'fresh active work retains its retry budget');
    await clock.tick(1500);
    await respondQueue(h, 3, {jobs:[failure('work', 100)]});
    assert.equal(button.classList.contains('needs-attention'), true);
    assert.equal(button.textContent, 'Downloads · 1 to check');
    assert.deepEqual(clock.delays(), []);
    assertQueueReadsOnly(h);
});

for (const kind of ['network', 'timeout', 'http', 'pairing']) {
    test(`late startup ${kind} failure cannot regress a successful foreground status`, async t => {
        const h = setup(t, sharedStorage(), {deferJobs:true});
        const clock = queueClock(h), button = h.q('[data-toggle]');
        button.click(); h.close();
        await respondQueue(h, 1, {active:true, current_count:2, jobs:[{id:'work', title:'Current work', state:'downloading'}]});
        const startup = h.requests[0];
        if (kind === 'network') startup.onerror();
        else if (kind === 'timeout') startup.ontimeout();
        else startup.onload({status:kind === 'pairing' ? 403 : 503, responseText:JSON.stringify({error:'Late startup failure'})});
        await h.settle();
        assert.equal(h.q('[data-pairing-status]').textContent, 'Connected to local helper');
        assert.equal(h.q('[data-auto-pair]').hidden, true);
        assert.match(h.q('[data-message]').textContent, /Working/);
        assert.equal(button.textContent, 'Downloads · 2');
        assert.equal(button.classList.contains('needs-attention'), false);
        assert.deepEqual(clock.delays(), [1500]);
        await clock.tick(1500);
        assert.equal(h.requests.length, 3, 'late discovery failure must not add retries');
        await respondQueue(h, 2, {});
        assert.deepEqual(clock.delays(), []);
        assertQueueReadsOnly(h);
    });
}

test('late startup success cannot erase a foreground failure and explicit polling can recover', async t => {
    const h = setup(t, sharedStorage(), {deferJobs:true});
    const clock = queueClock(h), button = h.q('[data-toggle]');
    button.click(); h.close();
    h.requests[1].onerror(); await h.settle();
    await respondQueue(h, 0, {active:true, current_count:4, jobs:[{id:'old', title:'Old work', state:'downloading'}]});
    assert.match(h.q('[data-pairing-status]').textContent, /helper asleep or unavailable/);
    assert.match(h.q('[data-message]').textContent, /Helper asleep or unavailable/);
    assert.doesNotMatch(h.q('[data-jobs]').textContent, /Old work/);
    assert.equal(button.textContent, 'Downloads');
    assert.deepEqual(clock.delays(), []);
    h.w.document.dispatchEvent(new h.w.Event('visibilitychange')); await h.settle();
    assert.equal(h.requests.length, 2, 'unknown active work does not grant automatic retries');
    button.click();
    await respondQueue(h, 2, {active:true, jobs:[{id:'new', title:'Recovered work', state:'processing'}]});
    assert.match(h.q('[data-jobs]').textContent, /Recovered work/);
    assert.equal(h.q('[data-pairing-status]').textContent, 'Connected to local helper');
    assert.deepEqual(clock.delays(), [1500]);
    assertQueueReadsOnly(h);
});

for (const kind of ['network', 'timeout', 'http']) {
    test(`transient ${kind} failure recovers collapsed active observation and later failure attention`, async t => {
        const h = setup(t); await h.settle(); const clock = queueClock(h);
        const button = h.q('[data-toggle]');
        // Unpaused queued work also warrants recovery without snapshot.active.
        h.setSnapshot({active:kind !== 'http', jobs:[{id:'work', state:kind === 'http' ? 'queued' : 'downloading', title:'Track'}]});
        button.click(); await h.settle(); h.close();
        const recover = failQueueRequests(h, kind), before = h.requests.length;
        await clock.tick(1500);
        assert.equal(h.requests.length, before + 1);
        assert.deepEqual(clock.delays(), [1500], 'active observation must survive a failed GET');
        assert.equal(button.classList.contains('needs-attention'), false, 'a transport failure is not a failed download');

        recover(); await clock.tick(1500);
        assert.equal(h.requests.length, before + 2);
        assert.deepEqual(clock.delays(), [1500]);
        h.setSnapshot({active:false, idle_remaining:180, jobs:[failure('work', Date.now()/1000 + 1)]});
        await clock.tick(1500);
        assert.equal(h.q('[data-panel]').hidden, true);
        assert.equal(button.classList.contains('needs-attention'), true);
        assert.match(button.textContent, /1 to check/);
        assert.deepEqual(clock.delays(), [], 'a fresh idle snapshot ends collapsed observation');
        assertQueueReadsOnly(h);
    });
}

test('active recovery backs off, resets after success, and stops after four failed retries', async t => {
    const h = setup(t); await h.settle(); const clock = queueClock(h);
    const button = h.q('[data-toggle]');
    h.setSnapshot({active:true, jobs:[{id:'work', state:'processing', title:'Track'}]});
    button.click(); await h.settle(); h.close();
    const recover = failQueueRequests(h);
    await clock.tick(1500); await clock.tick(1500);
    assert.deepEqual(clock.delays(), [3000]);
    recover(); await clock.tick(3000);
    assert.deepEqual(clock.delays(), [1500]);

    const recoverAgain = failQueueRequests(h), before = h.requests.length;
    await clock.tick(1500);
    for (const delay of [1500, 3000, 6000, 12000]) {
        assert.deepEqual(clock.delays(), [delay]);
        await clock.tick(delay);
    }
    assert.equal(h.requests.length, before + 5, 'one failed poll plus four bounded retries');
    assert.deepEqual(clock.delays(), []);
    h.w.dispatchEvent(new h.w.PageTransitionEvent('pagehide', {persisted:true}));
    h.w.dispatchEvent(new h.w.PageTransitionEvent('pageshow', {persisted:true}));
    await h.settle();
    assert.equal(h.requests.length, before + 5, 'restoring a collapsed page must not replenish exhausted retries');
    recoverAgain(); button.click(); await h.settle();
    assert.deepEqual(clock.delays(), [1500], 'an explicit refresh can restart observation');
    assertQueueReadsOnly(h);
});

for (const state of ['idle', 'paused', 'waiting_venus']) {
    test(`${state} helper request failure stops observation without waking the helper`, async t => {
        const h = setup(t); await h.settle(); const clock = queueClock(h);
        h.setSnapshot({active:false, paused:state === 'paused', idle_remaining:180,
            jobs:state === 'idle' ? [] : [{id:'work', title:'Track', state:state === 'paused' ? 'queued' : state}]});
        h.open(); await h.settle();
        assert.deepEqual(clock.delays(), [1000, 10000]);
        failQueueRequests(h); await clock.tick(10000);
        assert.deepEqual(clock.delays(), [], 'an idle deadline does not grant active-work retries');
        h.close();
        const before = h.requests.length;
        h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
        await h.settle(); assert.equal(h.requests.length, before);
        assertQueueReadsOnly(h);
    });
}

test('an unavailable helper with no known active work is not retried', async t => {
    const h = setup(t); await h.settle(); const clock = queueClock(h);
    failQueueRequests(h);
    h.open(); await h.settle();
    assert.deepEqual(clock.delays(), []);
    assertQueueReadsOnly(h);
});

test('cross-tab acknowledgment during an outage survives recovery and a later failure still alerts', async t => {
    const storage = sharedStorage({[ALERTS_SINCE_KEY]:50});
    const a = setup(t, storage), b = setup(t, storage);
    await Promise.all([a.settle(), b.settle()]);
    const clock = queueClock(b), button = b.q('[data-toggle]');
    await showFailures(a, [failure('same', 120)]);
    b.setSnapshot({active:true});
    await showFailures(b, [failure('same', 100), {id:'work', title:'Track', state:'downloading'}]);
    b.close();
    const recover = failQueueRequests(b);
    await clock.tick(1500);
    const before = b.requests.length;
    reviewHistory(a); storage.flush();
    assert.equal(b.requests.length, before, 'remote review must not initiate a request');
    assert.deepEqual(clock.delays(), [1500]);
    recover(); await clock.tick(1500);
    assert.equal(button.classList.contains('needs-attention'), false);
    assert.deepEqual(storage.get(SEEN_KEY), {same:120});
    b.setSnapshot({active:false, jobs:[failure('same', 130)]});
    await clock.tick(1500);
    assert.equal(button.classList.contains('needs-attention'), true);
    assert.deepEqual(storage.get(SEEN_KEY), {same:120});
    assert.deepEqual(clock.delays(), []);
    assertQueueReadsOnly(a); assertQueueReadsOnly(b);
});

for (const lifecycle of ['visibility', 'bfcache']) {
    function suspend(h) {
        if (lifecycle === 'visibility') {
            Object.defineProperty(h.w.document, 'hidden', {configurable:true, value:true});
            h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
        } else h.w.dispatchEvent(new h.w.PageTransitionEvent('pagehide', {persisted:true}));
    }
    function restore(h) {
        if (lifecycle === 'visibility') {
            Object.defineProperty(h.w.document, 'hidden', {configurable:true, value:false});
            h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
        } else h.w.dispatchEvent(new h.w.PageTransitionEvent('pageshow', {persisted:true}));
    }

    test(`${lifecycle}: a pending read cannot acknowledge unseen Issues until the tab returns`, async t => {
        const storage = sharedStorage({[ALERTS_SINCE_KEY]:50});
        const h = enhanced(t,{},()=>null,storage);
        await h.settle();
        h.q('[data-view=issues]').click();
        let read;
        h.w.GM_xmlhttpRequest = r => { read=r; };
        h.w.document.dispatchEvent(new h.w.Event('visibilitychange')); await h.settle();
        assert(read.url.endsWith('/summary'));
        suspend(h);
        read.onload({status:200,responseText:JSON.stringify({...h.data,issues:[failure('unseen',100)]})});
        await h.settle();
        assert.equal(storage.get(SEEN_KEY)?.unseen,undefined);
        restore(h); await h.settle();
        assert.equal(storage.get(SEEN_KEY)?.unseen,100);
    });

    for (const pendingRead of [false, true]) {
        test(`${lifecycle}: successful action while suspended retains refresh ${pendingRead ? 'behind a pending read' : 'without a running read'}`, async t => {
            const h = setup(t, sharedStorage(), {deferJobs:true, deferActions:true}), clock = queueClock(h);
            await respondQueueRead(h, 0, {});
            if (pendingRead) {
                h.open();
                h.close();
            }
            h.q('[data-pause]').click(); await h.settle();
            suspend(h);
            await respondAction(h, 0);
            if (pendingRead) await respondQueueRead(h, 1, {idle_remaining:0});
            const before = queueReads(h).length;
            assert.equal(before, pendingRead ? 2 : 1);
            assert.deepEqual(clock.delays(), []);
            restore(h); restore(h); await h.settle();
            assert.equal(queueReads(h).length, before + 1, 'restoration drains one fresh read even while collapsed');
            queueReads(h)[before].onerror(); await h.settle();
            assert.deepEqual(clock.delays(), [1500]);
            suspend(h); restore(h); await h.settle();
            queueReads(h)[before + 1].onerror(); await h.settle();
            assert.deepEqual(clock.delays(), [3000], 'restoration must not reset action recovery attempts');
            await clock.tick(3000);
            await respondQueueRead(h, before + 2, {paused:true, idle_remaining:180});
            assert.equal(h.q('[data-pause]').textContent, 'Resume queue');
            assert.deepEqual(clock.delays(), []);
            suspend(h); restore(h); await h.settle();
            assert.equal(queueReads(h).length, before + 3, 'idle restoration does not restart polling');
            assert.equal(actionPosts(h).length, 1);
            assert.equal(h.downloads.length, 0);
        });
    }

    test(`${lifecycle}: late startup discovery cannot replace active state while suspended`, async t => {
        const h = setup(t, sharedStorage({[ALERTS_SINCE_KEY]:50}), {deferJobs:true});
        const clock = queueClock(h), button = h.q('[data-toggle]');
        button.click(); h.close();
        await respondQueue(h, 1, {active:true, jobs:[{id:'work', title:'Current work', state:'downloading'}]});
        suspend(h);
        await respondQueue(h, 0, {idle_remaining:180, jobs:[failure('Old failure', 90)]});
        assert.match(h.q('[data-jobs]').textContent, /Current work/);
        assert.equal(button.classList.contains('needs-attention'), false);
        assert.deepEqual(clock.delays(), []);
        restore(h); restore(h); await h.settle();
        assert.equal(h.requests.length, 3, 'restore issues only one foreground request');
        suspend(h); h.requests[2].onerror(); await h.settle();
        assert.deepEqual(clock.delays(), []);
        restore(h); await h.settle();
        assert.equal(h.requests.length, 4, 'pending active-work recovery survives suspension');
        await respondQueue(h, 3, {jobs:[failure('work', 100)]});
        assert.equal(button.classList.contains('needs-attention'), true);
        assert.deepEqual(clock.delays(), []);
        assertQueueReadsOnly(h);
    });

    test(`${lifecycle}: pending retries suspend and restoration preserves their bounded budget`, async t => {
        const h = setup(t); await h.settle(); const clock = queueClock(h);
        h.setSnapshot({active:true, jobs:[{id:'work', state:'downloading', title:'Track'}]});
        h.open(); await h.settle();
        h.close();
        failQueueRequests(h);
        await clock.tick(1500); await clock.tick(1500);
        assert.deepEqual(clock.delays(), [3000]);
        const before = h.requests.length;
        suspend(h); await h.settle();
        assert.deepEqual(clock.delays(), []);
        assert.equal(h.requests.length, before);
        restore(h); await h.settle();
        assert.equal(h.requests.length, before + 1);
        assert.deepEqual(clock.delays(), [6000], 'restoration must not reset the retry budget');
        await clock.tick(6000); await clock.tick(12000);
        assert.deepEqual(clock.delays(), []);
        const exhausted = h.requests.length;
        suspend(h); restore(h); await h.settle();
        assert.equal(h.requests.length, exhausted);
        assertQueueReadsOnly(h);
    });

    test(`${lifecycle}: remote review while suspended preserves active polling and later failure attention`, async t => {
        const storage = sharedStorage({[ALERTS_SINCE_KEY]:50});
        const a = setup(t, storage), b = setup(t, storage);
        await Promise.all([a.settle(), b.settle()]);
        const clock = queueClock(b), button = b.q('[data-toggle]');
        await showFailures(a, [failure('same', 100)]);
        b.setSnapshot({active:true});
        await showFailures(b, [failure('same', 100), {id:'work', title:'Track', state:'downloading'}]);
        b.close();
        assert.equal(button.classList.contains('needs-attention'), true);
        assert.deepEqual(clock.delays(), [1500]);

        suspend(b);
        const requests = b.requests.length;
        reviewHistory(a); storage.flush();
        assert.equal(button.classList.contains('needs-attention'), false);
        assert.equal(button.textContent, 'Downloads · 1');
        assert.equal(b.requests.length, requests);
        assert.deepEqual(clock.delays(), [], 'remote review must not restart suspended polling');

        restore(b); await b.settle();
        assert.equal(b.requests.length, requests + 1);
        assert.equal(b.q('[data-panel]').hidden, true);
        assert.equal(button.classList.contains('needs-attention'), false);
        assert.deepEqual(clock.delays(), [1500]);
        b.setSnapshot({active:false, idle_remaining:180, jobs:[failure('same', 120)]});
        await clock.tick(1500);
        assert.equal(button.classList.contains('needs-attention'), true);
        assert.match(button.textContent, /1 to check/);
        assert.deepEqual(storage.get(SEEN_KEY), {same:100});
        assert.deepEqual(clock.delays(), []);
        assert([...a.requests, ...b.requests].every(r => r.method === 'GET' && r.url.endsWith('/jobs')));
        assert.equal(a.downloads.length + b.downloads.length, 0);
    });

    test(`${lifecycle}: delayed remote review survives an older in-flight restore response`, async t => {
        const storage = sharedStorage({[ALERTS_SINCE_KEY]:50});
        const a = setup(t, storage), b = setup(t, storage);
        await Promise.all([a.settle(), b.settle()]);
        const clock = queueClock(b), button = b.q('[data-toggle]');
        await showFailures(a, [failure('same', 120)]);
        b.setSnapshot({active:true});
        await showFailures(b, [failure('same', 100)]);
        b.close();
        suspend(b);
        // BFCache may defer value-change delivery until after restoration.
        reviewHistory(a);
        let pending;
        b.w.GM_xmlhttpRequest = request => { b.requests.push(request); pending = request; };
        const requests = b.requests.length;
        restore(b); await b.settle();
        assert.equal(b.requests.length, requests + 1);
        assert(pending);
        storage.flush();
        assert.equal(button.classList.contains('needs-attention'), false);
        assert.equal(b.requests.length, requests + 1, 'remote review must not issue a second GET');
        assert.deepEqual(clock.delays(), []);
        // The old response arrives while suspended again and must neither
        // regress the remote acknowledgment nor rearm either queue timer.
        suspend(b);
        const snapshot = {active:false, paused:false, idle_remaining:180, jobs:[failure('same', 100)]};
        pending.onload({status:200, responseText:JSON.stringify(snapshot)});
        await b.settle();
        assert.equal(button.classList.contains('needs-attention'), false);
        assert.deepEqual(clock.delays(), []);
        restore(b); await b.settle();
        assert.equal(b.requests.length, requests + 1, 'collapsed idle restore must stay idle');

        button.click();
        pending.onload({status:200, responseText:JSON.stringify(snapshot)});
        await b.settle(); reviewHistory(b); storage.flush({reverse:true});
        assert.deepEqual(storage.get(SEEN_KEY), {same:120}, 'reviewing stale History must not lower the watermark');
        assert.equal(storage.writes.filter(write => write.key === SEEN_KEY).length, 1);
        assert.deepEqual(clock.delays(), [1000, 10000]);
        assert([...a.requests, ...b.requests].every(r => r.method === 'GET' && r.url.endsWith('/jobs')));
        assert.equal(a.downloads.length + b.downloads.length, 0);
    });

    test(`${lifecycle}: collapsed active observation resumes and reports a later failure`, async t => {
        const h=setup(t);await h.settle();const clock=queueClock(h);
        const button=h.q('[data-toggle]');
        h.setSnapshot({active:true,jobs:[{id:'a',state:'downloading',title:'Track'}]});
        button.click();await h.settle();h.close();
        assert.deepEqual(clock.delays(),[1500]);
        const hiddenRequests=h.requests.length;
        suspend(h);await h.settle();
        // Main leaves this timer alive until it fires while hidden; exercise
        // that original failure path too, rather than failing only on cleanup.
        if (clock.delays().includes(1500)) await clock.tick(1500);
        assert.deepEqual(clock.delays(),[]);assert.equal(h.requests.length,hiddenRequests);
        const before=h.requests.length;
        restore(h);await h.settle();assert.equal(h.requests.length,before+1);
        assert.equal(h.q('[data-panel]').hidden,true);
        assert.deepEqual(clock.delays(),[1500]);
        h.setSnapshot({active:false,idle_remaining:180,jobs:[{id:'a',state:'failed',title:'Track',error:'fixture',updated:Date.now()/1000+1}]});
        await clock.tick(1500);
        assert.equal(button.classList.contains('needs-attention'),true);
        assert.match(button.textContent,/1 to check/);
        assert.deepEqual(clock.delays(),[]);
        const stopped=h.requests.length;
        suspend(h);restore(h);await h.settle();
        assert.equal(h.requests.length,stopped);
        assert(h.requests.every(r=>r.method==='GET'));
        assert.equal(h.downloads.length,0);
    });

    test(`${lifecycle}: an in-flight response cannot rearm suspended timers`, async t => {
        const h=setup(t);await h.settle();const clock=queueClock(h);
        let pending;
        h.w.GM_xmlhttpRequest=request=>{h.requests.push(request);pending=request;};
        h.open();
        h.close();suspend(h);
        // Queued, unpaused work also counts, even without snapshot.active.
        pending.onload({status:200,responseText:JSON.stringify({active:false,paused:false,jobs:[{id:'a',state:'queued',title:'Track'}]})});
        await h.settle();assert.deepEqual(clock.delays(),[]);
        const before=h.requests.length;
        restore(h);await h.settle();assert.equal(h.requests.length,before+1);
        // Overlapping restore notifications must not duplicate an in-flight GET.
        restore(h);await h.settle();assert.equal(h.requests.length,before+1);
        pending.onload({status:200,responseText:JSON.stringify({active:false,paused:false,jobs:[{id:'a',state:'processing',title:'Track'}]})});
        await h.settle();assert.deepEqual(clock.delays(),[1500]);
        suspend(h);restore(h);suspend(h);
        pending.onerror();await h.settle();assert.deepEqual(clock.delays(),[]);
        const unavailable=h.requests.length;
        restore(h);restore(h);await h.settle();assert.equal(h.requests.length,unavailable+1);
        pending.onload({status:200,responseText:JSON.stringify({active:false,paused:false,jobs:[failure('a',Date.now()/1000+1)]})});
        await h.settle();assert.deepEqual(clock.delays(),[]);
        assert.equal(h.q('[data-toggle]').classList.contains('needs-attention'),true);
        assert(h.requests.every(r=>r.method==='GET'));assert.equal(h.downloads.length,0);
    });

    test(`${lifecycle}: open idle countdown resumes at the existing cadence`, async t => {
        const h=setup(t);await h.settle();const clock=queueClock(h);
        h.setSnapshot({idle_remaining:180});
        h.open();await h.settle();
        assert.deepEqual(clock.delays(),[1000,10000]);
        suspend(h);assert.deepEqual(clock.delays(),[]);
        restore(h);await h.settle();assert.deepEqual(clock.delays(),[1000,10000]);
        h.setSnapshot({idle_remaining:2});await clock.tick(10000);
        assert.deepEqual(clock.delays(),[1000,2250]);
        h.setSnapshot({idle_remaining:0});await clock.tick(2250);
        assert.deepEqual(clock.delays(),[]);
        assert(h.requests.every(r=>r.method==='GET'));assert.equal(h.downloads.length,0);
    });

    test(`${lifecycle}: collapsed paused work stays idle`, async t => {
        const h=setup(t);await h.settle();const clock=queueClock(h);
        h.setSnapshot({active:false,paused:true,jobs:[{id:'a',state:'queued',title:'Track'}]});
        h.open();await h.settle();
        h.close();
        const before=h.requests.length;
        suspend(h);restore(h);await h.settle();
        assert.equal(h.requests.length,before);assert.deepEqual(clock.delays(),[]);
    });
}

test('first submission checks helper health once when the initial snapshot is unavailable', async t => {
    const h = setup(t);
    await h.settle();
    h.w.GM_xmlhttpRequest = request => request.onerror();
    h.open();
    await h.settle();
    h.w.GM_xmlhttpRequest = request => {
        h.requests.push(request);
        request.onload({ status: 200, responseText: JSON.stringify(
            request.method === 'GET' && request.url.endsWith('/jobs') ? {jobs:[], active:false} : {accepted:true}
        ) });
    };
    h.requests.length = 0;
    h.w.document.querySelector('article button').click();
    await h.settle();
    assert.equal(h.requests.filter(r => r.url.endsWith('/health')).length, 1);
    assert.equal(h.requests.filter(r => r.method === 'POST' && r.url.endsWith('/jobs')).length, 1);
    assert.equal(h.downloads.length, 0);
});

for (const keepCloud of [true, false]) {
    test(`Mac mini Venus removal ${keepCloud ? 'restores the older iCloud copy' : 'clears the last copy'} across tabs and offline`, async t => {
        const stamp = Date.now(), older = stamp - 86400000;
        const storage = sharedStorage({'beatport.downloaded.v1.track:123':stamp});
        const before = {revision:revisionA, downloads:[['track:123',stamp]],
            destinations:{'track:123':keepCloud ? 3 : 2}, removed_keys:[]};
        const after = keepCloud
            ? {revision:revisionC, downloads:[['track:123',older]], destinations:{'track:123':1}, removed_keys:[]}
            : {revision:revisionC, downloads:[], destinations:{}, removed_keys:['track:123']};
        const h = mini(t, {storage, initial:{download_revision:revisionA}, reply(r,path) {
            if (path !== '/downloads') return false;
            r.onload({status:200, responseText:JSON.stringify(h.data.download_revision === revisionA ? before : after)});
            return true;
        }});
        await h.settle();
        const icon = tab => tab.w.document.querySelector('article button');
        assert.equal(icon(h).dataset.saved, keepCloud ? 'iCloud Drive and Venus' : 'Venus');

        // A second tab starts a read before the removal, but completes it last.
        const stale = mini(t, {storage, initial:{download_revision:revisionB}, reply:(_,path) => path === '/downloads'});
        await stale.settle();
        assert.equal(downloadRequests(stale).length, 1);
        h.data.download_revision = revisionC;
        h.open(); await h.settle(); storage.flush();
        function check(tab) {
            const button = icon(tab);
            assert.equal(button.dataset.saved, keepCloud ? 'iCloud Drive' : '');
            assert.equal(button.textContent, keepCloud ? '✓☁' : '⇩');
            if (keepCloud) assert.ok(button.title.includes('Downloaded ' + new Date(older).toLocaleString()));
            else assert.doesNotMatch(button.title, /Downloaded/);
        }
        check(h); check(stale);
        downloadRequests(stale)[0].onload({status:200, responseText:JSON.stringify({...before, revision:revisionB})});
        await stale.settle(); storage.flush({reverse:true});
        check(h); check(stale);
        const offline = mini(t, {storage, reply(r) { r.onerror(); return true; }});
        await offline.settle();
        check(offline);
    });
}

for (const keepCloud of [false, true]) {
    test(`legacy Mac mini downloads cannot overwrite ${keepCloud ? 'a retained iCloud copy' : 'a confirmed removal'} across tabs`, async t => {
        const stamp = Date.now(), older = stamp - 86400000;
        const record = 'beatport.mini.record.v2.track:123', legacy = 'beatport.downloaded.v1.track:123';
        const storage = sharedStorage({[legacy]:stamp, 'beatport.mini.destinations.v1.track:456':1});
        const after = keepCloud
            ? {downloads:[['track:123',older]], destinations:{'track:123':1}, removed_keys:[]}
            : {downloads:[], removed_keys:['track:123']};
        const a = mini(t, {storage, initial:{download_revision:revisionA}, reply(r,path) {
            if (path !== '/downloads') return false;
            replyJSON(r, {revision:revisionA, ...after}); return true;
        }});
        await a.settle();
        // This read starts *after* the removal was committed, so the in-flight
        // revision guard alone cannot protect the exact record.
        const b = mini(t, {storage, initial:{download_revision:revisionB}, reply(r,path) {
            if (path !== '/downloads') return false;
            replyJSON(r, {revision:revisionB, downloads:[['track:123',stamp+1],['track:456',stamp]],
                destinations:{'track:123':2,'track:456':2}}); return true;
        }});
        await b.settle(); storage.flush({reverse:true});
        assert.deepEqual(storage.get(record), keepCloud ? [older,1] : [0,0]);
        assert.equal(storage.get(legacy), stamp, 'do not update the fallback timestamp either');
        assert.equal(storage.get('beatport.mini.record.v2.track:456'), 3, 'unrelated legacy routes still merge');
        assert.equal(storage.get('beatport.downloaded.v1.track:456'), stamp);
        for (const tab of [a,b]) {
            const icon = tab.w.document.querySelector('article button');
            assert.equal(icon.dataset.saved, keepCloud ? 'iCloud Drive' : '');
            assert.equal(icon.textContent, keepCloud ? '✓☁' : '⇩');
            if (keepCloud) assert.ok(icon.title.includes(new Date(older).toLocaleString()));
            else assert.doesNotMatch(icon.title, /Downloaded/);
        }
    });
}

const miniRevisionKey = 'beatport.mini.downloadRevision.v3';
const miniTrackKey = 'beatport.mini.record.v2.track:123';

function pendingMini(t, storage, download_revision = revisionB) {
    return mini(t, {storage, initial:{download_revision}, reply:(_,path) => path === '/downloads'});
}

async function checkMini(h, revision = h.data.download_revision) {
    h.data.download_revision = revision;
    h.open(); await h.settle(); h.close();
}

test('a silently dropped removal leaves the same revision retryable without polling or losing local warnings', async t => {
    const stamp = Date.now(), storage = sharedStorage({
        [miniRevisionKey]:revisionA, [miniTrackKey]:[stamp,2],
        'beatport.downloaded.v1.track:123':stamp, 'beatport.destinations.v1.track:123':1,
    });
    const h = pendingMini(t,storage), clock = queueClock(h);
    await h.settle();
    const icon = h.w.document.querySelector('article button');
    const save = h.w.GM_setValue;
    h.w.GM_setValue = (key,value) => { if (key !== miniTrackKey) save(key,value); };
    const result = {revision:revisionB,downloads:[],removed_keys:['track:123']};
    await checkMini(h);
    replyJSON(downloadRequests(h)[0],result); await h.settle();
    assert.equal(storage.get(miniRevisionKey),revisionA);
    assert.deepEqual(storage.get(miniTrackKey),[stamp,2]);
    assert.equal(icon.dataset.saved,'Venus');
    assert.equal(downloadRequests(h).length,1,'no self-retry for a repeated observation');
    assert.deepEqual(clock.delays(),[]);
    h.w.GM_setValue = save;
    await checkMini(h);
    replyJSON(downloadRequests(h)[1],result); await h.settle();
    assert.deepEqual(storage.get(miniTrackKey),[0,0]);
    assert.equal(storage.get(miniRevisionKey),revisionB);
    assert.equal(icon.dataset.saved,''); assert.equal(icon.textContent,'⇩');
    let prompt;
    h.w.confirm = message => { prompt = message; return false; };
    icon.click(); assert.match(prompt,/downloaded locally/);
    await checkMini(h);
    assert.equal(downloadRequests(h).length,2);
    assert(h.requests.every(r => r.method === 'GET'));
});

test('another tab repairs partial persistence without rewriting the retained iCloud copy or accepting a stale response', async t => {
    const stamp = Date.now(), removed = 'beatport.mini.record.v2.track:456';
    const storage = sharedStorage({[miniRevisionKey]:revisionA,[miniTrackKey]:[stamp,3],[removed]:[stamp,2]});
    const a = pendingMini(t,storage), late = pendingMini(t,storage,revisionC);
    await a.settle(); await late.settle();
    const save = a.w.GM_setValue;
    a.w.GM_setValue = (key,value) => { if (key !== removed) save(key,value); };
    const result = {revision:revisionB,downloads:[['track:123',stamp-60000]],
        destinations:{'track:123':1},removed_keys:['track:456']};
    replyJSON(downloadRequests(a)[0],result); await a.settle();
    assert.deepEqual(storage.get(miniTrackKey),[stamp-60000,1]);
    assert.deepEqual(storage.get(removed),[stamp,2]);
    assert.equal(storage.get(miniRevisionKey),revisionA);
    const b = pendingMini(t,storage); await b.settle();
    replyJSON(downloadRequests(b)[0],result); await b.settle();
    replyJSON(downloadRequests(late)[0],{revision:revisionC,downloads:[['track:456',stamp]],
        destinations:{'track:456':2},removed_keys:['track:123']});
    await late.settle(); storage.flush({reverse:true});
    assert.equal(storage.get(miniRevisionKey),revisionB);
    assert.deepEqual(storage.get(removed),[0,0]);
    assert.equal(storage.writes.filter(w => w.key === miniTrackKey).length,1);
    await checkMini(a);
    for (const tab of [a,b,late]) {
        assert.equal(downloadRequests(tab).length,1);
        const icon = tab.w.document.querySelector('article button');
        assert.equal(icon.textContent,'✓☁'); assert.equal(icon.dataset.saved,'iCloud Drive');
    }
});

test('destination readback requires the exact iCloud timestamp and flags, not just a truthy record', async t => {
    const stamp = Date.now(), storage = sharedStorage({[miniRevisionKey]:revisionA,[miniTrackKey]:[stamp,3]});
    const h = pendingMini(t,storage); await h.settle();
    const save = h.w.GM_setValue;
    const result = {revision:revisionB,downloads:[['track:123',stamp-1000]],destinations:{'track:123':1},removed_keys:[]};
    for (const [i,bad] of [[stamp,1],[stamp-1000,3],[stamp-1000,1,2]].entries()) {
        h.w.GM_setValue = (key,value) => save(key,key === miniTrackKey ? bad : value);
        replyJSON(downloadRequests(h)[i],result); await h.settle();
        assert.equal(storage.get(miniRevisionKey),revisionA);
        await checkMini(h);
    }
    h.w.GM_setValue = save;
    replyJSON(downloadRequests(h)[3],result); await h.settle();
    assert.equal(storage.get(miniRevisionKey),revisionB);
    assert.deepEqual(storage.get(miniTrackKey),[stamp-1000,1]);
});

test('a cross-tab commit during partial persistence protects the other tab’s later re-download', async t => {
    const stamp = Date.now(), storage = sharedStorage({[miniRevisionKey]:revisionA,[miniTrackKey]:[stamp,2]});
    const a = pendingMini(t,storage), b = mini(t,{storage});
    await a.settle(); await b.settle();
    const save = a.w.GM_setValue;
    a.w.GM_setValue = (key,value) => {
        save(key,value);
        if (key === 'beatport.mini.record.v2.track:456') {
            b.w.GM_setValue(miniTrackKey,[stamp+1,2]);
            b.w.GM_setValue(miniRevisionKey,revisionC);
        }
    };
    replyJSON(downloadRequests(a)[0],{revision:revisionB,downloads:[['track:456',stamp]],
        destinations:{'track:456':1},removed_keys:['track:123']});
    await a.settle(); storage.flush({reverse:true});
    assert.deepEqual(storage.get(miniTrackKey),[stamp+1,2]);
    assert.equal(storage.get(miniRevisionKey),revisionC);
    assert.equal(downloadRequests(a).length,1);
    assert.equal(downloadRequests(b).length,0);
});

for (const failure of ['silent','throwing']) {
    test(`a ${failure} revision write failure drains only a distinct pending observation and reuses persisted records`, async t => {
        const storage = sharedStorage({[miniRevisionKey]:revisionA,[miniTrackKey]:[Date.now(),2]});
        const h = pendingMini(t,storage), clock = queueClock(h);
        await h.settle();
        const save = h.w.GM_setValue;
        h.w.GM_setValue = (key,value) => {
            if (key !== miniRevisionKey) return save(key,value);
            if (failure === 'throwing') throw Error('storage full');
        };
        const result = {revision:revisionC,downloads:[],removed_keys:['track:123']};
        await checkMini(h,revisionC);
        replyJSON(downloadRequests(h)[0],result); await h.settle();
        assert.deepEqual(storage.get(miniTrackKey),[0,0]);
        assert.equal(storage.get(miniRevisionKey),revisionA);
        assert.equal(downloadRequests(h).length,2,'the newer observation was not committed');
        await checkMini(h);
        replyJSON(downloadRequests(h)[1],result); await h.settle();
        assert.equal(downloadRequests(h).length,2,'a repeated failure must stop');
        assert.deepEqual(clock.delays(),[]);
        h.w.GM_setValue = save;
        await checkMini(h);
        replyJSON(downloadRequests(h)[2],result); await h.settle();
        await checkMini(h);
        assert.equal(downloadRequests(h).length,3);
        assert.equal(storage.get(miniRevisionKey),revisionC);
        assert.equal(storage.writes.filter(w => w.key === miniTrackKey).length,1);
    });
}

test('an unverified revision from 2.3.3 is reconciled once even if the server revision has not changed', async t => {
    const storage = sharedStorage({'beatport.mini.downloadRevision.v2':revisionB,[miniTrackKey]:[Date.now(),2]});
    const h = pendingMini(t,storage); await h.settle();
    assert.equal(downloadRequests(h).length,1);
    replyJSON(downloadRequests(h)[0],{revision:revisionB,downloads:[],removed_keys:['track:123']});
    await h.settle();
    assert.deepEqual(storage.get(miniTrackKey),[0,0]);
    const reload = pendingMini(t,storage); await reload.settle();
    assert.equal(downloadRequests(reload).length,0);
    assert.equal(reload.w.document.querySelector('article button').textContent,'⇩');
});

test('an exact Mac mini re-download replaces a removal even with a legacy read in flight', async t => {
    const record = 'beatport.mini.record.v2.track:123', stamp = Date.now();
    const storage = sharedStorage({[record]:[0,0], [miniRevisionKey]:revisionA});
    const a = mini(t, {storage, initial:{download_revision:revisionB}, reply:(_,path) => path === '/downloads'});
    await a.settle();
    const b = mini(t, {storage, initial:{download_revision:revisionC}, reply(r,path) {
        if (path !== '/downloads') return false;
        replyJSON(r, {revision:revisionC, downloads:[['track:123',stamp]], destinations:{'track:123':2}, removed_keys:[]});
        return true;
    }});
    await b.settle();
    replyJSON(downloadRequests(a)[0], {revision:revisionB, downloads:[['track:123',stamp-1]], destinations:{'track:123':1}});
    await a.settle(); storage.flush({reverse:true});
    assert.deepEqual(storage.get(record), [stamp,2]);
    assert.equal(storage.get(miniRevisionKey), revisionC);
    for (const tab of [a,b]) {
        const icon = tab.w.document.querySelector('article button');
        assert.equal(icon.textContent, '✓');
        assert.equal(icon.dataset.saved, 'Venus');
        assert.equal(downloadRequests(tab).length, 1);
    }
});

for (const routes of [1, 3]) {
    test(`Mac mini removal warns about an independent local download (old routes ${routes}) without restoring a mark`, async t => {
        const stamp = Date.now(), key = 'beatport.mini.record.v2.track:123';
        const storage = sharedStorage({
            'beatport.downloaded.v1.track:123':stamp, 'beatport.destinations.v1.track:123':routes,
            'beatport.submitted.v1.track:123':routes === 1 ? stamp - 91*86400000 : stamp, [key]:[stamp,2]
        });
        const h = mini(t,{storage});
        await h.settle();
        const icon = h.w.document.querySelector('article button');
        assert.equal(icon.dataset.saved,'Venus');
        const other = mini(t,{storage,initial:{download_revision:revisionA},reply(r,path) {
            if (path !== '/downloads') return false;
            replyJSON(r,{revision:revisionA,downloads:[],removed_keys:['track:123']}); return true;
        }});
        await other.settle(); storage.flush({reverse:true});
        assert.equal(icon.dataset.saved,'');
        assert.equal(icon.textContent,routes === 1 ? '⇩' : '↻');
        assert.doesNotMatch(icon.title,/Downloaded|iCloud|Venus/);
        const prompts = [];
        h.w.confirm = message => { prompts.push(message); return prompts.length > 1; };
        icon.click();
        assert.equal(actionPosts(h).length,0);
        onceMenu(h,'local').click(); await h.settle();
        assert.equal(prompts.length,2,'one warning per action, even with a recent submission');
        for (const prompt of prompts) assert.match(prompt,/downloaded locally/i);
        const [post] = actionPosts(h);
        assert.deepEqual(JSON.parse(post.data),{urls:['https://www.beatport.com/track/example/123'],mode:'local'});
        assert.deepEqual(storage.get(key),[0,0]);
    });
}

test('Mac mini removal ignores shared timestamps, legacy remote flags and unconfirmed local evidence', async t => {
    const stamp = Date.now();
    for (const [time, routes] of [[stamp,0],[stamp,2],[stamp,'1'],[stamp,5],[0,1],['123',3]]) {
        const storage = sharedStorage({
            'beatport.downloaded.v1.track:123':time, 'beatport.destinations.v1.track:123':routes,
            'beatport.mini.destinations.v1.track:123':3, 'beatport.mini.record.v2.track:123':[0,0]
        });
        const h = mini(t,{storage}); await h.settle();
        const icon = h.w.document.querySelector('article button');
        assert.equal(icon.textContent,'⇩'); assert.equal(icon.dataset.saved,'');
        const prompts = [];
        h.w.confirm = message => { prompts.push(message); return false; };
        icon.click(); await h.settle();
        assert.deepEqual(prompts,[]);
        assert.equal(actionPosts(h).length,1);
        assert.equal(JSON.parse(actionPosts(h)[0].data).force,undefined);
    }
});

test('retained iCloud and re-downloaded Venus records take precedence over local history for repeat warnings', async t => {
    const stamp = Date.now(), key = 'beatport.mini.record.v2.track:123';
    const storage = sharedStorage({'beatport.downloaded.v1.track:123':stamp, 'beatport.destinations.v1.track:123':1,
        [key]:[0,0]});
    const h = mini(t,{storage}); await h.settle();
    const icon = h.w.document.querySelector('article button'), prompts = [];
    h.w.confirm = message => { prompts.push(message); return false; };
    const other = mini(t,{storage}); await other.settle();
    for (const [time,flags,mode,label] of [[stamp-60000,1,'local','iCloud Drive'],[stamp+1000,2,'library','Venus']]) {
        other.w.GM_setValue(key,[time,flags]); storage.flush();
        assert.equal(icon.dataset.saved,label);
        assert.ok(icon.title.includes(new Date(time).toLocaleString()));
        onceMenu(h,mode).click();
        assert.deepEqual(prompts.splice(0),['This item was already downloaded. Download again?']);
    }
    onceMenu(h,'local').click(); await h.settle();
    assert.deepEqual(prompts,[],'Venus alone is not an iCloud download');
    assert.equal(actionPosts(h).length,1);
});

test('Mac mini omission preserves legacy marks; invalid or contradictory removals cannot erase them', async t => {
    const stamp = Date.now();
    const storage = sharedStorage({'beatport.downloaded.v1.track:123':stamp, 'beatport.mini.destinations.v1.track:123':2});
    const replies = [
        {revision:revisionA, downloads:[], destinations:{}, removed_keys:['track:456']},
        {revision:revisionB, downloads:[], destinations:{}, removed_keys:['track:123','invalid']},
        {revision:revisionC, downloads:[['track:123',stamp]], destinations:{'track:123':1}, removed_keys:['track:123']},
    ];
    for (const records of replies) {
        const h = mini(t, {storage, initial:{download_revision:records.revision}, reply(r,path) {
            if (path !== '/downloads') return false;
            r.onload({status:200, responseText:JSON.stringify(records)});
            return true;
        }});
        await h.settle();
        assert.equal(downloadRequests(h).length, 1);
        const icon = h.w.document.querySelector('article button');
        assert.equal(icon.textContent, '✓');
        assert.equal(icon.dataset.saved, 'Venus');
    }
});
