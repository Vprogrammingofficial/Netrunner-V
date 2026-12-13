// teamhandler.js - what a team knows and holds. HOST SIDE ONLY.
//
// A team (world.teams["team_<n>"]) keeps, besides members:
//   firewalls_passed   connection ids the team has got through (netrunnerhandler.js)
//   files_found        uoids of hidden files the team has found with eye dee
//   nodes_controlled   uoids of control nodes the team controls (several teams CAN control the same node)
//   inventory          uoids of the files (and future objects) copied to the team's deck
//   viruses            [{ core: uoid, roll }] the cores the team has infected, with the best plant roll against each
//   knownworld         what the team knows of the net, shared by every member (the fog of war):
//                        { floors: [floorId...],          the floors discovered (arriving on a floor reveals the floors next to it)
//                          entities: { ueid: floorId } }  where each entity was LAST SEEN. Only floors a netrunner of the team is on
//                                                         are live; the rest show these old positions, darkened by the UI.
//                      An entity's position is updated (seeFloor) while a teammate stands on its floor (GameCore keeps that in
//                      sync), on every floor a teammate travels through, and on every floor a pathfind searches. Floors next to
//                      one are discovered but their entities are NOT updated. Objects don't work this way (see GameCore.viewFor).
// Older saved worlds may lack the newer lists: TeamHandler.of adds them.
//
// A file is HIDDEN to a team while it has a dv and the team hasn't found it. Files with no dv are always visible.
// Team 0 (the network owner) is never hidden anything.
//
//   TeamHandler.of(world, entity)                 -> the entity's team object (lists guaranteed), or null
//   TeamHandler.isHidden(world, entity, object)   -> true if the object is a hidden file for the entity's team
//   TeamHandler.findFile(world, entity, uoid)     -> true if newly found
//   TeamHandler.controls(world, entity, uoid)     -> does the team control this node
//   TeamHandler.controlNode(world, entity, uoid)  -> true if newly controlled
//   TeamHandler.hasCopy(world, entity, uoid)      -> is it in the team's inventory
//   TeamHandler.copy(world, entity, uoid)         -> true if newly added to the inventory
//   TeamHandler.plantVirus(world, entity, core, roll) -> true if the team's virus on that core is new or the roll is higher (it keeps the best roll)
//   TeamHandler.hasVirus(world, entity, core)     -> has the entity's team a virus on this core
//   TeamHandler.virusCount(world, core)           -> how many teams have a virus on this core
//   TeamHandler.destroyViruses(world, core, score) -> number destroyed: every team's virus on the core whose roll is below score
//   TeamHandler.knowledge(world, entity)          -> the team's knownworld { floors, entities } (old per-netrunner knownworld lists are merged in)
//   TeamHandler.knows(world, entity, floorId)     -> is the floor discovered
//   TeamHandler.discover(world, entity, floorIds) add floors to the team's knownworld, returns how many were new
//   TeamHandler.discoverAround(world, entity, floorId)  discover the floors connected to a floor (not their entities)
//   TeamHandler.seeFloor(world, entity, floorId)  discover the floor and record exactly who is on it now (and forget the entities
//                                                 that were last seen there and are not any more)
//   TeamHandler.liveFloors(world, teamNumber)     -> Set of floor ids with a living netrunner of the team on them
//   TeamHandler.sync(world)                       seeFloor every live floor of every team: call after anything that moves entities

const TeamHandler = (() => {
    const LISTS = ["firewalls_passed", "files_found", "nodes_controlled", "inventory", "viruses"];

    function ensureTeam(world, t) {
        for (const k of LISTS) if (!Array.isArray(t[k])) t[k] = [];
        if (!t.knownworld) { // older worlds kept knownworld (floor ids) on every netrunner: merge them into the team's
            t.knownworld = { floors: [], entities: {} };
            for (const e of world.entitieslist || []) {
                if (!Array.isArray(e.knownworld) || !t.members || !t.members.includes(e.ueid)) continue;
                for (const f of e.knownworld) if (!t.knownworld.floors.includes(f)) t.knownworld.floors.push(f);
                delete e.knownworld;
            }
        }
        if (!Array.isArray(t.knownworld.floors)) t.knownworld.floors = [];
        if (!t.knownworld.entities) t.knownworld.entities = {};
        return t;
    }

    function of(world, entity) {
        const t = entity && world.teams["team_" + entity.team];
        return t ? ensureTeam(world, t) : null;
    }

    // ---------- fog of war ----------
    const knowledge = (world, entity) => { const t = of(world, entity); return t ? t.knownworld : null; };
    const knows = (world, entity, floorId) => { const k = knowledge(world, entity); return !!k && k.floors.includes(floorId); };

    function discover(world, entity, floorIds) {
        const k = knowledge(world, entity);
        if (!k) return 0;
        let n = 0;
        for (const id of floorIds) if (!k.floors.includes(id)) { k.floors.push(id); n++; }
        return n;
    }

    function discoverAround(world, entity, floorId) {
        const next = [];
        for (const c of world.worldmap.connections) {
            const other = c.from === floorId ? c.to : c.to === floorId ? c.from : null;
            if (other !== null) next.push(other);
        }
        return discover(world, entity, next);
    }

    function seeFloor(world, entity, floorId) {
        const k = knowledge(world, entity);
        const floor = world.worldmap.floors.find(f => f.id === floorId);
        if (!k || !floor) return;
        discover(world, entity, [floorId]);
        const here = floor.entities.filter(id => { const e = world.entitieslist.find(x => x.ueid === id); return e && !e.dead; });
        for (const id of here) k.entities[id] = floorId;
        for (const [id, at] of Object.entries(k.entities)) if (at === floorId && !here.includes(Number(id))) delete k.entities[id];
    }

    function liveFloors(world, team) {
        const live = new Set();
        for (const f of world.worldmap.floors) {
            for (const id of f.entities) {
                const e = world.entitieslist.find(x => x.ueid === id);
                if (e && e.type === "n" && e.team === team && !e.dead) { live.add(f.id); break; }
            }
        }
        return live;
    }

    function sync(world) {
        for (const key of Object.keys(world.teams)) {
            const team = Number(key.slice(5));
            const rep = world.entitieslist.find(e => e.team === team); // any entity of the team, to reach its record
            if (!rep) continue;
            for (const id of liveFloors(world, team)) seeFloor(world, rep, id);
        }
    }

    function isHidden(world, entity, obj) {
        if (!obj || obj.type !== "file" || !(obj.dv > 0) || entity.team === 0) return false;
        const t = of(world, entity);
        return !t || !t.files_found.includes(obj.uoid);
    }

    function add(world, entity, list, uoid) {
        const t = of(world, entity);
        if (!t || t[list].includes(uoid)) return false;
        t[list].push(uoid);
        return true;
    }

    const has = (world, entity, list, uoid) => { const t = of(world, entity); return !!t && t[list].includes(uoid); };

    function plantVirus(world, entity, core, roll) {
        const t = of(world, entity);
        if (!t) return false;
        const v = t.viruses.find(x => x.core === core);
        if (!v) { t.viruses.push({ core, roll }); return true; }
        if (roll > v.roll) { v.roll = roll; return true; }
        return false;
    }

    const hasVirus = (world, entity, core) => { const t = of(world, entity); return !!t && t.viruses.some(v => v.core === core); };

    const virusCount = (world, core) =>
        Object.values(world.teams).filter(t => Array.isArray(t.viruses) && t.viruses.some(v => v.core === core)).length;

    function destroyViruses(world, core, score) {
        let n = 0;
        for (const t of Object.values(world.teams)) {
            if (!Array.isArray(t.viruses)) continue;
            const keep = t.viruses.filter(v => !(v.core === core && v.roll < score));
            n += t.viruses.length - keep.length;
            t.viruses = keep;
        }
        return n;
    }

    return {
        of,
        knowledge, knows, discover, discoverAround, seeFloor, liveFloors, sync,
        plantVirus,
        hasVirus,
        virusCount,
        destroyViruses,
        isHidden,
        findFile: (w, e, uoid) => add(w, e, "files_found", uoid),
        controls: (w, e, uoid) => has(w, e, "nodes_controlled", uoid),
        controlNode: (w, e, uoid) => add(w, e, "nodes_controlled", uoid),
        hasCopy: (w, e, uoid) => has(w, e, "inventory", uoid),
        copy: (w, e, uoid) => add(w, e, "inventory", uoid),
    };
})();
