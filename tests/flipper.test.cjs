// node tests/flipper.test.cjs [path-to-Flipper-IRDB] - checks ir/flipper.js against an independent encoder written
// from Flipper's encoder semantics (data bytes sent least significant bit first, Flipper's timings), on every button.
'use strict';
var assert = require('assert'), fs = require('fs'), path = require('path');
var flipper = require('../ir/flipper.js'), irp = require('../ir/irp.js'), list = require('../ir/irp-protocols.js');
var DB = process.argv[2] || path.join(process.env.HOME, 'working_folder/tv-ir/flipper-irdb/repo');

function byName(n) { for (var i = 0; i < list.length; i++) if (list[i].name === n) return list[i]; }
function bitsLsb(bytes, n) { var out = []; for (var i = 0; i < n; i++) out.push((bytes[i >> 3] >> (i & 7)) & 1); return out; }
function u32(v) { return [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF]; }
function pd(t, bits) {        // pulse distance: header, mark+space per bit, stop mark
    var out = [t[0], t[1]];
    bits.forEach(function (b) { out.push(t[2], b ? t[3] : t[4]); });
    out.push(t[2]);
    return out;
}
function pw(t, bits) {        // pulse width (SIRC): header, mark per bit, the last space dropped
    var out = [t[0], t[1]];
    bits.forEach(function (b) { out.push(b ? t[2] : t[3], t[4]); });
    out.pop();
    return out;
}
var NEC = [9000, 4500, 560, 1690, 560], SAM = [4500, 4500, 550, 1650, 550], PIO = [8500, 4225, 500, 1500, 500];
var KAS = [8 * 432, 4 * 432, 432, 3 * 432, 432], SIRC = [2400, 600, 1200, 600, 600];
function flipperRef(b) {
    var a = b.address, c = b.command;
    switch (b.protocol) {
    case 'NEC': return pd(NEC, bitsLsb(u32((a & 0xFF) | ((~a & 0xFF) << 8) | ((c & 0xFF) << 16) | ((~c & 0xFF) << 24)), 32));
    case 'NECext': return pd(NEC, bitsLsb(u32((a & 0xFFFF) | ((c & 0xFFFF) << 16)), 32));
    case 'Samsung32': return pd(SAM, bitsLsb(u32((a & 0xFF) | ((a & 0xFF) << 8) | ((c & 0xFF) << 16) | ((~c & 0xFF) << 24)), 32));
    case 'Pioneer': return pd(PIO, bitsLsb([a & 0xFF, ~a & 0xFF, c & 0xFF, ~c & 0xFF], 32));
    case 'NEC42':
        var lo = (a & 0x1FFF) | ((~a & 0x1FFF) << 13) | ((c & 0x3F) << 26), hi = ((c & 0xC0) >> 6) | ((~c & 0xFF) << 2);
        return pd(NEC, bitsLsb(u32(lo >>> 0).concat(u32(hi)), 42));
    case 'SIRC': return pw(SIRC, bitsLsb(u32((c & 0x7F) | ((a & 0x1F) << 7)), 12));
    case 'SIRC15': return pw(SIRC, bitsLsb(u32((c & 0x7F) | ((a & 0xFF) << 7)), 15));
    case 'SIRC20': return pw(SIRC, bitsLsb(u32((c & 0x7F) | ((a & 0x1FFF) << 7)), 20));
    case 'Kaseikyo':
        var id = Math.floor(a / 16777216) & 3, vendor = Math.floor(a / 256) & 0xFFFF, g1 = (a >> 4) & 0xF, g2 = a & 0xF;
        var d = [vendor & 0xFF, vendor >> 8], par = d[0] ^ d[1]; par = (par & 0xF) ^ (par >> 4);
        d[2] = (par & 0xF) | (g1 << 4); d[3] = (g2 & 0xF) | ((c & 0xF) << 4); d[4] = ((id << 6) | (c >> 4)) & 0xFF; d[5] = d[2] ^ d[3] ^ d[4];
        return pd(KAS, bitsLsb(d, 48));
    }
    return null;   // RC5, RC6, RCA: checked by decoding below
}
function frame(code) {
    if (code.proto === 'RAW') return code.raw;
    var r = irp.render(byName(code.irp).irp, code.params), f = r.intro.length ? r.intro : r.repeat;
    return f.length % 2 ? f : f.slice(0, -1);
}
function same(a, b) {
    if (a.length !== b.length) return 'length ' + a.length + ' vs ' + b.length;
    for (var i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > Math.max(120, b[i] * 0.2)) return 'value ' + i + ': ' + a[i] + ' vs ' + b[i];
    return null;
}

var files = [];
(function walk(d) { fs.readdirSync(d).forEach(function (n) { if (n === '.git') return; var p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p); else if (/\.ir$/.test(n)) files.push(p); }); })(DB);
var st = { files: files.length, buttons: 0, converted: 0, errors: {}, checked: 0, mismatch: 0, byProto: {} }, bad = [];
var dec = require('../ir/irp-decode.js'), decoded = 0, decTried = 0, decWrong = [];
files.forEach(function (f) {
    flipper.parse(fs.readFileSync(f, 'utf8')).forEach(function (b) {
        st.buttons++;
        var r = flipper.toCode(b);
        if (r.error) { st.errors[r.error] = (st.errors[r.error] || 0) + 1; return; }
        st.converted++;
        if (b.type !== 'parsed') return;
        st.byProto[b.protocol] = (st.byProto[b.protocol] || 0) + 1;
        var got;
        try { got = frame(r.code); } catch (e) { bad.push(f + ' ' + b.name + ': render ' + e.message); return; }
        var ref = flipperRef(b);
        if (ref) { st.checked++; var why = same(got, ref); if (why) { st.mismatch++; if (bad.length < 15) bad.push(path.relative(DB, f) + ' ' + b.name + ' ' + b.protocol + ': ' + why); } }
        if (r.code.proto === 'IRP' && decTried < 3000 && st.buttons % 7 === 0) {   // a sample: the TV's decoder names it back
            decTried++;
            var d = dec.decode(got)[0];
            if (d && (d.name === r.code.irp || /^NEC|^Pioneer/.test(d.name) && /^NEC|^Pioneer/.test(r.code.irp))) decoded++;
            else if (decWrong.length < 8) decWrong.push(b.protocol + ' -> ' + r.code.irp + JSON.stringify(r.code.params) + ' decoded as ' + (d ? d.name + JSON.stringify(d.params) : 'nothing'));
        }
    });
});
console.log(JSON.stringify(st));
console.log('decode sample: ' + decoded + ' of ' + decTried + ' named back');
bad.forEach(function (x) { console.log('  ' + x); });
decWrong.forEach(function (x) { console.log('  ' + x); });
assert.strictEqual(st.mismatch, 0, 'mappings differ from Flipper');
