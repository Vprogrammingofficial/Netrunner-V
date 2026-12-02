// debug.js - draggable debug panel. Press D + B + G together to open it, again to close it.
// Load anywhere after storage.js (Store is optional). Styles: debug.css.
//
// Tabs:
//   WORLD  live view of the world held by AutoHost (entitieslist + objectslist + worldmap + teams + combats), every field, collapsible.
//   LOG    running console. Entries are kept while the panel is closed.
//
//   Debug.log(text, kind?)    kind: "info" (default) | "warn" | "error" | "event"
//   Debug.warn(text) / Debug.error(text) / Debug.event(text)
//   Debug.clear()             clear the log
//   Debug.open() / close() / toggle() / isOpen()
//
// The world is read from AutoHost.world (solo / host). Changes to it are diffed and written to the log.
// Nothing restricts when the panel can be used yet; later it should only work solo and for the host
// (see canUse() below, which is the one place to put that rule).

const Debug = (() => {
    const PATH = "ui.debug";            // { x, y, w, h, tab } remembered between visits
    const CHORD = ["d", "b", "g"];
    const MAX_LOG = 500;
    const POLL_MS = 250;
    const MAX_DIFF_LINES = 30;
    const MARGIN = 8;

    // the one place to restrict the panel later (solo / host only)
    const canUse = () => true;

    // ---------- state ----------
    let root = null;
    let tabButtons = {};
    let views = {};
    let treeBox = null;
    let statusEl = null;
    let logBox = null;

    let open = false;
    let tab = "world";
    const openState = new Map();        // tree path -> open?
    const entries = [];                 // log entries
    let lastJson = null;                // last world snapshot as text
    let lastSnap = null;                // last world snapshot as data
    let hadWorld = false;

    // ---------- tiny helpers ----------
    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined) e.textContent = text;
        return e;
    }

    const pad = n => String(n).padStart(2, "0");
    function stamp() {
        const d = new Date();
        return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`;
    }

    function short(v) {
        let s;
        try { s = v === undefined ? "undefined" : JSON.stringify(v); } catch { s = String(v); }
        return s.length > 48 ? s.slice(0, 45) + "..." : s;
    }

    // ---------- saved layout ----------
    function loadSaved() {
        const s = typeof Store !== "undefined" ? Store.get(PATH) : null;
        return s && typeof s === "object" ? s : {};
    }

    function saveLayout() {
        if (typeof Store === "undefined" || !root) return;
        Store.set(PATH, { x: root.offsetLeft, y: root.offsetTop, w: root.offsetWidth, h: root.offsetHeight, tab });
    }

    // ---------- log ----------
    function log(text, kind) {
        kind = kind || "info";
        const entry = { t: stamp(), kind, text: String(text) };
        entries.push(entry);
        if (entries.length > MAX_LOG) {
            entries.shift();
            if (logBox && logBox.firstChild) logBox.removeChild(logBox.firstChild);
        }
        if (logBox) appendLogRow(entry);
    }

    function appendLogRow(entry) {
        const stick = logBox.scrollTop + logBox.clientHeight >= logBox.scrollHeight - 8;
        const row = el("div", "dbg-log-row dbg-log-row--" + entry.kind);
        row.append(el("span", "dbg-log-time", entry.t), el("span", "dbg-log-text", entry.text));
        logBox.appendChild(row);
        if (stick) logBox.scrollTop = logBox.scrollHeight;
    }

    function clear() {
        entries.length = 0;
        if (logBox) logBox.replaceChildren();
    }

    // ---------- world tree ----------
    const typeClass = v => (v === null ? "null" : typeof v);

    function hintOf(v) {
        if (Array.isArray(v) || !v || typeof v !== "object") return "";
        const bits = [];
        if (v.ueid !== undefined) bits.push("#" + v.ueid);
        if (v.uoid !== undefined) bits.push("o#" + v.uoid);
        if (typeof v.type === "string") bits.push(v.type);
        if (typeof v.name === "string") bits.push(v.name);
        else if (v.char && typeof v.char.name === "string") bits.push(v.char.name);
        else if (v.id !== undefined && v.ueid === undefined && v.uoid === undefined) bits.push("id " + v.id);
        return bits.join(" ");
    }

    function buildNode(key, val, path, depth) {
        if (val === null || typeof val !== "object") {
            const row = el("div", "dbg-leaf");
            row.append(el("span", "dbg-key", key + ":"), el("span", "dbg-val dbg-val--" + typeClass(val), typeof val === "string" ? JSON.stringify(val) : String(val)));
            return row;
        }

        const isArr = Array.isArray(val);
        const keys = Object.keys(val);
        const d = el("details", "dbg-node");
        d.open = openState.has(path) ? openState.get(path) : depth < 1;

        const sum = el("summary", "dbg-summary");
        sum.append(el("span", "dbg-key", key), el("span", "dbg-count", isArr ? `[${keys.length}]` : `{${keys.length}}`));
        const hint = hintOf(val);
        if (hint) sum.appendChild(el("span", "dbg-hint", hint));
        d.appendChild(sum);

        const kids = el("div", "dbg-children");
        d.appendChild(kids);

        let filled = false;
        const fill = () => {
            filled = true;
            if (!keys.length) { kids.appendChild(el("div", "dbg-leaf dbg-empty", isArr ? "empty array" : "empty object")); return; }
            for (const k of keys) kids.appendChild(buildNode(isArr ? `[${k}]` : k, val[k], path + "." + k, depth + 1));
        };
        if (d.open) fill();
        d.addEventListener("toggle", () => {
            openState.set(path, d.open);
            if (d.open && !filled) fill();
        });
        return d;
    }

    function collectPaths(val, path, out) {
        if (val === null || typeof val !== "object") return;
        out.push(path);
        for (const k of Object.keys(val)) collectPaths(val[k], path + "." + k, out);
    }

    function setAll(on) {
        if (!lastSnap) return;
        const paths = [];
        collectPaths(lastSnap, "world", paths);
        for (const p of paths) openState.set(p, on);
        renderWorld();
    }

    function renderWorld() {
        if (!treeBox) return;
        const scroll = treeBox.scrollTop;
        treeBox.replaceChildren();
        if (!lastSnap) {
            treeBox.appendChild(el("div", "dbg-none", "NO WORLD YET"));
            treeBox.appendChild(el("div", "dbg-none dbg-none--small", "start a solo game or host a lobby"));
            statusEl.textContent = "no world";
            return;
        }
        const ents = lastSnap.entitieslist ? lastSnap.entitieslist.length : 0;
        const floors = lastSnap.worldmap && lastSnap.worldmap.floors ? lastSnap.worldmap.floors.length : 0;
        const objs = lastSnap.objectslist ? lastSnap.objectslist.length : 0;
        const teamCount = lastSnap.teams ? Object.keys(lastSnap.teams).length : 0;
        const combatCount = lastSnap.combats ? Object.keys(lastSnap.combats).length : 0;
        statusEl.textContent = `${ents} entities | ${objs} objects | ${floors} floors | ${teamCount} teams | ${combatCount} combats`;
        treeBox.appendChild(buildNode("world", lastSnap, "world", 0));
        treeBox.scrollTop = scroll;
    }

    // ---------- world watcher + diff ----------
    function snapshot() {
        const w = typeof AutoHost !== "undefined" ? AutoHost.world : null;
        if (!w) return null;
        return { entitieslist: w.entitieslist, objectslist: w.objectslist, worldmap: w.worldmap, teams: w.teams, combats: w.combats };
    }

    function diff(a, b, path, out) {
        if (out.length >= MAX_DIFF_LINES + 1) return;
        if (a === b) return;
        const objA = a !== null && typeof a === "object";
        const objB = b !== null && typeof b === "object";
        if (objA && objB && Array.isArray(a) === Array.isArray(b)) {
            const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
            for (const k of keys) {
                const p = Array.isArray(a) ? `${path}[${k}]` : path ? `${path}.${k}` : k;
                if (!(k in a)) out.push(`+ ${p} = ${short(b[k])}`);
                else if (!(k in b)) out.push(`- ${p} (was ${short(a[k])})`);
                else diff(a[k], b[k], p, out);
            }
            return;
        }
        out.push(`${path}: ${short(a)} -> ${short(b)}`);
    }

    function poll() {
        const snap = snapshot();

        if (!snap) {
            if (hadWorld) { log("world cleared", "event"); hadWorld = false; }
            if (lastJson !== null) { lastJson = null; lastSnap = null; if (open && tab === "world") renderWorld(); }
            return;
        }

        const json = JSON.stringify(snap);
        if (json === lastJson) return;

        const next = JSON.parse(json);
        if (!hadWorld) {
            hadWorld = true;
            log(`world loaded (${next.entitieslist.length} entities, ${next.objectslist.length} objects, ${next.worldmap.floors.length} floors)`, "event");
        } else {
            const out = [];
            diff(lastSnap, next, "", out);
            const shown = out.slice(0, MAX_DIFF_LINES);
            log(`world changed (${out.length > MAX_DIFF_LINES ? MAX_DIFF_LINES + "+" : out.length} difference${out.length === 1 ? "" : "s"})`, "event");
            for (const line of shown) log("  " + line, "info");
            if (out.length > MAX_DIFF_LINES) log("  ...", "info");
        }

        lastJson = json;
        lastSnap = next;
        if (open && tab === "world") renderWorld();
    }

    // ---------- panel ----------
    function setTab(name) {
        tab = name;
        for (const [k, b] of Object.entries(tabButtons)) b.classList.toggle("dbg-tab--active", k === name);
        for (const [k, v] of Object.entries(views)) v.style.display = k === name ? "flex" : "none";
        if (name === "world") renderWorld();
        if (name === "log") logBox.scrollTop = logBox.scrollHeight;
        saveLayout();
    }

    function clampToViewport() {
        if (!root) return;
        const maxX = Math.max(0, window.innerWidth - root.offsetWidth);
        const maxY = Math.max(0, window.innerHeight - 40);
        root.style.left = Math.min(Math.max(0, root.offsetLeft), maxX) + "px";
        root.style.top = Math.min(Math.max(0, root.offsetTop), maxY) + "px";
    }

    function wireDrag(handle) {
        let drag = null;
        handle.addEventListener("mousedown", e => {
            if (e.button !== 0 || e.target.closest("button")) return;
            drag = { dx: e.clientX - root.offsetLeft, dy: e.clientY - root.offsetTop };
            root.classList.add("dbg-dragging");
            e.preventDefault();
        });
        window.addEventListener("mousemove", e => {
            if (!drag) return;
            root.style.left = (e.clientX - drag.dx) + "px";
            root.style.top = (e.clientY - drag.dy) + "px";
            clampToViewport();
        });
        const end = () => {
            if (!drag) return;
            drag = null;
            root.classList.remove("dbg-dragging");
            saveLayout();
        };
        window.addEventListener("mouseup", end);
        window.addEventListener("blur", end);
    }

    function build() {
        const saved = loadSaved();
        root = el("div", "dbg-panel");
        root.style.left = (Number.isFinite(saved.x) ? saved.x : 20) + "px";
        root.style.top = (Number.isFinite(saved.y) ? saved.y : 20) + "px";
        if (Number.isFinite(saved.w)) root.style.width = saved.w + "px";
        if (Number.isFinite(saved.h)) root.style.height = saved.h + "px";

        const header = el("div", "dbg-header");
        const title = el("div", "dbg-title", "DEBUG");
        const close = el("button", "dbg-close", "\u00d7");
        close.title = "Close (D+B+G)";
        close.addEventListener("click", () => setOpen(false));
        header.append(title, close);

        const tabs = el("div", "dbg-tabs");
        for (const [id, label] of [["world", "WORLD"], ["log", "LOG"]]) {
            const b = el("button", "dbg-tab", label);
            b.addEventListener("click", () => setTab(id));
            tabs.appendChild(b);
            tabButtons[id] = b;
        }

        const body = el("div", "dbg-body");

        // world view
        const wv = el("div", "dbg-view");
        const wbar = el("div", "dbg-toolbar");
        const expand = el("button", "dbg-btn", "EXPAND ALL");
        const collapse = el("button", "dbg-btn", "COLLAPSE ALL");
        expand.addEventListener("click", () => setAll(true));
        collapse.addEventListener("click", () => setAll(false));
        statusEl = el("span", "dbg-status", "no world");
        wbar.append(expand, collapse, statusEl);
        treeBox = el("div", "dbg-scroll dbg-tree");
        wv.append(wbar, treeBox);

        // log view
        const lv = el("div", "dbg-view");
        const lbar = el("div", "dbg-toolbar");
        const clr = el("button", "dbg-btn", "CLEAR");
        clr.addEventListener("click", clear);
        lbar.appendChild(clr);
        logBox = el("div", "dbg-scroll dbg-log");
        lv.append(lbar, logBox);

        views = { world: wv, log: lv };
        body.append(wv, lv);
        root.append(header, tabs, body);
        document.body.appendChild(root);

        wireDrag(header);
        window.addEventListener("resize", clampToViewport);
        if (window.ResizeObserver) new ResizeObserver(() => { if (open) saveLayout(); }).observe(root);

        for (const entry of entries) appendLogRow(entry); // anything logged before the panel was built
        setTab(saved.tab === "log" ? "log" : "world");
    }

    function setOpen(on) {
        if (on && !canUse()) return;
        if (!root) build();
        open = !!on;
        root.style.display = open ? "flex" : "none";
        if (open) {
            clampToViewport();
            if (tab === "world") renderWorld();
            if (tab === "log") logBox.scrollTop = logBox.scrollHeight;
        }
    }

    // ---------- D + B + G ----------
    const down = new Set();
    let fired = false;

    function onKeyDown(e) {
        if (e.repeat) return;
        const t = e.target && e.target.tagName;
        if (t === "INPUT" || t === "TEXTAREA" || t === "SELECT") return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;

        const k = (e.key || "").toLowerCase();
        if (!CHORD.includes(k)) return;
        down.add(k);
        if (!fired && CHORD.every(c => down.has(c))) {
            fired = true;
            setOpen(!open);
        }
    }

    function onKeyUp(e) {
        const k = (e.key || "").toLowerCase();
        if (!CHORD.includes(k)) return;
        down.delete(k);
        fired = false; // releasing any one of the three re-arms the chord
    }

    function init() {
        document.addEventListener("keydown", onKeyDown);
        document.addEventListener("keyup", onKeyUp);
        window.addEventListener("blur", () => { down.clear(); fired = false; });

        window.addEventListener("error", e => log(`ERROR: ${e.message} (${(e.filename || "").split("/").pop()}:${e.lineno})`, "error"));
        window.addEventListener("unhandledrejection", e => log("UNHANDLED: " + ((e.reason && e.reason.message) || e.reason), "error"));

        setInterval(poll, POLL_MS);
        log("debug ready (D+B+G toggles this panel)");
    }

    init();

    return {
        log,
        warn: t => log(t, "warn"),
        error: t => log(t, "error"),
        event: t => log(t, "event"),
        clear,
        open: () => setOpen(true),
        close: () => setOpen(false),
        toggle: () => setOpen(!open),
        isOpen: () => open,
    };
})();
