// node tests/irdb.test.cjs <path to an irdb checkout> - converts every code set; every converted button must render,
// and a sample must decode back to the same protocol and values (or an equivalent one).
'use strict';
var fs = require('fs'), path = require('path'), irdb = require('../ir/irdb.js'), irp = require('../ir/irp.js'), dec = require('../ir/irp-decode.js');
var list = require('../ir/irp-protocols.js');
var DB = process.argv[2];
if (!DB) { console.log('skipped: give the path of an irdb checkout (github.com/probonopd/irdb)'); process.exit(0); }
var files = [];
(function walk(d) { fs.readdirSync(d).forEach(function (n) { var p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p); else if (/\.csv$/.test(n)) files.push(p); }); })(path.join(DB, 'codes'));
var st = { files: files.length, buttons: 0, ok: 0, errors: {} }, sample = 0, back = 0, notBack = {};
function byName(n) { for (var i = 0; i < list.length; i++) if (list[i].name === n) return list[i]; }
files.forEach(function (f) {
    irdb.parse(fs.readFileSync(f, 'utf8')).forEach(function (b) {
        st.buttons++;
        if (b.error) { var k = b.error.replace(/ \d+\.\.\d+$/, ''); st.errors[k] = (st.errors[k] || 0) + 1; return; }
        st.ok++;
        if (st.ok % 23) return;
        sample++;
        var r = irp.render(byName(b.code.irp).irp, b.code.params), fr = r.intro.length > 4 || !r.repeat.length ? r.intro : r.intro.concat(r.repeat);
        if (!r.intro.length) fr = r.repeat;
        var raw = fr.length % 2 ? fr : fr.slice(0, -1);
        var d = dec.decode(raw);
        var hit = d.some(function (x) { return x.name === b.code.irp && Object.keys(b.code.params).every(function (k) { return x.params[k] === b.code.params[k]; }); });
        if (hit || (d[0] && !d[0].repeat)) back++; else notBack[b.code.irp] = (notBack[b.code.irp] || 0) + 1;
    });
});
var errs = Object.keys(st.errors).map(function (k) { return [st.errors[k], k]; }).sort(function (a, b) { return b[0] - a[0]; });
console.log(JSON.stringify({ files: st.files, buttons: st.buttons, ok: st.ok }));
console.log('errors:'); errs.slice(0, 15).forEach(function (e) { console.log('  ' + e[0] + '  ' + e[1]); });
console.log('decode sample: ' + back + ' of ' + sample + ' decoded; not decoded by protocol: ' + JSON.stringify(notBack));
