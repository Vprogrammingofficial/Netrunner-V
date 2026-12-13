// gamecore.js - base game logic. HOST SIDE ONLY.
//
//   GameCore.startTurns(world)         -> turn   rolls both queues and sets up the turn state
//   GameCore.runTurns(world, turn)     -> events run the turn system until it has to wait
//
// Queues (ueids, first = acts first):
//   netrunner queue: each netrunner rolls 1d10 + int, highest first
//   black ice queue: each black ice rolls 1d10 + spd, highest first
//   ties are settled with roll-offs (tied entries roll 1d10 again, highest first, repeat while still tied)
// Turn system: (every turn also runs the entity's onturnstart / onturnend hooks, see hooks.js) go down the netrunner queue. A netrunner's turn starts by giving it its ACT (NetrunnerHandler.startTurn) and
// lasts until it runs out of ACT (NetrunnerHandler.turnLoop). An AI is consulted (it only passes for now). A netrunner with
// a puid is a player: stop there and wait for commands, GameCore.resumeTurns carries on after each one. Then go down the black ice queue (each black ice in combat attacks, see BlackIceHandler).
// At the end of the black ice queue the round ends and it goes back to the top of the netrunner queue.
// events: { type: "turn", ueid, act } when a netrunner's turn starts, { type: "turn_end", ueid }, { type: "round_end", round }
//
//   GameCore.execute(world, turn, puid, cmd) -> { ok, events[] }   a player's command. Only accepted on their turn.
//       { type: "move", destination: floorId }   destination must be in the team's knownworld; see EntityHandler.entityMove
//       { type: "activate" | "deactivate", upid }   switch a booster / defender on or off (ProgramHandler)
//       { type: "action", action: id }   see ActionHandler (the action must be revealed and affordable)
//       { type: "attack", program: id, target: ueid, upid?, targetUpid? }   upid = the installed program being used (not needed for zap), targetUpid = aim at one of the target's active programs   see AttackHandler. Deaths are reaped straight after (GameCore.reapDeaths).
//   GameCore.command(world, turn, entity, cmd) -> { ok, events[] }   the same commands without the "their turn" check: how an NPC netrunner (aihandler.js) acts
//   GameCore.eventsFor(world, puid, events) -> the events that player is told about: moves, firewall rolls, attacks, damage,
//                                          statuses and deaths on a floor with a netrunner of their team on it, and everything their own team's
//                                          entities do (the player UI animates / shows them)
//   GameCore.reapDeaths(world, turn)   -> events  kills every entity at 0 hp (see below)
//   GameCore.viewFor(world, puid, turn) -> what that player is told about the world:
//       { floors, entities, objects, connections, team, combat, actions }
//       solo:        true when this is the only player in the game (the death screen offers RESTART then)
//       floors:      the floors in the team's knownworld (each has entities: ueids and objects: uoids). A floor with a netrunner of the
//                    team on it lists who is there now; any other lists who was there when the team last saw it (TeamHandler.knownworld)
//       entities:    the entities on those floors, with their current hp.
//                    knownworld is only included on the player's own entity.
//       objects:     the objects on those floors, minus files hidden from the player's team (TeamHandler.isHidden: a file with a dv
//                    stays out of the view, and out of its floor's objects list, until eye dee finds it)
//       connections: every connection touching a known floor
//       team:        the player's own team: { id, members, firewalls_passed }
//       actions:     ids of the actions revealed to the player right now (empty when it isn't their turn)
//       combat:      the combat the player is in, { floor, members: [ueid, ...] }, or null (the UI swaps the map for the combat screen)

const GameCore = (() => {
    const clone = v => JSON.parse(JSON.stringify(v));

    // ---------- queues ----------
    const d10 = () => 1 + Math.floor(Math.random() * 10);

    function breakTies(group) {
        if (group.length < 2) return group;
        const rolled = group.map(ueid => ({ ueid, r: d10() })).sort((a, b) => b.r - a.r);
        const out = [];
        for (let i = 0; i < rolled.length;) {
            let j = i;
            while (j < rolled.length && rolled[j].r === rolled[i].r) j++;
            out.push(...breakTies(rolled.slice(i, j).map(x => x.ueid)));
            i = j;
        }
        return out;
    }

    // entries: [{ ueid, bonus }]
    function rollQueue(entries) {
        const scored = entries.map(e => ({ ueid: e.ueid, score: d10() + e.bonus })).sort((a, b) => b.score - a.score);
        const out = [];
        for (let i = 0; i < scored.length;) {
            let j = i;
            while (j < scored.length && scored[j].score === scored[i].score) j++;
            out.push(...breakTies(scored.slice(i, j).map(x => x.ueid)));
            i = j;
        }
        return out;
    }

    function buildQueues(world) {
        const spd = e => {
            const def = typeof Content !== "undefined" ? Content.get("programs", e.ref) : null;
            return def && def.spd ? def.spd : 0;
        };
        return {
            n: rollQueue(world.entitieslist.filter(e => e.type === "n" && !e.dead).map(e => ({ ueid: e.ueid, bonus: e.int }))),
            // (a summoned ice that hasn't been summoned yet is on no floor and not in the queue)
            b: rollQueue(world.entitieslist.filter(e => e.type === "b" && !e.dead && EntityHandler.floorOf(world, e.ueid)).map(e => ({ ueid: e.ueid, bonus: spd(e) }))),
        };
    }

    // ---------- turns ----------
    // an AI netrunner (no puid): aihandler.js does one thing per consult through GameCore.command and answers { pass, events }
    const consultAIFor = turn => (world, entity) =>
        typeof AIHandler !== "undefined" ? AIHandler.act(world, entity, turn) : { pass: true, events: [] };

    function startTurns(world) {
        return { queues: buildQueues(world), phase: "n", index: 0, round: 1, waiting: null, started: false, auto: true };
    }

    // The game master. turn.waiting is GM while the turns are waiting for them (turn.auto === false: the host plays every entity that
    // has no player: NPC netrunners, players who are away, black ice). See gmCommand.
    const GM = "gm";

    // a player the host has to wait for: alive, connected, and on the net (or about to be: they pressed JACK IN and appear on their next turn)
    const hasPlayer = world => world.entitieslist.some(e => e.puid !== undefined && !e.dead && !e.away && (!e.jackedout || e.jackedout.back));

    const manual = turn => turn.auto === false;

    function runTurns(world, turn) {
        const events = [];
        if (turn.waiting !== null) return events;
        if (!hasPlayer(world) && !manual(turn)) return events; // no player to wait for: it would loop forever (a game master is somebody to wait for)

        let guard = 0;
        while (guard++ < 20000) { // (a net where nobody ever waits can't hang the page)
            if (turn.phase === "n") {
                if (turn.index >= turn.queues.n.length) { turn.phase = "b"; turn.index = 0; continue; }
                const ueid = turn.queues.n[turn.index];
                const e = world.entitieslist.find(x => x.ueid === ueid);
                if (!e) { turn.index++; continue; }
                if (!turn.started) { // the turn begins: the netrunner gets its ACT, then its onturnstart hooks run (statuses tick)
                    if (e.away && !manual(turn)) { turn.index++; continue; } // its player is disconnected: it stays where it is, no turn
                    if (e.jackedout && JackoutHandler.turnStart(world, e, events)) { turn.index++; continue; } // still out of the net: no turn
                    NetrunnerHandler.startTurn(world, e);
                    turn.started = true;
                    events.push({ type: "turn", ueid, act: e.act });
                    events.push(...Hooks.runForEntity(world, e, "onturnstart"), ...reapDeaths(world, turn));
                    if (e.dead) continue; // died at the start of its turn: it was taken out of the queue, the next one is up
                }
                // the netrunner stays in its turn while it has ACT. A player is waited for, an AI is asked (the game master, if they play).
                if (NetrunnerHandler.turnLoop(world, e, consultAIFor(turn), events, manual(turn)) === "wait") {
                    turn.waiting = e.puid !== undefined && !e.away ? e.puid : GM;
                    return events;
                }
                if (typeof AIHandler !== "undefined" && e.puid === undefined) AIHandler.endTurn(e);
                events.push(...Hooks.runForEntity(world, e, "onturnend"), ...reapDeaths(world, turn));
                events.push({ type: "turn_end", ueid });
                if (!e.dead) { turn.started = false; turn.index++; } // (a dead one is already out of the queue)
            } else {
                if (turn.index >= turn.queues.b.length) {
                    events.push({ type: "round_end", round: turn.round });
                    turn.round++;
                    turn.phase = "n";
                    turn.index = 0;
                    if (!hasPlayer(world) && !manual(turn)) return events; // nobody left to wait for (a status may have killed the last player)
                    continue;
                }
                const b = world.entitieslist.find(x => x.ueid === turn.queues.b[turn.index]);
                if (!b) { turn.index++; continue; }
                if (!turn.started) { // start of its turn: is it in combat? onturnstart hooks
                    turn.started = true;
                    turn.iceDone = false;
                    CombatHandler.check(world, b);
                    events.push(...Hooks.runForEntity(world, b, "onturnstart"), ...reapDeaths(world, turn));
                    if (b.dead) { turn.started = false; continue; } // taken out of the queue by reapDeaths, the next one is already at this index
                }
                if (!turn.iceDone) {
                    if (manual(turn)) { turn.waiting = GM; return events; } // the game master plays it: one attack, or pass
                    events.push(...BlackIceHandler.takeTurn(world, b), ...reapDeaths(world, turn)); // its AI: pick a target in the combat and attack
                }
                if (!b.dead) events.push(...Hooks.runForEntity(world, b, "onturnend"), ...reapDeaths(world, turn));
                turn.started = false;
                turn.iceDone = false;
                if (b.dead) continue;
                turn.index++;
            }
        }
        return events;
    }

    const currentEntity = (world, turn) => world.entitieslist.find(e => e.ueid === turn.queues[turn.phase][turn.index]) || null;

    // The game master playing the entity whose turn it is (turn.waiting === GM, ueid must be that entity's).
    //   a netrunner: any command a player can give, and { type: "pass" } to end its turn
    //   black ice:   { type: "attack", target: ueid, targetUpid? } (one attack with its own program) or { type: "pass" }
    function gmCommand(world, turn, ueid, cmd) {
        const reject = () => ({ ok: false, events: [] });
        if (!cmd || typeof cmd !== "object" || !turn || turn.waiting !== GM) return reject();
        const cur = currentEntity(world, turn);
        if (!cur || cur.ueid !== ueid || cur.dead) return reject();
        if (cmd.type === "pass") { if (turn.phase === "b") turn.iceDone = true; else cur.act = 0; return { ok: true, events: [] }; }
        if (turn.phase === "b") {
            if (cmd.type !== "attack" || !Number.isInteger(cmd.target)) return reject();
            if (cmd.targetUpid !== undefined && typeof cmd.targetUpid !== "string") return reject();
            const r = AttackHandler.attack(world, cur.ueid, cur.ref, cmd.target, undefined, cmd.targetUpid);
            if (!r.ok) return reject();
            turn.iceDone = true;
            return { ok: true, events: [...r.events, ...reapDeaths(world, turn)] };
        }
        return command(world, turn, cur, cmd);
    }

    // drag and drop in the queue view: put an entity at another place in its queue. The entity acting right now can't be moved, and
    // whoever is acting stays the one acting. -> true if it moved
    function moveInQueue(turn, phase, ueid, toIndex) {
        const q = turn.queues[phase];
        if (!q || !Number.isInteger(toIndex)) return false;
        const from = q.indexOf(ueid);
        if (from < 0) return false;
        const active = turn.phase === phase;
        const current = active ? q[turn.index] : undefined;
        if (active && turn.started && ueid === current) return false;
        q.splice(from, 1);
        q.splice(Math.max(0, Math.min(q.length, toIndex)), 0, ueid);
        if (active && current !== undefined && ueid !== current) turn.index = q.indexOf(current); // the same one is up (or about to be)
        return true;
    }

    // call after a player's command: the player's turn carries on (or ends, if they are out of ACT) and the turns run on
    function resumeTurns(world, turn) {
        turn.waiting = null;
        return runTurns(world, turn);
    }

    // ---------- death ----------
    // takes an entity out of the turn queues. Fixes the position if it was in the queue being run.
    function removeFromQueues(turn, ueid) {
        for (const phase of ["n", "b"]) {
            const q = turn.queues[phase];
            const i = q.indexOf(ueid);
            if (i < 0) continue;
            q.splice(i, 1);
            if (turn.phase !== phase) continue;
            if (i < turn.index) turn.index--;                          // someone earlier in the queue: everyone shifts up
            else if (i === turn.index) { turn.started = false; turn.waiting = null; } // it was acting: the next one takes its place
        }
    }

    // kills everything that has run out of hp: off the map, out of its combat and out of the turn queues (it stays in the
    // entities list). Call after anything that can take hp away. -> events (death + combat events)
    // Also puts black ice that have appeared since (summoned) at the end of the black ice queue.
    function reapDeaths(world, turn) {
        const events = [];
        for (const e of world.entitieslist) {
            if (e.dead || typeof e.chp !== "number" || e.chp > 0) continue;
            events.push(...EntityHandler.kill(world, e.ueid));
            removeFromQueues(turn, e.ueid);
            if (e.summoner) SummonHandler.afterDeath(world, e); // frees its summoner program (unless that was destroyed)
        }
        // someone jacked out: has the net emptied? (then it resets: JackoutHandler.checkReset)
        if (world.resetCheck) { world.resetCheck = false; events.push(...JackoutHandler.checkReset(world, turn)); }
        TeamHandler.sync(world); // whoever moved or died: the floors with a teammate on them are seen as they are now
        // black ice that appeared (summoned) join the END of the black ice queue
        for (const b of world.entitieslist) {
            if (b.type === "b" && !b.dead && EntityHandler.floorOf(world, b.ueid) && !turn.queues.b.includes(b.ueid)) turn.queues.b.push(b.ueid);
        }
        return events;
    }

    // ---------- commands / views ----------
    const BLOCK_MOVE_IN_COMBAT = true; // false = netrunners can also just walk out of combat

    // a player's command: only on their turn. The rules themselves are in command().
    //   { type: "jackin" }   (any time, from a jacked out player) they appear on their spawn floor on their next turn
    function execute(world, turn, puid, cmd) {
        if (!cmd || typeof cmd !== "object") return { ok: false, events: [] };
        const me = world.entitieslist.find(e => e.puid === puid);
        if (!me || me.dead) return { ok: false, events: [] };
        if (cmd.type === "jackin") return { ok: JackoutHandler.jackIn(me), events: [] };
        if (!turn || turn.waiting !== puid) return { ok: false, events: [] }; // not this player's turn
        return command(world, turn, me, cmd);
    }

    // one command by a netrunner (a player through execute, an AI through aihandler.js): the same rules for both.
    function command(world, turn, me, cmd) {
        const r = commandOnce(world, turn, me, cmd);
        if (me && me.fudge && me.fudge.used) delete me.fudge; // the game master's "next roll" went through: it is spent
        return r;
    }

    function commandOnce(world, turn, me, cmd) {
        const reject = () => ({ ok: false, events: [] });
        if (!cmd || typeof cmd !== "object" || !me || me.dead) return reject();

        if (cmd.type === "move") {
            const dest = cmd.destination;
            if (!Number.isInteger(dest) || !TeamHandler.knows(world, me, dest)) return reject();
            const here = EntityHandler.floorOf(world, me.ueid);
            if (!here || here.id === dest) return reject();
            // in combat the only way out is slide: it is a normal travel command that follows the slide action (see slidehandler.js)
            if (BLOCK_MOVE_IN_COMBAT && !me.sliding && CombatHandler.check(world, me)) return reject();
            const r = EntityHandler.entityMove(world, me.ueid, here.id, dest);
            return { ok: r.ok, events: [...r.events, ...SlideHandler.afterMove(world, me, r), ...reapDeaths(world, turn)] };
        }

        if (cmd.type === "attack") {
            if (typeof cmd.program !== "string" || !Number.isInteger(cmd.target)) return reject();
            if (cmd.upid !== undefined && typeof cmd.upid !== "string") return reject();
            if (cmd.targetUpid !== undefined && typeof cmd.targetUpid !== "string") return reject();
            const r = AttackHandler.attack(world, me.ueid, cmd.program, cmd.target, cmd.upid, cmd.targetUpid);
            if (!r.ok) return reject();
            return { ok: true, events: [...r.events, ...reapDeaths(world, turn)] }; // whatever died is removed, combat re-checked
        }

        if (cmd.type === "activate" || cmd.type === "deactivate") { // boosters and defenders (ProgramHandler)
            if (typeof cmd.upid !== "string") return reject();
            const r = cmd.type === "activate" ? ProgramHandler.activate(world, me.ueid, cmd.upid) : ProgramHandler.deactivate(world, me.ueid, cmd.upid);
            if (!r.ok) return reject();
            return { ok: true, events: [...r.events, ...reapDeaths(world, turn)] };
        }

        if (cmd.type === "action") {
            if (typeof cmd.action !== "string") return reject();
            const r = ActionHandler.use(world, me.ueid, cmd.action);
            if (!r.ok) return reject();
            return { ok: true, events: [...r.events, ...reapDeaths(world, turn)] };
        }

        return reject();
    }

    const SENT_EVENTS = new Set(["move", "firewall", "attack", "damage", "program_damage", "death", "status_add", "status_remove", "pathfind", "eye_dee", "control", "copy", "slide_start", "slide", "slide_end", "ambush", "summon"]);

    // every event a player's UI can show, no fog (the game master's MAP view)
    const eventsAll = events => clone((events || []).filter(ev => SENT_EVENTS.has(ev.type)));

    // the whole net as it really is: every floor, every entity, every object (the game master's MAP view). Seen as team 0 would.
    function viewAll(world, turn) {
        const floors = world.worldmap.floors.map(f => ({ ...f, entities: f.entities.filter(id => { const e = world.entitieslist.find(x => x.ueid === id); return e && !e.dead; }) }));
        const on = new Set(floors.flatMap(f => f.entities));
        const entities = world.entitieslist.filter(e => on.has(e.ueid)).map(e => { const { ai, device, ...rest } = e; return rest; });
        const team = { id: 0, firewalls_passed: [], files_found: [], nodes_controlled: [], inventory: [], viruses: [], items: [] };
        return clone({ solo: false, floors, entities, objects: world.objectslist, connections: world.worldmap.connections, team, combat: null, actions: [] });
    }

    // `who` is a puid, or an entity (the game master looking through any entity's eyes)
    function viewFor(world, who, turn) {
        const me = who !== null && typeof who === "object" ? who : world.entitieslist.find(e => e.puid === who);
        if (!me) return null;

        TeamHandler.sync(world); // floors with a teammate on them are up to date
        const kw = TeamHandler.knowledge(world, me);
        const live = TeamHandler.liveFloors(world, me.team);
        const known = new Set(kw.floors);
        const knownFloors = world.worldmap.floors.filter(f => known.has(f.id));
        const uoids = new Set(knownFloors.flatMap(f => f.objects));

        // where every entity is, as far as the team knows: really there on a live floor, otherwise where it was last seen
        const where = new Map();
        for (const f of knownFloors) if (live.has(f.id)) for (const id of f.entities) where.set(id, f.id);
        for (const [id, at] of Object.entries(kw.entities)) {
            const ueid = Number(id), e = world.entitieslist.find(x => x.ueid === ueid);
            if (known.has(at) && !live.has(at) && !where.has(ueid) && e && !e.dead) where.set(ueid, at);
        }
        const entities = world.entitieslist
            .filter(e => where.has(e.ueid) || e.ueid === me.ueid) // you always get yourself, even when dead and off the map
            .map(e => {
                if (e.ueid === me.ueid) return SummonHandler.decorate(world, e);
                const { programs, ai, device, ...rest } = e; // others' programs (and device ids) stay hidden (a summoner program shows its ice's hp)
                return live.has(where.get(e.ueid)) ? rest : { ...rest, unseen: true }; // unseen: its position is an old one (the UI darkens it)
            });
        const objects = world.objectslist.filter(o => uoids.has(o.uoid) && !TeamHandler.isHidden(world, me, o));
        const visible = new Set(objects.map(o => o.uoid));
        const floors = knownFloors.map(f => ({
            ...f,
            entities: [...where.entries()].filter(([, at]) => at === f.id).map(([id]) => id),
            objects: f.objects.filter(id => visible.has(id)),
        }));
        const connections = world.worldmap.connections.filter(c => known.has(c.from) || known.has(c.to));

        const { knownworld, ...teamData } = TeamHandler.of(world, me); // (the knownworld is what floors / entities above already say)
        const items = (teamData.inventory || []).map(id => world.objectslist.find(o => o.uoid === id)).filter(Boolean)
            .map(o => ({ uoid: o.uoid, type: o.type, name: o.name || o.type })); // what the team has copied, with names (the jack out / death screen)
        const team = { id: me.team, ...teamData, items }; // firewalls_passed, files_found, nodes_controlled, inventory, viruses, items
        const solo = world.entitieslist.filter(e => e.puid !== undefined).length <= 1; // one player in the game

        const combat = CombatHandler.combatOf(world, me.ueid);

        const mine = !!turn && ((me.puid !== undefined && turn.waiting === me.puid) || (turn.waiting === GM && currentEntity(world, turn) === me));
        const actions = mine ? ActionHandler.revealed(world, me) : []; // only on their own turn (or the game master's, playing it)

        return clone({ solo, floors, entities, objects, connections, team, combat, actions });
    }

    function eventsFor(world, who, events) {
        const me = who !== null && typeof who === "object" ? who : world.entitieslist.find(e => e.puid === who);
        if (!me || !events) return [];
        TeamHandler.sync(world);
        const live = TeamHandler.liveFloors(world, me.team);
        const mine = new Set(world.entitieslist.filter(e => e.team === me.team).map(e => e.ueid));
        const SENT = SENT_EVENTS;
        // what the team's own entities do, and anything on a floor a teammate is standing on (the rest is fog)
        const seen = ev => (ev.ueid !== undefined && mine.has(ev.ueid)) || [ev.floor, ev.from, ev.to].some(f => f !== undefined && live.has(f));
        return clone(events.filter(ev => SENT.has(ev.type) && seen(ev)));
    }

    return { GM, startTurns, runTurns, resumeTurns, reapDeaths, execute, command, gmCommand, moveInQueue, currentEntity, viewFor, viewAll, eventsFor, eventsAll };
})();
