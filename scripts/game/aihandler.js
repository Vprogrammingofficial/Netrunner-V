// aihandler.js - NPC netrunner AI. HOST SIDE ONLY. Load after gamecore.js (it uses GameCore.command).
//
// A netrunner with no puid is an NPC. When its turn comes (GameCore.runTurns -> NetrunnerHandler.turnLoop) the AI is consulted
// once for every ACT it has: AIHandler.act(world, entity, turn) does ONE thing through the same command path a player uses
// (GameCore.command, so every rule, cost and hook is the same) and answers { pass, events }. pass = nothing (more) to do.
//
// Content: every program and action has  aipriority  (an integer: higher = more important to use, 0 = no AI ever uses it).
// (A second "tag" field is still to come.)
//
// Phases: COMBAT (the entity is in combat) and EXPLORE (it isn't, see "explore" below). Both are consulted once per ACT.
//
// Levels by interface:   0-3 low,  4-6 med,  7+ high
//   low   pools every choice (programs it can activate, attack programs including zap, revealed actions) and picks one at random,
//         ignoring the priorities. An attack gets a random valid target (like black ice). Never deactivates, never slides.
//   med   order: defenders, then black ice (summoner programs), then everything else (attackers, actions, boosters). Within a
//         group the higher aipriority goes first (ties at random). All the defenders it can use come before any black ice, and
//         so on. An attack gets a random valid target. Never deactivates. Slides below 25% hp: straight to its spawn floor.
//   high  the same order, and its attacks aim by priority: an enemy's active DEFENDER program, then black ice, then netrunners
//         (then other programs). It filters its black ice: a summoner is only used while its ice has something to hit here (its
//         targets include a type the enemy side has in this combat: "n" a netrunner, "b" black ice, "p" an active program).
//         A summoner whose ice is alive on ANOTHER floor is deactivated (the ice dies) and activated again, which brings it here.
//         Slides at 1/3 hp or after losing more than 15% of its max hp in one turn, hopping along the way to its spawn.
//
// An attacker that is back at its spawn with nothing left to do jacks out (act_jackout, safe: it is not in combat). That is the escape.
//
// SLIDE (combat, only when wantsSlide): the AI uses act_slide and then gives the normal travel command, like a player.
//   med   one travel command straight to its spawn floor.
//   high  one floor at a time along the way to its spawn (round floors where it knows of enemies when it can). Every hop is a new
//         slide check, and an ice has to beat it every time to keep trailing the netrunner, so each hop can shake off more of them.
//         Combat still on at the new floor and still wanting out: it slides again.
//   A slide that is pending (the travel got cut short) is carried on even if the hp thresholds no longer hold. Already on the spawn
//   floor there is nowhere to slide to: it fights on.
//
// EXPLORE, by team: team 0 are DEFENDERS (kill every attacker, remove viruses from cores), every other team are ATTACKERS (clear every
// point of interest, then escape: go back to where they spawned). A point of interest (POI) is a file, a control node or a core.
// An attacker has cleared a file it has copied, a node its team controls, a core its team has infected. Moving costs no ACT (a
// firewall does), so one consult can be a whole trip; everything else is one action per consult.
//   everyone: standing on an infected core, a defender tries to destroy the virus. On a core, an attacker tries to plant one.
//   low   defender: goes to the nearest enemy netrunner its team knows of, otherwise stays put.
//         attacker: pathfinds at the start of its turn. Picks a random POI it can see that isn't cleared, goes there and does its job
//                   (copy / control / plant). Everything cleared: goes home.
//   med   general: first activates every defender and booster program it has.
//         defender: makes ONE list of every POI floor on the map (kept for the whole game) and visits all of them, in that order, every turn.
//         attacker: pathfinds each turn, goes for the nearest POI avoiding floors where it knows of enemies when it can. With all
//                   cleared and above 50% hp it visits every floor it knows of, using eye dee where a hidden file is, before going home.
//   high  general: same as med.
//         defender: pathfinds each turn. Goes for a known enemy netrunner, else visits every POI floor, in a new random order each turn.
//                   With nothing found it ends its turn by resummoning its black ice to the floor it is on (the last POI it explored).
//         attacker: same as med.
//   Gap filled: an attacker with no uncleared POI in sight and floors it hasn't discovered yet explores toward them (random frontier
//   for low, nearest for med / high) before it counts the job as done. Team 0 knows every floor from the start.
//   Its plan is kept in entity.ai (goal, tries, floors checked) and "spawn" is entity.spawn (set by the initializer).
//
//   AIHandler.act(world, entity, turn) -> { pass, events[] }
//   AIHandler.endTurn(entity)            called when its turn is over (remembers its hp for the "15% in one turn" rule)
//   AIHandler.levelOf(entity)            "low" | "med" | "high"
//   AIHandler.wantsSlide(entity)         would it slide right now
//   AIHandler.slide(world, entity, turn, level) -> { events } | null   the slide action + the travel command
//
// events: only the ones the commands make, plus { type: "ai_slide", ueid, level, hp, from, to } (debug log only).

const AIHandler = (() => {
    const content = (coll, id) => (typeof Content !== "undefined" ? Content.get(coll, id) : undefined);
    const rnd = n => Math.floor(Math.random() * n);
    const pick = a => a[rnd(a.length)];
    const shuffle = a => { const o = a.slice(); for (let i = o.length - 1; i > 0; i--) { const j = rnd(i + 1); [o[i], o[j]] = [o[j], o[i]]; } return o; };

    const levelOf = e => (e.int >= 7 ? "high" : e.int >= 4 ? "med" : "low");
    const maxHp = e => (e.char && typeof e.char.chp === "number" ? e.char.chp : e.chp);
    const MAX_HOPS = 40; // floor-to-floor moves per turn, so an AI can never loop
    const mem = e => {
        const m = e.ai || (e.ai = { hpMark: e.chp });
        const d = { stalls: 0, slideNoted: false, pathfound: false, moves: 0, tour: null, poiList: null, giveUp: {}, tries: {}, upFailed: {}, checked: [], goal: null };
        for (const k of Object.keys(d)) if (m[k] === undefined) m[k] = d[k];
        return m;
    };

    // ---------- slide ----------
    function wantsSlide(entity) {
        const lvl = levelOf(entity), max = maxHp(entity), m = mem(entity);
        if (lvl === "med") return entity.chp < max * 0.25;
        if (lvl === "high") return entity.chp <= max / 3 || m.hpMark - entity.chp > max * 0.15;
        return false;
    }

    function slide(world, entity, turn, lvl) {
        const here = floorIdOf(world, entity), spawn = entity.spawn;
        if (here === null || spawn === undefined || spawn === here) return null; // nowhere to go
        const events = [];
        if (!entity.sliding && !run(world, turn, entity, { type: "action", action: "act_slide" }, events)) return null; // the slide action: costs ACT
        const avoid = new Set(knownFoes(world, entity).map(f => f.floor).filter(f => f !== here && f !== spawn));
        const t = nearest(world, entity, here, [spawn], lvl === "high" ? avoid : null);
        const dest = t ? (lvl === "high" ? t.path[1] : spawn) : null; // high: the next floor on the way, med: all the way
        if (dest !== null) run(world, turn, entity, { type: "move", destination: dest }, events);
        events.push({ type: "ai_slide", ueid: entity.ueid, level: lvl, hp: entity.chp, from: here, to: dest });
        return { events };
    }

    // ---------- what is there to shoot at ----------
    function foesIn(world, entity, combat) {
        return combat.members.map(id => world.entitieslist.find(x => x.ueid === id)).filter(e => e && !e.dead && e.team !== entity.team);
    }

    // [{ ueid, upid?, cat }]  cat is the high AI's attack overpriority: 0 defender program, 1 black ice, 2 netrunner, 3 any other program
    function targetPool(def, foes) {
        const targets = Array.isArray(def.targets) ? def.targets : [];
        const pool = [];
        for (const e of foes) {
            if (targets.includes(e.type)) pool.push({ ueid: e.ueid, cat: e.type === "b" ? 1 : 2 });
            if (targets.includes("p") && e.type === "n") {
                for (const [upid, inst] of Object.entries(e.programs || {})) {
                    if (!inst.active || inst.destroyed) continue;
                    const pd = content("programs", inst.source);
                    pool.push({ ueid: e.ueid, upid, cat: pd && pd.type === "defender" ? 0 : 3 });
                }
            }
        }
        return pool;
    }

    // does a black ice with these targets have anything to hit among the foes
    function hasUse(def, foes) {
        const targets = Array.isArray(def.targets) ? def.targets : [];
        return targets.some(t =>
            t === "n" ? foes.some(e => e.type === "n")
            : t === "b" ? foes.some(e => e.type === "b")
            : t === "p" ? foes.some(e => e.type === "n" && Object.values(e.programs || {}).some(i => i.active && !i.destroyed))
            : false);
    }

    // ---------- the options ----------
    // [{ kind: "attack" | "defender" | "booster" | "blackice" | "action", def, pri, upid?, id?, resummon? }]  only aipriority > 0
    function options(world, entity, combat, foes, lvl) {
        const out = [];
        const add = o => { o.pri = Math.floor(Number(o.def.aipriority) || 0); if (o.pri > 0) out.push(o); };

        for (const [upid, inst] of Object.entries(entity.programs || {})) {
            const def = content("programs", inst.source);
            if (!def || inst.destroyed) continue;
            if (def.type === "attacker") { if (!inst.used) add({ kind: "attack", def, upid }); }
            else if (def.type === "defender" || def.type === "booster") { if (!inst.active && !inst.used) add({ kind: def.type, def, upid }); }
            else if (def.type === "black_ice") {
                const o = { kind: "blackice", def, upid };
                if (inst.used) { // its ice is out there
                    if (lvl !== "high") continue;                // only a high AI ever calls it back
                    const ice = SummonHandler.iceOf(world, inst);
                    const at = ice && !ice.dead ? EntityHandler.floorOf(world, ice.ueid) : null;
                    if (at && at.id === combat.floor) continue;   // already here
                    o.resummon = true;                           // somewhere else: dismiss it and summon it again
                }
                if (lvl === "high" && !hasUse(def, foes)) continue; // nothing here for it to hit
                if (!(entity.act >= NetrunnerHandler.programActCost(def))) continue; // never dismiss it without being able to summon it back
                add(o);
            }
        }
        const zap = content("programs", "zap");
        if (zap) add({ kind: "attack", def: zap });

        for (const raw of ActionHandler.revealed(world, entity)) {
            const def = content("actions", String(raw).split(":")[0]);
            if (def && def.id !== "act_slide") add({ kind: "action", def, id: raw }); // slide is the explore AI's business
        }
        return out;
    }

    const TIER = { defender: 0, blackice: 1 }; // everything else is 2
    function ordered(opts) {
        return opts.map(o => ({ o, r: Math.random() }))
            .sort((a, b) => ((TIER[a.o.kind] ?? 2) - (TIER[b.o.kind] ?? 2)) || (b.o.pri - a.o.pri) || (a.r - b.r))
            .map(x => x.o);
    }

    // ---------- doing it ----------
    function attackCmd(o, foes, lvl) {
        const pool = targetPool(o.def, foes);
        if (!pool.length) return null;
        let t;
        if (lvl === "high") { const best = Math.min(...pool.map(x => x.cat)); t = pick(pool.filter(x => x.cat === best)); }
        else t = pick(pool);
        const cmd = { type: "attack", program: o.def.id, target: t.ueid };
        if (o.upid !== undefined) cmd.upid = o.upid;
        if (t.upid !== undefined) cmd.targetUpid = t.upid;
        return cmd;
    }

    function perform(world, turn, entity, o, foes, lvl) {
        const run = cmd => GameCore.command(world, turn, entity, cmd);
        if (o.kind === "attack") { const cmd = attackCmd(o, foes, lvl); return cmd ? run(cmd) : null; }
        if (o.kind === "action") return run({ type: "action", action: o.id });
        if (o.kind === "blackice" && o.resummon) {
            const a = run({ type: "deactivate", upid: o.upid });
            const b = run({ type: "activate", upid: o.upid });
            return { ok: a.ok || b.ok, events: [...a.events, ...b.events] };
        }
        return run({ type: "activate", upid: o.upid }); // defenders, boosters, black ice
    }

    // =====================================================================================================================
    // EXPLORE
    // =====================================================================================================================
    const floorIdOf = (world, e) => { const f = EntityHandler.floorOf(world, e.ueid); return f ? f.id : null; };
    const objectOf = (world, uoid) => world.objectslist.find(o => o.uoid === uoid);
    const isPoi = o => !!o && (o.type === "file" || o.type === "control" || o.type === "core");

    // breadth first over the floors the team knows. `avoid` floors are not walked through (the destination itself is always allowed).
    function bfs(world, entity, from, avoid) {
        const known = new Set(TeamHandler.knowledge(world, entity).floors);
        const dist = new Map([[from, 0]]), prev = new Map(), queue = [from];
        for (let i = 0; i < queue.length; i++) {
            for (const c of world.worldmap.connections) {
                const next = c.from === queue[i] ? c.to : c.to === queue[i] ? c.from : null;
                if (next === null || dist.has(next) || !known.has(next)) continue;
                if (avoid && avoid.has(next)) { dist.set(next, -1); continue; } // reachable only as a destination: remember it, don't walk on
                dist.set(next, dist.get(queue[i]) + 1);
                prev.set(next, queue[i]);
                queue.push(next);
            }
        }
        return { dist, prev };
    }

    function pathTo(prev, from, to) {
        const path = [];
        for (let at = to; at !== undefined; at = prev.get(at)) { path.unshift(at); if (at === from) return path; }
        return null;
    }

    // the nearest of `floors` from `from`: { floor, path } or null. With `avoid`, tries around those floors first, then through them.
    function nearest(world, entity, from, floors, avoid) {
        for (const av of avoid && avoid.size ? [avoid, null] : [null]) {
            const { dist, prev } = bfs(world, entity, from, av);
            let best = null;
            for (const f of floors) {
                if (f === from || !dist.has(f)) continue;
                let d = dist.get(f), path;
                if (d < 0) { // a floor to avoid, only worth it as the destination (one step from a floor we can walk)
                    const near = [...prev.keys()].filter(p => world.worldmap.connections.some(c => (c.from === p && c.to === f) || (c.to === p && c.from === f)));
                    if (!near.length) continue;
                    const via = near.reduce((a, b) => (dist.get(a) <= dist.get(b) ? a : b));
                    d = dist.get(via) + 1;
                    path = [...pathTo(prev, from, via), f];
                } else path = pathTo(prev, from, f);
                if (path && (!best || d < best.d)) best = { floor: f, path, d };
            }
            if (best) return best;
        }
        return null;
    }

    // go along `path` one floor at a time (so the route is the one planned). Stops at a firewall it can't get through, when it runs
    // into someone, or when the hop budget is gone. -> true if it got anywhere
    function travel(world, turn, entity, path, m, events) {
        let moved = false;
        for (let i = 1; i < path.length; i++) {
            if (m.moves >= MAX_HOPS || entity.dead) break;
            m.moves++;
            const r = GameCore.command(world, turn, entity, { type: "move", destination: path[i] });
            if (!r.ok) break;
            events.push(...r.events);
            if (floorIdOf(world, entity) !== path[i]) break; // stopped: firewall
            moved = true;
            if (CombatHandler.check(world, entity)) break;     // met someone: combat takes over
        }
        return moved;
    }

    // where the team last saw entities that aren't on its side: [{ ueid, type, floor }]
    function knownFoes(world, entity) {
        const kw = TeamHandler.knowledge(world, entity), out = [];
        for (const [id, floor] of Object.entries(kw.entities)) {
            const e = world.entitieslist.find(x => x.ueid === Number(id));
            if (e && !e.dead && e.team !== entity.team) out.push({ ueid: e.ueid, type: e.type, floor });
        }
        return out;
    }

    function cleared(world, entity, o) {
        if (o.type === "file") return TeamHandler.hasCopy(world, entity, o.uoid);
        if (o.type === "control") return TeamHandler.controls(world, entity, o.uoid);
        return TeamHandler.hasVirus(world, entity, o.uoid); // core
    }

    // the POIs the team can see that it hasn't cleared: [{ o, floor }]
    function openPois(world, entity, m) {
        const known = new Set(TeamHandler.knowledge(world, entity).floors), out = [];
        for (const f of world.worldmap.floors) {
            if (!known.has(f.id)) continue;
            for (const uoid of f.objects) {
                const o = objectOf(world, uoid);
                if (isPoi(o) && !TeamHandler.isHidden(world, entity, o) && !cleared(world, entity, o) && !m.giveUp[uoid]) out.push({ o, floor: f.id });
            }
        }
        return out;
    }

    // known floors with a neighbour the team hasn't discovered
    function frontier(world, entity) {
        const known = new Set(TeamHandler.knowledge(world, entity).floors), out = new Set();
        for (const c of world.worldmap.connections) {
            if (known.has(c.from) && !known.has(c.to)) out.add(c.from);
            if (known.has(c.to) && !known.has(c.from)) out.add(c.to);
        }
        return [...out];
    }

    // one command, remembering its events. -> true if it went through
    function run(world, turn, entity, cmd, events) {
        const r = GameCore.command(world, turn, entity, cmd);
        if (r.ok) events.push(...r.events);
        return r.ok;
    }

    // activate a defender or booster program that isn't up yet (med and high). -> true if it did
    function upPrograms(world, turn, entity, m, events) {
        for (const [upid, inst] of Object.entries(entity.programs || {})) {
            const def = content("programs", inst.source);
            if (!def || (def.type !== "defender" && def.type !== "booster")) continue;
            if (inst.active || inst.used || inst.destroyed || m.upFailed[upid]) continue;
            if (run(world, turn, entity, { type: "activate", upid }, events)) return true;
            m.upFailed[upid] = true; // can't (not enough ACT...): not again this turn
        }
        return false;
    }

    // ---------- defenders (team 0) ----------
    function summonHere(world, turn, entity, events) { // the high defender's last act: bring its black ice to the floor it is on
        const here = floorIdOf(world, entity);
        for (const [upid, inst] of Object.entries(entity.programs || {})) {
            const def = content("programs", inst.source);
            if (!def || def.type !== "black_ice" || inst.destroyed) continue;
            if (!(entity.act >= NetrunnerHandler.programActCost(def))) continue;
            if (inst.used) {
                const ice = SummonHandler.iceOf(world, inst);
                const at = ice && !ice.dead ? floorIdOf(world, ice) : null;
                if (at === here) continue;
                run(world, turn, entity, { type: "deactivate", upid }, events);
            }
            if (run(world, turn, entity, { type: "activate", upid }, events)) return true;
        }
        return false;
    }

    function defender(world, turn, entity, m, lvl, events) {
        const here = floorIdOf(world, entity);
        const revealed = ActionHandler.revealed(world, entity);

        if (revealed.includes("act_destroy_virus") && (m.tries["virus" + here] = (m.tries["virus" + here] || 0) + 1) <= 5) { // standing on an infected core
            if (run(world, turn, entity, { type: "action", action: "act_destroy_virus" }, events)) return { pass: false, events };
        }

        const foes = knownFoes(world, entity).filter(f => f.type === "n");
        const goFor = floors => {
            const t = nearest(world, entity, here, floors, null);
            return t && travel(world, turn, entity, t.path, m, events);
        };

        if (lvl === "low") { // goes for an enemy netrunner it knows of, otherwise stays put
            if (foes.length && goFor(foes.map(f => f.floor))) return { pass: false, events };
            return { pass: true, events };
        }

        if (lvl === "high" && foes.length && goFor(foes.map(f => f.floor))) return { pass: false, events };

        // visit EVERY POI floor this turn. med: from its one list, always in the same order. high: a fresh random order each turn.
        if (!m.poiList) m.poiList = world.worldmap.floors.filter(f => f.objects.some(id => isPoi(objectOf(world, id)))).map(f => f.id);
        if (!m.tour) m.tour = lvl === "high" ? shuffle(m.poiList) : m.poiList.slice();
        while (m.tour.length) {
            const target = m.tour.shift();
            if (target === here) continue; // already standing on it (the virus check above has had its go)
            const t = nearest(world, entity, here, [target], null);
            if (t && travel(world, turn, entity, t.path, m, events)) return { pass: false, events }; // this one next consult: continue the tour
        }
        if (lvl === "high" && !foes.length && summonHere(world, turn, entity, events)) return { pass: false, events };
        return { pass: true, events };
    }

    // ---------- attackers (every other team) ----------
    function attacker(world, turn, entity, m, lvl, events) {
        const here = floorIdOf(world, entity);
        const revealed = ActionHandler.revealed(world, entity);
        const hpOk = entity.chp > maxHp(entity) / 2;

        // what there is to do where it stands: plant on a core, copy a file, control a node
        for (const raw of revealed) {
            const [id, uo] = String(raw).split(":"), uoid = Number(uo);
            if (id === "act_plant_virus" && TeamHandler.hasVirus(world, entity, uoid)) continue;
            if (id !== "act_plant_virus" && id !== "act_copy" && id !== "act_control") continue;
            if (id === "act_control" && ((m.tries[uoid] = (m.tries[uoid] || 0) + 1) > 4)) { m.giveUp[uoid] = true; continue; } // keeps failing: later
            if (run(world, turn, entity, { type: "action", action: raw }, events)) return { pass: false, events };
        }

        const foes = knownFoes(world, entity);
        const avoid = lvl === "low" ? null : new Set(foes.map(f => f.floor).filter(f => f !== here));
        const go = (floors, random) => {
            if (!floors.length) return false;
            if (random) { // low: any of them, at random
                for (const f of shuffle(floors)) {
                    const t = nearest(world, entity, here, [f], null);
                    if (t) return travel(world, turn, entity, t.path, m, events);
                }
                return false;
            }
            const t = nearest(world, entity, here, floors, avoid);
            return !!t && travel(world, turn, entity, t.path, m, events);
        };

        // 1. a point of interest it can see
        const pois = openPois(world, entity, m);
        const there = pois.filter(p => p.floor === here);
        if (there.length) { // it is on a floor with one it can't finish right now (out of tries): next time
            for (const p of there) m.giveUp[p.o.uoid] = true;
        }
        const goals = pois.filter(p => p.floor !== here);
        if (goals.length) {
            if (lvl === "low") { // keeps its random choice until it is done
                let g = m.goal && goals.find(p => p.o.uoid === m.goal);
                if (!g) { g = pick(goals); m.goal = g.o.uoid; }
                const t = nearest(world, entity, here, [g.floor], null);
                if (t && travel(world, turn, entity, t.path, m, events)) return { pass: false, events };
                m.giveUp[g.o.uoid] = true; m.goal = null;
            } else {
                const calm = goals.filter(p => !avoid.has(p.floor));
                if (go([...new Set((calm.length ? calm : goals).map(p => p.floor))], false)) return { pass: false, events };
                for (const p of goals) m.giveUp[p.o.uoid] = true; // no way to any of them
            }
        }

        // 2. floors it hasn't discovered yet (the gap in the brief: otherwise it would call it done before it had looked)
        const targets = frontier(world, entity).filter(f => f !== here);
        if (targets.length && go(targets, lvl === "low")) return { pass: false, events };

        // 3. med / high: look for hidden files on every floor it knows, while it is healthy
        if (lvl !== "low" && hpOk) {
            if (!m.checked.includes(here)) {
                if (revealed.includes("act_eye_dee") && ((m.tries["eye" + here] = (m.tries["eye" + here] || 0) + 1) <= 3)) {
                    if (run(world, turn, entity, { type: "action", action: "act_eye_dee" }, events)) return { pass: false, events };
                }
                m.checked.push(here); // nothing hidden here, or it has had its tries
            }
            const known = TeamHandler.knowledge(world, entity).floors.filter(f => !m.checked.includes(f));
            if (known.length && go(known, false)) return { pass: false, events };
        }

        // 4. all done: home
        if (entity.spawn !== undefined && entity.spawn !== here) {
            const t = nearest(world, entity, here, [entity.spawn], avoid);
            if (t && travel(world, turn, entity, t.path, m, events)) return { pass: false, events };
        }
        // home with nothing left to do: that is the escape, it jacks out (safely, it isn't in combat)
        if ((entity.spawn === undefined || entity.spawn === here) && run(world, turn, entity, { type: "action", action: "act_jackout" }, events)) return { pass: false, events };
        return { pass: true, events };
    }

    function explore(world, entity, turn, m, lvl) {
        const events = [];
        if (floorIdOf(world, entity) === null) return { pass: true, events }; // (floor 0 is a floor: don't test it as a boolean)
        const isDefender = entity.team === 0;

        if (lvl !== "low" && upPrograms(world, turn, entity, m, events)) return { pass: false, events };
        if ((!isDefender || lvl === "high") && !m.pathfound) {
            m.pathfound = true;
            if (run(world, turn, entity, { type: "action", action: "act_pathfind" }, events)) return { pass: false, events };
        }
        return isDefender ? defender(world, turn, entity, m, lvl, events) : attacker(world, turn, entity, m, lvl, events);
    }

    function act(world, entity, turn) {
        const combat = CombatHandler.combatOf(world, entity.ueid);
        const m = mem(entity), lvl = levelOf(entity), events = [];
        if (m.stalls >= 5) return { pass: true, events };
        if (!combat) {
            const before = entity.act, floorBefore = floorIdOf(world, entity);
            const r = explore(world, entity, turn, m, lvl);
            // spending ACT or getting somewhere is progress; too many consults in a row that are neither end the turn
            if (!r.pass) m.stalls = entity.act < before || floorIdOf(world, entity) !== floorBefore ? 0 : m.stalls + 1;
            return r;
        }

        if (entity.sliding || wantsSlide(entity)) { // a slide already under way is finished even if the hp is better now
            const s = slide(world, entity, turn, lvl);
            if (s) { events.push(...s.events); return { pass: false, events }; }
        }

        const foes = foesIn(world, entity, combat);
        const opts = options(world, entity, combat, foes, lvl);
        const queue = lvl === "low" ? shuffle(opts) : ordered(opts);

        for (const o of queue) {
            const before = entity.act;
            const r = perform(world, turn, entity, o, foes, lvl);
            if (!r || !r.ok) continue; // couldn't (no target, not enough ACT...): the next choice
            events.push(...r.events);
            m.stalls = entity.act < before ? 0 : m.stalls + 1; // a choice that costs nothing can't be allowed to go on forever
            return { pass: false, events };
        }
        return { pass: true, events };
    }

    function endTurn(entity) {
        const m = mem(entity);
        m.hpMark = entity.chp;
        m.stalls = 0;
        m.slideNoted = false;
        m.pathfound = false; // the explore plan is per turn
        m.moves = 0;
        m.tour = null;
        m.giveUp = {};
        m.tries = {};
        m.upFailed = {};
    }

    return { act, endTurn, levelOf, wantsSlide, slide, foesIn, targetPool };
})();
