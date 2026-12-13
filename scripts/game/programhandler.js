// programhandler.js - boosters and defenders: programs a netrunner switches on and off. HOST SIDE ONLY.
// (Attackers are used through AttackHandler. Summoners, the black ice programs on a deck, are activated and deactivated here too
// but work differently, see summonhandler.js.)
//
//   ProgramHandler.activate(world, ueid, upid)      -> { ok, events[], reason? }
//   ProgramHandler.deactivate(world, ueid, upid)    -> { ok, events[], reason? }   willing deactivation, boosters only
//   ProgramHandler.damage(world, entity, upid, n, events)   takes hp off an active program, returns how much (see below)
//   ProgramHandler.destroy(world, entity, upid, events)     the program is lost for good
//
// A program instance (entity.programs[upid]) of these types holds:
//   { source, active, used, destroyed, hp }       hp = the program's current hp
//   States: inactive (active false), active, destroyed (lost forever, rare).
//
// BOOSTER   can be activated whenever it is the netrunner's turn: costs 1 ACT (program.actcost), sets its hp to the program's max hp,
//           gives the user the program's `status` (a status id in the content item) and runs its onuse hooks.
//           An active booster can be clicked off: free. A booster can't be activated twice in one turn: activating and
//           deactivating both set `used`, and `used` is cleared when the netrunner's turn starts (NetrunnerHandler.startTurn).
// DEFENDER  the same, except it can't be deactivated willingly and `used` never clears: one activation per run.
//
// Deactivation (willing, hp reaching 0, or destruction) takes the program's status off the user again. The status is found by
// the program link kept in its data ({ program: upid }). Running out of hp only DEACTIVATES a program, it isn't destroyed.
// While a program is active its own `game` hooks are active for the user too (see hooks.js).
//
// events: { type: "program_activate" | "program_deactivate" | "program_damage" | "program_destroy", ueid, upid, source, floor, ... }

const ProgramHandler = (() => {
    const reject = reason => ({ ok: false, events: [], reason });
    const SWITCHABLE = ["booster", "defender", "black_ice"]; // black_ice = a summoner

    const content = (coll, id) => (typeof Content !== "undefined" ? Content.get(coll, id) : undefined);
    const floorIdOf = (world, e) => {
        const f = EntityHandler.floorOf(world, e.ueid);
        return f ? f.id : null;
    };

    function find(world, ueid, upid) {
        const e = world.entitieslist.find(x => x.ueid === ueid);
        if (!e || e.dead || e.type !== "n") return null;
        const inst = e.programs && e.programs[upid];
        const def = inst ? content("programs", inst.source) : undefined;
        return inst && def ? { e, inst, def } : null;
    }

    function removeStatuses(world, entity, upid, events) {
        for (const s of StatusHandler.list(entity)) {
            if (s.status.data && s.status.data.program === String(upid)) StatusHandler.remove(world, entity, s.suid, events);
        }
    }

    // the one way a program goes from active to inactive (willing, hp 0, destroyed)
    function switchOff(world, entity, upid, inst, events, reason) {
        inst.active = false;
        inst.used = true; // can't be switched straight back on this turn (defenders: never again)
        removeStatuses(world, entity, upid, events);
        events.push({ type: "program_deactivate", ueid: entity.ueid, upid: String(upid), source: inst.source, reason, floor: floorIdOf(world, entity) });
    }

    function activate(world, ueid, upid) {
        const f = find(world, ueid, upid);
        if (!f) return reject("NO SUCH PROGRAM");
        const { e, inst, def } = f;
        if (!SWITCHABLE.includes(def.type)) return reject("CANNOT BE ACTIVATED");
        if (inst.destroyed) return reject("PROGRAM DESTROYED");
        if (inst.active) return reject("ALREADY ACTIVE");
        if (inst.used) return reject("PROGRAM ALREADY USED");

        const summoner = def.type === "black_ice";
        if (summoner && (!SummonHandler.iceOf(world, inst) || !EntityHandler.floorOf(world, e.ueid))) return reject("CANNOT BE SUMMONED");

        const cost = NetrunnerHandler.programActCost(def);
        if (!(e.act >= cost)) return reject("NOT ENOUGH ACT");
        e.act -= cost;

        if (summoner) { // the ice comes to this floor. The program is just `used` while the ice lives (never `active`).
            inst.used = true;
            const events = [{ type: "program_activate", ueid: e.ueid, upid: String(upid), source: inst.source, cost, floor: floorIdOf(world, e) }];
            events.push(...SummonHandler.summon(world, e, upid, inst));
            return { ok: true, events };
        }

        inst.active = true;
        inst.used = true;
        inst.hp = def.hp; // activating sets it to its max hp

        const events = [{ type: "program_activate", ueid: e.ueid, upid: String(upid), source: inst.source, cost, floor: floorIdOf(world, e) }];
        if (def.status) StatusHandler.add(world, e, def.status, { program: String(upid) }, events);

        const ctx = Object.assign(Hooks.context(world, events, floorIdOf(world, e)), { self: e, used: def, upid: String(upid) });
        Hooks.run("onuse", ctx, Hooks.dedupe([{ def, owner: e, upid }, ...Hooks.sourcesOf(e)]));
        return { ok: true, events };
    }

    function deactivate(world, ueid, upid) {
        const f = find(world, ueid, upid);
        if (!f) return reject("NO SUCH PROGRAM");
        const { e, inst, def } = f;
        if (def.type === "defender") return reject("DEFENDERS CAN'T BE DEACTIVATED");
        if (def.type === "black_ice") { // dismissing a summoner kills its ice at once (free). It is reaped right after the command.
            if (!inst.used || inst.destroyed) return reject("NOT ACTIVE");
            SummonHandler.dismiss(world, inst);
            return { ok: true, events: [{ type: "program_deactivate", ueid: e.ueid, upid: String(upid), source: inst.source, reason: "dismissed", floor: floorIdOf(world, e) }] };
        }
        if (def.type !== "booster") return reject("CANNOT BE DEACTIVATED");
        if (!inst.active) return reject("NOT ACTIVE");
        const events = [];
        switchOff(world, e, upid, inst, events, "willing"); // costs no ACT
        return { ok: true, events };
    }

    function damage(world, entity, upid, amount, events = []) {
        const inst = entity && entity.programs && entity.programs[upid];
        if (!inst || inst.destroyed || !inst.active || typeof inst.hp !== "number") return 0;
        amount = Math.max(0, Math.floor(Number(amount) || 0));
        inst.hp = Math.max(0, inst.hp - amount);
        events.push({ type: "program_damage", ueid: entity.ueid, upid: String(upid), source: inst.source, amount, hp: inst.hp, floor: floorIdOf(world, entity) });
        if (inst.hp <= 0) switchOff(world, entity, upid, inst, events, "hp"); // deactivated, NOT destroyed
        return amount;
    }

    function destroy(world, entity, upid, events = []) {
        const inst = entity && entity.programs && entity.programs[upid];
        if (!inst || inst.destroyed) return false;
        const def = content("programs", inst.source);
        if (def && def.type === "black_ice") { // a summoner: its ice dies with it and the program is gone for good
            inst.destroyed = true;
            SummonHandler.dismiss(world, inst);
            events.push({ type: "program_destroy", ueid: entity.ueid, upid: String(upid), source: inst.source, floor: floorIdOf(world, entity) });
            return true;
        }
        if (inst.active) switchOff(world, entity, upid, inst, events, "destroyed");
        inst.destroyed = true;
        inst.active = false;
        if (typeof inst.hp === "number") inst.hp = 0;
        events.push({ type: "program_destroy", ueid: entity.ueid, upid: String(upid), source: inst.source, floor: floorIdOf(world, entity) });
        return true;
    }

    return { activate, deactivate, damage, destroy };
})();
