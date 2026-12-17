// Virtual remote for the Shard's page: lays out a device's buttons by what their names mean.
// Names differ by database: Harmony "PowerToggle", "VolumeUp", "DirectionUp"; Flipper-IRDB "Power", "Vol_up", "Ok";
// irdb "KEY_POWER", "KEY_VOLUMEUP", "KEY_1". roleOf() maps them to one role; each role is placed once, everything
// else goes under "More". Buttons carry data-bs (their index) for the page to send. Plain ES5, runs in the page.
var VR = (function () {
    var SYN = {
        power: ['power', 'powertoggle', 'onoff', 'standby', 'pwr', 'powerbutton'],
        poweron: ['poweron', 'on', 'discreteon'],
        poweroff: ['poweroff', 'off', 'discreteoff'],
        source: ['source', 'input', 'inputselect', 'sourceselect', 'tvav', 'av', 'inputsource'],
        mute: ['mute', 'muting', 'audiomute'],
        dash: ['-', 'dash', 'minus', 'hyphen', '--'],
        prevch: ['channelprev', 'prech', 'prevch', 'previouschannel', 'last', 'lastchannel', 'jump', 'flashback', 'recall'],
        red: ['red', 'fred'], green: ['green', 'fgreen'], yellow: ['yellow', 'fyellow'], blue: ['blue', 'fblue'],
        up: ['up', 'directionup', 'cursorup', 'arrowup', 'navup'],
        down: ['down', 'directiondown', 'cursordown', 'arrowdown', 'navdown'],
        left: ['left', 'directionleft', 'cursorleft', 'arrowleft', 'navleft'],
        right: ['right', 'directionright', 'cursorright', 'arrowright', 'navright'],
        ok: ['ok', 'select', 'okay', 'confirm', 'enter', 'okenter', 'selectok'],
        back: ['back', 'return', 'backspace', 'goback'],
        home: ['home', 'smarthub', 'homemenu'],
        menu: ['menu', 'settings', 'setup', 'tools', 'options', 'option'],
        info: ['info', 'display', 'osd', 'information', 'disp'],
        exit: ['exit', 'quit'],
        guide: ['guide', 'epg', 'tvguide'],
        volup: ['volumeup', 'volup', 'vol+', 'volplus', 'volume+', 'vu'],
        voldn: ['volumedown', 'voldn', 'voldown', 'vol-', 'volminus', 'volume-', 'vd'],
        chup: ['channelup', 'chup', 'ch+', 'chnext', 'channelnext', 'progup', 'pageup', 'chplus'],
        chdn: ['channeldown', 'chdn', 'ch-', 'chprev', 'chdown', 'channelprevious', 'progdown', 'pagedown', 'chminus'],
        rew: ['rewind', 'rew', 'fastrewind', 'reverse', 'rwd'],
        play: ['play'], pause: ['pause'], playpause: ['playpause', 'play/pause'], stop: ['stop'],
        ff: ['fastforward', 'ff', 'forward', 'fwd', 'ffwd'],
        rec: ['record', 'rec'],
        prev: ['prev', 'previous', 'skipback', 'skipprevious', 'skipprev', 'skipreverse'],
        next: ['next', 'skipforward', 'skipnext', 'skipfwd'],
        netflix: ['netflix'], prime: ['primevideo', 'prime', 'amazon', 'amazonvideo'], youtube: ['youtube'],
        disney: ['disney', 'disneyplus', 'disney+'], web: ['webbrowser', 'web', 'internet', 'browser']
    };
    var ROLE = {};
    Object.keys(SYN).forEach(function (r) { SYN[r].forEach(function (n) { ROLE[n] = r; }); });
    function roleOf(name) {
        var n = String(name || '').toLowerCase().replace(/^key_/, '').replace(/[\s_.]+/g, '');
        var m = /^(?:number|num|digit|btn|key)?([0-9])$/.exec(n);
        if (m) return 'n' + m[1];
        if (ROLE[n]) return ROLE[n];
        var plain = n.replace(/[^a-z0-9+\-]/g, '');
        return ROLE[plain] || null;
    }
    function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
    // A key's face: a symbol that icons.js draws as SVG (fonts lack many of them, or show colour emoji), or a word.
    var ICON = { up: '▲', down: '▼', left: '◀', right: '▶', volup: '+', voldn: '−', chup: '˄', chdn: '˅',
        play: '▶', pause: '⏸', playpause: '⏯', stop: '⏹', rew: '⏪', ff: '⏩', rec: '⏺', prev: '⏮', next: '⏭',
        power: '⏻', mute: '🔇', poweron: 'On', poweroff: 'Off', ok: 'OK', dash: '–', prevch: 'Prev', prime: 'Prime', web: 'Web' };
    function face(t) { return (typeof irIcon === 'function' && irIcon(t)) || esc(t); }
    function pretty(name) { return String(name).replace(/^KEY_/i, '').replace(/_/g, ' ').replace(/([a-z])([A-Z0-9])/g, '$1 $2'); }
    // buttons: [{ name, code? }] -> { html, mapped }
    function render(buttons) {
        var at = {}, used = {};
        buttons.forEach(function (b, i) {
            if (!b.code) return;
            var r = roleOf(b.name);
            if (r && at[r] === undefined) at[r] = i;
        });
        function has(r) { return at[r] !== undefined; }
        function key(r, cls, txt) {
            var i = at[r]; used[i] = 1;
            return '<button class="k ' + (cls || '') + '" data-bs="' + i + '" title="' + esc(buttons[i].name) + '">' + face(txt || ICON[r] || pretty(buttons[i].name)) + '</button>';
        }
        var h = '', top = [];
        ['source', 'mute'].forEach(function (r) { if (has(r)) top.push(key(r)); });
        var pw = has('power') ? 'power' : has('poweron') ? 'poweron' : null;
        if (pw || top.length) h += '<div class="vrow">' + (pw ? key(pw, 'pw', '⏻') : '') + top.join('') + '</div>';
        var disc = ['poweron', 'poweroff'].filter(function (r) { return r !== pw && has(r); });
        if (disc.length) h += '<div class="vrow">' + disc.map(function (r) { return key(r, '', r === 'poweron' ? 'Power on' : 'Power off'); }).join('') + '</div>';
        var digits = 0;
        for (var d = 0; d < 10; d++) if (has('n' + d)) digits++;
        if (digits >= 9) {
            var cells = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9', 'dash', 'n0', 'prevch'];
            h += '<div class="vnum">' + cells.map(function (r) { return has(r) ? key(r, '', r.charAt(0) === 'n' && r.length === 2 ? r.charAt(1) : null) : '<span></span>'; }).join('') + '</div>';
        }
        var cols = [['red', '#c33'], ['green', '#2a2'], ['yellow', '#cc2'], ['blue', '#24c']];
        if (cols.filter(function (c) { return has(c[0]); }).length >= 3) {
            h += '<div class="vcol">' + cols.map(function (c) {
                if (!has(c[0])) return '<span></span>';
                used[at[c[0]]] = 1;
                return '<button class="k" data-bs="' + at[c[0]] + '" title="' + esc(buttons[at[c[0]]].name) + '" style="background:' + c[1] + '"></button>';
            }).join('') + '</div>';
        }
        var around = ['back', 'home', 'menu', 'info', 'exit', 'guide'].filter(has).slice(0, 4);
        var pad = ['up', 'down', 'left', 'right'].filter(has).length >= 3;
        if (pad) {
            if (around.length) h += '<div class="vcorner">' + around.slice(0, 2).map(function (r) { return key(r); }).join('') + '</div>';
            h += '<div class="vpad">' + (has('up') ? key('up', 'u') : '') + (has('left') ? key('left', 'l') : '') + (has('ok') ? key('ok', 'vok') : '<span class="vok"></span>') +
                (has('right') ? key('right', 'r') : '') + (has('down') ? key('down', 'd') : '') + '</div>';
            if (around.length > 2) h += '<div class="vcorner">' + around.slice(2).map(function (r) { return key(r); }).join('') + '</div>';
        } else if (around.length) h += '<div class="vcorner">' + around.map(function (r) { return key(r); }).join('') + '</div>';
        var vol = has('volup') && has('voldn'), ch = has('chup') && has('chdn');
        if (vol || ch) {
            // between the rockers: up to two sound or hub keys that have no place of their own
            var mid = [];
            buttons.forEach(function (bt, i) {
                if (mid.length < 2 && bt.code && !used[i] && roleOf(bt.name) === null && /sound|smart ?hub|channel ?list|subtitle|audio/i.test(pretty(bt.name))) {
                    used[i] = 1;
                    mid.push('<button class="k" data-bs="' + i + '" title="' + esc(bt.name) + '">' + esc(pretty(bt.name)) + '</button>');
                }
            });
            h += '<div class="vrock">' + (vol ? '<div class="rk">' + key('volup') + '<span>VOL</span>' + key('voldn') + '</div>' : '<span class="rkgap"></span>') +
                '<div class="vmid">' + mid.join('') + '</div>' +
                (ch ? '<div class="rk">' + key('chup') + '<span>CH</span>' + key('chdn') + '</div>' : '<span class="rkgap"></span>') + '</div>';
        }
        var tr = ['prev', 'rew', 'play', 'playpause', 'pause', 'ff', 'next', 'stop', 'rec'].filter(has);
        if (tr.length) h += '<div class="vtr">' + tr.map(function (r) { return key(r); }).join('') + '</div>';
        var apps = ['netflix', 'prime', 'youtube', 'disney', 'web'].filter(has);
        if (apps.length) h += '<div class="vapp">' + apps.map(function (r) { return key(r, '', ICON[r] || pretty(buttons[at[r]].name)); }).join('') + '</div>';
        var rest = [];
        buttons.forEach(function (b, i) { if (b.code && !used[i]) rest.push('<button class="k" data-bs="' + i + '" title="' + esc(b.name) + '">' + esc(pretty(b.name)) + '</button>'); });
        if (rest.length) h += '<div class="vlbl">More (' + rest.length + ')</div><div class="vmore">' + rest.join('') + '</div>';
        return { html: '<div class="vrc">' + h + '</div>', mapped: Object.keys(used).length };
    }
    return { roleOf: roleOf, render: render };
})();
