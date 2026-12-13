// jackouthandler.js - jacking out (leaving the net alive) and the net resetting once nobody is left. HOST SIDE ONLY.
// Load after actioneffects.js and attackhandler.js.
//
// A JACKOUT takes a netrunner off the map and ends its turn. entity.jackedout = { unsafe, back } while it is out.
//   SAFE    the entity is not in combat.
//   UNSAFE  the entity is in combat, or an effect forced it (ctx.jackout in hooks). The netrunner is TRACED back to its spawn: the
//           shortest path from its floor to entity.spawn is walked on paper and every living enemy black ice on any floor of it
//           (its own floor and the spawn floor included) is logged. Each logged ice then hits it automatically (an autohit attack
//           from where the ice stands, no combat needed). That can kill it. If it lives, it is off the net.
// The jack out ACTION (act_jackout, always the last action) does one or the other depending on the combat.
//
// Coming back (turnStart, called by GameCore.runTurns when the entity's turn comes up):
//   a PLAYER whose jackedout.back is true (they pressed JACK IN, GameCore.execute "jackin") appears on their spawn floor and plays on;
//   an NPC that jacked out UNSAFELY appears on its spawn floor with 1 ACT less, but only above 25% of its max hp, otherwise it stays out;
//   everyone else just misses the turn (a safe NPC jackout is for good).
//
// After ANY jackout (and not only here: reapDeaths does the check) the net may RESET: with no netrunner of any team (team 0's too) left on it,
//   every black ice goes back to full hp with no statuses, native ice to the floor it started on (entity.home, dead ones come back),
//   summoned ice disappear (their programs are free again). The black ice queue is fixed up and combats re-checked.
//
//   JackoutHandler.jackout(world, entity, events)   safe or unsafe by the combat
//   JackoutHandler.safe / unsafe(world, entity, events) -> true if it happened
//   JackoutHandler.jackIn(entity)                   the player's request -> true if there was one to make
//   JackoutHandler.turnStart(world, entity, events) -> true if the entity misses its turn (still out)
//   JackoutHandler.checkReset(world, turn)          -> events
//
// events: { type: "jackout", ueid, unsafe, floor }   { type: "trace", ueid, path, ice: [ueids], floor }   { type: "jackin", ueid, floor }
//         { type: "net_reset" }    (the trace hits are "attack" events with ambush: true, trace: true)

const JackoutHandler = (() => {
    const content = (coll, id) => (typeof Content !== "undefined" ? Content.get(coll, id) : undefined);
    const floorById = (world, id) => world.worldmap.floors.find(f => f.id === id);
    const maxHp = e => (e.char && typeof e.char.chp === "number" ? e.char.chp : e.chp);
    const iceHp = ref => { const d = content("programs", ref); return d && typeof d.hp === "number" ? d.hp : 1; };

    function takeOff(world, entity, unsafe, events) {
        const floor = EntityHandler.floorOf(world, entity.ueid);
        if (floor) floor.entities = floor.entities.filter(id => id !== entity.ueid);
        entity.jackedout = { unsafe, back: false };
        entity.act = 0; // ends its turn
        delete entity.sliding;
        events.push({ type: "jackout", ueid: entity.ueid, unsafe, floor: floor ? floor.id : null });
        if (floor) events.push(...CombatHandler.refresh(world, floor.id)); // it has left whatever combat it was in
        world.resetCheck = true; // GameCore.reapDeaths: has the net emptied?
    }

    function safe(world, entity, events = []) {
        if (!entity || entity.dead || entity.jackedout || !EntityHandler.floorOf(world, entity.ueid)) return false;
        takeOff(world, entity, false, events);
        return true;
    }

    function unsafe(world, entity, events = []) {
        const from = entity && !entity.dead && !entity.jackedout ? EntityHandler.floorOf(world, entity.ueid) : null;
        if (!from) return false;

        const path = (entity.spawn !== undefined && NetrunnerHandler.findPath(world, from.id, entity.spawn)) || [from.id];
        const ice = [];
        for (const id of path) {
            const f = floorById(world, id);
            for (const ueid of f ? f.entities : []) {
                const b = world.entitieslist.find(e => e.ueid === ueid);
                if (b && b.type === "b" && !b.dead && b.team !== entity.team && !ice.includes(b)) ice.push(b);
            }
        }
        events.push({ type: "trace", ueid: entity.ueid, path, ice: ice.map(b => b.ueid), floor: from.id });

        for (const b of ice) {
            if (entity.chp <= 0) break; // it is down: GameCore.reapDeaths takes it from here
            events.push(...AttackHandler.attack(world, b.ueid, b.ref, entity.ueid, undefined, undefined, { autohit: true, remote: true, trace: true }).events);
        }
        entity.act = 0;
        if (entity.chp > 0) takeOff(world, entity, true, events); // survived: out of the net
        return true;
    }

    const jackout = (world, entity, events = []) =>
        CombatHandler.check(world, entity) ? unsafe(world, entity, events) : safe(world, entity, events);

    function jackIn(entity) {
        if (!entity || entity.dead || !entity.jackedout || entity.jackedout.back) return false;
        entity.jackedout.back = true;
        return true;
    }

    function turnStart(world, entity, events) {
        const j = entity.jackedout;
        if (!j || entity.dead) return false;
        const player = entity.puid !== undefined;
        const back = player ? j.back : j.unsafe && entity.chp > maxHp(entity) * 0.25;
        if (!back) return true; // stays out
        const spawn = floorById(world, entity.spawn) || floorById(world, 0);
        spawn.entities.push(entity.ueid);
        delete entity.jackedout;
        if (!player) entity.actPenalty = 1; // NetrunnerHandler.startTurn: 1 ACT less
        events.push({ type: "jackin", ueid: entity.ueid, floor: spawn.id }, ...CombatHandler.refresh(world, spawn.id));
        return false;
    }

    function checkReset(world, turn) {
        const active = world.entitieslist.some(e => e.type === "n" && !e.dead && !e.jackedout && EntityHandler.floorOf(world, e.ueid)); // any team's
        if (active) return [];

        const events = [{ type: "net_reset" }];
        for (const ice of world.entitieslist) {
            if (ice.type !== "b") continue;
            const at = EntityHandler.floorOf(world, ice.ueid);
            if (ice.summoner) { // summoned ice disappear and their program is free again
                if (at) at.entities = at.entities.filter(id => id !== ice.ueid);
                const runner = world.entitieslist.find(x => x.ueid === ice.summoner.ueid);
                const inst = runner && runner.programs && runner.programs[ice.summoner.upid];
                if (inst && !inst.destroyed) inst.used = false;
            } else if (ice.home !== undefined) { // native ice: full hp, back where it started
                const home = floorById(world, ice.home);
                if (at && home && at.id !== home.id) at.entities = at.entities.filter(id => id !== ice.ueid);
                if (home && !home.entities.includes(ice.ueid)) home.entities.push(ice.ueid);
            } else if (ice.dead) continue; // nowhere to put it back
            ice.dead = false;
            ice.chp = iceHp(ice.ref);
            ice.status = {};
        }
        events.push(...CombatHandler.refreshAll(world));

        // the black ice queue: out with the ones that are gone, in with the ones that are back (keeping the place in a round)
        const q = turn.queues.b, keep = [];
        let index = turn.index;
        q.forEach((id, i) => {
            const b = world.entitieslist.find(e => e.ueid === id);
            if (b && !b.dead && EntityHandler.floorOf(world, id)) keep.push(id);
            else if (turn.phase === "b" && i < turn.index) index--;
        });
        for (const b of world.entitieslist) {
            if (b.type === "b" && !b.dead && EntityHandler.floorOf(world, b.ueid) && !keep.includes(b.ueid)) keep.push(b.ueid);
        }
        turn.queues.b = keep;
        if (turn.phase === "b") turn.index = Math.max(0, index);
        return events;
    }

    ActionHandler.registerEffect("jackout", ctx => { jackout(ctx.world, ctx.self, ctx.events); });

    return { jackout, safe, unsafe, jackIn, turnStart, checkReset };
})();
