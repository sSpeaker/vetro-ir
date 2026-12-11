# Stream the Harmony archive tarball: write codesets (hash, commands) and device -> codeset, nothing else to disk.
import sys, tarfile, json, re
src, out = sys.argv[1], sys.argv[2]
cs = open(out + '/codesets.jsonl', 'w'); dv = open(out + '/devices.tsv', 'w')
n = [0, 0]
with tarfile.open(src, 'r|gz') as t:
    for m in t:
        if not m.isfile(): continue
        p = m.name.split('/', 1)[1] if '/' in m.name else m.name
        if p.startswith('codesets/') and p.endswith('.json'):
            d = json.load(t.extractfile(m))
            h = p.rsplit('/', 1)[1][:-5]
            cs.write(json.dumps([h, [[c.get('name'), c.get('protocol'), c.get('pronto')] for c in d.get('commands', [])]]) + '\n'); n[0] += 1
        elif p.startswith('devices/') and p.endswith('.json') and not p.endswith('/index.json'):
            try: d = json.load(t.extractfile(m))
            except Exception: continue
            if not isinstance(d, dict): continue
            c = d.get('codeset')
            if c: dv.write('%s\t%s\t%s\n' % (d.get('globalDeviceId', ''), c.rsplit('/', 1)[1][:-5], p)); n[1] += 1
        if (n[0] + n[1]) % 20000 == 0: print(n, flush=True)
print('done', n, flush=True)
