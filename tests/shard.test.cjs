// node tests/shard.test.cjs [--net] - runs the Shard (ir/index.js) with a stand-in for Vetro and calls its routes.
// Plain ES5: run it with every Node version Vetro runs on (4.4.7, 12.4.0, 20). --net also downloads from GitHub
// (database lists, one device of each database, the data packs).
'use strict';
var fs = require('fs'), path = require('path'), os = require('os'), stream = require('stream');
var NET = process.argv.indexOf('--net') >= 0;
var SRC = path.join(__dirname, '..', 'ir');
var root = path.join(os.tmpdir(), 'ir-shard-test-' + process.pid), dir = path.join(root, 'ir');
function rmrf(d) {
    if (!fs.existsSync(d)) return;
    fs.readdirSync(d).forEach(function (n) { var p = path.join(d, n); if (fs.statSync(p).isDirectory()) rmrf(p); else fs.unlinkSync(p); });
    fs.rmdirSync(d);
}
fs.mkdirSync(root); fs.mkdirSync(dir);
fs.readdirSync(SRC).forEach(function (n) { fs.writeFileSync(path.join(dir, n), fs.readFileSync(path.join(SRC, n))); });
function b64(s) { return (Buffer.from && Buffer.from !== Uint8Array.from ? Buffer.from(s, 'base64') : new Buffer(s, 'base64')).toString('utf8'); }

var config = {}, executed = [], failSend = false;
var ctx = {
    id: 'ir', dir: dir,
    config: { get: function () { return JSON.parse(JSON.stringify(config)); }, set: function (c) { config = JSON.parse(JSON.stringify(c)); } },
    execute: function (cmd) {
        var m = /^echo (\S+) \| base64 -d \| sh$/.exec(cmd), inner = m ? b64(m[1]) : cmd;
        executed.push(inner);
        var out = '';
        if (/irtool\.dll send /.test(inner)) out = failSend ? 'cannot open /dev/lirc0' : 'sent ' + (inner.split(' ').pop().split(',').length);
        else if (/systemd-run/.test(inner)) out = 'Running as unit: vetro-ir-monitor.service';
        else if (/service_request_product 1 4217 /.test(inner)) out = "(0, <b'AA:BB:CC:DD:EE:FF'>)";
        else if (/service_request_product 1 4223 /.test(inner)) out = '(0, <byte 0x01>)';
        else if (/service_request_product 1 4209 /.test(inner)) out = '(0, <@ay []>)';
        return Promise.resolve({ stdout: out });
    }
};
var shard = require(path.join(dir, 'index.js'))(ctx);

function call(method, url, body) {
    return new Promise(function (resolve, reject) {
        var req = new stream.PassThrough();
        req.method = method; req.url = '/plugins/ir/api/' + url; req.headers = {};
        var res = { code: 0, headers: {}, writeHead: function (c, h) { this.code = c; this.headers = h || {}; },
            end: function (b) {
                var text = Buffer.isBuffer(b) ? b : String(b == null ? '' : b), json = null;
                if (!Buffer.isBuffer(b)) { try { json = JSON.parse(text); } catch (e) { json = null; } }
                resolve({ code: this.code, headers: this.headers, body: text, json: json });
            } };
        var sub = url.split('?')[0];
        var took;
        try { took = shard.route(req, res, sub); } catch (e) { return reject(e); }
        if (!took) return resolve({ code: 404, headers: {}, body: '', json: null });
        req.end(body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body)));
    });
}
var passed = 0, failed = 0;
function ok(cond, what) { if (cond) passed++; else { failed++; console.log('  FAIL: ' + what); } }
function step(name, fn) { return function () { return Promise.resolve().then(fn).then(null, function (e) { failed++; console.log('  FAIL: ' + name + ' threw ' + (e && e.stack || e)); }); }; }
function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// NEC1 frames as the Shard itself renders them: D=4 F=8 (saved as a protocol code) and D=7 F=9 (saved as raw timings)
function nec(d, f) {
    var irp = require(path.join(SRC, 'irp.js')), list = require(path.join(SRC, 'irp-protocols.js')), e = null;
    list.forEach(function (x) { if (x.name === 'NEC1') e = x; });
    return irp.transmission(irp.render(e.irp, { D: d, F: f }), 1).join(',');
}
var NEC = nec(4, 8), NEC_RAW = nec(7, 9);
var ids = {};
var steps = [
    step('lifecycle', function () {
        shard.start();
        ok(fs.existsSync(dir + '/bin/irtool.dll'), 'start unpacks the helper');
        var st = shard.status();
        ok(st.codes === 0 && st.receiver === 'stopped', 'status of an empty Shard');
        ok(shard.card().rows[0].id === 'none', 'the card is empty at first');
    }),
    step('page', function () {
        return call('GET', 'ui').then(function (r) {
            ok(r.code === 200 && /<title>IR remote<\/title>/.test(r.body), 'ui is served');
            ok(r.body.indexOf('split(/\\s+/)') > 0 && r.body.indexOf('split(/s+/)') < 0, 'the model filter splits on white space');
            var m = /<script>([\s\S]*)<\/script>/.exec(r.body);
            var good = true;
            try { new Function(m[1]); } catch (e) { good = false; console.log('  ' + e.message); }
            ok(good, 'the page script parses');
        });
    }),
    step('codes', function () {
        return call('POST', 'codes/save', { name: 'Nec one', proto: 'IRP', irp: 'NEC1', params: { D: 4, F: 8 }, hz: 38400, times: 1 }).then(function (r) {
            ok(r.json && r.json.ok && r.json.codes.length === 1, 'an IRP code is saved'); ids.nec = r.json.id;
            return call('POST', 'codes/save', { name: 'Sam', proto: 'SAMSUNG', value: 'E0E040BF', bits: 32 });
        }).then(function (r) {
            ok(r.json && r.json.ok, 'a value code is saved'); ids.sam = r.json.id;
            return call('POST', 'codes/save', { name: 'Raw one', proto: 'RAW', text: NEC_RAW.replace(/,/g, ' '), hz: 38000 });
        }).then(function (r) {
            ok(r.json && r.json.ok && r.json.codes[2].raw.length === 67, 'raw timings are saved'); ids.raw = r.json.id;
            return call('POST', 'codes/save', { name: 'Pronto', proto: 'RAW', text: '0000 006D 0002 0000 0156 00AB 0015 0699' });
        }).then(function (r) {
            ok(r.json && r.json.ok && r.json.codes[3].raw.length === 3, 'Pronto hex is saved'); ids.pronto = r.json.id;
            return call('POST', 'codes/save', { name: 'Sam', proto: 'SAMSUNG', value: 'E0E0E01F', bits: 32 });
        }).then(function (r) {
            ok(r.code === 400 && /taken/.test(r.json.error), 'a second code with the same name is refused');
            return call('POST', 'codes/save', { name: 'Bad', proto: 'IRP', irp: 'NEC1', params: { D: 999, F: 1 } });
        }).then(function (r) {
            ok(r.code === 400, 'an out-of-range parameter is refused');
            return call('POST', 'codes/save', { name: 'Bad', proto: 'RAW', text: 'hello' });
        }).then(function (r) {
            ok(r.code === 400, 'text that is no timing list is refused');
            return call('POST', 'codes/save', { id: ids.sam, name: 'Sam power', proto: 'SAMSUNG', value: 'E0E040BF', bits: 32 });
        }).then(function (r) {
            ok(r.json.ok && r.json.id === ids.sam && r.json.codes[1].name === 'Sam power', 'a code is renamed in place');
            return call('POST', 'codes/order', { ids: [ids.raw, ids.nec] });
        }).then(function (r) {
            ok(r.json.codes[0].id === ids.raw && r.json.codes[1].id === ids.nec && r.json.codes.length === 4, 'codes are reordered and none is lost');
            return call('POST', 'codes/addmany', { codes: [{ name: 'Nec one', proto: 'IRP', irp: 'NEC1', params: { D: 4, F: 8 } }, { name: 'Nec one', proto: 'IRP', irp: 'NEC1', params: { D: 4, F: 9 } }] });
        }).then(function (r) {
            ok(r.json.added === 1 && r.json.skipped.length === 1 && r.json.codes[4].name === 'Nec one 2', 'addmany skips a code that is there and renames a name that is taken');
            ids.nec2 = r.json.codes[4].id;
            return call('GET', 'config');
        }).then(function (r) {
            ok(r.json.codes.length === 5 && r.json.irp.length > 200 && r.json.protocols.length === 10, 'config lists codes and protocols');
            ok(config.codes.length === 5, 'the codes are in the Shard config');
        });
    }),
    step('a whole raw remote', function () {
        var list = [];
        // an air conditioner: every key is one long raw frame, different in a few bits
        for (var i = 0; i < 60; i++) {
            var raw = [3400, 1700];
            for (var k = 0; k < 152; k++) { raw.push(430); raw.push(((i * 2654435761 >>> 0) >>> (k % 31)) & 1 || (k % 60) === i ? 1280 : 430); }
            raw.push(430);
            list.push({ name: 'AC ' + i, proto: 'RAW', hz: 38000, raw: raw });
        }
        var size = JSON.stringify({ codes: list }).length;
        return call('POST', 'codes/addmany', { codes: list }).then(function (r) {
            ok(r.code === 200 && r.json && r.json.added === 60, 'Add all takes a device with 60 raw codes (' + Math.round(size / 1024) + ' KB): ' + (r.json ? JSON.stringify(r.json).slice(0, 80) : r.code));
            var keep = [ids.raw, ids.nec, ids.sam, ids.pronto, ids.nec2], chain = Promise.resolve();
            (config.codes || []).forEach(function (c) { if (keep.indexOf(c.id) < 0) chain = chain.then(function () { return call('POST', 'codes/delete', { id: c.id }); }); });
            return chain;
        }).then(function () { ok(config.codes.length === 5, 'codes are deleted'); });
    }),
    step('send', function () {
        executed = [];
        return call('POST', 'send', { id: ids.nec }).then(function (r) {
            ok(r.json && r.json.ok, 'send by id');
            var cmd = executed[executed.length - 1];
            ok(/irtool\.dll send 38400 33 [\d,]+$/.test(cmd), 'the helper gets carrier, duty and timings: ' + cmd.slice(0, 90));
            return call('POST', 'send?name=sam%20power');
        }).then(function (r) {
            ok(r.json && r.json.ok, 'send by name in the address, any case');
            return call('POST', 'send', { code: { proto: 'IRP', irp: 'Sony12', params: { D: 1, F: 21 } } });
        }).then(function (r) {
            ok(r.json && r.json.ok && /send 40000 /.test(executed[executed.length - 1]), 'an unsaved code is sent with its protocol carrier');
            return call('POST', 'send', { name: 'nothing' });
        }).then(function (r) {
            ok(r.json && r.json.ok === false && /unknown/.test(r.json.note), 'an unknown code says so');
            failSend = true;
            return call('POST', 'send', { id: ids.nec });
        }).then(function (r) {
            failSend = false;
            ok(r.json && r.json.ok === false && /lirc0/.test(r.json.note), 'a helper error reaches the page');
            return call('POST', 'send', 'not json');
        }).then(function (r) {
            ok(r.code === 400, 'a body that is not JSON is refused');
            return call('GET', 'log?from=0&listen=0');
        }).then(function (r) {
            var outs = r.json.entries.filter(function (e) { return e.dir === 'out'; });
            ok(outs.length === 3 && outs[0].irp && outs[0].irp.name === 'NEC1' && outs[0].name === 'Nec one', 'sent codes are in the log, decoded and named');
            ok(r.json.receiver.state === 'stopped' && !fs.existsSync(dir + '/monitor.on'), 'a paused log does not start the receiver');
        });
    }),
    step('receive', function () {
        executed = [];
        return wait(1100).then(function () { return call('GET', 'log?from=0'); }).then(function (r) {
            ok(fs.existsSync(dir + '/monitor.on'), 'a running log asks the helper to listen');
            ok(executed.some(function (c) { return /systemd-run --unit=vetro-ir-monitor/.test(c) && /irtool\.dll monitor/.test(c); }), 'the monitor is started as a systemd unit');
            fs.writeFileSync(dir + '/monitor.beat', String(Date.now()));
            fs.appendFileSync(dir + '/rx.log', Date.now() + ' ' + NEC + '\n' + (Date.now() + 200) + ' ' + NEC + ',40000,9000,2250,560\nnot a line\n');
            return call('GET', 'log?from=' + r.json.next);
        }).then(function (r) {
            var ins = r.json.entries.filter(function (e) { return e.dir === 'in'; });
            ok(r.json.receiver.state === 'listening', 'the receiver reports listening while the helper beats');
            ok(ins.length === 3, 'three frames come out of two lines (one holds a repeat frame): ' + ins.length);
            ok(ins[0] && ins[0].irp && ins[0].irp.name === 'NEC1' && ins[0].irp.params.D === 4 && ins[0].irp.params.F === 8 && ins[0].name === 'Nec one', 'a heard frame is decoded and named after the saved code');
            ok(ins[1] && ins[1].repeat === true, 'the same code within 300 ms is a repeat');
            var from = r.json.next;
            return call('POST', 'send', { id: ids.nec }).then(function () {
                fs.appendFileSync(dir + '/rx.log', Date.now() + ' ' + NEC + '\n');
                return call('GET', 'log?from=' + from);
            });
        }).then(function (r) {
            ok(r.json.entries.some(function (e) { return e.dir === 'echo'; }), 'what the TV hears right after its own send is its echo');
            return call('POST', 'log/stop');
        }).then(function (r) {
            ok(r.json.ok && !fs.existsSync(dir + '/monitor.on'), 'Pause tells the helper to stop');
            fs.unlinkSync(dir + '/monitor.beat');
            return call('GET', 'log?from=0&listen=0');
        }).then(function (r) {
            ok(r.json.receiver.state === 'stopped', 'a paused receiver is stopped, not starting: ' + r.json.receiver.state);
        });
    }),
    step('card', function () {
        return call('POST', 'codes/card', { ids: [ids.sam, 'zzzz', ids.sam, ids.nec] }).then(function (r) {
            ok(r.json.card.length === 2, 'the card takes known codes once');
            var card = shard.card();
            ok(card.rows.length === 2 && card.rows[0].label === 'Sam power', 'the card lists them');
            executed = [];
            return shard.cardSelect(ids.raw);
        }).then(function () {
            ok(executed.length === 0, 'a row that is not on the card sends nothing');
            return shard.cardSelect(ids.sam);
        }).then(function (r) {
            ok(r.ok && executed.length === 1, 'OK on a card row sends its code');
            return call('POST', 'codes/delete', { id: ids.nec });
        }).then(function () {
            ok(shard.card().rows.length === 1, 'a deleted code leaves the card');
        });
    }),
    step('my remotes and phone pages', function () {
        var rid, key;
        return call('POST', 'remotes/save', { remote: { name: 'Test <b>', cols: 3, via: 'tv', buttons: [
            { x: 0, y: 0, w: 1, h: 1, code: ids.sam, label: 'Power', glyph: '⏻', shape: 'circle', color: 'red' },
            { x: 0, y: 0, w: 2, h: 1, code: ids.raw },                         // overlaps: dropped
            { x: 2, y: 0, w: 2, h: 1, code: ids.raw },                         // leaves the grid: dropped
            { x: 1, y: 1, w: 2, h: 2, code: ids.raw, via: 'remote', shape: 'bogus', color: 'pink' },
            { x: 0, y: 3, w: 1, h: 1, code: '' }] } }).then(function (r) {
            ok(r.json.ok && /^r[a-z0-9]+$/.test(r.json.id) && /^[0-9a-f]{20}$/.test(r.json.key), 'a remote gets an id and a key');
            rid = r.json.id; key = r.json.key;
            var saved = config.remotes[0];
            ok(saved.buttons.length === 3 && saved.buttons[1].shape === 'rounded' && saved.buttons[1].color === '', 'buttons off the grid or overlapping are dropped, unknown shapes and colours reset');
            return call('POST', 'remotes/save', { remote: { id: rid, name: 'Test', cols: 3, via: 'tv', key: '00000000000000000000', buttons: saved.buttons } });
        }).then(function (r) {
            ok(r.json.key === key, 'saving again keeps the key, whatever the page sends');
            return call('GET', 'r/' + rid);
        }).then(function (r) {
            ok(r.code === 403, 'the phone page needs the key');
            return call('GET', 'r/' + rid + '?k=' + key);
        }).then(function (r) {
            ok(r.code === 200 && /<title>Test<\/title>/.test(r.body) && r.body.indexOf(rid + '.webmanifest?k=' + key) > 0, 'the phone page is served');
            var m = /<script>([\s\S]*)<\/script>/.exec(r.body), good = true;
            try { new Function(m[1]); } catch (e) { good = false; console.log('  ' + e.message); }
            ok(good, 'its script parses');
            return call('GET', 'r/' + rid + '.webmanifest?k=' + key);
        }).then(function (r) {
            ok(r.json && r.json.display === 'standalone' && r.json.icons.length === 2 && r.json.start_url === rid + '?k=' + key, 'the manifest');
            return call('GET', 'r/' + rid + '-192.png');
        }).then(function (r) {
            ok(Buffer.isBuffer(r.body) && r.body.slice(1, 4).toString('ascii') === 'PNG' && r.body.readUInt32BE(16) === 192, 'the icon is a 192 px PNG');
            executed = [];
            return call('GET', 'r/' + rid + '/press.js?k=' + key + '&b=0&n=7');
        }).then(function (r) {
            ok(/^window\.irDone\(7,\{"ok":true\}\);$/.test(r.body) && executed.length === 1, 'a key press sends and answers as a script: ' + String(r.body).slice(0, 60));
            return call('GET', 'r/' + rid + '/press.js?k=wrong&b=0&n=1');
        }).then(function (r) {
            ok(r.code === 403 && executed.length === 1, 'a press with a wrong key sends nothing');
            return call('GET', 'r/' + rid + '/press.js?k=' + key + '&b=2&n=2');
        }).then(function (r) {
            ok(/No code on this button/.test(r.body), 'a button without a code says so');
            return call('GET', 'r/' + rid + '/press.js?k=' + key + '&b=1&n=3');
        }).then(function (r) {
            ok(/"ok":true/.test(r.body) && executed.some(function (c) { return /gdbus call/.test(c) && /4209/.test(c); }), 'a button set to the smart remote goes over Bluetooth: ' + String(r.body).slice(0, 90));
            return call('POST', 'remotes/delete', { id: rid });
        }).then(function () {
            return call('GET', 'r/' + rid + '?k=' + key);
        }).then(function (r) { ok(r.code === 404, 'a deleted remote is gone'); });
    }),
    step('smart remote', function () {
        return call('GET', 'rc/state').then(function (r) {
            ok(r.json.address === 'AA:BB:CC:DD:EE:FF' && r.json.connected === true && r.json.bytes === undefined, 'the remote state');
            executed = [];
            return call('POST', 'rc/send', { id: ids.sam });
        }).then(function (r) {
            ok(r.json.ok === true, 'sending from the remote: ' + JSON.stringify(r.json));
            ok(!executed.some(function (c) { return /0x22/.test(c); }), 'codes already in the remote are not loaded again');
        });
    }),
    step('sniffer and odd input', function () {
        return call('POST', 'config', { sniffer: 'http://8.8.8.8' }).then(function (r) {
            ok(r.code === 400, 'a sniffer on the internet is refused');
            return call('POST', 'config', { sniffer: 'http://192.168.1.50:8080/' });
        }).then(function (r) {
            ok(r.json.sniffer === 'http://192.168.1.50:8080', 'a sniffer on the home network is saved');
            return call('POST', 'config', { sniffer: '' });
        }).then(function (r) {
            ok(r.json.sniffer === '', 'and removed');
            return call('GET', 'db/remote?path=..%2F..%2Fetc%2Fpasswd');
        }).then(function (r) {
            ok(r.json && r.json.error, 'a path that is not in a database is refused: ' + JSON.stringify(r.json).slice(0, 60));
            return call('POST', 'db/bycode', { raw: [1, 2] });
        }).then(function (r) {
            ok(r.code === 400, 'bycode without a code');
            return call('GET', 'nothing/here');
        }).then(function (r) { ok(r.code === 404, 'an unknown route is left to Vetro'); });
    }),
    step('data packs: state', function () {
        return call('GET', 'db/catalog').then(function (r) {
            ok(r.json.state === 'missing' && r.json.total > 5 && r.json.disk > 50, 'missing packs give their download and disk size: ' + JSON.stringify(r.json));
        });
    })
];
if (NET) steps = steps.concat([
    step('net: database lists', function () {
        return call('GET', 'db/index').then(function (r) {
            ok(r.json && !r.json.error && r.json.remotes > 100000, 'the lists load: ' + JSON.stringify(r.json).slice(0, 120));
            ok(r.json.sources && r.json.sources.flipper > 1000 && r.json.sources.irdb > 1000 && r.json.sources.harmony > 100000, 'every online database is counted');
            return call('GET', 'db/find?q=samsung');
        }).then(function (r) {
            var by = {};
            r.json.results.forEach(function (x) { by[x.src] = (by[x.src] || 0) + 1; });
            ok(by['Flipper-IRDB'] > 0 && by.irdb > 0 && !by.Harmony, 'search without the packs covers Flipper-IRDB and irdb: ' + JSON.stringify(by));
            return call('GET', 'db/brands?src=harmony');
        }).then(function (r) {
            ok(r.json.brands.length > 1000, 'Harmony brands');
            return call('GET', 'db/models?src=harmony&brand=Samsung');
        }).then(function (r) {
            ok(r.json.models && r.json.models.length > 1000, 'every Samsung model in Harmony: ' + (r.json.models ? r.json.models.length : r.json.error));
            ids.hm = r.json.models[0].path;
            return call('GET', 'db/remote?path=' + encodeURIComponent(ids.hm));
        }).then(function (r) {
            ok(r.json.buttons && r.json.buttons.length > 0 && r.json.buttons.some(function (b) { return b.code; }), 'a Harmony device opens: ' + (r.json.error || r.json.title));
            return call('GET', 'db/brands?src=flipper&cat=TVs');
        }).then(function (r) {
            ok(r.json.brands.length > 20, 'Flipper TV brands');
            return call('GET', 'db/models?src=flipper&brand=' + encodeURIComponent(r.json.brands[0].name) + '&cat=TVs');
        }).then(function (r) {
            ok(r.json.models.length > 0, 'Flipper models');
            return call('GET', 'db/remote?path=' + encodeURIComponent(r.json.models[0].path));
        }).then(function (r) {
            ok(r.json.buttons && r.json.buttons.length > 0, 'a Flipper device opens: ' + (r.json.error || r.json.title));
            return call('GET', 'db/brands?src=irdb');
        }).then(function (r) {
            ok(r.json.brands.length > 100, 'irdb brands');
            return call('GET', 'db/models?src=irdb&brand=' + encodeURIComponent('Samsung'));
        }).then(function (r) {
            ok(r.json.models.length > 0, 'irdb models');
            return call('GET', 'db/remote?path=' + encodeURIComponent(r.json.models[0].path));
        }).then(function (r) {
            ok(r.json.buttons && r.json.buttons.length > 0 && r.json.buttons.some(function (b) { return b.code; }), 'an irdb device opens: ' + (r.json.error || r.json.title));
        });
    }),
    step('net: data packs', function () {
        return call('POST', 'db/catalog').then(function (r) {
            ok(r.json.state === 'downloading', 'Download starts: ' + JSON.stringify(r.json));
            var tries = 0;
            return (function poll() {
                return wait(1500).then(function () { return call('GET', 'db/catalog'); }).then(function (c) {
                    if (c.json.state === 'downloading' && ++tries < 120) return poll();
                    return c;
                });
            })();
        }).then(function (r) {
            ok(r.json.state === 'ready', 'the packs arrive and match their checksums: ' + JSON.stringify(r.json));
            return call('GET', 'db/find?q=samsung');
        }).then(function (r) {
            var by = {};
            r.json.results.forEach(function (x) { by[x.src] = (by[x.src] || 0) + 1; });
            ok(by.Harmony && by['Flipper-IRDB'] && by.irdb && by.Xiaomi, 'a common brand shows every database: ' + JSON.stringify(by));
            return call('GET', 'db/categories?src=harmony');
        }).then(function (r) {
            ok(r.json.categories.length > 5, 'Harmony categories come with the packs');
            return call('GET', 'db/brands?src=xiaomi');
        }).then(function (r) {
            ok(r.json.brands.length > 100, 'Xiaomi brands');
            return call('GET', 'db/models?src=xiaomi&brand=' + encodeURIComponent(r.json.brands[0].name));
        }).then(function (r) {
            return call('GET', 'db/remote?path=' + encodeURIComponent(r.json.models[0].path));
        }).then(function (r) {
            ok(r.json.buttons && r.json.buttons.length > 0, 'a Xiaomi code set opens: ' + (r.json.error || r.json.title));
            return call('POST', 'db/bycode', { raw: NEC.split(',').map(Number) });
        }).then(function (r) {
            ok(r.json.index === true && /^NEC1 /.test(r.json.code), 'Find looks a code up: ' + r.json.code + ', ' + r.json.total + ' devices');
            return call('GET', 'db/find?q=hw-q990');
        }).then(function (r) {
            ok(r.json.results.some(function (x) { return x.src === 'Harmony'; }), 'a model is found without its brand');
            var hit = r.json.results.filter(function (x) { return x.src === 'Harmony'; })[0];
            return call('GET', 'db/remote?path=' + encodeURIComponent(hit.path));
        }).then(function (r) {
            ok(r.json.buttons && r.json.buttons.length > 0, 'and opens from the index: ' + (r.json.error || r.json.title));
        });
    })
]);
steps.push(step('stop', function () { shard.stop(); ok(!fs.existsSync(dir + '/monitor.on'), 'stop leaves no monitor.on'); }));

steps.reduce(function (p, s) { return p.then(s); }, Promise.resolve()).then(function () {
    rmrf(root);
    console.log((failed ? 'FAILED ' + failed + ', ' : '') + passed + ' checks passed on Node ' + process.version + (NET ? ' (with downloads)' : ''));
    process.exit(failed ? 1 : 0);
});
