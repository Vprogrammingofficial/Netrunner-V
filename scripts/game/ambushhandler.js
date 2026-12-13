// ambushhandler.js - black ice ambushes. HOST SIDE ONLY. Load after actioneffects.js and attackhandler.js.
//
// When a netrunner moves onto a floor that has hostile black ice (EntityHandler.entityMove, after the combat events), the ice get
// a chance to hit it before it can act:
//   the netrunner rolls   1d10 + interface + bonus      (the slide check: onpreroll hooks with ctx.rollKind "slide", so
//                                                        speedy gonzales helps here too)
//   each enemy black ice rolls   1d10 + its int + its spd   (int is 0 unless the ice's content def has one, black ice have no interface stat)
//   an ice that rolls MORE than the netrunner hits it automatically: AttackHandler.attack with { autohit: true } (no attack roll,
//   the usual hooks still run, the ice's own program does the damage). Ties go to the netrunner.
//
// It only ever involves the ice standing on the floor when the netrunner arrives. Ice that follow a netrunner during a slide
// (slidehandler.js) arrive afterwards, and so never ambush. Black ice moving never ambush anybody either.
//
//   AmbushHandler.run(world, netrunner, floorId) -> events[]
//
// events: { type: "ambush", ueid, floor, roll, int, bonus, score, ice: [{ ueid, roll, int, spd, score, hits }] }
//         followed by an "attack" event (ambush: true, no rolls) and its hook events (damage...) for every ice that hits.

const AmbushHandler = (() => {
    const d10 = () => 1 + Math.floor(Math.random() * 10);
    const num = v => (typeof v === "number" && isFinite(v) ? v : 0);

    function iceOn(world, runner, floorId) {
        const floor = world.worldmap.floors.find(f => f.id === floorId);
        if (!floor) return [];
        return floor.entities
            .map(id => world.entitieslist.find(e => e.ueid === id))
            .filter(e => e && e.type === "b" && !e.dead && !(typeof e.chp === "number" && e.chp <= 0) && e.team !== runner.team);
    }

    function run(world, runner, floorId) {
        const ice = iceOn(world, runner, floorId);
        if (!ice.length || runner.type !== "n") return [];

        const events = [];
        const ctx = Object.assign(Hooks.context(world, events, floorId), { self: runner, used: null });
        const check = ActionEffects.check(ctx, "slide");

        const rows = ice.map(b => {
            const def = (typeof Content !== "undefined" ? Content.get("programs", b.ref) : null) || {};
            const int = num(def.int), spd = num(def.spd), roll = d10();
            return { ueid: b.ueid, roll, int, spd, score: roll + int + spd, hits: false };
        });
        for (const r of rows) r.hits = r.score > check.score;
        events.push({ type: "ambush", ueid: runner.ueid, floor: floorId, ...check, ice: rows });

        for (const r of rows) {
            if (!r.hits) continue;
            if (runner.dead || (typeof runner.chp === "number" && runner.chp <= 0)) break; // already down
            const b = ice.find(x => x.ueid === r.ueid);
            events.push(...AttackHandler.attack(world, b.ueid, b.ref, runner.ueid, undefined, undefined, { autohit: true }).events);
        }
        return events;
    }

    return { run };
})();
