'use strict';
// irdb (https://github.com/probonopd/irdb) code sets -> the Shard's codes.
// Contains/accesses irdb by Simon Peter and contributors, used under permission. For licensing details and for
// information on how to contribute to the database, see https://github.com/probonopd/irdb
// A code set is a CSV file "functionname,protocol,device,subdevice,function" whose protocol names are IRP protocol
// names (as in IrpProtocols.xml); subdevice -1 means "not given" (the protocol's default applies).
// Plain ES5.
var irp = require('./irp.js');
var LIST = require('./irp-protocols.js');

var byLower = null;
function lookup(name) {
    if (!byLower) {
        byLower = {};
        LIST.forEach(function (e) {
            byLower[e.name.toLowerCase()] = e;
            (e.alt || []).forEach(function (a) { if (!byLower[a.toLowerCase()]) byLower[a.toLowerCase()] = e; });
        });
    }
    return byLower[String(name || '').toLowerCase()] || null;
}

// "Tivo unit=0" -> { name: 'Tivo', extra: { unit: 0 } }
function protoSpec(text) {
    var parts = String(text || '').trim().split(/\s+/), extra = {};
    parts.slice(1).forEach(function (p) { var m = /^([A-Za-z_][\w]*)=(-?\d+)$/.exec(p); if (m) extra[m[1]] = +m[2]; });
    return { name: parts[0] || '', extra: extra };
}

function csvLine(line) {           // irdb's files have no quoted fields
    return line.split(',').map(function (x) { return x.trim(); });
}

// Parses a code set into buttons: [{ name, code } | { name, error }]
function parse(text) {
    var rows = String(text || '').split(/\r?\n/).filter(function (l) { return l.trim(); });
    if (!rows.length) return [];
    var head = csvLine(rows[0]).map(function (h) { return h.toLowerCase(); });
    var col = function (n) { return head.indexOf(n); };
    var iName = col('functionname'), iProto = col('protocol'), iD = col('device'), iS = col('subdevice'), iF = col('function');
    if (iName < 0 || iProto < 0 || iD < 0 || iF < 0) return [];
    return rows.slice(1).map(function (line) {
        var c = csvLine(line), spec = protoSpec(c[iProto]), entry = lookup(spec.name), name = c[iName] || '?';
        var src = c[iProto] + ' ' + c[iD] + '/' + (iS >= 0 ? c[iS] : '') + '/' + c[iF];
        if (!entry) return { name: name, src: src, error: 'unknown protocol ' + spec.name };
        var proto;
        try { proto = irp.parse(entry.irp); } catch (e) { return { name: name, src: src, error: e.message }; }
        var params = {}, want = {};
        proto.params.forEach(function (ps) { want[ps.name] = ps; });
        function put(key, v) { if (want[key] && v !== '' && v !== undefined && +v >= 0) params[key] = +v; }
        put('D', c[iD]);
        if (iS >= 0) put('S', c[iS]);
        put('F', c[iF]);
        Object.keys(spec.extra).forEach(function (k) {         // "unit=0" names the parameter U
            var key = want[k] ? k : want[k.toUpperCase()] ? k.toUpperCase() : want[k.charAt(0).toUpperCase()] ? k.charAt(0).toUpperCase() : null;
            if (key) params[key] = spec.extra[k];
        });
        // a parameter irdb does not give (a toggle, a pairing id): its lowest value, said in the description
        var assumed = [];
        proto.params.forEach(function (ps) {
            if (!ps.dflt && !params.hasOwnProperty(ps.name)) { params[ps.name] = ps.min; assumed.push(ps.name + '=' + ps.min); }
        });
        if (assumed.length) src += ' (' + assumed.join(', ') + ' assumed)';
        try { irp.render(entry.irp, params); } catch (e) { return { name: name, src: src, error: e.message }; }
        return { name: name, src: src, code: { proto: 'IRP', irp: entry.name, params: params } };
    });
}

module.exports = { parse: parse, lookup: lookup };
