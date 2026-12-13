// playerui.js - in-game player UI (#screen-gm, HUD markup from the previous version + game_ui.css).
// Receives data from player.js. Shows current HP and draws the known world on #gm-canvas (below the HUD).
//
//   PlayerUI.init({ ueid, puid, char })   the player's own character info (first message from the host)
//   PlayerUI.update(view, yourTurn, events)  the known-world view: { floors, entities, objects, connections, team, combat }, whether it
//                                         is this player's turn, and the events to animate (see the animations section)
//   PlayerUI.start(getWorldData, send)    start drawing; getWorldData() returns player.js's current world data,
//                                         send(cmd) sends a command to the host
//   PlayerUI.reset()                      stop drawing and clear
//
// Map controls: drag (left or right mouse) to pan, scroll to zoom (around the cursor).
// On your turn, a click (a left press that doesn't drag) on a floor you aren't on asks the host to move you there.
// When it isn't your turn the actions panel shows a loading symbol (see the loading symbol section).
// The deck panel shows the player's programs as tabs (see the programs section): in combat, hovering or pinning an enemy makes
// the unused attackers that can target it available, and clicking one uses it ({ type: 'attack', program, upid, target }).
// Boosters and defenders are switched on by clicking them (boosters off again too): { type: 'activate' | 'deactivate', upid }.
// Colours: you are blue, entities on your team green, other teams red. A firewall is red until your team has passed it,
// then green. When your team isn't team 0, files, control nodes and cores are red.
// While the player is in combat (view.combat) the map is hidden behind the combat screen, see the combat section:
// hover / click an enemy for its box, ZAP attacks it (a command { type: 'attack', program: 'zap', target: ueid }).
// Death / jacked out: when your entity is dead or has jacked out (and not already asked to jack back in) the pu-gm-jack popup opens, see
// renderJack: name and hp, your team's best virus score, the team's inventory, your statuses, an INFO box, a mini deck, and RESTART (solo,
// dead) / a note (multiplayer, dead) / JACK IN (jacked out) and QUIT. JACK IN sends { type: 'jackin' }. Jack out is the last action
// and says UNSAFE while you are in combat.
// Revealed actions (view.actions) are buttons in the ACTIONS panel (a command { type: 'action', action: id }). A per-object
// entry "id:uoid" (control <node>, copy <file>) shows the object's name after the action's and is sent as is.
// Objects: a hidden file the team has found is blue, a file in the team's inventory and a control node the team controls are green. Hovering an
// action button or ZAP shows its name and description in the INFO section.

const PlayerUI = (() => {
    const METER_MAX_SEGMENTS = 20;
    const ZOOM_MIN = 0.1;
    const ZOOM_MAX = 5;
    const CLICK_SLOP = 4; // px a press may move and still count as a click
    const COL = { main: "#00ff41", entrance: "#ff0066", fill: "#1a1a1a", bg: "#0a0a0a", green: "#00ff41", red: "#ff3344", blue: "#3a8cff", core: "#8b0000" };
    const $ = id => document.getElementById(id);

    let ueid = null;
    let maxHp = 0;
    let yourTurn = false;
    let myTeam = null; // the player's team number, set from each frame's data
    let combat = null; // { floor, members } while the player is in combat
    let myAct = 0;     // the player's current ACT
    let sendCmd = () => false;

    let canvas = null;
    let ctx = null;
    let getWorldData = () => null;
    let running = false;
    let wired = false;
    let drag = null; // { x, y } while panning
    let press = null; // { x, y, moved } while the left button is down
    const cam = { zoom: 1, cx: 0, cy: 0 }; // cx, cy = the world point at the centre of the canvas

    const isActive = () => {
        const s = $("screen-gm");
        return !!s && s.classList.contains("active");
    };

    // ---------- meters (hp / act) ----------
    function renderMeter(boxId, labelId, cur, max) {
        const box = $(boxId);
        box.replaceChildren();
        const segs = Math.max(1, Math.min(max, METER_MAX_SEGMENTS));
        const filled = cur <= 0 || max <= 0 ? 0 : Math.ceil(cur / max * segs);
        for (let i = 0; i < segs; i++) {
            const s = document.createElement("div");
            s.className = "hud-segment " + (i < filled ? "hud-segment--filled" : "hud-segment--empty");
            box.appendChild(s);
        }
        $(labelId).textContent = `${cur}/${max}`;
    }

    let pendingCombat = null; // combat the host reported that is waiting for the map animations to finish

    function init(pkg) {
        ueid = pkg.ueid;
        maxHp = pkg.char.hp;
        renderActions({}); // the loading symbol until the first turn
    }

    function update(view, turn, events) {
        yourTurn = !!turn;
        myTeam = view.team ? view.team.id : null;
        for (const e of view.entities) names.set(e.ueid, nameOf(e));
        const me = view.entities.find(e => e.ueid === ueid);
        if (events && events.length) { queueEvents(view, events); noteCombatEvents(events); queueCombatFx(events); }
        // Back to the map the moment combat stops. While a slide is pending the map is shown too: the slide needs a normal
        // travel command. Walking or sliding INTO combat waits until the map animations have played (the runner's bar and
        // the ice chasing it), see draw().
        const want = me && me.sliding ? null : view.combat;
        if (!want || combat || !lanes.size) { pendingCombat = null; setCombat(want); }
        else pendingCombat = want;
        if (me) {
            renderMeter("hud-hp-meter", "hud-hp-label", me.chp, maxHp);
            renderMeter("hud-act-meter", "hud-act-label", me.act || 0, me.actmax || 0);
            myAct = me.act || 0;
            myPrograms = me.programs || {};
        }
        renderActions(view);
        renderPrograms();
        renderStatuses(me);
        renderJack(me, view);
    }

    // ---------- camera (same maths as le_camera.js) ----------
    const clampZoom = z => Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z));

    function toWorld(sx, sy) {
        return { x: (sx - canvas.width / 2) / cam.zoom + cam.cx, y: (sy - canvas.height / 2) / cam.zoom + cam.cy };
    }

    function toScreen(wx, wy) {
        return { x: (wx - cam.cx) * cam.zoom + canvas.width / 2, y: (wy - cam.cy) * cam.zoom + canvas.height / 2 };
    }

    function zoomAt(sx, sy, factor) {
        const before = toWorld(sx, sy);
        cam.zoom = clampZoom(cam.zoom * factor);
        const after = toWorld(sx, sy);
        cam.cx += before.x - after.x;
        cam.cy += before.y - after.y;
    }

    // ---------- input ----------
    function local(e) {
        const r = canvas.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    function wire() {
        if (wired) return;
        wired = true;
        wireJack();

        // combat screen: hover an enemy to see its box, click to pin it, click empty space to let go
        const cc = $("gm-combat-canvas");
        if (cc) {
            const at = e => { const r = cc.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
            cc.addEventListener("mousemove", e => { cbHover = hitEnemy(at(e)); if (cbHover !== null) cbLast = cbHover; });
            cc.addEventListener("mouseleave", () => { cbHover = null; });
            cc.addEventListener("click", e => { cbPinned = hitEnemy(at(e)); });
        }
        const zap = $("gm-cb-zap");
        if (zap) {
            zap.addEventListener("click", () => {
                if (cbShown === null || !yourTurn || myAct < 1) return;
                sendCmd({ type: "attack", program: "zap", target: cbShown });
            });
            bindInfo(zap, () => {
                const p = typeof Content !== "undefined" ? Content.get("programs", "zap") : null;
                return { name: p ? p.name : "zap", desc: p ? p.desc : "" };
            });
        }

        canvas.addEventListener("mousedown", e => {
            if (e.button === 0 || e.button === 2) drag = { x: e.clientX, y: e.clientY };
            press = e.button === 0 ? { x: e.clientX, y: e.clientY, moved: false } : null;
        });
        canvas.addEventListener("contextmenu", e => e.preventDefault());
        canvas.addEventListener("wheel", e => {
            e.preventDefault();
            const p = local(e);
            zoomAt(p.x, p.y, e.deltaY > 0 ? 0.9 : 1.1);
        }, { passive: false });

        // move/up live on window so releasing outside the canvas can't leave a drag stuck
        window.addEventListener("mousemove", e => {
            if (!drag) return;
            if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > CLICK_SLOP) press.moved = true;
            cam.cx -= (e.clientX - drag.x) / cam.zoom;
            cam.cy -= (e.clientY - drag.y) / cam.zoom;
            drag.x = e.clientX;
            drag.y = e.clientY;
        });
        window.addEventListener("mouseup", e => {
            const p = press;
            drag = null;
            press = null;
            if (p && !p.moved && e.button === 0 && e.target === canvas) onMapClick(local(e));
        });
        window.addEventListener("blur", () => { drag = null; press = null; });
    }

    // a click on a floor you aren't on, on your turn, asks the host to move you there
    function onMapClick(pt) {
        if (!yourTurn) return;
        const data = getWorldData();
        if (!data) return;
        const w = toWorld(pt.x, pt.y);
        const hit = data.floors.find(f => Math.hypot(f.x - w.x, f.y - w.y) < LEState.FLOOR_R);
        if (!hit || hit.entities.includes(ueid)) return;
        sendCmd({ type: "move", destination: hit.id });
    }

    // ---------- animations ----------
    // Played from the host's events (GameCore.eventsFor). Each entity has a lane: its animations play one after
    // another, different entities' animations play side by side. While an entity has animations queued its icon is
    // hidden (the animation carries it). Speed comes from the ANIMATION SPEED option; "off" plays nothing.
    //   anim_traverse         a bar in the entity's colour flies down each connection on its path, one step longer each hop
    //   anim_firewall_bounce  a bar flies at a firewall it failed to clear, bounces off it and returns to the last floor
    //   anim_wait             nothing drawn, just holds the entity's lane (the icon stays hidden) for a moment
    //   A slide: black ice that follow the runner (slide event, then their move events) play a short anim_wait and then the
    //   runner's own path as anim_traverse in their colour, a second bar chasing the first. The combat screen comes back after.
    //
    // Timings are the 1x values in seconds. The option makes them shorter: 2x = half the time (0.5), 5x = 0.2, 10x = 0.1.
    const HOP_TIME = 0.1;        // one connection
    const HOP_COOLDOWN = 0.002;  // pause between connections
    const BAR_LEN = 12;          // world units the bar grows by per hop
    const BAR_W = 7;             // world units thick
    const FOLLOW_LAG = 0.12;     // seconds (1x) a pursuing ice trails the runner's bar by, +0.05 for each further ice
    const lanes = new Map();     // ueid -> [animation, ...], the first one is playing

    // option value -> time multiplier: 1x -> 1, 2x -> 0.5, 5x -> 0.2, 10x -> 0.1 (null = animations off)
    function animScale() {
        const v = typeof Options !== "undefined" ? Options.get("animSpeed") : "1x";
        if (v === "off") return null;
        const n = parseFloat(v);
        return n > 0 ? 1 / n : 1;
    }

    // a connection as a line from floor a's edge to floor b's edge; s is the distance along it
    function connGeom(floors, aId, bId) {
        const a = floors.get(aId), b = floors.get(bId);
        if (!a || !b) return null;
        const dx = b.x - a.x, dy = b.y - a.y, D = Math.hypot(dx, dy);
        if (D === 0) return null;
        const R = LEState.FLOOR_R;
        return { a, ux: dx / D, uy: dy / D, R, S: Math.max(1, D - 2 * R) };
    }

    // a bar covering s0..s1 along the connection (clipped to the connection)
    function drawBar(g, s0, s1, color) {
        s0 = Math.max(0, s0);
        s1 = Math.min(g.S, s1);
        if (s1 <= s0) return;
        const at = s => toScreen(g.a.x + g.ux * (g.R + s), g.a.y + g.uy * (g.R + s));
        const p0 = at(s0), p1 = at(s1);
        ctx.save();
        ctx.lineCap = "butt";
        ctx.lineWidth = BAR_W * cam.zoom;
        ctx.strokeStyle = color;
        ctx.shadowColor = color;
        ctx.shadowBlur = 8;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
        ctx.restore();
    }

    // each animation: (params, k) -> { total seconds, draw(t seconds, floors) }
    const ANIMS = {
        // params: { ueid, wait }   wait in seconds at 1x
        anim_wait(p, k) {
            return { total: p.wait * k, draw() {} };
        },

        // params: { ueid, path: [floorId, ...], color }
        anim_traverse(p, k) {
            const hops = p.path.length - 1;
            const hop = HOP_TIME * k, step = (HOP_TIME + HOP_COOLDOWN) * k;
            return {
                total: hops * hop + (hops - 1) * HOP_COOLDOWN * k,
                draw(t, floors) {
                    const i = Math.min(hops - 1, Math.floor(t / step));
                    const local = t - i * step;
                    if (local > hop) return; // cooling down between connections
                    const g = connGeom(floors, p.path[i], p.path[i + 1]);
                    if (!g) return;
                    const len = BAR_LEN * (i + 1);
                    const head = (g.S + len) * (local / hop); // runs in at one end and out of the other
                    drawBar(g, head - len, head, p.color);
                },
            };
        },

        // params: { ueid, from, to, len, color }   from = the last floor, to = the floor behind the firewall
        anim_firewall_bounce(p, k) {
            const total = HOP_TIME * k;
            return {
                total,
                draw(t, floors) {
                    const g = connGeom(floors, p.from, p.to);
                    if (!g) return;
                    const reach = Math.max(g.S / 2 - LEState.NODE_R, g.S * 0.2); // stops at the firewall node
                    const c = reach * (1 - Math.abs(2 * (t / total) - 1)); // out to the firewall, then back
                    drawBar(g, c - BAR_LEN * p.len, c, p.color);
                },
            };
        },
    };

    function playAnim(name, p) {
        const k = animScale();
        const make = ANIMS[name];
        if (k === null || !make) return;
        const a = make(p, k);
        a.t0 = null; // set when it reaches the front of its lane
        if (!lanes.has(p.ueid)) lanes.set(p.ueid, []);
        lanes.get(p.ueid).push(a);
    }

    function drawAnims(now, floors) {
        for (const [id, q] of lanes) {
            const a = q[0];
            if (a.t0 === null) a.t0 = now;
            const t = (now - a.t0) / 1000;
            if (t >= a.total) {
                q.shift();
                if (q.length) q[0].t0 = now;
                else lanes.delete(id);
                continue;
            }
            a.draw(t, floors);
        }
    }

    // turns the host's events into animations: consecutive moves of one entity become one traverse,
    // a failed firewall roll becomes a bounce (passed firewalls need no animation, the move carries on)
    function queueEvents(view, events) {
        const team = view.team ? view.team.id : null;
        const colorOf = id => {
            const e = view.entities.find(x => x.ueid === id);
            return !e ? COL.red : e.ueid === ueid ? COL.blue : e.team === team ? COL.green : COL.red;
        };

        let run = null; // { ueid, path }
        const flush = () => {
            if (run) playAnim("anim_traverse", { ueid: run.ueid, path: run.path, color: colorOf(run.ueid) });
            run = null;
        };

        let chase = null; // after a slide: { path, ids: ice that follow, n }
        for (const ev of events) {
            if (ev.type === "slide") { // the ice that beat the slide check chase the runner along the same path
                chase = { path: run && run.ueid === ev.ueid ? run.path.slice() : [ev.from, ev.to], ids: new Set(ev.pursuers.filter(p => p.follows).map(p => p.ueid)), n: 0 };
                continue;
            }
            if (ev.type === "move" && chase && chase.ids.has(ev.ueid)) {
                playAnim("anim_wait", { ueid: ev.ueid, wait: FOLLOW_LAG + 0.05 * chase.n++ });
                playAnim("anim_traverse", { ueid: ev.ueid, path: chase.path, color: colorOf(ev.ueid) });
                continue;
            }
            if (ev.type === "move") {
                if (run && run.ueid === ev.ueid && run.path[run.path.length - 1] === ev.from) run.path.push(ev.to);
                else { flush(); run = { ueid: ev.ueid, path: [ev.from, ev.to] }; }
            } else if (ev.type === "firewall" && !ev.passed) {
                const hops = run && run.ueid === ev.ueid ? run.path.length - 1 : 0;
                flush();
                playAnim("anim_firewall_bounce", { ueid: ev.ueid, from: ev.from, to: ev.to, len: hops + 1, color: colorOf(ev.ueid) });
            }
        }
        flush();
    }

    // ---------- programs (deck panel) ----------
    // Every program on the player's entity is a tab in the DECK panel (hardware isn't shown), split evenly across the panel.
    //   unavailable  name only, 50% high, grey
    //   available    name only, 75% high, golden
    //   active       name (+ hp when it has any), 100% high, red
    //   destroyed    name only, 50% high, grey with a red X
    // Attackers: unavailable outside combat. With an enemy hovered (the last hovered one stays) or pinned, the unused attackers
    //   that can target that kind of enemy become available (your turn, with the ACT for it). Clicking one uses it on that
    //   enemy. A used attacker shows as active until its next turn starts.
    // Boosters and defenders: available while they haven't been switched this turn (defenders: this run) and you can pay the
    //   ACT. Clicking an available one activates it. An active booster can be clicked to switch it off (free), an active
    //   defender can't be switched off. They show their hp (current/max) while active.
    let myPrograms = {};   // entity.programs of the player's own entity
    let programsSig = "";  // what the panel shows, so the DOM is only rebuilt when a tab changes

    const programCost = def => (typeof def.actcost === "number" ? def.actcost : 1);

    function programState(inst, def) {
        if (inst.destroyed) return "destroyed";
        const canPay = yourTurn && myAct >= programCost(def);
        if (def.type === "attacker") {
            if (inst.used) return "active";
            const canTarget = combat && cbShown !== null && cbShownType !== null && Array.isArray(def.targets) && def.targets.includes(cbShownType);
            return canPay && canTarget ? "available" : "unavailable";
        }
        if (def.type === "booster" || def.type === "defender") {
            if (inst.active) return "active";
            return canPay && !inst.used ? "available" : "unavailable";
        }
        if (def.type === "black_ice") { // a summoner: shows as active (like a used attacker) while its ice lives
            if (inst.used) return "active";
            return canPay ? "available" : "unavailable";
        }
        return "unavailable";
    }

    // what clicking the tab does: "attack", "activate", "deactivate" or null
    function programClick(def, state) {
        if (state === "available") return def.type === "attacker" ? "attack" : "activate";
        if (state === "active" && (def.type === "booster" || def.type === "black_ice") && yourTurn) return "deactivate"; // (a summoner: kills its ice)
        return null;
    }

    function renderPrograms() {
        const box = $("hud-deck-programs");
        if (!box || typeof Content === "undefined") return;
        const rows = Object.entries(myPrograms)
            .map(([upid, inst]) => ({ upid, inst, def: Content.get("programs", inst.source) }))
            .filter(r => r.def)
            .map(r => { const state = programState(r.inst, r.def); return { ...r, state, click: programClick(r.def, state) }; });
        const hpText = r => (r.state === "active" && typeof r.inst.hp === "number" && r.def.hp ? `${r.inst.hp}/${r.def.hp}` : "");

        const sig = rows.map(r => `${r.upid}:${r.state}:${r.click}:${hpText(r)}`).join("|");
        if (sig === programsSig) return;
        programsSig = sig;

        box.replaceChildren();
        clearInfoFor("programs"); // the tab under the mouse may be gone
        if (!rows.length) {
            const empty = document.createElement("div");
            empty.className = "hud-deck-programs__empty";
            empty.textContent = "NO PROGRAMS";
            box.appendChild(empty);
            return;
        }
        for (const r of rows) {
            const tab = document.createElement("div");
            tab.className = "hud-program hud-program--" + r.state + (r.click ? " hud-program--click" : "");
            const name = document.createElement("div");
            name.textContent = String(r.def.name).toUpperCase();
            tab.appendChild(name);
            const hp = hpText(r);
            if (hp) {
                const rez = document.createElement("div");
                rez.className = "hud-program__rez";
                rez.textContent = hp;
                tab.appendChild(rez);
            }
            bindInfo(tab, () => r.def, "programs"); // hovering shows its name and description in the info section
            if (r.click === "attack") {
                tab.addEventListener("click", () => { if (cbShown !== null) sendCmd({ type: "attack", program: r.def.id, upid: r.upid, target: cbShown }); });
            } else if (r.click) {
                tab.addEventListener("click", () => sendCmd({ type: r.click, upid: r.upid }));
            }
            box.appendChild(tab);
        }
    }

    // ---------- loading symbol ----------
    // When it isn't the player's turn the actions panel shows a loop of six frames (icons load_1 to load_6 in the core pack)
    // at 12 fps instead of the action buttons. Frames without an svg yet are drawn as a ring of six dots so the loop is visible.
    const LOADER_FPS = 12;
    const LOADER_FRAMES = 6;
    let loaderCanvas = null; // set while the loading symbol is showing
    let loaderFrame = -1;

    function drawLoader(now) {
        if (!loaderCanvas) return;
        const frame = Math.floor(now / (1000 / LOADER_FPS)) % LOADER_FRAMES;
        const w = loaderCanvas.clientWidth, h = loaderCanvas.clientHeight;
        if (frame === loaderFrame && loaderCanvas.width === w && loaderCanvas.height === h) return; // nothing new to draw
        loaderFrame = frame;
        if (loaderCanvas.width !== w) loaderCanvas.width = w;
        if (loaderCanvas.height !== h) loaderCanvas.height = h;

        const g = loaderCanvas.getContext("2d");
        g.clearRect(0, 0, w, h);
        const cx = w / 2, cy = h / 2, size = Math.min(w, h) * 0.6;
        const key = "load_" + (frame + 1);
        if (LEAssets.has(key)) { LEAssets.draw(g, key, cx, cy, size); return; }

        for (let i = 0; i < LOADER_FRAMES; i++) { // placeholder: the dot for this frame is lit
            const a = (i / LOADER_FRAMES) * Math.PI * 2 - Math.PI / 2;
            g.globalAlpha = i === frame ? 1 : 0.25;
            g.fillStyle = COL.main;
            g.beginPath();
            g.arc(cx + Math.cos(a) * size / 2, cy + Math.sin(a) * size / 2, Math.max(2, size / 9), 0, Math.PI * 2);
            g.fill();
        }
        g.globalAlpha = 1;
    }

    // ---------- actions panel + info section ----------
    // view.actions = the ids of the actions the host has revealed to the player (only on their own turn). Each one becomes a
    // button with the action's name in the ACTIONS panel. Buttons are greyed out when the player can't afford them.
    // The INFO section shows the name and description of whatever information object the mouse is over. An information
    // object is anything given to bindInfo(): the action buttons and the ZAP button for now.
    let actionsSig = ""; // what the panel is showing, so it is only rebuilt when it changes (a rebuild would drop the hover)

    const actionCost = def => (def.actcost === "all" ? 1 : typeof def.actcost === "number" ? def.actcost : 1);

    const jackOpen = () => { const p = $("pu-gm-jack"); return !!p && p.style.display === "flex"; };

    function setInfo(info) {
        const box = $(jackOpen() ? "jo-info" : "hud-info-content"); // the death screen has its own INFO box
        if (!box) return;
        box.replaceChildren();
        if (!info) return;
        const name = document.createElement("div");
        name.className = "hud-info-name";
        name.textContent = String(info.name || "").toUpperCase();
        const desc = document.createElement("div");
        desc.className = "hud-info-desc";
        desc.textContent = info.desc || "";
        box.append(name, desc);
    }

    let infoOwner = null; // which panel the info on show belongs to, so a rebuild of one panel only clears its own info
    function bindInfo(node, getInfo, owner) {
        node.addEventListener("mouseenter", () => { infoOwner = owner || null; setInfo(getInfo()); });
        node.addEventListener("mouseleave", () => { infoOwner = null; setInfo(null); });
    }
    function clearInfoFor(owner) {
        if (infoOwner !== owner) return;
        infoOwner = null;
        setInfo(null);
    }

    // ---------- death / jacked out ----------
    let jackSig = "";
    let jackShown = false;
    let jackInSent = false; // JACK IN was pressed: the popup stays shut until the host has put us back

    function jackTag(cls, text, info) {
        const d = document.createElement("div");
        d.className = cls;
        d.textContent = String(text).toUpperCase();
        if (info) bindInfo(d, () => info, "jo");
        return d;
    }

    // the game master's copy of this UI only looks (and plays the entity it is following): no death / jack out screen over it
    let spectator = false;
    function setSpectator(on) { spectator = !!on; }

    function renderJack(me, view) {
        const pop = $("pu-gm-jack");
        if (!pop || !me) return;
        if (spectator) { if (jackShown) { pop.style.display = "none"; jackShown = false; jackSig = ""; } return; }
        const out = me.jackedout;
        if (!out || out.back) jackInSent = false;
        const show = !!me.dead || (!!out && !out.back && !jackInSent);
        if (!show) {
            if (jackShown) { pop.style.display = "none"; jackShown = false; jackSig = ""; clearInfoFor("jo"); }
            return;
        }
        if (!jackShown) { pop.style.display = "flex"; jackShown = true; if (typeof sfx === "function") sfx("popup_open"); }

        const team = view.team || {};
        const virus = Math.max(0, ...(team.viruses || []).map(v => v.roll));
        const items = team.items || [];
        const statuses = Object.entries(me.status || {}).map(([suid, inst]) => {
            const def = typeof Content !== "undefined" ? Content.get("statuses", inst.source) : null;
            return { suid, name: def ? def.name : inst.source, desc: def ? def.desc : "" };
        });
        const progs = Object.entries(me.programs || {}).map(([upid, inst]) => {
            const def = typeof Content !== "undefined" ? Content.get("programs", inst.source) : null;
            return { upid, name: def ? def.name : inst.source, desc: def ? def.desc : "", state: inst.destroyed ? "destroyed" : inst.active || inst.used ? "active" : "idle" };
        });
        const name = (me.char && me.char.name) || "NETRUNNER";
        const sig = JSON.stringify([!!me.dead, !!view.solo, name, me.chp, virus, items.map(i => i.uoid), statuses.map(s => s.suid + s.name), progs.map(p => p.upid + p.state)]);
        if (sig === jackSig) return; // nothing changed: keep the hover
        jackSig = sig;
        clearInfoFor("jo");

        $("jo-title").textContent = me.dead ? "DEATH" : "JACKED OUT";
        $("jo-name").textContent = String(name).toUpperCase();
        $("jo-hp").textContent = `${Math.max(0, me.chp)}/${maxHp}`;
        $("jo-virus").textContent = `HIGHEST VIRUS SCORE: ${virus}`;

        const fill = (id, nodes) => { const box = $(id); box.replaceChildren(...nodes); };
        fill("jo-inventory", items.map(i => jackTag("hud-status-tag", i.name, { name: i.name, desc: `a ${i.type} your team has copied to its deck` })));
        fill("jo-status", statuses.map(s => jackTag("hud-status-tag", s.name, { name: s.name, desc: s.desc })));
        fill("jo-deck", progs.map(p => jackTag(`jo-prog jo-prog--${p.state}`, p.name, { name: p.name, desc: p.desc + (p.state === "destroyed" ? " (DESTROYED)" : "") })));

        const buttons = [];
        if (me.dead && view.solo) {
            const b = jackTag("sh-button", "restart");
            b.addEventListener("click", () => Player.restart()); // the same solo game from scratch
            buttons.push(b);
        } else if (me.dead) {
            buttons.push(jackTag("jo-msg", "our condolences, please make a new character or get out your backup"));
        } else {
            const b = jackTag("sh-button", "jack in");
            b.addEventListener("click", () => { jackInSent = true; sendCmd({ type: "jackin" }); pop.style.display = "none"; jackShown = false; jackSig = ""; clearInfoFor("jo"); });
            buttons.push(b);
        }
        fill("jo-buttons", buttons);
    }

    function wireJack() {
        const q = $("jo-quit");
        if (q) q.addEventListener("click", () => Player.quit());
    }

    // ---------- status panel ----------
    // Every status on the player's entity (entity.status = { suid: { source, data } }) is a small box with its name in the STATUS
    // column. Two instances of the same status (stacked boosters) are two boxes. Hovering one shows its name and description in INFO.
    let statusSig = ""; // like actionsSig: only rebuild when something changed, or the hover would drop

    function renderStatuses(me) {
        const box = $("hud-status-list");
        if (!box || typeof Content === "undefined") return;
        const rows = Object.entries((me && me.status) || {}).map(([suid, inst]) => {
            const def = Content.get("statuses", inst.source);
            return { suid, name: def ? def.name : inst.source, desc: def ? def.desc : "" };
        });
        const sig = rows.map(r => r.suid + ":" + r.name).join("|");
        if (sig === statusSig) return;
        statusSig = sig;

        box.replaceChildren();
        clearInfoFor("status"); // the box under the mouse may be gone
        for (const r of rows) {
            const tag = document.createElement("div");
            tag.className = "hud-status-tag";
            tag.textContent = String(r.name);
            bindInfo(tag, () => ({ name: r.name, desc: r.desc }), "status");
            box.appendChild(tag);
        }
    }

    function renderActions(view) {
        const box = $("hud-actions-body");
        if (!box) return;

        if (!yourTurn) { // not the player's turn: a loading symbol instead of the actions
            if (actionsSig === "loading") return;
            actionsSig = "loading";
            box.replaceChildren();
            clearInfoFor("actions");
            loaderCanvas = document.createElement("canvas");
            loaderCanvas.className = "hud-loader";
            loaderFrame = -1;
            box.appendChild(loaderCanvas);
            return;
        }
        loaderCanvas = null;

        const entries = (view.actions || []).map(raw => {
            const [id, uo] = String(raw).split(":");
            const def = typeof Content !== "undefined" ? Content.get("actions", id) : null;
            const obj = uo !== undefined ? (view.objects || []).find(o => o.uoid === Number(uo)) : null;
            if (!def || (uo !== undefined && !obj)) return null;
            return { key: String(raw), def, label: obj ? `${def.name} ${obj.name || ""}`.trim() : def.id === "act_jackout" && view.combat ? "unsafe jack out" : def.name };
        }).filter(Boolean).sort((a, b) => (a.key === "act_jackout") - (b.key === "act_jackout")); // jack out is always the last button
        const me = view.entities.find(e => e.ueid === ueid);
        if (me && me.sliding && yourTurn) entries.unshift({ key: "__sliding", note: true, label: "SLIDING: PICK A FLOOR", def: { name: "slide", desc: "click a floor to travel there. Firewalls and other combats still apply." } });
        const affordable = def => yourTurn && myAct >= actionCost(def);
        const sig = entries.map(x => x.key + "|" + x.label + (affordable(x.def) ? "+" : "-")).join(",");
        if (sig === actionsSig) return;
        actionsSig = sig;

        box.replaceChildren();
        clearInfoFor("actions"); // the button under the mouse may be gone
        for (const { key, def, label, note } of entries) {
            const btn = document.createElement("div");
            btn.className = "sh-button hud-action-btn" + (!note && affordable(def) ? "" : " gl-disabled");
            btn.textContent = String(label).toUpperCase();
            btn.addEventListener("click", () => { if (!note && affordable(def)) sendCmd({ type: "action", action: key }); });
            bindInfo(btn, () => ({ name: label, desc: def.desc }), "actions");
            box.appendChild(btn);
        }
    }

    // ---------- combat screen ----------
    // While the player is in combat (view.combat) the map is covered by #gm-combat-screen. The rest of the UI stays.
    // It shows the icons of everyone else in the combat in a line (allies green, other teams red). Hovering an enemy shows
    // its box at the top centre (#gm-combat-box) and the box stays on the last hovered enemy when the mouse moves away;
    // clicking an enemy pins the box (it stays on that enemy), clicking empty space lets go. The box has
    // the enemy's icon, its name, black ice hp (netrunners: active programs, not implemented yet, left blank) and the ZAP button.
    const COMBAT_MSG_MS = 5000;
    let cbHover = null;   // ueid under the mouse
    let cbPinned = null;  // ueid the player clicked
    let cbShown = null;   // ueid the box is showing this frame
    let cbLast = null;    // the enemy last hovered: its box stays up after the mouse moves away (unless an enemy is pinned)
    let cbShownType = null; // type (n / b) of the enemy whose box is showing, for which programs can target it
    let cbLayout = [];    // [{ ueid, x, y, size }] enemy icons as last drawn (for hit testing)
    const cbMsgs = [];    // recent attack results: { text, until }
    const names = new Map(); // ueid -> name, so messages can still name something that has just died

    function nameOf(e) {
        if (e.type === "b") {
            const def = typeof Content !== "undefined" ? Content.get("programs", e.ref) : null;
            return def ? def.name : String(e.ref);
        }
        return e.char && e.char.name ? e.char.name : "ENTITY";
    }

    function setCombat(c) {
        combat = c || null;
        const screen = $("gm-combat-screen");
        if (screen) screen.style.display = combat ? "flex" : "none";
        if (!combat) {
            cbHover = cbPinned = cbLast = cbShown = cbShownType = null;
            cbLayout = [];
            cbSteps.length = 0;
            cbStep = null;
            const box = $("gm-combat-box");
            if (box) box.style.display = "none";
        }
    }

    function hitEnemy(pt) {
        const it = cbLayout.find(l => Math.abs(pt.x - l.x) <= l.size / 2 && Math.abs(pt.y - l.y) <= l.size / 2);
        return it ? it.ueid : null;
    }

    // the pinned enemy wins over the hovered one. Anything no longer in the combat is let go.
    function shownEnemy(entities) {
        let id = cbPinned !== null ? cbPinned : cbHover !== null ? cbHover : cbLast;
        if (id !== null && !(combat.members.includes(id) && entities.has(id))) { // left the combat or died
            if (cbPinned === id) cbPinned = null;
            if (cbHover === id) cbHover = null;
            if (cbLast === id) cbLast = null;
            id = null;
        }
        cbShown = id;
        return id;
    }

    function setText(id, text) {
        const n = $(id);
        if (n && n.textContent !== text) n.textContent = text;
    }

    function updateBox(e) {
        const box = $("gm-combat-box");
        if (!box) return;
        if (!e) { box.style.display = "none"; return; }
        box.style.display = "flex";

        const def = e.type === "b" && typeof Content !== "undefined" ? Content.get("programs", e.ref) : null;
        setText("gm-cb-name", nameOf(e).toUpperCase());
        // black ice shows hp. A netrunner will show its active programs here: not implemented yet, so it stays blank.
        setText("gm-cb-detail", e.type === "b" ? `HP ${e.chp}/${def ? def.hp : "?"}` : "");

        const ic = $("gm-cb-icon");
        const g = ic.getContext("2d");
        g.clearRect(0, 0, ic.width, ic.height);
        LEAssets.draw(g, iconKey(e), ic.width / 2, ic.height / 2, ic.width * 0.75, entityColor(e));

        $("gm-cb-zap").classList.toggle("gl-disabled", !(yourTurn && myAct >= 1)); // zap costs 1 ACT, on your turn
    }

    // attack results for the player to read: "YOU > ZAP > TEST HOUND: HIT (7+4 vs 3+2) -4 HP"
    // ---------- combat animations ----------
    // Every attack event (not a cancelled one) becomes a step, and steps play one after another while the combat screen shows:
    //   hit:   the attacker lunges toward the centre of the screen and shakes vertically, the target shakes left and right,
    //          and if the target is YOU the whole canvas shakes left and right
    //   miss:  the attacker shakes horizontally, the target dodges: a small hop up and away from the centre
    // (your own icon isn't drawn in the combat screen, so only the enemies' and allies' side of your attacks is seen).
    // Speed follows the ANIMATION SPEED option, "off" plays nothing.
    const CB_FX_TIME = 0.45; // seconds at 1x per attack
    const cbSteps = [];      // waiting: { dur, fx: [{ ueid, kind }], shake }
    let cbStep = null;       // playing: the same plus t0

    function queueCombatFx(events) {
        const k = animScale();
        if (k === null) return;
        for (const ev of events) {
            if (ev.type !== "attack" || ev.cancelled) continue;
            const fx = ev.hit ? [{ ueid: ev.attacker, kind: "strike" }, { ueid: ev.target, kind: "hurt" }]
                              : [{ ueid: ev.attacker, kind: "whiff" }, { ueid: ev.target, kind: "dodge" }];
            cbSteps.push({ dur: CB_FX_TIME * k, fx, shake: !!ev.hit && ev.target === ueid });
        }
        while (cbSteps.length > 12) cbSteps.shift(); // never fall far behind
    }

    const wobble = (p, amp, cycles) => amp * (1 - p) * Math.sin(2 * Math.PI * cycles * p); // a shake that dies away
    const hop = p => Math.sin(Math.PI * p);                                                // out and back

    // -> { sx: canvas shake, off: Map ueid -> { dx, dy } } for this frame
    function combatFx(now, toward) {
        while (!cbStep && cbSteps.length) cbStep = { ...cbSteps.shift(), t0: now };
        while (cbStep && now - cbStep.t0 >= cbStep.dur * 1000) cbStep = cbSteps.length ? { ...cbSteps.shift(), t0: now } : null;
        const out = { sx: 0, off: new Map() };
        if (!cbStep) return out;
        const p = (now - cbStep.t0) / (cbStep.dur * 1000);
        if (cbStep.shake) out.sx = wobble(p, 10, 5);
        for (const { ueid: id, kind } of cbStep.fx) {
            const o = out.off.get(id) || { dx: 0, dy: 0 };
            if (kind === "hurt") o.dx += wobble(p, 9, 4);
            else if (kind === "whiff") o.dx += wobble(p, 7, 3);
            else if (kind === "dodge") o.dy -= toward * 14 * hop(p);                           // up, away from the centre
            else if (kind === "strike") o.dy += toward * 16 * hop(p) + wobble(p, 4, 5);        // down, toward the centre, shaking
            out.off.set(id, o);
        }
        return out;
    }

    function noteCombatEvents(events) {
        const who = id => (id === ueid ? "YOU" : names.get(id) || "ENEMY").toUpperCase();
        const until = performance.now() + COMBAT_MSG_MS;
        let last = null;
        for (const ev of events) {
            if (ev.type === "attack") {
                const prog = typeof Content !== "undefined" ? Content.get("programs", ev.program) : null;
                const detail = ev.cancelled ? "CANCELLED" : ev.trace ? "TRACED! AUTOMATIC HIT" : ev.ambush ? "AMBUSH! AUTOMATIC HIT" : `${ev.hit ? "HIT" : "MISS"} (${ev.atkRoll}+${ev.atkBonus} vs ${ev.defRoll}+${ev.defBonus})`;
                const tp = ev.targetProgram && typeof Content !== "undefined" ? Content.get("programs", ev.targetProgram) : null;
                const aimed = ev.targetProgram ? ` [${(tp ? tp.name : ev.targetProgram).toUpperCase()}]` : ""; // one of its programs was targeted
                last = { text: `${who(ev.attacker)} > ${(prog ? prog.name : ev.program).toUpperCase()} > ${who(ev.target)}${aimed}: ${detail}`, until };
                cbMsgs.push(last);
            } else if (ev.type === "ambush" && ev.ueid === ueid && !ev.ice.some(p => p.hits)) {
                cbMsgs.push({ text: `YOU DODGE THE AMBUSH (${ev.score} vs ${Math.max(...ev.ice.map(p => p.score))})`, until });
            } else if ((ev.type === "damage" || ev.type === "program_damage") && last) {
                last.text += ` -${ev.amount} HP`;
            } else if (ev.type === "death") {
                cbMsgs.push({ text: `${who(ev.ueid)} DESTROYED`, until });
            }
        }
        while (cbMsgs.length > 4) cbMsgs.shift();
    }

    function drawCombat(entities, now) {
        const cv = $("gm-combat-canvas");
        if (!cv || !combat) return;
        const w = cv.clientWidth, h = cv.clientHeight;
        if (cv.width !== w) cv.width = w;
        if (cv.height !== h) cv.height = h;
        const g = cv.getContext("2d");
        g.clearRect(0, 0, w, h);

        // which way is the centre of the screen: the enemies sit in the upper part, so normally down (+1)
        const toward = cv.getBoundingClientRect().top + h / 2 < window.innerHeight / 2 ? 1 : -1;
        const fx = combatFx(now, toward);
        g.save();
        g.translate(fx.sx, 0); // the screen shake

        const list = combat.members.filter(id => id !== ueid).map(id => entities.get(id)).filter(Boolean);
        cbLayout = [];
        if (list.length) {
            const size = Math.max(24, Math.min(110, (w - 60) / (list.length * 1.3)));
            const gap = size * 0.3;
            const x0 = (w - (list.length * size + (list.length - 1) * gap)) / 2 + size / 2;
            list.forEach((e, i) => {
                const x = x0 + i * (size + gap);
                const o = fx.off.get(e.ueid) || { dx: 0, dy: 0 };
                LEAssets.draw(g, iconKey(e), x + o.dx, h / 2 + o.dy, size, entityColor(e));
                if (e.team !== myTeam) cbLayout.push({ ueid: e.ueid, x, y: h / 2, size }); // only enemies can be picked
            });
        }

        // frame round the enemy whose box is showing: dashed = hovered, solid = pinned
        const shown = shownEnemy(entities);
        const it = shown === null ? null : cbLayout.find(l => l.ueid === shown);
        if (it) {
            g.save();
            g.strokeStyle = "#ffffff";
            g.lineWidth = 2;
            if (cbPinned !== shown) g.setLineDash([5, 5]);
            g.strokeRect(it.x - it.size / 2 - 6, it.y - it.size / 2 - 6, it.size + 12, it.size + 12);
            g.restore();
        }
        cbShownType = it ? entities.get(shown).type : null;
        updateBox(it ? entities.get(shown) : null);

        while (cbMsgs.length && cbMsgs[0].until < now) cbMsgs.shift();
        g.font = "14px 'Courier New'";
        g.textAlign = "left";
        g.textBaseline = "bottom";
        g.fillStyle = COL.main;
        cbMsgs.forEach((m, i) => g.fillText(m.text, 20, h - 14 - (cbMsgs.length - 1 - i) * 20));
        g.restore();
    }

    // ---------- drawing (same look as le_render.js) ----------
    // "#rrggbb" at 60% brightness
    function dim(hex) {
        const m = /^#([0-9a-f]{6})$/i.exec(hex || "");
        if (!m) return hex;
        const n = parseInt(m[1], 16);
        return "#" + [n >> 16 & 255, n >> 8 & 255, n & 255].map(v => Math.round(v * 0.6).toString(16).padStart(2, "0")).join("");
    }

    // an entity with unseen: true is not on a floor with a netrunner of the team: where it is drawn is where it was LAST SEEN, so it is darkened
    function entityColor(e) {
        const c = e.ueid === ueid ? COL.blue : e.team === myTeam ? COL.green : COL.red;
        return e.unseen ? dim(c) : c;
    }

    // files, control nodes and cores are the network's: red to anyone who isn't on team 0.
    // Mine: a file in the team's inventory or a control node it controls is green, a hidden file it found is blue.
    // Viruses (marks.viruses = cores the player's team has infected) are only ever in the view of the team that planted them.
    let marks = { found: new Set(), controlled: new Set(), inventory: new Set(), viruses: new Set() };
    function objectColor(o) {
        if (o && o.type === "virus") return COL.green;
        if (o && o.type === "core") return COL.core; // dark red, whoever is looking
        if (o && o.type === "file" && marks.inventory.has(o.uoid)) return COL.green;
        if (o && o.type === "file" && o.dv > 0 && marks.found.has(o.uoid)) return COL.blue;
        if (o && o.type === "control" && marks.controlled.has(o.uoid)) return COL.green;
        return myTeam !== null && myTeam !== 0 ? COL.red : undefined;
    }

    function iconKey(e) {
        if (e.type === "n") return "netrunner";
        if (e.type === "b") return "ice_" + e.ref;
        if (e.type === "core") return "core";
        if (e.type === "virus") return "virus";
        return e.type === "control" ? "control" : "file";
    }

    function drawConnection(c, floors, passed) {
        const a = floors.get(c.from), b = floors.get(c.to);
        if (!a || !b) return; // the other end isn't known
        const z = cam.zoom;
        const p1 = toScreen(a.x, a.y);
        const p2 = toScreen(b.x, b.y);
        const mx = (p1.x + p2.x) / 2, my = (p1.y + p2.y) / 2;

        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.strokeStyle = COL.main;
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(mx, my, LEState.NODE_R * z, 0, Math.PI * 2);
        ctx.fillStyle = COL.fill;
        ctx.fill();
        ctx.strokeStyle = COL.main;
        ctx.lineWidth = 2;
        ctx.stroke();

        if (c.dv > 0) LEAssets.draw(ctx, "lock", mx, my, 20 * z, passed.has(c.id) ? COL.green : COL.red); // green once the team is through
    }

    function drawFloor(f, entities, objects) {
        const z = cam.zoom;
        const p = toScreen(f.x, f.y);
        const r = LEState.FLOOR_R * z;

        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.strokeStyle = f.type === "entrance" ? COL.entrance : COL.main;
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.fillStyle = COL.fill;
        ctx.fill();

        const objs = f.objects.map(id => objects.get(id)).filter(Boolean);
        if (objs.some(o => o.type === "core")) LEAssets.draw(ctx, "core", p.x, p.y, 60 * z, COL.core); // centre, under everything else

        const items = [
            ...f.entities.map(id => entities.get(id)).filter(Boolean),
            ...objs.filter(o => o.type !== "core"),
            ...objs.filter(o => o.type === "core" && marks.viruses.has(o.uoid)).map(o => ({ type: "virus", uoid: o.uoid })), // our virus on this floor's core
        ];
        items.forEach((e, i) => {
            if (e.ueid !== undefined && lanes.has(e.ueid)) return; // being animated: the animation carries it
            const a = (i / items.length) * Math.PI * 2;
            LEAssets.draw(ctx, iconKey(e), p.x + Math.cos(a) * r * 0.6, p.y + Math.sin(a) * r * 0.6, 25 * z,
                e.ueid !== undefined ? entityColor(e) : objectColor(e));
        });
    }

    function draw(now) {
        const w = canvas.clientWidth, h = canvas.clientHeight;
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;

        ctx.fillStyle = COL.bg;
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const data = getWorldData();
        if (!data) return;
        const floors = new Map(data.floors.map(f => [f.id, f]));
        const entities = new Map(data.entities.map(e => [e.ueid, e]));
        const objects = new Map(data.objects.map(o => [o.uoid, o]));

        const passed = new Set((data.team && data.team.firewalls_passed) || []);
        myTeam = data.team ? data.team.id : null;
        const tm = data.team || {};
        marks = { found: new Set(tm.files_found || []), controlled: new Set(tm.nodes_controlled || []), inventory: new Set(tm.inventory || []), viruses: new Set((tm.viruses || []).map(v => v.core)) };

        for (const c of data.connections) drawConnection(c, floors, passed);
        for (const f of data.floors) drawFloor(f, entities, objects);
        drawAnims(now, floors);
        if (pendingCombat && !lanes.size) { const c = pendingCombat; pendingCombat = null; setCombat(c); }
        if (combat) drawCombat(entities, now);
    }

    function frame(now) {
        if (!running) return;
        if (!isActive()) { running = false; return; }
        draw(now);
        drawLoader(now);
        renderPrograms(); // the enemy being hovered changes which programs are available
        requestAnimationFrame(frame);
    }

    function start(getter, send) {
        canvas = $("gm-canvas");
        ctx = canvas.getContext("2d");
        getWorldData = getter;
        sendCmd = send || (() => false);
        wire();
        LEAssets.load();
        if (running) return;
        running = true;
        requestAnimationFrame(frame);
    }

    function reset() {
        running = false;
        getWorldData = () => null;
        sendCmd = () => false;
        yourTurn = false;
        lanes.clear();
        pendingCombat = null;
        setCombat(null);
        actionsSig = "";
        loaderCanvas = null;
        myPrograms = {};
        programsSig = "";
        if ($("hud-deck-programs")) $("hud-deck-programs").replaceChildren();
        if ($("hud-actions-body")) $("hud-actions-body").replaceChildren();
        setInfo(null);
        if ($("pu-gm-jack")) $("pu-gm-jack").style.display = "none";
        jackShown = false;
        jackSig = "";
        jackInSent = false;
        statusSig = "";
        if ($("hud-status-list")) $("hud-status-list").replaceChildren();
        press = null;
        ueid = null;
        maxHp = 0;
        $("hud-hp-meter").replaceChildren();
        $("hud-hp-label").textContent = "--/--";
        $("hud-act-meter").replaceChildren();
        $("hud-act-label").textContent = "--/--";
    }

    return { init, update, start, reset, setSpectator };
})();
