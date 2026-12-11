'use strict';
// Infrared protocols: raw timings <-> protocol, value, bits. Plain ES5.
// Raw timings are microseconds, mark first: mark, space, mark, ..., ending with a mark.
// Values follow IRremoteESP8266 (used by the IR sniffer of github.com/sSpeaker/ugreen-switch-cec): the bits in the
// order they are sent, first bit = most significant, written as upper-case hex without leading zeros.
// So a code read from that sniffer's log can be typed in here as it is.

var TOL = 0.35, TOL_MIN = 150;   // a timing matches within 35 % (and at least 150 us)

function near(v, t) { return v > 0 && Math.abs(v - t) <= Math.max(t * TOL, TOL_MIN); }

// ---- bits ----
function bitsToHex(bits) {
    var pad = (4 - bits.length % 4) % 4, b = [], i, out = '';
    for (i = 0; i < pad; i++) b.push(0);
    b = b.concat(bits);
    for (i = 0; i < b.length; i += 4) out += (b[i] * 8 + b[i + 1] * 4 + b[i + 2] * 2 + b[i + 3]).toString(16);
    out = out.replace(/^0+/, '').toUpperCase();
    return out || '0';
}
// Null when the hex is not a number or needs more than n bits.
function hexToBits(hex, n) {
    var h = String(hex == null ? '' : hex).trim().replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{1,16}$/.test(h)) return null;
    var all = [], i, k;
    for (i = 0; i < h.length; i++) {
        var d = parseInt(h.charAt(i), 16);
        for (k = 3; k >= 0; k--) all.push((d >> k) & 1);
    }
    while (all.length > n) { if (all.shift() !== 0) return null; }
    while (all.length < n) all.unshift(0);
    return all;
}
function rev(bits) { return bits.slice().reverse(); }
function hexOf(bits) { return bitsToHex(bits).toLowerCase(); }
function inv(bits) { return bits.map(function (b) { return 1 - b; }); }
function same(a, b) { if (a.length !== b.length) return false; for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; }

// ---- pulse distance (NEC family): header, then each bit = mark + short or long space, then a stop mark ----
// spec: { hm, hs, m, one, zero, n, mid: { at, m, s } (optional second header after bit 'at') }
function readPD(raw, s) {
    var mids = s.mid ? 2 : 0;
    if (raw.length !== 2 + 2 * s.n + mids + 1) return null;
    if (!near(raw[0], s.hm) || !near(raw[1], s.hs)) return null;
    var bits = [], i = 2;
    for (var k = 0; k < s.n; k++) {
        if (s.mid && k === s.mid.at) {
            if (!near(raw[i], s.mid.m) || !near(raw[i + 1], s.mid.s)) return null;
            i += 2;
        }
        if (!near(raw[i], s.m)) return null;
        var sp = raw[i + 1];
        if (near(sp, s.one) && !near(sp, s.zero)) bits.push(1);
        else if (near(sp, s.zero) && !near(sp, s.one)) bits.push(0);
        else bits.push(Math.abs(sp - s.one) < Math.abs(sp - s.zero) ? 1 : 0);
        i += 2;
    }
    if (!near(raw[i], s.m)) return null;
    return bits;
}
function writePD(bits, s) {
    var out = [s.hm, s.hs];
    for (var k = 0; k < bits.length; k++) {
        if (s.mid && k === s.mid.at) out.push(s.mid.m, s.mid.s);
        out.push(s.m, bits[k] ? s.one : s.zero);
    }
    out.push(s.m);
    return out;
}

// ---- Manchester (RC5, RC6): durations to half-bit levels of unit T ----
function levels(raw, start, unit) {
    var out = [];
    for (var i = start; i < raw.length; i++) {
        var c = Math.round(raw[i] / unit);
        if (c < 1 || c > 4 || Math.abs(raw[i] - c * unit) > unit * 0.45) return null;
        for (var k = 0; k < c; k++) out.push((i - start) % 2 === 0 ? 1 : 0);
    }
    return out;
}
function runs(lv, unit) {   // half-bit levels (starting with a mark) back to durations
    var out = [], cur = -1;
    for (var i = 0; i < lv.length; i++) {
        if (lv[i] === cur) out[out.length - 1] += unit;
        else { out.push(unit); cur = lv[i]; }
    }
    return out;
}

var RC5_T = 889, RC6_T = 444;

function readRC5(raw) {
    var lv = levels(raw, 0, RC5_T);
    if (!lv) return null;
    lv.unshift(0);                       // the first half of the first start bit is idle (space)
    if (lv.length % 2) lv.push(0);       // a last bit that ends with a space
    if (lv.length !== 28) return null;
    var bits = [];
    for (var i = 0; i < 28; i += 2) {
        if (lv[i] === 0 && lv[i + 1] === 1) bits.push(1);
        else if (lv[i] === 1 && lv[i + 1] === 0) bits.push(0);
        else return null;
    }
    if (bits[0] !== 1) return null;
    return bits;                         // S1, S2, toggle, 5 address, 6 command
}
function writeRC5(all) {
    var lv = [];
    all.forEach(function (b) { lv.push(b ? 0 : 1, b ? 1 : 0); });
    while (lv.length && lv[0] === 0) lv.shift();
    while (lv.length && lv[lv.length - 1] === 0) lv.pop();
    return runs(lv, RC5_T);
}

function readRC6(raw) {
    if (raw.length < 4 || !near(raw[0], 2666) || !near(raw[1], 889)) return null;
    var lv = levels(raw, 2, RC6_T);
    if (!lv) return null;
    // start bit, 3 mode bits, toggle (double length), 16 bits: 2 + 6 + 4 + 32 = 44 half units
    if (lv.length % 2) lv.push(0);
    while (lv.length < 44) lv.push(0);
    if (lv.length !== 44) return null;
    var bits = [], i = 0;
    function take(w) {
        var a = lv[i], b = lv[i + w];
        for (var k = 1; k < w; k++) if (lv[i + k] !== a || lv[i + w + k] !== b) return -1;
        i += 2 * w;
        if (a === 1 && b === 0) return 1;
        if (a === 0 && b === 1) return 0;
        return -1;
    }
    var start = take(1);
    if (start !== 1) return null;
    for (var k = 0; k < 20; k++) {
        var v = take(k === 3 ? 2 : 1);
        if (v < 0) return null;
        bits.push(v);
    }
    return bits;                         // mode (3), toggle, 8 address, 8 command
}
function writeRC6(bits) {
    var lv = [1, 0];                     // start bit
    bits.forEach(function (b, k) {
        var w = k === 3 ? 2 : 1, a = b ? 1 : 0, j;
        for (j = 0; j < w; j++) lv.push(a);
        for (j = 0; j < w; j++) lv.push(1 - a);
    });
    while (lv.length && lv[lv.length - 1] === 0) lv.pop();
    return [2666, 889].concat(runs(lv, RC6_T));
}

// ---- protocol table ----
var NEC = { hm: 9000, hs: 4500, m: 560, one: 1690, zero: 560, n: 32 };
var LG = { hm: 8500, hs: 4250, m: 550, one: 1600, zero: 550, n: 28 };
var SAMSUNG = { hm: 4480, hs: 4480, m: 560, one: 1680, zero: 560, n: 32 };
var SAMSUNG36 = { hm: 4515, hs: 4438, m: 512, one: 1468, zero: 490, n: 36, mid: { at: 16, m: 512, s: 4438 } };
var JVC = { hm: 8400, hs: 4200, m: 525, one: 1575, zero: 525, n: 16 };
var PANASONIC = { hm: 3456, hs: 1728, m: 432, one: 1296, zero: 432, n: 48 };

function bytes(bits) { var out = []; for (var i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8)); return out; }

var P = {
    NEC: { hz: 38000, bits: [32], gap: 40000,
        read: function (raw) { return readPD(raw, NEC); }, write: function (b) { return writePD(b, NEC); },
        fields: function (b) {
            var y = bytes(b), ext = !same(y[1], inv(y[0]));
            return { addr: hexOf(ext ? rev(b.slice(0, 16)) : rev(y[0])), cmd: hexOf(rev(y[2])) };
        } },
    LG: { hz: 38000, bits: [28], gap: 40000,
        read: function (raw) { return readPD(raw, LG); }, write: function (b) { return writePD(b, LG); },
        fields: function (b) { return { addr: hexOf(b.slice(0, 8)), cmd: hexOf(b.slice(8, 24)) }; } },
    SAMSUNG: { hz: 38000, bits: [32], gap: 40000,
        read: function (raw) { return readPD(raw, SAMSUNG); }, write: function (b) { return writePD(b, SAMSUNG); },
        fields: function (b) { var y = bytes(b); return { addr: hexOf(rev(y[0])), cmd: hexOf(rev(y[2])) }; } },
    SAMSUNG36: { hz: 38000, bits: [36], gap: 40000,
        read: function (raw) { return readPD(raw, SAMSUNG36); }, write: function (b) { return writePD(b, SAMSUNG36); },
        fields: function (b) { return { addr: hexOf(b.slice(0, 16)), cmd: hexOf(b.slice(16)) }; } },
    JVC: { hz: 38000, bits: [16], gap: 40000,
        read: function (raw) { return readPD(raw, JVC); }, write: function (b) { return writePD(b, JVC); },
        fields: function (b) { return { addr: hexOf(rev(b.slice(0, 8))), cmd: hexOf(rev(b.slice(8))) }; } },
    PANASONIC: { hz: 36700, bits: [48], gap: 40000,
        read: function (raw) { return readPD(raw, PANASONIC); }, write: function (b) { return writePD(b, PANASONIC); },
        fields: function (b) { return { addr: hexOf(b.slice(0, 16)), cmd: hexOf(b.slice(16)) }; } },
    SONY: { hz: 40000, bits: [12, 15, 20], times: 3, period: 45000,
        read: function (raw) {
            var n = (raw.length - 1) / 2;
            if ([12, 15, 20].indexOf(n) < 0 || !near(raw[0], 2400) || !near(raw[1], 600)) return null;
            var bits = [];
            for (var k = 0; k < n; k++) {
                var m = raw[2 + 2 * k];
                if (k < n - 1 && !near(raw[3 + 2 * k], 600)) return null;
                if (near(m, 1200) && !near(m, 600)) bits.push(1);
                else if (near(m, 600) && !near(m, 1200)) bits.push(0);
                else return null;
            }
            return bits;
        },
        write: function (b) {
            var out = [2400, 600];
            b.forEach(function (x) { out.push(x ? 1200 : 600, 600); });
            out.pop();
            return out;
        },
        fields: function (b) { return { addr: hexOf(rev(b.slice(7))), cmd: hexOf(rev(b.slice(0, 7))) }; } },
    RC5: { hz: 36000, bits: [12], gap: 89000,
        read: function (raw) { var a = readRC5(raw); return a && a[1] === 1 ? a.slice(2) : null; },
        write: function (b) { return writeRC5([1, 1].concat(b)); },
        fields: function (b) { return { addr: hexOf(b.slice(1, 6)), cmd: hexOf(b.slice(6)), toggle: b[0] }; } },
    RC5X: { hz: 36000, bits: [13], gap: 89000,
        read: function (raw) { var a = readRC5(raw); return a && a[1] === 0 ? [1].concat(a.slice(2)) : null; },
        write: function (b) { return writeRC5([1, 1 - b[0]].concat(b.slice(1))); },
        fields: function (b) { return { addr: hexOf(b.slice(2, 7)), cmd: hexOf([b[0]].concat(b.slice(7))), toggle: b[1] }; } },
    RC6: { hz: 36000, bits: [20], gap: 83000,
        read: function (raw) { var b = readRC6(raw); return b && b[0] === 0 && b[1] === 0 && b[2] === 0 ? b : null; },
        write: function (b) { return writeRC6(b); },
        fields: function (b) { return { addr: hexOf(b.slice(4, 12)), cmd: hexOf(b.slice(12)), toggle: b[3] }; } }
};
var ORDER = ['NEC', 'SAMSUNG', 'SAMSUNG36', 'LG', 'JVC', 'PANASONIC', 'SONY', 'RC5', 'RC5X', 'RC6'];

// The NEC repeat: header mark, 2250 space, one mark.
function isNecRepeat(raw) { return raw.length === 3 && near(raw[0], 9000) && near(raw[1], 2250) && near(raw[2], 560); }

// raw -> { proto, bits, value, addr, cmd } or null
function decode(raw) {
    if (!raw || !raw.length) return null;
    if (isNecRepeat(raw)) return { proto: 'NEC', bits: 0, value: '', repeat: true };
    for (var i = 0; i < ORDER.length; i++) {
        var p = P[ORDER[i]], b = p.read(raw);
        if (!b) continue;
        var f = p.fields(b), out = { proto: ORDER[i], bits: b.length, value: bitsToHex(b), addr: f.addr, cmd: f.cmd };
        if (f.toggle != null) out.toggle = f.toggle;
        return out;
    }
    return null;
}

// (proto, hex value, bits, times) -> { hz, raw } with the frames joined by the protocol's gap. Throws on bad input.
function encode(proto, value, nbits, times) {
    var name = String(proto || '').toUpperCase(), p = P[name];
    if (!p) throw new Error('unknown protocol ' + proto);
    var n = +nbits || p.bits[0];
    if (p.bits.indexOf(n) < 0) throw new Error(name + ' has ' + p.bits.join(', ') + ' bits');
    var b = hexToBits(value, n);
    if (!b) throw new Error('the value does not fit in ' + n + ' bits');
    var frame = p.write(b), t = Math.max(1, Math.min(10, +times || p.times || 1)), out = [];
    var dur = frame.reduce(function (s, x) { return s + x; }, 0);
    var gap = p.period ? Math.max(10000, p.period - dur) : p.gap;
    for (var k = 0; k < t; k++) {
        if (k) out.push(gap);
        out = out.concat(frame);
    }
    return { hz: p.hz, raw: out };
}

// ---- raw text ----
// Pronto hex, learned form only: 0000 <carrier> <once pairs> <repeat pairs> <durations in carrier periods...>
function fromPronto(words) {
    var w = words.map(function (x) { return parseInt(x, 16); });
    if (w.length < 6 || w[0] !== 0 || !w[1] || w.some(isNaN)) return null;
    var hz = Math.round(1000000 / (w[1] * 0.241246)), period = 1000000 / hz, n1 = w[2], n2 = w[3];
    if (w.length !== 4 + 2 * (n1 + n2) || !(n1 + n2)) return null;
    var raw = w.slice(4, 4 + 2 * (n1 || n2)).map(function (x) { return Math.round(x * period); });
    return { hz: hz, raw: raw };
}
function toPronto(raw, hz) {
    var r = raw.slice();
    if (r.length % 2) r.push(40000);    // Pronto needs pairs: close with a gap
    var unit = Math.round(1000000 / ((hz || 38000) * 0.241246)), period = 1000000 / (1000000 / (unit * 0.241246));
    var hex = function (v) { v = Math.max(1, Math.min(0xffff, Math.round(v))); return ('000' + v.toString(16).toUpperCase()).slice(-4); };
    return ['0000', hex(unit), hex(r.length / 2), '0000'].concat(r.map(function (v) { return hex(v / period); })).join(' ');
}
// "9000 -4500 560 ..." (signs and commas allowed) or Pronto hex -> { raw, hz } (hz only for Pronto); null if neither.
function parseRaw(text) {
    var t = String(text == null ? '' : text).trim();
    if (!t) return null;
    var words = t.split(/[\s,;]+/).filter(Boolean);
    if (/^0000$/.test(words[0]) && words.every(function (x) { return /^[0-9a-fA-F]{4}$/.test(x); })) return fromPronto(words);
    var raw = [];
    for (var i = 0; i < words.length; i++) {
        var v = Math.abs(Math.round(+words[i].replace(/^[+]/, '')));
        if (!(v >= 1)) return null;
        raw.push(v);
    }
    if (raw.length > 1 && raw.length % 2 === 0) raw.pop();
    return raw.length ? { raw: raw } : null;
}

function info() {
    return ORDER.map(function (k) { return { proto: k, hz: P[k].hz, bits: P[k].bits, times: P[k].times || 1 }; });
}

module.exports = { decode: decode, encode: encode, info: info, parseRaw: parseRaw, toPronto: toPronto, bitsToHex: bitsToHex, hexToBits: hexToBits, ORDER: ORDER };
