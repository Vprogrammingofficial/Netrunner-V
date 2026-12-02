// soundengine.js - sound effects for the whole site. Files live in content/sfx/<name>.mp3.
// Load AFTER storage.js (and after options.js, so the volume slider lands under its SOUND EFFECTS toggle).
//
//   SoundEngine.play("error")              play a registered sound (returns true if it started)
//   SoundEngine.register(name, def)        add a sound: { file?, volume?, start?, end?, cooldown?, rateJitter?, ui? }
//   SoundEngine.get/setVolume(0..1)        master volume   (Store options.sfxVolume)
//   SoundEngine.is/setEnabled(bool)        master switch   (Store options.sfx, also a toggle in OPTIONS)
//   SoundEngine.status()                   { name: "ready" | "loading" | "element" | "missing" }  for debugging
//
// def fields: file = filename inside content/sfx (default name + ".mp3"), volume = per-sound level 0..1 (default 1),
// start / end = trim points in seconds into the file (skip leading silence / cut the tail; default whole file;
// end is a position in the file, not a duration),
// cooldown = minimum ms between plays of this sound, rateJitter = random pitch wobble (0.04 = +-4%),
// ui = true for hover/click-style sounds (they never count as a "real" action, see below).
//
// Automatic, no code needed in the editors:
//   element_hover  mouse enters a button-like element (.sh-button, .sl-char-btn, .peg-toggle, .le-pick, .ne-card)
//   element_click  click on a button-like element, UNLESS a specific sound already played for that click
//   <any input with data-sfx="name"> plays that sound when its value is committed (change event)
//
// Everything else is played explicitly from the UI layer (le_input, le_panel, ne_init, ne_dragdrop, ...). The state
// modules (le_state, ne_state) never play sounds.
//
// Browsers only allow audio after the first click/key press, so sounds are fetched at load and decoded on that first
// gesture. If fetch is unavailable (opening the page from file://) it falls back to plain <audio> elements.
// A missing file just stays silent and is reported once in the console.

const SoundEngine = (() => {
    const DIR = "content/sfx/";
    const DEFAULT_VOLUME = 0.7;
    const HOVER_SEL = ".sh-button, .sl-char-btn, .peg-toggle, .le-pick, .ne-card";
    const CLICK_SEL = ".sh-button, .sl-char-btn, .peg-toggle, .le-pick";
    const CLAIM_MS = 40; // a specific sound within this window "claims" the click, so no generic click on top

    const defs = {}; // name -> normalized def
    const state = {}; // name -> { status, raw?, buffer?, audio? }
    const lastPlayed = {};
    const warned = new Set();

    let ctx = null;
    let master = null;
    let lastAction = 0;

    const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
    const clamp01 = v => Math.max(0, Math.min(1, v));

    function warnOnce(key, msg) {
        if (warned.has(key)) return;
        warned.add(key);
        console.warn("[sfx] " + msg);
    }

    // ---------- settings (live in Store options.*, shared with the OPTIONS popup) ----------
    function isEnabled() {
        const v = Store.get("options.sfx");
        return typeof v === "boolean" ? v : true;
    }

    function setEnabled(on) { Store.set("options.sfx", !!on); }

    function getVolume() {
        const v = Store.get("options.sfxVolume");
        return typeof v === "number" && isFinite(v) ? clamp01(v) : DEFAULT_VOLUME;
    }

    function setVolume(v) { Store.set("options.sfxVolume", clamp01(Number(v) || 0)); }

    function applyVolume() { if (master) master.gain.value = getVolume(); }

    // ---------- loading ----------
    function useElement(name, url) {
        const a = new Audio(url);
        a.preload = "auto";
        state[name] = { status: "element", audio: a };
    }

    function decode(name) {
        const st = state[name];
        if (!ctx || !st || !st.raw) return;
        const raw = st.raw;
        st.raw = null;
        ctx.decodeAudioData(raw).then(
            buf => {
                st.buffer = buf;
                st.status = "ready";
            },
            () => {
                st.status = "missing";
                warnOnce("dec:" + name, `could not decode ${DIR}${defs[name].file}`);
            }
        );
    }

    function load(name) {
        const url = DIR + defs[name].file;
        state[name] = { status: "loading" };
        if (typeof fetch !== "function" || !(window.AudioContext || window.webkitAudioContext)) { useElement(name, url); return; }

        fetch(url).then(res => {
            if (!res.ok) { // 404 etc: the file really isn't there
                state[name].status = "missing";
                warnOnce("miss:" + name, `missing file ${url}`);
                return null;
            }
            return res.arrayBuffer();
        }).then(buf => {
            if (!buf) return;
            state[name].raw = buf;
            if (ctx) decode(name);
        }).catch(() => useElement(name, url)); // fetch itself failed (file://, blocked): plain <audio> still works
    }

    // ---------- registration ----------
    function register(name, def = {}) {
        if (typeof name !== "string" || !name) return false;
        const start = typeof def.start === "number" && def.start > 0 ? def.start : 0;
        defs[name] = {
            file: typeof def.file === "string" && def.file ? def.file : name + ".mp3",
            volume: typeof def.volume === "number" ? clamp01(def.volume) : 1,
            start, // seconds into the file where playback begins
            end: typeof def.end === "number" && def.end > start ? def.end : null, // seconds into the file where it stops (null = end of file)
            cooldown: Math.max(0, def.cooldown || 0),
            rateJitter: Math.max(0, def.rateJitter || 0),
            ui: !!def.ui,
        };
        load(name);
        return true;
    }

    // ---------- playing ----------
    function play(name, opts = {}) {
        const def = defs[name];
        if (!def) { warnOnce("unk:" + name, `unknown sound "${name}"`); return false; }
        if (!isEnabled()) return false;

        const t = now();
        if (def.cooldown && t - (lastPlayed[name] || 0) < def.cooldown) return false;
        lastPlayed[name] = t;
        if (!def.ui) lastAction = t;

        const st = state[name];
        if (!st) return false;
        const vol = def.volume * (opts.volume === undefined ? 1 : clamp01(opts.volume));
        const rate = def.rateJitter ? 1 + (Math.random() * 2 - 1) * def.rateJitter : 1;

        if (st.status === "ready" && ctx && ctx.state === "running") {
            const total = st.buffer.duration;
            const from = def.start;
            if (from >= total) return false; // trimmed past the end of the file
            const to = def.end === null ? total : Math.min(def.end, total);
            const len = to - from;

            const src = ctx.createBufferSource();
            src.buffer = st.buffer;
            src.playbackRate.value = rate;
            const g = ctx.createGain();
            g.gain.value = vol;
            if (def.end !== null && to < total) { // tiny fade so a cut mid-sound doesn't click
                const t0 = ctx.currentTime;
                const realLen = len / rate;
                const fade = Math.min(0.01, realLen);
                g.gain.setValueAtTime(vol, t0 + realLen - fade);
                g.gain.linearRampToValueAtTime(0, t0 + realLen);
            }
            src.connect(g);
            g.connect(master);
            src.start(0, from, len);
            return true;
        }
        if (st.status === "element") {
            const a = st.audio.cloneNode(true); // clone so overlapping plays don't cut each other off
            a.volume = clamp01(vol * getVolume());
            a.playbackRate = rate;
            if (def.start > 0) {
                const seek = () => { a.currentTime = def.start; };
                if (a.readyState >= 1) seek();
                else a.addEventListener("loadedmetadata", seek, { once: true });
            }
            const p = a.play();
            if (p && p.catch) p.catch(() => {});
            if (def.end !== null) setTimeout(() => a.pause(), Math.max(0, (def.end - def.start) / rate * 1000));
            return true;
        }
        return false; // still loading, missing, or audio not unlocked yet
    }

    // ---------- unlock on first user gesture ----------
    function unlock() {
        if (!ctx) {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return;
            ctx = new AC();
            master = ctx.createGain();
            master.connect(ctx.destination);
            applyVolume();
            for (const name of Object.keys(state)) decode(name); // anything fetched before the gesture
        }
        if (ctx.state !== "running") ctx.resume().catch(() => {});
    }

    // ---------- automatic UI sounds ----------
    function hit(selector, target) {
        const el = target && target.closest ? target.closest(selector) : null;
        if (!el) return null;
        if (el.classList.contains("gl-disabled") || el.classList.contains("peg-toggle--disabled")) return null;
        return el;
    }

    function bindUi() {
        for (const ev of["pointerdown", "keydown", "touchstart"]) document.addEventListener(ev, unlock, true);

        document.addEventListener("mouseover", e => {
            const el = hit(HOVER_SEL, e.target);
            if (!el) return;
            if (e.relatedTarget && el.contains(e.relatedTarget)) return; // moving between its own children
            play("element_hover");
        });

        // bubbles to document after the element's own handlers, so any specific sound has already claimed the click
        document.addEventListener("click", e => {
            if (!hit(CLICK_SEL, e.target)) return;
            if (now() - lastAction < CLAIM_MS) return;
            play("element_click");
        });

        // inputs tagged data-sfx="name" play when the value is committed (not on every keystroke)
        document.addEventListener("change", e => {
            const name = e.target && e.target.dataset && e.target.dataset.sfx;
            if (name) play(name);
        });
    }

    // ---------- options UI: volume slider under the SOUND EFFECTS toggle ----------
    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined) e.textContent = text;
        return e;
    }

    function buildVolumeRow() {
        const host = document.getElementById("opt-audio");
        if (!host || host.querySelector(".sfx-volume")) return;

        const row = el("div", "opt-row sfx-volume");
        row.appendChild(el("div", "opt-label", "SFX VOLUME"));
        const slider = el("input", "sfx-slider");
        slider.type = "range";
        slider.min = 0;
        slider.max = 100;
        slider.value = Math.round(getVolume() * 100);
        slider.addEventListener("input", () => setVolume(slider.value / 100));
        slider.addEventListener("change", () => play("element_click")); // hear the new level
        row.appendChild(slider);
        host.appendChild(row);

        // keep it in sync with Store.reset / importAll
        Store.onChange("options", () => {
            applyVolume();
            if (document.activeElement !== slider) slider.value = Math.round(getVolume() * 100);
        });
    }

    // ---------- built-in sounds ----------
    // start / end (seconds) trim the file without editing it, e.g. { volume: 0.7, start: 0.12, end: 0.9 }
    const BUILT_IN = {
        // generic UI
        element_hover: { volume: 0.5, cooldown: 60, rateJitter: 0.04, ui: true },
        element_click: { volume: 0.6, ui: true },
        error: { volume: 0.7, cooldown: 150 },
        // popups and screens
        popup_open: { volume: 0.7 },
        popup_close: { volume: 0.7 },
        page_open: { volume: 1.0, start: 0.5 },
        page_close: { volume: 0.7 },
        // netrunner maker
        slot_filled: { volume: 0.7 },
        slot_emptied: { volume: 0.7 },
        deck_selected: { volume: 0.7 },
        // level editor: rooms and connections
        room_created: { volume: 0.7 },
        room_removed: { volume: 0.7 },
        connection_start: { volume: 0.7, start: 0.85 },
        connection_complete: { volume: 0.7, start: 0.0, end: 0.5 },
        connection_broken: { volume: 0.7, start: 0.5 },
        // level editor: things inside rooms
        room_element_add: { volume: 0.7 },
        room_element_remove: { volume: 0.7 },
        element_dv_set: { volume: 0.7 },
    };
    for (const [name, def] of Object.entries(BUILT_IN)) register(name, def);

    Store.onChange("options", applyVolume);
    bindUi();
    buildVolumeRow();

    return {
        play,
        register,
        isEnabled,
        setEnabled,
        getVolume,
        setVolume,
        names: () => Object.keys(defs),
        status: () => Object.fromEntries(Object.keys(defs).map(n => [n, state[n] ? state[n].status : "none"])),
    };
})();