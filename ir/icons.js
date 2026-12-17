// Key symbols of My remotes as small SVG drawings (24x24, drawn in the key's text colour). Phones lack many of
// these characters in their fonts (U+23FB power shows as a box on Android) or draw them as colour emoji, so the
// stored symbol is the character and the page draws this instead. "f" marks a filled shape. Plain ES5.
var IR_ICONS = {
    '⏻': '<path d="M12 3v8"/><path d="M6.4 6.6a8 8 0 1 0 11.2 0"/>',
    '▲': '<path class="f" d="M12 6l7.5 12h-15z"/>',
    '▼': '<path class="f" d="M12 18L4.5 6h15z"/>',
    '◀': '<path class="f" d="M6 12l12-7.5v15z"/>',
    '▶': '<path class="f" d="M18 12L6 4.5v15z"/>',
    '+': '<path d="M12 5v14M5 12h14"/>',
    '−': '<path d="M5 12h14"/>',
    '˄': '<path d="M6 15l6-6 6 6"/>',
    '˅': '<path d="M6 9l6 6 6-6"/>',
    '⏯': '<path class="f" d="M3 5.5l8 6.5-8 6.5z"/><path d="M15 6v12M20 6v12"/>',
    '⏸': '<path d="M8 5v14M16 5v14"/>',
    '⏹': '<path class="f" d="M6 6h12v12H6z"/>',
    '⏪': '<path class="f" d="M11.5 6v12L3 12zM21 6v12l-8.5-6z"/>',
    '⏩': '<path class="f" d="M12.5 6v12l8.5-6zM3 6v12l8.5-6z"/>',
    '⏮': '<path class="f" d="M19 6v12l-10-6z"/><path d="M6 6v12"/>',
    '⏭': '<path class="f" d="M5 6v12l10-6z"/><path d="M18 6v12"/>',
    '⏺': '<circle class="f" cx="12" cy="12" r="6.5"/>',
    '🔇': '<path class="f" d="M3 9h4l5-4v14l-5-4H3z"/><path d="M16 9l5 6M21 9l-5 6"/>',
    '🔈': '<path class="f" d="M5 9h4l5-4v14l-5-4H5z"/><path d="M17.5 9.5a3.5 3.5 0 0 1 0 5"/>',
    '🔊': '<path class="f" d="M3 9h4l5-4v14l-5-4H3z"/><path d="M15.5 9a4 4 0 0 1 0 6M18.5 6.5a7.5 7.5 0 0 1 0 11"/>',
    '↩': '<path d="M9 15l-5-5 5-5"/><path d="M4 10h10a6 6 0 0 1 0 12h-3"/>',
    '⌂': '<path d="M3 11.5L12 4l9 7.5"/><path d="M5.5 10v10h13V10"/>',
    '☰': '<path d="M4 6.5h16M4 12h16M4 17.5h16"/>',
    'ℹ': '<circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><circle class="f" cx="12" cy="7.6" r="1.2"/>',
    '☀': '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/>',
    '☾': '<path d="M19.5 14.5A8 8 0 1 1 9.5 4.5a6.5 6.5 0 0 0 10 10z"/>',
    '⏱': '<circle cx="12" cy="13.5" r="7.5"/><path d="M12 9.5v4l2.5 2M9.5 3h5"/>',
    '❄': '<path d="M12 2.5v19M3.8 7.2l16.4 9.6M20.2 7.2L3.8 16.8M9.5 4.5L12 7l2.5-2.5M9.5 19.5L12 17l2.5 2.5"/>',
    '💧': '<path d="M12 3.5s6.5 7 6.5 11a6.5 6.5 0 0 1-13 0c0-4 6.5-11 6.5-11z"/>',
    '🌀': '<circle cx="12" cy="12" r="2"/><path d="M12 10c-1-4 0-7 3-7s3 4-1 7M14 12c4-1 7 0 7 3s-4 3-7-1M12 14c1 4 0 7-3 7s-3-4 1-7M10 12c-4 1-7 0-7-3s4-3 7 1"/>'
};
function irIcon(ch) {
    var p = IR_ICONS[ch];
    return p ? '<svg class="mri" viewBox="0 0 24 24" aria-hidden="true">' + p + '</svg>' : '';
}
if (typeof module !== 'undefined') module.exports = { IR_ICONS: IR_ICONS, irIcon: irIcon };
