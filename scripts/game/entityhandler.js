// entityhandler.js - things done to entities, whatever their type. HOST SIDE ONLY.
//
//   EntityHandler.entityMove(world, ueid, origin, destination) -> { ok, moved, position, events[], reason? }
//       origin / destination are floor ids. origin must be the floor the entity is actually on.
//       type "n" (netrunner)  -> NetrunnerHandler.move (shortest path, firewall rolls, reveals floors, stops where it meets
//                                another team)
//       type "b" (black ice)  -> removed from origin and placed in destination. It doesn't care about firewalls
//                                or any other obstruction when moving.
//       Once the entity has stopped moving the combats on the floors it left and arrived on are re-detected
//       (CombatHandler.refresh), so combat starts, is joined or ends.
//   EntityHandler.place(world, ueid, fromId, toId)   takes the entity out of one floor's entities list and puts it in another
//   EntityHandler.floorOf(world, ueid)               -> the floor the entity is on (or undefined)
//   EntityHandler.kill(world, ueid)                  -> events[]  the entity dies: it is marked dead (dead: true, chp 0), taken off
//                                                       the map and out of its combat, but stays in the entities list.
//                                                       (Taking it out of the turn queues is GameCore.reapDeaths' job.)
//
// events: { type: "move", ueid, from, to } for every floor an entity actually enters, { type: "death", ueid, floor }, plus the combat events
//         (combat_start / combat_join / combat_leave / combat_end, see combathandler.js).

const EntityHandler = (() => {
    const fail = reason => ({ ok: false, moved: false, position: null, events: [], reason });

    const floorById = (world, id) => world.worldmap.floors.find(f => f.id === id);
    const floorOf = (world, ueid) => world.worldmap.floors.find(f => f.entities.includes(ueid));

    function place(world, ueid, fromId, toId) {
        const from = floorById(world, fromId);
        const to = floorById(world, toId);
        from.entities = from.entities.filter(id => id !== ueid);
        to.entities.push(ueid);
    }

    function kill(world, ueid) {
        const e = world.entitieslist.find(x => x.ueid === ueid);
        if (!e || e.dead) return [];
        const floor = floorOf(world, ueid);
        e.dead = true;
        if (typeof e.chp === "number") e.chp = 0;
        if (floor) floor.entities = floor.entities.filter(id => id !== ueid);
        const events = [{ type: "death", ueid, floor: floor ? floor.id : null }];
        if (floor) events.push(...CombatHandler.refresh(world, floor.id)); // the combat may be over now
        return events;
    }

    function entityMove(world, ueid, origin, destination) {
        const e = world.entitieslist.find(x => x.ueid === ueid);
        if (!e) return fail("NO SUCH ENTITY");

        const here = floorOf(world, ueid);
        if (!here || here.id !== origin) return fail("ENTITY IS NOT ON ORIGIN");
        if (!floorById(world, destination)) return fail("NO SUCH FLOOR");
        if (origin === destination) return { ok: true, moved: false, position: origin, events: [] };

        let r;
        if (e.type === "n") {
            r = NetrunnerHandler.move(world, e, origin, destination);
        } else if (e.type === "b") {
            place(world, ueid, origin, destination);
            r = { ok: true, moved: true, position: destination, events: [{ type: "move", ueid, from: origin, to: destination }] };
        } else {
            return fail("THIS ENTITY CANNOT MOVE");
        }

        // after moving: the floor it left may have lost its combat, the floor it stopped on may start or gain one
        if (r.ok && r.moved) {
            r.events.push(...CombatHandler.refresh(world, origin), ...CombatHandler.refresh(world, r.position));
            // a netrunner that has walked in on black ice may be ambushed (black ice moving, e.g. following a slide, never ambush)
            if (e.type === "n" && typeof AmbushHandler !== "undefined") r.events.push(...AmbushHandler.run(world, e, r.position));
        }
        return r;
    }

    return { entityMove, place, kill, floorOf };
})();
