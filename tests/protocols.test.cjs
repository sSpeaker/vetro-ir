// node tests/protocols.test.cjs - round trips for every protocol, plus frames captured on the TV.
'use strict';
var assert = require('assert'), ir = require('../ir/protocols.js'), fs = require('fs'), path = require('path');
var n = 0;
function ok(name, fn) { fn(); n++; }

// Round trip: encode, then decode the first frame (with +-15 % jitter on every timing).
var cases = [['NEC', 'FFAA55', 32], ['NEC', '20DF10EF', 32], ['SAMSUNG', 'E0E040BF', 32], ['SAMSUNG36', 'CF0043BC', 36],
    ['LG', '20DF10E', 28], ['JVC', 'C5E8', 16], ['PANASONIC', '40040100BCBD', 48], ['SONY', 'A90', 12], ['SONY', '5A1B', 15],
    ['SONY', '12345', 20], ['RC5', '80C', 12], ['RC5', '0', 12], ['RC5X', '1234', 13], ['RC6', 'C', 20], ['RC6', '1F0FF', 20]];
cases.forEach(function (c) {
    ok(c.join(' '), function () {
        var e = ir.encode(c[0], c[1], c[2], 1), jit = e.raw.map(function (v, i) { return Math.round(v * (i % 3 === 0 ? 1.15 : i % 3 === 1 ? 0.87 : 1)); });
        var d = ir.decode(jit);
        assert.ok(d, c.join(' ') + ': no decode of ' + e.raw.join(','));
        assert.strictEqual(d.proto, c[0], c.join(' '));
        assert.strictEqual(d.bits, c[2], c.join(' '));
        assert.strictEqual(d.value, c[1].replace(/^0+(?=.)/, ''), c.join(' '));
    });
});
ok('Sony sends 3 frames', function () { var e = ir.encode('SONY', 'A90', 12); assert.strictEqual(e.raw.filter(function (v) { return v > 20000; }).length, 2); assert.strictEqual(e.hz, 40000); });
ok('fields NEC', function () { var d = ir.decode(ir.encode('NEC', 'FFAA55', 32).raw); assert.strictEqual(d.addr, '0'); assert.strictEqual(d.cmd, '55'); });
ok('fields SAMSUNG36 like the switch', function () { var d = ir.decode(ir.encode('SAMSUNG36', 'CF0043BC', 36).raw); assert.strictEqual(d.addr, 'cf0'); assert.strictEqual(d.cmd, '43bc'); });
ok('NEC repeat', function () { assert.ok(ir.decode([9000, 2250, 560]).repeat); });
ok('too big', function () { assert.throws(function () { ir.encode('NEC', '1FFFFFFFF', 32); }); });
ok('unknown protocol', function () { assert.throws(function () { ir.encode('FOO', '1', 8); }); });
ok('noise', function () { assert.strictEqual(ir.decode([100, 200, 300, 400, 500]), null); });

ok('raw text with signs', function () { assert.deepStrictEqual(ir.parseRaw('9000 -4500, 560 -560 560').raw, [9000, 4500, 560, 560, 560]); });
ok('raw text drops a trailing space', function () { assert.strictEqual(ir.parseRaw('9000 4500 560 560').raw.length, 3); });
ok('raw text rejects words', function () { assert.strictEqual(ir.parseRaw('9000 abc'), null); });
ok('Pronto round trip', function () {
    var e = ir.encode('NEC', '20DF10EF', 32), p = ir.toPronto(e.raw, e.hz), back = ir.parseRaw(p);
    assert.ok(Math.abs(back.hz - 38000) < 300, 'hz ' + back.hz);
    var d = ir.decode(back.raw.slice(0, -1));
    assert.ok(d && d.proto === 'NEC' && d.value === '20DF10EF', p);
});
ok('Pronto from a code list', function () {   // NEC 0x00/0x55 as a public Pronto list would have it
    var e = ir.encode('NEC', 'FFAA55', 32), back = ir.parseRaw(ir.toPronto(e.raw, 38400));
    assert.strictEqual(ir.decode(back.raw.slice(0, -1)).value, 'FFAA55');
});

// Frames captured on the TV (tests/captures.txt: "<expected proto> <value> <bits> <raw>", one per line)
var cap = path.join(__dirname, 'captures.txt');
if (fs.existsSync(cap)) fs.readFileSync(cap, 'utf8').split('\n').filter(Boolean).forEach(function (l, i) {
    var p = l.split(' ');
    ok('capture ' + (i + 1), function () {
        var d = ir.decode(p[3].split(',').map(Number));
        assert.ok(d, 'capture ' + (i + 1) + ' (' + p[0] + ') not decoded');
        assert.strictEqual(d.proto + ' ' + d.value + ' ' + d.bits, p[0] + ' ' + p[1] + ' ' + p[2], 'capture ' + (i + 1));
    });
});
console.log(n + ' tests passed');
