// Xiaomi Mi Remote database dump (ysard/mi_remote_database release v2.1, database_dump.tar.xz, unpacked) ->
// one JSON line per code set: {"t": device type, "b": brand, "id": set id, "hz": carrier, "k": {key: [us...]}}
// The dump keeps the server's answers: each code is base64 + AES-256-ECB (key from that project) + gzip + JSON.
// node tools/build-xiaomi-pack.cjs <database_dump dir> <out.jsonl>
'use strict';
var fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
var KEY = Buffer.from('fd7e915003168929c1a9b0ec32a60788', 'ascii');
function decrypt(b64) {
    var d = crypto.createDecipheriv('aes-256-ecb', KEY, null);
    d.setAutoPadding(false);
    var buf = Buffer.concat([d.update(Buffer.from(b64, 'base64')), d.final()]);
    var end = buf.length; while (end && buf[end - 1] === 0x20) end--;            // padding spaces (the gzip trailer may end in zeros)
    return JSON.parse(zlib.gunzipSync(buf.slice(0, end)).toString('utf8'));
}
var dir = process.argv[2], out = fs.openSync(process.argv[3], 'w'), stats = { sets: 0, keys: 0, bad: 0, brands: 0 };
var TYPES = { 1: 'TV', 2: 'Set-top box', 3: 'Air conditioner', 4: 'DVD', 6: 'Fan', 8: 'AV receiver', 10: 'Projector', 11: 'Cable or satellite box', 12: 'TV box', 13: 'Camera' };
fs.readdirSync(dir).filter(function (n) { return fs.statSync(path.join(dir, n)).isDirectory(); }).forEach(function (cat) {
    var t = TYPES[+cat.split('_')[0]] || cat.replace(/^\d+_/, ''), seen = {};
    fs.readdirSync(path.join(dir, cat)).filter(function (n) { return /\.json$/.test(n); }).forEach(function (bf) {
        var brand = bf.replace(/_\d+\.json$/, ''), data;
        try { data = JSON.parse(fs.readFileSync(path.join(dir, cat, bf), 'utf8')).data; } catch (e) { return; }
        if (!data) return;
        var ids = [];
        (data.others || []).forEach(function (m) { if (m._id) ids.push(m._id); });
        if (data.tree && data.tree.nodes) data.tree.nodes.slice(1).forEach(function (n) { (n.keysetids || []).forEach(function (k) { ids.push(k); }); });
        stats.brands++;
        ids.filter(function (id, i) { return ids.indexOf(id) === i; }).forEach(function (id) {
            var f = path.join(dir, cat, 'models', id + '.json'), m;
            if (seen[id]) return;
            try { m = JSON.parse(fs.readFileSync(f, 'utf8')).data; } catch (e) { return; }
            if (!m || !m.frequency || !m.key) return;
            var keys = {};
            Object.keys(m.key).forEach(function (name) {
                try {
                    var raw = decrypt(m.key[name]);
                    if (Array.isArray(raw) && raw.length > 2) { keys[name] = raw.map(function (v) { return Math.abs(Math.round(v)); }); stats.keys++; }
                } catch (e) { stats.bad++; }
            });
            if (!Object.keys(keys).length) return;
            seen[id] = 1;
            fs.writeSync(out, JSON.stringify({ t: t, b: brand, id: id, hz: m.frequency, k: keys }) + '\n');
            stats.sets++;
        });
    });
});
fs.closeSync(out);
console.log(JSON.stringify(stats));
