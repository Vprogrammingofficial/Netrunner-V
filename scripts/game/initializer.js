// initializer.js - run by the host. Splits a level into the things World holds.
//
//   Initializer.run({ level, players: [{ puid, char }] }) -> { entitieslist, objectslist, worldmap, teams, nextUpid }
//
// entitieslist: netrunners and black ice. Every entity gets a ueid (increasing integer), a team, a current hp (chp) and an
//   empty status section (see statushandler.js).
//   type "n" = netrunner (players included): also int (interface), act / actmax (this turn's ACT, see NetrunnerHandler),
//     programs and knownworld. knownworld: floor ids only, starting with the
//     floor the netrunner is on plus every floor directly connected to it. Players also have a puid.
//     programs: { upid: { source } } with one entry per installed program (hardware isn't a program). upid is the program's
//     unique id (world.nextUpid counts them) and source is its id in a content pack. Attackers add used: false and
//     destroyed: false. Boosters and defenders add active, used, destroyed and hp (current hp, starts at the program's hp).
//     team comes from the netrunner's own data (char.team).
//   type "b" = black ice: ref is its id in its content pack, so its stats are never saved here.
//     team is always 0 (team 0 = the network owner's team).
// objectslist: cores, files and control nodes. Every object gets a uoid (its own increasing integer, separate from ueids).
//   { uoid, type: "core" }                    cores have no dv
//   { uoid, type: "file"|"control", name, dv }
//   A floor with core: true gets a core object.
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
            return { ueid, type: "n", team, ...rest, int: rest.char.interface, chp: rest.char.chp, act: 0, actmax: 0, status: {}, programs: {}, knownworld: [] };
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
            if (!teams[key]) teams[key] = { members: [], firewalls_passed: [] };
            teams[key].members.push(e.ueid);
        }
        if (teams.team_0) teams.team_0.firewalls_passed = connections.filter(c => c.dv > 0).map(c => c.id);
        return teams;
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
        const worldmap = { ...clone(data), floors };

        const entrance = floors.find(f => f.id === 0);
        for (const p of players) {
            const char = typeof LEState !== "undefined" ? LEState.cleanChar(p.char) : clone(p.char);
            const e = { ueid: nextUeid++, puid: p.puid, type: "n", team: char.team, int: char.interface, char, chp: char.chp, act: 0, actmax: 0, status: {}, programs: {}, knownworld: [] };
            entitieslist.push(e);
            entrance.entities.push(e.ueid);
        }

        // every program a netrunner has installed gets a unique id (upid) and its source ref
        for (const e of entitieslist) {
            if (e.type !== "n") continue;
            for (const id of e.char.installed || []) {
                const def = typeof Content !== "undefined" ? Content.get("programs", id) : undefined;
                if (!def || def.always || def.type === "black_ice") continue; // hardware ids aren't programs, zap isn't installed
                if (def.type === "attacker") e.programs[nextUpid++] = { source: id, used: false, destroyed: false };
                else if (def.type === "booster" || def.type === "defender") e.programs[nextUpid++] = { source: id, active: false, used: false, destroyed: false, hp: def.hp };
                else e.programs[nextUpid++] = { source: id };
            }
        }

        for (const e of entitieslist) {
            if (!e.knownworld) continue;
            const start = floors.find(f => f.entities.includes(e.ueid)).id;
            const known = new Set([start]);
            for (const c of worldmap.connections) {
                if (c.from === start) known.add(c.to);
                if (c.to === start) known.add(c.from);
            }
            e.knownworld = [...known];
        }

        return { entitieslist, objectslist, worldmap, teams: buildTeams(entitieslist, worldmap.connections), nextUpid };
    }

    return { run };
})();
