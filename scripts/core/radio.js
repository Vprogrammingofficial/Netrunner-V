// radio.js - background music player + the RADIO section of the OPTIONS popup. Files live in content/music/<file>.mp3
// and are listed in content/music/music_list.js (MUSIC_TRACKS).
// Load AFTER storage.js, options.js and soundengine.js (so MUSIC VOLUME lands under SFX VOLUME), and after music_list.js.
//
//   Radio.play(index?)           play a track (no index = resume / next in the shuffle)
//   Radio.pause() / toggle()     pause / resume (remembered in Store options.radioPaused)
//   Radio.next()                 skip to the next track in the shuffle
//   Radio.get/setVolume(0..1)    music volume (Store options.musicVolume, also a slider in OPTIONS)
//   Radio.current()              { index, title, artist, file } or null
//
// Tracks play in a shuffled order (every song once before any repeats) and it starts by itself.
// Browsers only allow audio after the first click/key press, so the first track starts on that first gesture.
// The reactive bars read the audio through an AnalyserNode. That needs the page served over http(s): from file://
// browsers silence analysed audio, so there the bars fall back to a simulated animation and the music plays through
// a plain <audio> element instead.

const Radio = (() => {
    const DIR = "content/music/";
    const DEFAULT_VOLUME = 0.5;
    const BAR_COUNT = 10;
    const BAR_MIN = 3;
    const BAR_MAX = 26;

    const tracks = (typeof MUSIC_TRACKS !== "undefined" && Array.isArray(MUSIC_TRACKS) ? MUSIC_TRACKS : [])
        .filter(t => t && typeof t.file === "string" && t.file);

    const audio = new Audio();
    audio.preload = "auto";

    let ctx = null;
    let gain = null;
    let analyser = null;
    let freq = null;

    let index = -1;
    let bag = [];            // indices not yet played in this shuffle round
    let wantPlaying = true;  // false = the player paused it
    let blocked = false;     // play() was refused (no gesture yet), retry on the next gesture
    let errorRun = 0;        // consecutive load failures, stops the skip loop if every file is missing
    const warned = new Set();

    const clamp01 = v => Math.max(0, Math.min(1, v));

    // ---------- settings ----------
    function getVolume() {
        const v = Store.get("options.musicVolume");
        return typeof v === "number" && isFinite(v) ? clamp01(v) : DEFAULT_VOLUME;
    }

    function setVolume(v) { Store.set("options.musicVolume", clamp01(Number(v) || 0)); }

    function applyVolume() {
        if (gain) gain.gain.value = getVolume();
        else audio.volume = getVolume();
    }

    function isPausedByUser() { return Store.get("options.radioPaused") === true; }

    // ---------- shuffle ----------
    function refillBag(exclude) {
        bag = tracks.map((_, i) => i).filter(i => i !== exclude);
        for (let i = bag.length - 1; i > 0; i--) { // Fisher-Yates
            const j = Math.floor(Math.random() * (i + 1));
            [bag[i], bag[j]] = [bag[j], bag[i]];
        }
    }

    function pickNext() {
        if (!tracks.length) return -1;
        if (!bag.length) refillBag(tracks.length > 1 ? index : -1);
        return bag.pop();
    }

    // ---------- audio graph (built on the first gesture) ----------
    function buildGraph() {
        if (ctx || location.protocol === "file:") return;
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        try {
            ctx = new AC();
            const src = ctx.createMediaElementSource(audio);
            gain = ctx.createGain();
            analyser = ctx.createAnalyser();
            analyser.fftSize = 64;
            analyser.smoothingTimeConstant = 0.75;
            freq = new Uint8Array(analyser.frequencyBinCount);
            src.connect(gain);
            gain.connect(analyser);
            analyser.connect(ctx.destination);
            audio.volume = 1; // the gain node handles volume from here
            applyVolume();
        } catch (e) {
            ctx = gain = analyser = freq = null;
            console.warn("[radio] analyser unavailable, bars are simulated");
        }
    }

    // ---------- playback ----------
    function load(i) {
        const t = tracks[i];
        if (!t) return;
        index = i;
        audio.src = DIR + t.file;
        syncUI();
    }

    function tryPlay() {
        if (!tracks.length || index < 0) return;
        if (ctx && ctx.state !== "running") ctx.resume().catch(() => {});
        const p = audio.play();
        if (p && p.then) {
            p.then(() => { blocked = false; }).catch(err => {
                if (err && err.name === "NotAllowedError") blocked = true; // waiting for a gesture
            });
        }
    }

    function play(i) {
        if (!tracks.length) return false;
        if (typeof i === "number" && i >= 0 && i < tracks.length) {
            bag = bag.filter(b => b !== i); // a hand-picked song counts as played in this round
            load(i);
        } else if (index < 0) {
            load(pickNext());
        }
        wantPlaying = true;
        Store.set("options.radioPaused", false);
        tryPlay();
        syncUI();
        return true;
    }

    function pause() {
        wantPlaying = false;
        audio.pause();
        Store.set("options.radioPaused", true);
        syncUI();
    }

    function toggle() { if (audio.paused || !wantPlaying) play(); else pause(); }

    function next() {
        if (!tracks.length) return;
        load(pickNext());
        wantPlaying = true;
        Store.set("options.radioPaused", false);
        tryPlay();
    }

    audio.addEventListener("ended", () => { errorRun = 0; next(); });
    audio.addEventListener("playing", () => { errorRun = 0; syncUI(); });
    audio.addEventListener("pause", syncUI);
    audio.addEventListener("error", () => {
        const t = tracks[index];
        const key = t ? t.file : "?";
        if (!warned.has(key)) { warned.add(key); console.warn(`[radio] could not load ${DIR}${key}`); }
        if (++errorRun >= tracks.length) return; // nothing playable, stop instead of looping forever
        next();
    });

    // first click / key press unlocks audio: build the analyser and start playing if we were blocked
    function onGesture() {
        buildGraph();
        if (ctx && ctx.state !== "running") ctx.resume().catch(() => {});
        if (blocked && wantPlaying) tryPlay();
    }
    for (const ev of ["pointerdown", "keydown", "touchstart"]) document.addEventListener(ev, onGesture, true);

    // ---------- options UI ----------
    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined) e.textContent = text;
        return e;
    }

    const ui = { name: null, bars: [], select: null, pp: null, volume: null };
    const label = t => `${t.title} - ${t.artist}`;
    const PAUSE_ICON = "\u275A\u275A";       // ❚❚
    const PLAY_ICON = "\u25B6\uFE0E";        // ▶  (text presentation, not the emoji)
    const SKIP_ICON = "\u23ED\uFE0E";        // ⏭

    function buildVolumeRow() {
        const host = document.getElementById("opt-audio");
        if (!host || host.querySelector(".music-volume")) return;
        const row = el("div", "opt-row music-volume");
        row.appendChild(el("div", "opt-label", "MUSIC VOLUME"));
        const slider = el("input", "sfx-slider"); // same look as the SFX slider
        slider.type = "range";
        slider.min = 0;
        slider.max = 100;
        slider.value = Math.round(getVolume() * 100);
        slider.addEventListener("input", () => setVolume(slider.value / 100));
        row.appendChild(slider);
        host.appendChild(row);
        ui.volume = slider;
    }

    function buildRadioUI() {
        const host = document.getElementById("opt-radio");
        if (!host || host.querySelector(".radio-now")) return;

        // top bar: song / artist on the left, reactive bars on the right
        const now = el("div", "radio-now");
        ui.name = el("div", "radio-name", tracks.length ? "" : "NO TRACKS");
        const bars = el("div", "radio-bars");
        for (let i = 0; i < BAR_COUNT; i++) {
            const b = el("i");
            bars.appendChild(b);
            ui.bars.push(b);
        }
        now.append(ui.name, bars);

        // below: song dropdown on the left, pause + skip on the right
        const ctl = el("div", "radio-controls");
        ui.select = el("select", "radio-select");
        tracks.forEach((t, i) => {
            const o = el("option", "", label(t));
            o.value = i;
            ui.select.appendChild(o);
        });
        ui.select.addEventListener("change", () => play(Number(ui.select.value)));

        ui.pp = el("div", "sl-char-btn radio-btn", PAUSE_ICON);
        ui.pp.title = "Pause";
        ui.pp.addEventListener("click", toggle);
        const skip = el("div", "sl-char-btn radio-btn", SKIP_ICON);
        skip.title = "Skip";
        skip.addEventListener("click", next);

        if (!tracks.length) ui.select.disabled = true;
        ctl.append(ui.select, ui.pp, skip);
        host.append(now, ctl);
    }

    function syncUI() {
        if (ui.name && tracks.length) ui.name.textContent = index >= 0 ? label(tracks[index]) : "";
        if (ui.select && index >= 0 && Number(ui.select.value) !== index) ui.select.value = index;
        if (ui.pp) {
            const playing = wantPlaying && !audio.paused;
            ui.pp.textContent = playing || (wantPlaying && blocked) ? PAUSE_ICON : PLAY_ICON;
            ui.pp.title = playing || (wantPlaying && blocked) ? "Pause" : "Play";
        }
    }

    // ---------- reactive bars ----------
    const levels = new Array(BAR_COUNT).fill(0); // 0..1, smoothed
    let t0 = 0;

    function frame(ts) {
        requestAnimationFrame(frame);
        if (!ui.bars.length || !ui.bars[0].offsetParent) return; // popup closed, skip the work
        const playing = wantPlaying && !audio.paused;
        const target = new Array(BAR_COUNT).fill(0);

        if (playing && analyser) {
            analyser.getByteFrequencyData(freq);
            const usable = Math.floor(freq.length * 0.75); // top bins are mostly empty in mp3s
            const per = usable / BAR_COUNT;
            for (let i = 0; i < BAR_COUNT; i++) {
                let sum = 0;
                const from = Math.floor(i * per);
                const to = Math.max(from + 1, Math.floor((i + 1) * per));
                for (let k = from; k < to; k++) sum += freq[k];
                target[i] = sum / (to - from) / 255;
            }
        } else if (playing) { // no analyser (file://): fake it
            for (let i = 0; i < BAR_COUNT; i++) {
                target[i] = 0.25 + 0.35 * Math.abs(Math.sin(ts / 260 + i * 1.3)) + 0.25 * Math.random();
            }
        }

        for (let i = 0; i < BAR_COUNT; i++) {
            levels[i] += (target[i] - levels[i]) * (target[i] > levels[i] ? 0.6 : 0.2); // fast attack, slow fall
            ui.bars[i].style.height = Math.round(BAR_MIN + levels[i] * (BAR_MAX - BAR_MIN)) + "px";
        }
    }

    // ---------- init ----------
    buildVolumeRow();
    buildRadioUI();
    applyVolume();

    if (tracks.length) {
        wantPlaying = !isPausedByUser();
        load(pickNext());
        if (wantPlaying) tryPlay(); // blocked until the first gesture, then onGesture retries
    } else {
        console.warn("[radio] no tracks in content/music/music_list.js");
    }
    syncUI();
    requestAnimationFrame(frame);

    // keep the slider in sync with Store.reset / importAll
    Store.onChange("options", () => {
        applyVolume();
        if (ui.volume && document.activeElement !== ui.volume) ui.volume.value = Math.round(getVolume() * 100);
        const shouldPlay = !isPausedByUser();
        if (shouldPlay !== wantPlaying && tracks.length) { shouldPlay ? play() : pause(); }
    });

    return {
        play,
        pause,
        toggle,
        next,
        getVolume,
        setVolume,
        current: () => (index >= 0 ? { index, ...tracks[index] } : null),
        tracks: () => tracks.slice(),
    };
})();
