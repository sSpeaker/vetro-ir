#!/bin/sh
# Build the .NET helper and embed it into the shard folder as base64 text (a .vplugin carries text files only).
set -eu
cd "$(dirname "$0")/helper"
dotnet build -c Release -o out --nologo -v q
gzip -9nc out/irtool.dll | base64 -w 76 > ../ir/irtool.dll.gz.b64
cp out/irtool.runtimeconfig.json ../ir/irtool.runtimeconfig.json
sha256sum out/irtool.dll   # pin it as IRTOOL_SHA256 in ir/index.js
