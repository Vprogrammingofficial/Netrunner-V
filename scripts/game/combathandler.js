// combathandler.js - combat detection. HOST SIDE ONLY.
//
//   world.combats = { floor_<id>: { members: [ueid, ...] }, ... }   one entry per floor with an active combat
//
// A combat exists on a floor while entities of two or more different teams are on it. Everyone alive on the floor is a
// member (an entity that moves onto a floor with a combat joins it). Nothing here starts or ends a combat by itself:
// call refresh() whenever the entities on a floor change (something moved in or out, something died).
//
//   CombatHandler.refresh(world, floorId)        re-detect one floor -> events[]
//   CombatHandler.refreshAll(world)              re-detect every floor -> events[]
//   CombatHandler.hostilesOn(world, entity, floorId)  is an entity of another team on that floor? (movement stops there)
//   CombatHandler.combatOf(world, ueid)          -> { floor, members } for the combat the entity is in, or null
//   CombatHandler.check(world, entity)           what an entity does at the start of its turn / act: re-detect its floor
//                                                and answer whether it is in combat
//
// events: { type: "combat_start", floor, members } | { type: "combat_join", floor, ueid }
//         { type: "combat_leave", floor, ueid }     | { type: "combat_end", floor }
// An entity with a numeric chp of 0 or less counts as dead and is ignored.

const CombatHandler = (() => {
    const keyOf = floorId => "floor_" + floorId;
    const alive = e => !e.dead && !(typeof e.chp === "number" && e.chp <= 0);

    function entitiesOn(world, floorId) {
        const floor = world.worldmap.floors.find(f => f.id === floorId);
        if (!floor) return [];
        return floor.entities.map(id => world.entitieslist.find(e => e.ueid === id)).filter(e => e && alive(e));
    }

    function hostilesOn(world, entity, floorId) {
        return entitiesOn(world, floorId).some(o => o.ueid !== entity.ueid && o.team !== entity.team);
    }

    function refresh(world, floorId) {
        const events = [];
        const key = keyOf(floorId);
        const here = entitiesOn(world, floorId);
        const old = world.combats[key];

        if (new Set(here.map(e => e.team)).size < 2) { // not enough teams: no combat here (any old one is over)
            if (old) {
                delete world.combats[key];
                events.push({ type: "combat_end", floor: floorId });
            }
            return events;
        }

        const members = here.map(e => e.ueid);
        if (!old) {
            events.push({ type: "combat_start", floor: floorId, members: [...members] });
        } else {
            for (const id of members) if (!old.members.includes(id)) events.push({ type: "combat_join", floor: floorId, ueid: id });
            for (const id of old.members) if (!members.includes(id)) events.push({ type: "combat_leave", floor: floorId, ueid: id });
        }
        world.combats[key] = { members };
        return events;
    }

    function refreshAll(world) {
        return world.worldmap.floors.flatMap(f => refresh(world, f.id));
    }

    function combatOf(world, ueid) {
        for (const [key, c] of Object.entries(world.combats)) {
            if (c.members.includes(ueid)) return { floor: parseInt(key.slice("floor_".length)), members: [...c.members] };
        }
        return null;
    }

    function check(world, entity) {
        const floor = EntityHandler.floorOf(world, entity.ueid);
        if (floor) refresh(world, floor.id);
        return !!combatOf(world, entity.ueid);
    }

    return { refresh, refreshAll, hostilesOn, combatOf, check };
})();
