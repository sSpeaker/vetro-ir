'use strict';
// ZipIR code sets for the Samsung smart remote's universal-remote slots, and the Bluetooth packets that load
// and fire them. The format was read from the remote firmware (E1371440) and the TV's libir.so, which decode it
// the same way; see reports/samsung-remote/zipir-format-and-transport.md in the home-lab notes.
//
// Container (big-endian): [0] type 1, [1..4] total length, [9] record count, [10..14] end record,
// [15..16] entry count, [17..24] entry id/offset/block length, [25..32] end entry FFFF with the function table
// offset X at [28..29] (table at 0x26 + X), [33..] protocol block, then the function table.
// Protocol block (bits, MSB first): 4, 4, 12 carrier period (10 ns), 4 duty, 6 timings-1, 4 long count,
// 16-bit long timings (8 us), 12-bit short timings (4 us), 6 bursts-1, 2 burst-length width-3, lengths, contents,
// 10 sequences-1, 3 seq-length width-3, lengths, contents.
// Function table: 1 byte (seq index width << 4 | frames-1), then per function a 3-bit mask (4 once, 2 repeat,
// 1 end) and one sequence index per set bit.

var MAX_SET = 3072, MAX_WAVE = 511;

function widthFor(nMinus1) { var w = 1; while ((nMinus1 = Math.floor(nMinus1 / 2))) w++; return w; }
function Bits() { this.b = []; }
Bits.prototype.put = function (v, n) {
    if (v < 0 || v >= Math.pow(2, n)) throw new Error('value ' + v + ' does not fit in ' + n + ' bits');
    for (var k = n - 1; k >= 0; k--) this.b.push(Math.floor(v / Math.pow(2, k)) % 2);
};
Bits.prototype.bytes = function () {
    var out = [];
    for (var i = 0; i < this.b.length; i += 8) {
        var v = 0;
        for (var j = 0; j < 8; j++) v = v * 2 + (this.b[i + j] || 0);
        out.push(v);
    }
    return out;
};

// durations (us) -> at most 28 values; longer than 16 ms go to the long table (at most 16)
function quantize(values) {
    var vals = values.slice().sort(function (a, b) { return a - b; }).filter(function (v, i, a) { return !i || a[i - 1] !== v; });
    var groups = [];
    vals.forEach(function (v) {
        var g = groups[groups.length - 1];
        if (g && v <= g[0] * 1.04 + 30) g.push(v); else groups.push([v]);
    });
    while (groups.length > 28) {
        var best = 0, ratio = Infinity;
        for (var i = 0; i + 1 < groups.length; i++) {
            var r = groups[i + 1][0] / groups[i][groups[i].length - 1];
            if (r < ratio) { ratio = r; best = i; }
        }
        groups.splice(best, 2, groups[best].concat(groups[best + 1]));
    }
    var reps = groups.map(function (g) { return Math.round(g.reduce(function (a, b) { return a + b; }, 0) / g.length); });
    var longs = reps.filter(function (r) { return r > 16000; }), shorts = reps.filter(function (r) { return r <= 16000; });
    if (longs.length > 16) throw new Error('too many long gaps');
    var table = longs.concat(shorts), idx = {};
    groups.forEach(function (g, k) { g.forEach(function (v) { idx[v] = table.indexOf(reps[k]); }); });
    return { longs: longs, shorts: shorts, table: table, idx: idx };
}

// functions: [{ once: [us...], repeat: [us...] or null }] (mark first). One carrier per set.
function encode(functions, hz) {
    var seqs = [], keys = {};
    function seqId(t) {
        var k = t.join(',');
        if (!(k in keys)) { keys[k] = seqs.length; seqs.push(t); }
        return keys[k];
    }
    var fdata = functions.map(function (f) {
        var d = {};
        if (f.once && f.once.length) d.once = seqId(f.once);
        if (f.repeat && f.repeat.length) d.repeat = seqId(f.repeat);
        if (d.once === undefined && d.repeat !== undefined) { d.once = d.repeat; }
        return d;
    });
    seqs.forEach(function (s) { if (s.length > MAX_WAVE - 1) throw new Error('a code with ' + s.length + ' timings is longer than the remote can send'); });
    var q = quantize([].concat.apply([], seqs));
    function split(step) {
        var bursts = [], bkeys = {}, seqB = seqs.map(function (s) {
            var ids = [];
            for (var i = 0; i < s.length; i += step) {
                var b = s.slice(i, i + step).map(function (v) { return q.idx[v]; }), k = b.join(',');
                if (!(k in bkeys)) { bkeys[k] = bursts.length; bursts.push(b); }
                ids.push(bkeys[k]);
            }
            return ids;
        });
        return { bursts: bursts, seqB: seqB };
    }
    var sp = split(2);
    if (sp.bursts.length > 59) sp = split(1);
    if (sp.bursts.length > 59) throw new Error('too many different timings');
    if (seqs.length > 384) throw new Error('too many codes for one set');
    var bs = new Bits();
    bs.put(0, 4); bs.put(0, 4);
    bs.put(hz ? Math.round(1e8 / hz) : 0, 12);
    bs.put(3, 4);
    bs.put(q.table.length - 1, 6); bs.put(q.longs.length, 4);
    q.longs.forEach(function (v) { bs.put(Math.min(0xffff, Math.round(v / 8)), 16); });
    q.shorts.forEach(function (v) { bs.put(Math.min(0xfff, Math.round(v / 4)), 12); });
    var tw = widthFor(q.table.length - 1);
    bs.put(sp.bursts.length - 1, 6);
    var blw = Math.max(3, widthFor(Math.max.apply(null, sp.bursts.map(function (b) { return b.length; })) - 1));
    bs.put(blw - 3, 2);
    sp.bursts.forEach(function (b) { bs.put(b.length - 1, blw); });
    sp.bursts.forEach(function (b) { b.forEach(function (t) { bs.put(t, tw); }); });
    var bw = widthFor(sp.bursts.length - 1);
    bs.put(seqs.length - 1, 10);
    var slw = Math.max(3, widthFor(Math.max.apply(null, sp.seqB.map(function (s) { return s.length; })) - 1));
    bs.put(slw - 3, 3);
    sp.seqB.forEach(function (s) { bs.put(s.length - 1, slw); });
    sp.seqB.forEach(function (s) { s.forEach(function (b) { bs.put(b, bw); }); });
    var block = bs.bytes(), sw = widthFor(seqs.length - 1), fd = new Bits();
    fdata.forEach(function (d) {
        var mask = (d.once !== undefined ? 4 : 0) | (d.repeat !== undefined ? 2 : 0);
        fd.put(mask, 3);
        if (d.once !== undefined) fd.put(d.once, sw);
        if (d.repeat !== undefined) fd.put(d.repeat, sw);
    });
    var ftab = [sw << 4].concat(fd.bytes(), [0, 0]);
    var L = block.length, head = [];
    for (var i = 0; i < 33; i++) head.push(0);
    head[0] = 1; head[9] = 1; head[16] = 1;
    head[17] = 0; head[18] = 1;                          // entry id 1, offset 0
    head[23] = L >> 8; head[24] = L & 255;
    head[25] = 0xff; head[26] = 0xff;
    head[28] = (L - 5) >> 8; head[29] = (L - 5) & 255;   // 0x26 + X = 33 + L
    var all = head.concat(block, ftab), n = all.length;
    all[1] = (n >>> 24) & 255; all[2] = (n >> 16) & 255; all[3] = (n >> 8) & 255; all[4] = n & 255;
    if (n > MAX_SET) throw new Error('the set is ' + n + ' bytes, a slot holds ' + MAX_SET);
    return { bytes: all, timings: q.table.length, bursts: sp.bursts.length, sequences: seqs.length };
}

// Device ids the firmware accepts for a slot (14 slots).
var DEVICES = [0x12, 0x0e, 0x0c, 0x0b, 0x0a, 0x09, 0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x00];
// payloads after the 0x22 / 0x20 byte the Bluetooth service adds
function uploadPacket(set, device, setId) {
    if (set.length > 255) {                              // the length byte is 8 bits: send in parts
        var out = [];
        for (var i = 0; i < set.length; i += 240) {
            var part = set.slice(i, i + 240);
            out.push([0, 1, device, 0, setId >> 8, setId & 255, i + 240 >= set.length ? 1 : 0, 0, part.length].concat(part));
        }
        return out;
    }
    return [[0, 1, device, 0, setId >> 8, setId & 255, 1, 0, set.length].concat(set)];
}
function transmitPacket(device, fn, action) { return [0x10, device, fn, action]; }

module.exports = { encode: encode, uploadPacket: uploadPacket, transmitPacket: transmitPacket, DEVICES: DEVICES,
    quantize: quantize, widthFor: widthFor, MAX_SET: MAX_SET };
