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
//   AutoHost.start({ level, solo }) / stop() / connect(puid, char, sink) / detach(puid) / command(puid, cmd)
// solo: the world is built as soon as the one player connects.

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

    // events go to the debug log when it is loaded
    function logEvent(ev) {
        if (typeof Debug === "undefined") return;
        if (ev.type === "move") Debug.event(`entity ${ev.ueid} moved: floor ${ev.from} -> ${ev.to}`);
        else if (ev.type === "firewall") Debug.event(`entity ${ev.ueid} firewall ${ev.connection}: rolled ${ev.roll}+${ev.int} vs DV ${ev.dv} - ${ev.passed ? "PASSED" : "FAILED"} (${ev.act} ACT left)`);
        else if (ev.type === "turn") Debug.event(`entity ${ev.ueid} turn start (${ev.act} ACT)`);
        else if (ev.type === "turn_end") Debug.event(`entity ${ev.ueid} turn end`);
        else if (ev.type === "round_end") Debug.event(`round ${ev.round} ended`);
        else if (ev.type === "combat_start") Debug.event(`combat started on floor ${ev.floor} (entities ${ev.members.join(", ")})`);
        else if (ev.type === "combat_join") Debug.event(`entity ${ev.ueid} joined the combat on floor ${ev.floor}`);
        else if (ev.type === "combat_leave") Debug.event(`entity ${ev.ueid} left the combat on floor ${ev.floor}`);
        else if (ev.type === "combat_end") Debug.event(`combat on floor ${ev.floor} ended`);
        else if (ev.type === "attack") Debug.event(ev.cancelled ? `entity ${ev.attacker} attacked entity ${ev.target} with ${ev.program}: CANCELLED` : `entity ${ev.attacker} attacked entity ${ev.target}${ev.targetProgram ? "'s program " + ev.targetProgram + " (upid " + ev.targetUpid + ")" : ""} with ${ev.program}: ${ev.atkRoll}+${ev.atkBonus} vs ${ev.defRoll}+${ev.defBonus} - ${ev.hit ? "HIT" : "MISS"}`);
        else if (ev.type === "damage") Debug.event(`entity ${ev.ueid} took ${ev.amount} damage (${ev.chp} hp left)`);
        else if (ev.type === "death") Debug.event(`entity ${ev.ueid} died`);
        else if (ev.type === "action_use") Debug.event(`entity ${ev.ueid} used action ${ev.action} (${ev.cost} ACT)${ev.implemented ? "" : " - effect not implemented yet"}`);
        else if (ev.type === "program_activate") Debug.event(`entity ${ev.ueid} activated program ${ev.source} (upid ${ev.upid}, ${ev.cost} ACT)`);
        else if (ev.type === "program_deactivate") Debug.event(`entity ${ev.ueid} program ${ev.source} (upid ${ev.upid}) deactivated: ${ev.reason}`);
        else if (ev.type === "program_damage") Debug.event(`entity ${ev.ueid} program ${ev.source} (upid ${ev.upid}) took ${ev.amount} damage (${ev.hp} hp left)`);
        else if (ev.type === "program_destroy") Debug.event(`entity ${ev.ueid} program ${ev.source} (upid ${ev.upid}) was destroyed`);
        else if (ev.type === "status_add") Debug.event(`entity ${ev.ueid} gained status ${ev.source} (suid ${ev.suid})`);
        else if (ev.type === "status_remove") Debug.event(`entity ${ev.ueid} lost status ${ev.source} (suid ${ev.suid})`);
    }

    function start(opts = {}) {
        stop();
        level = opts.level;
        solo = !!opts.solo;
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

    function sendUpdates(events) {
        for (const [id, sink] of sinks) sink(updateMsg(id, events));
    }

    function detach(puid) { sinks.delete(puid); }

    function command(puid, cmd) {
        if (!world) return;
        const r = GameCore.execute(world, turn, puid, cmd);
        if (!r.ok) { if (typeof Debug !== "undefined") Debug.warn(`command from ${puid} rejected: ${JSON.stringify(cmd)}`); return; }
        r.events.forEach(logEvent);

        // the player's turn goes on while they have ACT; when it runs out the turns run on (maybe straight to their next turn)
        const more = GameCore.resumeTurns(world, turn);
        more.forEach(logEvent);
        sendUpdates([...r.events, ...more]);
    }

    return { start, stop, connect, detach, command, get world() { return world; } };
})();
