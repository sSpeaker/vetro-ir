'use strict';
// IRP notation engine: parse an IRP protocol, render parameters to timings, decode timings to parameters.
// Written from the IRP specification (Graham Dixon, "IRP Spec v0.02") and the IRP grammar of IrpTransmogrifier;
// no code was copied. The protocol definitions come from IrpProtocols.xml (see irp-protocols.js).
// Plain ES5: Vetro's host runs on old Node versions.
//
// Timings everywhere are microseconds. Rendered and decoded signals are lists of positive durations,
// mark first (mark, space, mark, ...), like the rest of the Shard.

// ---------------------------------------------------------------- tokenizer
var NAMED = { UINT8_MAX: 255, UINT16_MAX: 65535, UINT24_MAX: 16777215, UINT32_MAX: 4294967295, UINT64_MAX: 9007199254740991 };
var OPS = ['**', '<<', '>>', '<=', '>=', '==', '!=', '&&', '||', '::', '..'];

function tokenize(s) {
    var out = [], i = 0, n = s.length, ws = true;
    while (i < n) {
        var c = s.charAt(i);
        if (/\s/.test(c)) { i++; ws = true; continue; }
        if (s.substr(i, 2) === '/*') { var e = s.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; ws = true; continue; }
        if (s.substr(i, 2) === '//') { while (i < n && s.charAt(i) !== '\n') i++; ws = true; continue; }
        var m, rest = s.slice(i), tok = null;
        if ((m = /^0x[0-9a-fA-F]+/.exec(rest))) tok = { t: 'num', v: parseInt(m[0].slice(2), 16) };
        else if ((m = /^0b[01]+/.exec(rest))) tok = { t: 'num', v: parseInt(m[0].slice(2), 2) };
        else if ((m = /^(\d+\.\d+|\.\d+|\d+)/.exec(rest))) tok = { t: 'num', v: parseFloat(m[0]) };
        else if ((m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest))) tok = NAMED.hasOwnProperty(m[0]) ? { t: 'num', v: NAMED[m[0]] } : { t: 'name', v: m[0] };
        else {
            var two = s.substr(i, 2);
            m = [OPS.indexOf(two) >= 0 ? two : c];
            tok = { t: 'op', v: m[0] };
        }
        tok.adj = !ws;               // no whitespace before it: 38.4k, 4500u, -13.8m
        out.push(tok);
        i += m[0].length;
        ws = false;
    }
    out.push({ t: 'end', v: '', adj: false });
    return out;
}

// ---------------------------------------------------------------- parser
function Parser(text) { this.tk = tokenize(text); this.p = 0; this.noColon = 0; this.inBits = 0; }
Parser.prototype.peek = function (k) { return this.tk[Math.min(this.p + (k || 0), this.tk.length - 1)]; };
Parser.prototype.next = function () { return this.tk[this.p++]; };
Parser.prototype.is = function (v, k) { var t = this.peek(k); return t.t === 'op' && t.v === v; };
Parser.prototype.accept = function (v) { if (this.is(v)) { this.p++; return true; } return false; };
Parser.prototype.expect = function (v) {
    if (!this.accept(v)) throw new Error('expected "' + v + '" at token ' + this.p + ' (' + this.peek().v + ')');
};
Parser.prototype.fail = function (what) { throw new Error(what + ' at token ' + this.p + ' (' + this.peek().v + ')'); };

Parser.prototype.protocol = function () {
    var gs = this.generalspec();
    var bs = this.bitspec();
    var st = this.irstream();
    var defs = {};
    while (this.is('{')) this.definitions(defs);
    var params = this.is('[') ? this.paramspecs() : [];
    while (this.is('{')) this.definitions(defs);
    if (this.peek().t !== 'end') this.fail('unexpected text');
    return { gs: gs, top: { k: 'bss', bitspec: bs, stream: st }, defs: defs, params: params };
};
Parser.prototype.generalspec = function () {
    var g = { freq: 38000, unit: 1, msb: false, duty: null, unitP: null };
    this.expect('{');
    while (!this.is('}')) {
        var t = this.next();
        if (t.t === 'name' && (t.v === 'msb' || t.v === 'lsb')) g.msb = t.v === 'msb';
        else if (t.t === 'num') {
            var suf = this.peek();
            if (suf.t === 'name' && suf.adj && suf.v === 'k') { this.next(); g.freq = t.v * 1000; }
            else if (suf.t === 'op' && suf.v === '%') { this.next(); g.duty = t.v; }
            else if (suf.t === 'name' && suf.adj && suf.v === 'p') { this.next(); g.unitP = t.v; }
            else { if (suf.t === 'name' && suf.adj && suf.v === 'u') this.next(); g.unit = t.v; }
        } else this.fail('bad general spec item');
        if (!this.accept(',')) break;
    }
    this.expect('}');
    if (g.unitP !== null) g.unit = g.unitP * 1000000 / g.freq;
    return g;
};
Parser.prototype.bitspec = function () {
    this.expect('<');
    this.inBits++;                       // inside a bitspec, '|' and '>' end an expression (outside parentheses)
    var entries = [this.bare(['|', '>'])];
    while (this.accept('|')) entries.push(this.bare(['|', '>']));
    this.inBits--;
    this.expect('>');
    var n = 1;
    while ((1 << n) < entries.length) n++;
    return { entries: entries, n: n };
};
// Items up to (not including) one of the stop operators.
Parser.prototype.bare = function (stops) {
    var items = [];
    var self = this;
    function atStop() { return stops.some(function (s) { return self.is(s); }) || self.peek().t === 'end'; }
    if (atStop()) return items;
    items.push(this.item());
    while (this.accept(',')) items.push(this.item());
    if (!atStop()) this.fail('expected ' + stops.join(' or '));
    return items;
};
Parser.prototype.irstream = function () {
    this.expect('(');
    var items = this.bare([')']);
    this.expect(')');
    var rep = null;
    if (this.accept('*')) rep = { min: 0, inf: true };
    else if (this.accept('+')) rep = { min: 1, inf: true };
    else if (this.peek().t === 'num' && this.peek().adj) {
        rep = { min: this.next().v, inf: false };
        if (this.accept('+')) rep.inf = true;
    }
    return { k: 'stream', items: items, rep: rep };
};
Parser.prototype.item = function () {
    var t = this.peek(), t1 = this.peek(1);
    if (this.is('[')) return this.variation();
    if (this.is('<')) { var bs = this.bitspec(); return { k: 'bss', bitspec: bs, stream: this.irstream() }; }
    if (this.is('(')) {
        var save = this.p;
        try { var bf = this.bitfield(); if (bf) return bf; } catch (e) { /* not a bitfield */ }
        this.p = save;
        return this.irstream();
    }
    if (this.is('~')) return this.bitfield();
    if (this.is('-')) { this.next(); return this.duration('gap'); }
    if (this.is('^')) { this.next(); return this.duration('extent'); }
    if (t.t === 'name' && t1.t === 'op' && t1.v === '=') {
        this.next(); this.next();
        return { k: 'assign', name: t.v, expr: this.expr() };
    }
    if ((t.t === 'name' || t.t === 'num') && t1.t === 'op' && (t1.v === ':' || t1.v === '::')) return this.bitfield();
    if (t.t === 'name' || t.t === 'num') return this.duration('flash');
    this.fail('unexpected item');
};
Parser.prototype.duration = function (kind) {
    var t = this.next(), v;
    if (t.t === 'num') v = { e: 'num', v: t.v };
    else if (t.t === 'name') v = { e: 'name', v: t.v };
    else this.fail('expected a duration');
    var unit = null, s = this.peek();
    if (s.t === 'name' && s.adj && (s.v === 'm' || s.v === 'u' || s.v === 'p')) { this.next(); unit = s.v; }
    return { k: kind, val: v, unit: unit };
};
Parser.prototype.variation = function () {
    var alts = [];
    while (this.is('[')) { this.next(); alts.push(this.bare([']'])); this.expect(']'); }
    if (alts.length < 2) this.fail('a variation needs 2 or 3 alternatives');
    return { k: 'var', alts: alts };
};
Parser.prototype.primary = function () {
    var t = this.peek();
    if (t.t === 'num') { this.next(); return { e: 'num', v: t.v }; }
    if (t.t === 'name') { this.next(); return { e: 'name', v: t.v }; }
    if (this.is('(')) {
        this.next();
        var keep = this.noColon, keepBits = this.inBits; this.noColon = 0; this.inBits = 0;
        var x = this.expr();
        this.noColon = keep; this.inBits = keepBits;
        this.expect(')');
        return x;
    }
    this.fail('expected a value');
};
// A bitfield in an IR stream, or null when what follows is not one.
Parser.prototype.bitfield = function () {
    var inv = this.accept('~');
    var data = this.primary();
    if (this.accept('::')) return { k: 'bf', inv: inv, data: data, width: null, rev: false, shift: this.primary(), inf: true };
    if (!this.accept(':')) { if (inv) this.fail('expected ":"'); return null; }
    var rev = this.accept('-');
    var width = this.primary();
    var shift = this.accept(':') ? this.primary() : { e: 'num', v: 0 };
    return { k: 'bf', inv: inv, data: data, width: width, rev: rev, shift: shift, inf: false };
};

// Expressions: precedence climbing over the grammar's operator table.
var BIN = [['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<=', '>=', '<', '>'], ['<<', '>>'], ['+', '-'], ['*', '/', '%']];
Parser.prototype.expr = function () {
    var c = this.binary(0);
    if (this.accept('?')) {
        this.noColon++;
        var a = this.expr();
        this.noColon--;
        this.expect(':');
        var b = this.expr();
        return { e: 'tern', c: c, a: a, b: b };
    }
    return c;
};
Parser.prototype.binary = function (lvl) {
    if (lvl >= BIN.length) return this.power();
    var a = this.binary(lvl + 1);
    for (;;) {
        var op = null, ops = BIN[lvl];
        for (var i = 0; i < ops.length; i++) if (this.is(ops[i])) { op = ops[i]; break; }
        if (!op || (this.inBits && (op === '|' || op === '>'))) return a;
        this.next();
        a = { e: 'bin', op: op, a: a, b: this.binary(lvl + 1) };
    }
};
Parser.prototype.power = function () {
    var a = this.unary();
    if (this.accept('**')) return { e: 'bin', op: '**', a: a, b: this.power() };
    return a;
};
Parser.prototype.unary = function () {
    var t = this.peek();
    if (t.t === 'op' && (t.v === '~' || t.v === '!' || t.v === '-' || t.v === '#')) {
        // "~D:8" inside an expression is a complemented bitfield, not "~(D:8)"; both give the same value.
        this.next();
        return { e: 'un', op: t.v, a: this.unary() };
    }
    var p = this.primary();
    if (!this.noColon && this.is('::')) { this.next(); return { e: 'bf', bf: { inv: false, data: p, width: null, rev: false, shift: this.primary(), inf: true } }; }
    if (!this.noColon && this.is(':')) {
        this.next();
        var rev = this.accept('-'), width = this.primary();
        var shift = this.accept(':') ? this.primary() : { e: 'num', v: 0 };
        return { e: 'bf', bf: { inv: false, data: p, width: width, rev: rev, shift: shift, inf: false } };
    }
    return p;
};
Parser.prototype.definitions = function (defs) {
    this.expect('{');
    while (!this.is('}')) {
        var t = this.next();
        if (t.t !== 'name') this.fail('expected a name');
        this.expect('=');
        defs[t.v] = this.expr();
        if (!this.accept(',')) break;
    }
    this.expect('}');
};
Parser.prototype.paramspecs = function () {
    var out = [];
    this.expect('[');
    while (!this.is(']')) {
        var t = this.next();
        if (t.t !== 'name') this.fail('expected a parameter name');
        var persist = this.accept('@');
        this.expect(':');
        var lo = this.next(); this.expect('..'); var hi = this.next();
        if (lo.t !== 'num' || hi.t !== 'num') this.fail('expected a range');
        var dflt = this.accept('=') ? this.expr() : null;
        out.push({ name: t.v, min: lo.v, max: hi.v, dflt: dflt, persist: persist });
        if (!this.accept(',')) break;
    }
    this.expect(']');
    return out;
};

// ---------------------------------------------------------------- arithmetic on integers up to 2^53
var P32 = 4294967296;
function pow2(n) { return Math.pow(2, n); }
function trunc(x) { return x < 0 ? Math.ceil(x) : Math.floor(x); }
function bitOf(a, i) { var q = Math.floor(a / pow2(i)); return ((q % 2) + 2) % 2; }
function bitwise(a, b, f) {
    if (a < 0 || b < 0 || a >= P32 * 2097152 || b >= P32 * 2097152) return f(a | 0, b | 0) | 0;   // rare: fall back to 32 bits
    var ah = Math.floor(a / P32), al = a % P32, bh = Math.floor(b / P32), bl = b % P32;
    return (f(ah, bh) >>> 0) * P32 + (f(al, bl) >>> 0);
}
function popcount(a) { var n = 0; if (a < 0) a = (a | 0) >>> 0; while (a > 0) { n += a % 2; a = Math.floor(a / 2); } return n; }

// The binary form of a bitfield as a list of bits, least significant first.
function formBits(a, width, shift, inv, rev) {
    var b = [];
    for (var k = 0; k < width; k++) { var x = bitOf(a, shift + k); b.push(inv ? 1 - x : x); }
    if (rev) b.reverse();
    return b;
}
function formValue(b) { var v = 0; for (var k = b.length - 1; k >= 0; k--) v = v * 2 + b[k]; return v; }

// ---------------------------------------------------------------- evaluation
function Env(proto, values) {
    this.proto = proto;
    this.v = {};
    for (var k in values) if (values.hasOwnProperty(k)) this.v[k] = values[k];
    this.busy = {};
}
Env.prototype.copy = function () { var e = new Env(this.proto, this.v); return e; };
Env.prototype.get = function (name) {
    if (this.v.hasOwnProperty(name)) return this.v[name];
    var d = this.proto.defs[name];
    if (d) {
        if (this.busy[name]) throw new Error('definition of ' + name + ' refers to itself');
        this.busy[name] = true;
        try { return evalE(d, this); } finally { this.busy[name] = false; }
    }
    throw new Error('no value for ' + name);
};
Env.prototype.has = function (name) { return this.v.hasOwnProperty(name) || !!this.proto.defs[name]; };

function bfValue(bf, env) {
    var a = evalE(bf.data, env), shift = evalE(bf.shift, env);
    if (bf.inf) { var v = Math.floor(a / pow2(shift)); return bf.inv ? -v - 1 : v; }
    return formValue(formBits(a, evalE(bf.width, env), shift, bf.inv, bf.rev));
}
function evalE(x, env) {
    switch (x.e) {
    case 'num': return x.v;
    case 'name': return env.get(x.v);
    case 'bf': return bfValue(x.bf, env);
    case 'tern': return evalE(x.c, env) ? evalE(x.a, env) : evalE(x.b, env);
    case 'un':
        var u = evalE(x.a, env);
        if (x.op === '-') return -u;
        if (x.op === '~') return -u - 1;
        if (x.op === '!') return u ? 0 : 1;
        return popcount(u);
    case 'bin':
        var a = evalE(x.a, env);
        if (x.op === '&&') return a && evalE(x.b, env) ? 1 : 0;
        if (x.op === '||') return a || evalE(x.b, env) ? 1 : 0;
        var b = evalE(x.b, env);
        switch (x.op) {
        case '+': return a + b; case '-': return a - b; case '*': return a * b;
        case '/': if (!b) throw new Error('division by zero'); return trunc(a / b);
        case '%': if (!b) throw new Error('division by zero'); return a - b * trunc(a / b);
        case '**': return Math.pow(a, b);
        case '<<': return a * pow2(b); case '>>': return Math.floor(a / pow2(b));
        case '<': return a < b ? 1 : 0; case '>': return a > b ? 1 : 0;
        case '<=': return a <= b ? 1 : 0; case '>=': return a >= b ? 1 : 0;
        case '==': return a === b ? 1 : 0; case '!=': return a !== b ? 1 : 0;
        case '&': return bitwise(a, b, function (p, q) { return p & q; });
        case '|': return bitwise(a, b, function (p, q) { return p | q; });
        case '^': return bitwise(a, b, function (p, q) { return p ^ q; });
        }
    }
    throw new Error('bad expression');
}
function durationUs(d, env, gs) {
    var v = evalE(d.val, env);
    if (d.unit === 'u') return v;
    if (d.unit === 'm') return v * 1000;
    if (d.unit === 'p') return v * 1000000 / gs.freq;
    return v * gs.unit;
}

// ---------------------------------------------------------------- rendering
// Runs the IR stream with an environment. Phases: 'intro' stops at the infinite repeat after its minimum count,
// 'repeat' runs only that repeat's body once, 'ending' runs what follows it (and a third variation alternative).
function Run(proto, env, phase) {
    this.proto = proto; this.gs = proto.gs; this.env = env; this.phase = phase;
    this.out = [];               // signed durations
    this.time = 0;
    this.stack = [];             // bitspec levels: { bs, buf: [] }
    this.done = false;           // intro: reached the infinite repeat
    this.passed = false;         // ending: the infinite repeat has been passed
    this.alt = phase === 'intro' ? 0 : phase === 'repeat' ? 1 : 2;
    this.skipRest = false;       // an empty variation alternative: skip the rest of the stream
}
Run.prototype.emit = function (us) {
    if (this.phase === 'ending' && !this.passed) return;
    if (us === 0 || isNaN(us)) return;
    this.out.push(us);
    this.time += Math.abs(us);
};
Run.prototype.silent = function () { return this.phase === 'ending' && !this.passed; };
Run.prototype.flush = function (level) {
    var L = this.stack[level];
    if (!L || !L.buf.length) return;
    var bits = L.buf; L.buf = [];
    var n = L.bs.n, msb = this.gs.msb;
    while (bits.length % n) bits.push(0);
    for (var i = 0; i < bits.length; i += n) {
        var idx = 0;
        for (var k = 0; k < n; k++) idx += bits[i + k] * pow2(msb ? n - 1 - k : k);
        var entry = L.bs.entries[idx];
        if (!entry) throw new Error('bitspec has no entry for ' + idx);
        this.items(entry, level - 1, null);
    }
    this.flush(level - 1);
};
Run.prototype.bits = function (bf, level) {
    var env = this.env, width = evalE(bf.width, env);
    var form = formBits(evalE(bf.data, env), width, evalE(bf.shift, env), bf.inv, bf.rev);
    var L = this.stack[level];
    if (!L) throw new Error('a bitfield outside any bitspec');
    for (var k = 0; k < width; k++) L.buf.push(form[this.gs.msb ? width - 1 - k : k]);
};
// Items of a bare IR stream at bitspec level 'level'. 'start' is the time the enclosing stream started.
Run.prototype.items = function (items, level, st) {
    for (var i = 0; i < items.length && !this.done && !this.skipRest; i++) {
        var it = items[i];
        if (it.k === 'bf') {
            if (it.inf) throw new Error('an infinite bitfield in an IR stream');
            if (!this.silent()) this.bits(it, level);
            continue;
        }
        this.flush(level);
        switch (it.k) {
        case 'flash': this.emit(durationUs(it, this.env, this.gs)); break;
        case 'gap': this.emit(-durationUs(it, this.env, this.gs)); break;
        case 'extent':
            var ext = durationUs(it, this.env, this.gs);
            if (st) { this.emit(-Math.max(0, st.t0 + ext - this.time)); st.t0 = this.time; }
            else this.emit(-ext);
            break;
        case 'assign': if (!this.silent()) this.env.v[it.name] = evalE(it.expr, this.env); break;
        case 'var':
            var alt = it.alts[Math.min(this.alt, it.alts.length - 1)];
            if (this.alt === 2 && it.alts.length < 3) alt = it.alts[1];
            if (!alt.length) { this.skipRest = true; break; }
            this.items(alt, level, st);
            break;
        case 'stream': this.stream(it, level); break;
        case 'bss':
            this.stack.push({ bs: it.bitspec, buf: [] });
            this.stream(it.stream, this.stack.length - 1);
            this.flush(this.stack.length - 1);
            this.stack.pop();
            break;
        }
    }
    if (!this.skipRest) this.flush(level);
};
Run.prototype.body = function (s, level) {
    var st = { t0: this.time };
    this.skipRest = false;
    this.items(s.items, level, st);
    this.skipRest = false;
};
Run.prototype.stream = function (s, level) {
    var rep = s.rep;
    if (!rep || !rep.inf) { for (var r = 0; r < (rep ? rep.min : 1) && !this.done; r++) this.body(s, level); return; }
    if (this.phase === 'intro') {
        for (var k = 0; k < rep.min; k++) { this.alt = k === 0 ? 0 : 1; this.body(s, level); }
        this.done = true;
        return;
    }
    if (this.phase === 'repeat') { this.alt = 1; this.body(s, level); this.done = true; return; }
    // ending: run the body with the third alternative if there is one, then what follows
    this.passed = true;
    if (hasThird(s)) { this.alt = 2; this.body(s, level); }
};
function hasThird(s) {
    var found = false;
    (function walk(items) {
        items.forEach(function (it) {
            if (it.k === 'var' && it.alts.length === 3) found = true;
            if (it.k === 'stream') walk(it.items);
            if (it.k === 'bss') walk(it.stream.items);
        });
    })(s.items);
    return found;
}
// The infinite repeat stream (the one with * or +), or null.
function findRepeat(node) {
    var hit = null;
    (function walk(n) {
        if (hit || !n) return;
        if (n.k === 'bss') return walk(n.stream);
        if (n.k === 'stream') {
            if (n.rep && n.rep.inf) { hit = n; return; }
            n.items.forEach(walk);
        }
        if (n.k === 'var') n.alts.forEach(function (a) { a.forEach(walk); });
    })(node);
    return hit;
}

// Merge equal-sign neighbours; drop a leading gap. Returns signed durations.
function normalize(seq) {
    var out = [];
    seq.forEach(function (d) {
        if (!d) return;
        if (out.length && (out[out.length - 1] > 0) === (d > 0)) out[out.length - 1] += d;
        else out.push(d);
    });
    while (out.length && out[0] < 0) out.shift();
    return out.map(function (d) { return Math.round(d); });
}

// ---------------------------------------------------------------- protocols
var cache = {};
function parse(irp) {
    if (cache[irp]) return cache[irp];
    var p = new Parser(irp).protocol();
    p.repeat = findRepeat(p.top.stream);
    addFreeNames(p);
    cache[irp] = p;
    return p;
}
// Names the IRP uses but neither declares nor defines nor assigns (a few protocols have no parameter specs):
// they become parameters without a known range.
function addFreeNames(p) {
    var known = {}, used = [];
    p.params.forEach(function (ps) { known[ps.name] = 1; });
    Object.keys(p.defs).forEach(function (k) { known[k] = 1; });
    function expr(x) {
        if (!x) return;
        if (x.e === 'name') { if (used.indexOf(x.v) < 0) used.push(x.v); }
        else if (x.e === 'bf') bf(x.bf);
        else if (x.e === 'un') expr(x.a);
        else if (x.e === 'bin') { expr(x.a); expr(x.b); }
        else if (x.e === 'tern') { expr(x.c); expr(x.a); expr(x.b); }
    }
    function bf(b) { expr(b.data); expr(b.width); expr(b.shift); }
    function items(list) {
        list.forEach(function (it) {
            if (it.k === 'bf') bf(it);
            else if (it.k === 'flash' || it.k === 'gap' || it.k === 'extent') expr(it.val);
            else if (it.k === 'assign') { known[it.name] = 1; expr(it.expr); }
            else if (it.k === 'var') it.alts.forEach(items);
            else if (it.k === 'stream') items(it.items);
            else if (it.k === 'bss') { it.bitspec.entries.forEach(items); items(it.stream.items); }
        });
    }
    p.top.bitspec.entries.forEach(items);
    items(p.top.stream.items);
    Object.keys(p.defs).forEach(function (k) { expr(p.defs[k]); });
    used.forEach(function (name) { if (!known[name]) p.params.push({ name: name, min: 0, max: 4294967295, dflt: null, persist: false, free: true }); });
}
// Parameter values with defaults filled in and ranges checked. Throws on a missing or out-of-range value.
function values(proto, given) {
    var env = new Env(proto, {});
    proto.params.forEach(function (ps) {
        var v = given && given[ps.name];
        if (v === undefined || v === null || v === '') {
            if (ps.dflt) v = evalE(ps.dflt, env);
            else throw new Error(ps.name + ' is required');
        }
        v = Math.round(+v);
        if (isNaN(v) || v < ps.min || v > ps.max) throw new Error(ps.name + ' must be ' + ps.min + '..' + ps.max);
        env.v[ps.name] = v;
    });
    return env;
}
// { freq, duty, intro, repeat, ending } as positive durations (mark first).
function render(irp, given) {
    var proto = parse(irp), env = values(proto, given);
    function part(phase, e) {
        var r = new Run(proto, e, phase);
        r.stack.push({ bs: proto.top.bitspec, buf: [] });
        if (phase === 'repeat') { if (!proto.repeat) return { seq: [], env: e }; r.stream(proto.repeat, 0); }
        else r.stream(proto.top.stream, 0);
        r.flush(0);
        return { seq: r.out, env: r.env };
    }
    var intro = part('intro', env.copy());
    var repeat = part('repeat', intro.env.copy());
    var ending = proto.repeat ? part('ending', repeat.env.copy()) : { seq: [] };
    function pos(seq) { return normalize(seq).map(Math.abs); }
    return { freq: Math.round(proto.gs.freq), duty: proto.gs.duty, intro: pos(intro.seq), repeat: pos(repeat.seq), ending: pos(ending.seq) };
}
// A transmission of 'times' frames: the intro (or the first repeat), then repeats; joined into one timing list.
function transmission(r, times) {
    var parts = [];
    if (r.intro.length) parts.push(r.intro);
    var need = Math.max(1, times || 1) - parts.length;
    if (!r.intro.length && !r.repeat.length) throw new Error('the protocol renders nothing');
    for (var k = 0; k < need && r.repeat.length; k++) parts.push(r.repeat);
    if (!parts.length) parts.push(r.intro);
    var out = [];
    parts.forEach(function (p) {
        var f = p.slice();
        if (f.length % 2) f.push(40000);                // a frame that ends with a mark: give it a lead-out
        out = out.concat(f);
    });
    if (out.length % 2 === 0) out.pop();                // the transmission ends with a mark
    return out;
}

// Evaluates an expression given as text (used for the conditions of prefer-over).
function evalExpr(text, env) { var ps = new Parser(text), x = ps.expr(); if (ps.peek().t !== 'end') throw new Error('bad expression'); return evalE(x, env); }

module.exports = { parse: parse, evalExpr: evalExpr, render: render, transmission: transmission, values: values, normalize: normalize,
    tokenize: tokenize, evalE: evalE, Env: Env, formBits: formBits, formValue: formValue, durationUs: durationUs, pow2: pow2 };
