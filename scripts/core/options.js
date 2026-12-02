// options.js - user options. Each value lives in Store at options.<key> and drives a data attribute on
// <html> (e.g. textFlicker -> data-text-flicker="on"|"off", animSpeed -> data-anim-speed="2x"), which core.css can react to.
//
// Two kinds of option (def.type):
//   toggle (default)  true / false, shown as an ON/OFF peg
//   choice            one of def.choices (strings), shown as a row of buttons
//
// Add an option: add a row to DEFS, then style/read its data attribute (or Options.get) wherever it applies.
// Load AFTER storage.js. The rows are built into the container named by each def's `section`.

const Options = (() => {
    const DEFS = [
        { key: "textFlicker", label: "TEXT FLICKER", section: "opt-visual", default: true },
        { key: "outlineFlicker", label: "OUTLINE FLICKER", section: "opt-visual", default: true },
        { key: "scanlines", label: "SCANLINES", section: "opt-visual", default: true },
        { key: "animSpeed", label: "ANIMATION SPEED", section: "opt-visual", type: "choice", choices: ["1x", "2x", "5x", "10x", "off"], default: "1x" },
    ];

    const byKey = Object.fromEntries(DEFS.map(d => [d.key, d]));
    const tracks = {};      // key -> toggle track element
    const choiceBtns = {};  // key -> { choice -> button element }
    const path = key => "options." + key;

    // ---------- values ----------
    function get(key) {
        const def = byKey[key];
        if (!def) return undefined;
        const v = Store.get(path(key));
        if (def.type === "choice") return def.choices.includes(v) ? v : def.default;
        return typeof v === "boolean" ? v : def.default; // anything odd in storage falls back to the default
    }

    function set(key, value) {
        const def = byKey[key];
        if (!def) return false;
        if (def.type === "choice") return def.choices.includes(value) ? Store.set(path(key), value) : false;
        return Store.set(path(key), !!value);
    }

    function toggle(key) {
        const def = byKey[key];
        if (!def || def.type === "choice") return false;
        return set(key, !get(key));
    }

    // ---------- apply ----------
    function apply() {
        for (const d of DEFS) {
            document.documentElement.dataset[d.key] = d.type === "choice" ? get(d.key) : get(d.key) ? "on" : "off";
        }
    }

    // ---------- UI ----------
    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined) e.textContent = text;
        return e;
    }

    function buildUI() {
        for (const d of DEFS) {
            const host = document.getElementById(d.section);
            if (!host) { console.warn(`[options] missing container #${d.section} for "${d.key}"`); continue; }

            const row = el("div", "opt-row");
            row.appendChild(el("div", "opt-label", d.label));

            if (d.type === "choice") {
                const group = el("div", "opt-choices");
                choiceBtns[d.key] = {};
                for (const c of d.choices) {
                    const b = el("div", "sl-char-btn opt-choice", c === "off" ? "OFF" : c);
                    b.addEventListener("click", () => set(d.key, c));
                    group.appendChild(b);
                    choiceBtns[d.key][c] = b;
                }
                row.appendChild(group);
            } else {
                const tgl = el("div", "peg-toggle");
                const track = el("div", "peg-track");
                track.appendChild(el("div", "peg-knob"));
                tgl.append(el("span", "peg-label peg-label--off", "OFF"), track, el("span", "peg-label peg-label--on", "ON"));
                tgl.addEventListener("click", () => toggle(d.key));
                row.appendChild(tgl);
                tracks[d.key] = track;
            }

            host.appendChild(row);
        }
    }

    function syncUI() {
        for (const [key, track] of Object.entries(tracks)) track.classList.toggle("peg-track--on", get(key));
        for (const [key, btns] of Object.entries(choiceBtns)) {
            const cur = get(key);
            for (const [c, b] of Object.entries(btns)) b.classList.toggle("opt-choice--on", c === cur);
        }
    }

    // fires after any option changes (including Store.reset / importAll)
    function onChange(fn) {
        return Store.onChange("options", fn);
    }

    // ---------- init ----------
    apply();
    buildUI();
    syncUI();
    onChange(() => { apply(); syncUI(); });

    return { get, set, toggle, onChange, DEFS };
})();
