// summonhandler.js - summoner programs: a black ice program on a netrunner's deck. HOST SIDE ONLY.
//
// At game start (initializer.js) every black ice program a netrunner has installed becomes TWO linked things:
//   the program   entity.programs[upid] = { source, used, destroyed, ice: <ueid> }
//   a black ice   { ueid, type: "b", team: <the netrunner's team>, ref: <program id>, chp, status: {}, summoner: { ueid, upid } }
//                 waiting off the map (on no floor, in no queue) until it is summoned
//
//   Activating the program (ProgramHandler.activate, costs ACT like any program): the ice is placed on the floor the netrunner
//   is on and joins the combat there if there is one. GameCore puts it at the END of the black ice queue. The program is
//   `used` for as long as the ice is alive, and the UI shows it as active (like a used attacker). It never has `active`, so it
//   is not a booster/defender: nothing can target it and its hooks are the ice's, not the netrunner's.
//   The program's hp in the player's view is the ice's current hp (decorate).
//   Deactivating it (free, ProgramHandler.deactivate) kills the ice at once.
//   The ice dying (hp 0, reaped by GameCore.reapDeaths) frees the program: it can be activated again, which brings the same
//   ice back at full hp with no statuses.
//   A DESTRUCTION event (not hp running out):
//     - on the program (ProgramHandler.destroy / ctx.destroyprogram): the ice is killed and the program is destroyed for good
//     - on the ice (SummonHandler.destroy / ctx.destroy): the same, through its program
//
//   SummonHandler.summon(world, runner, upid, inst)  -> events[]  put the ice on the runner's floor (the activation)
//   SummonHandler.dismiss(world, inst)               kill the ice (sets it to 0 hp, reapDeaths takes it out)
//   SummonHandler.afterDeath(world, ice)             the ice died: free its program unless that was destroyed
//   SummonHandler.destroy(world, entity, events)     a destruction event on any entity -> true if it happened
//   SummonHandler.decorate(world, entity)            the player's own entity for their view, summoner programs with the ice's hp
//   SummonHandler.iceOf(world, inst)                 the ice linked to a program instance (or null)
//
// events: { type: "summon", ueid: <netrunner>, ice, upid, source, floor }  (plus the combat events)

const SummonHandler = (() => {
    const content = (coll, id) => (typeof Content !== "undefined" ? Content.get(coll, id) : undefined);

    const iceOf = (world, inst) => inst && typeof inst.ice === "number"
        ? world.entitieslist.find(e => e.ueid === inst.ice && e.type === "b") || null : null;
    const runnerOf = (world, ice) => ice && ice.summoner ? world.entitieslist.find(e => e.ueid === ice.summoner.ueid) || null : null;
    const instOf = (world, ice) => { const r = runnerOf(world, ice); return r && r.programs ? r.programs[ice.summoner.upid] || null : null; };

    function summon(world, runner, upid, inst) {
        const ice = iceOf(world, inst);
        const def = content("programs", inst.source);
        const floor = EntityHandler.floorOf(world, runner.ueid);
        if (!ice || !def || !floor) return [];
        if (ice.dead) { ice.dead = false; ice.chp = def.hp; ice.status = {}; } // brought back fresh
        const old = EntityHandler.floorOf(world, ice.ueid);
        if (old) old.entities = old.entities.filter(id => id !== ice.ueid);
        floor.entities.push(ice.ueid);
        return [
            { type: "summon", ueid: runner.ueid, ice: ice.ueid, upid: String(upid), source: inst.source, floor: floor.id },
            ...CombatHandler.refresh(world, floor.id), // joins the combat here, or starts one
        ];
    }

    function dismiss(world, inst) {
        const ice = iceOf(world, inst);
        if (ice && !ice.dead) ice.chp = 0; // GameCore.reapDeaths kills it right after the command
    }

    function afterDeath(world, ice) {
        const inst = instOf(world, ice);
        if (inst && !inst.destroyed) inst.used = false; // free to be summoned again
    }

    // a destruction event. A summoned ice takes its program with it; any other entity is simply taken to 0 hp.
    function destroy(world, entity, events = []) {
        if (!entity || entity.dead) return false;
        const inst = instOf(world, entity);
        if (inst) return ProgramHandler.destroy(world, runnerOf(world, entity), entity.summoner.upid, events);
        if (typeof entity.chp === "number") entity.chp = 0;
        return true;
    }

    function decorate(world, entity) {
        if (!entity.programs) return entity;
        const programs = {};
        for (const [upid, inst] of Object.entries(entity.programs)) {
            const ice = iceOf(world, inst);
            programs[upid] = ice ? { ...inst, hp: ice.dead ? 0 : ice.chp } : inst;
        }
        return { ...entity, programs };
    }

    return { summon, dismiss, afterDeath, destroy, decorate, iceOf };
})();
