// autohost.js - the single player / automated host.
//
// Connection process:
//   1. player sends its character to the host                    AutoHost.connect(puid, char, sink)
//   2. host creates and initializes the world                    begin() -> Initializer.run -> World
//   3. host gives the player the first update                    { kind: "init" } then { kind: "update" }
//   4. host initializes turns and sends an update per event      GameCore.startTurns / runTurns
//   5. on the player's turn the player sends commands            AutoHost.command(puid, cmd)
//   6. host takes each command and sends the update(s)           { kind: "update" }
//   7. repeat until the player is out of ACT, then the turn ends and the game loop repeats
//
// A player is a "sink": a function that receives host messages (solo = in-process, a network host would use GLNet).
// Messages to a sink:
//   { kind: "init", ueid, puid, char }     the player's own character info, sent once
//   { kind: "update", view, yourTurn, events }  the player's known-world view (see GameCore.viewFor, it includes the player's
//                                          team data), whether the host is waiting for this player's command, and what just
//                                          happened that they can see (GameCore.eventsFor) so the UI can animate it
//
//   AutoHost.start({ level, solo, network }) / stop() / connect(puid, char, sink) / detach(puid) / command(puid, cmd)
//   AutoHost.addPlayer(puid, char, sink, device?) / removePlayer(puid)       players coming and going in a NETWORK game
//   The game master (playerhost.js): AutoHost.setGM(fn) (fn(events) after every change), gmView(target), setAuto(bool), gmCommand(ueid, cmd),
//   gmReorder(phase, ueid, index), gmFudge, gmHp, gmStatus, gmJackout, gmKill, gmMove, gmSpawnIce. See each.
// solo: the world is built as soon as the one player connects.
// network: the world is built at once, with nobody in it. The game stands still (there is nobody to wait for) until a player joins:
//   addPlayer puts a new netrunner on the entrance, at the end of the netrunner queue, sends it its init and first update and restarts
//   the turns if they were standing still. A player who leaves or whose connection drops is AWAY: their netrunner stays exactly where it
//   is (nothing jacks it out), it takes no turns (unless the game master plays it), and the game carries on. When the same device joins
//   again (`device` is what the host knows of the joiner, net.js deviceOf) it gets that netrunner back, unless it died. NetGame calls these.

const AutoHost = (() => {
    let level = null;
    let solo = false;
    let world = null;
    let turn = null;
    const players = []; // [{ puid, char }]
    const sinks = new Map();

    const initMsg = puid => {
        const e = world.entitieslist.find(x => x.puid === puid);
        return { kind: "init", ueid: e.ueid, puid, char: e.char };
    };
    const updateMsg = (puid, events) => ({ kind: "update", view: GameCore.viewFor(world, puid, turn), yourTurn: !!turn && turn.waiting === puid, events: GameCore.eventsFor(world, puid, events) });

    // a line of text for an event, or null if it says nothing: the debug log and the game master's LOG tab
    function describe(ev) {
        if (ev.type === "move") return (`entity ${ev.ueid} moved: floor ${ev.from} -> ${ev.to}`);
        else if (ev.type === "firewall") return (`entity ${ev.ueid} firewall ${ev.connection}: rolled ${ev.roll}+${ev.int}+${ev.bonus} vs DV ${ev.dv} - ${ev.passed ? "PASSED" : "FAILED"} (${ev.act} ACT left)`);
        else if (ev.type === "turn") return (`entity ${ev.ueid} turn start (${ev.act} ACT)`);
        else if (ev.type === "turn_end") return (`entity ${ev.ueid} turn end`);
        else if (ev.type === "round_end") return (`round ${ev.round} ended`);
        else if (ev.type === "combat_start") return (`combat started on floor ${ev.floor} (entities ${ev.members.join(", ")})`);
        else if (ev.type === "combat_join") return (`entity ${ev.ueid} joined the combat on floor ${ev.floor}`);
        else if (ev.type === "combat_leave") return (`entity ${ev.ueid} left the combat on floor ${ev.floor}`);
        else if (ev.type === "combat_end") return (`combat on floor ${ev.floor} ended`);
        else if (ev.type === "ambush") return (`entity ${ev.ueid} walks into an ambush: ${ev.roll}+${ev.int}+${ev.bonus} = ${ev.score}; ice ` + ev.ice.map(p => `${p.ueid}: ${p.roll}+${p.int}+${p.spd} = ${p.score} ${p.hits ? "HITS" : "misses"}`).join(", "));
        else if (ev.type === "attack" && ev.ambush) return (`entity ${ev.attacker} ambushed entity ${ev.target} with ${ev.program}: AUTOMATIC HIT`);
        else if (ev.type === "attack") return (ev.cancelled ? `entity ${ev.attacker} attacked entity ${ev.target} with ${ev.program}: CANCELLED` : `entity ${ev.attacker} attacked entity ${ev.target}${ev.targetProgram ? "'s program " + ev.targetProgram + " (upid " + ev.targetUpid + ")" : ""} with ${ev.program}: ${ev.atkRoll}+${ev.atkBonus} vs ${ev.defRoll}+${ev.defBonus} - ${ev.hit ? "HIT" : "MISS"}`);
        else if (ev.type === "damage") return (`entity ${ev.ueid} took ${ev.amount} damage (${ev.chp} hp left)`);
        else if (ev.type === "death") return (`entity ${ev.ueid} died`);
        else if (ev.type === "action_use") return (`entity ${ev.ueid} used action ${ev.action} (${ev.cost} ACT)${ev.implemented ? "" : " - effect not implemented yet"}`);
        else if (ev.type === "pathfind") return (`entity ${ev.ueid} pathfind: ${ev.roll}+${ev.int}+${ev.bonus} = ${ev.score}, ${ev.revealed} new floors revealed`);
        else if (ev.type === "eye_dee") return (`entity ${ev.ueid} eye dee: ${ev.roll}+${ev.int}+${ev.bonus} = ${ev.score}, ${ev.found} hidden files found`);
        else if (ev.type === "control") return (`entity ${ev.ueid} control node ${ev.uoid}: ${ev.roll}+${ev.int}+${ev.bonus} = ${ev.score} vs DV ${ev.dv} - ${ev.success ? "CONTROLLED" : "FAILED"}`);
        else if (ev.type === "slide_start") return (`entity ${ev.ueid} starts a slide`);
        else if (ev.type === "slide") return (`entity ${ev.ueid} slides ${ev.from} -> ${ev.to}: ${ev.roll}+${ev.int}+${ev.bonus} = ${ev.score}; pursuit ` + (ev.pursuers.map(p => `${p.ueid}: ${p.roll}+${p.per} = ${p.score} ${p.follows ? "FOLLOWS" : "lost"}`).join(", ") || "none"));
        else if (ev.type === "slide_end") return (`entity ${ev.ueid} slide ended without leaving the floor`);
        else if (ev.type === "virus_plant") return (`entity ${ev.ueid} plants a virus on core ${ev.uoid}: ${ev.roll}+${ev.int}+${ev.bonus} = ${ev.score}${ev.changed ? " (new best)" : " (not better than the old one)"}`);
        else if (ev.type === "virus_destroy") return (`entity ${ev.ueid} destroys viruses: ${ev.roll}+${ev.int}+${ev.bonus} = ${ev.score}, ${ev.destroyed} destroyed`);
        else if (ev.type === "summon") return (`entity ${ev.ueid} summons black ice ${ev.ice} (${ev.source}) to floor ${ev.floor}`);
        else if (ev.type === "ai_slide") return (`AI entity ${ev.ueid} (${ev.level}, hp ${ev.hp}) slides from floor ${ev.from} toward ${ev.to === null ? "nowhere" : ev.to}`);
        else if (ev.type === "jackout") return (`entity ${ev.ueid} jacked out${ev.unsafe ? " UNSAFELY" : ""}`);
        else if (ev.type === "trace") return (`entity ${ev.ueid} traced back to spawn along floors ${ev.path.join(" > ")}: black ice ${ev.ice.join(", ") || "none"}`);
        else if (ev.type === "jackin") return (`entity ${ev.ueid} jacked back in on floor ${ev.floor}`);
        else if (ev.type === "net_reset") return ("nobody is left on the net: it reset");
        else if (ev.type === "copy") return (`entity ${ev.ueid} copied file ${ev.uoid}`);
        else if (ev.type === "program_activate") return (`entity ${ev.ueid} activated program ${ev.source} (upid ${ev.upid}, ${ev.cost} ACT)`);
        else if (ev.type === "program_deactivate") return (`entity ${ev.ueid} program ${ev.source} (upid ${ev.upid}) deactivated: ${ev.reason}`);
        else if (ev.type === "program_damage") return (`entity ${ev.ueid} program ${ev.source} (upid ${ev.upid}) took ${ev.amount} damage (${ev.hp} hp left)`);
        else if (ev.type === "program_destroy") return (`entity ${ev.ueid} program ${ev.source} (upid ${ev.upid}) was destroyed`);
        else if (ev.type === "status_add") return (`entity ${ev.ueid} gained status ${ev.source} (suid ${ev.suid})`);
        else if (ev.type === "status_remove") return (`entity ${ev.ueid} lost status ${ev.source} (suid ${ev.suid})`);
        return null;
    }

    // events go to the debug log when it is loaded, and to the game master's log
    function logEvent(ev) {
        const t = describe(ev);
        if (t && typeof Debug !== "undefined") Debug.event(t);
    }

    function start(opts = {}) {
        stop();
        level = opts.level;
        solo = !!opts.solo;
        if (opts.network) begin(); // nobody yet: players join with addPlayer
    }

    function stop() {
        level = null;
        solo = false;
        world = null;
        turn = null;
        players.length = 0;
        sinks.clear();
    }

    function connect(puid, char, sink) {
        if (world) return false;
        players.push({ puid, char });
        sinks.set(puid, sink);
        if (solo) begin();
        return true;
    }

    function begin() {
        world = World.create();
        world.load(Initializer.run({ level, players }));
        CombatHandler.refreshAll(world).forEach(logEvent); // entities of different teams may already share a floor
        for (const [puid, sink] of sinks) {
            sink(initMsg(puid));
            sink(updateMsg(puid));
        }

        turn = GameCore.startTurns(world);
        const evs = GameCore.runTurns(world, turn);
        evs.forEach(logEvent);
        if (evs.length) sendUpdates(evs);
    }

    let gmListener = null; // the game master's screen: fn(events), called after everything that changes the world

    function sendUpdates(events) {
        for (const [id, sink] of sinks) sink(updateMsg(id, events));
        if (gmListener) gmListener(events || []);
    }

    function detach(puid) { sinks.delete(puid); }

    function addPlayer(puid, char, sink, device) {
        if (!world || world.entitieslist.some(e => e.puid === puid)) return false;

        // the same device coming back: its netrunner, if that is still alive and its player is gone
        const old = device ? world.entitieslist.find(e => e.type === "n" && e.device === device && !e.dead && e.away) : null;
        if (old) {
            old.puid = puid;
            delete old.away;
            sinks.set(puid, sink);
            sink(initMsg(puid));
            const more = turn.waiting === null ? GameCore.resumeTurns(world, turn) : [];
            more.forEach(logEvent);
            sendUpdates(more);
            return true;
        }

        const e = Initializer.addPlayer(world, { puid, char });
        if (device && !world.entitieslist.some(x => x.device === device)) e.device = device; // (a second tab on the same device is just another netrunner)
        sinks.set(puid, sink);
        turn.queues.n.push(e.ueid); // the end of the netrunner queue: it plays this round
        const evs = CombatHandler.refresh(world, 0);
        evs.forEach(logEvent);
        sink(initMsg(puid));
        const more = turn.waiting === null ? GameCore.resumeTurns(world, turn) : []; // the game was standing still: it starts again
        more.forEach(logEvent);
        sendUpdates([...evs, ...more]);
        return true;
    }

    function removePlayer(puid) {
        sinks.delete(puid);
        if (!world) return;
        const e = world.entitieslist.find(x => x.puid === puid);
        if (!e || e.dead) return;
        e.away = true; // it stays where it is. Its player can come back (same device) and have it again
        const wasWaiting = turn.waiting === puid;
        if (wasWaiting) e.act = 0; // its turn is over
        const more = wasWaiting || turn.waiting === null ? GameCore.resumeTurns(world, turn) : [];
        more.forEach(logEvent);
        sendUpdates(more);
    }

    function command(puid, cmd) {
        if (!world) return;
        const r = GameCore.execute(world, turn, puid, cmd);
        if (!r.ok) { if (typeof Debug !== "undefined") Debug.warn(`command from ${puid} rejected: ${JSON.stringify(cmd)}`); return; }
        r.events.forEach(logEvent);

        // the player's turn goes on while they have ACT; when it runs out the turns run on (maybe straight to their next turn).
        // A JACK IN request isn't a turn: it only restarts the turns if the game was standing still with nobody on the net.
        const more = cmd.type === "jackin" && turn.waiting !== null ? [] : GameCore.resumeTurns(world, turn);
        more.forEach(logEvent);
        sendUpdates([...r.events, ...more]);
    }

    // =====================================================================================================================
    // THE GAME MASTER (playerhost.js)
    // =====================================================================================================================
    const GM = () => GameCore.GM;

    // after the game master changed something: deaths are taken care of, the turns go on if they were not waiting for anyone, everybody
    // gets the news (the game master's own listener too)
    function settle(events) {
        events.push(...GameCore.reapDeaths(world, turn));
        if (turn.waiting === null) events.push(...GameCore.resumeTurns(world, turn));
        events.forEach(logEvent);
        sendUpdates(events);
        return true;
    }

    const entityOf = ueid => (world ? world.entitieslist.find(e => e.ueid === ueid && !e.dead) || null : null);
    const maxHpOf = e => (e.type === "n" ? (e.char && e.char.hp) || e.chp : ((typeof Content !== "undefined" && Content.get("programs", e.ref)) || {}).hp || e.chp);

    function setGM(fn) { gmListener = typeof fn === "function" ? fn : null; }

    // what the game master's copy of the game UI shows: through the eyes of one entity (ueid) or the whole net ("map").
    //   -> { ueid, char: { hp }, view, yourTurn, events } for PlayerUI (init / update), or null
    function gmView(target, events) {
        if (!world) return null;
        if (target === "map") return { map: true, ueid: -1, char: { hp: 1 }, view: GameCore.viewAll(world, turn), yourTurn: false, events: GameCore.eventsAll(events) };
        const e = entityOf(target);
        if (!e) return null;
        const cur = GameCore.currentEntity(world, turn);
        return {
            ueid: e.ueid,
            char: { hp: maxHpOf(e) },
            view: GameCore.viewFor(world, e, turn),
            yourTurn: turn.waiting === GM() && !!cur && cur.ueid === e.ueid, // the game master is being waited for, as this entity
            events: GameCore.eventsFor(world, e, events),
        };
    }

    // AUTO on: the AI plays every entity without a player. Off: the game stops at each of them and waits for the game master.
    function setAuto(on) {
        if (!turn) return false;
        turn.auto = !!on;
        const events = [];
        if (on && turn.waiting === GM()) { turn.waiting = null; }
        return settle(events);
    }

    // the game master plays the entity whose turn it is (see GameCore.gmCommand)
    function gmCommand(ueid, cmd) {
        if (!world) return false;
        const r = GameCore.gmCommand(world, turn, ueid, cmd);
        if (!r.ok) return false;
        turn.waiting = null; // the turn goes on from here (and waits for the game master again if it is still theirs)
        return settle([...r.events]);
    }

    // drag and drop in the queue view
    function gmReorder(phase, ueid, index) {
        if (!world || !GameCore.moveInQueue(turn, phase, ueid, index)) return false;
        return settle([]);
    }

    // the entity's next roll(s) succeed ("success") or fail ("fail") whatever is rolled; null clears it. Damage is not a check.
    function gmFudge(ueid, mode) {
        const e = entityOf(ueid);
        if (!e) return false;
        if (mode === "success" || mode === "fail") e.fudge = { mode, used: false };
        else delete e.fudge;
        return settle([]);
    }

    function gmHp(ueid, delta) {
        const e = entityOf(ueid);
        if (!e || !Number.isFinite(delta)) return false;
        e.chp = Math.max(0, Math.min(maxHpOf(e), e.chp + Math.trunc(delta)));
        return settle([]);
    }

    function gmStatus(ueid, op, id) {
        const e = entityOf(ueid);
        if (!e) return false;
        const events = [];
        if (op === "add") { if (StatusHandler.add(world, e, id, {}, events) === null) return false; }
        else if (op === "remove") { if (!StatusHandler.remove(world, e, String(id), events)) return false; }
        else return false;
        return settle(events);
    }

    // a jackout the game master triggers on a netrunner (unsafe: traced back to its spawn and hit by the black ice on the way)
    function gmJackout(ueid, unsafe) {
        const e = entityOf(ueid);
        if (!e || e.type !== "n" || e.jackedout) return false;
        const events = [];
        const ok = unsafe ? JackoutHandler.unsafe(world, e, events) : JackoutHandler.safe(world, e, events);
        if (!ok) return false;
        const cur = GameCore.currentEntity(world, turn);
        if ((turn.waiting !== null && turn.waiting !== GM() && e.puid === turn.waiting) || (turn.waiting === GM() && cur === e)) turn.waiting = null; // it was its turn: that is over
        return settle(events);
    }

    function gmKill(ueid) {
        const e = entityOf(ueid);
        if (!e) return false;
        e.chp = 0;
        return settle([]);
    }

    function gmMove(ueid, floorId) {
        const e = entityOf(ueid);
        const from = e && EntityHandler.floorOf(world, ueid);
        const to = world && world.worldmap.floors.find(f => f.id === floorId);
        if (!e || !from || !to || from.id === to.id) return false;
        const events = [{ type: "move", ueid, from: from.id, to: to.id }];
        EntityHandler.place(world, ueid, from.id, to.id);
        events.push(...CombatHandler.refresh(world, from.id), ...CombatHandler.refresh(world, to.id));
        return settle(events);
    }

    // a new black ice (of the net's team 0) on a floor, at the end of the black ice queue
    function gmSpawnIce(programId, floorId) {
        const def = typeof Content !== "undefined" ? Content.get("programs", programId) : null;
        const floor = world && world.worldmap.floors.find(f => f.id === floorId);
        if (!def || def.type !== "black_ice" || !floor) return false;
        const ueid = 1 + world.entitieslist.reduce((m, e) => Math.max(m, e.ueid), 0);
        world.entitieslist.push({ ueid, type: "b", team: 0, ref: programId, chp: def.hp, status: {}, home: floorId });
        floor.entities.push(ueid);
        const team = world.teams.team_0;
        if (team) team.members.push(ueid);
        turn.queues.b.push(ueid);
        return settle([...CombatHandler.refresh(world, floorId)]);
    }

    return {
        start, stop, connect, detach, command, addPlayer, removePlayer,
        describe, setGM, gmView, setAuto, gmCommand, gmReorder, gmFudge, gmHp, gmStatus, gmJackout, gmKill, gmMove, gmSpawnIce,
        get world() { return world; }, get turn() { return turn; },
    };
})();
