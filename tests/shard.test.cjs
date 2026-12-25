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
    step('macros', function () {
        var mid;
        return call('POST', 'codes/save', { name: 'Evening', proto: 'MACRO', steps: [{ id: ids.sam, wait: 300 }, { id: ids.raw, wait: 0 }, { id: 'nope!', wait: 5 }, { id: ids.sam, wait: 99999 }] }).then(function (r) {
            ok(r.json.ok && config.codes.filter(function (c) { return c.proto === 'MACRO'; })[0].steps.length === 3, 'a macro is saved; a step without a valid code id is dropped: ' + JSON.stringify(r.json).slice(0, 80));
            mid = r.json.id;
            var m = config.codes.filter(function (c) { return c.id === mid; })[0];
            ok(m.steps[0].wait === 300 && m.steps[2].wait === 0, 'a pause out of range is reset');
            executed = [];
            var t0 = Date.now();
            return call('POST', 'send', { id: mid }).then(function (r2) {
                var took = Date.now() - t0, sends = executed.filter(function (c) { return /irtool\.dll send/.test(c); });
                ok(r2.json.ok && r2.json.steps === 3 && sends.length === 3, 'a macro sends its codes: ' + JSON.stringify(r2.json));
                ok(/send 38000 /.test(sends[0]) && took >= 290 && took < 3000, 'in order, with the pause between them (' + took + ' ms)');
            });
        }).then(function () {
            return call('POST', 'codes/save', { name: 'Nested', proto: 'MACRO', steps: [{ id: mid, wait: 0 }] });
        }).then(function (r) {
            ok(r.code === 400 && /is a macro, and a macro cannot hold another macro/.test(r.json.error), 'a macro that holds a macro is refused when it is saved: ' + r.json.error);
            return call('POST', 'codes/save', { name: 'Gone', proto: 'MACRO', steps: [{ id: 'zzzz99', wait: 0 }] });
        }).then(function (r) {
            ok(r.code === 400 && /not in the library/.test(r.json.error), 'and one whose step is no saved code: ' + r.json.error);
            return call('POST', 'codes/save', { id: mid, name: 'Evening', proto: 'MACRO', steps: [{ id: mid, wait: 0 }] });
        }).then(function (r) {
            ok(r.code === 400, 'a macro cannot hold itself');
            return call('POST', 'codes/save', { id: ids.sam, name: 'Sam power', proto: 'MACRO', steps: [{ id: ids.raw, wait: 0 }] });
        }).then(function (r) {
            ok(r.code === 400 && /is a step of the macro/.test(r.json.error), 'a code that is a step of a macro cannot become a macro: ' + r.json.error);
            return call('POST', 'send', { code: { proto: 'MACRO', steps: [{ id: mid, wait: 0 }] } });
        }).then(function (r) {
            ok(r.json.ok === false && /cannot hold another macro/.test(r.json.note), 'an unsaved macro of a macro is not run either');
            return call('POST', 'codes/addmany', { codes: [{ name: 'Nested 2', proto: 'MACRO', steps: [{ id: mid, wait: 0 }] }] });
        }).then(function (r) {
            ok(r.json.added === 0 && r.json.skipped.length === 1, 'nor added with other codes');
        }).then(function () {
            return call('POST', 'codes/save', { name: 'Empty', proto: 'MACRO', steps: [] });
        }).then(function (r) {
            ok(r.code === 400, 'a macro without steps is refused');
            var many = [];
            for (var i = 0; i < 13; i++) many.push({ id: ids.sam, wait: 0 });
            return call('POST', 'codes/save', { name: 'Long', proto: 'MACRO', steps: many });
        }).then(function (r) {
            ok(r.code === 400 && /at most/.test(r.json.error), 'a macro with 13 steps is refused');
            failSend = true; executed = [];
            return call('POST', 'send', { id: mid });
        }).then(function (r) {
            failSend = false;
            ok(r.json.ok === false && /step 1 \(Sam power\)/.test(r.json.note) && executed.length === 1, 'a macro stops at the step that fails and names it: ' + r.json.note);
            executed = [];
            return call('POST', 'rc/send', { id: mid });
        }).then(function (r) {
            ok(r.json.ok && r.json.steps === 3 && executed.filter(function (c) { return /0x20, 0x10/.test(c); }).length === 6, 'a macro from the smart remote presses and releases each code: ' + JSON.stringify(r.json));
            // the same macro twice: the second request is refused while the first runs
            executed = [];
            var first = call('POST', 'send', { id: mid }), second = call('POST', 'send', { id: mid });
            return Promise.all([first, second]);
        }).then(function (both) {
            ok(both[0].json.ok && both[1].json.ok === false && both[1].json.busy === true && executed.length === 3, 'a macro that is running is not started a second time: ' + both[1].json.note);
            return call('POST', 'codes/card', { ids: [mid] });
        }).then(function (r) {
            var card = shard.card();
            ok(r.json.card.length === 1 && card.rows[0].label === 'Evening' && card.rows[0].value === 'Run', 'a macro can sit on the card');
            executed = [];
            var t0 = Date.now();
            return Promise.resolve(shard.cardSelect(mid)).then(function (r2) {
                ok(r2.ok && Date.now() - t0 < 100 && r2.rows && r2.rows[0].value === 'Running\u2026', 'OK on its row answers at once and the row says it runs (' + (Date.now() - t0) + ' ms)');
                return Promise.resolve(shard.cardSelect(mid));
            }).then(function (r3) {
                ok(r3.ok && r3.rows[0].value === 'Running\u2026', 'OK again while it runs is ignored');
                return wait(900);
            }).then(function () {
                ok(executed.length === 3 && shard.card().rows[0].value === 'Run', 'the macro ran once, on its own (' + executed.length + ' sends)');
                failSend = true;
                return Promise.resolve(shard.cardSelect(mid));
            }).then(function () { return wait(200); }).then(function () {
                failSend = false;
                var card2 = shard.card();
                ok(card2.rows[0].value === 'Failed' && /step 1 \(Sam power\)/.test(card2.note), 'a macro that failed says so on the card: ' + card2.note);
            });
        }).then(function () {
            // stop() ends a macro between its steps and drops what is queued
            return call('POST', 'codes/save', { name: 'Slow', proto: 'MACRO', steps: [{ id: ids.sam, wait: 3000 }, { id: ids.raw, wait: 0 }] });
        }).then(function (r) {
            var slow = r.json.id, t0 = Date.now();
            executed = [];
            var running = call('POST', 'send', { id: slow }), queued = call('POST', 'send', { id: mid });
            return wait(300).then(function () {
                ok(executed.length === 1, 'the first step is out and the macro waits');
                shard.stop();
                return Promise.all([running, queued]);
            }).then(function (both) {
                ok(both[0].json.ok === false && /stopped/.test(both[0].json.note) && Date.now() - t0 < 1500, 'stop() ends a waiting macro at once: ' + both[0].json.note + ' after ' + (Date.now() - t0) + ' ms');
                ok(both[1].json.ok === false && /stopped/.test(both[1].json.note), 'and a queued macro does not start: ' + both[1].json.note);
                return wait(3200);
            }).then(function () {
                ok(executed.length === 1, 'nothing more was sent after stop() (' + executed.length + ' send)');
                shard.start();
                executed = [];
                return call('POST', 'send', { id: ids.sam });
            }).then(function (r2) {
                ok(r2.json.ok && executed.length === 1, 'after start() it sends again');
                return call('POST', 'codes/delete', { id: slow });
            });
        }).then(function () {
            ids.macro = mid;
        });
    }),
    step('my remotes and phone pages', function () {
        var rid, key;
        return call('POST', 'remotes/save', { remote: { name: 'Test <b>', cols: 3, via: 'tv', buttons: [
            { x: 0, y: 0, w: 1, h: 1, code: ids.sam, label: 'Power', glyph: '⏻', shape: 'circle', color: 'red', hold: true },
            { x: 0, y: 0, w: 2, h: 1, code: ids.raw },                         // overlaps: dropped
            { x: 2, y: 0, w: 2, h: 1, code: ids.raw },                         // leaves the grid: dropped
            { x: 1, y: 1, w: 2, h: 2, code: ids.raw, via: 'remote', shape: 'bogus', color: 'pink' },
            { x: 0, y: 3, w: 1, h: 1, code: '', hold: 'yes' }] } }).then(function (r) {
            ok(r.json.ok && /^r[a-z0-9]+$/.test(r.json.id) && /^[0-9a-f]{20}$/.test(r.json.key), 'a remote gets an id and a key');
            rid = r.json.id; key = r.json.key;
            var saved = config.remotes[0];
            ok(saved.buttons.length === 3 && saved.buttons[1].shape === 'rounded' && saved.buttons[1].color === '', 'buttons off the grid or overlapping are dropped, unknown shapes and colours reset');
            ok(saved.buttons[0].hold === true && saved.buttons[2].hold === undefined, 'only a true "repeat while held" is kept');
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
            ok(/"hold":true/.test(r.body) && r.body.indexOf('"macro":{"' + ids.macro + '":1}') > 0, 'the phone page knows which keys repeat and which codes are macros');
            ok(r.body.indexOf('#g .mrh{touch-action:none}') > 0 && r.body.indexOf('(b.hold?" mrh":"")') > 0, 'a key that repeats keeps its touch, so a drifting thumb does not end the hold');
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
    step('all remotes in one app, new addresses', function () {
        var a, b2, appKey, keyA;
        return call('POST', 'remotes/save', { remote: { name: 'Living room', cols: 3, via: 'tv', buttons: [{ x: 0, y: 0, w: 1, h: 1, code: ids.sam }] } }).then(function (r) {
            a = r.json.id; keyA = r.json.key; appKey = r.json.appKey;
            ok(/^[0-9a-f]{20}$/.test(appKey) && appKey !== keyA, 'the app with all remotes has a key of its own');
            return call('POST', 'remotes/save', { remote: { name: 'Bedroom', cols: 2, via: 'tv', buttons: [{ x: 0, y: 0, w: 1, h: 1, code: ids.macro }] } });
        }).then(function (r) {
            b2 = r.json.id;
            return call('GET', 'r/all?k=' + keyA);
        }).then(function (r) {
            ok(r.code === 403, 'a remote\'s own key does not open the app with all of them');
            return call('GET', 'r/all?k=' + appKey);
        }).then(function (r) {
            ok(r.code === 200 && /"name":"Living room"/.test(r.body) && /"name":"Bedroom"/.test(r.body) && /<title>Remotes<\/title>/.test(r.body), 'the app page holds every remote');
            var m = /<script>([\s\S]*)<\/script>/.exec(r.body), good = true;
            try { new Function(m[1]); } catch (e) { good = false; console.log('  ' + e.message); }
            ok(good, 'its script parses');
            return call('GET', 'r/all.webmanifest?k=' + appKey);
        }).then(function (r) {
            ok(r.json && r.json.name === 'Remotes' && r.json.start_url === 'all?k=' + appKey, 'its manifest');
            return call('GET', 'r/all-192.png');
        }).then(function (r) {
            ok(Buffer.isBuffer(r.body) && r.body.slice(1, 4).toString('ascii') === 'PNG', 'its icon');
            executed = [];
            return call('GET', 'r/' + b2 + '/press.js?k=' + appKey + '&b=0&n=4');
        }).then(function (r) {
            ok(/"ok":true/.test(r.body) && executed.length === 3, 'a press from the app runs the remote\'s key (here a macro of three codes)');
            return call('POST', 'remotes/newkey', { id: a });
        }).then(function (r) {
            ok(r.json.ok && r.json.key !== keyA, 'a remote gets a new address');
            var fresh = r.json.key;
            return call('GET', 'r/' + a + '?k=' + keyA).then(function (old) {
                ok(old.code === 403, 'its old address stops working');
                return call('GET', 'r/' + a + '?k=' + fresh);
            });
        }).then(function (r) {
            ok(r.code === 200, 'the new one works');
            return call('POST', 'remotes/newkey', { id: 'all' });
        }).then(function (r) {
            ok(r.json.key !== appKey, 'the app gets a new address');
            return call('GET', 'r/all?k=' + appKey);
        }).then(function (r) {
            ok(r.code === 403, 'and its old one stops working');
            return call('POST', 'remotes/newkey', { id: 'zzz' });
        }).then(function (r) { ok(r.code === 400, 'no new address for a remote that is not there'); });
    }),
    step('export and import', function () {
        var dump, before;
        return call('GET', 'export').then(function (r) {
            dump = r.json; before = { codes: config.codes.length, remotes: config.remotes.length };
            ok(dump.format === 'vetro-ir' && dump.codes.length === before.codes && dump.remotes.length === 2 && JSON.stringify(dump).indexOf('"key"') < 0, 'the export holds codes and remotes, and no phone address');
            return call('POST', 'import', { text: JSON.stringify(dump) });
        }).then(function (r) {
            ok(r.json.codes === 0 && r.json.same === before.codes && r.json.remotes === 0 && r.json.sameRemotes === 2 && config.remotes.length === 2, 'importing it again adds nothing twice: ' + JSON.stringify(r.json));
            var other = JSON.parse(JSON.stringify(dump));
            other.remotes[0].buttons.push({ x: 2, y: 2, w: 1, h: 1, code: ids.sam });
            return call('POST', 'import', { data: other });
        }).then(function (r) {
            var copies = config.remotes.filter(function (x) { return / 2$/.test(x.name); });
            ok(r.json.remotes === 1 && copies.length === 1 && copies[0].buttons[0].code === ids.sam && /^[0-9a-f]{20}$/.test(copies[0].key), 'a remote that differs comes as a copy with its own address and its buttons\' codes');
            // empty the library, then bring it back
            var chain = Promise.resolve();
            config.codes.forEach(function (c) { chain = chain.then(function () { return call('POST', 'codes/delete', { id: c.id }); }); });
            config.remotes.forEach(function (x) { chain = chain.then(function () { return call('POST', 'remotes/delete', { id: x.id }); }); });
            return chain;
        }).then(function () {
            ok(config.codes.length === 0 && config.remotes.length === 0, 'the library is empty');
            return call('POST', 'import', { text: JSON.stringify(dump) });
        }).then(function (r) {
            ok(r.json.codes === before.codes && r.json.remotes === 2 && r.json.skipped.length === 0, 'the export brings everything back: ' + JSON.stringify(r.json));
            var macro = config.codes.filter(function (c) { return c.proto === 'MACRO'; })[0], bed = config.remotes.filter(function (x) { return x.name === 'Bedroom'; })[0];
            var sam = config.codes.filter(function (c) { return c.name === 'Sam power'; })[0];
            ok(macro && macro.steps.length === 3 && macro.steps[0].id === sam.id && sam.id !== ids.sam, 'a macro\'s steps point at the new codes');
            ok(bed && bed.buttons[0].code === macro.id, 'and a button at its new macro');
            ids.sam = sam.id;
            return call('GET', 'export?as=flipper');
        }).then(function (r) {
            ok(/^Filetype: IR signals file/.test(r.body) && (r.body.match(/\ntype: raw\n/g) || []).length === config.codes.length - 1, 'the Flipper export has every code but the macro as raw timings');
            return call('POST', 'import', { text: r.body });
        }).then(function (r) {
            ok(r.json.codes === 0 && r.json.same >= 1 && r.json.skipped.length === 0, 'importing the Flipper file finds its raw codes here already: ' + JSON.stringify(r.json));
            return call('POST', 'import', { text: 'Filetype: IR signals file\nVersion: 1\n#\nname: Power\ntype: parsed\nprotocol: NEC\naddress: 07 00 00 00\ncommand: 02 00 00 00\n#\nname: Odd\ntype: parsed\nprotocol: Nope\naddress: 00 00 00 00\ncommand: 00 00 00 00\n' });
        }).then(function (r) {
            ok(r.json.codes === 1 && r.json.skipped.length === 1, 'a Flipper file adds what it can and names the rest: ' + JSON.stringify(r.json));
            // a macro that holds a macro is not imported
            var m = config.codes.filter(function (c) { return c.proto === 'MACRO'; })[0], plain = config.codes.filter(function (c) { return c.proto !== 'MACRO'; })[0];
            return call('POST', 'import', { data: { format: 'vetro-ir', version: 1, remotes: [], codes: [
                { id: 'p1', name: plain.name, proto: plain.proto, irp: plain.irp, params: plain.params, value: plain.value, bits: plain.bits, raw: plain.raw, hz: plain.hz },
                { id: 'm1', name: 'Inner', proto: 'MACRO', steps: [{ id: 'p1', wait: 100 }, { id: 'p1', wait: 0 }] },
                { id: 'm2', name: 'Outer', proto: 'MACRO', steps: [{ id: 'm1', wait: 0 }] }] } });
        }).then(function (r) {
            ok(r.json.codes === 1 && r.json.skipped.length === 1 && /Outer/.test(r.json.skipped[0]) && /cannot hold another macro/.test(r.json.skipped[0]), 'an imported macro of a macro is skipped: ' + JSON.stringify(r.json.skipped));
            return call('POST', 'import', 'null');
        }).then(function (r) {
            ok(r.code === 400 && /neither/.test(r.json.error), 'a body that is JSON but no object is an empty request: ' + r.json.error);
            return call('POST', 'codes/delete', '[1,2]');
        }).then(function (r) {
            ok(r.code === 200 && r.json.ok, 'and deletes nothing');
            return call('POST', 'import', { text: 'hello' });
        }).then(function (r) {
            ok(r.code === 400 && /neither/.test(r.json.error), 'other text is refused');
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
            var big = '';
            while (big.length < 70000) big += 'xxxxxxxxxx';
            return call('POST', 'send', { name: big });
        }).then(function (r) {
            ok(r.code === 400 && /too large/.test(r.json.error), 'a route that needs little takes at most 64 KB');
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
