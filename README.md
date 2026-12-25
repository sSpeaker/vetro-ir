# vetro-ir: IR remote Shard for Vetro

A [Vetro](https://github.com/andrearicci93/vetro) Shard that turns a Samsung TV into an IR remote centre with its own
IR receiver and IR emitter:

- **My remotes:** your own remotes from the saved codes. Each button sits on a grid (2 to 8 columns) and is placed on
  its own: click an empty cell to add one, drag it to move it, drag its corner to resize it (up to the full width and 6
  rows high); every move snaps to the grid and a button never overlaps another. A button has its own label or symbol,
  shape (rounded, square, round, pill) and colour, sends one saved code, and sends it from the TV or from the smart
  remote (per button, or as the remote says). A button can be set to repeat while it is held (volume, channels): it
  is sent again as soon as the TV has answered the send before, not sooner than 450 ms after the press, in the
  dashboard and on the phone page; a tap stays one send. A hold ends after 60 sends, or when the page goes to the
  background or loses focus. On the phone page such a key keeps its touch (`touch-action: none`): before 0.16.1 a thumb
  that drifted a few millimetres during the hold turned it into a scroll gesture, the browser cancelled the pointer
  and the repeat ended. A swipe that starts on such a key therefore does not scroll the page. "Add all saved codes" fills the free cells.
  `ir/my-remotes.js`, `ir/my-remotes.css`; kept in the Shard's config (up to 20 remotes of 150 buttons).
<img src="docs/phone-remote.png" alt="A remote from My remotes on an Android phone" width="270" align="right">

- **A remote on a phone:** every remote also has its own page, `http://<tv>:8099/plugins/ir/api/r/<id>?k=<key>`
  (shown under the remote in Edit), drawn like a physical remote: a rounded body, raised keys that sink when pressed
  (and a short vibration), an IR window that blinks on every send. Key symbols are SVG drawings (`ir/icons.js`): phones
  miss many of these characters in their fonts or draw them as colour emoji. The dark theme is OLED black: the page is #000 and
  only the body and the keys light pixels. "Add to Home Screen" makes it an app with its own icon (a PNG the Shard
  draws in the remote's colour) and opens full screen on iOS; on Android it is a shortcut unless the page is served
  over HTTPS. Vetro sandboxes every Shard page and refuses requests from it (origin "null") on these addresses, so a
  key loads `r/<id>/press.js?k=<key>&b=<key index>` as a script (no Origin header); `k` is the remote's secret (20 hex
  digits, made when the remote is saved), so another web page cannot press its keys. Over plain `http://` the address,
  and so the key, crosses the home network in clear text; behind an HTTPS proxy it does not. "New address" under the
  remote makes a new key: the old address stops working at once.
- **All remotes in one phone app:** with more than one remote, `r/all?k=<key>` is one page with a tab for each (the
  last tab is remembered). It has its own key, also accepted for a key press of any remote, and its own "New address".
- **Macros:** a saved code of the kind "Macro" sends up to 12 saved codes in a row, each followed by its own pause
  (0 to 5 s). It is a code like any other: on a remote's button, on the Control center card, by name from another
  device, from the TV or from the smart remote. It stops at the first step that fails and says which. A macro cannot
  hold another macro (refused when it is saved, imported or run). Macros run one at a time, and one that is running
  or waiting its turn is not started a second time, so a second press cannot undo the first. Switching the Shard off
  ends a macro between its steps and drops what is queued: nothing is sent after `stop()`.
- **Backup and sharing:** Export writes every code, macro and remote as one JSON text (no phone addresses); the codes
  also as a Flipper `.ir` file of raw timings. Import takes either: a code that is here already (the same code, or the
  same signal saved another way) is not added twice, a remote that is here unchanged is left alone, and an imported
  remote gets its own address. In the dashboard the page is sandboxed and may not download: copy the text; "Save as a
  file" shows when the page is opened on its own.
- **Codes:** a library of named codes (protocol and value, or raw timings) with carrier and repeat count; send,
  edit, reorder, delete. The Control center card "IR remote" shows only the codes ticked under Card (up to seven,
  none at first); OK on a row sends that code from the TV, once. A macro on the card is started and runs on its own
  (the card has 10 seconds for an answer, a macro can take a minute): its row reads "Running…", OK on it while it runs
  does nothing, and if it fails the row reads "Failed" with the reason in the card's note.
- **Send or save a code:** a protocol and hex value, raw timings in microseconds (signs and commas are fine) or Pronto
  hex, with any carrier from 20 to 60 kHz. *Learn* takes the next code the TV hears.
- **IR log:** while the page is open, everything the TV's IR receiver hears, what the TV sends and, optionally, what an
  IR sniffer on the network hears (`GET /api/ir/log`, e.g. [ugreen-switch-cec](https://github.com/sSpeaker/ugreen-switch-cec)).
  Decoded protocol, value, address, command; raw timings and Pronto per frame; repeats and the TV hearing itself can be hidden.
- **Remote database:** about 292,000 devices with named buttons in four databases: the
  [Logitech Harmony IR archive](https://github.com/pickysysadmin/logitech-harmony-ir-archive) (278,220 devices from
  7,908 brands), [Flipper-IRDB](https://github.com/Lucaslhm/Flipper-IRDB) (about 5,800),
  [irdb](https://github.com/probonopd/irdb) (3,206 code sets) and the Xiaomi Mi Remote database (5,410 code sets of
  1,000+ brands, from [ysard/mi_remote_database](https://github.com/ysard/mi_remote_database)).
- **Model search in all databases:** one search box finds a model in every database at once, with no brand needed
  (e.g. `HW-Q990`, `Sony KDL-55`; Xiaomi code sets have no model names and are found by brand and type).
  Browsing by database, category and brand lists every model, with no cap.
- **Find a heard code in the databases:** Find on a log row lists the devices whose remotes send that code: first the
  ones with this exact code (protocol, device code and key), the brands with most such devices first, then the ones
  with the same device code but other keys; every database gets its share of the rows.
- **Send from the Samsung smart remote:** Remote on a code sends it from the remote's own IR LED instead of the TV,
  so it reaches devices the TV cannot see. See [Sending from the smart remote](#sending-from-the-smart-remote).
- **Virtual remote:** an opened device is drawn as a remote: power, source and mute, number pad, colour keys, a round
  direction pad with OK, volume and channel rockers, playback and app keys; the rest under More. A key press sends it
  from the TV. `ir/remote-ui.js` maps the databases' button names (`PowerToggle`, `Vol_up`, `KEY_VOLUMEUP`, `vol+`...)
  to one set of roles. List shows every key with Add.
- **Log** starts paused; Start (or Learn) turns the TV's receiver on.
- **From other devices:** `POST /plugins/ir/api/send?name=<name>` (from the TV), `POST /plugins/ir/api/rc/send?name=<name>`
  (from the smart remote).

## Data packs

Four indexes are built off the TV and published in [`data/`](data) of this repository; the TV downloads them once,
when the Shard starts (or from the page), checks the SHA-256 that `ir/data-packs.json` pins, unpacks them and keeps
them across updates. A new Shard version that pins other files downloads only what changed. About 10 MB:

| File | What it is | Built by |
| --- | --- | --- |
| `harmony-catalog-*.tsv.gz` | every Harmony device: id, type, brand, model, for the search without a brand | `tools/build-harmony-catalog.cjs` from the archive's release `catalog_raw.jsonl.gz` |
| `xiaomi-*.jsonl.gz` | the Xiaomi code sets: type, brand, set id, carrier and every key's timings | `tools/build-xiaomi-pack.cjs` from ysard's `database_dump.tar.xz` (v2.1): each code is base64 + AES-256-ECB + gzip in Xiaomi's database |
| `harmony-types-*.json.gz` | the device type of every Harmony device and the types of each brand, for browsing by category | `tools/build-harmony-types.py` from the same `catalog_raw.jsonl.gz` |
| `code-index-*.tsv.gz`, `code-refs-*.tsv.gz` | protocol + device code -> the code sets, files and devices that use it, for Find | `tools/build-code-index.cjs` |

The code index decodes every code of the four databases with the Shard's own decoder (`ir/irp-decode.js`), so a key
heard by the TV matches a key in the index: 54,610 Harmony code sets (151,000 distinct Pronto codes, extracted from the
archive's tarball by `tools/extract-harmony-codesets.py`), Flipper-IRDB, irdb and the Xiaomi sets; 387,000 decodes,
119,130 index lines. To rebuild:

```sh
curl -sL https://codeload.github.com/pickysysadmin/logitech-harmony-ir-archive/tar.gz/refs/heads/main | python3 -I tools/extract-harmony-codesets.py /dev/stdin hm
node tools/build-harmony-catalog.cjs catalog_raw.jsonl.gz hm-catalog.tsv
node tools/build-xiaomi-pack.cjs database_dump xiaomi.jsonl
node tools/build-code-index.cjs hm Flipper-IRDB irdb out xiaomi.jsonl
python3 tools/build-harmony-types.py catalog_raw.jsonl.gz types.json index.json harmony-types.json
sh tools/make-data-packs.sh hm-catalog.tsv xiaomi.jsonl out <tag> harmony-types.json   # writes data/*.gz and ir/data-packs.json
```

Everything else is downloaded when it is needed and cached in the data folder: the Flipper-IRDB and irdb file lists,
the Harmony brand list, a brand's models and an opened device with its code set.

**Storage:** downloads and indexes live in `.data-ir` beside the Shard folder (about 100 MB with the packs unpacked),
because Vetro replaces the Shard folder on every update and keeps only `config.json` (it skips folders starting with
a dot when it looks for Shards).

**Network:** HTTPS GET only, to `raw.githubusercontent.com` (this repository's `data/`, the Harmony archive,
Flipper-IRDB, irdb) and `api.github.com` (the Flipper-IRDB file list) and nowhere else: every address is checked before
the Shard connects, and redirects are not followed. Nothing about the user or the TV is sent. The data packs are
downloaded only when the user presses Download on the page. Optionally an IR sniffer on the local network that you
enter on the page (plain http).

**Availability and terms of the data packs:** they live in this repository; if it is gone, Download fails and the rest
of the Shard keeps working. The Harmony archive is CC0 by its author, but its data was captured from Logitech's service
and Logitech gave no licence; Flipper-IRDB and irdb appear in the code index only as file paths and decoded codes
(irdb with its maintainer's agreement, probonopd/irdb#268); the Xiaomi codes are Xiaomi's, decrypted by
ysard/mi_remote_database (AGPL-3.0), published for interoperability without a licence from Xiaomi, and the pack is
removed if Xiaomi asks.

## Sending from the smart remote

The Samsung smart remote (SolarCell, type 0x31) has Samsung's universal-remote memory: 14 slots of up to 3 KB, each
holding a ZipIR code set (UEI QuickSet format), and the TV can tell it over Bluetooth to send code N of a slot from its
own IR LED. The Shard uses that with its own codes:

- `ir/zipir.js` turns codes into ZipIR code sets: a timing table (up to 28 values), bursts and sequences, and per key the
  sequence sent once and the one repeated while held. One set per carrier; a whole remote fits in one slot (a Samsung
  TV remote, 27 keys: 321 bytes). The format was read from the remote's firmware and from the TV's `libir.so`, which
  decode it the same way; 3,795 of 3,803 Flipper-IRDB keys came out of an emulation of the remote's own decoder
  exactly.
- The TV's Bluetooth service does the rest: D-Bus `org.projectx.bt_product`, `service_request_product` request 0x1071
  (what `bluetooth_product_hid_send_mbr_data` / `_send_mbr_cmd` and Samsung's `mbr-daemon` use): `22 00 01 <slot id>
  00 <set id> 01 00 <length> <set>` loads a set, `20 10 <slot id> <key> 00` presses a key and `... FF` releases it.
  The Shard calls it with `gdbus`.
- The Shard loads the library's sets when they change and then sends the key. The remote is connected only for a few
  seconds after a key press, so press any key on it first.

Tested on the S93 with its remote (firmware E1371440): a Samsung36 soundbar code and an NEC code sent by the remote and
read back by the TV's own receiver.

## Protocols

- **219 IRP protocols** from `IrpProtocols.xml` of [IrpTransmogrifier](https://github.com/bengtmartensson/IrpTransmogrifier)
  (Bengt Martensson; copying and distribution permitted with its notice, kept in `ir/irp-protocols.js`).
  `ir/irp.js` is an IRP engine written for this Shard from the IRP specification (parser, renderer);
  `ir/irp-decode.js` decodes received timings with all of them. Send any protocol by name and parameters
  (D, S, F, ...); the log names the protocol and parameters of every frame. 197 of them can be sent: the others
  are decode-only or need a carrier outside the emitter's 20-60 kHz (B&O at 455 kHz, for example).
- `ir/protocols.js` also shows each frame as IRremoteESP8266 would (protocol and hex value, as the
  [ugreen-switch-cec](https://github.com/sSpeaker/ugreen-switch-cec) sniffer logs it) and can send such values.
- Anything else is kept as raw timings or Pronto hex.

Decoding, measured with `node tests/irp.test.cjs` (each protocol rendered with sample values, then decoded):
171 of 215 give the protocol and the same values; 32 give an equivalent protocol whose single frame is identical
(NEC/NEC1/NEC2, variants that differ only in carrier, which the receiver cannot measure); 12 are not decoded
(protocols whose bitspec holds bitfields, such as Zenith, Sejin, arctech, and two with checksums over hidden
values). 300 random noise frames decoded as nothing.

## Remote database

The page browses one database at a time: pick Logitech Harmony, Flipper-IRDB, irdb or Xiaomi, a category (all but
irdb), then a brand; the brand's devices are listed and a model filter narrows them.

Harmony's device index has no device type, so the data pack `harmony-types-*.json.gz` carries it: built by
`tools/build-harmony-types.py` from the archive's release asset `catalog_raw.jsonl.gz` (every device's type, gzip
compressed) plus the list of types each brand has, in the order of the archive's brand index (checked by a hash of the
names, so a changed index turns the brand filter off instead of misleading). Until the data packs are in, Harmony has
no categories. Harmony has 40 device types; soundbars are "Amplifier or soundbar".

Harmony: the Shard keeps the brand list (300 KB); a brand's model list and a device with its code set are downloaded
from GitHub when needed and cached. Every command has a Pronto code; one that decodes to an IRP protocol the TV can
send is kept as that protocol (Samsung HW-Q990D -> Samsung36 D=48 S=15), the others as raw timings. The archive is
marked CC0 by its author; the data itself came from Logitech's servers.

`ir/flipper.js` reads Flipper `.ir` files and turns each button into a code. Flipper's encoders send every byte least
significant bit first; the mapping follows that: NEC -> NEC1, NECext -> NEC1 or NEC1-f16, Samsung32 -> NECx2,
SIRC/SIRC15/SIRC20 -> Sony12/15/20, RC5/RC5X -> RC5, RC6 -> RC6, Pioneer -> Pioneer, NEC42 -> Aiwa, Kaseikyo of
Panasonic -> Panasonic. RCA and Kaseikyo of other vendors are rendered the way Flipper builds them and kept as raw
timings; raw buttons stay raw.

`node tests/flipper.test.cjs <path to a Flipper-IRDB clone>` converts every button of the database and compares the
signal with an independent encoder written from Flipper's encoder semantics: 303,753 of 303,767 buttons convert (14
are broken in the database), 162,501 parsed buttons checked, 0 differences; a sample of 3,000 decodes back to the same
protocol (the 8 others are Apple remotes, decoded as the more exact Apple protocol).

The database is not bundled: its CC0 dedication covers contributions after a certain commit only, and it is 65 MB.

Left out on purpose: `_Converted_/CSV` (3,175 remotes, 112,208 buttons). These are irdb's code sets converted to Flipper
files, but every button was written as NECext with the command's complement missing, whatever the original protocol
was: irdb's `Sony/Unknown_rm-dm9/223,-1` is Sony15 D=223, the converted file says NECext address DF. Those signals are
wrong. They come from irdb itself instead, which has them right in IRP terms (protocol, device, subdevice, function)
that this Shard renders directly (`ir/irdb.js`). As irdb's license asks, its maintainers were told before use, and welcomed it:
https://github.com/probonopd/irdb/issues/268

`node tests/irdb.test.cjs <path to an irdb checkout>`: 112,595 of 114,012 buttons convert and render (the rest name
NEC1-y1/y2/y3, which are not in IrpProtocols.xml); a sample of 4,895 decodes back in 4,881 cases.

Contains/accesses irdb by Simon Peter and contributors, used under permission. For licensing details and for
information on how to contribute to the database, see https://github.com/probonopd/irdb

## How it works

| Piece | What it does |
| --- | --- |
| `/dev/lirc0` (driver `sdp-mcirb`) | IR emitter. Standard LIRC: carrier, duty cycle, `write` of u32 microsecond values. |
| `/dev/lirc1` (driver `sdp-mcirs`) | IR sniffer. `read` returns a count of u32 microsecond values; `EPERM` means nothing yet. |
| `helper/Program.cs` -> `irtool.dll` | `send`, `monitor`; only libc, only `/dev/lirc0`, `/dev/lirc1` and the Shard's folder; runs as root with the TV's own `dotnet`. Embedded gzip + base64 (`irtool.dll.gz.b64`), its SHA-256 pinned in `ir/index.js` (`IRTOOL_SHA256`); built with .NET SDK 8.0.100 (`helper/global.json`) so the Vetro catalog can rebuild it byte for byte. |
| `ir/index.js` | Library (Shard config), log, page, card, HTTP routes. |
| `ir/irp.js`, `ir/irp-decode.js` | IRP engine: parse, render, decode. |
| `ir/flipper.js` | Flipper `.ir` files -> codes. |
| `ir/irdb.js` | irdb CSV code sets -> codes. |
| `ir/remote-ui.js`, `ir/remote-ui.css` | The virtual remote, put into the page as it is served. |
| `ir/zipir.js` | ZipIR code sets and Bluetooth packets for the smart remote. |
| `ir/data-packs.json` | The data packs: file, size, SHA-256. |
| `tools/build-irp.py` | Builds `ir/irp-protocols.js` from `irp-src/IrpProtocols.xml`. |

Measured on the TV, and handled by the helper:

- `lirc0` drops the last two values of every write, so two padding values are appended.
- `lirc1` never blocks and `poll()` always says ready, and values are lost unless it is read again at once. The
  reader sleeps 2 ms while the line is quiet and reads without pausing from the first value until 60 ms of quiet:
  about 6 % of one core while quiet. It runs in its own systemd unit at nice -15 after Start on the page's IR log
  (the page keeps a file fresh; the helper stops within 2 s of Pause, or 20 s after the last refresh) and appends
  frames to `rx.log`.
- Frames closer than 20 ms (Sony repeats) come as one line; the Shard splits them at spaces of 10 ms or more.

## Build and install

```sh
sh build-helper.sh                              # .NET SDK 8.0.100; writes ir/irtool.dll.gz.b64
node tests/protocols.test.cjs                   # IRremoteESP8266-style protocols, raw and Pronto parsing
node tests/irp.test.cjs                         # IRP: all 219 parse and render; decode round trip
node tests/flipper.test.cjs ~/Flipper-IRDB      # every database button against Flipper's encoding
node tests/irdb.test.cjs ~/irdb                 # every irdb code set renders; decode sample
node tests/shard.test.cjs [--net]               # the Shard with a stand-in for Vetro: every route; --net also downloads
node tests/dev-server.cjs                       # the page without a TV: http://127.0.0.1:3199/plugins/ir/api/ui
VETRO_URL=http://<tv-ip>:8099 sh deploy.sh      # packs ir-<version>.vplugin and installs it (Developer mode on)
```

## Tested

Samsung S93, Tizen 9, firmware T-PTMCDEUC-2220.4, Vetro 0.7.5 with Developer mode. Codes sent by the TV, read by the
TV's own receiver and by an IRremoteESP8266 sniffer (UGREEN switch ESP):

| Protocol | Value | TV receiver | IRremoteESP8266 |
| --- | --- | --- | --- |
| NEC | FFAA55 | same | same |
| SAMSUNG | 4848AA55 | same | same |
| SAMSUNG36 | 123456789 | same, 19 of 20 frames (1 lost two values) | same |
| LG | 881234A | same | same |
| JVC | A5C3 | same | same |
| PANASONIC | 123401020304 | same | same |
| SONY 12 / 20 | 7A5 / 12345 | same (3 frames each) | same |
| RC5, RC5X, RC6 | 7FF, 17FF, 1F0FF | same | not decoded (RC5: UNKNOWN, RC6: no value); its raw timings match ours |

The page was checked in the Vetro dashboard (library, raw code at 36 kHz, log with the sniffer). A soundbar remote
(Samsung 36 bit) was received by the TV, also with the screen off.

Since 0.15.2 the helper targets .NET Core 3.1 with `RollForward=Major` (contributed by the Vetro maintainer): 2021 TVs
such as the Q80A (Tizen 6) have no newer runtime. The S93 has 3.1.3 too and runs it there; NEC, Samsung36 and Sony12 sent
and read back complete and decoded exactly, the same as with the .NET 6 build. The Q80A was tested by the contributor
with the helper alone (NEC, a 152-bit Mitsubishi Heavy frame, and an air conditioner controlled from the TV). On the
Q80A the receiver delivers the last mark of a frame only with the next reception, so such a frame is closed with its
median mark.

0.15.4 is a review of the whole Shard. `tests/shard.test.cjs` runs it with a stand-in for Vetro and calls every route
(67 checks; 88 with `--net`, which downloads the database lists, one device of each database and the data packs): it
passes on Node 4.4.7, 12.4.0 and 22. On Node 4.4.7 the downloads were run with the certificate check off, for the test
only: that Node's own 2016 CA list does not know GitHub's chain, and what a TV with Node 4.4 trusts was not checked.
The page was driven in a browser against `tests/dev-server.cjs` (log, send and echo, data-pack download, search,
browse and filter, a device as a remote, Add all, Find, the editor, a phone page), and on the S93 again: send and echo,
the receiver stopping 1.4 s after Pause, search across the four databases, devices of Harmony, Xiaomi and irdb, Find,
a phone page over HTTPS with a key press.

0.16.0 (macros, keys that repeat while held, all remotes in one phone app, new addresses, export and import):
`tests/shard.test.cjs` now has 104 checks (125 with `--net`) and passes on Node 4.4.7, 12.4.0 and 22. In a browser
against `tests/dev-server.cjs`: a macro built, sent, saved, edited and run from a remote; a held key (7 sends in 2 s
with the stand-in's 150 ms send, one send for a tap, one for a key that does not repeat, a macro never repeated);
export, import of the export and of a Flipper `.ir` file through the file field; the app with all remotes with its
tabs; a new address. On the S93: a macro of two codes with a 0.6 s pause sent and heard back by the TV's receiver; a
held key on the phone page over HTTPS sent 4 times in 3 s (a send takes about 0.5 s there); the app with all remotes;
the backup panel inside the dashboard's sandboxed frame (export, copy, a file read into the box).

Not tested: other TV models, RC5/RC6 with a real device, learning from a real remote through the page, a TV with
Node 4.4, a held key on a real phone (only a browser's pointer).

Live on the TV (0.3.x), each sent by the TV and decoded by the TV's own receiver with the same values:
NEC1, Sony12, RC5, RC6, JVC, Samsung36, Denon, Sharp, Mitsubishi. RCA (58 kHz) was not heard by the TV's receiver.

Xiaomi: the codes are Xiaomi's (its Mi Remote app's database, which Xiaomi licenses from its suppliers), decrypted by
[ysard/mi_remote_database](https://github.com/ysard/mi_remote_database) (AGPL-3.0); `data/xiaomi-*.jsonl.gz` holds
only the decrypted timings, for interoperability. Its code sets have no model names, only ids, as in the app.
Air-conditioner codes are encrypted differently and mostly missing (68 sets).

## Not done

- Sending on a key of the TV remote (Vetro has no Shard hook for remote keys yet).
