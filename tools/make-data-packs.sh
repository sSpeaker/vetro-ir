#!/bin/sh
# Builds the data packs the Shard downloads (data/*.gz) and pins them in ir/data-packs.json.
# sh tools/make-data-packs.sh <hm-catalog.tsv> <xiaomi.jsonl> <dir with code-index.tsv and code-refs.tsv> <tag> <harmony-types.json>
#   hm-catalog.tsv: tools/build-harmony-catalog.cjs; xiaomi.jsonl: tools/build-xiaomi-pack.cjs;
#   code index: tools/build-code-index.cjs; harmony-types.json: tools/build-harmony-types.py.
#   <tag> names this build (e.g. 2026-12-11): a new file name per change.
set -eu
CAT=$1 XI=$2 IDX=$3 TAG=$4 TYPES=$5
cd "$(dirname "$0")/.."
mkdir -p data
git rm -q --cached --ignore-unmatch 'data/*' >/dev/null 2>&1 || true
rm -f data/*.gz
gzip -9nc "$CAT" > "data/harmony-catalog-$TAG.tsv.gz"
gzip -9nc "$XI" > "data/xiaomi-$TAG.jsonl.gz"
gzip -9nc "$IDX/code-index.tsv" > "data/code-index-$TAG.tsv.gz"
gzip -9nc "$IDX/code-refs.tsv" > "data/code-refs-$TAG.tsv.gz"
gzip -9nc "$TYPES" > "data/harmony-types-$TAG.json.gz"
node -e '
var fs = require("fs"), crypto = require("crypto"), tag = process.argv[1];
var files = [["Harmony models", "harmony-catalog", "tsv", "hm-catalog.tsv"], ["Xiaomi code sets", "xiaomi", "jsonl", "xiaomi.jsonl"],
             ["Code index", "code-index", "tsv", "code-index.tsv"], ["Code index references", "code-refs", "tsv", "code-refs.tsv"], ["Harmony device types", "harmony-types", "json", "harmony-types.json"]].map(function (f) {
    var file = f[1] + "-" + tag + "." + f[2] + ".gz", b = fs.readFileSync("data/" + file);
    return { name: f[0], file: file, sha256: crypto.createHash("sha256").update(b).digest("hex"), bytes: b.length, out: f[3] };
});
fs.writeFileSync("ir/data-packs.json", JSON.stringify({ base: "https://raw.githubusercontent.com/sSpeaker/vetro-ir/main/data/", files: files }, null, 1) + "\n");
console.log(files.map(function (f) { return f.file + " " + f.bytes; }).join("\n"));
' "$TAG"
