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
//       { type: "move", destination: floorId }   destination must be in the player's knownworld; see EntityHandler.entityMove
//       { type: "activate" | "deactivate", upid }   switch a booster / defender on or off (ProgramHandler)
//       { type: "action", action: id }   see ActionHandler (the action must be revealed and affordable)
//       { type: "attack", program: id, target: ueid, upid? }   upid = the installed program being used (not needed for zap)   see AttackHandler. Deaths are reaped straight after (GameCore.reapDeaths).
//   GameCore.eventsFor(world, puid, events) -> the events that player is told about: moves, firewall rolls, attacks, damage,
//                                          statuses and deaths on a floor in their knownworld (the player UI animates / shows them)
//   GameCore.reapDeaths(world, turn)   -> events  kills every entity at 0 hp (see below)
//   GameCore.viewFor(world, puid, turn) -> what that player is told about the world:
//       { floors, entities, objects, connections, team, combat, actions }
//       floors:      the floors in the player's knownworld (each has entities: ueids and objects: uoids)
//       entities:    the entities on those floors, with their current hp.
//                    knownworld is only included on the player's own entity.
//       objects:     the objects on those floors (hidden-until-revealed files are not filtered yet)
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
            b: rollQueue(world.entitieslist.filter(e => e.type === "b" && !e.dead).map(e => ({ ueid: e.ueid, bonus: spd(e) }))),
        };
    }

    // ---------- turns ----------
    function consultAI(world, entity) {
        return { pass: true }; // for now every AI just passes
    }

    function startTurns(world) {
        return { queues: buildQueues(world), phase: "n", index: 0, round: 1, waiting: null, started: false };
    }

    const hasPlayer = world => world.entitieslist.some(e => e.puid !== undefined && !e.dead);

    function runTurns(world, turn) {
        const events = [];
        if (turn.waiting !== null) return events;
        if (!hasPlayer(world)) return events; // no player to wait for: it would loop forever

        while (true) {
            if (turn.phase === "n") {
                if (turn.index >= turn.queues.n.length) { turn.phase = "b"; turn.index = 0; continue; }
                const ueid = turn.queues.n[turn.index];
                const e = world.entitieslist.find(x => x.ueid === ueid);
                if (!turn.started) { // the turn begins: the netrunner gets its ACT, then its onturnstart hooks run (statuses tick)
                    NetrunnerHandler.startTurn(world, e);
                    turn.started = true;
                    events.push({ type: "turn", ueid, act: e.act });
                    events.push(...Hooks.runForEntity(world, e, "onturnstart"), ...reapDeaths(world, turn));
                    if (e.dead) continue; // died at the start of its turn: it was taken out of the queue, the next one is up
                }
                // the netrunner stays in its turn while it has ACT. A player is waited for, an AI is asked.
                if (NetrunnerHandler.turnLoop(world, e, consultAI) === "wait") { turn.waiting = e.puid; return events; }
                events.push(...Hooks.runForEntity(world, e, "onturnend"), ...reapDeaths(world, turn));
                events.push({ type: "turn_end", ueid });
                if (!e.dead) { turn.started = false; turn.index++; } // (a dead one is already out of the queue)
            } else {
                if (turn.index >= turn.queues.b.length) {
                    events.push({ type: "round_end", round: turn.round });
                    turn.round++;
                    turn.phase = "n";
                    turn.index = 0;
                    if (!hasPlayer(world)) return events; // nobody left to wait for (a status may have killed the last player)
                    continue;
                }
                const b = world.entitieslist.find(x => x.ueid === turn.queues.b[turn.index]);
                if (b) {
                    CombatHandler.check(world, b); // start of its turn: is it in combat?
                    events.push(...Hooks.runForEntity(world, b, "onturnstart"), ...reapDeaths(world, turn));
                    if (!b.dead) events.push(...BlackIceHandler.takeTurn(world, b), ...reapDeaths(world, turn)); // its AI: pick a target in the combat and attack
                    if (!b.dead) events.push(...Hooks.runForEntity(world, b, "onturnend"), ...reapDeaths(world, turn));
                    if (b.dead) continue; // taken out of the queue by reapDeaths, the next one is already at this index
                }
                turn.index++;
            }
        }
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
    function reapDeaths(world, turn) {
        const events = [];
        for (const e of world.entitieslist) {
            if (e.dead || typeof e.chp !== "number" || e.chp > 0) continue;
            events.push(...EntityHandler.kill(world, e.ueid));
            removeFromQueues(turn, e.ueid);
        }
        return events;
    }

    // ---------- commands / views ----------
    function execute(world, turn, puid, cmd) {
        const reject = () => ({ ok: false, events: [] });
        if (!cmd || typeof cmd !== "object") return reject();
        if (!turn || turn.waiting !== puid) return reject(); // not this player's turn

        const me = world.entitieslist.find(e => e.puid === puid);
        if (!me || me.dead) return reject();

        if (cmd.type === "move") {
            const dest = cmd.destination;
            if (!Number.isInteger(dest) || !me.knownworld.includes(dest)) return reject();
            const here = EntityHandler.floorOf(world, me.ueid);
            if (!here || here.id === dest) return reject();
            const r = EntityHandler.entityMove(world, me.ueid, here.id, dest);
            return { ok: r.ok, events: r.events };
        }

        if (cmd.type === "attack") {
            if (typeof cmd.program !== "string" || !Number.isInteger(cmd.target)) return reject();
            if (cmd.upid !== undefined && typeof cmd.upid !== "string") return reject();
            const r = AttackHandler.attack(world, me.ueid, cmd.program, cmd.target, cmd.upid);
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

    function viewFor(world, puid, turn) {
        const me = world.entitieslist.find(e => e.puid === puid);
        if (!me) return null;

        const known = new Set(me.knownworld);
        const floors = world.worldmap.floors.filter(f => known.has(f.id));
        const ueids = new Set(floors.flatMap(f => f.entities));
        const uoids = new Set(floors.flatMap(f => f.objects));
        const entities = world.entitieslist
            .filter(e => ueids.has(e.ueid) || e.ueid === me.ueid) // you always get yourself, even when dead and off the map
            .map(e => { if (e.ueid === me.ueid) return e; const { knownworld, programs, ...rest } = e; return rest; }); // others' programs stay hidden
        const objects = world.objectslist.filter(o => uoids.has(o.uoid));
        const connections = world.worldmap.connections.filter(c => known.has(c.from) || known.has(c.to));

        const team = { id: me.team, ...world.teams["team_" + me.team] };

        const combat = CombatHandler.combatOf(world, me.ueid);

        const actions = turn && turn.waiting === puid ? ActionHandler.revealed(world, me) : []; // only on their own turn

        return clone({ floors, entities, objects, connections, team, combat, actions });
    }

    function eventsFor(world, puid, events) {
        const me = world.entitieslist.find(e => e.puid === puid);
        if (!me || !events) return [];
        const known = new Set(me.knownworld);
        const SENT = new Set(["move", "firewall", "attack", "damage", "program_damage", "death", "status_add", "status_remove"]);
        return clone(events.filter(ev => SENT.has(ev.type) && (ev.floor !== undefined ? known.has(ev.floor) : known.has(ev.from) || known.has(ev.to))));
    }

    return { startTurns, runTurns, resumeTurns, reapDeaths, execute, viewFor, eventsFor };
})();
