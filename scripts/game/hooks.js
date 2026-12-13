// hooks.js - the game hook system. HOST SIDE ONLY.
//
// Content items can carry a `game` object of hook functions (decks, programs, hardware, actions and statuses; `maker` is
// the separate set of hooks used by the netrunner maker). Hooks get one argument, ctx, and change the game through it.
//
// Hook names:
//   onuse(ctx)           a program or an action has just been used (its ACT is paid). ctx.used = the program / action
//   onpreattack(ctx)     before an attack rolls (attack and defence effects: change ctx.atkBonus / ctx.defBonus or cancel)
//   onpreroll(ctx)       before a pathfind / eye dee / control / slide / backdoor roll (actioneffects.js, slidehandler.js, netrunnerhandler.js):
//                        ctx.rollKind is "pathfind" | "eye_dee" (also destroy virus) | "control" | "slide" | "backdoor" (the roll to get past a firewall) | "virus" (plant virus), add to ctx.rollBonus. Runs for the action and everything active on the user.
//   onattackhit(ctx)     the attack hit
//   onattackmiss(ctx)    the attack missed                                  (these three: see attackhandler.js)
//   onturnstart(ctx)     the start of the holder's turn (netrunners: after they get their ACT)
//   onturnend(ctx)       the end of the holder's turn
//   onstatusadd(ctx)     a status has just been added to an entity (set up ctx.status.data here)
//   onstatusremove(ctx)  a status is about to be removed
//
// Which content is active for an entity (its hooks run, and it can grant actions):
//   black ice:  its own program entry
//   netrunner:  its deck, installed hardware, external hardware and every ACTIVE program (boosters / defenders, see programhandler.js)
//   anyone:     every status on it
//
// SELF vs TARGET:
//   ctx.self     the entity whose content owns the hook that is running. Always set. For a status or a turn hook it is the
//                entity the status is on / whose turn it is. For a program it is the user. For a defensive hook running
//                during someone else's attack it is the entity being attacked.
//   ctx.target   only in attacks and uses of a program: the entity being attacked (the enemy). Not set in turn / status hooks.
//   ctx.attacker only in attacks.
//
// ctx (every hook gets these, attacks and actions add more):
//   world
//   self, source       the entity and the content item whose hook is running
//   used               onuse: the program or action that was used
//   status             for a hook from a status: { suid, source, data }. data is the status's own stored data, change it freely
//   roll(sides)        1d<sides>
//   damage(entity, n)  takes hp off an entity (never below 0), records a damage event
//   addstatus(entity, statusId, data?)   gives an entity a status (see statushandler.js), returns its suid
//   removestatus(entity, suid)           takes a status off
//   statuses(entity)                     -> [{ suid, source, data }] the statuses an entity has
//   damageprogram(entity, upid, n)       takes hp off an active program; at 0 hp it is deactivated (not destroyed)
//   destroyprogram(entity, upid)         the program is lost for good (a summoner program takes its black ice with it)
//   jackout(entity)                      an UNSAFE jackout (jackouthandler.js): traced back to spawn and hit by the enemy black ice on the way
//   destroy(entity)                      a destruction event on an entity (not hp running out): a summoned black ice dies and its
//                                        summoner program is destroyed, anything else goes to 0 hp (summonhandler.js)
//   events             the event list being built; whatever happens is added to it
//
//   Hooks.sourcesOf(entity)                        -> [{ def, owner, status?, upid? }] everything active on that entity
//   Hooks.dedupe(sources)                          drops repeats (same content twice) but keeps separate statuses / programs
//   Hooks.run(name, ctx, sources)                  runs a hook over a list of sources, in order
//   Hooks.runForEntity(world, entity, name)        -> events[]  runs one hook over everything active on the entity (turn hooks)
//   Hooks.context(world, events, fallbackFloor)    -> a fresh ctx
//
// Deaths are never handled inside hooks: GameCore.reapDeaths looks for anything left at 0 hp afterwards.
// Hooks that throw are caught and logged to the console, the game carries on.

const Hooks = (() => {
    const d = sides => 1 + Math.floor(Math.random() * sides);
    const content = (coll, id) => (typeof Content !== "undefined" ? Content.get(coll, id) : undefined);

    function sourcesOf(entity) {
        const out = [];
        if (entity.type === "b") {
            const def = content("programs", entity.ref);
            if (def) out.push({ def, owner: entity });
        } else if (entity.type === "n") {
            const c = entity.char || {};
            const deck = c.deck ? content("decks", c.deck) : undefined;
            if (deck) out.push({ def: deck, owner: entity });
            for (const id of [...(c.installed || []), ...(c.external || [])]) {
                const hw = content("hardware", id);
                if (hw) out.push({ def: hw, owner: entity });
            }
            for (const [upid, inst] of Object.entries(entity.programs || {})) { // active boosters and defenders
                if (!inst.active || inst.destroyed) continue;
                const def = content("programs", inst.source);
                if (def) out.push({ def, owner: entity, upid });
            }
        }
        for (const s of StatusHandler.list(entity)) out.push({ def: s.def, owner: entity, status: s.status });
        return out;
    }

    // the same content can show up twice (a black ice using its own program, a program that is also active): run it once.
    // Separate statuses and separate programs are told apart by suid / upid.
    function dedupe(sources) {
        const seen = new Set();
        return sources.filter(s => {
            const k = s.owner.ueid + ":" + (s.status ? "s" + s.status.suid : s.upid !== undefined ? "p" + s.upid : s.def.id);
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
        });
    }

    function run(name, ctx, sources) {
        for (const s of sources) {
            const fn = s.def.game && s.def.game[name];
            if (typeof fn !== "function") continue;
            if (s.status && !(s.owner.status && s.owner.status[s.status.suid])) continue; // removed by an earlier hook
            ctx.self = s.owner;
            ctx.source = s.def;
            ctx.status = s.status || null;
            try { fn(ctx); } catch (e) { console.warn(`[hooks] ${name} of "${s.def.id}" failed:`, e); }
            if (name === "onpreattack" && ctx.cancelled) return;
        }
    }

    function context(world, events, fallbackFloor) {
        const floorOf = e => {
            const f = EntityHandler.floorOf(world, e.ueid);
            return f ? f.id : fallbackFloor === undefined ? null : fallbackFloor;
        };
        return {
            world,
            self: null,
            source: null,
            status: null,
            events,
            roll: d,
            damage(entity, amount) {
                amount = Math.max(0, Math.floor(Number(amount) || 0));
                if (!entity || typeof entity.chp !== "number") return 0;
                entity.chp = Math.max(0, entity.chp - amount);
                events.push({ type: "damage", ueid: entity.ueid, amount, chp: entity.chp, floor: floorOf(entity) });
                return amount;
            },
            addstatus: (entity, statusId, data) => StatusHandler.add(world, entity, statusId, data, events),
            removestatus: (entity, suid) => StatusHandler.remove(world, entity, suid, events),
            statuses: entity => StatusHandler.list(entity).map(s => s.status),
            damageprogram: (entity, upid, amount) => ProgramHandler.damage(world, entity, upid, amount, events),
            destroyprogram: (entity, upid) => ProgramHandler.destroy(world, entity, upid, events),
            destroy: entity => SummonHandler.destroy(world, entity, events),
            jackout: entity => JackoutHandler.unsafe(world, entity, events),
        };
    }

    // one hook over everything active on an entity (turn start / end)
    function runForEntity(world, entity, name) {
        const events = [];
        const ctx = context(world, events);
        run(name, ctx, sourcesOf(entity)); // run() sets ctx.self for each hook
        return events;
    }

    return { sourcesOf, dedupe, run, context, runForEntity };
})();
