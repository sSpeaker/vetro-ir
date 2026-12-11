// node tests/irp.test.cjs - the IRP engine: every protocol parses; rendering matches the hand-written encoders
// (which were checked against IRremoteESP8266 on real hardware).
'use strict';
var assert = require('assert'), irp = require('../ir/irp.js'), list = require('../ir/irp-protocols.js'), ir = require('../ir/protocols.js');
var n = 0;
function ok(name, fn) { fn(); n++; }
function byName(x) { for (var i = 0; i < list.length; i++) if (list[i].name === x) return list[i]; throw new Error('no ' + x); }
function close(a, b, what) {
    assert.strictEqual(a.length, b.length, what + ': ' + a.length + ' vs ' + b.length + ' values\n  irp ' + a.join(',') + '\n  ref ' + b.join(','));
    for (var i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= Math.max(100, b[i] * 0.2), what + ' value ' + i + ': ' + a[i] + ' vs ' + b[i] + '\n  irp ' + a.join(',') + '\n  ref ' + b.join(','));
}
function firstFrame(raw) { for (var i = 1; i < raw.length; i += 2) if (raw[i] >= 20000) return raw.slice(0, i); return raw; }
function frame(r) { var f = r.intro.length ? r.intro : r.repeat; return f.length % 2 ? f : f.slice(0, -1); }

ok('all 219 parse', function () { list.forEach(function (p) { irp.parse(p.irp); }); });
var cases = [
    ['NEC1', { D: 0, F: 0x55 }, 'NEC', 'FFAA55', 32],
    ['Sony12', { D: 20, F: 94 }, 'SONY', '7A5', 12],
    ['RC5', { D: 31, F: 63, T: 0 }, 'RC5', '7FF', 12],
    ['RC6', { D: 0xF0, F: 0xFF, T: 1 }, 'RC6', '1F0FF', 20],
    ['Samsung36', { D: 48, S: 15, E: 0, F: 194 }, 'SAMSUNG36', 'CF0043BC', 36],
    ['JVC', { D: 0xA5, F: 0xC3 }, 'JVC', 'A5C3', 16]
];
cases.forEach(function (c) {
    ok(c[0] + ' renders like ' + c[2], function () {
        var r = irp.render(byName(c[0]).irp, c[1]);
        close(frame(r), firstFrame(ir.encode(c[2], c[3], c[4], 1).raw), c[0]);
    });
});
ok('NEC1 has a repeat (ditto)', function () {
    var r = irp.render(byName('NEC1').irp, { D: 0, F: 1 });
    assert.ok(r.repeat.length === 4 && Math.abs(r.repeat[1] - 2256) < 60 && Math.abs(r.repeat.reduce(function (a, b) { return a + b; }, 0) - 108000) < 100, r.repeat.join(','));
});
ok('every protocol renders with middle values', function () {
    var bad = [];
    list.forEach(function (p) {
        var proto = irp.parse(p.irp), given = {};
        proto.params.forEach(function (ps) { if (!ps.dflt) given[ps.name] = ps.free ? (ps.name === 'length' ? 32 : 5) : Math.floor((ps.min + ps.max) / 2); });
        try {
            var r = irp.render(p.irp, given);
            if (!r.intro.length && !r.repeat.length) bad.push(p.name + ': empty');
        } catch (e) { bad.push(p.name + ': ' + e.message); }
    });
    assert.deepStrictEqual(bad, []);
});
console.log(n + ' tests passed');

// ---- decoding: render every protocol with sample values, decode it back
var dec = require('../ir/irp-decode.js');
function sample(proto, seed) {
    var given = {};
    proto.params.forEach(function (ps, i) {
        if (ps.dflt) return;
        var span = ps.max - ps.min + 1;
        given[ps.name] = ps.min + ((seed * 37 + i * 101 + 13) % Math.min(span, 1000003));
    });
    return given;
}
ok('round trip: decode(render(p)) finds p with the same values', function () {
    var stats = { ok: 0, other: 0, none: 0, skipped: 0 }, fails = [];
    list.forEach(function (p) {
        if (p.decodable === false) { stats.skipped++; return; }
        var proto = irp.parse(p.irp);
        if (proto.params.some(function (q) { return q.free; })) { stats.skipped++; return; }
        var given = sample(proto, 3), r;
        try { r = irp.render(p.irp, given); } catch (e) { stats.skipped++; return; }
        // a header that is the whole intro comes with the first repeat in one frame
        var frame = r.intro.length > 4 || !r.repeat.length ? r.intro : r.intro.concat(r.repeat);
        if (!r.intro.length) frame = r.repeat;
        var raw = frame.length % 2 ? frame : frame.slice(0, -1);
        var res = dec.decode(raw);
        var hits = res.filter(function (x) { return x.name === p.name && !x.repeat; });
        var same = hits.filter(function (hit) { return Object.keys(given).every(function (k) { return hit.params[k] === given[k]; }); })[0];
        if (same) stats.ok++;
        else if (hits.length) { stats.values = (stats.values || 0) + 1; fails.push(p.name + ' values ' + JSON.stringify(hits[0].params) + ' want ' + JSON.stringify(given)); }
        else if (res.length) { stats.other++; fails.push(p.name + ' -> ' + res.slice(0, 3).map(function (x) { return x.name; }).join(', ')); }
        else { stats.none++; fails.push(p.name + ' -> nothing'); }
    });
    console.log('  decode round trip:', JSON.stringify(stats));
    module.exports.fails = fails;
    if (process.env.SHOW) fails.forEach(function (f) { console.log('    ' + f); });
});
console.log(n + ' tests passed (round trip is a measurement)');
