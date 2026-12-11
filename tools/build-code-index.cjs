// Builds the "which devices send this code" index for the Shard's log search.
// node tools/build-code-index.cjs <harmony dir> <Flipper-IRDB checkout> <irdb checkout> <out dir> [xiaomi.jsonl]
//   <harmony dir>: codesets.jsonl ([hash, [[name, protocol, pronto]...]] per line) and devices.tsv (id, hash, path),
//   streamed out of the Harmony archive tarball by `tools/extract-harmony-codesets.py`.
// Every code is decoded by the Shard's own decoder (ir/irp-decode.js), the same one that names what the TV hears,
// so a key found in the log matches a key here. Key = protocol + every parameter except F (function) and T (toggle).
// Output (text, for the TV):
//   code-index.tsv  sorted lines "<key>\t<ref>\t<F,F,...>"   ref: h<n> Harmony code set, f<n> Flipper file, i<n> irdb file,
//                   x<n> Xiaomi code set (tools/build-xiaomi-pack.cjs)
//   code-refs.tsv   "h\t<n>\t<device id> <device id>..." | "f\t<n>\t<path>" | "i\t<n>\tirdb:<path>"
'use strict';
var fs = require('fs'), path = require('path'), readline = require('readline');
var R = path.join(__dirname, '../ir/');
var ir = require(R + 'protocols.js'), dec = require(R + 'irp-decode.js'), irp = require(R + 'irp.js'),
    flipper = require(R + 'flipper.js'), irdb = require(R + 'irdb.js'), list = require(R + 'irp-protocols.js');
var HM = process.argv[2], FL = process.argv[3], IRDB = process.argv[4], OUT = process.argv[5], XI = process.argv[6];

function firstFrame(raw) {           // as the log splits what the TV hears: at a space of 10 ms or more
    for (var i = 1; i < raw.length; i += 2) if (raw[i] >= 10000) return raw.slice(0, i);
    return raw.length % 2 ? raw : raw.slice(0, -1);
}
function keyOf(r) {
    var ks = Object.keys(r.params).filter(function (k) { return k !== 'F' && k !== 'T'; }).sort();
    return r.name + ks.map(function (k) { return ' ' + k + '=' + r.params[k]; }).join('');
}
var cache = new Map(), stats = { decodes: 0, none: 0 };
function canon(raw) {                 // -> {key, F} or null
    var id = raw.join(','), hit = cache.get(id);
    if (hit !== undefined) return hit;
    stats.decodes++;
    var d = null;
    try { d = dec.decode(firstFrame(raw)).filter(function (x) { return !x.repeat; })[0] || null; } catch (e) { d = null; }
    var v = d ? { key: keyOf(d), F: d.params.F } : null;
    if (!v) stats.none++;
    cache.set(id, v);
    return v;
}
var byName = {}; list.forEach(function (p) { byName[p.name] = p; });
function render(code) {
    if (code.proto === 'RAW') return code.raw;
    var r = irp.render(byName[code.irp].irp, code.params), f = r.intro.length ? r.intro : r.repeat;
    return f;
}
var rows = new Map();                 // key -> Map(ref -> Set(F))
function put(v, ref) {
    if (!v) return;
    var m = rows.get(v.key); if (!m) rows.set(v.key, m = new Map());
    var s = m.get(ref); if (!s) m.set(ref, s = new Set());
    if (v.F !== undefined) s.add(v.F);
}
var refs = [];

function walk(d, ext, out) {
    fs.readdirSync(d).forEach(function (n) {
        if (n === '.git') return;
        var p = path.join(d, n);
        if (fs.statSync(p).isDirectory()) walk(p, ext, out); else if (ext.test(n)) out.push(p);
    });
    return out;
}
async function main() {
    var t0 = Date.now();
    // Harmony: code sets
    var hIdx = new Map(), n = 0;
    var rl = readline.createInterface({ input: fs.createReadStream(path.join(HM, 'codesets.jsonl')), crlfDelay: Infinity });
    for await (var line of rl) {
        if (!line) continue;
        var cs = JSON.parse(line), ref = 'h' + n;
        hIdx.set(cs[0], n); n++;
        cs[1].forEach(function (c) {
            if (!c[2]) return;
            var p = ir.parseRaw(c[2]);
            if (p && p.raw && p.raw.length >= 3) put(canon(p.raw), ref);
        });
        if (n % 5000 === 0) console.log('harmony', n, stats, Math.round((Date.now() - t0) / 1000) + 's');
    }
    var devs = new Array(n).fill(null).map(function () { return []; });
    fs.readFileSync(path.join(HM, 'devices.tsv'), 'utf8').split('\n').forEach(function (l) {
        var f = l.split('\t'); if (f.length < 2 || !f[0]) return;
        var k = hIdx.get(f[1]); if (k !== undefined) devs[k].push(f[0]);
    });
    devs.forEach(function (d, k) { refs.push('h\t' + k + '\t' + d.join(' ')); });
    console.log('harmony done', n, 'code sets', stats);
    // Flipper-IRDB (the Shard leaves out _Converted_/CSV: broken irdb conversions)
    var ff = walk(FL, /\.ir$/, []).filter(function (f) { return path.relative(FL, f).indexOf('_Converted_/CSV/') !== 0; });
    ff.forEach(function (f, k) {
        var ref = 'f' + k;
        refs.push('f\t' + k + '\t' + path.relative(FL, f).split(path.sep).join('/'));
        var bs; try { bs = flipper.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return; }
        bs.forEach(function (b) {
            var r = flipper.toCode(b); if (r.error) return;
            try { put(canon(render(r.code)), ref); } catch (e) { /* not renderable */ }
        });
    });
    console.log('flipper done', ff.length, stats);
    // irdb
    var fi = walk(path.join(IRDB, 'codes'), /\.csv$/, []);
    fi.forEach(function (f, k) {
        var ref = 'i' + k;
        refs.push('i\t' + k + '\tirdb:' + path.relative(IRDB, f).split(path.sep).join('/'));
        irdb.parse(fs.readFileSync(f, 'utf8')).forEach(function (b) {
            if (b.error) return;
            try { put(canon(render(b.code)), ref); } catch (e) { /* not renderable */ }
        });
    });
    console.log('irdb done', fi.length, stats);
    // Xiaomi: raw captures, one line per code set
    if (XI) {
        var xn = 0, rlx = readline.createInterface({ input: fs.createReadStream(XI), crlfDelay: Infinity });
        for await (var xl of rlx) {
            if (!xl) continue;
            var x = JSON.parse(xl), ref = 'x' + xn;
            refs.push('x\t' + xn + '\txiaomi:' + x.t + '/' + x.b + '/' + x.id);
            Object.keys(x.k).forEach(function (name) { put(canon(x.k[name]), ref); });
            xn++;
        }
        console.log('xiaomi done', xn, stats);
    }
    var keys = Array.from(rows.keys()).sort(), out = [];
    keys.forEach(function (key) {
        rows.get(key).forEach(function (s, ref) {
            out.push(key + '\t' + ref + '\t' + Array.from(s).sort(function (a, b) { return a - b; }).join(','));
        });
    });
    fs.writeFileSync(path.join(OUT, 'code-index.tsv'), out.join('\n') + '\n');
    fs.writeFileSync(path.join(OUT, 'code-refs.tsv'), refs.join('\n') + '\n');
    console.log('done', keys.length, 'keys', out.length, 'lines', stats, Math.round((Date.now() - t0) / 1000) + 's');
}
main();
