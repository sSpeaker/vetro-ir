// Harmony archive catalog_raw.jsonl.gz (release 20261110) -> hm-catalog.tsv: "id \t device type \t brand \t model"
// node tools/build-harmony-catalog.cjs <catalog_raw.jsonl.gz> <out.tsv>
'use strict';
var fs = require('fs'), zlib = require('zlib'), readline = require('readline');
function clean(s) { return String(s || '').replace(/[\t\n\r]/g, ' ').trim(); }
(async function () {
    var out = fs.openSync(process.argv[3], 'w'), n = 0;
    var rl = readline.createInterface({ input: fs.createReadStream(process.argv[2]).pipe(zlib.createGunzip()), crlfDelay: Infinity });
    for await (var line of rl) {
        if (!line) continue;
        var r; try { r = JSON.parse(line); } catch (e) { continue; }
        if (typeof r.Id !== 'number') continue;
        fs.writeSync(out, r.Id + '\t' + (typeof r.DeviceType === 'number' ? r.DeviceType : 0) + '\t' + clean(r.PrimaryManufacturerAlias) + '\t' + clean(r.PrimaryModelAlias) + '\n');
        n++;
    }
    fs.closeSync(out);
    console.log('devices', n);
})();
