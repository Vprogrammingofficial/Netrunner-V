// actioneffects.js - the code behind the base actions' `effect` names (see actionhandler.js, registerEffect). HOST SIDE ONLY.
// Load after actionhandler.js. Each effect gets the action ctx (self, world, events, roll, object for per-object actions).
//
//   pathfind       1d10 + interface + bonus = the score. Reveals (adds to the team's knownworld) every floor up to <score>
//                  connections away. The k-th connection out (k = 1 for the one next to you) with a dv that the team has not
//                  passed yet only lets the reveal continue if  dv - (score - k) <= 0.  Otherwise the floor on its far side is
//                  still seen (like any floor next to one you know) but nothing past it is.
//                  The entities on every floor the search got through to (not the ones only seen behind a firewall it couldn't
//                  beat) are recorded in the team's knownworld, so their positions are up to date.
//   eye_dee_check  1d10 + interface + bonus. Every hidden file on the floor with dv < the score is found by the team.
//   control_check  per control node (ctx.object). 1d10 + interface + bonus. The team controls the node if dv < the score.
//   copy_file      per file (ctx.object). Adds it to the team's inventory. No roll.
//   plant_virus    per core (ctx.object). 1d10 + interface + bonus ("virus" roll). The team's virus on the core gets that score,
//                  or keeps its old one if that was higher.
//   destroy_virus  1d10 + interface + bonus ("eye_dee" roll). Every virus (any team) on the cores on the floor with a roll below the score is destroyed.
//
// The roll bonus comes from `onpreroll` hooks (hooks.js): ctx.rollKind is "pathfind" | "eye_dee" | "control" (| "slide", rolled in
// slidehandler.js, | "backdoor", rolled in netrunnerhandler.js, both with check() below; they have no action when it's the firewall), add to ctx.rollBonus.
//
// events (sent to players that know the floor):
//   { type: "pathfind", ueid, roll, int, bonus, score, revealed: <number of new floors>, floor }
//   { type: "eye_dee",  ueid, roll, int, bonus, score, found: <number of files>, floor }
//   { type: "control",  ueid, uoid, roll, int, bonus, score, dv, success, floor }
//   { type: "copy",     ueid, uoid, floor }
//   Virus events are NOT sent to players (a virus is secret to the team that planted it), they only go to the debug log:
//   { type: "virus_plant",   ueid, uoid, roll, int, bonus, score, changed, floor }
//   { type: "virus_destroy", ueid, roll, int, bonus, score, destroyed, floor }

const ActionEffects = (() => {
    const floorIdOf = ctx => { const f = EntityHandler.floorOf(ctx.world, ctx.self.ueid); return f ? f.id : null; };

    // 1d10 + interface + bonus, with onpreroll hooks (the action itself first, then everything active on the user)
    function check(ctx, kind) {
        const self = ctx.self;
        ctx.rollKind = kind;
        ctx.rollBonus = 0;
        Hooks.run("onpreroll", ctx, Hooks.dedupe([...(ctx.used ? [{ def: ctx.used, owner: self }] : []), ...Hooks.sourcesOf(self)]));
        ctx.self = self;
        const roll = ctx.roll(10);
        const bonus = Math.floor(Number(ctx.rollBonus) || 0);
        const r = { roll, int: self.int, bonus, score: roll + self.int + bonus };
        if (self.fudge) { // the game master fudges this entity's next roll(s): a success beats any dv, a failure loses to any (damage dice are not checks)
            self.fudge.used = true;
            r.fudged = self.fudge.mode;
            r.score = self.fudge.mode === "success" ? 999 : -999;
        }
        return r;
    }

    function pathfind(ctx) {
        const { world, self } = ctx;
        const origin = EntityHandler.floorOf(world, self.ueid);
        if (!origin) return;
        const r = check(ctx, "pathfind");
        const passed = new Set((TeamHandler.of(world, self) || {}).firewalls_passed || []);

        const known = new Set(TeamHandler.knowledge(world, self).floors);
        const queued = new Set([origin.id]);
        const queue = [{ id: origin.id, dist: 0 }]; // breadth first, so a floor is first reached by its shortest open route
        let revealed = 0;

        while (queue.length) {
            const { id, dist } = queue.shift();
            if (dist >= r.score) continue; // can't look any further out
            const k = dist + 1;            // how many connections away the next floor is
            for (const c of world.worldmap.connections) {
                const next = c.from === id ? c.to : c.to === id ? c.from : null;
                if (next === null) continue;
                if (!known.has(next)) { known.add(next); revealed += TeamHandler.discover(world, self, [next]); }
                if (queued.has(next)) continue;
                const locked = c.dv > 0 && !passed.has(c.id);
                if (locked && c.dv - (r.score - k) > 0) continue; // can't get through: seen, but not looked beyond
                queued.add(next);
                queue.push({ id: next, dist: k });
            }
        }
        for (const id of queued) TeamHandler.seeFloor(world, self, id); // the floors it searched: who is on them now
        ctx.events.push({ type: "pathfind", ueid: self.ueid, ...r, revealed, floor: origin.id });
    }

    function eyeDee(ctx) {
        const { world, self } = ctx;
        const floor = EntityHandler.floorOf(world, self.ueid);
        if (!floor) return;
        const r = check(ctx, "eye_dee");
        let found = 0;
        for (const uoid of floor.objects) {
            const o = world.objectslist.find(x => x.uoid === uoid);
            if (o && TeamHandler.isHidden(world, self, o) && o.dv < r.score && TeamHandler.findFile(world, self, o.uoid)) found++;
        }
        ctx.events.push({ type: "eye_dee", ueid: self.ueid, ...r, found, floor: floor.id });
    }

    function control(ctx) {
        const { world, self, object } = ctx;
        if (!object || object.type !== "control") return;
        const r = check(ctx, "control");
        const success = object.dv < r.score;
        if (success) TeamHandler.controlNode(world, self, object.uoid);
        ctx.events.push({ type: "control", ueid: self.ueid, uoid: object.uoid, ...r, dv: object.dv, success, floor: floorIdOf(ctx) });
    }

    function copyFile(ctx) {
        const { world, self, object } = ctx;
        if (!object || object.type !== "file") return;
        TeamHandler.copy(world, self, object.uoid);
        ctx.events.push({ type: "copy", ueid: self.ueid, uoid: object.uoid, floor: floorIdOf(ctx) });
    }

    function plantVirus(ctx) {
        const { world, self, object } = ctx;
        if (!object || object.type !== "core") return;
        const r = check(ctx, "virus");
        const changed = TeamHandler.plantVirus(world, self, object.uoid, r.score);
        ctx.events.push({ type: "virus_plant", ueid: self.ueid, uoid: object.uoid, ...r, changed, floor: floorIdOf(ctx) });
    }

    function destroyVirus(ctx) {
        const { world, self } = ctx;
        const floor = EntityHandler.floorOf(world, self.ueid);
        if (!floor) return;
        const r = check(ctx, "eye_dee");
        let destroyed = 0;
        for (const uoid of floor.objects) {
            const o = world.objectslist.find(x => x.uoid === uoid);
            if (o && o.type === "core") destroyed += TeamHandler.destroyViruses(world, o.uoid, r.score);
        }
        ctx.events.push({ type: "virus_destroy", ueid: self.ueid, ...r, destroyed, floor: floor.id });
    }

    ActionHandler.registerEffect("pathfind", pathfind);
    ActionHandler.registerEffect("plant_virus", plantVirus);
    ActionHandler.registerEffect("destroy_virus", destroyVirus);
    ActionHandler.registerEffect("eye_dee_check", eyeDee);
    ActionHandler.registerEffect("control_check", control);
    ActionHandler.registerEffect("copy_file", copyFile);

    return { check, pathfind, eyeDee, control, copyFile, plantVirus, destroyVirus };
})();
