// "My remotes" for the Shard's page: remotes the user lays out on a grid from the saved codes.
// Every button sits on grid cells (x, y, w, h), has its own label or symbol, shape and colour, and sends one saved
// code from the TV or from the Samsung smart remote. Edit mode: click an empty cell to add a button, drag a button
// to move it, drag its corner to resize it; the grid snaps every move. Plain ES5, runs in the page.
var MR = (function () {
    var SHAPES = [['rounded', 'Rounded'], ['square', 'Square'], ['circle', 'Round'], ['pill', 'Pill']];
    var COLOURS = [['', 'Plain'], ['accent', 'Blue'], ['red', 'Red'], ['green', 'Green'], ['yellow', 'Yellow'], ['purple', 'Purple'], ['gray', 'Grey']];
    var SYMBOLS = [['', '(none)'], ['\u23fb', 'Power'], ['\u25b2', 'Up'], ['\u25bc', 'Down'], ['\u25c0', 'Left'], ['\u25b6', 'Right'],
        ['OK', 'OK'], ['+', 'Plus'], ['\u2212', 'Minus'], ['\ud83d\udd0a', 'Volume up'], ['\ud83d\udd08', 'Volume down'], ['\ud83d\udd07', 'Mute'],
        ['\u23ef', 'Play / pause'], ['\u23f8', 'Pause'], ['\u23f9', 'Stop'], ['\u23ea', 'Rewind'], ['\u23e9', 'Forward'], ['\u23ee', 'Previous'],
        ['\u23ed', 'Next'], ['\u23fa', 'Record'], ['\u21a9', 'Back'], ['\u2302', 'Home'], ['\u2630', 'Menu'], ['\u2139', 'Info'],
        ['\u2600', 'Sun'], ['\u263e', 'Moon'], ['\u23f1', 'Timer'], ['\u2744', 'Cold'], ['\ud83d\udca7', 'Water'], ['\ud83c\udf00', 'Fan']];
    var api = null, remotes = [], cur = null, editing = false, sel = null, saveTimer = null, drag = null, appKey = '';
    function $(i) { return document.getElementById(i); }
    function esc(s) { return api.esc(s); }
    function codes() { return api.codes(); }
    function codeOf(id) { var l = codes(); for (var i = 0; i < l.length; i++) if (l[i].id === id) return l[i]; return null; }
    function say(t, c) { api.say('mrmsg', t, c); }
    function opt(list, value) {
        return list.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (o[0] === value ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('');
    }
    function rows() {
        var n = 1;
        (cur ? cur.buttons : []).forEach(function (b) { n = Math.max(n, b.y + b.h); });
        return Math.min(60, n + (editing ? 2 : 0));
    }
    function taken(x, y, w, h, except) {
        if (x < 0 || y < 0 || x + w > cur.cols || y + h > 60) return true;
        return cur.buttons.some(function (b) { return b !== except && x < b.x + b.w && b.x < x + w && y < b.y + b.h && b.y < y + h; });
    }
    function freeCell() {
        for (var y = 0; y < 60; y++) for (var x = 0; x < cur.cols; x++) if (!taken(x, y, 1, 1, null)) return { x: x, y: y };
        return null;
    }
    function label(b) {
        var c = b.code ? codeOf(b.code) : null;
        return b.glyph || b.label || (c ? c.name : '');
    }
    // ---- drawing ----
    function draw() {
        var list = $('mrs');
        list.innerHTML = remotes.length ? remotes.map(function (r) { return '<option value="' + esc(r.id) + '"' + (cur && r.id === cur.id ? ' selected' : '') + '>' + esc(r.name) + '</option>'; }).join('')
            : '<option value="">No remotes yet</option>';
        ['mrdel', 'mredit'].forEach(function (k) { $(k).disabled = !cur; });
        $('mredit').textContent = editing ? 'Done' : 'Edit';
        $('mredit').className = editing ? 'small primary' : 'small';
        $('mrtools').style.display = editing && cur ? '' : 'none';
        var url = cur && cur.id ? api.appUrl(cur.id) + '?k=' + (cur.key || '') : '';
        var all = appKey && remotes.length > 1 ? api.appUrl('all') + '?k=' + appKey : '';
        // "New address": for when a link got into the wrong hands; the old one stops working at once
        $('mrapp').innerHTML = (url ? 'On a phone: open this address and add it to the home screen; it opens as an app with only this remote.' +
            '<span class="mrurl"><a class="mono" href="r/' + esc(cur.id + '?k=' + (cur.key || '')) + '" title="Opens here">' + esc(url) + '</a>' +
            '<button type="button" class="small" id="mrcopy">Copy</button><button type="button" class="small" id="mrnewkey" title="The address above stops working">New address</button></span>' : '') +
            (all ? '<span style="display:block;margin-top:10px">All your remotes in one app, with a tab for each:</span>' +
            '<span class="mrurl"><a class="mono" href="r/all?k=' + esc(appKey) + '" title="Opens here">' + esc(all) + '</a>' +
            '<button type="button" class="small" id="mrcopyall">Copy</button><button type="button" class="small" id="mrnewall" title="The address above stops working">New address</button></span>' : '');
        if (url) {
            $('mrcopy').onclick = function () { copy(url, this); };
            $('mrnewkey').onclick = function () { var r = cur; twice(this, 'Old one stops working. Sure?', function () { newKey(r.id, function (k) { r.key = k; }); }); };
        }
        if (all) {
            $('mrcopyall').onclick = function () { copy(all, this); };
            $('mrnewall').onclick = function () { twice(this, 'Old one stops working. Sure?', function () { newKey('all', function (k) { appKey = k; }); }); };
        }
        if (cur) { $('mrcols').value = cur.cols; $('mrvia').value = cur.via; if (document.activeElement !== $('mrname')) $('mrname').value = cur.name; }
        var g = $('mrgrid');
        if (!cur) { g.innerHTML = '<p class="muted">Make a remote: New, then Edit and click a cell to add a button.</p>'; g.className = ''; drawProps(); return; }
        var n = rows(), h = '';
        g.className = 'mrgrid' + (editing ? ' mredit' : '');
        g.style.gridTemplateColumns = 'repeat(' + cur.cols + ', minmax(0, 64px))';
        g.style.gridTemplateRows = 'repeat(' + n + ', 56px)';
        if (editing) for (var y = 0; y < n; y++) for (var x = 0; x < cur.cols; x++) {
            if (!taken(x, y, 1, 1, null)) h += '<div class="mrcell" data-cx="' + x + '" data-cy="' + y + '" style="grid-column:' + (x + 1) + ';grid-row:' + (y + 1) + '" title="Add a button here"></div>';
        }
        cur.buttons.forEach(function (b, k) {
            var c = b.code ? codeOf(b.code) : null, via = b.via || cur.via;
            h += '<button type="button" class="mrb mr-' + b.shape + (b.color ? ' mrc-' + b.color : '') + (sel === b ? ' mrsel' : '') + (!c ? ' mrnone' : '') + '" data-mb="' + k + '"' +
                ' style="grid-column:' + (b.x + 1) + ' / span ' + b.w + ';grid-row:' + (b.y + 1) + ' / span ' + b.h + '"' +
                ' title="' + esc((c ? c.name : 'No code') + (c ? ' · from the ' + (via === 'remote' ? 'smart remote' : 'TV') : '')) + '">' +
                (b.glyph && irIcon(b.glyph) ? irIcon(b.glyph) : '<span class="mrl' + (b.glyph ? ' mrg' : '') + (b.w === 1 && label(b).length > 4 ? ' mrsm' : '') + '">' + esc(label(b) || '?') + '</span>') + (editing ? '<span class="mrrs" data-rs="' + k + '" title="Drag to resize"></span>' : '') + '</button>';
        });
        g.innerHTML = h;
        drawProps();
    }
    function drawProps() {
        var p = $('mrprops');
        if (!editing || !sel) { p.innerHTML = editing && cur ? '<p class="note">Click an empty cell to add a button, or a button to change it. Drag a button to move it, its corner to resize it.</p>' : ''; return; }
        var b = sel, list = [['', '(no code)']].concat(codes().map(function (c) { return [c.id, c.name]; }));
        p.innerHTML = '<div class="row">' +
            '<label class="field" style="flex:2 1 200px"><span>Code it sends</span><select id="mpcode">' + opt(list, b.code) + '</select></label>' +
            '<label class="field" style="flex:1 1 150px"><span>Send from</span><select id="mpvia">' + opt([['', 'Like the remote'], ['tv', 'The TV'], ['remote', 'The smart remote']], b.via) + '</select></label></div>' +
            '<div class="row"><label class="field" style="flex:2 1 160px"><span>Label (empty: the code’s name)</span><input type="text" id="mplabel" maxlength="24" value="' + esc(b.label) + '"></label>' +
            '<label class="field" style="flex:1 1 120px"><span>Symbol</span><select id="mpglyph">' + opt(SYMBOLS, b.glyph) + '</select></label>' +
            '<label class="field" style="flex:1 1 110px"><span>Shape</span><select id="mpshape">' + opt(SHAPES, b.shape) + '</select></label>' +
            '<label class="field" style="flex:1 1 110px"><span>Colour</span><select id="mpcolor">' + opt(COLOURS, b.color) + '</select></label></div>' +
            '<label class="switch"><input type="checkbox" role="switch" id="mphold"' + (b.hold ? ' checked' : '') + '><span>Repeat while the key is held (volume, channels; not for a macro)</span></label>' +
            '<div class="row"><span class="note">Cells: ' + b.w + ' × ' + b.h + ' at column ' + (b.x + 1) + ', row ' + (b.y + 1) + '</span>' +
            '<button type="button" class="small" id="mpdup">Duplicate</button><button type="button" class="small" id="mpdel">Delete button</button></div>';
        function bind(id, key) { $(id).onchange = $(id).oninput = function () { b[key] = this.value; changed(); }; }
        bind('mpcode', 'code'); bind('mpvia', 'via'); bind('mplabel', 'label'); bind('mpglyph', 'glyph'); bind('mpshape', 'shape'); bind('mpcolor', 'color');
        $('mphold').onchange = function () { if (this.checked) b.hold = true; else delete b.hold; changed(); };
        $('mpdel').onclick = function () { cur.buttons.splice(cur.buttons.indexOf(b), 1); sel = null; changed(); };
        $('mpdup').onclick = function () {
            var spot = null;
            for (var y = 0; y < 60 && !spot; y++) for (var x = 0; x + b.w <= cur.cols && !spot; x++) if (!taken(x, y, b.w, b.h, null)) spot = { x: x, y: y };
            if (!spot) return;
            var n = JSON.parse(JSON.stringify(b)); n.x = spot.x; n.y = spot.y;
            cur.buttons.push(n); sel = n; changed();
        };
    }
    function newKey(id, set) {
        api.post('remotes/newkey', { id: id }).then(function (d) {
            if (d.error || !d.key) { say(d.error || 'No new address', 'err'); return; }
            set(d.key); draw();
            say('New address made: the old one no longer works. Phones that had it need the new one.', 'ok');
        })['catch'](function (e) { say(e.message, 'err'); });
    }
    function copy(text, button) {
        function done(ok) { button.textContent = ok ? 'Copied' : 'Select and copy'; setTimeout(function () { button.textContent = 'Copy'; }, 2000); }
        if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(fallback()); }); return; }
        done(fallback());
        function fallback() {
            var t = document.createElement('textarea');
            t.value = text; t.style.position = 'fixed'; t.style.opacity = '0';
            document.body.appendChild(t); t.select();
            var ok = false;
            try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
            document.body.removeChild(t);
            return ok;
        }
    }
    // ---- saving ----
    function changed(now) {
        var focus = document.activeElement && document.activeElement.id;
        draw();
        if (focus && $(focus) && /^mp/.test(focus)) { var el = $(focus); el.focus(); if (el.type === 'text' && el.setSelectionRange && el.value) el.setSelectionRange(el.value.length, el.value.length); }
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(save, now ? 0 : 600);
    }
    function save() {
        saveTimer = null;
        if (!cur) return;
        var r = cur;
        api.post('remotes/save', { remote: r }).then(function (d) {
            if (d.error) { say(d.error, 'err'); return; }
            if (!r.id && d.id) r.id = d.id;
            if (d.appKey) appKey = d.appKey;
            if (d.key && r.key !== d.key) { r.key = d.key; draw(); }
            say('Saved', 'ok');
        })['catch'](function (e) { say(e.message, 'err'); });
    }
    // ---- grid geometry: the cell under a point ----
    function cellAt(ev) {
        var g = $('mrgrid').getBoundingClientRect(), cs = getComputedStyle($('mrgrid'));
        var cols = cs.gridTemplateColumns.split(' '), cw = parseFloat(cols[0]) || 64, gap = parseFloat(cs.columnGap) || 8;
        var x = Math.floor((ev.clientX - g.left) / (cw + gap)), y = Math.floor((ev.clientY - g.top) / (56 + gap));
        return { x: Math.max(0, Math.min(cur.cols - 1, x)), y: Math.max(0, Math.min(59, y)) };
    }
    function down(ev) {
        if (!cur) return;
        var t = ev.target;
        var rs = t.getAttribute && t.getAttribute('data-rs');
        while (t && t !== this && !(t.getAttribute && (t.getAttribute('data-mb') !== null || t.getAttribute('data-cx') !== null))) t = t.parentNode;
        if (!t || t === this) return;
        if (!editing) {
            var b0 = cur.buttons[+t.getAttribute('data-mb')];
            if (b0) { held = { b: b0, t: Date.now(), busy: false, n: 0 }; press(b0); }
            return;
        }
        if (t.getAttribute('data-cx') !== null) {           // empty cell: a new 1x1 button there
            var nb = { x: +t.getAttribute('data-cx'), y: +t.getAttribute('data-cy'), w: 1, h: 1, shape: 'rounded', color: '', label: '', glyph: '', code: '', via: '' };
            cur.buttons.push(nb); sel = nb; changed(); return;
        }
        var b = cur.buttons[+t.getAttribute('data-mb')], start = cellAt(ev);
        sel = b;
        drag = { b: b, resize: rs !== null && rs !== undefined, sx: start.x, sy: start.y, ox: b.x, oy: b.y, ow: b.w, oh: b.h, moved: false };
        ev.preventDefault();
        try { this.setPointerCapture(ev.pointerId); } catch (e) { /* old browser */ }
        draw();
    }
    function move(ev) {
        if (!drag) return;
        var c = cellAt(ev), b = drag.b, dx = c.x - drag.sx, dy = c.y - drag.sy;
        if (!dx && !dy && !drag.moved) return;
        drag.moved = true;
        if (drag.resize) {
            var w = Math.max(1, drag.ow + dx), h = Math.max(1, Math.min(6, drag.oh + dy));
            if ((w !== b.w || h !== b.h) && !taken(b.x, b.y, w, h, b)) { b.w = w; b.h = h; draw(); }
        } else {
            var x = drag.ox + dx, y = drag.oy + dy;
            if ((x !== b.x || y !== b.y) && !taken(x, y, b.w, b.h, b)) { b.x = x; b.y = y; draw(); }
        }
    }
    function up() {
        if (!drag) return;
        var moved = drag.moved;
        drag = null;
        if (moved) changed(true); else draw();
    }
    // A key set to repeat is sent again while it stays pressed: not before 450 ms after the press, and only once
    // the TV has answered the send before.
    var held = null;
    function release() { held = null; }
    function press(b) {
        var c = b.code ? codeOf(b.code) : null;
        if (!c) { say('This button has no code: Edit, then pick one', 'err'); return; }
        var via = b.via || cur.via, el = $('mrgrid').querySelector('[data-mb="' + cur.buttons.indexOf(b) + '"]');
        if (el) { el.className += ' mrhit'; setTimeout(function () { el.className = el.className.replace(' mrhit', ''); }, 250); }
        if (held && held.b === b) held.busy = true;
        say((via === 'remote' ? 'Sending from the smart remote: ' : 'Sending: ') + c.name + '…');
        function next(ok) {
            if (!held || held.b !== b) return;
            held.busy = false;
            if (!ok || !b.hold || c.proto === 'MACRO' || ++held.n >= 60) return;      // at most 60 sends for one hold
            setTimeout(function () { if (held && held.b === b && !held.busy) press(b); }, Math.max(60, 450 - (Date.now() - held.t)));
        }
        api.post(via === 'remote' ? 'rc/send' : 'send', { id: c.id }).then(function (r) {
            say(r.ok ? 'Sent “' + c.name + '”' + (via === 'remote' ? ' from the smart remote' : '') : (r.note || 'Failed'), r.ok ? 'ok' : 'err');
            api.sent();
            next(r.ok);
        })['catch'](function (e) { say(e.message, 'err'); next(false); });
    }
    // ---- remotes ----
    function pick(id) {
        cur = null;
        remotes.forEach(function (r) { if (r.id === id) cur = r; });
        if (!cur && remotes.length) cur = remotes[0];
        sel = null;
        try { localStorage.setItem('ir-remote', cur ? cur.id : ''); } catch (e) { /* no storage */ }
        draw();
    }
    // the page runs in a sandboxed frame: no prompt() or confirm(), so names are edited in place and a delete
    // asks for a second click
    function twice(button, text, act) {
        if (button.getAttribute('data-sure')) { button.removeAttribute('data-sure'); button.textContent = button.getAttribute('data-was'); act(); return; }
        button.setAttribute('data-sure', '1'); button.setAttribute('data-was', button.textContent); button.textContent = text;
        setTimeout(function () { if (button.getAttribute('data-sure')) { button.removeAttribute('data-sure'); button.textContent = button.getAttribute('data-was'); } }, 4000);
    }
    function create() {
        var r = { id: '', name: 'Remote ' + (remotes.length + 1), cols: 4, via: 'tv', buttons: [] };
        api.post('remotes/save', { remote: r }).then(function (d) {
            if (d.error) { say(d.error, 'err'); return; }
            r.id = d.id; r.key = d.key; if (d.appKey) appKey = d.appKey; remotes.push(r); editing = true; pick(r.id);
            $('mrname').focus(); $('mrname').select();
        })['catch'](function (e) { say(e.message, 'err'); });
    }
    function fill() {                                     // every saved code not on this remote yet, in free cells
        var on = {}, added = 0;
        cur.buttons.forEach(function (b) { if (b.code) on[b.code] = 1; });
        codes().forEach(function (c) {
            if (on[c.id]) return;
            var f = freeCell();
            if (!f) return;
            cur.buttons.push({ x: f.x, y: f.y, w: 1, h: 1, shape: 'rounded', color: '', label: '', glyph: '', code: c.id, via: '' });
            added++;
        });
        say(added ? 'Added ' + added + ' buttons' : 'Every saved code is on this remote already');
        if (added) changed(true);
    }
    function init(a) {
        api = a;
        var g = $('mrgrid');
        if (window.PointerEvent) { g.onpointerdown = down; g.onpointermove = move; g.onpointerup = up; g.onpointercancel = up; }
        else { g.onmousedown = down; document.addEventListener('mousemove', move); document.addEventListener('mouseup', up); }
        ['pointerup', 'pointercancel', 'mouseup', 'blur', 'pagehide'].forEach(function (ev) { window.addEventListener(ev, release); });
        document.addEventListener('visibilitychange', function () { if (document.hidden) release(); });
        $('mrs').onchange = function () { editing = false; pick(this.value); };
        $('mrnew').onclick = create;
        $('mredit').onclick = function () { editing = !editing; sel = null; if (!editing && saveTimer) { clearTimeout(saveTimer); save(); } draw(); };
        $('mrname').oninput = function () { cur.name = this.value.slice(0, 40) || 'Remote'; var o = $('mrs').options[$('mrs').selectedIndex]; if (o) o.textContent = cur.name; if (saveTimer) clearTimeout(saveTimer); saveTimer = setTimeout(save, 600); };
        $('mrdel').onclick = function () {
            twice(this, 'Delete it? Click again', function () {
                api.post('remotes/delete', { id: cur.id }).then(function () { remotes.splice(remotes.indexOf(cur), 1); editing = false; pick(''); say('Deleted; the codes stay in the library'); })['catch'](function (e) { say(e.message, 'err'); });
            });
        };
        $('mrcols').onchange = function () {
            var n = +this.value, wide = cur.buttons.some(function (b) { return b.x + b.w > n; });
            if (wide) { say('Move the buttons in the last columns first', 'err'); this.value = cur.cols; return; }
            cur.cols = n; changed();
        };
        $('mrvia').onchange = function () { cur.via = this.value; changed(); };
        $('mrfill').onclick = fill;
    }
    function load(list, key) {
        remotes = list || [];
        if (key !== undefined) appKey = key || '';
        var want = null;
        try { want = localStorage.getItem('ir-remote'); } catch (e) { want = null; }
        if (cur) want = cur.id;
        pick(want);
    }
    function codesChanged() { if (cur) draw(); }
    return { init: init, load: load, codesChanged: codesChanged };
})();
