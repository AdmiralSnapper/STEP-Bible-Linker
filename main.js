const { Plugin, PluginSettingTab, Modal, MarkdownRenderer, Setting, requestUrl, Notice, AbstractInputSuggest, TFolder, setIcon, EditorSuggest } = require('obsidian');

//STEP BIBLE LOCAL SERVER =======================================================
// STEP Bible is only ever read from the user's own local installation. The
// online site is never fetched: its terms don't cover a third party rendering
// its pages, and the local install is the copy the user already has.
const LOCAL_STEP_BASE = "http://localhost:8989/";

//SETTINGS ======================================================================
/**
 * @typedef {Object} StepBibleLinkerSettings
 * @property {string[]} globalVersions - Master list and ordering of versions configured in settings
 * @property {string[]} localVersions - Active versions toggled in search modal and used in links
 */

// Colour used when a list or folder category has none of its own. Notes
// outside a list or folder category are not scanned at all, so there is no
// vault-wide bar colour any more.
const FALLBACK_BAR_COLOUR = "#17758f";

// HIGHLIGHT SPEC ================================================================
// A reference link can carry, hidden in its URL fragment, which words of its
// passage to mark: "#h1-3,4ESV" is words 1 to 3 and word 4 of the reference
// in the ESV; "#h1-3ESV,5-6KJV" holds two versions' marks at once. Words are
// numbered continuously over the whole reference from 1, counting the words
// of the passage text. A group with no version ("#h2,5") applies to every
// version. The fragment is never sent to the server: STEP ignores it.

const HL_FRAGMENT_RE = /#h([0-9A-Za-z,\-]+)\s*$/;
const HL_TOKEN_RE = /^(\d+)(?:-(\d+))?([A-Za-z][A-Za-z0-9_]*)?$/;
// The light grey the popouts and the note editor mark a few words with:
// faint and transparent, so the words stay plainly readable.
const HL_WORD_STYLE = "background-color:rgba(190,190,190,0.10);border-radius:3px;box-decoration-break:clone;-webkit-box-decoration-break:clone;";

// "#h1-3,4ESV" / a whole URL with that fragment -> [{version, ranges}] or null.
// Ranges are inclusive [from, to] word numbers, in reading order.
function parseHighlightSpec(text) {
    const raw = String(text == null ? "" : text);
    let m = raw.match(HL_FRAGMENT_RE);
    if (!m) {
        // A link target may have its fragment written percent-encoded
        // (%23h1-3%2CESV): read it decoded rather than missing it.
        try { m = decodeURIComponent(raw).match(HL_FRAGMENT_RE); } catch (e) { m = null; }
    }
    if (!m) return null;
    const groups = [];
    let pending = [];
    let sawAnything = false;
    for (const token of m[1].split(",")) {
        const t = HL_TOKEN_RE.exec(token.trim());
        if (!t) return null;
        const from = parseInt(t[1], 10);
        const to = t[2] !== undefined ? parseInt(t[2], 10) : from;
        if (!(from > 0) || to < from) return null;
        pending.push([from, to]);
        sawAnything = true;
        if (t[3]) {
            groups.push({ version: t[3], ranges: pending });
            pending = [];
        }
    }
    if (pending.length) groups.push({ version: "", ranges: pending });
    return sawAnything ? groups : null;
}

// The fragment text for a spec, e.g. "#h1-3,4ESV,5-6KJV".
function serializeHighlightSpec(groups) {
    const parts = [];
    for (const g of groups || []) {
        const ranges = (g && g.ranges) || [];
        ranges.forEach((r, i) => {
            let s = r[0] === r[1] ? String(r[0]) : `${r[0]}-${r[1]}`;
            if (i === ranges.length - 1 && g.version) s += g.version;
            parts.push(s);
        });
        if (!ranges.length && g && g.version) parts.push(g.version);
    }
    return parts.length ? "#h" + parts.join(",") : "";
}

// The ranges that apply to one version: every unversioned group plus the
// group(s) naming this version. Null when the spec names other versions only
// — the caller then marks the whole verse(s) instead.
function highlightSpecForVersion(groups, version) {
    if (!groups || !groups.length) return null;
    const want = String(version == null ? "" : version).toLowerCase();
    let out = [];
    let matched = false;
    for (const g of groups) {
        const gv = String(g.version || "").toLowerCase();
        if (!gv || gv === want) {
            matched = true;
            out = out.concat(g.ranges || []);
        }
    }
    if (!matched) return null;
    return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

// Every word number the spec names, whatever version it belongs to.
function allHighlightRanges(groups) {
    let out = [];
    for (const g of groups || []) out = out.concat(g.ranges || []);
    return out;
}

function stripHighlightFragment(url) {
    return String(url == null ? "" : url).replace(HL_FRAGMENT_RE, "");
}

// The URL with its "#h..." fragment swapped for this spec (or removed when
// there is none). Any other fragment is left as it was.
function withHighlightSpec(url, groups) {
    const base = stripHighlightFragment(url);
    const frag = serializeHighlightSpec(groups);
    return frag ? base + frag : base;
}

// A link's display text carries a trailing "*" when the link marks a
// highlighted passage: "Genesis 1:1*". The star is display only — every
// lookup reads the URL — so the parsing side strips it (stripHighlightStar).
function withHighlightStar(label, on) {
    const base = String(label == null ? "" : label).replace(/\*+\s*$/g, "").replace(/\s+$/, "");
    return on ? base + "*" : base;
}
function stripHighlightStar(label) {
    return String(label == null ? "" : label).replace(/\*+\s*$/g, "");
}

// Sort and coalesce overlapping or touching ranges into one list.
function collapseHighlightRanges(ranges) {
    const list = (ranges || [])
        .map((r) => [parseInt(r[0], 10), parseInt(r[1], 10)])
        .filter((r) => r[0] > 0 && r[1] >= r[0])
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out = [];
    for (const r of list) {
        const last = out[out.length - 1];
        if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
        else out.push([r[0], r[1]]);
    }
    return out;
}

// Drop every range (whatever version it names) that overlaps the words
// [from, to]: a click on a marked block takes that mark off the link again.
// A group left with no ranges goes with it, so an emptied spec serialises to
// no fragment at all (and the link's "*" comes off).
function removeHighlightWords(groups, from, to) {
    const a = parseInt(from, 10);
    const b = parseInt(to, 10);
    if (!(a > 0) || !(b >= a)) return (groups || []).slice();
    const out = [];
    for (const g of groups || []) {
        const keep = (g.ranges || []).filter((r) => !(r[0] <= b && r[1] >= a));
        if (keep.length) out.push({ version: g.version || "", ranges: keep });
    }
    return out;
}

// The spec's groups with ranges added for a version — added alongside what
// that version already has (the link then carries them comma delimited), not
// replacing it. Overlapping or touching ranges become one.
function mergeHighlightGroups(groups, version, ranges) {
    const v = String(version == null ? "" : version);
    const out = [];
    let hit = false;
    for (const g of groups || []) {
        if (String(g.version || "").toLowerCase() === v.toLowerCase()) {
            hit = true;
            const all = (g.ranges || []).concat(ranges || []);
            const collapsed = collapseHighlightRanges(all);
            if (collapsed.length) out.push({ version: g.version || v, ranges: collapsed });
        } else out.push({ version: g.version || "", ranges: (g.ranges || []).slice() });
    }
    if (!hit && ranges && ranges.length) {
        const collapsed = collapseHighlightRanges(ranges);
        if (collapsed.length) out.push({ version: v, ranges: collapsed });
    }
    return out;
}

// The versions a STEP URL names, in order ("?q=version=ESV@version=THOT@...").
function versionsOfUrl(url) {
    const out = [];
    const s = String(url == null ? "" : url);
    const re = /version=([A-Za-z0-9_-]+)/g;
    let m;
    while ((m = re.exec(s)) !== null) out.push(m[1]);
    return out;
}

function firstVersionOfUrl(url) {
    const v = versionsOfUrl(url);
    return v.length ? v[0] : "";
}

// The words of a piece of text, as the pieces a word number counts: runs
// of letters and digits, an apostrophe inside a word kept with it ("God's"
// is one word). Punctuation around a word is not part of the count.
// The same reading is used in the page (StepInterfaceDOM._verseWords).
const HL_WORD_SOURCE = "[\\p{L}\\p{N}]+(?:['\\u2019][\\p{L}\\p{N}]+)*";
function highlightWordCount(text) {
    const m = String(text == null ? "" : text).match(new RegExp(HL_WORD_SOURCE, "gu"));
    return m ? m.length : 0;
}

// Wrap `text` for display with its marked words in a light grey span.
// `wordStart` is the 1-based number of the text's first word over the whole
// reference. With no spec nothing is marked; with a spec naming another
// version only, the verse(s) whose words the spec names are marked whole.
// A run of marked words is one span — one continuous block with the words
// and the spaces and punctuation between them — not one span per word.
// `escape` turns text into HTML (identity when the caller inserts raw).
function highlightMarkup(text, wordStart, groups, version, escape) {
    const esc = escape || ((s) => s);
    const t = String(text == null ? "" : text);
    const count = highlightWordCount(t);
    const spanEnd = wordStart + count - 1;
    if (!groups || !groups.length || !count) return { html: esc(t), count };
    let ranges = highlightSpecForVersion(groups, version);
    let whole = false;
    if (!ranges) {
        const all = allHighlightRanges(groups);
        whole = all.some((r) => r[0] <= spanEnd && r[1] >= wordStart);
        if (!whole) return { html: esc(t), count };
    }
    // Each block says which words it covers, so a click on it can take
    // exactly those words off the link.
    const mark = (s, a, b) => `<span class="step-hl-word" data-hl-a="${a}" data-hl-b="${b}" style="${HL_WORD_STYLE}">${esc(s)}</span>`;
    if (whole) return { html: mark(t, wordStart, spanEnd), count };
    const re = new RegExp(HL_WORD_SOURCE, "gu");
    let out = "";
    let last = 0;
    let wi = wordStart;
    // The run being collected: where it starts in `t`, where it ends, and
    // whether it is open. Consecutive marked words merge into one run.
    let runStart = -1;
    let runEnd = -1;
    let runFrom = 0;
    let runTo = 0;
    const flush = () => {
        if (runStart < 0) return;
        out += esc(t.slice(last, runStart));
        out += mark(t.slice(runStart, runEnd), runFrom, runTo);
        last = runEnd;
        runStart = -1;
        runEnd = -1;
    };
    let m;
    while ((m = re.exec(t)) !== null) {
        const hit = ranges.some((r) => wi >= r[0] && wi <= r[1]);
        if (hit) {
            if (runStart < 0) { runStart = m.index; runFrom = wi; }
            runEnd = m.index + m[0].length;
            runTo = wi;
        } else {
            flush();
        }
        wi++;
    }
    flush();
    out += esc(t.slice(last));
    return { html: out, count };
}

// The words of a passage text element a selection covers, as inclusive word
// ranges numbered from 1 over the whole text, or null when the selection
// covers no word. A word partly selected counts (the whole word is named).
// The text is read word for word in document order, counting the same words
// highlightMarkup numbers; the verse label (<strong>) is not passage text.
function highlightSelectionRanges(container) {
    if (!container) return null;
    const doc = container.ownerDocument || document;
    let sel = null;
    try { sel = doc.getSelection ? doc.getSelection() : null; } catch (e) { sel = null; }
    if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
    const ranges = [];
    for (let i = 0; i < sel.rangeCount; i++) {
        try { ranges.push(sel.getRangeAt(i).cloneRange()); } catch (e) { /* skip */ }
    }
    if (!ranges.length) return null;
    // Each verse is its own paragraph (a direct child of the container), so
    // a word's block says which verse it belongs to.
    const blockOf = (el) => {
        let cur = el;
        while (cur && cur.parentElement && cur.parentElement !== container) cur = cur.parentElement;
        if (!cur || cur === container || !cur.parentElement) return container;
        const tag = String(cur.tagName || "").toUpperCase();
        return (tag === "P" || tag === "DIV") ? cur : container;
    };
    const words = [];
    const blocks = [];
    const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
    const re = new RegExp(HL_WORD_SOURCE, "gu");
    let node;
    while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (parent && parent.closest && parent.closest("strong")) continue;
        const text = node.nodeValue || "";
        const block = parent ? blockOf(parent) : container;
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(text)) !== null) {
            const wr = doc.createRange();
            wr.setStart(node, m.index);
            wr.setEnd(node, m.index + m[0].length);
            const hit = ranges.some((s) => {
                try {
                    // compareBoundaryPoints(START_TO_END, s) compares this
                    // range's end with s's start, and END_TO_START compares
                    // this range's start with s's end: they overlap when the
                    // first is after s's start and the second before s's end.
                    return wr.compareBoundaryPoints(Range.START_TO_END, s) > 0
                        && wr.compareBoundaryPoints(Range.END_TO_START, s) < 0;
                } catch (e) { return false; }
            });
            words.push(hit);
            blocks.push(block);
        }
    }
    // A selection of complete verses only is not a granular highlight: the
    // reference already names those verses, so nothing is marked. But once
    // any verse is only partly selected the highlight is the whole selection
    // — the complete verses inside it are marked too, not dropped — so a
    // selection from the middle of verse 1 to the end of verse 2 marks all of
    // it rather than just the tail of verse 1.
    const totals = new Map();
    words.forEach((hit, i) => {
        const b = blocks[i];
        const t = totals.get(b) || { all: 0, hit: 0 };
        t.all++;
        if (hit) t.hit++;
        totals.set(b, t);
    });
    const touched = Array.from(totals.values()).filter((t) => t.hit > 0);
    if (touched.length && touched.every((t) => t.all > 0 && t.hit === t.all)) return null;
    const out = [];
    let any = false;
    words.forEach((hit, i) => {
        if (!hit) return;
        any = true;
        const n = i + 1;
        const last = out[out.length - 1];
        if (last && n === last[1] + 1) last[1] = n;
        else out.push([n, n]);
    });
    return any ? out : null;
}

// The formats {{date}} and {{time}} in a template are written with when
// nothing more specific is set. Declared here because DEFAULT_SETTINGS uses
// the date one.
const TEMPLATE_DATE_DEFAULT = "DD/MM/YYYY";
const TEMPLATE_TIME_DEFAULT = "HH:mm";

/** @type {StepBibleLinkerSettings} */
const DEFAULT_SETTINGS = {
    globalVersions: ["ESV", "THOT", "SBLG"],
    localVersions: ["ESV", "THOT", "SBLG"],
    typedColours: {},
    // A list file's default source: new sections filed into that list start
    // with this source in their heading, unless the editor changes it.
    // Keyed by the list file's basename, like typedColours.
    listDefaultSources: {},
    // A list file's template: the note whose text a new section filed into
    // that list starts its body with (the heading stays the section's own).
    // Keyed by basename; the value is the template note's vault path.
    listTemplates: {},
    // Where a list's note editor opens: "popout" (its own window) or "tab"
    // (an ordinary tab in the main window). Keyed by the list file's
    // basename, like typedColours. A list with no entry opens a popout.
    noteOpenModes: {},
    // Whether a list's editor shows the passage's verses above the note.
    // Keyed by basename; an absent entry means shown. Turned off, the editor
    // is just its bar and the note: nothing about the note changes.
    listShowPassage: {},
    // Whether a list's notes made from a STEP text selection record the
    // words selected ("granular selection") in the reference link's hidden
    // #h fragment. Keyed by basename; an absent entry means on.
    listGranularSelection: {},
    // Where the caret starts when a list's note editor opens: "title",
    // "ref", "source" or "text". Keyed by basename; absent means the title.
    listCaretTargets: {},
    // Whether a list shows crosslinks that sit entirely inside the section's
    // own passage. Keyed by basename; an absent entry means shown. Turned
    // off, a reference written inside the section that is already covered by
    // its heading draws no crosslink bar: the section's own bar already spans
    // those verses.
    listScopedCrosslinks: {},
    noteTypesFolder: "",
    // The moment format {{date}} in a template is written with. Empty falls
    // back to the core Templates plugin's own date format, so a template
    // reads the same however the note is made. Any moment format works
    // ("D MMMM YYYY", "YYYY/MM/DD", ...), and {{date:FORMAT}} overrides it
    // inline.
    templateDateFormat: TEMPLATE_DATE_DEFAULT,
    // Per-folder settings for ordinary notes, keyed by vault folder path.
    // A note takes the settings of its closest configured ancestor folder.
    // Each entry: { colour, template, refPlacement, srcPlacement, openMode,
    // showPassage, caretTarget, showScopedCrosslinks } — where notes in the
    // folder keep their passage and their source, where their editor opens
    // ("popout" or "tab"), whether it shows the passage, where its caret
    // starts, and whether references already covered by the note's own
    // passage still draw a crosslink bar.
    folderSettings: {},
    // Skip the text popout when the verses are already on the STEP page.
    popoutVisiblePassages: true,
    // Always open a searched reference in a fresh tab. Turned off, an open
    // STEP pane is reused instead.
    alwaysOpenNewStepTab: false,
    // Draw a pinned note bar in the right-hand gutter of the STEP page rather
    // than the left one, so the notes a reader has opened are the ones on the
    // right. Pinning it again unpins it and it returns to the left gutter.
    movePinnedBarsRight: false,
    // The destination picked last in the Add note tab, re-selected when that
    // tab is next opened. { kind: "folder"|"list"|"listNew", path } — path is
    // the folder or the list file; a list's *new note* row has no path.
    lastAddDest: null,
    // The note the reader was last in, so the drag-to-pick-a-range bar in STEP
    // can wear the colour of the note they last worked on.
    lastNotePath: "",
};
// Ink for text placed on a coloured bar: pure black or pure white, whichever
// the bar can carry better. A list colour is user-chosen, so it may be light.
function barInk(hex) {
    const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return "#ffffff";
    let h = m[1];
    if (h.length === 3) h = h.split("").map(c => c + c).join("");
    const p = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
    const lin = (c) => {
        c = c / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    const L = 0.2126 * lin(p[0]) + 0.7152 * lin(p[1]) + 0.0722 * lin(p[2]);
    return L > 0.45 ? "#000000" : "#ffffff";
}

class FolderSuggest extends AbstractInputSuggest {
    constructor(app, inputEl, onPick) {
        super(app, inputEl);
        this._inputEl = inputEl;
        this.onPick = onPick;
    }

    getSuggestions(query) {
        const q = query.toLowerCase();
        return this.app.vault.getAllLoadedFiles()
            .filter(f => f instanceof TFolder && f.path !== "/" && f.path.toLowerCase().includes(q))
            .map(f => f.path);
    }

    renderSuggestion(path, el) {
        el.setText(path);
    }

    selectSuggestion(path) {
        writeSuggestInput(this, path);
        this.close();
        if (this.onPick) this.onPick(path);
    }
}
// Sections inside a list note are marked by a level-1 heading: the largest
// Obsidian heading, "# ". Nothing else splits a note — a deeper heading is
// ordinary content inside its section, and blank lines mean nothing.
//
// The heading carries the section's reference and, optionally, its title and
// source:
//   # ([Numbers 22-24](url))
//   # ([Numbers 22-24](url)) Test title. | [[EV Numbers]]
//   # A section with no verse | [[Somewhere]]
// Text after the link is the title; text after a "|" in it is the source.
// A heading with no reference is a section with no verse, which sorts to the
// end of the file.
const SECTION_HEADING_RE = /^#[ \t]+\S/;

// A heading line, broken into its reference links, title and source.
function parseSectionHeading(line) {
    const text = String(line == null ? "" : line).replace(/^#[ \t]+/, "").trim();
    const linkRe = /\[([^\]]+)\]\(([^)]*reference=[^)]*)\)/g;
    const refs = [];
    let m;
    while ((m = linkRe.exec(text)) !== null) {
        let raw = m[2].trim();
        try { raw = decodeURIComponent(raw); } catch (e) { /* keep as written */ }
        refs.push({ refText: (m[1] || "").trim(), refRaw: raw });
    }
    // The empty "()" left behind by a "([link])" wrapper is not content.
    const rest = text.replace(linkRe, "").replace(/\(\s*\)/g, "").trim();
    let title = rest;
    let source = "";
    const bar = rest.indexOf("|");
    if (bar >= 0) {
        title = rest.slice(0, bar).trim();
        source = rest.slice(bar + 1).trim();
    }
    return {
        refs, title, source, hasRef: refs.length > 0,
        refText: refs.length ? refs[0].refText : "",
        refRaw: refs.length ? refs[0].refRaw : "",
    };
}

// The heading line for a section: the reference links, then the title, then
// "| source". With no reference the heading is just the title, which is how a
// section not attached to a verse is written.
function sectionHeadingLine(links, title, source) {
    const t = String(title == null ? "" : title).trim();
    const s = String(source == null ? "" : source).trim();
    const head = (links || []).filter(Boolean).join(" ");
    let out = "#";
    if (head) out += " " + head;
    if (t) out += " " + t;
    if (s) out += " | " + s;
    // A heading needs text after the "#"; an empty section still needs one.
    return out.trim() === "#" ? "# " : out;
}

// The reference a link target carries, e.g. "Numbers.22.22" from
// "...&reference=Numbers.22.22&options=...". Null when the link has none.
function refFromLinkTarget(target) {
    // A #h... highlight fragment is not part of the reference.
    const t = String(target || "").replace(HL_FRAGMENT_RE, "");
    const at = t.indexOf("reference=");
    if (at < 0) return null;
    let raw = t.slice(at + "reference=".length).split("&")[0].trim();
    try { raw = decodeURIComponent(raw); } catch (e) { /* as written */ }
    return raw || null;
}

// The canonical range a raw reference covers ("Numbers.22.22",
// "Numbers.22-Numbers.24", "Genesis.1.1-1.3"), or null when it can't be read.
function canonSpanOfRef(raw) {
    if (!raw) return null;
    const b = canonBounds(normaliseRefRange(raw));
    return b ? { start: b.start, span: b.end - b.start } : null;
}

// The folder a vault path lives in ("" at the vault root).
function dirOfPath(path) {
    const p = String(path || "");
    const i = p.lastIndexOf("/");
    return i < 0 ? "" : p.slice(0, i);
}

// A list note is a markdown file directly inside the Bible notes folder.
// Subfolders of it are ordinary notes: only the folder itself marks lists.
function isListNotePath(path, notesFolder) {
    const f = String(notesFolder || "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
    if (!f) return false;
    return dirOfPath(String(path || "").replace(/^\/+/, "")) === f;
}

// A throwaway file written by the note editor's popout. Transient by design:
// it is never a list, never a destination, and never scanned for bars.
const DRAFT_FILE_RE = /^Note draft \d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}( \d+)?\.md$/;
function isDraftFilePath(path) {
    const p = String(path || "");
    return DRAFT_FILE_RE.test(p.slice(p.lastIndexOf("/") + 1));
}


// The heading in a source file that stands for a section reference, as an
// Obsidian link target ("EV Numbers#Numbers 22-24 | Sermons"), or null when
// the file has no such heading. Compares loosely: the reference is written
// with dots ("Numbers.22-24") while a heading is written as prose and may
// carry a title and a source after it, so both sides are reduced to
// lowercase letters and digits and the heading must START with the reference.
function headingLinkFor(app, target, sourcePath, ref) {
    try {
        const want = String(ref || "").trim();
        if (!want) return target;
        const wantBounds = canonBoundsOfBarRef(want) || canonBounds(want);
        if (!wantBounds) return target;
        const file = app.metadataCache.getFirstLinkpathDest(String(target).split("#")[0].trim(), sourcePath || "");
        if (!file) return target;
        const cache = app.metadataCache.getFileCache(file);
        const headings = (cache && cache.headings) || [];
        if (!headings.length) return target;
        // A heading reads "Numbers 22-24 | Sermons ([[EV Numbers]])" or
        // "Genesis 1:2", so the reference is read off its front: the book
        // name is matched against the known books (longest first, so
        // "1 Samuel" wins over "Samuel") and the numbers after it parsed as
        // chapter[:verse][-end]. Comparing the canonical START means a
        // chapter heading and a verse heading are not confused for one
        // another, while a range still matches the chapter it begins at.
        const books = (typeof BibleInformation !== "undefined" ? BibleInformation.getBookOrder() : [])
            .slice().sort((a, b) => b.length - a.length);
        const readRef = (text) => {
            const t = String(text || "").toLowerCase().replace(/^#+\s*/, "");
            const book = books.find((b) => t.startsWith(String(b).toLowerCase()));
            if (!book) return null;
            const rest = t.slice(String(book).length);
            const m = rest.match(/^\s*(\d+)(?:\s*[.:]\s*(\d+))?(?:\s*[-\u2013]\s*(?:(\d+)\s*[.:]\s*)?(\d+))?/);
            if (!m) return null;
            const ch = m[1];
            const v = m[2];
            const left = v ? book + "." + ch + "." + v : book + "." + ch;
            if (m[3] != null && m[4] != null) return left + "-" + book + "." + ch + "." + m[4];
            if (m[4] != null && m[2] == null) return left + "-" + book + "." + m[4];
            return left;
        };
        for (const h of headings) {
            const got = readRef(h.heading);
            if (!got) continue;
            const b = canonBounds(got);
            if (!b) continue;
            if (b.start === wantBounds.start) return file.path + "#" + h.heading;
            // A chapter heading stands for every verse in that chapter, so a
            // bar on Genesis 1:2 still finds "Genesis 1".
            if (b.start % 1e6 === 0 && wantBounds.start >= b.start && wantBounds.start < b.start + 1e6) {
                return file.path + "#" + h.heading;
            }
        }
    } catch (e) { console.warn("STEP Plugin: heading lookup failed", target, e); }
    return target;
}

// Where a section's "#" heading sits in its note file, and the reference
// that identifies it. Used to land the note's open button at the top of the
// section rather than at the top of the file or on a verse link inside it.
async function sectionHeadingFor(app, info, fallbackPath) {
    try {
        if (!app || !info) return null;
        const path = String(info.path || fallbackPath || "").trim();
        if (!path) return null;
        // The record's own path first; then the same path as link text (which
        // resolves a note kept in a subfolder); then the bare name.
        const name = path.split("/").pop().replace(/\.md$/i, "");
        const file = app.vault.getAbstractFileByPath(path) ||
            app.metadataCache.getFirstLinkpathDest(path, "") ||
            app.metadataCache.getFirstLinkpathDest(name, "") ||
            app.vault.getMarkdownFiles().find((f) => f.basename === name || f.path === path);
        if (!file) return null;
        const text = await app.vault.cachedRead(file);
        const secs = listSectionStarts(text);
        if (!secs.length) return null;
        // A crosslink's own reference is the verse it points at; the section
        // it was written in is the parent, and that is the heading to land on.
        const wantRaw = String(info.parentCanon || info.ownCanon || info.refRaw || "").trim();
        const want = wantRaw ? (canonBoundsOfBarRef(wantRaw) || canonBounds(wantRaw)) : null;
        const wantText = stripHighlightStar(String(info.refText || "").replace(/[\[\]]/g, "")).trim();
        // Index is the section's position among the file's "#" headings, which
        // is what reading mode needs: it renders one h1 per section, in order.
        const out = (sec, i) => ({ path: file.path, line: sec.line, heading: sec.heading, index: i, count: secs.length });
        if (want) {
            for (let i = 0; i < secs.length; i++) {
                const sec = secs[i];
                if (sec.canon && sec.canon.start === want.start) return out(sec, i);
            }
            // A chapter bar and a chapter section differ by one step
            // (…21000000 vs …21000001); accept the chapter that contains it.
            for (let i = 0; i < secs.length; i++) {
                const sec = secs[i];
                if (!sec.canon) continue;
                const head = sec.canon.start;
                if (head % 1e6 === 0 && want.start >= head && want.start < head + 1e6) return out(sec, i);
            }
        }
        if (wantText) {
            for (let i = 0; i < secs.length; i++) {
                if (String(secs[i].heading || "").includes(wantText)) return out(secs[i], i);
            }
        }
        // One section and no reference: it is the whole file.
        if (secs.length === 1) return out(secs[0], 0);
    } catch (e) { console.warn("STEP Plugin: section heading lookup failed", e); }
    return null;
}

// Put a line at the top of the editor's viewport. CodeMirror 6 is the engine
// underneath, so its own block coordinates give an exact top rather than the
// nearest-it-can-get of Editor.scrollIntoView.
function scrollLineToTop(view, lineNo) {
    const ed = view && view.editor;
    if (!ed) return false;
    try {
        const cm = ed.cm;
        if (cm && cm.state && cm.state.doc && cm.lineBlockAt && cm.scrollDOM) {
            const total = cm.state.doc.lines;
            const n = Math.max(1, Math.min(total, lineNo + 1));
            const block = cm.lineBlockAt(cm.state.doc.line(n).from);
            if (block) {
                cm.scrollDOM.scrollTop = Math.max(0, block.top);
                return true;
            }
        }
    } catch (e) { /* fall through to the editor API */ }
    try {
        const pos = { line: lineNo, ch: 0 };
        ed.setCursor(pos);
        ed.scrollIntoView({ from: pos, to: pos }, false);
        return true;
    } catch (e) { return false; }
}

// Puts a section's heading at the top of the view, in either editing mode.
// The line number alone is only an estimate in reading mode, where Obsidian
// renders one <h1> per "#" heading in file order — so the section's index
// among the file's headings picks the exact element to scroll to.
async function scrollSectionToTop(leaf, lineNo, sectionIndex) {
    const ready = () => {
        const v = leaf && leaf.view;
        return !!(v && (v.editor || v.previewMode));
    };
    // A freshly opened leaf builds its view asynchronously; scrolling before
    // that is thrown away.
    const t0 = Date.now();
    while (!ready() && Date.now() - t0 < 1500) {
        await new Promise((r) => setTimeout(r, 40));
    }
    const view = leaf && leaf.view;
    if (!view) return false;
    const apply = () => {
        try {
            if (view.editor) return scrollLineToTop(view, lineNo);
            const root = view.containerEl;
            if (!root) return false;
            const h1s = root.querySelectorAll(".markdown-preview-view h1, .markdown-preview-sizer h1");
            if (!h1s.length) return false;
            // One h1 per "#" heading, in file order, so the section's index
            // among the file's headings is the element's index here.
            const el = sectionIndex >= 0 && sectionIndex < h1s.length ? h1s[sectionIndex] : null;
            if (!el) return false;
            // The scroll container's name has moved between versions, so fall
            // back to the nearest ancestor that actually scrolls.
            let scroller = el.closest(".markdown-preview-view") ||
                el.closest(".markdown-reading-view");
            if (!scroller) {
                let up = el.parentElement;
                while (up) {
                    if (up.scrollHeight > up.clientHeight + 4) { scroller = up; break; }
                    up = up.parentElement;
                }
            }
            if (scroller) {
                const r = el.getBoundingClientRect(), c = scroller.getBoundingClientRect();
                scroller.scrollTop = Math.max(0, scroller.scrollTop + (r.top - c.top) - 6);
                if (scroller.scrollTop > 0) return true;
            }
            el.scrollIntoView({ block: "start" });
            return true;
        } catch (e) { return false; }
    };
    apply();
    // Layout lands in dribs: repeat once the view has been measured.
    for (const ms of [60, 200, 500]) setTimeout(apply, ms);
    return true;
}

// Opens a source link. Both the note bar and the wider-references rows use
// this, so a link behaves the same wherever it is drawn. Resolution is tried
// in order (exact link path, Obsidian's own link opener, then a vault search
// by name) and every failure is logged rather than swallowed.
function openSourceTarget(app, target, sourcePath, ref) {
    if (!app) { console.warn("STEP Plugin: no app for source link", target); return; }
    const t = String(target || "").trim();
    if (!t) return;
    // A "#heading" suffix opens the file, not the anchor.
    const filePart = t.split("#")[0].trim();
    if (/^[a-z]+:\/\//i.test(t)) { window.open(t, "_blank"); return; }
    // A source link names a file, not a section of one: the section heading
    // lives in the note file (that is what the popover's open button is for),
    // so this opens the source file as written.
    const dest = t;
    // Obsidian's own opener first: it resolves link text exactly as a rendered
    // markdown link would, including shortest-path and relative resolution.
    try {
        const res = app.workspace.openLinkText(dest, sourcePath || "", true);
        if (res && res.then) {
            res.then((leaf) => {
                if (!leaf) console.warn("STEP Plugin: source link not found:", t, "from", sourcePath);
            }).catch((e) => console.warn("STEP Plugin: source open failed", t, e));
        }
        return;
    } catch (e) { console.warn("STEP Plugin: openLinkText failed", t, e); }
    try {
        const file = app.metadataCache.getFirstLinkpathDest(filePart || t, sourcePath || "");
        if (file) { app.workspace.getLeaf(false).openFile(file); return; }
    } catch (e) { console.warn("STEP Plugin: source lookup failed", t, e); }
    try {
        // Last resort: a vault file whose path or name matches.
        const want = (filePart || t).toLowerCase();
        const hit = app.vault.getMarkdownFiles().find((f) =>
            f.path.toLowerCase() === want || f.path.toLowerCase() === want + ".md" ||
            f.basename.toLowerCase() === want);
        if (hit) { app.workspace.getLeaf(false).openFile(hit); return; }
    } catch (e) { console.warn("STEP Plugin: vault search failed", t, e); }
    console.warn("STEP Plugin: could not open source link", t);
}

// Renders the bottom meta line of a bar/row: "Type (Source)". The source is
// the text after the "|" in a section heading, which is usually a wiki link
// ([[EV Numbers]]) or a markdown link, so it is drawn as a real, clickable
// link rather than as inert text. Anything that is not a link stays text.
function renderMetaLine(el, typeText, sourceText, app, sourcePath, fallback, ref) {
    const type = typeText && String(typeText).trim() ? String(typeText).trim() : "";
    const source = sourceText && String(sourceText).trim() ? String(sourceText).trim() : "";
    if (!source) {
        el.setText(type || fallback || "");
        return;
    }
    const doc = el.ownerDocument || (el.doc || document);
    if (type) el.appendText(type + " (");
    else el.appendText("(");
    const linkRe = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]|\[([^\]]+)\]\(([^)]+)\)/g;
    let last = 0;
    let m;
    // The source is drawn as an ordinary Obsidian internal link — the same
    // class and data-href that rendered markdown uses — so Obsidian's own
    // click handler opens it, resolves it and gives it a page preview, rather
    // than this plugin re-implementing link opening behind its own listeners.
    // A guarded fallback covers the case where the click reaches us first.
    const addLink = (label, target, isExternal, onclick) => {
        const a = doc.createElement("a");
        a.textContent = label;
        a.className = isExternal ? "external-link" : "internal-link";
        a.setAttribute("data-href", target);
        a.setAttribute("href", target);
        if (isExternal) { a.setAttribute("target", "_blank"); a.setAttribute("rel", "noopener"); }
        a.setAttribute("data-step-src", "1");
        a.setAttribute("data-step-href", encodeURIComponent(target));
        a.setAttribute("data-step-srcpath", sourcePath || "");
        a.setAttribute("data-step-ref", ref ? String(ref) : "");
        a.style.color = "inherit";
        a.style.textDecoration = "underline";
        a.style.cursor = "pointer";
        a.style.position = "relative";
        a.style.zIndex = "3";
        // The click itself is handled by the plugin's delegated document
        // listener (see onload): an anchor inside a popover is not reliably
        // the element that receives the press, so the link is recognised from
        // the event target instead of from a listener on this element.
        a.addEventListener("mouseenter", () => { a.style.filter = "brightness(1.35)"; });
        a.addEventListener("mouseleave", () => { a.style.filter = ""; });
        el.appendChild(a);
    };
    while ((m = linkRe.exec(source)) !== null) {
        if (m.index > last) el.appendText(source.slice(last, m.index));
        if (m[1] !== undefined) {
            const target = m[1].trim();
            const label = (m[2] || target).trim();
            addLink(label, target, false, () => openSourceTarget(app, target, sourcePath, ref));
        } else {
            const label = (m[3] || "").trim();
            const href = (m[4] || "").trim();
            const external = /^[a-z]+:\/\//i.test(href);
            addLink(label, href, external, () => {
                if (external) { window.open(href, "_blank"); return; }
                openSourceTarget(app, href, sourcePath, ref);
            });
        }
        last = linkRe.lastIndex;
    }
    if (last < source.length) el.appendText(source.slice(last));
    el.appendText(")");
}

// Completes "[[..." into a real wiki link while typing in a note draft.
// Obsidian's own link suggest doesn't fire in the draft popout, so drafts get
// their own. It only reacts inside a draft, so ordinary editing is untouched.
class DraftLinkSuggest extends EditorSuggest {
    constructor(plugin) {
        super(plugin.app);
        this.plugin = plugin;
    }
    onTrigger(cursor, editor, file) {
        try {
            if (!file || !isDraftFilePath(file.path)) return null;
            const before = editor.getLine(cursor.line).slice(0, cursor.ch);
            const m = /\[\[([^\[\]]*)$/.exec(before);
            if (!m) return null;
            return {
                start: { line: cursor.line, ch: m.index },
                end: cursor,
                query: m[1],
            };
        } catch (e) { return null; }
    }
    getSuggestions(context) {
        const q = String(context.query || "").toLowerCase().trim();
        const scored = [];
        for (const f of this.app.vault.getMarkdownFiles()) {
            if (isDraftFilePath(f.path)) continue;
            const base = f.basename.toLowerCase();
            const full = f.path.toLowerCase();
            const i = base.indexOf(q);
            const j = full.indexOf(q);
            if (q && i < 0 && j < 0) continue;
            // A name that starts with the query first, then any name that
            // contains it, then a folder path that contains it.
            const rank = !q ? 3 : (i === 0 ? 0 : (i > 0 ? 1 : 2));
            scored.push({ f, rank, name: base });
        }
        scored.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
        return scored.slice(0, 50).map(x => x.f);
    }
    renderSuggestion(file, el) {
        const name = el.createDiv({ text: file.basename });
        name.style.fontSize = "13px";
        const parent = file.parent && file.parent.path && file.parent.path !== "/" ? file.parent.path : "";
        if (parent) {
            const sub = el.createDiv({ text: parent });
            sub.style.fontSize = "11px";
            sub.style.opacity = "0.65";
        }
    }
    selectSuggestion(file) {
        const ctx = this.context;
        if (!ctx) return;
        let linktext = file.basename;
        try {
            // The shortest link that still resolves — no folder unless needed.
            linktext = this.app.metadataCache.fileToLinktext(file, ctx.file && ctx.file.path, true) || file.basename;
        } catch (e) { /* fall back to the name alone */ }
        const insert = "[[" + linktext + "]]";
        ctx.editor.replaceRange(insert, ctx.start, ctx.end);
        try {
            ctx.editor.setCursor({ line: ctx.start.line, ch: ctx.start.ch + insert.length });
        } catch (e) { /* the caret is a convenience */ }
    }
}

// "[[..." completion for a plain text field. The Title and Source fields are
// ordinary <input>s, which Obsidian's EditorSuggest never sees, so they get
// their own popup. Same ranking as the draft editor's suggest.
function attachInputLinkSuggest(input, app, sourcePath) {
    const doc = input.ownerDocument;
    let popup = null;
    let rows = [];
    let index = 0;
    let matchStart = -1;

    const close = () => {
        if (popup && popup.parentNode) popup.parentNode.removeChild(popup);
        popup = null;
        rows = [];
        matchStart = -1;
    };

    const apply = (file) => {
        if (!file || matchStart < 0) return;
        let linktext = file.basename;
        try {
            linktext = app.metadataCache.fileToLinktext(file, sourcePath, true) || file.basename;
        } catch (e) { /* name alone still works */ }
        const insert = "[[" + linktext + "]]";
        const caret = input.selectionStart == null ? input.value.length : input.selectionStart;
        input.value = input.value.slice(0, matchStart) + insert + input.value.slice(caret);
        const pos = matchStart + insert.length;
        close();
        try {
            input.focus();
            input.setSelectionRange(pos, pos);
        } catch (e) { /* caret is a convenience */ }
        input.dispatchEvent(new input.ownerDocument.defaultView.Event("input", { bubbles: true }));
    };

    const paint = () => {
        if (!popup) return;
        Array.prototype.forEach.call(popup.children, (el, i) => {
            el.style.background = i === index ? "var(--background-modifier-hover)" : "transparent";
        });
        const active = popup.children[index];
        if (active && active.scrollIntoView) active.scrollIntoView({ block: "nearest" });
    };

    const refresh = () => {
        const caret = input.selectionStart == null ? input.value.length : input.selectionStart;
        const m = /\[\[([^\[\]]*)$/.exec(input.value.slice(0, caret));
        if (!m) return close();
        matchStart = m.index;
        const q = m[1].toLowerCase().trim();
        const scored = [];
        for (const f of app.vault.getMarkdownFiles()) {
            if (isDraftFilePath(f.path)) continue;
            const base = f.basename.toLowerCase();
            const full = f.path.toLowerCase();
            const i = base.indexOf(q);
            const j = full.indexOf(q);
            if (q && i < 0 && j < 0) continue;
            const rank = !q ? 3 : (i === 0 ? 0 : (i > 0 ? 1 : 2));
            scored.push({ f, rank, name: base });
        }
        scored.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
        rows = scored.slice(0, 30).map(x => x.f);
        if (!rows.length) return close();
        index = 0;

        if (!popup) {
            popup = doc.createElement("div");
            popup.style.cssText = "position:fixed;z-index:10000;max-height:210px;overflow:auto;" +
                "background:var(--background-primary);border:1px solid var(--background-modifier-border);" +
                "border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,0.28);padding:3px;box-sizing:border-box;";
            doc.body.appendChild(popup);
        }
        popup.textContent = "";
        const r = input.getBoundingClientRect();
        popup.style.left = Math.max(4, r.left) + "px";
        popup.style.top = (r.bottom + 4) + "px";
        popup.style.width = Math.max(220, r.width) + "px";
        popup.style.bottom = "auto";

        rows.forEach((f, i) => {
            const row = doc.createElement("div");
            row.style.cssText = "padding:5px 8px;border-radius:4px;cursor:pointer;font-size:12.5px;" +
                "color:var(--text-normal);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
            row.textContent = f.basename;
            const parent = f.parent && f.parent.path && f.parent.path !== "/" ? f.parent.path : "";
            if (parent) {
                const sub = doc.createElement("span");
                sub.textContent = "  " + parent;
                sub.style.fontSize = "11px";
                sub.style.opacity = "0.6";
                row.appendChild(sub);
            }
            row.addEventListener("mouseenter", () => { index = i; paint(); });
            row.addEventListener("mousedown", (ev) => { ev.preventDefault(); apply(f); });
            popup.appendChild(row);
        });
        paint();
    };

    input.addEventListener("input", refresh);
    input.addEventListener("click", () => { if (popup) refresh(); });
    input.addEventListener("blur", () => setTimeout(close, 120));
    input.addEventListener("keydown", (ev) => {
        // Ctrl/Cmd+Enter is the window's save shortcut, not a completion.
        if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) return;
        if (!popup) return;
        if (ev.key === "ArrowDown") {
            ev.preventDefault(); index = Math.min(index + 1, rows.length - 1); paint();
        } else if (ev.key === "ArrowUp") {
            ev.preventDefault(); index = Math.max(index - 1, 0); paint();
        } else if (ev.key === "Enter" || ev.key === "Tab") {
            ev.preventDefault(); ev.stopPropagation();
            apply(rows[index]);
        } else if (ev.key === "Escape") {
            ev.preventDefault(); ev.stopPropagation(); close();
        }
    });
}

// AbstractInputSuggest keeps the element it was given to itself (under
// textInputEl, and only in some versions under inputEl), so the element is
// kept here too: picking a suggestion writes the value into this input and
// fires "input", so the Setting's onChange saves it. Writing to
// this.inputEl was silently skipped — the element was undefined — leaving
// the field empty and the pick invisible.
function writeSuggestInput(self, value) {
    const el = self._inputEl || self.textInputEl || self.inputEl;
    if (!el) return;
    try {
        if (typeof el.setValue === "function") el.setValue(value);
        else el.value = value;
        const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        el.dispatchEvent(new win.Event("input", { bubbles: true }));
    } catch (e) { /* the value is still handed to onPick */ }
}

// Suggests markdown files by path, for picking a folder's template note.
class FileSuggest extends AbstractInputSuggest {
    constructor(app, inputEl, onPick) {
        super(app, inputEl);
        this._inputEl = inputEl;
        this.onPick = onPick;
    }

    getSuggestions(query) {
        const q = query.toLowerCase();
        return this.app.vault.getMarkdownFiles()
            .map(f => f.path)
            .filter(p => p.toLowerCase().includes(q))
            .slice(0, 50);
    }

    renderSuggestion(path, el) {
        el.setText(path);
    }

    selectSuggestion(path) {
        writeSuggestInput(this, path);
        this.close();
        if (this.onPick) this.onPick(path);
    }
}
// The first line that carries a Bible reference link, skipping frontmatter
// and anything inside a ~~~ block. -1 when there is none.
function firstReferenceLine(lines) {
    let escaped = false;
    let fmEnd = -1;
    if (lines.length && /^[-]{3,}[ \t]*$/.test(lines[0])) {
        for (let i = 1; i < lines.length; i++) {
            if (/^([-]{3,}|\.\.\.)[ \t]*$/.test(lines[i])) { fmEnd = i; break; }
        }
    }
    for (let i = fmEnd + 1; i < lines.length; i++) {
        const line = lines[i];
        if (/^[ \t]*~{3,}[ \t]*$/.test(line)) { escaped = !escaped; continue; }
        if (escaped) continue;
        if (/\[[^\]]+\]\([^)]*reference=[^)]*\)/.test(line)) return i;
    }
    return -1;
}

function parseTypedFile(text, fileBasename) {
    const linkRe = /\[([^\]]+)\]\(([^)]*reference=[^)]*)\)/g;

    const entries = [];
    const crosslinks = [];
    let current = null;
    let escaped = false;  // inside a ~~~ block: headings are content

    // A section starts at a level-1 heading and nowhere else. Its heading line
    // carries the reference, the title and the source; the text under it is the
    // section's content. A heading with no reference is a section with no verse.
    const startSection = (line) => {
        const h = parseSectionHeading(line);
        current = {
            // Positional identity. Two sections may legitimately share a
            // reference — merging them would lose one — so an entry is never
            // looked up by its reference.
            index: entries.length,
            refText: h.refText,
            refRaw: h.refRaw,
            refs: h.refs,
            title: h.title,
            // The heading's source: text after "|" in the title. The file
            // basename is the note's type, kept separately so the two can
            // never be confused.
            source: h.source,
            file: fileBasename,
            heading: line,
            hasRef: h.hasRef,
            lines: [],
        };
        entries.push(current);
    };

    let sawHeading = false;
    for (const line of text.split(/\r?\n/)) {
        if (/^[ \t]*~{3,}[ \t]*$/.test(line)) {
            escaped = !escaped; // toggle escape block
            continue;
        }
        if (!escaped && SECTION_HEADING_RE.test(line)) {
            sawHeading = true;
            startSection(line);
            continue;
        }
        if (current) {
            current.lines.push(line);
            // crosslinks: any reference link inside a section's text
            for (const cm of line.matchAll(linkRe)) {
                let raw = cm[2].trim();
                try { raw = decodeURIComponent(raw); } catch (e) { /* as written */ }
                crosslinks.push({
                    refText: (cm[1] || "").trim(),
                    refRaw: raw,
                    source: fileBasename,
                    target: current, // the section this crosslink points to
                });
            }
        }
    }

    // A file with no level-1 heading at all — an older note, or an ordinary
    // note that happens to sit in the lists folder — is one section, its
    // reference on the line that carries it. Without this the file holds a
    // note but draws no bar.
    if (!sawHeading && !entries.length) {
        const lines = text.split(/\r?\n/);
        const at = firstReferenceLine(lines);
        if (at >= 0) {
            startSection(lines[at]);
            // The line is prose that happens to carry a link, not a heading:
            // its remaining words are the note, not a title or a source.
            current.title = "";
            current.source = "";
            for (let i = at + 1; i < lines.length; i++) {
                current.lines.push(lines[i]);
                for (const cm of lines[i].matchAll(linkRe)) {
                    let raw = cm[2].trim();
                    try { raw = decodeURIComponent(raw); } catch (e) { /* as written */ }
                    crosslinks.push({
                        refText: (cm[1] || "").trim(),
                        refRaw: raw,
                        source: fileBasename,
                        target: current,
                    });
                }
            }
        }
    }

    for (const e of entries) {
        e.content = e.lines.join("\n").replace(/^\s*\n/, "").replace(/\s+$/, "");
        delete e.lines;
    }
    return { entries, crosslinks };
}
// How many blank lines are written between two sections of a list note. Only
// for reading: the heading is what separates them, so one blank line is enough.
const LIST_SEPARATOR_WRITE_BLANKS = 1;

// A source as markdown. A link stays as written; plain text becomes a link,
// because that is what the source field means everywhere else.
function sourceMarkdown(source) {
    const s = String(source == null ? "" : source).trim();
    if (!s) return "";
    if (/^\[\[[^\]]+\]\]$/.test(s) || /^\[[^\]]+\]\([^)]*\)$/.test(s)) return s;
    return `[[${s}]]`;
}

// The frontmatter block of a note, as text, or "".
function frontmatterBlock(text) {
    const lines = String(text == null ? "" : text).split(/\r?\n/);
    if (!lines.length || !/^[-]{3,}[ \t]*$/.test(lines[0])) return "";
    for (let i = 1; i < lines.length; i++) {
        if (/^([-]{3,}|\.\.\.)[ \t]*$/.test(lines[i])) return lines.slice(1, i).join("\n");
    }
    return "";
}

// A folder-category note IS the segment, so its title is the note's own title:
// frontmatter "title" when set, otherwise the file name. Never the reference.
function noteTitleOf(file, text) {
    const fm = frontmatterBlock(text);
    if (fm) {
        const m = fm.match(/^title[ \t]*:[ \t]*(.+)$/im);
        if (m) {
            const v = m[1].trim().replace(/^["']|[\"']$/g, "").trim();
            if (v) return v;
        }
    }
    return file && file.basename ? file.basename : "";
}

// Where a note states its source: a link, on its own line or following the
// note's reference on that line. There is no "Source:" label any more — the
// line is just the link. To keep prose from being mistaken for a source, a
// whole-line link is only a source when that is the line the folder puts it
// on (see folderSourceHit); on a shared line it must come straight after the
// reference.
function sourceMarkerAt(line) {
    const text = String(line == null ? "" : line);
    // Notes written before the label was dropped still say "Source: <link>".
    // It is read, so those notes keep their source, and removed on the next
    // save — the label is never written again.
    const legacyWhole = text.match(/^([\s>]*[*_]{0,3})Source:[ \t]*(\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]*\))[*_]{0,3}[ \t]*$/i);
    if (legacyWhole) {
        const at = legacyWhole[1].length;
        return { index: at, end: text.length, value: legacyWhole[2], at: at, share: false };
    }
    // A whole line that is a link — but never a STEP reference link, which is
    // the note's passage, not its source. The source itself is a bare link,
    // so a wikilink here IS the source.
    const isRefLink = (s) => /reference=/.test(s);
    const whole = text.match(/^[\s>]*[*_]{0,3}(\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]*\))[*_]{0,3}\s*$/);
    if (whole && !isRefLink(whole[1])) {
        const at = text.indexOf(whole[1]);
        return { index: 0, end: text.length, value: whole[1], at: at, share: false };
    }
    // After the reference link that shares the line: "<reference> [[Source]]",
    // with or without the old "Source:" label. A link that is itself a
    // reference is never the source: a line of two passages (no source at all)
    // must not have its last one read as one.
    const shared = text.match(/(?:^|[ \t])([*_]{0,3})(?:Source:[ \t]*)?(\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]*\))([*_]{0,3})[ \t]*$/i);
    if (shared && !isRefLink(shared[2])) {
        const at = text.lastIndexOf(shared[2], shared.index + shared[0].length);
        const before = text.slice(0, at);
        if (refsInLine(before).length) {
            return { index: at, end: at + shared[2].length, value: shared[2], at: at, share: true };
        }
    }
    return null;
}

// A line holding nothing but whitespace and blockquote markers.
function isBlankLine(line) {
    return !String(line == null ? "" : line).replace(/[>\s]/g, "");
}

// Drop a line, and the blank it leaves stranded: removing a source-only line
// should not leave an empty gap where it was.
function removeLineAt(lines, i) {
    lines.splice(i, 1);
    if (i < lines.length && isBlankLine(lines[i]) && (i === 0 || isBlankLine(lines[i - 1]))) {
        lines.splice(i, 1);
    }
}

// A line with its source marker set to `md`, keeping anything before it — the
// reference, when the two share a line. Empty `md` drops the marker instead.
function writeSourceOnLine(line, md) {
    const text = String(line == null ? "" : line);
    const m = sourceMarkerAt(text);
    if (m) {
        // A shared line may still carry the old "Source:" label; drop it with
        // the value, whether the source is replaced or removed.
        let prefix = text.slice(0, m.index);
        if (m.share) prefix = prefix.replace(/([*_]{0,3})Source:[ \t]*$/i, "$1");
        const out = md ? prefix + md : prefix;
        return out.replace(/[ \t]+$/, "");
    }
    if (!md) return text;
    const base = text.replace(/\s+$/, "");
    return (base ? base + " " : "") + md;
}

// A note with its source marker removed, dropping the line if nothing else
// was on it. Only the place the folder names is touched: a link elsewhere in
// the note is prose and stays. A footnote source is taken out of its
// definition line instead, leaving the definition and its text in place.
function removeSourceFromText(text, placement) {
    const doc = String(text == null ? "" : text);
    const place = placementOf(placement, DEFAULT_SRC_PLACEMENT);
    if (place === "none") return doc;
    const lines = doc.split(/\r?\n/);
    const idx = placementLineIndex(lines, place);
    if (idx < 0) return doc;
    if (place === "footnote") {
        const hit = sourceInFootnoteLine(lines[idx]);
        if (!hit) return doc;
        lines[idx] = (lines[idx].slice(0, hit.start) + lines[idx].slice(hit.end))
            .replace(/[ \t]{2,}/g, " ").replace(/[ \t]+$/, "");
        return lines.join("\n");
    }
    if (!sourceMarkerAt(lines[idx])) return doc;
    const line = writeSourceOnLine(lines[idx], "");
    if (!isBlankLine(line)) lines[idx] = line;
    else removeLineAt(lines, idx);
    return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Where a folder category keeps a note's passage and source.
//
// Each folder category names one of three places for each: "top" (the first
// line of the note body), "bottom" (the last line of prose, above any
// footnotes) or "footnote" (inside the first footnote definition).
// Writing and reading both go through the helpers below, so the two can never
// disagree about where the reference is.
// Where a folder keeps a note's reference and source: on the first line or
// the last. A setting saved as anything else (an old "frontmatter") falls back
// to these defaults rather than drawing nothing.
// "none" is a real choice: the folder keeps no passage (or no source) at all,
// and the note's field is left out of the editor.
const PLACEMENTS = ["top", "bottom", "footnote", "none"];
const PLACEMENT_LABELS = { top: "First line", bottom: "Last line", footnote: "First footnote", none: "None" };
const DEFAULT_REF_PLACEMENT = "top";
const DEFAULT_SRC_PLACEMENT = "bottom";

// Where a note's editor opens: its own popout window, or a tab in the main
// window. Every list and every folder category chooses for itself.
const OPEN_MODES = ["popout", "tab"];
const OPEN_MODE_LABELS = { popout: "Popout window", tab: "New tab" };
const DEFAULT_OPEN_MODE = "popout";

function openModeOf(value) {
    const v = String(value == null ? "" : value).trim().toLowerCase();
    return OPEN_MODES.indexOf(v) >= 0 ? v : DEFAULT_OPEN_MODE;
}

// Where the caret starts in a note editor, in the order Tab walks the form.
const CARET_TARGETS = ["title", "ref", "source", "text"];
const CARET_LABELS = {
    title: "Title box",
    ref: "Reference",
    source: "Source",
    text: "Text",
};
const DEFAULT_CARET_TARGET = "title";

function caretTargetOf(value) {
    const v = String(value == null ? "" : value).trim().toLowerCase();
    return CARET_TARGETS.indexOf(v) >= 0 ? v : DEFAULT_CARET_TARGET;
}

function placementOf(value, fallback) {
    const v = String(value == null ? "" : value).trim().toLowerCase();
    return PLACEMENTS.indexOf(v) >= 0 ? v : fallback;
}

// A footnote definition: "[^1]: text", indented by at most three spaces.
const FOOTNOTE_DEF = /^[ \t]{0,3}\[\^([^\]\s]+)\]:/;

function isFootnoteDefLine(line) {
    return FOOTNOTE_DEF.test(String(line == null ? "" : line));
}

// Where a trailing block of footnote definitions begins, or lines.length when
// the note has none. Continuation lines (indented under a definition) belong
// to the block. "Last line" means the last line of prose, above this block,
// so a note reads prose, source, footnotes.
function trailingFootnoteStart(lines) {
    let i = lines.length - 1;
    while (i >= 0 && !lines[i].trim()) i--;
    let start = lines.length;
    let inBlock = false;
    while (i >= 0) {
        if (isFootnoteDefLine(lines[i])) { start = i; inBlock = true; i--; continue; }
        if (inBlock && /^[ \t]+\S/.test(lines[i])) { i--; continue; }
        break;
    }
    return start;
}

// The last line of prose: the last non-blank line above any footnote block.
function lastProseIndex(lines) {
    const start = trailingFootnoteStart(lines);
    for (let i = start - 1; i >= 0; i--) if (lines[i].trim()) return i;
    return -1;
}

// A fresh footnote label: the smallest number the note is not already using.
function nextFootnoteLabel(lines) {
    const used = new Set();
    for (const l of lines) {
        const m = String(l).match(FOOTNOTE_DEF);
        if (m) used.add(m[1]);
        for (const r of String(l).matchAll(/\[\^([^\]\s]+)\](?!:)/g)) used.add(r[1]);
    }
    for (let n = 1; n < 1000; n++) if (!used.has(String(n))) return String(n);
    return String(Date.now());
}

// The source link inside a footnote definition line — the last link that is
// not a STEP reference. Null when there is none.
function sourceInFootnoteLine(line) {
    const text = String(line == null ? "" : line);
    if (!FOOTNOTE_DEF.test(text)) return null;
    let last = null;
    for (const m of text.matchAll(/\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]*\)/g)) {
        if (/reference=/.test(m[0])) continue;
        last = m;
    }
    if (!last) return null;
    return { start: last.index, end: last.index + last[0].length, value: last[0] };
}

// Put a line at the end of the prose, above any trailing footnote block.
function insertAboveFootnotes(lines, line) {
    const start = trailingFootnoteStart(lines);
    let at = start;
    while (at > 0 && !lines[at - 1].trim()) at--;
    // The blanks stepped over would otherwise be pushed below the new line.
    if (start > at) lines.splice(at, start - at);
    const block = [line, ""];
    if (at > 0 && lines[at - 1].trim()) block.unshift("");
    lines.splice(at, 0, ...block);
    return lines;
}

// Write a passage or source into the note's first footnote definition, making
// one when the note has none. The definition's own text is kept: the link is
// appended to it, never written over it.
function addToFirstFootnote(lines, md) {
    if (!md) return lines;
    const idx = lines.findIndex(isFootnoteDefLine);
    if (idx >= 0) {
        const line = lines[idx].replace(/\s+$/, "");
        lines[idx] = line + " " + md;
        return lines;
    }
    // No footnote yet: anchor one on the first line of prose and define it at
    // the foot of the note. A line holding only the passage or the source is
    // not prose — the marker would strand there when those become fields.
    const label = nextFootnoteLabel(lines);
    const fm = frontmatterRange(lines);
    const proseOnly = (line) => String(line)
        .replace(/\[[^\]]+\]\([^)]*reference=[^)]*\)/g, "")
        .replace(/^[\s>]*\[\[[^\]]+\]\][\s]*$/, "")
        .replace(/[()\[\]\s]/g, "").length > 0;
    let at = fm ? fm.close + 1 : 0;
    while (at < lines.length && (!lines[at].trim() || !proseOnly(lines[at]))) at++;
    if (at < lines.length) lines[at] = lines[at].replace(/\s+$/, "") + " " + "[^" + label + "]";
    else {
        // Nothing to anchor it to: keep the marker a paragraph of its own
        // rather than gluing it to the last line.
        const tail = lines.length && lines[lines.length - 1].trim();
        if (tail) lines.push("");
        lines.push("[^" + label + "]");
    }
    let end = lines.length;
    while (end > 0 && !lines[end - 1].trim()) end--;
    const block = [];
    if (end > 0) block.push("");
    block.push("[^" + label + "]: " + md);
    lines.splice(end, 0, ...block);
    return lines;
}

// The source a note states, read from the place its folder puts it, and from
// that place only. Nothing else in the note is a source: a link on another
// line is prose, and a link in a footnote is the source only when the folder
// names the footnote. That is what makes a change of setting take effect at
// once — the note is not consulted for a fallback, only re-read.
function folderSourceHit(text, settings) {
    const place = placementOf((settings || {}).srcPlacement, DEFAULT_SRC_PLACEMENT);
    if (place === "none") return null;
    const lines = String(text == null ? "" : text).split(/\r?\n/);
    const idx = placementLineIndex(lines, place);
    if (idx < 0) return null;
    if (place === "footnote") {
        const hit = sourceInFootnoteLine(lines[idx]);
        if (!hit) return null;
        return { line: idx, start: hit.start, end: hit.end, value: hit.value, share: false, footnote: true };
    }
    const m = sourceMarkerAt(lines[idx]);
    if (!m) return null;
    const at = m.at != null ? m.at : m.index;
    const end = m.value != null ? at + String(m.value).length : m.end;
    return { line: idx, start: at, end, value: m.value, share: !!m.share, footnote: false };
}

// The line range of a note's frontmatter block: { open, close }, or null.
function frontmatterRange(lines) {
    if (!lines.length || !/^[-]{3,}[ \t]*$/.test(lines[0])) return null;
    for (let i = 1; i < lines.length; i++) {
        if (/^([-]{3,}|\.\.\.)[ \t]*$/.test(lines[i])) return { open: 0, close: i };
    }
    return null;
}

// A reference written as text — "Numbers 22.22", "1 Samuel 3:1-5", or the
// dotted "Numbers.22.22" — as the dotted form the rest of the plugin uses.
// Null when it is not a reference at all.
function refRawFromValue(value) {
    const s = String(value == null ? "" : value)
        .replace(/^\[\[|\]\]$/g, "")
        .replace(/^["'“”]|["'“”]$/g, "")
        .trim();
    if (!s) return null;
    const escape = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // A book name as the rest of the plugin writes it: "1 Samuel", "1Sam"
    // and "1samuel" all come back "1Samuel". Null when it is not a book.
    const map = BibleInformation.getBookMap();
    const canon = (name) => {
        const raw = String(name == null ? "" : name).trim().replace(/\s+/g, " ");
        const hit = map[raw.toLowerCase()];
        if (hit) return hit.replace(/\s+/g, "");
        const flat = raw.replace(/\s+/g, "").toLowerCase();
        const byOrder = BibleInformation.getBookOrder().find(b => b.toLowerCase() === flat);
        return byOrder || null;
    };
    // The longest book name at the start wins, so "1 Samuel" beats "Samuel".
    // Book names have no space before the number ("1Samuel"), so one is
    // allowed between a leading number and the name.
    const books = BibleInformation.getBookOrder().slice().sort((a, b) => b.length - a.length);
    const book = books.find(b => new RegExp("^" + escape(b).replace(/^(\d)(?=[A-Za-z])/, "$1\\s*") + "(?![A-Za-z])", "i").test(s));
    if (!book) return null;
    const ate = s.match(new RegExp("^" + escape(book).replace(/^(\d)(?=[A-Za-z])/, "$1\\s*"), "i"))[0];
    const name = canon(ate) || canon(book);
    if (!name) return null;
    const rest = s.slice(ate.length).trim().replace(/^[,.]\s*/, "");
    const m = rest.match(/^(\d+)(?:\s*[:.]\s*(\d+))?(?:\s*-\s*(.+))?$/);
    if (!m) return name;
    const base = `${name}.${m[1]}` + (m[2] ? `.${m[2]}` : "");
    if (!m[3]) return base;
    const right = m[3].trim().replace(/\s*[:.]\s*/g, ".").replace(/\s+/g, ".");
    return `${base}-${right}`;
}

// The references a line carries, as STEP links — { raw, text, url, hl } each.
// `url` is the whole link target (which may carry the hidden #h highlight
// fragment) and `hl` that fragment parsed, when there is one.
function refsInLine(line) {
    const out = [];
    for (const m of String(line == null ? "" : line).matchAll(/\[([^\]]+)\]\(([^)]*reference=[^)]*)\)/g)) {
        const url = m[2].trim();
        let decoded = url;
        try { decoded = decodeURIComponent(url); } catch (e) { /* as written */ }
        const value = refFromLinkTarget(decoded);
        if (!value) continue;
        out.push({ raw: value, text: String(m[1] || "").trim(), url, hl: parseHighlightSpec(decoded) });
    }
    return out;
}

// Write a new folder note's passage and source where the folder puts them.
//
// "First line" and "Last line" each name ONE line of the note's prose: when
// both the reference and the source are placed there they share it, reference
// first, rather than taking a line each. "Last line" means the last line of
// prose — above a trailing footnote block, so the note reads prose, source,
// footnotes. "First footnote" writes into the first footnote definition,
// creating one when the note has none.
function applyNotePlacements(text, opts) {
    const o = opts || {};
    let doc = String(text == null ? "" : text);
    const refPlacement = placementOf(o.refPlacement, DEFAULT_REF_PLACEMENT);
    const srcPlacement = placementOf(o.srcPlacement, DEFAULT_SRC_PLACEMENT);
    // A folder set to None writes no passage (or no source) at all.
    const refLines = refPlacement === "none" ? [] : (o.refLines || []).filter(Boolean);
    const srcMd = srcPlacement === "none" ? "" : sourceMarkdown(o.source);

    const lineFor = (refs, src) => {
        const parts = [];
        if (refs.length) parts.push(refs.join(" "));
        if (src) parts.push(src);
        return parts.join(" ");
    };
    const topLine = lineFor(refPlacement === "top" ? refLines : [], srcPlacement === "top" ? srcMd : "");
    const botLine = lineFor(refPlacement === "bottom" ? refLines : [], srcPlacement === "bottom" ? srcMd : "");
    const footLine = lineFor(refPlacement === "footnote" ? refLines : [], srcPlacement === "footnote" ? srcMd : "");

    // The note is rebuilt from its fields, so a source it already carried goes
    // first: it would otherwise appear twice.
    if (srcPlacement !== "none") doc = removeSourceFromText(doc, srcPlacement);

    // First line: the note's first line of prose — above a template, when
    // there is one.
    if (topLine) {
        const lines = doc.trim() ? doc.split(/\r?\n/) : [];
        const fm = frontmatterRange(lines);
        let at = fm ? fm.close + 1 : 0;
        while (at < lines.length && !lines[at].trim()) at++;
        const block = [];
        // Only need a blank under the frontmatter when the note did not
        // already leave one.
        if (fm && at === fm.close + 1) block.push("");
        block.push(topLine);
        if (at < lines.length) block.push("");
        lines.splice(at, 0, ...block);
        doc = lines.join("\n");
    }

    // Last line: the last line of prose, above any trailing footnotes.
    if (botLine) {
        const lines = doc.trim() ? doc.split(/\r?\n/) : [];
        insertAboveFootnotes(lines, botLine);
        doc = lines.join("\n");
    }

    // First footnote: into the definition, keeping whatever it already says.
    if (footLine) {
        const lines = doc.trim() ? doc.split(/\r?\n/) : [];
        addToFirstFootnote(lines, footLine);
        doc = lines.join("\n");
    }
    return doc;
}

// ---------------------------------------------------------------------------
// Template placeholders. A template note is copied as it is, except that the
// placeholders Obsidian's core Templates plugin understands are filled in:
// {{date}}, {{time}}, and {{date:FORMAT}} / {{time:FORMAT}} with a moment
// format given inline. The bare ones use this plugin's template date format
// setting, then the Templates plugin's own date and time formats when it is
// enabled, so a template reads the same however the note is made, and
// Obsidian's usual defaults otherwise.
const TEMPLATE_MONTHS = ["January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"];
const TEMPLATE_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// A moment format, done by hand for the common tokens. Only used when moment
// itself is not reachable (in Obsidian it is, as window.moment).
function simpleDateFormat(date, fmt) {
    const pad2 = (n) => String(n).padStart(2, "0");
    const hours = date.getHours();
    const h12 = hours % 12 === 0 ? 12 : hours % 12;
    const month = TEMPLATE_MONTHS[date.getMonth()];
    const day = TEMPLATE_DAYS[date.getDay()];
    const table = {
        YYYY: String(date.getFullYear()),
        YY: String(date.getFullYear()).slice(-2),
        MMMM: month,
        MMM: month.slice(0, 3),
        MM: pad2(date.getMonth() + 1),
        M: String(date.getMonth() + 1),
        DD: pad2(date.getDate()),
        D: String(date.getDate()),
        dddd: day,
        ddd: day.slice(0, 3),
        HH: pad2(hours),
        H: String(hours),
        hh: pad2(h12),
        h: String(h12),
        mm: pad2(date.getMinutes()),
        m: String(date.getMinutes()),
        ss: pad2(date.getSeconds()),
        s: String(date.getSeconds()),
        A: hours < 12 ? "AM" : "PM",
        a: hours < 12 ? "am" : "pm",
    };
    return String(fmt).replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|hh|h|mm|m|ss|s|A|a/g,
        (tok, esc) => (esc != null ? esc : (table[tok] != null ? table[tok] : tok)));
}

function formatTemplateDate(date, fmt) {
    let m = null;
    try { if (typeof window !== "undefined" && window.moment) m = window.moment; } catch (e) { m = null; }
    if (!m) { try { m = require("moment"); } catch (e) { m = null; } }
    if (typeof m === "function") {
        try {
            const out = m(date).format(fmt);
            if (typeof out === "string") return out;
        } catch (e) { /* fall through to the built-in formatter */ }
    }
    return simpleDateFormat(date, fmt);
}

function expandDatePlaceholders(text, opts) {
    const o = opts || {};
    const dateFormat = (o.dateFormat && String(o.dateFormat).trim()) || TEMPLATE_DATE_DEFAULT;
    const timeFormat = (o.timeFormat && String(o.timeFormat).trim()) || TEMPLATE_TIME_DEFAULT;
    const now = o.now instanceof Date ? o.now : new Date();
    return String(text == null ? "" : text).replace(/\{\{\s*(date|time)\s*(?::([^{}]*))?\}\}/gi,
        (all, kind, fmt) => {
            const chosen = fmt != null && fmt.trim() !== ""
                ? fmt.trim()
                : (String(kind).toLowerCase() === "date" ? dateFormat : timeFormat);
            return formatTemplateDate(now, chosen);
        });
}

// A list's template is the text a new section's body starts with. The section
// already has a heading line of its own, so a template's YAML frontmatter and
// a leading level-1 heading are dropped: frontmatter only counts at the top of
// a file, and a level-1 heading would split off a second section.
function listTemplateBody(text) {
    const lines = String(text == null ? "" : text).replace(/\r\n/g, "\n").split("\n");
    let i = 0;
    if (lines[0] && /^-{3,}[ \t]*$/.test(lines[0])) {
        for (let j = 1; j < lines.length; j++) {
            if (/^(-{3,}|\.{3,})[ \t]*$/.test(lines[j])) { i = j + 1; break; }
        }
    }
    while (i < lines.length && !lines[i].trim()) i++;
    if (i < lines.length && SECTION_HEADING_RE.test(lines[i])) {
        i++;
        while (i < lines.length && !lines[i].trim()) i++;
    }
    return lines.slice(i).join("\n").replace(/\s+$/, "");
}

// The text the popout shows for a folder-category note: the note with its
// passage and source taken out, because those two are already in the bar. Only
// the values actually read are removed — a reference anywhere else is a
// crosslink and stays in the prose. A folder set to None removes nothing.
function folderNoteBodyForEdit(text, settings) {
    const s = settings || {};
    const refPlace = placementOf(s.refPlacement, DEFAULT_REF_PLACEMENT);
    const srcPlace = placementOf(s.srcPlacement, DEFAULT_SRC_PLACEMENT);
    let doc = String(text == null ? "" : text);
    // The source first: on a shared line it leaves the passage behind.
    if (srcPlace !== "none") doc = removeSourceFromText(doc, srcPlace);
    if (refPlace !== "none") {
        const lines = doc.split(/\r?\n/);
        const idx = placementLineIndex(lines, refPlace);
        if (idx >= 0 && refsInLine(lines[idx]).length) {
            if (isFootnoteDefLine(lines[idx])) {
                // Keep the definition and whatever it says; drop only the links.
                lines[idx] = stripRefLinks(lines[idx]);
            } else {
                // The line goes when it held nothing but the passage, which is
                // how the writer puts it there; any other text stays.
                const rest = stripRefLinks(lines[idx]);
                if (isBlankLine(rest) || !rest.replace(/[()\[\]\s]/g, "")) removeLineAt(lines, idx);
                else lines[idx] = rest;
            }
            doc = lines.join("\n");
        }
    }
    return doc.replace(/^\s*\n/, "").replace(/\s+$/, "");
}

// The one line a folder note's passage or source is read from: exactly the
// place the folder names, and no other. A note with no reference there has no
// main passage at all — every reference it holds is a crosslink. -1 for
// "none", and for a note whose placement line does not exist yet.
function placementLineIndex(lines, placement) {
    const place = placementOf(placement, DEFAULT_REF_PLACEMENT);
    if (place === "none") return -1;
    if (place === "footnote") return lines.findIndex(isFootnoteDefLine);
    // The last line of prose, not the footnotes below it.
    if (place === "bottom") return lastProseIndex(lines);
    const fm = frontmatterRange(lines);
    for (let i = fm ? fm.close + 1 : 0; i < lines.length; i++) {
        if (lines[i].trim()) return i;
    }
    return -1;
}

// The references a folder note states as its own passage, read from that one
// line. Several references there each draw their own bar.
function folderMainRefs(text, settings) {
    const s = settings || {};
    const lines = String(text == null ? "" : text).split(/\r?\n/);
    const idx = placementLineIndex(lines, s.refPlacement);
    if (idx < 0) return [];
    return refsInLine(lines[idx]);
}

// A canonical reference key ("Genesis.1.3", "Genesis.1.3-Genesis.1.10",
// "Numbers.22", "Numbers.22-24") as the ordered span of verses it covers.
// A book-only side runs to the end of that book and a chapter-only side to the
// end of that chapter, so two references are compared by the verses they
// actually stand for. Books are compared by their order in the canon, not by
// name. Returns null when the key cannot be read.
function canonSpanOf(key) {
    const text = String(key == null ? "" : key).trim();
    if (!text) return null;
    const [left, rightRaw] = text.split("-").map(s => s.trim());
    if (!left) return null;
    // Canonical book names carry no spaces ("1Peter"), the canon list does.
    const order = BibleInformation.getBookOrder();
    const bookAt = (name) => {
        const bare = String(name || "").replace(/\s+/g, "");
        const i = order.findIndex(b => b.replace(/\s+/g, "") === bare);
        return i < 0 ? -1 : i;
    };
    const read = (part) => {
        const [book, chap, verse] = String(part || "").split(".");
        const bi = bookAt(book);
        if (bi < 0) return null;
        return {
            bi,
            ch: chap === undefined || chap === "" ? null : parseInt(chap, 10),
            vs: verse === undefined || verse === "" ? null : parseInt(verse, 10),
        };
    };
    const start = read(left);
    if (!start) return null;
    // An abbreviated right side inherits what the left side leaves out, the
    // same way the note parser reads it: "Numbers.22-24" is a chapter range
    // (the left side names no verse), "Genesis.1.1-1.3" is a verse range in the
    // left side's chapter.
    let end = start;
    if (rightRaw) {
        let right = read(rightRaw);
        if (!right) {
            const leftParts = left.split(".");
            const patch = rightRaw.includes(".")
                ? [leftParts[0], rightRaw].join(".")
                : (leftParts.length >= 3
                    ? [leftParts[0], leftParts[1], rightRaw].join(".")
                    : [leftParts[0], rightRaw].join("."));
            right = read(patch);
        }
        if (right) end = right;
    }
    // A side with no chapter covers its whole book; with no verse, its whole
    // chapter. The end of a range takes the widest reading of itself.
    const maxChap = (bi) => BibleInformation.getMaxChapter(order[bi]) || 0;
    const maxVerse = (bi, ch) => BibleInformation.getMaxVerse(order[bi], ch) || 0;
    const from = [
        start.bi,
        start.ch == null ? 1 : start.ch,
        start.vs == null ? 1 : start.vs,
    ];
    const to = [
        end.bi,
        end.ch == null ? maxChap(end.bi) : end.ch,
        end.vs == null ? maxVerse(end.bi, end.ch == null ? maxChap(end.bi) : end.ch) : end.vs,
    ];
    return { from, to };
}

// Whether the reference `sub` lies entirely inside `main` — the verses it
// names, no further. Used to decide whether a crosslink says anything the
// section's own bar does not already span.
function canonContains(main, sub) {
    const a = canonSpanOf(main);
    const b = canonSpanOf(sub);
    if (!a || !b) return false;
    const cmp = (x, y) => (x[0] - y[0]) || (x[1] - y[1]) || (x[2] - y[2]);
    return cmp(b.from, a.from) >= 0 && cmp(b.to, a.to) <= 0;
}

// The source a folder note states: a bare link on the note's line, after the
// reference on a shared line, or inside the first footnote. Nothing labels it,
// so prose is left alone.
function folderSourceOf(text, settings) {
    const hit = folderSourceHit(text, settings);
    return hit ? hit.value : "";
}

// The lines of a folder note that hold its passage and source — the ones the
// editor tints, and the ones its labels stand for. The placement rules are the
// reader's, so a highlight never sits on a line the value is not read from.
// The lines a folder note's passage and source are read from — the ones the
// editor tints. The placement rules are the reader's, so a highlight never
// sits on a line the value is not read from, and a reference anywhere else is
// a crosslink and stays untinted.
function folderFieldLineIndices(text, settings) {
    const s = settings || {};
    const lines = String(text == null ? "" : text).split(/\r?\n/);
    const ref = new Set();
    const src = new Set();
    const refLine = placementLineIndex(lines, s.refPlacement);
    if (refLine >= 0 && refsInLine(lines[refLine]).length) ref.add(refLine);
    if (placementOf(s.srcPlacement, DEFAULT_SRC_PLACEMENT) === "none") return { ref, src };
    const hit = folderSourceHit(text, s);
    if (hit) src.add(hit.line);
    return { ref, src };
}

// The spans of a folder note the editor tints: the reference links it reads as
// its passage, and the link it reads as its source. Only the characters that
// are actually read are tinted — a #bible tag sharing the line, a footnote's
// own prose, or a note's words around an inline link stay untouched. Offsets
// are absolute in the document.
function folderFieldRanges(text, settings) {
    const doc = String(text == null ? "" : text);
    const lines = doc.split(/\r?\n/);
    const offsets = [];
    let pos = 0;
    for (const l of lines) { offsets.push(pos); pos += l.length + 1; }
    // A link written as "(...)" — which is how this plugin writes a passage —
    // is tinted with its parentheses: they are part of the mark, and a
    // half-tinted bracket reads as a mistake.
    const widen = (line, from, to) => {
        if (line[from - 1] === "(" && line[to] === ")") return { from: from - 1, to: to + 1 };
        return { from, to };
    };
    const idx = folderFieldLineIndices(doc, settings);
    const ref = [];
    idx.ref.forEach((i) => {
        for (const m of lines[i].matchAll(/\[([^\]]+)\]\(([^)]*reference=[^)]*)\)/g)) {
            const span = widen(lines[i], m.index, m.index + m[0].length);
            ref.push({ from: offsets[i] + span.from, to: offsets[i] + span.to });
        }
    });
    const src = [];
    {
        // The source is one span on one line, as the reader found it, so the
        // grey tint cannot drift from the value the bar reads.
        const hit = folderSourceHit(doc, settings);
        if (hit && hit.end > hit.start) {
            const line = lines[hit.line];
            const span = widen(line, hit.start, hit.end);
            src.push({ from: offsets[hit.line] + span.from, to: offsets[hit.line] + span.to });
        }
    }
    return { ref, src };
}

// The bits of CodeMirror the highlight needs, required lazily: a runtime that
// does not expose them loses only the tint, never the editor.
let STEP_CM_MODS;
function stepCodemirror() {
    if (STEP_CM_MODS !== undefined) return STEP_CM_MODS;
    try {
        STEP_CM_MODS = { view: require("@codemirror/view"), state: require("@codemirror/state") };
    } catch (e) { STEP_CM_MODS = null; }
    return STEP_CM_MODS;
}

// Tint the lines holding a folder note's passage and source, so they read as
// fields while staying ordinary, editable text. Nothing is written to the
// file; the tint is drawn over it and follows edits.
function highlightFolderFields(editor, getSettings) {
    const mods = stepCodemirror();
    const view = editor && editor.cm;
    if (!mods || !view) return;
    const settingsOf = typeof getSettings === "function" ? getSettings : () => getSettings;
    // The tint is rebuilt whenever the note or the settings change, so a
    // folder whose placement was just changed re-reads every open note at
    // once — without the note being touched.
    const redraw = () => {
        if (view.__stepFieldRedrawEffect) {
            try { view.dispatch({ effects: view.__stepFieldRedrawEffect.of(null) }); return; } catch (e) { /* fall through */ }
        }
    };
    view.__stepFieldRedraw = redraw;
    if (view.__stepFieldHighlight) return;
    const { Decoration, ViewPlugin } = mods.view;
    const { StateEffect } = mods.state;
    const forceRedraw = StateEffect.define();
    view.__stepFieldRedrawEffect = forceRedraw;
    const build = (doc) => {
        const found = folderFieldRanges(doc, settingsOf());
        const marks = [];
        for (const r of found.ref) marks.push({ from: r.from, to: r.to, cls: "step-note-ref-mark" });
        for (const r of found.src) marks.push({ from: r.from, to: r.to, cls: "step-note-src-mark" });
        marks.sort((a, b) => a.from - b.from || a.to - b.to);
        const ranges = marks
            .filter(r => r.to > r.from && r.to <= doc.length)
            .map(r => Decoration.mark({ class: r.cls }).range(r.from, r.to));
        return Decoration.set(ranges, true);
    };
    const plugin = ViewPlugin.fromClass(class {
        constructor(v) { this.decorations = build(v.state.doc.toString()); }
        update(u) {
            const forced = u.transactions.some(t => t.effects.some(e => e.is(forceRedraw)));
            if (u.docChanged || forced) this.decorations = build(u.state.doc.toString());
        }
    }, { decorations: (v) => v.decorations });
    try {
        view.dispatch({ effects: StateEffect.appendConfig.of(plugin) });
        view.__stepFieldHighlight = true;
    } catch (e) { /* no tint; the labels still show and update */ }
}

// Ask a decorated editor to redraw its tint with the current settings.
function redrawFolderFields(editor) {
    const view = editor && editor.cm;
    if (!view || !view.__stepFieldRedraw) return;
    try {
        view.__stepFieldRedraw();
    } catch (e) { /* the editor is gone; nothing to redraw */ }
}

// A folder note's text with its source set where the folder puts it, and
// removed from wherever else it was written. A source sharing a line with the
// reference stays on that line, so "First line" means one line holding both.
// Only the line the folder names is written: a note keeps no second place for
// its source, which is what lets the setting be changed at any time without
// rewriting a single note.
function setSourceAtPlacement(text, placement, source) {
    const doc = String(text == null ? "" : text);
    const md = sourceMarkdown(source);
    const place = placementOf(placement, DEFAULT_SRC_PLACEMENT);
    // The folder keeps no source: there is nowhere for one to go.
    if (place === "none") return doc;

    if (place === "footnote") {
        const lines = doc.trim() ? doc.split(/\r?\n/) : [];
        const idx = lines.findIndex(isFootnoteDefLine);
        const hit = idx >= 0 ? sourceInFootnoteLine(lines[idx]) : null;
        if (hit) {
            const line = lines[idx].slice(0, hit.start) + md + lines[idx].slice(hit.end);
            lines[idx] = line.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+$/, "");
            return lines.join("\n");
        }
        if (!md) return doc;
        addToFirstFootnote(lines, md);
        return lines.join("\n");
    }

    const lines = doc.trim() ? doc.split(/\r?\n/) : [];
    const idx = placementLineIndex(lines, place);
    if (idx >= 0) {
        // The line is there: the source joins it, beside the reference and any
        // tags, or goes when the field is emptied.
        if (!md && !sourceMarkerAt(lines[idx])) return doc;
        const line = writeSourceOnLine(lines[idx], md);
        if (!isBlankLine(line)) lines[idx] = line;
        else removeLineAt(lines, idx);
        return lines.join("\n");
    }
    if (!md) return doc;

    const fm = frontmatterRange(lines);
    if (place === "top") {
        let at = fm ? fm.close + 1 : 0;
        while (at < lines.length && !lines[at].trim()) at++;
        const block = [];
        if (fm && at === fm.close + 1) block.push("");
        block.push(md);
        if (at < lines.length) block.push("");
        lines.splice(at, 0, ...block);
        return lines.join("\n");
    }
    // Last line: the last line of prose, above any trailing footnotes.
    insertAboveFootnotes(lines, md);
    return lines.join("\n");
}

// A folder note's passage links, and the parentheses written around them, so
// a line can be rewritten without them. The parentheses go first: a bare
// match would leave "()" behind.
const REF_LINK_WITH_PARENS = /\(\[[^\]]+\]\([^)]*reference=[^)]*\)\)/g;
const REF_LINK_BARE = /\[[^\]]+\]\([^)]*reference=[^)]*\)/g;
function stripRefLinks(line) {
    return String(line == null ? "" : line)
        .replace(REF_LINK_WITH_PARENS, "")
        .replace(REF_LINK_BARE, "")
        // A link written with its own parentheses leaves an empty pair behind.
        .replace(/\(\s*\)/g, "")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/[ \t]+$/, "");
}

// A folder note's text with its passage set where the folder puts it, taken
// out of wherever it was written. A source sharing the line stays on it, so
// "First line" still holds both. `refMd` is the links joined with spaces.
function setReferenceAtPlacement(text, placement, refMd) {
    const doc = String(text == null ? "" : text);
    const md = String(refMd == null ? "" : refMd).trim();
    const place = placementOf(placement, DEFAULT_REF_PLACEMENT);
    // The folder keeps no passage: there is nowhere for one to go.
    if (place === "none") return doc;
    const lines = doc.split(/\r?\n/);
    const fm = frontmatterRange(lines);
    const at = placementLineIndex(lines, place);
    const holdsRefs = at >= 0 && refsInLine(lines[at]).length > 0;

    // A footnote definition keeps its "[^1]:" label, and anything else it
    // says: only the links in it change.
    if (holdsRefs && isFootnoteDefLine(lines[at])) {
        const m = lines[at].match(/^([ \t]{0,3}\[\^[^\]\s]+\]:[ \t]*)([\s\S]*)$/);
        if (m) {
            const rest = stripRefLinks(m[2]).trim();
            lines[at] = (m[1] + (md ? (rest ? md + " " + rest : md) : rest)).replace(/[ \t]+$/, "");
            return lines.join("\n");
        }
    }

    if (holdsRefs) {
        const rest = stripRefLinks(lines[at]).trim();
        if (!md && !rest) { removeLineAt(lines, at); return lines.join("\n"); }
        lines[at] = md ? (rest ? md + " " + rest : md) : rest;
        return lines.join("\n");
    }
    // No passage on the placement line: one is written there, exactly as a new
    // note's is, so the text and the field agree about where it lives.
    if (!md) return doc;

    if (place === "footnote") {
        addToFirstFootnote(lines, md);
        return lines.join("\n");
    }
    if (place === "bottom") {
        insertAboveFootnotes(lines, md);
        return lines.join("\n");
    }
    // First line: above the note's first line of prose, and below frontmatter.
    let top = fm ? fm.close + 1 : 0;
    while (top < lines.length && !lines[top].trim()) top++;
    const block = [];
    if (fm && top === fm.close + 1) block.push("");
    block.push(md);
    if (top < lines.length) block.push("");
    lines.splice(top, 0, ...block);
    return lines.join("\n");
}

// Put text back into the note's editor without rebuilding it: a replacement
// of the whole document would drop the scroll position and the undo history.
function replaceEditorText(editor, next) {
    const text = String(next == null ? "" : next);
    try {
        const cm = editor && editor.cm;
        if (cm && cm.state && cm.dispatch) {
            cm.dispatch({ changes: { from: 0, to: cm.state.doc.length, insert: text } });
            return true;
        }
    } catch (e) { /* fall back to the editor API */ }
    try { editor.setValue(text); return true; } catch (e) { return false; }
}

// Every section in a list note: its heading line, the reference it carries,
// and its title and source. Positional, matching parseTypedFile: a section
// begins at a level-1 heading and nowhere else.
function listSectionStarts(text) {
    const lines = String(text == null ? "" : text).split(/\r?\n/);
    const out = [];
    let escaped = false;
    let fmEnd = -1;
    if (lines.length && /^[-]{3,}[ \t]*$/.test(lines[0])) {
        for (let i = 1; i < lines.length; i++) {
            if (/^([-]{3,}|\.\.\.)[ \t]*$/.test(lines[i])) { fmEnd = i; break; }
        }
    }
    for (let i = 0; i < lines.length; i++) {
        if (i <= fmEnd) continue;
        const line = lines[i];
        if (/^[ \t]*~{3,}[ \t]*$/.test(line)) { escaped = !escaped; continue; }
        if (escaped || !SECTION_HEADING_RE.test(line)) continue;
        const h = parseSectionHeading(line);
        out.push({
            line: i, heading: line,
            canon: h.hasRef ? canonSpanOfRef(refFromLinkTarget(h.refRaw)) : null,
            title: h.title, source: h.source,
            refText: h.refText, refRaw: h.refRaw, refs: h.refs, hasRef: h.hasRef,
        });
    }
    // No level-1 heading: the file is one section, its reference on the line
    // that carries it. Matches parseTypedFile, so the section a bar points at
    // is the section the editor opens and the delete button removes.
    if (!out.length) {
        const at = firstReferenceLine(lines);
        if (at >= 0) {
            const h = parseSectionHeading(lines[at]);
            out.push({
                line: at, heading: lines[at],
                canon: h.hasRef ? canonSpanOfRef(refFromLinkTarget(h.refRaw)) : null,
                title: "", source: "",
                refText: h.refText, refRaw: h.refRaw, refs: h.refs, hasRef: h.hasRef,
            });
        }
    }
    return out;
}

// Insert a new section into a list note between existing ones. Sections are
// ordered by where their first reference starts; a longer range that starts in
// the same place comes after the shorter one, and a duplicate goes after the
// one already there. A section with no verse has no place in that order, so it
// goes at the end of the file. Every other line is left exactly as it was.
function insertListSection(text, sectionMd, canon, report) {
    const doc = String(text == null ? "" : text);
    const lines = doc.split(/\r?\n/);
    const sections = listSectionStarts(doc);
    const target = canon || null;

    let cut = lines.length;
    if (target) {
        for (const s of sections) {
            if (!s.canon) continue;
            if (s.canon.start > target.start
                || (s.canon.start === target.start && s.canon.span > target.span)) {
                cut = s.line;
                break;
            }
        }
    }

    // Drop the blank run immediately before the cut: the separator is written
    // back below, exactly, so no stray blank lines accumulate on repeat use.
    let end = cut;
    while (end > 0 && !lines[end - 1].trim()) end--;

    // Where the new section lands, so the caller can open exactly it even
    // when another section already carries the same reference.
    if (report) report.index = sections.filter(s => s.line < cut).length;

    const before = lines.slice(0, end);
    const after = lines.slice(cut);
    const block = sectionMd.split("\n");
    // n blank lines between two blocks is n+1 newlines.
    const sep = new Array(LIST_SEPARATOR_WRITE_BLANKS + 2).join("\n");

    const out = [];
    if (before.length) { out.push(before.join("\n")); out.push(sep); }
    out.push(block.join("\n"));
    if (after.length) { out.push(sep); out.push(after.join("\n")); }
    return out.join("");
}

// Remove one section from a list note, heading and all: the section's
// reference, title, source and text. Everything else — frontmatter, the other
// sections — is written back line for line.
function removeListSection(text, index) {
    const doc = String(text == null ? "" : text);
    const lines = doc.split(/\r?\n/);
    const sections = listSectionStarts(doc);
    if (index < 0 || index >= sections.length) return null;
    const start = sections[index].line;
    const end = index + 1 < sections.length ? sections[index + 1].line : lines.length;
    const out = lines.slice(0, start).concat(lines.slice(end));
    while (out.length && !out[out.length - 1].trim()) out.pop();
    return out.join("\n") + (out.length ? "\n" : "");
}

// Whether a range's right-hand side names a book of its own. Book
// resolution decides, not the presence of a dot: "1.3" is chapter 1 verse 3,
// not a book called "1".
function isCanonBookName(name) {
    return BibleInformation.getBookOrder().indexOf(String(name == null ? "" : name).split(".")[0]) >= 0;
}

// A range whose right side may be abbreviated ("Numbers.22-24",
// "Genesis.1.1-1.3"). The right side inherits the book, and the chapter when
// the left side names a verse, so a range is never silently cut to one verse.
function normaliseRefRange(range) {
    const parts = String(range == null ? "" : range).split("-").map(s => s.trim()).filter(Boolean);
    const left = parts[0] || "";
    if (parts.length < 2) return left;
    let right = parts[parts.length - 1];
    if (!isCanonBookName(right)) {
        const lp = left.split(".");
        right = right.includes(".")
            ? [lp[0], right].join(".")
            : (lp.length >= 3 ? [lp[0], lp[1], right].join(".") : [lp[0], right].join("."));
    }
    return left + "-" + right;
}

function canonBounds(range) {
    if (!range) return null;
    const point = (s) => {
        const p = String(s).trim().split(".");
        const bi = BibleInformation.getBookOrder().indexOf(p[0]);
        const ch = parseInt(p[1], 10) || null;
        const v = p[2] ? parseInt(p[2], 10) : null;
        // A bare book name ("Numbers") is a whole-book reference: no chapter.
        if (bi < 0) return null;
        return { bi, ch, v };
    };
    const parts = String(range).split("-").map(s => s.trim()).filter(Boolean);
    const a = point(parts[0]);
    if (!a) return null;
    const b = parts.length > 1 ? point(parts[parts.length - 1]) : a;
    if (!b) return null;
    const ord = (p, end) => {
        // No chapter = the whole book: start at its first verse, end at its last.
        if (p.ch == null) return p.bi * 1e9 + (end ? 999999 * 1e6 + 999999 : 0);
        return p.bi * 1e9 + p.ch * 1e6 + (p.v == null ? (end ? 999999 : 0) : p.v);
    };
    return { start: ord(a, false), end: ord(b, true) };
}

// The verses a reference covers, one canonical "Book.Chapter.Verse" each, in
// reading order: "Romans.5.1-3" -> three verses, "Romans.5" -> the whole
// chapter, "Romans.5-6" -> both. Empty when the reference cannot be read or
// would name more than a selection ever could (a whole book and more).
function verseCanonsOfRef(ref) {
    const s = normaliseRefRange(String(ref == null ? "" : ref).trim());
    if (!s) return [];
    const parts = s.split("-");
    const a = parts[0].split(".");
    const b = (parts[1] || parts[0]).split(".");
    const book = a[0] || "";
    const ch1 = parseInt(a[1], 10);
    if (!book || !(ch1 > 0)) return [];
    const ch2 = parseInt(b[1], 10) || ch1;
    if (ch2 < ch1) return [];
    const maxV = (ch) => {
        try { const n = BibleInformation.getMaxVerse(book, ch); return n > 0 ? n : 0; } catch (e) { return 0; }
    };
    const firstV = a.length >= 3 ? (parseInt(a[2], 10) || 1) : 1;
    const lastMax = maxV(ch2);
    if (!lastMax) return [];
    const lastV = b.length >= 3 ? (parseInt(b[2], 10) || lastMax) : lastMax;
    const out = [];
    for (let ch = ch1; ch <= ch2; ch++) {
        const n = maxV(ch);
        if (!n) continue;
        const from = ch === ch1 ? firstV : 1;
        const to = ch === ch2 ? lastV : n;
        for (let v = from; v <= to; v++) out.push(`${book}.${ch}.${v}`);
        if (out.length > 4000) return [];
    }
    return out;
}
// A bar's data-ref is "<canon of its first verse>..<canon of its last>".
// canonBounds reads a range from a single "-", so turn the ".." form into
// one before measuring it.
function canonBoundsOfBarRef(ref) {
    const s = String(ref || "").trim();
    if (!s) return null;
    const halves = s.split("..").map(x => x.trim()).filter(Boolean);
    if (!halves.length) return null;
    return canonBounds(halves.length > 1 ? halves[0] + "-" + halves[halves.length - 1] : halves[0]);
}
function scopeRelation(sectionCanon, targetCanon) {
    const s = canonBounds(sectionCanon);
    const t = canonBounds(targetCanon);
    if (!s || !t) return "external";
    if (t.start >= s.start && t.end <= s.end) {
        return (t.start === s.start && t.end === s.end) ? "self" : "nested";
    }
    if (s.start >= t.start && s.end <= t.end) return "encloses";
    return "external";
}
class StepBibleLinkerSettingTab extends PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    rebuildGlobalVersions(activeEnglish, activeOriginal) {
        const newGlobal = [...activeEnglish, ...activeOriginal];
        this.plugin.settings.globalVersions = newGlobal;
        
        // Ensure localVersions only contains versions in globalVersions and preserves order
        const currentLocal = this.plugin.settings.localVersions || [];
        this.plugin.settings.localVersions = newGlobal.filter(v => currentLocal.includes(v));
    }

    // A row's settings sit behind a gear on the row itself, so a page of many
    // lists and folders stays a scannable column of names instead of a wall of
    // controls. Clicking the gear unfolds a panel underneath the row; clicking
    // it again folds it away. What the row *is* — its colour — stays on the
    // title line, because it describes the row rather than the editor.
    //
    // The panel is a plain element, so a `Setting` inside it lays each control
    // out on its own line: a column, not one control after another.
    rowSettingsPanel(row) {
        const panel = document.createElement("div");
        panel.classList.add("step-row-panel");
        panel.style.cssText = "display:none;padding-left:24px;";
        row.settingEl.insertAdjacentElement("afterend", panel);
        row.addExtraButton(btn => {
            btn.setIcon("settings")
                .setTooltip("Settings")
                .onClick(() => {
                    const open = panel.style.display === "none";
                    panel.style.display = open ? "" : "none";
                    try {
                        btn.extraSettingsEl.setAttribute("aria-expanded", open ? "true" : "false");
                        btn.extraSettingsEl.classList.toggle("is-active", open);
                    } catch (e) { /* no button element to label */ }
                });
            // The gear says what it does even before it is first clicked.
            try {
                btn.extraSettingsEl.setAttribute("aria-label", "Settings");
                btn.extraSettingsEl.setAttribute("aria-expanded", "false");
            } catch (e) { /* no button element to label */ }
        });
        return panel;
    }

    display() {
        const { containerEl } = this;
        containerEl.empty();

        // A list or folder row is its name, its colour and its buttons on one
        // line. Its settings hang below in a panel the gear opens, one control
        // per line and indented, so the panel reads as belonging to the row
        // above it rather than as another row on the page.
        // Refreshed on every display, not created once. The element outlives
        // a plugin reload (it lives in document.head, not in the plugin), so
        // guarding on its id let a session keep the rules from whichever
        // version of the plugin first opened the settings tab.
        {
            let style = document.getElementById("step-linker-settings-style");
            if (!style) {
                style = document.createElement("style");
                style.id = "step-linker-settings-style";
                document.head.appendChild(style);
            }
            style.textContent = [
                ".step-row-panel {",
                "  margin: 0 0 10px 0;",
                "  padding-left: 12px;",
                "  border-left: 2px solid var(--background-modifier-border);",
                "}",
                ".step-row-panel .setting-item {",
                "  border-top: none;",
                "  padding: 6px 0;",
                "  align-items: center;",
                "}",
                ".step-row-panel .setting-item-name {",
                "  font-size: var(--font-ui-small);",
                "  font-weight: normal;",
                "  color: var(--text-muted);",
                "}",
                ".step-row-panel .setting-item-info {",
                "  margin-right: 12px;",
                "}",
                ".step-row-panel .setting-item-control {",
                "  flex: 0 0 auto;",
                "}",
                ".step-row-panel select {",
                "  min-width: 130px;",
                "}",
                ".step-row-panel .checkbox-container {",
                "  margin-left: auto;",
                "}",
                // A folder's name is a whole path. Left to a theme that lets
                // a setting-item wrap, the name cannot shrink, so the button
                // group drops onto a line of its own beneath the title — the
                // one thing a list row (short name) never shows. Pin the row
                // to a single line and let the name give up the room instead,
                // so folders look exactly like lists.
                ".setting-item.step-folder-row {",
                "  display: flex;",
                "  flex-direction: row;",
                "  flex-wrap: nowrap;",
                "  align-items: center;",
                "  justify-content: space-between;",
                "}",
                ".setting-item.step-folder-row .setting-item-info {",
                "  flex: 1 1 auto;",
                "  min-width: 0;",
                "}",
                // The name sits inside the info block, not beside it.
                ".setting-item.step-folder-row .setting-item-name {",
                "  overflow: hidden;",
                "  text-overflow: ellipsis;",
                "  white-space: nowrap;",
                "}",
                ".setting-item.step-folder-row .setting-item-control {",
                "  flex: 0 0 auto;",
                "  flex-wrap: nowrap;",
                "  gap: 6px;",
                "  margin-left: 12px;",
                "}",
            ].join("\n");
        }

        containerEl.createEl("h2", { text: "STEP Bible Linker Settings" });

        new Setting(containerEl)
            .setName("Bible notes folder")
            .setDesc("Notes in this folder are scanned for Bible references and treated as lists.")
            .addText(text => {
                text
                    .setPlaceholder("e.g. Folder/File")
                    .setValue(this.plugin.settings.noteTypesFolder)
                    .onChange(async (value) => {
                        this.plugin.settings.noteTypesFolder = value.trim();
                        await this.plugin.saveSettings();
                        // Which files are lists is decided by this folder, so
                        // every bar, dot and open editor changes with it.
                        this.plugin.refreshNoteDots();
                    });
                new FolderSuggest(this.app, text.inputEl, async (path) => {
                    this.plugin.settings.noteTypesFolder = path;
                    await this.plugin.saveSettings();
                    this.plugin.refreshNoteDots();
                    this.display(); // re-render so the visible value matches what was saved
                });
            });

        new Setting(containerEl)
            .setName("Template date format")
            .setDesc("How {{date}} in a template is written. A moment format: DD/MM/YYYY, D MMMM YYYY, YYYY-MM-DD. Leave empty to use the core Templates plugin's format. {{date:FORMAT}} always overrides it in the template itself.")
            .addText(text => text
                .setPlaceholder("DD/MM/YYYY")
                .setValue(this.plugin.settings.templateDateFormat || "")
                .onChange(async (value) => {
                    this.plugin.settings.templateDateFormat = value.trim();
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName("Always open new STEP tab")
            .setDesc("Otherwise existing STEP tabs are reused when a passage is opened.")
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.alwaysOpenNewStepTab === true)
                .onChange(async (value) => {
                    this.plugin.settings.alwaysOpenNewStepTab = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName("Move pinned note bars to the right of page")
            .setDesc("A pinned note bar moves to the matching gutter on the right, so the notes you have opened stand apart from the ones you have not. Bars keep stacking there as you work through a passage — closing a note leaves its bar on the right. Click a bar on the right again to unpin it, and it returns to the left.")
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.movePinnedBarsRight === true)
                .onChange(async (value) => {
                    this.plugin.settings.movePinnedBarsRight = value;
                    await this.plugin.saveSettings();
                    // The page draws both gutters, and it is told the setting
                    // as it is injected: rebuild so the bars move now rather
                    // than at the next refresh.
                    await this.plugin.refreshNoteDots();
                }));

        new Setting(containerEl)
            .setName("Load text popout for visible passages")
            .setDesc("When hovering a link, detect if the passage is already open in STEP, and highlight the text rather than loading a popout.")
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.popoutVisiblePassages !== false)
                .onChange(async (value) => {
                    this.plugin.settings.popoutVisiblePassages = value;
                    await this.plugin.saveSettings();
                }));

        containerEl.createEl("h3", { text: "Lists" });

        const listFolderPath = (this.plugin.settings.noteTypesFolder || "").trim().replace(/\/+$/, "");
        const listFiles = listFolderPath
            ? this.app.vault.getMarkdownFiles()
                .filter(f => f.parent && f.parent.path === listFolderPath)
                // A draft lives in its note's own folder while it is being
                // edited, so a list's draft sits in the lists folder. It is not
                // a list, its note is being written, and it may vanish at any
                // moment: never offer it as one.
                .filter(f => !isDraftFilePath(f.path))
                .sort((a, b) => a.basename.localeCompare(b.basename))
            : [];
        const listPalette = ["#c05761", "#5b8c5a", "#b8860b", "#7f5fbf", "#2e86ab", "#c97b2d"];

        // Drop colour/source entries for files that are no longer there, so a
        // renamed or deleted list does not leave a phantom row behind for the
        // next list that happens to take the name.
        // Only prune once a folder is chosen: with no folder every list would
        // look deleted, and clearing the colours would lose them for good.
        const liveNames = new Set(listFiles.map(f => f.basename));
        let pruned = false;
        if (listFolderPath) {
            for (const name of Object.keys(this.plugin.settings.typedColours || {})) {
                if (!liveNames.has(name)) { delete this.plugin.settings.typedColours[name]; pruned = true; }
            }
            for (const name of Object.keys(this.plugin.settings.listDefaultSources || {})) {
                if (!liveNames.has(name)) { delete this.plugin.settings.listDefaultSources[name]; pruned = true; }
            }
            for (const name of Object.keys(this.plugin.settings.listTemplates || {})) {
                if (!liveNames.has(name)) { delete this.plugin.settings.listTemplates[name]; pruned = true; }
            }
            for (const name of Object.keys(this.plugin.settings.noteOpenModes || {})) {
                if (!liveNames.has(name)) { delete this.plugin.settings.noteOpenModes[name]; pruned = true; }
            }
            for (const name of Object.keys(this.plugin.settings.listGranularSelection || {})) {
                if (!liveNames.has(name)) { delete this.plugin.settings.listGranularSelection[name]; pruned = true; }
            }
        }
        if (pruned) this.plugin.saveSettings();

        if (!listFolderPath) {
            containerEl.createEl("p", {
                text: "Pick a Bible notes folder above first.",
                cls: "setting-item-description",
            });
        } else if (!listFiles.length) {
            containerEl.createEl("p", {
                text: "No markdown files in that folder yet — add one below.",
                cls: "setting-item-description",
            });
        }

        for (const file of listFiles) {
            const name = file.basename;
            if (!this.plugin.settings.typedColours[name]) {
                this.plugin.settings.typedColours[name] = listPalette[Object.keys(this.plugin.settings.typedColours).length % listPalette.length];
                this.plugin.saveSettings();
            }
            // The title line is the name and its colour, then the gear that
            // holds this list's settings, then edit and delete. Everything the
            // editor does lives in the panel the gear opens.
            const listRow = new Setting(containerEl)
                .setName(name)
                .addColorPicker(color => color
                    .setValue(this.plugin.settings.typedColours[name])
                    .onChange(async (value) => {
                        this.plugin.settings.typedColours[name] = value;
                        await this.plugin.saveSettings();
                        this.plugin.refreshNoteDots();
                    }));
            const listPanel = this.rowSettingsPanel(listRow);
            listRow
                .addExtraButton(btn => btn
                    .setIcon("edit")
                    .setTooltip("Open this list for editing")
                    .onClick(async () => {
                        const f = this.app.vault.getAbstractFileByPath(file.path);
                        if (!f) { new Notice(`"${name}.md" no longer exists.`); return; }
                        await this.app.workspace.getLeaf("tab").openFile(f);
                    }))
                .addExtraButton(btn => btn
                    .setIcon("trash")
                    .setTooltip("Delete this list: removes the file, its colour and its settings")
                    .onClick(async () => {
                        const f = this.app.vault.getAbstractFileByPath(file.path);
                        if (f) await this.app.vault.delete(f);
                        delete this.plugin.settings.typedColours[name];
                        delete this.plugin.settings.listDefaultSources[name];
                        delete this.plugin.settings.listTemplates[name];
                        if (this.plugin.settings.noteOpenModes) delete this.plugin.settings.noteOpenModes[name];
                        if (this.plugin.settings.listShowPassage) delete this.plugin.settings.listShowPassage[name];
                        if (this.plugin.settings.listCaretTargets) delete this.plugin.settings.listCaretTargets[name];
                        if (this.plugin.settings.listScopedCrosslinks) delete this.plugin.settings.listScopedCrosslinks[name];
                        if (this.plugin.settings.listGranularSelection) delete this.plugin.settings.listGranularSelection[name];
                        await this.plugin.saveSettings();
                        this.plugin.refreshNoteDots();
                        this.display();
                    }));

            // The panel: one control per line, in a column, so a list's
            // settings read top to bottom rather than running off the row.
            new Setting(listPanel)
                .setName("Open in")
                .addDropdown(dd => {
                    for (const m of OPEN_MODES) dd.addOption(m, OPEN_MODE_LABELS[m]);
                    dd.setValue(openModeOf((this.plugin.settings.noteOpenModes || {})[name]));
                    dd.onChange(async (value) => {
                        const mode = openModeOf(value);
                        if (!this.plugin.settings.noteOpenModes) this.plugin.settings.noteOpenModes = {};
                        if (mode === DEFAULT_OPEN_MODE) delete this.plugin.settings.noteOpenModes[name];
                        else this.plugin.settings.noteOpenModes[name] = mode;
                        await this.plugin.saveSettings();
                    });
                });

            new Setting(listPanel)
                .setName("Show passage in editor")
                .addToggle(toggle => toggle
                    .setValue((this.plugin.settings.listShowPassage || {})[name] !== false)
                    .onChange(async (value) => {
                        if (!this.plugin.settings.listShowPassage) this.plugin.settings.listShowPassage = {};
                        if (value) delete this.plugin.settings.listShowPassage[name];
                        else this.plugin.settings.listShowPassage[name] = false;
                        await this.plugin.saveSettings();
                        this.plugin.refreshNoteBars();
                    }));

            new Setting(listPanel)
                .setName("Granular selection")
                .setDesc("When a note is made from a STEP text selection, record the words selected, not just the verses.")
                .addToggle(toggle => toggle
                    .setValue((this.plugin.settings.listGranularSelection || {})[name] !== false)
                    .onChange(async (value) => {
                        if (!this.plugin.settings.listGranularSelection) this.plugin.settings.listGranularSelection = {};
                        if (value) delete this.plugin.settings.listGranularSelection[name];
                        else this.plugin.settings.listGranularSelection[name] = false;
                        await this.plugin.saveSettings();
                    }));

            new Setting(listPanel)
                .setName("Display scoped crosslinks")
                .setDesc("Show references written in a section that its own passage already covers.")
                .addToggle(toggle => toggle
                    .setValue((this.plugin.settings.listScopedCrosslinks || {})[name] !== false)
                    .onChange(async (value) => {
                        if (!this.plugin.settings.listScopedCrosslinks) this.plugin.settings.listScopedCrosslinks = {};
                        if (value) delete this.plugin.settings.listScopedCrosslinks[name];
                        else this.plugin.settings.listScopedCrosslinks[name] = false;
                        await this.plugin.saveSettings();
                        // The crosslink bars are drawn by the page scan, not by
                        // the open note editors: this is a change to what the
                        // passage shows, so the scan has to run again.
                        this.plugin.refreshNoteDots();
                    }));

            new Setting(listPanel)
                .setName("Start cursor from")
                .addDropdown(dd => {
                    for (const t of CARET_TARGETS) dd.addOption(t, CARET_LABELS[t]);
                    dd.setValue(caretTargetOf((this.plugin.settings.listCaretTargets || {})[name]));
                    dd.onChange(async (value) => {
                        const target = caretTargetOf(value);
                        if (!this.plugin.settings.listCaretTargets) this.plugin.settings.listCaretTargets = {};
                        if (target === DEFAULT_CARET_TARGET) delete this.plugin.settings.listCaretTargets[name];
                        else this.plugin.settings.listCaretTargets[name] = target;
                        await this.plugin.saveSettings();
                        this.plugin.refreshNoteBars();
                    });
                });

            new Setting(listPanel)
                .setName("Default source")
                .addText(text => {
                    text
                        .setPlaceholder("None")
                        .setValue((this.plugin.settings.listDefaultSources || {})[name] || "")
                        .onChange(async (value) => {
                            this.plugin.settings.listDefaultSources[name] = value.trim();
                            await this.plugin.saveSettings();
                        });
                    text.inputEl.style.width = "160px";
                    new FileSuggest(this.app, text.inputEl, async (path) => {
                        // A source is written into the heading, so store it as
                        // the wikilink the heading expects rather than a bare
                        // path. The field is editable, so a typed source wins.
                        let label = path.replace(/\.md$/i, "");
                        try {
                            const f = this.app.vault.getAbstractFileByPath(path);
                            if (f) label = this.app.metadataCache.fileToLinktext(f, "", true) || label;
                        } catch (e) { /* keep the path */ }
                        const value = `[[${label}]]`;
                        text.setValue(value);
                        this.plugin.settings.listDefaultSources[name] = value;
                        await this.plugin.saveSettings();
                    });
                });

            new Setting(listPanel)
                .setName("Template")
                .setDesc("Text a new section starts with. {{date}} and {{time}} are filled in.")
                .addText(text => {
                    text
                        .setPlaceholder("None")
                        .setValue((this.plugin.settings.listTemplates || {})[name] || "")
                        .onChange(async (value) => {
                            if (!this.plugin.settings.listTemplates) this.plugin.settings.listTemplates = {};
                            const path = value.trim();
                            if (path) this.plugin.settings.listTemplates[name] = path;
                            else delete this.plugin.settings.listTemplates[name];
                            await this.plugin.saveSettings();
                        });
                    text.inputEl.style.width = "160px";
                    text.inputEl.setAttribute("aria-label", "Template note");
                    new FileSuggest(this.app, text.inputEl, async (path) => {
                        if (!this.plugin.settings.listTemplates) this.plugin.settings.listTemplates = {};
                        this.plugin.settings.listTemplates[name] = path;
                        await this.plugin.saveSettings();
                    });
                });
        }

        // A new list is just a markdown file in the folder, with a colour so
        // its row shows up straight away.
        new Setting(containerEl)
            .setName("Add list")
            .setDesc("Creates a new markdown file in the Bible notes folder. This process can also be done manually")
            .addText(text => {
                text.inputEl.classList.add("step-new-list-input");
                text.setPlaceholder("New list name");
            })
            .addExtraButton(btn => btn
                .setIcon("plus")
                .setTooltip("Create list")
                .onClick(async () => {
                    if (!listFolderPath) { new Notice("Pick a Bible notes folder first."); return; }
                    const input = containerEl.querySelector(".step-new-list-input");
                    const name = input ? input.value.trim() : "";
                    if (!name || /[\\/:]/.test(name)) { new Notice("Enter a name without slashes."); return; }
                    const path = `${listFolderPath}/${name}.md`;
                    if (this.app.vault.getAbstractFileByPath(path)) {
                        new Notice(`A file "${name}.md" already exists there.`);
                        return;
                    }
                    await this.app.vault.create(path, "");
                    this.plugin.settings.typedColours[name] = listPalette[Object.keys(this.plugin.settings.typedColours).length % listPalette.length];
                    await this.plugin.saveSettings();
                    this.plugin.refreshNoteDots();
                    this.display();
                }));

        // FOLDERS SECTION: notes in these folders are scanned for references and
        // drawn with the folder's settings. The closest parent folder wins; the
        // Bible notes folder is never listed, because its notes are lists.
        containerEl.createEl("h3", { text: "Folders" });

        const configuredFolders = Object.keys(this.plugin.settings.folderSettings || {}).sort();
        if (!configuredFolders.length) {
            containerEl.createEl("p", {
                text: "No folders added yet.",
                cls: "setting-item-description",
            });
        }
        for (const folder of configuredFolders) {
            const fs = this.plugin.settings.folderSettings[folder];
            // The title line is the folder's name and its colour, then the gear
            // that holds its settings, then the bin. Nothing else shows until
            // the gear is clicked.
            const row = new Setting(containerEl)
                .setName(folder)
                .addColorPicker(color => color
                    .setValue(fs.colour || FALLBACK_BAR_COLOUR)
                    .onChange(async (value) => {
                        fs.colour = value;
                        await this.plugin.saveSettings();
                        this.plugin.refreshNoteDots();
                    }));
            const folderPanel = this.rowSettingsPanel(row);
            row.addExtraButton(btn => btn
                .setIcon("trash")
                .setTooltip("Remove folder from Bible reference scans")
                .onClick(async () => {
                    this.plugin.removeFolderSetting(folder);
                    await this.plugin.saveSettings();
                    this.plugin.refreshNoteDots();
                    this.display();
                }));
            row.settingEl.style.paddingLeft = "24px";
            row.settingEl.classList.add("step-folder-row");
            // The name truncates to stay on the title line, so keep the whole
            // path reachable on hover.
            try { row.nameEl.setAttribute("title", folder); } catch (e) { /* no nameEl */ }

            // The panel: one setting per line, in a column.
            new Setting(folderPanel)
                .setName("Reference position")
                .addDropdown(dd => {
                    for (const p of PLACEMENTS) dd.addOption(p, PLACEMENT_LABELS[p]);
                    dd.setValue(placementOf(fs.refPlacement, DEFAULT_REF_PLACEMENT));
                    dd.onChange(async (value) => {
                        fs.refPlacement = placementOf(value, DEFAULT_REF_PLACEMENT);
                        await this.plugin.saveSettings();
                        this.plugin.refreshNoteDots();
                        this.plugin.refreshNoteBars();
                    });
                });

            new Setting(folderPanel)
                .setName("Source Position")
                .addDropdown(dd => {
                    for (const p of PLACEMENTS) dd.addOption(p, PLACEMENT_LABELS[p]);
                    dd.setValue(placementOf(fs.srcPlacement, DEFAULT_SRC_PLACEMENT));
                    dd.onChange(async (value) => {
                        fs.srcPlacement = placementOf(value, DEFAULT_SRC_PLACEMENT);
                        await this.plugin.saveSettings();
                        this.plugin.refreshNoteDots();
                        this.plugin.refreshNoteBars();
                    });
                });

            new Setting(folderPanel)
                .setName("Open editor in")
                .addDropdown(dd => {
                    for (const m of OPEN_MODES) dd.addOption(m, OPEN_MODE_LABELS[m]);
                    dd.setValue(openModeOf(fs.openMode));
                    dd.onChange(async (value) => {
                        fs.openMode = openModeOf(value);
                        await this.plugin.saveSettings();
                    });
                });

            new Setting(folderPanel)
                .setName("Show passage text in editor")
                .addToggle(toggle => toggle
                    .setValue(fs.showPassage !== false)
                    .onChange(async (value) => {
                        fs.showPassage = value;
                        await this.plugin.saveSettings();
                        this.plugin.refreshNoteBars();
                    }));

            new Setting(folderPanel)
                .setName("Granular selection")
                .setDesc("When a note is made from a STEP text selection, record the words selected, not just the verses.")
                .addToggle(toggle => toggle
                    .setValue(fs.granularSelection !== false)
                    .onChange(async (value) => {
                        fs.granularSelection = value;
                        await this.plugin.saveSettings();
                    }));

            new Setting(folderPanel)
                .setName("Display scoped crosslinks")
                .setDesc("Show references in a note that the note's own passage already covers.")
                .addToggle(toggle => toggle
                    .setValue(fs.showScopedCrosslinks !== false)
                    .onChange(async (value) => {
                        fs.showScopedCrosslinks = value;
                        await this.plugin.saveSettings();
                        // The crosslink bars come from the page scan, so the
                        // passage is rebuilt rather than just the editors.
                        this.plugin.refreshNoteDots();
                    }));

            new Setting(folderPanel)
                .setName("Start cursor in editor from")
                .addDropdown(dd => {
                    for (const t of CARET_TARGETS) dd.addOption(t, CARET_LABELS[t]);
                    dd.setValue(caretTargetOf(fs.caretTarget));
                    dd.onChange(async (value) => {
                        fs.caretTarget = caretTargetOf(value);
                        await this.plugin.saveSettings();
                        this.plugin.refreshNoteBars();
                    });
                });

            new Setting(folderPanel)
                .setName("Template")
                .setDesc("{{date}} and {{time}} are filled in when the note is made.")
                .addText(text => {
                    text
                        .setPlaceholder("None")
                        .setValue(fs.template || "")
                        .onChange(async (value) => {
                            fs.template = value.trim();
                            await this.plugin.saveSettings();
                        });
                    text.inputEl.setAttribute("aria-label", "Template note");
                    new FileSuggest(this.app, text.inputEl, async (path) => {
                        fs.template = path;
                        await this.plugin.saveSettings();
                    });
                });
        }

        const addFolderRow = new Setting(containerEl)
            .setName("Add folder")
            .setDesc("Choose an existing folder.")
            .addText(text => {
                text.inputEl.classList.add("step-add-folder-input");
                text.setPlaceholder("Folder path");
                new FolderSuggest(this.app, text.inputEl, async (path) => {
                    const err = this.plugin.addFolderSetting(path);
                    if (err) { new Notice(err); return; }
                    await this.plugin.saveSettings();
                    this.plugin.refreshNoteDots();
                    this.display();
                });
            })
            .addExtraButton(btn => btn
                .setIcon("plus")
                .setTooltip("Add this folder")
                .onClick(async () => {
                    const input = this.containerEl.querySelector(".step-add-folder-input");
                    const path = input ? input.value.trim() : "";
                    const err = this.plugin.addFolderSetting(path);
                    if (err) { new Notice(err); return; }
                    await this.plugin.saveSettings();
                    this.plugin.refreshNoteDots();
                    this.display();
                }));
        addFolderRow.settingEl.style.paddingLeft = "24px";

        const globalList = this.plugin.settings.globalVersions || [];

        // 1. ENGLISH VERSIONS SECTION ================================================================
        containerEl.createEl("h3", { text: "English Versions" });

        const allEnglish = ["ESV", "NIV", "KJV"];
        let activeEnglish = globalList.filter(v => allEnglish.includes(v));
        const inactiveEnglish = allEnglish.filter(v => !activeEnglish.includes(v));

        const allOriginal = ["THOT", "SBLG", "LXX"];
        let activeOriginal = globalList.filter(v => allOriginal.includes(v));
        const inactiveOriginal = allOriginal.filter(v => !activeOriginal.includes(v));

        const originalNames = {
            "THOT": "Hebrew Old Testament (THOT)",
            "SBLG": "Greek New Testament (SBLG)",
            "LXX": "Septuagint (LXX)"
        };

        // Active English versions (reorderable)
        activeEnglish.forEach((version, index) => {
            new Setting(containerEl)
                .setName(version)
                .addToggle(toggle => {
                    toggle.setValue(true).onChange(async (value) => {
                        if (!value) {
                            activeEnglish = activeEnglish.filter(v => v !== version);
                            this.rebuildGlobalVersions(activeEnglish, activeOriginal);
                            await this.plugin.saveSettings();
                            await this.plugin.rewriteStepLinks();
                            this.display();
                        }
                    });
                })
                .addButton(btn => {
                    btn.setButtonText("↑")
                        .setDisabled(index === 0)
                        .onClick(async () => {
                            const temp = activeEnglish[index];
                            activeEnglish[index] = activeEnglish[index - 1];
                            activeEnglish[index - 1] = temp;

                            this.rebuildGlobalVersions(activeEnglish, activeOriginal);
                            await this.plugin.saveSettings();
                            await this.plugin.rewriteStepLinks();
                            this.display();
                        });
                })
                .addButton(btn => {
                    btn.setButtonText("↓")
                        .setDisabled(index === activeEnglish.length - 1)
                        .onClick(async () => {
                            const temp = activeEnglish[index];
                            activeEnglish[index] = activeEnglish[index + 1];
                            activeEnglish[index + 1] = temp;

                            this.rebuildGlobalVersions(activeEnglish, activeOriginal);
                            await this.plugin.saveSettings();
                            await this.plugin.rewriteStepLinks();
                            this.display();
                        });
                });
        });

        // Inactive English versions
        inactiveEnglish.forEach((version) => {
            new Setting(containerEl)
                .setName(version)
                .addToggle(toggle => {
                    toggle.setValue(false).onChange(async (value) => {
                        if (value) {
                            activeEnglish.push(version);
                            this.rebuildGlobalVersions(activeEnglish, activeOriginal);
                            if (!this.plugin.settings.localVersions.includes(version)) {
                                this.plugin.settings.localVersions.push(version);
                            }
                            await this.plugin.saveSettings();
                            await this.plugin.rewriteStepLinks();
                            this.display();
                        }
                    });
                });
        });

        // 2. ORIGINAL & ANCIENT LANGUAGES SECTION ====================================================
        containerEl.createEl("h3", { text: "Original & Ancient Languages" });

        // Active Original versions (reorderable)
        activeOriginal.forEach((version, index) => {
            new Setting(containerEl)
                .setName(originalNames[version] || version)
                .addToggle(toggle => {
                    toggle.setValue(true).onChange(async (value) => {
                        if (!value) {
                            activeOriginal = activeOriginal.filter(v => v !== version);
                            this.rebuildGlobalVersions(activeEnglish, activeOriginal);
                            await this.plugin.saveSettings();
                            await this.plugin.rewriteStepLinks();
                            this.display();
                        }
                    });
                })
                .addButton(btn => {
                    btn.setButtonText("↑")
                        .setDisabled(index === 0)
                        .onClick(async () => {
                            const temp = activeOriginal[index];
                            activeOriginal[index] = activeOriginal[index - 1];
                            activeOriginal[index - 1] = temp;

                            this.rebuildGlobalVersions(activeEnglish, activeOriginal);
                            await this.plugin.saveSettings();
                            await this.plugin.rewriteStepLinks();
                            this.display();
                        });
                })
                .addButton(btn => {
                    btn.setButtonText("↓")
                        .setDisabled(index === activeOriginal.length - 1)
                        .onClick(async () => {
                            const temp = activeOriginal[index];
                            activeOriginal[index] = activeOriginal[index + 1];
                            activeOriginal[index + 1] = temp;

                            this.rebuildGlobalVersions(activeEnglish, activeOriginal);
                            await this.plugin.saveSettings();
                            await this.plugin.rewriteStepLinks();
                            this.display();
                        });
                });
        });

        // Inactive Original versions
        inactiveOriginal.forEach((version) => {
            new Setting(containerEl)
                .setName(originalNames[version] || version)
                .addToggle(toggle => {
                    toggle.setValue(false).onChange(async (value) => {
                        if (value) {
                            activeOriginal.push(version);
                            this.rebuildGlobalVersions(activeEnglish, activeOriginal);
                            if (!this.plugin.settings.localVersions.includes(version)) {
                                this.plugin.settings.localVersions.push(version);
                            }
                            await this.plugin.saveSettings();
                            await this.plugin.rewriteStepLinks();
                            this.display();
                        }
                    });
                });
        });
    }
}
class StepBibleSearchModal extends Modal {
    // mode: "open" searches for a reference and opens it in STEP.
    //       "add"  files a note for a reference.
    constructor(app, plugin, prefill = "", mode = "open", refs = null, hl = null) {
        super(app);
        this.plugin = plugin;
        this.prefill = prefill;
        this.mode = mode === "add" ? "add" : "open";
        // Canonical references carried over from the STEP page's chip.
        this.refs = Array.isArray(refs) ? refs.slice() : null;
        // The words a selection in the STEP page covered (see the chip):
        // [{version, canon, words: [[from,to]], count}] — kept until the note
        // is written, which turns them into the #h fragment, if the list or
        // folder being filed into has "Granular selection" on.
        this.hl = Array.isArray(hl) && hl.length ? hl : null;
        this._dest = null;
        this._destSearch = null;
        this._isSubmitting = false;
        this._changesCommitted = false;

        // Draft state (only applied when Enter is pressed)
        this._draftLocalVersions = [...(this.plugin.settings.localVersions || [])];

        // Track last synced vault states (default to current if not set)
        if (!this.plugin.settings.lastSyncedVersions) {
            this.plugin.settings.lastSyncedVersions = [...(this.plugin.settings.localVersions || [])];
        }
    }

    hasAnyDraftChanges() {
        const local = this._draftLocalVersions;
        const currentLocal = this.plugin.settings.localVersions || [];
        return local.length !== currentLocal.length || local.some((v, i) => v !== currentLocal[i]);
    }

    // Switch tab, keeping whatever is in the reference box: what was typed to
    // search for is the same reference a note would be for.
    setMode(mode) {
        const next = mode === "add" ? "add" : "open";
        if (next === this.mode) return;
        const input = this.contentEl ? this.contentEl.querySelector("input") : null;
        if (input) this.prefill = input.value || "";
        this.mode = next;
        this.onOpen();
    }

    // MODAL HOTKEYS ============================================================================
    // Obsidian's keymap reads keys for the open modal from the modal's own
    // scope, so a command's global hotkey never sees them. A document
    // keydown listener does not help either: Obsidian's keymap listens on
    // window first and consumes the key there. So the hotkeys are registered
    // on this modal's scope, taken from the commands' own hotkeys (the
    // user's assignments, else their defaults) — the commands stay the ones
    // already in place, and running one executes it by id. Only the two
    // commands that open this modal are registered: Open STEP Reference and
    // Add STEP Note. With the modal up, the first switches to the search
    // tab, the second to the add-note tab (see the commands themselves);
    // already on that tab does nothing. No other hotkey is touched.
    _registerHotkeys() {
        this._unregisterHotkeys();
        const scope = this.scope;
        const commands = this.app.commands && this.app.commands.commands;
        if (!scope || typeof scope.register !== "function" || !commands) return;
        const hm = this.app.hotkeyManager;
        for (const suffix of ["step-bible-search", "step-add-note"]) {
            // Obsidian stores a plugin's commands under "<plugin id>:<id>".
            const id = this.plugin._commandId(suffix);
            if (!id || !commands[id]) continue;
            let hotkeys = null;
            try {
                if (hm && typeof hm.getHotkeys === "function") hotkeys = hm.getHotkeys(id);
                if ((!hotkeys || !hotkeys.length) && hm && typeof hm.getDefaultHotkeys === "function") {
                    hotkeys = hm.getDefaultHotkeys(id);
                }
            } catch (e) { hotkeys = null; }
            if (!hotkeys || !hotkeys.length) hotkeys = commands[id].hotkeys;
            if (!hotkeys || !hotkeys.length) continue;
            for (const hk of hotkeys) {
                if (!hk || typeof hk.key !== "string") continue;
                // Scope.register takes the key as typed: lowercase for letters.
                const key = hk.key.length === 1 ? hk.key.toLowerCase() : hk.key;
                let reg = null;
                try {
                    reg = scope.register(Array.isArray(hk.modifiers) ? hk.modifiers : [], key, () => {
                        try { this.app.commands.executeCommandById(id); } catch (e) { /* nothing to run */ }
                        return false;
                    });
                } catch (e) { reg = null; }
                if (reg) this._hotkeyRegs.push(reg);
            }
        }
    }

    _unregisterHotkeys() {
        const regs = this._hotkeyRegs || [];
        const scope = this.scope;
        for (const r of regs) {
            try { if (scope && typeof scope.unregister === "function") scope.unregister(r); } catch (e) { /* gone */ }
        }
        this._hotkeyRegs = [];
    }

    // The place picked last is where the next note goes by default. A folder
    // is remembered by its path, a list by its file; the "new note" row has
    // neither, so it is remembered by kind alone. Nothing is written unless it
    // actually changed.
    rememberAddDest(dest) {
        if (!dest) return;
        const last = { kind: dest.kind, path: dest.file || dest.path || "" };
        const before = JSON.stringify(this.plugin.settings.lastAddDest || null);
        if (JSON.stringify(last) === before) return;
        this.plugin.settings.lastAddDest = last;
        this.plugin.saveSettings();
    }

    // File a note for whatever reference is in the box, then hand the note
    // itself to a popout window so the text is written in Obsidian's own
    // editor: links, embeds and hover all behave normally there. The note is
    // created first (empty), so Cancel has something concrete to remove.
    async _submitAdd(input) {
        if (this._isSubmitting) return;
        const raw = (input.value || "").trim();
        if (!this._dest) { new Notice("Choose where the note should go."); return; }

        // An empty box makes an unanchored note — one with no reference of
        // its own, which can still carry crosslinks. A list note cannot be
        // unanchored, since a section is found by its reference or its title
        // and this tab offers no title: addNote refuses it and says so.
        // Several references may be typed — "gen 1.3 rev 4.8" — and all of
        // them become the note's own passage, one after another.
        let canons = [];
        if (raw) {
            const parsed = this.plugin.parseInputRefs(raw);
            if (parsed.unreadable || !parsed.refs.length) {
                new Notice("Not a valid Bible reference:" + " " + (parsed.unreadable || raw));
                return;
            }
            canons = parsed.refs;
        }

        this._isSubmitting = true;
        const dest = this._dest;
        const track = {};
        // Granular selection: the words picked out in STEP are written onto
        // the reference link, unless the list or folder this note is filed
        // into has it turned off. It is the chip's selection only — the note
        // editor's own Highlight button is unaffected.
        const hlOpts = {};
        if (this.hl && this.hl.length && this.plugin.granularSelectionForDest(dest)) {
            const byRef = this.plugin.highlightByRefForSelection(canons, this.hl);
            if (byRef) hlOpts.highlightByRef = byRef;
        }
        try {
            const path = await this.plugin.addNote(canons, dest, "", { track, ensureLink: true, allowUnanchored: true, ...hlOpts });
            if (!path) return;
            this.rememberAddDest(dest);
            this._changesCommitted = true;
            this.close();
            await this.plugin.openNoteEditorPopout({
                path, undo: track.undo, canons, sectionIndex: track.sectionIndex
            });
        } catch (e) {
            new Notice("Could not save the note: " + (e && e.message ? e.message : e));
        } finally {
            this._isSubmitting = false;
        }
    }

    async openStepUrl(url) {
        // No online fallback any more: without the local server there is no
        // Bible text to show, so say so instead of opening a broken page.
        if (!(await this.plugin.isLocalStepRunning())) {
            new Notice("STEP Bible isn't running. Start it and try again (http://localhost:8989).");
            if (this._refreshServerStatus) this._refreshServerStatus();
            return;
        }

        // A fresh tab when asked for one, or when no STEP pane is open at
        // all. Otherwise the open pane is navigated to the reference.
        const alwaysNew = this.plugin.settings.alwaysOpenNewStepTab === true;
        const reuse = alwaysNew ? null : this.plugin.findStepLeaf();
        let targetLeaf = reuse || this.app.workspace.getLeaf("tab");
        if (targetLeaf && typeof targetLeaf.setViewState === "function") {
            await targetLeaf.setViewState({
                type: "webviewer",
                active: true,
                state: { url }
            });
            this.app.workspace.revealLeaf(targetLeaf);
        }

        if (!targetLeaf) {
            window.open(url, "_blank");
            return null;
        }

        const waitForWebview = () => {
            let attempts = 0;
            const interval = setInterval(async () => {
                attempts++;
                const webviewEl = targetLeaf.view?.webview;
                if (webviewEl) {
                    clearInterval(interval);

                    // Attach centralized listeners via plugin helper
                    if (typeof this.plugin.attachWebviewListeners === "function") {
                        this.plugin.attachWebviewListeners(webviewEl);
                    }

                    await this.plugin.autoCollapseStepToolbar(webviewEl);
                }

                if (attempts > 50) {
                    clearInterval(interval);
                }
            }, 100);
        };

        waitForWebview();
        // The leaf navigated (or created), so the caller can leave it out of
        // anything it does to the other STEP panes.
        return targetLeaf;
    }

    onOpen() {
        const { contentEl } = this;
        if (this._stopAddFocus) this._stopAddFocus();
        // The plugin keeps the open modal so a command can drive it (switch tab).
        this.plugin._stepModal = this;
        contentEl.empty();

        contentEl.style.display = "flex";
        contentEl.style.flexDirection = "column";
        contentEl.style.gap = "10px";
        contentEl.style.padding = "16px";

        const isAdd = this.mode === "add";

        // TAB STRIP ================================================================================
        // The two things the modal does. Switching re-renders in place; nothing
        // is remembered between opens, so the command you used decides the tab.
        // A tab strip, not two buttons: each tab is short, icon-only, and
        // sits on the line under it. The active tab is drawn in the modal's
        // own background and overlaps the line, so it reads as joined to the
        // pane below.
        const tabStrip = contentEl.createEl("div");
        tabStrip.style.display = "flex";
        tabStrip.style.alignItems = "flex-end";
        tabStrip.style.gap = "3px";
        tabStrip.style.borderBottom = "1px solid var(--background-modifier-border)";
        tabStrip.style.paddingBottom = "0";

        const makeTab = (label, mode, icon, fallback) => {
            const b = tabStrip.createEl("button");
            b.tabIndex = -1;
            b.setAttribute("aria-label", label);
            b.setAttribute("title", label);
            b.style.flex = "0 0 auto";
            b.style.display = "flex";
            b.style.alignItems = "center";
            b.style.justifyContent = "center";
            b.style.height = "28px";
            b.style.padding = "0 14px";
            b.style.borderRadius = "6px 6px 0 0";
            b.style.cursor = "pointer";
            b.style.userSelect = "none";
            b.style.boxShadow = "none";
            b.style.transition = "background-color 0.15s ease, color 0.15s ease";
            const active = this.mode === mode;
            // A tab that is part of the pane: same background as the modal,
            // full-width border on the other three sides, none below.
            b.style.border = "1px solid var(--background-modifier-border)";
            b.style.borderBottom = "none";
            b.style.marginBottom = active ? "-1px" : "0";
            b.style.backgroundColor = active ? "var(--background-primary)" : "transparent";
            b.style.color = active ? "var(--text-normal)" : "var(--text-muted)";
            if (active) {
                // Hidden line under the tab: the tab's own bottom edge is
                // painted in the modal background over the strip's border.
                b.style.borderBottom = "1px solid var(--background-primary)";
            }
            let drew = false;
            try {
                setIcon(b, icon);
                drew = !!b.querySelector("svg");
            } catch (e) { drew = false; }
            if (!drew) b.createEl("span", { text: fallback });
            const svg = b.querySelector("svg");
            if (svg) {
                svg.style.width = "15px";
                svg.style.height = "15px";
                svg.style.display = "block";
            }
            b.onmousedown = (e) => e.preventDefault();
            b.onmouseenter = () => {
                if (this.mode === mode) return;
                b.style.backgroundColor = "var(--background-modifier-hover)";
                b.style.color = "var(--text-normal)";
            };
            b.onmouseleave = () => {
                if (this.mode === mode) return;
                b.style.backgroundColor = "transparent";
                b.style.color = "var(--text-muted)";
            };
            b.onclick = (e) => {
                e.preventDefault();
                this.setMode(mode);
            };
            return b;
        };
        makeTab("Open reference", "open", "search", "\u2315");
        makeTab("Add note", "add", "sticky-note", "\u270e");
        const inputRow = contentEl.createEl("div");
        inputRow.style.display = "flex";
        inputRow.style.alignItems = "center";
        inputRow.style.gap = "8px";

        const input = inputRow.createEl("input", {
            type: "text",
            placeholder: isAdd
                ? "Reference to file \u2014 one or more (e.g. Gen 1.3 Rev 4.8), or leave empty"
                : "Enter Reference (e.g. John 3.16)"
        });

        input.style.flex = "1";
        input.style.margin = "0";
        input.style.padding = "10px 10px";
        input.style.fontSize = "14px";
        input.style.fontWeight = "bold";
        input.style.borderRadius = "4px";
        input.style.border = "1px solid var(--interactive-accent)";

        if (this.prefill && this.prefill.trim()) {
            input.value = this.prefill.trim();
            input.select();
        }

        // Offline banner: visible without opening the settings drawer, because
        // nothing the modal does works without the local server.
        const offlineBanner = contentEl.createEl("div");
        offlineBanner.style.display = "none";
        offlineBanner.style.alignItems = "center";
        offlineBanner.style.gap = "8px";
        offlineBanner.style.padding = "8px 10px";
        offlineBanner.style.fontSize = "12px";
        offlineBanner.style.borderRadius = "4px";
        offlineBanner.style.border = "1px solid var(--text-error)";
        offlineBanner.style.color = "var(--text-error)";
        offlineBanner.style.backgroundColor = "var(--background-secondary)";
        offlineBanner.setText("STEP Bible isn't running. Start it, then reopen this window. It should be listening on http://localhost:8989.");

        this._refreshServerStatus = async () => {
            const up = await this.plugin.isLocalStepRunning();
            this._serverUp = up;
            offlineBanner.style.display = up ? "none" : "flex";
            if (this._paintStatus) this._paintStatus(up);
        };
        this._refreshServerStatus();

        const isCurrentlyOpen = this.plugin.settings.searchModalSettingsOpen;

        // Settings Toggle Button (Gear Icon)
        const toggleBtn = inputRow.createEl("button");
        toggleBtn.tabIndex = -1;
        toggleBtn.style.height = "38px";
        toggleBtn.style.width = "38px";
        toggleBtn.style.display = "flex";
        toggleBtn.style.alignItems = "center";
        toggleBtn.style.justifyContent = "center";
        toggleBtn.style.fontSize = "16px";
        toggleBtn.style.cursor = "pointer";
        toggleBtn.style.borderRadius = "4px";
        toggleBtn.style.border = "1px solid var(--background-modifier-border)";
        toggleBtn.style.backgroundColor = isCurrentlyOpen
            ? "var(--interactive-accent)"
            : "var(--background-secondary)";
        toggleBtn.style.color = isCurrentlyOpen
            ? "var(--text-on-accent)"
            : "var(--text-muted)";
        toggleBtn.style.userSelect = "none";
        toggleBtn.style.outline = "none";
        toggleBtn.style.transition = "all 0.25s cubic-bezier(0.4, 0, 0.2, 1)";

        const gearIcon = toggleBtn.createEl("span", { text: "⚙" });
        gearIcon.style.display = "inline-block";
        gearIcon.style.transition = "transform 0.25s cubic-bezier(0.4, 0, 0.2, 1)";
        gearIcon.style.transform = isCurrentlyOpen ? "rotate(90deg)" : "rotate(0deg)";

        // 2. ANIMATED COLLAPSIBLE WRAPPER ==========================================================
        const animWrapper = contentEl.createEl("div");
        animWrapper.style.display = "grid";
        animWrapper.style.gridTemplateRows = isCurrentlyOpen ? "1fr" : "0fr";
        animWrapper.style.transition = "grid-template-rows 0.25s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.25s ease";
        animWrapper.style.opacity = isCurrentlyOpen ? "1" : "0";

        const settingsDrawer = animWrapper.createEl("div");
        settingsDrawer.style.overflow = "hidden";
        settingsDrawer.style.display = "flex";
        settingsDrawer.style.flexDirection = "column";
        settingsDrawer.style.gap = "12px";
        settingsDrawer.style.padding = isCurrentlyOpen ? "12px" : "0px 12px";
        settingsDrawer.style.borderRadius = "6px";
        settingsDrawer.style.border = "1.5px solid var(--background-modifier-border)";
        settingsDrawer.style.backgroundColor = "transparent";
        settingsDrawer.style.transition = "border-color 0.2s ease, padding 0.25s ease";

        // Animated Container for bottom helper text
        const helperWrapper = settingsDrawer.createEl("div");
        helperWrapper.style.display = "grid";
        helperWrapper.style.gridTemplateRows = "0fr";
        helperWrapper.style.opacity = "0";
        helperWrapper.style.transition = "grid-template-rows 0.25s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.25s ease";

        const helperInner = helperWrapper.createEl("div");
        helperInner.style.overflow = "hidden";

        const helperText = helperInner.createEl("div", { text: "" });
        helperText.style.textAlign = "center";
        helperText.style.fontSize = "11px";
        helperText.style.color = "var(--text-muted)";
        helperText.style.paddingTop = "6px";
        helperText.style.userSelect = "none";

        const updateDrawerBorder = () => {
            if (this.hasAnyDraftChanges()) {
                settingsDrawer.style.borderColor = "var(--interactive-accent)";
                helperWrapper.style.gridTemplateRows = "1fr";
                helperWrapper.style.opacity = "1";

                const hasText = (input.value || "").trim().length > 0;
                helperText.setText(
                    hasText
                        ? "Press enter to confirm changes and open reference"
                        : "Press enter to confirm changes"
                );
            } else {
                settingsDrawer.style.borderColor = "var(--background-modifier-border)";
                helperWrapper.style.gridTemplateRows = "0fr";
                helperWrapper.style.opacity = "0";
                helperText.setText("");
            }
        };

        input.addEventListener("input", () => {
            updateDrawerBorder();
        });

        toggleBtn.onmousedown = (e) => e.preventDefault();

        toggleBtn.onclick = async (e) => {
            e.preventDefault();
            const isOpen = !this.plugin.settings.searchModalSettingsOpen;
            this.plugin.settings.searchModalSettingsOpen = isOpen;

            animWrapper.style.gridTemplateRows = isOpen ? "1fr" : "0fr";
            animWrapper.style.opacity = isOpen ? "1" : "0";
            settingsDrawer.style.padding = isOpen ? "12px" : "0px 12px";

            toggleBtn.style.backgroundColor = isOpen
                ? "var(--interactive-accent)"
                : "var(--background-secondary)";
            toggleBtn.style.color = isOpen
                ? "var(--text-on-accent)"
                : "var(--text-muted)";
            gearIcon.style.transform = isOpen ? "rotate(90deg)" : "rotate(0deg)";

            await this.plugin.saveSettings();
            input.focus();
        };

        const isVersionsOutOfSync = () => {
            const local = this._draftLocalVersions;
            const synced = this.plugin.settings.lastSyncedVersions || [];
            if (local.length !== synced.length) return true;
            return local.some((v, i) => v !== synced[i]);
        };


        // =========================================================================
        // SECTION 1: VERSIONS
        // =========================================================================
        const versionsSection = settingsDrawer.createEl("div");
        versionsSection.style.display = "flex";
        versionsSection.style.flexDirection = "column";
        versionsSection.style.gap = "6px";

        const versionsTitle = versionsSection.createEl("span", { text: "Versions" });
        versionsTitle.style.fontSize = "12px";
        versionsTitle.style.fontWeight = "bold";
        versionsTitle.style.color = "var(--text-muted)";

        const versionsRow = versionsSection.createEl("div");
        versionsRow.style.display = "flex";
        versionsRow.style.justifyContent = "space-between";
        versionsRow.style.alignItems = "center";
        versionsRow.style.gap = "8px";

        const versionPillsContainer = versionsRow.createEl("div");
        versionPillsContainer.style.display = "flex";
        versionPillsContainer.style.flexWrap = "wrap";
        versionPillsContainer.style.gap = "6px";

        const changedIndicator = versionsRow.createEl("span", { text: "" });
        changedIndicator.style.flexShrink = "0";
        changedIndicator.style.fontSize = "11px";
        changedIndicator.style.fontWeight = "bold";
        changedIndicator.style.color = "var(--text-accent)";
        changedIndicator.style.userSelect = "none";

        const renderVersionPills = () => {
            versionPillsContainer.empty();

            const globalList = this.plugin.settings.globalVersions || [];
            const localList = this._draftLocalVersions;

            if (isVersionsOutOfSync()) {
                changedIndicator.setText("● Changed");
            } else {
                changedIndicator.setText("");
            }

            globalList.forEach(version => {
                const isActive = localList.includes(version);
                const btn = versionPillsContainer.createEl("button", { text: version });

                btn.tabIndex = -1;
                btn.style.padding = "4px 10px";
                btn.style.fontSize = "12px";
                btn.style.fontWeight = "bold";
                btn.style.borderRadius = "12px";
                btn.style.cursor = "pointer";
                btn.style.border = "none";
                btn.style.userSelect = "none";
                btn.style.outline = "none";
                btn.style.transition = "all 0.15s ease-in-out";

                if (isActive) {
                    btn.style.backgroundColor = "var(--interactive-accent)";
                    btn.style.color = "var(--text-on-accent)";
                } else {
                    btn.style.backgroundColor = "var(--background-modifier-border)";
                    btn.style.color = "var(--text-muted)";
                    btn.style.opacity = "0.7";
                }

                btn.onmousedown = (e) => e.preventDefault();

                btn.onclick = (e) => {
                    e.preventDefault();

                    if (isActive) {
                        this._draftLocalVersions = this._draftLocalVersions.filter(v => v !== version);
                    } else {
                        const updated = [...this._draftLocalVersions, version];
                        this._draftLocalVersions = globalList.filter(v => updated.includes(v));
                    }

                    renderVersionPills();
                    updateDrawerBorder();
                    input.focus();
                };
            });
        };

        renderVersionPills();

        // =========================================================================
        // SECTION 2: WHERE THE REFERENCE OPENS
        // A preference about how you read, not a draft to confirm: it saves on
        // the spot and stays put between opens, like the versions gear.
        // =========================================================================
        const openSection = settingsDrawer.createEl("div");
        openSection.style.display = "flex";
        openSection.style.flexDirection = "column";
        openSection.style.gap = "6px";

        const openRow = openSection.createEl("label");
        openRow.style.cssText =
            "display:flex;align-items:center;gap:8px;cursor:pointer;" +
            "font-size:12px;user-select:none;";

        const openToggle = openRow.createEl("input", { type: "checkbox" });
        openToggle.type = "checkbox";
        openToggle.style.cssText = "margin:0;cursor:pointer;";
        // One fixed label, so the checkbox reads the same whatever its state.
        // Ticked means the open STEP pane is reused, which is the inverse of
        // the alwaysOpenNewStepTab setting.
        openToggle.checked = this.plugin.settings.alwaysOpenNewStepTab !== true;

        const openLabel = openRow.createEl("span", {
            text: "Reuse STEP tab"
        });
        openLabel.style.color = "var(--text-normal)";

        openToggle.addEventListener("change", async () => {
            // Never part of the draft: this one is committed immediately and
            // does not light up the "uncommitted changes" border.
            this.plugin.settings.alwaysOpenNewStepTab = !openToggle.checked;
            await this.plugin.saveSettings();
            input.focus();
        });
        // Clicking the word toggles too, but must not close the drawer.
        openRow.addEventListener("click", (ev) => {
            if (ev.target !== openToggle) {
                ev.preventDefault();
                openToggle.checked = !openToggle.checked;
                openToggle.dispatchEvent(new Event("change"));
            }
            ev.stopPropagation();
        });

        // =========================================================================
        // SECTION 3: SERVER STATUS (read-only; there is nothing to choose)
        // =========================================================================
        const serverSection = settingsDrawer.createEl("div");
        serverSection.style.display = "flex";
        serverSection.style.flexDirection = "column";
        serverSection.style.gap = "6px";

        const serverTitle = serverSection.createEl("span", { text: "Server" });
        serverTitle.style.fontSize = "12px";
        serverTitle.style.fontWeight = "bold";
        serverTitle.style.color = "var(--text-muted)";

        const localStatusIndicator = serverSection.createEl("span", { text: "Checking…" });
        localStatusIndicator.style.fontSize = "11px";
        localStatusIndicator.style.fontWeight = "bold";
        localStatusIndicator.style.userSelect = "none";

        this._paintStatus = (up) => {
            localStatusIndicator.setText(up ? "● Localhost Running" : "● Localhost Offline");
            localStatusIndicator.style.color = up ? "#4caf50" : "var(--text-error)";
        };
        if (this._serverUp === undefined) {
            this.plugin.isLocalStepRunning().then(up => { this._serverUp = up; this._paintStatus(up); });
        } else {
            this._paintStatus(this._serverUp);
        }

        settingsDrawer.appendChild(helperWrapper);
        updateDrawerBorder();

        // =========================================================================
        // ADD NOTE: where the note goes. Only the versions/opening drawer belongs
        // to searching, so in this tab it is hidden and replaced by this list.
        // =========================================================================
        if (isAdd) {
            toggleBtn.style.display = "none";
            animWrapper.style.display = "none";

            const destSection = contentEl.createEl("div");
            destSection.style.display = "flex";
            destSection.style.flexDirection = "column";
            destSection.style.gap = "6px";

            const destTitle = destSection.createEl("span", { text: "Save to" });
            destTitle.style.fontSize = "12px";
            destTitle.style.fontWeight = "bold";
            destTitle.style.color = "var(--text-muted)";

            const opts = [];
            Object.keys(this.plugin.settings.folderSettings || {}).sort()
                .forEach(p => opts.push({ kind: "folder", path: p, key: "folder:" + p, label: p }));
            const listFolder = this.plugin.normaliseFolderPath(this.plugin.settings.noteTypesFolder);
            if (listFolder) {
                this.app.vault.getMarkdownFiles()
                    .filter(f => isListNotePath(f.path, listFolder) && !isDraftFilePath(f.path))
                    .sort((a, b) => a.path.localeCompare(b.path))
                    .forEach(f => opts.push({ kind: "list", file: f.path, key: "list:" + f.path, label: f.basename }));
                opts.push({ kind: "list", file: null, key: "listNew", label: "New note" });
            }
            // A plain <select> cannot show a colour swatch and clips long
            // names, so the destinations are drawn as a scrollable list: one
            // row per place, its bar colour as a dot on the left.
            if (!opts.length) {
                const none = destSection.createEl("div", {
                    text: "No folders are set up yet. Add one in settings first."
                });
                none.style.fontSize = "12px";
                none.style.color = "var(--text-error)";
                this._dest = null;
            } else {
                // The search box narrows the list, so it sits above it: the
                // control that changes what you see comes before what you see.
                // Rows show the name alone — no "List: " in front of a list,
                // which would push every list name out of line with the folders
                // and have to be read past on every one of them.
                const search = destSection.createEl("input", { type: "text" });
                search.className = "step-dest-search";
                search.placeholder = "Search lists and folders";
                search.style.cssText =
                    "width:100%;box-sizing:border-box;padding:6px 8px;font-size:13px;" +
                    "border:1px solid var(--background-modifier-border);border-radius:4px;" +
                    "color:var(--text-normal);";
                search.setAttribute("aria-label", "Search lists and folders");

                const destList = destSection.createEl("div");
                destList.className = "step-dest-list";
                destList.style.cssText =
                    "display:flex;flex-direction:column;gap:2px;max-height:168px;overflow-y:auto;" +
                    "border:1px solid var(--background-modifier-border);border-radius:4px;" +
                    "background:var(--background-secondary);padding:4px;";

                const rows = [];
                // Each row's swatch colour, kept beside the row so the list can
                // be re-asserted without having to resolve a colour again.
                const rowColours = [];
                let visible = opts.slice();
                // The last place the user actually had chosen. A query that
                // matches nothing clears the choice; keeping this lets the
                // choice come back when the query is cleared, instead of the
                // first row quietly taking its place.
                let lastChosen = -1;

                // The box opens holding the current choice's name, so the tab
                // reads "filing into Sermons" rather than opening blank. It
                // keeps following the choice until the user types; from the
                // first keystroke it is a query instead, and the choice no
                // longer rewrites it.
                let prefilled = true;
                // What a row is called without its kind in front of it. The
                // prefix is no longer drawn, but stripping it costs nothing and
                // keeps a stored label of the old shape reading correctly.
                const nameOf = (o) => String((o && o.label) || "").replace(/^\s*List:\s*/i, "");
                const showChoice = () => {
                    if (!prefilled) return;
                    search.value = nameOf(this._dest);
                    search.style.color = "var(--text-muted)";
                };
                // Cleared on the first thing the user does to the field, so the
                // first character of a query is never appended to the name.
                const clearPrefill = () => {
                    if (!prefilled) return;
                    prefilled = false;
                    search.value = "";
                    search.style.color = "var(--text-normal)";
                };

                // `remember` is false when the choice was made for the user (a
                // filter falling back to the first match, restoring last time's
                // place): only a place the user actually picked, or actually
                // filed a note into, is remembered.
                const selectRow = (i, remember = true) => {
                    this._dest = opts[i] || null;
                    if (i >= 0) lastChosen = i;
                    rows.forEach((r, j) => {
                        const on = j === i;
                        r.style.background = on ? "var(--background-modifier-hover)" : "transparent";
                        r.style.fontWeight = on ? "600" : "400";
                    });
                    if (remember) this.rememberAddDest(this._dest);
                    showChoice();
                };
                opts.forEach((o, i) => {
                    const row = destList.createEl("div");
                    row.className = "step-dest-row";
                    // `display` is set important, not just inline: if a theme
                    // forces the row back to a block, its children fall back
                    // to inline and a bare span swatch collapses to nothing.
                    row.style.cssText =
                        "align-items:center;padding:5px 7px;" +
                        "border-radius:4px;cursor:pointer;min-width:0;";
                    row.style.setProperty("display", "flex", "important");
                    // Wraps rather than truncates: the whole name stays legible
                    // however long the folder or list is.
                    const dot = row.createEl("span");
                    dot.className = "step-dest-dot";
                    const colour = this.plugin.destColour(o);
                    rowColours.push(colour);
                    // The swatch carries its own size and spacing rather than
                    // hoping the row is laid out as a flex box: as an inline
                    // block it paints wherever it lands. The hairline keeps a
                    // very dark colour visible against the dark list.
                    dot.style.cssText =
                        "display:inline-block;flex:0 0 auto;width:10px;height:10px;" +
                        "border-radius:50%;margin-right:8px;vertical-align:middle;" +
                        "box-shadow:0 0 0 1px rgba(127,127,127,0.45);" +
                        "background-color:" + colour + ";";
                    const label = row.createEl("span");
                    label.className = "step-dest-label";
                    label.setText(o.label);
                    label.style.cssText =
                        "flex:1 1 auto;min-width:0;font-size:13px;line-height:1.35;" +
                        "white-space:normal;overflow-wrap:anywhere;";
                    // What the row is — a folder or a list — sits at the far
                    // right, so the name is still read first and the kind is
                    // there when it's wanted.
                    const kindTag = row.createEl("span");
                    kindTag.className = "step-dest-kind";
                    kindTag.setText(o.kind === "folder" ? "Folder" : "List");
                    kindTag.style.cssText =
                        "flex:0 0 auto;margin-left:8px;font-size:11px;line-height:1.35;" +
                        "color:var(--text-muted);white-space:nowrap;";
                    row.addEventListener("mousedown", (ev) => ev.preventDefault()); // keep the input's focus
                    row.addEventListener("click", () => { selectRow(i); input.focus(); });
                    rows.push(row);
                });

                const applyFilter = () => {
                    // Every swatch is re-asserted from the colour it was built
                    // with, so narrowing the list never leaves a row without
                    // its own colour.
                    rows.forEach((r, i) => {
                        const dot = r.querySelector(".step-dest-dot");
                        if (dot) dot.style.backgroundColor = rowColours[i];
                    });
                    // While the box still holds the choice's name it is a
                    // label, not a query, so the list stays whole.
                    const q = prefilled ? "" : (search.value || "").trim().toLowerCase();
                    visible = [];
                    opts.forEach((o, i) => {
                        const hit = !q || nameOf(o).toLowerCase().includes(q);
                        rows[i].style.setProperty("display", hit ? "flex" : "none", "important");
                        if (hit) visible.push(i);
                    });
                    // The chosen row may have just been filtered out. Keep the
                    // choice only while it is still on screen; otherwise fall to
                    // the first match, so a note is never filed somewhere the
                    // user can no longer see.
                    const chosen = this._dest ? opts.indexOf(this._dest) : lastChosen;
                    if (!visible.length) {
                        this._dest = null;
                        rows.forEach(r => { r.style.background = "transparent"; r.style.fontWeight = "400"; });
                        return;
                    }
                    selectRow(visible.includes(chosen) ? chosen : visible[0], false);
                };
                search.addEventListener("input", applyFilter);
                // The name in the box is not a query: the first keystroke (or
                // paste, or delete) clears it before the character lands.
                search.addEventListener("keydown", (ev) => {
                    if (!prefilled) return;
                    const printable = ev.key && ev.key.length === 1
                        && !ev.ctrlKey && !ev.metaKey && !ev.altKey;
                    if (printable || ev.key === "Backspace" || ev.key === "Delete") clearPrefill();
                });
                search.addEventListener("paste", clearPrefill);
                // Enter in the box files the note, as Enter anywhere else does.
                search.addEventListener("keydown", (ev) => {
                    if (ev.key !== "Enter") return;
                    ev.preventDefault();
                    ev.stopPropagation();
                    this._submitAdd(input);
                });
                this._destSearch = search;

                // Where the tab key lands after the reference, rather than in
                // whichever control the layout happens to put next.
                input.addEventListener("keydown", (ev) => {
                    if (ev.key !== "Tab" || ev.shiftKey || ev.altKey || ev.ctrlKey || ev.metaKey) return;
                    ev.preventDefault();
                    search.focus();
                    search.select();
                });

                // Start on the place chosen last time, if it still exists.
                const last = this.plugin.settings.lastAddDest;
                let startAt = 0;
                if (last && typeof last === "object") {
                    const wantKey = last.kind === "folder"
                        ? "folder:" + last.path
                        // A list with no file is the "new note" row.
                        : (last.kind === "listNew" || !last.path) ? "listNew" : "list:" + last.path;
                    const at = opts.findIndex(o => o.key === wantKey);
                    if (at >= 0) startAt = at;
                }
                selectRow(startAt, false);
            }
        }

        const buildUrlWithDraftVersions = (urlRef) => {
            const versionPart = this._draftLocalVersions
                .map(v => `version=${v}`)
                .join("@");
            return `${LOCAL_STEP_BASE}?q=${versionPart}@reference=${urlRef}&options=GNVUH&display=COLUMN&skipwelcome`;
        };

        const resetInputState = () => {
            this._isSubmitting = false;
            contentEl.style.opacity = "1";
            contentEl.style.pointerEvents = "auto";
            input.disabled = false;
            input.style.opacity = "1";
            input.style.cursor = "text";
            input.focus();
        };

        this._keydownHandler = async (evt) => {
            if (evt.key === "Enter") {
                evt.preventDefault();
                evt.stopPropagation();

                if (this._isSubmitting) return;

                // Filing a note is a different job from searching: the input
                // holds a reference, the select holds the destination.
                if (this.mode === "add") { await this._submitAdd(input); return; }

                const inputRef = (input.value || "").trim();

                // 1. If NO reference and NO changes: Simply close modal cleanly
                if (!inputRef && !this.hasAnyDraftChanges()) {
                    this._changesCommitted = true;
                    this.close();
                    return;
                }

                this._isSubmitting = true;

                // 2. If NO reference but THERE ARE changes: commit the versions
                // and close at once, then the open STEP panes take the new
                // versions (same passage), and the vault's links are rewritten
                // last.
                if (!inputRef) {
                    const versionsChanged = isVersionsOutOfSync();
                    // Commit synchronously so the reload below is built from them.
                    this.plugin.settings.localVersions = [...this._draftLocalVersions];
                    this._changesCommitted = true;
                    this.close();

                    try {
                        if (versionsChanged) {
                            await this.plugin.reloadStepTabsForVersions(this.plugin.settings.localVersions);
                        }
                        await this.plugin.saveSettings();
                        if (versionsChanged) {
                            await this.plugin.rewriteStepLinks();
                            this.plugin.settings.lastSyncedVersions = [...this.plugin.settings.localVersions];
                            await this.plugin.saveSettings();
                        }
                        new Notice("Settings updated");
                    } catch (e) {
                        new Notice("Settings updated, but some updates failed");
                    }
                    this._isSubmitting = false;
                    return;
                }

                // 3. If reference IS entered: Validate, commit settings immediately, search, and close
                input.disabled = true;
                input.style.opacity = "0.5";
                input.style.cursor = "not-allowed";

                const regex = this.plugin.buildInputRefRegex();
                const match = inputRef.match(regex);

                if (!match || match[0].trim() !== inputRef) {
                    new Notice("Not a valid Bible reference.");
                    resetInputState();
                    return;
                }

                const urlRef = this.plugin.inputRef_urlRef(inputRef);
                if (!urlRef) {
                    resetInputState();
                    return;
                }

                const url = buildUrlWithDraftVersions(urlRef);
                const versionsChanged = isVersionsOutOfSync();

                // --- CRITICAL FIX: COMMIT SETTINGS SYNCHRONOUSLY BEFORE OPENING TAB ---
                this.plugin.settings.localVersions = [...this._draftLocalVersions];
                this._changesCommitted = true;

                // 1. Search & Open URL inside Obsidian tab
                let openedLeaf = null;
                if (url) {
                    openedLeaf = await this.openStepUrl(url);
                }

                // 2. Close modal immediately
                this.close();

                // 3. Save settings to disk & update vault in background
                await this.plugin.saveSettings();

                if (versionsChanged) {
                    // The other open STEP panes keep their passage but take
                    // the new versions; the pane just opened is left to the
                    // navigation already under way.
                    await this.plugin.reloadStepTabsForVersions(this.plugin.settings.localVersions, openedLeaf);
                    setTimeout(async () => {
                        if (versionsChanged) {
                            await this.plugin.rewriteStepLinks();
                            this.plugin.settings.lastSyncedVersions = [...this.plugin.settings.localVersions];
                        }
                        await this.plugin.saveSettings();
                    }, 50);
                }

            }
        };

        input.addEventListener("keydown", this._keydownHandler);
        // In the add tab the first thing to do is say where the note goes, so
        // the caret starts in the destination box — including when the tab was
        // opened by dragging a range, where it holds the place chosen last
        // time, selected, ready to be typed over.
        //
        // Focusing once is not enough. Obsidian focuses the modal's own
        // container as it opens, and an Add tab opened by a drag is released
        // inside the STEP webview, which then takes focus back — both after
        // onOpen has run. So the focus is asserted for a while instead of once,
        // and yields the instant the user takes over: a keystroke, a click, or
        // the caret landing in another field of the tab all stop it, so a
        // focus() never pulls the caret out from under the user.
        this._stopAddFocus = null;
        const focusDestSearch = () => {
            const box = this._destSearch;
            if (!isAdd || !box || !box.isConnected) return false;
            const active = document.activeElement;
            if (active && active !== contentEl && contentEl.contains(active)) return false;
            try { box.focus(); box.select(); } catch (e) { /* nothing to focus */ }
            return document.activeElement === box;
        };
        if (isAdd && this._destSearch) {
            const stop = () => {
                if (this._stopAddFocus !== stop) return;
                clearInterval(timer);
                document.removeEventListener("keydown", userTook, true);
                document.removeEventListener("pointerdown", userTook, true);
                this._stopAddFocus = null;
            };
            const userTook = (ev) => {
                // A press inside the destination control is still ours to
                // focus; anything else means the user is busy elsewhere.
                const t = ev.target;
                if (t && t.closest && t.closest(".step-dest-search, .step-dest-list")) return;
                stop();
            };
            focusDestSearch();
            const started = Date.now();
            const timer = setInterval(() => {
                // Success is not a reason to stop: a steal may come later. The
                // run ends when the box is gone, the time is up, or the user
                // has taken over (the listeners below).
                if (!this._destSearch || !this._destSearch.isConnected) { stop(); return; }
                if (Date.now() - started > 1500) { stop(); return; }
                focusDestSearch();
            }, 40);
            document.addEventListener("keydown", userTook, true);
            document.addEventListener("pointerdown", userTook, true);
            this._stopAddFocus = stop;
        } else {
            input.focus();
        }

        // The hotkeys of the two commands in place, on this modal's scope
        // (see _registerHotkeys).
        this._registerHotkeys();
    }

    onClose() {
        if (this._stopAddFocus) this._stopAddFocus();
        this._unregisterHotkeys();
        if (this.plugin._stepModal === this) this.plugin._stepModal = null;
        if (!this._changesCommitted && this.hasAnyDraftChanges()) {
            new Notice("Changes not committed");
        }

        const input = this.contentEl.querySelector("input");
        if (input && this._keydownHandler) {
            input.removeEventListener("keydown", this._keydownHandler);
        }
        this.contentEl.empty();
    }
}
module.exports = class StepBibleLinkerPlugin extends Plugin {
    /** @type {StepBibleLinkerSettings} */
    settings;

    // Obsidian files a plugin's commands under "<plugin id>:<id>", so the id
    // handed to addCommand is not the key in app.commands.commands. Resolve a
    // command by its short id: with the plugin's own prefix, else as given,
    // else any command ending in ":<short id>".
    _commandId(suffix) {
        const all = (this.app && this.app.commands && this.app.commands.commands) || {};
        const pid = this.manifest && this.manifest.id;
        if (pid && all[pid + ":" + suffix]) return pid + ":" + suffix;
        if (all[suffix]) return suffix;
        const match = Object.keys(all).find((k) => k.endsWith(":" + suffix));
        return match || null;
    }

    async onload() {
        // "[[" in a note draft completes to a vault file.
        this.registerEditorSuggest(new DraftLinkSuggest(this));

        // Source links in a note's title bar or a wider-references row open
        // here, by delegation on the document. An anchor nested in a popover
        // is not reliably the element that receives the click — the popover
        // and the row both listen on the press — so the link is recognised
        // from the event target instead, wherever the listener ends up firing.
        // Obsidian's own link handler is on the document too; if it has
        // already dealt with the click it calls preventDefault, and this does
        // nothing.
        this.registerDomEvent(document, "click", (ev) => {
            const a = ev.target && ev.target.closest ? ev.target.closest("a[data-step-src]") : null;
            if (!a) return;
            if (ev.defaultPrevented) return;
            ev.preventDefault();
            ev.stopPropagation();
            if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
            const target = a.getAttribute("data-step-href") || "";
            const from = a.getAttribute("data-step-srcpath") || "";
            const ref = a.getAttribute("data-step-ref") || "";
            const key = target + "|" + ref;
            const now = Date.now();
            this._srcOpen = this._srcOpen || {};
            if (now - (this._srcOpen[key] || 0) < 700) return;
            this._srcOpen[key] = now;
            try { openSourceTarget(this.app, decodeURIComponent(target), from, ref); }
            catch (e) { console.error("STEP Plugin: source link failed", e); }
        }, true);

        console.log('STEP Bible Linker Loaded.');

        // Note-dots state (vault scan derived from the per-file text cache)
        this._noteDotsCache = null;
        this._noteDotsTextCache = {};
        // Bars the reader has pinned, and so marked as read: they keep the
        // right-hand gutter until the bar itself is clicked again. It is a
        // set that accumulates rather than "the one pinned popover", because
        // the point of the right gutter is to build up a picture of what has
        // been read as the reader works through a chapter. Lives on the plugin
        // so a page built later (a newly opened tab, a navigation) is told
        // about every mark already made. Session only: a fresh start is a
        // fresh read.
        this._barReadIds = new Set();
        // Paths whose text must be read from disk, not from Obsidian's read
        // cache: a file we have just written can still hand back its old
        // contents through cachedRead, and the bars then reflect the file as
        // it was before the save.
        this._noteDotsFreshPaths = new Set();
        this._noteDotsRefreshTimer = null;
        this._localStepRunningCache = { value: null, time: 0 };
        // One StepInterfaceObsidian per webview, created the first time a panel
        // reports in. Keyed by the webview element so each panel keeps its own
        // popover slots.
        this._barInterfaces = new Map();
        // Open note editors, each with a function that re-reads the folder
        // settings in place. A placement changed in the settings pane applies
        // to every open note's bar and title bar at once.
        this._noteBarRefreshers = new Set();
        // A popover hangs off one panel's rectangle. Leaving the tab or
        // reflowing the layout would orphan it, so both close every panel's.
        this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.closeBarPopovers()));
        this.registerEvent(this.app.workspace.on("layout-change", () => this.closeBarPopovers()));

        // Load settings and add settings tab
        await this.loadSettings();
        this.sweepDraftFiles();
        this.addSettingTab(this._settingsTab = new StepBibleLinkerSettingTab(this.app, this));

        // DETECT AND LINK INPUT REF AT CURSOR 
        //============================================================================
        this.addCommand({
            id: 'auto-link-step-ref',
            name: 'Link/Unlink Reference at Cursor',
            editorCallback: (editor) => {

                const cursor = editor.getCursor();
                const line = editor.getLine(cursor.line);

                // --- 1. First: detect raw inputRef and link it ---
                const detected = this.detectInputRef(line, cursor.ch);

                if (detected) {
                    const { inputRef, start, end } = detected;

                    const before = line.slice(0, start);
                    const after = line.slice(end);

                    // Already linked?
                    if (!(before.endsWith("[") && after.startsWith("]"))) {
                        const urlRef = this.inputRef_urlRef(inputRef);
                        const displayRef = this.urlRef_displayRef(urlRef);
                        const url = this.urlRef_url(urlRef);

                        const stepLink = `([${displayRef}](${url}))`;

                        const newLine = line.slice(0, start) + stepLink + line.slice(end);
                        editor.setLine(cursor.line, newLine);

                        editor.setCursor({
                            line: cursor.line,
                            ch: start + stepLink.length
                        });
                    }

                    return; // IMPORTANT: stop here if linking happened
                }

                // --- 2. If no raw ref detected: check for existing STEP link and unlink it ---
                const stepLinkRegex = /\(\[([^\]]+)\]\(([^)]+reference=[^)]+)\)\)/g;

                let match;
                while ((match = stepLinkRegex.exec(line)) !== null) {
                    const start = match.index;
                    const end = start + match[0].length;

                    // Cursor inside the link?
                    if (cursor.ch >= start && cursor.ch <= end) {
                        const displayRef = match[1];

                        const newLine = line.slice(0, start) + displayRef + line.slice(end);
                        editor.setLine(cursor.line, newLine);

                        editor.setCursor({
                            line: cursor.line,
                            ch: start + displayRef.length
                        });

                        return;
                    }
                }

                new Notice("No reference detected");
            }
        });

        // SEARCH PANEL 
        //============================================================================
        this.attachWebviewListeners = (webviewEl) => {
            if (!webviewEl || webviewEl.__stepListenersAttached) return;
            webviewEl.__stepListenersAttached = true;

            // Bar hover reports from the guest page, forwarded as console
            // messages (the guest has no node integration for ipcRenderer).
            webviewEl.addEventListener("console-message", (ev) => {
                const msg = (ev && ev.message) || "";
                if (msg.startsWith("__STEPPAGE__")) {
                    // STEP navigated without a page load (footnote link opening
                    // a second passage column). Re-scan and re-inject so the
                    // new panels get their own bars.
                    this.scheduleNoteDotsRefresh();
                    return;
                }
                // The versioned prefix first: a chip from an older build
                // sends the unversioned one, and answering it with the same
                // Add tab is still correct.
                const addPrefix = msg.startsWith("__STEPBLADDNOTE2__") ? "__STEPBLADDNOTE2__"
                    : (msg.startsWith("__STEPADDNOTE__") ? "__STEPADDNOTE__" : null);
                if (addPrefix) {
                    // The floating chip in the STEP page: open the Add note tab
                    // with the verses the reader had selected.
                    let req = null;
                    try { req = JSON.parse(msg.slice(addPrefix.length)); } catch (e) { req = null; }
                    const refs = (req && Array.isArray(req.refs)) ? req.refs : [];
                    // The words the selection covered, verse by verse: only the
                    // numbered chip sends them (a chip from an older build has
                    // none), and only when it was the chip that was pressed —
                    // not a shortcut, which never carries a selection.
                    const hl = (req && Array.isArray(req.hl)) ? req.hl : null;
                    const prefill = this.formatCanonRefs(refs);
                    new StepBibleSearchModal(this.app, this, prefill, "add", refs, hl).open();
                    return;
                }
                if (msg.startsWith("__STEPBARCLICK__")) {
                    let click = null;
                    try { click = JSON.parse(msg.slice("__STEPBARCLICK__".length)); } catch (e) { click = null; }
                    this.barInterface(webviewEl).handleBarClickMessage(webviewEl, click);
                    return;
                }
                if (!msg.startsWith("__STEPBAR__")) return;
                let hit = null;
                try { hit = JSON.parse(msg.slice("__STEPBAR__".length)); } catch (e) { hit = null; }
                this.barInterface(webviewEl).handleBarHoverMessage(webviewEl, hit);
            });

            //Listener function that gets attached to webview  
            const onNav = async () => {
                const currentUrl = webviewEl.getURL?.();
                if (!currentUrl) return;

                await this.autoCollapseStepToolbar(webviewEl);
                await this.injectNoteDots(webviewEl);
            };

            //Attach listener
            webviewEl.addEventListener("did-finish-load", onNav);
            webviewEl.addEventListener("did-navigate-in-page", onNav);
        };
        // On new tab
        this.app.workspace.onLayoutReady(async () => {
            const webLeaves = this.app.workspace.getLeavesOfType("webviewer");
            for (const leaf of webLeaves) {
                
                const webviewEl = leaf.view?.webview;
                if (webviewEl) {
                    this.attachWebviewListeners(webviewEl);
                    // Fresh webviews aren't ready for executeJavaScript yet;
                    if (!webviewEl.getURL?.()) return;
                    await this.autoCollapseStepToolbar(webviewEl);
                    await this.injectNoteDots(webviewEl);
                }
            }
        });
        // On tab switch
        this.registerEvent(
            this.app.workspace.on("active-leaf-change", async (leaf) => {
                const view = leaf?.view;
                if (!view || view.getViewType?.() !== "webviewer") return;

                const webviewEl = leaf.view?.webview;
                if (webviewEl) {
                    this.attachWebviewListeners(webviewEl);
                    // Fresh webviews aren't ready for executeJavaScript yet;
                    if (!webviewEl.getURL?.()) return;
                    await this.autoCollapseStepToolbar(webviewEl);
                    await this.injectNoteDots(webviewEl);
                }
            })
        );
        // HOVERING HANDLER
        //============================================================================
        // The verse-text preview for a STEP link. One box at a time, in its
        // own class (see LinkPopout at the bottom of this file).
        this.linkPopout = new LinkPopout(this);
        this.linkPopout.mount();

        // OPEN SEARCH MODAL
        //============================================================================
        this.addCommand({
            id: "step-bible-search",
            name: "Open STEP Reference…",
            callback: () => {
                // The modal is already open (the hotkey pressed with the caret
                // in one of its boxes): switch to its search tab.
                if (this._stepModal) { this._stepModal.setMode("open"); return; }
                const { MarkdownView } = require("obsidian");

                let prefill = "";
                const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);

                if (activeView?.editor) {
                    prefill = activeView.editor.getSelection() || "";
                } else {
                    try {
                        prefill = window.getSelection()?.toString() || "";
                    } catch {
                        prefill = "";
                    }
                }

                new StepBibleSearchModal(this.app, this, prefill).open();
            }
        });

        // The second half of the modal: file a note for a reference. With a
        // passage highlighted in a STEP pane — ordinary text selection, a
        // word or a whole verse, partly or fully — the verses it covers are
        // the reference. The STEP pane is a webview with its own selection,
        // so it is asked directly; the pane in front is asked first.
        this.addCommand({
            id: "step-add-note",
            name: "Add STEP Note…",
            callback: async () => {
                // As above: switch the open modal to its add-note tab.
                if (this._stepModal) { this._stepModal.setMode("add"); return; }
                const { MarkdownView } = require("obsidian");
                let prefill = "";
                let refs = null;
                let hl = null;
                const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
                if (activeView?.editor) prefill = activeView.editor.getSelection() || "";
                if (!prefill) {
                    const sel = await this.selectedStepSelection();
                    refs = sel.refs;
                    hl = sel.hl;
                    if (refs.length) prefill = this.formatCanonRefs(refs);
                }
                new StepBibleSearchModal(this.app, this, prefill, "add", refs, hl).open();
            }
        });

        // REFRESH STEP BARS
        // ===========================================================================
        this.registerEvent(this.app.vault.on("modify", (f) => {
            if (f && f.extension === "md") {
                // Drop the cached text for the saved file. Waiting for the
                // mtime to move is not enough: a save can be read back before
                // the stat updates, which left the bars showing the file as it
                // was before the note was added.
                this.forgetNoteText(f.path);
                this.scheduleNoteDotsRefresh();
            }
        }));
        this.registerEvent(this.app.vault.on("create", (f) => {
            if (f && f.extension === "md") {
                this.forgetNoteText(f.path);
                this.scheduleNoteDotsRefresh();
                // A new list file belongs in the settings tab at once, and a
                // draft does not: the rows are rebuilt from the vault, so the
                // fresh file appears and a draft never does.
                this.refreshSettingsRows();
            }
        }));
        this.registerEvent(this.app.vault.on("delete", (f) => {
            if (f && f.extension === "md") {
                this.forgetNoteText(f.path);
                this.scheduleNoteDotsRefresh();
                // A deleted list must leave the settings tab, not linger there
                // as a row for a file that no longer exists.
                this.refreshSettingsRows();
            }
        }));
        this.registerEvent(this.app.vault.on("rename", (f, oldPath) => {
            if (f && f.extension === "md") {
                if (oldPath) this.forgetNoteText(oldPath);
                this.forgetNoteText(f.path);
                this.scheduleNoteDotsRefresh();
                this.refreshSettingsRows();
                return;
            }
            // A folder: keep configured folders pointing at the new path.
            if (f && f.children && oldPath) this.remapFolderSettings(oldPath, f.path);
        }));

    }

    // INPUT DETECTION =======================================================================================
    detectInputRef(line, cursorCh) {
        const refRegex = this.buildInputRefRegex();

        let m;
        while ((m = refRegex.exec(line)) !== null) {
            const mStart = m.index;
            const mEnd = mStart + m[0].length;

            if (cursorCh >= mStart && cursorCh <= mEnd) {
                return {
                    inputRef: m[0],
                    start: mStart,
                    end: mEnd
                };
            }
        }

        return null;
    }
    buildInputRefRegex() {
        const books = this.getAllBookPatterns();
        const bookGroup = `(?:${books.join("|")})`;

        // Chapter, Chapter.Verse, or Chapter.e
        const cv = `\\d+(?:[.:](?:\\d+|e))?`;

        // Right-hand side of range: cv, or standalone 'e'
        const range = `${cv}(?:\\s*-\\s*(?:${cv}|e))?`;

        const pattern = `\\b${bookGroup}\\b(?:\\s*${range})?`;

        return new RegExp(pattern, "gi");
    }


    // LOCAL/ONLINE URL HELPERS ===============================================================================
    // True for a leaf holding a STEP page of ours (local server or the site
    // itself), false for any other webviewer tab.
    isStepLeaf(leaf) {
        const url = leaf?.view?.url || leaf?.view?.webview?.getURL?.() || "";
        return typeof url === "string" &&
            (url.includes("localhost:8989") || url.includes("stepbible.org"));
    }

    // An open STEP pane to navigate, or null when none is open. The reader
    // gets the pane in front of them first: the active leaf, then any pane
    // actually on screen (a tab in the current group, an uncollapsed split),
    // then whatever is left — a tab in the background is still better than a
    // second STEP tab beside it.
    findStepLeaf() {
        const leaves = this.app.workspace.getLeavesOfType("webviewer").filter(l => this.isStepLeaf(l));
        if (!leaves.length) return null;

        const active = this.app.workspace.activeLeaf;
        if (active && leaves.includes(active)) return active;

        const onScreen = leaves.filter(l => {
            const el = l?.view?.containerEl;
            if (!el) return false;
            if (typeof el.checkVisibility === "function") return el.checkVisibility();
            // jsdom and older Electron: no layout, so offsetParent is the only
            // signal. Treat an unmeasurable pane as visible rather than skip it.
            return el.offsetParent !== null || el.offsetParent === undefined;
        });
        return onScreen[0] || leaves[0];
    }

    // The same STEP URL with its versions block swapped for the ones given,
    // leaving the reference and every other query parameter as the page had
    // them. Only the q= versions are rewritten — the same shapes
    // rewriteStepLinks handles for links in notes — and a URL carrying no
    // versions block at all comes back unchanged.
    stepUrlWithVersions(url, versions) {
        if (!url || typeof url !== "string") return url;
        const versionPart = (versions || []).map(v => `version=${v}`).join("@");
        const versionRe = /version=[A-Za-z0-9_-]+(?:@version=[A-Za-z0-9_-]+)*/;
        if (versionRe.test(url)) {
            return url.replace(/version=[A-Za-z0-9_-]+(?:@version=[A-Za-z0-9_-]+)*/g, versionPart);
        }
        if (/q=@reference=/.test(url)) {
            return url.replace(/q=@reference=/, versionPart ? `q=${versionPart}@reference=` : "q=@reference=");
        }
        // A q= that jumps straight to the reference with no versions before it.
        if (/[?&]q=reference=/.test(url)) {
            return url.replace(/([?&]q=)reference=/, versionPart ? `$1${versionPart}@reference=` : "$1reference=");
        }
        return url;
    }

    // Navigate every open STEP pane (except excludeLeaf, the one just sent to
    // a new reference) to the passage it is showing, with the versions now in
    // force. The pane's own location changes, so the same <webview> stays —
    // its listeners and injected bars survive, as with goToPassage. A pane
    // that cannot do that falls back to a fresh view state; a pane already on
    // the new URL is left alone.
    async reloadStepTabsForVersions(versions, excludeLeaf) {
        const list = versions || (this.settings && this.settings.localVersions) || [];
        let leaves = [];
        try {
            leaves = this.app.workspace.getLeavesOfType("webviewer") || [];
        } catch (e) { return 0; }
        let count = 0;
        for (const leaf of leaves) {
            if (!leaf || leaf === excludeLeaf || !this.isStepLeaf(leaf)) continue;
            const wv = leaf?.view?.webview;
            const current = leaf?.view?.url || wv?.getURL?.() || "";
            const next = this.stepUrlWithVersions(current, list);
            if (!next || next === current) continue;

            let done = false;
            if (wv && wv.isConnected && typeof wv.executeJavaScript === "function") {
                try {
                    await wv.executeJavaScript(
                        `(function(){ try { location.href = ${JSON.stringify(next)}; } catch (e) {} return true; })()`);
                    done = true;
                } catch (e) { /* fall through to the leaf path */ }
            }
            if (!done && typeof leaf.setViewState === "function") {
                try {
                    await leaf.setViewState({
                        type: "webviewer",
                        active: leaf === this.app.workspace.activeLeaf,
                        state: { url: next }
                    });
                    const fresh = leaf.view?.webview;
                    if (fresh && typeof this.attachWebviewListeners === "function") {
                        this.attachWebviewListeners(fresh);
                    }
                } catch (e) { /* leave the pane as it is */ }
            }
            if (done || next === (leaf?.view?.url || leaf?.view?.webview?.getURL?.() || "")) count++;
        }
        return count;
    }

    // The verses the reader has highlighted in a STEP pane, in reading
    // order. A highlight that covers a verse only in part counts for that
    // verse. The page answers for itself (StepInterfaceDOM.selectedRefs)
    // because its selection is not the Obsidian window's.
    // The verses a selection in a STEP pane covers, and the words it covered:
    // { refs, hl }, both empty when there is no selection. The page answers
    // for itself (StepInterfaceDOM.rememberedSelection): the live selection
    // when there is one, else the last one it kept — pressing a shortcut can
    // drop the selection before the page is asked.
    async selectedStepSelection() {
        const empty = { refs: [], hl: null };
        const leaves = this.app.workspace.getLeavesOfType("webviewer").filter(l => this.isStepLeaf(l));
        if (!leaves.length) return empty;
        // The pane in front first, then any other: a selection can outlive
        // the focus moving to another pane.
        const active = this.app.workspace.activeLeaf;
        const ordered = leaves.includes(active)
            ? [active].concat(leaves.filter(l => l !== active))
            : leaves;
        for (const leaf of ordered) {
            const wv = leaf?.view?.webview;
            if (!wv || typeof wv.executeJavaScript !== "function") continue;
            try {
                const res = await wv.executeJavaScript(
                    "(window.__stepDOM && typeof window.__stepDOM.rememberedSelection === 'function')"
                    + " ? window.__stepDOM.rememberedSelection() : null"
                );
                if (res && Array.isArray(res.refs) && res.refs.length) {
                    return { refs: res.refs, hl: Array.isArray(res.hl) && res.hl.length ? res.hl : null };
                }
            } catch (e) { }
        }
        return empty;
    }

    async selectedStepRefs() {
        const sel = await this.selectedStepSelection();
        return sel.refs;
    }

    async isLocalStepRunning() {
        // Cache: repeated hovers shouldn't re-fetch localhost every time.
        // A "no" is cached only briefly: the user is likely to start STEP and
        // try again straight away, and a stale "offline" makes the new
        // indicator look broken. A "yes" is safe to hold for longer.
        const now = Date.now();
        const cache = this._localStepRunningCache || (this._localStepRunningCache = { value: null, time: 0 });
        const ttl = cache.value === true ? 10000 : 1000;
        if (cache.value !== null && now - cache.time < ttl) {
            return cache.value;
        }
        try {
            const res = await requestUrl({
                url: "http://localhost:8989/",
                method: "GET",
                throw: false
            });

            this._localStepRunningCache = { value: res.status >= 200 && res.status < 400, time: now };
            return this._localStepRunningCache.value;
        } catch {
            this._localStepRunningCache = { value: false, time: now };
            return false;
        }
    }
    // CONVERTERS =============================================================================================
    inputRef_urlRef(inputRef) {

        const getBookMap = () => BibleInformation.getBookMap();
        const getMaxVerse = (book, chap) => BibleInformation.getMaxVerse(book, chap);
        const getMaxChapter = (book) => BibleInformation.getMaxChapter(book);

        const normalizeBook = (rawBook) => {
            const lookup = rawBook.replace(/\s+/g, " ").toLowerCase();
            return getBookMap()[lookup] || null;
        };

        const bookKey = (book) => book.replace(/\s+/g, "");

        let text = inputRef.trim();

        // --- PREPROCESS 'e' (End of chapter or end of book) ---
        const bookMatch = text.match(/^([1-3]?\s*[A-Za-z]+(?:\s+[A-Za-z]+)*)/);
        if (bookMatch) {
            const rawBook = bookMatch[0].trim();
            const resolvedBook = normalizeBook(rawBook);
            if (resolvedBook) {
                let rest = text.substring(bookMatch[0].length).trim();

                // Replace 4.e -> 4.<maxVerse>
                rest = rest.replace(/(\d+)[.:]e\b/gi, (_, chap) => {
                    const maxV = getMaxVerse(resolvedBook, parseInt(chap, 10));
                    return maxV ? `${chap}.${maxV}` : `${chap}.e`;
                });

                // Replace 3.16-e -> 3.16-<maxVerse>
                rest = rest.replace(/(\d+)[.:](\d+)\s*-\s*e\b/gi, (_, chap, verse) => {
                    const maxV = getMaxVerse(resolvedBook, parseInt(chap, 10));
                    return maxV ? `${chap}.${verse}-${maxV}` : `${chap}.${verse}-e`;
                });

                // Replace 3-e -> 3-<maxChapter>
                rest = rest.replace(/(\d+)\s*-\s*e\b/gi, (_, chap) => {
                    const maxC = getMaxChapter(resolvedBook);
                    return maxC ? `${chap}-${maxC}` : `${chap}-e`;
                });

                text = `${rawBook} ${rest}`.trim();
            }
        }

        const validateChapVerse = (book, chap, verse = null) => {
            const maxChap = getMaxChapter(book);
            if (!maxChap) {
                new Notice(`Unknown chapter limits for "${book}".`);
                return false;
            }
            if (isNaN(chap) || chap < 1) {
                new Notice(`Invalid chapter "${chap}". Chapters must be 1 or greater.`);
                return false;
            }
            if (chap > maxChap) {
                new Notice(`${book} only has ${maxChap} chapter${maxChap === 1 ? '' : 's'} (${chap} entered).`);
                return false;
            }
            if (verse !== null) {
                const maxV = getMaxVerse(book, chap);
                if (maxV === null) {
                    new Notice(`Unknown verse limits for ${book} ${chap}.`);
                    return false;
                }
                if (isNaN(verse) || verse < 1) {
                    new Notice(`Invalid verse "${verse}". Verses must be 1 or greater.`);
                    return false;
                }
                if (verse > maxV) {
                    new Notice(`${book} ${chap} only has ${maxV} verses (${verse} entered).`);
                    return false;
                }
            }
            return true;
        };

        const validateRange = (book1, c1, v1, book2, c2, v2) => {
            if (!validateChapVerse(book1, c1, v1)) return false;
            if (!validateChapVerse(book2, c2, v2)) return false;

            if (book1 === book2) {
                if (c2 < c1) {
                    new Notice(`Invalid range: End chapter (${c2}) is before start chapter (${c1}).`);
                    return false;
                }
                if (c1 === c2 && v1 !== null && v2 !== null && v2 < v1) {
                    new Notice(`Invalid range: End verse (${v2}) is before start verse (${v1}).`);
                    return false;
                }
            }
            return true;
        };

        // 1. STEP format check (e.g., Gen.1.1-Gen.1.5 or Gen.1.1-2)
        {
            const stepPattern =
                /^([1-3]?\s*[A-Za-z]+(?:\s+[A-Za-z]+)*)\.(\d+)(?:\.(\d+))?(?:-([1-3]?\s*[A-Za-z]+(?:\s+[A-Za-z]+)*)?\.(\d+)(?:\.(\d+))?)?$/;

            const m = text.match(stepPattern);
            if (m) {
                const rawBook1 = m[1].trim();
                const book1 = normalizeBook(rawBook1);
                if (!book1) {
                    //new Notice(`Unrecognized book name: "${rawBook1}".`);
                    return null;
                }
                const chap1 = parseInt(m[2], 10);
                const verse1 = m[3] ? parseInt(m[3], 10) : null;
                const bk1 = bookKey(book1);

                if (!m[4] && !m[5]) {
                    if (!validateChapVerse(book1, chap1, verse1)) return null;
                    return verse1 ? `${bk1}.${chap1}.${verse1}` : `${bk1}.${chap1}`;
                }

                const rawBook2 = (m[4] || rawBook1).trim();
                const book2 = normalizeBook(rawBook2);
                if (!book2) {
                    //new Notice(`Unrecognized book name: "${rawBook2}".`);
                    return null;
                }
                const chap2 = parseInt(m[5], 10);
                const verse2 = m[6] ? parseInt(m[6], 10) : null;
                const bk2 = bookKey(book2);

                if (!verse1 && !verse2) {
                    if (!validateRange(book1, chap1, null, book2, chap2, null)) return null;
                    return `${bk1}.${chap1}-${bk2}.${chap2}`;
                }
                if (verse1 && verse2) {
                    if (!validateRange(book1, chap1, verse1, book2, chap2, verse2)) return null;
                    return `${bk1}.${chap1}.${verse1}-${bk2}.${chap2}.${verse2}`;
                }
                if (!verse1 && verse2) {
                    if (!validateRange(book1, chap1, 1, book2, chap2, verse2)) return null;
                    return `${bk1}.${chap1}.1-${bk2}.${chap2}.${verse2}`;
                }
                if (verse1 && !verse2) {
                    if (!validateRange(book1, chap1, verse1, book2, chap1, chap2)) return null;
                    return `${bk1}.${chap1}.${verse1}-${bk2}.${chap1}.${chap2}`;
                }
            }
        }

        // 2. Book only check
        const bookOnlyPattern = /^[1-3]?\s*[A-Za-z]+(?:\s+[A-Za-z]+)*$/;
        if (bookOnlyPattern.test(text) && !/\d+\s*:/.test(text)) {
            const book = normalizeBook(text);
            if (book) return book.replace(/\s+/g, "");
            //new Notice(`Unrecognized book name: "${text}".`);
            return null;
        }

        let clean = text
            .replace(/–/g, "-")
            .replace(/\s*-\s*/g, "-")
            .replace(/:/g, ".");

        const bookRegex = /^([1-3]?\s*[A-Za-z]+(?:\s+[A-Za-z]+)*)/;
        const match = clean.match(bookRegex);
        if (!match) {
            new Notice(`Could not parse Bible reference from "${text}".`);
            return null;
        }

        const rawBook = match[0].trim();
        const book = normalizeBook(rawBook);
        if (!book) {
            //new Notice(`Unrecognized book name: "${rawBook}".`);
            return null;
        }
        const bk = bookKey(book);

        let remainder = clean.replace(match[0], "").trim();
        if (!remainder) {
            return bk;
        }

        if (!remainder.includes("-")) {
            const parts = remainder.split(".").map(p => parseInt(p, 10));
            if (parts.length === 1) {
                if (!validateChapVerse(book, parts[0])) return null;
                return `${bk}.${parts[0]}`;
            }
            if (parts.length === 2) {
                if (!validateChapVerse(book, parts[0], parts[1])) return null;
                return `${bk}.${parts[0]}.${parts[1]}`;
            }
            new Notice(`Invalid passage format: "${text}".`);
            return null;
        }

        const [left, right] = remainder.split("-");
        const leftParts = left.split(".").map(p => parseInt(p, 10));
        const rightParts = right.split(".").map(p => parseInt(p, 10));

        // Gen 1 - 3 -> Gen.1-Gen.3
        if (leftParts.length === 1 && rightParts.length === 1) {
            const lChap = leftParts[0];
            const rChap = rightParts[0];
            if (!validateRange(book, lChap, null, book, rChap, null)) return null;
            return `${bk}.${lChap}-${bk}.${rChap}`;
        }

        // Gen 1:1 - 5 -> Gen.1.1-Gen.1.5
        if (leftParts.length === 2 && rightParts.length === 1) {
            const lChap = leftParts[0];
            const lVerse = leftParts[1];
            const rVerse = rightParts[0];
            if (!validateRange(book, lChap, lVerse, book, lChap, rVerse)) return null;
            return `${bk}.${lChap}.${lVerse}-${bk}.${lChap}.${rVerse}`;
        }

        // Gen 3 - 4.5 -> Gen.3.1-Gen.4.5
        if (leftParts.length === 1 && rightParts.length === 2) {
            const lChap = leftParts[0];
            const rChap = rightParts[0];
            const rVerse = rightParts[1];
            if (!validateRange(book, lChap, 1, book, rChap, rVerse)) return null;
            return `${bk}.${lChap}.1-${bk}.${rChap}.${rVerse}`;
        }

        // Gen 1.1 - 2.5 -> Gen.1.1-Gen.2.5
        if (leftParts.length === 2 && rightParts.length === 2) {
            const lChap = leftParts[0];
            const lVerse = leftParts[1];
            const rChap = rightParts[0];
            const rVerse = rightParts[1];
            if (!validateRange(book, lChap, lVerse, book, rChap, rVerse)) return null;
            return `${bk}.${lChap}.${lVerse}-${bk}.${rChap}.${rVerse}`;
        }

        new Notice(`Invalid reference range format: "${text}".`);
        return null;
    }
    url_urlRef(url) {
        // A #h... highlight fragment is never part of the reference.
        const match = String(url == null ? "" : url).match(/reference=([^#&]+)/);
        if (!match) return null;

        const raw = decodeURIComponent(match[1]).trim();
        if (!raw) return null;

        const bookMap = BibleInformation.getBookMap(); // abbreviation → full name

        // Normalize a single book token (no dots)
        const normalizeBook = (bookToken) => {
            const lookup = bookToken.replace(/\s+/g, " ").trim().toLowerCase();
            const full = bookMap[lookup];
            if (!full) return bookToken; // no match → leave unchanged
            return full.replace(/\s+/g, ""); // canonical STEP form
        };

        // Normalize dotted reference like "Gen.1.2"
        const urlRef = (ref) => {
            const parts = ref.split(".");
            parts[0] = normalizeBook(parts[0]);
            return parts.join(".");
        };

        // Normalize ranges: "Gen.1-Gen.2"
        if (raw.includes("-")) {
            const [left, right] = raw.split("-");
            return `${urlRef(left)}-${urlRef(right)}`;
        }

        // Single reference
        return urlRef(raw);
    }
    urlRef_url(urlRef) {
        const versionPart = (this.settings.localVersions || [])
            .map(v => `version=${v}`)
            .join("@");

        const urlBase = `${this.urlPrefix}?q=${versionPart}@reference=`;
        const urlSuffix = "&options=GNVUH&display=COLUMN&skipwelcome";

        if (!urlRef) return null;

        return `${urlBase}${urlRef}${urlSuffix}`;
    }
    // "John.3.16" -> "John 3:16", for inserting into a note.
    canonToDisplayRef(canon) {
        try { return this.urlRef_displayRef(canon); } catch (e) { return canon; }
    }

    // A list of canonical references as the reader should see it, with
    // consecutive verses in the same chapter collapsed into one range:
    // ["Romans.5.1","Romans.5.2","Romans.5.3"] -> "Romans 5:1-3".
    // References that are not single verses (or a same-chapter range) are
    // shown as they come.
    formatCanonRefs(canons) {
        const list = Array.isArray(canons) ? canons : [];
        const singles = [];
        const seenSingles = new Set();
        const others = [];
        const addSingle = (s) => { if (!seenSingles.has(s)) { seenSingles.add(s); singles.push(s); } };
        for (const c of list) {
            const raw = normaliseRefRange(String(c == null ? "" : c).trim());
            if (!raw) continue;
            const parts = raw.split("-");
            const a = parts[0].split(".");
            if (parts.length > 1) {
                const b = parts[1].split(".");
                const from = parseInt(a[2], 10);
                const to = parseInt(b[2], 10);
                if (a.length === 3 && b.length === 3 && a[0] === b[0] && a[1] === b[1]
                    && isFinite(from) && isFinite(to) && to >= from) {
                    for (let v = from; v <= to; v++) addSingle(`${a[0]}.${a[1]}.${v}`);
                    continue;
                }
                others.push(raw);
                continue;
            }
            addSingle(raw);
        }
        // Canonical order, so a selection picked out of order still collapses.
        const ordOf = (s) => {
            try { const b = canonBounds(s); return b ? b.start : Infinity; } catch (e) { return Infinity; }
        };
        singles.sort((x, y) => ordOf(x) - ordOf(y));

        // Walk the verses in order, as either verse runs or whole chapters.
        // A chapter covered from its first verse to its last becomes a
        // chapter reference on its own: "Romans 5", not "Romans 5:1-20".
        const tokens = [];
        let i = 0;
        const verseOf = (s) => {
            const p = s.split(".");
            if (p.length !== 3 || !/^\d+$/.test(p[1]) || !/^\d+$/.test(p[2])) return null;
            return { book: p[0], chap: p[1], v: parseInt(p[2], 10), vs: p[2] };
        };
        while (i < singles.length) {
            const cur = verseOf(singles[i]);
            if (!cur) { tokens.push({ raw: singles[i] }); i++; continue; }
            let maxV = null;
            try { maxV = BibleInformation.getMaxVerse(cur.book, parseInt(cur.chap, 10)); } catch (e) { maxV = null; }
            if (maxV && cur.v === 1) {
                const whole = [];
                let j = i;
                while (j < singles.length && whole.length < maxV) {
                    const t = verseOf(singles[j]);
                    if (!t || t.book !== cur.book || t.chap !== cur.chap) break;
                    if (t.v !== whole.length + 1) break;
                    whole.push(singles[j]);
                    j++;
                }
                if (maxV === whole.length) {
                    tokens.push({ book: cur.book, chap: cur.chap });
                    i = j;
                    continue;
                }
            }
            // Otherwise: a run of consecutive verses in this chapter.
            const vs = [cur];
            let j = i + 1;
            while (j < singles.length) {
                const t = verseOf(singles[j]);
                if (!t || t.book !== cur.book || t.chap !== cur.chap) break;
                if (t.v !== vs[vs.length - 1].v + 1) break;
                vs.push(t);
                j++;
            }
            tokens.push({
                book: cur.book, chap: cur.chap,
                from: vs[0].vs, to: vs[vs.length - 1].vs,
            });
            i = j;
        }

        // Consecutive whole chapters of one book join into a chapter range.
        const out = [];
        for (let n = 0; n < tokens.length; n++) {
            const t = tokens[n];
            if (t.raw) { out.push(this.canonToDisplayRef(t.raw)); continue; }
            if (t.from === undefined) {
                if (t.chapTo) {
                    out.push(this.canonToDisplayRef(`${t.book}.${t.chap}-${t.book}.${t.chapTo}`));
                    continue;
                }
                const next = tokens[n + 1];
                if (next && next.from === undefined && !next.raw && !next.chapTo && next.book === t.book
                    && parseInt(next.chap, 10) === parseInt(t.chap, 10) + 1) {
                    tokens[n + 1] = { book: t.book, chap: t.chap, chapTo: next.chap };
                    continue;
                }
                out.push(this.canonToDisplayRef(`${t.book}.${t.chap}`));
                continue;
            }
            const canon = t.from === t.to
                ? `${t.book}.${t.chap}.${t.from}`
                : `${t.book}.${t.chap}.${t.from}-${t.book}.${t.chap}.${t.to}`;
            out.push(this.canonToDisplayRef(canon));
        }
        for (const o of others) out.push(this.canonToDisplayRef(o));
        return out.join(", ");
    }

    // Markdown link for a reference, in the form the scan reads back. The
    // wrapping parentheses match what the Link/Unlink command writes, so a
    // note made here toggles off with the same command.
    refMarkdown(canon, groups) {
        const url = this.urlRef_url(canon);
        const has = !!(groups && groups.length);
        // A link that marks words says so in its text too: "Genesis 1:1*".
        const label = withHighlightStar(this.canonToDisplayRef(canon), has);
        return `([${label}](${has ? withHighlightSpec(url, groups) : url}))`;
    }

    // Whether a note filed into this destination records the words a
    // selection in STEP covers (its "Granular selection" setting). On unless
    // turned off; a list is keyed by its file's basename, a folder by its
    // configured folder path, the same as its other settings.
    granularSelectionForDest(dest) {
        if (!dest) return true;
        if (dest.kind === "list") {
            const base = String(dest.file || "").split("/").pop().replace(/\.md$/i, "");
            return (this.settings.listGranularSelection || {})[base] !== false;
        }
        return this.folderSettingsForDir((dest && dest.path) || "").granularSelection !== false;
    }

    // The #h groups for the references a note is being written for, from the
    // words a selection in the STEP page covered. `entries` is what the chip
    // sent: [{version, canon, words: [[from,to]], count}] with the words
    // numbered inside each verse. A reference's words are numbered over its
    // whole text, so the verses are laid end to end; a reference whose
    // verses are not all in `entries` (typed by hand, say) gets nothing.
    // Returns { ref: groups } keyed by the reference string, or null.
    highlightByRefForSelection(canons, entries) {
        if (!Array.isArray(entries) || !entries.length) return null;
        const byCanon = new Map();
        for (const e of entries) {
            if (!e || !e.canon || !Array.isArray(e.words) || !e.words.length) continue;
            if (!byCanon.has(e.canon)) byCanon.set(e.canon, e);
        }
        if (!byCanon.size) return null;
        const out = {};
        for (const ref of canons || []) {
            const verses = verseCanonsOfRef(ref);
            if (!verses.length) continue;
            let offset = 0;
            const ranges = [];
            const versions = new Set();
            let ok = true;
            // Whether every verse of the reference was selected whole. A
            // selection of complete verses is just the reference again, so it
            // records no highlight. But once any verse is only partly
            // selected, the highlight is the whole selection: the complete
            // verses inside it are marked along with the partial ends, not
            // dropped — a selection from the middle of verse 4 to the end of
            // verse 6 marks all of 4-6, not just the tail of verse 4.
            let allWhole = true;
            for (const v of verses) {
                const e = byCanon.get(v);
                if (!e) { ok = false; break; }
                const count = parseInt(e.count, 10) || 0;
                const words = collapseHighlightRanges(e.words || []);
                const wholeVerse = count > 0 && words.length === 1
                    && words[0][0] <= 1 && words[0][1] >= count;
                if (!wholeVerse) allWhole = false;
                for (const r of words) {
                    const from = offset + r[0];
                    const to = offset + r[1];
                    if (!(from > 0) || to < from) continue;
                    ranges.push([from, to]);
                    versions.add(String(e.version || ""));
                }
                offset += count;
            }
            if (!ok || !ranges.length || allWhole) continue;
            // One version per group: the column the words were picked from.
            const version = versions.size === 1 ? [...versions][0] : "";
            ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
            const merged = [];
            for (const r of ranges) {
                const last = merged[merged.length - 1];
                if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
                else merged.push([r[0], r[1]]);
            }
            out[ref] = mergeHighlightGroups([], version, merged);
        }
        return Object.keys(out).length ? out : null;
    }

    // Every STEP link URL written in a piece of note text, with its offsets:
    // [{ url, start, end }]. A URL carries no spaces or ")", so the link
    // syntax bounds it.
    stepUrlsInText(text) {
        const out = [];
        const re = /https?:\/\/[^\s)\]]+/g;
        let m;
        while ((m = re.exec(String(text || ""))) !== null) {
            if (!m[0].includes("reference=")) continue;
            out.push({ url: m[0], start: m.index, end: m.index + m[0].length });
        }
        return out;
    }

    // Edits that put a highlight on every markdown link in `text` that
    // `matches(url)` accepts: the link's URL gains the #h fragment and its
    // display text gains the trailing "*" ("Genesis 1:1*"). Each edit covers
    // the whole link, `[text](url)`, so a caller can splice `to` in place.
    // `groupsOf` is the #h groups to use — one array for every link, or a
    // function called with the link's own URL. Links already saying exactly
    // that are skipped. Returns [{ start, end, to }] in document order.
    highlightedLinkEdits(text, matches, groupsOf) {
        const out = [];
        const re = /\[([^\[\]]*)\]\(\s*([^)\s]*)\s*\)/g;
        let m;
        while ((m = re.exec(String(text || ""))) !== null) {
            const label = m[1];
            const url = m[2];
            if (!matches(url)) continue;
            const groups = typeof groupsOf === "function" ? groupsOf(url) : groupsOf;
            // Null/undefined means "leave this link alone". An empty array is a
            // real answer too: the link's highlight is to be taken off, so its
            // fragment and its "*" both go.
            if (!Array.isArray(groups)) continue;
            const to = `[${withHighlightStar(label, groups.length > 0)}](${withHighlightSpec(url, groups)})`;
            if (to === m[0]) continue;
            out.push({ start: m.index, end: m.index + m[0].length, to });
        }
        return out;
    }

    // Write a granular highlight onto the STEP link a hover box was opened
    // for: the note holding the link gets the link's URL (the passage link
    // with this reference) rewritten with the new #h fragment. Returns true
    // when something was written.
    async applyHighlightToLink(linkEl, groups, urlHint, notePathHint) {
        const fail = (why) => {
            this._lastHighlightFail = why;
            try { console.warn("STEP highlight: not applied — " + why); } catch (e) {}
            return false;
        };
        if (!linkEl) return fail("no link element");
        // A link in Live Preview is a span with no href — the reference is
        // only in the line's text — so the box hands over the URL it was
        // showing for it and that answers when the element cannot.
        const href = (linkEl.getAttribute && (linkEl.getAttribute("href") || linkEl.getAttribute("data-href")))
            || linkEl.href || urlHint || "";
        const urlRef = this.url_urlRef(href);
        if (!urlRef) return fail("unreadable link URL: " + String(href).slice(0, 120));
        let view = null;
        try {
            this.app.workspace.iterateAllLeaves((leaf) => {
                if (view) return;
                const v = leaf && leaf.view;
                if (v && v.containerEl && v.containerEl.contains(linkEl)) view = v;
            });
        } catch (e) { view = null; }
        // The note the link belongs to. A link inside an open view answers
        // with that view's file. A link rendered outside every view — the bar
        // popover draws a note's markdown into a plain div of its own — has no
        // view to find, so the note's path is stamped on the container that
        // rendered it (data-step-note-path) when it is built.
        let notePath = (view && view.file && view.file.path) || "";
        let byPath = null;
        if (!notePath && linkEl.closest) {
            const holder = linkEl.closest("[data-step-note-path]");
            if (holder) notePath = holder.getAttribute("data-step-note-path") || "";
        }
        // The note the box recorded when it opened for the link: needed when
        // the link element has since been re-rendered away and no longer sits
        // in the view it came from.
        if (!notePath && notePathHint) notePath = String(notePathHint);
        if (notePath) {
            // An editor with that note open (source or live preview) is the
            // place to write: it updates what is on screen and saves itself.
            const isEditable = (v) => v && v.file && v.file.path === notePath
                && v.editor && typeof v.editor.getValue === "function"
                && typeof v.editor.replaceRange === "function"
                && typeof v.editor.offsetToPos === "function"
                && (!v.getMode || v.getMode() === "source");
            if (isEditable(view)) byPath = view;
            else {
                try {
                    this.app.workspace.iterateAllLeaves((leaf) => {
                        if (byPath) return;
                        const v = leaf && leaf.view;
                        if (isEditable(v)) byPath = v;
                    });
                } catch (e) { byPath = null; }
            }
        }
        let file = (view && view.file) || null;
        if (!file && notePath) {
            try {
                file = this.app.vault.getAbstractFileByPath(notePath)
                    || (this.app.metadataCache && this.app.metadataCache.getFirstLinkpathDest
                        ? this.app.metadataCache.getFirstLinkpathDest(notePath, "") : null);
            } catch (e) { file = null; }
        }
        if (!file && !byPath) return fail("no note found for the link (no view, no data-step-note-path)");
        const sameRef = (u) => {
            try { return this.url_urlRef(u) === urlRef; } catch (e) { return false; }
        };
        // A link whose reference the helper reads the same way, or which is
        // the very URL the box was opened for.
        const bare = (s) => String(s == null ? "" : s).trim().replace(/&amp;/g, "&");
        const target = bare(stripHighlightFragment(href));
        const matches = (u) => sameRef(u) || (!!target && bare(stripHighlightFragment(u)) === target);
        // The rendered link keeps pointing at the old URL until its view
        // re-renders; a second hover before that would read the unmarked URL
        // and show the passage unmarked again.
        const touchLink = () => {
            try {
                const spec = withHighlightSpec(href, groups);
                if (linkEl.getAttribute && linkEl.getAttribute("href") && !href.startsWith("data:")) {
                    linkEl.setAttribute("href", spec);
                }
                if (linkEl.getAttribute && linkEl.getAttribute("data-href")) {
                    linkEl.setAttribute("data-href", spec);
                }
                // Its visible words say so too: "Genesis 1:1*" — or not, once
                // the last highlight has been taken off it.
                if (linkEl.textContent) {
                    const starred = withHighlightStar(linkEl.textContent, groups.length > 0);
                    if (starred !== linkEl.textContent) linkEl.textContent = starred;
                }
            } catch (e) { /* element gone */ }
        };
        const ed = byPath ? byPath.editor : null;
        const edited = (text) => this.highlightedLinkEdits(text, matches, groups);
        // An open editor (source or live preview): replace in the document
        // itself, from the end so earlier offsets stay valid.
        if (ed && typeof ed.getValue === "function" && typeof ed.replaceRange === "function"
            && typeof ed.offsetToPos === "function") {
            const edits = edited(ed.getValue());
            if (edits.length) {
                for (const e of edits.reverse()) {
                    try { ed.replaceRange(e.to, ed.offsetToPos(e.start), ed.offsetToPos(e.end)); }
                    catch (err) { /* one link failing leaves the rest */ }
                }
                touchLink();
                return true;
            }
            // The editor has no such link (a stale view, say): the file is the
            // last word, so fall through to it rather than give up.
            if (!file) return fail("no link to that reference in the editor's text");
        }
        // Reading view, or a note rendered outside any view: the note file
        // itself is what holds the link.
        try {
            const text = await this.app.vault.read(file);
            const edits = edited(text);
            if (!edits.length) return fail("no link to that reference in " + (file && file.path));
            let next = text;
            for (const e of edits.reverse()) next = next.slice(0, e.start) + e.to + next.slice(e.end);
            await this.app.vault.modify(file, next);
            touchLink();
            return true;
        } catch (e) { return fail("write failed: " + (e && e.message ? e.message : e)); }
    }

    // Every reference a typed field names, in the order it names them. A
    // field may hold several, separated by a comma or by nothing but a space
    // — "gen 1.3 rev 4.8" is two references — because that is how a writer
    // naturally lists them. Each must read as a complete reference: an
    // unrecognised chunk is reported rather than skipped, so a half-typed
    // word is never mistaken for one.
    // Returns { refs, unreadable } — `unreadable` is the chunk that stopped
    // the parse, "" when everything read.
    parseInputRefs(value) {
        const text = String(value == null ? "" : value)
            // A pasted markdown link is read by its text, not its target.
            .replace(/\]\([^)]*\)/g, "]")
            .replace(/[\[\]()]/g, " ")
            // A highlighted link's reference says so with a trailing "*"
            // ("Genesis 1:1*"): that is display, not part of the reference.
            .replace(/\*/g, " ")
            .replace(/\s+/g, " ")
            .trim();
        if (!text) return { refs: [], unreadable: "" };
        let re = null;
        try { re = this.buildInputRefRegex(); } catch (e) { return { refs: [], unreadable: text }; }
        // The same book/range pattern, driven by hand so each match must start
        // exactly where the last one ended: no reference can be found inside
        // another, and no text can be skipped.
        const scan = new RegExp(re.source, "gi");
        const refs = [];
        const seen = new Set();
        let pos = 0;
        while (pos < text.length) {
            const gap = text.slice(pos).match(/^[\s,;]+/);
            if (gap) pos += gap[0].length;
            if (pos >= text.length) break;
            scan.lastIndex = pos;
            const m = scan.exec(text);
            if (!m || m.index !== pos) return { refs, unreadable: text.slice(pos) };
            let u = null;
            try { u = this.inputRef_urlRef(m[0]); } catch (e) { u = null; }
            if (!u) return { refs, unreadable: m[0] };
            if (!seen.has(u)) { seen.add(u); refs.push(u); }
            pos = m.index + m[0].length;
        }
        return { refs, unreadable: "" };
    }

    // The references a typed editor field names, as the markdown links a note
    // states them with. "" when the field is empty, and null when anything in
    // it is not a reference — typing "Rom" must never wipe the note's passage.
    refLinksArrayForField(value) {
        if (!String(value == null ? "" : value).trim()) return [];
        const parsed = this.parseInputRefs(value);
        if (parsed.unreadable || !parsed.refs.length) return null;
        return parsed.refs.map(r => this.refMarkdown(r));
    }

    refLinksForField(value) {
        const links = this.refLinksArrayForField(value);
        return links ? links.join(" ") : null;
    }

    // A reference field rebuilt from what was typed keeps the #h fragment a
    // link for the same reference already carried: rewriting the field must
    // not wipe the words picked out on the passage. Accepts one link, a
    // string of links or an array of them; links for a reference that had no
    // highlight (or is new) are left exactly as written.
    keepHighlightOnLinks(next, prevLinks) {
        const prev = new Map();
        for (const md of prevLinks || []) {
            for (const r of refsInLine(md)) {
                if (!r.hl) continue;
                const key = stripHighlightFragment(r.url);
                if (key && !prev.has(key)) prev.set(key, r.url);
            }
        }
        if (!prev.size) return next;
        const one = (md) => String(md == null ? "" : md).replace(
            /\[([^\]]+)\]\(([^)]*reference=[^)]*)\)/g,
            (whole, text, url) => {
                const keep = prev.get(stripHighlightFragment(url.trim()));
                return keep ? `[${withHighlightStar(text, true)}](${keep})` : whole;
            }
        );
        return Array.isArray(next) ? next.map(one) : one(next);
    }

    // "Untitled.md", "Untitled 1.md", … the same naming Obsidian uses when a
    // new note is created without a name.
    uniqueUntitledPath(folderPath) {
        const dir = (folderPath || "").replace(/\/+$/, "");
        const exists = (name) => !!this.app.vault.getAbstractFileByPath(dir ? `${dir}/${name}` : name);
        let name = "Untitled.md";
        if (!exists(name)) return dir ? `${dir}/${name}` : name;
        for (let i = 1; i < 10000; i++) {
            name = `Untitled ${i}.md`;
            if (!exists(name)) return dir ? `${dir}/${name}` : name;
        }
        return dir ? `${dir}/Untitled ${Date.now()}.md` : `Untitled ${Date.now()}.md`;
    }

    // The note a template setting points at. The setting holds a vault path,
    // but a path typed by hand may have no ".md", a leading slash, Windows
    // slashes, different case, or only the note's name — all of which are
    // still that note, so each is tried before giving up.
    templateFileFor(path) {
        const raw = String(path == null ? "" : path).trim().replace(/^["']|["']$/g, "")
            .replace(/\\/g, "/").replace(/^\.?\/+/, "").replace(/\/+$/, "");
        if (!raw) return null;
        const vault = this.app.vault;
        const isMd = (f) => !!f && (f.extension === "md" || /\.md$/i.test(f.path || ""));
        const name = raw.replace(/\.md$/i, "");
        for (const t of [raw, name + ".md"]) {
            const f = vault.getAbstractFileByPath(t);
            if (isMd(f) && !isDraftFilePath(f.path)) return f;
        }
        const files = typeof vault.getMarkdownFiles === "function" ? vault.getMarkdownFiles() : [];
        const low = name.toLowerCase();
        let hit = files.find(f => f.path.toLowerCase() === low + ".md");
        if (hit) return hit;
        // Typed without its folder: a path that ends with what was typed,
        // then the name alone — when the name is unique, that note.
        hit = files.find(f => f.path.toLowerCase().endsWith("/" + low + ".md"));
        if (hit) return hit;
        const base = low.split("/").pop();
        const byName = files.filter(f => f.basename.toLowerCase() === base);
        if (byName.length === 1) return byName[0];
        return files.find(f => f.basename.toLowerCase() === base) || null;
    }

    // The date and time formats {{date}} and {{time}} in a template are
    // written with. The date format comes from this plugin's own setting
    // when it is set (DD/MM/YYYY by default), then from the core Templates
    // plugin's format when that is enabled, and Obsidian's defaults last.
    templateDateFormats() {
        let dateFormat = "";
        let timeFormat = "";
        try {
            const own = this.settings && typeof this.settings.templateDateFormat === "string"
                ? this.settings.templateDateFormat.trim() : "";
            if (own) dateFormat = own;
        } catch (e) { /* fall through */ }
        try {
            const core = this.app.internalPlugins && typeof this.app.internalPlugins.getPluginById === "function"
                ? this.app.internalPlugins.getPluginById("templates") : null;
            const options = (core && core.instance && (core.instance.options || core.instance.data)) || null;
            if (options) {
                if (!dateFormat && typeof options.dateFormat === "string" && options.dateFormat.trim()) {
                    dateFormat = options.dateFormat.trim();
                }
                if (typeof options.timeFormat === "string") timeFormat = options.timeFormat;
            }
        } catch (e) { /* use the defaults */ }
        return {
            dateFormat: dateFormat.trim() || TEMPLATE_DATE_DEFAULT,
            timeFormat: timeFormat.trim() || TEMPLATE_TIME_DEFAULT,
        };
    }

    // Add a note for the given canonical references into one of the configured
    // folders, or into a list note.
    //
    // dest.kind === "folder": a new note is created from that folder's
    // template. Nothing is written except the reference, and only when the
    // folder treats first-line references as its main passage.
    // dest.kind === "list": the reference becomes a new section, inserted
    // between the existing ones in reference order.
    async addNote(refs, dest, body, opts = {}) {
        const track = opts.track || null;
        const list = (refs || []).filter(Boolean);
        const title = String(opts.title == null ? "" : opts.title).trim();
        let sourceText = String(opts.source == null ? "" : opts.source).trim();
        // A section filed into a list starts with that list's default source,
        // unless the caller supplied one. The editor still shows it, so the
        // writer can change it before saving.
        if (!sourceText && dest && dest.kind === "list" && dest.file) {
            const base = String(dest.file).split("/").pop().replace(/\.md$/i, "");
            const preset = (this.settings.listDefaultSources || {})[base];
            if (preset) sourceText = String(preset).trim();
        }
        // A section with no verse is legal: it needs a title to be a heading.
        // A note with nothing at all is legal too when the caller said so — an
        // unanchored note, written to hold nothing but its own words.
        if (!list.length && !title && !sourceText && !opts.allowUnanchored) {
            new Notice("No reference selected.");
            return null;
        }
        // A list note is a section of a file, and a section is found by its
        // reference or by its title. With neither there is nothing to sort it
        // by and nothing to recognise it by, so it is not made at all.
        // A folder note is its own file and can stand on nothing but its text.
        if (dest && dest.kind === "list" && !list.length && !title) {
            new Notice("A list note needs a reference or a title.");
            return null;
        }
        const primary = list[0] || "";
        // A highlight (#h) rides on the link of the reference it was picked
        // from: highlightByRef maps each reference to its own groups, and the
        // older single highlightGroups applies to highlightRef (or to every
        // link when no reference is named).
        const groupsFor = (r) => {
            if (opts.highlightByRef && opts.highlightByRef[r]) return opts.highlightByRef[r];
            if (opts.highlightGroups && (!opts.highlightRef || opts.highlightRef === r)) return opts.highlightGroups;
            return null;
        };
        const links = list.map(r => this.refMarkdown(r, groupsFor(r)));
        const firstLine = links.join(" ");
        // A list section is a level-1 heading: its reference(s), then its
        // title, then "| source". An unanchored section still needs a heading
        // with a word in it, or nothing would find it as a section; the title
        // field in the editor then renames it.
        const headingTitle = title || (list.length ? "" : "Untitled");
        const canon = primary ? canonSpanOfRef(primary) : null;

        // Whatever the user typed in the editor, placed after the heading
        // rather than pushed into the heading itself.
        const typed = String(body || "").replace(/\s+$/, "");
        // A list's template is the text a new section's body starts with. The
        // heading stays the section's own — the template fills the text under
        // it and nothing else — and its date placeholders are filled in here,
        // once, so the section keeps the date it was made.
        let listTemplateText = "";
        if (dest && dest.kind === "list" && dest.file) {
            const listName = String(dest.file).split("/").pop().replace(/\.md$/i, "");
            const tplPath = (this.settings.listTemplates || {})[listName];
            if (tplPath) {
                const tf = this.templateFileFor(tplPath);
                if (tf) {
                    try { listTemplateText = listTemplateBody(await this.app.vault.read(tf)); }
                    catch (e) { listTemplateText = ""; }
                    if (listTemplateText) {
                        listTemplateText = expandDatePlaceholders(listTemplateText, this.templateDateFormats());
                    }
                }
            }
        }
        const withBody = (head) => {
            const bodyText = [listTemplateText, typed].filter(Boolean).join("\n\n");
            return bodyText ? head + "\n\n" + bodyText : head;
        };

        if (dest && dest.kind === "list") {
            const heading = sectionHeadingLine(links, headingTitle, sourceText);
            const folder = this.normaliseFolderPath(this.settings.noteTypesFolder);
            if (dest.file) {
                const f = this.app.vault.getAbstractFileByPath(dest.file);
                if (!f) { new Notice("That list note no longer exists."); return null; }
                const text = await this.app.vault.read(f);
                const report = {};
                await this.app.vault.modify(f, insertListSection(text, withBody(heading), canon, report));
                // Cancel puts the file back exactly as it was: the inserted
                // section is the only change, so the original bytes undo it.
                if (track) {
                    track.undo = { kind: "list", path: f.path, before: text };
                    track.sectionIndex = report.index;
                }
                return f.path;
            }
            // A new list note: the section is its first section.
            if (!folder) { new Notice("Pick a Bible notes folder first."); return null; }
            const path = this.uniqueUntitledPath(folder);
            const created = await this.app.vault.create(path, withBody(heading) + "\n");
            if (track) { track.undo = { kind: "new", path: created.path }; track.sectionIndex = 0; }
            return created.path;
        }

        const folderPath = (dest && dest.path) || "";
        const fs = this.folderSettingsForDir(folderPath);
        const refPlacement = placementOf(fs.refPlacement, DEFAULT_REF_PLACEMENT);
        const srcPlacement = placementOf(fs.srcPlacement, DEFAULT_SRC_PLACEMENT);
        let content = "";
        if (fs.template) {
            const tf = this.templateFileFor(fs.template);
            if (tf) { try { content = await this.app.vault.read(tf); } catch (e) { content = ""; } }
            // {{date}} / {{time}} in the template are filled in at creation,
            // once: the note keeps the date it was made.
            if (content) content = expandDatePlaceholders(content, this.templateDateFormats());
        }
        content = applyNotePlacements(content, {
            refPlacement,
            srcPlacement,
            refLines: links,
            refValues: list.map(r => this.canonToDisplayRef(r)),
            source: sourceText,
        });
        // Editing a brand-new note: the reference has to be in the file, or
        // there is no link to scroll to and nothing for a bar to point at. A
        // folder set to None has no main passage, so nothing is forced in.
        if (opts.ensureLink && refPlacement !== "none" && !content.includes(firstLine)) {
            content = (content.trim() ? content.replace(/\s+$/, "") + "\n\n" : "") + firstLine + "\n";
        }
        if (typed) content = content.replace(/\s+$/, "") + (content.trim() ? "\n\n" : "") + typed + "\n";
        const path = this.uniqueUntitledPath(folderPath);
        const created = await this.app.vault.create(path, content);
        if (track) track.undo = { kind: "new", path: created.path };
        return created.path;
    }

    // Split a note into the part above its reference link, the text under
    // that link (the only part the writer edits), and the rest of the file.
    // A list note's other sections live after the link, so the split is by
    // section, not by "everything to the end".
    // The part of a file that belongs to one reference's section, found by
    // the reference itself. A link written by hand — "[Numbers 22.22](…)",
    // or an old link whose text no longer matches — still finds its section,
    // because a section is identified by where its reference starts, not by
    // the text of its link. Returns null when no section matches, so a caller
    // never mistakes "not found" for "the whole file".
    noteSectionParts(text, canon, preferIndex) {
        const doc = String(text == null ? "" : text);
        const lines = doc.split(/\r?\n/);
        const sections = listSectionStarts(doc);
        const target = canonBounds(canon || "");
        let idx = -1;
        // A section the caller just wrote is addressed by its position: two
        // sections can share a reference, and the first match would then be
        // someone else's note.
        if (typeof preferIndex === "number" && preferIndex >= 0 && preferIndex < sections.length) {
            idx = preferIndex;
        }
        if (idx < 0 && target) {
            // A chapter reference and its first verse are written differently
            // ("Numbers.21" vs "Numbers.21.1"), and canonBounds gives their
            // starts one apart. An exact comparison therefore missed the
            // section and the editor opened with its fields blank.
            for (let i = 0; i < sections.length; i++) {
                const c = sections[i].canon;
                if (c && Math.abs(c.start - target.start) <= 1) { idx = i; break; }
            }
        }
        if (idx < 0 && canon) {
            const mark = this.refMarkdown(canon);
            const at = mark ? lines.findIndex(l => l.includes(mark)) : -1;
            if (at >= 0) idx = sections.findIndex(s => s.line === at);
        }
        // A section with no verse has no reference to find it by, so it is
        // addressed by its title instead.
        if (idx < 0 && canon) {
            const want = String(canon).trim();
            idx = sections.findIndex(s => !s.hasRef && s.title === want);
        }
        if (idx < 0) return null;
        const section = sections[idx];
        const linkIdx = section.line;
        const endIdx = idx + 1 < sections.length ? sections[idx + 1].line : lines.length;
        return {
            index: idx, count: sections.length, section,
            parts: this.bodyPartsAt(lines, linkIdx, endIdx),
        };
    }

    // The text under one line, up to the next section: blank lines either side
    // are counted rather than trimmed away, so writing the file back keeps a
    // list note's separators exactly as wide as they were.
    bodyPartsAt(lines, linkIdx, endIdx) {
        const bodyLines = lines.slice(linkIdx + 1, endIdx);
        let trail = 0;
        while (trail < bodyLines.length && !bodyLines[bodyLines.length - 1 - trail].trim()) trail++;
        const core = bodyLines.slice(0, bodyLines.length - trail);
        let lead = 0;
        while (lead < core.length && !core[lead].trim()) lead++;
        return {
            lines, linkIdx, endIdx, lead, trail,
            body: core.slice(lead).join("\n")
        };
    }

    noteBodyParts(text, linkMd) {
        const doc = String(text == null ? "" : text);
        const lines = doc.split(/\r?\n/);
        const linkIdx = linkMd ? lines.findIndex(l => l.includes(linkMd)) : -1;
        if (linkIdx < 0) {
            const only = doc.split(/\r?\n/);
            while (only.length && !only[0].trim()) only.shift();
            while (only.length && !only[only.length - 1].trim()) only.pop();
            return { lines, linkIdx: -1, endIdx: lines.length, lead: 0, trail: 0, body: only.join("\n") };
        }
        let endIdx = lines.length;
        for (const s of listSectionStarts(doc)) {
            if (s.line > linkIdx) { endIdx = s.line; break; }
        }
        const bodyLines = lines.slice(linkIdx + 1, endIdx);
        let trail = 0;
        while (trail < bodyLines.length && !bodyLines[bodyLines.length - 1 - trail].trim()) trail++;
        const core = bodyLines.slice(0, bodyLines.length - trail);
        let lead = 0;
        while (lead < core.length && !core[lead].trim()) lead++;
        return {
            lines, linkIdx, endIdx, lead, trail,
            body: core.slice(lead).join("\n")
        };
    }

    // Delete a note outright: the section goes, link line and all, so the bar
    // disappears with it. An ordinary note that keeps no reference sections is
    // emptied instead — there is no section to remove.
    async deleteNoteFor(path, canon, title) {
        const f = this.app.vault.getAbstractFileByPath(path);
        if (!f) { new Notice("The note could not be found."); return false; }
        // A note in a folder category IS the segment, so deleting the segment
        // deletes the note. Emptying the file would leave a note with no bars
        // and nothing to edit.
        const fs = this.folderSettingsFor(path);
        if (fs.folder && !fs.isList) {
            try {
                if (this.app.fileManager && this.app.fileManager.trashFile) await this.app.fileManager.trashFile(f);
                else await this.app.vault.delete(f);
            } catch (e) {
                new Notice("Could not delete the note: " + (e && e.message ? e.message : e));
                return false;
            }
            this.forgetNoteText(path);
            this.refreshNoteDots();
            return true;
        }
        const text = await this.app.vault.read(f);
        // A section with no verse has no reference to be addressed by, so its
        // title is the address. Without it the delete fell through to the
        // whole-file branch and emptied a section it had never found.
        const address = canon || title || "";
        const found = address ? this.noteSectionParts(text, address) : null;
        if (found) {
            const next = removeListSection(text, found.index);
            await this.app.vault.modify(f, next == null ? text : next);
        } else {
            const parts = this.noteBodyParts(text, canon ? this.refMarkdown(canon) : "");
            await this.app.vault.modify(f, this.noteTextWithBody(parts, ""));
        }
        // The scan must read the file as it is now, not a cached copy.
        this.forgetNoteText(path);
        this.refreshNoteDots();
        return true;
    }

    // The note again, with the text under the link replaced. Everything else
    // is written back line for line, so a list note's other sections are not
    // touched and its separators keep their exact width.
    noteTextWithBody(parts, body, headingLine) {
        if (!parts || parts.linkIdx < 0) return String(body == null ? "" : body);
        const bodyLines = String(body == null ? "" : body).split(/\r?\n/);
        while (bodyLines.length && !bodyLines[0].trim()) bodyLines.shift();
        while (bodyLines.length && !bodyLines[bodyLines.length - 1].trim()) bodyLines.pop();
        const out = parts.lines.slice(0, parts.linkIdx + 1);
        // The heading carries the title and source, so a save may rewrite it.
        if (headingLine != null) out[out.length - 1] = String(headingLine);
        // The blank lines the section already had on either side of its text
        // are put back exactly, so a list note's separators keep their width.
        // A section that had no text yet gets one blank line, so the prose does
        // not sit tight under its heading.
        if (bodyLines.length && !parts.lead) out.push("");
        for (let i = 0; i < parts.lead; i++) out.push("");
        if (bodyLines.length) out.push(...bodyLines);
        for (let i = 0; i < parts.trail; i++) out.push("");
        out.push(...parts.lines.slice(parts.endIdx));
        return out.join("\n");
    }

    // A throwaway note holding just the text being written, so the popout's
    // editor is Obsidian's own without the link, the frontmatter or the
    // neighbouring sections sitting in it.
    async createDraftFile(noteFile, body) {
        const folder = noteFile && noteFile.parent ? noteFile.parent.path : "";
        const dir = folder === "/" ? "" : folder;
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
        const at = (name) => (dir ? `${dir}/${name}` : name);
        let path = at(`Note draft ${stamp}.md`);
        for (let i = 1; this.app.vault.getAbstractFileByPath(path) && i < 500; i++) {
            path = at(`Note draft ${stamp} ${i}.md`);
        }
        const f = await this.app.vault.create(path, String(body || ""));
        return f ? f.path : null;
    }

    // Drafts left behind by a crash or a force-quit would pile up, so they are
    // cleared at load. The name is specific enough that nothing else matches.
    sweepDraftFiles() {
        try {
            const stale = this.app.vault.getFiles().filter(f => isDraftFilePath(f.path));
            for (const f of stale) this.app.vault.delete(f, true).catch(() => {});
        } catch (e) { /* housekeeping only */ }
    }

    // Open a popout window holding only the text under the reference: the
    // passage above it, the editable note beneath it, Cancel / Add note at the
    // bottom. The editor is a real MarkdownView, so links, embeds, pictures and
    // hover all behave exactly as they do in a normal note.
    async openNoteEditorPopout({ path, undo, canons, mode, sectionTitle, sectionIndex }) {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!file) { new Notice("The note could not be opened."); return; }
        this.rememberLastNote(path);
        // Editing an existing note writes over its text; adding one starts
        // from an empty draft. Only the notice differs.
        const editing = mode === "edit";

        // A section with no verse is addressed by its title, not a reference.
        const canon = (canons || [])[0] || "";
        const address = canon || sectionTitle || "";
        const text = await this.app.vault.read(file);
        // The section this reference belongs to — for a list note, only its own
        // text. If the file holds sections but none is this reference's, the
        // window refuses to open rather than editing the whole file: writing
        // the draft back over the lot would take the other notes with it.
        const found = (typeof sectionIndex === "number")
            ? this.noteSectionParts(text, "", sectionIndex)
            : (address ? this.noteSectionParts(text, address) : null);
        const parts = found ? found.parts : this.noteBodyParts(text, "");
        const section = found ? found.section : null;
        if (address && !found && listSectionStarts(text).length) {
            new Notice("Could not find that note's section in " + path + ".");
            return;
        }
        // The heading's own title and source, to start the fields with.
        // A note with no section heading — a folder-category note built from a
        // template, say — is titled by the note itself and states its source
        // on its own line, so those are the starting values instead.
        // A note in a folder category is one segment of that category, whether
        // it is being written for the first time or edited afterwards. Its
        // whole file is shown — passage and source lines included, tinted — so
        // the two windows behave the same. Below a level-1 heading only a list
        // note's own section is edited, never its neighbours.
        const noteFolder = this.folderSettingsFor(path);
        const isFolderNote = !!(noteFolder.folder && !noteFolder.isList);
        const hasHeading = !isFolderNote && !!(section && SECTION_HEADING_RE.test(String(section.heading || "")));
        const startTitle = hasHeading
            ? section.title
            : noteTitleOf(file, text);
        const startSource = hasHeading
            ? section.source
            : folderSourceOf(text, noteFolder);
        // The links the heading carries, as markdown, ready to be rebuilt.
        // Written to again when a highlight is put on (or taken off) the
        // passage from the passage panel, so `let`.
        let headingLinks = section && section.refs && section.refs.length
            ? section.refs.map(r => `([${r.refText}](${r.refRaw}))`)
            : (canons || []).map(c => this.refMarkdown(c));

        // The real note stays exactly as it is until the note is saved; the
        // window edits a copy. A list note's link and neighbours are therefore
        // never at risk, and nothing re-scans mid-edit.
        const draftBody = isFolderNote ? String(text == null ? "" : text) : parts.body;
        const draftPath = await this.createDraftFile(file, draftBody);
        if (!draftPath) { new Notice("Could not open a draft for the note."); return; }
        const draftFile = this.app.vault.getAbstractFileByPath(draftPath);

        // A popout window of its own, half the screen's width and height, so
        // the note sits beside the text you are reading instead of covering
        // it. Moving the tab into the main window docks it; see finish().
        //
        // The list or folder category this note belongs to may instead ask for
        // an ordinary tab: then no window is opened and none is sized.
        const openMode = this.noteOpenModeFor(path);
        const wantsWindow = openMode !== "tab";
        let leaf = null;
        // The window is created at Obsidian's default size and the note paints
        // into it immediately, so shrinking it afterwards reads as a large
        // window snapping small. The size is applied on the window-open event,
        // before the file is loaded into it, and its contents stay hidden
        // until the size is right.
        let popWinRef = null;
        const sizePopout = (win) => {
            if (!win || win === window) return;
            popWinRef = win;
            try {
                const sw = (win.screen && win.screen.availWidth) || 1200;
                const sh = (win.screen && win.screen.availHeight) || 800;
                const w = Math.max(520, Math.round(sw / 2));
                const h = Math.max(420, Math.round(sh / 2));
                const reveal = () => {
                    try { win.document.documentElement.style.visibility = ""; } catch (e) { /* gone */ }
                };
                try { win.document.documentElement.style.visibility = "hidden"; } catch (e) { /* gone */ }
                win.resizeTo(w, h);
                win.moveTo(Math.round((sw - w) / 2), Math.round((sh - h) / 2));
                win.addEventListener("load", reveal, { once: true });
                setTimeout(reveal, 400);
            } catch (e) { /* a fixed-size manager still opens it usable */ }
        };
        const windowOpenRef = wantsWindow ? this.app.workspace.on("window-open", (win) => sizePopout(win)) : null;
        // Resizing a window after it exists can still show one frame at the
        // old size. Obsidian builds popouts with window.open, so the size is
        // given at creation instead: the window is born at half-screen and
        // never has a larger size to flash through. Restored immediately, so
        // nothing else in Obsidian is affected.
        const realOpen = window.open;
        let patchedOpen = null;
        if (wantsWindow) try {
            patchedOpen = window.open = function (url, name, features) {
                let extra = "";
                try {
                    const sw = window.screen && window.screen.availWidth ? window.screen.availWidth : 1200;
                    const sh = window.screen && window.screen.availHeight ? window.screen.availHeight : 800;
                    const w = Math.max(520, Math.round(sw / 2));
                    const h = Math.max(420, Math.round(sh / 2));
                    const x = Math.round((sw - w) / 2);
                    const y = Math.round((sh - h) / 2);
                    extra = `,width=${w},height=${h},left=${x},top=${y}`;
                } catch (e) { extra = ""; }
                const win = realOpen.call(window, url, name, (features ? features + "," : "") + "popup=yes" + extra);
                try { sizePopout(win); } catch (e) { /* sized already */ }
                return win;
            };
        } catch (e) { patchedOpen = null; }
        try {
            // A tab is an ordinary tab in the main window: no window to size,
            // nothing to move. A popout gets a leaf of its own window.
            leaf = wantsWindow ? this.app.workspace.getLeaf("window") : this.app.workspace.getLeaf("tab");
            if (!leaf || !leaf.openFile) leaf = this.app.workspace.getLeaf(true);
        } catch (e) {
            leaf = this.app.workspace.getLeaf(true);
        } finally {
            if (patchedOpen) { try { window.open = realOpen; } catch (e) { /* already */ } }
        }
        if (!leaf) { await this.removeDraft(draftPath); new Notice("Could not open a window for the note."); return; }
        await leaf.openFile(draftFile);

        const view = leaf.view;
        // `let`, not `const`: the tab can be moved to another window, and
        // Obsidian then gives the leaf a fresh container element. Everything
        // this window paints is re-installed into whatever container the leaf
        // has now — see mountUI, which is what makes a docked editor still the
        // same editor.
        let root = view && view.containerEl;
        // The window this editor was born in. If the tab is moved to the main
        // window later, the leaf's document stops being this one.
        const popWin = root && root.ownerDocument ? root.ownerDocument.defaultView : null;
        // window-open may not fire on every version, so size it here too.
        if (popWin !== popWinRef) sizePopout(popWin);
        try { this.app.workspace.offref(windowOpenRef); } catch (e) { /* once */ }
        if (!root) { await this.removeDraft(draftPath); return; }

        try {
            if (view.getMode && view.getMode() !== "source" && view.setState) {
                const state = view.getState ? view.getState() : {};
                await view.setState(Object.assign({}, state, { file: draftPath, mode: "source", source: false }));
            }
        } catch (e) { /* already in edit mode on most setups */ }
        // A popout has its own document: every element must be made with it.
        const doc = root.ownerDocument;

        // The draft's own chrome (breadcrumbs, inline title) is not part of
        // the note, so it is hidden: passage, text, buttons, nothing else.
        // Scoped to this leaf, since the tab shares the window's stylesheet.
        const chromeClass = "step-note-editor";
        root.classList.add(chromeClass);
        const chrome = doc.createElement("style");
        chrome.textContent = "." + chromeClass + " .view-header,." + chromeClass +
            " .inline-title,." + chromeClass + " .view-content > .markdown-preview-view > .mod-header{display:none!important;}";
        doc.head.appendChild(chrome);

        root.style.display = "flex";
        root.style.flexDirection = "column";
        root.style.height = "100%";

        let content = view.contentEl || root;
        content.style.flex = "1 1 auto";
        content.style.minHeight = "0";

        // ---- the passage -------------------------------------------------
        // The colour of this note's own bar: the same value the scan puts on
        // the bar (folderSettingsFor(path).colour, else the plain note
        // colour) and the same one the Add note tab paints its destination
        // dot with. Bars are drawn solid, so this is solid too.
        //
        // The colour is a variable on the editor's root, not a value baked
        // into every style string. A list or folder colour changed in the
        // settings pane then repaints an open editor by updating two
        // properties, with nothing rebuilt and no text touched.
        const BAR_BG = "var(--step-bar-colour)";
        const BAR_INK = "var(--step-bar-ink)";
        const BAR_INK_SOFT = "color-mix(in srgb, var(--step-bar-ink) 35%, transparent)";
        const currentBarColour = () => this.folderSettingsFor(path).colour || FALLBACK_BAR_COLOUR;

        const head = doc.createElement("div");
        // The passage's verses are optional: where this note's list or folder
        // says not to show them, the panel is built but never hung in the
        // editor and never filled, so the window opens straight onto its bar
        // and the note. The setting is re-read live below, so changing it for
        // this list or folder empties an open editor.
        let showPassage = this.noteShowPassageFor(path);
        // The passage sits on the note's own surface with no outline of its
        // own. Only the verse text scrolls: the reference row and its arrow
        // stay put.
        head.style.cssText = "flex:0 0 auto;padding:9px 12px;box-sizing:border-box;" +
            "margin:6px 10px 0;" +
            "border:1px solid var(--background-modifier-border);border-radius:4px;" +
            "background:var(--background-primary);" +
            "color:var(--text-normal);max-height:34vh;" +
            "display:flex;flex-direction:column;min-height:0;";
        const headRow = doc.createElement("div");
        headRow.style.cssText = "display:flex;align-items:center;gap:6px;flex:0 0 auto;";
        const heading = doc.createElement("div");
        heading.style.cssText = "font-weight:600;margin-bottom:5px;font-size:13.5px;flex:0 1 auto;min-width:0;";
        heading.textContent = (canons || []).map(c => this.canonToDisplayRef(c)).join(", ")
            || String(startTitle || "").trim();
        // The only thing allowed to scroll.
        const verseScroll = doc.createElement("div");
        verseScroll.style.cssText = "flex:1 1 auto;min-height:0;overflow:auto;";
        const verseBox = doc.createElement("div");
        // user-select: text — Obsidian turns selection off on body, and this
        // text is selected to be highlighted (the button below it).
        verseBox.style.cssText = "font-size:13px;line-height:1.55;user-select:text;-webkit-user-select:text;";
        verseBox.textContent = "Loading passage\u2026";

        // Collapse the passage to its reference alone, leaving the editor more
        // room. A bare arrow, outside the scrolling area so it never slides
        // away with the text. The choice is remembered for this session.
        const collapseBtn = doc.createElement("button");
        collapseBtn.type = "button";
        collapseBtn.style.cssText = "flex:0 0 auto;width:22px;height:22px;margin-bottom:5px;padding:0;" +
            "font-size:11px;line-height:20px;cursor:pointer;border-radius:4px;" +
            "border:1px solid var(--background-modifier-border);" +
            "background:var(--background-primary);color:var(--text-muted);";
        let collapsed = !!this.noteEditorVerseCollapsed;
        const applyCollapsed = () => {
            verseScroll.style.display = collapsed ? "none" : "";
            head.style.maxHeight = collapsed ? "none" : "34vh";
            collapseBtn.textContent = collapsed ? "\u25b8" : "\u25be";
            collapseBtn.title = collapsed ? "Show the passage text" : "Show only the reference";
        };
        collapseBtn.addEventListener("click", (ev) => {
            ev.preventDefault();
            collapsed = !collapsed;
            this.noteEditorVerseCollapsed = collapsed;
            applyCollapsed();
        });

        headRow.appendChild(heading);
        headRow.appendChild(collapseBtn);
        head.appendChild(headRow);
        verseScroll.appendChild(verseBox);
        head.appendChild(verseScroll);
        applyCollapsed();

        // ---- highlighting the passage ------------------------------------
        // Selecting words in the passage text records them on the passage's
        // link straight away (the #h fragment) — the same behaviour as the
        // link popout, with no button to click. Overlapping marks coalesce,
        // and clicking a marked block takes those words off the link again.
        // This is the reader's own choice, separate from the list's or
        // folder's "Granular selection" setting, which only governs what
        // selecting text in STEP records.
        let passageSelHandler = null;
        let passageApplyTimer = null;
        let passageBusy = false;
        let passageJustApplied = false;

        const liveEditor = () => { try { return (leaf.view && leaf.view.editor) || null; } catch (e) { return null; } };
        // The passage URL a canon is written as, without its #h fragment.
        const passageTarget = (canon) => stripHighlightFragment(this.urlRef_url(canon) || "");
        // The highlight the note's passage link carries now.
        const specForCanon = (canon) => {
            const target = passageTarget(canon);
            if (!target) return null;
            const urls = [];
            if (isFolderNote) {
                const ed = liveEditor();
                const t = ed && typeof ed.getValue === "function" ? ed.getValue() : draftBody;
                for (const r of folderMainRefs(t, liveFolder())) urls.push(r.url);
            } else {
                for (const md of headingLinks) for (const r of refsInLine(md)) urls.push(r.url);
            }
            for (const u of urls) {
                if (stripHighlightFragment(u) !== target) continue;
                const spec = parseHighlightSpec(u);
                if (spec) return spec;
            }
            return null;
        };
        const passageVersion = () => (this.settings.localVersions || [])[0] || "";
        // The heading names the passage's references; one carrying a
        // highlight says so with a trailing "*", the same mark its link has.
        const refreshHeading = () => {
            try {
                const text = (canons || []).map(c => {
                    const spec = specForCanon(c);
                    return withHighlightStar(this.canonToDisplayRef(c), !!(spec && spec.length));
                }).join(", ");
                heading.textContent = text || String(startTitle || "").trim();
            } catch (e) { /* heading stays as it was */ }
        };
        // Put `groups` — the whole #h spec, possibly empty — on the passage's
        // link: its fragment and its "*" both follow. `groupsOf` is the groups
        // to use, or a function given each link's own URL (to merge into what
        // that link already carries).
        const writePassageGroups = (canon, groupsOf) => {
            const target = passageTarget(canon);
            if (!target) return false;
            const groupsFor = (u) => (typeof groupsOf === "function" ? groupsOf(u) : groupsOf);
            if (isFolderNote) {
                // The link lives in the note text: rewrite it in the editor.
                const ed = liveEditor();
                if (!ed || typeof ed.getValue !== "function" || typeof ed.replaceRange !== "function"
                    || typeof ed.offsetToPos !== "function") return false;
                const edits = this.highlightedLinkEdits(
                    ed.getValue(),
                    (u) => stripHighlightFragment(String(u).trim()) === target,
                    (u) => groupsFor(u)
                );
                if (!edits.length) return false;
                for (const e of edits.reverse()) {
                    try {
                        ed.replaceRange(e.to, ed.offsetToPos(e.start), ed.offsetToPos(e.end));
                    } catch (err) { /* leave it */ }
                }
                return true;
            }
            // A list section: its heading links, which the save rebuilds from.
            let changed = false;
            headingLinks = headingLinks.map(md => {
                const rs = refsInLine(md);
                if (!rs.length) return md;
                const r = rs[0];
                if (stripHighlightFragment(r.url) !== target) return md;
                const groups = groupsFor(r.url) || [];
                const next = withHighlightSpec(r.url, groups);
                const label = withHighlightStar(r.text, groups.length > 0);
                if (next === r.url && label === r.text) return md;
                changed = true;
                return `([${label}](${next}))`;
            });
            return changed;
        };
        // Put the words selected on the passage's link, keeping any highlight
        // this version already has elsewhere in it.
        const writePassageHighlight = (canon, version, ranges) => {
            return writePassageGroups(canon, (u) => mergeHighlightGroups(
                parseHighlightSpec(u) || [], version, ranges));
        };
        const passageCanon = () => (canons || [])[0];
        const clearPassageSelection = () => {
            try {
                const win = doc.defaultView || window;
                const sel = win.getSelection && win.getSelection();
                if (sel && sel.removeAllRanges) sel.removeAllRanges();
            } catch (e) { /* no selection left */ }
        };
        // Re-fill the passage from the link as it now reads, so the marked
        // words are the highlight itself rather than the selection's wash.
        const afterPassageChange = async () => {
            clearPassageSelection();
            // A click follows the mouseup that made a selection; it must not
            // be read as a click on the marked block just made.
            passageJustApplied = true;
            setTimeout(() => { passageJustApplied = false; }, 600);
            try { await fillPassage(); } catch (e) { /* text stays as it was */ }
        };
        // The words chosen in the passage are recorded once the selection
        // settles.
        const applyPassageSelection = async () => {
            if (finished || passageBusy) return;
            const ranges = highlightSelectionRanges(verseBox);
            if (!ranges) return;
            const canon = passageCanon();
            if (!canon) return;
            passageBusy = true;
            try {
                if (!writePassageHighlight(canon, passageVersion(), ranges)) return;
                await afterPassageChange();
            } finally { passageBusy = false; }
        };
        passageSelHandler = () => {
            if (finished) return;
            if (passageApplyTimer) { clearTimeout(passageApplyTimer); passageApplyTimer = null; }
            if (highlightSelectionRanges(verseBox)) {
                passageApplyTimer = setTimeout(() => { passageApplyTimer = null; applyPassageSelection(); }, 350);
            }
        };
        doc.addEventListener("selectionchange", passageSelHandler);
        // Releasing the mouse in the passage ends the selection: record it now
        // rather than after the debounce.
        verseBox.addEventListener("mouseup", () => setTimeout(() => {
            if (finished || passageBusy) return;
            if (passageApplyTimer) { clearTimeout(passageApplyTimer); passageApplyTimer = null; }
            applyPassageSelection();
        }, 0));
        // A click on a marked block takes those words off the link again.
        verseBox.addEventListener("mousedown", () => { passageJustApplied = false; });
        verseBox.addEventListener("click", async (ev) => {
            const span = ev.target && ev.target.closest ? ev.target.closest(".step-hl-word") : null;
            if (!span || !verseBox.contains(span)) return;
            ev.preventDefault();
            ev.stopPropagation();
            if (passageJustApplied) { passageJustApplied = false; return; }
            if (passageBusy || finished) return;
            const a = parseInt(span.getAttribute("data-hl-a"), 10);
            const b = parseInt(span.getAttribute("data-hl-b"), 10);
            if (!(a > 0) || !(b >= a)) return;
            const canon = passageCanon();
            if (!canon) return;
            passageBusy = true;
            try {
                const ok = writePassageGroups(canon, (u) => removeHighlightWords(
                    parseHighlightSpec(u) || [], a, b));
                if (!ok) return;
                await afterPassageChange();
            } finally { passageBusy = false; }
        });

        // ---- the top bar: title, source, actions --------------------------
        // The bar sits above the passage, in the note's own solid colour, and
        // carries the fields and the two buttons. Nothing is left at the
        // bottom of the tab.
        const bar = doc.createElement("div");
        bar.style.cssText = "flex:0 0 auto;display:flex;align-items:center;gap:8px;" +
            "padding:8px 10px;box-sizing:border-box;margin:8px 10px 0;" +
            "border-radius:4px;background:" + BAR_BG + ";color:" + BAR_INK + ";";
        // The fields share the bar's colour rather than punching a black hole
        // in it. Their ink is read off the bar, like the hint's, so the text
        // stays legible when a list colour is light.
        const fieldStyle = "min-width:0;box-sizing:border-box;padding:6px 8px;" +
            "font:inherit;font-size:12.5px;color:" + BAR_INK + ";" +
            "background:" + BAR_BG + ";" +
            "border:1px solid " + BAR_INK_SOFT + ";border-radius:4px;" +
            "outline:none;";
        // Placeholders are hex-inked so they follow the same rule.
        const fieldStyleEl = doc.createElement("style");
        fieldStyleEl.textContent = "." + chromeClass + " input.step-note-field::placeholder{color:" +
            BAR_INK + ";opacity:0.6;}";
        const titleInput = doc.createElement("input");
        titleInput.type = "text";
        titleInput.placeholder = "Title";
        titleInput.value = startTitle;
        titleInput.className = "step-note-field";
        titleInput.style.cssText = fieldStyle + "flex:2 1 0;";
        bar.appendChild(titleInput);
        // A folder note's passage and source are the note's own lines, and the
        // bar edits them too: typing here rewrites those lines in the note as
        // you type, and editing the text updates these fields (the one with
        // the caret is left alone, so neither side fights the other).
        let refInput = null;
        let sourceInput = null;
        let refreshFields = null;
        let syncFieldVisibility = null;
        let barRefresher = null;
        const fieldInput = (placeholder, flex) => {
            const el = doc.createElement("input");
            el.type = "text";
            el.placeholder = placeholder;
            el.className = "step-note-field";
            el.style.cssText = fieldStyle + "flex:" + flex + ";";
            bar.appendChild(el);
            return el;
        };
        // The folder's settings are read afresh every time the fields are
        // refreshed, so changing a placement in the settings pane takes effect
        // in an open editor at once — the note itself is never touched, only
        // the place its passage and source are read from.
        const liveFolder = () => {
            try {
                const now = this.folderSettingsFor(path);
                if (now && now.folder) return now;
            } catch (e) { /* fall back on the settings the window opened with */ }
            return noteFolder;
        };
        if (isFolderNote) {
            // The bar's own words: the passage and source as the note reads.
            // The full reference link, parentheses and all, is what the note
            // holds; the field shows just what it says.
            const displayRefs = (t) => folderMainRefs(t, liveFolder()).map(r => r.text).filter(Boolean).join(", ");
            const displaySrc = (t) => folderSourceOf(t, liveFolder())
                .replace(/^\[\[([^\]|]*)(?:\|[^\]]*)?\]\]$/, "$1")
                .replace(/^\[([^\]]+)\]\([^)]*\)$/, "$1")
                .trim();
            // A field exists only when the folder keeps one: a folder set to
            // None has no passage (or no source) at all, so the bar shows no
            // box for it. Both boxes are built up front and hidden, so a
            // setting changed while this window is open can bring one back in
            // its place rather than appending it after the buttons.
            refInput = fieldInput("Passage", "1 1 0");
            refInput.style.maxWidth = "30%";
            sourceInput = fieldInput("Source", "1 1 0");
            sourceInput.style.maxWidth = "26%";
            const syncFields = () => {
                const f = liveFolder();
                refInput.style.display = f.refPlacement === "none" ? "none" : "";
                sourceInput.style.display = f.srcPlacement === "none" ? "none" : "";
            };
            syncFields();
            syncFieldVisibility = syncFields;
            refInput.value = displayRefs(String(text == null ? "" : text));
            sourceInput.value = displaySrc(String(text == null ? "" : text));
            const live = () => {
                try { return (leaf.view && leaf.view.editor) || null; } catch (e) { return null; }
            };
            // Apply a rewrite to the editor's text, leaving the fields to the
            // editor-change handler that follows it.
            const rewrite = (fn) => {
                const ed = live();
                if (!ed) return;
                const cur = ed.getValue();
                let next = null;
                try { next = fn(cur); } catch (e) { next = null; }
                if (next == null || next === cur) return;
                replaceEditorText(ed, next);
            };
            refreshFields = () => {
                const ed = live();
                const docText = ed ? ed.getValue() : String(text == null ? "" : text);
                if (refInput && doc.activeElement !== refInput) refInput.value = displayRefs(docText);
                if (sourceInput && doc.activeElement !== sourceInput) sourceInput.value = displaySrc(docText);
            };
            if (refInput) {
                refInput.addEventListener("input", () => {
                    const md = this.refLinksForField(refInput.value);
                    // Nothing that reads as a reference: leave the note alone
                    // while the writer is mid-word, and put the real value back
                    // on blur.
                    if (md == null || md === "") return;
                    rewrite((cur) => {
                        // A highlight on the passage link is kept as long as
                        // the reference it was on is still there.
                        const prev = folderMainRefs(cur, liveFolder()).map(r => `([${r.text}](${r.url}))`);
                        const withHl = this.keepHighlightOnLinks(md, prev);
                        return setReferenceAtPlacement(cur, liveFolder().refPlacement, withHl);
                    });
                });
                refInput.addEventListener("blur", () => { if (refreshFields) refreshFields(); });
                attachInputLinkSuggest(refInput, this.app, path);
            }
            if (sourceInput) {
                sourceInput.addEventListener("input", () => {
                    const value = String(sourceInput.value || "").trim();
                    rewrite((cur) => setSourceAtPlacement(cur, liveFolder().srcPlacement, value));
                });
                sourceInput.addEventListener("blur", () => { if (refreshFields) refreshFields(); });
                attachInputLinkSuggest(sourceInput, this.app, path);
            }
        } else {
            // A list section's reference is its heading's, so this field is
            // written into the heading when the note is saved. An ordinary
            // note has no section heading to carry one, so it gets none.
            if (hasHeading) {
                refInput = fieldInput("Passage", "1 1 0");
                refInput.style.maxWidth = "30%";
                // The section's refs are {refText, refRaw}, the same shape
                // every other reader uses. Reading `.text` here left the field
                // blank, and a blank field became an empty heading on save.
                refInput.value = (section && section.refs && section.refs.length
                    ? section.refs.map(r => r.refText)
                    : (canons || []).map(c => this.canonToDisplayRef(c))).filter(Boolean).join(", ");
                attachInputLinkSuggest(refInput, this.app, path);
            }
            sourceInput = fieldInput("Source", "1 1 0");
            sourceInput.style.maxWidth = "26%";
            sourceInput.value = startSource;
            attachInputLinkSuggest(sourceInput, this.app, path);
        }
        // "[[" completes to a vault file here too.
        attachInputLinkSuggest(titleInput, this.app, path);

        // Two symbols rather than words: discard and save.
        const iconBtnStyle = "flex:0 0 auto;display:flex;align-items:center;justify-content:center;" +
            "width:28px;height:28px;padding:0;cursor:pointer;border-radius:4px;" +
            "border:1px solid transparent;background:transparent;color:" + BAR_INK + ";";
        const cancelBtn = doc.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.title = "Cancel";
        cancelBtn.setAttribute("aria-label", "Cancel");
        cancelBtn.style.cssText = iconBtnStyle;
        try { setIcon(cancelBtn, "lucide-x"); } catch (e) { cancelBtn.textContent = "\u00d7"; }
        const saveBtn = doc.createElement("button");
        saveBtn.type = "button";
        saveBtn.title = "Save";
        saveBtn.setAttribute("aria-label", "Save");
        saveBtn.style.cssText = iconBtnStyle;
        try { setIcon(saveBtn, "lucide-check"); } catch (e) { saveBtn.textContent = "\u2713"; }
        bar.appendChild(cancelBtn);
        bar.appendChild(saveBtn);

        // The hint sits to the right of the two symbols. Its ink is read off
        // the bar colour, since a chosen list colour can be light.
        const hintEl = doc.createElement("span");
        hintEl.textContent = "ctrl + enter to save";
        hintEl.style.cssText = "flex:0 0 auto;margin-left:2px;white-space:nowrap;font-size:11px;" +
            "letter-spacing:0.01em;opacity:0.85;user-select:none;color:" + BAR_INK + ";";
        bar.appendChild(hintEl);
        doc.head.appendChild(fieldStyleEl);

        // ---- one editor, whatever window it lives in ----------------------
        // A tab dragged out of its popout into the main window (or back) does
        // not keep the DOM it was built with: Obsidian moves or rebuilds the
        // view, so `containerEl` becomes a new element and the document
        // becomes another one. Everything installed into the old one — the
        // bar, the passage, the stylesheet that hides the tab's own chrome —
        // would be left behind in a dead element: the tab then showed the bare
        // draft file, and the buttons on a bar that was no longer anywhere went
        // dead because the window believed it had already finished.
        //
        // So the painting is a function that can run again, against the leaf's
        // current container and document, and it runs on a slow tick as well
        // as once now.
        let finished = false;
        let mountRoot = null;
        let mountDoc = null;
        let keyDoc = null;      // the document the key handler is on
        let keyHandler = null;  // set once the buttons exist, below
        let tintStyleEl = null; // folder notes only, made below
        const currentRoot = () => {
            try { return (leaf.view && leaf.view.containerEl) || root; } catch (e) { return root; }
        };
        // Paint the bar's two variables onto the container the editor lives in
        // now. A docked tab is a new container, so this runs on every mount as
        // well as on a settings change.
        let paintedColour = null;
        const paintColour = (el) => {
            const target = el || currentRoot();
            if (!target || !target.style) return;
            const hex = currentBarColour();
            paintedColour = hex;
            target.style.setProperty("--step-bar-colour", hex);
            target.style.setProperty("--step-bar-ink", barInk(hex));
        };
        // A list's or folder's colour changed under an open editor. Only the
        // variables move: the bar, its fields, its buttons, the hints and the
        // passage/source tints all read them, so the window recolours in
        // place and the draft keeps its text and its caret.
        const recolour = () => {
            if (finished) return false;
            if (currentBarColour() === paintedColour) return false;
            paintColour(currentRoot());
            return true;
        };
        const mountUI = () => {
            if (finished) return;
            const r = currentRoot();
            if (!r || !r.isConnected) return;
            const d = r.ownerDocument || doc;
            const c = (leaf.view && leaf.view.contentEl) || null;
            if (mountRoot && mountRoot !== r) {
                try { mountRoot.classList.remove(chromeClass); } catch (e) { /* gone */ }
            }
            root = r;
            if (c) content = c;
            r.classList.add(chromeClass);
            paintColour(r);
            r.style.display = "flex";
            r.style.flexDirection = "column";
            r.style.height = "100%";
            if (c) {
                c.style.flex = "1 1 auto";
                c.style.minHeight = "0";
            }
            // The bar first, the passage under it, then the editor. Anchored to
            // the view's content element when there is one; appended when the
            // container is the content.
            if (bar.parentNode !== r || (showPassage && head.parentNode !== r)) {
                const anchorP = (c && c.parentNode === r) ? c : null;
                try {
                    r.insertBefore(bar, anchorP);
                    if (showPassage) r.insertBefore(head, anchorP);
                } catch (e) { /* moved mid-insert */ }
            }
            mountRoot = r;
            // The stylesheet and the input styling belong to the document the
            // tab is in now. A node moving between documents is adopted, so the
            // same elements can be re-hung.
            if (mountDoc !== d) {
                [chrome, fieldStyleEl, tintStyleEl].filter(Boolean).forEach((el) => {
                    try { d.head.appendChild(el); } catch (e) { /* no head */ }
                });
                mountDoc = d;
            }
            // The key handler follows the document too: Ctrl+Enter, Escape.
            if (keyHandler && keyDoc !== d) {
                if (keyDoc) { try { keyDoc.removeEventListener("keydown", keyHandler, true); } catch (e) {} }
                try { d.addEventListener("keydown", keyHandler, true); } catch (e) {}
                keyDoc = d;
            }
        };
        mountUI();

        // Pure black or pure white, whichever the surface can carry better.
        // The theme's own text colour is usually right, but a themed surface
        // with low-contrast body text is exactly what this is fixing.
        const setContrast = () => {
            try {
                const bg = getComputedStyle(head).backgroundColor || "";
                const m = bg.match(/rgba?\(([^)]+)\)/);
                if (!m) return;
                const p = m[1].split(",").map(Number);
                if (p.length < 3 || p.some(n => !isFinite(n))) return;
                // sRGB relative luminance, the WCAG weighting.
                const lin = (c) => {
                    c = c / 255;
                    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
                };
                const L = 0.2126 * lin(p[0]) + 0.7152 * lin(p[1]) + 0.0722 * lin(p[2]);
                const ink = L > 0.45 ? "#000000" : "#ffffff";
                head.style.color = ink;
                verseBox.style.color = ink;
                verseScroll.style.color = ink;
            } catch (e) { /* keep the theme colour */ }
        };
        setContrast();
        // The popout's theme classes settle a frame or two after the window
        // opens, so resolve again once it has.
        setTimeout(setContrast, 120);

        // The bar's buttons and the editor's own key handling below.
        // After a mode switch the view is a new instance, so read the editor
        // from the leaf rather than the one captured before it.
        const editor = (leaf.view && leaf.view.editor) || view.editor;
        let closeWatch = null;
        let winFocusHandler = null;
        let noteChangeRef = null;

        // A folder note shows the whole file, passage and source lines
        // included, and those two are tinted in place. They can be changed
        // either way round: in the text, or in the bar's fields.
        let decorateFolderFields = () => {};
        if (isFolderNote) {
            const tintEl = doc.createElement("style");
            tintStyleEl = tintEl;
            // Both tints read the bar's variable rather than a colour copied
            // into the rule, so a recoloured bar carries its text marks with
            // it. color-mix is the same alpha the hex tint used to write out.
            tintEl.textContent =
                ".step-note-ref-mark{background:color-mix(in srgb, " + BAR_BG + " 16%, transparent);" +
                "border-radius:2px;box-shadow:inset 0 -2px 0 color-mix(in srgb, " + BAR_BG + " 55%, transparent);" +
                "-webkit-box-decoration-break:clone;box-decoration-break:clone;}" +
                ".step-note-src-mark{background:rgba(130,130,130,0.18);" +
                "border-radius:2px;box-shadow:inset 0 -2px 0 rgba(130,130,130,0.45);" +
                "-webkit-box-decoration-break:clone;box-decoration-break:clone;}";
            doc.head.appendChild(tintEl);
            // Re-applied after a mode switch, which builds a new editor.
            decorateFolderFields = () => {
                const live = (leaf.view && leaf.view.editor) || null;
                if (!live) return;
                highlightFolderFields(live, liveFolder);
                if (syncFieldVisibility) syncFieldVisibility();
                if (refreshFields) refreshFields();
            };
            decorateFolderFields();
            setTimeout(decorateFolderFields, 60);
            setTimeout(decorateFolderFields, 300);
            // A settings change reaches this window at once: the fields re-read
            // where the folder now keeps the passage and source, the tint is
            // redrawn, and a box set to None disappears (or comes back).
            barRefresher = () => {
                if (finished) return;
                if (syncFieldVisibility) syncFieldVisibility();
                const live = (leaf.view && leaf.view.editor) || null;
                if (live) redrawFolderFields(live);
                if (refreshFields) refreshFields();
            };
            // `this` is the plugin here; the registry is its own field.
            try { this._noteBarRefreshers.add(barRefresher); } catch (e) { barRefresher = null; }
            try {
                noteChangeRef = this.app.workspace.on("editor-change", () => {
                    if (finished) return;
                    if (refreshFields) refreshFields();
                });
            } catch (e) { noteChangeRef = null; }
        }
        // Every editor listens for settings changes, not only a folder note's:
        // the passage is shown or hidden in an open editor the moment the
        // toggle is flipped there.
        if (!barRefresher) {
            barRefresher = () => { recolour(); applyPassageSetting(); };
            try { this._noteBarRefreshers.add(barRefresher); } catch (e) { barRefresher = null; }
        } else {
            const folderRefresher = barRefresher;
            barRefresher = () => { recolour(); applyPassageSetting(); folderRefresher(); };
            try {
                this._noteBarRefreshers.delete(folderRefresher);
                this._noteBarRefreshers.add(barRefresher);
            } catch (e) { barRefresher = folderRefresher; }
        }

        // The caret starts in the name field, not in the text. The title is
        // what names the note, and from there Tab walks name -> passage ->
        // source -> text, so a new note can be filled in without the mouse.
        //
        // Focusing once, shortly after open, is not enough: the popout window
        // itself is not focused yet at that point (the OS gives it focus a
        // moment later), and the mode switch replaces the editor instance. So
        // focus is retried for the first second, until it takes — and stops
        // early the moment the user has focused something in the window that
        // isn't this field, so their click is never overridden.
        const focusEditor = () => {
            if (finished) return true;
            const live = (leaf.view && leaf.view.editor) || editor;
            let fdoc = null;
            try {
                fdoc = (leaf.view && leaf.view.containerEl && leaf.view.containerEl.ownerDocument) || null;
            } catch (e) { fdoc = null; }
            // Someone has already put the caret where they want it.
            try {
                const active = fdoc && fdoc.activeElement;
                const inEditor = active && live && live.cm && live.cm.dom && live.cm.dom.contains(active);
                const isBody = !active || active === fdoc.body || active === fdoc.documentElement;
                const onField = active && root.contains(active) && !inEditor && !isBody;
                if (onField || inEditor) return true;
            } catch (e) { /* fall through and focus */ }
            try {
                if (popWin && popWin !== window && popWin.focus) popWin.focus();
            } catch (e) { /* the window may be gone */ }
            // Where the caret starts is set for the note's list or folder: the
            // title, the reference, the source, or straight into the text. A
            // field that this note does not have — an ordinary note has no
            // reference, a folder set to None shows no source box — is skipped
            // for the next one along, so the chosen target never leaves the
            // caret nowhere.
            const wanted = this.noteCaretTargetFor(path);
            const at = CARET_TARGETS.indexOf(wanted);
            const order = CARET_TARGETS.slice(at >= 0 ? at : 0);
            for (const target of order) {
                if (target === "text") {
                    if (focusNoteText()) return true;
                    continue;
                }
                const el = target === "title" ? titleInput
                    : target === "ref" ? refInput
                    : target === "source" ? sourceInput
                    : null;
                if (!el || el.style.display === "none" || !el.isConnected) continue;
                try {
                    el.focus();
                    const n = String(el.value || "").length;
                    try { el.setSelectionRange(n, n); } catch (e) { /* not selectable */ }
                    return fdoc ? fdoc.activeElement === el : true;
                } catch (e) { return false; }
            }
            // Nothing along the way could take the caret (a note with no
            // fields at all, say): the title is always there.
            try {
                if (titleInput.isConnected) {
                    titleInput.focus();
                    const n = String(titleInput.value || "").length;
                    try { titleInput.setSelectionRange(n, n); } catch (e) { /* not selectable */ }
                    return fdoc ? fdoc.activeElement === titleInput : true;
                }
            } catch (e) { /* nothing to focus */ }
            return false;
        };
        // Tab out of the bar's last field goes into the note's text, so the
        // fields and the editor read as one form. The buttons sit after the
        // fields in the document, and are deliberately skipped.
        const focusNoteText = () => {
            const live = (leaf.view && leaf.view.editor) || editor;
            if (!live) return false;
            try { live.focus(); return true; } catch (e) { return false; }
        };
        [titleInput, refInput, sourceInput].forEach((el) => {
            if (!el) return;
            el.addEventListener("keydown", (ev) => {
                if (ev.key !== "Tab" || ev.shiftKey || ev.altKey || ev.ctrlKey || ev.metaKey) return;
                const fields = [titleInput, refInput, sourceInput]
                    .filter((f) => f && f.style.display !== "none");
                if (fields[fields.length - 1] !== el) return;
                ev.preventDefault();
                focusNoteText();
            });
        });
        // First attempt after the mode switch has settled, then keep trying
        // while the window is still taking focus.
        [0, 80, 250, 500, 900].forEach((ms) => setTimeout(focusEditor, ms));
        // The window gaining focus is the reliable moment: focus the editor
        // then too, but only if the note is in that window and the window
        // has no other intention (the user clicked a button).
        try {
            if (popWin && popWin !== window) {
                const onWinFocus = () => { setTimeout(focusEditor, 0); };
                popWin.addEventListener("focus", onWinFocus);
                winFocusHandler = onWinFocus; // removed on finish
            }
        } catch (e) { /* no focus event available */ }

        const undoIt = async () => {
            if (!undo) return;
            if (undo.kind === "new") {
                const f = this.app.vault.getAbstractFileByPath(undo.path);
                if (f) await this.app.vault.delete(f, true);
            } else if (undo.kind === "list") {
                const f = this.app.vault.getAbstractFileByPath(undo.path);
                if (f) await this.app.vault.modify(f, undo.before);
            }
            // The file went back to its earlier contents: the scan must see
            // that, not a cached copy of the note that was just written.
            this.forgetNoteText(undo.path);
        };

        // Whether the editor tab still lives in the popout window it opened
        // in. A tab dragged into the main window is docked: it stays open as
        // an ordinary tab and is never closed from under the user.
        const leafIsDocked = () => {
            let alive = false;
            try {
                this.app.workspace.iterateAllLeaves((l) => { if (l === leaf) alive = true; });
            } catch (e) { alive = true; }
            if (!alive) return false;
            const win = leaf.view && leaf.view.containerEl
                ? leaf.view.containerEl.ownerDocument.defaultView : null;
            return !popWin || popWin === window || win !== popWin;
        };
        // Leave the leaf as a normal tab showing the real note, or close it if
        // it is still our popout. On save there is nothing left to show: the
        // note is written to its file and the editor's tab is simply closed,
        // whether it is still a popout or was dragged into the main window.
        const releaseLeaf = async (realFile, closeAlways) => {
            if (!closeAlways && leafIsDocked()) {
                try { await leaf.openFile(realFile); } catch (e) {}
                return;
            }
            try { leaf.detach(); } catch (e) {}
        };

        const tidyChrome = () => {
            try { if (passageSelHandler) { doc.removeEventListener("selectionchange", passageSelHandler); passageSelHandler = null; } } catch (e) {}
            try { if (passageApplyTimer) { clearTimeout(passageApplyTimer); passageApplyTimer = null; } } catch (e) {}
            try { chrome.remove(); } catch (e) {}
            // A docked tab keeps its container, so the bar and the passage are
            // taken out of it by hand: otherwise a saved note would leave them
            // sitting above the real file in what is now an ordinary tab.
            try { bar.remove(); } catch (e) {}
            try { head.remove(); } catch (e) {}
            try { root.classList.remove(chromeClass); } catch (e) {}
            try { if (closeWatch) { clearInterval(closeWatch); closeWatch = null; } } catch (e) {}
        };

        const finish = async (save) => {
            if (finished) return;
            finished = true;
            tidyChrome();
            if (closeWatch) { clearInterval(closeWatch); closeWatch = null; }
            if (winFocusHandler) { try { popWin.removeEventListener("focus", winFocusHandler); } catch (e) {} winFocusHandler = null; }
            if (noteChangeRef) { try { this.app.workspace.offref(noteChangeRef); } catch (e) {} noteChangeRef = null; }
            if (barRefresher) { try { this._noteBarRefreshers.delete(barRefresher); } catch (e) {} barRefresher = null; }
            saveBtn.disabled = true;
            cancelBtn.disabled = true;
            try {
                if (save) {
                    // Whatever is in the window is the note — even nothing.
                    // Read from the leaf's current view: a docked tab has a
                    // fresh view, and the editor captured at open time belongs
                    // to the old one. Reading the stale handle saved an empty
                    // note.
                    const liveEd = (leaf.view && leaf.view.editor) || editor;
                    const draftNow = this.app.vault.getAbstractFileByPath(draftPath) || draftFile;
                    const body = liveEd ? liveEd.getValue() : await this.app.vault.read(draftNow);
                    // A list note's reference field is the heading's reference:
                    // what it says when the note is saved becomes the heading,
                    // unless it holds nothing that reads as a reference — then
                    // the heading keeps the reference it already had.
                    let saveLinks = headingLinks;
                    if (!isFolderNote && refInput) {
                        // The field's references become the heading, in the order
                        // they are written — several of them when several were
                        // typed. An empty field leaves the section unanchored;
                        // text that is not a reference leaves the heading as it
                        // was, so a half-typed word cannot wipe it.
                        const typedLinks = this.refLinksArrayForField(refInput.value);
                        if (typedLinks) {
                            saveLinks = this.keepHighlightOnLinks(typedLinks, headingLinks);
                        }
                    }
                    // A heading carries the title and source, so it is rebuilt
                    // from the fields on every save. A folder-category note
                    // instead keeps its passage where the folder put it and
                    // states its source there too — a template's "#bible" tag
                    // must never be turned into a section heading.
                    const newHeading = (section && hasHeading)
                        ? sectionHeadingLine(saveLinks, titleInput.value, sourceInput ? sourceInput.value : "")
                        : null;
                    // A folder-category note is saved exactly as the editor
                    // shows it: the whole file, with the passage and source on
                    // the lines it keeps them on. Nothing is rebuilt from the
                    // bar, so the text is the note.
                    let nextText;
                    if (hasHeading) {
                        nextText = this.noteTextWithBody(parts, body, newHeading);
                    } else if (isFolderNote) {
                        // The passage and source are in the text, tinted and
                        // editable there, so the saved note is exactly what the
                        // editor shows. Nothing is rebuilt from the bar.
                        nextText = body;
                    } else {
                        const whole = this.noteTextWithBody(parts, body, null);
                        nextText = setSourceAtPlacement(whole, noteFolder.srcPlacement, sourceInput ? sourceInput.value : startSource);
                    }
                    await this.app.vault.modify(file, nextText);
                    // The scan that follows must read this file, not the text
                    // it had before the note was added.
                    this.forgetNoteText(path);
                    // A headingless note is titled by its file name or its
                    // frontmatter, so a changed title field is a rename rather
                    // than something that could be written into the text.
                    if (!hasHeading) {
                        const want = String(titleInput.value || "").replace(/[\\/:*?"<>|#^\[\]]/g, " ").replace(/\s+/g, " ").trim();
                        if (want && want !== file.basename) {
                            const dir = file.parent && file.parent.path !== "/" ? file.parent.path : "";
                            const target = (dir ? dir + "/" : "") + want + ".md";
                            if (!this.app.vault.getAbstractFileByPath(target)) {
                                try {
                                    await this.app.fileManager.renameFile(file, target);
                                    this.forgetNoteText(file.path);
                                } catch (e) {
                                    new Notice("The note was saved, but could not be renamed.");
                                }
                            } else {
                                new Notice("A note called \"" + want + "\" already exists; the title was not applied.");
                            }
                        }
                    }
                    // Close the editor — the popout window, or a tab docked in
                    // the main window — without opening the source file. The
                    // note is already written; a tab left on the real note
                    // would cover the passage the user is reading.
                    await releaseLeaf(file, true);
                    await this.removeDraft(draftPath);
                    new Notice((editing ? "Changes saved: " : "Note added: ") + file.path);
                } else {
                    // Release the window first: the draft must not be read on
                    // the way out.
                    await releaseLeaf(file);
                    await this.removeDraft(draftPath);
                    await undoIt();
                    new Notice(editing ? "Changes discarded." : "Note discarded.");
                }
                this.refreshNoteDots();
            } catch (e) {
                new Notice("Could not finish the note: " + (e && e.message ? e.message : e));
            }
        };

        cancelBtn.addEventListener("click", () => { finish(false); });
        saveBtn.addEventListener("click", () => { finish(true); });
        // Ctrl/Cmd+Enter files the note. Plain Enter is left alone, so it
        // behaves like any other line break in the editor.
        // The listener is on the document in the capture phase so it runs
        // before CodeMirror's own binding and can stop it acting on the key.
        // Ctrl+Enter saves from anywhere in the window, text fields included,
        // so the fields count as part of the editor area for that purpose.
        keyHandler = (ev) => {
            // The tab shares the app window, so keys pressed anywhere else
            // in Obsidian must be left alone.
            if (!root.contains(ev.target)) return;
            if (ev.key === "Escape") {
                ev.preventDefault();
                ev.stopPropagation();
                finish(false);
                return;
            }
            if (ev.key !== "Enter") return;
            const withMod = (ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey;
            // Ctrl/Cmd+Enter files the note from anywhere in the editor — the
            // text, the title, the passage field — so no other condition is
            // needed beyond the key itself. (The old test named an
            // `editorArea` that was never defined, so the key threw and the
            // note was never saved.)
            if (withMod) {
                ev.preventDefault();
                ev.stopPropagation();
                finish(true);
            }
            // Every other Enter (and Shift+Enter) falls through as a newline.
        };
        // Registered on the document the tab is in, and moved with it.
        mountUI();

        // Closing the window counts as Cancel, so a stray X never leaves a
        // half-written note (or a draft) behind. A leaf's "unload" event is not
        // dependable for a popout, so the window is watched directly: its own
        // pagehide, and a poll for the view leaving the document.
        // Is this leaf still open anywhere? A tab dragged into the main
        // window is still a leaf; a tab closed is not.
        const leafAlive = () => {
            try {
                let alive = false;
                this.app.workspace.iterateAllLeaves((l) => { if (l === leaf) alive = true; });
                return alive;
            } catch (e) { return root.isConnected; }
        };
        const discard = () => {
            if (finished) return;
            finished = true;
            tidyChrome();
            if (closeWatch) { clearInterval(closeWatch); closeWatch = null; }
            Promise.resolve()
                .then(() => releaseLeaf(file))
                .then(() => this.removeDraft(draftPath))
                .then(undoIt)
                .then(() => { new Notice(editing ? "Changes discarded." : "Note discarded."); this.refreshNoteDots(); })
                .catch(() => {});
        };
        // The window closing is NOT on its own the editor going away: dragging
        // the tab into the main window closes the window the tab was born in.
        // Treating pagehide as a discard threw the note away on that drag — the
        // draft was deleted, so the docked leaf fell back to showing the whole
        // file, the bar and its buttons were removed from the page, and
        // `finished` left those buttons doing nothing afterwards. So the
        // verdict waits a moment and is made on the leaf, not on the window: a
        // tab that is still open somewhere has simply moved, and repair()
        // re-hangs the editor in its new container.
        let windowClosing = false;
        const onWindowGone = () => {
            if (windowClosing || finished) return;
            windowClosing = true;
            let tries = 0;
            const settle = () => {
                if (finished) return;
                if (leafAlive()) {
                    const r = (leaf.view && leaf.view.containerEl) || null;
                    // Moved, and its container is in a live page: it is a tab
                    // in another window now, and repair() owns it.
                    if (r && r.isConnected) return;
                    // The leaf survives but has not been re-hung yet; give the
                    // move a moment to finish before calling it closed.
                    if (tries++ < 8) { setTimeout(settle, 200); return; }
                }
                discard();
            };
            setTimeout(settle, 400);
        };
        try {
            const win = doc.defaultView;
            // Only a popout window can close under us. An editor opened as a
            // tab shares the main window, and the main window's pagehide is
            // the app going away, not this note being abandoned.
            if (win && win !== window) {
                win.addEventListener("pagehide", onWindowGone);
                win.addEventListener("beforeunload", onWindowGone);
            }
            // The poll covers the case the window API does not: the leaf being
            // closed or moved out from under the DOM. Fast enough that the
            // draft never lingers, cheap enough to ignore.
            // Docking does not keep the DOM the editor was built in, and it can
            // leave the new view pointing at the file the note lives in rather
            // than at the draft — a list note then showed its whole file,
            // neighbours and all, instead of the one segment being written.
            // Both are corrected here: the painting is re-hung on the live
            // container, and the view is put back on the draft in edit mode.
            let repairing = false;
            const repair = async () => {
                if (finished || repairing) return;
                const v = leaf.view;
                if (!v) return;
                const shown = v.file && v.file.path ? v.file.path : "";
                if (shown && shown !== draftPath) {
                    if (shown === path) {
                        // The docking fallback: back to the fragment being
                        // written, never the whole file.
                        repairing = true;
                        try { await leaf.openFile(draftFile); } catch (e) { /* gone */ }
                        repairing = false;
                        mountUI();
                        return;
                    }
                    // Some other file was opened in this tab on purpose: the
                    // editor is gone with it, so the note is abandoned rather
                    // than saved over whatever is there now.
                    discard();
                    return;
                }
                try {
                    if (v.getMode && v.getMode() !== "source" && v.setState) {
                        repairing = true;
                        const st = v.getState ? v.getState() : {};
                        await v.setState(Object.assign({}, st, { file: draftPath, mode: "source", source: false }));
                        repairing = false;
                    }
                } catch (e) { repairing = false; }
                mountUI();
                if (isFolderNote) { try { decorateFolderFields(); } catch (e) {} }
            };
            closeWatch = setInterval(() => {
                if (finished) { clearInterval(closeWatch); closeWatch = null; return; }
                if (!leafAlive()) {
                    clearInterval(closeWatch);
                    closeWatch = null;
                    discard();
                    return;
                }
                repair();
            }, 250);
        } catch (e) { /* the buttons still work */ }

        // Fill the passage in behind the editor, which is usable immediately.
        const fillPassage = async () => {
            refreshHeading();
            if (!showPassage) return;
            // A section with no verse has no passage to show.
            if (!(canons || []).length) {
                if (head.isConnected) head.style.display = "none";
                return;
            }
            try {
                const html = await this.versePreviewHtml(canons, 60, specForCanon((canons || [])[0]));
                if (verseBox.isConnected) verseBox.innerHTML = html;
            } catch (e) {
                if (verseBox.isConnected) verseBox.textContent = "";
            }
        };
        fillPassage();

        // The setting is live: turning the passage off in the settings pane
        // takes it out of an editor that is already open, and turning it back
        // on hangs it in again and loads its verses. Nothing about the note
        // changes either way.
        const applyPassageSetting = () => {
            if (finished) return false;
            const want = this.noteShowPassageFor(path);
            if (want === showPassage) return false;
            showPassage = want;
            if (!showPassage) {
                try { head.remove(); } catch (e) { /* gone */ }
            } else {
                mountUI();
                head.style.display = "";
                fillPassage();
            }
            return true;
        };
    }

    async removeDraft(path) {
        try {
            const f = this.app.vault.getAbstractFileByPath(path);
            if (f) await this.app.vault.delete(f, true);
        } catch (e) { /* already gone */ }
    }

    // Verse text for the passage header, read from the local STEP server the
    // same way the hover box reads it. An existing #h... highlight (groups)
    // marks words in the version the text is read in; other versions mark
    // the verse whole.
    async versePreviewHtml(canons, limit = 60, groups = null) {
        const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
            .replace(/>/g, "&gt;").replace(/"/g, "&quot;");

        let refs = [];
        for (const c of canons || []) {
            let one = [];
            try { one = this.urlRef_verseListArray(c) || []; } catch (e) { one = [c]; }
            for (const r of one) if (r && !refs.includes(r)) refs.push(r);
        }
        if (!refs.length) return "";

        if (!(await this.isLocalStepRunning())) {
            return '<span style="color:inherit;opacity:.7">STEP Bible isn\u2019t running, so the text can\u2019t be shown.</span>';
        }

        const out = [];
        const seen = new Set();
        const shown = refs.slice(0, limit);
        const version = (this.settings.localVersions || [])[0] || "";
        // Words are numbered over the reference, verse after verse.
        let wordCursor = 1;
        for (const vRef of shown) {
            try {
                const res = await requestUrl({ url: this.urlRef_url(vRef) });
                const d = new DOMParser().parseFromString(res.text, "text/html");
                const parts = (d.querySelector("title")?.textContent || "").split("|").map(p => p.trim());
                let t = parts.length >= 4 ? parts[3] : "";
                t = t.replace(/\s+/g, " ")
                    .replace(/\s+([,;:.!?])/g, "$1")
                    .replace(/\s+\)/g, ")")
                    .replace(/\(\s+/g, "(")
                    .replace(/\s*,\s*$/, "")
                    .trim();
                const marked = highlightMarkup(t, wordCursor, groups, version, esc);
                wordCursor += marked.count;
                if (!t || seen.has(t)) continue;
                seen.add(t);
                const bits = vRef.split(".");
                const label = bits.length >= 3 ? `${bits[1]}:${bits[2]}` : (bits[1] || vRef);
                out.push(`<p style="margin:0 0 4px 0"><strong>${esc(label)}</strong> ${marked.html}</p>`);
            } catch (e) { /* one verse failing shouldn't empty the header */ }
        }
        if (refs.length > shown.length) {
            out.push(`<p style="margin:4px 0 0 0;color:inherit;opacity:.65;font-size:11.5px">` +
                `${refs.length - shown.length} more verses not shown.</p>`);
        }
        return out.join("") || '<span style="color:inherit;opacity:.7">No text found.</span>';
    }

    urlRef_displayRef(urlRef) {
        const canonicalToDisplay = (canonical) => {
            return canonical.replace(/^([1-3])([A-Za-z].*)$/, "$1 $2");
        };

        const range = urlRef.split("-");
        const left = range[0].split(".");
        const right = range.length > 1 ? range[1].split(".") : null;

        const book1 = canonicalToDisplay(left[0]);
        const chap1 = left[1];
        const verse1 = left[2] || null;

        if (!chap1) return book1;

        if (!right) {
            if (!verse1) return `${book1} ${chap1}`;
            return `${book1} ${chap1}:${verse1}`;
        }

        const book2 = canonicalToDisplay(right[0]);
        const chap2 = right[1];
        const verse2 = right[2] || null;

        // SAME BOOK, SAME CHAPTER, VERSE RANGE
        if (book1 === book2 && chap1 === chap2 && verse1 && verse2) {
            return `${book1} ${chap1}:${verse1}-${verse2}`;
        }

        // CROSS-CHAPTER VERSE RANGE (this must come early)
        if (book1 === book2 && verse1 && verse2 && chap1 !== chap2) {
            return `${book1} ${chap1}:${verse1}-${chap2}:${verse2}`;
        }

        // SAME BOOK, CHAPTER → CHAPTER
        if (book1 === book2 && !verse1 && !verse2) {
            return `${book1} ${chap1}-${chap2}`;
        }

        // CHAPTER → VERSE (cross-chapter end)
        if (!verse1 && verse2) {
            return `${book1} ${chap1} - ${book2} ${chap2}:${verse2}`;
        }

        // SAME BOOK, SAME CHAPTER, VERSE → CHAPTER
        if (book1 === book2 && verse1 && !verse2) {
            return `${book1} ${chap1}:${verse1}-${chap2}`;
        }

        // CROSS-BOOK VERSE RANGE: both ends name a book of their own. A
        // passage panel can run past the end of a book, so dragging a range
        // across that seam has to read as two named ends rather than fall
        // back to a canonical string.
        if (book1 !== book2 && chap1 && chap2) {
            const end1 = verse1 ? `${book1} ${chap1}:${verse1}` : `${book1} ${chap1}`;
            const end2 = verse2 ? `${book2} ${chap2}:${verse2}` : `${book2} ${chap2}`;
            return `${end1}-${end2}`;
        }

        return urlRef;
    }
    urlRef_queryRef(urlRef) {

        // urlRef is already normalized and STEP-compatible
        urlRef = urlRef.trim();
        if (urlRef === "") return [];

        // Remove spaces (there shouldn't be any)
        urlRef = urlRef.replace(/\s+/g, "");

        // Book-only: match any STEP reference that starts with the book
        if (!urlRef.includes(".")) {
            return [`reference=${urlRef}`];
        }

        let refs = [];

        // RANGE HANDLING
        if (urlRef.includes("-")) {
            const [left, right] = urlRef.split("-");
            const lParts = left.split(".");
            const rParts = right.split(".");

            // CASE: Book.Chapter - Book.Chapter (same book)
            if (lParts.length === 2 && rParts.length === 2 && lParts[0] === rParts[0]) {
                const book = lParts[0];
                const startChap = parseInt(lParts[1], 10);
                const endChap = parseInt(rParts[1], 10);

                if (!Number.isNaN(startChap) && !Number.isNaN(endChap) && startChap <= endChap) {
                    for (let c = startChap; c <= endChap; c++) {
                        refs.push(`${book}.${c}`);
                    }
                } else {
                    refs = this.urlRef_verseListArray
                        ? this.urlRef_verseListArray(urlRef)
                        : [urlRef];
                }
            } else {
                // CASE: Full verse range or cross-chapter range
                refs = this.urlRef_verseListArray
                    ? this.urlRef_verseListArray(urlRef)
                    : [urlRef];
            }

        } else {
            // SINGLE REFERENCE (chapter or verse)
            refs.push(urlRef);
        }

        // Deduplicate
        refs = Array.from(new Set(refs || []));
        if (refs.length === 0) return [urlRef];

        // Convert each ref into a full search token
        return refs.map(r => `reference=${r}`);
    }
    urlRef_verseListArray(urlRef) {
        // Normalize: remove spaces from book part if any slipped through
        urlRef = urlRef.replace(/\s+/g, "");

        if (!urlRef.includes("-")) {
            const parts = urlRef.split(".");
            if (parts.length === 3) {
                return [urlRef];
            }
            if (parts.length === 2) {
                const [book, chapStr] = parts;
                const chap = parseInt(chapStr, 10);
                const maxVerse = BibleInformation.getMaxVerse(book, chap);
                if (!maxVerse) return [urlRef];
                const list = [];
                for (let v = 1; v <= maxVerse; v++) {
                    list.push(`${book}.${chap}.${v}`);
                }
                return list;
            }
            return [urlRef];
        }

        const [startRef, endRef] = urlRef.split("-");
        const sParts = startRef.split(".");
        const eParts = endRef.split(".");

        const book = sParts[0];
        const sChap = parseInt(sParts[1], 10);
        const sVerse = sParts.length >= 3 ? parseInt(sParts[2], 10) : 1;

        const eBook = eParts[0];
        const eChap = parseInt(eParts[1], 10);
        const eVerse = eParts.length >= 3
            ? parseInt(eParts[2], 10)
            : BibleInformation.getMaxVerse(eBook, eChap);

        if (!BibleInformation.getMaxVerse(book, sChap) || !BibleInformation.getMaxVerse(eBook, eChap)) {
            return [startRef];
        }

        const list = [];

        if (book === eBook && sChap === eChap) {
            for (let v = sVerse; v <= eVerse; v++) {
                list.push(`${book}.${sChap}.${v}`);
            }
            return list;
        }

        if (book === eBook) {
            const maxStart = BibleInformation.getMaxVerse(book, sChap);
            for (let v = sVerse; v <= maxStart; v++) {
                list.push(`${book}.${sChap}.${v}`);
            }

            for (let c = sChap + 1; c < eChap; c++) {
                const maxMid = BibleInformation.getMaxVerse(book, c);
                for (let v = 1; v <= maxMid; v++) {
                    list.push(`${book}.${c}.${v}`);
                }
            }

            for (let v = 1; v <= eVerse; v++) {
                list.push(`${book}.${eChap}.${v}`);
            }

            return list;
        }

        return [startRef];
    }

    // BIBLE INFORMATION HELPERS =================================================================================
    getAllBookPatterns() {
        const map = BibleInformation.getBookMap(); // flat lookup: "1 peter" → "1Peter"
        const keys = Object.keys(map);

        // Escape spaces for regex
        const escaped = keys.map(k =>
            k.replace(/\s+/g, "\\s+")
        );

        // Sort longest → shortest so multi-word books match first
        escaped.sort((a, b) => b.length - a.length);

        return escaped;
    }
    // DOM EDITORS
    async autoCollapseStepToolbar(webviewEl) {
        if (!webviewEl || typeof webviewEl.executeJavaScript !== "function") return;

        try {
            await webviewEl.executeJavaScript(`
                (function() {
                    console.log("STEP Plugin: Attempting toolbar auto-collapse...");
                    const tryCollapse = () => {
                        const navbar = document.getElementById("stepnavbar");
                        const resizeBtn = document.querySelector(".resizePanel") || 
                                          document.querySelector(".glyphicon-resize-full")?.closest("a, button, div, span");

                        if (navbar && navbar.style.display !== "none" && resizeBtn) {
                            console.log("STEP Plugin: Found resizePanel button, clicking...");
                            resizeBtn.click();
                            return true;
                        } else if (navbar && navbar.style.display === "none") {
                            console.log("STEP Plugin: Toolbar already collapsed.");
                            return true;
                        }
                        return false;
                    };

                    if (!tryCollapse()) {
                        let attempts = 0;
                        const interval = setInterval(() => {
                            attempts++;
                            if (tryCollapse() || attempts > 30) {
                                clearInterval(interval);
                            }
                        }, 100);
                    }
                })();
            `);
        } catch (err) {
            console.error("STEP Plugin: executeJavaScript error:", err);
        }
    }
    // Per-file text cache. Reading a markdown file is the costly part of a
    // vault scan, so texts are kept keyed by mtime and only re-read when a
    // file's mtime actually moves. Derived map data is rebuilt from these
    // cached texts, which is cheap.
    async readNoteText(file) {
        if (!this._noteDotsTextCache) this._noteDotsTextCache = {};
        const hit = this._noteDotsTextCache[file.path];
        const mtime = file.stat && file.stat.mtime ? file.stat.mtime : 0;
        if (hit && hit.mtime === mtime) return hit.text;
        // A file this plugin has just written is read straight from disk.
        // cachedRead is Obsidian's own cache and can still hold the previous
        // contents at this point, so the scan reproduced the map it already
        // had: no bar moved and a freshly added note never drew one.
        const forceFresh = this._noteDotsFreshPaths && this._noteDotsFreshPaths.has(file.path);
        if (forceFresh) this._noteDotsFreshPaths.delete(file.path);
        const text = forceFresh
            ? await this.app.vault.read(file)
            : await this.app.vault.cachedRead(file);
        this._noteDotsTextCache[file.path] = { mtime, text };
        return text;
    }

    // Drop every derived thing for one file, and insist its next read comes
    // from disk rather than from any cache.
    forgetNoteText(path) {
        if (path) {
            if (this._noteDotsTextCache) delete this._noteDotsTextCache[path];
            if (this._noteDotsFreshPaths) this._noteDotsFreshPaths.add(path);
        }
        this._noteDotsCache = null;
    }

    // The settings tab lists the vault's lists, so a file created, deleted or
    // renamed while it is open leaves a row that names a file that is no
    // longer there (or hides one that is). Rebuild it, but never under the
    // user's hands: typing in a field of that pane is left alone, and the
    // rebuild waits until the pane is not the one being used.
    refreshSettingsRows() {
        if (this._settingsRowsTimer) clearTimeout(this._settingsRowsTimer);
        const attempts = this._settingsRowsTries || 0;
        this._settingsRowsTimer = setTimeout(() => {
            this._settingsRowsTimer = null;
            const tab = this._settingsTab;
            const el = tab && tab.containerEl;
            if (!el || !el.isConnected) { this._settingsRowsTries = 0; return; }
            const doc = el.ownerDocument || document;
            const active = doc.activeElement;
            if (active && active !== doc.body && el.contains(active)) {
                // Mid-edit: wait rather than pull the caret out of the field.
                const tag = String(active.tagName || "").toLowerCase();
                // Give up after a dozen tries so a long typing session cannot
                // keep a timer alive forever; the next vault change reschedules.
                if (tag === "input" || tag === "textarea" || tag === "select") {
                    if (attempts < 12) {
                        this._settingsRowsTries = attempts + 1;
                        this.refreshSettingsRows();
                    }
                    return;
                }
            }
            this._settingsRowsTries = 0;
            try { tab.display(); } catch (e) { /* settings closed meanwhile */ }
        }, 250);
    }

    // A saved note changes exactly one file, so the derived map is dropped and
    // rebuilt from cached texts on the next injection. Debounced because a
    // save can fire several events at once (e.g. sync + editor flush).
    scheduleNoteDotsRefresh() {
        // One rebuild at a time. STEP fires several navigation signals in a
        // row (URL swap, then verse rendering), and overlapping rebuilds fight
        // over the same webview and leave the page with no bars at all.
        if (this._noteDotsBusy) {
            this._noteDotsRefreshPending = true;
            return;
        }
        if (this._noteDotsRefreshTimer) clearTimeout(this._noteDotsRefreshTimer);
        this._noteDotsRefreshTimer = setTimeout(() => {
            this._noteDotsRefreshTimer = null;
            this.refreshNoteDots();
        }, 200);
    }

    // Re-scan the vault and re-inject bars into every open STEP webview.
    // Used after settings changes (e.g. type colours) so they apply immediately.
    refreshNoteDots() {
        // The open editors re-read their settings first, and always — even
        // when a scan is already running and this call cannot start another.
        this.refreshNoteBars();
        if (this._noteDotsBusy) { this._noteDotsRefreshPending = true; return null; }
        this._noteDotsBusy = true;
        // Watchdog: executeJavaScript can hang while the page is navigating,
        // and a wedged "busy" flag would block every future rebuild — the page
        // would then have no bars and no way to recover.
        if (this._noteDotsBusyTimer) clearTimeout(this._noteDotsBusyTimer);
        this._noteDotsBusyTimer = setTimeout(() => {
            this._noteDotsBusyTimer = null;
            if (!this._noteDotsBusy) return;
            console.warn("STEP Plugin: note scan timed out; retrying.");
            this._noteDotsBusy = false;
            this.scheduleNoteDotsRefresh();
        }, 15000);
        this._noteDotsCache = null;
        const jobs = [];
        for (const leaf of this.app.workspace.getLeavesOfType("webviewer")) {
            const wv = leaf.view?.webview;
            const url = leaf.view?.url || wv?.getURL?.() || "";
            if (wv && (url.includes("stepbible.org") || url.includes("localhost:8989"))) {
                jobs.push(this.injectNoteDots(wv).catch(e => console.error("STEP Plugin: refresh error:", e)));
            }
        }
        // Returned so a caller that needs the rebuilt data (the hover
        // popover, after a save) can wait for it instead of guessing.
        return Promise.all(jobs).finally(() => {
            this._noteDotsBusy = false;
            if (this._noteDotsBusyTimer) { clearTimeout(this._noteDotsBusyTimer); this._noteDotsBusyTimer = null; }
            if (this._noteDotsRefreshPending) {
                this._noteDotsRefreshPending = false;
                this.scheduleNoteDotsRefresh();
            }
        });
    }

    // Tell every open note editor to re-read its folder settings. Cheap and
    // idempotent: the fields are recomputed from the draft already in the
    // editor, so calling it twice changes nothing.
    refreshNoteBars() {
        for (const fn of Array.from(this._noteBarRefreshers || [])) {
            try { fn(); } catch (e) { console.error("STEP Plugin: note bar refresh failed:", e); }
        }
        // A colour change is one of the things that brings us here, and the
        // drag bar in the page wears the last note's colour.
        this.pushLastNoteColour();
    }

    // Hand every open STEP page the colour the next dragged range will wear.
    // The page only stores it until a drag starts, so this is cheap.
    pushLastNoteColour() {
        const colour = this.lastNoteColour();
        let leaves = [];
        try { leaves = this.app.workspace.getLeavesOfType("webviewer") || []; } catch (e) { return; }
        for (const leaf of leaves) {
            const wv = leaf && leaf.view && leaf.view.webview;
            if (!wv || typeof wv.executeJavaScript !== "function") continue;
            Promise.resolve(
                wv.executeJavaScript(`window.__stepLastNoteColour = ${JSON.stringify(colour)};`)
            ).catch(() => { });
        }
    }

    // Rebuild now and wait for the result.
    //
    // The scan is dropped the moment a note is saved (that is what makes the
    // bars redraw) and rebuilt asynchronously. A save fires several vault
    // events — the note write, the draft write, the draft delete — and any one
    // of them landing after a rebuild leaves the cache null again, with the
    // next rebuild only 200ms behind. A hover inside that window found no
    // record and gave up silently: no popover, until the page was reloaded and
    // the scan ran in full.
    //
    // So a caller that needs the data can ask for it and wait, rather than
    // reading whatever happens to be in the cache at that instant.
    async rebuildNoteDotsAndWait(timeoutMs) {
        const deadline = Date.now() + (timeoutMs || 4000);
        for (;;) {
            this._noteDotsCache = null;
            const job = this.refreshNoteDots();
            if (job) { try { await job; } catch (e) { /* rebuild errors are logged there */ } }
            if (this._noteDotsCache) return this._noteDotsCache;
            if (Date.now() > deadline) return null;
            // Busy with someone else's rebuild, or this one produced nothing:
            // give it a beat and try again.
            await new Promise((r) => setTimeout(r, 60));
        }
    }

    // Small badge in the top right of the STEP page while the initial vault
    // scan runs. A cold scan reads every markdown file, which can take a few
    // seconds on a big vault; without it the page looks like nothing is
    // happening.
    async setNotesLoading(webviewEl, on) {
        if (!webviewEl || typeof webviewEl.executeJavaScript !== "function") return;
        try {
            await webviewEl.executeJavaScript(`(function(){
                var id = "step-linker-loading";
                var el = document.getElementById(id);
                if (${on ? "true" : "false"}) {
                    if (!el) {
                        el = document.createElement("div");
                        el.id = id;
                        el.textContent = "Loading notes\u2026";
                        el.style.cssText = "position:fixed;top:8px;right:12px;z-index:2147483647;"
                            + "background:rgba(0,0,0,0.72);color:#fff;font:12px/1.4 sans-serif;"
                            + "padding:5px 10px;border-radius:4px;pointer-events:none;";
                        document.body.appendChild(el);
                    }
                } else if (el) {
                    el.remove();
                }
            })();`);
        } catch (e) {}
    }

    async injectNoteDots(webviewEl) {
        if (!webviewEl || typeof webviewEl.executeJavaScript !== "function") return;

        let res = null;
        try {
            const bookMap = BibleInformation.getBookMap();
            const toCanonical = (ref) => {
                const parts = ref.split(".");
                const lookup = parts[0].replace(/\s+/g, " ").trim().toLowerCase();
                let full = bookMap[lookup];
                // A STEP reference writes a book without its space ("1Samuel")
                // and a hand-typed one may keep it ("1 Samuel"). Neither form
                // may fall through: without this every multi-word book was
                // silently dropped.
                if (!full) {
                    const flat = lookup.replace(/\s+/g, "");
                    for (const k of Object.keys(bookMap)) {
                        if (k.replace(/\s+/g, "") === flat) { full = bookMap[k]; break; }
                    }
                }
                if (!full) return null;
                return [full.replace(/\s+/g, ""), parts[1], parts[2]].filter(x => x !== undefined).join(".");
            };

            // STEP 2: derive the vault map from the per-file text cache. The
            // cache is dropped whenever a note is saved, so there is no TTL: a
            // rebuild only re-reads files whose mtime moved.
            const now = Date.now();
            if (!this._noteDotsCache) {
                await this.setNotesLoading(webviewEl, true);
                try {
                const map = {}; // canonicalVerse -> Set of note basenames
                const bookRefs = {}; // bookName -> Set of note basenames (whole-book references)
                const files = this.app.vault.getMarkdownFiles();
                const linkRegex = /\[([^\]]+)\]\(([^)]*reference=([^)&\#]+)[^)]*)/g;
                // Plain markdown links as well as the "([...])"-wrapped form STEP
                // writes: notes in a folder category are hand-written, so they
                // may use either.
                // Popover content lives here for folder-category notes and list
                // sections alike.
                const typedData = { colourOf: {}, contentOf: {}, outlineOf: {} };

                // Resolve one link target to the canonical range its bar spans.
                // Ranges are written either in full on both sides
                // (Numbers.22-Numbers.24) or abbreviated (Numbers.22-24). The
                // abbreviated right side inherits the book — and the chapter when
                // the left side names a verse — so a note on Numbers 22-24 is not
                // mistaken for a note on Numbers 22.
                const resolveNoteRef = (rawRef) => {
                    let decoded = String(rawRef || "").trim();
                    try { decoded = decodeURIComponent(decoded); } catch (e) {}
                    const halves = decoded.split("-").map(s => s.trim());
                    const left = halves[0] || "";
                    let right = halves[1] || "";
                    const leftParts = left.split(".");
                    let canonR = right ? toCanonical(right) : null;
                    // A right side that does not name a book of its own is
                    // abbreviated: "Numbers.22-24" (chapter) or
                    // "Genesis.1.1-1.3" (chapter and verse). It inherits the
                    // book, and the chapter when the left side names a verse.
                    // Testing for a dot alone mistook "1.3" for a book name.
                    if (right && !canonR) {
                        // "Genesis.1.1-1.3" carries book and chapter already in
                        // its right side; only a bare verse number needs the
                        // chapter taken from the left side.
                        const inherited = right.includes(".")
                            ? [leftParts[0], right].join(".")
                            : (leftParts.length >= 3
                                ? [leftParts[0], leftParts[1], right].join(".")
                                : [leftParts[0], right].join("."));
                        const c2 = toCanonical(inherited);
                        if (c2) { right = inherited; canonR = c2; }
                    }
                    const canonL = toCanonical(left);
                    if (!canonL) return null;
                    return {
                        left, right, canonL, canonR,
                        key: canonL + (canonR ? "-" + canonR : ""),
                        raw: left + (right ? "-" + right : ""),
                    };
                };
                // Draw one reference's verses into the map, exactly as its bar
                // stretches over them.
                const fillNoteRef = (r, id) => {
                    const [bookL, chapL, verseL] = r.canonL.split(".");
                    const canonR = r.canonR;
                    const maxV = (c) => BibleInformation.getMaxVerse(bookL, parseInt(c, 10)) || 0;
                    // Book-only reference (no chapter): one solid bar across the
                    // whole book, exactly like any other reference.
                    if (!chapL) {
                        const lastChap = BibleInformation.getMaxChapter(bookL) || 0;
                        for (let c = 1; c <= lastChap; c++) {
                            for (let v = 1; v <= maxV(c); v++) {
                                const key = `${bookL}.${c}.${v}`;
                                (map[key] = map[key] || new Set()).add(id);
                            }
                        }
                        return;
                    }
                    const bookR = canonR ? canonR.split(".")[0] : bookL;
                    const chapR = canonR ? canonR.split(".")[1] : chapL;
                    const verseR = canonR ? (canonR.split(".")[2] || null) : null;
                    if (bookL !== bookR) return; // cross-book ranges unsupported for bars
                    for (let c = parseInt(chapL, 10); c <= parseInt(chapR, 10); c++) {
                        // No range (canonR null) means a single verse: end at verseL,
                        // NOT the last verse of the chapter.
                        const lastV = canonR
                            ? ((c === parseInt(chapR, 10) && verseR) ? parseInt(verseR, 10) : maxV(c))
                            : (verseL ? parseInt(verseL, 10) : maxV(c));
                        const firstV = (c === parseInt(chapL, 10)) ? (parseInt(verseL || "1", 10)) : 1;
                        for (let v = firstV; v <= lastV; v++) {
                            const key = `${bookL}.${c}.${v}`;
                            (map[key] = map[key] || new Set()).add(id);
                        }
                    }
                };
                // Title/label text without the wrapping brackets STEP puts
                // around its links: "Genesis 3", not "(Genesis 3)".
                const labelOfRef = (linkText) => String(linkText || "")
                    .trim().replace(/^[\[(]+/, "").replace(/[\])]+$/, "").trim();

                for (const file of files) {
                    // Files directly in the note-types folder are list notes
                    // (handled in the typed pass below); skip them here.
                    if (isDraftFilePath(file.path)) continue;
                    if (isListNotePath(file.path, this.settings.noteTypesFolder)) continue;
                    // Only folder categories are scanned. A note that is in
                    // neither a list nor a configured folder draws no bars, so
                    // it is skipped before its text is even read.
                    const fileSettings = this.folderSettingsFor(file.path);
                    if (!fileSettings.folder) continue;
                    const text = await this.readNoteText(file);
                    // A note with no reference link has no bar to draw.
                    if (!text.includes("reference=")) continue;

                    const barColour = fileSettings.colour || FALLBACK_BAR_COLOUR;

                    // FOLDER CATEGORY: a note in a configured folder is one
                    // segment of that category. The reference in the place the
                    // folder chose is its main passage; every other reference
                    // in the file is a crosslink to it — including in a note
                    // with no main passage at all.
                    if (fileSettings.folder) {
                        const category = fileSettings.folder.split("/").pop() || fileSettings.folder;
                        // The note is the segment, so its own title and stated
                        // source are what the title bar shows — never the
                        // reference, which the bar already carries. Both are
                        // read from where the folder keeps them.
                        const noteTitle = noteTitleOf(file, text);
                        const noteSource = folderSourceOf(text, fileSettings);

                        // The passage is the reference in the place the folder
                        // puts it: the note's first line, last line of prose, or
                        // first footnote.
                        const mainRefs = [];
                        const seenMain = new Set();
                        for (const item of folderMainRefs(text, fileSettings)) {
                            const rr = resolveNoteRef(item.raw);
                            if (!rr || seenMain.has(rr.key)) continue;
                            seenMain.add(rr.key);
                            mainRefs.push({ rr, linkText: item.text, hl: item.hl || null });
                        }
                        // The note's own passage can be several references: each
                        // draws a bar of its own, and every bar of the note
                        // names all of them, comma delimited, in its title.
                        const refList = mainRefs.map(m => m.rr.key);
                        // Read once: every bar of the note shows the same text.
                        const noteBody = folderNoteBodyForEdit(text, fileSettings);
                        const mainIdOf = new Map();
                        mainRefs.forEach(({ rr, linkText, hl }, i) => {
                            // One id per reference, so each main reference draws
                            // its own bar and is titled with its own passage.
                            const id = "N:" + file.path + ":main:" + rr.key + (i ? ":" + i : "");
                            mainIdOf.set(rr.key, id);
                            fillNoteRef(rr, id);
                            typedData.colourOf[id] = barColour;
                            typedData.contentOf[id] = {
                                label: file.basename,
                                // Every bar of one note belongs to one group: an
                                // anchored note with several references is one
                                // thing on the page, its bars widening and its
                                // crosslinks filling together.
                                group: "G:N:" + file.path,
                                // The folder is the note's category, and reads as
                                // its type in the popover and its list.
                                type: category,
                                title: noteTitle,
                                source: noteSource,
                                refText: labelOfRef(linkText),
                                refRaw: rr.raw,
                                refList: refList,
                                // The segment's text as the writer sees it: the passage and
                                // source lines belong to the fields, not the body.
                                text: noteBody,
                                path: file.path,
                                colour: barColour,
                                wholeNote: true,
                                // A note's own bar never marks its own file.
                                noMentions: true,
                                ownCanon: rr.key,
                                parentCanon: rr.key,
                                folder: fileSettings.folder,
                                noteSegment: true,
                                hl: hl || null,
                            };
                        });

                        // Every other reference is a crosslink, whether or not
                        // there is a main passage.
                        const parentId = mainRefs.length ? mainIdOf.get(mainRefs[0].rr.key) : null;
                        const parentCanon = mainRefs.length ? mainRefs[0].rr.key : "";
                        // A crosslink that says nothing the note's own passage
                        // does not already span — a reference to a verse inside
                        // the passage itself — draws no bar when the folder
                        // asks for that. The prose keeps the link either way;
                        // only the gutter bar goes.
                        const showScoped = fileSettings.showScopedCrosslinks !== false;
                        const scopedInside = (key) =>
                            !showScoped && refList.some(mainKey => canonContains(mainKey, key));
                        const seenCross = new Set();
                        // Every other reference is a crosslink.
                        for (const [, linkText, targetFull, refRaw] of text.matchAll(linkRegex)) {
                            const rr = resolveNoteRef(refRaw);
                            if (!rr || seenMain.has(rr.key) || seenCross.has(rr.key)) continue;
                            if (scopedInside(rr.key)) continue;
                            seenCross.add(rr.key);
                            const id = "X:" + file.basename + ":" + (parentId || "-") + ":" + rr.key;
                            fillNoteRef(rr, id);
                            typedData.colourOf[id] = barColour;
                            typedData.contentOf[id] = {
                                label: file.basename,
                                // A crosslink is attached to the note it was
                                // written in, so it shares that note's group
                                // (including a note with no main passage).
                                group: "G:N:" + file.path,
                                type: category,
                                title: noteTitle,
                                source: noteSource,
                                refText: labelOfRef(linkText),
                                refRaw: rr.raw,
                                hl: parseHighlightSpec((() => { try { return decodeURIComponent(targetFull || ""); } catch (e) { return targetFull || ""; } })()) || null,
                                searchRef: rr.raw,
                                crossRef: rr.key,
                                // The note's own passage, so its title bar names
                                // the note's references rather than this link's.
                                refList: refList,
                                // The segment's text as the writer sees it, scrolled to where
                                // this reference is mentioned.
                                text: noteBody,
                                colour: barColour,
                                wholeFile: true,
                                path: file.path,
                                parentId: parentId,
                                parentCanon: parentCanon,
                                parentTitle: noteTitle,
                                // A crosslink to the note's own passage must
                                // mark its mention in the body, not the first
                                // line that states it.
                                dropFirstMention: !!(parentCanon && rr.key === parentCanon),
                                folder: fileSettings.folder,
                                noteSegment: true,
                            };
                        }
                        continue;
                    }
                }

                const bookRefKeys = Object.keys(bookRefs);

                // TYPED NOTES: files in the user's note-types folder, one type
                // per file. Entries become bars coloured by type; crosslinks
                // (refs inside content) become bars in the crosslink colour
                // pointing at the section they live in.
                // (typedData is declared above: ordinary notes fill it too.)
                // Section index -> its typed entry id. Positional, because two
                // sections in one list note may share a reference and must stay
                // separate bars.
                const entryIdOf = {};
                const folderPath = (this.settings.noteTypesFolder || "").trim();
                if (folderPath) {
                    const prefix = folderPath.replace(/\/+$/, "");
                    // Direct children only: a subfolder of the list folder holds
                    // ordinary notes, handled by the plain-note scan above.
                    const typeFiles = this.app.vault.getMarkdownFiles()
                        .filter(f => isListNotePath(f.path, prefix) && !isDraftFilePath(f.path));
                    const palette = ["#c05761", "#8a6db1", "#3f7fae", "#b8860b", "#7a9a3f", "#a352cc", "#c87f3f"];
                    this.settings.typedColours = this.settings.typedColours || {};
                    let coloursDirty = false;
                    const addTypedRef = (refStr, key) => {
                        const [left, right] = refStr.split("-").map(s => s.trim());
                        const canonL = toCanonical(left);
                        const canonR = right ? toCanonical(right) : null;
                        if (!canonL) return;
                        const [bookL, chapL, verseL] = canonL.split(".");
                        // A typed whole-book reference ("Numbers") covers every
                        // verse of the book, so it still draws a bar and appears
                        // in the overflow list.
                        if (!chapL) {
                            const lastC = BibleInformation.getMaxChapter(bookL) || 0;
                            for (let c = 1; c <= lastC; c++) {
                                const mv = BibleInformation.getMaxVerse(bookL, c) || 0;
                                for (let v = 1; v <= mv; v++) {
                                    const k2 = `${bookL}.${c}.${v}`;
                                    (map[k2] = map[k2] || new Set()).add(key);
                                }
                            }
                            return;
                        }
                        const bookR = canonR ? canonR.split(".")[0] : bookL;
                        const chapR = canonR ? canonR.split(".")[1] : chapL;
                        const verseR = canonR ? (canonR.split(".")[2] || null) : null;
                        if (bookL !== bookR) return;
                        const maxV = (c) => BibleInformation.getMaxVerse(bookL, parseInt(c, 10)) || 0;
                        // chapter-only ref (reference=Genesis.1): whole chapter
                        const startV = verseL ? parseInt(verseL, 10) : 1;
                        for (let c = parseInt(chapL, 10); c <= parseInt(chapR, 10); c++) {
                            const lastV = canonR ? ((c === parseInt(chapR, 10) && verseR) ? parseInt(verseR, 10) : maxV(c)) : (verseL ? parseInt(verseL, 10) : maxV(c));
                            const firstV = (c === parseInt(chapL, 10)) ? startV : 1;
                            for (let v = firstV; v <= lastV; v++) {
                                const k2 = `${bookL}.${c}.${v}`;
                                (map[k2] = map[k2] || new Set()).add(key);
                            }
                        }
                    };
                    const refPart = (target) => {
                        const m = String(target || "").split("reference=")[1];
                        if (!m) return null;
                        const v = m.split("&")[0].trim();
                        return v ? stripHighlightFragment(v) : null;
                    };
                    for (let fi = 0; fi < typeFiles.length; fi++) {
                        const f = typeFiles[fi];
                        const base = f.basename;
                        if (!this.settings.typedColours[base]) {
                            this.settings.typedColours[base] = palette[fi % palette.length];
                            coloursDirty = true;
                        }
                        const colour = this.settings.typedColours[base];
                        const text = await this.readNoteText(f);
                        const parsed = parseTypedFile(text, base);
                        // Canonical range string for a raw reference, e.g.
                        // "Genesis.1.1" or "Genesis.1.1-Genesis.1.3" (null if unknown).
                        const canonRange = (rawRef) => {
                            const rp = refPart(rawRef);
                            if (!rp) return null;
                            const [l, r] = rp.split("-").map(s => s.trim());
                            const cl = toCanonical(l);
                            if (!cl) return null;
                            const cr = r ? toCanonical(r) : null;
                            return cr ? cl + "-" + cr : cl;
                        };
                        // A typed id is derived from what the section IS — its
                        // reference — not from its position in the file.
                        // Positional ids re-pointed every later section the
                        // moment one was inserted above it, so a bar already
                        // drawn kept its id and opened whatever section had
                        // taken that number: the note after the one you added.
                        // Duplicate references get an ordinal suffix so two
                        // sections on the same passage stay separate bars.
                        const usedIds = Object.create(null);
                        const stableId = (refStr, fallback) => {
                            const core = "T:" + base + ":" + (refStr || fallback);
                            const n = (usedIds[core] = (usedIds[core] || 0) + 1);
                            return n === 1 ? core : core + "#" + n;
                        };
                        parsed.entries.forEach((e, i) => {
                            const id = stableId(canonRange(e.refRaw), "noref-" + i);
                            // Every main reference on the section's first line
                            // draws its own bar and gets its own record, so each
                            // bar is titled with ITS reference. Sharing one
                            // record titled every bar with the section's first
                            // reference — a section starting from 22:1 and 22:4
                            // showed "Numbers 22:1" on both bars.
                            const mainRefs = (e.refs && e.refs.length ? e.refs : [{ refRaw: e.refRaw, refText: e.refText }]);
                            // Every reference the section's heading names, so
                            // each of its bars is titled with all of them.
                            const refList = mainRefs.map(r => canonRange(r.refRaw) || refPart(r.refRaw)).filter(Boolean);
                            mainRefs.forEach((r, ri) => {
                                // Single-reference sections keep the plain id;
                                // extra references get a suffix.
                                const refId = ri === 0 ? id : id + ":" + ri;
                                const rpMain = refPart(r.refRaw);
                                if (rpMain) addTypedRef(rpMain, refId);
                                typedData.colourOf[refId] = colour;
                                // A note's own bar never marks or scrolls the
                                // note's markdown: highlighting belongs to
                                // crosslinks only.
                                typedData.contentOf[refId] = {
                                    label: base,
                                    // Every bar of one section is one group; the
                                    // id is already the section's stable key.
                                    group: id,
                                    // The list a note belongs to is its type;
                                    // title and source come from its heading.
                                    type: base,
                                    title: e.title || "",
                                    source: e.source || "",
                                    refText: (r.refText || e.refText || ""),
                                    refRaw: r.refRaw,
                                    refList: refList,
                                    text: e.content,
                                    colour: colour,
                                    noMentions: true,
                                    ownCanon: canonRange(r.refRaw),
                                    // The file this section actually lives in.
                                    // Without it the path had to be guessed
                                    // from the notes folder + list name, which
                                    // fails for a note kept anywhere else.
                                    path: f.path,
                                    // Every bar of this section shows the same
                                    // section text, so stepping must not treat
                                    // them as three separate notes.
                                    sectionId: id,
                                    hl: parseHighlightSpec(r.refRaw) || null,
                                };
                            });
                            entryIdOf[e.index] = id;
                        });
                        // A reference repeated inside the same note (the text
                        // between one section's --- markers) draws a single bar,
                        // keyed on the resolved range so "Genesis.1.1" and
                        // "Genesis.1.1-1.1" collapse to one.
                        const seenCross = new Map();
                        const usedCrossIds = Object.create(null);
                        parsed.crosslinks.forEach((c, i) => {
                            const rp = refPart(c.refRaw);
                            const parentId = entryIdOf[c.target.index] || null;
                            // Keyed on the section it sits in and the range it
                            // points at, so a crosslink bar keeps its meaning
                            // when sections are added elsewhere.
                            const crossCore = "X:" + base + ":" + (parentId || "-") + ":" +
                                (canonRange(c.refRaw) || rp || "unknown");
                            const cN = (usedCrossIds[crossCore] = (usedCrossIds[crossCore] || 0) + 1);
                            const id = cN === 1 ? crossCore : crossCore + "#" + cN;
                            const canon = canonRange(c.refRaw) || rp || "?" + i;
                            // A crosslink to verses the section's own heading
                            // already covers adds no bar when the list says so:
                            // the section's bar spans them already. The link
                            // stays in the text; only the gutter bar goes.
                            const parentRec = parentId ? typedData.contentOf[parentId] : null;
                            const parentRefs = (parentRec && parentRec.refList) || [];
                            if ((this.settings.listScopedCrosslinks || {})[base] === false
                                && parentRefs.some(mk => canonContains(mk, canon))) return;
                            const dedupeKey = (parentId || "-") + "\u0000" + canon;
                            if (seenCross.has(dedupeKey)) return;
                            seenCross.set(dedupeKey, id);
                            // Every reference in a note's content gets a bar,
                            // including refs scoped to the note's own section
                            // (e.g. Genesis 1.2 inside a note on Genesis 1). They
                            // are treated exactly like any other crosslink.
                            if (rp) addTypedRef(rp, id);
                            // Every crosslink bar is a solid bar in the note type's
                            // colour, exactly like the section's own bar.
                            typedData.colourOf[id] = colour;
                            // The popover shows the WHOLE note file, not just the
                            // section: clicking the crosslink scrolls to the first
                            // place the linked verse is mentioned in the note.
                            let searchRef = rp || "";
                            try { searchRef = decodeURIComponent(searchRef); } catch (e) {}
                            // The popover shows only the section this reference
                            // was written in (the text under its parent entry),
                            // not the whole note file. The title stays the note's
                            // own reference either way.
                            const parentText = parentId && typedData.contentOf[parentId]
                                ? typedData.contentOf[parentId].text
                                : text;
                            // A crosslink pointing at the note's own reference would
                            // otherwise mark and scroll to the note's heading line
                            // first. That leading mention is dropped; only the
                            // crosslink's own spot in the body is marked.
                            const ownCanon = parentId && typedData.contentOf[parentId] ? typedData.contentOf[parentId].ownCanon : null;
                            const dropFirstMention = !!(ownCanon && canonRange(c.refRaw) === ownCanon);
                            const parentGroup = (parentId && typedData.contentOf[parentId] && typedData.contentOf[parentId].group) || ("G:X:" + id);
                            typedData.contentOf[id] = { label: base, group: parentGroup, refText: c.target.refText, refRaw: c.target.refRaw, hl: parseHighlightSpec(c.refRaw) || null, searchRef: searchRef, crossRef: canonRange(c.refRaw) || rp || "", title: c.target.title || "", type: base, source: c.target.source || "", text: parentText, colour: colour, wholeFile: true, parentId: parentId, dropFirstMention: dropFirstMention, path: f.path, parentCanon: ownCanon || "", parentTitle: (parentId && typedData.contentOf[parentId] ? typedData.contentOf[parentId].title : "") || "" };
                        });
                    }
                    if (coloursDirty) this.saveSettings();
                }
                // A typed section whose reference resolved to no verse at all
                // can never draw a bar. Say which one and why, instead of
                // leaving a note that is in the file but invisible on the page.
                try {
                    const placed = new Set();
                    for (const k of Object.keys(map)) map[k].forEach(id => placed.add(id));
                    const orphan = Object.keys(typedData.contentOf).filter(id =>
                        id.indexOf("X:") !== 0 && !placed.has(id));
                    if (orphan.length) {
                        console.warn("STEP Plugin: sections with no verses (no bar possible):",
                            orphan.map(id => id + " ref=" + (typedData.contentOf[id].refRaw || "?"))
                        );
                    }
                } catch (e) {}

                // serialise the complete map (untyped + typed) for the page
                const serialised = {};
                for (const k of Object.keys(map)) serialised[k] = Array.from(map[k]);
                const serialisedBookRefs = {};
                for (const k of bookRefKeys) serialisedBookRefs[k] = Array.from(bookRefs[k]);
                // True extent of each note in the whole Bible, not just on this
                // page: the page uses it to spot notes whose range runs off the
                // top or bottom of the screen (Numbers 22-24 while viewing
                // Numbers 23, say move to the overflow lane).
                const bounds = {};
                for (const k of Object.keys(serialised)) {
                    const b = canonBounds(k);
                    if (!b) continue;
                    for (const nb of serialised[k]) {
                        const cur = bounds[nb];
                        if (!cur) bounds[nb] = { start: b.start, end: b.end };
                        else {
                            if (b.start < cur.start) cur.start = b.start;
                            if (b.end > cur.end) cur.end = b.end;
                        }
                    }
                }
                this._noteDotsCache = { time: now, map: serialised, bookRefs: serialisedBookRefs, typedData, bounds };
                } finally {
                    await this.setNotesLoading(webviewEl, false);
                }
            }

            // A bar that is no longer in the vault can never be marked as
            // read again: drop its id, so a deleted, renamed or re-filed note
            // does not leave a name behind that no bar will ever match.
            try {
                const live = new Set(Object.keys((this._noteDotsCache.typedData || {}).contentOf || {}));
                for (const id of Array.from(this._barReadIds || [])) {
                    if (!live.has(id)) this._barReadIds.delete(id);
                }
            } catch (e) {}

            // STEP 3: push the FULL vault map + bookMap once per webview.
            // The page intersects it with the CURRENT verses at injection time,
            // so observer reruns during internal navigation always use fresh refs
            // (fixes the stale-data race where arrow navigation injected old-page data).
            await webviewEl.executeJavaScript(
                `window.__stepDotFullMap = ${JSON.stringify(this._noteDotsCache.map)};` +
                `window.__stepDotBookMap = ${JSON.stringify(bookMap)};` +
                `window.__stepBookRefs = ${JSON.stringify(this._noteDotsCache.bookRefs || {})};` +
                `window.__stepTypedData = ${JSON.stringify(this._noteDotsCache.typedData || { colourOf: {}, contentOf: {}, outlineOf: {} })};` +
                `window.__stepNoteBounds = ${JSON.stringify(this._noteDotsCache.bounds || {})};` +
                `window.__stepBookOrder = ${JSON.stringify(BibleInformation.getBookOrder())};` +
                `window.__stepBarColour = ${JSON.stringify(FALLBACK_BAR_COLOUR)};` +
                `window.__stepPinnedRight = ${this.settings.movePinnedBarsRight === true};` +
                `window.__stepPinnedIds = ${JSON.stringify(Array.from(this._barReadIds || []))};` +
                `window.__stepLastNoteColour = ${JSON.stringify(this.lastNoteColour())};` +
                // The versions the page names, left to right: the URL lists
                // them in column order, and the page's panels follow the
                // columns in document order. A link's #h fragment names its
                // own version, so a column is matched to it from here.
                `window.__stepVersionList = ${JSON.stringify((() => { try { return versionsOfUrl(webviewEl.getURL ? webviewEl.getURL() : ""); } catch (e) { return []; } })())};`);

            // 4b. Hand the page its DOM layer. StepInterfaceDOM is authored as
            // a real class at the bottom of this file and shipped across the
            // webview boundary as source, so this side only ever deals with the
            // result object it returns.
            res = await webviewEl.executeJavaScript(
                "(function(){" +
                StepInterfaceDOM.toString() +
                ";window.__stepDOM = new StepInterfaceDOM();" +
                "return window.__stepDOM.mount();})()"
            );

        } catch (err) {
            console.error("STEP Plugin: injectNoteDots error:", err);
        }
        if (!res) {
            // Surface the guest-side error instead of failing silently.
            try {
                const why = await webviewEl.executeJavaScript(
                    'JSON.stringify({inject: window.__stepLastInjectError || null, watch: window.__stepLastPageWatchError || null, verses: document.querySelectorAll(".verse").length})'
                );
                console.warn("STEP Plugin: inject produced no result:", why);
            } catch (e) {
                console.warn("STEP Plugin: inject produced no result (and the page did not answer).");
            }
        }
        if (res) {
            if (res.dbg) console.log("STEP Plugin: bars =>", "cont=" + res.cont, "verses=" + res.verses, res.dbg);
            else console.log("STEP Plugin: inject =>", "added=" + res.added, "verses=" + res.verses, "cont=" + res.cont);
        }    }



    async rewriteStepLinks() {
        // No cache invalidation here: every write below goes through
        // vault.modify, which raises the modify event that rebuilds the map.
        const files = this.app.vault.getMarkdownFiles();

        const activeList = this.settings.localVersions || [];
        const versionPart = activeList.length
            ? activeList.map(v => `version=${v}`).join("@")
            : "";

        for (const file of files) {
            let data = await this.app.vault.read(file);
            let updated = data;

            // CASE 1: Replace existing version block
            updated = updated.replace(
                /version=[A-Za-z0-9]+(?:@version=[A-Za-z0-9]+)*/g,
                versionPart
            );

            // CASE 2: Replace empty version block: q=@reference=
            updated = updated.replace(
                /q=@reference=/g,
                versionPart
                    ? `q=${versionPart}@reference=`
                    : `q=@reference=` // leave empty if no versions enabled
            );

            if (updated !== data) {
                await this.app.vault.modify(file, updated);
            }
        }

        new Notice("Updated Versions in Links");
    }
    async loadSettings() {
        const loadedData = await this.loadData() || {};
        if (loadedData.enabledVersions && !loadedData.globalVersions) {
            loadedData.globalVersions = [...loadedData.enabledVersions];
            loadedData.localVersions = [...loadedData.enabledVersions];
            delete loadedData.enabledVersions;
        }
        this.settings = Object.assign({}, DEFAULT_SETTINGS, loadedData);
        // The folder map must always exist and hold objects, whatever an older
        // or hand-edited data.json says.
        if (!this.settings.folderSettings || typeof this.settings.folderSettings !== "object") {
            this.settings.folderSettings = {};
        }
        if (!this.settings.listDefaultSources || typeof this.settings.listDefaultSources !== "object") {
            this.settings.listDefaultSources = {};
        }
        if (!this.settings.listTemplates || typeof this.settings.listTemplates !== "object") {
            this.settings.listTemplates = {};
        }
        if (!this.settings.noteOpenModes || typeof this.settings.noteOpenModes !== "object") {
            this.settings.noteOpenModes = {};
        }
        if (!this.settings.listShowPassage || typeof this.settings.listShowPassage !== "object") {
            this.settings.listShowPassage = {};
        }
        if (!this.settings.listGranularSelection || typeof this.settings.listGranularSelection !== "object") {
            this.settings.listGranularSelection = {};
        }
        if (!this.settings.listScopedCrosslinks || typeof this.settings.listScopedCrosslinks !== "object") {
            this.settings.listScopedCrosslinks = {};
        }
        if (!this.settings.listCaretTargets || typeof this.settings.listCaretTargets !== "object") {
            this.settings.listCaretTargets = {};
        }
        // Old settings files may still carry useLocalStepServer; it is ignored.
        delete this.settings.useLocalStepServer;
        // openReferenceInNewTab meant "fresh tab", which is what
        // alwaysOpenNewStepTab now says outright.
        if (loadedData.openReferenceInNewTab !== undefined) {
            this.settings.alwaysOpenNewStepTab = loadedData.openReferenceInNewTab !== false;
        }
        delete this.settings.openReferenceInNewTab;
        this.urlPrefix = LOCAL_STEP_BASE;
    }

    // BAR HOVER POPOVER: the guest page reports bar hovers over Electron's
    // sendToHost channel (mouse events over a webview guest never reach the
    // host document). Typed/crosslink bars open an Obsidian-managed popover
    // (real markdown: text, images, links) anchored at the webview's top right.

    // One StepInterfaceObsidian per STEP webview. Popover slots, pointer facts
    // and the highlight sequence belong to one panel, so two panels can never
    // fight over the same popover.
    barInterface(webviewEl) {
        let iface = this._barInterfaces.get(webviewEl);
        if (!iface) {
            iface = new StepInterfaceObsidian(this, webviewEl);
            this._barInterfaces.set(webviewEl, iface);
        }
        return iface;
    }

    // A popover is anchored to one webview. When the user moves to another tab
    // or the layout reflows, a box hanging off a panel that is no longer on
    // screen is just a stray: close them all.
    closeBarPopovers() {
        if (!this._barInterfaces) return;
        for (const iface of Array.from(this._barInterfaces.values())) {
            try { iface.closeAll(); } catch (e) {}
        }
    }


    // Every place a reference is mentioned in rendered note text: anchors whose
    // link points at the same passage, else plain-text hits for the reference.
    // Returns the marked elements in document order.
    findMentions(root, refRaw, needles, colour) {
        const spans = [];
        // Outline the mention in the colour of the bar it came from, rather
        // than tinting its background: the note's own text stays perfectly
        // readable and the marker still reads as belonging to that bar.
        const ink = String(colour || "").trim() || "rgb(190, 190, 163)";
        const mark = (el) => {
            el.classList.add("step-popover-mention");
            el.style.backgroundColor = "transparent";
            el.style.borderRadius = "3px";
            el.style.outline = "1.5px solid " + ink;
            el.style.outlineOffset = "1px";
            el.style.boxShadow = "none";
            el.style.color = "inherit";
            spans.push(el);
        };
        const target = String(refRaw || "").replace(/\s+/g, "").toLowerCase();
        if (target) {
            root.querySelectorAll("a").forEach((a) => {
                const h = a.getAttribute("href") || a.getAttribute("data-href") || "";
                const m = h.match(/reference=([^&#]+)/);
                if (!m) return;
                let v = m[1];
                try { v = decodeURIComponent(v); } catch (e) {}
                if (String(v).replace(/\s+/g, "").toLowerCase() === target) mark(a);
            });
        }
        if (spans.length) return spans;

        const escape = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const patterns = [];
        for (const n of needles || []) {
            const t = String(n || "").replace(/\s+/g, " ").trim();
            if (!t) continue;
            const re = new RegExp(t.split(" ").map(escape).join("\\s+"), "gi");
            if (!patterns.some(p => p.source === re.source)) patterns.push(re);
        }
        if (!patterns.length) return spans;

        const nodes = [];
        const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode: (n) => (n.parentElement && /^(SCRIPT|STYLE)$/.test(n.parentElement.tagName))
                ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
        });
        let node;
        while ((node = walker.nextNode())) nodes.push(node);

        for (const original of nodes) {
            if (!original.nodeValue || !original.parentNode) continue;
            // The node under the cursor is replaced as we split, so scan the
            // tail of the split rather than the original node — hence `let`,
            // not the for-of binding.
            let n = original;
            // One pass over a combined pattern: splitting the text mutates the
            // node the other patterns were about to scan.
            const combined = new RegExp(patterns.map(p => "(?:" + p.source + ")").join("|"), "gi");
            let m;
            while (n.nodeValue && (m = combined.exec(n.nodeValue)) !== null) {
                if (!m[0].length) { combined.lastIndex++; continue; }
                let textNode = n;
                if (m.index > 0) textNode = n.splitText(m.index);
                const after = textNode.splitText(m[0].length);
                const span = root.ownerDocument.createElement("span");
                span.textContent = textNode.nodeValue;
                textNode.parentNode.replaceChild(span, textNode);
                mark(span);
                n = after;
                if (!n.nodeValue) break;
                combined.lastIndex = 0;
            }
        }
        return spans;
    }

    // Kill Obsidian's hover tooltips on links rendered into a custom panel.
    // Attributes are not enough: Obsidian attaches hover listeners to the
    // anchor, so each link is replaced with a clean clone (no listeners, no
    // tooltip attributes) and given our own click handling back.
    stripLinkTooltips(root, sourcePath) {
        root.querySelectorAll("a").forEach(a => {
            const ext = a.classList.contains("external-link");
            const href = a.getAttribute("href") || "";
            const dataHref = a.getAttribute("data-href") || "";
            const clone = a.cloneNode(true);
            for (const attr of ["title", "aria-label", "data-tooltip", "aria-describedby"]) {
                clone.removeAttribute(attr);
                clone.querySelectorAll("[" + attr + "]").forEach(n => n.removeAttribute(attr));
            }
            clone.addEventListener("mouseover", () => {
                // Strip again on hover: Obsidian's post-processing can re-add
                // tooltip attributes after the initial render. Attributes are
                // removed, but the event is NOT stopped — Obsidian's page
                // preview (the grey hover popout) is a document-level handler
                // and needs the event to bubble.
                for (const attr of ["title", "aria-label", "data-tooltip", "aria-describedby"]) clone.removeAttribute(attr);
            });
            clone.addEventListener("click", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                if (ext) {
                    window.open(href, "_blank");
                    return;
                }
                const target = dataHref || href;
                if (!target) return;
                this.app.workspace.openLinkText(target, sourcePath || "", false);
            });
            a.replaceWith(clone);
        });

        // MarkdownRenderer post-processing is async; sweep once more after the
        // current task so late-added title attributes are cleared too.
        setTimeout(() => {
            root.querySelectorAll("a").forEach(a => {
                for (const attr of ["title", "aria-label", "data-tooltip", "aria-describedby"]) a.removeAttribute(attr);
            });
        }, 0);
    }

    async saveSettings() {
        await this.saveData(this.settings);
        this.urlPrefix = LOCAL_STEP_BASE;
    }

    // FOLDER SETTINGS ==========================================================
    // A vault path with no leading or trailing slash. "" is the vault root,
    // which is never a usable entry.
    normaliseFolderPath(p) {
        return String(p || "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
    }

    // Add an existing vault folder to the list. Returns "" on success, or the
    // reason it was refused (shown to the user as a Notice).
    addFolderSetting(path) {
        const p = this.normaliseFolderPath(path);
        if (!p) return "Pick a folder first.";
        const notes = this.normaliseFolderPath(this.settings.noteTypesFolder);
        if (notes && p === notes) {
            return "That is the Bible notes folder. Notes directly inside it are lists and keep their own settings.";
        }
        if (this.settings.folderSettings[p]) return `"${p}" is already in the list.`;
        const f = this.app.vault.getAbstractFileByPath(p);
        if (!f || !f.children) return `No vault folder "${p}".`;
        this.settings.folderSettings[p] = {
            mainPassage: false,
            colour: FALLBACK_BAR_COLOUR,
            template: "",
            refPlacement: DEFAULT_REF_PLACEMENT,
            srcPlacement: DEFAULT_SRC_PLACEMENT,
            openMode: DEFAULT_OPEN_MODE,
            showPassage: true,
            caretTarget: DEFAULT_CARET_TARGET,
            // References already covered by the note's own passage still draw
            // their crosslink bar until the reader says otherwise.
            showScopedCrosslinks: true,
        };
        return "";
    }

    removeFolderSetting(path) {
        const p = this.normaliseFolderPath(path);
        if (this.settings.folderSettings) delete this.settings.folderSettings[p];
    }

    // The deepest configured ancestor folder of a note path, or null.
    // Deepest wins: a note in "A/B/C" takes A/B/C's settings over A/B's.
    // The colour a new note made by the STEP drag gesture wears: the colour of
    // the note the reader was last in. Falls back to the place the Add tab
    // remembers when no note has been opened yet, then to the plain colour.
    lastNoteColour() {
        const p = String(this.settings.lastNotePath || "");
        if (p) {
            const s = this.folderSettingsFor(p);
            if (s && s.colour) return s.colour;
        }
        if (this.settings.lastAddDest) return this.destColour(this.settings.lastAddDest);
        return FALLBACK_BAR_COLOUR;
    }

    // Opened notes are remembered here, so the drag bar can be drawn in the
    // colour of the note just worked on rather than a colour of its own.
    rememberLastNote(filePath) {
        const p = String(filePath || "");
        if (!p || this.settings.lastNotePath === p) return;
        this.settings.lastNotePath = p;
        this.saveSettings();
        this.pushLastNoteColour();
    }

    // The bar colour a destination would give a new note, so the Add tab can
    // show it beside the folder's name before anything is written.
    destColour(dest) {
        const plainColour = FALLBACK_BAR_COLOUR;
        if (!dest) return plainColour;
        if (dest.kind === "list") {
            // A list keeps its own colour; a note that does not exist yet has
            // no name to look one up by, so it starts plain.
            if (!dest.file) return plainColour;
            return this.folderSettingsFor(dest.file).colour || plainColour;
        }
        return this.folderSettingsForDir(dest.path).colour || plainColour;
    }

    // Settings for a folder used as a destination, rather than for a file that
    // already lives somewhere. Resolves the folder itself, not its parent.
    folderSettingsForDir(dirPath) {
        const dir = String(dirPath || "").replace(/^\/+|\/+$/g, "");
        const plainColour = FALLBACK_BAR_COLOUR;
        const plain = {
            refPlacement: DEFAULT_REF_PLACEMENT,
            srcPlacement: DEFAULT_SRC_PLACEMENT,
            openMode: DEFAULT_OPEN_MODE,
            colour: plainColour,
            template: "",
        };
        if (!dir) return Object.assign({ mainPassage: false }, plain);
        // Pretend a file sits directly inside it: the closest-parent walk then
        // starts at this folder instead of at its parent.
        const hit = this.closestFolderSetting(dir + "/_");
        return {
            folder: hit ? hit.folder : "",
            mainPassage: hit ? hit.mainPassage === true : false,
            colour: (hit && hit.colour) || plainColour,
            template: (hit && hit.template) || "",
            refPlacement: placementOf(hit && hit.refPlacement, DEFAULT_REF_PLACEMENT),
            srcPlacement: placementOf(hit && hit.srcPlacement, DEFAULT_SRC_PLACEMENT),
            openMode: openModeOf(hit && hit.openMode),
            showScopedCrosslinks: !hit || hit.showScopedCrosslinks !== false,
        };
    }

    closestFolderSetting(filePath) {
        const all = this.settings.folderSettings || {};
        const dir = dirOfPath(String(filePath || "").replace(/^\/+/, ""));
        if (!dir) return null;
        const parts = dir.split("/").filter(Boolean);
        for (let i = parts.length; i > 0; i--) {
            const cand = parts.slice(0, i).join("/");
            if (all[cand]) return Object.assign({ folder: cand }, all[cand]);
        }
        return null;
    }

    // What applies to the note at `filePath`.
    //
    // Lists — markdown files directly inside the Bible notes folder — inherit
    // nothing: they keep their own per-list colour, their first line is always
    // the passage, and they are the only notes where blank lines split
    // sections. Everything else takes its closest configured ancestor folder,
    // falling back to the plain note colour.
    folderSettingsFor(filePath) {
        const path = String(filePath || "");
        const plainColour = FALLBACK_BAR_COLOUR;
        if (isListNotePath(path, this.settings.noteTypesFolder)) {
            const base = path.split("/").pop().replace(/\.md$/i, "");
            return {
                isList: true,
                folder: this.normaliseFolderPath(this.settings.noteTypesFolder),
                mainPassage: true,
                colour: (this.settings.typedColours || {})[base] || plainColour,
                template: "",
                refPlacement: DEFAULT_REF_PLACEMENT,
                srcPlacement: DEFAULT_SRC_PLACEMENT,
                openMode: openModeOf((this.settings.noteOpenModes || {})[base]),
                showPassage: (this.settings.listShowPassage || {})[base] !== false,
                caretTarget: caretTargetOf((this.settings.listCaretTargets || {})[base]),
                showScopedCrosslinks: (this.settings.listScopedCrosslinks || {})[base] !== false,
            };
        }
        const hit = this.closestFolderSetting(path);
        return {
            isList: false,
            folder: hit ? hit.folder : "",
            mainPassage: hit ? hit.mainPassage === true : false,
            colour: (hit && hit.colour) || plainColour,
            template: (hit && hit.template) || "",
            refPlacement: placementOf(hit && hit.refPlacement, DEFAULT_REF_PLACEMENT),
            srcPlacement: placementOf(hit && hit.srcPlacement, DEFAULT_SRC_PLACEMENT),
            openMode: openModeOf(hit && hit.openMode),
            showPassage: !hit || hit.showPassage !== false,
            caretTarget: caretTargetOf(hit && hit.caretTarget),
            showScopedCrosslinks: !hit || hit.showScopedCrosslinks !== false,
        };
    }

    // Where the editor for the note at `filePath` should open. A list answers
    // for itself (noteOpenModes, by basename); anything else takes its closest
    // configured folder's choice.
    noteOpenModeFor(filePath) {
        return openModeOf(this.folderSettingsFor(filePath).openMode);
    }

    // Whether that note's editor shows the passage above the note.
    noteShowPassageFor(filePath) {
        return this.folderSettingsFor(filePath).showPassage !== false;
    }

    // Where that note's editor puts the caret when it opens.
    noteCaretTargetFor(filePath) {
        return caretTargetOf(this.folderSettingsFor(filePath).caretTarget);
    }

    // A renamed folder moves every configured folder underneath it, and the
    // Bible notes folder itself, so settings follow the folder instead of being
    // silently orphaned.
    remapFolderSettings(oldPath, newPath) {
        const from = this.normaliseFolderPath(oldPath);
        const to = this.normaliseFolderPath(newPath);
        if (!from || !to || from === to) return;
        let changed = false;
        const notes = this.normaliseFolderPath(this.settings.noteTypesFolder);
        if (notes && (notes === from || notes.startsWith(from + "/"))) {
            this.settings.noteTypesFolder = to + notes.slice(from.length);
            changed = true;
        }
        const map = this.settings.folderSettings || {};
        for (const key of Object.keys(map)) {
            if (key !== from && !key.startsWith(from + "/")) continue;
            const next = to + key.slice(from.length);
            if (next === key) continue;
            map[next] = map[key];
            delete map[key];
            changed = true;
        }
        if (changed) {
            this.saveSettings();
            this.refreshNoteDots();
        }
    }

    // PLUGIN UNLOAD
    onunload() {
        if (this.linkPopout) this.linkPopout.destroy();
        if (this._barInterfaces) this.closeBarPopovers();
        console.log('STEP Bible Linker unloaded.');
    }
}
class BibleInformation {
    // Canonical book order (no spaces), used to compare references.
    static _bookOrder = [
        "Genesis",
        "Exodus",
        "Leviticus",
        "Numbers",
        "Deuteronomy",
        "Joshua",
        "Judges",
        "Ruth",
        "1Samuel",
        "2Samuel",
        "1Kings",
        "2Kings",
        "1Chronicles",
        "2Chronicles",
        "Ezra",
        "Nehemiah",
        "Esther",
        "Job",
        "Psalms",
        "Proverbs",
        "Ecclesiastes",
        "Song",
        "Isaiah",
        "Jeremiah",
        "Lamentations",
        "Ezekiel",
        "Daniel",
        "Hosea",
        "Joel",
        "Amos",
        "Obadiah",
        "Jonah",
        "Micah",
        "Nahum",
        "Habakkuk",
        "Zephaniah",
        "Haggai",
        "Zechariah",
        "Malachi",
        "Matthew",
        "Mark",
        "Luke",
        "John",
        "Acts",
        "Romans",
        "1Corinthians",
        "2Corinthians",
        "Galatians",
        "Ephesians",
        "Philippians",
        "Colossians",
        "1Thessalonians",
        "2Thessalonians",
        "1Timothy",
        "2Timothy",
        "Titus",
        "Philemon",
        "Hebrews",
        "James",
        "1Peter",
        "2Peter",
        "1John",
        "2John",
        "3John",
        "Jude",
        "Revelation"
    ];

    // Per-chapter verse counts. Index 0 is a placeholder so that chapter N is arr[N],
    // and the number of chapters in a book is arr.length - 1.
    static _verseCounts = {
        "Genesis": [0, 31, 25, 24, 26, 32, 22, 24, 22, 29, 32, 32, 20, 18, 24, 21, 16, 27, 33, 38, 18, 34, 24, 20, 67, 34, 35, 46, 22, 35, 43, 55, 32, 20, 31, 29, 43, 36, 30, 23, 23, 57, 38, 34, 34, 28, 34, 31, 22, 33, 26],
        "Exodus": [0, 22, 25, 22, 31, 23, 30, 25, 32, 35, 29, 10, 51, 22, 31, 27, 36, 16, 27, 25, 26, 36, 31, 33, 18, 40, 37, 21, 43, 46, 38, 18, 35, 23, 35, 35, 38, 29, 31, 43, 38],
        "Leviticus": [0, 17, 16, 17, 35, 19, 30, 38, 36, 24, 20, 47, 8, 59, 57, 33, 34, 16, 30, 37, 27, 24, 33, 44, 23, 55, 46, 34],
        "Numbers": [0, 54, 34, 51, 49, 31, 27, 89, 26, 23, 36, 35, 16, 33, 45, 41, 50, 13, 32, 22, 29, 35, 41, 30, 25, 18, 65, 23, 31, 40, 16, 54, 42, 56, 29, 34, 13],
        "Deuteronomy": [0, 46, 37, 29, 49, 33, 25, 26, 20, 29, 22, 32, 32, 18, 29, 23, 22, 20, 22, 21, 20, 23, 30, 25, 22, 19, 19, 26, 68, 29, 20, 30, 52, 29, 12],
        "Joshua": [0, 18, 24, 17, 24, 15, 27, 26, 35, 27, 43, 23, 24, 33, 15, 63, 10, 18, 28, 51, 9, 45, 34, 16, 33],
        "Judges": [0, 36, 23, 31, 24, 31, 40, 25, 35, 57, 18, 40, 15, 25, 20, 20, 31, 13, 31, 30, 48, 25],
        "Ruth": [0, 22, 23, 18, 22],
        "1Samuel": [0, 28, 36, 21, 22, 12, 21, 17, 22, 27, 27, 15, 25, 23, 52, 35, 23, 58, 30, 24, 42, 15, 23, 28, 23, 44, 25, 12, 25, 11, 31, 13],
        "2Samuel": [0, 27, 32, 39, 12, 25, 23, 29, 18, 13, 19, 27, 31, 39, 33, 37, 23, 29, 33, 43, 26, 22, 51, 39, 25],
        "1Kings": [0, 53, 46, 28, 34, 18, 38, 51, 66, 28, 29, 43, 33, 34, 31, 34, 34, 24, 46, 21, 43, 29, 53],
        "2Kings": [0, 18, 25, 27, 44, 27, 33, 20, 29, 37, 36, 21, 21, 25, 29, 38, 20, 41, 37, 37, 21, 26, 20, 37, 20, 30],
        "1Chronicles": [0, 54, 55, 24, 43, 26, 81, 40, 40, 44, 14, 47, 40, 14, 17, 29, 43, 27, 17, 19, 8, 30, 19, 32, 31, 31, 32, 34, 21, 30],
        "2Chronicles": [0, 17, 18, 17, 22, 14, 42, 22, 18, 31, 19, 23, 16, 22, 15, 19, 14, 19, 34, 11, 37, 20, 12, 21, 27, 28, 23, 9, 27, 36, 27, 21, 33, 25, 33, 27, 23],
        "Ezra": [0, 11, 70, 13, 24, 17, 22, 28, 36, 15, 44],
        "Nehemiah": [0, 11, 20, 32, 23, 19, 19, 73, 18, 38, 39, 36, 47, 31],
        "Esther": [0, 22, 23, 15, 17, 14, 14, 10, 17, 32, 3],
        "Job": [0, 22, 13, 26, 21, 27, 30, 21, 22, 35, 22, 20, 25, 28, 22, 35, 22, 16, 21, 29, 34, 30, 17, 25, 6, 14, 23, 28, 25, 31, 40, 22, 33, 37, 16, 33, 24, 41, 30, 32, 26, 17, 17],
        "Psalms": [0, 6, 12, 8, 8, 12, 10, 17, 9, 20, 18, 7, 9, 6, 7, 5, 11, 15, 50, 14, 9, 13, 31, 6, 10, 22, 12, 14, 9, 11, 12, 24, 11, 22, 22, 28, 12, 40, 22, 13, 17, 13, 11, 5, 26, 17, 11, 9, 14, 20, 23, 19, 9, 6, 7, 23, 13, 11, 11, 17, 12, 8, 12, 11, 10, 13, 20, 7, 35, 36, 5, 24, 20, 28, 23, 10, 12, 20, 72, 13, 19, 16, 8, 18, 12, 13, 17, 7, 18, 52, 17, 16, 15, 5, 23, 11, 13, 12, 9, 9, 5, 8, 28, 22, 35, 45, 48, 43, 13, 31, 7, 10, 10, 9, 8, 18, 19, 2, 29, 176, 7, 8, 9, 4, 8, 5, 6, 5, 6, 8, 8, 3, 18, 3, 3, 21, 26, 9, 8, 24, 13, 10, 7, 12, 15, 21, 10, 20, 14, 9, 6],
        "Proverbs": [0, 33, 22, 35, 27, 23, 35, 27, 36, 18, 32, 31, 28, 25, 35, 33, 33, 28, 24, 29, 30, 31, 29, 35, 34, 28, 28, 27, 28, 27, 33, 31],
        "Ecclesiastes": [0, 18, 26, 22, 16, 20, 12, 29, 17, 18, 20, 10, 14],
        "Song": [0, 17, 17, 11, 16, 16, 13, 13, 14],
        "Isaiah": [0, 31, 22, 26, 6, 30, 13, 25, 22, 21, 34, 16, 6, 22, 32, 9, 14, 14, 7, 25, 6, 17, 25, 18, 23, 12, 21, 13, 29, 24, 33, 9, 20, 24, 17, 10, 22, 38, 22, 8, 31, 29, 25, 28, 28, 25, 13, 15, 22, 26, 11, 23, 15, 12, 17, 13, 12, 21, 14, 21, 22, 11, 12, 19, 12, 25, 24],
        "Jeremiah": [0, 19, 37, 25, 31, 31, 30, 34, 22, 26, 25, 23, 17, 27, 22, 21, 21, 27, 23, 15, 18, 14, 30, 40, 10, 38, 24, 22, 17, 32, 24, 40, 44, 26, 22, 19, 32, 21, 28, 18, 16, 18, 22, 13, 30, 5, 28, 7, 47, 39, 46, 64, 34],
        "Lamentations": [0, 22, 22, 66, 22, 22],
        "Ezekiel": [0, 28, 10, 27, 17, 17, 14, 27, 27, 11, 22, 25, 28, 23, 23, 8, 63, 24, 32, 14, 49, 32, 31, 49, 27, 17, 21, 36, 26, 21, 26, 18, 32, 33, 31, 15, 38, 28, 23, 29, 49, 26, 20, 27, 31, 25, 24, 23, 35],
        "Daniel": [0, 21, 49, 30, 37, 31, 28, 28, 27, 27, 21, 45, 13],
        "Hosea": [0, 11, 23, 5, 19, 15, 11, 16, 14, 17, 15, 11, 15, 15, 10],
        "Joel": [0, 20, 32, 21],
        "Amos": [0, 15, 16, 15, 13, 27, 14, 17, 14, 15],
        "Obadiah": [0, 21],
        "Jonah": [0, 17, 10, 10, 11],
        "Micah": [0, 16, 13, 12, 13, 15, 16, 20],
        "Nahum": [0, 15, 13, 19],
        "Habakkuk": [0, 17, 20, 19],
        "Zephaniah": [0, 18, 15, 20],
        "Haggai": [0, 15, 23],
        "Zechariah": [0, 21, 13, 10, 14, 11, 15, 14, 23, 17, 12, 17, 14, 9, 21],
        "Malachi": [0, 14, 17, 18, 6],
        "Matthew": [0, 25, 23, 17, 25, 48, 34, 29, 34, 38, 42, 30, 50, 58, 36, 39, 28, 27, 35, 30, 34, 46, 46, 39, 51, 46, 75, 66, 20],
        "Mark": [0, 45, 28, 35, 41, 43, 56, 37, 38, 50, 52, 33, 44, 37, 72, 47, 20],
        "Luke": [0, 80, 52, 38, 44, 39, 49, 50, 56, 62, 42, 54, 59, 35, 35, 32, 31, 37, 43, 48, 47, 38, 71, 56, 53],
        "John": [0, 51, 25, 36, 54, 47, 71, 53, 59, 41, 42, 57, 50, 38, 31, 27, 33, 26, 40, 42, 31, 25],
        "Acts": [0, 26, 47, 26, 37, 42, 15, 60, 40, 43, 48, 30, 25, 52, 28, 41, 40, 34, 28, 41, 38, 40, 30, 35, 27, 27, 32, 44, 31],
        "Romans": [0, 32, 29, 31, 25, 21, 23, 25, 39, 33, 21, 36, 21, 14, 23, 33, 27],
        "1Corinthians": [0, 31, 16, 23, 21, 13, 20, 40, 13, 27, 33, 34, 31, 13, 40, 58, 24],
        "2Corinthians": [0, 24, 17, 18, 18, 21, 18, 16, 24, 15, 18, 33, 21, 14],
        "Galatians": [0, 24, 21, 29, 31, 26, 18],
        "Ephesians": [0, 23, 22, 21, 32, 33, 24],
        "Philippians": [0, 30, 30, 21, 23],
        "Colossians": [0, 29, 23, 25, 18],
        "1Thessalonians": [0, 10, 20, 13, 18, 28],
        "2Thessalonians": [0, 12, 17, 18],
        "1Timothy": [0, 20, 15, 16, 16, 25, 21],
        "2Timothy": [0, 18, 26, 17, 22],
        "Titus": [0, 16, 15, 15],
        "Philemon": [0, 25],
        "Hebrews": [0, 14, 18, 19, 16, 14, 20, 28, 13, 28, 39, 40, 29, 25],
        "James": [0, 27, 26, 18, 17, 20],
        "1Peter": [0, 25, 25, 22, 19, 14],
        "2Peter": [0, 21, 22, 18],
        "1John": [0, 10, 29, 24, 21, 21],
        "2John": [0, 13],
        "3John": [0, 15],
        "Jude": [0, 25],
        "Revelation": [0, 20, 29, 22, 11, 14, 17, 17, 13, 21, 11, 19, 17, 18, 20, 8, 21, 18, 24, 21, 15, 27, 21]
    };

    // Book names and accepted abbreviations.
    static _bookIndex = {
        "en": [
            { bookName: "Genesis", abbreviations: ["Gen", "Ge", "Gn"] },
            { bookName: "Exodus", abbreviations: ["Exod", "Ex"] },
            { bookName: "Leviticus", abbreviations: ["Lev", "Lv", "Le"] },
            { bookName: "Numbers", abbreviations: ["Num", "Nm", "Nu"] },
            { bookName: "Deuteronomy", abbreviations: ["Deut", "Dt", "De", "Du"] },
            { bookName: "Joshua", abbreviations: ["Josh", "Jos", "Jo"] },
            { bookName: "Judges", abbreviations: ["Judg", "Jdg", "Jgs"] },
            { bookName: "Ruth", abbreviations: ["Ruth", "Ru"] },
            { bookName: "1 Samuel", abbreviations: ["1 Sam", "1Sm", "1Sa"] },
            { bookName: "2 Samuel", abbreviations: ["2 Sam", "2Sm", "2Sa"] },
            { bookName: "1 Kings", abbreviations: ["1 Kgs", "1Kg", "1Ki"] },
            { bookName: "2 Kings", abbreviations: ["2 Kgs", "2Kg", "2Ki"] },
            { bookName: "1 Chronicles", abbreviations: ["1 Chr", "1 Chron", "1Ch"] },
            { bookName: "2 Chronicles", abbreviations: ["2 Chr", "2 Chron", "2Ch"] },
            { bookName: "Ezra", abbreviations: ["Ezra", "Ezr"] },
            { bookName: "Nehemiah", abbreviations: ["Neh", "Ne"] },
            { bookName: "Esther", abbreviations: ["Esth", "Est", "Es"] },
            { bookName: "Job", abbreviations: ["Job", "Jb"] },
            { bookName: "Psalms", abbreviations: ["Ps", "Pss", "Psalm"] },
            { bookName: "Proverbs", abbreviations: ["Prov", "Prv", "Pr"] },
            { bookName: "Ecclesiastes", abbreviations: ["Qoheleth", "Eccl", "Eccles", "Ec", "Qoh"] },
            { bookName: "Song", abbreviations: ["Song", "SS", "So", "Sg", "Song of Solomon", "SongofSongs"] },
            { bookName: "Isaiah", abbreviations: ["Isa", "Is"] },
            { bookName: "Jeremiah", abbreviations: ["Jer", "Je"] },
            { bookName: "Lamentations", abbreviations: ["Lam", "La"] },
            { bookName: "Ezekiel", abbreviations: ["Ezek", "Ezk", "Ez"] },
            { bookName: "Daniel", abbreviations: ["Dan", "Dn", "Da"] },
            { bookName: "Hosea", abbreviations: ["Hos", "Ho"] },
            { bookName: "Joel", abbreviations: ["Joel", "Joe", "Jl"] },
            { bookName: "Amos", abbreviations: ["Amos", "Am"] },
            { bookName: "Obadiah", abbreviations: ["Obad", "Ob"] },
            { bookName: "Jonah", abbreviations: ["Jonah", "Jon"] },
            { bookName: "Micah", abbreviations: ["Mic", "Mi"] },
            { bookName: "Nahum", abbreviations: ["Nah", "Na"] },
            { bookName: "Habakkuk", abbreviations: ["Hab", "Hb"] },
            { bookName: "Zephaniah", abbreviations: ["Zeph", "Zep"] },
            { bookName: "Haggai", abbreviations: ["Hag", "Hg"] },
            { bookName: "Zechariah", abbreviations: ["Zech", "Zec"] },
            { bookName: "Malachi", abbreviations: ["Mal", "Ml"] },
            { bookName: "Matthew", abbreviations: ["Matt", "Mat", "Mt"] },
            { bookName: "Mark", abbreviations: ["Mark", "Mar", "Mk"] },
            { bookName: "Luke", abbreviations: ["Luke", "Lk", "Lu"] },
            { bookName: "John", abbreviations: ["John", "Jn", "Jo"] },
            { bookName: "Acts", abbreviations: ["Acts", "Ac"] },
            { bookName: "Romans", abbreviations: ["Rom", "Rm", "Ro"] },
            { bookName: "1 Corinthians", abbreviations: ["1 Cor", "1 Co", "1C"] },
            { bookName: "2 Corinthians", abbreviations: ["2 Cor", "2 Co", "2C"] },
            { bookName: "Galatians", abbreviations: ["Gal", "Ga"] },
            { bookName: "Ephesians", abbreviations: ["Eph", "Ep"] },
            { bookName: "Philippians", abbreviations: ["Phil", "Php"] },
            { bookName: "Colossians", abbreviations: ["Col", "Co"] },
            { bookName: "1 Thessalonians", abbreviations: ["1 Thess", "1 Thes", "1Th"] },
            { bookName: "2 Thessalonians", abbreviations: ["2 Thess", "2 Thes", "2Th"] },
            { bookName: "1 Timothy", abbreviations: ["1 Tim", "1 Tm", "1 Ti", "1T"] },
            { bookName: "2 Timothy", abbreviations: ["2 Tim", "2 Tm", "2 Ti", "2T"] },
            { bookName: "Titus", abbreviations: ["Titus", "Tit", "Ti"] },
            { bookName: "Philemon", abbreviations: ["Phlm", "Philem", "Phm"] },
            { bookName: "Hebrews", abbreviations: ["Heb", "He"] },
            { bookName: "James", abbreviations: ["Jas", "Ja"] },
            { bookName: "1 Peter", abbreviations: ["1 Pet", "1Pet", "1peter", "1 Pt", "1P"] },
            { bookName: "2 Peter", abbreviations: ["2 Pet", "2Pet", "2peter", "2 Pt", "2P"] },
            { bookName: "1 John", abbreviations: ["1 John", "1 Jn", "1 Jo", "1J"] },
            { bookName: "2 John", abbreviations: ["2 John", "2 Jn", "2 Jo", "2J"] },
            { bookName: "3 John", abbreviations: ["3 John", "3 Jn", "3 Jo", "3J"] },
            { bookName: "Jude", abbreviations: ["Jude", "Ju"] },
            { bookName: "Revelation", abbreviations: ["Rev", "Re", "Rv"] }
        ]
    };

    // Short reference notes per book, shown when only a book is referenced.
    static _overviews = {
        // PENTATEUCH
        "Genesis": {
            name: "Genesis",
            chapters: 50,
            author: "Moses",
            location: "Wilderness (likely during Israel’s wanderings)",
            date: "c. 1446–1406 BC",
            synopsis: "Creation, the fall, the flood, and God’s covenant with Abraham, Isaac, Jacob, and Joseph."
        },
        "Exodus": {
            name: "Exodus",
            chapters: 40,
            author: "Moses",
            location: "Wilderness (Sinai region)",
            date: "c. 1446–1406 BC",
            synopsis: "God delivers Israel from Egypt, gives the Law, and instructs them to build the tabernacle."
        },
        "Leviticus": {
            name: "Leviticus",
            chapters: 27,
            author: "Moses",
            location: "Mount Sinai",
            date: "c. 1446–1406 BC",
            synopsis: "Laws for sacrifices, priesthood, purity, and holiness for Israel’s worship and daily life."
        },
        "Numbers": {
            name: "Numbers",
            chapters: 36,
            author: "Moses",
            location: "Wilderness (Sinai to Moab)",
            date: "c. 1446–1406 BC",
            synopsis: "Censuses, wilderness wanderings, rebellions, and God’s faithful guidance toward the Promised Land."
        },
        "Deuteronomy": {
            name: "Deuteronomy",
            chapters: 34,
            author: "Moses",
            location: "Plains of Moab",
            date: "c. 1406 BC",
            synopsis: "Moses’ final sermons, reviewing the Law and calling Israel to covenant faithfulness before entering Canaan."
        },

        // HISTORICAL (OT)
        "Joshua": {
            name: "Joshua",
            chapters: 24,
            author: "Joshua (with later editorial additions)",
            location: "Canaan",
            date: "c. 1406–1375 BC",
            synopsis: "Israel’s conquest and division of the Promised Land under Joshua’s leadership."
        },
        "Judges": {
            name: "Judges",
            chapters: 21,
            author: "Traditionally Samuel",
            location: "Israel",
            date: "c. 1050–1000 BC",
            synopsis: "Cycles of Israel’s sin, oppression, crying out, and deliverance through God‑raised judges."
        },
        "Ruth": {
            name: "Ruth",
            chapters: 4,
            author: "Traditionally Samuel",
            location: "Israel (Bethlehem)",
            date: "c. 1100–1000 BC (events earlier, in the time of the judges)",
            synopsis: "A Moabite woman’s loyalty leads to blessing and her inclusion in the line of David and Christ."
        },
        "1Samuel": {
            name: "1 Samuel",
            chapters: 31,
            author: "Traditionally Samuel, with later prophets (Nathan, Gad)",
            location: "Israel",
            date: "c. 1050–1000 BC",
            synopsis: "Transition from judges to monarchy: Samuel, Saul’s rise and fall, and David’s anointing."
        },
        "2Samuel": {
            name: "2 Samuel",
            chapters: 24,
            author: "Traditionally Nathan, Gad, and other court prophets",
            location: "Israel (Jerusalem)",
            date: "c. 1000–960 BC",
            synopsis: "David’s reign, his victories, sins, family turmoil, and God’s covenant promise to his house."
        },
        "1Kings": {
            name: "1 Kings",
            chapters: 22,
            author: "Unknown, traditionally a prophetic historian",
            location: "Israel/Judah (likely during exile)",
            date: "c. 560–540 BC",
            synopsis: "Solomon’s reign, the kingdom’s division, and the early history of Israel and Judah’s kings."
        },
        "2Kings": {
            name: "2 Kings",
            chapters: 25,
            author: "Unknown, traditionally a prophetic historian",
            location: "Exilic context (Babylon)",
            date: "c. 560–540 BC",
            synopsis: "The decline of Israel and Judah, leading to the fall of Samaria and Jerusalem and exile."
        },
        "1Chronicles": {
            name: "1 Chronicles",
            chapters: 29,
            author: "Unknown, traditionally Ezra",
            location: "Post‑exilic Judah",
            date: "c. 450–400 BC",
            synopsis: "Genealogies and a retelling of David’s reign with focus on worship and the temple."
        },
        "2Chronicles": {
            name: "2 Chronicles",
            chapters: 36,
            author: "Unknown, traditionally Ezra",
            location: "Post‑exilic Judah",
            date: "c. 450–400 BC",
            synopsis: "History of Judah’s kings, temple worship, and the fall of Jerusalem, ending with Cyrus’ decree."
        },
        "Ezra": {
            name: "Ezra",
            chapters: 10,
            author: "Ezra",
            location: "Babylon and Jerusalem",
            date: "c. 458–440 BC",
            synopsis: "Return from exile, rebuilding the temple, and Ezra’s reforms to restore covenant faithfulness."
        },
        "Nehemiah": {
            name: "Nehemiah",
            chapters: 13,
            author: "Nehemiah (with possible editorial additions)",
            location: "Susa and Jerusalem",
            date: "c. 445–430 BC",
            synopsis: "Rebuilding Jerusalem’s walls and renewing the people’s commitment to God’s Law."
        },
        "Esther": {
            name: "Esther",
            chapters: 10,
            author: "Unknown (possibly a Persian‑period Jew)",
            location: "Persian Empire (Susa)",
            date: "c. 460–430 BC",
            synopsis: "God’s providential preservation of the Jews through Esther and Mordecai in Persia."
        },

        // POETRY / WISDOM
        "Job": {
            name: "Job",
            chapters: 42,
            author: "Unknown (possibly early patriarchal era)",
            location: "Land of Uz",
            date: "Possibly second millennium BC (patriarchal period)",
            synopsis: "A righteous man’s suffering, dialogues on God’s justice, and God’s sovereign answer from the whirlwind."
        },
        "Psalms": {
            name: "Psalms",
            chapters: 150,
            author: "Multiple (David, Asaph, sons of Korah, others)",
            location: "Israel",
            date: "c. 1000–400 BC (compiled over centuries)",
            synopsis: "A collection of prayers, songs, and praises expressing the full range of human experience before God."
        },
        "Proverbs": {
            name: "Proverbs",
            chapters: 31,
            author: "Primarily Solomon, with other wise men",
            location: "Israel",
            date: "c. 970–700 BC (compiled)",
            synopsis: "Short sayings and teachings on wise living in the fear of the Lord."
        },
        "Ecclesiastes": {
            name: "Ecclesiastes",
            chapters: 12,
            author: "Traditionally Solomon (“Qoheleth”)",
            location: "Jerusalem",
            date: "c. 950–930 BC",
            synopsis: "Reflections on life’s vanity apart from God and the call to fear God and keep His commandments."
        },
        "Song": {
            name: "Song",
            chapters: 8,
            author: "Solomon",
            location: "Israel",
            date: "c. 950–930 BC",
            synopsis: "A poetic celebration of marital love, often seen as reflecting God’s love for His people."
        },

        // MAJOR PROPHETS
        "Isaiah": {
            name: "Isaiah",
            chapters: 66,
            author: "Isaiah son of Amoz",
            location: "Jerusalem",
            date: "c. 740–680 BC",
            synopsis: "Prophecies of judgment and hope, including strong messianic promises and visions of future restoration."
        },
        "Jeremiah": {
            name: "Jeremiah",
            chapters: 52,
            author: "Jeremiah the prophet",
            location: "Jerusalem (later Egypt)",
            date: "c. 627–580 BC",
            synopsis: "Warnings of coming judgment on Judah, calls to repentance, and promises of a new covenant."
        },
        "Lamentations": {
            name: "Lamentations",
            chapters: 5,
            author: "Traditionally Jeremiah",
            location: "Jerusalem (after its fall)",
            date: "c. 586–580 BC",
            synopsis: "Poetic laments over the destruction of Jerusalem, mingled with hope in God’s steadfast love."
        },
        "Ezekiel": {
            name: "Ezekiel",
            chapters: 48,
            author: "Ezekiel the priest‑prophet",
            location: "Babylon (among the exiles)",
            date: "c. 593–571 BC",
            synopsis: "Visions of God’s glory, judgment on Israel and the nations, and future restoration and a new temple."
        },
        "Daniel": {
            name: "Daniel",
            chapters: 12,
            author: "Daniel",
            location: "Babylon and Persia",
            date: "c. 605–536 BC",
            synopsis: "Narratives of faith in exile and apocalyptic visions of future kingdoms and God’s ultimate rule."
        },

        // MINOR PROPHETS
        "Hosea": {
            name: "Hosea",
            chapters: 14,
            author: "Hosea",
            location: "Northern Kingdom (Israel)",
            date: "c. 755–715 BC",
            synopsis: "Hosea’s marriage illustrates God’s faithful love toward an unfaithful people."
        },
        "Joel": {
            name: "Joel",
            chapters: 3,
            author: "Joel",
            location: "Judah",
            date: "c. 835–800 BC (conservative estimate)",
            synopsis: "A locust plague foreshadows the day of the Lord and God’s promise to pour out His Spirit."
        },
        "Amos": {
            name: "Amos",
            chapters: 9,
            author: "Amos, a shepherd from Tekoa",
            location: "Judah and Israel",
            date: "c. 760–750 BC",
            synopsis: "Oracles of judgment against social injustice and religious hypocrisy, with a promise of restoration."
        },
        "Obadiah": {
            name: "Obadiah",
            chapters: 1,
            author: "Obadiah",
            location: "Judah",
            date: "c. 586–550 BC",
            synopsis: "Judgment on Edom for its pride and violence, and the future triumph of the Lord’s kingdom."
        },
        "Jonah": {
            name: "Jonah",
            chapters: 4,
            author: "Traditionally Jonah",
            location: "Israel and Nineveh",
            date: "c. 780–760 BC",
            synopsis: "A reluctant prophet is sent to Nineveh, revealing God’s compassion for repentant sinners."
        },
        "Micah": {
            name: "Micah",
            chapters: 7,
            author: "Micah",
            location: "Judah",
            date: "c. 740–700 BC",
            synopsis: "Judgment on Samaria and Jerusalem, with promises of a coming ruler from Bethlehem."
        },
        "Nahum": {
            name: "Nahum",
            chapters: 3,
            author: "Nahum",
            location: "Judah",
            date: "c. 663–612 BC",
            synopsis: "Prophecy of Nineveh’s fall, showing God’s justice against oppressive nations."
        },
        "Habakkuk": {
            name: "Habakkuk",
            chapters: 3,
            author: "Habakkuk",
            location: "Judah",
            date: "c. 620–600 BC",
            synopsis: "A dialogue with God about evil and injustice, concluding with trust in God’s sovereign plan."
        },
        "Zephaniah": {
            name: "Zephaniah",
            chapters: 3,
            author: "Zephaniah",
            location: "Judah",
            date: "c. 640–620 BC",
            synopsis: "Warnings of the day of the Lord and promises of purification and restoration for a humble remnant."
        },
        "Haggai": {
            name: "Haggai",
            chapters: 2,
            author: "Haggai",
            location: "Jerusalem",
            date: "520 BC",
            synopsis: "Calls the returned exiles to rebuild the temple and promises God’s future glory."
        },
        "Zechariah": {
            name: "Zechariah",
            chapters: 14,
            author: "Zechariah",
            location: "Jerusalem",
            date: "c. 520–518 BC (visions) and later oracles",
            synopsis: "Visions and prophecies encouraging the rebuilding of the temple and pointing to the coming Messiah."
        },
        "Malachi": {
            name: "Malachi",
            chapters: 4,
            author: "Malachi",
            location: "Post‑exilic Judah",
            date: "c. 460–430 BC",
            synopsis: "Confronts spiritual apathy and promises a coming messenger before the day of the Lord."
        },

        // GOSPELS
        "Matthew": {
            name: "Matthew",
            chapters: 28,
            author: "Matthew the apostle",
            location: "Likely Syria or Palestine",
            date: "c. AD 50–65",
            synopsis: "Presents Jesus as the promised Messiah and King, fulfilling Old Testament prophecy."
        },
        "Mark": {
            name: "Mark",
            chapters: 16,
            author: "John Mark (associate of Peter)",
            location: "Likely Rome",
            date: "c. AD 50–60",
            synopsis: "A fast‑paced account of Jesus’ ministry, emphasizing His authority and servanthood."
        },
        "Luke": {
            name: "Luke",
            chapters: 24,
            author: "Luke the physician",
            location: "Likely Greece or Syria",
            date: "c. AD 60–62",
            synopsis: "An orderly narrative of Jesus’ life, highlighting His compassion for the marginalized."
        },
        "John": {
            name: "John",
            chapters: 21,
            author: "John the apostle",
            location: "Likely Ephesus",
            date: "c. AD 80–90",
            synopsis: "Emphasizes Jesus as the eternal Son of God, that readers may believe and have life in His name."
        },

        // ACTS
        "Acts": {
            name: "Acts",
            chapters: 28,
            author: "Luke",
            location: "Likely Rome",
            date: "c. AD 62",
            synopsis: "The spread of the gospel from Jerusalem to Rome through the apostles, especially Peter and Paul."
        },

        // PAULINE EPISTLES
        "Romans": {
            name: "Romans",
            chapters: 16,
            author: "Paul",
            location: "Corinth",
            date: "c. AD 56–57",
            synopsis: "A systematic exposition of the gospel, justification by faith, and life in Christ."
        },
        "1Corinthians": {
            name: "1 Corinthians",
            chapters: 16,
            author: "Paul",
            location: "Ephesus",
            date: "c. AD 54–55",
            synopsis: "Addresses church divisions, immorality, spiritual gifts, and the resurrection."
        },
        "2Corinthians": {
            name: "2 Corinthians",
            chapters: 13,
            author: "Paul",
            location: "Macedonia",
            date: "c. AD 55–56",
            synopsis: "Defends Paul’s ministry and highlights God’s power in weakness and generous giving."
        },
        "Galatians": {
            name: "Galatians",
            chapters: 6,
            author: "Paul",
            location: "Likely Antioch or Corinth",
            date: "c. AD 48–55 (early letter)",
            synopsis: "Defends justification by faith alone against legalism and insists on freedom in Christ."
        },
        "Ephesians": {
            name: "Ephesians",
            chapters: 6,
            author: "Paul",
            location: "Imprisonment (likely Rome)",
            date: "c. AD 60–62",
            synopsis: "Explores the believer’s position in Christ and the unity and conduct of the church."
        },
        "Philippians": {
            name: "Philippians",
            chapters: 4,
            author: "Paul",
            location: "Imprisonment (likely Rome)",
            date: "c. AD 60–62",
            synopsis: "A joyful letter encouraging humility, unity, and rejoicing in Christ in all circumstances."
        },
        "Colossians": {
            name: "Colossians",
            chapters: 4,
            author: "Paul",
            location: "Imprisonment (likely Rome)",
            date: "c. AD 60–62",
            synopsis: "Affirms Christ’s supremacy over all creation and warns against false teaching."
        },
        "1Thessalonians": {
            name: "1 Thessalonians",
            chapters: 5,
            author: "Paul",
            location: "Corinth",
            date: "c. AD 50–51",
            synopsis: "Encourages a young church in faith, love, hope, and readiness for Christ’s return."
        },
        "2Thessalonians": {
            name: "2 Thessalonians",
            chapters: 3,
            author: "Paul",
            location: "Corinth",
            date: "c. AD 51–52",
            synopsis: "Clarifies teaching about the day of the Lord and exhorts believers to steadfastness and work."
        },
        "1Timothy": {
            name: "1 Timothy",
            chapters: 6,
            author: "Paul",
            location: "Macedonia",
            date: "c. AD 62–64",
            synopsis: "Instructions to Timothy on church leadership, sound doctrine, and godly living."
        },
        "2Timothy": {
            name: "2 Timothy",
            chapters: 4,
            author: "Paul",
            location: "Imprisonment in Rome",
            date: "c. AD 64–67",
            synopsis: "Paul’s final letter, urging Timothy to endure, preach the Word, and remain faithful."
        },
        "Titus": {
            name: "Titus",
            chapters: 3,
            author: "Paul",
            location: "Possibly Macedonia or Nicopolis",
            date: "c. AD 62–64",
            synopsis: "Guidance for appointing elders and promoting sound doctrine and good works in Crete."
        },
        "Philemon": {
            name: "Philemon",
            chapters: 1,
            author: "Paul",
            location: "Imprisonment (likely Rome)",
            date: "c. AD 60–62",
            synopsis: "A personal appeal for Onesimus, a runaway slave, to be received as a brother in Christ."
        },

        // GENERAL EPISTLES
        "Hebrews": {
            name: "Hebrews",
            chapters: 13,
            author: "Unknown (traditionally Paul or a close associate)",
            location: "Unknown",
            date: "c. AD 60–70",
            synopsis: "Shows Christ’s superiority over all and encourages perseverance in faith amid persecution."
        },
        "James": {
            name: "James",
            chapters: 5,
            author: "James, the brother of Jesus",
            location: "Jerusalem",
            date: "c. AD 44–49",
            synopsis: "Practical teaching on living out genuine faith through works and godly wisdom."
        },
        "1Peter": {
            name: "1 Peter",
            chapters: 5,
            author: "Peter the apostle",
            location: "“Babylon” (likely Rome)",
            date: "c. AD 62–64",
            synopsis: "Encourages suffering believers with hope, holiness, and the example of Christ."
        },
        "2Peter": {
            name: "2 Peter",
            chapters: 3,
            author: "Peter the apostle",
            location: "Likely Rome",
            date: "c. AD 64–67",
            synopsis: "Warns against false teachers and reminds believers of Christ’s promised return."
        },
        "1John": {
            name: "1 John",
            chapters: 5,
            author: "John the apostle",
            location: "Likely Ephesus",
            date: "c. AD 85–95",
            synopsis: "Assures believers of eternal life and emphasizes love, obedience, and true doctrine."
        },
        "2John": {
            name: "2 John",
            chapters: 1,
            author: "John the apostle",
            location: "Likely Ephesus",
            date: "c. AD 85–95",
            synopsis: "A brief letter urging love and truth while rejecting false teachers."
        },
        "3John": {
            name: "3 John",
            chapters: 1,
            author: "John the apostle",
            location: "Likely Ephesus",
            date: "c. AD 85–95",
            synopsis: "Commends Gaius for hospitality and warns against Diotrephes’ pride and opposition."
        },
        "Jude": {
            name: "Jude",
            chapters: 1,
            author: "Jude, the brother of James",
            location: "Unknown",
            date: "c. AD 65–80",
            synopsis: "Urges believers to contend for the faith against false teachers and to remain in God’s love."
        },

        // REVELATION
        "Revelation": {
            name: "Revelation",
            chapters: 22,
            author: "John the apostle",
            location: "Island of Patmos",
            date: "c. AD 95–96",
            synopsis: "Apocalyptic visions revealing Christ’s ultimate victory, final judgment, and the new creation."
        }
    };

    static _flatMap = null;

    // Canonical book order, e.g. for comparing two references' positions.
    static getBookOrder() {
        return BibleInformation._bookOrder;
    }

    // Flat lookup map: "1 peter" → "1Peter", "ps" → "Psalms", "song of solomon" → "Song".
    static getBookMap() {
        if (!BibleInformation._flatMap) {
            const flatMap = {};
            for (const item of BibleInformation._bookIndex.en) {
                const standardName = item.bookName.trim();
                flatMap[standardName.toLowerCase()] = standardName;
                item.abbreviations.forEach(abbr => {
                    flatMap[abbr.replace(/\s+/g, ' ').trim().toLowerCase()] = standardName;
                });
            }
            BibleInformation._flatMap = flatMap;
        }
        return BibleInformation._flatMap;
    }

    // Verse counts for a book, or null if the book is unknown.
    static _chapterVerses(book) {
        if (!book) return null;
        return BibleInformation._verseCounts[String(book).replace(/\s+/g, '')] || null;
    }

    // Number of chapters in a book, derived from the verse counts. Null if unknown.
    static getMaxChapter(book) {
        const arr = BibleInformation._chapterVerses(book);
        return arr ? arr.length - 1 : null;
    }

    // Number of verses in a chapter. Null if the book or chapter is unknown.
    static getMaxVerse(book, chapter) {
        const arr = BibleInformation._chapterVerses(book);
        if (!arr) return null;
        if (chapter < 1 || chapter >= arr.length) return null;
        return arr[chapter];
    }

    // Overview for a book (name, chapters, author, location, date, synopsis). Null if unknown.
    static getBookOverview(book) {
        if (!book) return null;
        return BibleInformation._overviews[book] || null;
    }
}
class StepInterfaceDOM {
    constructor() {
        // Latest layout pass. Mounting always builds a new instance, so these
        // start empty; the payload arrives on window.__step* before mount().
        this.panels = [];
        this.verses = [];
    }

    // Entry point. Installs the window.__step* aliases, the listeners and
    // the observer, then does one synchronous layout pass and returns its
    // summary. Any throw is recorded for the host to read back instead of
    // failing invisibly.
    mount() {
        try {
            this.installAliases();
            this.installHoverHooks();
            this.installObserver();

            if (window.__stepDotObserver) window.__stepDotObserver.disconnect();
            let res = null;
            try { res = this.inject(); } finally {
                if (window.__stepDotObserve) window.__stepDotObserve();
            }
            this.installPageWatch();
            // The chip in the page is gone; a build that drew one may have
            // left it behind, so clear it rather than leave a dead button.
            const staleChip = document.getElementById("step-linker-addnote");
            if (staleChip) staleChip.remove();
            // …and draw this build's chip in its place. Every mount rebuilds
            // it, so the handlers it carries are always this build's.
            this.mountAddChip();
            window.__stepLastInjectError = null;
            return res;
        } catch (e) {
            window.__stepLastInjectError = e && e.message ? e.message : String(e);
            return null;
        }
    }

    // The window.__step* entry points that this class and the host both call.
    // Re-bound on every mount, resolving through window.__stepDOM, so a
    // rebuilt page never runs a stale copy of this code.
    installAliases() {
        window.__stepInjectDots = () => window.__stepDOM.inject();
        // The host owns which notes stay underlined; the page can add one of
        // its own (a plain note bar's mouseenter). Two setters, one painter,
        // so neither can wipe the other.
        window.__stepHighlight = (entries) => window.__stepDOM.highlight(entries);
        window.__stepSetSelfLit = (entry) => window.__stepDOM.setSelfLit(entry);
        window.__stepInLane = (id, page) => window.__stepDOM.inLane(id, page);
        window.__stepHoldBars = (byPage) => window.__stepDOM.holdBars(byPage);
        // The host owns which notes are pinned; the page owns where a pinned
        // bar is drawn. Ids only, so the page never has to understand pins.
        window.__stepSetPinned = (ids) => window.__stepDOM.setPinned(ids);
        window.__stepBarState = (state) => window.__stepDOM.barState(state);
        window.__stepLaneOf = (page) => window.__stepDOM.laneOf(page);
        window.__stepBarAt = (x, y) => window.__stepDOM.barAt(x, y);
        // "Is this passage already in front of me?" The host asks before it
        // fetches text, so a verse the reader can already see needn't be
        // re-read from the server.
        window.__stepVisibleRefs = (refs) => window.__stepDOM.visibleRefs(refs);
        // window.__stepNotifyPage is installed by installPageWatch(), which
        // owns the page key it compares against.
    }

    // A small floating button in the STEP page. With verses selected, it opens
    // the plugin's Add note tab with those verses filled in. STEP's own toolbar
    // is collapsed by the plugin, so this sits on its own in the top right.
    mountAddChip() {
        const CHIP_VERSION = "3";
        let chip = document.getElementById("step-linker-addnote");
        // A chip left behind by an older build speaks an older message that an
        // older listener answers by opening an older dialog. The stamp makes
        // this build replace it rather than reuse it, so there is only ever
        // one chip and it always speaks the message the host now understands.
        if (chip && chip.dataset && chip.dataset.stepChip !== CHIP_VERSION) {
            chip.remove();
            chip = null;
        }
        if (!chip) {
            chip = document.createElement("div");
            chip.id = "step-linker-addnote";
            chip.dataset.stepChip = CHIP_VERSION;
            chip.textContent = "+ Add note";
            chip.title = "Add a step note for the verses you have selected";
            chip.style.cssText = "position:fixed;top:8px;left:12px;z-index:2147483646;"
                + "background:rgba(20,20,20,0.82);color:#fff;font:12px/1.4 sans-serif;"
                + "padding:5px 10px;border-radius:4px;cursor:pointer;user-select:none;"
                + "border:1px solid rgba(255,255,255,0.25);";
            // Selection is captured on press: the click itself can clear it.
            chip.addEventListener("pointerdown", (e) => {
                e.stopPropagation();
                const r = this.selectedRefs();
                if (r.length) window.__stepAddNoteRefs = r;
                try {
                    const hl = this.selectionHighlight();
                    if (hl && hl.length) window.__stepAddNoteHl = hl;
                } catch (err) { /* no words: no highlight */ }
                if (r.length) window.__stepAddNoteAt = Date.now();
            });
            chip.addEventListener("click", (e) => {
                e.stopPropagation();
                e.preventDefault();
                const refs = (window.__stepAddNoteRefs && window.__stepAddNoteRefs.length)
                    ? window.__stepAddNoteRefs
                    : this.selectedRefs();
                const hl = window.__stepAddNoteHl || null;
                window.__stepAddNoteRefs = null;
                window.__stepAddNoteHl = null;
                console.log("__STEPBLADDNOTE2__" + JSON.stringify({ refs: refs || [], hl: hl || [] }));
            });
            document.body.appendChild(chip);
        }
        this.placeAddChip(chip);
        // Keep the last selection that had verses in it, so a press that has
        // already cleared the selection still has something to work with.
        // One listener, this build's: a stale one left by an earlier build
        // is removed rather than kept alongside it (its body would not know
        // about the words the selection covers).
        if (typeof window.__stepSelHookFn === "function") {
            try { document.removeEventListener("selectionchange", window.__stepSelHookFn); } catch (e) { /* gone */ }
        }
        window.__stepSelHookFn = () => {
            const r = window.__stepDOM ? window.__stepDOM.selectedRefs() : [];
            if (r && r.length) {
                window.__stepAddNoteRefs = r;
                window.__stepAddNoteAt = Date.now();
                try {
                    const hl = window.__stepDOM.selectionHighlight();
                    window.__stepAddNoteHl = (hl && hl.length) ? hl : null;
                } catch (e) { /* words are only needed when there are some */ }
            }
        };
        document.addEventListener("selectionchange", window.__stepSelHookFn);
        window.__stepSelHook = true;
    }

    // The chip sits in the middle of the STEP page, on the toolbar's own row
    // rather than next to STEP's search controls, so it reads as part of the
    // toolbar while staying out of the way of the text on either side. STEP's
    // toolbar markup differs between builds, so the row is taken from a short
    // list of likely selectors, then from any visible search-ish element in
    // the bar. If none is found the chip keeps its fallback row at the top.
    placeAddChip(chip) {
        const nav = document.getElementById("stepnavbar");
        const root = nav || document.body;
        const anchor = (() => {
            const direct = ["#srchButton", "#searchButton", "#srchInput",
                "input[type=search]", "#mainSearchDiv", "#searchDiv",
                "#srchDropdown", "#searchmenu"];
            for (const sel of direct) {
                let el = null;
                try { el = root.querySelector(sel); } catch (e) { el = null; }
                if (el && el.getBoundingClientRect().width > 0) return el;
            }
            const cands = Array.from(root.querySelectorAll(
                "[id*=srch], [id*=earch], [class*=search]"
            )).filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
            });
            return cands.length ? cands[cands.length - 1] : null;
        })();

        // The chip is centred across the page rather than tucked against the
        // search controls. The centre is taken from the widest column of
        // verses rather than the window, so a narrow side pane on the right
        // (or left) does not pull it off the main text.
        const centreX = () => {
            const de = document.documentElement;
            const vw = (de && de.clientWidth) || window.innerWidth || 0;
            let best = null;
            const panels = Array.isArray(window.__stepPanels) ? window.__stepPanels : [];
            for (const p of panels) {
                const c = p && p.cont;
                if (!c || !c.getBoundingClientRect) continue;
                // A panel with no element of its own reports the page body;
                // its rect says nothing about the column, so skip it.
                if (c === document.body || c === document.documentElement) continue;
                const rr = c.getBoundingClientRect();
                if (!(rr.width > 0)) continue;
                if (!best || rr.width > best.width) best = rr;
            }
            if (best) return best.left + best.width / 2;
            return vw / 2;
        };

        const apply = () => {
            if (!chip.isConnected) return false;
            const de = document.documentElement;
            const vw = (de && de.clientWidth) || window.innerWidth || 0;
            const w = chip.offsetWidth || 0;
            const left = Math.max(4, Math.min(Math.round(centreX() - w / 2), Math.max(4, vw - w - 4)));
            chip.style.left = left + "px";
            if (!anchor || !anchor.isConnected) {
                chip.style.top = "8px";
                return false;
            }
            const r = anchor.getBoundingClientRect();
            if (!r.width) return false;
            chip.style.top = Math.round(r.top + (r.height - chip.offsetHeight) / 2) + "px";
            return true;
        };

        // The toolbar is built after the page's first paint, so keep trying
        // briefly rather than settling for the fallback position.
        if (!apply()) {
            let tries = 0;
            const iv = setInterval(() => {
                tries++;
                if (apply() || tries > 20 || !chip.isConnected) clearInterval(iv);
            }, 100);
        }
        if (!window.__stepChipReplace) {
            window.__stepChipReplace = true;
            const replace = () => {
                const c = document.getElementById("step-linker-addnote");
                if (c) this.placeAddChip(c);
            };
            window.addEventListener("resize", replace);
            document.addEventListener("scroll", replace, true);
        }
    }

    // Canonical references of the verses the selection covers, in reading
    // order, panel by panel. A partly selected verse counts as selected.
    selectedRefs() {
        const refs = [];
        try {
            const sel = window.getSelection();
            if (!sel || !sel.rangeCount || sel.isCollapsed) return refs;
            const seen = new Set();
            (window.__stepVerses || []).forEach(v => {
                if (!v.verse || !v.canon || seen.has(v.canon)) return;
                let hit = false;
                for (let i = 0; i < sel.rangeCount && !hit; i++) {
                    try { hit = sel.getRangeAt(i).intersectsNode(v.verse); } catch (e) { hit = false; }
                }
                if (hit) { seen.add(v.canon); refs.push(v.canon); }
            });
        } catch (e) {}
        return refs;
    }

    // The words the selection covers, verse by verse, as the "granular"
    // highlight is written: one entry per selected verse with the ranges of
    // its own words (numbered from 1 within that verse, a partly selected
    // word counting whole) and the verse's word count, which is what the
    // numbering needs to be joined up across a reference. The host turns
    // these into the #h fragment. Null when no word is covered.
    selectionHighlight() {
        try {
            const sel = window.getSelection();
            if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
            const selRanges = [];
            for (let i = 0; i < sel.rangeCount; i++) {
                try { selRanges.push(sel.getRangeAt(i)); } catch (e) { /* skip */ }
            }
            if (!selRanges.length) return null;
            const covers = (node, start, end) => {
                const wr = document.createRange();
                wr.setStart(node, start);
                wr.setEnd(node, end);
                for (const s of selRanges) {
                    try {
                        if (wr.compareBoundaryPoints(Range.START_TO_END, s) > 0
                            && wr.compareBoundaryPoints(Range.END_TO_START, s) < 0) return true;
                    } catch (e) { /* other document */ }
                }
                return false;
            };
            const out = [];
            const seen = new Set();
            (window.__stepVerses || []).forEach(v => {
                if (!v || !v.verse || !v.canon || seen.has(v.canon)) return;
                let hit = false;
                for (const s of selRanges) {
                    try { if (s.intersectsNode(v.verse)) { hit = true; break; } } catch (e) { /* skip */ }
                }
                if (!hit) return;
                seen.add(v.canon);
                const words = this._verseWords(v.verse);
                const ranges = [];
                words.forEach((w, i) => {
                    if (!covers(w.node, w.start, w.end)) return;
                    const n = i + 1;
                    const last = ranges[ranges.length - 1];
                    if (last && n === last[1] + 1) last[1] = n;
                    else ranges.push([n, n]);
                });
                if (!ranges.length) return;
                out.push({ version: v.__ver || "", canon: v.canon, words: ranges, count: words.length });
            });
            return out.length ? out : null;
        } catch (e) { return null; }
    }

    // What the last selection covered: the live one when there is still one,
    // else the one the page kept for the chip. Pressing a shortcut can take
    // the focus out of this page a moment before the host asks, and the
    // selection goes with it, so the last selection that had verses answers
    // instead — but only while it is fresh, or a shortcut pressed long after
    // the selection was abandoned would open on it.
    rememberedSelection() {
        const live = this.selectedRefs();
        if (live && live.length) {
            let hl = null;
            try { hl = this.selectionHighlight(); } catch (e) { hl = null; }
            return { refs: live, hl: hl || null };
        }
        const at = Number(window.__stepAddNoteAt || 0);
        const fresh = at > 0 && (Date.now() - at) < 300000;
        const refs = Array.isArray(window.__stepAddNoteRefs) ? window.__stepAddNoteRefs.slice() : [];
        if (!fresh || !refs.length) return { refs: [], hl: null };
        return { refs, hl: window.__stepAddNoteHl || null };
    }

    // One layout pass. Idempotent: bars are duplicate-guarded per note and
    // stale ones are removed, so calling it any number of times is safe.
    inject() {
        const fullMap = window.__stepDotFullMap || {};
        const bookMap = window.__stepDotBookMap || {};
        const toCanon = (ref) => {
            const parts = ref.split(".");
            const full = bookMap[parts[0].toLowerCase()];
            if (!full) return null;
            return [full.replace(/\s+/g, ""), parts[1], parts[2]].filter(x => x !== undefined).join(".");
        };

        if (!document.getElementById("step-linker-dot-style")) {
            const style = document.createElement("style");
            style.id = "step-linker-dot-style";
            // The bar-underline colour: the bar's own colour, semi-transparent.
            // Built here rather than in CSS so it follows the setting.
            const barRgba = (() => {
                const raw = String(window.__stepBarColour || "#17758f").trim().replace("#", "");
                const hex = raw.length === 3
                    ? raw.split("").map(c => c + c).join("")
                    : raw;
                const n = parseInt(hex, 16);
                if (isNaN(n) || hex.length !== 6) return "rgba(23,117,143,0.55)";
                const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
                return "rgba(" + r + "," + g + "," + b + ",0.55)";
            })();
            style.textContent = [
                "div.verse { position: relative; }",
                // NOTE: no padding rule here — the adaptive gutter is set
                // as an inline style on the passage container below, and a
                // stylesheet !important would override it.
                ".step-note-bar {",
                "  position: absolute; top: 0;",
                "  width: 4px; min-height: 10px;",
                "  background: " + (window.__stepBarColour || "#17758f") + "; opacity: 0.7;",
                "  border-radius: 2px;",
                "  cursor: pointer; z-index: 10;",
                "  transition: opacity 0.12s ease, width 0.12s ease;",
                "}",
                // Crosslinks (refs inside note content) are hollow:
                // stroke only, a little wider so the stroke reads.
                ".step-note-bar[data-cross='1'] { width: 5px; background: transparent; }",
                // A typed bar widens the moment the pointer is on
                // it. data-hold carries the same widened width so
                // the bar stays wide while its popover is open —
                // including after the pointer moves onto the
                // popover, or onto another bar.
                // Widening is armed by the guest's own hit test, not by
                // CSS :hover. :hover is continuous browser hit testing;
                // the report that opens a note is sampled at mousemove.
                // The two disagree at a bar's edge, and that gap is what
                // let a brushed bar widen with no note and no underline.
                // data-armed is set on exactly the bar that will be
                // reported, so the three cannot part company.
                ".step-note-bar[data-typed='1'][data-armed='1'] { width: 6px; opacity: 1; }",
                ".step-note-bar[data-typed='1'][data-cross='1'][data-armed='1'] { width: 7px; opacity: 1; }",
                ".step-note-bar[data-hold='1'] { opacity: 1; width: 6px; }",
                ".step-note-bar[data-hold='1'][data-cross='1'] { width: 7px; }",
                // A crosslink widens its section bar on hover, the
                // same instant the crosslink itself widens. Kept on
                // its own attribute so the host's hold sync can't
                // clear it.
                ".step-note-bar[data-parent-lit='1'] { opacity: 1; width: 6px; }",
                ".step-note-bar[data-parent-lit='1'][data-cross='1'] { width: 7px; }",
                // A note or segment with several anchored references is one
                // thing: widening any of its bars widens them all.
                ".step-note-bar[data-group-lit='1'] { opacity: 1; width: 6px; }",
                ".step-note-bar[data-group-lit='1'][data-cross='1'] { width: 7px; }",
                // The crosslinks written in the note that bar belongs to, so
                // the reader can see which links are attached to it. The
                // hollow outline stays: the fill sits inside it. A light
                // transparent grey, in both themes: enough to read as "this
                // link belongs to the note that is lit", faint enough to stay
                // behind the words it sits beside.
                ".step-note-bar[data-cross='1'][data-fill='1'] {",
                "  background: rgba(130,130,130,0.28) !important;",
                "  opacity: 1;",
                "}",
                // A lane widened because a sibling reference of the lit note
                // lives in it. Kept off data-lane-hover, which the pointer's
                // own mousemove pass clears for every other lane.
                ".step-note-overflow[data-group-lane='1'] { width: 6px; opacity: 1; }",
                // The overflow lane: one thin grey bar standing
                // for every note that runs past this page.
                // The lane widens and shrinks on exactly the same
                // widths as a note bar, so a held lane and a held
                // note read as the same weight.
                ".step-note-overflow { width: 4px; opacity: 0.55; }" ,
                ".step-note-overflow[data-armed='1'] { width: 6px; opacity: 1; }",
                ".step-note-overflow[data-hold='1'] { width: 6px; opacity: 1; }",
                ".step-note-overflow[data-lane-hover='1'] { width: 6px; opacity: 1; }",
                // Bar hover/pin: ONE outline around the whole lit section,
                // in the bar's own colour, rather than an underline under
                // each line of it. Distinct from the link preview's wash
                // (which lives in its own injected stylesheet) so the two
                // can be on screen at once without either clearing the
                // other.
                //
                // The outline is an SVG the paint pass places in the panel
                // (see _drawOutline) whose path traces the edge of the
                // marked text itself: the words carry no style of their
                // own, and the frame follows the text rather than bounding
                // it in a rectangle, so a highlight that starts mid-line
                // does not box in the unmarked words beside it. The stroke
                // is set on the path (it follows the bar's colour).
                ".step-hl-outline {",
                "  position: absolute;",
                "  left: 0; top: 0;",
                // Sized from the path itself (width/height attributes on the
                // element), never from the container: 100% of the panel is
                // only as tall as the pane, and STEP's own stylesheet clips
                // <svg> (bootstrap: svg:not(:root) { overflow: hidden }),
                // which cut the outline off at a fixed line down the page.
                "  overflow: visible !important;",
                "  pointer-events: none;",
                "  z-index: 4;",
                "}",
                ".step-note-tip {",
                "  position: fixed; z-index: 1000000;",
                "  background: #1e1e1e; color: #d6d6d6;",
                "  border: 1px solid var(--border-color);",
                "  border-radius: 4px; padding: 4px 8px;",
                "  font-size: 12px; font-family: var(--font-interface);",
                "  pointer-events: none; white-space: nowrap;",
                "  box-shadow: 0 2px 8px rgba(0,0,0,0.3);",
                "}",
                ".step-note-tip.wide {",
                "  white-space: pre-line; max-width: 480px;",
                "  padding: 8px 12px; line-height: 1.5;",
                "  max-height: 50vh; overflow: hidden;",
                "}"
            ].join("\n");
            document.head.appendChild(style);
        }

        // Canonical ordering: needed to sort each panel's
        // verses before its bars are measured.
        const order = window.__stepBookOrder || [];
        const ordOf = (canon) => {
            const p = String(canon).split(".");
            const bi = order.indexOf(p[0]);
            const ch = parseInt(p[1], 10);
            const v = p[2] ? parseInt(p[2], 10) : 0;
            if (bi < 0 || !ch) return null;
            return bi * 1e9 + ch * 1e6 + (v || 0);
        };

        // Collect the page's verses, grouped by the passage
        // panel they live in. STEP can show two columns at
        // once — following a footnote opens a second passage
        // alongside the first — and each panel needs its own
        // independent set of bars. Bars are absolutely
        // positioned inside their panel, so a single mixed
        // set measured some bars against the wrong container
        // (and drew them all in the first panel).
        const panelOf = (verseEl) =>
            verseEl.closest(".passageContentHolder") ||
            verseEl.closest("[class*='passage']") ||
            document.body;
        const panels = [];
        const panelFor = (cont) => {
            let p = panels.find(x => x.cont === cont);
            if (!p) { p = { cont, verses: [], page: "", list: [], start: 0, x: 0 }; panels.push(p); }
            return p;
        };
        const seenVerses = new Set();
        document.querySelectorAll("a.verseLink").forEach(anchor => {
            const name = anchor.getAttribute("name");
            if (!name) return;
            const canon = toCanon(name);
            if (!canon) return;
            const verseEl = anchor.closest(".verse") || anchor.parentElement;
            if (!verseEl || seenVerses.has(verseEl)) return;
            seenVerses.add(verseEl);
            panelFor(panelOf(verseEl)).verses.push({ verse: verseEl, canon });
        });
        // Document order stops being canonical order once a
        // second panel can start anywhere, so sort per panel.
        // STEP's second passage panel (opened by following a
        // footnote) is not always its own passageContentHolder:
        // it can render as a second column inside the same
        // article. One holder then means one "page" spanning
        // both passages, so notes that cover a single column
        // stop looking like page-covering references and every
        // bar is drawn in the first column's gutter. Split any
        // holder whose verses form more than one horizontal
        // column, and give each split its own subtree root as a
        // bar container.
        const splitColumns = (list) => {
            const items = list.map(v => {
                const r = v.verse.getBoundingClientRect();
                return { v, left: r.left, right: r.right, top: r.top, h: r.height };
            });
            const cols = [];
            items.forEach(it => {
                const c = cols.find(c => Math.abs(c.left - it.left) < 40);
                if (c) {
                    c.items.push(it);
                    if (it.left < c.left) c.left = it.left;
                    if (it.right > c.right) c.right = it.right;
                } else cols.push({ left: it.left, right: it.right, items: [it] });
            });
            if (cols.length < 2) return null;
            cols.sort((a, b) => a.left - b.left);
            // Indentation can push a verse's left edge past
            // the 40px grouping tolerance and fake a second
            // "column" inside a single passage. Two real
            // columns are horizontally disjoint: each must
            // clear the previous column's right edge, and no
            // stray verse may form a column of its own.
            for (let i = 0; i < cols.length; i++) {
                if (cols[i].items.length < 3) return null;
                if (i > 0 && cols[i].left - cols[i - 1].right < 40) return null;
            }
            return cols.map(c => {
                const mine = c.items.map(it => it.v);
                let root = mine[0].verse;
                while (root && !mine.every(m => root.contains(m.verse))) root = root.parentElement;
                while (root && root !== document.body
                    && items.some(o => mine.indexOf(o.v) < 0 && o.v.verse && root.contains(o.v.verse))) {
                    root = root.parentElement;
                }
                if (!root || root === document.body) root = null;
                return { verses: mine, root };
            });
        };
        const refined = [];
        panels.forEach(p => {
            const split = splitColumns(p.verses);
            if (!split) { refined.push(p); return; }
            const paneRect = p.cont === document.body ? null : p.cont.getBoundingClientRect();
            split.forEach(col => {
                const root = col.root || p.cont;
                const rr = root === document.body ? null : root.getBoundingClientRect();
                refined.push({
                    cont: root,
                    verses: col.verses,
                    page: "", list: [], start: 0,
                    // Bars are absolute inside cont; when the
                    // column has no container of its own, shift
                    // them right to the column's own edge.
                    x: (rr && paneRect) ? Math.max(0, Math.round(rr.left - paneRect.left)) : 0
                });
            });
        });
        panels.length = 0;
        refined.forEach(p => panels.push(p));

        panels.forEach(p => p.verses.sort((a, b) => {
            const oa = ordOf(a.canon), ob = ordOf(b.canon);
            if (oa == null || ob == null) return 0;
            return oa - ob;
        }));
        // One flat, panel-by-panel list: a bar's __range
        // indexes straight into it for highlighting.
        const verses = [];
        panels.forEach(p => {
            p.start = verses.length;
            p.verses.forEach(v => { v.__page = p.page || ""; verses.push(v); });
        });
        window.__stepVerses = verses; // exposed for host-driven highlight
        window.__stepPanels = panels;

        let totalAdded = 0;
        const allDbg = [];
        panels.forEach((panel, pi) => {
        const verses = panel.verses;
        const cont = panel.cont;
        let contRect = null;
        if (cont) {
            cont.style.position = "relative";
            contRect = cont.getBoundingClientRect();
        }
        panel.page = "#" + pi;
        panel.list = [];

        // For each note, the min/max verse index present in
        // this panel
        const noteIdx = {};
        verses.forEach((v, i) => {
            const notes = fullMap[v.canon];
            if (!notes) return;
            notes.forEach(nb => {
                const e = noteIdx[nb] || (noteIdx[nb] = { min: i, max: i });
                if (i < e.min) e.min = i;
                if (i > e.max) e.max = i;
            });
        });

        // Build note list in verse order, then assign slots by
        // vertical overlap: each bar gets the first slot whose
        // previous occupant doesn't overlap its range. This makes
        // overlapping bars sit in separate columns and makes the
        // gutter width adapt to how many overlap at once.
        // Notes that map onto this page's verses: everything here should end
        // up as a bar (or in the overflow lane). Anything left over means the
        // bar pass dropped it, which is what "the note is in the file but no
        // bar appears" looks like, so it is reported rather than guessed at.
        panel.__mapped = Object.keys(noteIdx);
        const noteList = Object.keys(noteIdx)
            .map(nb => ({ nb, e: noteIdx[nb] }))
            // Longer spans first so the longest bar lands in the
            // leftmost slot and bars funnel large-to-small left to right.
            .sort((a, b) => (b.e.max - b.e.min) - (a.e.max - a.e.min) || a.e.min - b.e.min);

        // Notes whose true range runs off the top (or bottom)
        // of this page get no gutter of their own: a bar that
        // starts above the screen or ends below it can only be
        // drawn as a misleading fragment. They share one grey
        // lane on the far left instead.
        const boundsOf = window.__stepNoteBounds || {};
        let pageStart = null, pageEnd = null;
        verses.forEach(v => {
            const o = ordOf(v.canon);
            if (o == null) return;
            if (pageStart === null || o < pageStart) pageStart = o;
            if (pageEnd === null || o > pageEnd) pageEnd = o;
        });
        // The page key identifies one lane. Two panels can be
        // on the same passage, so the panel index is part of
        // it — otherwise a list pinned in panel one would be
        // treated as the lane for panel two.
        panel.page = (pageStart === null ? "" : pageStart + "-" + pageEnd) + "#" + pi;
        // The version this panel shows: the page URL's versions in column
        // order. A version for which no column exists is simply "".
        panel.version = ((window.__stepVersionList || [])[pi] || "");
        // Retag this panel's verses with its final page key. The flat
        // list was built before the key existed, so __page was left
        // empty and every page-scoped highlight (bar hover) filtered
        // every verse out. Walk this panel's own verse objects — the
        // earlier version indexed the flat list with panel.start + i
        // into the panel-local array, so only panel 0 (start 0) ever
        // matched and the second column's verses stayed page-less.
        panel.verses.forEach(v => { v.__page = panel.page; v.__ver = panel.version; });
        const overflowList = [];
        const drawnList = [];
        noteList.forEach(item => {
            const b = boundsOf[item.nb];
            // A note covering the whole page and running
            // off either end hides where it actually
            // starts or stops, so it goes to the lane.
            // A note that covers the page exactly keeps
            // its own (full-height) bar, and one that
            // starts inside the page keeps its bar too.
            const coversPage = b && pageStart !== null
                && b.start <= pageStart && b.end >= pageEnd;
            // No measured extent (shouldn't happen, but a missing entry used to
            // throw here and abort every bar after it on the page): draw it.
            const overflowOne = b && (
                (pageStart !== null && b.start < pageStart)
                || (pageEnd !== null && b.end > pageEnd));
            if (coversPage && overflowOne) {
                overflowList.push(item);
            } else {
                drawnList.push(item);
            }
        });
        noteList.length = 0;
        drawnList.forEach(it => noteList.push(it));

        // Bars covering exactly the same verses collapse to one bar when they
        // come from the same source: a list note can hold several sections on
        // one passage, and they are one note to the reader, stepped through by
        // clicking. Bars from different notes stay side by side — the slot
        // assignment below already puts identical ranges in separate lanes.
        // The note an id belongs to: the file for an ordinary note, the list
        // for a typed section, the list AND the section for a crosslink.
        // Taking the first two id segments made every ordinary note "N" and
        // every crosslink "X", so notes on the same verses from different
        // files collapsed into one bar and hovering it showed a different
        // note with the same reference.
        const sourceOf = (id) => {
            const s = String(id || "");
            const parts = s.split(":");
            if (parts[0] === "N") return "N:" + (parts.slice(1, -1).join(":") || "");
            if (parts[0] === "T") return "T:" + (parts[1] || "");
            // A crosslink id embeds its parent section id, which has colons of
            // its own, so it cannot be split reliably: treat each crosslink as
            // its own note and let them sit side by side.
            if (parts[0] === "X") return s;
            const a = s.indexOf(":");
            const b = a < 0 ? -1 : s.indexOf(":", a + 1);
            return b < 0 ? s : s.slice(0, b);
        };
        const stackOf = {};
        const stackedAway = new Set();
        const byRange = {};
        noteList.forEach(it => {
            const k = it.e.min + ".." + it.e.max;
            (byRange[k] = byRange[k] || []).push(it.nb);
        });
        Object.keys(byRange).forEach(k => {
            const ids = byRange[k];
            if (ids.length < 2) return;
            const sources = new Set(ids.map(sourceOf));
            if (sources.size !== 1) return;   // different notes: side by side
            stackOf[ids[0]] = ids.slice();
            ids.slice(1).forEach(id => stackedAway.add(id));
        });
        // There is no cap on bars per passage. Every note gets its own bar,
        // and the gutter widens to fit however many overlap — the slot pass
        // below is what makes room. Folding extra notes into the lane used to
        // be how a note ended up in the file with no bar of its own.
        if (stackedAway.size) {
            for (let i = noteList.length - 1; i >= 0; i--) {
                if (stackedAway.has(noteList[i].nb)) noteList.splice(i, 1);
            }
        }

        // Where each bar paints, in the container's own content coordinates,
        // measured before any bar is placed. A bar's column is decided from
        // the space it really covers, not from the verse numbers it stands
        // for: verse boxes overlap each other. A verse that begins part-way
        // along a line takes that whole line as its top, and its raised verse
        // number reaches above the line as well, so indexing by verse let two
        // bars in one column cross — the earlier pass only compared indices,
        // which is a proxy for vertical position and not the thing itself.
        // Two constants the stylesheet also knows: the 1px inset that keeps
        // touching bars apart, and .step-note-bar's min-height, which is a
        // floor on the height actually painted.
        const BAR_INSET = 1;
        const BAR_MIN_H = 10;
        const boxOf = (el) => {
            // getClientRects gives the line fragments; getBoundingClientRect
            // gives their union plus any child that overflows it (the raised
            // verse number), which is exactly the bleed to avoid.
            const rects = el && el.getClientRects ? Array.from(el.getClientRects()) : [];
            const use = rects.length ? rects : (el ? [el.getBoundingClientRect()] : []);
            let top = Infinity, bottom = -Infinity;
            use.forEach(r => {
                if (r.top < top) top = r.top;
                if (r.bottom > bottom) bottom = r.bottom;
            });
            if (!isFinite(top) || !isFinite(bottom)) {
                const r = el.getBoundingClientRect();
                top = r.top; bottom = r.bottom;
            }
            return { top, bottom };
        };
        // The page's content edges in the coordinates a bar's `top` is
        // measured in: the top and bottom of the passage container's content
        // box, so a bar stretched to an edge runs past the text into the
        // blank page above or below it rather than stopping at the first or
        // last verse. The toolbar at the top of the page is not content, so
        // the top edge is held below it when it covers the top of the
        // passage. A fixed/sticky toolbar is anchored to the viewport; its
        // position on the page (at scroll 0) is the viewport coordinate it
        // has now, while an in-flow one moves with the page and takes the
        // scroll added.
        const pageEdges = () => {
            const cs = getComputedStyle(cont);
            const padT = parseFloat(cs.paddingTop) || 0;
            const padB = parseFloat(cs.paddingBottom) || 0;
            let top = (cont.clientTop || 0) + padT;
            // The bottom of the container's content box. If the container
            // itself scrolls (content taller than its box), take the bottom
            // of the in-flow content instead. Only in-flow children are
            // measured: the note bars are absolutely positioned, and a bar
            // stretched to the bottom of a taller earlier layout would
            // otherwise keep that old bottom alive in scrollHeight after
            // the text rewraps and shrinks.
            let bottom = cont.clientHeight - padB;
            let flow = -Infinity;
            const barEls = [];
            try {
                for (const ch of cont.children) {
                    if (ch.classList && ch.classList.contains("step-note-bar")) { barEls.push(ch); continue; }
                    const cr = ch.getBoundingClientRect();
                    const cb = cr.bottom - contRect.top + cont.scrollTop;
                    if (cb > flow) flow = cb;
                }
                if (flow !== -Infinity && flow > bottom) bottom = flow;
            } catch (e) {}
            // Does the holder scroll? Its own scroll content is taller than
            // its box. Asked with the note bars out of the way: they are
            // absolutely positioned, so one stretched to the bottom of an
            // earlier, taller layout would otherwise keep that old bottom
            // alive in scrollHeight. This is not a question of how tall the
            // in-flow text is (a holder carries a trailing block and bottom
            // padding of its own, so it can scroll while its text fits), and
            // the answer must not depend on where the reader has scrolled:
            // a bar's geometry is a fixed place in the text, and deriving
            // it from the scroll position makes every scroll-triggered
            // re-inject move the bar — and, by toggling the holder's
            // overflow below, drop the reader back to the top.
            let scrolls = false;
            let scrollBottom = 0;
            try {
                if (cont !== document.body && cont.scrollHeight > cont.clientHeight + 1) {
                    const prev = barEls.map(b => b.style.display);
                    barEls.forEach(b => { b.style.display = "none"; });
                    // scrollHeight covers the whole scrollable page: the top
                    // padding, the text, the holder's trailing block and the
                    // bottom padding.
                    scrollBottom = cont.scrollHeight + (cont.clientTop || 0);
                    barEls.forEach((b, i) => { b.style.display = prev[i]; });
                    scrolls = scrollBottom > cont.clientHeight + 1;
                }
            } catch (e) {}
            // The holder's content fits its box, so it is not itself the
            // scrolling box: a bar can be drawn past the box (the holder is
            // allowed to show that overflow below) and the page's own
            // bottom is the bottom of the document, not of this box.
            const fits = !scrolls;
            // The page's own bottom edge. STEP's passage holder can end at
            // the last verse while the page runs on below it — a stretch of
            // blank page and the copyright footer, down to the bottom of
            // the document — so a bar that runs off the bottom of the
            // passage has to reach the page's bottom, not the end of the
            // text. Measured in the same coordinates as a bar's `top`.
            try {
                if (scrolls) {
                    // The reading area itself scrolls: the page carries on
                    // below the box, and its bottom is the end of that
                    // scroll content — a fixed place in the text, the same
                    // wherever the reader has scrolled to.
                    if (scrollBottom > bottom) bottom = scrollBottom;
                } else if (cont !== document.body) {
                    const sy = window.scrollY || document.documentElement.scrollTop || 0;
                    const docH = Math.max(
                        document.documentElement ? document.documentElement.scrollHeight : 0,
                        document.body ? document.body.scrollHeight : 0);
                    // The page's content bottom, in the same coordinates as a
                    // bar's `top`: the end of the document, or of the visible
                    // page area where the document itself does not scroll.
                    let pb = Math.max(
                        window.innerHeight - contRect.top,
                        docH - (contRect.top + sy));
                    // The passage's own container ends at the page edge on
                    // a full-height layout; never run past it.
                    const pc = cont.closest ? cont.closest(".passageContainer") : null;
                    if (pc) {
                        const pr = pc.getBoundingClientRect();
                        const pcBottom = pr.bottom - contRect.top;
                        if (pcBottom > bottom) pb = Math.min(pb, pcBottom);
                    }
                    // Not across the copyright line: the footer is text too.
                    const foot = document.querySelector(".copyrightInfo, .crInfoX");
                    if (foot) {
                        const fr = foot.getBoundingClientRect();
                        if (fr.height > 0) {
                            const ftop = fr.top - contRect.top;
                            if (ftop > bottom) pb = Math.min(pb, ftop);
                        }
                    }
                    if (pb > bottom) bottom = pb;
                }
            } catch (e) {}
            try {
                const nav = document.getElementById("stepnavbar");
                if (nav) {
                    const ns = getComputedStyle(nav);
                    if (ns.display !== "none" && ns.visibility !== "hidden") {
                        const nr = nav.getBoundingClientRect();
                        if (nr.height > 0) {
                            const sy = window.scrollY || document.documentElement.scrollTop || 0;
                            const fixed = ns.position === "fixed" || ns.position === "sticky";
                            const navBottomDoc = nr.bottom + (fixed ? 0 : sy);
                            const contTopDoc = contRect.top + sy;
                            // No scroll added: the top edge is a fixed place
                            // in the text, and the toolbar holding it down is
                            // a rule about the top of the page, not about
                            // wherever the reader has scrolled to.
                            const navBottom = navBottomDoc - contTopDoc;
                            if (navBottom > top) top = Math.min(navBottom, bottom);
                        }
                    }
                }
            } catch (e) {}
            return { top: top, bottom: bottom, fits: fits };
        };
        const paintOf = {};
        // Measured once per packing pass rather than per bar: reading the
        // container's content box for every bar would be one layout read per
        // bar per pass, and the edges can only change when the layout does.
        let edgesNow = null;
        // The vertical bands of a note's granular highlight (#h) in this
        // column's version, in the coordinates a bar's top is measured in:
        // one band per block of marked text, the gap between two blocks left
        // out. Null when the note marks no words this column's version reads
        // (no highlight at all, or one naming other versions only) — the bar
        // then covers the verses as it always did.
        const highlightBands = (item) => {
            const td = window.__stepTypedData || {};
            const content = td.contentOf && td.contentOf[item.nb];
            const spec = content && Array.isArray(content.hl) && content.hl.length ? content.hl : null;
            if (!spec) return null;
            const ranges = this.specRangesForVersion(spec, panel.version || "");
            if (!ranges || !ranges.length) return null;
            const rects = [];
            // Words are numbered over the reference, verse after verse, the
            // same count _paintLit makes when it marks them.
            let cursor = 1;
            for (let i = item.e.min; i <= item.e.max; i++) {
                const v = verses[i];
                if (!v || !v.verse) continue;
                const words = this._verseWords(v.verse);
                for (let k = 0; k < words.length; k++) {
                    const g = cursor + k;
                    if (!ranges.some(r => g >= r[0] && g <= r[1])) continue;
                    const w = words[k];
                    try {
                        const rg = document.createRange();
                        rg.setStart(w.node, w.start);
                        rg.setEnd(w.node, w.end);
                        const rc = rg.getBoundingClientRect();
                        if (rc && rc.height > 0) rects.push({ top: rc.top, bottom: rc.bottom });
                    } catch (e) { /* one word failing drops nothing else */ }
                }
                cursor += words.length;
            }
            if (!rects.length) return null;
            rects.sort((a, b) => a.top - b.top);
            // Words on one line (or on touching lines) are one block; a gap of
            // a line or more is where the bar splits.
            const bands = [];
            rects.forEach((r) => {
                const h = r.bottom - r.top;
                const tol = Math.max(2, h * 0.6);
                const last = bands[bands.length - 1];
                if (last && r.top <= last.bottom + tol) {
                    if (r.bottom > last.bottom) last.bottom = r.bottom;
                } else {
                    bands.push({ top: r.top, bottom: r.bottom });
                }
            });
            return bands.map((b) => ({
                top: b.top - contRect.top + cont.scrollTop + BAR_INSET,
                bottom: b.bottom - contRect.top + cont.scrollTop - BAR_INSET,
            }));
        };
        const measureBar = (item) => {
            const b1 = boxOf(verses[item.e.min].verse);
            const b2 = boxOf(verses[item.e.max].verse);
            let top = b1.top - contRect.top + cont.scrollTop + BAR_INSET;
            let bottom = b2.bottom - contRect.top + cont.scrollTop - BAR_INSET;
            // A note whose range runs past the passage shown on this page is
            // drawn out to the content edge on that side, so it reads as
            // continuing off the page instead of as a clipped fragment.
            // Notes that cover the whole page and run off an end are in the
            // overflow lane instead and never reach here; they keep the
            // lane's bar unchanged.
            const nb = boundsOf[item.nb];
            if (nb) {
                const edge = edgesNow || pageEdges();
                if (pageStart !== null && nb.start < pageStart) top = edge.top + BAR_INSET;
                if (pageEnd !== null && nb.end > pageEnd) bottom = edge.bottom - BAR_INSET;
            }
            const whole = { top: top, h: Math.max(BAR_MIN_H, bottom - top) };
            // A note that marks words (#h) draws only over the marked text,
            // in as many bars as the marked text is in blocks. Its column is
            // still chosen from the whole range, so a note's rail stays one.
            let bands = null;
            try { bands = highlightBands(item); } catch (e) { bands = null; }
            if (!bands || !bands.length) return whole;
            const boxes = bands.map(b => ({ top: b.top, h: Math.max(BAR_MIN_H, b.bottom - b.top) }));
            if (nb) {
                const edge = edgesNow || pageEdges();
                if (pageStart !== null && nb.start < pageStart) boxes[0].top = edge.top + BAR_INSET;
                if (pageEnd !== null && nb.end > pageEnd) {
                    const lastB = boxes[boxes.length - 1];
                    lastB.h = Math.max(BAR_MIN_H, (edge.bottom - BAR_INSET) - lastB.top);
                }
            }
            return { top: whole.top, h: whole.h, boxes: boxes };
        };

        // Pinned bars can be lifted out of the left gutter and set down in a
        // matching one on the right of the page, so the reader can see at a
        // glance which notes they have already opened. The two gutters are
        // packed independently: a bar on the right cannot collide with one on
        // the left, and taking a pin out of the left gutter frees its column
        // for the bars that stay there.
        //
        // Only single-panel pages: a page showing two passages side by side
        // has no single right-hand gutter to put a bar in, and a bar there
        // would land in the other passage's text.
        const pinnedRight = window.__stepPinnedRight === true && panels.length === 1;
        const pinnedIds = new Set(pinnedRight && Array.isArray(window.__stepPinnedIds) ? window.__stepPinnedIds : []);
        const sideOf = {};     // note -> "L" | "R"
        const slotBars = { L: [], R: [] };   // side -> slot -> the painted boxes already in it
        const slotOf = {};
        let maxSlot = 0;
        let maxSlotR = -1;
        // Rounding slack only: a sub-pixel touch is not a crossing, a real
        // one is.
        const EPS = 0.25;
        const crosses = (a, b) =>
            a.top < b.top + b.h - EPS && b.top < a.top + a.h - EPS;
        const sideFor = (nb) => (pinnedIds.has(nb) ? "R" : "L");
        const fitsIn = (box, s, side) => {
            const bars = slotBars[side][s];
            if (!bars) return true;
            for (let i = 0; i < bars.length; i++) if (crosses(box, bars[i])) return false;
            return true;
        };
        const firstFreeSlot = (box, side) => {
            for (let s = 0; ; s++) if (fitsIn(box, s, side)) return s;
        };
        const placeIn = (item, s, side) => {
            (slotBars[side][s] = slotBars[side][s] || []).push(paintOf[item.nb]);
            slotOf[item.nb] = s;
            sideOf[item.nb] = side;
        };
        // Placed from the top down, each bar taking the shallowest column it
        // fits in. For intervals that greedy is optimal: it never opens a
        // column a later bar could have shared, so the gutter is only ever as
        // wide as the overlaps really force it to be, and a bar moves into
        // blank space to its left because nothing is ever placed to the right
        // of a column that was free. Bars starting at the same height go
        // longest-first, which keeps a long span reading as the left rail.
        // The order is read from the measurements of this pass, because a
        // change of gutter rewraps the text and can change them.
        const bottomOf = (nb) => paintOf[nb].top + paintOf[nb].h;
        const packColumns = () => {
            slotBars.L.length = 0;
            slotBars.R.length = 0;
            Object.keys(slotOf).forEach(k => { delete slotOf[k]; });
            const byTop = noteList.slice().sort((a, b) =>
                paintOf[a.nb].top - paintOf[b.nb].top
                || bottomOf(b.nb) - bottomOf(a.nb)
                || a.e.min - b.e.min);
            byTop.forEach(item => {
                const side = sideFor(item.nb);
                placeIn(item, firstFreeSlot(paintOf[item.nb], side), side);
            });
            maxSlot = 0;
            maxSlotR = -1;
            Object.keys(slotOf).forEach(k => {
                if (sideOf[k] === "R") { if (slotOf[k] > maxSlotR) maxSlotR = slotOf[k]; }
                else if (slotOf[k] > maxSlot) maxSlot = slotOf[k];
            });
        };
        let edgesFits = true;
        const repack = () => {
            edgesNow = pageEdges();
            edgesFits = edgesNow.fits !== false;
            noteList.forEach(item => { paintOf[item.nb] = measureBar(item); });
            edgesNow = null;
            packColumns();
        };

        // The gutter is part of the measurement, not something applied
        // afterwards. Widening it narrows the text, which rewraps the verses
        // and moves every bar; setting it after the bars were placed left them
        // painted against a layout that no longer existed, and they only
        // caught up on the next injection. So: measure, pack, widen, measure
        // again, until the width the columns need is the width already in
        // place. The last thing that happens is always a measurement against
        // the layout as it now stands.
        const gutterFor = (ms) => 20 + ms * 8;
        const gutterNow = (side) => Math.round(
            parseFloat(getComputedStyle(cont)[side === "R" ? "paddingRight" : "paddingLeft"]) || 0);
        // The right gutter is ours to add or take away, so the container has
        // to be able to get back the padding it came with. A passage holder
        // may carry a right padding of its own; setting it to 0 when the last
        // pin goes back to the left would silently flatten it.
        const padRBase = () => {
            if (cont.__stepPadRBase == null) cont.__stepPadRBase = gutterNow("R");
            return cont.__stepPadRBase;
        };
        // Nothing pinned on the right means no added right gutter at all, so
        // a page with this setting on and nothing yet read is laid out
        // exactly as it is without it.
        const wantGutter = (side) => side === "R"
            ? (maxSlotR < 0 ? padRBase() : Math.max(padRBase(), gutterFor(maxSlotR)))
            : gutterFor(maxSlot);
        const setGutter = (px, side) => {
            if (side === "R") cont.style.paddingRight = px + "px";
            else cont.style.paddingLeft = px + "px";
        };
        if (cont && cont !== document.body) {
            for (let pass = 0; pass < 6; pass++) {
                repack();
                let settled = true;
                ["L", "R"].forEach(side => {
                    const want = wantGutter(side);
                    if (gutterNow(side) !== want) { setGutter(want, side); settled = false; }
                });
                if (settled) break;
            }
            // The setting was turned off, or the last pin went back to the
            // left, while a right gutter was in place: give the width back,
            // or the text stays narrow for a gutter with nothing in it.
            if (maxSlotR < 0 && gutterNow("R") !== padRBase()) setGutter(padRBase(), "R");
        }
        // Final pass, always: the columns and the boxes they were packed from
        // must agree with the width in place now.
        repack();

        // A stretched bar can reach past the holder's box: the holder can
        // end with the text while the page goes on below it. A holder that
        // clips its own overflow would cut that bar off at the box edge, so
        // a holder whose content fits is allowed to show overflow. Given
        // back when nothing stretches past it (and left alone when the
        // holder scrolls, where it is the reading area itself).
        try {
            if (cont && cont !== document.body) {
                if (cont.__stepOvBase === undefined) cont.__stepOvBase = cont.style.overflowY || "";
                const past = edgesFits && noteList.some(it => {
                    const p = paintOf[it.nb];
                    return p && p.top + p.h > cont.clientHeight - 0.5;
                });
                const want = past ? "visible" : cont.__stepOvBase;
                if ((cont.style.overflowY || "") !== want) cont.style.overflowY = want;
            }
        } catch (e) {}

        // Asserted, not assumed: this runs on every layout (resize, reflow,
        // font load), so a crossing introduced anywhere is caught here and
        // moved out to a column of its own rather than left on screen.
        (function enforceNoOverlap() {
            let moves = 0;
            noteList.forEach(item => {
                const box = paintOf[item.nb];
                const cur = slotOf[item.nb];
                const side = sideOf[item.nb] || "L";
                const col = slotBars[side][cur] || [];
                const others = col.filter(b => b !== box);
                if (!others.some(b => crosses(box, b))) return;
                const at = col.indexOf(box);
                if (at < 0) return;
                col.splice(at, 1);
                placeIn(item, firstFreeSlot(box, side), side);
                moves++;
            });
            if (moves && window.__stepBarDbg) window.__stepBarDbg.overlapMoves = moves;
        })();

        const dbg = [];
        let added = 0;

        // Every bar is a plain solid bar: whole-book references
        // are expanded to the book's verses when the map is built.
        noteList.forEach(item => {
            const slot = slotOf[item.nb];
            // Which gutter this bar lives in: "L" is the reader's usual
            // one, "R" the right-hand one a pinned bar moves to.
            const side = sideOf[item.nb] || "L";
            // Track widest slot regardless of whether the bar is
            // newly added — otherwise re-injection (bars already
            // exist) collapses the gutter back to the base padding.
            if (side === "R") maxSlotR = Math.max(maxSlotR, slot);
            else maxSlot = Math.max(maxSlot, slot);
                const firstV = verses[item.e.min].verse;

                // Idempotency, but only for a bar that still means the
                // same thing: one bar per note per page, at the right range.
                // A typed section's id is positional ("T:base:2"), so adding
                // a section above it re-points every later id — the section
                // that was "T:base:2" becomes "T:base:3". The page keeps its
                // old bars across a re-injection, so a bar left where the
                // previous owner of its id sat would open that id's NEW note:
                // a bar on Numbers 25 titled "Numbers 22:3". The signature is
                // the id plus the range it is drawn over, so a bar whose
                // meaning moved is rebuilt in place and one that did not is
                // left untouched (no flicker, no duplicated listeners).
                // The box it paints and the column it sits in are part of that
                // signature too: a reflow (resize, font load, the gutter
                // widening) moves bars without changing what they mean, and a
                // bar left at its old coordinates is exactly how two bars end
                // up crossing after a resize.
                const paint = paintOf[item.nb] || measureBar(item);
                const refStr = verses[item.e.min].canon + ".." + verses[item.e.max].canon;
                // A note that marks words (#h) draws over the marked text
                // only: one bar per block of marked text, so two highlights
                // with a gap between them are two bars (see measureBar). An
                // unhighlighted note draws the one bar over its whole range.
                const boxes = Array.isArray(paint.boxes) && paint.boxes.length
                    ? paint.boxes
                    : [{ top: paint.top, h: paint.h }];
                const boxSig = boxes.map(b => Math.round(b.top) + ":" + Math.round(b.h)).join("+");
                const sig = item.nb + "|" + refStr + "|" + slot
                    + "|b" + boxSig
                    + "|x" + Math.round(panel.x || 0)
                    + "|g" + side
                    + "|" + JSON.stringify(stackOf[item.nb] || null);
                const existing = Array.from(cont.querySelectorAll('.step-note-bar[data-note="' + item.nb.replace(/"/g, "") + '"]'));
                if (existing.length) {
                    if (existing.length === boxes.length && existing.every(b => b.dataset.sig === sig)) return;
                    // It moved or changed meaning: drop it and draw it again
                    // below, in the place and with the content it has now.
                    existing.forEach((b) => {
                        if (b.__tip) { b.__tip.remove(); b.__tip = null; }
                        if (b.__parentLit) { b.__parentLit.removeAttribute("data-parent-lit"); b.__parentLit = null; }
                        b.remove();
                    });
                }

                // Slots sit to the right of the overflow lane,
                // which is always 12px wide.
                const slotX = slot + 1;

                // Typed bars take their colour from the note-type
                // settings (or the crosslink colour for X: ids).
                const tinfo = (window.__stepTypedData || {}).contentOf && window.__stepTypedData.contentOf[item.nb];
                boxes.forEach((box) => {
                const bar = document.createElement("div");
                bar.className = "step-note-bar";
                bar.dataset.note = item.nb;
                // What this bar means, so a later injection can tell whether
                // it still belongs where it was drawn.
                bar.dataset.sig = sig;
                // Metadata for the plugin-side hover popover: the
                // verse range and whether this is a typed/crosslink bar.
                bar.dataset.ref = refStr;
                // The note file this bar belongs to. Two notes can be on the
                // same passage, so the passage alone does not say which one a
                // bar is: the host needs the file to resolve it without
                // falling back to "some note over these verses".
                bar.dataset.path = (tinfo && tinfo.path) || "";
                if (tinfo) bar.dataset.typed = "1";
                // Which note or segment this bar belongs to. Bars in one group
                // widen together, and a group's crosslinks fill together.
                if (tinfo && tinfo.group) bar.dataset.group = tinfo.group;
                if (stackOf[item.nb] && stackOf[item.nb].length > 1) {
                    // Several sections of one note on one passage: one bar,
                    // clicking steps through them.
                    bar.dataset.stack = JSON.stringify(stackOf[item.nb]);
                    bar.dataset.stackCount = String(stackOf[item.nb].length);
                }
                if (tinfo && window.__stepTypedData.colourOf[item.nb]) {
                    const typeCol = window.__stepTypedData.colourOf[item.nb];
                    bar.style.background = typeCol;
                }
                if (item.nb.indexOf("X:") === 0) {
                    // Crosslink: hollow bar, stroke only.
                    const stroke = (window.__stepTypedData.colourOf || {})[item.nb] || "currentColor";
                    bar.dataset.cross = "1";
                    bar.style.background = "transparent";
                    bar.style.boxShadow = "inset 0 0 0 2px " + stroke;
                }
                // Fixed gutter position; widths live in the
                // stylesheet so :hover can still widen a bar.
                //
                // The right-hand gutter is set from the right edge rather
                // than the left one: a bar widens towards the text on hover
                // and while its note is open, and anchored on the right it
                // grows leftwards, into the gutter, instead of out past the
                // page's edge.
                const baseLeft = 2;
                if (side === "R") {
                    bar.dataset.side = "R";
                    bar.style.left = "auto";
                    bar.style.right = baseLeft + slotX * 8 + "px";
                } else {
                    bar.style.right = "auto";
                    bar.style.left = ((panel.x || 0) + baseLeft + slotX * 8) + "px";
                }

                // Measure the range from viewport rects, converted
                // to container-content coordinates (accounting for
                // container scroll) so inline spans can't inflate it.
                // The painted box was measured before the columns were
                // assigned, and a bar has to cover exactly that box: the
                // overlap test and the drawn bar must agree, so this does not
                // re-measure. Aligned to the text's own line boxes rather
                // than the verse span, which reaches up into the line above.
                bar.style.top = box.top + "px";
                bar.style.height = box.h + "px";
                dbg.push("#" + added + " s" + slot + " t" + Math.round(box.top) + " h" + Math.round(box.h) + " " + verses[item.e.min].canon + ".." + verses[item.e.max].canon);

                bar.__range = { min: panel.start + item.e.min, max: panel.start + item.e.max };
                // Which passage panel this bar belongs to. Two
                // columns on one page are independent: a hover
                // or hold must never touch the other column.
                bar.__page = panel.page;
                // Hover: highlight the whole referenced range in-page.
                // Typed bars show their content in an Obsidian-managed
                // popover (plugin side), so no in-page tip for them.
                bar.addEventListener("mouseenter", () => {
                    // This page's own light. Kept separate from the host's
                    // list: a local hover must never clear a pinned note.
                    window.__stepSetSelfLit({ id: item.nb, page: panel.page });
                    if (tinfo) {
                        // Widen this crosslink's section bar too.
                        const pid = tinfo.parentId;
                        if (pid) {
                            // Every bar of the section, not just the first:
                            // a highlighted section can be drawn in pieces.
                            cont.querySelectorAll('.step-note-bar[data-note="' + pid.replace(/"/g, "") + '"]').forEach((pb) => {
                                pb.setAttribute("data-parent-lit", "1");
                                pb.__parentLitBy = item.nb;
                            });
                            bar.__parentId = pid;
                        }
                        return;
                    }
                    const fr2 = firstV.getBoundingClientRect();
                    const tip = document.createElement("div");
                    tip.className = "step-note-tip";
                    if (tinfo) {
                        tip.classList.add("wide");
                        tip.textContent = tinfo.label + "\n\n" + tinfo.text;
                    } else {
                        tip.textContent = item.nb;
                    }
                    tip.style.left = (fr2.right + 10) + "px";
                    tip.style.top = fr2.top + "px";
                    document.body.appendChild(tip);
                    // Clamp inside the viewport: verses near the right
                    // or bottom edge would otherwise push the tip off screen.
                    const tr = tip.getBoundingClientRect();
                    const lx = Math.max(4, Math.min(fr2.right + 10, window.innerWidth - tr.width - 4));
                    const ty = Math.max(4, Math.min(fr2.top, window.innerHeight - tr.height - 4));
                    tip.style.left = lx + "px";
                    tip.style.top = ty + "px";
                    bar.__tip = tip;
                });
                bar.addEventListener("mouseleave", () => {
                    window.__stepSetSelfLit(null);
                    if (bar.__parentId) {
                        cont.querySelectorAll('.step-note-bar[data-note="' + String(bar.__parentId).replace(/"/g, "") + '"]').forEach((pb) => {
                            pb.removeAttribute("data-parent-lit");
                        });
                        bar.__parentId = null;
                    }
                    if (bar.__tip) { bar.__tip.remove(); bar.__tip = null; }
                });

                cont.appendChild(bar);
                added++;
                });
        });

        // The overflow lane: one thin grey bar for every note
        // that reaches outside this page. It sits at the very
        // left and is as tall as the list it stands for.
        const OVF_ID = "__STEPOVF__";
        if (cont) {
            if (!overflowList.length) {
                const oldBar = cont.querySelector('.step-note-bar[data-note="' + OVF_ID + '"]');
                if (oldBar) oldBar.remove();
                panel.list = [];
            } else {
                // Least verses first, so the smallest note (the
                // most specific reference) is at the top.
                const spanOf = (it) => {
                    const b = boundsOf[it.nb];
                    return b ? (b.end - b.start) : (it.e.max - it.e.min);
                };
                const ovf = overflowList.slice().sort((a, b) => spanOf(a) - spanOf(b));
                // This panel's lane contents. The host keys a
                // list by hit.page, which now carries the
                // panel index, so the two lanes stay apart.
                panel.list = ovf.slice();
                panel.list = ovf.map(it => it.nb);
                let ob = cont.querySelector('.step-note-bar[data-note="' + OVF_ID + '"]');
                if (ob) { ob.__panel = panel; ob.__page = panel.page; ob.style.left = ((panel.x || 0) + 2) + "px"; }
                if (!ob) {
                    ob = document.createElement("div");
                    ob.className = "step-note-bar step-note-overflow";
                    ob.dataset.note = OVF_ID;
                    ob.__panel = panel;
                    ob.__page = panel.page;
                    ob.style.background = "rgba(150,150,150,0.55)";
                    ob.style.left = ((panel.x || 0) + 2) + "px";
                    // No inline width: it would override both
                    // the 4px base and the 6px :hover rule,
                    // leaving the lane permanently wide.
                    ob.addEventListener("mouseenter", () => {
                        ob.setAttribute("data-ovf-hover", "1");
                    });
                    ob.addEventListener("mouseleave", () => {
                        ob.removeAttribute("data-ovf-hover");
                    });
                    cont.appendChild(ob);
                }
                // The lane spans the passage itself — from the
                // top of the first verse to the bottom of the
                // last — so it is a full-height target that does
                // not dodge the cursor.
                if (verses.length && contRect) {
                    const firstR = verses[0].verse.getBoundingClientRect();
                    const lastR = verses[verses.length - 1].verse.getBoundingClientRect();
                    const topY = firstR.top - contRect.top + cont.scrollTop;
                    const botY = lastR.bottom - contRect.top + cont.scrollTop;
                    ob.style.top = topY + "px";
                    ob.style.height = Math.max(40, botY - topY) + "px";
                } else {
                    ob.style.top = (cont.scrollTop + 40) + "px";
                    ob.style.height = Math.max(14, ovf.length * 12 + 8) + "px";
                }
            }
        }

        // Re-injection is a full sync, not an append: a bar
        // whose note no longer maps onto this page (the
        // reference was deleted from the note, or the note
        // itself went away) has to disappear without a
        // reload. Anything left over is stale.
        if (cont) {
            const keep = new Set(noteList.map(it => it.nb));
            keep.add("__STEPOVF__");
            cont.querySelectorAll('.step-note-bar').forEach(b => {
                const id = b.getAttribute('data-note') || '';
                if (keep.has(id)) return;
                if (b.__tip) { b.__tip.remove(); b.__tip = null; }
                if (b.__parentLit) { b.__parentLit.removeAttribute('data-parent-lit'); b.__parentLit = null; }
                b.remove();
            });
        }
        // Adaptive gutter was widened by the packing above, before anything
        // was drawn; there is nothing left to apply here.
        if (dbg.length) {
            // debug info goes to the console log in the plugin; no title edit
        }
        try {
            // A note is explained if it drew a bar, was folded into one (its
            // own note's sections only), or lives in the lane. Anything left
            // has no representation at all: report it, never drop it quietly.
            const explained = new Set(noteList.map(it => it.nb));
            (panel.list || []).forEach(id => explained.add(id));
            Object.keys(stackOf).forEach(h => stackOf[h].forEach(id => explained.add(id)));
            if (cont) cont.querySelectorAll('.step-note-bar').forEach(b => {
                explained.add(b.getAttribute('data-note') || '');
            });
            const missing = (panel.__mapped || []).filter(id => !explained.has(id));
            if (missing.length) allDbg.push("NO-BAR: " + missing.join(", "));
        } catch (e) {}
        totalAdded += added;
        allDbg.push(dbg.join(" | "));
        });

        // The union of every panel's lane, for the in-page
        // helpers that only need "is this note in a lane".
        window.__stepOverflowList = [].concat.apply([], panels.map(p => p.list));
        return {
            added: totalAdded,
            dbg: allDbg.join(" || "),
            cont: panels.length > 1 ? ("PANELS:" + panels.length)
                : (panels[0] ? (panels[0].cont === document.body ? "BODY" : (panels[0].cont && panels[0].cont.className) || "?") : "NONE"),
            verses: verses.length,
            panels: panels.length
        };
    }

    // The underline is drawn in the bar's own colour, semi-transparent.
    // A crosslink's colour is its note type's, a plain note's is the
    // note-lines setting: the same colour its bar is drawn in, so the
    // underline always matches the bar it came from.
    litRgba(hex) {
        // Accepts what a browser actually gives back: style.background reads
        // as "rgb(23, 117, 143)", not the hex that was assigned.
        const s = String(hex || window.__stepBarColour || "#17758f").trim();
        let r, g, b;
        const m = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
        if (m) {
            r = +m[1]; g = +m[2]; b = +m[3];
        } else {
            const raw = s.replace("#", "");
            const full = raw.length === 3 ? raw.split("").map(c => c + c).join("") : raw;
            if (full.length !== 6 || /[^0-9a-f]/i.test(full)) return "";
            const n = parseInt(full, 16);
            r = (n >> 16) & 255; g = (n >> 8) & 255; b = n & 255;
        }
        return "rgba(" + r + "," + g + "," + b + ",0.55)";
    }

    litColourOf(id) {
        const td = window.__stepTypedData || {};
        const own = td.colourOf && td.colourOf[id];
        if (own) return own;
        // Not a typed note: read the bar's own inline background, which is
        // what the user sees in the gutter. A crosslink is transparent, so
        // it never reaches here (colourOf always has it).
        let bar = null;
        try {
            bar = document.querySelector('.step-note-bar[data-note="' + CSS.escape(String(id)) + '"]');
        } catch (e) {}
        const bg = bar && bar.style ? bar.style.background : "";
        if (bg && bg !== "transparent") return bg;
        return window.__stepBarColour || "#17758f";
    }

    // entries: [{id, page}] — every bar the host says should stay underlined.
    // The host is the authority for hover and pinned notes. Strings are
    // accepted as ids so an old caller can't silently light nothing.
    highlight(entries) {
        window.__stepHostLit = Array.isArray(entries) ? entries : (entries ? [entries] : []);
        this._paintLit();
    }

    // Select text to pick a range.
    //
    // The range is the browser's own text selection, untouched: press and
    // drag wherever the I-beam lets you — sideways, across a line, across
    // several verses, starting or ending anywhere inside a word. That is
    // per-character, so a verse sharing a line with others (or wrapping
    // over lines) is just as selectable as any other, which a drag driven
    // by line-height could never do.
    //
    // The page's own light: a plain note bar under the pointer. Held apart
    // from the host's list and merged at paint time, so hovering one bar
    // never clears a pinned note's underline (or a hovered link's wash).
    setSelfLit(entry) {
        window.__stepSelfLit = (entry && entry.id)
            ? [{ id: entry.id, page: entry.page || "" }]
            : [];
        this._paintLit();
    }

    // Which of these references are on screen right now. One visible pixel
    // counts: the caller only needs to know whether there is text in front of
    // the reader, not how much of it.
    visibleRefs(refs) {
        const vw = window.innerWidth, vh = window.innerHeight;
        const want = Array.isArray(refs) ? refs : [];
        const out = {
            // A verse in a background tab has perfect geometry and nobody can
            // see it, so the host checks this before trusting any of the rest.
            paneHidden: document.visibilityState !== "visible",
            refs: {}
        };

        // Nearest scroll-clipping ancestor. getBoundingClientRect ignores
        // ancestor scrolling, so a verse scrolled above its passage panel
        // still reports a rect sitting inside the viewport. Without capping
        // the rect against the panel, scrolled-away text reads as visible.
        const clipOf = (el) => {
            let p = el.parentElement;
            while (p && p !== document.body && p !== document.documentElement) {
                const cs = window.getComputedStyle(p);
                if (/auto|scroll|hidden|overlay/.test(cs.overflowY || "") ||
                    /auto|scroll|hidden/.test(cs.overflowX || "")) {
                    return p.getBoundingClientRect();
                }
                p = p.parentElement;
            }
            return null;
        };

        const byCanon = new Map();
        const verses = window.__stepVerses || [];
        for (let i = 0; i < verses.length; i++) {
            const v = verses[i];
            if (!v || !v.canon || !v.verse) continue;
            if (!byCanon.has(v.canon)) byCanon.set(v.canon, []);
            byCanon.get(v.canon).push(v.verse);
        }

        for (let i = 0; i < want.length; i++) {
            const ref = want[i];
            const els = byCanon.get(ref) || [];
            if (!els.length) {
                out.refs[ref] = { present: false, visible: false };
                continue;
            }
            let visible = false;
            for (let j = 0; j < els.length && !visible; j++) {
                const el = els[j];
                // display:none / visibility:hidden / opacity:0 ancestors.
                if (typeof el.checkVisibility === "function" &&
                    !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
                const r = el.getBoundingClientRect();
                if (!(r.width > 0) || !(r.height > 0)) continue;
                const c = clipOf(el);
                const L = Math.max(r.left, c ? c.left : 0, 0);
                const R = Math.min(r.right, c ? c.right : vw, vw);
                const T = Math.max(r.top, c ? c.top : 0, 0);
                const B = Math.min(r.bottom, c ? c.bottom : vh, vh);
                if (R > L && B > T) visible = true;
            }
            out.refs[ref] = { present: true, visible: visible };
        }
        return out;
    }

    // The ranges that apply to one version, as highlightSpecForVersion does
    // on the plugin side: every unversioned group plus any group naming this
    // version. Null when the spec names other versions only.
    specRangesForVersion(groups, version) {
        if (!groups || !groups.length) return null;
        const want = String(version == null ? "" : version).toLowerCase();
        let out = [];
        let matched = false;
        for (const g of groups) {
            const gv = String(g.version || "").toLowerCase();
            if (!gv || gv === want) {
                matched = true;
                out = out.concat(g.ranges || []);
            }
        }
        if (!matched) return null;
        return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    }

    // The words of one verse element, in reading order: the text runs outside
    // the verse number and the plugin's own bar elements, each word being a
    // run of letters/digits. Together with the other verses of a reference
    // this is the word numbering a granular highlight (#h) counts in.
    _verseWords(verseEl) {
        const out = [];
        if (!verseEl) return out;
        const walker = document.createTreeWalker(verseEl, NodeFilter.SHOW_TEXT, null);
        let node;
        while ((node = walker.nextNode())) {
            const parent = node.parentElement;
            if (parent && parent.closest) {
                if (parent.closest("a.verseLink, sup, .step-note-bar, .step-note-range, .step-note-overflow, .step-note-tip")) continue;
            }
            const text = node.nodeValue || "";
            const re = /[\p{L}\p{N}]+(?:['\u2019][\p{L}\p{N}]+)*/gu;
            let m;
            while ((m = re.exec(text))) {
                out.push({ node: node, start: m.index, end: m.index + m[0].length });
            }
        }
        return out;
    }

    // Wrap the words of a verse that fall in the given word ranges (numbered
    // from `startWord` over the reference) in spans of that class. Returns the
    // number of words wrapped. Unwrapped by unwrapWords. If `created` is an
    // array, the span elements made are pushed onto it (the caller may need
    // them to measure what it marked).
    wrapWords(verseEl, wordRanges, startWord, className, colour, created) {
        if (!verseEl || !Array.isArray(wordRanges) || !wordRanges.length) return 0;
        const words = this._verseWords(verseEl);
        // Every marked word, in reading order, with its global word number.
        const marked = [];
        words.forEach((w, i) => {
            const g = startWord + i;
            if (!wordRanges.some(r => g >= r[0] && g <= r[1])) return;
            marked.push({ node: w.node, start: w.start, end: w.end, g });
        });
        if (!marked.length) return 0;
        const doc = verseEl.ownerDocument || document;
        // Elements the highlight must never enclose: the verse number, the
        // verse link, the plugin's own bars. A footnote marker (a <sup> in
        // the verse text: the little letters STEP puts between words) is NOT
        // one of them: a run of marked words goes on across it, so the
        // highlight and the underline are one block over the words either
        // side of the marker, marker included, instead of two around it.
        const BLOCKERS = "a.verseLink, .step-note-bar, .step-note-range, .step-note-overflow, .step-note-tip, script, style";
        // Is there such an element between the end of word `a` and the start
        // of word `b`? Then the run has to break there.
        const blocked = (a, b) => {
            try {
                const r = doc.createRange();
                r.setStart(a.node, a.end);
                r.setEnd(b.node, b.start);
                const frag = r.cloneContents();
                return !!(frag.querySelector && frag.querySelector(BLOCKERS));
            } catch (e) { return true; }
        };
        // Runs: consecutive numbered words become ONE run, whatever text nodes
        // or inline elements they happen to sit in — so a range of words is a
        // single continuous highlight, not one span per word.
        const runs = [];
        marked.forEach(p => {
            const last = runs[runs.length - 1];
            if (last && p.g === last.gTo + 1 && !blocked(last.tail, p)) {
                last.end = p.end; last.endNode = p.node; last.gTo = p.g; last.tail = p;
            } else {
                runs.push({ startNode: p.node, start: p.start, endNode: p.node, end: p.end, gTo: p.g, tail: p });
            }
        });
        // Latest run first: extracting a later run splits text nodes to the
        // right of the earlier ones, which leaves the offsets an earlier run
        // recorded on its (left-hand) node valid.
        runs.reverse().forEach(run => {
            try {
                const range = doc.createRange();
                range.setStart(run.startNode, run.start);
                range.setEnd(run.endNode, run.end);
                const frag = range.extractContents();
                const span = doc.createElement("span");
                span.className = className;
                if (colour && span.style) span.style.setProperty("background-image", "linear-gradient(" + colour + ", " + colour + ")", "important");
                span.appendChild(frag);
                range.insertNode(span);
                if (Array.isArray(created)) created.push(span);
            } catch (e) { /* leave those words as they were */ }
        });
        return marked.length;
    }

    unwrapWords(className) {
        document.querySelectorAll("." + className).forEach(el => {
            const parent = el.parentNode;
            if (!parent) return;
            // Move the children out rather than the text: a run that spans
            // inline elements holds elements too, and replacing the span with
            // its textContent would flatten them away.
            while (el.firstChild) parent.insertBefore(el.firstChild, el);
            parent.removeChild(el);
            parent.normalize();
        });
    }

    _paintLit() {
        // Clear from the document, not from the last pass's bookkeeping.
        // A page-scoped clear deliberately leaves the other panel lit,
        // but replacing window.__stepHl afterwards used to forget those
        // survivors, so nothing could ever unlight them: the left column
        // stayed lit for good once the right column had been hovered.
        // Scanning the DOM finds orphans as well as tracked elements.
        const clear = () => {
            document.querySelectorAll(".verse.step-bar-lit").forEach(el => {
                el.classList.remove("step-bar-lit");
                // The colour is inline (it follows the bar), so it goes too.
                if (el.style) { el.style.removeProperty("text-decoration-color"); el.style.removeProperty("background-image"); }
            });
            this.unwrapWords("step-bar-lit-word");
            document.querySelectorAll(".step-hl-outline").forEach(el => el.remove());
            document.querySelectorAll(".step-note-bar.step-bar-expand").forEach(el => {
                el.classList.remove("step-bar-expand");
            });
            // Group widening and fills are cleared here too, or a bar left
            // wide or filled by a hover would stay that way after the pointer
            // moved on: an empty `list` returns early below, before any sync.
            document.querySelectorAll(".step-note-bar[data-group-lit='1']").forEach(el => el.removeAttribute("data-group-lit"));
            document.querySelectorAll(".step-note-bar[data-fill='1']").forEach(el => el.removeAttribute("data-fill"));
            document.querySelectorAll(".step-note-overflow[data-group-lane='1']").forEach(el => el.removeAttribute("data-group-lane"));
            window.__stepHl = null;
        };
        clear();
        // Merge the two sources, host list first: on a verse covered by both,
        // the host's note (the one being hovered or pinned) sets the colour.
        const norm = (e) => typeof e === "string" ? { id: e, page: "" } : e;
        const list = [].concat(
            Array.isArray(window.__stepHostLit) ? window.__stepHostLit : [],
            Array.isArray(window.__stepSelfLit) ? window.__stepSelfLit : []
        ).map(norm).filter(e => e && e.id);
        if (!list.length) return;
        // One note, one passage. A note with several anchored references is a
        // single thing, so hovering or pinning any of its bars underlines
        // every reference it anchors — not just the bar under the pointer.
        // The sibling entries take the hovered entry's page, so a bar in the
        // other column is left alone. Crosslinks are not expanded: one points
        // at what it points at, and nothing else.
        const listWithSiblings = (() => {
            const contentOf = (window.__stepTypedData || {}).contentOf || {};
            const out = [];
            const seen = new Set();
            // Siblings are bare {id, page}; an original entry is pushed as it
            // stands, because a crosslink carries a `range` the paint reads.
            const push = (id, page, whole) => {
                // The range is part of the identity: one note can name several
                // references (and a Wider References row names them itself),
                // so two entries for the same bar differ only by range.
                const key = id + "|" + page + "|" + ((whole && whole.range) || "");
                if (seen.has(key)) return;
                seen.add(key);
                out.push(whole || { id: id, page: page });
            };
            list.forEach(e => {
                push(e.id, e.page || "", e);
                if (String(e.id).indexOf("X:") === 0) return;
                const g = contentOf[e.id] && contentOf[e.id].group;
                if (!g) return;
                Object.keys(contentOf).forEach(id => {
                    const rec = contentOf[id];
                    if (!rec || rec.group !== g) return;
                    if (String(id).indexOf("X:") === 0) return;
                    push(id, e.page || "");
                });
            });
            return out;
        })();
        const verses = window.__stepVerses || [];
        const allEls = [];
        listWithSiblings.forEach(entry => {
            if (!entry || !entry.id) return;
            const id = entry.id;
            const page = entry.page || "";
            const range = entry.range || "";
            const els = [];
            // What this entry marked: its word-run spans (step-bar-lit-word)
            // and any whole verse it fell back to (step-bar-lit). The outline
            // box is measured from these.
            const marks = [];
            // This bar's own colour: the outline must match the bar, not
            // one global setting (a typed note's bar is its type's colour).
            const col = this.litRgba(this.litColourOf(id));
            // A granular highlight (#h1-3ESV): the words named are
            // marked and the rest of the reference is not.
            const content = id && (window.__stepTypedData || {}).contentOf
                ? window.__stepTypedData.contentOf[id] : null;
            const spec = content && Array.isArray(content.hl) && content.hl.length ? content.hl : null;
            let wordCursor = 1;
            // With a page given, only that panel's verses can light up.
            const lit = (v) => {
                if (!v || !v.verse || els.indexOf(v.verse) !== -1) return;
                if (page && v.__page !== page) return;
                // The column's own version decides which words the spec names
                // it (a version the spec does not name is marked whole).
                const ranges = spec ? this.specRangesForVersion(spec, v.__ver || "") : null;
                const count = this._verseWords(v.verse).length;
                const start = wordCursor;
                const end = wordCursor + count - 1;
                wordCursor = end + 1;
                if (spec && ranges) {
                    if (ranges.some(r => r[0] <= end && r[1] >= start)) {
                        this.wrapWords(v.verse, ranges, start, "step-bar-lit-word", null, marks);
                    }
                } else {
                    // No spec at all, or one naming other versions only: the
                    // verse is marked whole.
                    v.verse.classList.add("step-bar-lit");
                    marks.push(v.verse);
                }
                els.push(v.verse);
            };
            // The same note can have a bar in each panel; light
            // only the one(s) in the panel being hovered.
            document.querySelectorAll('.step-note-bar[data-note="' + CSS.escape(id) + '"]').forEach(bar => {
                if (!bar.__range) return;
                if (page && bar.__page !== page) return;
                for (let i = bar.__range.min; i <= bar.__range.max; i++) lit(verses[i]);
            });
            // A ref bar lights only what it points at — never the
            // note text the ref was written in.
            if (range && verses.length) {
                const parts = (c) => {
                    const a = String(c || "").split(".");
                    return [a[0] || "", parseInt(a[1], 10) || 0, parseInt(a[2], 10) || 0];
                };
                const halves = range.split("-");
                const lo = parts(halves[0]);
                const hi = halves[1] ? parts(halves[1]) : lo;
                const cmp = (x, y) => (x[0] !== y[0] ? (x[0] < y[0] ? -1 : 1) : (x[1] - y[1]) || (x[2] - y[2]));
                verses.forEach(v => {
                    const q = parts(v.canon);
                    if (!q[0]) return;
                    if (cmp(q, lo) >= 0 && cmp(q, hi) <= 0) lit(v);
                });
            }
            this._drawOutline(marks, col);
            for (const el of els) allEls.push(el);
        });
        // One note, one thing: widen every bar of each lit note's group and
        // fill the crosslinks written in it.
        this._syncGroups(list);
        window.__stepHl = { els: allEls, bars: [], page: "" };
    }

    // The client rects a mark covers: the rects of the words it marks, one
    // per line fragment. Measuring the words' text (not the span's own box)
    // leaves out STEP's footnote markers (<sup>), whose raised, padded
    // letters would otherwise bulge the outline: the frame then runs
    // straight past them, like the rest of the text.
    _markRects(el) {
        if (!el || !el.getBoundingClientRect) return [];
        const words = this._verseWords(el);
        const out = [];
        const add = (node, start, end) => {
            try {
                const rg = document.createRange();
                rg.setStart(node, start);
                rg.setEnd(node, end);
                const rs = rg.getClientRects ? rg.getClientRects() : null;
                if (rs && rs.length) { for (let i = 0; i < rs.length; i++) out.push(rs[i]); return; }
            } catch (e) { /* fall through */ }
            const r = el.getBoundingClientRect();
            if (r && r.width > 0 && r.height > 0) out.push(r);
        };
        // One range per text node, over its first-to-last marked word: the
        // spaces between words are inside the frame with them.
        let cur = null;
        words.forEach((w) => {
            if (cur && cur.node === w.node) { cur.end = Math.max(cur.end, w.end); return; }
            if (cur) add(cur.node, cur.start, cur.end);
            cur = { node: w.node, start: w.start, end: w.end };
        });
        if (cur) add(cur.node, cur.start, cur.end);
        return out;
    }

    // The outline is the bar colour at a firmer alpha than the underline used:
    // a 2 px frame at 0.55 reads as a smudge around the text.
    _outlineColour(col) {
        const s = String(col || this.litRgba(null) || "").trim();
        return s.replace(/,\s*0?\.\d+\s*\)\s*$/, ",0.85)");
    }

    // One outline around everything a lit bar marks — the whole highlighted
    // section — instead of a line under each of its lines. It follows the
    // marked words themselves: their line rects are grouped into lines, the
    // lines are unioned cell by cell, and the union's edge is drawn as an SVG
    // path. Placed inside the panel (not fixed to the page) so it scrolls
    // with the text, and measured in the panel's own coordinates the way the
    // bars are.
    _drawOutline(marks, col) {
        if (!Array.isArray(marks) || !marks.length) return;
        const panels = Array.isArray(window.__stepPanels) ? window.__stepPanels : [];
        const byCont = new Map();
        marks.forEach((el, mi) => {
            if (!el || !el.getBoundingClientRect) return;
            let cont = null;
            for (const p of panels) {
                if (p && p.cont && p.cont.contains && p.cont.contains(el)) { cont = p.cont; break; }
            }
            if (!cont || !cont.getBoundingClientRect) return;
            if (!byCont.has(cont)) byCont.set(cont, []);
            byCont.get(cont).push({ el, mi });
        });
        const NS = "http://www.w3.org/2000/svg";
        const pad = 3;
        byCont.forEach((list, cont) => {
            const cr = cont.getBoundingClientRect();
            const sx = cont.scrollLeft || 0, sy = cont.scrollTop || 0;
            // Every marked word's line fragment, in the panel's coordinates.
            const items = [];
            list.forEach(({ el, mi }) => {
                this._markRects(el).forEach((r) => {
                    if (!r || !(r.width > 0) || !(r.height > 0)) return;
                    items.push({
                        l: r.left - cr.left + sx, r: r.right - cr.left + sx,
                        t: r.top - cr.top + sy, b: r.bottom - cr.top + sy, mi
                    });
                });
            });
            if (!items.length) return;
            // Group the fragments into lines: rects whose vertical centres
            // sit within half a line height of each other are one line.
            items.sort((a, b) => (a.t - b.t) || (a.l - b.l));
            const lines = [];
            items.forEach((it) => {
                const h = it.b - it.t;
                const cy = (it.t + it.b) / 2;
                const last = lines[lines.length - 1];
                if (last && Math.abs(cy - last.cy) <= last.h * 0.5) {
                    last.l = Math.min(last.l, it.l);
                    last.r = Math.max(last.r, it.r);
                    last.t = Math.min(last.t, it.t);
                    last.b = Math.max(last.b, it.b);
                    last.marks.add(it.mi);
                    return;
                }
                lines.push({ l: it.l, r: it.r, t: it.t, b: it.b, cy, h, marks: new Set([it.mi]) });
                lines[lines.length - 1].idx = lines.length - 1;
            });
            // One height for every line: a line holding a taller inline (a
            // footnote marker, a raised glyph) is re-centred on the common
            // height rather than made taller, so the frame's top and bottom
            // edges stay straight.
            const hs = lines.map((L) => L.b - L.t).sort((a, b) => a - b);
            const H = hs[Math.floor(hs.length / 2)] || 0;
            if (H > 0) {
                lines.forEach((L) => {
                    const cy = (L.t + L.b) / 2;
                    L.t = cy - H / 2;
                    L.b = cy + H / 2;
                });
            }
            // The outline is as simple as it can be: every line's marked text
            // is a band, and a band joins the block above it whenever the
            // one rectangle around them both still holds only highlighted
            // text. The slack a merge adds — the leading between lines, the
            // corner before a short last line — is tested for text, so a
            // whole chapter (or any highlight wrapping over lines, verses or
            // paragraphs) becomes a single box, while a highlight beginning
            // or ending mid-line keeps a notch exactly where the other text
            // is, and nowhere else.
            const markEls = list.map((x) => x.el);
            const held = (node) => markEls.some((m) => m && m.contains && m.contains(node));
            // Text in the panel that the highlight does not cover. Anything
            // here inside a candidate rectangle means the merge would take in
            // words it should not. Punctuation alone is not text: a comma or
            // question mark at the end of a marked phrase belongs with it.
            // STEP's own furniture (verse links, footnote markers, the note
            // bars) is not text either.
            const others = [];
            {
                const walker = document.createTreeWalker(cont, NodeFilter.SHOW_TEXT, null);
                let nd;
                while ((nd = walker.nextNode())) {
                    const val = nd.nodeValue || "";
                    if (!/[\p{L}\p{N}]/u.test(val)) continue;
                    if (held(nd)) continue;
                    const pe = nd.parentElement;
                    if (pe && pe.closest && pe.closest("a.verseLink, sup, .step-note-bar, .step-note-range, .step-note-overflow, .step-note-tip, script, style")) continue;
                    others.push(nd);
                }
            }
            const rectCache = new Map();
            const rectsOf = (nd) => {
                if (rectCache.has(nd)) return rectCache.get(nd);
                const rs = [];
                try {
                    const rg = document.createRange();
                    rg.selectNodeContents(nd);
                    const list2 = rg.getClientRects();
                    for (let i = 0; i < list2.length; i++) {
                        const q = list2[i];
                        if (q.width > 0 && q.height > 0) rs.push(q);
                    }
                } catch (e) { /* ignore */ }
                rectCache.set(nd, rs);
                return rs;
            };
            // Is a rectangle of panel coordinates clear of unmarked text?
            const regionClear = (x0, y0, x1, y1) => {
                if (!(x1 > x0) || !(y1 > y0)) return true;
                const vx0 = cr.left - sx, vy0 = cr.top - sy;
                for (let i = 0; i < others.length; i++) {
                    const rs = rectsOf(others[i]);
                    for (let j = 0; j < rs.length; j++) {
                        const q = rs[j];
                        if (q.right - vx0 > x0 + 0.5 && q.left - vx0 < x1 - 0.5 &&
                            q.bottom - vy0 > y0 + 0.5 && q.top - vy0 < y1 - 0.5) return false;
                    }
                }
                return true;
            };
            const blocks = [];
            lines.forEach((L) => {
                const cur = blocks[blocks.length - 1];
                if (cur) {
                    const l = Math.min(cur.l, L.l), r = Math.max(cur.r, L.r);
                    const t = Math.min(cur.t, L.t), b = Math.max(cur.b, L.b);
                    let ok = true;
                    const all = cur.lines.concat([L]);
                    for (let i = 0; ok && i < all.length; i++) {
                        const X = all[i];
                        if (l < X.l - 0.5 && !regionClear(l, X.t, X.l, X.b)) ok = false;
                        if (r > X.r + 0.5 && !regionClear(X.r, X.t, r, X.b)) ok = false;
                    }
                    if (ok && L.t > cur.b + 0.5) ok = regionClear(l, cur.b, r, L.t);
                    if (ok) { cur.l = l; cur.r = r; cur.t = t; cur.b = b; cur.last = L.idx; cur.lines.push(L); return; }
                }
                blocks.push({ l: L.l, r: L.r, t: L.t, b: L.b, first: L.idx, last: L.idx, lines: [L] });
            });
            const rects = blocks.map((B) => ({
                l: Math.round(B.l - pad), t: Math.round(B.t - pad),
                r: Math.round(B.r + pad), b: Math.round(B.b + pad)
            }));
            // Consecutive blocks — two stretches of the same highlight that
            // the merge above would not join into one rectangle (a line that
            // runs on past the highlight, say): where they overlap
            // horizontally they are one continuous range, so the leading
            // between them is bridged over the shared width. The union is
            // then a single stepped outline that follows the text — the top
            // line's own width, the next line's own width — rather than two
            // boxes or a rectangle that would take in words the highlight
            // does not cover.
            for (let i = 0; i + 1 < blocks.length; i++) {
                const A = blocks[i], B = blocks[i + 1];
                const cl = Math.max(A.l, B.l), cr = Math.min(A.r, B.r);
                const ct = A.b, cb = B.t;
                if (B.first - A.last === 1 && cr - cl > 0.5 && cb - ct > 0.5 && regionClear(cl, ct, cr, cb)) {
                    rects.push({ l: Math.round(cl), t: Math.round(ct), r: Math.round(cr), b: Math.round(cb) });
                }
            }
            // Union of the rects on a cell grid: every edge x and y is a
            // grid line, a cell is on when its centre lies in any rect.
            const xsSet = new Set(), ysSet = new Set();
            rects.forEach(r => { xsSet.add(r.l); xsSet.add(r.r); ysSet.add(r.t); ysSet.add(r.b); });
            const xs = Array.from(xsSet).sort((a, b) => a - b);
            const ys = Array.from(ysSet).sort((a, b) => a - b);
            const nx = xs.length - 1, ny = ys.length - 1;
            if (nx < 1 || ny < 1) return;
            const occ = [];
            for (let j = 0; j < ny; j++) {
                const row = [];
                const cy = (ys[j] + ys[j + 1]) / 2;
                for (let i = 0; i < nx; i++) {
                    const cx = (xs[i] + xs[i + 1]) / 2;
                    row.push(rects.some(r => cx >= r.l && cx <= r.r && cy >= r.t && cy <= r.b));
                }
                occ.push(row);
            }
            const on = (i, j) => (i >= 0 && i < nx && j >= 0 && j < ny) ? occ[j][i] : false;
            // The boundary is traced as closed loops, walking each side of an
            // on-cell whose neighbour is off, then the corners are rounded off
            // slightly: a highlight is soft, and a hard 90° corner of a stroked
            // frame reads as a box rather than a mark around text. Each corner
            // is cut back by `curve` and joined with a quadratic through the
            // corner point, so straight runs stay straight and only the
            // junctions bend.
            const pts = new Map(); // "x,y" -> outgoing boundary edges
            const addEdge = (x0, y0, x1, y1) => {
                const k = x0 + "," + y0;
                if (!pts.has(k)) pts.set(k, []);
                pts.get(k).push([x1, y1]);
            };
            for (let j = 0; j < ny; j++) {
                for (let i = 0; i < nx; i++) {
                    if (!occ[j][i]) continue;
                    const x0 = xs[i], x1 = xs[i + 1], y0 = ys[j], y1 = ys[j + 1];
                    if (!on(i, j - 1)) addEdge(x0, y0, x1, y0);
                    if (!on(i + 1, j)) addEdge(x1, y0, x1, y1);
                    if (!on(i, j + 1)) addEdge(x1, y1, x0, y1);
                    if (!on(i - 1, j)) addEdge(x0, y1, x0, y0);
                }
            }
            if (!pts.size) return;
            const loops = [];
            const dirOf = (x0, y0, x1, y1) => {
                const dx = Math.sign(x1 - x0), dy = Math.sign(y1 - y0);
                return [dx, dy];
            };
            let used = 0;
            let total = 0;
            pts.forEach((v) => { total += v.length; });
            while (used < total) {
                // Start at any edge not yet walked.
                let sk = null, sx = 0, sy = 0;
                for (const [k, v] of pts) { if (v.length) { sk = k; const p = k.split(","); sx = +p[0]; sy = +p[1]; break; } }
                if (sk === null) break;
                const loop = [[sx, sy]];
                let cx = sx, cy = sy, dx = 0, dy = 0;
                for (let guard = 0; guard < total + 4; guard++) {
                    const list = pts.get(cx + "," + cy);
                    if (!list || !list.length) break;
                    // Prefer the straightest continuation; at a point where two
                    // corners of the shape touch, turn consistently so the walk
                    // keeps to its own loop.
                    let best = 0;
                    if (list.length > 1 && (dx || dy)) {
                        let bestScore = -2;
                        for (let n = 0; n < list.length; n++) {
                            const [nx2, ny2] = dirOf(cx, cy, list[n][0], list[n][1]);
                            // cross of incoming and outgoing: keep turning the
                            // same way (clockwise) at a touch point.
                            const cross = dx * ny2 - dy * nx2;
                            const dot = dx * nx2 + dy * ny2;
                            const score = dot > 0 ? 3 : (cross > 0 ? 2 : 1);
                            if (score > bestScore) { bestScore = score; best = n; }
                        }
                    }
                    const [nx2, ny2] = list.splice(best, 1)[0];
                    used++;
                    [dx, dy] = dirOf(cx, cy, nx2, ny2);
                    cx = nx2; cy = ny2;
                    if (cx === sx && cy === sy) break;
                    loop.push([cx, cy]);
                }
                // Drop the closing repeat and any collinear points.
                const clean = [];
                for (let n = 0; n < loop.length; n++) {
                    const a = loop[(n - 1 + loop.length) % loop.length];
                    const b = loop[n];
                    const c = loop[(n + 1) % loop.length];
                    const collinear = (a[1] === b[1] && b[1] === c[1]) || (a[0] === b[0] && b[0] === c[0]);
                    if (!collinear) clean.push(b);
                }
                if (clean.length >= 3) loops.push(clean);
            }
            if (!loops.length) return;
            const curve = 3.5;
            let d = "";
            loops.forEach((loop) => {
                const n = loop.length;
                // A step between two lines of the highlight (the boundary
                // dropping from one band to the next) is not a corner of the
                // shape — it is the outline being carried on to the line
                // below. It is told from a corner by its neighbours: the
                // edges either side of it are parallel and run the same way
                // (up, further up), whereas a corner's turn back on
                // themselves. These are bent over their whole length, so the
                // frame reads as one continuous box that swells down the
                // page rather than two boxes joined by a short straight.
                const isStep = [];
                const stepMax = H > 0 ? H * 2 : 0;
                for (let i = 0; i < n; i++) {
                    const a = loop[(i - 1 + n) % n], b = loop[i];
                    const c = loop[(i + 1) % n], e = loop[(i + 2) % n];
                    const ux = b[0] - a[0], uy = b[1] - a[1];
                    const vx = e[0] - c[0], vy = e[1] - c[1];
                    isStep.push(Math.abs(c[0] - b[0]) + Math.abs(c[1] - b[1]) <= stepMax &&
                        Math.abs(ux * vy - uy * vx) < 0.01 && ux * vx + uy * vy > 0);
                }
                const enter = [], leave = [];
                for (let i = 0; i < n; i++) {
                    const p = loop[i], a = loop[(i - 1 + n) % n], b = loop[(i + 1) % n];
                    const la = Math.hypot(a[0] - p[0], a[1] - p[1]) || 1;
                    const lb = Math.hypot(b[0] - p[0], b[1] - p[1]) || 1;
                    const lim = (isStep[(i - 1 + n) % n] || isStep[i]) ? Infinity : curve;
                    const t = Math.min(lim, la / 2, lb / 2);
                    enter.push([p[0] + (a[0] - p[0]) / la * t, p[1] + (a[1] - p[1]) / la * t]);
                    leave.push([p[0] + (b[0] - p[0]) / lb * t, p[1] + (b[1] - p[1]) / lb * t]);
                }
                const r = (v) => Math.round(v * 100) / 100;
                d += "M" + r(enter[0][0]) + " " + r(enter[0][1]);
                for (let i = 0; i < n; i++) {
                    const p = loop[i];
                    // Bend through the corner itself: from where the edge
                    // reached the corner's cut-back point, round the corner
                    // (control point at the corner), out to where the next
                    // edge leaves it — then run straight on to the next bend.
                    d += "Q" + r(p[0]) + " " + r(p[1]) + " " + r(leave[i][0]) + " " + r(leave[i][1]);
                    const j = (i + 1) % n;
                    d += "L" + r(enter[j][0]) + " " + r(enter[j][1]);
                }
                d += "Z";
            });
            if (!d) return;
            // The svg's own box covers everything the path draws, so nothing
            // clips the frame: STEP's stylesheet hides the overflow of every
            // <svg> (bootstrap's svg:not(:root) rule beats a class selector),
            // and a 100%-height box would end at the pane's height and cut
            // the outline off there.
            let maxX = 0, maxY = 0;
            rects.forEach((r) => { if (r.r > maxX) maxX = r.r; if (r.b > maxY) maxY = r.b; });
            const svg = document.createElementNS(NS, "svg");
            svg.setAttribute("class", "step-hl-outline");
            svg.setAttribute("aria-hidden", "true");
            const sw = Math.ceil(maxX) + 8, sh = Math.ceil(maxY) + 8;
            svg.setAttribute("width", String(sw));
            svg.setAttribute("height", String(sh));
            svg.style.width = sw + "px";
            svg.style.height = sh + "px";
            svg.style.overflow = "visible";
            const path = document.createElementNS(NS, "path");
            path.setAttribute("d", d);
            path.setAttribute("fill", "none");
            const colour = this._outlineColour(col);
            path.setAttribute("stroke", colour || "rgba(23,117,143,0.85)");
            path.setAttribute("stroke-width", "2");
            path.setAttribute("stroke-linejoin", "round");
            path.setAttribute("stroke-linecap", "round");
            svg.appendChild(path);
            cont.appendChild(svg);
        });
    }

    // Bars of one note or segment move together. A note with several anchored
    // references draws several bars, and hovering any of them — or a crosslink
    // written in that note — should read as one note: all of its bars widen,
    // and every crosslink it contains takes a light grey fill so the reader
    // can see which links are attached to it.
    //
    // The group is recorded on each bar's record by the plugin (the same one
    // the title bar reads), so this pass never guesses what belongs where.
    _syncGroups(list) {
        const td = window.__stepTypedData || {};
        const contentOf = td.contentOf || {};
        const groupOf = (id) => {
            const c = id && contentOf[id];
            return (c && c.group) || "";
        };
        const entries = [];
        (list || []).forEach(e => {
            if (!e || !e.id) return;
            const g = groupOf(e.id);
            if (!g) return;
            entries.push({ g: g, page: e.page || "", cross: String(e.id).indexOf("X:") === 0 });
        });
        // Clear first, so this pass is idempotent and a bar can never keep a
        // widening or a fill that the current light no longer justifies.
        document.querySelectorAll(".step-note-bar[data-group-lit='1']").forEach(el => el.removeAttribute("data-group-lit"));
        document.querySelectorAll(".step-note-bar[data-fill='1']").forEach(el => el.removeAttribute("data-fill"));
        document.querySelectorAll(".step-note-overflow[data-group-lane='1']").forEach(el => el.removeAttribute("data-group-lane"));
        if (!entries.length) return;
        // An entry with no page applies to every panel (the popover's own
        // record can name none); otherwise only its own.
        const activeFor = (g, page) => entries.some(e => e.g === g && (!e.page || !page || e.page === page));

        document.querySelectorAll(".step-note-bar").forEach(b => {
            const g = b.dataset.group || "";
            if (!g) return;
            const page = b.__page || "";
            const on = activeFor(g, page);
            const isCross = b.dataset.cross === "1";
            // Anchor bars of the group widen. A crosslink is widened by its
            // own hold/parent rules, not by this one.
            if (on && !isCross) b.setAttribute("data-group-lit", "1");
            // Crosslinks in the group take the fill — including the hovered
            // one, so hovering a crosslink shows its siblings as well. The
            // fill is one light transparent grey in every theme, so it never
            // shouts: a strong fill read as a second bar rather than a hint.
            if (on && isCross) {
                b.setAttribute("data-fill", "1");
            }
        });

        // A note whose other reference is off this page lives in the grey
        // lane. Lighting its bar here still means "this note", so that lane
        // widens with it — but only for an anchor. A crosslink is mentioned in
        // a note, not part of its passage, and must never widen a lane just
        // because its parent reference is in there.
        const panels = Array.isArray(window.__stepPanels) ? window.__stepPanels : [];
        panels.forEach(pn => {
            const page = pn.page || "";
            const ids = Array.isArray(pn.list) ? pn.list : [];
            const lane = pn.cont
                ? pn.cont.querySelector('.step-note-bar[data-note="__STEPOVF__"]')
                : null;
            if (!lane) return;
            const need = entries.some(e => {
                if (e.cross) return false;
                if (e.page && page && e.page !== page) return false;
                return ids.some(id => groupOf(id) === e.g && String(id).indexOf("X:") !== 0);
            });
            if (need) lane.setAttribute("data-group-lane", "1");
        });
    }

    inLane(id, page) {
        // Lanes are per panel: a note reaching past the left
        // column says nothing about the right one.
        let ids = null;
        if (page && Array.isArray(window.__stepPanels)) {
            const pn = window.__stepPanels.filter(p => p.page === page)[0];
            if (pn) ids = pn.list;
        }
        if (!Array.isArray(ids)) ids = window.__stepOverflowList;
        if (!Array.isArray(ids) || !id) return false;
        if (ids.indexOf(id) >= 0) return true;
        const td = window.__stepTypedData || {};
        const contentOf = td.contentOf || {};
        const seen = new Set();
        let cur = contentOf[id] && contentOf[id].parentId;
        while (cur && !seen.has(cur)) {
            if (ids.indexOf(cur) >= 0) return true;
            seen.add(cur);
            cur = contentOf[cur] && contentOf[cur].parentId;
        }
        return false;
    }

    holdBars(byPage) {
        // A map of panel page -> ids, so each column is handled
        // on its own. A bare array means the unnamed panel.
        let map = byPage;
        if (!map || Array.isArray(map)) map = { "": Array.isArray(map) ? map : [] };
        const sets = {};
        Object.keys(map).forEach(k => { sets[k] = new Set(map[k] || []); });
        // A note open from the lane must widen the lane in the
        // panel it was opened from — and only that panel. The
        // id reaching us here is the note, not "__STEPOVF__"
        // (the host only adds the lane id when the pointer is
        // directly on a lane), so membership is checked
        // against that panel's own list.
        const lanePage = {};
        if (Array.isArray(window.__stepPanels)) {
            window.__stepPanels.forEach(pn => {
                const ids = pn.list || [];
                const hit = (sets[pn.page || ""] || new Set());
                lanePage[pn.page || ""] = ids.some(id => hit.has(id));
            });
        }
        document.querySelectorAll(".step-note-bar").forEach(b => {
            const page = b.__page || "";
            const set = sets[page];
            const id = b.dataset.note || "";
            if (id === "__STEPOVF__") {
                if (set && (set.has(id) || lanePage[page])) b.setAttribute("data-hold", "1");
                else if (b.getAttribute("data-hold") === "1") b.removeAttribute("data-hold");
                return;
            }
            if (set && set.has(id)) b.setAttribute("data-hold", "1");
            else if (b.getAttribute("data-hold") === "1") b.removeAttribute("data-hold");
        });
    }

    // Which note bars are pinned. A pinned bar moves to the right-hand
    // gutter; unpinning it (or pinning another) brings it back left. The
    // whole set is sent every time rather than diffs: the layout pass needs
    // all of it anyway, and a lost message must not leave a bar stranded.
    setPinned(ids) {
        const next = Array.isArray(ids) ? ids.map(String) : [];
        const before = Array.isArray(window.__stepPinnedIds) ? window.__stepPinnedIds : [];
        if (before.length === next.length && before.every((id, i) => id === next[i])) return;
        window.__stepPinnedIds = next;
        // Only a page that draws the other gutter cares; everywhere else this
        // is a no-op re-injection, which changes nothing (the bars' signatures
        // are unchanged).
        if (window.__stepPinnedRight !== true) return;
        try { window.__stepInjectDots && window.__stepInjectDots(); } catch (e) {}
    }

    barState(state) {
        if (!state || typeof state.seq !== "number") return;
        if (typeof window.__stepBarStateSeq === "number"
            && state.seq < window.__stepBarStateSeq) return;
        window.__stepBarStateSeq = state.seq;
        try { if (window.__stepHoldBars) window.__stepHoldBars(state.hold || {}); } catch (e) {}
        try {
            if (window.__stepHighlight) {
                const entries = Array.isArray(state.lit)
                    ? state.lit
                    : (state.id ? [{ id: state.id, page: state.page || "" }] : []);
                window.__stepHighlight(entries);
            }
        } catch (e) {}
    }

    laneOf(page) {
        if (!Array.isArray(window.__stepPanels)) return null;
        const pn = window.__stepPanels.filter(p => p.page === (page || ""))[0];
        if (!pn || !pn.cont) return null;
        return pn.cont.querySelector('.step-note-bar[data-note="__STEPOVF__"]');
    }

    barAt(x, y) {
        const hits = document.elementsFromPoint(x, y)
            .filter(el => el.classList && el.classList.contains("step-note-bar"));
        let b = hits.length ? hits[0] : null;
        if (!b) {
            // Geometric fallback. elementsFromPoint rounds the
            // point to whole pixels and skips the bars'
            // rounded corners, so a pointer resting on the very
            // left edge of a 4px bar can miss it — while
            // :hover and mouseenter (exact, fractional hit
            // testing) both fire. The bar widens and the text
            // highlights, but no popover opens and clicking it
            // pins nothing. Match against the rects instead,
            // with a small tolerance for that same edge.
            let bestD = Infinity;
            document.querySelectorAll(".step-note-bar").forEach(el => {
                const r = el.getBoundingClientRect();
                if (!r.width || !r.height) return;
                const pad = 2;
                if (x < r.left - pad || x > r.right + pad || y < r.top - pad || y > r.bottom + pad) return;
                const dx = Math.max(r.left - x, 0, x - r.right);
                const dy = Math.max(r.top - y, 0, y - r.bottom);
                const d = dx * dx + dy * dy;
                if (d < bestD) { bestD = d; b = el; }
            });
        }
        if (!b) return null;
        if (b.dataset.note === "__STEPOVF__") {
            // The grey lane stands for every note that reaches
            // past this page; the host renders them as a list.
            const pn = b.__panel;
            return {
                id: "__STEPOVF__",
                overflow: true,
                list: pn ? pn.list : (window.__stepOverflowList || []),
                page: pn ? pn.page : "",
                panel: pn ? pn.page : "",
                // The lane element itself. Every highlight of
                // a lane must use the lane the pointer is on,
                // never a document-wide lookup (two columns
                // each have one, and the first found belongs
                // to the other passage).
                laneEl: b,
                el: b,
                // Where the pointer was, in this page's own viewport. The
                // host puts the popover in the half of the page the pointer
                // is NOT in, so it never covers the text being read.
                py: y
            };
        }
        return {
            id: b.dataset.note || "",
            ref: b.dataset.ref || "",
            path: b.dataset.path || "",
            typed: b.dataset.typed === "1",
            // Several sections of one note sharing these verses: the host
            // steps through them on click instead of opening a second bar.
            stack: b.dataset.stack ? JSON.parse(b.dataset.stack) : null,
            page: b.__page || "",
            // The bar element itself: the hover hooks arm it for
            // widening, so a widen can only ever accompany a reported hit.
            el: b,
            // This bar's own panel lane, for lighting when
            // the bar's note lives in that lane.
            ovfEl: window.__stepLaneOf ? window.__stepLaneOf(b.__page || "") : null,
            laneParent: !!window.__stepInLane && window.__stepInLane(b.dataset.note, b.__page || ""),
            // True when this bar also stands in the grey
            // lane, so the host can widen it for hovers and
            // pins that never go through the list.
            ovf: window.__stepInLane ? window.__stepInLane(b.dataset.note, b.__page || "") : false,
            // Where the pointer was, in this page's own viewport. The host
            // places the popover in the half of the page the pointer is not
            // in, so it never sits over the verses being read.
            py: y
        };
    }

    installHoverHooks() {
        // Listeners are attached to document/window, so they outlive this
        // instance. Every re-mount (navigation, refresh, page watch) would
        // otherwise add another set: two listeners mean two
        // __STEPBARCLICK__ messages per click, and the host treats the
        // second identical click as "unpin and close" — the popover opened
        // and vanished in the same instant. Attach once, keep the original
        // set; it resolves every call through window.__stepDOM, so it always
        // reaches the current instance.
        if (window.__stepBarHoverHook) return;
        window.__stepBarHoverHook = true;
        let lastHover = null;
        document.addEventListener("mousemove", (e) => {
            // A button held is a selection being made: no bar may arm,
            // widen or report while the reader drags through the text.
            if (e.buttons & 1) return;
            const hit = window.__stepBarAt
                ? window.__stepBarAt(e.clientX, e.clientY) : null;
            // Widening is armed here, from the same hit that is reported to
            // the host, so a bar can only widen when a note is about to open
            // for it. CSS :hover used to do this and disagreed with the hit
            // test at a bar's edges: brush one and it grew with no note.
            try {
                const armEl = (hit && (hit.typed || hit.overflow)) ? (hit.el || null) : null;
                document.querySelectorAll(".step-note-bar[data-armed='1']").forEach(el => {
                    if (el !== armEl) el.removeAttribute("data-armed");
                });
                if (armEl) armEl.setAttribute("data-armed", "1");
            } catch (e) {}
            // A child of the grey lane widens it locally as
            // well: the host round trip is not needed for a
            // highlight that lives entirely in this page.
            try {
                // Each column has its own lane. Light only the
                // lane of the bar under the pointer, resolved
                // through that bar's own panel; then clear every
                // other lane so a highlight can never linger on
                // the opposite column after the pointer moves.
                let lane = null;
                if (hit && (hit.id === "__STEPOVF__")) lane = hit.laneEl || null;
                else if (hit && hit.laneParent) lane = hit.ovfEl || null;
                document.querySelectorAll('.step-note-bar[data-lane-hover="1"]').forEach(el => {
                    if (el !== lane) el.removeAttribute("data-lane-hover");
                });
                if (lane) {
                    if (hit && (hit.id === "__STEPOVF__" || hit.laneParent)) lane.setAttribute("data-lane-hover", "1");
                    else lane.removeAttribute("data-lane-hover");
                }
            } catch (e) {}
            // Keyed by page as well as id: each panel has its
            // own grey lane with the same id, and moving
            // between them must still be reported.
            const key = hit ? (hit.id + "|" + (hit.page || "")) : "";
            if (key === lastHover) return; // only report changes
            lastHover = key;
            console.log("__STEPBAR__" + JSON.stringify(hit));
        }, { passive: true });
        // Cursor leaving the page entirely never fires a
        // mousemove, so report the exit explicitly.
        const reportLeave = () => {
            // The pointer has left the page: nothing can still be hovered,
            // so nothing may stay widened.
            document.querySelectorAll(".step-note-bar[data-armed='1']").forEach(el =>
                el.removeAttribute("data-armed"));
            if (!lastHover) return;
            lastHover = null;
            console.log("__STEPBAR__null");
        };
        document.addEventListener("mouseleave", reportLeave, { passive: true });
        window.addEventListener("mouseout", (e) => {
            if (!e.relatedTarget) reportLeave();
        }, { passive: true });
        // Clicking a bar pins the popover (host-side)
        document.addEventListener("click", (e) => {
            const hit = window.__stepBarAt
                ? window.__stepBarAt(e.clientX, e.clientY) : null;
            console.log("__STEPBARCLICK__" + JSON.stringify(hit));
        }, { passive: true });
    }

    installObserver() {
        const getTargets = () => [document.body];

        if (!window.__stepDotObserver) {
            let pending = null;
            const run = () => {
                clearTimeout(pending);
                pending = setTimeout(() => {
                    try {
                        if (!window.__stepInjectDots) return;
                        if (window.__stepDotObserver) window.__stepDotObserver.disconnect();
                        let n;
                        try { n = window.__stepInjectDots(); }
                        finally { if (window.__stepDotObserve) window.__stepDotObserve(); }
                        // A DOM swap that moved us to a new
                        // passage still needs a host re-scan:
                        // the note index comes from the vault.
                        try { if (window.__stepNotifyPage) window.__stepNotifyPage(); } catch (e) {}
                    } catch (e) {
                        console.log("[step-dots] OBS ERR " + (e && e.message ? e.message.slice(0, 80) : e));
                    }
                }, 300);
            };
            // Re-measure bars when layout changes: bars are absolutely
            // positioned, so their tops/heights go stale when text rewraps
            // (window resize, fonts loading, scrollbar appearing).
            if (!window.__stepBarResizeHooked) {
                window.__stepBarResizeHooked = true;
                const remeasure = () => {
                    try {
                        document.querySelectorAll(".step-note-bar").forEach(b => b.remove());
                        if (window.__stepInjectDots) window.__stepInjectDots();
                    } catch (e) {
                        console.log("[step-dots] RESIZE ERR " + (e && e.message ? e.message.slice(0, 80) : e));
                    }
                };
                let rt;
                const debounced = () => { clearTimeout(rt); rt = setTimeout(remeasure, 200); };
                window.addEventListener("resize", debounced);
                // Watch the passage container itself: pane resizes, scrollbar
                // changes and rewraps all change its size without a window event.
                if (window.ResizeObserver) {
                    // Every passage panel, not just the first: a
                    // second column opened from a footnote resizes
                    // without a window event and its bars go stale.
                    const hookCont = () => {
                        const cs = Array.from(document.querySelectorAll(".passageContentHolder"));
                        if (!cs.length) cs.push(document.body);
                        const key = cs.join(",");
                        if (window.__stepBarRO && window.__stepBarRO._key === key) return;
                        if (window.__stepBarRO) window.__stepBarRO.disconnect();
                        window.__stepBarRO = new ResizeObserver(debounced);
                        window.__stepBarRO._key = key;
                        cs.forEach(c => window.__stepBarRO.observe(c));
                    };
                    hookCont();
                    setTimeout(hookCont, 1500);
                }
                // Fonts finish loading after first paint and rewrap text;
                // re-measure once they do, plus one late safety pass.
                if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => setTimeout(remeasure, 100));
                setTimeout(remeasure, 1200);
            }
            const obs = new MutationObserver(run);
            window.__stepDotObserver = obs;
            window.__stepDotObserve = () => {
                try { obs.disconnect(); } catch (e) {}
                getTargets().forEach(t => obs.observe(t, { childList: true, subtree: true }));
                obs.__root = document.body;
            };
            window.__stepDotObserve();
        }
    }

    installPageWatch() {
        try {
        const pageKey = () => location.href
            + "|" + document.querySelectorAll(".passageContentHolder").length
            + "|" + document.querySelectorAll(".verse").length;
        if (typeof window.__stepLastPageKey !== "string") {
            window.__stepLastPageKey = pageKey();
        }
        window.__stepNotifyPage = () => {
            let k;
            try {
                if (!document.querySelectorAll(".verse").length) return;
                k = pageKey();
            } catch (e) { return; }
            if (k === window.__stepLastPageKey) return;
            window.__stepLastPageKey = k;
            try { console.log("__STEPPAGE__"); } catch (e) {}
        };
        if (!window.__stepPageWatchHooked) {
            window.__stepPageWatchHooked = true;
            const fire = () => setTimeout(() => {
                try { window.__stepNotifyPage && window.__stepNotifyPage(); } catch (e) {}
            }, 500);
            window.addEventListener("hashchange", fire);
            window.addEventListener("popstate", fire);
            try {
                ["pushState", "replaceState"].forEach((n) => {
                    const orig = history[n];
                    if (!orig || orig.__stepWrapped) return;
                    const w = function (...a) { const r = orig.apply(this, a); fire(); return r; };
                    w.__stepWrapped = true;
                    history[n] = w;
                });
            } catch (e) {}
            setInterval(() => {
                try {
                    if (window.__stepDotObserver && window.__stepDotObserver.__root !== document.body) {
                        window.__stepDotObserve && window.__stepDotObserve();
                    }
                    window.__stepNotifyPage && window.__stepNotifyPage();
                } catch (e) {}
            }, 1500);
        }
        } catch (e) {
            window.__stepLastPageWatchError = e && e.message ? e.message : String(e);
        }
    }
}
class StepInterfaceObsidian {
    constructor(plugin, webviewEl) {
        this.plugin = plugin;
        this.webviewEl = webviewEl;
        this._barWebview = webviewEl;
        this._barHoverTimer = null;
        // Two slots so a pinned note and a hover note can coexist: the hover
        // box stacks above the pinned one.
        this._pinnedPop = null;
        this._hoverPop = null;
        this._barPinned = false;
        // Kills the note pinned from a Wider References row, for the list that
        // is currently open. Set by openOverflowPopover; the row note lives in
        // that list's closure, not in this one.
        this._adjKillPinned = null;
        // Popover styling (header + body), theme-aware via Obsidian variables.
        {
            // Reuse the node if a previous load left one behind, but always
            // rewrite its text: a stale stylesheet from an older build is how
            // the box ended up with no background at all.
            let st = document.getElementById("step-bar-popover-style");
            if (!st) {
                st = document.createElement("style");
                st.id = "step-bar-popover-style";
                document.head.appendChild(st);
            }
            st.textContent = [
                // The box used to be Obsidian's HoverPopover, which supplied the
                // theme surface. Now it's our own div, so we draw it ourselves.
                ".step-bar-popover { width: max-content; max-width: 560px; min-width: 240px; max-height: 30vh; overflow: hidden; font-size: 13px;" +
                "  background: var(--background-primary); color: var(--text-normal);" +
                "  border: 1px solid var(--background-modifier-border); border-radius: var(--radius-m, 8px);" +
                "  box-shadow: 0 4px 18px rgba(0,0,0,0.28); }",
                ".step-bar-popover .step-bar-popover-header {",
                "  position: relative; display: flex; flex-direction: column; gap: 1px;",
                "  padding: 8px 44px 6px 12px; margin-bottom: 0; flex: 0 0 auto; border-bottom: 1px solid var(--background-modifier-border); }",
                ".step-bar-popover .step-bar-popover-title {",
                "  font-weight: 700; font-size: 15px; font-family: var(--font-interface); color: var(--text-normal); }",
                ".step-bar-popover .step-bar-popover-ref {",
                "  font-size: 12px; font-family: var(--font-interface); color: var(--text-muted); }",
                ".step-bar-popover .step-bar-popover-buttons {",
                "  position: absolute; top: 6px; right: 6px; display: flex; gap: 4px; }",
                ".step-bar-popover .step-bar-popover-buttons-hidden { display: none; }",
                ".step-bar-popover .step-bar-popover-btn {",
                "  background: transparent; border: none; box-shadow: none; padding: 0; cursor: pointer;",
                "  width: 26px; height: 26px; border-radius: 50%; display: flex; align-items: center; justify-content: center; }",
                ".step-bar-popover .step-bar-popover-btn:hover { background: rgba(255,255,255,0.25); }",
                ".step-bar-popover .step-bar-popover-btn svg { width: 16px; height: 16px; }",
                ".step-bar-popover .step-bar-popover-body { padding: 8px 14px 10px 14px; flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; }",
            ].join("\n");
        }

        const dispose = (entry) => {
            if (!entry) return;
            if (this._ovfList && this._ovfList.body === entry.body) this._ovfList = null;
            const pop = entry.pop;
            // Only a hover close is cancelled by a hover teardown. Clearing it
            // when a pinned box closes threw away a hover note's already-
            // scheduled removal, so the note sat there until the next pointer
            // event — the delay that showed up right after closing a pin.
            if (!entry.pinned) clearTimeout(this._hoverCloseTimer);
            this._barDragging = false;
            // The flag describes the hover note's own body. Once a box is torn
            // down it can never be a true statement, whoever owned it, and a
            // stuck `true` made pointerOverHoverPop() keep every later hover
            // note alive.
            this._pointerInPopover = false;
            // Drop the slot first, then sync: the bar narrows on the same tick
            // the popover is torn down.
            // A row-owned note has nothing left to belong to.
            if (entry._xGuard) { try { document.removeEventListener("pointerdown", entry._xGuard, true); } catch (e) {} entry._xGuard = null; }
            if (entry._docWheel) { try { document.removeEventListener("wheel", entry._docWheel, true); } catch (e) {} entry._docWheel = null; }
            try { if (entry.adjChild) entry.adjChild(); } catch (e) {}
            // The stretched title bar belongs to this note, not to the list:
            // it goes when the note goes, and the list's bookkeeping is cleared.
            if (entry._adjBar) {
                const b = entry._adjBar;
                entry._adjBar = null;
                try { b.style.opacity = "0"; } catch (e) {}
                window.setTimeout(() => { try { b.remove(); } catch (e) {} }, 140);
                if (entry._adjSlot === "pinned") {
                    if (this._adjPinned && this._adjPinned.note === entry) this._adjPinned = null;
                } else {
                    if (this._adjHover && this._adjHover.note === entry) this._adjHover = null;
                }
            }
            // The enter/leave flag belongs to that one popover. Once it is
            // torn down the pointer cannot be inside it, but no mouseleave
            // ever fires for an element removed under a stationary cursor, so
            // the flag survived. Pinning disposes the hover note (the pointer
            // is inside it — that is where the pin button was), so the flag
            // stayed true for good: with no host pointer moves over the page,
            // pointerOverHoverPop() had no geometry to fall back on and held
            // every later hover note open until the user clicked or left the
            // window. That is the "only after I pin something" bug.
            if (this._hoverPop === entry) this._pointerInPopover = false;
            if (entry.pinned) {
                if (this._pinnedPop === entry) this._pinnedPop = null;
                this._barPinned = false;
                // Closing a pinned box with its X is host-side: the guest never
                // sees the pointer leave the bar, so the last hit it reported
                // would stay "current" and hold the next hover note open until
                // the pointer re-entered the page. Closing by clicking the bar
                // already clears it; this makes every close path do the same.
                this._lastBarHit = null;
                // The X is host-side: the guest never reports the pointer
                // leaving the lane, so a lane hover would otherwise stay lit
                // and wide until the pointer re-entered the page.
                this._barHitOvf = false;
                this._barHitOvfPage = "";
            } else if (this._hoverPop === entry) this._hoverPop = null;
            try { (entry.hide || pop.hide.bind(pop))(); } catch (e) { try { pop.hide(); } catch (e2) {} }
            // Narrow the bars in the same tick the popover goes away.
            this._syncBarHold();
            // A closing box does NOT put its bar back: the mark the pin made
            // outlives the box, which is the whole point — the reader closes
            // the note and its bar stays on the right, read.
            // The lit passage follows the bar that lit it, on this same tick.
            this._restoreHighlight();
            if (entry.anchorEl && entry.anchorEl.parentNode) entry.anchorEl.remove();
            if (!entry.pinned) {
                // No fade-out: a hover note goes the instant the bar is left.
                try { if (entry.body) { entry.body.style.display = "none"; entry.body.remove(); } } catch (e) {}
            }
            if (entry.pinned) {
                // A hover note can be open when the pin goes. Nothing will
                // re-evaluate it until the pointer moves, so check now.
                this._scheduleHoverClose();
                // The X lives in the host document: the click took focus off
                // the page, so hover reports from the guest would stall until
                // the next click inside it. Give focus back straight away.
                this._focusPage();
            }
        };
        // Which note bars are marked read — pinned, and so drawn in the
        // right-hand gutter. The marks accumulate: pinning a second bar does
        // not take the first one's mark away, so a passage read straight
        // through leaves a stack of bars on the right. A mark only comes off
        // when that bar is clicked again (or the note goes away), never when
        // its box is merely closed.
        //
        // Only the pin, never a hover: a hover is a glance at a bar under the
        // pointer, not a note the reader has been into.
        this._pinnedBarIds = () => {
            const set = this._barReadIds();
            return Array.from(set);
        };
        // The marks live on the plugin, not here: a second pane, or a page
        // built after this one, must be told about every bar already read.
        this._barReadIds = () => {
            if (!(this.plugin._barReadIds instanceof Set)) {
                this.plugin._barReadIds = new Set(this.plugin._barReadIds || []);
            }
            return this.plugin._barReadIds;
        };
        // Mark a bar read (pinned) or drop the mark (the bar clicked again).
        // Ids are all the page needs, and it only has one gutter per id, so
        // the set is deliberately not per-page.
        this._setBarRead = (id, on) => {
            if (!id || id === "__STEPOVF__") return;
            const set = this._barReadIds();
            if (set.has(id) === !!on) return;
            if (on) set.add(id);
            else set.delete(id);
            this._syncPinnedBars();
        };
        // The page is told the whole set every time, not a diff: a lost
        // message must not leave a bar stranded in the wrong gutter.
        this._syncPinnedBars = () => {
            const ids = this._pinnedBarIds();            // Kept on the plugin so a page can be told as it is built, not
            // only when the pin changes.
            this.plugin._pinnedBarIds = ids;
            const wv = this._barWebview;
            if (!wv || !wv.executeJavaScript) return;
            try {
                wv.executeJavaScript(`window.__stepSetPinned && window.__stepSetPinned(${JSON.stringify(ids)})`).catch(() => {});
            } catch (e) {}
        };
        // Keep the guest's widened bars in step with the open popovers.
        this._syncBarHold = () => {
            // Per panel: a note open in one column must never widen a bar in
            // the other, and the two grey lanes are separate lanes.
            const byPage = new Map();
            const add = (id, page) => {
                if (!id) return;
                page = page || "";
                if (!byPage.has(page)) byPage.set(page, []);
                const ids = byPage.get(page);
                if (ids.indexOf(id) < 0) ids.push(id);
                // A crosslink's section bar stays widened with it.
                const td = this.plugin._noteDotsCache && this.plugin._noteDotsCache.typedData;
                const p = td && td.contentOf && td.contentOf[id] && td.contentOf[id].parentId;
                if (p && ids.indexOf(p) < 0) ids.push(p);
            };
            const pageOf = (entry) => (entry && entry.page) || "";
            if (this._pinnedPop) add(this._pinnedPop.id, pageOf(this._pinnedPop));
            if (this._hoverPop) add(this._hoverPop.id, pageOf(this._hoverPop));
            // A note opened from the Wider References list lives in the list's
            // own slots, not in the hover/pinned ones, so it has to be added
            // separately or its bar (and the lane it belongs to) never widen.
            if (this._adjPinned && this._adjPinned.note) add(this._adjPinned.note.id, pageOf(this._adjPinned));
            if (this._adjHover && this._adjHover.note) add(this._adjHover.note.id, pageOf(this._adjHover));
            // The grey lane stands for its whole list, so it stays wide while
            // any note in that list is open — including a crosslink inside one
            // of those notes, whose id only reaches the note through
            // parentId above.
            if (this._barHitOvf) add("__STEPOVF__", this._barHitOvfPage || "");
            if (this._pinnedPop && this._pinnedPop.ovf) add("__STEPOVF__", pageOf(this._pinnedPop));
            if (this._hoverPop && this._hoverPop.ovf) add("__STEPOVF__", pageOf(this._hoverPop));
            const ovf = this._ovfList;
            if (ovf && ovf.ids && ovf.ids.length) {
                byPage.forEach((ids, page) => {
                    if (page !== (ovf.page || "")) return;
                    for (const id of ids.slice()) {
                        if (ovf.ids.indexOf(id) >= 0) { add("__STEPOVF__", page); break; }
                    }
                });
            }
            const wv = this._barWebview;
            if (!wv || !wv.executeJavaScript) return;
            const payload = {};
            byPage.forEach((ids, page) => { payload[page] = ids; });
            // One message carries both halves of the hover: which bars widen
            // and which passage is lit. Two separate fire-and-forget calls
            // could land out of order after a pin, leaving bars wide or text
            // lit with nothing open.
            const lit = this._litEntries();
            this._highlightPage = lit.length ? lit[0].page : "";
            const state = {
                seq: ++this._barStateSeq,
                hold: payload,
                // The list the guest underlines. id/page kept as the first
                // entry for any older reader.
                lit: lit,
                id: lit.length ? lit[0].id : "",
                page: lit.length ? lit[0].page : ""
            };
            try {
                wv.executeJavaScript(`window.__stepBarState && window.__stepBarState(${JSON.stringify(state)})`).catch(() => {});
            } catch (e) {}
        };
        const closeHover = () => dispose(this._hoverPop);
        const closePinned = () => dispose(this._pinnedPop);
        // Hand focus back to the page. Clicking any of our own chrome (an X,
        // a title bar, the list header) moves focus to the host document, and
        // while the webview is unfocused the guest stops reporting bar hovers
        // until the user clicks back into the page — which looked exactly like
        // "hover notes stop closing after I use the X".
        this._focusPage = () => {
            const wv = this._barWebview;
            if (!wv) return;
            try { if (wv.focus) wv.focus(); } catch (e) {}
            try { wv.executeJavaScript("try{window.focus()}catch(e){}").catch(() => {}); } catch (e) {}
        };
        const closePopover = () => { closeHover(); closePinned(); };
        this._closeBarPopover = closePopover;
        this._closeHoverPopover = closeHover;
        this._closePinnedPopover = closePinned;
        // Only ONE popover may be pinned at a time: a note (anchored or a
        // crosslink's), the Wider References list, or a note opened from one
        // of its rows (which brings its list with it).
        //
        // Pinning lives in three separate slots — `_pinnedPop`, `_adjPinned`
        // and `_ovfList` — and each pinning path only knew about its own, so a
        // bar note and a row note could both be pinned. The newer box paints
        // above the older one, and a row note's stretched title bar spans the
        // older box's top edge, X and all: the first one could not be closed
        // at all.
        //
        // `keep` names the slot being pinned; every other pinned box is
        // retired. "adj" keeps the list too, because the row note is its child
        // and its title bar is the stretched row.
        this._retirePins = (keep) => {
            // A pinned Wider References list lives in `_pinnedPop` as well as in
            // `_ovfList`, so it must be recognised there: pinning one of its own
            // rows keeps the list ("adj"), and disposing that slot blindly tore
            // the popout down the moment a row was pinned. The list is retired
            // through `closeAll` below, which knows it is a list.
            if (keep !== "note" && this._pinnedPop && !this._pinnedPop.isOverflowList) {
                try { dispose(this._pinnedPop); } catch (e) {}
            }
            if (keep !== "adj") {
                if (this._adjPinned && this._adjKillPinned) {
                    try { this._adjKillPinned(); } catch (e) {}
                }
                // A row note also sits in `_pinnedPop`; dispose() clears the
                // list's own slot, but only the list can tear down its
                // stretched bar, so ask it as well.
                if (this._adjPinned) this._adjPinned = null;
            }
            if (keep !== "list" && keep !== "adj"
                && this._ovfList && this._ovfList.pinned) {
                try { this._ovfList.closeAll(); } catch (e) {}
            }
        };
        this._barOpenTimer = null;

        // Moving between a bar and its popover crosses a gap, and the popover
        // sits outside the webview (so the guest reports "no bar"). Close a
        // hover note only after a short grace period, and never while the
        // pointer is actually over the popover.
        this._lastBarHit = null;
        // Whether the bar under the pointer also stands in the grey lane.
        this._barHitOvf = false;
        this._barDragging = false;
        this._pointerInPopover = false;
        this._lastPointer = null;
        // True while the pointer is known to be over the guest page rather
        // than over our own chrome. A bar report can only come from inside the
        // webview, so it sets this; any host mousemove clears it.
        this._inGuestPage = false;
        this.plugin.registerDomEvent(document, "mousemove", (e) => {
            this._lastPointer = { x: e.clientX, y: e.clientY };
            // A host mousemove means the pointer is over host DOM, never over
            // the page's content.
            this._inGuestPage = false;
            // Bar hits are only reported from inside the webview. Once the
            // pointer moves onto one of our own popovers or bars the reports
            // stop, so the last hit would otherwise stay "current" and keep a
            // hover note alive for as long as the pointer stayed there.
            const t = e.target;
            if (t && t.closest && t.closest(".step-bar-popover, .step-adj-bar")) {
                if (this._lastBarHit) {
                    this._lastBarHit = null;
                    // Leaving the bar for our own chrome lights nothing, and
                    // the guest cannot tell us (it never sees host events), so
                    // push the unlit state from here.
                    this._syncBarHold();
                }
            }
        }, { passive: true, capture: true });
        // True when the tracked pointer sits inside the open hover popover.
        // Geometry is used instead of enter/leave flags: a flag can stay stuck
        // when the element is removed or re-rendered under the cursor, which
        // made notes linger for seconds.
        const pointerOverHoverPop = () => {
            if (!this._hoverPop) return false;
            const own = this._hoverPop.body;
            if (!own || !own.isConnected) return false;
            // A report from the guest proves the pointer is over the page, so
            // it cannot be over the note. Without this, the note's enter/leave
            // flag was authoritative whenever a guest report arrived (guest
            // reports null _lastPointer), and that flag can stay stuck: the
            // pointer leaving the note into the webview fires no mouseleave in
            // the host, because events over the guest never reach it. One stuck
            // `true` then kept every later hover note open forever — the
            // "after I pin something and close it with the X" bug.
            if (this._inGuestPage) return false;
            const c = own;
            const p = this._lastPointer;
            if (!p) return this._pointerInPopover;
            try {
                const stack = document.elementsFromPoint(p.x, p.y) || [];
                for (const el of stack) {
                    if (el === c || (c.contains && c.contains(el))) return true;
                    // Nothing of ours sits above the hover note except other
                    // popovers and stretched title bars — anything else (the
                    // webview, page chrome) means the pointer is off the note.
                    if (el.closest && el.closest(".step-bar-popover, .step-adj-bar, .step-overflow-list")) return false;
                    break;
                }
            } catch (e) {}
            const r = c.getBoundingClientRect();
            return p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
        };

        this._barStateSeq = 0;
        // What the guest should leave underlined. A hovered bar comes first.
        // A pinned note keeps its passage underlined too — "pinned" means "I
        // am working on this", so the text stays marked while the pointer
        // goes elsewhere; that is the one exception to "highlighting follows
        // the pointer". A hovered bar and a pinned note can both be lit, so
        // this is a list, deduped by id+page.
        // A note whose range runs past the page reports ovf:true, but it is
        // still a note with a bar and verses of its own — so it stays in the
        // lit list. Only the synthetic lane id is skipped, since it names no
        // note and would underline nothing.
        const litBar = (entry) => (entry && entry.id && entry.id !== "__STEPOVF__")
            ? { id: entry.id, page: entry.page || "" }
            : null;
        this._litEntries = () => {
            const out = [];
            const push = (e) => {
                if (!e || !e.id) return;
                const page = e.page || "";
                const range = e.range || "";
                if (out.some(x => x.id === e.id && x.page === page && (x.range || "") === range)) return;
                out.push(range ? { id: e.id, page, range } : { id: e.id, page });
            };
            // A Wider References row is a bar too, and it lives in host chrome,
            // so it is checked before the in-page test below.
            if (this._adjHover && this._adjHover.note) {
                push({ id: this._adjHover.note.id, page: this._adjHover.note.page || this._adjHover.page || "" });
            }
            // Over our own chrome (popover, stretched bar) the pointer is no
            // longer over the page, so the bar it left is not lit.
            if (this._inGuestPage) push(litBar(this._lastBarHit));
            // Pinned notes stay underlined.
            push(litBar(this._pinnedPop));
            if (this._adjPinned && this._adjPinned.note) {
                push({ id: this._adjPinned.note.id, page: this._adjPinned.note.page || this._adjPinned.page || "" });
            }
            return out;
        };
        // Kept for the call sites that only mean "make the page match what is
        // open": widening and highlighting travel together, so this is the
        // same push.
        this._restoreHighlight = () => this._syncBarHold();

        // A hover note lives only while the pointer is on its bar or on the
        // note itself. No timer: if neither is true, it goes now.
        this._scheduleHoverClose = () => {
            clearTimeout(this._hoverCloseTimer);
            // An adjacent (wider-references row) note owns its own lifetime
            // through its own enter/leave flags and timer. It is NOT a reason
            // to keep an ordinary hover note alive: when a row hover got stuck
            // after a pin, this guard made every later hover note immortal, and
            // the only escape was a click or leaving the window — which is
            // exactly how the "delay after pinning" bug behaved.
            if (this._lastBarHit && this._inGuestPage) return;
            if (pointerOverHoverPop()) return;
            closeHover();
            this._restoreHighlight();
        };

        // Called from the webview's ipc-message listener. A null hit means the
        // pointer is over no bar: close any open popover. A typed hit opens a
        // popover after a short hover delay (later messages cancel the timer).
        // A bar can stand for several sections of one note on the same
        // verses. Hover and click both resolve through the same remembered
        // position, so the popover doesn't flicker back to the first section
        // as soon as the pointer moves.
        this._resolveStack = (hit) => {
            if (!hit || !Array.isArray(hit.stack) || hit.stack.length < 2) return hit;
            const key = hit.stack.join("|");
            this._stackIdx = this._stackIdx || {};
            let i = this._stackIdx[key] || 0;
            // A remembered position can outlive the section it named (a section
            // deleted, the list rewritten). Falling off the end would step to
            // nothing, so start again from the first.
            if (!Number.isInteger(i) || i < 0 || i >= hit.stack.length) i = 0;
            return Object.assign({}, hit, {
                id: hit.stack[i] || hit.id,
                stackPos: i,
                stackCount: hit.stack.length,
                stackKey: key
            });
        };

        // Advance to the next section sharing this bar's verses.
        this._cycleStack = (hit) => {
            if (!hit || !hit.stackKey || !hit.stack) return hit;
            this._stackIdx = this._stackIdx || {};
            const i = ((this._stackIdx[hit.stackKey] || 0) + 1) % hit.stack.length;
            this._stackIdx[hit.stackKey] = i;
            return Object.assign({}, hit, {
                id: hit.stack[i],
                stackPos: i,
                stackCount: hit.stack.length
            });
        };

        this.handleBarHoverMessage = (webviewEl, hit) => {
            hit = this._resolveStack(hit);
            this._barWebview = webviewEl;
            // Any report at all came from inside the webview, so the pointer is
            // over the page and not over one of our popovers.
            this._inGuestPage = true;
            // Attach the focus safety net once per webview element. Coming back
            // into the page is the moment any state left behind by our own
            // chrome can be corrected, whatever caused it.
            if (!webviewEl.__stepFocusHook) {
                webviewEl.__stepFocusHook = true;
                try {
                    webviewEl.addEventListener("focus", () => {
                        this._lastBarHit = null;
                        this._pointerInPopover = false;
                        this._syncBarHold();
                        this._scheduleHoverClose();
                    });
                } catch (e) {}
            }
            // A report can only come from inside the webview, so the pointer is
            // no longer over host chrome. The tracked host position is stale
            // from wherever the pointer last sat in the plugin UI (typically the
            // pin's X button), and pointerOverHoverPop() testing that old point
            // kept a hover note alive for as long as its rectangle happened to
            // cover it — which read as a multi-second delay after closing a
            // pinned note with X. Over the page, only the popover enter/leave
            // flag is trustworthy.
            this._lastPointer = null;
            // Mid-drag the guest still reports whatever bar the box happens to
            // sit over; rebuilding or closing popovers then would move the box
            // out from under the pointer and kill the drag.
            if (this._barDragging) return;
            // Push highlight state into the guest: the verses stay lit while
            // the mouse is on the bar OR on the popover (guest can't see the
            // popover, the host bridges it).
            if (!hit || (!hit.typed && !hit.overflow)) {
                // Cancel any pending open: a timer that fires after the pointer
                // has left would pop a note up with no bar hovered under it.
                clearTimeout(this._barOpenTimer);
                this._lastBarHit = null;
                this._barHitOvf = false;
                this._barHitOvfPage = "";
                this._syncBarHold();
                // Unlight on this tick, before any close timer runs.
                this._restoreHighlight();
                // Unlight and thin on this tick. openBarPopover is opened
                // synchronously above, so a hover note the pointer is still on
                // is kept by pointerOverHoverPop(); anything else is stale.
                this._scheduleHoverClose();
                return;
            }
            this._lastBarHit = hit;
            this._barHitOvf = !!hit.ovf;
            this._barHitOvfPage = hit.page || "";
            // Widens and lights together, on this tick.
            this._syncBarHold();
            clearTimeout(this._hoverCloseTimer);
            // A pinned list for this page already stands for the lane. Hovering
            // the lane must not build a second one beside it: the new list
            // would take over `_ovfList`, stranding the pinned list on screen
            // and leaving nothing that closes it (the lane click then saw an
            // unpinned list and made a third).
            if (hit.overflow && this._ovfList && this._ovfList.pinned
                && this._ovfList.page === (hit.page || "")) {
                closeHover();
                return;
            }
            // Already showing this bar (pinned or hovering): nothing to do.
            // The lane id is the same in every panel, so compare its page too —
            // otherwise panel two's lane would look like panel one's.
            // Pages are compared for every bar, not just the lane: one note can
            // have a bar in each panel, and hovering the second column's must
            // not be mistaken for the note already open from the first.
            const sameBar = (a) => a && a.id === hit.id
                && (a.page || "") === (hit.page || "");
            if (sameBar(this._pinnedPop)) { closeHover(); return; }
            if (sameBar(this._hoverPop)) return;
            clearTimeout(this._barOpenTimer);
            // Open on this tick: the widened bar, the lit text and the note
            // are one event. A delayed open meant a bar could be left wide
            // with no note, or a note could arrive after the pointer had gone.
            this._barOpenTimer = null;
            this.openBarPopover(webviewEl, hit, false);
        };

        // Click on a bar: pin the popover (stays put, movable, resizable)
        this.handleBarClickMessage = (webviewEl, hit) => {
            // A bar standing for several sections of one note steps to the
            // next section when clicked, rather than opening the same one.
            const stacked = this._resolveStack(hit);
            if (stacked && stacked.stackKey) {
                const before = stacked.id;
                // First click opens the section shown; further clicks on the
                // same bar step to the next one.
                const alreadyOpen = this._pinnedPop && this._pinnedPop.stackKey === stacked.stackKey;
                if (alreadyOpen) {
                    // Step through every section sharing these verses, then a
                    // final click closes the note like a second click on any
                    // ordinary bar would.
                    const i = this._stackIdx[stacked.stackKey] || 0;
                    if (i + 1 >= stacked.stack.length) {
                        this._stackIdx[stacked.stackKey] = 0;
                        closePinned();
                        closeHover();
                        return;
                    }
                }
                hit = alreadyOpen ? this._cycleStack(stacked) : stacked;
                hit = Object.assign({}, hit, { stackKey: stacked.stackKey });
                if (hit && hit.id !== before) {
                    closeHover();
                    if (this._pinnedPop && this._pinnedPop.id === before) closePinned();
                }
            }
            clearTimeout(this._barOpenTimer);
            // The hit is deliberately NOT cleared here. The pointer is still on
            // the bar at the moment of the click, so the text stays lit while
            // it remains there and goes out the instant the pointer moves onto
            // the popover or anywhere else in the page. Leaving a leftover hit
            // behind is what used to keep hover notes alive; that is now guarded
            // by _inGuestPage in _scheduleHoverClose and by the host mousemove
            // above, both of which can tell when the pointer left the page.
            if (!hit || (!hit.typed && !hit.overflow)) return;
            // Clicking the grey lane closes the list only if that list is
            // pinned — same as pressing its X. A hovered list is not closed:
            // the click pins it, as clicking any other bar would.
            if (hit.overflow && this._ovfList && this._ovfList.pinned
                && this._ovfList.page === (hit.page || "")) {
                try { this._ovfList.closeAll(); } catch (e) {}
                return;
            }
            if (this._pinnedPop && this._pinnedPop.id === hit.id) {
                // Second click on the same bar unpins and closes — and, since a
                // pin is what marked it read, drops the mark: the bar goes back
                // to the left gutter and is an ordinary bar again. This is the
                // only way a mark is removed short of the note going away, so
                // closing a box (its X, Escape, or another bar's pin) never
                // un-reads what has been read.
                this._setBarRead(hit.id, false);
                closePinned();
                closeHover();
                return;
            }
            // Pin replaces pin: whatever was pinned — a note, a note opened
            // from a Wider References row, or the list itself — gives way. (A
            // click on one of the list's own rows never comes through here, so
            // opening a note from the list still does not close the list
            // underneath it.)
            this._retirePins("none");
            this.openBarPopover(webviewEl, hit, true);
        };

        // Which end of the page a bar popover hangs from. A box always pools
        // in the half the pointer is NOT in: scanning bars in the top half of
        // the passage puts the note at the bottom, and the other way round, so
        // the note never covers the verses being read. The halves are the
        // page's own (the webview's), not the window's.
        //
        // Called again whenever the box's height settles, because a bottom-
        // anchored box has to be measured from its lower edge up.
        this._placeBarVert = (body, box, hit) => {
            if (!body || !body.isConnected || !box || !box.height) return;
            // A box the reader has dragged is theirs: leave it exactly there.
            if (body.dataset.stepUserMoved) return;
            const py = hit && typeof hit.py === "number" ? hit.py : null;
            if (py == null) return;
            const margin = 8;
            const h = body.offsetHeight || 0;
            const atBottom = py < box.height / 2;
            body.dataset.stepVsSide = atBottom ? "bottom" : "top";
            const top = atBottom
                ? Math.max(box.top, box.top + box.height - margin - h)
                : box.top + margin;
            body.style.top = Math.round(top) + "px";
        };

        // The overflow lane's popover: a scrollable list of title bars, one per
        // note that reaches outside the page. Clicking one opens that note
        // exactly as clicking its own bar would.
        this.openOverflowPopover = async (webviewEl, hit, pinned) => {
            const box = webviewEl.getBoundingClientRect();
            const td = this.plugin._noteDotsCache && this.plugin._noteDotsCache.typedData;
            const contentOf = (td && td.contentOf) || {};
            const ids = (hit.list || []).filter(id => contentOf[id]);
            // A page can only have one list. A hover on a lane that is already
            // pinned for this page keeps the pinned one; and pinning anywhere
            // retires whatever list was open before.
            if (!pinned && this._ovfList && this._ovfList.pinned
                && this._ovfList.page === (hit.page || "")) {
                this._syncBarHold();
                return;
            }
            if (pinned && this._ovfList) { try { this._ovfList.closeAll(); } catch (e) {} }
            closeHover();
            if (pinned) {
                // One pin at a time: a pinned note, or a note pinned from a
                // previous list's row, gives way to this list.
                this._retirePins("list");
                closePinned();
            }
            if (!ids.length) { this._syncBarHold(); return; }

            const anchorEl = document.createElement("div");
            anchorEl.style.cssText = "position:fixed;width:0;height:0;pointer-events:none;";
            anchorEl.style.left = (box.right - 8) + "px";
            anchorEl.style.top = (box.top + 8) + "px";
            document.body.appendChild(anchorEl);

            const body = document.createElement("div");
            const pop = {
                hoverEl: body,
                hide() { try { body.remove(); } catch (e) {} },
                position() {},
                show() {}
            };
            document.body.appendChild(body);
            body.addClass("step-bar-popover");
            // The list sits above the stretched bars it owns, so its single X
            // stays clickable once a row is pinned.
            // Hovered popovers outrank every pinned one; a pinned list still
            // sits above a pinned note.
            body.style.zIndex = pinned ? "1000014" : "1000034";
            body.style.position = "fixed";
            body.style.left = (box.right - 8) + "px";
            body.style.top = (box.top + 8) + "px";
            body.style.right = "auto";
            body.style.bottom = "auto";
            body.style.transform = "translateX(-100%)";
            body.style.display = "flex";
            body.style.flexDirection = "column";
            body.style.width = "260px";
            body.style.maxHeight = "45vh";
            body.style.overflow = "hidden";

            const entry = { pop, id: hit.id, anchorEl, pinned: !!pinned, hide: null, body, page: hit.page || "", stackKey: hit.stackKey || null, isOverflowList: true };
            if (pinned) { this._pinnedPop = entry; this._barPinned = true; }
            else this._hoverPop = entry;
            this._barWebview = webviewEl;
            this._syncBarHold();

            if (!pinned) {
                this._pointerInPopover = false;
                body.addEventListener("mouseenter", () => {
                    this._pointerInPopover = true;
                    clearTimeout(this._hoverCloseTimer);
                });
                body.addEventListener("mouseleave", () => {
                    this._pointerInPopover = false;
                    this._scheduleHoverClose();
                });
            }

            // The list's own entry, held in this closure so no other popover
            // can overwrite the slot it used to live in.
            const listEntry = { pop, id: hit.id, anchorEl, pinned: !!pinned, hide: null, body, page: hit.page || "", ids: ids.slice() };
            this._ovfList = listEntry;
            const header = body.createDiv({ cls: "step-bar-popover-header" });
            header.style.position = "sticky";
            header.style.top = "0";
            header.style.zIndex = "5";
            header.style.flex = "0 0 auto";
            header.style.padding = "8px 44px 6px 12px";
            header.style.backgroundColor = "var(--background-secondary)";
            const titleEl = header.createDiv({ cls: "step-bar-popover-title" });
            titleEl.setText("Wider References");
            titleEl.style.fontWeight = "700";
            titleEl.style.fontSize = "14px";
            const countEl = header.createDiv({ cls: "step-bar-popover-ref" });
            countEl.setText(ids.length + (ids.length === 1 ? " note" : " notes"));
            countEl.style.fontSize = "12px";
            countEl.style.opacity = "0.7";

            // One X for the whole list.
            const btns = header.createDiv({ cls: "step-bar-popover-buttons" });
            btns.style.position = "absolute";
            btns.style.top = "6px";
            btns.style.right = "6px";
            const closeBtn = btns.createEl("button", { cls: "step-bar-popover-btn" });
            closeBtn.style.cssText = "background:transparent;border:none;border-radius:50%;width:26px;height:26px;padding:0;font-size:16px;display:flex;align-items:center;justify-content:center;cursor:pointer;";
            closeBtn.addEventListener("mouseenter", () => { closeBtn.style.background = "rgba(128,128,128,0.35)"; });
            closeBtn.addEventListener("mouseleave", () => { closeBtn.style.background = "transparent"; });
            setIcon(closeBtn, "lucide-x");
            if (!closeBtn.querySelector("svg")) {
                closeBtn.setText("\u2715");
                closeBtn.style.fontSize = "14px";
                closeBtn.style.lineHeight = "26px";
            }
            closeBtn.setAttribute("aria-label", "Close");
            // One X for the whole thing. It disposes the list's own entry,
            // never this._pinnedPop: a note opened from a row takes that slot,
            // so closing through it left the list stranded on screen.
            const closeAll = () => {
                killAdj("pinned");
                killAdj("hover");
                if (this._ovfList === listEntry) this._ovfList = null;
                if (listEntry._killPinned && this._adjKillPinned === listEntry._killPinned) this._adjKillPinned = null;
                // `entry` holds the slot (`_pinnedPop` / `_hoverPop`), so it
                // has to be disposed too or the dead popover stays registered.
                try { dispose(entry); } catch (e) {}
                try { dispose(listEntry); } catch (e) {}
                closeHover();
                if (this._focusPage) this._focusPage();
            };
            closeBtn.addEventListener("click", (ev) => { ev.stopPropagation(); closeAll(); });
            listEntry.closeAll = closeAll;
            // The X can end up beneath a note or a stretched bar (notes paint
            // over the list). Catch the press in the capture phase, before the
            // covering element sees it.
            const xGuard = (ev) => {
                if (!listEntry || !listEntry.body || !listEntry.body.isConnected) return;
                const r = closeBtn.getBoundingClientRect();
                if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) {
                    ev.stopPropagation();
                    ev.preventDefault();
                    closeAll();
                }
            };
            document.addEventListener("pointerdown", xGuard, true);
            listEntry._xGuard = xGuard;

            // Dragging the list by its header carries every note it has out
            // along with it: a stretched title bar and its note are positioned
            // independently of the list, so they have to be shifted by the
            // same delta rather than left behind.
            const shiftAdj = (ent, dx, dy) => {
                if (!ent) return;
                try { if (ent.bar && ent.bar.isConnected) ent.bar.style.left = (parseFloat(ent.bar.style.left || "0") + dx) + "px"; } catch (e) {}
                try {
                    if (ent.note && ent.note.body && ent.note.body.isConnected) {
                        ent.note.body.style.left = (parseFloat(ent.note.body.style.left || "0") + dx) + "px";
                    }
                } catch (e) {}
                try { if (ent.followRows) ent.followRows(); } catch (e) {}
            };
            let listDrag = null;
            header.style.cursor = "move";
            header.style.touchAction = "none";
            header.style.userSelect = "none";
            const onListDragMove = (ev) => {
                if (!listDrag || !body.isConnected) return;
                if (ev.pointerId !== undefined && listDrag.pid !== undefined && ev.pointerId !== listDrag.pid) return;
                // Released where we could not see it: end on the next move
                // rather than drag on a bare pointer.
                if (ev.buttons === 0) { endListDrag({ type: "cancel" }); return; }
                const dx = ev.clientX - listDrag.x;
                const dy = ev.clientY - listDrag.y;
                if (!dx && !dy) return;
                listDrag.x = ev.clientX; listDrag.y = ev.clientY;
                try {
                    body.style.left = Math.max(0, parseFloat(body.style.left || "0") + dx) + "px";
                    body.style.top = Math.max(0, parseFloat(body.style.top || "0") + dy) + "px";
                } catch (e) {}
                // Both slots move: a hovered row can sit over a pinned one.
                shiftAdj(this._adjPinned, dx, dy);
                shiftAdj(this._adjHover, dx, dy);
            };
            const endListDrag = (ev) => {
                if (!listDrag) return;
                if (ev && ev.type === "pointerup" && ev.buttons) return;
                listDrag = null;
                this._barDragging = false;
                try { body.style.cursor = ""; } catch (e) {}
                window.removeEventListener("pointermove", onListDragMove, true);
                window.removeEventListener("pointerup", endListDrag, true);
                window.removeEventListener("pointercancel", endListDrag, true);
            };
            const startListDrag = (ev) => {
                if (listDrag) return;
                if (ev.button !== undefined && ev.button !== 0) return;
                const t = ev.target;
                if (t && t.closest && t.closest("button, a")) return;
                const r = body.getBoundingClientRect();
                // Drop the translateX(-100%) right-alignment before dragging,
                // or the box jumps a full width sideways on the first move.
                body.style.transform = "none";
                body.style.left = r.left + "px";
                body.style.top = r.top + "px";
                listDrag = { x: ev.clientX, y: ev.clientY, pid: ev.pointerId };
                body.dataset.stepUserMoved = "1";
                this._barDragging = true;
                clearTimeout(this._barOpenTimer);
                clearTimeout(this._hoverCloseTimer);
                try { body.style.cursor = "grabbing"; } catch (e) {}
                try { ev.preventDefault(); } catch (e) {}
                window.addEventListener("pointermove", onListDragMove, true);
                window.addEventListener("pointerup", endListDrag, true);
                window.addEventListener("pointercancel", endListDrag, true);
            };
            header.addEventListener("pointerdown", startListDrag, true);
            if (listEntry) listEntry.startListDrag = startListDrag;

            const listEl = body.createDiv({ cls: "step-bar-popover-body" });
            listEl.style.padding = "6px";
            listEl.style.flex = "1 1 auto";
            listEl.style.minHeight = "0";
            listEl.style.overflowY = "auto";
            listEl.style.overscrollBehavior = "contain";
            // Wheel scrolling for the list. A capture-phase listener on the
            // document is needed as well as the local one: a row's stretched
            // note (and Obsidian's own panes) sit inside the popover, and the
            // wheel event can be consumed before it ever reaches `body`.
            // Whichever arrives first scrolls the list; a `_wheelDone` stamp
            // stops the same event scrolling it twice.
            const cons = Math.max(1, window.devicePixelRatio || 1);
            const wheelList = (ev) => {
                if (!body.isConnected) return false;
                const br = body.getBoundingClientRect();
                if (ev.clientX < br.left || ev.clientX > br.right ||
                    ev.clientY < br.top || ev.clientY > br.bottom) return false;
                // Let the note's own body scroll itself when it can.
                const over = document.elementFromPoint(ev.clientX, ev.clientY);
                const scroller = over && over.closest ? over.closest(".step-bar-popover-body") : null;
                const target = scroller && body.contains(scroller) ? scroller : listEl;
                if (target.scrollHeight <= target.clientHeight) return false;
                if (ev._wheelDone) return false;
                ev._wheelDone = true;
                target.scrollTop += ev.deltaY;
                ev.preventDefault();
                ev.stopPropagation();
                return true;
            };
            body.addEventListener("wheel", wheelList, { passive: false });
            const docWheel = (ev) => {
                if (!body.isConnected) {
                    document.removeEventListener("wheel", docWheel, true);
                    return;
                }
                wheelList(ev);
            };
            document.addEventListener("wheel", docWheel, true);
            listEntry._docWheel = docWheel;

            // A row opens its note to the left: the row clones itself into a
            // bar that stretches left over the note's top edge, and the note
            // slides out underneath its left end. The stretched bar IS the
            // note's title bar, so the note's own header is suppressed.
            this._adjPinned = null;
            this._adjHover = null;
            const killAdj = (which) => {
                const ent = which === "pinned" ? this._adjPinned : this._adjHover;
                if (!ent) return;
                if (which === "pinned") this._adjPinned = null; else this._adjHover = null;
                clearTimeout(ent.timer);
                dispose(ent.note);
                this._syncBarHold();
            };
            // Handed to the interface so a pin from anywhere else can retire
            // the note pinned out of one of these rows. A row note lives in
            // this closure, so nothing outside it can tear it down.
            const killPinnedHere = () => killAdj("pinned");
            this._adjKillPinned = killPinnedHere;
            listEntry._killPinned = killPinnedHere;
            const makeAdj = async (id, row, makePinned) => {
                const existing = makePinned ? this._adjPinned : this._adjHover;
                if (existing && existing.id === id) return;
                if (!makePinned) killAdj("hover");
                if (makePinned && this._adjPinned) killAdj("pinned");
                const lr = listEl.getBoundingClientRect();
                const rr = row.getBoundingClientRect();
                const width = Math.max(300, Math.min(460, Math.round(window.innerWidth * 0.3)));
                const left = Math.max(8, lr.left - 10 - width);
                const top = rr.bottom;

                // Clone, not a fresh div: same colour, outline, text, sizes.
                // cloneNode drops the row's listeners, which is what we want.
                // A crosslink row stays its outlined reference chip here; the
                // note it opens brings its own normal title bar.
                const bar = row.cloneNode(true);
                bar.addClass("step-adj-bar");
                bar.style.position = "fixed";
                bar.style.margin = "0";
                bar.style.boxSizing = "border-box";
                bar.style.top = rr.top + "px";
                bar.style.height = rr.height + "px";
                bar.style.left = rr.left + "px";
                bar.style.width = rr.width + "px";
                // The bar and its note are one visual unit: same level.
                bar.style.zIndex = makePinned ? "1000020" : "1000038";
                bar.style.cursor = "default";
                // Only the hover preview slides out; a pinned bar inherits the
                // position of the bar it replaces, already extended.
                bar.style.transition = makePinned
                    ? "opacity .12s linear"
                    : "left .18s ease, width .18s ease, opacity .12s linear";
                // Buttons live at the far right so the note can be minimised
                // even when another note covers the bar's left end.
                const barBtns = document.createElement("div");
                barBtns.style.cssText = "position:absolute;right:6px;top:50%;transform:translateY(-50%);display:flex;gap:4px;";
                // The note's own header is hidden (this bar is its title bar),
                // so edit and delete live here, alongside the other two.
                //
                // These buttons match the pinned note's title bar exactly —
                // transparent circle, grey hover disc, 16px glyph — so the two
                // kinds of title bar are interchangeable. Arrows stay as the
                // plain glyphs used here (↗ open, → minimise) in both bars.
                const barBtnStyle = "background:transparent;border:none;border-radius:50%;color:#fff;width:26px;height:26px;padding:0;font-size:16px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;";
                const mkBarBtn = (label) => {
                    const b = document.createElement("button");
                    b.title = label;
                    b.setAttribute("aria-label", label);
                    b.style.cssText = barBtnStyle;
                    b.addEventListener("mouseenter", () => { b.style.background = "rgba(128,128,128,0.35)"; });
                    b.addEventListener("mouseleave", () => { b.style.background = "transparent"; });
                    b.addEventListener("pointerdown", (ev) => ev.stopPropagation());
                    return b;
                };
                // A lucide svg sizes from font-size, which a row-height bar can
                // clamp; pin the size and the ink as the pinned bar does.
                const hardenBarIcon = (b) => {
                    b.querySelectorAll("svg").forEach(s => {
                        s.style.width = "16px";
                        s.style.height = "16px";
                        s.style.stroke = "#fff";
                        s.style.display = "block";
                    });
                };
                const editB = mkBarBtn("Edit note text");
                setIcon(editB, "lucide-pencil");
                hardenBarIcon(editB);
                editB.addEventListener("click", async (ev) => {
                    ev.stopPropagation();
                    try {
                        const path = note.notePath;
                        const f = this.plugin.app.vault.getAbstractFileByPath(path);
                        if (!f) { new Notice("The note could not be found."); return; }
                        const before = await this.plugin.app.vault.read(f);
                        const canon = note.canon || "";
                        killAdj(makePinned ? "pinned" : "hover");
                        await this.plugin.openNoteEditorPopout({
                            path,
                            mode: "edit",
                            undo: { kind: "list", path, before },
                            canons: canon ? [canon] : [],
                            // A section with no verse has no reference; its
                            // title is how the editor finds it, and how the
                            // fields start filled in.
                            sectionTitle: (note.info && note.info.title) || ""
                        });
                    } catch (e) {
                        new Notice("Could not edit the note: " + (e && e.message ? e.message : e));
                    }
                });
                const delB = mkBarBtn("Delete note");
                setIcon(delB, "lucide-trash-2");
                hardenBarIcon(delB);
                delB.addEventListener("click", async (ev) => {
                    ev.stopPropagation();
                    try {
                        const path = note.notePath;
                        killAdj(makePinned ? "pinned" : "hover");
                        if (await this.plugin.deleteNoteFor(path, note.canon || "", (note.info && note.info.title) || "")) {
                            new Notice("Note deleted.");
                        }
                    } catch (e) {
                        new Notice("Could not delete the note: " + (e && e.message ? e.message : e));
                    }
                });
                const goto = mkBarBtn("Open in Obsidian at this reference");
                setIcon(goto, "lucide-arrow-up-right");
                hardenBarIcon(goto);
                goto.addEventListener("click", async (ev) => {
                    ev.stopPropagation();
                    try {
                        if (note && note.goToNote) await note.goToNote();
                        killAdj(makePinned ? "pinned" : "hover");
                    } catch (e) {}
                });
                const mini = mkBarBtn("Minimise");
                mini.textContent = "\u2212";
                mini.style.fontSize = "18px";
                mini.addEventListener("click", (ev) => {
                    ev.stopPropagation();
                    killAdj(makePinned ? "pinned" : "hover");
                });
                barBtns.appendChild(editB);
                barBtns.appendChild(delB);
                barBtns.appendChild(goto);
                // Only a pinned bar can be minimised; a hovered one goes on
                // its own the moment the pointer leaves it.
                if (makePinned) barBtns.appendChild(mini);
                bar.appendChild(barBtns);
                document.body.appendChild(bar);
                if (makePinned) {
                    bar.style.left = left + "px";
                    bar.style.width = (rr.right - left) + "px";
                } else {
                    requestAnimationFrame(() => {
                        bar.style.left = left + "px";
                        bar.style.width = (rr.right - left) + "px";
                    });
                }

                // Pinning a row note retires any note pinned elsewhere; this
                // list is its parent and stays.
                if (makePinned && this._retirePins) this._retirePins("adj");
                const note = await this.openBarPopover(webviewEl, { id, typed: true }, !!makePinned, {
                    adjacent: { left, top, width },
                    suppressHoverClose: true
                });
                if (!note) { try { bar.remove(); } catch (e) {} return; }
                // A hovered note paints over the pinned note's title bar.
                // Notes paint over the list they belong to; the bars they
                // hang from stay beneath it so its X is never covered.
                note.body.style.zIndex = makePinned ? "1000020" : "1000038";
                note.body.dataset.stepAdjacent = "1";
                // Close the seam between the stretched bar and the note: the
                // body is pulled up so its top edge meets the bar's bottom,
                // whatever border/margin the list rows carry.
                const seamShut = () => {
                    try {
                        if (!bar.isConnected || !note.body || !note.body.isConnected) return;
                        const br = bar.getBoundingClientRect();
                        const nr = note.body.getBoundingClientRect();
                        const gap = Math.round(nr.top - br.bottom);
                        if (gap > 0) note.body.style.top = (parseFloat(note.body.style.top || "0") - gap) + "px";
                    } catch (e) {}
                };
                requestAnimationFrame(() => { seamShut(); requestAnimationFrame(seamShut); });

                // The bar follows its row as the list scrolls. Once the row
                // would leave the popover, the bar parks at the top or bottom
                // edge until the row comes back into view. The note tracks the
                // bar, so the pair always reads as one unit.
                const followRows = () => {
                    if (!bar.isConnected) return;
                    try {
                        const rr2 = row.getBoundingClientRect();
                        const pr = body.getBoundingClientRect();
                        const h = bar.offsetHeight || rr2.height;
                        const headH = header.offsetHeight || 0;
                        const minTop = pr.top + headH;
                        const maxTop = Math.max(minTop, pr.bottom - h);
                        let top = rr2.top;
                        if (top < minTop) top = minTop;
                        else if (top > maxTop) top = maxTop;
                        bar.style.top = top + "px";
                        if (note && note.body && note.body.isConnected) {
                            note.body.style.top = (top + h) + "px";
                        }
                    } catch (e) {}
                };
                listEl.addEventListener("scroll", followRows, { passive: true });

                const ent = { id, bar, note, timer: null, followRows };
                if (makePinned) this._adjPinned = ent; else this._adjHover = ent;
                this._syncBarHold();
                note._adjBar = bar;
                note._adjSlot = makePinned ? "pinned" : "hover";

                if (!makePinned) {
                    // Alive while the pointer is on the bar, the row, or the
                    // note itself — and gone the moment it leaves all three.
                    // Presence is tracked with enter/leave flags, not a tracked
                    // pointer point: while the cursor is over the guest page the
                    // host never sees a mousemove, so a remembered host position
                    // is stale and would either keep this note alive (if the old
                    // point fell inside it) or kill it early.
                    const over = { bar: false, row: false, body: false };
                    const track = (el, key) => {
                        if (!el) return;
                        el.addEventListener("mouseenter", () => { over[key] = true; clearTimeout(ent.timer); });
                        el.addEventListener("mouseleave", () => { over[key] = false; maybe(); });
                    };
                    // A flag can only count while its element is still in the
                    // document: a row torn down under a stationary cursor never
                    // fires mouseleave, and a stuck `true` kept the note alive
                    // forever (and, before the fix above, every ordinary hover
                    // note with it).
                    const still = () => (over.bar && bar.isConnected)
                        || (over.row && row.isConnected)
                        || (over.body && note.body && note.body.isConnected);
                    const maybe = () => {
                        clearTimeout(ent.timer);
                        ent.timer = window.setTimeout(() => {
                            if (this._adjHover !== ent) return;
                            if (still()) return;
                            // A pinned note elsewhere in the list is a
                            // different note: it must not keep this one alive.
                            dispose(note);
                        }, 90);
                    };
                    ent.maybe = maybe;
                    track(bar, "bar");
                    track(row, "row");
                    track(note.body, "body");
                    // A row scrolled out from under the pointer sends no
                    // mouseleave; the scroll handler re-tests instead.
                    const recheck = () => {
                        over.row = !!row.isConnected && row.matches(":hover");
                        over.bar = !!bar.isConnected && bar.matches(":hover");
                        over.body = !!note.body && note.body.isConnected && note.body.matches(":hover");
                        if (!still()) maybe();
                    };
                    listEl.addEventListener("scroll", recheck, { passive: true });
                }

                // Clicking the stretched bar pins that note; a pinned note is
                // replaced only by another click, never by mere hovering.
                bar.addEventListener("click", async (ev) => {
                    if (ev.target && ev.target.closest && ev.target.closest("a")) return;
                    ev.stopPropagation();
                    // A pinned bar is already extended: clicking it minimises
                    // it again, exactly like the arrow button.
                    if (makePinned) { killAdj("pinned"); return; }
                    killAdj("hover");
                    await makeAdj(id, row, true);
                });
            };

            // The list owns whatever note is open beside it: close it with the
            // list, however the list is closed.
            entry.adjChild = () => { killAdj("pinned"); killAdj("hover"); };

            // Render a canonical reference the way the plugin displays it.
            const showRefSafe = (r) => {
                if (!r) return "";
                try { return this.plugin.urlRef_displayRef(String(r)) || ""; } catch (e) { return ""; }
            };

            ids.forEach(id => {
                const info = contentOf[id];
                const isCross = id.indexOf("X:") === 0;
                const row = listEl.createDiv({ cls: "step-bar-popover-titlebar" });
                row.style.position = "relative";
                row.style.padding = "6px 8px";
                row.style.margin = "0 0 4px 0";
                row.style.borderRadius = "4px";
                row.style.cursor = "pointer";
                // A crosslink names a passage inside a note; the title belongs
                // to the note. So while it sits in the list a crosslink is just
                // its own reference, in an outlined box. Once the row is
                // hovered or pinned it IS the note's title bar, and then it
                // shows the note's title like any other.
                //
                // One painter for both, so the list row and the stretched bar
                // can never drift apart.
                const paint = (el, active) => {
                    while (el.firstChild) el.removeChild(el.firstChild);
                    const col = info.colour || "#17758f";
                    const chip = isCross && !active;
                    if (chip) {
                        // Crosslink in the list: hollow — dark grey fill,
                        // colour stroke.
                        el.style.background = "#3a3a3a";
                        el.style.boxShadow = "inset 0 0 0 2px " + col;
                    } else {
                        el.style.background = col;
                        el.style.boxShadow = "none";
                    }
                    const hex = String(col).replace("#", "");
                    const rgb = hex.length === 3 ? hex.split("").map(c => parseInt(c + c, 16)) : [0, 1, 2].map(i => parseInt(hex.substr(i * 2, 2), 16));
                    const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
                    const darkText = !chip && lum > 0.6;
                    const nameEl = el.createDiv();
                    // The reference this bar is placed by: a note's own for a
                    // note bar, the linked passage for a crosslink — never the
                    // note's whole reference, which made a crosslink to one
                    // verse read as the whole chapter it lives in.
                    // In the list a crosslink box names the passage the link
                    // points at, and says what it is. Hovered or pinned it
                    // becomes the note's own title bar, titled by the section
                    // the link was written in.
                    // A segment with several references names them all, in the
                    // order its heading (or its passage line) writes them.
                    // A row that becomes the note's title bar (hovered or
                    // pinned) is titled like the bar's popover: a reference
                    // whose note marks words is starred, "Numbers 22:7-14*".
                    const rowHl = Array.isArray(info.hl) && info.hl.length
                        || /\*\s*$/.test(String(info.refText || ""));
                    const rowOwn = String(info.ownCanon || info.crossRef || info.searchRef || "");
                    const rowStar = (label, canon) => {
                        if (!rowHl || !label) return label;
                        const c = String(canon || "");
                        if (rowOwn && c && c !== rowOwn) return label;
                        return withHighlightStar(label, true);
                    };
                    const rowList = Array.isArray(info.refList)
                        ? info.refList.map(r => rowStar(showRefSafe(r), r)).filter(Boolean).join(", ")
                        : "";
                    const rowRef = chip
                        ? [showRefSafe(info.crossRef) || showRefSafe(info.refRaw) || info.refText || "", "(crosslink)"].filter(v => v && String(v).trim()).join(" ")
                        : rowList || rowStar(showRefSafe(info.parentCanon) || showRefSafe(info.ownCanon) || showRefSafe(info.crossRef) || showRefSafe(info.refRaw), info.ownCanon || info.parentCanon || info.crossRef || info.refRaw) || info.refText || "";
                    const rowTop = [rowRef, chip ? "" : info.title].filter(v => v && String(v).trim()).join(" - ");
                    nameEl.setText(rowTop || info.label || "");
                    nameEl.style.fontWeight = "700";
                    nameEl.style.fontSize = "13px";
                    nameEl.style.color = darkText ? "#3a3a3a" : "#ffffff";
                    if (chip) return;
                    const rowType = info.type && String(info.type).trim() ? String(info.type).trim() : "";
                    const rowSource = info.source && String(info.source).trim() ? String(info.source).trim() : "";
                    const rowBottom = rowSource ? (rowType ? rowType + " (" + rowSource + ")" : "(" + rowSource + ")") : rowType;
                    if (rowBottom) {
                        const lbl = el.createDiv();
                        renderMetaLine(lbl, rowType, rowSource, this.plugin.app, info.path || "", "", info.parentCanon || info.ownCanon || info.crossRef || info.refRaw || "");
                        lbl.style.fontSize = "11px";
                        lbl.style.color = darkText ? "rgba(58,58,58,0.75)" : "rgba(255,255,255,0.8)";
                    }
                };
                row._paint = paint;
                paint(row, false);
                row.addEventListener("mouseenter", () => {
                    row.style.filter = "brightness(1.12)";
                    // Preview to the left. Hovering replaces a hover preview and
                    // sits on top of a pinned note; it never replaces it.
                    makeAdj(id, row, false);
                });
                // A link in this row must stay reachable: the preview that
                // opens beside the row can sit over it, and then the link never
                // sees the press. Drop the preview while the pointer is on a
                // link, and keep the link above the row's own surface.
                row.addEventListener("mouseover", (ev) => {
                    const t = ev.target;
                    if (t && t.closest && t.closest("a")) killAdj("hover");
                });
                row.addEventListener("mouseleave", () => {
                    row.style.filter = "";
                });
                row.addEventListener("click", async (ev) => {
                    // A link inside the row is a link, not a pin/unpin.
                    if (ev.target && ev.target.closest && ev.target.closest("a")) return;
                    ev.stopPropagation();
                    // Pin it exactly as clicking the stretched bar would.
                    killAdj("hover");
                    await makeAdj(id, row, true);
                });
            });
            // Rows are in place, so the list has its height: hang it from the
            // end of the page away from the pointer.
            this._placeBarVert(body, box, hit);
            requestAnimationFrame(() => {
                try { this._placeBarVert(body, box, hit); } catch (e) {}
            });
        };

        // The record a bar should show. A typed id is positional
        // ("T:note:3"), so inserting a section above it re-points every later
        // id: the section that was 3 becomes 4. The bar, though, carries the
        // passage it is drawn over, and a bar drawn on Numbers 22:22 must open
        // the section that starts at 22:22 — not whatever now holds that
        // index (a bar on 22:22 opening the note on Numbers 25). So the id is
        // only trusted when its record covers the bar's own passage; otherwise
        // the section of the same note that does own it is used.
        this._infoForHit = (hit, td) => {
            const contentOf = (td && td.contentOf) || {};
            const direct = contentOf[hit && hit.id] || null;
            const want = canonBoundsOfBarRef(hit && hit.ref);
            // The file the bar says it belongs to. A bar drawn from a scan that
            // has since been replaced can name an id the cache no longer holds;
            // the file plus the passage still identifies the section, and
            // unlike the passage alone it can never select a different note
            // that merely covers the same verses.
            const barPath = String((hit && hit.path) || "");
            const sameFile = (info) => {
                if (!info) return false;
                if (!barPath) return true;
                // No path on the record (older cache): let the passage decide.
                return !info.path || info.path === barPath;
            };
            const covers = (info) => {
                if (!info || !info.ownCanon) return false;
                const b = canonBounds(info.ownCanon);
                return !!b && !!want && b.start <= want.end && b.end >= want.start;
            };
            const exact = (info) => {
                if (!info || !info.ownCanon || !want) return false;
                const b = canonBounds(info.ownCanon);
                return !!b && b.start === want.start && b.end === want.end;
            };
            if (!want) return direct;
            // A crosslink bar is its own record: it is drawn over the passage
            // the link points at, which is generally covered by the section the
            // link sits in. Resolving by file and passage would hand back that
            // section instead of the link.
            if (String((hit && hit.id) || "").indexOf("X:") === 0) return direct;
            // The bar's own record, when it is the section the bar is drawn
            // over. An exact range match is the strongest claim; a section that
            // merely covers the bar (a chapter bar on a whole chapter) is still
            // its own.
            if (direct && exact(direct) && sameFile(direct)) return direct;
            if (direct && covers(direct) && sameFile(direct)) return direct;
            // The id is stale. Resolve within the bar's own file first: the
            // section there that starts at the bar's passage, then one that
            // covers it, then the only section that could be meant.
            if (barPath) {
                const mine = Object.keys(contentOf)
                    .map(k => contentOf[k])
                    .filter(info => info && info.path === barPath && info.ownCanon);
                const hitExact = mine.filter(exact);
                if (hitExact.length === 1) return hitExact[0];
                if (hitExact.length > 1 && direct) return direct;
                const hitCovers = mine.filter(covers);
                if (hitCovers.length === 1) return hitCovers[0];
            }
            // Still nothing: use the id's own note prefix, which is the list a
            // typed section belongs to.
            const id = String((hit && hit.id) || "");
            if (id.indexOf("X:") === 0) return direct;  // crosslink: no own ref
            const a = id.indexOf(":");
            const b = a < 0 ? -1 : id.indexOf(":", a + 1);
            if (b < 0) return direct;
            const prefix = id.slice(0, b + 1);
            for (const other of Object.keys(contentOf)) {
                if (other.indexOf(prefix) !== 0) continue;
                const info = contentOf[other];
                if (exact(info) && sameFile(info)) return info;
                if (covers(info) && sameFile(info)) return info;
            }
            if (!direct && (typeof console !== "undefined")) {
                console.warn("STEP Plugin: no note record for bar", hit && hit.id, hit && hit.ref, "path", barPath);
            }
            return direct;
        };

        // One rebuild, then look the bar up again.
        //
        // Guarded per bar and cooled down between attempts: a bar that names
        // no record at all (a note deleted in another window, a bar the page
        // has not re-drawn yet) must not put the plugin into a scan loop every
        // time the pointer crosses it.
        this._recoverNoteInfo = async (hit) => {
            const id = String((hit && hit.id) || "");
            if (!id) return null;
            const now = Date.now();
            this._recoverAt = this._recoverAt || {};
            const last = this._recoverAt[id] || 0;
            if (now - last < 4000) return null;
            this._recoverAt[id] = now;
            if (!this._recoverInFlight) {
                this._recoverInFlight = this.plugin.rebuildNoteDotsAndWait(4000)
                    .finally(() => { this._recoverInFlight = null; });
            }
            const cache = await this._recoverInFlight;
            if (!cache || !cache.typedData) {
                console.warn("STEP Plugin: note scan did not complete for bar", id, hit && hit.ref);
                return null;
            }
            const info = this._infoForHit(hit, cache.typedData);
            if (!info) console.warn("STEP Plugin: bar has no note after a rescan", id, hit && hit.ref);
            return info;
        };

        // Create the popover for one bar hit. Pinned popovers get a header
        // toolbar (open-in-Obsidian button), are draggable by the header and
        // resizable from the corner.
        // The anchor reference in a popover's title, as a real link.
        //
        // (a) Its href is the STEP URL for that passage, which is what makes it
        //     hoverable: LinkPopout reads `a[href]` starting with urlPrefix, so
        //     the verse-text preview opens on it exactly as it does on a link
        //     written in a note.
        // (b) Clicking it navigates the pane the popover hangs off, rather than
        //     opening a browser tab (which is what a plain external link would
        //     do). The click is stopped here so neither Obsidian's external-link
        //     handler nor its page preview sees it.
        this._passageLink = (label, canon, webviewEl, colour, hlGroups) => {
            const a = document.createElement("a");
            a.textContent = label;
            a.className = "step-bar-popover-anchor";
            let url = "";
            try { url = this.plugin.urlRef_url(String(canon || "")) || ""; } catch (e) { url = ""; }
            // A title bar whose reference carries a granular highlight links
            // to the marked passage, not the bare verses: without the #h
            // fragment the hover preview washed the whole verse.
            if (url && Array.isArray(hlGroups) && hlGroups.length) {
                try { url = withHighlightSpec(url, hlGroups); } catch (e) { /* bare url */ }
            }
            if (url) a.setAttribute("href", url);
            // Inherit the title's colour (the header is the bar's colour, so
            // white or dark grey is decided there) and read as a link by being
            // underlined, like the source links on the line below.
            a.style.color = "inherit";
            a.style.textDecoration = "underline";
            a.style.textDecorationThickness = "1px";
            a.style.textUnderlineOffset = "2px";
            a.style.cursor = "pointer";
            a.style.position = "relative";
            a.style.zIndex = "3";
            a.addEventListener("mouseenter", () => { a.style.filter = "brightness(1.35)"; });
            a.addEventListener("mouseleave", () => { a.style.filter = ""; });
            a.addEventListener("click", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
                if (!url) return;
                // A modified click means "somewhere else, not here": a new
                // STEP tab rather than navigating the pane this box hangs off.
                const newTab = !!(ev.ctrlKey || ev.metaKey || ev.shiftKey);
                this.goToPassage(url, webviewEl, newTab).catch(() => {});
            });
            return a;
        };

        // Navigate the pane to a passage. The guest page is told to change its
        // own location, which keeps the same <webview> (and therefore the same
        // injected bars, listeners and popover slots) instead of recreating the
        // pane through a fresh view state. A pane that is gone falls back to
        // the tab-navigation path used everywhere else.
        this.goToPassage = async (url, webviewEl, newTab) => {
            if (!url) return;
            // The box describes the page it was opened on, which is about to be
            // a different page; take it down first.
            try { if (this._closeBarPopover) this._closeBarPopover(); } catch (e) {}
            const wv = (!newTab && webviewEl && webviewEl.isConnected) ? webviewEl : null;
            if (wv && typeof wv.executeJavaScript === "function") {
                try {
                    await wv.executeJavaScript(
                        `(function(){ try { location.href = ${JSON.stringify(url)}; } catch (e) {} return true; })()`);
                    return;
                } catch (e) { /* fall through to the leaf path */ }
            }
            try {
                const leaf = newTab ? null : this.plugin.findStepLeaf();
                const target = leaf || this.plugin.app.workspace.getLeaf("tab");
                if (target && typeof target.setViewState === "function") {
                    await target.setViewState({ type: "webviewer", active: true, state: { url } });
                    this.plugin.app.workspace.revealLeaf(target);
                    return;
                }
            } catch (e) { /* fall through */ }
            window.open(url, "_blank");
        };

        this.openBarPopover = async (webviewEl, hit, pinned, opts) => {
            // opts.adjacent: the note belongs to a row in the "Wider
            // References" list. Its own title bar is unused — the row, stretched
            // leftwards, becomes the title bar — and it anchors to the row
            // instead of to a bar in the page.
            const adjacent = (opts && opts.adjacent) || null;
            const box = webviewEl.getBoundingClientRect();
            if (hit && hit.overflow) {
                await this.openOverflowPopover(webviewEl, hit, pinned);
                return;
            }
            if (!box.width) { if (!pinned) closePopover(); this._syncBarHold(); return; }

            // Content from the cached typed scan (same ids the page uses)
            const td = this.plugin._noteDotsCache && this.plugin._noteDotsCache.typedData;
            let info = this._infoForHit(hit, td);
            if (!info) {
                // No record for this bar. Either the scan has not finished
                // since the note was saved (the cache is briefly null, or was
                // rebuilt from text that predates the save) or the bar is
                // stale. Rebuild once and look again: reloading the page used
                // to be the only way out of this, because the popover simply
                // returned here and showed nothing.
                const recovered = await this._recoverNoteInfo(hit);
                if (!recovered) { this._syncBarHold(); return; }
                info = recovered;
            }
            // Two notes can sit on the same passage, so a popover showing the
            // wrong one is easy to mistake for a styling fault. Name it when
            // the record chosen is not from the file the bar was drawn for.
            if (hit && hit.path && info && info.path && info.path !== hit.path) {
                console.warn("STEP Plugin: bar resolved to another note",
                    { bar: hit.id, barPath: hit.path, shown: info.path, ref: hit.ref });
            }
            const base = hit.id.split(":")[1];
            const isCrosslink = String(hit.id).indexOf("X:") === 0;
            const folder = (this.plugin.settings.noteTypesFolder || "").trim().replace(/\/+$/, "");
            // Typed entries live in the notes folder; ordinary notes record
            // their real path (they can sit anywhere in the vault).
            const sourcePath = info.path || (folder ? `${folder}/${base}.md` : `${base}.md`);

            // Open the note in Obsidian and land the cursor on its reference
            // line. Shared by the note's own toolbar button and by the
            // "go to note" button on a row's stretched title bar.
            const goToNote = async () => {
                try {
                    const app = this.plugin.app;
                    // Find the section's "#" heading BEFORE opening: the note
                    // file holds it, and the button should land at the top of
                    // the section, not at the top of the file and not on a
                    // verse link somewhere inside it.
                    const head = await sectionHeadingFor(app, info, sourcePath);
                    const dest = head ? head.path : sourcePath;
                    const lineNo = head ? head.line : -1;
                    // The open line must be handed over AS the file opens.
                    // setEphemeralState() called afterwards does nothing: the
                    // view read its ephemeral state when the file loaded, so
                    // the note opened at the top and stayed there.
                    const file = app.vault.getAbstractFileByPath(dest) ||
                        app.metadataCache.getFirstLinkpathDest(dest, "");
                    const leaf2 = app.workspace.getLeaf(true);
                    if (file && leaf2 && leaf2.openFile) {
                        await leaf2.openFile(file, lineNo >= 0 ? { eState: { line: lineNo, ch: 0 } } : undefined);
                    } else {
                        await app.workspace.openLinkText(dest, "", true);
                    }
                    const view = leaf2 && leaf2.view;
                    if (!view) return;
                    if (lineNo >= 0) {
                        await scrollSectionToTop(leaf2, lineNo, head.index);
                        return;
                    }
                    // No heading (an older note, a plain file): fall back to
                    // the line that names this section's reference.
                    // Reading mode has no editor to read through, so take the
                    // lines from the file itself.
                    let lines = [];
                    try {
                        lines = view.editor
                            ? view.editor.getValue().split("\n")
                            : (file ? (await app.vault.cachedRead(file)).split("\n") : []);
                    } catch (e) { lines = []; }
                    const wantRaw = String(info.parentCanon || info.ownCanon || info.refRaw || "").trim();
                    const wantText = stripHighlightStar(String(info.refText || "").replace(/[\[\]]/g, "")).trim();
                    let fallback = -1;
                    if (wantRaw) {
                        for (let i = 0; i < lines.length; i++) {
                            if (!lines[i].includes("reference=")) continue;
                            const m = lines[i].match(/reference=([^)&\s#]+)/);
                            if (!m) continue;
                            let got = m[1];
                            try { got = decodeURIComponent(got); } catch (e) {}
                            if (got.trim() === wantRaw) { fallback = i; break; }
                        }
                    }
                    if (fallback < 0 && wantText) {
                        for (let i = 0; i < lines.length; i++) {
                            if (lines[i].includes("reference=") && lines[i].includes(wantText)) { fallback = i; break; }
                        }
                    }
                    if (fallback >= 0) await scrollSectionToTop(leaf2, fallback, -1);
                } catch (e) {
                    console.warn("STEP Plugin: could not open note", e);
                }
            };
            // Our own fixed-position box beside the bar. (Obsidian's
            // HoverPopover used to draw this; `pop` keeps the small surface
            // dispose() and the pinned code still expect.)
            const anchorEl = document.createElement("div");
            anchorEl.style.cssText = "position:fixed;width:0;height:0;pointer-events:none;";
            anchorEl.style.left = (box.right - 8) + "px";
            anchorEl.style.top = (box.top + 8) + "px";
            document.body.appendChild(anchorEl);

            const body = document.createElement("div");
            const pop = {
                hoverEl: body,
                hide() { try { body.remove(); } catch (e) {} },
                position() {},
                show() {}
            };
            document.body.appendChild(body);
            body.addClass("step-bar-popover");
            body.style.position = "fixed";
            // A row-owned note hangs from its row; a bar note sits to the
            // left of its bar, right-aligned with it.
            body.style.left = (adjacent ? adjacent.left : box.right - 8) + "px";
            body.style.top = (adjacent ? adjacent.top : box.top + 8) + "px";
            body.style.right = "auto";
            body.style.bottom = "auto";
            body.style.transform = adjacent ? "none" : "translateX(-100%)";
            body.style.zIndex = adjacent
                ? (pinned ? "1000020" : "1000038")
                : (pinned ? "1000010" : "1000050");
            body.style.overflow = "hidden";

            const entry = {
                pop, id: hit.id, anchorEl, pinned: !!pinned, hide: null, body,
                page: hit.page || "", stackKey: hit.stackKey || null,
                // Where this note lives and which reference it is filed under,
                // so a title bar outside this function — the stretched bar a
                // Wider References row becomes — can edit and delete it without
                // having to work them out again.
                notePath: info.path || sourcePath,
                canon: info.ownCanon || info.parentCanon || info.refRaw || "",
                // Opened by clicking a bar in the gutter, so its note owns a
                // bar — which is what "move the pinned bar to the right" acts
                // on. A note opened from a Wider References row has no bar of
                // its own and must not be mistaken for one.
                fromBar: true
            };

            entry.goToNote = goToNote;
            // One hover note at a time: a note left behind for another bar
            // would sit on screen with nothing owning it.
            if (!pinned && this._hoverPop && this._hoverPop !== entry) {
                try { dispose(this._hoverPop); } catch (e) {}
            }
            if (pinned) { this._pinnedPop = entry; this._barPinned = true; }
            else this._hoverPop = entry;
            this._barWebview = webviewEl;
            this._syncBarHold();
            // Pinning a bar is what marks it read. The mark goes in as the
            // slot is set, so that a pin made while another note was pinned
            // (that note's bar staying marked, its box retired) leaves both
            // bars on the right and only one box on screen.
            //
            // Only a bar of its own: a note opened from a Wider References
            // row has no bar, and the grey lane is a list, not a note.
            if (pinned && entry.fromBar) this._setBarRead(entry.id, true);
            // A pinned bar is lifted into the right-hand gutter (when the
            // setting asks for it), so the reader can see which notes they
            // have opened. Sent after the slot is set, so the page is told
            // about the pin that now stands.
            if (pinned) this._syncPinnedBars();
            body.style.maxHeight = "30vh";
            // Width hugs the content; height is a fixed length, scrolled
            // inside. Pinned and unpinned are the same size.
            body.style.width = adjacent ? adjacent.width + "px" : "max-content";
            // HoverPopover's hoverEl is a flex row by default; force a column
            // so the title sits above the text.
            body.style.display = "flex";
            body.style.flexDirection = "column";
            body.style.alignItems = "stretch";
            // Track whether the pointer is inside the popover: leaving a bar for
            // its own note must not close it. An adjacent note is the exception:
            // the "Wider References" list owns its lifetime, so the built-in
            // hover-close would fight that.
            if (!pinned && !(adjacent && opts && opts.suppressHoverClose)) {
                this._pointerInPopover = false;
                body.addEventListener("mouseenter", () => {
                    this._pointerInPopover = true;
                    clearTimeout(this._hoverCloseTimer);
                });
                body.addEventListener("mouseleave", () => {
                    this._pointerInPopover = false;
                    this._scheduleHoverClose();
                });
            }

            // Moving the pointer onto the popover no longer lights anything in
            // STEP: the passage highlight belongs to the bar hover alone.

            // Title block, coloured like the note bar: note name (bold,
            // larger) with the verse reference underneath. Buttons overlay
            // the block's top right corner.
            const header = body.createDiv({ cls: "step-bar-popover-header" });
            // Title-block colour = bar colour; pick white or dark grey text
            // by the block's relative luminance.
            const hex = (info.colour || "#17758f").replace("#", "");
            const rgb = hex.length === 3 ? hex.split("").map(c => parseInt(c + c, 16)) : [0, 1, 2].map(i => parseInt(hex.substr(i * 2, 2), 16));
            const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
            const darkText = lum > 0.6;
            if (info.colour) header.style.backgroundColor = info.colour;
            else header.style.backgroundColor = "var(--background-secondary)";
            // Its title bar is the row stretched over it, so hide the header —
            // except for a crosslink. Its list row is only an outlined chip
            // naming the linked verse, not a title bar, so the note keeps its
            // own normal header and is scrolled to the crosslink inside it.
            if (adjacent && !isCrosslink) header.style.display = "none";
            // Pin the title block: it stays in view while the note scrolls under it.
            header.style.position = "sticky";
            header.style.top = "0";
            header.style.zIndex = "5";
            header.style.flex = "0 0 auto";
            header.style.padding = (pinned && !adjacent) ? "8px 118px 6px 12px"
                : adjacent ? "8px 12px 6px 12px" : "8px 44px 6px 12px";
            const titleEl = header.createDiv({ cls: "step-bar-popover-title" });
            // The title is the reference THIS bar is placed by, rendered from
            // that reference rather than from the link's own text. A note whose
            // link text says "Numbers 22:1" while pointing at Numbers 22.4 is
            // bar'd on 22:4 and must be titled 22:4. A section whose first
            // line names several references draws a bar each, each titled with
            // its own — never the section's first one.
            const showRef = (r) => {
                if (!r) return "";
                try { return this.plugin.urlRef_displayRef(String(r)) || ""; } catch (e) { return ""; }
            };
            // A bar whose note carries a granular highlight says so in its
            // title: the reference it names is shown starred ("Genesis 1:1*"),
            // the same mark the link's own text has.
            // The bar's own record answers whether it marks words. Older
            // records (or a copy that dropped the field) do not, and the
            // highlight is still recoverable: the reference URL the bar was
            // built from carries the fragment, and the link's own text its
            // "*" — so a bar either way is titled with the starred reference.
            const hlSpec = (() => {
                if (Array.isArray(info.hl) && info.hl.length) return info.hl;
                try {
                    const fromRaw = parseHighlightSpec(String(info.refRaw || ""));
                    if (fromRaw && fromRaw.length) return fromRaw;
                } catch (e) { /* as written */ }
                return /\*\s*$/.test(String(info.refText || "")) ? [{}] : null;
            })();
            const ownRefKey = String(info.ownCanon || info.crossRef || info.searchRef || "");
            const starFor = (label, canon) => {
                if (!hlSpec) return label;
                const c = String(canon || "");
                // Only the reference the highlight belongs to: a note naming
                // several passages stars that one, not its siblings.
                if (ownRefKey && c && c !== ownRefKey) return label;
                return withHighlightStar(label, true);
            };
            // Two-line title. Top: "Type - Title", bottom:
            // "Reference (Source)". Any part that is absent is not shown, and
            // if the whole top line is empty the reference takes its place so
            // the header never goes blank.
            // A crosslink opens the section it was written in, so its title
            // bar carries that section's reference — the same reference an
            // ordinary bar on that section shows — not the linked verse.
            // A note or segment whose passage is several references names all
            // of them, one after another, comma delimited. A bar of such a note
            // still sits at its own reference; this line is the note's.
            const refListText = Array.isArray(info.refList)
                ? info.refList.map(r => starFor(showRef(r), r)).filter(Boolean).join(", ")
                : "";
            // The references the title names, each with the canonical range it
            // links to: the bar's own passage(s). A note whose bar has no
            // passage at all has nothing to link to and keeps plain text.
            const anchorPairs = [];
            if (Array.isArray(info.refList) && info.refList.length) {
                for (const r of info.refList) {
                    const t = showRef(r);
                    if (t) anchorPairs.push([starFor(t, r), String(r)]);
                }
            }
            if (!anchorPairs.length) {
                const c = info.parentCanon || info.ownCanon;
                const t = showRef(c);
                if (t) anchorPairs.push([starFor(t, c), String(c)]);
            }
            // A note or segment with no anchor reference is titled by its title
            // alone. Falling back on the crosslink's own verse labelled a
            // note's header with a link it merely mentions — the one place a
            // crosslink was named where none is named anywhere else.
            const hasTitle = !!(info.title && String(info.title).trim());
            const anchorText = refListText || starFor(showRef(info.parentCanon) || showRef(info.ownCanon), info.ownCanon || info.parentCanon);
            const refLabelText = anchorText || (hasTitle ? ""
                : (starFor(showRef(info.crossRef) || showRef(info.refRaw), info.crossRef || info.refRaw) || info.refText || ""));
            // Top: "Reference - Title". Bottom: "Type (Source)".
            const topParts = [refLabelText, info.title].filter(v => v && String(v).trim());
            const topText = topParts.join(" - ");
            const bottomType = info.type && String(info.type).trim() ? String(info.type).trim() : "";
            const bottomSource = info.source && String(info.source).trim() ? String(info.source).trim() : "";
            const bottomText = bottomSource ? (bottomType ? bottomType + " (" + bottomSource + ")" : "(" + bottomSource + ")") : bottomType;
            // Title, with the anchor reference drawn as a link to its passage
            // and the note's own title as plain text after it. The link uses
            // the same hover pipeline as any other reference (LinkPopout), so
            // resting on it previews the verses before the click.
            while (titleEl.firstChild) titleEl.removeChild(titleEl.firstChild);
            let titleWrote = false;
            // The highlight groups that belong to this anchor's reference:
            // only the reference the highlight is on, never its siblings.
            const hlGroupsFor = (canon) => {
                const usable = (Array.isArray(hlSpec) ? hlSpec : [])
                    .filter(g => g && Array.isArray(g.ranges) && g.ranges.length);
                if (!usable.length) return null;
                const c = String(canon || "");
                if (ownRefKey && c && c !== ownRefKey) return null;
                return usable;
            };
            if (anchorPairs.length) {
                anchorPairs.forEach(([label, canon], i) => {
                    if (i) titleEl.appendText(", ");
                    titleEl.appendChild(this._passageLink(label, canon, webviewEl, info.colour, hlGroupsFor(canon)));
                });
                titleWrote = true;
            }
            if (hasTitle) {
                if (titleWrote) titleEl.appendText(" - ");
                titleEl.appendText(String(info.title).trim());
                titleWrote = true;
            }
            if (!titleWrote) titleEl.setText(bottomText || info.label || "");
            titleEl.style.fontWeight = "700";
            titleEl.style.fontSize = "15px";
            titleEl.style.color = darkText ? "#3a3a3a" : "#ffffff";
            const refEl = header.createDiv({ cls: "step-bar-popover-ref" });
            // A bar standing for several notes (or several sections of one
            // list) says so: "1 of 3". Clicking the bar steps through them.
            // The bottom line is "Type (Source)". If the top line is empty the
            // type is already shown there, so only the source is repeated here.
            renderMetaLine(refEl, topText ? bottomType : "", bottomSource,
                this.plugin.app, info.path || "", topText ? "" : (info.label || ""),
                refLabelText ? (info.parentCanon || info.ownCanon || info.crossRef || info.refRaw || "") : "");
            if (hit.stackCount > 1) {
                refEl.appendText("   \u00b7   " + ((hit.stackPos || 0) + 1) + " of " + hit.stackCount);
            }
            refEl.style.fontSize = "12px";
            refEl.style.color = darkText ? "rgba(58,58,58,0.75)" : "rgba(255,255,255,0.8)";
            const btns = header.createDiv({ cls: "step-bar-popover-buttons" });
            btns.style.position = "absolute";
            btns.style.top = "6px";
            btns.style.right = "6px";
            btns.style.display = "flex";
            btns.style.flexDirection = "row";
            btns.style.gap = "4px";
            // Lucide svgs size via width:1em; a tiny inherited font-size collapses
            // them to a dot. Pin explicit pixel size + colour on the svg.
            const hardenIcon = (btn) => {
                const svg = btn.querySelector("svg");
                if (!svg) return;
                const col = darkText ? "#3a3a3a" : "#ffffff";
                for (const k of ["width", "height"]) {
                    svg.setAttribute(k, "16");
                    svg.style[k] = "16px";
                }
                svg.style.stroke = col;
                svg.style.display = "block";
            };
            // A note opened from a Wider References row carries no buttons of
            // its own: every option it needs is on the stretched bar the row
            // becomes, which is its title bar. Its header (kept only for a
            // crosslink, which needs the note's own title) is then pure title.
            if (pinned && !adjacent) {
                // One factory for every header button: four of them now, all
                // the same size, hover and icon sizing.
                const mkBtn = (icon, label) => {
                    const b = btns.createEl("button", { cls: "step-bar-popover-btn" });
                    b.style.background = "transparent";
                    b.style.border = "none";
                    b.style.borderRadius = "50%";
                    b.style.width = "26px";
                    b.style.height = "26px";
                    b.style.padding = "0";
                    b.style.fontSize = "16px"; // em-sized icons must not inherit a tiny font
                    b.style.display = "flex";
                    b.style.alignItems = "center";
                    b.style.justifyContent = "center";
                    b.style.cursor = "pointer";
                    b.addEventListener("mouseenter", () => { b.style.background = "rgba(128,128,128,0.35)"; });
                    b.addEventListener("mouseleave", () => { b.style.background = "transparent"; });
                    setIcon(b, icon);
                    hardenIcon(b);
                    b.setAttribute("aria-label", label);
                    return b;
                };
                // Where this note actually lives, and which reference it is
                // filed under. A typed note is in the notes folder; an ordinary
                // note records its real path.
                const notePathOf = () => info.path || (folder ? `${folder}/${base}.md` : `${base}.md`);
                const noteCanonOf = () => info.ownCanon || info.parentCanon || info.refRaw || "";

                // Edit: the same window a new note is written in, over this
                // note's existing text.
                const editBtn = mkBtn("lucide-pencil", "Edit note text");
                editBtn.addEventListener("click", async (ev) => {
                    ev.stopPropagation();
                    try {
                        const path = notePathOf();
                        const f = this.plugin.app.vault.getAbstractFileByPath(path);
                        if (!f) { new Notice("The note could not be found."); return; }
                        // Editing cancels back to the note as it is now, so
                        // Cancel is a true discard rather than a delete.
                        const before = await this.plugin.app.vault.read(f);
                        const canon = noteCanonOf();
                        closePinned();
                        await this.plugin.openNoteEditorPopout({
                            path,
                            mode: "edit",
                            undo: { kind: "list", path, before },
                            canons: canon ? [canon] : [],
                            sectionTitle: (info && info.title) || ""
                        });
                    } catch (e) {
                        new Notice("Could not edit the note: " + (e && e.message ? e.message : e));
                    }
                });

                // Delete: the section goes, link line and all, so the bar goes
                // with it. Other sections and the file's frontmatter stay.
                const delBtn = mkBtn("lucide-trash-2", "Delete note");
                delBtn.addEventListener("click", async (ev) => {
                    ev.stopPropagation();
                    try {
                        const path = notePathOf();
                        closePinned();
                        if (await this.plugin.deleteNoteFor(path, noteCanonOf(), (info && info.title) || "")) {
                            new Notice("Note deleted.");
                        }
                    } catch (e) {
                        new Notice("Could not delete the note: " + (e && e.message ? e.message : e));
                    }
                });

                const openBtn = btns.createEl("button", { cls: "step-bar-popover-btn" });
                openBtn.style.background = "transparent";
                openBtn.style.border = "none";
                openBtn.style.borderRadius = "50%";
                openBtn.style.width = "26px";
                openBtn.style.height = "26px";
                openBtn.style.padding = "0";
                openBtn.style.fontSize = "16px"; // em-sized icons must not inherit a tiny font
                openBtn.style.display = "flex";
                openBtn.style.alignItems = "center";
                openBtn.style.justifyContent = "center";
                openBtn.style.cursor = "pointer";
                openBtn.addEventListener("mouseenter", () => { openBtn.style.background = "rgba(128,128,128,0.35)"; });
                openBtn.addEventListener("mouseleave", () => { openBtn.style.background = "transparent"; });
                setIcon(openBtn, "lucide-arrow-up-right");
                hardenIcon(openBtn);
                openBtn.setAttribute("aria-label", "Open in Obsidian at this reference");
                openBtn.addEventListener("click", async (ev) => {
                    ev.stopPropagation();
                    await goToNote();
                    closePinned();
                });
                const closeBtn = btns.createEl("button", { cls: "step-bar-popover-btn" });
                closeBtn.style.background = "transparent";
                closeBtn.style.border = "none";
                closeBtn.style.borderRadius = "50%";
                closeBtn.style.width = "26px";
                closeBtn.style.height = "26px";
                closeBtn.style.padding = "0";
                closeBtn.style.fontSize = "16px"; // em-sized icons must not inherit a tiny font
                closeBtn.style.display = "flex";
                closeBtn.style.alignItems = "center";
                closeBtn.style.justifyContent = "center";
                closeBtn.style.cursor = "pointer";
                closeBtn.addEventListener("mouseenter", () => { closeBtn.style.background = "rgba(128,128,128,0.35)"; });
                closeBtn.addEventListener("mouseleave", () => { closeBtn.style.background = "transparent"; });
                setIcon(closeBtn, "lucide-x");
                if (!closeBtn.querySelector("svg")) {
                    // Last resort: guaranteed-visible unicode cross
                    closeBtn.setText("\u2715");
                    closeBtn.style.color = darkText ? "#3a3a3a" : "#ffffff";
                    closeBtn.style.fontSize = "14px";
                    closeBtn.style.lineHeight = "26px";
                }
                hardenIcon(closeBtn);
                closeBtn.setAttribute("aria-label", "Close");
                closeBtn.addEventListener("click", (ev) => {
                    ev.stopPropagation();
                    closePinned();
                });
            } else {
                btns.addClass("step-bar-popover-buttons-hidden");
            }

            // Set up while the box is already on screen but before the markdown
            // render below (which is a real await): a press in that window used
            // to hit a header with no drag listener, so the first drag after
            // pinning did nothing and had to be repeated.
            if (pinned) {
                // Vertical-only resize handle along the bottom edge: drag down
                // to make the box taller (content scrolls inside).
                const grip = body.createDiv({ cls: "step-bar-popover-grip" });
                grip.style.position = "absolute";
                grip.style.left = "0";
                grip.style.right = "0";
                grip.style.bottom = "0";
                grip.style.height = "9px";
                grip.style.cursor = "ns-resize";
                grip.style.zIndex = "10";
                grip.style.background = "transparent";
                let vresize = null;
                grip.addEventListener("pointerdown", (ev) => {
                    ev.preventDefault();
                    vresize = { sy: ev.clientY, h: body.offsetHeight };
                    grip.setPointerCapture(ev.pointerId);
                });
                grip.addEventListener("pointermove", (ev) => {
                    if (!vresize) return;
                    body.dataset.stepUserH = "1";
                    const h = Math.max(80, vresize.h + ev.clientY - vresize.sy);
                    body.style.height = h + "px";
                    // A box hung from the bottom of the page grows upwards, or
                    // its lower edge would walk off the page as it is resized.
                    if (body.dataset.stepVsSide === "bottom" && !body.dataset.stepUserMoved) {
                        body.style.top = Math.round(Math.max(box.top, box.top + box.height - 8 - h)) + "px";
                    }
                });
                const endV = () => { vresize = null; };
                grip.addEventListener("pointerup", endV);
                grip.addEventListener("pointercancel", endV);
                entry.hide = () => { try { body.remove(); } catch (e) {} };

                // Drag by the header. Listeners go on document while dragging:
                // element capture is unreliable here because Obsidian's
                // HoverPopover owns the element and can re-render it mid-drag.
                // Drag the box. Deliberately capture-free: element pointer
                // capture can be lost the moment anything re-renders the
                // header (which happens on notes whose popover body is rebuilt,
                // e.g. one referencing its own section), and a spurious
                // `lostpointercapture` used to end the drag on its first tick.
                // Everything runs off window-level capture listeners instead.
                // Deliberately no `blur` listener: the first press on this box
                // is what moves focus off the STEP <webview>, which fires a
                // window blur mid-press. Ending the drag on that blur is what
                // made the first drag after pinning do nothing at all; a
                // pointermove with no button held ends it instead.
                let drag = null;
                let dragRaf = false;
                // A note hanging off a Wider References row is not movable: the
                // row's stretched bar and the note are one unit, and dragging
                // the note off would leave its title bar behind on the list.
                const canDrag = !adjacent;
                const onDragMove = (ev) => {
                    if (!drag) return;
                    if (ev.pointerId !== undefined && drag.pid !== ev.pointerId) return;
                    // A move with no button held means the release happened
                    // somewhere we never saw (outside the window). End here
                    // rather than let the box follow the bare pointer.
                    if (ev.buttons === 0) { onDragEnd({ type: "cancel" }); return; }
                    const dx = ev.clientX - drag.sx;
                    const dy = ev.clientY - drag.sy;
                    if (!dx && !dy) return;
                    drag.moved = true;
                    body.style.left = Math.max(0, drag.l + dx) + "px";
                    body.style.top = Math.max(0, drag.t + dy) + "px";
                };
                const onDragEnd = (ev) => {
                    if (!drag) return;
                    // Ignore a pointerup/cancel that belongs to another pointer.
                    if (ev && ev.pointerId !== undefined && drag.pid !== undefined &&
                        ev.pointerId !== drag.pid) return;
                    // A pointerup while the button is still reported down, or a
                    // pointercancel we did not ask for, must not kill the drag.
                    if (ev && ev.type === "pointerup" && ev.buttons) return;
                    drag = null;
                    dragRaf = false;
                    this._barDragging = false;
                    try { body.style.userSelect = ""; body.style.cursor = ""; } catch (e) {}
                    window.removeEventListener("pointermove", onDragMove, true);
                    window.removeEventListener("pointerup", onDragEnd, true);
                    window.removeEventListener("pointercancel", onDragEnd, true);
                };
                if (canDrag) header.style.cursor = "move";
                header.style.touchAction = "none";
                header.style.userSelect = "none";
                const startDrag = (ev) => {
                    if (!canDrag || drag) return;
                    if (ev.button !== undefined && ev.button !== 0) return;
                    const t = ev.target;
                    if (t && t.closest && t.closest("button, a, .step-bar-popover-grip")) return;
                    const r = body.getBoundingClientRect();
                    // The box is right-aligned with translateX(-100%); drop the
                    // transform before dragging or it jumps a full width left.
                    body.style.transform = "none";
                    body.style.left = r.left + "px";
                    body.style.top = r.top + "px";
                    // Where the reader put it is where it stays.
                    body.dataset.stepUserMoved = "1";
                    drag = { sx: ev.clientX, sy: ev.clientY, l: r.left, t: r.top, pid: ev.pointerId, moved: false };
                    // Stop hover handling for the duration of the drag.
                    this._barDragging = true;
                    clearTimeout(this._barOpenTimer);
                    clearTimeout(this._hoverCloseTimer);
                    try { body.style.userSelect = "none"; body.style.cursor = "grabbing"; } catch (e) {}
                    // Nothing else in Obsidian gets to see this press: link
                    // handling, page preview and the editor all bail out.
                    try { ev.preventDefault(); } catch (e) {}
                    try { ev.stopPropagation(); } catch (e) {}
                    window.addEventListener("pointermove", onDragMove, true);
                    window.addEventListener("pointerup", onDragEnd, true);
                    window.addEventListener("pointercancel", onDragEnd, true);
                };
                // One entry point only, and it is the header: the markdown
                // body keeps its own pointer behaviour so text there can be
                // selected and links clicked, and pressing it never moves the
                // box. A single capture listener, so a press fires startDrag
                // exactly once (an old body+header pair fired it twice and the
                // second pass could clear the drag state).
                header.addEventListener("pointerdown", startDrag, true);
            }

            const mdEl = body.createDiv({ cls: "step-bar-popover-body" });
            // The note this markdown was rendered from. The links in it live
            // in no workspace view (the popover is a bare div on the
            // document), so a highlight written onto one of them needs the
            // path to find the note to rewrite.
            try {
                mdEl.dataset.stepNotePath = sourcePath;
                body.dataset.stepNotePath = sourcePath;
            } catch (e) { /* dataset gone */ }
            mdEl.style.padding = "8px 14px 10px 14px";
            // The markdown body is its own scroll container: the title block
            // above it stays put and the note scrolls underneath. Without
            // min-height:0 a flex child refuses to shrink, so the box grows
            // instead of scrolling and the wheel does nothing.
            mdEl.style.flex = "1 1 auto";
            mdEl.style.minHeight = "0";
            mdEl.style.overflowY = "auto";
            mdEl.style.overflowX = "hidden";
            mdEl.style.overscrollBehavior = "contain";
            // Wheel over the popover scrolls the note even if the pointer is
            // over the title block or the box's padding.
            body.addEventListener("wheel", (ev) => {
                if (!mdEl.style.display || mdEl.style.display === "none") return;
                if (mdEl.scrollHeight <= mdEl.clientHeight) return;
                mdEl.scrollTop += ev.deltaY;
                ev.preventDefault();
            }, { passive: false });
            try {
                await MarkdownRenderer.render(this.plugin.app, info.text || "", mdEl, sourcePath, this.plugin);
            } catch (e) {
                mdEl.setText(info.text || "");
            }

            // MarkdownRenderer hands links over to Obsidian's tooltip system
            // (title/aria-label + listeners), which normal reading views
            // suppress but a bare div in a custom panel does not — hence the
            // black URL box on hover.
            this.plugin.stripLinkTooltips(mdEl, sourcePath);


            // Every place the linked passage is mentioned in the note.
            const needles = [];
            if (info.searchRef) {
                const parts = String(info.searchRef).split("-")[0].split(".");
                needles.push(String(info.searchRef).replace(/\./g, " "));
                // "Genesis.3.15" also reads as "Genesis 3:15" in prose.
                if (parts.length >= 3) needles.push(parts[0] + " " + parts[1] + ":" + parts[2]);
            }
            // Every spelling a reference can take in prose: "Genesis.3.15",
            // "Genesis 3 15", "Genesis 3:15", "Genesis 3.15".
            [info.searchRef, info.refRaw].filter(Boolean).forEach((r) => {
                const plain = String(r).replace(/\./g, " ");
                needles.push(plain);
                String(r).split("-")[0].split(".").length >= 3 && needles.push(plain.replace(/(\d+) (\d+)$/, "$1:$2"));
                needles.push(String(r).split("-")[0]);
            });
            if (info.refText) needles.push(info.refText);
            // A note's own bar shows the note unmarked, at the top. Only a
            // crosslink marks and scrolls to its reference.
            let mentions = info.noMentions ? [] : this.plugin.findMentions(mdEl, info.searchRef, needles, info.colour);
            // Skip the note's own heading line, which carries the same reference
            // text as this crosslink. The crosslink's spot in the body is the
            // first mention worth marking.
            if (info.dropFirstMention && mentions.length) {
                const firstBlock = mdEl.firstElementChild;
                while (mentions.length > 1 && firstBlock &&
                    (firstBlock === mentions[0] || firstBlock.contains(mentions[0]))) {
                    mentions.shift();
                }
            }

            // Match heights: measure the natural content height (header + body)
            // at the popover's final width and use it for both the hover state
            // and the pinned state, capped at 60% of the viewport. Below the cap
            // the content scrolls.
            //
            // The width has to settle first: `max-content` is only resolved by
            // layout, and the markdown inside wraps to whatever width it ends up
            // with. Measuring before that produces a height for the wrong wrap
            // (far too tall when the box is measured narrow), which is why some
            // notes came out much longer than their content. Measure with the
            // height/max-height off, read the body's own scrollHeight, then cap.
            // Fixed vertical length: half the old 60vh cap. Content past it
            // scrolls inside; the box never grows to fit the whole note.
            const capH = () => Math.max(180, Math.round(window.innerHeight * 0.3));
            let fittedH = 0;
            const fitHeight = () => {
                // Once the user has dragged the box taller, their height wins.
                if (body.dataset.stepUserH) return;
                // A collapsed note (title bar only) has no content to size to.
                if (body.classList.contains("step-bar-popover-collapsed")) {
                    body.style.height = "auto";
                    body.style.maxHeight = "none";
                    body.style.overflow = "hidden";
                    return;
                }
                fittedH = capH();
                body.style.maxHeight = fittedH + "px";
                body.style.height = fittedH + "px";
                body.style.overflow = "hidden";
                // One scroller only, and it is the markdown element: two nested
                // scrollbars fought each other and swallowed the wheel.
                body.style.overflowY = "hidden";
            };
            fitHeight();
            // The box has its height now, so its end of the page can be
            // chosen: bottom when the pointer came from the top half, top when
            // it came from the bottom half.
            if (!adjacent) this._placeBarVert(body, box, hit);
            // Re-measure once layout has settled, in case the initial pass ran
            // before the width resolved (that produced the over-tall boxes).
            requestAnimationFrame(() => requestAnimationFrame(() => {
                try {
                    fitHeight();
                    if (!adjacent) this._placeBarVert(body, box, hit);
                    if (pinned && !collapsedPopover) body.style.height = fittedH + "px";
                    if (mentions.length) scrollToMention(0);
                } catch (e) {}
            }));
            // Late layout (webfonts, images, markdown embeds) can change the
            // wrapped height after the first two frames; settle the size again so
            // a slow-loading note doesn't stay measured at the fallback height.
            window.setTimeout(() => {
                try {
                    if (!body.isConnected) return;
                    fitHeight();
                    if (!adjacent) this._placeBarVert(body, box, hit);
                    if (pinned && !collapsedPopover) body.style.height = fittedH + "px";
                    if (mentions.length) scrollToMention(0);
                } catch (e) {}
            }, 180);

            // Scroll to the first mention, and (pinned) offer a counter button
            // to step through the rest.
            const scrollToMention = (i) => {
                const el = mentions[i];
                if (!el) return;
                // Whatever actually clips the content is the thing to scroll:
                // usually the markdown body, but HoverPopover may wrap it in a
                // scroller of its own. Walk up and take the innermost clipper
                // that overflows; fall back to the body.
                const isScroller = (n) => {
                    if (!n || n.nodeType !== 1 || n === document.body) return false;
                    if (n.scrollHeight <= n.clientHeight + 1) return false;
                    const oy = getComputedStyle(n).overflowY;
                    return oy === "auto" || oy === "scroll" || oy === "overlay";
                };
                let sc = null;
                for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
                    if (isScroller(n)) { sc = n; break; }
                }
                if (!sc && body.scrollHeight > body.clientHeight + 1) {
                    if (getComputedStyle(body).overflowY === "hidden") body.style.overflowY = "auto";
                    sc = body;
                }
                if (!sc) return;
                const cr = sc.getBoundingClientRect();
                const er = el.getBoundingClientRect();
                // Centre the mention in what is actually visible. The title bar
                // can overlap the top of the scroll area, so the covered strip
                // is not usable space: measure the visible box from the bar's
                // lower edge instead.
                const hr = header.getBoundingClientRect();
                const covered = Math.max(0, Math.min(hr.bottom - cr.top, cr.height));
                const usableTop = cr.top + covered;
                const usableH = Math.max(24, cr.height - covered);
                const target = usableTop + usableH / 2 - er.height / 2;
                const delta = er.top - target;
                if (Math.abs(delta) < 1) return;
                const max = sc.scrollHeight - sc.clientHeight;
                sc.scrollTop = Math.min(max, Math.max(0, sc.scrollTop + delta));
            };
            if (mentions.length) scrollToMention(0);

            if (pinned && mentions.length > 1) {
                let idx = 0;
                const counter = btns.createEl("button", { cls: "step-bar-popover-btn step-bar-popover-counter" });
                counter.style.width = "auto";
                counter.style.minWidth = "34px";
                counter.style.padding = "0 6px";
                counter.style.borderRadius = "10px";
                counter.style.fontSize = "11px";
                counter.style.fontFamily = "var(--font-interface)";
                counter.style.background = darkText ? "rgba(0,0,0,0.10)" : "rgba(255,255,255,0.18)";
                counter.style.color = darkText ? "#3a3a3a" : "#ffffff";
                counter.style.border = "none";
                counter.style.cursor = "pointer";
                counter.style.display = "flex";
                counter.style.alignItems = "center";
                counter.style.justifyContent = "center";
                counter.style.height = "22px";
                counter.style.marginTop = "0";
                counter.style.alignSelf = "center";
                counter.setText(`${idx + 1}/${mentions.length}`);
                counter.setAttribute("aria-label", "Next mention");
                // Stepper sits left of Open/Close.
                if (btns.firstChild !== counter) btns.insertBefore(counter, btns.firstChild);
                counter.addEventListener("pointerdown", (ev) => ev.stopPropagation());
                counter.addEventListener("click", (ev) => {
                    ev.stopPropagation();
                    ev.preventDefault();
                    idx = (idx + 1) % mentions.length;
                    counter.setText(`${idx + 1}/${mentions.length}`);
                    scrollToMention(idx);
                });
            }

            // A Bible-note section that holds nothing but the reference itself
            // (no prose, no images) collapses: only its coloured title bar shows.
            let collapsedPopover = false;
            try {
                const tmp = mdEl.cloneNode(true);
                // Links are content, not chrome: a body whose only text is a
                // link must still show. So anchors are kept here and also count
                // as content when deciding whether to collapse.
                const hasLink = !!mdEl.querySelector("a");
                tmp.querySelectorAll("img, video, audio, br, hr, .step-popover-mention").forEach(n => n.remove());
                // The reference can also arrive as plain text (a bare
                // "Genesis 3:15", the note's own title line, frontmatter), so
                // scrub every known spelling of it before deciding.
                let leftover = (tmp.textContent || "").replace(/[\s\u00a0]+/g, "");
                const strip = [info.refText, info.refRaw, info.searchRef];
                if (info.searchRef) {
                    const p = String(info.searchRef).split("-")[0].split(".");
                    strip.push(String(info.searchRef).replace(/\./g, " "));
                    if (p.length >= 3) { strip.push(p[0] + " " + p[1] + ":" + p[2]); strip.push(p[0] + " " + p[1] + "." + p[2]); }
                }
                strip.filter(Boolean).forEach((t) => {
                    const needle = String(t).replace(/[\s\u00a0]+/g, "");
                    if (!needle) return;
                    while (leftover.includes(needle)) leftover = leftover.split(needle).join("");
                });
                // Drop punctuation-only remains ("|", "—", "()", ":") too,
                // and the "*" a highlighted reference's link text carries.
                leftover = leftover.replace(/[|\-–—:;,·•·()\[\]{}"“”'’«»*]/g, "");
                if (!leftover && !hasLink) {
                    mdEl.style.display = "none";
                    mdEl.style.padding = "0";
                    body.classList.add("step-bar-popover-collapsed");
                    collapsedPopover = true;
                }
            } catch (e) {}

            if (pinned) {
                // Keep it where it is, movable and resizable, and stop the
                // HoverPopover from hiding itself when the mouse leaves it.
                body.classList.add("step-bar-popover-pinned");
                // HoverPopover re-positions its element on mousemove via a
                // transform; that fights the drag. Neutralise both hooks.
                try { if (typeof pop.position === "function") pop.position = () => {}; } catch (e) {}
                try { if (typeof pop.show === "function") pop.show = () => {}; } catch (e) {}
                const r = adjacent
                    ? { left: adjacent.left, top: adjacent.top }
                    : anchorEl.getBoundingClientRect();
                body.style.position = "fixed";
                body.style.width = adjacent ? adjacent.width + "px" : body.style.width;
                // Obsidian positions hover popovers with a CSS transform, which
                // would override left/top entirely and make the box refuse to
                // move. Take the transform off so the drag can use left/top.
                body.style.transform = "none";
                body.style.translate = "0 0";
                body.style.maxHeight = capH() + "px";
                body.style.inset = "auto";
                body.style.zIndex = adjacent
                    ? (pinned ? "1000020" : "1000038")
                    : (pinned ? "1000010" : "1000050");
                body.style.left = adjacent
                    ? adjacent.left + "px"
                    : Math.max(4, r.left - body.offsetWidth) + "px";
                body.style.top = r.top + "px";
                body.style.right = "auto";
                body.style.overflow = "hidden";
                body.style.minWidth = "240px";
                // Keep the measured height from the hover state (do not force a
                // fixed 210px), so pinning doesn't change the box's size. The
                // height must stay pinned too: with maxHeight:none the box just
                // grows to fit the whole note and there is nothing left to
                // scroll. Fixed height + the body's own scroller = scrollable.
                body.style.minHeight = collapsedPopover ? "0" : "80px";
                body.style.maxWidth = "560px";
                body.style.maxHeight = collapsedPopover ? "none" : capH() + "px";
                if (!collapsedPopover) body.style.height = capH() + "px";

            }

            if (collapsedPopover) {
                body.style.height = "auto";
                body.style.minHeight = "0";
                body.style.maxHeight = "none";
                body.style.overflow = "hidden";
                body.style.padding = "0";
            }

            // Layout (and, when pinned, repositioning) lands a frame or two after
            // the box is built; re-run the jump until it sticks.
            if (mentions.length) {
                requestAnimationFrame(() => {
                    scrollToMention(0);
                    requestAnimationFrame(() => {
                        scrollToMention(0);
                        requestAnimationFrame(() => scrollToMention(0));
                    });
                });
            }

            entry.anchorEl = anchorEl;

            // Obsidian sets its own stacking on show; re-assert ours a frame
            // later so a hover note always sits above a pinned one.
            const wantZ = adjacent
                ? (pinned ? "1000020" : "1000038")
                : (pinned ? "1000010" : "1000050");
            const reassertZ = () => { try { body.style.zIndex = wantZ; } catch (e) {} };
            reassertZ();
            requestAnimationFrame(() => { reassertZ(); requestAnimationFrame(reassertZ); });
            entry.adjacent = adjacent;
            return entry;
        };

        // Leaving the window kills any open (unpinned) popover
        this.plugin.registerDomEvent(document, "mouseleave", () => {
            // Pointer has left the window: no bar can be under it any more.
            this._lastBarHit = null;
            this._scheduleHoverClose();
        });
    }

    // Close everything this panel owns: the hover note and the pinned note.
    closeAll() {
        try { if (this._closeBarPopover) this._closeBarPopover(); } catch (e) {}
    }
}
class LinkPopout {
    // The verse-text preview for a STEP link: the box that appears when the
    // pointer rests on a reference — in a note, in reading view, or inside a
    // gutter-bar popout. One box at a time, owned entirely by this class.
    //
    // It reads nothing but the plugin's reference helpers: urlPrefix,
    // urlRef_url, urlRef_urlRef, inputRef_urlRef, urlRef_verseListArray,
    // isLocalStepRunning.

    constructor(plugin) {
        this.plugin = plugin;
        // The live box, or null. One at a time.
        this.active = null;
        // Canonical reference the box is showing. Keeps mouseover, which fires
        // repeatedly over child elements, from rebuilding the same box.
        this._key = null;
        this._hideTimer = null;
        // True while the pointer is on the box itself. The box outlives the
        // link it came from, so leaving the link starts a hide timer that
        // fires after the pointer has already arrived here; the timer re-checks
        // this instead of cancelling itself.
        this._inPreview = false;
    }

    mount() {
        // Popouts are separate windows with their own document: a listener on
        // the main document never sees a mouseover inside one. Every document
        // the reference can be written in gets its own listener.
        this._docs = new WeakSet();
        this._mountDoc(document);
        try {
            this.plugin.app.workspace.iterateAllLeaves((leaf) => {
                const d = leaf && leaf.view && leaf.view.containerEl
                    ? leaf.view.containerEl.ownerDocument : null;
                if (d) this._mountDoc(d);
            });
        } catch (e) { /* older API: main window only */ }
        this.plugin.registerEvent(this.plugin.app.workspace.on("window-open", (win) => {
            const d = win && (win.doc || win.document);
            if (d) this._mountDoc(d);
        }));
    }

    _mountDoc(doc) {
        if (!doc || this._docs.has(doc)) return;
        this._docs.add(doc);
        this.plugin.registerDomEvent(doc, "mouseover", (evt) => this._onMouseOver(evt));
        // The box belongs to the window it was opened in; leaving that window
        // strands it, since no mouseleave on the link will fire.
        const win = doc.defaultView;
        if (win) {
            this.plugin.registerDomEvent(win, "mouseout", (evt) => {
                if (evt.relatedTarget || this._inPreview) return;
                // The pointer leaving the window (or an element being replaced
                // under it) is not the reader leaving the box they have just
                // selected words in.
                if (this._selectingInBox || this._selectionIn(this.active)) return;
                // Nor is it, for a moment, right after the words were recorded
                // and the selection that held the box open went with them.
                const held = this.active && this.active._stepHold;
                if (held && held > Date.now()) {
                    try { if (this.active._stepScheduleHide) this.active._stepScheduleHide(); } catch (e) {}
                    return;
                }
                this.hide();
            });
        }
    }

    destroy() {
        this.hide();
    }

    // The note a link was rendered from: the file of the view holding it, or
    // the path stamped on the container that rendered it (a bar popover's
    // note, which lives in no view at all). Empty when neither answers.
    _notePathOf(linkEl) {
        if (!linkEl) return "";
        try {
            let view = null;
            this.plugin.app.workspace.iterateAllLeaves((leaf) => {
                if (view) return;
                const v = leaf && leaf.view;
                if (v && v.containerEl && linkEl.closest && v.containerEl.contains(linkEl)) view = v;
            });
            if (view && view.file && view.file.path) return view.file.path;
        } catch (e) { /* fall through to the stamped path */ }
        try {
            const holder = linkEl.closest && linkEl.closest("[data-step-note-path]");
            if (holder) return holder.getAttribute("data-step-note-path") || "";
        } catch (e) { /* none */ }
        return "";
    }

    // The markdown source line a Live Preview element sits on, read from the
    // CodeMirror view. A collapsed link in Live Preview is drawn as just its
    // label ("Psalms 107"): the URL — and so its #h highlight — is in the
    // note's source and nowhere in the DOM. The source line is the only place
    // it can be read from when the link is not expanded.
    _sourceLineOf(targetEl) {
        try {
            const root = targetEl.closest && (targetEl.closest(".cm-editor") || targetEl.closest(".cm-content"));
            if (!root) return "";
            const views = [];
            try {
                const ws = this.plugin.app.workspace;
                if (ws && ws.activeEditor && ws.activeEditor.editor) views.push(ws.activeEditor.editor);
            } catch (e) { /* no active editor */ }
            try {
                const ws = this.plugin.app.workspace;
                ws.iterateAllLeaves((leaf) => {
                    const v = leaf && leaf.view;
                    const ed = v && (v.editor || (v.getViewData && v.editor));
                    if (ed) views.push(ed);
                });
            } catch (e) { /* leaves unavailable */ }
            for (const ed of views) {
                const cm = ed && ed.cm;
                if (!cm || !cm.dom || !cm.dom.contains(targetEl)) continue;
                if (typeof cm.posAtDOM !== "function" || !cm.state || !cm.state.doc) continue;
                const pos = cm.posAtDOM(targetEl, 0);
                const line = cm.state.doc.lineAt(pos);
                if (line) return line.text;
            }
        } catch (e) { /* no source line */ }
        return "";
    }

    // The reference under the pointer as a STEP URL, or "".
    _urlUnder(targetEl) {
        if (!targetEl || !targetEl.closest) return "";
        const prefix = this.plugin.urlPrefix;

        const attrUrl = (el) => {
            if (!el || !el.getAttribute) return "";
            const v = (el.getAttribute("data-href") || el.getAttribute("href") || "").trim();
            if (v && v.startsWith(prefix)) return v;
            try {
                const p = el.href;
                if (typeof p === "string" && p.startsWith(prefix)) return p;
            } catch (e) { /* not an anchor */ }
            return "";
        };

        // A rendered link — reading view's <a>, or Live Preview's link span,
        // which has no href and carries the URL in data-href only. This must
        // come before the line text below: in Live Preview the line's text is
        // just the link's words.
        const a = targetEl.closest("a[href], a[data-href], [data-href], .cm-underline");
        if (a) {
            const u = attrUrl(a);
            if (u) return u;
        }

        const lineParent = targetEl.closest(".cm-line");
        if (lineParent) {
            // The link is expanded for editing: the URL is plain text on the line.
            const m = lineParent.textContent.match(/https?:\/\/[^\s)]+/);
            if (m) return m[0];
            // Any element in the line that carries the URL as an attribute.
            let found = "";
            try {
                lineParent.querySelectorAll("[data-href], a[href]").forEach((el) => {
                    if (!found) found = attrUrl(el);
                });
            } catch (e) { /* none */ }
            if (found) return found;

            // A collapsed Live Preview link: only its label is on screen. Read
            // the markdown source line and take the link with that label —
            // that is the URL as written, highlight fragment and all.
            const labelEl = targetEl.closest(".cm-underline, .cm-link, .cm-hmd-internal-link") || targetEl;
            const label = (labelEl.textContent || "").trim();
            const src = this._sourceLineOf(targetEl);
            if (src) {
                const re = /\[([^\]]*)\]\(\s*(https?:\/\/[^\s)]+)\s*\)/g;
                let lm;
                const urls = [];
                let byLabel = "";
                while ((lm = re.exec(src)) !== null) {
                    const url = lm[2];
                    if (!url.startsWith(prefix)) continue;
                    urls.push(url);
                    if (label && lm[1].trim() === label) { byLabel = url; break; }
                }
                if (byLabel) return byLabel;
                // One STEP link on the line: it can only be that one.
                if (urls.length === 1) return urls[0];
            }
        }

        // Bare reference text rendered as a link by the editor or by a note's
        // markdown ("Gen 3:16" with no href yet).
        const u = targetEl.closest(".cm-underline");
        if (u) {
            const t = (u.textContent || "").trim();
            const refPattern =
                /^[1-3]?\s*[A-Za-z]+(?:\s+[A-Za-z]+)*(?:\s+\d+(?::\d+)?(?:\s*-\s*\d+(?::\d+)?)?)?$/;
            if (refPattern.test(t)) {
                const urlRef = this.plugin.inputRef_urlRef(t);
                if (urlRef) {
                    const builtUrl = this.plugin.urlRef_url(urlRef);
                    if (builtUrl) return builtUrl;
                }
            }
        }

        return "";
    }

    _onMouseOver(evt) {
        // A hover inside the box we drew is not a new hover of a reference:
        // the box is not inside any link, and rebuilding it (or closing it) on
        // an event from its own words would take away the passage the reader
        // is reading (and selecting) inside it.
        const own = this.active;
        if (own && evt.target && own.contains && own.contains(evt.target)) return;
        // Mid-drag in the box the pointer may cross a link on its way; the
        // box must survive the selection being made in it.
        if (this._selectingInBox) return;

        const url = this._urlUnder(evt.target);
        if (!url || !url.startsWith(this.plugin.urlPrefix)) return;

        // The key includes the highlight fragment: a link whose highlight
        // just changed looks like the same reference, but the box must be
        // rebuilt to show the new marks.
        const frag = (String(url).match(HL_FRAGMENT_RE) || [""])[0];
        const refKey = this.plugin.urlRef_url(url) + "|" + frag;
        if (this._key === refKey) return;

        // Any new reference clears leftover highlights.
        this.clearHighlights();
        // hide() clears _key, so set it afterwards or the guard above would
        // swallow this very hover.
        this.hide();
        this._key = refKey;

        this._open(url, evt).catch(() => {});
    }

    // The spinner stylesheet, injected once. Small and self-contained so it
    // needs nothing from a theme or from styles.css.
    _ensureStyles(doc) {
        const d = doc || document;
        if (d.getElementById("step-linker-popout-style")) return;
        const style = d.createElement("style");
        style.id = "step-linker-popout-style";
        style.textContent = [
            ".step-popover-spinner {",
            "  width: 15px; height: 15px; box-sizing: border-box;",
            "  border-radius: 50%;",
            "  border: 2px solid var(--background-modifier-border);",
            "  border-top-color: var(--interactive-accent);",
            "  animation: step-popover-spin 0.7s linear infinite;",
            "}",
            "@keyframes step-popover-spin { to { transform: rotate(360deg); } }"
        ].join("\n");
        d.head.appendChild(style);
    }

    // Show the box immediately with a spinner, so a slow reference reads as
    // "working", not as an empty box. No text: the surface is themed and the
    // animation says it.
    _showLoading(pop) {
        if (pop) { pop.style.width = "460px"; this._position(pop); }
        this._ensureStyles(pop && pop.ownerDocument);
        pop.innerHTML =
            '<div style="display:flex;align-items:center;justify-content:center;padding:1px 0">' +
            '<span class="step-popover-spinner"></span></div>';
        if (pop === this.active) pop.style.visibility = "visible";
    }

    // Build the box empty and hidden, position it, then reveal it once it has
    // something to show. No loading placeholder: an empty dark box that says
    // "Loading…" is exactly what this used to get wrong.
    _build(evt, url) {
        // Built in the document that raised the event, so it renders in the
        // same window as the link — a box appended to the main document is
        // invisible inside a popout.
        const doc = (evt.target && evt.target.ownerDocument) || document;
        const win = doc.defaultView || window;
        this._ensureStyles(doc);
        const pop = doc.createElement("div");
        pop.classList.add("step-popover");
        Object.assign(pop.style, {
            position: "fixed",
            left: "-9999px",
            top: "-9999px",
            visibility: "hidden",
            // Same surface as the gutter-bar popouts, so the two read as one
            // family instead of the old hard-coded dark box.
            background: "var(--background-primary)",
            color: "var(--text-normal)",
            border: "1px solid var(--background-modifier-border)",
            borderRadius: "var(--radius-m, 8px)",
            padding: "12px 14px",
            width: "460px",
            maxWidth: "calc(100vw - 24px)",
            maxHeight: "350px",
            overflowY: "auto",
            boxShadow: "0 4px 18px rgba(0,0,0,0.28)",
            // The scripture-text preview is the top layer: it must sit above
            // every bar, note and Wider References list.
            zIndex: "1000060",
            fontSize: "13.5px",
            lineHeight: "1.6",
            fontFamily: "var(--font-interface)",
            // Obsidian sets user-select: none on body, and this box is a
            // child of it: without this the passage text cannot be selected
            // at all, so the selection that marks words can never be made.
            userSelect: "text",
            webkitUserSelect: "text"
        });

        doc.body.appendChild(pop);

        // The anchor is remembered, not the resulting position: the box
        // changes width after this (the narrow "Passage visible" label, then
        // the wide text), and each width has its own rightmost position.
        const vw = win.innerWidth;
        const margin = 12;

        // The element the reference is written in. A whole line is a poor
        // anchor (it spans the pane), so prefer the link or the reference run.
        const anchorEl = (evt.target && evt.target.closest)
            ? (evt.target.closest("a[href], .cm-underline") || evt.target)
            : null;
        // Measured from the reference's own words, not from whatever element
        // the pointer happens to be over — see _anchorRightFor. With nothing
        // to measure, the pointer is on the reference, so use where it is —
        // never the whole line's right edge, which is what put the box at the
        // far side of the page.
        const measured = this._anchorRightFor(evt.target, url);
        const aRect = anchorEl && anchorEl.getBoundingClientRect
            ? anchorEl.getBoundingClientRect()
            : null;
        const lineTarget = !!(evt.target && evt.target.closest && evt.target.closest(".cm-line"));
        const anchorRight = (typeof measured === "number")
            ? measured
            : ((!lineTarget && aRect && aRect.width > 0) ? aRect.right : evt.clientX);

        pop._stepAnchorRight = anchorRight;
        // The link element this box was opened for: a highlight written from
        // the box goes onto that link in its note.
        pop._stepLinkEl = anchorEl;
        // The note the link belongs to, read off the link now — the element
        // itself may be re-rendered away (the editor rebuilds its line) before
        // the button is pressed, so the note cannot wait to be looked up then.
        pop._stepNotePath = this._notePathOf(anchorEl);
        pop.style.top = `${evt.clientY + 15}px`;
        this._position(pop);

        this.active = pop;
        return pop;
    }

    // The right edge of the reference under the pointer, in window pixels,
    // or null when it cannot be measured.
    //
    // The element under the pointer is not always the link. With the cursor
    // on a line, Live Preview shows the link as its markdown source —
    // [Genesis 1:1*](https://…/#h…) — plain text on the line, and the element
    // under the pointer is the whole .cm-line, whose right edge is the far
    // side of the pane. Anchoring the box to that put it at the right edge of
    // the page, well away from the link the reader was pointing at. So
    // measure what actually stands for the reference: the link element if the
    // line draws one, else the label words inside the markdown source of the
    // link on this line.
    _anchorRightFor(targetEl, url) {
        if (targetEl && !targetEl.closest && targetEl.parentElement) targetEl = targetEl.parentElement;
        if (!targetEl || !targetEl.closest) return null;
        const rightOf = (el) => {
            try {
                const r = el.getBoundingClientRect();
                return (r && r.width > 0) ? r.right : null;
            } catch (e) { return null; }
        };
        // Does this element carry the URL the box is for?
        const sameUrl = (el) => {
            let v = "";
            try {
                v = (el.getAttribute && (el.getAttribute("href") || el.getAttribute("data-href"))) || "";
            } catch (e) { v = ""; }
            if (!v || !url) return false;
            return v === url || v.indexOf(url) === 0 || url.indexOf(v) === 0;
        };
        const linkEl = targetEl.closest("a[href], a[data-href], [data-href], .cm-underline");
        if (linkEl) {
            const right = rightOf(linkEl);
            if (right != null) return right;
        }
        const line = targetEl.closest(".cm-line");
        if (line) {
            // A link drawn in this line for the same URL — the pointer may be
            // on the line's plain text rather than on the link itself.
            let linkInLine = null;
            try {
                line.querySelectorAll("a[href], a[data-href], [data-href], .cm-underline").forEach((el) => {
                    if (!linkInLine && sameUrl(el)) linkInLine = el;
                });
            } catch (e) { /* none */ }
            if (linkInLine) {
                const right = rightOf(linkInLine);
                if (right != null) return right;
            }
            // The markdown source of the link on this line: its label is the
            // reference's own words, so the box hangs off the end of those.
            if (url) {
                const right = this._sourceLabelRight(line, url);
                if (right != null) return right;
            }
        }
        return null;
    }

    // The right edge of the `[label]` of the markdown link on `lineEl` that
    // carries `url`, measured as a text range over the line's text nodes.
    _sourceLabelRight(lineEl, url) {
        if (!lineEl) return null;
        const text = lineEl.textContent || "";
        if (!text) return null;
        const re = /\[([^\]]*)\]\(\s*(https?:\/\/[^\s)]+)\s*\)/g;
        let m;
        let start = -1;
        let end = -1;
        while ((m = re.exec(text)) !== null) {
            const u = m[2];
            if (!(u === url || u.indexOf(url) === 0 || url.indexOf(u) === 0)) continue;
            if (m[1]) {
                start = m.index + 1;
                end = start + m[1].length;
            } else {
                start = m.index;
                end = m.index + m[0].length;
            }
            break;
        }
        if (start < 0) {
            // No markdown link matched: fall back to the URL text itself.
            const at = text.indexOf(url);
            if (at < 0) return null;
            start = at;
            end = at + url.length;
        }
        try {
            const doc = lineEl.ownerDocument || document;
            const walker = doc.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT, null);
            const range = doc.createRange();
            let node;
            let pos = 0;
            let got = false;
            while ((node = walker.nextNode())) {
                const len = (node.nodeValue || "").length;
                if (!got && start < pos + len) {
                    range.setStart(node, start - pos);
                    got = true;
                }
                if (got && end <= pos + len) {
                    range.setEnd(node, end - pos);
                    break;
                }
                pos += len;
            }
            if (!got) return null;
            const rect = range.getBoundingClientRect();
            return (rect && rect.width > 0) ? rect.right : null;
        } catch (e) { return null; }
    }

    // Flush to the link's right edge, then pull back only as far as the
    // window forces — as far right as the box can sit while staying wholly on
    // screen. Measured from the box's *current* width, so the narrow label is
    // not shoved left by the width its text would have had: an imaginary
    // 460px box at a right-edge link used to push the label far to the left
    // of the link it belonged to.
    _position(pop) {
        if (!pop) return;
        const win = (pop.ownerDocument && pop.ownerDocument.defaultView) || window;
        const anchorRight = (typeof pop._stepAnchorRight === "number")
            ? pop._stepAnchorRight
            : win.innerWidth - 12;
        const vw = win.innerWidth;
        const margin = 12;
        const rect = pop.getBoundingClientRect();
        const w = rect && rect.width > 0 ? rect.width : 0;
        const leftPos = Math.max(
            margin,
            Math.min(anchorRight, vw - margin - w)
        );
        pop.style.left = `${leftPos}px`;
        pop.style.right = "";
    }

    _reveal(pop) {
        if (pop !== this.active) return;
        pop.style.visibility = "visible";
        if (pop.scrollHeight > pop.clientHeight) {
            pop.style.paddingBottom = "150px";
        }
    }

    // Whether the current selection is inside this box (and covers something).
    // A box whose words are selected is in use: the selection stays after the
    // mouse button comes up, so the box must not be hidden out from under it.
    _selectionIn(pop) {
        if (!pop) return false;
        let sel = null;
        try { sel = (pop.ownerDocument || document).getSelection(); } catch (e) { return false; }
        if (!sel || !sel.rangeCount || sel.isCollapsed) return false;
        for (let i = 0; i < sel.rangeCount; i++) {
            let r = null;
            try { r = sel.getRangeAt(i); } catch (e) { continue; }
            if (!r || r.collapsed) continue;
            const n = r.commonAncestorContainer;
            const el = n && (n.nodeType === 1 ? n : n.parentElement);
            if (el && (el === pop || (pop.contains && pop.contains(el)))) return true;
        }
        return false;
    }

    async _open(url, evt) {
        const pop = this._build(evt, url);
        const targetEl = evt.target;

        const cancelHide = () => {
            if (this._hideTimer) clearTimeout(this._hideTimer);
            this._hideTimer = null;
        };
        const tick = () => {
            this._hideTimer = null;
            if (this.active !== pop) return;
            // The pointer reached the box between leaving the link and this
            // timer firing: keep it.
            if (this._inPreview) return;
            // A highlight was just recorded, which drops the selection that
            // was holding the box open. The reader is still looking at what
            // they marked, so the box waits its moment before going.
            const hold = pop._stepHold ? pop._stepHold - Date.now() : 0;
            if (hold > 0) { this._hideTimer = setTimeout(tick, hold); return; }
            // A selection made in the box outlives the press that made it
            // (and the pointer leaving): the box is still being used to
            // read the words that were chosen, so it stays.
            if (this._selectingInBox || this._selectionIn(pop)) return;
            this.hide();
        };
        const scheduleHide = () => {
            cancelHide();
            this._hideTimer = setTimeout(tick, 200);
        };

        pop.addEventListener("mouseenter", () => {
            this._inPreview = true;
            cancelHide();
        });
        // Dragging to select text in the box often carries the pointer past
        // its edge for a moment; leaving must not hide the box while a button
        // is down inside it — the selection being made goes with it. The end
        // of the drag (mouseup anywhere in the window) decides again.
        pop.addEventListener("mousedown", () => {
            this._selectingInBox = true;
            this._inPreview = true;
            cancelHide();
        });
        const win = pop.ownerDocument.defaultView || window;
        const onUp = () => {
            if (!this._selectingInBox) return;
            this._selectingInBox = false;
            if (this.active !== pop) return;
            let inside = false;
            try { inside = pop.matches(":hover"); } catch (e) { inside = false; }
            // A drag can end a pixel outside the box (a selection often does,
            // especially one made upward). The selection is inside the box, so
            // the reader's pointer is "in" it as far as the box is concerned —
            // hiding now would take the passage and its button away before the
            // button could be clicked.
            if (!inside && !this._selectionIn(pop)) {
                this._inPreview = false;
                if (!this._hideTimer) scheduleHide();
            }
        };
        try { win.addEventListener("mouseup", onUp, true); } catch (e) { /* gone */ }
        if (this._dragUpCleanup) { try { this._dragUpCleanup(); } catch (e) {} }
        this._dragUpCleanup = () => { try { win.removeEventListener("mouseup", onUp, true); } catch (e) {} };
        // The box's own hide test, for the selection-change path: a selection
        // made in the box keeps it alive, and when that selection goes (the
        // reader clicked elsewhere) the ordinary hide applies again.
        pop._stepScheduleHide = scheduleHide;
        pop.addEventListener("mouseleave", () => {
            this._inPreview = false;
            // A press inside the box is still going, or a selection made in it
            // is still standing: neither the enter/leave flag nor a hide timer
            // may act on a pointer that merely stepped off the edge.
            if (this._selectingInBox || this._selectionIn(pop)) return;
            scheduleHide();
            // Highlights only clear when the pointer leaves the preview.
            this.clearHighlights();
        });

        // Attached now, not in a later frame: the box is on screen from this
        // moment, so it needs its leave handler from this moment.
        if (targetEl && targetEl.addEventListener) {
            targetEl.addEventListener("mouseleave", () => {
                // The hover that lit the verses has ended, so the light goes
                // out on this tick. It used to survive until the box closed —
                // 200ms later, or for good on a path that never closed it.
                this.clearHighlights();
                scheduleHide();
            }, { once: true });
        }

        this._showLoading(pop);

        try {
            if (!(await this.plugin.isLocalStepRunning())) {
                this._showOffline(pop);
                return;
            }

            const urlRef = this.plugin.url_urlRef(url);
            if (!urlRef) {
                // The box is already on screen: without this it would spin
                // forever on a URL that carries no parseable reference.
                this.hide();
                return;
            }

            // A newer hover replaced this one while the request was in
            // flight: lighting the verses now would light the wrong passage.
            if (this.active !== pop) return;

            await this._highlight(urlRef, url);

            if (this.active !== pop) return;

            // Book only: an overview, no verses to fetch.
            if (!urlRef.includes(".")) {
                const info = BibleInformation.getBookOverview(urlRef);
                if (info) {
                    pop.innerHTML = `
                        <b>${info.name}</b><br>
                        ${info.chapters} chapters<br><br>
                        <i>Author:</i> ${info.author}<br>
                        <i>Location:</i> ${info.location}<br>
                        <i>Date:</i> ${info.date}<br><br>
                        ${info.synopsis}
                     `;
                    this._reveal(pop);
                    return;
                }

                pop.innerHTML = `<b>${urlRef}</b><br>No overview available.`;
                this._reveal(pop);
                return;
            }

            const verseRefs = this.plugin.urlRef_verseListArray(urlRef);

            // Already in front of the reader? Then there is nothing to fetch,
            // and the box says so instead of re-reading the passage. One
            // visible verse is enough: the point is that the text can be
            // read where it is.
            if (this.plugin.settings.popoutVisiblePassages !== false) {
                let onScreen = false;
                try { onScreen = await this._anyVisible(verseRefs); } catch (e) {}
                if (this.active !== pop) return;
                if (onScreen) {
                    // Not a dead end: the label loads the text on a click.
                    this._showVisible(pop, () => {
                        this._renderText(pop, verseRefs, url).catch(() => this._showOffline(pop));
                    });
                    return;
                }
            }

            await this._renderText(pop, verseRefs, url);

        } catch (err) {
            // A request failed after the liveness check passed: the server
            // stopped, or it answered with something that isn't a STEP page.
            this._showOffline(pop);
        }
    }

    // The green label shown when the passage is already on the page. It is a
    // button, not a notice: clicking it loads the text anyway, so the popout
    // never leaves the reader without a way to read the passage.
    _showVisible(pop, loadText) {
        if (!pop) return;
        pop.innerHTML = "";
        const doc = (pop.ownerDocument) || document;
        const row = doc.createElement("div");
        row.classList.add("step-popover-visible");
        row.setAttribute("role", "button");
        row.setAttribute("tabindex", "0");
        // Stacked, and only as wide as the words: the box was 460px wide for
        // verse text, which is mostly empty around two short lines.
        row.style.cssText =
            "display:flex;flex-direction:column;align-items:flex-start;gap:1px;" +
            "width:fit-content;max-width:100%;cursor:pointer;";
        pop.style.width = "fit-content";
        const label = doc.createElement("span");
        label.style.cssText = "color:#3fb950;font-weight:600;";
        label.textContent = "Passage visible";
        const hint = doc.createElement("span");
        hint.style.cssText = "color:var(--text-muted);font-size:11.5px;";
        hint.textContent = "click to load text";
        row.appendChild(label);
        row.appendChild(hint);

        let used = false;
        const load = (ev) => {
            if (ev) { ev.preventDefault(); ev.stopPropagation(); }
            if (used) return;
            used = true;
            if (pop !== this.active) return;
            this._showLoading(pop);
            loadText();
        };
        row.addEventListener("click", load);
        row.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter" || ev.key === " ") load(ev);
        });

        pop.appendChild(row);
        // Re-anchor now the box is only as wide as its words, so it sits
        // beside the link rather than where the wide box would have to go.
        this._position(pop);
        this._reveal(pop);
    }

    // Fetch the verses and fill the box. Shared by the ordinary hover and by
    // the click on the "Passage visible" label, so both follow the same path.
    async _renderText(pop, verseRefs, url) {
        this._showLoading(pop);
        try {
            if (!(await this.plugin.isLocalStepRunning())) {
                if (pop === this.active) this._showOffline(pop);
                return;
            }
            if (pop !== this.active) return;

            let combined = "";
            const seen = new Set();
            // An existing #h... fragment marks words in the version the box
            // reads (the first the link names); other versions show the
            // verse whole. The fragment is never sent to the server.
            const spec = url ? parseHighlightSpec(url) : null;
            const version = firstVersionOfUrl(url);
            const fetchUrl = stripHighlightFragment(url);
            const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
                .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
            // Words are numbered over the reference, verse after verse.
            let wordCursor = 1;

            for (const vRef of verseRefs) {
                const verseUrl = fetchUrl.includes("reference=")
                    ? fetchUrl.replace(/reference=[^&]+/, `reference=${encodeURIComponent(vRef)}`)
                    : fetchUrl;

                const response = await requestUrl({ url: verseUrl });
                const html = response.text;

                const parser = new DOMParser();
                const doc = parser.parseFromString(html, "text/html");

                const title = doc.querySelector("title")?.textContent || "";
                const parts = title.split("|").map(p => p.trim());

                let verseText = "";
                if (parts.length >= 4) verseText = parts[3];

                verseText = verseText
                    .replace(/\s+/g, " ")
                    .replace(/\s+([,;:.!?])/g, "$1")
                    .replace(/\s+\)/g, ")")
                    .replace(/\(\s+/g, "(")
                    .replace(/\s*,\s*$/g, "")
                    .trim();

                const marked = highlightMarkup(verseText, wordCursor, spec, version, esc);
                wordCursor += marked.count;
                if (!verseText || seen.has(verseText)) continue;
                seen.add(verseText);

                const [book, chap, verse] = vRef.split(".");
                combined += `<p><strong>${chap}:${verse}</strong> ${marked.html}</p>`;

                if (pop === this.active) this._reveal(pop);
            }

            if (pop !== this.active) return;
            pop.innerHTML = combined || "<p><i>No English text found.</i></p>";
            this._wireHighlight(pop, url);
            this._reveal(pop);
        } catch (err) {
            // A request failed after the liveness check passed: the server
            // stopped, or it answered with something that isn't a STEP page.
            if (pop === this.active) this._showOffline(pop);
        }
    }

    // The box's passage is, in effect, editable: selecting a run of words
    // adds them to the highlight on the link straight away (no button to
    // click), and then drops the selection so the reader sees the mark
    // itself. Overlapping marks coalesce — selecting 7-20 when 3-8 is marked
    // leaves one block, 3-20. Clicking a marked block takes those words off
    // the link again, and an emptied highlight leaves the link bare.
    _wireHighlight(pop, url) {
        if (!pop) return;
        const doc = pop.ownerDocument || document;
        pop._stepUrl = url;

        const clearSelection = () => {
            try {
                const win = pop.ownerDocument.defaultView || window;
                const sel = win.getSelection && win.getSelection();
                if (sel && sel.removeAllRanges) sel.removeAllRanges();
            } catch (e) { /* no selection left */ }
        };
        // Write `groups` onto the link and re-mark the passage from them.
        const commit = async (groups) => {
            let done = false;
            try {
                done = await this.plugin.applyHighlightToLink(
                    pop._stepLinkEl, groups, pop._stepUrl, pop._stepNotePath);
            } catch (e) { done = false; }
            if (!done) {
                // Say why rather than failing silently: the words are not
                // recorded anywhere until the link in the note carries them.
                try {
                    new Notice("STEP: the link was not updated \u2014 "
                        + (this.plugin._lastHighlightFail || "unknown reason"));
                } catch (e) { /* no notice available */ }
                return false;
            }
            clearSelection();
            // The selection that held the box open has just gone, while the
            // reader is looking at what they marked: keep the box a moment.
            pop._stepHold = Date.now() + 1200;
            // A click follows the mouseup that made a selection; it must not
            // be read as a click on the marked block just made.
            pop._stepJustApplied = true;
            setTimeout(() => { pop._stepJustApplied = false; }, 600);
            // Re-mark the passage text with the words now recorded.
            const nextUrl = withHighlightSpec(pop._stepUrl, groups);
            const urlRef = this.plugin.url_urlRef(nextUrl);
            const refs = urlRef ? (this.plugin.urlRef_verseListArray(urlRef) || []) : [];
            if (this.active === pop && refs.length) {
                try { await this._renderText(pop, refs, nextUrl); } catch (e) { /* the box stays as it was */ }
            }
            return true;
        };

        // A click on a marked block unmarks those words.
        if (!pop._stepClickWired) {
            pop._stepClickWired = true;
            pop.addEventListener("mousedown", () => { pop._stepJustApplied = false; });
            pop.addEventListener("click", async (ev) => {
                const span = ev.target && ev.target.closest ? ev.target.closest(".step-hl-word") : null;
                if (!span || !pop.contains(span)) return;
                ev.preventDefault();
                ev.stopPropagation();
                if (pop._stepJustApplied) { pop._stepJustApplied = false; return; }
                if (this._applyingHighlight) return;
                const a = parseInt(span.getAttribute("data-hl-a"), 10);
                const b = parseInt(span.getAttribute("data-hl-b"), 10);
                if (!(a > 0) || !(b >= a)) return;
                const cur = parseHighlightSpec(pop._stepUrl) || [];
                this._applyingHighlight = true;
                try { await commit(removeHighlightWords(cur, a, b)); }
                finally { this._applyingHighlight = false; }
            });
        }

        const applySelection = async () => {
            if (this.active !== pop || this._applyingHighlight) return;
            const ranges = highlightSelectionRanges(pop);
            if (!ranges) return;
            const cur = parseHighlightSpec(pop._stepUrl) || [];
            const merged = mergeHighlightGroups(cur, firstVersionOfUrl(pop._stepUrl), ranges);
            // Held from the moment the words are chosen: clearing the selection
            // is part of recording them, and the box must outlast that.
            pop._stepHold = Date.now() + 1200;
            this._applyingHighlight = true;
            try { await commit(merged); }
            finally { this._applyingHighlight = false; }
        };
        pop._stepApplySelection = applySelection;

        const onSel = () => {
            if (this.active !== pop) return;
            // The words chosen are recorded when the mouse is released (see
            // the mouseup listener below), not while a drag pauses or a
            // selection merely rests: a pause is not a choice.
            // The selection that kept the box alive is gone (a click elsewhere
            // collapses it): nothing holds the box open any more, so let the
            // ordinary leave-and-hide rule run.
            if (!this._selectionIn(pop) && !this._inPreview && !this._selectingInBox) {
                try { if (pop._stepScheduleHide) pop._stepScheduleHide(); } catch (e) { /* gone */ }
            }
        };
        doc.addEventListener("selectionchange", onSel);
        if (this._selCleanup) { try { this._selCleanup(); } catch (e) {} }
        this._selCleanup = () => {
            try { doc.removeEventListener("selectionchange", onSel); } catch (e) {}
        };

        // Releasing the mouse is the one moment the words chosen are taken: a
        // drag that pauses mid-selection records nothing until it is let go.
        if (!pop._stepUpWired) {
            pop._stepUpWired = true;
            pop.addEventListener("mouseup", () => setTimeout(() => {
                if (this.active !== pop) return;
                const f = pop._stepApplySelection;
                if (f) f();
            }, 0));
        }
    }

    _showOffline(pop) {
        if (!pop) return;
        pop.innerHTML = `
            <div style="font-weight:bold;color:var(--text-error)">STEP Bible isn't running</div>
            <div style="margin-top:4px;font-size:12px;color:var(--text-muted)">
                Start STEP Bible and hover again. It should be listening on
                http://localhost:8989.
            </div>`;
        this._reveal(pop);
    }

    hide() {
        if (this._hideTimer) clearTimeout(this._hideTimer);
        this._hideTimer = null;
        this._inPreview = false;
        this._selectingInBox = false;
        if (this._dragUpCleanup) { try { this._dragUpCleanup(); } catch (e) {} this._dragUpCleanup = null; }
        if (this._selCleanup) { try { this._selCleanup(); } catch (e) {} this._selCleanup = null; }
        if (this.active) {
            try { this.active.remove(); } catch (e) {}
            this.active = null;
        }
        // No box means no hovered reference, so nothing in STEP stays lit.
        // This is the one place every path passes through, including the ones
        // that never reached the box.
        this.clearHighlights();
        // The box is gone, so the reference it was showing is no longer on
        // screen: drop the guard, or hovering the same link again is ignored
        // until a different one is hovered.
        this._key = null;
    }

    // Light the matching verses in every STEP webview showing any of them.
    // Every STEP pane we can talk to. The class has no other way in.
    _wvEls() {
        return this.plugin.app.workspace.getLeavesOfType("webviewer")
            .map(l => l?.view?.webview ?? l?.view?.el?.querySelector?.("webview"))
            .filter(el => el && typeof el.executeJavaScript === "function");
    }

    // True when any of these references is already on screen in a STEP pane.
    // A hidden pane is skipped outright: its verses have perfectly good
    // geometry and nobody can see them.
    async _anyVisible(refs) {
        const want = (refs || []).filter(r => typeof r === "string" && r.includes("."));
        if (!want.length) return false;
        const arg = JSON.stringify(want);
        for (const wvEl of this._wvEls()) {
            let res = null;
            try {
                res = await wvEl.executeJavaScript(
                    "(window.__stepVisibleRefs ? window.__stepVisibleRefs(" + arg + ") : null)"
                );
            } catch (e) { continue; }
            if (!res || res.paneHidden || !res.refs) continue;
            for (const ref of want) {
                const r = res.refs[ref];
                if (r && r.visible) return true;
            }
        }
        return false;
    }

    async _highlight(urlRef, url) {
        if (!urlRef.includes(".")) return;

        const plugin = this.plugin;
        const wvEls = this._wvEls();

        const hoverSet = new Set(plugin.urlRef_verseListArray(urlRef) || []);
        if (!hoverSet.size) return;
        // A granular highlight in the link's #h fragment: the named words are
        // washed, in the version they were chosen in; other versions wash
        // the verse whole.
        const spec = url ? parseHighlightSpec(url) : null;

        for (const wvEl of wvEls) {
            const pageUrl = wvEl.getURL?.() || "";
            const pageUrlRef = plugin.url_urlRef(pageUrl);
            const pageRefs = pageUrlRef ? (plugin.urlRef_verseListArray(pageUrlRef) || []) : [];

            const matched = pageRefs.filter(r => hoverSet.has(r));
            if (matched.length === 0) continue;
            const pageVersion = (typeof versionsOfUrl === "function" ? versionsOfUrl(pageUrl)[0] : "") || "";

            await wvEl.executeJavaScript(`
                (function() {
                    document.querySelectorAll(".step-ref-hover").forEach(el =>
                        el.classList.remove("step-ref-hover"));
                    if (window.__stepDOM && window.__stepDOM.unwrapWords) {
                        try { window.__stepDOM.unwrapWords("step-ref-hover-word"); } catch (e) {}
                    }

                    const existing = document.getElementById("step-linker-ref-style");
                    if (existing) existing.remove();
                    {
                        const style = document.createElement("style");
                        style.id = "step-linker-ref-style";
                        style.textContent = [
                            ".verse.step-ref-hover {",
                            "  background-color: rgba(190, 190, 163, 0.12) !important;",
                            "  outline: 1px solid #cacda600 !important;",
                            "  border-radius: 3px;",
                            "}",
                            ".step-ref-hover-word {",
                            "  background-color: rgba(190, 190, 190, 0.10) !important;",
                            "  border-radius: 3px;",
                            "  -webkit-box-decoration-break: clone;",
                            "  box-decoration-break: clone;",
                            "}"
                        ].join("\\n");
                        document.head.appendChild(style);
                    }

                    // Canonical matched set from the plugin
                    const targetSet = new Set(${JSON.stringify(matched)});
                    const spec = ${JSON.stringify(spec)};
                    const pageVersion = ${JSON.stringify(pageVersion)};

                    // Same conversion the dots use
                    const bookMap = window.__stepDotBookMap || {};
                    const toCanon = (ref) => {
                        const parts = ref.split(".");
                        const full = bookMap[parts[0].toLowerCase()];
                        if (!full) return null;
                        return [full.replace(/\\s+/g, ""), parts[1], parts[2]].filter(x => x !== undefined).join(".");
                    };

                    // The ranges applying to this page's version (as
                    // highlightSpecForVersion does on the plugin side).
                    const rangesFor = (groups, version) => {
                        if (!groups || !groups.length) return null;
                        const want = String(version == null ? "" : version).toLowerCase();
                        let out = [];
                        let matchedVersion = false;
                        for (const g of groups) {
                            const gv = String(g.version || "").toLowerCase();
                            if (!gv || gv === want) { matchedVersion = true; out = out.concat(g.ranges || []); }
                        }
                        if (!matchedVersion) return null;
                        return out;
                    };
                    const ranges = spec ? rangesFor(spec, pageVersion) : null;
                    // The version a verse is read in. The page stamps each
                    // verse with its panel's version during the layout pass
                    // (__ver) and that is what the bar painting and the bar's
                    // highlight bands read. Looked up by containment instead,
                    // a panel with no element of its own has cont = the page
                    // body, which contains every verse: the first such panel
                    // answered for the other columns too, the version never
                    // matched the highlight's, and the verse was washed whole
                    // rather than its named words.
                    const verOf = (verse) => {
                        const own = verse && verse.__ver;
                        if (typeof own === "string" && own) return own;
                        const panels = window.__stepPanels || [];
                        for (let i = 0; i < panels.length; i++) {
                            const pn = panels[i];
                            if (pn && pn.version && pn.cont && pn.cont.contains(verse)) return pn.version;
                        }
                        return pageVersion;
                    };

                    const elsByCanon = new Map();
                    document.querySelectorAll("a.verseLink").forEach(a => {
                        const canon = toCanon(a.getAttribute("name") || "");
                        if (!canon || !targetSet.has(canon)) return;
                        const verse = a.closest(".verse");
                        if (!verse) return;
                        if (!elsByCanon.has(canon)) elsByCanon.set(canon, []);
                        if (elsByCanon.get(canon).indexOf(verse) < 0) elsByCanon.get(canon).push(verse);
                    });

                    const ordered = ${JSON.stringify(matched)};
                    const dom = window.__stepDOM;
                    let wordCursor = 1;
                    ordered.forEach(canon => {
                        const els = elsByCanon.get(canon) || [];
                        if (!els.length) return;
                        const words = (dom && dom._verseWords) ? dom._verseWords(els[0]).length : 0;
                        const start = wordCursor;
                        const end = wordCursor + words - 1;
                        els.forEach(verse => {
                            const vr = spec ? rangesFor(spec, verOf(verse)) : null;
                            if (!spec) {
                                verse.classList.add("step-ref-hover");
                            } else if (vr) {
                                if (vr.some(r => r[0] <= end && r[1] >= start)) {
                                    if (dom && dom.wrapWords) dom.wrapWords(verse, vr, start, "step-ref-hover-word", null);
                                    else verse.classList.add("step-ref-hover");
                                }
                            } else {
                                verse.classList.add("step-ref-hover");
                            }
                        });
                        wordCursor = end + 1;
                    });
                })();
            `);
        }
    }

    // Clear .step-ref-hover highlights in every STEP webview.
    clearHighlights() {
        for (const wvEl of this._wvEls()) {
            if (wvEl) {
                wvEl.executeJavaScript(`
                    document.querySelectorAll(".step-ref-hover").forEach(el =>
                        el.classList.remove("step-ref-hover"));
                    if (window.__stepDOM && window.__stepDOM.unwrapWords) {
                        try { window.__stepDOM.unwrapWords("step-ref-hover-word"); } catch (e) {}
                    }
                `).catch(() => { });
            }
        }
    }
}
