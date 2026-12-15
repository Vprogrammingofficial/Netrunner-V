// playerhost.js - the host's screen (#screen-ph) while a network game runs: the game master's screen.
//
// Entering it starts the network game (AutoHost.start network, NetGame.hostStart) and moves the whole game UI (#screen-gm) into the
// top left box, so the game master looks at the net with the same UI the players have (PlayerUI, as a spectator: no death screen).
//   left, below the game UI   the join code, the players (KICK / BAN, who is away), QUIT (twice: it ends the game for everybody)
//   right, middle             one of four panels, picked by the tabs above it:
//       MANIPULATE   kill / move the subject, spawn black ice
//       QUEUE        both turn queues; drag to reorder, click to select someone
//       CONTROL      fudge the subject's next rolls, hp, statuses, jackouts, and the game master's own turn (end turn, an ice's attack)
//       LOG          what is happening, as text
//   right, bottom             the meta panel: what the game UI shows, and AUTO
//       FOLLOW (whoever's turn it is) / SELECTED (the one picked in the queue) / MAP (the whole net, nobody's eyes)
//       AUTO on: the AI plays every entity without a player. Off: the game stops at each of them and waits for the game master, who
//       plays it through the game UI (a netrunner) or the control tab (black ice: one attack, or pass).
// The "subject" is whoever the game UI is showing.  PlayerHost.leave() ends the game.

const PlayerHost = (() => {
    const GAME_PATH = "session.game";
    const LOG_MAX = 300;
    const $ = id => document.getElementById(id);

    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined) e.textContent = text;
        return e;
    }

    let tab = "manip";
    let mode = "follow";
    let selected = null;   // ueid picked in the queue
    let shown;             // what PlayerUI is set up for: a ueid, "map" or null
    let viewedUeid = null; // who the game UI's commands are for
    let worldData = null;
    let subSig = "";
    let wired = false;
    let embedded = null;
    let bound = [];
    let quitTimer = null;
    const logLines = [];

    const world = () => AutoHost.world;
    const turn = () => AutoHost.turn;
    const entity = ueid => { const w = world(); return w ? w.entitieslist.find(e => e.ueid === ueid) || null : null; };
    const floorIdOf = e => { const f = e && world() ? EntityHandler.floorOf(world(), e.ueid) : null; return f ? f.id : null; };
    const programName = id => { const d = typeof Content !== "undefined" ? Content.get("programs", id) : null; return d ? d.name : id; };

    function nameOf(e) {
        if (!e) return "?";
        if (e.type === "n") return ((e.char && e.char.name) || `NETRUNNER ${e.ueid}`).toUpperCase();
        return `${programName(e.ref)}${e.summoner ? " (SUMMONED)" : ""} #${e.ueid}`.toUpperCase();
    }

    // ---------- who the game UI shows ----------
    function targetOf() {
        const w = world(), t = turn();
        if (!w || !t) return null;
        if (mode === "map") return "map";
        if (mode === "selected") { const e = entity(selected); return e && !e.dead ? e.ueid : null; }
        const cur = GameCore.currentEntity(w, t); // follow: whoever's turn it is
        return cur && !cur.dead ? cur.ueid : null;
    }

    const subjectOf = () => { const t = targetOf(); return t === null || t === "map" ? null : entity(t); };

    function setViewer(g) {
        const target = g ? (g.map ? "map" : g.ueid) : null;
        if (target !== shown) { // a different one to look at: the UI starts afresh (animations, the combat screen...)
            shown = target;
            PlayerUI.reset();
            PlayerUI.setSpectator(true);
            PlayerUI.start(() => worldData, cmd => (viewedUeid !== null ? AutoHost.gmCommand(viewedUeid, cmd) : false));
            if (g) PlayerUI.init({ ueid: g.ueid, char: g.char });
        }
        viewedUeid = g && !g.map ? g.ueid : null;
        worldData = g ? g.view : null;
        if (g) PlayerUI.update(g.view, g.yourTurn, g.events);
    }

    // ---------- the log ----------
    function pushLog(text) {
        const named = text.replace(/entity (\d+)/g, (m, id) => nameOf(entity(Number(id))));
        logLines.push(named);
        if (logLines.length > LOG_MAX) logLines.shift();
    }

    // ---------- small builders ----------
    function sec(title) {
        const s = el("div", "ph-sec");
        if (title) s.appendChild(el("div", "ph-cap", title));
        return s;
    }

    function btn(label, fn, on) {
        const b = el("div", "sl-char-btn" + (on ? " ph-on" : ""), label);
        b.addEventListener("click", fn);
        return b;
    }

    function select(options, value) { // [{ value, label }]
        const s = el("select", "radio-select ph-select");
        for (const o of options) { const op = el("option", "", o.label); op.value = String(o.value); s.appendChild(op); }
        if (value !== undefined) s.value = String(value);
        return s;
    }

    const floorOptions = () => world().worldmap.floors.map(f => ({ value: f.id, label: `FLOOR ${f.id}` }));

    // ---------- the panels ----------
    function panelManip(box, subject) {
        const s1 = sec("SUBJECT");
        s1.appendChild(el("div", "", subject ? `${nameOf(subject)} | FLOOR ${floorIdOf(subject)} | HP ${subject.chp}` : "NONE (FOLLOW SOMEONE, OR SELECT ONE IN THE QUEUE)"));
        if (subject) {
            const kill = el("div", "ph-row");
            kill.appendChild(btn("KILL", () => AutoHost.gmKill(subject.ueid)));
            s1.appendChild(kill);

            const move = el("div", "ph-row");
            const floors = floorOptions().filter(o => o.value !== floorIdOf(subject));
            if (floors.length) {
                const sel = select(floors);
                move.append(el("span", "", "MOVE TO"), sel, btn("GO", () => AutoHost.gmMove(subject.ueid, Number(sel.value))));
                s1.appendChild(move);
            }
        }
        box.appendChild(s1);

        const s2 = sec("SPAWN BLACK ICE");
        const ices = ((typeof Content !== "undefined" && Content.getActive().programs) || []).filter(p => p.type === "black_ice");
        if (!ices.length) s2.appendChild(el("div", "", "NO BLACK ICE IN THE LOADED CONTENT"));
        else {
            const prog = select(ices.map(p => ({ value: p.id, label: String(p.name).toUpperCase() })));
            const fl = select(floorOptions());
            const row = el("div", "ph-row");
            row.append(prog, el("span", "", "ON"), fl, btn("SPAWN", () => AutoHost.gmSpawnIce(prog.value, Number(fl.value))));
            s2.appendChild(row);
        }
        box.appendChild(s2);
    }

    function panelQueue(box) {
        const t = turn(), w = world();
        for (const [phase, title] of [["n", "NETRUNNERS"], ["b", "BLACK ICE"]]) {
            const s = sec(title);
            const list = el("div", "ph-queue");
            list.addEventListener("dragover", e => e.preventDefault());
            list.addEventListener("drop", e => { // dropped on the empty part: to the end
                if (e.target !== list) return;
                e.preventDefault();
                const [ph, id] = String(e.dataTransfer.getData("text/plain")).split(":");
                if (ph === phase) AutoHost.gmReorder(phase, Number(id), t.queues[phase].length);
            });
            t.queues[phase].forEach((ueid, i) => {
                const e = entity(ueid);
                const here = t.phase === phase && t.index === i;
                const chip = el("div", "ph-chip" + (here ? " cur" : "") + (selected === ueid ? " sel" : ""), `${here ? "\u25B6 " : ""}${nameOf(e)}`);
                chip.draggable = true;
                chip.addEventListener("click", () => { selected = ueid; mode = "selected"; refresh(); });
                chip.addEventListener("dragstart", ev => { ev.dataTransfer.setData("text/plain", `${phase}:${ueid}`); ev.dataTransfer.effectAllowed = "move"; });
                chip.addEventListener("dragover", ev => { ev.preventDefault(); chip.classList.add("over"); });
                chip.addEventListener("dragleave", () => chip.classList.remove("over"));
                chip.addEventListener("drop", ev => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    chip.classList.remove("over");
                    const [ph, id] = String(ev.dataTransfer.getData("text/plain")).split(":");
                    if (ph === phase && Number(id) !== ueid) AutoHost.gmReorder(phase, Number(id), i);
                });
                list.appendChild(chip);
            });
            if (!t.queues[phase].length) list.appendChild(el("div", "ph-empty", "EMPTY"));
            s.appendChild(list);
            box.appendChild(s);
        }
    }

    function panelControl(box, subject) {
        const t = turn(), w = world();
        if (!subject) { box.appendChild(sec("CONTROL")).appendChild(el("div", "", "NO SUBJECT (FOLLOW SOMEONE, OR SELECT ONE IN THE QUEUE)")); return; }

        const head = sec("SUBJECT");
        head.appendChild(el("div", "", `${nameOf(subject)} | HP ${subject.chp}`));
        box.appendChild(head);

        // the game master's own turn: the subject is the one being waited for
        const cur = GameCore.currentEntity(w, t);
        if (t.waiting === GameCore.GM && cur === subject) {
            const s = sec("YOUR TURN");
            if (subject.type === "n") {
                s.appendChild(el("div", "", `ACT ${subject.act} (PLAY IT IN THE GAME UI)`));
                const r = el("div", "ph-row");
                r.appendChild(btn("END TURN", () => AutoHost.gmCommand(subject.ueid, { type: "pass" })));
                s.appendChild(r);
            } else {
                const def = typeof Content !== "undefined" ? Content.get("programs", subject.ref) : null;
                const combat = CombatHandler.combatOf(w, subject.ueid);
                const pool = combat && def ? AIHandler.targetPool(def, AIHandler.foesIn(w, subject, combat)) : [];
                if (!pool.length) s.appendChild(el("div", "", combat ? "NOTHING IT CAN HIT" : "NOT IN COMBAT"));
                for (const p of pool) {
                    const target = entity(p.ueid);
                    const prog = p.upid && target && target.programs && target.programs[p.upid] ? `: ${programName(target.programs[p.upid].source)}` : "";
                    const r = el("div", "ph-row");
                    r.appendChild(btn("ATTACK", () => AutoHost.gmCommand(subject.ueid, { type: "attack", target: p.ueid, ...(p.upid ? { targetUpid: p.upid } : {}) })));
                    r.appendChild(el("span", "", `${nameOf(target)}${prog.toUpperCase()}`));
                    s.appendChild(r);
                }
                const r = el("div", "ph-row");
                r.appendChild(btn("PASS", () => AutoHost.gmCommand(subject.ueid, { type: "pass" })));
                s.appendChild(r);
            }
            box.appendChild(s);
        }

        const f = sec("FUDGE THE NEXT ROLL");
        const mode_ = subject.fudge ? subject.fudge.mode : null;
        const fr = el("div", "ph-row");
        fr.append(btn("FAIL", () => AutoHost.gmFudge(subject.ueid, "fail"), mode_ === "fail"),
                  btn("OFF", () => AutoHost.gmFudge(subject.ueid, null), !mode_),
                  btn("SUCCEED", () => AutoHost.gmFudge(subject.ueid, "success"), mode_ === "success"));
        f.appendChild(fr);
        f.appendChild(el("div", "", "EVERY ROLL BUT DAMAGE: ATTACKS, FIREWALLS, EYE DEE, SLIDE..."));
        box.appendChild(f);

        const h = sec("HEALTH");
        const hr = el("div", "ph-row");
        for (const d of [-5, -1, 1, 5]) hr.appendChild(btn(d > 0 ? `+${d}` : String(d), () => AutoHost.gmHp(subject.ueid, d)));
        h.appendChild(hr);
        box.appendChild(h);

        const st = sec("STATUSES");
        for (const [suid, inst] of Object.entries(subject.status || {})) {
            const def = typeof Content !== "undefined" ? Content.get("statuses", inst.source) : null;
            const r = el("div", "ph-row");
            r.append(btn("\u00D7", () => AutoHost.gmStatus(subject.ueid, "remove", suid)), el("span", "", String(def ? def.name : inst.source).toUpperCase()));
            st.appendChild(r);
        }
        const defs = (typeof Content !== "undefined" && Content.getActive().statuses) || [];
        if (defs.length) {
            const sel = select(defs.map(s => ({ value: s.id, label: String(s.name).toUpperCase() })));
            const r = el("div", "ph-row");
            r.append(sel, btn("ADD", () => AutoHost.gmStatus(subject.ueid, "add", sel.value)));
            st.appendChild(r);
        }
        box.appendChild(st);

        if (subject.type === "n" && !subject.jackedout) {
            const j = sec("JACK OUT");
            const r = el("div", "ph-row");
            r.append(btn("SAFE", () => AutoHost.gmJackout(subject.ueid, false)), btn("UNSAFE", () => AutoHost.gmJackout(subject.ueid, true)));
            j.appendChild(r);
            j.appendChild(el("div", "", "UNSAFE: TRACED BACK TO SPAWN, HIT BY THE BLACK ICE ON THE WAY"));
            box.appendChild(j);
        }
    }

    function panelLog(box) {
        const log = el("div", "ph-log");
        for (const line of logLines) log.appendChild(el("div", "", line));
        box.appendChild(log);
        box.scrollTop = box.scrollHeight;
    }

    function subSignature(subject) {
        const t = turn();
        if (!t) return "";
        switch (tab) {
            case "queue": return JSON.stringify([t.queues, t.phase, t.index, t.started, selected, world().entitieslist.length]);
            case "control": return JSON.stringify([subject && subject.ueid, subject && subject.chp, subject && Object.keys(subject.status || {}), subject && subject.fudge, subject && !!subject.jackedout, t.waiting, t.phase, t.index, subject && subject.act]);
            case "manip": return JSON.stringify([subject && subject.ueid, subject && floorIdOf(subject), subject && subject.chp]);
            default: return String(logLines.length);
        }
    }

    function renderSub(force) {
        const box = $("ph-sub");
        if (!box || !turn()) return;
        const subject = subjectOf();
        const sig = tab + "|" + subSignature(subject);
        if (!force && sig === subSig) return; // nothing changed: leave what the game master is pointing at alone
        subSig = sig;
        box.replaceChildren();
        const header = el("div", "hud-panel__header", { manip: "MANIPULATE", queue: "QUEUE", control: "CONTROL", log: "LOG" }[tab]);
        box.appendChild(header);
        const body = el("div", "ph-body");
        box.appendChild(body);
        if (tab === "manip") panelManip(body, subject);
        else if (tab === "queue") panelQueue(body);
        else if (tab === "control") panelControl(body, subject);
        else panelLog(body);
        if (tab === "log") box.scrollTop = box.scrollHeight;
        document.querySelectorAll("#ph-tabs .sh-button").forEach(b => b.classList.toggle("ph-on", b.dataset.tab === tab));
    }

    // ---------- meta panel ----------
    function renderMeta() {
        const t = turn(), w = world();
        if (!t) return;
        document.querySelectorAll("#ph-seg .sh-button").forEach(b => b.classList.toggle("ph-on", b.dataset.mode === mode));
        $("ph-auto").classList.toggle("on", t.auto !== false);
        const cur = GameCore.currentEntity(w, t);
        let text;
        if (t.waiting === GameCore.GM) text = `YOUR TURN AS ${nameOf(cur)}${mode === "map" ? " (SWITCH TO FOLLOW)" : ""}`;
        else if (t.waiting !== null) text = `WAITING FOR ${nameOf(w.entitieslist.find(e => e.puid === t.waiting))}`;
        else text = "GAME STANDING STILL (NOBODY ON THE NET)";
        $("ph-turn").textContent = `ROUND ${t.round}\n${text}`;
    }

    // ---------- players ----------
    let playersSig = "";
    function renderPlayers(force) {
        const net = window.GLNet, w = world();
        const box = $("ph-players");
        if (!net || !box || !w) return;
        $("ph-code").textContent = net.code || "-----";
        const list = net.players().filter(p => !p.host);
        const away = w.entitieslist.filter(e => e.type === "n" && e.puid !== undefined && e.away);
        const sig = JSON.stringify([list.map(p => [p.id, p.ping]), list.map(p => { const e = w.entitieslist.find(x => x.puid === p.id); return e && [e.chp, !!e.dead, !!e.jackedout]; }), away.map(e => e.ueid)]);
        if (!force && sig === playersSig) return;
        playersSig = sig;
        $("ph-players-head").textContent = `PLAYERS (${list.length})`;
        box.replaceChildren();
        if (!list.length && !away.length) box.appendChild(el("div", "ph-empty", "WAITING FOR PLAYERS"));
        for (const p of list) {
            const e = w.entitieslist.find(x => x.puid === p.id);
            const card = el("div", "sl-char-card");
            const info = el("div", "sl-char-card__info");
            info.appendChild(el("div", "sl-char-card__name", p.name));
            const state = !e ? "" : e.dead ? " | DEAD" : e.jackedout ? " | JACKED OUT" : ` | HP ${e.chp}`;
            info.appendChild(el("div", "sl-char-card__stats", `TEAM ${p.team} | ${p.ping == null ? "--" : p.ping + " MS"}${state}`));
            card.appendChild(info);
            const kick = el("div", "sl-char-btn sl-char-btn--delete", "KICK");
            kick.addEventListener("click", () => net.kick(p.id));
            const ban = el("div", "sl-char-btn sl-char-btn--delete", "BAN");
            ban.addEventListener("click", () => net.ban(p.id));
            card.append(kick, ban);
            box.appendChild(card);
        }
        for (const e of away) { // disconnected: still on the net, waiting for their player (the same device gets it back)
            const card = el("div", "sl-char-card");
            const info = el("div", "sl-char-card__info");
            info.appendChild(el("div", "sl-char-card__name", nameOf(e)));
            info.appendChild(el("div", "sl-char-card__stats", `TEAM ${e.team} | AWAY${e.dead ? " | DEAD" : ` | HP ${e.chp}`}`));
            card.appendChild(info);
            box.appendChild(card);
        }
    }

    function say(text, bad) {
        const box = $("ph-msg");
        if (!box) return;
        box.textContent = text;
        box.classList.toggle("ph-msg--bad", !!bad);
    }

    // ---------- keeping it all up to date ----------
    function refresh(events = []) {
        if (!world() || !turn()) return;
        for (const ev of events) { const text = AutoHost.describe(ev); if (text) pushLog(text); }
        const t = targetOf();
        setViewer(t === null ? null : AutoHost.gmView(t, events));
        renderMeta();
        renderPlayers();
        renderSub();
    }

    // ---------- the game UI lives in this screen while it is up ----------
    function embed() {
        const gm = $("screen-gm"), host = $("ph-game");
        if (!gm || !host || embedded) return;
        embedded = { parent: gm.parentNode, next: gm.nextSibling };
        host.appendChild(gm);
        gm.classList.add("ph-embedded");
        PlayerUI.setSpectator(true);
    }

    function unembed() {
        const gm = $("screen-gm");
        PlayerUI.reset();
        PlayerUI.setSpectator(false);
        shown = undefined;
        if (gm && embedded) {
            gm.classList.remove("ph-embedded");
            embedded.parent.insertBefore(gm, embedded.next);
        }
        embedded = null;
    }

    // ---------- start / stop ----------
    function bind(net, ev, fn) { net.on(ev, fn); bound.push(() => net.off(ev, fn)); }
    function unbind() { bound.forEach(f => f()); bound = []; }

    function leave() {
        clearTimeout(quitTimer);
        unbind();
        AutoHost.setGM(null);
        NetGame.hostStop();
        AutoHost.stop();
        unembed();
        const net = window.GLNet;
        if (net && net.state !== "idle") net.leave();
        Store.delete(GAME_PATH);
        showScreen("screen-gl");
    }

    function wire() {
        if (wired) return;
        wired = true;
        $("ph-tabs").addEventListener("click", e => {
            const b = e.target.closest("[data-tab]");
            if (!b) return;
            tab = b.dataset.tab;
            renderSub(true);
        });
        $("ph-seg").addEventListener("click", e => {
            const b = e.target.closest("[data-mode]");
            if (!b) return;
            mode = b.dataset.mode;
            refresh();
        });
        $("ph-auto").addEventListener("click", () => { if (turn()) AutoHost.setAuto(turn().auto === false); });
        $("ph-copy").addEventListener("click", () => {
            const net = window.GLNet;
            if (net && net.code && navigator.clipboard) navigator.clipboard.writeText(net.code).then(() => say("CODE COPIED"), () => say("COPY FAILED", true));
        });
        const quit = $("ph-quit");
        quit.addEventListener("click", () => { // twice: it ends the game for everybody
            if (quit.dataset.armed) return leave();
            quit.dataset.armed = "1";
            quit.textContent = "SURE?";
            quitTimer = setTimeout(() => { delete quit.dataset.armed; quit.textContent = "QUIT"; }, 3000);
        });
    }

    function enter() {
        const game = Store.get(GAME_PATH);
        const net = window.GLNet;
        if (!game || game.mode !== "host" || !game.level || !net || net.role !== "host" || net.state !== "hosting") {
            // nothing is being hosted (a reload, or the network was stopped): back to the loader, and say so instead of just vanishing
            const why = !game ? "NO GAME IS STORED" : game.mode !== "host" ? `THE STORED GAME IS "${game.mode}"` : !game.level ? "NO LEVEL" : !net ? "NETWORK MODULE MISSING" : `THE NETWORK IS ${net.role}/${net.state}`;
            if (typeof Warn !== "undefined" && game) Warn.show({ title: "NOT HOSTING", lines: [why] });
            showScreen("screen-gl");
            return;
        }
        try { start_(game, net); } catch (err) {
            console.error("[playerhost] could not start", err);
            if (typeof Warn !== "undefined") Warn.show({ title: "HOST SCREEN FAILED", lines: [String((err && err.message) || err)] });
        }
    }

    function start_(game, net) {
        wire();
        unbind();
        logLines.length = 0;
        tab = "manip"; mode = "follow"; selected = null; subSig = ""; playersSig = ""; shown = undefined;
        AutoHost.start({ level: game.level, network: true });
        NetGame.hostStart();
        embed();
        AutoHost.setGM(events => { try { refresh(events); } catch (err) { console.warn("[playerhost]", err); } });

        bind(net, "players", () => renderPlayers(true));
        bind(net, "status", () => renderPlayers(true));
        bind(net, "join", e => say(`${e.player.name} JOINED`));
        bind(net, "leave", e => say(`${e.player.name} LEFT (${e.reason})`));
        bind(net, "blocked", e => say(`${e.name} (BANNED) TRIED TO REJOIN`, true));
        bind(net, "rejected", e => {
            say(`${e.name} REFUSED: ${e.reason}`, true);
            if (typeof Warn !== "undefined") Warn.show({ title: e.reason, lines: [`${e.name} was kicked.`, ...e.detail] });
        });
        bind(net, "closed", e => { say(`NETWORK CLOSED: ${e.reason}`, true); leave(); });
        const onContentWarning = e => say(`CONTENT: ${(e.detail || [])[0] || "code differs"}`, true); // a joiner got in with the same data but other code
        window.addEventListener("content-warning", onContentWarning);
        bound.push(() => window.removeEventListener("content-warning", onContentWarning));
        say("");
        renderPlayers(true);
        renderSub(true);
        refresh();
    }

    registerScreen("screen-ph", { enter });

    return { leave };
})();
