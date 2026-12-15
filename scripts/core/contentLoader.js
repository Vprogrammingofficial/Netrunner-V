// contentLoader.js - registers, validates and serves content packs.
// Load AFTER storage.js and BEFORE any pack file. Packs call Content.register({...}).
//
// A pack is plain data (see packs/test_pack.js for the full format):
//   { id, name, version, core?: true, dependencies: [packIds],
//     decks: [], programs: [], hardware: [], effects: [], actions: [], statuses: [], icons: [] }
//   core: true packs can't be disabled. icons: [{ id, name, svg }] are looked up by id (level editor etc).
//
// Hooks: an item can carry `maker: { onProgramAdd }` (decks / hardware, used by the netrunner maker) and
// `game: { onuse, onpreattack, onattackhit, onattackmiss, onturnstart, onturnend, onstatusadd, onstatusremove }` (any item, used
// during play, see hooks.js). Actions have `reveal(ctx)`, `effect`, `global`, and deck / hardware / status items can list
// `actions: [ids]` they grant, see actionhandler.js. Statuses are their own collection: entities hold them by id, see statushandler.js.
// Both must be objects of functions.
// Program types: attacker (no hp, can't be targeted, once per turn), defender (activated once, can't be switched off), booster
// (switched on and off freely), summoner (summons a black ice), black_ice (the definition of a black ice entity).
// A program with `always: true` is ever present (like zap): sl 0, no hp, never installed, never shown in the maker.
//
// Other systems only use:
//   Content.getActive()            -> { decks, programs, hardware, effects, actions, icons } (enabled packs only)
//   Content.get("programs", id)    -> one active item or undefined
//   Content.list()                 -> pack summaries for a UI
//   Content.setEnabled(id, bool)   Content.isEnabled(id)
//   Content.onChange(fn)           -> fires when enabled state changes
//   Content.manifest()             -> [{ id, name, version, dependencies, fingerprint }] of the ENABLED packs, sorted by id
//   Content.fingerprint(packId)    -> a short hash of everything in a pack (item data AND the source text of its functions)
//   Content.compareManifests(host, other) -> { ok, problems: [{ type, pack, text }] }  used when joining a network game: the two sides
//                                     must have exactly the same enabled packs (id, name, version, dependencies) with the same content.
//                                     types: missing (host has it, other doesn't) | extra | name | version | dependencies | content | invalid

const Content = (() => {
    const COLLECTIONS = {
        decks: "deck",
        programs: "program",
        hardware: "hardware",
        effects: "effect",
        actions: "action",
        statuses: "status",
        icons: "icon",
    };
    const PROGRAM_TYPES = ["booster", "defender", "attacker", "summoner", "black_ice"];
    const MAX_DECK_SLOTS = 9;
    const ENABLED_PATH = "content.enabled"; // { [packId]: false } only explicit flags are stored

    const packs = new Map(); // packId -> normalized pack (registration order kept)
    const warnings = [];
    let activeCache = null;

    // ---- helpers ----
    function warn(msg) {
        warnings.push(msg);
        console.warn("[content] " + msg);
    }

    const isInt = (v, min) => Number.isInteger(v) && v >= min;
    const isId = v => typeof v === "string" && /^[a-z0-9_]+$/.test(v);

    function versionCmp(a, b) {
        const pa = String(a).split(".").map(n => parseInt(n) || 0);
        const pb = String(b).split(".").map(n => parseInt(n) || 0);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
            const d = (pa[i] || 0) - (pb[i] || 0);
            if (d) return d;
        }
        return 0;
    }

    // ---- per-collection validation: return an error string or null ----
    const VALIDATORS = {
        decks(it) {
            const s = it.slots;
            if (!s || !isInt(s.uv, 0) || !isInt(s.pr, 0) || !isInt(s.hw, 0)) return "slots must be { uv, pr, hw } integers >= 0";
            const total = s.uv + s.pr + s.hw;
            if (total < 1 || total > MAX_DECK_SLOTS) return `total slots must be 1-${MAX_DECK_SLOTS} (got ${total})`;
            return null;
        },
        programs(it) {
            if (!PROGRAM_TYPES.includes(it.type)) return `type must be one of ${PROGRAM_TYPES.join("/")}`;
            const minSl = it.always ? 0 : 1; // ever-present programs (always: true) take no slots and have no hp
            if (!isInt(it.sl, minSl)) return `sl must be an integer >= ${minSl}`;
            if (!it.always && it.type !== "attacker" && !isInt(it.hp, 1)) return "hp must be an integer >= 1 (attackers have no hp)";
            if (it.status !== undefined && typeof it.status !== "string") return "status must be the id of a status (given to the user while the program is active)";
            return null;
        },
        hardware(it) {
            if (!isInt(it.sl, 1)) return "sl must be an integer >= 1";
            return null;
        },
        effects() { return null; },
        statuses() { return null; }, // { id, name, desc, data?, game: { onturnstart, ... } } see hooks.js / statushandler.js
        actions(it) {
            const c = it.actcost;
            if (c !== undefined && c !== "all" && !(typeof c === "number" && c >= 0)) return 'actcost must be a number >= 0 or "all"';
            if (it.reveal !== undefined && typeof it.reveal !== "function") return "reveal must be a function";
            if (it.effect !== undefined && typeof it.effect !== "string") return "effect must be a string (the name of hardcoded code)";
            return null;
        },
        icons(it) {
            if (typeof it.svg !== "string") return "svg must be a string";
            return null;
        },
    };

    // maker (decks / hardware) and game (any item) hold hook functions
    function hookError(item) {
        for (const group of ["maker", "game"]) {
            const h = item[group];
            if (h === undefined) continue;
            if (!h || typeof h !== "object" || Array.isArray(h)) return `${group} must be an object of functions`;
            for (const [k, fn] of Object.entries(h)) if (typeof fn !== "function") return `${group}.${k} must be a function`;
        }
        return null;
    }

    // decks, hardware and statuses can grant actions while they are active: actions: ['act_id', ...]
    function grantError(item) {
        if (item.actions === undefined) return null;
        return Array.isArray(item.actions) && item.actions.every(a => typeof a === "string") ? null : "actions must be an array of action ids";
    }

    function normalizeItem(coll, raw, packId) {
        if (!raw || typeof raw !== "object") return { error: "not an object" };
        if (!isId(raw.id)) return { error: "id must be lowercase letters, digits and underscores" };
        if (typeof raw.name !== "string" || !raw.name) return { error: "name is required" };
        const item = {
            ...raw,
            kind: COLLECTIONS[coll],
            packId,
            desc: raw.desc ?? "",
            cost: raw.cost ?? 0,
        };
        const err = VALIDATORS[coll](item) || hookError(item) || grantError(item);
        if (err) return { error: err };
        return { item: Object.freeze(item) };
    }

    // ---- registration ----
    function register(pack) {
        if (!pack || !isId(pack.id)) { warn("pack rejected: missing/invalid id"); return false; }
        if (typeof pack.name !== "string" || !pack.name) { warn(`pack "${pack.id}" rejected: name is required`); return false; }
        if (typeof pack.version !== "string") { warn(`pack "${pack.id}" rejected: version string is required`); return false; }
        if (pack.dependencies !== undefined && !Array.isArray(pack.dependencies)) { warn(`pack "${pack.id}" rejected: dependencies must be an array`); return false; }

        const existing = packs.get(pack.id);
        if (existing && versionCmp(pack.version, existing.version) <= 0) {
            warn(`pack "${pack.id}" v${pack.version} ignored (v${existing.version} already registered)`);
            return false;
        }

        let pr = { data: null, code: null, items: {} };
        try { pr = prints(pack); } catch (e) { warn(`pack "${pack.id}": could not be fingerprinted (${e && e.message}), it will not match anywhere`); }

        const norm = {
            id: pack.id,
            name: pack.name,
            version: pack.version,
            fingerprint: pr.data,
            codeprint: pr.code,
            itemprints: pr.items,
            core: pack.core === true,
            dependencies: [...(pack.dependencies || [])],
            items: {},
        };

        for (const coll of Object.keys(COLLECTIONS)) {
            norm.items[coll] = [];
            const seen = new Set();
            for (const raw of (pack[coll] || [])) {
                const { item, error } = normalizeItem(coll, raw, pack.id);
                if (error) { warn(`${pack.id}.${coll}[${raw && raw.id}]: ${error} - skipped`); continue; }
                if (seen.has(item.id)) { warn(`${pack.id}.${coll}: duplicate id "${item.id}" - skipped`); continue; }
                seen.add(item.id);
                norm.items[coll].push(item);
            }
        }

        packs.set(norm.id, norm);
        activeCache = null;
        scheduleRender();
        return true;
    }

    // ---- enabled state ----
    function missingDeps(id) {
        const p = packs.get(id);
        return p ? p.dependencies.filter(d => !packs.has(d)) : [];
    }

    // a pack is enabled when its flag isn't false AND every dependency is enabled
    function isEnabled(id, _seen = new Set()) {
        const p = packs.get(id);
        if (!p || _seen.has(id)) return false;
        _seen.add(id);
        if (!p.core && Store.get(ENABLED_PATH + "." + id) === false) return false;
        return p.dependencies.every(d => isEnabled(d, new Set(_seen)));
    }

    // enabling a pack also enables its (transitive) dependencies
    function setEnabled(id, on) {
        if (!packs.has(id)) return { ok: false, reason: "Unknown pack" };
        if (!on && packs.get(id).core) return { ok: false, reason: "Core packs can't be disabled" };
        const flags = Store.get(ENABLED_PATH, {});
        if (on) {
            const stack = [id];
            const seen = new Set();
            while (stack.length) {
                const cur = stack.pop();
                if (seen.has(cur)) continue;
                seen.add(cur);
                const p = packs.get(cur);
                if (!p) return { ok: false, reason: `Missing dependency "${cur}"` };
                flags[cur] = true;
                stack.push(...p.dependencies);
            }
        } else {
            flags[id] = false; // dependents become disabled automatically via isEnabled
        }
        Store.set(ENABLED_PATH, flags);
        return { ok: true };
    }

    // ---- active content ----
    function buildActive() {
        const out = { decks: [], programs: [], hardware: [], effects: [], actions: [], statuses: [], icons: [], _byId: {} };
        for (const coll of Object.keys(COLLECTIONS)) out._byId[coll] = new Map();

        for (const p of packs.values()) {
            if (!isEnabled(p.id)) continue;
            for (const coll of Object.keys(COLLECTIONS)) {
                for (const item of p.items[coll]) {
                    if (out._byId[coll].has(item.id)) {
                        warn(`id clash in ${coll}: "${item.id}" from ${p.id} ignored (already provided by ${out._byId[coll].get(item.id).packId})`);
                        continue;
                    }
                    out._byId[coll].set(item.id, item);
                    out[coll].push(item);
                }
            }
        }
        return out;
    }

    function active() {
        if (!activeCache) activeCache = buildActive();
        return activeCache;
    }

    function getActive() {
        const a = active();
        return { decks: a.decks, programs: a.programs, hardware: a.hardware, effects: a.effects, actions: a.actions, statuses: a.statuses, icons: a.icons };
    }

    function get(collection, id) {
        const m = active()._byId[collection];
        return m ? m.get(id) : undefined;
    }

    function list() {
        return [...packs.values()].map(p => ({
            id: p.id,
            name: p.name,
            version: p.version,
            core: p.core,
            dependencies: [...p.dependencies],
            missing: missingDeps(p.id),
            enabled: isEnabled(p.id),
            counts: Object.fromEntries(Object.keys(COLLECTIONS).map(c => [c, p.items[c].length])),
        }));
    }

    function onChange(fn) {
        return Store.onChange(ENABLED_PATH, fn);
    }

    // ---- network match ----
    // What a joiner and a host compare. Only the DATA of a pack decides (names, descriptions, costs, stats, icons...): that is what a
    // player's screen is built from. The game itself runs on the host, so the SOURCE TEXT of a pack's functions can't make a joiner
    // play differently; it is hashed apart and a difference there is only a warning. Everything is taken once, in register(), from
    // the pack exactly as its file handed it over (a running game can change nested objects inside an item afterwards).
    //   fingerprint  hash of the data (a function counts as "there is a function here")
    //   code         hash of the functions' source text (whitespace made equal)
    //   items        "<category>:<id>" -> 8 characters of data hash + 8 of code hash, to say WHICH item differs
    //   algo         bumped whenever this method changes: two pages with different loaders can't be compared (stale cache?)
    const ALGO = 2;

    // a canonical text of a value: keys sorted. Functions are "fn" (data view) or left out (code view uses canonCode)
    function canon(v) {
        if (v === null) return "null";
        switch (typeof v) {
            case "function": return "fn";
            case "string": return JSON.stringify(v);
            case "undefined": return "undef";
            case "object":
                if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
                return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
            default: return String(v);
        }
    }

    // only the functions: their source with every run of whitespace made one space ("" if there is none anywhere inside)
    function canonCode(v) {
        if (typeof v === "function") return Function.prototype.toString.call(v).replace(/\s+/g, " ").trim();
        if (!v || typeof v !== "object") return "";
        const parts = Array.isArray(v)
            ? v.map((x, i) => [i, canonCode(x)])
            : Object.keys(v).sort().map(k => [k, canonCode(v[k])]);
        const kept = parts.filter(([, s]) => s).map(([k, s]) => `${k}=${s}`);
        return kept.length ? "{" + kept.join(",") + "}" : "";
    }

    // cyrb53: a fast 53-bit string hash. It is there to catch two packs that say "1.0" and aren't the same, not to stop an attacker.
    function hash53(str) {
        let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
        for (let i = 0; i < str.length; i++) {
            const ch = str.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
    }

    function prints(pack) {
        const items = {};
        for (const [cat, list] of Object.entries(pack)) {
            if (!Array.isArray(list)) continue;
            for (const it of list) {
                if (it && typeof it === "object" && typeof it.id === "string") items[`${cat}:${it.id}`] = hash53(canon(it)).slice(0, 8) + hash53(canonCode(it)).slice(0, 8);
            }
        }
        return { data: hash53(canon(pack)), code: hash53(canonCode(pack)), items };
    }

    function fingerprint(id) {
        const p = packs.get(id);
        return p ? p.fingerprint : null;
    }

    function manifest() {
        return [...packs.values()].filter(p => isEnabled(p.id)).map(p => ({
            id: p.id,
            name: p.name,
            version: p.version,
            dependencies: [...p.dependencies].sort(),
            fingerprint: p.fingerprint,
            code: p.codeprint,
            items: p.itemprints,
            algo: ALGO,
        })).sort((a, b) => (a.id < b.id ? -1 : 1));
    }

    // what is wrong with a content list, in words (null if nothing)
    function listFault(m) {
        if (!Array.isArray(m)) return "it is not a list";
        for (let i = 0; i < m.length; i++) {
            const e = m[i];
            if (!e || typeof e !== "object") return `entry ${i + 1} is not an object`;
            for (const k of ["id", "name", "version", "fingerprint"]) if (typeof e[k] !== "string") return `entry ${i + 1} ("${e.id}") has no ${k}`;
            if (!Array.isArray(e.dependencies)) return `entry ${i + 1} ("${e.id}") has no dependency list`;
        }
        return null;
    }

    const short = fp => String(fp).slice(0, 8);

    // which items differ between two packs: lines like  programs "zap": data differs  (at most 6)
    function itemDiff(hi, oi) {
        if (!hi || !oi || typeof hi !== "object" || typeof oi !== "object") return [];
        const out = [];
        for (const key of new Set([...Object.keys(hi), ...Object.keys(oi)])) {
            const [cat, ...rest] = key.split(":");
            const label = `${cat} "${rest.join(":")}"`;
            if (!(key in oi)) out.push(`${label} is only on the host`);
            else if (!(key in hi)) out.push(`${label} is only here`);
            else if (String(hi[key]).slice(0, 8) !== String(oi[key]).slice(0, 8)) out.push(`${label}: data differs`);
        }
        return out.length > 6 ? [...out.slice(0, 6), `and ${out.length - 6} more`] : out;
    }

    // -> { ok, problems: [{ type, pack, text }], warnings: [text] }
    // problems stop a join. warnings don't: the data is the same and only the source text of some function differs.
    function compareManifests(host, other) {
        const hostFault = listFault(host), otherFault = listFault(other);
        if (hostFault) return { ok: false, warnings: [], problems: [{ type: "invalid", pack: null, text: `the host's content list is not valid: ${hostFault}` }] };
        if (otherFault) return { ok: false, warnings: [], problems: [{ type: "invalid", pack: null, text: `your content list was ${other === undefined || other === null ? "not sent" : "not valid: " + otherFault}` }] };

        const problems = [], warnings = [];
        const add = (type, pack, text) => problems.push({ type, pack, text });
        const algoOf = list => list.map(e => e.algo | 0).sort()[0] | 0; // (all entries of one list come from one loader)
        if (host.length && other.length && algoOf(host) !== algoOf(other)) {
            return { ok: false, warnings, problems: [{ type: "loader", pack: null, text: `the host and you run different versions of the content loader (${algoOf(host)} and ${algoOf(other)}): update the files and refresh both pages (Ctrl+F5 / clear the cache)` }] };
        }

        const theirs = new Map(other.map(e => [e.id, e]));
        const hosts = new Set(host.map(e => e.id));

        for (const h of host) {
            const o = theirs.get(h.id);
            if (!o) { add("missing", h.id, `"${h.name}" v${h.version} is not installed or not enabled`); continue; }
            if (o.name !== h.name) add("name", h.id, `pack "${h.id}" is called "${h.name}" on the host and "${o.name}" here`);
            if (o.version !== h.version) { add("version", h.id, `"${h.name}" is v${h.version} on the host and v${o.version} here`); continue; }
            if ([...o.dependencies].sort().join(",") !== [...h.dependencies].sort().join(",")) add("dependencies", h.id, `"${h.name}" needs ${h.dependencies.join(", ") || "nothing"} on the host and ${o.dependencies.join(", ") || "nothing"} here`);
            if (o.fingerprint !== h.fingerprint) {
                const which = itemDiff(h.items, o.items);
                add("content", h.id, `"${h.name}" v${h.version} has different content (host ${short(h.fingerprint)}, yours ${short(o.fingerprint)})${which.length ? ": " + which.join("; ") : ""}`);
            } else if (h.code && o.code && o.code !== h.code) {
                warnings.push(`"${h.name}" v${h.version}: the code of some of its functions differs (host ${short(h.code)}, yours ${short(o.code)}). The data is the same, so this is allowed`);
            }
        }
        for (const o of other) if (!hosts.has(o.id)) add("extra", o.id, `"${o.name}" v${o.version} is enabled here but not on the host`);
        return { ok: problems.length === 0, problems, warnings };
    }

    // ---- graphics: fills #content-list (inside #pu-content) using existing classes only ----
    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined) e.textContent = text;
        return e;
    }

    function renderList() {
        const box = document.getElementById("content-list");
        if (!box) return;
        box.replaceChildren();
        const all = list();
        if (!all.length) { box.appendChild(el("div", "sl-charlist__empty", "NO PACKS REGISTERED")); return; }

        for (const pack of all) {
            const row = el("div", "sl-char-card");

            const info = el("div", "sl-char-card__info");
            info.appendChild(el("div", "sl-char-card__name", `${pack.name} v${pack.version}`));
            const counts = Object.entries(pack.counts).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(", ");
            info.appendChild(el("div", "sl-char-card__stats", counts || "empty"));
            if (pack.dependencies.length) info.appendChild(el("div", "sl-char-card__date", "requires: " + pack.dependencies.join(", ")));
            if (pack.missing.length) info.appendChild(el("div", "sl-char-card__date", "MISSING: " + pack.missing.join(", ")));
            row.appendChild(info);

            const blocked = pack.missing.length > 0 || pack.core;
            const toggle = el("div", "peg-toggle" + (blocked ? " peg-toggle--disabled" : ""));
            toggle.appendChild(el("span", "peg-label peg-label--off", "OFF"));
            const track = el("div", "peg-track" + (pack.enabled ? " peg-track--on" : ""));
            track.appendChild(el("div", "peg-knob"));
            toggle.appendChild(track);
            toggle.appendChild(el("span", "peg-label peg-label--on", "ON"));
            if (!blocked) toggle.addEventListener("click", () => setEnabled(pack.id, !pack.enabled));
            row.appendChild(toggle);

            box.appendChild(row);
        }
    }

    // packs register after this file loads, so draw once the current script batch is done
    let renderTimer = null;
    function scheduleRender() {
        clearTimeout(renderTimer);
        renderTimer = setTimeout(renderList, 0);
    }

    // any change to enabled flags invalidates the cache, then redraws
    Store.onChange(ENABLED_PATH, () => { activeCache = null; scheduleRender(); });

    return { register, getActive, get, list, isEnabled, setEnabled, missingDeps, onChange, manifest, fingerprint, compareManifests, warnings, PROGRAM_TYPES };
})();
