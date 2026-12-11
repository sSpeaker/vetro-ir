'use strict';
// Decodes received IR timings with every protocol of irp-protocols.js.
// For each protocol the IR stream is walked like a transmission, but durations are taken from the input instead
// of being produced: fixed durations must match, bitspec symbols are recognised, and the bits of each bitfield
// go back into the parameter they came from. A candidate is accepted only when rendering it with the decoded
// parameters gives the received timings again, which checks complements, checksums and definitions.
// Plain ES5.
var irp = require('./irp.js');
var LIST = require('./irp-protocols.js');

var REL_TOL = 0.3, ABS_TOL = 100;

function Unsupported(msg) { this.message = msg; }

// ---- input cursor: walks signed durations; a duration may be taken in parts (biphase signals merge half bits)
function Cursor(sig) { this.s = sig; this.i = 0; this.rem = sig.length ? Math.abs(sig[0]) : 0; this.clean = true; }
Cursor.prototype.copy = function () { var c = new Cursor([]); c.s = this.s; c.i = this.i; c.rem = this.rem; c.clean = this.clean; c.rel = this.rel; c.abs = this.abs; return c; };
Cursor.prototype.near = function (a, b) { return Math.abs(a - b) <= Math.max(this.abs, this.rel * b); };
Cursor.prototype.next = function () { this.i++; this.rem = this.i < this.s.length ? Math.abs(this.s[this.i]) : 0; this.clean = true; };
// Takes a duration (signed microseconds). False when the input does not have it here.
Cursor.prototype.take = function (d) {
    if (!d) return true;
    var us = Math.abs(d), mark = d > 0;
    if (this.i >= this.s.length) return !mark;                 // gaps after the last mark are not captured
    var x = this.s[this.i];
    if ((x > 0) !== mark) {
        if (!mark && this.i === 0 && this.clean) return true;   // a leading gap is idle time before the signal
        return false;
    }
    if (this.near(this.rem, us)) { this.next(); return true; }
    if (this.rem > us) { this.rem -= us; this.clean = false; return true; }
    return false;
};
// An extent or a lead-out: whatever gap is here, or none.
Cursor.prototype.anyGap = function () {
    if (this.i < this.s.length && this.s[this.i] < 0) this.next();
    return true;
};
Cursor.prototype.atEnd = function () {
    if (this.i >= this.s.length) return true;
    return this.i === this.s.length - 1 && this.s[this.i] < 0;
};

// ---- matcher
function Match(proto, entry, sig, phase) {
    this.proto = proto; this.gs = proto.gs; this.phase = phase;
    this.cur = new Cursor(sig);
    this.cur.rel = entry.relTol || REL_TOL; this.cur.abs = entry.absTol || ABS_TOL;
    this.bits = {};              // name -> { bitIndex: 0|1 }
    this.env = new irp.Env(proto, {});
    this.stack = [];             // bitspec levels: { bs, pend: [bitfields] }
    this.alt = phase === 'repeat' ? 1 : 0;
    this.done = false; this.skip = false;
}
Match.prototype.param = function (name) {
    for (var i = 0; i < this.proto.params.length; i++) if (this.proto.params[i].name === name) return this.proto.params[i];
    return null;
};
Match.prototype.isParam = function (name) {
    if (this.proto.defs[name]) return false;
    for (var i = 0; i < this.proto.params.length; i++) if (this.proto.params[i].name === name) return true;
    return false;
};
// Current value of a parameter from the bits found so far (for widths like F:D).
Match.prototype.known = function (name) {
    var b = this.bits[name];
    if (!b) return undefined;
    var v = 0;
    Object.keys(b).forEach(function (k) { v += b[k] * irp.pow2(+k); });
    return v;
};
Match.prototype.evalNum = function (x) {
    var self = this;
    var env = new irp.Env(this.proto, {});
    Object.keys(this.bits).forEach(function (n) { env.v[n] = self.known(n); });
    try { return irp.evalE(x, env); } catch (e) { throw new Unsupported('needs ' + e.message); }
};
// { name, mul, add } when x is NAME, NAME + k, NAME - k, k - NAME or -NAME with NAME a parameter; else null.
function linear(x, m) {
    if (x.e === 'name') return m.isParam(x.v) ? { name: x.v, mul: 1, add: 0 } : null;
    if (x.e === 'un' && x.op === '-') { var a = linear(x.a, m); return a ? { name: a.name, mul: -a.mul, add: -a.add } : null; }
    if (x.e === 'bin' && (x.op === '+' || x.op === '-')) {
        var l = linear(x.a, m), r = linear(x.b, m);
        if (l && x.b.e === 'num') return { name: l.name, mul: l.mul, add: l.add + (x.op === '+' ? x.b.v : -x.b.v) };
        if (r && x.a.e === 'num') return x.op === '+' ? { name: r.name, mul: r.mul, add: r.add + x.a.v } : { name: r.name, mul: -r.mul, add: x.a.v - r.add };
    }
    return null;
}
// Entry durations of a bitspec (signed microseconds), or Unsupported when an entry holds more than durations.
function entryDurations(proto, bs) {
    if (bs.durs) return bs.durs;
    var env = new irp.Env(proto, {});
    bs.durs = bs.entries.map(function (items) {
        return items.map(function (it) {
            if (it.k === 'flash') return irp.durationUs(it, env, proto.gs);
            if (it.k === 'gap') return -irp.durationUs(it, env, proto.gs);
            throw new Unsupported('bitspec entry with ' + it.k);
        });
    });
    return bs.durs;
}
// Reads one symbol of a bitspec; returns its index or -1.
Match.prototype.symbol = function (bs) {
    var durs, best = -1, bestCur = null;
    try { durs = entryDurations(this.proto, bs); } catch (e) { if (e instanceof Unsupported) throw e; throw new Unsupported(e.message); }
    var idle = -1, idleCur = null;
    for (var e = 0; e < durs.length; e++) {
        var c = this.cur.copy(), ok = true;
        for (var k = 0; k < durs[e].length && ok; k++) ok = c.take(durs[e][k]);
        if (!ok) continue;
        if (c.i === this.cur.i && c.rem === this.cur.rem) { if (idle < 0) { idle = e; idleCur = c; } continue; }  // took nothing (leading idle)
        if (c.clean) { best = e; bestCur = c; break; }
        if (best < 0) { best = e; bestCur = c; }
    }
    if (best < 0 && idle >= 0) { best = idle; bestCur = idleCur; }
    if (best >= 0) this.cur = bestCur;
    return best;
};
// Bitfields collected at a level, read from the input when something else comes.
Match.prototype.resolve = function (level) {
    var L = this.stack[level];
    if (!L || !L.pend.length) return true;
    var pend = L.pend; L.pend = [];
    var n = L.bs.n, msb = this.gs.msb, total = 0, i, k;
    var widths = [];
    for (i = 0; i < pend.length; i++) { var w = this.evalNum(pend[i].width); widths.push(w); total += w; }
    if (total % n) throw new Unsupported('bits not a multiple of the symbol size');
    var seq = [];
    for (i = 0; i < total / n; i++) {
        var e = this.symbol(L.bs);
        if (e < 0) return false;
        for (k = 0; k < n; k++) seq.push(Math.floor(e / irp.pow2(msb ? n - 1 - k : k)) % 2);
    }
    var pos = 0;
    for (i = 0; i < pend.length; i++) {
        var bf = pend[i], wd = widths[i], form = [];
        for (k = 0; k < wd; k++) form.push(0);
        for (k = 0; k < wd; k++) form[msb ? wd - 1 - k : k] = seq[pos + k];
        pos += wd;
        if (bf.rev) form.reverse();
        if (bf.inv) form = form.map(function (b) { return 1 - b; });
        var shift = this.evalNum(bf.shift);
        var lin = linear(bf.data, this);
        if (lin && (lin.mul !== 1 || lin.add !== 0)) {
            // a simple expression of one parameter: only whole fields from bit 0 can be solved
            if (shift !== 0) continue;
            var fv = 0;
            for (k = wd - 1; k >= 0; k--) fv = fv * 2 + form[k];
            var span = irp.pow2(wd), ps = this.param(lin.name);
            var sol = null;
            for (var cand = 0; cand < 4 && sol === null; cand++) {             // the field holds the value modulo 2^width
                var val = (fv + cand * span - lin.add) / lin.mul;
                if (val === Math.floor(val) && (!ps || (val >= ps.min && val <= ps.max))) sol = val;
                val = (fv - cand * span - lin.add) / lin.mul;
                if (sol === null && val === Math.floor(val) && (!ps || (val >= ps.min && val <= ps.max))) sol = val;
            }
            if (sol === null) return false;
            var st = this.bits[lin.name] || (this.bits[lin.name] = {});
            for (k = 0; k < 32 && irp.pow2(k) <= Math.max(sol, 1) * 2; k++) {
                var bit = Math.floor(sol / irp.pow2(k)) % 2;
                if (st.hasOwnProperty(k) && st[k] !== bit) return false;
                st[k] = bit;
            }
            continue;
        }
        if (bf.data.e === 'name' && this.isParam(bf.data.v)) {
            var store = this.bits[bf.data.v] || (this.bits[bf.data.v] = {});
            for (k = 0; k < wd; k++) {
                var at = shift + k;
                if (store.hasOwnProperty(at) && store[at] !== form[k]) return false;
                store[at] = form[k];
            }
        } else if (bf.data.e === 'num') {
            for (k = 0; k < wd; k++) if (Math.floor(bf.data.v / irp.pow2(shift + k)) % 2 !== form[k]) return false;
        }
        // anything else (a definition, an expression) is checked by rendering afterwards
    }
    return true;
};
Match.prototype.items = function (items, level) {
    for (var i = 0; i < items.length && !this.done && !this.skip; i++) {
        var it = items[i];
        if (it.k === 'bf') {
            if (it.inf) throw new Unsupported('infinite bitfield');
            this.stack[level].pend.push(it);
            continue;
        }
        if (!this.resolve(level)) return false;
        switch (it.k) {
        case 'flash': if (!this.cur.take(this.durOf(it))) return false; break;
        case 'gap':
            var g = this.durOf(it);
            if (g >= 20000) this.cur.anyGap();                  // a long gap may be cut off or merged with a lead-out
            else if (!this.cur.take(-g)) return false;
            break;
        case 'extent': this.cur.anyGap(); break;
        case 'assign': break;                                   // toggles and the like: the decoded values stand
        case 'var':
            var alt = it.alts[Math.min(this.alt, it.alts.length - 1)];
            if (!alt.length) { this.skip = true; break; }
            if (this.items(alt, level) === false) return false;
            break;
        case 'stream': if (this.stream(it, level) === false) return false; break;
        case 'bss':
            this.stack.push({ bs: it.bitspec, pend: [] });
            if (this.stream(it.stream, this.stack.length - 1) === false) return false;
            if (!this.resolve(this.stack.length - 1)) return false;
            this.stack.pop();
            break;
        }
    }
    if (!this.skip && !this.resolve(level)) return false;
    return true;
};
Match.prototype.durOf = function (it) {
    var self = this;
    var env = new irp.Env(this.proto, {});
    Object.keys(this.bits).forEach(function (n) { env.v[n] = self.known(n); });
    try { return irp.durationUs(it, env, this.gs); } catch (e) { throw new Unsupported('duration needs ' + e.message); }
};
Match.prototype.body = function (s, level) { this.skip = false; var r = this.items(s.items, level); this.skip = false; return r; };
Match.prototype.stream = function (s, level) {
    var rep = s.rep, k;
    if (!rep || !rep.inf) {
        for (k = 0; k < (rep ? rep.min : 1) && !this.done; k++) if (this.body(s, level) === false) return false;
        return true;
    }
    if (this.phase === 'intro' || this.phase === 'full') {
        var times = this.phase === 'full' ? Math.max(1, rep.min) : rep.min;
        for (k = 0; k < times; k++) { this.alt = k ? 1 : 0; if (this.body(s, level) === false) return false; }
        this.done = true;
        return true;
    }
    this.alt = 1;
    var r = this.body(s, level);
    this.done = true;
    return r;
};
Match.prototype.run = function () {
    this.stack.push({ bs: this.proto.top.bitspec, pend: [] });
    var ok;
    if (this.phase === 'repeat') {
        if (!this.proto.repeat) return false;
        ok = this.stream(this.proto.repeat, 0);
    } else ok = this.stream(this.proto.top.stream, 0);
    if (ok === false || !this.resolve(0)) return false;
    return this.cur.atEnd() && this.cur.clean;
};

// ---- decoding
var prepared = null;
function prepare() {
    if (prepared) return prepared;
    prepared = [];
    LIST.forEach(function (entry) {
        if (entry.decodable === false) return;
        var proto;
        try { proto = irp.parse(entry.irp); } catch (e) { return; }
        if (proto.params.some(function (p) { return p.free; })) return;
        // Whether the signal has an intro of its own: if not (a protocol that is all (...)*), a frame matched as
        // the repeat part is an ordinary frame, not a ditto.
        var given = {}, intro = true;
        proto.params.forEach(function (ps) { if (!ps.dflt) given[ps.name] = ps.min; });
        try { intro = irp.render(entry.irp, given).intro.length > 0; } catch (e) { intro = true; }
        prepared.push({ entry: entry, proto: proto, hasIntro: intro });
    });
    return prepared;
}
function signed(raw) { return raw.map(function (v, i) { return i % 2 ? -Math.abs(v) : Math.abs(v); }); }

// Renders the same part with the decoded values and compares (the last gap and leading idle are ignored).
function verify(p, phase, params, sig, rel, abs) {
    var r;
    try { r = irp.render(p.entry.irp, params); } catch (e) { return false; }
    var want = phase === 'repeat' ? r.repeat : phase === 'full' ? joinParts(r.intro, r.repeat) : r.intro;
    if (!want.length) return false;
    var w = want.slice(), g = sig.map(Math.abs);
    if (w.length % 2 === 0) w.pop();
    if (g.length % 2 === 0) g.pop();
    if (w.length !== g.length) return false;
    for (var i = 0; i < w.length - 1; i++) if (Math.abs(w[i] - g[i]) > Math.max(abs, rel * w[i])) return false;
    return Math.abs(w[w.length - 1] - g[g.length - 1]) <= Math.max(abs, rel * w[w.length - 1]);
}
function joinParts(a, b) {
    var x = a.slice();
    if (x.length % 2) x.push(0);
    if (x.length && b.length && !x[x.length - 1]) { x.pop(); x[x.length - 1] += 0; }
    return x.concat(b).filter(function (v) { return v > 0; });
}
function tryOne(p, sig, phase) {
    var m = new Match(p.proto, p.entry, sig, phase);
    try { if (!m.run()) return null; } catch (e) { if (e instanceof Unsupported) return null; return null; }
    var params = {}, missing = false;
    var env = new irp.Env(p.proto, {});
    p.proto.params.forEach(function (ps) {
        var v = m.known(ps.name);
        if (v === undefined) {
            if (ps.dflt) { try { v = irp.evalE(ps.dflt, env); } catch (e) { missing = true; return; } }
            else { missing = true; v = 0; }
        }
        if (v < ps.min || v > ps.max) missing = true;
        params[ps.name] = v;
        env.v[ps.name] = v;
    });
    if (missing && (phase !== 'repeat' || !p.hasIntro)) return null;
    if (!verify(p, phase, params, sig, m.cur.rel, m.cur.abs)) return null;
    var shown = {};
    if (phase !== 'repeat' || !missing) p.proto.params.forEach(function (ps) { if (m.known(ps.name) !== undefined || ps.dflt) shown[ps.name] = params[ps.name]; });
    return { name: p.entry.name, params: shown, repeat: phase === 'repeat' && p.hasIntro, freq: Math.round(p.proto.gs.freq) };
}
function preferred(winner, loser) {
    var list = winner.entry.preferOver || [];
    for (var i = 0; i < list.length; i++) {
        var spec = list[i], cond = null, name = spec, semi = spec.lastIndexOf(';');
        if (semi >= 0) { cond = spec.slice(0, semi).trim(); name = spec.slice(semi + 1).trim(); }
        name = name.replace(/\{\d+\}$/, '');
        if (name !== loser.entry.name) continue;
        if (!cond) return true;
        try { if (irp.evalExpr(cond, new irp.Env(winner.proto, winner.result.params))) return true; }
        catch (e) { /* a condition we cannot evaluate: do not prefer */ }
    }
    return false;
}
// raw: positive durations, mark first -> [{ name, params, repeat, freq }], best first
function decode(raw) {
    if (!raw || raw.length < 3) return [];
    var sig = signed(raw), found = [];
    prepare().forEach(function (p) {
        var r = tryOne(p, sig, 'intro');
        if (!r && p.proto.repeat) r = tryOne(p, sig, 'full');
        if (!r && p.proto.repeat) r = tryOne(p, sig, 'repeat');
        if (r) found.push({ entry: p.entry, proto: p.proto, result: r });
    });
    var keep = found.filter(function (f) {
        return !found.some(function (g) { return g !== f && preferred(g, f); });
    });
    keep.sort(function (a, b) {
        if (a.result.repeat !== b.result.repeat) return a.result.repeat ? 1 : -1;
        return (a.entry.decodeOnly ? 1 : 0) - (b.entry.decodeOnly ? 1 : 0);
    });
    return keep.map(function (f) { return f.result; });
}

module.exports = { decode: decode, prepare: prepare, _Match: Match, _signed: signed };
