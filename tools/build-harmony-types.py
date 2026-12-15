#!/usr/bin/env python3
# Builds harmony-types.json (the data pack harmony-types, see tools/make-data-packs.sh) from the Logitech Harmony
# IR archive's release asset catalog_raw.jsonl.gz
# (github.com/pickysysadmin/logitech-harmony-ir-archive, release 20261110): every device's type, so the Shard can
# list Harmony devices by category. The archive's own device index has no type; downloading every device to find
# it would be 278,220 requests.
#   python3 tools/build-harmony-types.py <catalog_raw.jsonl.gz> <types.json> <index.json> <out harmony-types.json>
import base64, gzip, json, os, sys
cat_file, types_file, index_file, out = sys.argv[1:5]
names = {int(k): v for k, v in json.load(open(types_file)).items()}
names.setdefault(53, 'Other'); names.setdefault(999, 'Other')
FRIENDLY = {'Television': 'TV', 'StereoReceiver': 'AV receiver', 'Amplifier': 'Amplifier or soundbar', 'DigitalSetTopBox': 'Set-top box',
    'PVR': 'PVR or DVR', 'ClimateControl': 'Climate (AC, fans)', 'HomeAppliance': 'Home appliance', 'LightController': 'Lights',
    'CDPlayer': 'CD player', 'TapeDeck': 'Tape deck', 'GameConsole': 'Game console', 'CDJukebox': 'CD jukebox', 'CableBox': 'Cable box',
    'TVVCR': 'TV with VCR', 'MiniSystemCDRadioCassette': 'Mini system (CD, radio, tape)', 'MiniSystemDvdCDRadio': 'Mini system (DVD, CD, radio)',
    'GameConsoleWithDvd': 'Game console with DVD', 'DVDVCR': 'DVD and VCR', 'LaserdiscPlayer': 'Laserdisc player', 'MinidiscPlayer': 'MiniDisc player',
    'AudioVideoSwitch': 'AV switch', 'MiniSystemDvdVcrRadio': 'Mini system (DVD, VCR, radio)', 'DigitalMusicServer': 'Music server',
    'DVDRecorder': 'DVD recorder', 'MediaCenterPC': 'Media center PC', 'RadioTuner': 'Radio tuner', 'TVDVD': 'TV with DVD',
    'TVDVDVCR': 'TV with DVD and VCR', 'DVDRVCR': 'DVD recorder and VCR', 'TVHDD': 'TV with hard disk', 'DAT': 'DAT deck'}
names = {k: FRIENDLY.get(v, v) for k, v in names.items()}
idx_names = {b['n'] for b in json.load(open(index_file))}
ids, brands, missing = [], {}, set()
with gzip.open(cat_file, 'rt', encoding='utf-8') as f:
    for line in f:
        d = json.loads(line)
        i, t, b = d.get('Id'), d.get('DeviceType'), d.get('PrimaryManufacturerAlias')
        if i is None or t is None: continue
        ids.append((i, t))
        if b:
            brands.setdefault(b, {}).setdefault(t, 0)
            brands[b][t] += 1
            if b not in idx_names: missing.add(b)
ids.sort()
# id -> type: sorted ids as LEB128 deltas, types as one byte each (types >= 255 -> 255 = Other)
code = {t: (t if t < 255 else 255) for t in names}
delta, typ, last = bytearray(), bytearray(), 0
for i, t in ids:
    v = i - last; last = i
    while True:
        b = v & 0x7F; v >>= 7
        if v: delta.append(b | 0x80)
        else: delta.append(b); break
    typ.append(t if t < 255 else 255)
types = {str(t if t < 255 else 255): n for t, n in names.items()}
# per brand, in the order of the archive's index.json: the device types it has (no names: they cost most of the bytes).
# A hash of the names lets the Shard notice a changed index and stop using this list.
order = [b['n'] for b in json.load(open(index_file))]
blist = ['.'.join(str(t if t < 255 else 255) for t in sorted(brands.get(n, {}))) for n in order]
h = 5381
for n in order:
    for ch in n.encode('utf-8'): h = ((h * 33) ^ ch) & 0xFFFFFFFF
with open(out, 'w') as f:
    import zlib
    def gz(data): c = zlib.compressobj(9, zlib.DEFLATED, 31); return base64.b64encode(c.compress(data) + c.flush()).decode()
    f.write(json.dumps({'types': types, 'count': len(ids), 'brandCount': len(order), 'brandHash': h,
        'ids': gz(bytes(delta)), 'kinds': gz(bytes(typ)), 'brandTypes': gz('|'.join(blist).encode())}, separators=(',', ':')))
print('devices', len(ids), 'brands', len(brands), 'brand names not in index.json', len(missing), sorted(missing)[:8])
print('wrote', os.path.relpath(out), os.path.getsize(out), 'bytes')
