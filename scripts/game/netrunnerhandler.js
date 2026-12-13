// netrunnerhandler.js - netrunner specific rules. HOST SIDE ONLY. Called by EntityHandler and GameCore.
//
//   NetrunnerHandler.actFor(interface)                  -> the ACT a netrunner gets each turn
//                                                          interface 1-3 -> 2, 4-6 -> 3, 7-9 -> 4, 10+ -> 5
//   NetrunnerHandler.startTurn(world, entity)           -> sets entity.act and entity.actmax for the turn and clears `used` on its attacker and booster programs
//   NetrunnerHandler.turnLoop(world, entity, consultAI) -> "wait" | "end"
//   NetrunnerHandler.move(world, entity, origin, destination) -> { ok, moved, position, events[] }
//   NetrunnerHandler.attackBonus(entity, program)       interface + the program's atk
//   NetrunnerHandler.defenseBonus(entity)               interface
//   NetrunnerHandler.programActCost(program)            ACT for activating a program: program.actcost, default 1
//   NetrunnerHandler.actionActCost(action, entity)      ACT for using an action: a number (default 1) or 'all' = everything left
//
// Turn: the netrunner stays in its turn loop for as long as it has ACT. A player is waited for (the host calls
//   turnLoop again after every command), an AI is asked what to do and a pass ends its turn. When the ACT runs
//   out the turn ends. What costs ACT: attempting a firewall and activating a program (attacking), 1 each.
//
// A netrunner that has used the slide action (entity.sliding, see slidehandler.js) keeps its turn until it has travelled.
//
// Movement: find the shortest path from origin to destination, then walk it one connection at a time.
//   A connection with dv > 0 is a firewall. If the netrunner's team hasn't passed it yet, trying it costs
//   FIREWALL_ACT_COST ACT (pass or fail) and rolls 1d10 + interface + bonus (the "backdoor" check, bonus from onpreroll hooks): greater than the dv -> the team passes it
//   (team.firewalls_passed gets the connection id) and the walk goes on, otherwise the netrunner stops on the floor
//   before the firewall. With no ACT left the netrunner can't try a firewall and stops there too.
//   A firewall the team has already passed costs nothing, and neither does plain movement.
//   Every floor the netrunner passes through or arrives on is seen: who is there is recorded in the team's knownworld, and its adjacent
//   floors are discovered (not their entities). See teamhandler.js.
//   Arriving on a floor with an entity of another team stops the move there (passing through counts): combat starts or is
//   joined, EntityHandler.entityMove sees to that.
//   Team 0 starts with every firewall passed (see Initializer), so it never rolls.
//
// events:
//   { type: "firewall", ueid, connection, from, to, roll, int, bonus, dv, passed, act }   from / to = the floors either side
//                                                                                    act = ACT left after the attempt
//   { type: "move", ueid, from, to }

const NetrunnerHandler = (() => {
    const FIREWALL_ACT_COST = 1;
    const PROGRAM_ACT_COST = 1;
    const ACTION_ACT_COST = 1;

    const d10 = () => 1 + Math.floor(Math.random() * 10);

    // ---------- turns / ACT ----------
    function actFor(int) {
        if (int >= 10) return 5;
        if (int >= 7) return 4;
        if (int >= 4) return 3;
        return 2;
    }

    function startTurn(world, entity) {
        delete entity.sliding; // a slide never carries over to the next turn
        entity.actmax = actFor(entity.int);
        entity.act = entity.actmax;
        if (entity.actPenalty) { entity.act = Math.max(0, entity.act - entity.actPenalty); delete entity.actPenalty; } // back from an unsafe jackout
        for (const p of Object.values(entity.programs || {})) { // used clears every turn: attackers and boosters work once a turn
            if (!("used" in p)) continue;
            const def = typeof Content !== "undefined" ? Content.get("programs", p.source) : undefined;
            if (def && def.type === "defender") continue; // defenders can't be reused in a run: their used never clears
            if (def && def.type === "black_ice") continue; // a summoner is used for as long as its ice lives (summonhandler.js)
            p.used = false;
        }
    }

    // an AI is asked once per iteration: consultAI(world, entity) -> { pass, events }. The events it made are added to `sink`.
    // gm: the game master plays the entities that have no player (turn.auto === false): such an entity is waited for like a player
    function turnLoop(world, entity, consultAI, sink = [], gm = false) {
        while (entity.act > 0 || entity.sliding) { // a pending slide keeps the turn open for the travel command even at 0 ACT
            CombatHandler.check(world, entity);           // start of every act: is the netrunner in combat?
            if ((entity.puid !== undefined && !entity.away) || gm) return "wait"; // a player (or the game master): the host waits for their commands
            const r = consultAI(world, entity);           // an AI does one thing, spending ACT
            if (r.events) sink.push(...r.events);
            if (r.pass) break;                            // an AI that passes ends its turn
        }
        entity.act = 0;
        return "end";
    }

    // ---------- combat numbers ----------
    const attackBonus = (entity, program) => entity.int + ((program && program.atk) || 0);
    const defenseBonus = entity => entity.int;
    const programActCost = program => (program && typeof program.actcost === "number" ? program.actcost : PROGRAM_ACT_COST);

    const actionActCost = (action, entity) =>
        action.actcost === "all" ? entity.act : typeof action.actcost === "number" ? action.actcost : ACTION_ACT_COST;

    // ---------- movement ----------
    // breadth first search over the connections (they work both ways). -> [floorId, ...] from..to, or null
    function findPath(world, from, to) {
        const prev = new Map([[from, null]]);
        const queue = [from];
        for (let i = 0; i < queue.length; i++) {
            const cur = queue[i];
            if (cur === to) break;
            for (const c of world.worldmap.connections) {
                const next = c.from === cur ? c.to : c.to === cur ? c.from : null;
                if (next === null || prev.has(next)) continue;
                prev.set(next, cur);
                queue.push(next);
            }
        }
        if (!prev.has(to)) return null;
        const path = [];
        for (let at = to; at !== null; at = prev.get(at)) path.unshift(at);
        return path;
    }

    const connectionBetween = (world, a, b) =>
        world.worldmap.connections.find(c => (c.from === a && c.to === b) || (c.from === b && c.to === a));

    function reveal(world, entity, floorId) {
        TeamHandler.seeFloor(world, entity, floorId);        // who is here now
        TeamHandler.discoverAround(world, entity, floorId);  // the floors next to it (just the floors)
    }

    function move(world, entity, origin, destination) {
        const path = findPath(world, origin, destination);
        if (!path) return { ok: false, moved: false, position: origin, events: [], reason: "NO PATH" };

        const team = world.teams["team_" + entity.team];
        const events = [];
        let at = origin;
        const hookCtx = Object.assign(Hooks.context(world, events, origin), { self: entity }); // for the backdoor roll's onpreroll hooks

        for (let i = 1; i < path.length; i++) {
            const conn = connectionBetween(world, path[i - 1], path[i]);

            if (conn.dv > 0 && !team.firewalls_passed.includes(conn.id)) {
                if (!(entity.act >= FIREWALL_ACT_COST)) break; // out of ACT: can't try it
                entity.act -= FIREWALL_ACT_COST;

                const { roll, bonus, score } = ActionEffects.check(hookCtx, "backdoor"); // 1d10 + interface + bonus
                const passed = score > conn.dv;
                events.push({ type: "firewall", ueid: entity.ueid, connection: conn.id, from: path[i - 1], to: path[i], roll, int: entity.int, bonus, dv: conn.dv, passed, act: entity.act });
                if (!passed) break;
                team.firewalls_passed.push(conn.id);
            }

            EntityHandler.place(world, entity.ueid, at, path[i]);
            events.push({ type: "move", ueid: entity.ueid, from: at, to: path[i] });
            at = path[i];
            reveal(world, entity, at);
            if (CombatHandler.hostilesOn(world, entity, at)) break; // met another team: the move stops here
        }

        return { ok: true, moved: at !== origin, position: at, events };
    }

    return { actFor, startTurn, turnLoop, move, findPath, attackBonus, defenseBonus, programActCost, actionActCost, FIREWALL_ACT_COST, PROGRAM_ACT_COST, ACTION_ACT_COST };
})();
