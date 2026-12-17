// node tests/dev-server.cjs [port] - the Shard's page without a TV, at http://127.0.0.1:<port>/plugins/ir/api/ui.
// Vetro and the TV are stand-ins: a send answers "sent" and comes back from the "receiver" as its echo, the smart
// remote is paired and awake. Codes and downloads live in a folder under the system temp folder; it is removed on exit.
'use strict';
var fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
var PORT = +process.argv[2] || 3199;
var SRC = path.join(__dirname, '..', 'ir');
var root = path.join(os.tmpdir(), 'ir-shard-dev-' + process.pid), dir = path.join(root, 'ir');
fs.mkdirSync(root); fs.mkdirSync(dir);
fs.readdirSync(SRC).forEach(function (n) { fs.writeFileSync(path.join(dir, n), fs.readFileSync(path.join(SRC, n))); });
var config = {};
var ctx = {
    id: 'ir', dir: dir,
    config: { get: function () { return JSON.parse(JSON.stringify(config)); }, set: function (c) { config = JSON.parse(JSON.stringify(c)); } },
    execute: function (cmd) {
        var m = /^echo (\S+) \| base64 -d \| sh$/.exec(cmd), inner = m ? Buffer.from(m[1], 'base64').toString('utf8') : cmd, out = '';
        var send = /irtool\.dll send \d+ \d+ ([\d,]+)$/.exec(inner);
        if (send) {
            out = 'sent ' + send[1].split(',').length;
            if (fs.existsSync(dir + '/monitor.on')) fs.appendFileSync(dir + '/rx.log', Date.now() + ' ' + send[1] + '\n');
        } else if (/systemd-run/.test(inner)) {
            out = 'Running as unit: vetro-ir-monitor.service';
            if (!beat) beat = setInterval(function () {
                if (fs.existsSync(dir + '/monitor.on')) fs.writeFileSync(dir + '/monitor.beat', String(Date.now()));
                else { try { fs.unlinkSync(dir + '/monitor.beat'); } catch (e) { /* none */ } clearInterval(beat); beat = null; }
            }, 1000);
        } else if (/service_request_product 1 4217 /.test(inner)) out = "(0, <b'AA:BB:CC:DD:EE:FF'>)";
        else if (/service_request_product 1 4223 /.test(inner)) out = '(0, <byte 0x01>)';
        else if (/service_request_product 1 4209 /.test(inner)) out = '(0, <@ay []>)';
        return new Promise(function (resolve) { setTimeout(function () { resolve({ stdout: out }); }, send ? 150 : 20); });
    }
};
var beat = null;
var shard = require(path.join(dir, 'index.js'))(ctx);
shard.start();
http.createServer(function (req, res) {
    var m = /^\/plugins\/ir\/api\/([^?]*)/.exec(req.url);
    if (m && shard.route(req, res, m[1])) return;
    res.writeHead(m ? 404 : 302, m ? {} : { location: '/plugins/ir/api/ui' });
    res.end();
}).listen(PORT, '127.0.0.1', function () { console.log('http://127.0.0.1:' + PORT + '/plugins/ir/api/ui  (data in ' + root + ')'); });
function bye() {
    try { shard.stop(); } catch (e) { /* stopping anyway */ }
    (function rmrf(d) {
        if (!fs.existsSync(d)) return;
        fs.readdirSync(d).forEach(function (n) { var p = path.join(d, n); if (fs.statSync(p).isDirectory()) rmrf(p); else fs.unlinkSync(p); });
        fs.rmdirSync(d);
    })(root);
    process.exit(0);
}
process.on('SIGINT', bye); process.on('SIGTERM', bye);
