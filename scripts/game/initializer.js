// initializer.js - run by the host. Splits a level into the things World holds.
//
//   Initializer.run({ level, players: [{ puid, char }] }) -> { entitieslist, objectslist, worldmap, teams, nextUpid }
//
// entitieslist: netrunners and black ice. Every entity gets a ueid (increasing integer), a team, a current hp (chp) and an
//   empty status section (see statushandler.js).
//   type "n" = netrunner (players included): also int (interface), act / actmax (this turn's ACT, see NetrunnerHandler),
//     programs. Players also have a puid. (What a netrunner knows of the net is its TEAM's knownworld, see teamhandler.js:
//     it starts with the floors the team's netrunners are on, the floors directly connected to them, and who is on those floors.)
//     programs: { upid: { source } } with one entry per installed program (hardware isn't a program). upid is the program's
//     unique id (world.nextUpid counts them) and source is its id in a content pack. Attackers add used: false and
//     destroyed: false. Boosters and defenders add active, used, destroyed and hp (current hp, starts at the program's hp).
//     team comes from the netrunner's own data (char.team).
//   type "b" = black ice: ref is its id in its content pack, so its stats are never saved here.
//     team is always 0 (team 0 = the network owner's team).
// objectslist: cores, files and control nodes. Every object gets a uoid (its own increasing integer, separate from ueids).
//   { uoid, type: "core" }                    cores have no dv
//   { uoid, type: "file"|"control", name, dv }
//   A floor with core: true gets a core object. A net with no core at all gets one on the floor the most connections away from the
//   entrance (the lowest id on a tie).
//   Teams also start with viruses: [] (see teamhandler.js).
// A black ice program on a netrunner's deck is a summoner: it becomes a program entry { source, used, destroyed, ice: ueid } and a
// black ice entity of the netrunner's team (summoner: { ueid, upid }) that is on no floor until summoned (summonhandler.js).
// worldmap: the level with each floor's contents replaced by two lists: entities (ueids) and objects (uoids).
//   The floor's core flag is dropped (the core is an object now). Everything else is kept.
// teams: built last by walking the entities list. Every team number seen gets a team, in order of first appearance:
//   { team_0: { members: [ueid, ...], firewalls_passed: [...] }, team_1: { members: [...], firewalls_passed: [] }, ... }
//   firewalls_passed holds connection ids. Team 0 (if it exists) starts with every connection that has a dv.
// Players always start on floor 0 (the entrance).

const Initializer = (() => {
    const clone = v => JSON.parse(JSON.stringify(v));

    function iceHp(ref) {
        const def = typeof Content !== "undefined" ? Content.get("programs", ref) : null;
        return def ? def.hp : null;
    }

    // team goes directly under type. Returns null for anything that isn't an entity.
    function makeEntity(ueid, item) {
        if (item.type === "netrunner") {
            const { type, ...rest } = clone(item);
            const team = Number.isInteger(rest.char && rest.char.team) ? rest.char.team : 0;
            return { ueid, type: "n", team, ...rest, int: rest.char.interface, chp: rest.char.chp, act: 0, actmax: 0, status: {}, programs: {} };
        }
        if (item.type === "ice") return { ueid, type: "b", team: 0, ref: item.id, chp: iceHp(item.id), status: {} };
        return null;
    }

    function makeObject(uoid, item) {
        if (item.type === "core") return { uoid, type: "core" };
        if (item.type === "file" || item.type === "control") return { uoid, type: item.type, name: item.name, dv: item.dv };
        return null;
    }

    // go down the entities list; every team number not seen yet becomes a new team, and each entity joins its team
    function buildTeams(entitieslist, connections) {
        const teams = {};
        for (const e of entitieslist) {
            const key = "team_" + e.team;
            if (!teams[key]) teams[key] = newTeam();
            teams[key].members.push(e.ueid);
        }
        if (teams.team_0) teams.team_0.firewalls_passed = connections.filter(c => c.dv > 0).map(c => c.id);
        return teams;
    }

    // the floor the most connections away from the entrance (floor 0): the lowest id on a tie. null if there is nowhere to go.
    function furthestFloor(floors, connections) {
        const dist = new Map([[0, 0]]);
        const queue = [0];
        for (let i = 0; i < queue.length; i++) {
            for (const c of connections) {
                const next = c.from === queue[i] ? c.to : c.to === queue[i] ? c.from : null;
                if (next === null || dist.has(next)) continue;
                dist.set(next, dist.get(queue[i]) + 1);
                queue.push(next);
            }
        }
        let best = null;
        for (const f of floors) {
            const d = dist.get(f.id);
            if (d > 0 && (best === null || d > dist.get(best.id) || (d === dist.get(best.id) && f.id < best.id))) best = f;
        }
        return best;
    }

    const newTeam = () => ({ members: [], firewalls_passed: [], files_found: [], nodes_controlled: [], inventory: [], viruses: [] });

    // the programs a netrunner has installed: each gets a unique id (upid) from ctr.upid and its own state. A black ice program is a
    // summoner: it becomes a program entry AND a black ice of the netrunner's team (pushed to `summoned`) that waits off the map.
    function equip(e, ctr, summoned) {
        for (const id of e.char.installed || []) {
            const def = typeof Content !== "undefined" ? Content.get("programs", id) : undefined;
            if (!def || def.always) continue; // hardware ids aren't programs, zap isn't installed
            if (def.type === "black_ice") {
                const upid = ctr.upid++;
                const ice = { ueid: ctr.ueid++, type: "b", team: e.team, ref: id, chp: def.hp, status: {}, summoner: { ueid: e.ueid, upid: String(upid) } };
                summoned.push(ice);
                e.programs[upid] = { source: id, used: false, destroyed: false, ice: ice.ueid };
                continue;
            }
            if (def.type === "attacker") e.programs[ctr.upid++] = { source: id, used: false, destroyed: false };
            else if (def.type === "booster" || def.type === "defender") e.programs[ctr.upid++] = { source: id, active: false, used: false, destroyed: false, hp: def.hp };
            else e.programs[ctr.upid++] = { source: id };
        }
    }

    // a player joining a world that is already running: a new netrunner on the entrance floor, in its team (a new team if need be).
    // The caller adds it to the turn queue (AutoHost.addPlayer). -> the entity
    function addPlayer(world, { puid, char: raw }) {
        const char = typeof LEState !== "undefined" ? LEState.cleanChar(raw) : clone(raw);
        const top = world.entitieslist.reduce((m, e) => Math.max(m, e.ueid), 0);
        const e = { ueid: top + 1, puid, type: "n", team: char.team, int: char.interface, char, chp: char.chp, act: 0, actmax: 0, status: {}, programs: {}, spawn: 0 };

        let upid = world.nextUpid || 1;
        for (const x of world.entitieslist) for (const k of Object.keys(x.programs || {})) upid = Math.max(upid, Number(k) + 1);
        const ctr = { ueid: e.ueid + 1, upid };
        const summoned = [];
        equip(e, ctr, summoned);
        world.nextUpid = ctr.upid;

        world.entitieslist.push(e, ...summoned);
        world.worldmap.floors.find(f => f.id === 0).entities.push(e.ueid);
        const team = world.teams["team_" + e.team] || (world.teams["team_" + e.team] = newTeam());
        team.members.push(e.ueid, ...summoned.map(i => i.ueid));
        TeamHandler.discover(world, e, [0]);
        TeamHandler.discoverAround(world, e, 0);
        TeamHandler.sync(world);
        return e;
    }

    function run({ level, players = [] }) {
        const data = level && level.data ? level.data : level;
        if (!data || !Array.isArray(data.floors)) throw new Error("NO LEVEL");

        let nextUeid = 1;
        let nextUoid = 1;
        let nextUpid = 1; // program ids, one counter for every netrunner
        const entitieslist = [];
        const objectslist = [];

        const floors = data.floors.map(f => {
            const { contents, core, ...rest } = clone(f);
            const entities = [];
            const objects = [];

            for (const item of contents) {
                const o = makeObject(nextUoid, item);
                if (o) { nextUoid++; objectslist.push(o); objects.push(o.uoid); continue; }
                const e = makeEntity(nextUeid, item);
                if (e) { nextUeid++; entitieslist.push(e); entities.push(e.ueid); }
            }
            if (core) {
                const o = makeObject(nextUoid++, { type: "core" });
                objectslist.push(o);
                objects.push(o.uoid);
            }
            return { ...rest, entities, objects };
        });

        // a net with no core gets one on the floor furthest from the entrance
        if (!objectslist.some(o => o.type === "core")) {
            const far = furthestFloor(floors, data.connections || []);
            if (far) {
                const o = makeObject(nextUoid++, { type: "core" });
                objectslist.push(o);
                far.objects.push(o.uoid);
            }
        }
        const worldmap = { ...clone(data), floors };

        const entrance = floors.find(f => f.id === 0);
        for (const p of players) {
            const char = typeof LEState !== "undefined" ? LEState.cleanChar(p.char) : clone(p.char);
            const e = { ueid: nextUeid++, puid: p.puid, type: "n", team: char.team, int: char.interface, char, chp: char.chp, act: 0, actmax: 0, status: {}, programs: {} };
            entitieslist.push(e);
            entrance.entities.push(e.ueid);
        }

        // every program a netrunner has installed gets a unique id (upid) and its source ref
        const summoned = [];
        const ctr = { ueid: nextUeid, upid: nextUpid };
        for (const e of entitieslist) if (e.type === "n") equip(e, ctr, summoned);
        nextUpid = ctr.upid;

        entitieslist.push(...summoned); // on no floor yet, see summonhandler.js

        const world = { entitieslist, objectslist, worldmap, teams: buildTeams(entitieslist, worldmap.connections), nextUpid };

        // native black ice remember where they started (the net resets them there, see jackouthandler.js)
        for (const e of entitieslist) {
            if (e.type !== "b" || e.summoner) continue;
            const f = floors.find(x => x.entities.includes(e.ueid));
            if (f) e.home = f.id;
        }

        // the team's knownworld: the floors its netrunners stand on and the floors next to them, and who is on the floors they stand on
        for (const e of entitieslist) {
            if (e.type !== "n") continue;
            const start = floors.find(f => f.entities.includes(e.ueid)).id;
            e.spawn = start; // where it started: an attacker AI goes back there when it is done
            TeamHandler.discover(world, e, [start]);
            TeamHandler.discoverAround(world, e, start);
            if (e.team === 0) TeamHandler.discover(world, e, floors.map(f => f.id)); // the net's owners know every floor
        }
        TeamHandler.sync(world);

        return world;
    }

    return { run, addPlayer };
})();
