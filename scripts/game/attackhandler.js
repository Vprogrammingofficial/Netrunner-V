// attackhandler.js - attacks. HOST SIDE ONLY. The hooks it runs are described in hooks.js.
//
//   AttackHandler.attack(world, attackerUeid, programId, targetUeid, upid?, targetUpid?, opts?) -> { ok, events[], reason? }
//     opts.autohit: no roll, the attack hits (the hooks still run, onpreattack can still cancel it). Used by ambushes (ambushhandler.js).
//     opts.remote: the two needn't be in combat together (an unsafe jackout's trace, jackouthandler.js), opts.trace marks the event.
//     upid: which of the attacker's installed programs is being used (entity.programs). Not needed for zap or a black ice's own program.
//     targetUpid: aim at one of the target netrunner's ACTIVE programs instead of the netrunner (needs "p" in the program's targets).
//       The defence is then the owner's interface plus the program's own `def` if it has one, and hooks get ctx.targetProgram.
//
// An attack, in order:
//   1. checks: the program is available to the attacker (an installed attacker program must exist, not be destroyed and not
//      already be used this turn: attackers work once per turn), the target is a valid type for it (program.targets), an enemy
//      (other team), and in the same combat. A netrunner pays ACT for activating a program (default 1, program.actcost).
//   2. onuse hooks run (the program has just been used), then onpreattack hooks run. This is where attack and defence effects happen: they can change ctx.atkBonus /
//      ctx.defBonus or set ctx.cancelled = true (the ACT is still spent).
//   3. the roll: 1d10 + attack bonus against 1d10 + defence bonus. The attacker needs a higher total, a tie is a miss.
//        attack bonus   black ice: its atk stat.   netrunner: interface + the program's atk.
//        defence bonus  black ice: its def stat.   netrunner: interface.
//      (autohit: no roll, always a hit)
//   4. onattackhit hooks run on a hit, onattackmiss hooks on a miss.
//   Hook sources, in order: the attacking program, then everything active on the attacker, then everything active on the
//   target (deck / hardware / black ice program / statuses, see Hooks.sourcesOf).
//   Deaths are not handled here: GameCore.reapDeaths looks for anything that ended up at 0 hp afterwards.
//
// ctx for attack hooks: the common ctx from hooks.js plus
//   attacker, target, program   (self is whoever owns the running hook: the attacker for the program itself)
//   targetProgram              { upid, source, def } when a program is being attacked (target is then its owner), else null
//   atkBonus, defBonus     current bonuses (change them in onpreattack)
//   cancelled              set true in onpreattack to stop the attack
//   atkRoll, defRoll, hit  filled in once the roll is made
//   autohit                true for an automatic hit (no rolls)
//
// events: { type: "attack", attacker, target, program, atkRoll, atkBonus, defRoll, defBonus, hit, floor, cancelled?, targetUpid?, targetProgram?, ambush? }
//         an automatic hit has atkRoll and defRoll null and ambush: true
//         plus whatever the hooks add (damage, status_add, ...)

const AttackHandler = (() => {
    const d = sides => 1 + Math.floor(Math.random() * sides);
    const reject = reason => ({ ok: false, events: [], reason });

    const entityOf = (world, ueid) => world.entitieslist.find(e => e.ueid === ueid);
    const content = (coll, id) => (typeof Content !== "undefined" ? Content.get(coll, id) : undefined);
    const iceDef = e => (e.type === "b" ? content("programs", e.ref) : undefined);

    // is this program one the attacker can use right now?
    function usable(attacker, program, inst) {
        if (inst) return program.type === "attacker" && !inst.destroyed && !inst.used; // an installed attacker program
        if (program.always) return true;                                     // ever-present programs like zap
        return attacker.type === "b" && attacker.ref === program.id;         // black ice uses its own program
        // the other program types come later
    }

    function sourcesFor(attacker, target, program) {
        const all = [
            { def: program, owner: attacker },
            ...Hooks.sourcesOf(attacker),
            ...Hooks.sourcesOf(target),
        ];
        return Hooks.dedupe(all); // a black ice attacking with its own program would list it twice
    }

    const baseAttack = (attacker, program) =>
        attacker.type === "n" ? NetrunnerHandler.attackBonus(attacker, program) : (iceDef(attacker) || {}).atk || 0;
    const baseDefense = target =>
        target.type === "n" ? NetrunnerHandler.defenseBonus(target) : (iceDef(target) || {}).def || 0;

    function attack(world, attackerId, programId, targetId, upid, targetUpid, opts) {
        const autohit = !!(opts && opts.autohit);
        const attacker = entityOf(world, attackerId);
        const target = entityOf(world, targetId);
        if (!attacker || !target || attacker.dead || target.dead) return reject("NO SUCH ENTITY");

        const program = content("programs", programId);
        if (!program) return reject("NO SUCH PROGRAM");
        let inst = null;
        if (upid !== undefined) {
            inst = attacker.programs && attacker.programs[upid];
            if (!inst || inst.source !== program.id) return reject("NO SUCH PROGRAM");
            if (inst.destroyed) return reject("PROGRAM DESTROYED");
            if (inst.used) return reject("PROGRAM ALREADY USED");
        }
        if (!usable(attacker, program, inst)) return reject("PROGRAM NOT AVAILABLE");
        let targetInst = null; // the target's program, when a program is being attacked
        if (targetUpid !== undefined) {
            if (!Array.isArray(program.targets) || !program.targets.includes("p")) return reject("INVALID TARGET");
            targetInst = target.type === "n" && target.programs ? target.programs[targetUpid] : null;
            if (!targetInst || !targetInst.active || targetInst.destroyed) return reject("INVALID TARGET"); // only active programs
        } else if (!Array.isArray(program.targets) || !program.targets.includes(target.type)) {
            return reject("INVALID TARGET");
        }
        if (attacker.team === target.team) return reject("NOT AN ENEMY");

        const remote = !!(opts && opts.remote);
        const combat = CombatHandler.combatOf(world, attacker.ueid);
        if (!remote && (!combat || !combat.members.includes(target.ueid))) return reject("NOT IN COMBAT TOGETHER");
        const floor = remote ? (EntityHandler.floorOf(world, attacker.ueid) || { id: null }).id : combat.floor;

        if (attacker.type === "n") { // activating a program costs ACT
            const cost = NetrunnerHandler.programActCost(program);
            if (!(attacker.act >= cost)) return reject("NOT ENOUGH ACT");
            attacker.act -= cost;
        }
        if (inst) inst.used = true; // used this turn (cleared when its turn starts again)

        const events = [];
        const targetProgram = targetInst ? { upid: String(targetUpid), source: targetInst.source, def: content("programs", targetInst.source) } : null;
        const ctx = Object.assign(Hooks.context(world, events, floor), {
            attacker, target, program, targetProgram,
            self: attacker, source: program, used: program,
            atkBonus: baseAttack(attacker, program),
            defBonus: baseDefense(target) + ((targetProgram && targetProgram.def && targetProgram.def.def) || 0),
            cancelled: false, autohit,
            atkRoll: null, defRoll: null, hit: null,
        });
        const sources = sourcesFor(attacker, target, program);
        const base = { type: "attack", attacker: attacker.ueid, target: target.ueid, program: program.id, floor,
            ...(targetProgram ? { targetUpid: targetProgram.upid, targetProgram: targetProgram.source } : {}) };

        Hooks.run("onuse", ctx, sources);
        Hooks.run("onpreattack", ctx, sources);
        if (ctx.cancelled) {
            events.push({ ...base, cancelled: true });
            return { ok: true, events };
        }

        if (autohit) {
            ctx.hit = true;
            events.push({ ...base, atkRoll: null, atkBonus: ctx.atkBonus, defRoll: null, defBonus: ctx.defBonus, hit: true, ambush: true, trace: remote && !!opts.trace });
        } else {
            ctx.atkRoll = d(10);
            ctx.defRoll = d(10);
            ctx.hit = ctx.atkRoll + ctx.atkBonus > ctx.defRoll + ctx.defBonus;
            if (attacker.fudge) { // the game master fudged this attack: it hits or misses whatever was rolled (damage is rolled as normal)
                ctx.hit = attacker.fudge.mode === "success";
                attacker.fudge.used = true;
                if (attacker.type === "b") delete attacker.fudge; // (black ice don't go through GameCore.command, which is what ends a netrunner's)
            }
            events.push({ ...base, atkRoll: ctx.atkRoll, atkBonus: ctx.atkBonus, defRoll: ctx.defRoll, defBonus: ctx.defBonus, hit: ctx.hit });
        }

        Hooks.run(ctx.hit ? "onattackhit" : "onattackmiss", ctx, sources);
        return { ok: true, events };
    }

    return { attack };
})();
