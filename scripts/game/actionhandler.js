// actionhandler.js - actions: abilities a netrunner can use when their conditions are met, usually for ACT. HOST SIDE ONLY.
//
//   ActionHandler.revealed(world, entity)        -> [actionId]  the actions the entity can see / use right now
//   ActionHandler.use(world, ueid, actionId)     -> { ok, events[], reason? }
//   ActionHandler.registerEffect(name, fn)       add the code behind an action's `effect`
//
// An action is a content item in the `actions` collection:
//   { id, name, desc,
//     actcost?   ACT to use it: a number (default 1) or 'all' (everything the entity has left)
//     global?    true = every netrunner has it. Otherwise it only exists for entities whose active content lists it:
//                a deck / hardware / status with  actions: ['act_id', ...]  grants it while it is active (hooks.js)
//     reveal(ctx)   condition: the action is shown / usable while it returns true (no reveal = always)
//     effect?    name of hardcoded code in ActionHandler.effects (like firewall / backdoor access)
//     game?      { onuse(ctx) } hooks, see hooks.js }
//
// reveal(ctx): { world, self, floor, objects (objects on self's floor), inCombat, statuses, hasStatus(statusId) }
//
// Using an action: it must be available to the entity and revealed at that moment, and the entity needs the ACT. Then the ACT is
// paid, an action_use event is recorded, onuse hooks run (the action first, then everything active on the user, ctx.used = the
// action) and finally the effect code runs. Reveal conditions are checked again on the host at use time.
// Players only get their revealed actions during their own turn (GameCore.viewFor).
//
// events: { type: "action_use", ueid, action, cost, effect, implemented, floor }

const ActionHandler = (() => {
    const content = (coll, id) => (typeof Content !== "undefined" ? Content.get(coll, id) : undefined);
    const reject = reason => ({ ok: false, events: [], reason });

    // hardcoded effects. These four aren't written yet: using the action still costs ACT and runs its hooks, nothing else happens.
    function stub() { const f = () => {}; f.stub = true; return f; }
    const effects = {
        eye_dee_check: stub(),   // looks for hidden files
        control_check: stub(),   // attempts to control control nodes
        pathfind: stub(),        // reveals a section of the map
        slide: stub(),           // attempts to escape from combat
    };
    const registerEffect = (name, fn) => { effects[name] = fn; };

    // actions an entity has: every global action plus whatever its active content grants
    function availableDefs(entity) {
        const out = new Map();
        for (const def of Content.getActive().actions) if (def.global) out.set(def.id, def);
        for (const s of Hooks.sourcesOf(entity)) {
            for (const id of s.def.actions || []) {
                const def = content("actions", id);
                if (def) out.set(id, def);
            }
        }
        return [...out.values()];
    }

    function conditionContext(world, entity) {
        const floor = EntityHandler.floorOf(world, entity.ueid);
        const objects = floor ? floor.objects.map(id => world.objectslist.find(o => o.uoid === id)).filter(Boolean) : [];
        const statuses = StatusHandler.list(entity).map(s => s.status);
        return {
            world, self: entity, floor, objects, statuses,
            inCombat: !!CombatHandler.combatOf(world, entity.ueid),
            hasStatus: id => statuses.some(s => s.source === id),
        };
    }

    function isRevealed(def, ctx) {
        if (typeof def.reveal !== "function") return true;
        try { return !!def.reveal(ctx); } catch (e) { console.warn(`[action] reveal of "${def.id}" failed:`, e); return false; }
    }

    function revealed(world, entity) {
        if (!entity || entity.type !== "n" || entity.dead) return [];
        const ctx = conditionContext(world, entity);
        return availableDefs(entity).filter(def => isRevealed(def, ctx)).map(def => def.id);
    }

    function use(world, ueid, actionId) {
        const e = world.entitieslist.find(x => x.ueid === ueid);
        if (!e || e.dead || e.type !== "n") return reject("NO SUCH NETRUNNER");
        const def = content("actions", actionId);
        if (!def) return reject("NO SUCH ACTION");
        if (!availableDefs(e).some(a => a.id === def.id)) return reject("ACTION NOT AVAILABLE");
        if (!isRevealed(def, conditionContext(world, e))) return reject("ACTION NOT AVAILABLE RIGHT NOW");

        const cost = NetrunnerHandler.actionActCost(def, e);
        if (!(e.act >= cost) || (def.actcost === "all" && !(e.act > 0))) return reject("NOT ENOUGH ACT");
        e.act -= cost;

        const floor = EntityHandler.floorOf(world, e.ueid);
        const events = [];
        const fn = def.effect ? effects[def.effect] : null;
        events.push({ type: "action_use", ueid: e.ueid, action: def.id, cost, effect: def.effect || null, implemented: def.effect ? !!fn && !fn.stub : true, floor: floor ? floor.id : null });

        const ctx = Object.assign(Hooks.context(world, events, floor ? floor.id : null), { self: e, used: def });
        const sources = Hooks.dedupe([{ def, owner: e }, ...Hooks.sourcesOf(e)]);
        Hooks.run("onuse", ctx, sources);

        if (def.effect) {
            if (!fn) console.warn(`[action] "${def.id}" has an unknown effect "${def.effect}"`);
            else { try { fn(ctx); } catch (err) { console.warn(`[action] effect "${def.effect}" failed:`, err); } }
        }
        return { ok: true, events };
    }

    return { revealed, use, registerEffect, effects };
})();
