'use strict';
// Vetro Shard "IR remote": a code library, a live IR log and a sender, all on the TV's own IR hardware.
// - Receive: the TV's IR sniffer (/dev/lirc1). After Start on the page's IR log, a .NET helper (irtool.dll, source in
//   helpers/ir/Program.cs of the Vetro catalog, helper/Program.cs of github.com/sSpeaker/vetro-ir) runs as root in
//   its own systemd unit and appends every frame to rx.log; this file reads it.
// - Send: the TV's IR emitter (/dev/lirc0) through the same helper, with any carrier frequency.
// - Optionally an IR sniffer on the network (github.com/sSpeaker/ugreen-switch-cec) adds what it hears to the log.
// Codes are a protocol and value (protocols.js, IRremoteESP8266 conventions) or raw timings with a carrier.
// Plain ES5: Vetro's host runs on old Node versions.
var fs = require('fs');
var http = require('http');
var https = require('https');
var flipper = require('./flipper.js');
var irdb = require('./irdb.js');
var ir = require('./protocols.js');
var irp = require('./irp.js');
var zipir = require('./zipir.js');
var irpDecode = require('./irp-decode.js');
var IRP_LIST = require('./irp-protocols.js');
var path = require('path');
var crypto = require('crypto');
var zlib = require('zlib');
var urlLib = require('url');
// SHA-256 of irtool.dll, rebuilt from helper/Program.cs (in the catalog: scripts/build-ir-helper.cjs --check)
var IRTOOL_SHA256 = '038fc2fb6613153bb9bf627196c5f6586e117a497b7faede572995158c8c9310';
// The virtual remote (ir/remote-ui.js, .css) and My remotes (ir/my-remotes.js, .css) are written as ordinary files
// and put into the page as it is served.
function asset(name) { try { return fs.readFileSync(path.join(__dirname, name), 'utf8'); } catch (e) { return ''; } }
var REMOTE_UI_JS = asset('remote-ui.js'), REMOTE_UI_CSS = asset('remote-ui.css');
var MY_REMOTES_JS = asset('my-remotes.js'), MY_REMOTES_CSS = asset('my-remotes.css'), ICONS_JS = asset('icons.js');

// Node 4 has no Buffer.alloc
function alloc(n) { return typeof Buffer.alloc === 'function' ? Buffer.alloc(n) : new Buffer(n); }
function buf(s, enc) {
    return (typeof Buffer.from === 'function' && Buffer.from !== Uint8Array.from) ? Buffer.from(s, enc) : new Buffer(s, enc);
}
function shq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
// https.get(url, options, callback) came with Node 10.9: older TVs run Node 4.4, so the address goes in as options.
function httpsGet(url, headers, onResponse) {
    var u = urlLib.parse(url);
    return https.get({ hostname: u.hostname, port: u.port || 443, path: u.path, headers: headers }, onResponse);
}

var MAX_CODES = 300, MAX_VALUES = 1024, MAX_LOG = 600, DUTY = 33, DEFAULT_HZ = 38000;
var BODY_MAX = 65536, BODY_BIG = 2 * 1048576;   // a request body; BODY_BIG only where a whole device or library comes in
var MAX_STEPS = 12, MAX_WAIT = 5000;   // a macro: at most this many codes, and this long a pause (ms) after each
var KEEPALIVE_MS = 20000;        // the helper stops when the page has not asked for the log for this long
var ECHO_MS = 900;               // a frame the TV hears this soon after its own send is its own signal

function cleanName(s) { return String(s == null ? '' : s).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40); }
function cleanHz(v, dflt) { v = Math.round(+v); return v >= 20000 && v <= 60000 ? v : (dflt || DEFAULT_HZ); }
function cleanTimes(v, dflt) { v = Math.round(+v); return v >= 1 && v <= 10 ? v : (dflt || 1); }
// A checked copy of a timing list (odd length, ends with a mark), or null.
function cleanRaw(raw) {
    if (!raw || typeof raw.length !== 'number' || raw.length < 1 || raw.length > MAX_VALUES) return null;
    var out = [];
    for (var i = 0; i < raw.length; i++) {
        var v = Math.round(+raw[i]);
        if (!(v >= 20 && v <= 500000)) return null;
        out.push(v);
    }
    if (out.length % 2 === 0) out.pop();
    return out.length ? out : null;
}
function irpEntry(name) {
    for (var i = 0; i < IRP_LIST.length; i++) if (IRP_LIST[i].name === name) return IRP_LIST[i];
    return null;
}
// The IRP protocols for the page: name, carrier, parameters; 'send' is false when the TV cannot send it.
var irpInfoCache = null;
function irpInfo() {
    if (irpInfoCache) return irpInfoCache;
    irpInfoCache = [];
    IRP_LIST.forEach(function (e) {
        var p;
        try { p = irp.parse(e.irp); } catch (x) { return; }
        var hz = Math.round(p.gs.freq);
        irpInfoCache.push({ name: e.name, hz: hz, dec: !!e.decodeOnly, send: !e.decodeOnly && hz >= 20000 && hz <= 60000,
            params: p.params.map(function (ps) { return { name: ps.name, min: ps.min, max: ps.max, auto: !!ps.dflt }; }) });
    });
    return irpInfoCache;
}
// Parameter values from the page: integers for the protocol's parameters, empty ones left out (defaults apply).
function cleanParams(entry, given) {
    var out = {}, proto = irp.parse(entry.irp);
    proto.params.forEach(function (ps) {
        var v = given && given[ps.name];
        if (v === undefined || v === null || String(v).trim() === '') return;
        v = String(v).trim();
        var n = /^0x[0-9a-f]+$/i.test(v) ? parseInt(v, 16) : Math.round(+v);
        if (isNaN(n)) throw new Error(ps.name + ' is not a number');
        out[ps.name] = n;
    });
    irp.values(proto, out);                      // throws on a missing or out-of-range value
    return out;
}
function paramText(params) { return Object.keys(params || {}).map(function (k) { return k + '=' + params[k]; }).join(' '); }
function sameParams(a, b) { return Object.keys(a || {}).every(function (k) { return b && b[k] === a[k]; }); }
// IRP decoding that never throws.
function decodeIrp(raw) {
    try { return irpDecode.decode(raw); } catch (e) { return []; }
}
function protoInfo(name) {
    var l = ir.info();
    for (var i = 0; i < l.length; i++) if (l[i].proto === name) return l[i];
    return null;
}
// http://<private IPv4 or .local name>[:port], '' for none, null when not allowed.
function snifferAddress(text) {
    var u = String(text == null ? '' : text).trim().replace(/\/+$/, '');
    if (!u) return '';
    var m = /^http:\/\/([A-Za-z0-9.\-]+)(?::(\d{1,5}))?$/.exec(u);
    if (!m || (m[2] && (+m[2] < 1 || +m[2] > 65535))) return null;
    var host = m[1].toLowerCase(), ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ip) {
        var a = ip.slice(1).map(Number);
        if (a.some(function (x) { return x > 255; })) return null;
        if (a[0] === 10 || (a[0] === 172 && a[1] >= 16 && a[1] <= 31) || (a[0] === 192 && a[1] === 168)) return u;
        return null;
    }
    return /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+local$/.test(host) ? u : null;
}
function clock(t) {
    var d = new Date(t), p = function (n, w) { n = String(n); while (n.length < (w || 2)) n = '0' + n; return n; };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + p(d.getMilliseconds(), 3);
}
// Same timings within 25 % each: for matching a raw library code.
function sameRaw(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > Math.max(a[i] * 0.25, 120)) return false;
    return true;
}

module.exports = function (ctx) {
    if (!ICONS_JS) { try { ICONS_JS = fs.readFileSync(ctx.dir + '/icons.js', 'utf8'); } catch (e) { /* plain symbols */ } }
    if (!MY_REMOTES_JS) { try { MY_REMOTES_JS = fs.readFileSync(ctx.dir + '/my-remotes.js', 'utf8'); MY_REMOTES_CSS = fs.readFileSync(ctx.dir + '/my-remotes.css', 'utf8'); } catch (e) { /* the page works without them */ } }
    if (!REMOTE_UI_JS) { try { REMOTE_UI_JS = fs.readFileSync(ctx.dir + '/remote-ui.js', 'utf8'); REMOTE_UI_CSS = fs.readFileSync(ctx.dir + '/remote-ui.css', 'utf8'); } catch (e) { /* the page works without the remote view */ } }
    var BIN = ctx.dir + '/bin';
    // Downloads and indexes live beside the Shard folder: Vetro replaces the folder on every update, keeping only
    // config.json, and skips folders starting with a dot when it looks for Shards.
    var DATA = path.join(path.dirname(ctx.dir), '.data-' + ctx.id);
    try { fs.mkdirSync(DATA); } catch (e) { /* exists */ }
    var ON = ctx.dir + '/monitor.on', BEAT = ctx.dir + '/monitor.beat', RX = ctx.dir + '/rx.log';
    var cfg = { codes: [], sniffer: '' };
    var log = [], seq = 0;
    var rxOffset = -1, lastStart = 0, startError = null;
    var sends = [];                           // [{from, to}] of the TV's own sends, for marking its echo
    var lastIn = null;                        // {key, t} of the last received frame, for marking repeats
    var ext = { lastT: -1, offset: null, error: null, fetching: null, at: 0 };

    // ---- config ----
    // Vetro reads config.json on every get(); the codes are checked again only when what it holds has changed.
    var loaded = null;
    function signature(c) { return JSON.stringify([c.codes || [], c.sniffer || '', c.remotes || [], c.card || [], c.appKey || '']); }
    function load() {
        var c = ctx.config.get() || {}, list = [], sig = signature(c);
        if (sig === loaded) return;
        (c.codes && c.codes.length ? c.codes : []).forEach(function (x) {
            var e = checkCode(x);
            if (e.code && /^[a-z0-9]{1,12}$/.test(String(x.id || '')) && list.length < MAX_CODES) { e.code.id = String(x.id); list.push(e.code); }
        });
        cfg.codes = list;
        cfg.sniffer = snifferAddress(c.sniffer) || '';
        cfg.remotes = (Array.isArray(c.remotes) ? c.remotes : []).map(cleanRemote).filter(Boolean).slice(0, MAX_REMOTES);
        cfg.card = cleanCard(c.card);
        cfg.appKey = /^[0-9a-f]{20}$/.test(String(c.appKey || '')) ? String(c.appKey) : '';
        var keyless = cfg.remotes.filter(function (r) { return !r.key; }), fresh = keyless.length || (!cfg.appKey && cfg.remotes.length);
        if (fresh) {
            keyless.forEach(function (r) { r.key = newKey(); });
            if (!cfg.appKey) cfg.appKey = newKey();
            c.remotes = cfg.remotes; c.appKey = cfg.appKey; ctx.config.set(c);
        }
        loaded = fresh ? null : sig;
    }
    var rev = Date.now();                     // changes with every save: the page reloads the library when it differs
    function save() {
        rev++;
        var c = ctx.config.get() || {};
        c.codes = cfg.codes; c.sniffer = cfg.sniffer; c.remotes = cfg.remotes; c.card = cfg.card; c.appKey = cfg.appKey;
        ctx.config.set(c);
        loaded = null;
    }
    // ---- the Control center card: only the codes the user put on it (at most 7), in their order ----
    var CARD_MAX = 7;
    function cleanCard(list) {
        var out = [];
        (Array.isArray(list) ? list : []).forEach(function (id) {
            id = String(id || '');
            if (/^[a-z0-9]{1,12}$/.test(id) && out.indexOf(id) < 0 && out.length < CARD_MAX && find(id)) out.push(id);
        });
        return out;
    }
    function cardCodes() { return cfg.card.map(find).filter(Boolean); }

    // ---- my remotes: buttons on a grid, each sending one saved code ----
    var MAX_REMOTES = 20, MAX_BUTTONS = 150, SHAPES = ['rounded', 'square', 'circle', 'pill'],
        COLOURS = ['', 'accent', 'red', 'green', 'yellow', 'purple', 'gray'], VIAS = ['', 'tv', 'remote'];
    function int(v, lo, hi) { v = Math.floor(+v); return isFinite(v) && v >= lo && v <= hi ? v : null; }
    function text(v, n) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, '').trim().slice(0, n); }
    // a remote from the page or the config, or null; buttons that leave the grid or overlap are dropped
    function cleanRemote(r) {
        if (!r || typeof r !== 'object') return null;
        var cols = int(r.cols, 2, 8) || 4, out = { id: /^[a-z0-9]{1,12}$/.test(String(r.id || '')) ? String(r.id) : '',
            name: text(r.name, 40) || 'Remote', cols: cols, via: r.via === 'remote' ? 'remote' : 'tv', buttons: [],
            key: /^[0-9a-f]{20}$/.test(String(r.key || '')) ? String(r.key) : '' };
        (Array.isArray(r.buttons) ? r.buttons : []).slice(0, MAX_BUTTONS).forEach(function (b) {
            if (!b || typeof b !== 'object') return;
            var x = int(b.x, 0, cols - 1), y = int(b.y, 0, 59), w = int(b.w, 1, cols), h = int(b.h, 1, 6);
            if (x === null || y === null || w === null || h === null || x + w > cols) return;
            var clash = out.buttons.some(function (o) { return x < o.x + o.w && o.x < x + w && y < o.y + o.h && o.y < y + h; });
            if (clash) return;
            var nb = { x: x, y: y, w: w, h: h, shape: SHAPES.indexOf(b.shape) >= 0 ? b.shape : 'rounded',
                color: COLOURS.indexOf(b.color) >= 0 ? b.color : '', label: text(b.label, 24), glyph: text(b.glyph, 4),
                code: /^[a-z0-9]{1,12}$/.test(String(b.code || '')) ? String(b.code) : '', via: VIAS.indexOf(b.via) >= 0 ? b.via : '' };
            if (b.hold === true) nb.hold = true;              // sends again and again while the key is held
            out.buttons.push(nb);
        });
        return out;
    }

    // A code from the page or the config: { code } or { error }. Protocol codes are checked by encoding them.
    function checkCode(x) {
        if (!x || typeof x !== 'object') return { error: 'no code' };
        var name = cleanName(x.name), proto = String(x.proto || '').toUpperCase();
        if (proto === 'RAW') {
            var raw = cleanRaw(x.raw);
            if (!raw) return { error: 'the timings are not valid (1 to ' + MAX_VALUES + ' values of 20 to 500000 us)' };
            return { code: { name: name, proto: 'RAW', hz: cleanHz(x.hz), times: cleanTimes(x.times), raw: raw } };
        }
        if (proto === 'IRP') {
            var entry = irpEntry(String(x.irp || ''));
            if (!entry) return { error: 'unknown IRP protocol ' + x.irp };
            var info = null;
            irpInfo().forEach(function (q) { if (q.name === entry.name) info = q; });
            if (info && !info.send) return { error: entry.name + (entry.decodeOnly ? ' is for decoding only' : ' needs a ' + (info.hz / 1000) + ' kHz carrier: the TV sends 20 to 60 kHz') };
            var params;
            try { params = cleanParams(entry, x.params); irp.render(entry.irp, params); } catch (e) { return { error: e.message }; }
            return { code: { name: name, proto: 'IRP', irp: entry.name, params: params, hz: cleanHz(x.hz, info ? info.hz : DEFAULT_HZ), times: cleanTimes(x.times, 1) } };
        }
        if (proto === 'MACRO') {
            var given = Array.isArray(x.steps) ? x.steps : [], steps = [];
            if (given.length > MAX_STEPS) return { error: 'a macro has at most ' + MAX_STEPS + ' steps' };
            given.forEach(function (s) {
                var id = String(s && s.id || '');
                if (/^[a-z0-9]{1,12}$/.test(id)) steps.push({ id: id, wait: int(s.wait, 0, MAX_WAIT) || 0 });
            });
            if (!steps.length) return { error: 'a macro needs at least one code' };
            return { code: { name: name, proto: 'MACRO', steps: steps, hz: 0, times: 1 } };
        }
        var p = protoInfo(proto);
        if (!p) return { error: 'unknown protocol ' + proto };
        var bits = +x.bits || p.bits[0], value = String(x.value || '').trim().toUpperCase().replace(/^0X/, '').replace(/^0+(?=.)/, '');
        try { ir.encode(proto, value, bits, 1); } catch (e) { return { error: e.message }; }
        return { code: { name: name, proto: proto, value: value, bits: bits, hz: cleanHz(x.hz, p.hz), times: cleanTimes(x.times, p.times) } };
    }
    function rawOf(c) {
        if (c.proto === 'RAW') {
            var out = [];
            for (var k = 0; k < c.times; k++) { if (k) out.push(40000); out = out.concat(c.raw); }
            return out;
        }
        if (c.proto === 'IRP') return irp.transmission(irp.render(irpEntry(c.irp).irp, c.params), c.times);
        return ir.encode(c.proto, c.value, c.bits, c.times).raw;
    }
    function sameCode(a, b) {
        if (a.proto !== b.proto) return false;
        if (a.proto === 'MACRO') return JSON.stringify(a.steps) === JSON.stringify(b.steps);
        if (a.proto === 'IRP') return a.irp === b.irp && sameParams(a.params, b.params) && sameParams(b.params, a.params);
        if (a.proto === 'RAW') return a.hz === b.hz && sameRaw(a.raw, b.raw);
        return a.value === b.value && a.bits === b.bits;
    }
    function find(key) {
        key = String(key == null ? '' : key);
        var low = key.toLowerCase(), i;
        for (i = 0; i < cfg.codes.length; i++) if (cfg.codes[i].id === key) return cfg.codes[i];
        for (i = 0; i < cfg.codes.length; i++) if (cfg.codes[i].name.toLowerCase() === low) return cfg.codes[i];
        return null;
    }
    function newId() {
        for (;;) {
            var id = Math.random().toString(36).slice(2, 8);
            if (/^[a-z0-9]{4,}$/.test(id) && !find(id)) return id;
        }
    }
    function newKey() { return crypto.randomBytes(10).toString('hex'); }      // the secret in a phone page's address
    function newRemoteId() {
        for (;;) {
            var id = 'r' + Math.random().toString(36).slice(2, 9);
            if (!cfg.remotes.some(function (x) { return x.id === id; })) return id;
        }
    }
    // The library name of a heard or sent code, or ''.
    function nameOf(d, raw, x) {
        for (var i = 0; i < cfg.codes.length; i++) {
            var c = cfg.codes[i];
            if (d && c.proto === d.proto && c.bits === d.bits && c.value === d.value) return c.name;
            if (x && c.proto === 'IRP' && c.irp === x.name && !x.repeat && sameParams(c.params, x.params)) return c.name;
            if (c.proto === 'RAW' && raw && sameRaw(c.raw, raw)) return c.name;
        }
        return '';
    }

    // ---- helper ----
    function unpack() {
        var want = zlib.gunzipSync(buf(fs.readFileSync(ctx.dir + '/irtool.dll.gz.b64', 'utf8').replace(/\s+/g, ''), 'base64'));
        if (crypto.createHash('sha256').update(want).digest('hex') !== IRTOOL_SHA256) throw new Error('irtool.dll is not the reviewed build');
        try { fs.mkdirSync(BIN); } catch (e) { /* exists */ }
        var have = null;
        try { have = fs.readFileSync(BIN + '/irtool.dll'); } catch (e) { have = null; }
        if (!have || have.toString('base64') !== want.toString('base64')) fs.writeFileSync(BIN + '/irtool.dll', want);
        fs.writeFileSync(BIN + '/irtool.runtimeconfig.json', fs.readFileSync(ctx.dir + '/irtool.runtimeconfig.json', 'utf8'));
    }
    function helper(args) { return 'cd ' + shq(BIN) + ' && HOME=/home/owner dotnet irtool.dll ' + args; }
    // The script travels as base64: quotes inside a command do not survive the way to Vetro's root agent.
    function exec(cmd, ms) {
        return ctx.execute('echo ' + buf(cmd, 'utf8').toString('base64') + ' | base64 -d | sh', ms || 10000)
            .then(function (r) { return String((r && r.stdout) || '').trim(); });
    }

    // ---- log ----
    function add(e) {
        e.seq = ++seq;
        log.push(e);
        if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
    }
    function entryFor(dir, t, raw, hz) {
        var d = ir.decode(raw), xs = decodeIrp(raw), x = xs[0] || null;
        return { dir: dir, t: t, time: clock(t), proto: d ? d.proto : '', value: d ? d.value : '', bits: d ? d.bits : 0,
            addr: d && d.addr != null ? d.addr : '', cmd: d && d.cmd != null ? d.cmd : '', repeat: !!(d && d.repeat) || !!(x && x.repeat),
            irp: x ? { name: x.name, params: x.params, repeat: x.repeat } : null,
            alts: xs.slice(1, 6).map(function (y) { return y.name + (y.repeat ? ' (repeat)' : ''); }),
            name: nameOf(d, raw, x), raw: raw, hz: hz || 0 };
    }
    // One line of rx.log can hold several frames when the gap between them was short (Sony repeats every 45 ms):
    // split at spaces of 10 ms or more, which no supported protocol has inside a frame.
    function received(t, raw) {
        var start = 0, at = t;
        for (var i = 1; i <= raw.length; i += 2) {
            if (i < raw.length && raw[i] < 10000) continue;
            receivedFrame(at, raw.slice(start, i));
            if (i < raw.length) { at += raw.slice(start, i + 1).reduce(function (a, b) { return a + b; }, 0) / 1000; start = i + 1; }
        }
    }
    function receivedFrame(t, raw) {
        t = Math.round(t);
        var echo = sends.some(function (s) { return t >= s.from - 200 && t <= s.to + ECHO_MS; });
        var e = entryFor(echo ? 'echo' : 'in', t, raw, 0), key = e.proto ? e.proto + e.value : 'raw' + raw.length;
        if (!echo) {
            if (e.repeat || (lastIn && lastIn.key === key && t - lastIn.t < 300)) e.repeat = true;
            lastIn = { key: key, t: t };
        }
        add(e);
    }
    // New lines of rx.log since the last read. The helper empties the file when it gets big.
    function readRx() {
        var st;
        try { st = fs.statSync(RX); } catch (e) { return; }
        if (rxOffset < 0) { rxOffset = st.size; return; }              // the first read: start at the end
        if (st.size < rxOffset) rxOffset = 0;
        if (st.size === rxOffset) return;
        var len = Math.min(st.size - rxOffset, 262144), fd = fs.openSync(RX, 'r'), b = buf(new Array(len + 1).join(' '), 'utf8');
        try { fs.readSync(fd, b, 0, len, rxOffset); } finally { fs.closeSync(fd); }
        var text = b.toString('utf8'), end = text.lastIndexOf('\n');
        if (end < 0) return;
        rxOffset += buf(text.slice(0, end + 1), 'utf8').length;
        text.slice(0, end).split('\n').forEach(function (line) {
            var m = /^(\d{10,15}) ([\d,]+)$/.exec(line);
            if (!m) return;
            var raw = m[2].split(',').map(Number);
            if (raw.length <= MAX_VALUES) received(+m[1], raw);
        });
    }
    function beatAge() {
        try { return Date.now() - (+fs.readFileSync(BEAT, 'utf8') || 0); } catch (e) { return Infinity; }
    }
    // Keeps the helper reading while the page asks for the log; starts it when it is not running.
    function keepListening() {
        try { fs.writeFileSync(ON, String(Date.now())); } catch (e) { /* dir gone */ }
        if (beatAge() < 6000 || Date.now() - lastStart < 8000) return;
        lastStart = Date.now();
        try { unpack(); } catch (e) { startError = 'cannot unpack the helper: ' + e.message; return; }
        if (rxOffset < 0) { try { rxOffset = fs.statSync(RX).size; } catch (e) { rxOffset = 0; } }
        var inner = helper('monitor ' + shq(ctx.dir));
        // A higher priority keeps the reader on time while it reads a frame; it sleeps while the line is quiet.
        exec('systemd-run --unit=vetro-ir-monitor --collect -p Nice=-15 -p StandardOutput=null -p StandardError=null /bin/sh -c ' + shq(inner) +
            ' 2>&1 | tail -n 1', 10000).then(function (out) {
            startError = /Running as unit|already|exists/.test(out) ? null : (out || 'systemd-run gave no answer');
        }, function (e) { startError = String(e && e.message || e); });
    }
    function stopListening() { try { fs.unlinkSync(ON); } catch (e) { /* not running */ } }
    function receiverState() {
        if (beatAge() < 6000) return { state: 'listening' };
        if (!fs.existsSync(ON)) return { state: 'stopped' };        // paused: not "starting", however recent the start
        if (startError) return { state: 'error', note: startError };
        if (Date.now() - lastStart < 8000) return { state: 'starting' };
        return { state: 'stopped' };
    }

    // ---- the IR sniffer on the network ----
    function fetchExt() {
        if (!cfg.sniffer) return Promise.resolve();
        if (ext.fetching) return ext.fetching;
        if (Date.now() - ext.at < 700) return Promise.resolve();
        ext.at = Date.now();
        ext.fetching = new Promise(function (resolve) {
            var finished = false;
            function end(err) { if (finished) return; finished = true; ext.error = err || null; ext.fetching = null; resolve(); }
            try {
                var req = http.get(cfg.sniffer + '/api/ir/log', function (res) {
                    var body = '';
                    res.setEncoding('utf8');
                    res.on('data', function (d) { if (body.length < 200000) body += d; });
                    res.on('end', function () {
                        var list, now = Date.now(), maxT = -1;
                        try { list = JSON.parse(body); } catch (e) { return end('the IR sniffer sent no JSON'); }
                        if (!list || typeof list.length !== 'number') return end('the IR sniffer sent no list');
                        list.forEach(function (e) { if (e && e.type === 'ir' && typeof e.t === 'number' && e.t > maxT) maxT = e.t; });
                        if (maxT < 0) return end();
                        if (maxT < ext.lastT - 10000) { ext.lastT = -1; ext.offset = null; }        // it restarted
                        var first = ext.lastT < 0;
                        ext.offset = ext.offset === null ? now - maxT : Math.min(ext.offset, now - maxT);
                        if (!first) list.forEach(function (e) {
                            if (!e || e.type !== 'ir' || typeof e.t !== 'number' || e.t <= ext.lastT) return;
                            var d = { proto: String(e.proto || '').toUpperCase(), value: String(e.value || '').toUpperCase(), bits: +e.bits || 0 }, t = ext.offset + e.t;
                            var key = d.proto + d.value, rep = !!e.repeat || (ext.last && ext.last.key === key && t - ext.last.t < 300);
                            ext.last = { key: key, t: t };
                            add({ dir: 'ext', t: t, time: clock(t), proto: d.proto === 'UNKNOWN' ? '' : d.proto, value: d.proto === 'UNKNOWN' ? '' : d.value,
                                bits: d.bits, addr: e.addr || '', cmd: e.cmd || '', repeat: rep, name: nameOf(d, null), raw: null, hz: 0 });
                        });
                        ext.lastT = Math.max(ext.lastT, maxT);
                        end();
                    });
                });
                req.on('error', function (e) { end('the IR sniffer is unreachable: ' + e.message); });
                req.setTimeout(900, function () { req.abort(); end('the IR sniffer did not answer'); });
                // a host that is down never answers the connection: give up on it whatever the socket does
                setTimeout(function () { if (!finished) { try { req.abort(); } catch (x) { /* gone */ } end('the IR sniffer did not answer'); } }, 1500);
            } catch (e) { end('IR sniffer: ' + e.message); }
        });
        return ext.fetching;
    }

    // ---- remote database: Flipper-IRDB on GitHub, listed once and cached; a remote is downloaded when opened ----
    var IRDB_REPO = 'probonopd/irdb';
    var DB_REPO = 'Lucaslhm/Flipper-IRDB', DB_INDEX = DATA + '/irdb-index.json', DB_CACHE = DATA + '/irdb';
    var dbIndex = null, dbLoading = null;
    function fetchText(url, maxBytes) {
        return new Promise(function (resolve, reject) {
            var done = false;
            function fail(msg) { if (!done) { done = true; reject(new Error(msg)); } }
            if (!allowed(url)) return fail('refused to fetch ' + String(url).slice(0, 80));
            var req = httpsGet(url, { 'User-Agent': 'vetro-ir-shard', Accept: 'application/vnd.github+json' }, function (res) {
                if (res.statusCode !== 200) { res.resume(); return fail('GitHub answered ' + res.statusCode); }
                var chunks = [], size = 0;
                res.on('data', function (d) { size += d.length; if (size > maxBytes) { req.abort(); fail('too large'); } else chunks.push(d); });
                res.on('end', function () { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
            });
            req.on('error', function (e) { fail('cannot reach GitHub: ' + e.message); });
            req.setTimeout(20000, function () { req.abort(); fail('GitHub did not answer'); });
        });
    }
    function describe(path) {        // 'TVs/LG/LG_55UN.ir' -> category, brand, title
        if (path.indexOf('harmony:') === 0) { var hp = path.slice(8).split('/'); return { path: path, cat: 'Harmony', brand: hp[0].replace(/_/g, ' '), title: (hp[1] || '').replace(/\.json$/i, '') }; }
        if (path.indexOf('irdb:') === 0) {                // 'irdb:codes/Brand/Device type/D,S.csv'
            var q = path.slice(5).split('/'), set = (q[q.length - 1] || '').replace(/\.csv$/i, '');
            return { path: path, cat: 'irdb', brand: (q[1] || '').replace(/_/g, ' '), title: (q[1] || '').replace(/_/g, ' ') + ' ' + (q[2] || '').replace(/_/g, ' ') + ' (' + set + ')' };
        }
        var parts = path.split('/'), file = parts[parts.length - 1].replace(/\.ir$/i, '');
        var conv = parts[0] === '_Converted_';
        var cat = conv ? (parts.length > 2 ? 'Converted ' + parts[1] : 'Converted') : parts[0].replace(/_/g, ' ');
        // Category/Brand/.../file.ir; converted ones are _Converted_/Format/Letter/Brand/file.ir
        var brand = conv ? (parts.length >= 5 ? parts[3] : '') : (parts.length >= 3 ? parts[1] : '');
        return { path: path, cat: cat, brand: brand.replace(/_/g, ' '), title: file.replace(/_/g, ' ') };
    }
    function loadIndex(refresh) {
        if (dbIndex && !refresh) return Promise.resolve(dbIndex);
        if (!refresh && !dbIndex) {
            try {
                dbIndex = JSON.parse(fs.readFileSync(DB_INDEX, 'utf8'));
                if (dbIndex && dbIndex.files && dbIndex.v === 3) return Promise.resolve(dbIndex);
                dbIndex = null;                       // a list from an older version: build it again
            } catch (e) { dbIndex = null; }
        }
        if (dbLoading) return dbLoading;
        var irdbList = fetchText('https://raw.githubusercontent.com/' + IRDB_REPO + '/master/index', 4 * 1048576).then(function (text) {
            return text.split(/\r?\n/).filter(function (l) { return /^codes\/.+\.csv$/.test(l.trim()); }).map(function (l) { return 'irdb:' + l.trim(); });
        }, function () { return []; });
        dbLoading = fetchText('https://api.github.com/repos/' + DB_REPO + '/git/trees/main?recursive=1', 16 * 1048576).then(function (text) {
            return irdbList.then(function (extra) { return { text: text, extra: extra }; });
        }).then(function (both) {
            var t = JSON.parse(both.text);
            // _Converted_/CSV holds irdb's code sets converted to Flipper files, but every one of them was written as
            // NECext without the command's complement, whatever the original protocol (Sony, RC5, ...): wrong signals.
            var files = (t.tree || []).filter(function (x) { return x.type === 'blob' && /\.ir$/i.test(x.path) && x.path.indexOf('_Converted_/CSV/') !== 0; })
                .map(function (x) { return x.path; }).concat(both.extra).sort();
            dbIndex = { v: 3, sha: t.sha, at: Date.now(), files: files };
            try { fs.writeFileSync(DB_INDEX, JSON.stringify(dbIndex)); } catch (e) { /* kept in memory */ }
            dbLoading = null;
            return dbIndex;
        }, function (e) { dbLoading = null; throw e; });
        return dbLoading;
    }
    function dbSummary(ix) {
        var cats = {};
        ix.files.forEach(function (f) { var c = describe(f).cat; cats[c] = (cats[c] || 0) + 1; });
        var cl = Object.keys(cats).sort().map(function (c) { return { name: c, count: cats[c] }; });
        var hm = hmBrands ? hmBrands.reduce(function (a, b) { return a + b.c; }, 0) : 0;
        if (hm) cl.unshift({ name: 'Harmony', count: hm });
        var xi = xiIndex(), per = { harmony: hm, flipper: 0, irdb: 0, xiaomi: xi ? xi.length : 0 };
        ix.files.forEach(function (f) { per[srcOf(f)]++; });
        return { sha: String(ix.sha || '').slice(0, 10), at: ix.at, remotes: ix.files.length + hm, categories: cl, sources: per };
    }
    function dbSearch(ix, q, cat) {
        var words = String(q || '').toLowerCase().split(/[\s_]+/).filter(Boolean), out = [];
        for (var i = 0; i < ix.files.length && out.length < 300; i++) {
            var d = describe(ix.files[i]);
            if (cat && d.cat !== cat) continue;
            var hay = ix.files[i].toLowerCase().replace(/_/g, ' ');
            if (words.every(function (w) { return hay.indexOf(w) >= 0; })) out.push(d);
        }
        return out;
    }
    function cacheName(path) {
        var h = 5381;
        for (var i = 0; i < path.length; i++) h = ((h * 33) ^ path.charCodeAt(i)) >>> 0;
        return DB_CACHE + '/' + path.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80) + '-' + h.toString(16) + '.ir';
    }
    function dbRemote(path) {
        return loadIndex(false).then(function (ix) {
            if (ix.files.indexOf(path) < 0) throw new Error('not in the database');
            var file = cacheName(path), text = null;
            try { text = fs.readFileSync(file, 'utf8'); } catch (e) { text = null; }
            var isIrdb = path.indexOf('irdb:') === 0;
            var url = isIrdb ? 'https://raw.githubusercontent.com/' + IRDB_REPO + '/master/' + path.slice(5).split('/').map(encodeURIComponent).join('/')
                : 'https://raw.githubusercontent.com/' + DB_REPO + '/' + ix.sha + '/' + path.split('/').map(encodeURIComponent).join('/');
            var get = text !== null ? Promise.resolve(text) : fetchText(url, 2097152).then(function (t) {
                try { fs.mkdirSync(DB_CACHE); } catch (e) { /* exists */ }
                try { fs.writeFileSync(file, t); } catch (e) { /* not cached */ }
                return t;
            });
            return get.then(function (t) {
                var d = describe(path);
                var parsed = isIrdb ? irdb.parse(t).map(function (b) { return { name: b.name, r: b.error ? { error: b.error } : { code: b.code, src: b.src } }; })
                    : flipper.parse(t).map(function (b) { return { name: b.name, r: flipper.toCode(b) }; });
                d.source = isIrdb ? 'irdb' : 'Flipper-IRDB';
                d.buttons = parsed.map(function (x) {
                    var b = { name: x.name }, r = x.r;
                    if (r.error) return { name: b.name, error: r.error };
                    var c = r.code;
                    if (c.proto === 'IRP') { var info = null; irpInfo().forEach(function (x) { if (x.name === c.irp) info = x; }); c.hz = info ? info.hz : DEFAULT_HZ; }
                    return { name: b.name, src: r.src, code: c };
                });
                return d;
            });
        });
    }

    // ---- Logitech Harmony archive: brand list cached; a brand's model list and a device are downloaded on demand ----
    var HM = 'https://raw.githubusercontent.com/pickysysadmin/logitech-harmony-ir-archive/main';
    var hmBrands = null, hmModels = {}, hmDone = {};
    // Device types (the data pack harmony-types, built from the archive's catalog by tools/build-harmony-types.py):
    // sorted ids with one type byte each, and per brand (in the order of the archive's brand index) the types it has.
    // Until the data packs are in, Harmony has no categories.
    var hmT = null, HM_NONE = { names: {}, ids: [], kinds: [], counts: {}, brandCount: -1, brandHash: 0, brandTypes: [] };
    function hmTypes() {
        if (hmT) return hmT;
        var src;
        try { src = JSON.parse(fs.readFileSync(DATA + '/harmony-types.json', 'utf8')); } catch (e) { return HM_NONE; }
        var ids = zlib.gunzipSync(buf(src.ids, 'base64')), kinds = zlib.gunzipSync(buf(src.kinds, 'base64'));
        var list = [], at = 0, v = 0, shift = 0, last = 0;
        for (var i = 0; i < ids.length; i++) {
            v += (ids[i] & 0x7F) * Math.pow(2, shift);
            if (ids[i] & 0x80) { shift += 7; continue; }
            last += v; list.push(last); v = 0; shift = 0; at++;
        }
        var counts = {};
        for (var k = 0; k < kinds.length; k++) counts[kinds[k]] = (counts[kinds[k]] || 0) + 1;
        hmT = { names: src.types, ids: list, kinds: kinds, counts: counts, brandCount: src.brandCount, brandHash: src.brandHash,
            brandTypes: zlib.gunzipSync(buf(src.brandTypes, 'base64')).toString('utf8').split('|') };
        return hmT;
    }
    function hmTypeOf(id) {
        var t = hmTypes(), lo = 0, hi = t.ids.length - 1;
        while (lo <= hi) { var mid = (lo + hi) >> 1; if (t.ids[mid] === id) return t.kinds[mid]; if (t.ids[mid] < id) lo = mid + 1; else hi = mid - 1; }
        return null;
    }
    function hmTypeName(code) { var t = hmTypes(); return code === null || code === undefined ? 'Other' : (t.names[code] || 'Other'); }
    // The types of each brand, by name - only while the brand list is the one the table was built from.
    function hmBrandTypes(brands) {
        var t = hmTypes();
        if (brands.length !== t.brandCount) return null;
        var h = 5381;
        brands.forEach(function (b) { var u = buf(b.n, 'utf8'); for (var i = 0; i < u.length; i++) h = ((h * 33) % 4294967296 ^ u[i]) >>> 0; });
        if (h !== t.brandHash) return null;
        var out = {};
        brands.forEach(function (b, i) { out[b.n] = t.brandTypes[i] ? t.brandTypes[i].split('.') : []; });
        return out;
    }
    function hmLoadBrands() {
        if (hmBrands) return Promise.resolve(hmBrands);
        try { hmBrands = JSON.parse(fs.readFileSync(DATA + '/hm-brands.json', 'utf8')); if (hmBrands && hmBrands.length) return Promise.resolve(hmBrands); } catch (e) { hmBrands = null; }
        return fetchText(HM + '/index.json', 4 * 1048576).then(function (t) {
            hmBrands = JSON.parse(t).filter(function (b) { return b && b.n && b.s; }).map(function (b) { return { n: b.n, s: b.s, c: b.c || 0 }; });
            try { fs.writeFileSync(DATA + '/hm-brands.json', JSON.stringify(hmBrands)); } catch (e) { /* memory only */ }
            return hmBrands;
        });
    }
    function hmLoadModels(slug) {
        if (hmModels[slug]) return Promise.resolve(hmModels[slug]);
        var file = cacheName('harmony-models2:' + slug);
        try { hmModels[slug] = JSON.parse(fs.readFileSync(file, 'utf8')); return Promise.resolve(hmModels[slug]); } catch (e) { /* download */ }
        return fetchText(HM + '/devices/' + encodeURIComponent(slug) + '/index.json', 8 * 1048576).then(function (t) {
            var list = JSON.parse(t).filter(function (m) { return m && m.f; }).map(function (m) { return { m: String(m.m || m.f).trim(), f: m.f, id: m.id }; });
            hmModels[slug] = list;
            try { fs.mkdirSync(DB_CACHE); } catch (e) { /* exists */ }
            try { fs.writeFileSync(file, JSON.stringify(list)); } catch (e) { /* memory only */ }
            return list;
        });
    }
    // Brands named by the query: the longest brand name the query starts with, or one that equals a word of it.
    function hmBrandsFor(brands, q) {
        var low = String(q || '').toLowerCase().trim(), words = low.split(/\s+/).filter(Boolean), hits = [];
        brands.forEach(function (b) {
            var n = b.n.toLowerCase();
            if (low === n || low.indexOf(n + ' ') === 0) hits.push({ b: b, rest: low.slice(n.length).trim(), score: n.length + 100 });
            else if (words.indexOf(n) >= 0) hits.push({ b: b, rest: words.filter(function (w) { return w !== n; }).join(' '), score: n.length });
        });
        hits.sort(function (a, c) { return c.score - a.score || c.b.c - a.b.c; });
        return hits.slice(0, 2);
    }
    function hmSearch(q) {
        return hmLoadBrands().then(function (brands) {
            var hits = hmBrandsFor(brands, q);
            if (!hits.length) return [];
            return Promise.all(hits.map(function (h) {
                return hmLoadModels(h.b.s).then(function (models) {
                    var words = h.rest.split(/[\s_]+/).filter(Boolean), out = [];
                    for (var i = 0; i < models.length && out.length < 150; i++) {
                        var hay = models[i].m.toLowerCase();
                        if (words.every(function (w) { return hay.indexOf(w) >= 0; })) out.push({ path: 'harmony:' + h.b.s + '/' + models[i].f, cat: 'Harmony', brand: h.b.n, title: models[i].m });
                    }
                    return out;
                }, function () { return []; });
            })).then(function (lists) { return lists[0].concat(lists[1] || []).slice(0, 150); });
        });
    }
    function cachedFetch(key, url, max) {
        var file = cacheName(key);
        try { return Promise.resolve(fs.readFileSync(file, 'utf8')); } catch (e) { /* download */ }
        return fetchText(url, max).then(function (t) {
            try { fs.mkdirSync(DB_CACHE); } catch (e) { /* exists */ }
            try { fs.writeFileSync(file, t); } catch (e) { /* not cached */ }
            return t;
        });
    }
    // A Harmony device: its commands as codes. A command whose Pronto decodes to a protocol the TV can send becomes
    // that protocol's code; the others stay raw.
    function hmRemote(path) {
        if (hmDone[path]) return Promise.resolve(hmDone[path]);
        var rest = path.slice(8), slash = rest.indexOf('/'), slug = rest.slice(0, slash), file = rest.slice(slash + 1);
        if (slash < 0 || !/^[^\/]+$/.test(file) || !/\.json$/i.test(file)) return Promise.reject(new Error('bad device'));
        return cachedFetch('harmony:' + slug + '/' + file, HM + '/devices/' + encodeURIComponent(slug) + '/' + encodeURIComponent(file), 1048576).then(function (t) {
            var dev = JSON.parse(t);
            if (!dev.codeset || !/^codesets\/[0-9a-f]{2}\/[0-9a-f]+\.json$/.test(dev.codeset)) throw new Error('this device has no IR codes in the archive');
            return cachedFetch('harmony-codeset:' + dev.codeset, HM + '/' + dev.codeset, 4194304).then(function (ct) {
                var cs = JSON.parse(ct), info = {};
                irpInfo().forEach(function (x) { info[x.name] = x; });
                var d = { path: path, cat: 'Harmony', brand: dev.manufacturer || slug, title: String(dev.model || file.replace(/\.json$/, '')).trim(), source: 'Logitech Harmony archive' };
                d.buttons = (cs.commands || []).map(function (c) {
                    var name = String(c.name || '?');
                    var p = c.pronto ? ir.parseRaw(c.pronto) : null;
                    if (!p || !p.raw || p.raw.length < 3) return { name: name, error: c.pronto ? 'Pronto not readable' : 'no IR code' };
                    var raw = p.raw.length % 2 ? p.raw : p.raw.slice(0, -1);
                    if (raw.length > MAX_VALUES) raw = raw.slice(0, MAX_VALUES - (MAX_VALUES % 2 ? 0 : 1));
                    var x = decodeIrp(raw)[0], src = (c.protocol || 'raw') + (x ? ' \u2192 ' + x.name + ' ' + paramText(x.params) : '');
                    if (x && !x.repeat && info[x.name] && info[x.name].send) return { name: name, src: src, code: { proto: 'IRP', irp: x.name, params: x.params, hz: info[x.name].hz } };
                    return { name: name, src: src, code: { proto: 'RAW', raw: raw, hz: p.hz || DEFAULT_HZ } };
                });
                hmDone[path] = d;
                var keys = Object.keys(hmDone);
                if (keys.length > 30) delete hmDone[keys[0]];
                return d;
            });
        });
    }

    // ---- data packs ----
    // Indexes built off the TV (tools/make-data-packs.sh) and published with the Shard: the Harmony model list, the
    // Xiaomi code sets and the "which devices send this code" index. The TV downloads them when the user presses
    // Download on the page, checks each SHA-256 pinned in data-packs.json, unpacks them into the data folder and keeps them
    // across updates. A new Shard version that pins other files downloads only what changed.
    var PACKS = require('./data-packs.json');
    var CAT_TSV = DATA + '/hm-catalog.tsv', XI_FILE = DATA + '/xiaomi.jsonl', XI_INDEX = DATA + '/xiaomi-index.json';
    var hmCat = { rows: null };
    var packs = { state: null, note: '', got: 0, total: 0, current: '' }, packReq = null;
    // Every download goes to one of these, over https: the README names them. Redirects are not followed.
    var HOSTS = ['raw.githubusercontent.com', 'api.github.com'];
    function allowed(url) {
        var m = /^https:\/\/([^\/:?#]+)(:443)?\//.exec(String(url));
        return !!m && HOSTS.indexOf(m[1].toLowerCase()) >= 0;
    }
    function download(url, file) {
        return new Promise(function (resolve, reject) {
            if (!allowed(url)) return reject(new Error('refused to download from ' + String(url).slice(0, 80)));
            var req = packReq = httpsGet(url, { 'User-Agent': 'vetro-ir-shard' }, function (res) {
                if (res.statusCode !== 200) { res.resume(); return reject(new Error('download answered ' + res.statusCode)); }
                var out = fs.createWriteStream(file);
                res.on('data', function (d) { packs.got += d.length; });
                res.pipe(out);
                out.on('finish', function () { if (packReq === req) packReq = null; resolve(); });
                out.on('error', reject);
                res.on('error', reject);
            });
            req.on('error', reject);
            req.on('abort', function () { reject(new Error('stopped')); });
            req.setTimeout(60000, function () { req.abort(); reject(new Error('the download stalled')); });
        });
    }
    function packsHave() { try { return JSON.parse(fs.readFileSync(DATA + '/packs.json', 'utf8')); } catch (e) { return {}; } }
    function packsMissing() {
        var have = packsHave();
        return PACKS.files.filter(function (p) { return have[p.out] !== p.sha256 || !fs.existsSync(DATA + '/' + p.out); });
    }
    function sha256File(file) {
        return new Promise(function (resolve, reject) {
            var h = crypto.createHash('sha256'), s = fs.createReadStream(file);
            s.on('data', function (d) { h.update(d); }); s.on('end', function () { resolve(h.digest('hex')); }); s.on('error', reject);
        });
    }
    function gunzipTo(src, dst) {
        return new Promise(function (resolve, reject) {
            var out = fs.createWriteStream(dst), z = zlib.createGunzip();
            fs.createReadStream(src).pipe(z).pipe(out);
            z.on('error', reject); out.on('error', reject); out.on('finish', resolve);
        });
    }
    function mb(bytes) { return Math.round(bytes / 104857.6) / 10; }
    function catState() {
        var missing = packs.state === 'downloading' ? null : packsMissing();
        if (missing) packs.state = missing.length ? (packs.state === 'error' ? 'error' : 'missing') : 'ready';
        var r = { state: packs.state, note: packs.note, mb: mb(packs.got), total: mb(packs.total), current: packs.current };
        if (missing && missing.length) {
            // what Download would fetch now, and the room it takes on the TV once unpacked
            r.total = mb(missing.reduce(function (a, p) { return a + p.bytes; }, 0));
            r.disk = mb(missing.reduce(function (a, p) { return a + (p.outBytes || 0); }, 0));
        }
        return r;
    }
    function catBuild() {
        if (packs.state === 'downloading') return;
        var list = packsMissing();
        if (!list.length) { packs.state = 'ready'; return; }
        packs.state = 'downloading'; packs.note = ''; packs.got = 0;
        packs.total = list.reduce(function (a, p) { return a + p.bytes; }, 0);
        var chain = Promise.resolve();
        list.forEach(function (p) {
            chain = chain.then(function () {
                var tmp = DATA + '/' + p.out + '.download', part = DATA + '/' + p.out + '.part';
                packs.current = p.name;
                return download(PACKS.base + p.file, tmp).then(function () { return sha256File(tmp); }).then(function (sum) {
                    if (sum !== p.sha256) throw new Error(p.file + ' does not match its checksum');
                    return gunzipTo(tmp, part);
                }).then(function () {
                    fs.renameSync(part, DATA + '/' + p.out);
                    try { fs.unlinkSync(tmp); } catch (e) { /* gone */ }
                    var have = packsHave(); have[p.out] = p.sha256;
                    fs.writeFileSync(DATA + '/packs.json', JSON.stringify(have));
                });
            });
        });
        chain.then(function () {
            packs.state = 'ready'; packs.current = '';
            hmCat.rows = null; codeRefs = null; xiIdx = null; hmT = null;
            try { fs.unlinkSync(XI_INDEX); } catch (e) { /* rebuilt on use */ }
        }, function (e) { packs.state = 'error'; packs.note = e.message; });
    }
    // ---- Xiaomi Mi Remote (code sets from the decrypted Mi Remote database, one JSON line each) ----
    // Its code sets have no model names, only ids: a brand lists "code sets" to try, as the Mi Remote app does.
    var xiIdx = null;
    function xiIndex() {
        if (xiIdx) return xiIdx;
        if (!fs.existsSync(XI_FILE)) return null;
        try { xiIdx = JSON.parse(fs.readFileSync(XI_INDEX, 'utf8')); if (xiIdx.length) return xiIdx; } catch (e) { xiIdx = null; }
        var text = fs.readFileSync(XI_FILE), list = [], start = 0;
        for (var i = 0; i <= text.length; i++) {
            if (i < text.length && text[i] !== 10) continue;
            if (i > start) {
                var head = text.slice(start, Math.min(i, start + 300)).toString('utf8');
                var m = /^\{"t":"([^"]*)","b":"((?:[^"\\]|\\.)*)","id":"([^"]*)","hz":(\d+)/.exec(head);
                if (m) list.push({ t: m[1], b: JSON.parse('"' + m[2] + '"'), id: m[3], hz: +m[4], o: start, l: i - start });
            }
            start = i + 1;
        }
        var per = {};
        list.forEach(function (x) { var k = x.t + '\n' + x.b; per[k] = (per[k] || 0) + 1; x.n = per[k]; });
        xiIdx = list;
        try { fs.writeFileSync(XI_INDEX, JSON.stringify(list)); } catch (e) { /* memory only */ }
        return list;
    }
    function xiNeed() { var x = xiIndex(); if (!x) throw new Error('The Xiaomi codes are not downloaded yet: see "Data packs" above'); return x; }
    function xiDescribe(x) { return { path: 'xiaomi:' + x.t + '/' + x.b + '/' + x.id, src: 'Xiaomi', cat: x.t, brand: x.b, title: x.b + ' ' + x.t + ', code set ' + x.n }; }
    function xiOf(path) {
        var list = xiNeed(), p = path.slice(7);
        for (var i = 0; i < list.length; i++) if (list[i].t + '/' + list[i].b + '/' + list[i].id === p) return list[i];
        return null;
    }
    // a captured code -> the protocol code when the decoder is sure and the TV can send it, else raw
    function codeOfRaw(raw, hz, info) {
        raw = raw.length % 2 ? raw : raw.slice(0, -1);
        if (raw.length > MAX_VALUES) raw = raw.slice(0, MAX_VALUES - (MAX_VALUES % 2 ? 0 : 1));
        var first = raw;                                 // decode the first frame (a capture often holds repeats too)
        for (var i = 1; i < raw.length; i += 2) if (raw[i] >= 10000) { first = raw.slice(0, i); break; }
        var x = decodeIrp(first)[0];
        if (x && !x.repeat && info[x.name] && info[x.name].send) return { src: x.name + ' ' + paramText(x.params), code: { proto: 'IRP', irp: x.name, params: x.params, hz: info[x.name].hz } };
        return { src: x ? x.name + ' ' + paramText(x.params) : 'raw', code: { proto: 'RAW', raw: raw, hz: hz || DEFAULT_HZ } };
    }
    function xiRemote(path) {
        return Promise.resolve().then(function () {
            var x = xiOf(path);
            if (!x) throw new Error('not in the Xiaomi database');
            var fd = fs.openSync(XI_FILE, 'r'), line = alloc(x.l);
            try { fs.readSync(fd, line, 0, x.l, x.o); } finally { fs.closeSync(fd); }
            var set = JSON.parse(line.toString('utf8')), info = {};
            irpInfo().forEach(function (e) { info[e.name] = e; });
            var d = xiDescribe(x);
            d.source = 'Xiaomi Mi Remote database';
            d.buttons = Object.keys(set.k).map(function (name) {
                var c = codeOfRaw(set.k[name], set.hz, info);
                // "<key>_r": the key's second toggle variant
                return { name: /_r$/.test(name) && set.k[name.slice(0, -2)] ? name.slice(0, -2) + ' (alt)' : name, src: c.src, code: c.code };
            });
            return d;
        });
    }
    function xiBrands(cat) {
        var m = {};
        xiNeed().forEach(function (x) { if (!cat || x.t === cat) m[x.b] = (m[x.b] || 0) + 1; });
        return Object.keys(m).sort(function (a, c) { return a.toLowerCase() < c.toLowerCase() ? -1 : 1; }).map(function (b) { return { name: b, count: m[b] }; });
    }
    function xiCategories() {
        var m = {};
        xiNeed().forEach(function (x) { m[x.t] = (m[x.t] || 0) + 1; });
        return Object.keys(m).sort().map(function (t) { return { name: t, count: m[t] }; });
    }
    function xiModels(brand, cat) { return xiNeed().filter(function (x) { return x.b === brand && (!cat || x.t === cat); }).map(xiDescribe); }
    function xiFind(words, max) {
        var list = xiIndex(), out = [];
        if (!list) return out;
        for (var i = 0; i < list.length && out.length < max; i++) {
            var hay = (list[i].b + ' ' + list[i].t).toLowerCase();
            if (words.every(function (w) { return hay.indexOf(w) >= 0; })) out.push(xiDescribe(list[i]));
        }
        return out;
    }

    function catRows() {
        if (hmCat.rows) return hmCat.rows;
        if (!fs.existsSync(CAT_TSV)) return null;
        var rows = [];
        fs.readFileSync(CAT_TSV, 'utf8').split('\n').forEach(function (l) {
            var p = l.split('\t');
            if (p.length === 4) rows.push({ id: +p[0], type: +p[1], brand: p[2], model: p[3], hay: (p[2] + ' ' + p[3]).toLowerCase() });
        });
        hmCat.rows = rows;
        return rows;
    }
    // Every database: Harmony from the index (when built), Flipper-IRDB and irdb from their file lists.
    function findAll(q) {
        var words = String(q || '').toLowerCase().split(/[\s_]+/).filter(Boolean);
        if (!words.length || words.join('').length < 2) return Promise.resolve({ results: [], catalog: catState() });
        return loadIndex(false).then(function (ix) {
            var out = [], rows = catRows(), i;
            if (rows) {
                var hits = 0;
                for (i = 0; i < rows.length && hits < 300; i++) {
                    if (words.every(function (w) { return rows[i].hay.indexOf(w) >= 0; })) {
                        out.push({ path: 'harmony-id:' + rows[i].id, src: 'Harmony', cat: hmTypeName(rows[i].type < 255 ? rows[i].type : 255), brand: rows[i].brand, title: rows[i].model });
                        hits++;
                    }
                }
            }
            // Flipper-IRDB and irdb are one sorted list: take each one's own first matches, so neither hides the other
            var fl = 0, id = 0;
            for (i = 0; i < ix.files.length && (fl < 300 || id < 300); i++) {
                var isIrdb = ix.files[i].indexOf('irdb:') === 0;
                if (isIrdb ? id >= 300 : fl >= 300) continue;
                var hay = ix.files[i].toLowerCase().replace(/_/g, ' ');
                if (!words.every(function (w) { return hay.indexOf(w) >= 0; })) continue;
                var d = describe(ix.files[i]);
                d.src = isIrdb ? 'irdb' : 'Flipper-IRDB';
                out.push(d);
                if (isIrdb) id++; else fl++;
            }
            xiFind(words, 300).forEach(function (x) { out.push(x); });
            return { results: share(out, 450), catalog: catState() };
        });
    }
    // At most max rows, in their order, every database (r.src) getting its share: a small one is shown whole.
    function share(rows, max) {
        var bySrc = {}, quota = {}, left = max;
        rows.forEach(function (r) { bySrc[r.src] = (bySrc[r.src] || 0) + 1; });
        var srcs = Object.keys(bySrc);
        srcs.sort(function (a, b) { return bySrc[a] - bySrc[b]; }).forEach(function (k, i) {
            quota[k] = Math.min(bySrc[k], Math.floor(left / (srcs.length - i))); left -= quota[k];
        });
        return rows.filter(function (r) { if (quota[r.src] > 0) { quota[r.src]--; return true; } return false; });
    }
    // 'harmony-id:<id>' -> the device's file path, through its brand's model list
    function hmPathOfId(path) {
        var id = +path.slice(11), rows = catRows(), row = null;
        if (rows) for (var i = 0; i < rows.length; i++) if (rows[i].id === id) { row = rows[i]; break; }
        if (!row) return Promise.reject(new Error('device not in the index'));
        return hmLoadBrands().then(function (bs) {
            var b = null;
            bs.forEach(function (x) { if (x.n === row.brand) b = x; });
            if (!b) throw new Error('brand ' + row.brand + ' is not in the archive');
            return hmLoadModels(b.s).then(function (models) {
                for (var k = 0; k < models.length; k++) if (models[k].id === id) return 'harmony:' + b.s + '/' + models[k].f;
                throw new Error('device ' + id + ' is not in ' + row.brand + "'s list");
            });
        });
    }

    // ---- which devices send a code (the log's Find) ----
    // code-index.tsv: sorted "<protocol + parameters but F and T>\t<ref>\t<F,F...>"; code-refs.tsv: what a ref is.
    // Both are built off the TV by tools/build-code-index.cjs and come in the data packs.
    var CODE_IDX = DATA + '/code-index.tsv', CODE_REFS = DATA + '/code-refs.tsv', codeRefs = null;
    function codeKey(r) {
        var ks = Object.keys(r.params || {}).filter(function (k) { return k !== 'F' && k !== 'T'; }).sort();
        return r.name + ks.map(function (k) { return ' ' + k + '=' + r.params[k]; }).join('');
    }
    function loadCodeRefs() {
        var at = fs.statSync(CODE_REFS).mtime.getTime();
        if (codeRefs && codeRefs.mtime === at) return codeRefs;
        var m = { mtime: at, h: [], f: [], i: [], x: [] };
        fs.readFileSync(CODE_REFS, 'utf8').split('\n').forEach(function (l) {
            var p = l.split('\t');
            if (p.length === 3 && m[p[0]]) m[p[0]][+p[1]] = p[2];
        });
        return (codeRefs = m);
    }
    function findByCode(raw) {
        if (!fs.existsSync(CODE_IDX) || !fs.existsSync(CODE_REFS)) return Promise.resolve({ index: false, results: [], catalog: catState() });
        // every way the decoder reads the frame: the database side was named by the same decoder, but its first choice
        // can differ (NEC1 or Roku for one frame), so look all of them up
        var tries = [], seen = {};
        decodeIrp(raw).forEach(function (r) {
            if (r.repeat) return;
            var k = codeKey(r);
            if (!seen[k]) { seen[k] = 1; tries.push({ key: k, F: r.params.F, name: r.name, params: r.params }); }
        });
        if (!tries.length) return Promise.resolve({ index: true, results: [], code: '', catalog: catState(), note: 'The decoder does not recognise this code, so it cannot be looked up.' });
        return loadIndex(false).then(function (ix) {
            var text = '\n' + fs.readFileSync(CODE_IDX, 'utf8'), refs = loadCodeRefs(), hits = {};
            tries.forEach(function (t) {
                var at = text.indexOf('\n' + t.key + '\t');
                while (at >= 0) {
                    var end = text.indexOf('\n', at + 1); if (end < 0) end = text.length;
                    var p = text.slice(at + 1, end).split('\t');
                    if (p[0] !== t.key) break;
                    var fs2 = p[2] ? p[2].split(',').map(Number) : [];
                    var exact = t.F === undefined || fs2.indexOf(t.F) >= 0;
                    if (!hits[p[1]] || (exact && !hits[p[1]].exact)) hits[p[1]] = { exact: exact, keys: fs2.length };
                    at = end < text.length ? end : -1;
                }
            });
            var rows = catRows(), byId = null, out = [], hmOff = 0;
            if (rows) { byId = {}; rows.forEach(function (r) { byId[r.id] = r; }); }
            Object.keys(hits).forEach(function (ref) {
                var kind = ref.charAt(0), n = +ref.slice(1), v = refs[kind] && refs[kind][n], h = hits[ref];
                if (!v) return;
                if (kind === 'h') {
                    v.split(' ').forEach(function (id) {
                        var r = byId && byId[id];
                        if (!r) { hmOff++; return; }
                        out.push({ path: 'harmony-id:' + r.id, src: 'Harmony', cat: hmTypeName(r.type < 255 ? r.type : 255), brand: r.brand, title: r.model, exact: h.exact });
                    });
                } else {
                    var d;
                    if (kind === 'x') { var xo = xiIndex() && xiOf(v); if (!xo) return; d = xiDescribe(xo); }
                    else { d = describe(v); d.src = kind === 'i' ? 'irdb' : 'Flipper-IRDB'; }
                    d.exact = h.exact;
                    out.push(d);
                }
            });
            // exact code first; then the brands with most devices first, so the likely maker leads
            var per = {};
            out.forEach(function (r) { if (r.exact) per[r.brand.toLowerCase()] = (per[r.brand.toLowerCase()] || 0) + 1; });
            out.sort(function (a, b) {
                if (a.exact !== b.exact) return a.exact ? -1 : 1;
                var pa = per[a.brand.toLowerCase()] || 0, pb = per[b.brand.toLowerCase()] || 0;
                if (pa !== pb) return pb - pa;
                return (a.brand + ' ' + a.title).localeCompare(b.brand + ' ' + b.title);
            });
            var brands = Object.keys(per).sort(function (a, b) { return per[b] - per[a]; }).slice(0, 8).map(function (k) {
                var name = k; out.some(function (r) { if (r.brand.toLowerCase() === k) { name = r.brand; return true; } return false; });
                return { brand: name || '(no brand)', count: per[k] };
            });
            var exact = out.filter(function (r) { return r.exact; }).length;
            // every database gets its share of the 450 rows, in the order above
            var bySrc = {}, pick = share(out, 450);
            out.forEach(function (r) { bySrc[r.src] = (bySrc[r.src] || 0) + 1; });
            return { index: true, code: tries[0].name + ' ' + paramText(tries[0].params), exact: exact, total: out.length, brands: brands,
                hidden: hmOff, sources: bySrc, results: pick, catalog: catState() };
        });
    }

    // ---- browsing by database and brand ----
    function srcOf(path) { return path.indexOf('irdb:') === 0 ? 'irdb' : path.indexOf('harmony:') === 0 ? 'harmony' : path.indexOf('xiaomi:') === 0 ? 'xiaomi' : 'flipper'; }
    // [{ name, count }] of one database (Flipper-IRDB: optionally one category), sorted by name
    function dbBrands(src, cat) {
        if (src === 'xiaomi') return Promise.resolve().then(function () { return xiBrands(cat); });
        if (src === 'harmony') return hmLoadBrands().then(function (bs) {
            var bt = cat ? hmBrandTypes(bs) : null, code = null;
            if (cat && bt) Object.keys(hmTypes().names).forEach(function (k) { if (hmTypes().names[k] === cat) code = k; });
            return bs.filter(function (b) { return !bt || code === null || bt[b.n].indexOf(code) >= 0; })
                .map(function (b) { return { name: b.n, count: b.c }; }).sort(function (a, c) { return a.name.toLowerCase() < c.name.toLowerCase() ? -1 : 1; });
        });
        return loadIndex(false).then(function (ix) {
            var m = {};
            ix.files.forEach(function (f) {
                if (srcOf(f) !== src) return;
                var d = describe(f);
                if (cat && d.cat !== cat) return;
                var b = d.brand || '(no brand)';
                m[b] = (m[b] || 0) + 1;
            });
            return Object.keys(m).sort(function (a, c) { return a.toLowerCase() < c.toLowerCase() ? -1 : 1; }).map(function (b) { return { name: b, count: m[b] }; });
        });
    }
    function dbModels(src, brand, cat) {
        if (src === 'xiaomi') return Promise.resolve().then(function () { return xiModels(brand, cat); });
        if (src === 'harmony') return hmLoadBrands().then(function (bs) {
            var b = null;
            bs.forEach(function (x) { if (x.n === brand) b = x; });
            if (!b) throw new Error('no such brand');
            return hmLoadModels(b.s).then(function (models) {
                return models.map(function (m) { return { path: 'harmony:' + b.s + '/' + m.f, cat: hmTypeName(hmTypeOf(m.id)), brand: b.n, title: m.m }; })
                    .filter(function (m) { return !cat || m.cat === cat; })
                    .sort(function (a, c) { return a.title.toLowerCase() < c.title.toLowerCase() ? -1 : 1; });
            });
        });
        return loadIndex(false).then(function (ix) {
            return ix.files.filter(function (f) { return srcOf(f) === src; }).map(describe).filter(function (d) {
                return (d.brand || '(no brand)') === brand && (!cat || d.cat === cat);
            });
        });
    }
    function dbCategories(src) {
        if (src === 'xiaomi') return Promise.resolve().then(xiCategories);
        if (src === 'harmony') {
            var t = hmTypes(), by = {};
            Object.keys(t.counts).forEach(function (k) { var n = hmTypeName(+k); by[n] = (by[n] || 0) + t.counts[k]; });
            return Promise.resolve(Object.keys(by).sort().map(function (n) { return { name: n, count: by[n] }; }));
        }
        return loadIndex(false).then(function (ix) {
            var m = {};
            ix.files.forEach(function (f) { if (srcOf(f) === 'flipper') { var c = describe(f).cat; m[c] = (m[c] || 0) + 1; } });
            return Object.keys(m).sort().map(function (c) { return { name: c, count: m[c] }; });
        });
    }

    // ---- send ----
    // life goes up at every stop(): a send or a macro step that was queued or waiting before it does not run after it.
    // It is a count, not a flag, so start() has nothing to reset.
    var sending = Promise.resolve(), life = 0, STOPPED = 'The Shard was stopped';
    function sendRaw(raw, hz) {
        hz = cleanHz(hz);
        var born = life;
        var job = sending.then(function () {
            if (born !== life) return { ok: false, note: STOPPED };
            var from = Date.now();
            sends.push({ from: from, to: from + 10000 });
            if (sends.length > 20) sends.shift();
            var mine = sends[sends.length - 1];
            return exec(helper('send ' + hz + ' ' + DUTY + ' ' + raw.join(',')), 10000).then(function (out) {
                mine.to = Date.now();
                if (/^sent \d+$/m.test(out)) { add(entryFor('out', from, firstFrame(raw), hz)); return { ok: true }; }
                return { ok: false, note: out.slice(0, 160) || 'no answer from the helper' };
            });
        });
        sending = job.then(function () {}, function () {});
        return job;
    }
    function firstFrame(raw) {
        for (var i = 1; i < raw.length; i += 2) if (raw[i] >= 20000) return raw.slice(0, i);
        return raw;
    }
    // { id } | { name } | { code: {proto, value, bits, hz, times} | {proto:'RAW', raw, hz, times} }
    function send(what) {
        load();
        var c = what && (what.id || what.name) ? find(what.id || what.name) : null;
        if (!c && what && what.code) { var chk = checkCode(what.code); if (chk.error) return Promise.resolve({ ok: false, note: chk.error }); c = chk.code; }
        if (!c) return Promise.resolve({ ok: false, note: 'unknown code' });
        return c.proto === 'MACRO' ? runMacro(c, sendOne) : sendOne(c);
    }
    function sendOne(c) {
        var raw;
        try { raw = rawOf(c); } catch (e) { return Promise.resolve({ ok: false, note: e.message }); }
        if (raw.length > MAX_VALUES) return Promise.resolve({ ok: false, note: 'too long: ' + raw.length + ' values' });
        return sendRaw(raw, c.hz);
    }
    // A macro: its codes one after another through one(code), each followed by its pause. It stops at the first
    // step that fails and says which. Macros run one at a time; one that is running or waiting its turn is not
    // started a second time (a second press of "everything on" must not switch everything off again).
    var macros = Promise.resolve(), running = Object.create(null), waits = [];
    function byId(id) { for (var i = 0; i < cfg.codes.length; i++) if (cfg.codes[i].id === id) return cfg.codes[i]; return null; }
    // Why a macro cannot be saved or run, or '': every step has to be a saved code that is not a macro itself.
    // checkCode() cannot tell: it looks at one code alone, also while the library is still being read.
    function macroProblem(m) {
        for (var k = 0; k < m.steps.length; k++) {
            var c = byId(m.steps[k].id);
            if (!c) return 'step ' + (k + 1) + ': its code is not in the library';
            if (c.proto === 'MACRO') return 'step ' + (k + 1) + ': \u201c' + c.name + '\u201d is a macro, and a macro cannot hold another macro';
        }
        return '';
    }
    function pause(ms) {                       // ends early when the Shard stops
        return new Promise(function (go) {
            var w = { go: go };
            w.timer = setTimeout(function () { waits.splice(waits.indexOf(w), 1); go(); }, ms);
            waits.push(w);
        });
    }
    function stopSending() {
        life++;
        waits.splice(0).forEach(function (w) { clearTimeout(w.timer); w.go(); });
    }
    function runMacro(m, one) {
        var problem = macroProblem(m), born = life, key = m.id || '';
        if (problem) return Promise.resolve({ ok: false, note: problem });
        if (key && running[key]) return Promise.resolve({ ok: false, busy: true, note: '\u201c' + m.name + '\u201d is running already' });
        if (key) running[key] = 1;
        var job = macros.then(function () {
            var chain = Promise.resolve({ ok: true }), sent = 0;
            m.steps.forEach(function (st, k) {
                chain = chain.then(function (r) {
                    if (!r.ok) return r;
                    if (born !== life) return { ok: false, note: STOPPED };
                    var c = byId(st.id);
                    if (!c || c.proto === 'MACRO') return { ok: false, note: 'step ' + (k + 1) + ': its code was removed or changed while the macro ran' };
                    return one(c).then(function (r2) {
                        if (!r2.ok) return { ok: false, note: r2.note === STOPPED ? STOPPED : 'step ' + (k + 1) + ' (' + c.name + '): ' + (r2.note || 'failed') };
                        sent++;
                        if (!st.wait || k === m.steps.length - 1) return r2;
                        return pause(st.wait).then(function () { return born === life ? r2 : { ok: false, note: STOPPED }; });
                    });
                });
            });
            return chain.then(function (r) { return r.ok ? { ok: true, steps: sent } : { ok: false, note: r.note, steps: sent }; });
        });
        function done() { if (key) delete running[key]; }
        job.then(done, done);
        macros = job.then(function () {}, function () {});
        return job;
    }

    // ---- export and import: every code, macro and remote as one JSON text; codes also as a Flipper .ir file ----
    // The phone addresses (keys) are not exported: an imported remote gets its own.
    function exportData() {
        return { format: 'vetro-ir', version: 1, exported: new Date().toISOString(), codes: cfg.codes, card: cfg.card,
            remotes: cfg.remotes.map(function (r) { return { name: r.name, cols: r.cols, via: r.via, buttons: r.buttons }; }) };
    }
    function exportFlipper() {
        var out = ['Filetype: IR signals file', 'Version: 1'];
        cfg.codes.forEach(function (c) {
            var raw;
            if (c.proto === 'MACRO') return;
            try { raw = rawOf(c); } catch (e) { return; }
            out.push('#', 'name: ' + c.name, 'type: raw', 'frequency: ' + cleanHz(c.hz), 'duty_cycle: 0.330000', 'data: ' + raw.join(' '));
        });
        return out.join('\n') + '\n';
    }
    // { text } (an export of this Shard, or a Flipper .ir file) or { data }: adds what is not here yet.
    function importData(b) {
        var text = typeof b.text === 'string' ? b.text : '', data = b.data && typeof b.data === 'object' ? b.data : null;
        var res = { ok: true, codes: 0, same: 0, remotes: 0, sameRemotes: 0, skipped: [] }, map = Object.create(null), signals = Object.create(null);
        function signal(c) {                    // the first frame a code sends, or null (a macro, or it cannot be rendered)
            if (c.proto === 'MACRO') return null;
            if (c.id && signals[c.id] !== undefined) return signals[c.id];
            var out = null;
            try { out = { raw: firstFrame(rawOf(c)), hz: cleanHz(c.hz) }; } catch (e) { out = null; }
            if (c.id) signals[c.id] = out;
            return out;
        }
        function take(x) {                      // one code into the library: its id there, or null
            var r = checkCode(x);
            if (!r.error && r.code.proto === 'MACRO') r.error = macroProblem(r.code);
            if (r.error || !r.code.name) { res.skipped.push((cleanName(x && x.name) || 'a code') + ': ' + (r.error || 'no name')); return null; }
            for (var i = 0; i < cfg.codes.length; i++) if (sameCode(cfg.codes[i], r.code)) { res.same++; return cfg.codes[i].id; }
            // the same signal saved another way (a protocol code here, raw timings in the file): compare what is sent
            var mine = signal(r.code);
            if (mine) for (var k = 0; k < cfg.codes.length; k++) {
                var theirs = signal(cfg.codes[k]);
                if (theirs && Math.abs(theirs.hz - mine.hz) <= 2500 && sameRaw(theirs.raw, mine.raw)) { res.same++; return cfg.codes[k].id; }
            }
            if (cfg.codes.length >= MAX_CODES) { res.skipped.push(r.code.name + ': the library is full'); return null; }
            var base = r.code.name, n = 2;
            while (find(r.code.name)) r.code.name = base.slice(0, 36) + ' ' + n++;
            r.code.id = newId(); cfg.codes.push(r.code); res.codes++;
            return r.code.id;
        }
        if (!data && /^\s*Filetype:\s*IR /i.test(text)) {
            flipper.parse(text).forEach(function (btn) {
                var r = flipper.toCode(btn);
                if (r.error) { res.skipped.push(cleanName(btn.name) + ': ' + r.error); return; }
                r.code.name = btn.name; r.code.times = 1;
                take(r.code);
            });
            return res;
        }
        if (!data) { try { data = JSON.parse(text); } catch (e) { data = null; } }
        if (!data || data.format !== 'vetro-ir' || !Array.isArray(data.codes)) throw new Error('This is neither an export of this Shard nor a Flipper .ir file');
        data.codes.forEach(function (x) { if (x && String(x.proto).toUpperCase() !== 'MACRO') map[x.id] = take(x); });
        data.codes.forEach(function (x) {
            if (!x || String(x.proto).toUpperCase() !== 'MACRO') return;
            var steps = (Array.isArray(x.steps) ? x.steps : []).map(function (st) { return { id: map[st && st.id] || '', wait: st && st.wait }; });
            if (steps.some(function (st) { return !st.id; })) { res.skipped.push(cleanName(x.name) + ': one of its codes could not be added'); return; }
            map[x.id] = take({ name: x.name, proto: 'MACRO', steps: steps });
        });
        (Array.isArray(data.remotes) ? data.remotes : []).forEach(function (x) {
            if (!x || typeof x !== 'object') return;
            if (cfg.remotes.length >= MAX_REMOTES) { res.skipped.push(text2(x.name) + ': at most ' + MAX_REMOTES + ' remotes'); return; }
            var r = cleanRemote({ name: x.name, cols: x.cols, via: x.via, buttons: (Array.isArray(x.buttons) ? x.buttons : []).map(function (btn) {
                var c = {};
                Object.keys(btn || {}).forEach(function (k) { c[k] = btn[k]; });
                c.code = map[c.code] || '';
                return c;
            }) });
            // the very same remote is here already (a backup put back twice): leave it
            var shape = JSON.stringify([r.cols, r.via, r.buttons]);
            if (cfg.remotes.some(function (o) { return o.name === r.name && JSON.stringify([o.cols, o.via, o.buttons]) === shape; })) { res.sameRemotes++; return; }
            var base = r.name, n = 2;
            while (cfg.remotes.some(function (o) { return o.name === r.name; })) r.name = base.slice(0, 36) + ' ' + n++;
            r.id = newRemoteId(); r.key = newKey(); cfg.remotes.push(r); res.remotes++;
        });
        if (!cfg.appKey && cfg.remotes.length) cfg.appKey = newKey();
        return res;
    }
    function text2(v) { return text(v, 40) || 'a remote'; }

    // ---- the Samsung smart remote as a second IR sender ----
    // Its universal-remote slots hold ZipIR code sets (ir/zipir.js). The TV's own Bluetooth service loads them and
    // tells the remote which code to send: D-Bus org.projectx.bt_product service_request_product, the call behind
    // bluetooth_product_hid_send_mbr_data (0x22 + set) / _send_mbr_cmd (0x20 + key), both request 0x1071.
    var BT = 'gdbus call --system --dest org.projectx.bt_product --object-path /org/projectx/bt_service_product ' +
        '--method org.projectx.bt_product.service_request_product 1 ';
    function ay(a) { return '"@ay [' + (a || []).map(function (v) { return '0x' + (v & 255).toString(16); }).join(', ') + ']"'; }
    function btCall(fn, a1, a2, a3) {
        return exec(BT + fn + ' 0 ' + ay(a1) + ' ' + ay(a2) + ' ' + ay(a3) + ' "@ay []" "@ay []" 2>&1', 8000).then(function (out) {
            var m = /^\((-?\d+),\s*<(.*)>\)\s*$/m.exec(out);
            if (!m) throw new Error('Bluetooth service: ' + (out.trim().slice(0, 120) || 'no answer'));
            return { code: +m[1], value: m[2] };
        });
    }
    var rcSending = Promise.resolve();
    function rcState() {
        return btCall(0x1079).then(function (a) {
            var t = /b'([0-9A-Fa-f:]{17})'/.exec(a.value);
            if (a.code !== 0 || !t) return { address: '', connected: false, note: 'No Samsung smart remote is paired with this TV' };
            return btCall(0x107f).then(function (c) {
                var b = /0x0*([0-9a-f]+)/i.exec(c.value);
                return { address: t[1], bytes: t[1].split(':').map(function (h) { return parseInt(h, 16); }), connected: c.code === 0 && !!b && parseInt(b[1], 16) === 1 };
            });
        });
    }
    function h16(bytes) { var h = 5381; bytes.forEach(function (v) { h = ((h * 33) ^ v) >>> 0; }); return (h ^ (h >>> 16)) & 0xffff; }
    // every saved code -> code sets, one per carrier (and more when a set gets too big for a slot)
    function rcSets() {
        var groups = {}, sets = [];
        cfg.codes.forEach(function (c) {
            var once, repeat = null;
            try {
                if (c.proto === 'IRP') {
                    var r = irp.render(irpEntry(c.irp).irp, c.params);
                    once = r.intro.length ? r.intro : r.repeat;
                    if (r.intro.length && r.repeat.length) repeat = r.repeat;
                } else once = rawOf({ proto: c.proto, raw: c.raw, value: c.value, bits: c.bits, times: 1 });
            } catch (e) { return; }
            var hz = Math.round(cleanHz(c.hz) / 100) * 100;
            (groups[hz] = groups[hz] || []).push({ id: c.id, once: once, repeat: repeat });
        });
        Object.keys(groups).forEach(function (hz) {
            (function pack(list) {
                var r;
                try { r = zipir.encode(list, +hz); } catch (e) {
                    if (list.length > 1 && /slot holds|too many/.test(e.message)) {
                        var half = Math.ceil(list.length / 2);
                        pack(list.slice(0, half)); pack(list.slice(half)); return;
                    }
                    list.forEach(function (x) { x.error = e.message; });
                    return;
                }
                sets.push({ hz: +hz, ids: list.map(function (x) { return x.id; }), bytes: r.bytes });
            })(groups[hz]);
        });
        if (sets.length > zipir.DEVICES.length) sets.length = zipir.DEVICES.length;
        sets.forEach(function (s, k) { s.device = zipir.DEVICES[k]; s.setId = h16(s.bytes); });
        return sets;
    }
    // load the sets into the remote unless it already holds exactly these
    function rcLoad(st, force) {
        var sets = rcSets(), sig = sets.map(function (s) { return s.device + ':' + s.setId + ':' + s.bytes.length; }).join(','),
            c0 = ctx.config.get() || {}, have = c0.remote || {};
        if (!force && have.sig === sig && have.address === st.address) return Promise.resolve({ sets: sets, loaded: false });
        var chain = Promise.resolve();
        sets.forEach(function (s) {
            zipir.uploadPacket(s.bytes, s.device, s.setId).forEach(function (p) {
                chain = chain.then(function () {
                    var d = [0x22].concat(p);
                    return btCall(0x1071, st.bytes, d, [d.length & 255, d.length >> 8]).then(function (r) {
                        if (r.code !== 0) throw new Error('the remote did not take the codes (error ' + r.code + ')');
                    });
                });
            });
        });
        return chain.then(function () {
            var c = ctx.config.get() || {};
            c.remote = { sig: sig, address: st.address, at: Date.now() };
            ctx.config.set(c);
            return { sets: sets, loaded: true };
        });
    }
    function rcSend(what) {
        load();
        var c = what && (what.id || what.name) ? find(what.id || what.name) : null;
        if (!c) return Promise.resolve({ ok: false, note: 'unknown code' });
        return c.proto === 'MACRO' ? runMacro(c, rcSendOne) : rcSendOne(c);
    }
    function rcSendOne(c) {
        var born = life;
        var job = rcSending.then(function () {
            if (born !== life) return { ok: false, note: STOPPED };
            return rcState().then(function (st) {
                if (!st.address) return { ok: false, note: st.note };
                if (!st.connected) return { ok: false, note: 'The remote is asleep: press any key on it, then send again within a few seconds' };
                return rcLoad(st, false).then(function (l) {
                    var set = null, fn = -1;
                    l.sets.forEach(function (s) { var k = s.ids.indexOf(c.id); if (k >= 0) { set = s; fn = k; } });
                    if (!set) return { ok: false, note: 'This code cannot be sent by the remote' };
                    var dur = 0;
                    try { dur = firstFrame(rawOf({ proto: c.proto, raw: c.raw, value: c.value, bits: c.bits, irp: c.irp, params: c.params, times: 1 })).reduce(function (a, b) { return a + b; }, 0) / 1000; } catch (e) { dur = 120; }
                    var key = [0x20, 0x10, set.device, fn];
                    return btCall(0x1071, st.bytes, key.concat(0), [5, 0]).then(function (r) {
                        if (r.code !== 0) return { ok: false, note: 'the remote did not take the key (error ' + r.code + ')' };
                        return new Promise(function (ok) { setTimeout(ok, Math.min(1500, Math.round(dur) + 80)); })
                            .then(function () { return btCall(0x1071, st.bytes, key.concat(0xff), [5, 0]); })
                            .then(function () { add(entryFor('out', Date.now(), firstFrame(rawOf(Object.assign({}, c, { times: 1 }))), c.hz)); return { ok: true, loaded: l.loaded }; });
                    });
                });
            });
        });
        rcSending = job.then(function () {}, function () {});
        return job.then(null, function (e) { return { ok: false, note: e.message }; });
    }

    // ---- a remote as its own page, to add to a phone's home screen ----
    // GET r/<id>: the remote alone, full screen; r/<id>.webmanifest and r/<id>-<size>.png make it an app icon.
    var APP_COLOURS = { '': '#192943', accent: '#123bb5', red: '#a8322b', green: '#2f7d4a', yellow: '#c9a227', purple: '#6b4bb5', gray: '#344360' };
    function remoteById(id) { load(); for (var i = 0; i < cfg.remotes.length; i++) if (cfg.remotes[i].id === id) return cfg.remotes[i]; return null; }
    function appColour(r) {
        for (var i = 0; i < r.buttons.length; i++) if (r.buttons[i].color) return APP_COLOURS[r.buttons[i].color];
        return '#123bb5';
    }
    // a PNG icon: the remote's colour, rounded, with a light remote outline and three keys
    var CRC = [];
    (function () { for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC[n] = c >>> 0; } })();
    function crc32(b) { var c = 0xffffffff; for (var i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
    function chunk(type, data) {
        var out = alloc(12 + data.length), t = buf(type, 'ascii');
        out.writeUInt32BE(data.length, 0); t.copy(out, 4); data.copy(out, 8);
        out.writeUInt32BE(crc32(Buffer.concat([t, data])), 8 + data.length);
        return out;
    }
    function iconPng(size, hex) {
        var bg = [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
        var raw = alloc((size * 4 + 1) * size), s = size / 192;
        function inRound(x, y, x0, y0, x1, y1, r) {
            if (x < x0 || x > x1 || y < y0 || y > y1) return false;
            var cx = x < x0 + r ? x0 + r : x > x1 - r ? x1 - r : x, cy = y < y0 + r ? y0 + r : y > y1 - r ? y1 - r : y;
            return (x - cx) * (x - cx) + (y - cy) * (y - cy) <= r * r;
        }
        for (var y = 0; y < size; y++) {
            raw[y * (size * 4 + 1)] = 0;
            for (var x = 0; x < size; x++) {
                var X = x / s, Y = y / s, px = [bg[0], bg[1], bg[2], 255];
                var body = inRound(X, Y, 62, 30, 130, 162, 18), inner = inRound(X, Y, 68, 36, 124, 156, 12);
                var key = (X - 96) * (X - 96) + (Y - 64) * (Y - 64) <= 13 * 13 ||
                    inRound(X, Y, 80, 94, 112, 106, 6) || inRound(X, Y, 80, 118, 112, 130, 6);
                if (body && !inner) px = [245, 248, 255, 255];
                else if (inner && key) px = [245, 248, 255, 255];
                var o = y * (size * 4 + 1) + 1 + x * 4;
                raw[o] = px[0]; raw[o + 1] = px[1]; raw[o + 2] = px[2]; raw[o + 3] = px[3];
            }
        }
        var ihdr = alloc(13);
        ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
        return Buffer.concat([buf('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', alloc(0))]);
    }
    function htmlEsc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
    // list: the remotes on the page (one, or all with a tab each); id and key: of the page ('all' for all of them)
    function appPage(list, id, key, title) {
        var names = {}, r = { id: id, key: key, name: title };
        cfg.codes.forEach(function (c) { names[c.id] = c.name; });
        var macro = {};
        cfg.codes.forEach(function (c) { if (c.proto === 'MACRO') macro[c.id] = 1; });
        var data = { app: id, key: key, names: names, macro: macro,
            list: list.map(function (x) { return { id: x.id, name: x.name, cols: x.cols, via: x.via, buttons: x.buttons }; }) };
        return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no">' +
            '<meta name="color-scheme" content="dark light"><meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)"><meta name="theme-color" content="#e9ebf0" media="(prefers-color-scheme: light)">' +
            '<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">' +
            '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="apple-mobile-web-app-title" content="' + htmlEsc(r.name) + '">' +
            '<link rel="manifest" href="' + r.id + '.webmanifest?k=' + r.key + '"><link rel="apple-touch-icon" href="' + r.id + '-180.png"><link rel="icon" href="' + r.id + '-192.png">' +
            '<title>' + htmlEsc(r.name) + '</title><style>' + MY_REMOTES_CSS +
            // A remote in the hand: a rounded body, raised keys that sink when pressed, an IR window that blinks.
            // Dark theme is OLED black: the page is #000 and only the body and the keys light pixels.
            ':root{--page:#000;--body1:#141518;--body2:#060607;--rim:rgba(255,255,255,.09);--key1:#2a2c31;--key2:#1b1c20;--keyhi:rgba(255,255,255,.10);' +
            '--keytext:#e9ecf2;--keysh:rgba(0,0,0,.75);--logo:#7c8394;--led:#ff3b30;--msg:#8e95a6;--ok:#61d095;--bad:#ff7a70}' +
            '@media (prefers-color-scheme:light){:root{--page:#e9ebf0;--body1:#f7f8fa;--body2:#d9dce3;--rim:rgba(255,255,255,.9);--key1:#ffffff;--key2:#e6e8ee;' +
            '--keyhi:rgba(255,255,255,1);--keytext:#1d2230;--keysh:rgba(40,48,70,.28);--logo:#8a90a0;--msg:#5d6476;--ok:#1e7a4a;--bad:#b3261e}}' +
            '*{box-sizing:border-box}html,body{margin:0;min-height:100%;background:var(--page);-webkit-tap-highlight-color:transparent;-webkit-touch-callout:none;' +
            '-webkit-user-select:none;user-select:none;touch-action:manipulation;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}' +
            'body{display:flex;justify-content:center;padding:calc(14px + env(safe-area-inset-top)) 14px calc(14px + env(safe-area-inset-bottom))}' +
            '.rc{display:flex;flex-direction:column;width:100%;max-width:420px;min-height:calc(100vh - 28px - env(safe-area-inset-top) - env(safe-area-inset-bottom));padding:22px 20px 26px;border-radius:46px;background:linear-gradient(160deg,var(--body1),var(--body2));' +
            'box-shadow:inset 0 1px 0 var(--rim),inset 0 0 0 1px rgba(127,127,127,.12),0 18px 40px rgba(0,0,0,.45)}' +
            '.top{display:flex;flex-direction:column;align-items:center;gap:10px;margin-bottom:18px}' +
            '.led{width:9px;height:9px;border-radius:50%;background:#3a0f0d;box-shadow:inset 0 1px 1px rgba(0,0,0,.6);transition:background .05s,box-shadow .05s}' +
            '.led.on{background:var(--led);box-shadow:0 0 10px 3px rgba(255,59,48,.65)}' +
            '.logo{font-size:12px;font-weight:700;letter-spacing:.22em;text-transform:uppercase;color:var(--logo)}' +
            '#tabs{display:flex;gap:8px;overflow-x:auto;margin:0 0 16px;padding:2px 0 4px;scrollbar-width:none}#tabs::-webkit-scrollbar{display:none}' +
            '#tabs button{flex:none;padding:8px 14px;border:0;border-radius:999px;background:transparent;color:var(--msg);font:600 13px inherit}' +
            '#tabs button.on{background:linear-gradient(180deg,var(--key1),var(--key2));color:var(--keytext);box-shadow:inset 0 1px 0 var(--keyhi),0 2px 6px var(--keysh)}' +
            '#g{display:grid;gap:12px}' +
            '#g .mrb{border:0;color:var(--keytext);font-weight:600;font-size:14px;background:linear-gradient(180deg,var(--key1),var(--key2));' +
            'box-shadow:inset 0 1px 0 var(--keyhi),0 3px 0 var(--keysh),0 5px 10px var(--keysh);transition:transform .06s,box-shadow .06s;padding:4px 8px}' +
            '#g .mrb.down{transform:translateY(2px);box-shadow:inset 0 1px 0 var(--keyhi),0 1px 0 var(--keysh),0 2px 4px var(--keysh)}' +
            '#g .mrb .mrg{font-size:26px}#g .mri{width:28px;height:28px}#g .mrsm{font-size:13px;line-height:1.25;text-overflow:clip;white-space:normal;-webkit-line-clamp:2;max-width:100%}' +
            '#g .mrc-accent{background:linear-gradient(180deg,#2f63e8,#123bb5);color:#fff}#g .mrc-red{background:linear-gradient(180deg,#e0473d,#a32219);color:#fff}' +
            '#g .mrc-green{background:linear-gradient(180deg,#3fae68,#22713d);color:#fff}#g .mrc-yellow{background:linear-gradient(180deg,#f0cb4a,#c39b17);color:#241a00}' +
            '#g .mrc-purple{background:linear-gradient(180deg,#8a6ae0,#5a3aa8);color:#fff}#g .mrc-gray{background:linear-gradient(180deg,#5b606b,#3c4048);color:#fff}' +
            '#g .mrnone{opacity:.45}' +
            // A key that repeats while held keeps its touch: otherwise a thumb that drifts a few millimetres turns the
            // hold into a scroll gesture, the browser cancels the pointer and the repeat ends.
            '#g .mrh{touch-action:none}' +
            '#back{position:fixed;left:12px;top:12px;padding:8px 14px;border:0;border-radius:999px;background:var(--key1);color:var(--keytext);font:600 13px inherit;box-shadow:0 2px 8px var(--keysh)}' +
            '#m{min-height:1.3em;margin:auto 0 0;padding-top:18px;text-align:center;font-size:12px;color:var(--msg)}#m .ok{color:var(--ok)}#m .err{color:var(--bad)}' +
            '</style></head><body><div class="rc"><div class="top"><div class="led" id="led"></div><div class="logo" id="lg">' + htmlEsc(r.name) + '</div></div><div id="tabs" hidden></div>' +
            '<div id="g"></div><p id="m" aria-live="polite"></p></div><button id="back" type="button" hidden>\u2039 Back to the editor</button><script>' + ICONS_JS + ';' +
            // opened from the Shard's page inside the dashboard: a way back
            'if(window.top!==window.self){var bk=document.getElementById("back");bk.hidden=false;bk.onclick=function(){history.back()}}' +
            // A: everything on the page; R: the remote that shows (with the shared names, macros and key)
            'var A=' + JSON.stringify(data).replace(/</g, '\\u003c') + ',R=null;' +
            'function $(i){return document.getElementById(i)}function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]})}' +
            'function size(){var w=$("g").clientWidth,c=(w-12*(R.cols-1))/R.cols;$("g").style.gridTemplateColumns="repeat("+R.cols+",1fr)";$("g").style.gridAutoRows=Math.round(Math.min(c,88)*0.82)+"px"}' +
            'function blink(){var l=$("led");l.className="led on";setTimeout(function(){l.className="led"},140)}' +
            // A key set to repeat sends again and again while it is held: the first time 450 ms after the touch, then
            // as soon as the TV has answered. Letting go stops it, and the click that ends a press that repeated is
            // not a press of its own (SKIP), however late it comes.
            'var H=null,SKIP=0;' +
            '$("g").onpointerdown=function(e){var t=e.target;while(t&&t!==this&&!t.getAttribute("data-k"))t=t.parentNode;if(t&&t!==this){SKIP=0;t.className+=" down";if(navigator.vibrate)navigator.vibrate(12);' +
            'var k=+t.getAttribute("data-k"),b=R.buttons[k];if(b.hold&&R.names[b.code]&&!R.macro[b.code]){var h=H={k:k,rep:false,n:0};h.timer=setTimeout(function(){if(H===h){h.rep=true;SKIP=1;fire(k,function(){again(h)})}},450)}}};' +
            // at most 60 sends for one hold; the page going to the background or losing focus lets the key go
            'function again(h){if(H===h&&++h.n<60)setTimeout(function(){if(H===h)fire(h.k,function(){again(h)})},60)}' +
            'function letGo(){[].forEach.call(document.querySelectorAll(".down"),function(b){b.className=b.className.replace(" down","")});' +
            'if(H){clearTimeout(H.timer);H=null}}document.onpointerup=document.onpointercancel=letGo;window.onblur=letGo;window.onpagehide=letGo;' +
            'document.onvisibilitychange=function(){if(document.hidden)letGo()};$("g").oncontextmenu=function(e){e.preventDefault()};' +
            'function draw(){var h="";R.buttons.forEach(function(b,k){var n=R.names[b.code]||"",t=b.glyph||b.label||n||"?";' +
            'h+="<button type=button class=\\"mrb mr-"+b.shape+(b.color?" mrc-"+b.color:"")+(n?"":" mrnone")+(b.hold?" mrh":"")+"\\" data-k="+k+" style=\\"grid-column:"+(b.x+1)+" / span "+b.w+";grid-row:"+(b.y+1)+" / span "+b.h+"\\">"+(b.glyph&&irIcon(b.glyph)?irIcon(b.glyph):"<span class=\\"mrl"+(b.glyph?" mrg":"")+(b.w===1&&t.length>4?" mrsm":"")+"\\">"+esc(t)+"</span>")+"</button>"});$("g").innerHTML=h}' +
            'function say(t,c){$("m").innerHTML=c?"<span class="+c+">"+esc(t)+"</span>":esc(t)}' +
            '$("g").onclick=function(e){var t=e.target;while(t&&t!==this&&!t.getAttribute("data-k"))t=t.parentNode;if(!t||t===this)return;if(SKIP){SKIP=0;return}fire(+t.getAttribute("data-k"))};' +
            // one press of key k; then() runs after the TV said it was sent
            'function fire(k,then){var b=R.buttons[k],n=R.names[b.code];' +
            'if(!n){say("No code on this button","err");return}var via=b.via||R.via;blink();' +
            'var call=++N,sc=document.createElement("script");say((via==="remote"?"Sending from the smart remote: ":"Sending: ")+n+"\\u2026");W[call]=n;D[call]=then;' +
            'sc.src=R.id+"/press.js?k="+R.key+"&b="+k+"&n="+call;sc.onerror=function(){delete D[call];say("The TV did not answer","err")};sc.onload=function(){sc.parentNode.removeChild(sc)};document.body.appendChild(sc)}' +
            'var N=0,W={},D={};window.irDone=function(k,r){var d=D[k];delete D[k];if(r.ok)blink();say(r.ok?W[k]:(r.note||"Failed"),r.ok?"ok":"err");if(d&&r.ok)d()};' +
            // a label keeps its words whole and gets smaller letters first; only at the smallest size is a word broken
            'function fit(){[].forEach.call(document.querySelectorAll("#g .mrl"),function(e){e.style.fontSize="";e.style.wordBreak="normal";e.style.overflowWrap="normal";var f=parseFloat(getComputedStyle(e).fontSize);' +
            'while((e.scrollWidth>e.clientWidth+1||e.scrollHeight>e.clientHeight+1)&&f>9){f-=1;e.style.fontSize=f+"px"}' +
            'if(e.scrollWidth>e.clientWidth+1){e.style.wordBreak="";e.style.overflowWrap=""}})}' +
            'function pick(i){R=A.list[i];R.names=A.names;R.macro=A.macro;R.key=A.key;$("lg").textContent=R.name;' +
            '[].forEach.call($("tabs").children,function(b,k){b.className=k===i?"on":""});try{localStorage.setItem("ir-tab-"+A.app,R.id)}catch(e){}size();draw();fit();say("")}' +
            'if(A.list.length>1){$("tabs").hidden=false;$("tabs").innerHTML=A.list.map(function(x,k){return "<button type=button data-t="+k+">"+esc(x.name)+"</button>"}).join("");' +
            '$("tabs").onclick=function(e){var k=e.target.getAttribute("data-t");if(k!==null)pick(+k)}}' +
            'var start=0;try{var was=localStorage.getItem("ir-tab-"+A.app);A.list.forEach(function(x,k){if(x.id===was)start=k})}catch(e){}' +
            'window.onresize=function(){size();fit()};if(A.list.length)pick(start);else say("No remotes yet: make one in the IR remote tab of the Vetro dashboard","err");</script></body></html>';
    }
    // Vetro refuses requests from the sandboxed page (Origin "null") on these addresses, so a key press loads a
    // script instead (no Origin header): GET r/<id>/press.js?k=<key>&b=<button>&n=<call>. The key in the page's
    // address is the remote's secret, so another web page cannot press its buttons.
    function appRoute(req, res, sub) {
        var m = /^r\/([a-z0-9]{1,12})(\.webmanifest|-(180|192|512)\.png|\/press\.js)?$/.exec(sub);
        if (!m) return false;
        // 'all' is the app with every remote; a remote's own page and that app each have their own key
        var all = m[1] === 'all', r = all ? null : remoteById(m[1]), q = query(req), press = m[2] === '/press.js';
        if (all) load();
        if ((!all && !r) || (all && press)) { json(res, { error: 'no such remote' }, 404); return true; }
        if (m[2] && m[2].indexOf('.png') > 0) {
            res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=3600' });
            res.end(iconPng(+m[3], all ? '#123bb5' : appColour(r)));
            return true;
        }
        var key = String(q.k || ''), pageKey = all ? cfg.appKey : r.key;
        // a key press comes from the remote's own page or from the app with all of them
        var okKey = !!key && (press ? key === r.key || key === cfg.appKey : key === pageKey);
        if (!okKey) { json(res, { error: 'This remote\u2019s address is not valid: copy it again from the IR remote page' }, 403); return true; }
        var title = all ? 'Remotes' : r.name, id = all ? 'all' : r.id;
        if (!m[2]) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(appPage(all ? cfg.remotes : [r], id, pageKey, title));
            return true;
        }
        if (m[2] === '.webmanifest') {
            res.writeHead(200, { 'content-type': 'application/manifest+json', 'cache-control': 'no-store' });
            res.end(JSON.stringify({ name: title, short_name: title.slice(0, 12), start_url: id + '?k=' + pageKey, scope: './', display: 'standalone',
                background_color: '#000000', theme_color: '#000000',   // Android paints its system bars with these
                icons: [{ src: id + '-192.png', sizes: '192x192', type: 'image/png' }, { src: id + '-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }] }));
            return true;
        }
        var n = int(q.n, 0, 1e9) || 0, b = r.buttons[int(q.b, 0, MAX_BUTTONS - 1)];
        function answer(o) {
            res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
            res.end('window.irDone(' + n + ',' + JSON.stringify(o).replace(/</g, '\\u003c') + ');');
        }
        if (!b || !b.code) { answer({ ok: false, note: 'No code on this button' }); return true; }
        ((b.via || r.via) === 'remote' ? rcSend({ id: b.code }) : send({ id: b.code })).then(answer, function (e) { answer({ ok: false, note: e.message }); });
        return true;
    }


    // ---- page ----
    var PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<meta name="color-scheme" content="light dark"><title>IR remote</title><style>' +
        ':root{--bg:#080f23;--surface:#101c35;--raised:#192943;--border:#344360;--text:#f5f8ff;--muted:#aab8d1;--accent:#8fbaff;--action:#123bb5;--ok:#7fcba0;--danger:#ef8a80;--sent:#f0c27a;--bus:#c9a7ff}' +
        '@media (prefers-color-scheme:light){:root{--bg:#f5f8ff;--surface:#fff;--raised:#eef2fb;--border:#c9d3e6;--text:#0b1430;--muted:#4a5878;--accent:#123bb5;--ok:#1e7a4a;--danger:#b3261e;--sent:#8a5a00;--bus:#6b3fb5}}' +
        '*{box-sizing:border-box}body{margin:0;padding:16px;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}' +
        '.panel{background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:16px;margin:0 0 16px;max-width:980px}' +
        'h2{margin:0 0 8px;font-size:16px}h3{margin:20px 0 0;font-size:14px}p{margin:0 0 8px}a{color:var(--accent)}.note{color:var(--muted);font-size:12px}' +
        'select{max-width:100%}select,input[type=text],input[type=number],button{height:36px;padding:0 12px;border:1px solid var(--border);border-radius:8px;background:var(--raised);color:inherit;font:inherit}' +
        'textarea{width:100%;min-height:72px;padding:8px 12px;border:1px solid var(--border);border-radius:8px;background:var(--raised);color:inherit;font:12px ui-monospace,Menlo,monospace;resize:vertical}' +
        'button{cursor:pointer}button.primary{background:var(--action);border-color:var(--action);color:#f5f8ff;font-weight:600}button.small{height:30px;padding:0 10px}button:disabled{opacity:.5;cursor:default}' +
        'input[role=switch]{-webkit-appearance:none;appearance:none;width:40px;height:24px;margin:0;border:1px solid var(--border);border-radius:99px;background:var(--raised);position:relative;flex-shrink:0;cursor:pointer;vertical-align:middle}' +
        'input[role=switch]:before{content:"";position:absolute;left:3px;top:3px;width:16px;height:16px;border-radius:50%;background:var(--muted);transition:transform .12s}' +
        'input[role=switch]:checked{background:var(--action);border-color:var(--accent)}input[role=switch]:checked:before{transform:translateX(16px);background:#f5f8ff}' +
        'input:focus-visible,select:focus-visible,button:focus-visible,textarea:focus-visible{outline:2px solid var(--accent);outline-offset:3px}@media (prefers-reduced-motion:reduce){input[role=switch]:before{transition:none}}' +
        '.switch{display:flex;align-items:center;gap:12px;margin:12px 0 0;cursor:pointer;width:max-content;max-width:100%}' +
        '.field{display:flex;flex-direction:column;gap:4px;margin:12px 0 0}.field span{color:var(--muted);font-size:12px}' +
        '.row{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;margin:12px 0 0}.row>input[type=text]{flex:1;min-width:160px}.row .switch{margin:0}.row .field{margin:0}.field input,.field select{width:100%}' +
        '.wide{overflow-x:auto;margin-top:12px}table{border-collapse:collapse;width:100%}td,th{padding:6px;border-top:1px solid var(--border);text-align:left;vertical-align:middle}' +
        'th{color:var(--muted);font-size:12px;font-weight:600;border-top:0}#tb td:last-child{white-space:nowrap}' +
        '.muted{color:var(--muted)}.err{color:var(--danger)}.ok{color:var(--ok)}.msg{min-height:1.5em;margin:12px 0 0;font-size:12px}' +
        '.mono{font-family:ui-monospace,Menlo,monospace;font-size:12px}#log{max-height:520px;overflow:auto;border:1px solid var(--border);border-radius:8px;margin-top:12px}' +
        '#log td,#log th{white-space:nowrap;padding:4px 8px}#lt th{position:sticky;top:0;z-index:1;background:var(--surface)}#lt td.raw{white-space:normal;word-break:break-all}' +
        '.pkb{margin:0 0 12px;padding:12px 14px;border:1px solid var(--accent);border-left:5px solid var(--accent);border-radius:10px;background:var(--raised)}.pkb b{display:block;margin-bottom:4px;font-size:15px}.pkb p{margin:0 0 10px}.pkb progress{width:100%;height:10px}' +
        '.in{color:var(--ok)}.out{color:var(--sent)}.echo{opacity:.55}.ext{color:var(--bus)}.rep{opacity:.6}' + REMOTE_UI_CSS + MY_REMOTES_CSS + '</style></head><body>' +

        '<div id="pkb" class="pkb" hidden></div>' +
        '<div class="panel"><h2>My remotes</h2>' +
        '<p class="note">Your own remotes from the saved codes: every button sits on a grid and sends one code, from the TV or from the Samsung smart remote.</p>' +
        '<div class="row"><label class="field" style="flex:1 1 200px"><span>Remote</span><select id="mrs"></select></label>' +
        '<button id="mrnew" class="small">New</button><button id="mredit" class="small">Edit</button><button id="mrdel" class="small">Delete</button></div>' +
        '<div class="row" id="mrtools" style="display:none"><label class="field" style="flex:1 1 160px"><span>Name</span><input type="text" id="mrname" maxlength="40"></label><label class="field"><span>Columns</span><select id="mrcols"><option>2</option><option>3</option><option>4</option><option>5</option><option>6</option><option>7</option><option>8</option></select></label>' +
        '<label class="field"><span>Buttons send from</span><select id="mrvia"><option value="tv">The TV</option><option value="remote">The smart remote</option></select></label>' +
        '<button id="mrfill" class="small">Add all saved codes</button></div>' +
        '<div class="wide"><div id="mrgrid"></div></div><div id="mrprops"></div><p id="mrmsg" class="msg" aria-live="polite"></p><p id="mrapp" class="note"></p></div>' +

        '<div class="panel"><h2>Codes</h2>' +
        '<p class="note">Send goes out of the TV\'s own IR emitter, so the device has to see the TV. The Control center card "IR remote" shows the codes ticked under Card (up to seven); OK on a row sends that code from the TV, or starts that macro (OK again while it runs does nothing). ' +
        'From another device: <span class="mono">POST send?name=&lt;name&gt;</span> on this Shard\'s address. ' +
        'Remote sends the code from the Samsung smart remote instead (its universal-remote memory, loaded over Bluetooth when the codes change): it reaches devices the TV cannot see. The remote listens only for a few seconds after a key press: press any key on it first. <span class="mono">POST rc/send?name=</span></p>' +
        '<div class="wide"><table id="tb"><tr><td class="muted">Loading&hellip;</td></tr></table></div><p id="tmsg" class="msg" aria-live="polite"></p></div>' +

        '<div class="panel"><h2>Backup and sharing</h2>' +
        '<p class="note">Export puts every saved code, macro and remote into the box as text: copy it, or save it as a file. The phone addresses of the remotes are not part of it. ' +
        'Import adds what is in the box to this TV: an export of this Shard, or a Flipper <span class="mono">.ir</span> file. A code that is here already is not added twice.</p>' +
        '<div class="row"><button id="xexp">Export</button><button id="xflip">Export the codes as Flipper .ir</button><button id="xcopy" class="small">Copy</button><button id="xsave" class="small">Save as a file</button></div>' +
        '<label class="field"><span>Export or import text</span><textarea id="xtext" spellcheck="false" placeholder="Export fills this box. To import: paste the text here, or read a file into it."></textarea></label>' +
        '<div class="row"><label class="field"><span>Read a file into the box</span><input type="file" id="xfile" accept=".json,.ir,.txt,application/json,text/plain"></label><button id="ximp" class="primary">Import</button></div>' +
        '<p id="xmsg" class="msg" aria-live="polite"></p></div>' +

        '<div class="panel"><h2>Remote database</h2>' +
        '<p class="note">About 292,000 devices with named buttons in four databases: the <a href="https://github.com/pickysysadmin/logitech-harmony-ir-archive" target="_blank" rel="noopener">Logitech Harmony IR archive</a>, ' +
        '<a href="https://github.com/Lucaslhm/Flipper-IRDB" target="_blank" rel="noopener">Flipper-IRDB</a>, irdb and the Xiaomi Mi Remote database (<a href="https://github.com/ysard/mi_remote_database" target="_blank" rel="noopener">decrypted by ysard</a>; its code sets have no model names). Search a model in all of them at once, or pick a database, category and brand to list every device; the model filter narrows the list. ' +
        'The TV downloads a Harmony, Flipper or irdb device from GitHub when you open it; the Xiaomi codes and the search indexes come in the data packs, downloaded once. A device opens as a remote: press a key to send it from the TV; List shows every key with Add.</p>' +
        '<p class="note">Contains/accesses irdb by Simon Peter and contributors, used under permission. For licensing details and for information on how to contribute to the database, ' +
        'see <a href="https://github.com/probonopd/irdb" target="_blank" rel="noopener">https://github.com/probonopd/irdb</a></p>' +
        '<div class="row"><input type="text" id="fq" aria-label="Search all databases" autocomplete="off" spellcheck="false" placeholder="Search a model in all databases, e.g. HW-Q990 or Sony KDL-55"><button id="fgo" class="primary">Search</button></div>' +
        '<p id="fst" class="note" style="margin-top:8px"></p><h3 style="margin-top:16px">Or browse</h3>' +
        '<div class="row"><label class="field"><span>Database</span><select id="dsrc"><option value="harmony">Logitech Harmony</option><option value="flipper">Flipper-IRDB</option><option value="irdb">irdb</option><option value="xiaomi">Xiaomi Mi Remote</option></select></label>' +
        '<label class="field" id="dcatf" style="display:none"><span>Category</span><select id="dcat"><option value="">All categories</option></select></label>' +
        '<label class="field" style="flex:1 1 200px"><span>Brand (type to search)</span><input type="text" id="dbrand" list="dbrands" autocomplete="off" spellcheck="false" placeholder="e.g. Samsung"><datalist id="dbrands"></datalist></label>' +
        '<label class="field" style="flex:1 1 160px"><span>Model filter</span><input type="text" id="dq" autocomplete="off" spellcheck="false" placeholder="e.g. HW-Q990"></label></div>' +
        '<p id="dmsg" class="msg muted" aria-live="polite"></p>' +
        '<div class="wide" id="dresw"><table id="dres"></table></div>' +
        '<div id="drem" style="display:none"><h3 id="dtitle"></h3>' +
        '<div class="row"><button id="dvR" class="small">Remote</button><button id="dvL" class="small">List</button><button id="dall">Add all to my codes</button><button id="dback">Back to the results</button></div>' +
        '<p id="dbmsg" class="msg" aria-live="polite"></p><div id="dvr"></div><div class="wide" id="dlist"><table id="dbtn"></table></div></div></div>' +

        '<div class="panel"><h2 id="fh">Send or save a code</h2>' +
        '<p class="note">One of 219 IRP protocols with its parameters (D device, S subdevice, F function&hellip;; empty = the protocol\'s default), ' +
        'a protocol value as IRremoteESP8266 shows it, or raw timings in microseconds (pulse, space, pulse&hellip;; signs and commas are fine) or Pronto hex. ' +
        'Learn takes the next code the TV hears: press it, then the key on the remote, pointed at the TV. A macro sends several saved codes in a row.</p>' +
        '<div class="row"><label class="field"><span>Kind</span><select id="kind"><option value="IRP">IRP protocol (219)</option><option value="proto">IRremoteESP8266 value (10, like the ESP sniffer)</option><option value="RAW">Raw timings or Pronto</option><option value="MACRO">Macro: saved codes in a row</option></select></label>' +
        '<label class="field ip" style="flex:1 1 150px"><span>Find a protocol</span><input type="text" id="ipq" autocomplete="off" spellcheck="false" placeholder="e.g. Sony, RC6, Panasonic"></label>' +
        '<label class="field ip" style="flex:2 1 280px"><span id="iplab">Protocol</span><select id="iproto"></select></label></div>' +
        '<div class="row ip" id="iparams"></div><p class="note ip" id="ipnote" style="margin-top:8px"></p>' +
        '<div class="row">' +
        '<label class="field pp"><span>Protocol</span><select id="proto"></select></label>' +
        '<label class="field pp" style="flex:1 1 180px;max-width:260px"><span>Value (hex)</span><input type="text" id="val" class="mono" placeholder="e.g. 20DF10EF" maxlength="16"></label>' +
        '<label class="field pp"><span>Bits</span><select id="bits"></select></label></div>' +
        '<label class="field rp" style="display:none"><span>Timings</span><textarea id="raw" spellcheck="false" placeholder="9000 -4500 560 -560 560 -1690 &hellip;  or  0000 006D 0022 0002 &hellip;"></textarea></label>' +
        '<div class="mp" style="display:none"><div id="mcsteps"></div><div class="row"><button id="mcadd" class="small">Add a step</button></div>' +
        '<p class="note" style="margin-top:8px">A macro sends saved codes one after another, each followed by its pause (up to 12 steps, 5 seconds each). ' +
        'It is a code like any other: name it, put it on a remote or on the card, send it by name. It stops at the first step that fails.</p></div>' +
        '<div class="row"><label class="field nm"><span>Carrier (kHz)</span><input type="number" id="khz" min="20" max="60" step="0.1" style="width:110px"></label>' +
        '<label class="field nm"><span>Times</span><input type="number" id="times" min="1" max="10" step="1" style="width:80px"></label>' +
        '<label class="field" style="flex:1 1 220px"><span>Name (to save)</span><input type="text" id="name" maxlength="40" placeholder="e.g. Soundbar power"></label></div>' +
        '<div class="row"><button id="learn" class="nm">Learn</button><button id="snd">Send now</button><button id="save" class="primary">Save</button><button id="new" style="display:none">New code</button></div>' +
        '<p id="fmsg" class="msg" aria-live="polite"></p></div>' +

        '<div class="panel"><h2>IR log</h2>' +
        '<p class="note">After Start: everything the TV\'s IR receiver hears (point any remote at the TV), what the TV sends, and what an IR sniffer on the network hears. ' +
        'The receiver is off until you press Start; it stops when you press Pause, or 20 seconds after the page is closed.</p>' +
        '<div class="row"><button id="cap" class="primary">Start</button><button id="clr">Clear view</button>' +
        '<label class="switch"><input type="checkbox" role="switch" id="hr" checked><span>Hide repeats</span></label>' +
        '<label class="switch"><input type="checkbox" role="switch" id="he" checked><span>Hide the TV hearing itself</span></label></div>' +
        '<p id="cst" class="msg muted" aria-live="polite"></p>' +
        '<div class="row"><span class="muted">IR sniffer</span><input type="text" id="tap" class="mono" aria-label="IR sniffer address" placeholder="http://address-of-the-sniffer (empty: none)"><button id="tsave">Save</button></div>' +
        '<p class="note" style="margin-top:8px">A device that serves <span class="mono">GET /api/ir/log</span> (read only), for example the ESP in ' +
        '<a href="https://github.com/sSpeaker/ugreen-switch-cec" target="_blank" rel="noopener">github.com/sSpeaker/ugreen-switch-cec</a>. Handy to check what the TV sends.</p>' +
        '<div id="log"><table class="mono" id="lt"><tr><th>Time</th><th></th><th>Protocol</th><th>Parameters</th><th>IRremoteESP8266</th><th>Name</th><th></th></tr></table></div></div>' +

        '<script>' + REMOTE_UI_JS + ';' + ICONS_JS + ';' + MY_REMOTES_JS + ';' +
        'var C={codes:[],sniffer:""},PR=[],IP=[],REV=0,E={},off=0,cap=false,timer=null,learning=false,cand=null,editing=null;function $(i){return document.getElementById(i)}' +
        'function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]})}' +
        'function j(r){if(!r.ok)return r.json().then(function(d){throw new Error(d.error||d.note||"HTTP "+r.status)},function(){throw new Error("HTTP "+r.status)});return r.json()}' +
        'function sure(el,text){if(el.getAttribute("data-sure")){el.removeAttribute("data-sure");el.textContent=el.getAttribute("data-was");return true}el.setAttribute("data-sure","1");el.setAttribute("data-was",el.textContent);el.textContent=text;setTimeout(function(){if(el.getAttribute("data-sure")){el.removeAttribute("data-sure");el.textContent=el.getAttribute("data-was")}},4000);return false}function post(p,b){return fetch(p,{method:"POST",headers:{"Content-Type":"text/plain"},body:JSON.stringify(b||{})}).then(j).then(function(d){if(d&&d.rev!==undefined&&d.revWas===REV)REV=d.rev;return d})}' +
        'function say(id,t,c){$(id).innerHTML=c?"<span class="+c+">"+esc(t)+"</span>":esc(t)}' +
        'function pinfo(p){for(var i=0;i<PR.length;i++)if(PR[i].proto===p)return PR[i];return null}' +
        'function kHz(hz){return (Math.round(hz/100)/10)+" kHz"}' +
        'function ptext(o){return Object.keys(o||{}).map(function(k){return k+"="+o[k]}).join(" ")}' +
        'function iinfo(n){for(var i=0;i<IP.length;i++)if(IP[i].name===n)return IP[i];return null}' +
        'function cById(i){for(var k=0;k<C.codes.length;k++)if(C.codes[k].id===i)return C.codes[k];return null}' +
        'function codeText(c){if(c.proto==="MACRO")return "macro: "+c.steps.map(function(s,k){var x=cById(s.id);return (x?x.name:"(deleted code)")+(s.wait&&k<c.steps.length-1?" \\u00b7 "+(s.wait/1000)+" s":"")}).join(" \\u2192 ");if(c.proto==="IRP")return c.irp+" "+ptext(c.params);return c.proto==="RAW"?"raw, "+c.raw.length+" values":c.proto+" "+c.value+(pinfo(c.proto)&&pinfo(c.proto).bits.length>1?" ("+c.bits+" bits)":"")}' +
        // library
        'function drawCodes(){var card=C.card||[],h="<tr><th title=\\"On the Control center card (up to 7)\\">Card</th><th>Name</th><th>Code</th><th>Carrier</th><th>Times</th><th></th></tr>";' +
        'C.codes.forEach(function(c,k){var on=card.indexOf(c.id)>=0;h+="<tr><td><input type=checkbox data-cc="+k+(on?" checked":"")+(!on&&card.length>=7?" disabled":"")+" aria-label=\\"On the Control center card\\"></td><td>"+esc(c.name)+"</td><td class=mono>"+esc(codeText(c))+"</td><td>"+(c.proto==="MACRO"?"":kHz(c.hz))+"</td><td>"+(c.proto==="MACRO"?"":c.times)+"</td>"+' +
        '"<td><button class=small data-u="+k+(k?"":" disabled")+" aria-label=Up>\\u2191</button> <button class=small data-d="+k+(k<C.codes.length-1?"":" disabled")+" aria-label=Down>\\u2193</button> "+' +
        '"<button class=\\"small primary\\" data-s="+k+">Send</button> <button class=small data-r="+k+" title=\\"Send from the Samsung smart remote\\">Remote</button> <button class=small data-e="+k+">Edit</button> <button class=small data-x="+k+">Delete</button></td></tr>"});' +
        'if(!C.codes.length)h="<tr><td class=muted>No codes yet. Learn one, take one from the log, or type one below.</td></tr>";$("tb").innerHTML=h;if($("kind").value==="MACRO")drawSteps();if(window.MR)MR.codesChanged()}' +
        'function loadCfg(){return fetch("config").then(j).then(function(c){C=c;PR=c.protocols;IP=c.irp||[];fillProtos();drawCodes();$("tap").value=c.sniffer||"";if(window.MR)MR.load(c.remotes||[],c.appKey||"")})}' +
        'function fillProtos(){if($("proto").options.length)return;$("proto").innerHTML=PR.map(function(p){return "<option>"+p.proto+"</option>"}).join("");protoChanged(true);' +
        'ipFill();iprotoChanged(true)}' +
        // the parameter fields of the chosen IRP protocol; keep: values to put in
        'function iprotoChanged(dflt,keep){var p=iinfo($("iproto").value.trim()),h="";if(!p){$("iparams").innerHTML="";$("ipnote").textContent=$("iproto").value?"No such protocol":"";return}' +
        'p.params.forEach(function(q){var v=keep&&keep[q.name]!=null?keep[q.name]:"";h+="<label class=field style=\\"width:110px\\"><span>"+esc(q.name)+" ("+q.min+"\u2013"+q.max+")</span><input type=text class=mono data-ip=\\""+esc(q.name)+"\\" value=\\""+esc(v)+"\\" placeholder=\\""+(q.auto?"auto":"")+"\\"></label>"});' +
        '$("iparams").innerHTML=h;$("ipnote").textContent=p.send?(p.hz/1000)+" kHz carrier":"The TV cannot send this protocol ("+(p.hz/1000)+" kHz)";if(dflt!==false){$("khz").value=p.hz/1000;$("times").value=1}}' +
                'var COMMON=["NEC1","NECx2","NEC1-f16","Samsung36","Sony12","Sony15","Sony20","RC5","RC5x","RC6","RC6-6-20","RC6-M-32","Panasonic","JVC","Sharp","Denon","Mitsubishi","Pioneer","Aiwa","RCA","NECx1","Kaseikyo","Apple","Roku","XMP"];function ipLabel(p){return p.name+" · "+(p.hz?(Math.round(p.hz/100)/10)+" kHz":"no carrier")+(p.dec?" · decode only":p.send?"":" · the TV cannot send it")}function ipFill(){var q=$("ipq").value.trim().toLowerCase(),cur=$("iproto").value||"NEC1";var m=IP.filter(function(p){return !q||p.name.toLowerCase().indexOf(q)>=0});var com=m.filter(function(p){return COMMON.indexOf(p.name)>=0}).sort(function(a,b){return COMMON.indexOf(a.name)-COMMON.indexOf(b.name)});var all=m.slice().sort(function(a,b){var x=a.name.toLowerCase(),y=b.name.toLowerCase();return x<y?-1:x>y?1:0});function o(p){return "<option value=\\""+esc(p.name)+"\\">"+esc(ipLabel(p))+"</option>"}$("iproto").innerHTML=m.length?(com.length?"<optgroup label=\\"Common\\">"+com.map(o).join("")+"</optgroup>":"")+"<optgroup label=\\"All protocols, A to Z\\">"+all.map(o).join("")+"</optgroup>":"<option value=\\"\\">No protocol matches</option>";$("iplab").textContent="Protocol ("+(q?m.length+" of ":"")+IP.length+")";$("iproto").value=cur;if($("iproto").value!==cur&&m.length){$("iproto").value=(com[0]||all[0]).name;iprotoChanged(true)}}$("ipq").oninput=ipFill;$("iproto").onchange=function(){iprotoChanged(true)};' +
        'function protoChanged(dflt){var p=pinfo($("proto").value);$("bits").innerHTML=p.bits.map(function(b){return "<option>"+b+"</option>"}).join("");' +
        'if(dflt!==false){$("khz").value=p.hz/1000;$("times").value=p.times}}' +
        'function kindChanged(){var k=$("kind").value;function show(sel,on){[].forEach.call(document.querySelectorAll(sel),function(e){e.style.display=on?"":"none"})}' +
        'show(".pp",k==="proto");show(".rp",k==="RAW");show(".ip",k==="IRP");show(".mp",k==="MACRO");show(".nm",k!=="MACRO");if(k==="IRP")iprotoChanged(true,iparams());if(k==="MACRO")drawSteps()}' +
        // a macro's steps: { id of a saved code, wait after it in ms }
        'var MS=[];function simple(){return C.codes.filter(function(c){return c.proto!=="MACRO"})}' +
        'function drawSteps(){var l=simple(),h="";MS.forEach(function(s,k){h+="<div class=row><label class=field style=\\"flex:2 1 200px\\"><span>Step "+(k+1)+"</span><select data-mc="+k+">"+(cById(s.id)?"":"<option value=\\"\\">(deleted code)</option>")+' +
        'l.map(function(c){return "<option value=\\""+esc(c.id)+"\\""+(c.id===s.id?" selected":"")+">"+esc(c.name)+"</option>"}).join("")+"</select></label>"+' +
        '"<label class=field><span>Then wait (s)</span><input type=number data-mw="+k+" min=0 max=5 step=0.1 value="+(s.wait/1000)+" style=\\"width:110px\\"></label>"+' +
        '"<button class=small data-mu="+k+(k?"":" disabled")+" aria-label=Up>\\u2191</button><button class=small data-md="+k+(k<MS.length-1?"":" disabled")+" aria-label=Down>\\u2193</button><button class=small data-mx="+k+">Remove</button></div>"});' +
        '$("mcsteps").innerHTML=h||"<p class=muted>No steps yet: add the first one.</p>";$("mcadd").disabled=MS.length>=12||!l.length}' +
        '$("mcadd").onclick=function(){var l=simple();if(!l.length)return;MS.push({id:l[0].id,wait:300});drawSteps()};' +
        '$("mcsteps").oninput=$("mcsteps").onchange=function(e){var a=e.target.getAttribute.bind(e.target),k;if((k=a("data-mc"))!==null)MS[+k].id=e.target.value;if((k=a("data-mw"))!==null)MS[+k].wait=Math.max(0,Math.min(5000,Math.round(+e.target.value*1000)||0))};' +
        '$("mcsteps").onclick=function(e){var a=e.target.getAttribute.bind(e.target),k,t;if((k=a("data-mx"))!==null){MS.splice(+k,1);drawSteps();return}' +
        'if((k=a("data-mu"))!==null){k=+k;t=MS[k];MS[k]=MS[k-1];MS[k-1]=t;drawSteps();return}if((k=a("data-md"))!==null){k=+k;t=MS[k];MS[k]=MS[k+1];MS[k+1]=t;drawSteps()}};' +
        'function iparams(){var o={};[].forEach.call(document.querySelectorAll("[data-ip]"),function(e){if(e.value.trim()!=="")o[e.getAttribute("data-ip")]=e.value.trim()});return o}' +
        '$("kind").onchange=function(){kindChanged();if($("kind").value==="RAW"&&!$("khz").value)$("khz").value=38};$("proto").onchange=function(){protoChanged(true)};' +
        'function form(){var c={name:$("name").value,hz:Math.round(+$("khz").value*1000),times:+$("times").value};' +
        'if($("kind").value==="MACRO"){c.proto="MACRO";c.steps=MS.filter(function(s){return s.id}).map(function(s){return{id:s.id,wait:s.wait}});return c}' +
        'if($("kind").value==="RAW"){c.proto="RAW";c.text=$("raw").value}else if($("kind").value==="IRP"){c.proto="IRP";c.irp=$("iproto").value.trim();c.params=iparams()}' +
        'else{c.proto=$("proto").value;c.value=$("val").value;c.bits=+$("bits").value}return c}' +
        'function fill(c){$("kind").value=c.proto==="RAW"?"RAW":c.proto==="IRP"?"IRP":c.proto==="MACRO"?"MACRO":"proto";kindChanged();' +
        'if(c.proto==="MACRO"){MS=c.steps.map(function(s){return{id:s.id,wait:s.wait}});drawSteps();if(c.name!=null)$("name").value=c.name;return}if(c.proto==="RAW"){$("raw").value=c.raw.join(" ")}' +
        'else if(c.proto==="IRP"){$("ipq").value="";ipFill();$("iproto").value=c.irp;iprotoChanged(false,c.params)}' +
        'else{$("proto").value=c.proto;protoChanged(false);$("val").value=c.value;$("bits").value=c.bits}' +
        'if(c.hz)$("khz").value=c.hz/1000;else if(c.proto==="IRP")$("khz").value=(iinfo(c.irp)?iinfo(c.irp).hz:38000)/1000;else if(c.proto!=="RAW")$("khz").value=pinfo(c.proto).hz/1000;else $("khz").value=38;' +
        '$("times").value=c.times||(pinfo(c.proto)?pinfo(c.proto).times:1);if(c.name!=null)$("name").value=c.name}' +
        // the best way to keep a heard code: its IRP protocol, else its IRremoteESP8266 value, else the raw timings
        'function fromEntry(e,name){if(e.irp&&!e.irp.repeat&&iinfo(e.irp.name)&&iinfo(e.irp.name).send)return {proto:"IRP",irp:e.irp.name,params:e.irp.params,name:name};' +
        'if(e.proto&&e.value)return {proto:e.proto,value:e.value,bits:e.bits,name:name};return {proto:"RAW",raw:e.raw,hz:e.hz||38000,times:1,name:name}}' +
        'function setEdit(k){editing=k==null?null:C.codes[k].id;$("fh").textContent=editing?"Edit \\u201c"+C.codes[k].name+"\\u201d":"Send or save a code";$("new").style.display=editing?"":"none";$("save").textContent=editing?"Save changes":"Save"}' +
        'function move(k,by){var t=C.codes[k];C.codes[k]=C.codes[k+by];C.codes[k+by]=t;drawCodes();post("codes/order",{ids:C.codes.map(function(c){return c.id})}).then(function(c){C.codes=c.codes;drawCodes()})["catch"](function(x){say("tmsg",x.message,"err")})}' +
        '$("tb").onclick=function(e){var a=e.target.getAttribute.bind(e.target),k;' +
        'if((k=a("data-cc"))!==null){var id=C.codes[+k].id,l=(C.card||[]).filter(function(x){return x!==id});if(e.target.checked)l.push(id);post("codes/card",{ids:l}).then(function(r){C.card=r.card;drawCodes();say("tmsg",r.card.length+" of 7 codes on the Control center card","ok")})["catch"](function(x){say("tmsg",x.message,"err");drawCodes()});return}' +
        '' +
        'if((k=a("data-u"))!==null)return move(+k,-1);if((k=a("data-d"))!==null)return move(+k,1);' +
        'if((k=a("data-r"))!==null){say("tmsg","Sending from the remote\\u2026");post("rc/send",{id:C.codes[+k].id}).then(function(r){say("tmsg",r.ok?"The remote sent \\u201c"+C.codes[+k].name+"\\u201d"+(r.loaded?" (codes loaded into the remote first)":""):(r.note||"Failed"),r.ok?"ok":"err");poll()})["catch"](function(x){say("tmsg",x.message,"err")});return}' +
        'if((k=a("data-s"))!==null){say("tmsg","Sending\\u2026");post("send",{id:C.codes[+k].id}).then(function(r){say("tmsg",r.ok?"Sent \\u201c"+C.codes[+k].name+"\\u201d":(r.note||"Failed"),r.ok?"ok":"err");poll()})["catch"](function(x){say("tmsg",x.message,"err")});return}' +
        'if((k=a("data-e"))!==null){fill(C.codes[+k]);setEdit(+k);$("fh").scrollIntoView({behavior:"smooth"});return}' +
        'if((k=a("data-x"))!==null&&sure(e.target,"Delete? Click again")){post("codes/delete",{id:C.codes[+k].id}).then(function(c){C.codes=c.codes;drawCodes();if(editing===null)return;setEdit(null)})["catch"](function(x){say("tmsg",x.message,"err")})}};' +
        '$("new").onclick=function(){setEdit(null);$("name").value="";say("fmsg","")};' +
        '$("snd").onclick=function(){say("fmsg","Sending\\u2026");post("send",{code:form()}).then(function(r){say("fmsg",r.ok?"Sent":(r.note||"Failed"),r.ok?"ok":"err");poll()})["catch"](function(e){say("fmsg",e.message,"err")})};' +
        '$("save").onclick=function(){var c=form();if(editing)c.id=editing;post("codes/save",c).then(function(r){if(r.error)throw new Error(r.error);C.codes=r.codes;drawCodes();' +
        'say("fmsg",editing?"Saved changes":"Saved \\u201c"+c.name+"\\u201d","ok");setEdit(null);$("name").value=""})["catch"](function(e){say("fmsg",e.message,"err")})};' +
        '$("learn").onclick=function(){cand=null;if(learning){learning=false;$("learn").textContent="Learn";say("fmsg","");return}if(!cap)setCap(true);learning=true;$("learn").textContent="Cancel";' +
        'say("fmsg","Press the key on the remote now, pointed at the TV\\u2026")};' +
        'function learned(e){learning=false;cand=null;$("learn").textContent="Learn";var c=fromEntry(e,e.name||$("name").value);fill(c);' +
        'say("fmsg","Got "+(c.proto==="RAW"?"an unknown code ("+e.raw.length+" values)":codeText(c))+". Send now to try it, name it and Save.","ok")}' +
        // log
        'var ARROW={"in":"\\u2190 heard","echo":"\\u21ba TV itself","out":"\\u2192 sent","ext":"\\u2194 sniffer"};' +
        'function addRows(es){var t=$("lt"),box=$("log"),atEnd=box.scrollTop+box.clientHeight>=box.scrollHeight-8;es.forEach(function(e){E[e.seq]=e;' +
        'if(learning&&(e.dir==="in"||e.dir==="ext")&&!e.repeat){if(e.irp||(e.proto&&e.value))learned(e);else if(e.raw&&!cand){cand=e;setTimeout(function(){if(learning&&cand)learned(cand)},1500)}}' +
        'if($("hr").checked&&e.repeat)return;if($("he").checked&&e.dir==="echo")return;var r=t.insertRow(-1);r.className=e.dir+(e.repeat?" rep":"");' +
        'var pn=e.irp?e.irp.name:(e.proto||(e.raw||e.dir==="ext"?"unknown":""));' +
        'r.innerHTML="<td>"+esc(e.time)+"</td><td>"+ARROW[e.dir]+"</td><td"+(e.alts&&e.alts.length?" title=\\"also fits: "+esc(e.alts.join(", "))+"\\"":"")+">"+esc(pn)+(e.repeat?" (repeat)":"")+(e.alts&&e.alts.length?" <span class=muted>+"+e.alts.length+"</span>":"")+"</td>"+' +
        '"<td>"+esc(e.irp?ptext(e.irp.params):(e.raw&&!e.proto?e.raw.length+" values":""))+"</td>"+' +
        '"<td>"+(e.proto&&e.value?esc(e.proto+" "+e.value):"")+"</td>"+' +
        '"<td>"+esc(e.name)+(e.hz?" <span class=muted>"+kHz(e.hz)+"</span>":"")+"</td>"+' +
        '"<td>"+(e.irp||(e.proto&&e.value)||e.raw?"<button class=small data-ls="+e.seq+">Use</button> ":"")+(e.irp&&!e.irp.repeat&&e.raw?"<button class=small data-lf="+e.seq+">Find</button> ":"")+(e.raw?"<button class=small data-lr="+e.seq+">Raw</button>":"")+"</td>"});' +
        'while(t.rows.length>1501)t.deleteRow(1);var lo=off-4000;if(lo>0)for(var q in E)if(+q<lo)delete E[q];if(atEnd)box.scrollTop=box.scrollHeight}' +
        'function pronto(raw,hz){var r=raw.slice();if(r.length%2)r.push(40000);var u=Math.round(1e6/(hz*0.241246)),per=u*0.241246;function h(v){v=Math.max(1,Math.min(65535,Math.round(v)));return ("000"+v.toString(16).toUpperCase()).slice(-4)}' +
        'return ["0000",h(u),h(r.length/2),"0000"].concat(r.map(function(v){return h(v/per)})).join(" ")}' +
                'function findCode(e){$("drem").style.display="none";$("dresw").style.display="";$("dres").innerHTML="";say("dmsg","Looking for devices that send "+e.irp.name+" "+ptext(e.irp.params)+"…");$("dmsg").scrollIntoView({block:"center"});' +
        'post("db/bycode",{raw:e.raw}).then(function(d){catNote(d.catalog);if(!d.index){say("dmsg","Find needs the data packs: download them under the database search.","err");return}if(!d.code){$("dres").innerHTML="";say("dmsg",d.note||"Not found","err");return}DS=d.results;' +
        'var h="<tr><th>Database</th><th>Brand</th><th>Model</th><th>Category</th><th>Match</th><th></th></tr>";DS.forEach(function(r,k){h+="<tr><td class=muted>"+esc(r.src)+"</td><td>"+esc(r.brand)+"</td><td>"+esc(r.title)+"</td><td class=muted>"+esc(r.cat)+"</td><td>"+(r.exact?"<span class=ok>this code</span>":"<span class=muted>same device, other keys</span>")+"</td><td><button class=small data-do="+k+">Open</button></td></tr>"});' +
        'if(!DS.length)h="<tr><td class=muted>No device in the databases sends this code</td></tr>";$("dres").innerHTML=h;' +
        'say("dmsg",d.code+": "+d.exact.toLocaleString()+" devices send this exact code"+(d.brands.length?" ("+d.brands.map(function(b){return b.brand+" "+b.count.toLocaleString()}).join(", ")+")":"")+(d.total>d.exact?"; "+(d.total-d.exact).toLocaleString()+" more have the same device code with other keys":"")+(d.sources?" \u00b7 "+Object.keys(d.sources).map(function(k){return k+" "+d.sources[k].toLocaleString()}).join(", "):"")+(d.total>DS.length?". Showing "+DS.length:"")+(d.hidden?". "+d.hidden.toLocaleString()+" Harmony devices show up once the data packs are downloaded":""))})["catch"](function(x){say("dmsg",x.message,"err")})}' +
'$("lt").onclick=function(ev){var a=ev.target.getAttribute.bind(ev.target),k,e;' +
        'if((k=a("data-lf")||a("data-ls")||a("data-lr"))!==null&&!E[k]){say("cst","That row is too old: Clear view and catch the code again","err");return}' +
        'if((k=a("data-lf"))!==null){findCode(E[k]);return}' +
        'if((k=a("data-ls"))!==null){e=E[k];fill(fromEntry(e,e.name||""));setEdit(null);' +
        'say("fmsg","Taken from the log. Name it and Save, or Send now.","ok");$("fh").scrollIntoView({behavior:"smooth"});return}' +
        'if((k=a("data-lr"))!==null){e=E[k];var row=ev.target.parentNode.parentNode,nx=row.nextSibling;if(nx&&nx.className==="rawrow"){nx.parentNode.removeChild(nx);return}' +
        'var r=row.parentNode.insertRow(row.rowIndex+1);r.className="rawrow";r.innerHTML="<td colspan=7 class=raw>"+(e.alts&&e.alts.length?"<span class=muted>Also fits: "+esc(e.alts.join(", "))+"</span><br>":"")+esc(e.raw.join(" "))+"<br><span class=muted>Pronto ("+(e.hz?kHz(e.hz):"38 kHz assumed")+"): </span>"+esc(pronto(e.raw,e.hz||38000))+"</td>"}};' +
        'function status(d){var st=[],r=d.receiver;if(!cap){$("cst").innerHTML="IR log paused: press Start to listen"+(r.state==="listening"?" (the TV receiver is stopping)":"");return}st.push(r.state==="listening"?"<span class=ok>TV receiver: listening</span>":r.state==="error"?"<span class=err>TV receiver: "+esc(r.note)+"</span>":"TV receiver: "+r.state+(r.state==="starting"?"\\u2026":""));' +
        'if(C.sniffer)st.push(d.snifferError?"<span class=err>"+esc(d.snifferError)+"</span>":"<span class=ok>sniffer: reading</span>");$("cst").innerHTML=st.join(" \\u00b7 ")}' +
        'function poll(){return fetch("log?from="+off+(cap?"":"&listen=0")).then(j).then(function(d){off=d.next;if(REV&&d.rev!==REV)loadCfg();REV=d.rev;addRows(d.entries);status(d)})["catch"](function(e){$("cst").innerHTML="<span class=err>"+esc(e.message)+"</span>"})}' +
        'function setCap(on){cap=on;$("cap").textContent=on?"Pause":"Start";if(timer){clearInterval(timer);timer=null}if(on){timer=setInterval(poll,700);poll()}else post("log/stop").then(poll)}' +
        '$("cap").onclick=function(){setCap(!cap)};$("clr").onclick=function(){var t=$("lt");while(t.rows.length>1)t.deleteRow(1)};' +
        '$("tsave").onclick=function(){post("config",{sniffer:$("tap").value}).then(function(c){if(c.error)throw new Error(c.error);C.sniffer=c.sniffer;$("cst").innerHTML="<span class=ok>IR sniffer saved</span>"})["catch"](function(e){$("cst").innerHTML="<span class=err>"+esc(e.message)+"</span>"})};' +
        // remote database
        'var DR=null,DS=[];' +
        'var BR=[],DM=[],SRCN={harmony:"Logitech Harmony",flipper:"Flipper-IRDB",irdb:"irdb",xiaomi:"Xiaomi Mi Remote"};function n0(x){return Number(x).toLocaleString()}' +
        'function dbIndex(refresh){say("dmsg","Loading the lists…");return fetch("db/index"+(refresh?"?refresh=1":"")).then(j).then(function(d){if(d.error)throw new Error(d.error);' +
        '[].forEach.call($("dsrc").options,function(o){var n=d.sources&&d.sources[o.value];o.textContent=SRCN[o.value]+(n?" ("+n0(n)+")":"")});dbSource()})["catch"](function(e){say("dmsg",e.message,"err")})}' +
        'function dbSource(){var s=$("dsrc").value;$("dcatf").style.display=s==="irdb"?"none":"";$("dbrand").value="";$("dq").value="";DM=[];DS=[];$("dres").innerHTML="";$("drem").style.display="none";$("dresw").style.display="";' +
        '$("dcat").innerHTML="<option value=\\"\\">All categories</option>";if(s!=="irdb")fetch("db/categories?src="+s).then(j).then(function(d){$("dcat").innerHTML="<option value=\\"\\">All categories</option>"+(d.categories||[]).map(function(c){return "<option value=\\""+esc(c.name)+"\\">"+esc(c.name)+" ("+c.count+")</option>"}).join("")});dbBrands()}' +
        'function dbBrands(){var s=$("dsrc").value;say("dmsg","Loading brands…");fetch("db/brands?src="+s+"&cat="+encodeURIComponent(s!=="irdb"?$("dcat").value:"")).then(j).then(function(d){if(d.error)throw new Error(d.error);BR=d.brands;' +
        '$("dbrands").innerHTML=BR.map(function(b){return "<option value=\\""+esc(b.name)+"\\">"+n0(b.count)+" devices</option>"}).join("");' +
        'say("dmsg",n0(BR.length)+" brands in "+SRCN[s]+". Pick a brand.");if($("dbrand").value)dbModels()})["catch"](function(e){say("dmsg",e.message,"err")})}' +
        'function brandOf(v){v=v.trim().toLowerCase();for(var i=0;i<BR.length;i++)if(BR[i].name.toLowerCase()===v)return BR[i];return null}' +
        'function dbModels(){var b=brandOf($("dbrand").value),s=$("dsrc").value;if(!b)return;$("dbrand").value=b.name;$("drem").style.display="none";$("dresw").style.display="";say("dmsg","Loading "+b.name+"…");' +
        'fetch("db/models?src="+s+"&brand="+encodeURIComponent(b.name)+"&cat="+encodeURIComponent(s!=="irdb"?$("dcat").value:"")).then(j).then(function(d){if(d.error)throw new Error(d.error);DM=d.models;dbFilter()})["catch"](function(e){say("dmsg",e.message,"err")})}' +
        'function dbFilter(){var w=$("dq").value.toLowerCase().split(/\\s+/).filter(Boolean),all=DM.filter(function(m){var t=(m.title+" "+m.cat).toLowerCase();return w.every(function(x){return t.indexOf(x)>=0})});' +
        'DS=all;var fl=$("dsrc").value!=="irdb",h="<tr><th>Model</th>"+(fl?"<th>Category</th>":"")+"<th></th></tr>";' +
        'DS.forEach(function(r,k){h+="<tr><td>"+esc(r.title)+"</td>"+(fl?"<td class=muted>"+esc(r.cat)+"</td>":"")+"<td><button class=small data-do="+k+">Open</button></td></tr>"});' +
        'if(!DS.length)h="<tr><td class=muted>"+(DM.length?"No model matches the filter":"Pick a brand")+"</td></tr>";$("dres").innerHTML=h;' +
        'if(DM.length)say("dmsg",(w.length?n0(all.length)+" of ":"")+n0(DM.length)+" devices of "+DM[0].brand)}' +
        'function catNote(c){if(!c)return;var b=$("pkb"),f=$("fst");b.hidden=c.state==="ready";if(c.state==="ready"){f.textContent="Searches every database: about 292,000 devices.";return}if(c.state==="missing"){b.innerHTML="<b>The data packs are not downloaded</b><p>Searching Harmony models without a brand, the Xiaomi codes and Find on a log row need them: "+c.total+" MB to download once"+(c.disk?", "+c.disk+" MB on the TV":"")+". Until then the database search covers Flipper-IRDB and irdb only.</p><button id=pkgo class=primary>Download "+c.total+" MB</button>";f.innerHTML="Without the data packs this searches Flipper-IRDB and irdb only. <button id=fbuild class=small>Download "+c.total+" MB</button>";$("pkgo").onclick=catBuild;$("fbuild").onclick=catBuild;return}if(c.state==="error"){b.innerHTML="<b>The data packs could not be downloaded</b><p class=err>"+esc(c.note)+"</p><button id=pkgo class=primary>Try again</button>";f.innerHTML="<span class=err>Data packs: "+esc(c.note)+"</span>";$("pkgo").onclick=catBuild;return}var t="Downloading the data packs: "+c.mb+" of "+c.total+" MB"+(c.current?" ("+esc(c.current)+")":"")+"\u2026";b.innerHTML="<b>Downloading the data packs</b><p>"+t+"</p><progress max="+(c.total||1)+" value="+c.mb+"></progress>";f.textContent=t;clearTimeout(CT);CT=setTimeout(catPoll,2000)}' +
        'var CT=0;function catPoll(){fetch("db/catalog").then(j).then(function(c){catNote(c);if(c.state==="ready"&&$("fq").value.trim())findAll()})}' +
        'function catBuild(){post("db/catalog").then(catNote)["catch"](function(x){say("dmsg",x.message,"err")})}' +
        'function findAll(){var q=$("fq").value.trim();if(q.length<2){say("dmsg","Type at least two characters");return}$("drem").style.display="none";$("dresw").style.display="";say("dmsg","Searching…");' +
        'fetch("db/find?q="+encodeURIComponent(q)).then(j).then(function(d){if(d.error)throw new Error(d.error);DS=d.results;catNote(d.catalog);' +
        'var h="<tr><th>Database</th><th>Brand</th><th>Model</th><th>Category</th><th></th></tr>";DS.forEach(function(r,k){h+="<tr><td class=muted>"+esc(r.src)+"</td><td>"+esc(r.brand)+"</td><td>"+esc(r.title)+"</td><td class=muted>"+esc(r.cat)+"</td><td><button class=small data-do="+k+">Open</button></td></tr>"});' +
        'if(!DS.length)h="<tr><td class=muted>Nothing found</td></tr>";$("dres").innerHTML=h;say("dmsg",DS.length+" found"+(DS.length>=450?" (the first 450: add a word to narrow it)":""))})["catch"](function(e){say("dmsg",e.message,"err")})}' +
        '$("fgo").onclick=findAll;$("fq").onkeydown=function(e){if(e.key==="Enter")findAll()};fetch("db/catalog").then(j).then(catNote);' +
        '$("dsrc").onchange=dbSource;$("dcat").onchange=function(){$("dbrand").value="";DM=[];$("dres").innerHTML="";dbBrands()};' +
        '$("dbrand").onchange=dbModels;$("dbrand").oninput=function(){if(brandOf(this.value))dbModels()};$("dbrand").onkeydown=function(e){if(e.key==="Enter")dbModels()};$("dq").oninput=dbFilter;' +
        'function dbCodeText(b){return b.code?codeText(b.code):""}' +
        'var DROW=null;function dbOpen(r,row){DROW=row||null;say("dmsg","Downloading "+r.title+"\u2026");$("dmsg").scrollIntoView({block:"center"});fetch("db/remote?path="+encodeURIComponent(r.path)).then(j).then(function(d){if(d.error)throw new Error(d.error);DR=d;' +
        '$("dresw").style.display="none";$("drem").style.display="";$("dtitle").textContent=d.brand?d.brand+" \u2014 "+d.title:d.title;say("dmsg",d.cat+": "+d.buttons.length+" buttons");say("dbmsg","");' +
        'var h="<tr><th>Button</th><th>Code</th><th>Carrier</th><th></th></tr>";d.buttons.forEach(function(b,k){h+="<tr><td>"+esc(b.name)+"</td><td class=mono title=\\""+esc(b.src||"")+"\\">"+(b.error?"<span class=err>"+esc(b.error)+"</span>":esc(dbCodeText(b)))+"</td>"+' +
        '"<td>"+(b.code?kHz(b.code.hz):"")+"</td><td>"+(b.code?"<button class=\\"small primary\\" data-bs="+k+">Send</button> <button class=small data-ba="+k+">Add</button>":"")+"</td></tr>"});$("dbtn").innerHTML=h;' +
        'var v=window.VR?VR.render(d.buttons):{html:"",mapped:0};$("dvr").innerHTML=v.html;setView(v.mapped>=4?"remote":"list");$("dmsg").scrollIntoView({block:"start"})})["catch"](function(e){say("dmsg",e.message,"err")})}' +
        'function setView(m){$("dvr").style.display=m==="remote"?"":"none";$("dlist").style.display=m==="list"?"":"none";$("dvR").className=m==="remote"?"small primary":"small";$("dvL").className=m==="list"?"small primary":"small"}' +
        '$("dvR").onclick=function(){setView("remote")};$("dvL").onclick=function(){setView("list")};' +
        'function dbSend(k){var b=DR.buttons[+k];say("dbmsg","Sending "+b.name+"\u2026");post("send",{code:dbCode(b)}).then(function(r){say("dbmsg",r.ok?"Sent "+b.name:(r.note||"Failed"),r.ok?"ok":"err");poll()})["catch"](function(x){say("dbmsg",x.message,"err")})}' +
        '$("dvr").onclick=function(e){var t=e.target;while(t&&t!==this&&!(t.getAttribute&&t.getAttribute("data-bs")!==null))t=t.parentNode;if(t&&t!==this)dbSend(t.getAttribute("data-bs"))};' +
        '$("dres").onclick=function(e){var k=e.target.getAttribute("data-do");if(k!==null){var t=e.target;while(t&&t.tagName!=="TR")t=t.parentNode;dbOpen(DS[+k],t)}};$("dback").onclick=function(){$("drem").style.display="none";$("dresw").style.display="";if(DROW&&DROW.isConnected)DROW.scrollIntoView({block:"center"})};' +
        'function dbCode(b){var c=JSON.parse(JSON.stringify(b.code));c.name=(DR.title+" "+b.name).slice(0,40);c.times=1;return c}' +
        '$("dbtn").onclick=function(e){var a=e.target.getAttribute.bind(e.target),k;' +
        'if((k=a("data-bs"))!==null){dbSend(k);return}' +
        'if((k=a("data-ba"))!==null){post("codes/addmany",{codes:[dbCode(DR.buttons[+k])]}).then(function(r){C.codes=r.codes;drawCodes();say("dbmsg",r.added?"Added \u201c"+dbCode(DR.buttons[+k]).name+"\u201d to your codes":(r.skipped[0]||"Not added"),r.added?"ok":"err")})["catch"](function(x){say("dbmsg",x.message,"err")})}};' +
        '$("dall").onclick=function(){var list=DR.buttons.filter(function(b){return b.code}).map(dbCode);if(!list.length)return;' +
        'if(!sure(this,"Add "+list.length+" codes? Click again"))return;post("codes/addmany",{codes:list}).then(function(r){C.codes=r.codes;drawCodes();' +
        'say("dbmsg","Added "+r.added+(r.skipped.length?", skipped "+r.skipped.length+" ("+r.skipped[0]+")":""),r.skipped.length?"err":"ok")})["catch"](function(x){say("dbmsg",x.message,"err")})};' +
        // export and import
        'var XN="ir-remote.json";function xerr(e){say("xmsg",e.message,"err")}' +
        '$("xexp").onclick=function(){fetch("export").then(j).then(function(d){$("xtext").value=JSON.stringify(d);XN="ir-remote.json";say("xmsg",d.codes.length+" codes and "+d.remotes.length+" remotes are in the box","ok")})["catch"](xerr)};' +
        '$("xflip").onclick=function(){fetch("export?as=flipper").then(function(r){if(!r.ok)throw new Error("HTTP "+r.status);return r.text()}).then(function(t){$("xtext").value=t;XN="ir-remote.ir";say("xmsg","The codes are in the box as a Flipper .ir file (macros and remotes are not part of it)","ok")})["catch"](xerr)};' +
        '$("xcopy").onclick=function(){var t=$("xtext"),ok=false;t.focus();t.select();try{ok=document.execCommand("copy")}catch(e){ok=false}say("xmsg",ok?"Copied":"Select the text in the box and copy it",ok?"ok":"err")};' +
        // inside the dashboard the page is sandboxed and may not download: the button is for the page opened on its own
        'if(window.origin==="null")$("xsave").style.display="none";' +
        '$("xsave").onclick=function(){var a=document.createElement("a");a.href=URL.createObjectURL(new Blob([$("xtext").value],{type:"text/plain"}));a.download=XN;document.body.appendChild(a);a.click();a.parentNode.removeChild(a)};' +
        '$("xfile").onchange=function(){var f=this.files[0];if(!f)return;var r=new FileReader();r.onload=function(){$("xtext").value=r.result;say("xmsg",f.name+" is in the box: press Import","ok")};r.onerror=function(){say("xmsg","The file could not be read","err")};r.readAsText(f)};' +
        '$("ximp").onclick=function(){var t=$("xtext").value.trim();if(!t){say("xmsg","Paste an export or a Flipper .ir file into the box first","err");return}say("xmsg","Importing\\u2026");' +
        'post("import",{text:t}).then(function(r){say("xmsg","Added "+r.codes+" codes and "+r.remotes+" remotes"+(r.same||r.sameRemotes?"; here already: "+r.same+" codes, "+r.sameRemotes+" remotes":"")+(r.skipped.length?"; skipped "+r.skipped.length+" ("+r.skipped[0]+")":""),r.skipped.length?"err":"ok");loadCfg()})["catch"](xerr)};' +
        'window.addEventListener("pagehide",function(){if(cap&&navigator.sendBeacon)navigator.sendBeacon("log/stop")});' +
        'if(window.MR)MR.init({esc:esc,say:say,post:post,codes:function(){return C.codes},sent:function(){poll()},appUrl:function(id){var u=location.href.replace(/\\/plugins\\/ir\\/.*$/,"");return u+"/plugins/ir/api/r/"+id}});' +
        'loadCfg().then(function(){kindChanged();setCap(false);dbIndex(false)});' +
        '</script></body></html>';

    function json(res, body, code) {
        res.writeHead(code || 200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
    }
    function readJson(req, max) {
        return new Promise(function (resolve, reject) {
            var s = '';
            req.setEncoding('utf8');
            req.on('data', function (d) { s += d; if (s.length > (max || BODY_MAX)) { reject(new Error('Body too large')); if (req.destroy) req.destroy(); } });
            req.on('end', function () {
                var v;
                try { v = s ? JSON.parse(s) : {}; } catch (e) { return reject(new Error('Invalid JSON')); }
                resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});      // null, a list or a number: nothing asked
            });
            req.on('error', reject);
        });
    }
    function query(req) {
        var q = {}, s = String(req.url || ''), i = s.indexOf('?');
        if (i >= 0) s.slice(i + 1).split('&').forEach(function (p) {
            var k = p.split('=');
            try { q[decodeURIComponent(k[0])] = decodeURIComponent((k[1] || '').replace(/\+/g, ' ')); } catch (e) { /* skip */ }
        });
        return q;
    }
    // Page form -> stored code: raw text (timings or Pronto) becomes raw; a Pronto carrier wins over the field.
    function fromForm(b) {
        var x = {};
        Object.keys(b || {}).forEach(function (k) { x[k] = b[k]; });
        if (String(x.proto || '').toUpperCase() === 'RAW' && x.text != null) {
            var p = ir.parseRaw(x.text);
            if (!p) return { error: 'type timings in microseconds or Pronto hex (0000 ...)' };
            x.raw = p.raw;
            if (p.hz) x.hz = p.hz;
        }
        return checkCode(x);
    }
    function publicCfg() { return { codes: cfg.codes, sniffer: cfg.sniffer, remotes: cfg.remotes, card: cfg.card, appKey: cfg.appKey, protocols: ir.info(), irp: irpInfo() }; }
    // An answer carries rev: the page that made the change keeps what it shows, any other page reloads.
    function handle(req, res, fn, max) {
        var was = rev;
        readJson(req, max).then(fn).then(function (r) {
            if (r && typeof r === 'object' && r.rev === undefined) { r.rev = rev; r.revWas = was; }
            json(res, r);
        }, function (e) {
            loaded = null;          // whatever the handler had changed before it gave up is read again from the config
            json(res, { ok: false, error: e.message, note: e.message }, 400);
        });
    }

    // The card's rows: a macro that is running says so, one that failed says why (in the card's note).
    var cardFailed = Object.create(null);
    function cardRows(on) {
        var note = '';
        var rows = on.map(function (c) {
            var bad = cardFailed[c.id];
            if (bad && !note) note = c.name + ': ' + bad;
            return { id: c.id, label: c.name, value: running[c.id] ? 'Running\u2026' : bad ? 'Failed' : c.proto === 'MACRO' ? 'Run' : 'Send' };
        });
        var out = { title: 'IR remote', rows: rows };
        if (note) out.note = note;
        return out;
    }

    load();

    return {
        start: function () { load(); stopListening(); try { unpack(); } catch (e) { /* reported when the page starts the receiver */ } },
        // stop: the receiver, a running download, and every send or macro that is queued or waiting between steps
        stop: function () { stopListening(); stopSending(); if (packReq) { packReq.abort(); packReq = null; } },
        status: function () { load(); return { codes: cfg.codes.length, receiver: receiverState().state }; },
        card: function () {
            load();
            var on = cardCodes();
            if (!on.length) return { title: 'IR remote', rows: [{ id: 'none', label: 'No codes on this card', value: '' }], note: 'Tick Card next to up to seven codes in the IR remote tab of the Vetro dashboard' };
            return cardRows(on);
        },
        cardSelect: function (rowId) {
            load();
            // only a code the user put on the card
            if (cfg.card.indexOf(String(rowId)) < 0) return Promise.resolve({ ok: true });
            var c = find(rowId);
            if (c && c.proto === 'MACRO') {
                // A macro can take a minute and the card has 10 seconds: it is started and runs on its own. OK on its
                // row while it runs is ignored. How it ended shows on the row until the next press.
                if (!running[c.id]) {
                    delete cardFailed[c.id];
                    runMacro(c, sendOne).then(function (r) { if (!r.ok && !r.busy && r.note !== STOPPED) cardFailed[c.id] = r.note || 'failed'; }, function (e) { cardFailed[c.id] = String(e && e.message || e); });
                }
                var now = cardRows(cardCodes());
                return Promise.resolve({ ok: true, note: now.note, rows: now.rows });
            }
            delete cardFailed[String(rowId)];
            return send({ id: rowId });
        },
        // GET ui | GET config | POST config {sniffer} | GET log?from=N[&listen=0] | POST log/stop
        // POST codes/save {id?, name, proto, value, bits | text/raw, hz, times} | POST codes/delete {id} | POST codes/order {ids}
        // POST send {id} | {name} | {code} ; POST send?name=.. (for other devices)
        route: function (req, res, sub) {
            var get = req.method === 'GET', post = req.method === 'POST';
            if (get && sub.indexOf('r/') === 0) return appRoute(req, res, sub);
            if (sub === 'ui' && get) {
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
                res.end(PAGE); return true;
            }
            if (sub === 'config' && get) { load(); json(res, publicCfg()); return true; }
            if (sub === 'config' && post) {
                handle(req, res, function (b) {
                    load();
                    if (b.sniffer != null) {
                        var s = snifferAddress(b.sniffer);
                        if (s === null) throw new Error('the IR sniffer must be http:// on the home network (private IPv4 or .local)');
                        cfg.sniffer = s; ext.lastT = -1; ext.offset = null; ext.error = null;
                    }
                    save();
                    return publicCfg();
                });
                return true;
            }
            if (sub === 'log' && get) {
                var q = query(req), from = +q.from || 0;
                load();
                // Paused (listen=0): the receiver and the sniffer stay off; only the TV's own sends show.
                var listen = q.listen !== '0';
                if (listen) keepListening();
                readRx();
                if (listen) fetchExt();                   // in the background: what it reads shows on the next poll
                if (from > seq) from = 0;
                json(res, { next: seq, rev: rev, entries: log.filter(function (e) { return e.seq > from; }), receiver: receiverState(),
                    snifferError: cfg.sniffer ? ext.error : null });
                return true;
            }
            if (sub === 'log/stop' && post) { stopListening(); json(res, { ok: true }); return true; }
            if (sub === 'codes/save' && post) {
                handle(req, res, function (b) {
                    load();
                    var r = fromForm(b);
                    if (r.error) throw new Error(r.error);
                    var c = r.code, old = b.id ? find(b.id) : null;
                    if (b.id && !old) throw new Error('that code is gone');
                    if (!c.name) throw new Error('give it a name');
                    if (c.proto === 'MACRO') {
                        var problem = macroProblem(c), user = null;
                        if (problem) throw new Error(problem);
                        if (old) cfg.codes.forEach(function (m) { if (m.proto === 'MACRO' && m !== old && m.steps.some(function (st) { return st.id === old.id; })) user = m; });
                        if (user) throw new Error('this code is a step of the macro \u201c' + user.name + '\u201d, so it cannot become a macro itself');
                    }
                    var clash = find(c.name);
                    if (clash && clash !== old) throw new Error('"' + c.name + '" is taken');
                    if (old) { c.id = old.id; cfg.codes[cfg.codes.indexOf(old)] = c; }
                    else {
                        if (cfg.codes.length >= MAX_CODES) throw new Error('the library is full (' + MAX_CODES + ')');
                        c.id = newId(); cfg.codes.push(c);
                    }
                    save();
                    return { ok: true, id: c.id, codes: cfg.codes };
                });
                return true;
            }
            if (sub === 'codes/addmany' && post) {
                handle(req, res, function (b) {
                    load();
                    var added = 0, skipped = [];
                    (b.codes && b.codes.length ? b.codes : []).forEach(function (x) {
                        var r = checkCode(x);
                        if (!r.error && r.code.proto === 'MACRO') r.error = macroProblem(r.code);
                        if (r.error || !r.code.name) { skipped.push((x && x.name) + ': ' + (r.error || 'no name')); return; }
                        if (cfg.codes.some(function (c) { return sameCode(c, r.code); })) { skipped.push(r.code.name + ': already in your codes'); return; }
                        if (cfg.codes.length >= MAX_CODES) { skipped.push(r.code.name + ': the library is full'); return; }
                        var base = r.code.name, n = 2;
                        while (find(r.code.name)) r.code.name = (base.slice(0, 36) + ' ' + n++);
                        r.code.id = newId(); cfg.codes.push(r.code); added++;
                    });
                    save();
                    return { ok: true, added: added, skipped: skipped, codes: cfg.codes };
                }, BODY_BIG);                 // a whole device with long raw codes (an air conditioner)
                return true;
            }
            if (sub === 'db/index' && get) {
                var refresh = query(req).refresh === '1';
                if (refresh) { hmBrands = null; try { fs.unlinkSync(DATA + '/hm-brands.json'); } catch (e) { /* none */ } }
                loadIndex(refresh).then(function (ix) {
                    return hmLoadBrands().then(function () { return ix; }, function () { return ix; });
                }).then(function (ix) { json(res, dbSummary(ix)); }, function (e) { json(res, { error: e.message }); });
                return true;
            }
            if (sub === 'db/find' && get) {
                findAll(query(req).q).then(function (r) { json(res, r); }, function (e) { json(res, { error: e.message }); });
                return true;
            }
            if (sub === 'db/bycode' && post) {
                handle(req, res, function (b) {
                    var raw = Array.isArray(b.raw) ? b.raw.map(Number).filter(function (x) { return x > 0 && x < 1e6; }).slice(0, 2000) : [];
                    if (raw.length < 3) throw new Error('no code');
                    return findByCode(raw);
                });
                return true;
            }
            if (sub === 'db/catalog' && get) { json(res, catState()); return true; }
            if (sub === 'db/catalog' && post) { catBuild(); json(res, catState()); return true; }
            if (sub === 'db/brands' && get) {
                var bq = query(req);
                dbBrands(bq.src || 'harmony', bq.cat || '').then(function (r) { json(res, { brands: r }); }, function (e) { json(res, { error: e.message }); });
                return true;
            }
            if (sub === 'db/models' && get) {
                var mq = query(req);
                dbModels(mq.src || 'harmony', mq.brand || '', mq.cat || '').then(function (r) { json(res, { models: r }); }, function (e) { json(res, { error: e.message }); });
                return true;
            }
            if (sub === 'db/categories' && get) {
                dbCategories(query(req).src || 'flipper').then(function (r) { json(res, { categories: r }); }, function (e) { json(res, { error: e.message }); });
                return true;
            }
            if (sub === 'db/search' && get) {
                var dq = query(req);
                loadIndex(false).then(function (ix) {
                    var flat = dq.cat === 'Harmony' ? [] : dbSearch(ix, dq.q, dq.cat);
                    if (dq.cat && dq.cat !== 'Harmony') return flat;
                    if (!String(dq.q || '').trim()) return flat;
                    return hmSearch(dq.q).then(function (hm) { return hm.concat(flat).slice(0, 200); }, function () { return flat; });
                }).then(function (r) { json(res, { results: r }); }, function (e) { json(res, { error: e.message }); });
                return true;
            }
            if (sub === 'db/remote' && get) {
                var rp = String(query(req).path || '');
                var opened = rp.indexOf('harmony-id:') === 0 ? hmPathOfId(rp).then(hmRemote) : rp.indexOf('harmony:') === 0 ? hmRemote(rp) : rp.indexOf('xiaomi:') === 0 ? xiRemote(rp) : dbRemote(rp);
                opened.then(function (d) { json(res, d); }, function (e) { json(res, { error: e.message }); });
                return true;
            }
            if (sub === 'codes/delete' && post) {
                handle(req, res, function (b) {
                    load();
                    cfg.codes = cfg.codes.filter(function (c) { return c.id !== String(b.id || ''); });
                    save();
                    return { ok: true, codes: cfg.codes };
                });
                return true;
            }
            if (sub === 'remotes/save' && post) {
                handle(req, res, function (b) {
                    load();
                    var r = cleanRemote(b.remote);
                    if (!r) throw new Error('no remote');
                    var at = -1;
                    cfg.remotes.forEach(function (x, k) { if (r.id && x.id === r.id) at = k; });
                    if (at < 0) {
                        if (cfg.remotes.length >= MAX_REMOTES) throw new Error('at most ' + MAX_REMOTES + ' remotes');
                        r.id = newRemoteId(); cfg.remotes.push(r);
                    } else { r.key = cfg.remotes[at].key; cfg.remotes[at] = r; }
                    if (!r.key) r.key = newKey();
                    if (!cfg.appKey) cfg.appKey = newKey();
                    save();
                    return { ok: true, id: r.id, key: r.key, appKey: cfg.appKey };
                });
                return true;
            }
            // a new address for a remote's phone page (or for the app with all of them): the old one stops working
            if (sub === 'remotes/newkey' && post) {
                handle(req, res, function (b) {
                    load();
                    var id = String(b.id || ''), key = newKey();
                    if (id === 'all') cfg.appKey = key;
                    else {
                        var hit = null;
                        cfg.remotes.forEach(function (x) { if (x.id === id) hit = x; });
                        if (!hit) throw new Error('no such remote');
                        hit.key = key;
                    }
                    save();
                    return { ok: true, id: id, key: key };
                });
                return true;
            }
            if (sub === 'export' && get) {
                load();
                if (query(req).as === 'flipper') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(exportFlipper()); }
                else json(res, exportData());
                return true;
            }
            if (sub === 'import' && post) {
                handle(req, res, function (b) { load(); var r = importData(b); save(); return r; }, BODY_BIG);
                return true;
            }
            if (sub === 'remotes/delete' && post) {
                handle(req, res, function (b) {
                    load();
                    cfg.remotes = cfg.remotes.filter(function (x) { return x.id !== String(b.id || ''); });
                    save();
                    return { ok: true };
                });
                return true;
            }
            if (sub === 'codes/card' && post) {
                handle(req, res, function (b) { load(); cfg.card = cleanCard(b.ids); save(); return { ok: true, card: cfg.card }; });
                return true;
            }
            if (sub === 'codes/order' && post) {
                handle(req, res, function (b) {
                    load();
                    var ids = (b.ids && b.ids.length ? b.ids : []).map(String), list = [];
                    ids.forEach(function (id) { var c = find(id); if (c && list.indexOf(c) < 0) list.push(c); });
                    cfg.codes.forEach(function (c) { if (list.indexOf(c) < 0) list.push(c); });
                    cfg.codes = list; save();
                    return { ok: true, codes: cfg.codes };
                });
                return true;
            }
            if (sub === 'rc/state' && get) { rcState().then(function (r) { delete r.bytes; json(res, r); }, function (e) { json(res, { error: e.message }); }); return true; }
            if (sub === 'rc/send' && post) {
                var qr = query(req);
                handle(req, res, function (b) { return rcSend({ id: b.id || qr.id, name: b.name || qr.name }); });
                return true;
            }
            if (sub === 'send' && post) {
                var qs = query(req);
                handle(req, res, function (b) {
                    if (b.code) { var r = fromForm(b.code); if (r.error) return { ok: false, note: r.error }; return send({ code: r.code }); }
                    return send({ id: b.id || qs.id, name: b.name || qs.name });
                });
                return true;
            }
            return false;
        }
    };
};
