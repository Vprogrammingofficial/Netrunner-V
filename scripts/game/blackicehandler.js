// blackicehandler.js - black ice AI. HOST SIDE ONLY.
//
//   BlackIceHandler.takeTurn(world, blackIce) -> events[]   what a black ice does on its turn
//   BlackIceHandler.targetPool(world, blackIce) -> [{ ueid, upid? }]   everything it could attack right now
//
// On its turn a black ice that is in combat pools every valid target, picks one at random (each entry equally likely) and attacks
// with its own program, exactly like an attack program (AttackHandler.attack: pre-attack hooks, 1d10 + atk vs 1d10 + defence,
// hit / miss hooks). It costs no ACT. Not in combat: it does nothing.
//
// Valid targets: a living entity in the same combat on an OPPOSING team whose type is in the program's `targets`
//   "n" netrunners, "b" black ice, "p" programs: only the ACTIVE programs (boosters / defenders) of opposing netrunners.
//   A program target is { ueid: its owner, upid }; attacking one uses the owner's interface (plus the program's `def`, if it has
//   one) as the defence. A hook can tell with ctx.targetProgram.

const BlackIceHandler = (() => {
    const pick = list => list[Math.floor(Math.random() * list.length)];

    function targetPool(world, bi) {
        const def = typeof Content !== "undefined" ? Content.get("programs", bi.ref) : undefined;
        const combat = CombatHandler.combatOf(world, bi.ueid);
        if (!def || !Array.isArray(def.targets) || !combat) return [];

        const pool = [];
        for (const id of combat.members) {
            const e = world.entitieslist.find(x => x.ueid === id);
            if (!e || e.dead || e.ueid === bi.ueid || e.team === bi.team) continue; // opposing teams only
            if (def.targets.includes(e.type)) pool.push({ ueid: e.ueid });
            if (def.targets.includes("p") && e.type === "n") {
                for (const [upid, inst] of Object.entries(e.programs || {})) {
                    if (inst.active && !inst.destroyed) pool.push({ ueid: e.ueid, upid });
                }
            }
        }
        return pool;
    }

    function takeTurn(world, bi) {
        if (bi.dead) return [];
        const pool = targetPool(world, bi);
        if (!pool.length) return [];
        const t = pick(pool);
        const r = AttackHandler.attack(world, bi.ueid, bi.ref, t.ueid, undefined, t.upid);
        return r.ok ? r.events : [];
    }

    return { takeTurn, targetPool };
})();
