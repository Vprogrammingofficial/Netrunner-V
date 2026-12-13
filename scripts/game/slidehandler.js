// slidehandler.js - slide, the way out of combat. HOST SIDE ONLY. Load after actioneffects.js.
//
// 1. The netrunner uses the slide action (in combat only, costs ACT like any action): entity.sliding = { from: floorId }.
//    The combat screen steps aside on the client and the turn can't end until the slide is over.
// 2. They give a normal travel command (GameCore "move"). Everything that normally applies still does: firewalls
//    (and their ACT), stopping on a floor with another team, and so on.
// 3. Once they have left the floor (wherever the travel ended, a firewall or another combat may cut it short) the slide check
//    is rolled: 1d10 + interface + bonus (onpreroll hooks, ctx.rollKind "slide").
// 4. Every living black ice of another team on the floor they left makes a pursuit check: 1d10 + its per.
//    A pursuit greater than the slide check follows to the floor the netrunner ended on, automatically (firewalls don't stop it),
//    and combat restarts there. A tie loses the ice.
//
// If the netrunner never got out (firewall failed, no ACT for it) the slide stays pending so they can pick another route.
// With no ACT left and still stuck, the slide is over (nothing rolled) and the turn ends. entity.sliding is also cleared at turn start.
//
//   SlideHandler.start(world, entity, floorId)   mark the entity as sliding (the slide action's effect)
//   SlideHandler.afterMove(world, entity, r)     call after every move command; r = EntityHandler.entityMove's result
//                                                -> events[]
//
// events (sent to players that know the floor):
//   { type: "slide_start", ueid, floor }
//   { type: "slide", ueid, from, to, roll, int, bonus, score, pursuers: [{ ueid, roll, per, score, follows }], floor: from }
//   { type: "slide_end", ueid, floor }                      the slide ended without getting out
//   followers also produce the usual "move" and combat events.
// Ice that follow arrive after the netrunner, so they never ambush it (ambushhandler.js only counts ice already on the floor).

const SlideHandler = (() => {
    const d10 = () => 1 + Math.floor(Math.random() * 10);

    function start(world, entity, floorId) {
        entity.sliding = { from: floorId };
    }

    function perOf(ice) {
        const def = typeof Content !== "undefined" ? Content.get("programs", ice.ref) : null;
        return def && typeof def.per === "number" ? def.per : 0;
    }

    function afterMove(world, entity, r) {
        const slide = entity.sliding;
        if (!slide || !r || !r.ok) return [];
        const events = [];

        const down = entity.dead || (typeof entity.chp === "number" && entity.chp <= 0); // e.g. killed by an ambush on arrival
        if (down) { delete entity.sliding; return []; }

        const left = r.moved && r.position !== slide.from;
        if (!left) {
            if (!(entity.act > 0)) { // stuck with no ACT: it's over, the turn can end
                delete entity.sliding;
                events.push({ type: "slide_end", ueid: entity.ueid, floor: slide.from });
            }
            return events;
        }

        delete entity.sliding;
        const origin = world.worldmap.floors.find(f => f.id === slide.from);
        const def = typeof Content !== "undefined" ? Content.get("actions", "act_slide") : null;
        const ctx = Object.assign(Hooks.context(world, events, slide.from), { self: entity, used: def || {} });
        const check = ActionEffects.check(ctx, "slide");

        const pursuers = [];
        const ice = origin ? origin.entities
            .map(id => world.entitieslist.find(e => e.ueid === id))
            .filter(e => e && e.type === "b" && !e.dead && e.team !== entity.team) : [];
        for (const b of ice) {
            const per = perOf(b), roll = d10();
            pursuers.push({ ueid: b.ueid, roll, per, score: roll + per, follows: roll + per > check.score });
        }
        events.push({ type: "slide", ueid: entity.ueid, from: slide.from, to: r.position, ...check, pursuers, floor: slide.from });

        for (const p of pursuers) { // the followers arrive one after another, combat restarts where they land
            if (p.follows) events.push(...EntityHandler.entityMove(world, p.ueid, slide.from, r.position).events);
        }
        return events;
    }

    ActionHandler.registerEffect("slide", ctx => {
        const floor = EntityHandler.floorOf(ctx.world, ctx.self.ueid);
        start(ctx.world, ctx.self, floor ? floor.id : null);
        ctx.events.push({ type: "slide_start", ueid: ctx.self.ueid, floor: floor ? floor.id : null });
    });

    return { start, afterMove };
})();
