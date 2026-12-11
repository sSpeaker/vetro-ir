'use strict';
// Flipper Zero ".ir" remote files (the format of the Flipper-IRDB database) -> the Shard's codes.
// A parsed button names a Flipper protocol with an address and a command (little-endian bytes). Where an IRP
// protocol produces exactly the same signal it is used (so the log and the library show a known name); RCA and
// Kaseikyo of other vendors than Panasonic are rendered the way Flipper's encoders build them and kept as raw
// timings, because the IRP definitions order or check their bits differently.
// Flipper's encoders send every data byte least significant bit first; the mappings below follow that.
// Plain ES5.
var irp = require('./irp.js');

function le(text) {                     // "04 FB 00 00" -> 0xFB04
    var b = String(text || '').trim().split(/\s+/).map(function (x) { return parseInt(x, 16); });
    var v = 0;
    for (var i = b.length - 1; i >= 0; i--) { if (isNaN(b[i])) return null; v = v * 256 + b[i]; }
    return v;
}

// Parses a .ir file into buttons: [{ name, type, protocol, address, command, frequency, duty, data }]
function parse(text) {
    var out = [], cur = null;
    String(text || '').split(/\r?\n/).forEach(function (line) {
        var m = /^\s*([A-Za-z_]+)\s*:\s*(.*?)\s*$/.exec(line);
        if (!m) return;
        var k = m[1].toLowerCase(), v = m[2];
        if (k === 'filetype' || k === 'version') return;
        if (k === 'name') { cur = { name: v }; out.push(cur); return; }
        if (!cur) return;
        if (k === 'type') cur.type = v.toLowerCase();
        else if (k === 'protocol') cur.protocol = v;
        else if (k === 'address') cur.address = le(v);
        else if (k === 'command') cur.command = le(v);
        else if (k === 'frequency') cur.frequency = +v;
        else if (k === 'duty_cycle') cur.duty = +v;
        else if (k === 'data') cur.data = v.split(/\s+/).map(Number).filter(function (x) { return x > 0; });
    });
    return out;
}

function inv(v, bits) { return (Math.pow(2, bits) - 1) - (v % Math.pow(2, bits)); }
// Renders a literal IRP (all values filled in) to one frame of raw timings.
function literal(irpText) {
    var r = irp.render(irpText, {});
    var f = r.intro.length ? r.intro : r.repeat;
    return f.length % 2 ? f : f.slice(0, -1);
}

// A button -> { code } (a code the Shard can save and send) or { error }.
// code: { proto: 'IRP', irp, params } | { proto: 'RAW', raw, hz }; 'src' says what the file had.
function toCode(b) {
    if (b.type === 'raw') {
        if (!b.data || b.data.length < 3) return { error: 'no timings' };
        var raw = b.data.slice(0, 1023);
        if (raw.length % 2 === 0) raw.pop();
        return { code: { proto: 'RAW', raw: raw, hz: b.frequency || 38000 }, src: 'raw, ' + b.data.length + ' values' };
    }
    var a = b.address, c = b.command, p = b.protocol;
    if (a === null || a === undefined || c === null || c === undefined) return { error: 'no address or command' };
    var src = p + ' ' + a.toString(16).toUpperCase() + '/' + c.toString(16).toUpperCase();
    function ok(name, params) { return { code: { proto: 'IRP', irp: name, params: params }, src: src }; }
    function raw(text, hz) {
        try { return { code: { proto: 'RAW', raw: literal(text), hz: hz }, src: src }; } catch (e) { return { error: e.message }; }
    }
    switch (p) {
    case 'NEC': return ok('NEC1', { D: a & 0xFF, F: c & 0xFF });
    case 'NECext':
        var D = a & 0xFF, S = (a >> 8) & 0xFF, F = c & 0xFF, E = (c >> 8) & 0xFF;
        return E === inv(F, 8) ? ok('NEC1', { D: D, S: S, F: F }) : ok('NEC1-f16', { D: D, S: S, F: F, E: E });
    case 'NEC42': return ok('Aiwa', { D: a & 0xFF, S: (a >> 8) & 0x1F, F: c & 0xFF });
    case 'Samsung32': return ok('NECx2', { D: a & 0xFF, S: a & 0xFF, F: c & 0xFF });
    case 'SIRC': return ok('Sony12', { D: a & 0x1F, F: c & 0x7F });
    case 'SIRC15': return ok('Sony15', { D: a & 0xFF, F: c & 0x7F });
    case 'SIRC20': return ok('Sony20', { D: a & 0x1F, S: (a >> 5) & 0xFF, F: c & 0x7F });
    case 'RC5': return ok('RC5', { D: a & 0x1F, F: c & 0x3F, T: 0 });
    case 'RC5X': return ok('RC5', { D: a & 0x1F, F: c & 0x7F, T: 0 });
    case 'RC6': return ok('RC6', { D: a & 0xFF, F: c & 0xFF, T: 0 });
    case 'Pioneer': return ok('Pioneer', { D: a & 0xFF, F: c & 0xFF });
    case 'Kaseikyo':
        // Flipper: address = id<<24 | vendor<<8 | genre1<<4 | genre2; bytes as its encoder builds them
        var id = Math.floor(a / 16777216) & 3, vendor = Math.floor(a / 256) & 0xFFFF, g1 = (a >> 4) & 0xF, g2 = a & 0xF;
        var b0 = vendor & 0xFF, b1 = vendor >> 8, par = b0 ^ b1;
        par = (par & 0xF) ^ (par >> 4);
        var b2 = (par & 0xF) | (g1 << 4), b3 = (g2 & 0xF) | ((c & 0xF) << 4), b4 = ((id << 6) | (c >> 4)) & 0xFF;
        if (vendor === 0x2002) return ok('Panasonic', { D: b2, S: b3, F: b4 });
        var b5 = b2 ^ b3 ^ b4;
        return raw('{37k,432}<1,-1|1,-3>(8,-4,' + [b0, b1, b2, b3, b4, b5].map(function (x) { return x + ':8'; }).join(',') + ',1,-173)', 37000);
    case 'RCA':
        // Flipper sends RCA least significant bit first: address:4, command:8, then both inverted
        return raw('{38k,1}<500,-1000|500,-2000>(4000,-4000,' + (a & 0xF) + ':4,' + (c & 0xFF) + ':8,' + inv(a & 0xF, 4) + ':4,' + inv(c & 0xFF, 8) + ':8,500,-8000)', 38000);
    }
    return { error: 'protocol ' + p + ' is not supported' };
}

module.exports = { parse: parse, toCode: toCode, le: le };
