//cdpr red core content pack
//unable to be disabled
//contains info for all core content like svgs for the base game


Content.register({
    id: "cdpr_rd",
    name: "Cyberpunk Red Core",
    version: "1.0.0",
    core: true,
    dependencies: [],

    // icon svgs: paste the markup into the svg fields (empty = editor draws a coloured square)
    icons: [
        { id: "lock",      name: "Lock",         svg: `` }, // connection DV marker
        { id: "file",      name: "File",         svg: `` },
        { id: "control",   name: "Control Node", svg: `` },
        { id: "netrunner", name: "Netrunner",    svg: `` },
        { id: "core",      name: "Core",         svg: `` },
        // loading symbol: six frames looped at 12 fps in the actions panel when it isn't the player's turn
        { id: "load_1",    name: "Loading 1",    svg: `` },
        { id: "load_2",    name: "Loading 2",    svg: `` },
        { id: "load_3",    name: "Loading 3",    svg: `` },
        { id: "load_4",    name: "Loading 4",    svg: `` },
        { id: "load_5",    name: "Loading 5",    svg: `` },
        { id: "load_6",    name: "Loading 6",    svg: `` },
    ],

    decks: [{
            id: "dk_test_basic",
            name: "Basic Deck",
            desc: "4 universal slots. No special rules.",
            cost: 100,
            slots: { uv: 4, pr: 0, hw: 0 },
        },
        {
            id: "dk_test_split",
            name: "Split Deck",
            desc: "2 universal, 3 program-only, 2 hardware-only.",
            cost: 400,
            slots: { uv: 2, pr: 3, hw: 2 },
        },
        {
            id: "dk_test_max",
            name: "Maxed Deck",
            desc: "9 slots: 3 program-only, 3 universal, 3 hardware-only.",
            cost: 1000,
            slots: { uv: 3, pr: 3, hw: 3 },
        },
        {
            id: "dk_test_sandbox",
            name: "Sandbox Deck",
            desc: "5 universal slots. Refuses black ice.",
            cost: 250,
            slots: { uv: 5, pr: 0, hw: 0 },
            maker: {
                onProgramAdd(ctx) {
                    if (ctx.program.type === "black_ice") return { ok: false, reason: "Sandbox Deck refuses black ice." };
                    return { ok: true };
                },
            },
        },
    ],

    programs: [{
            id: "zap",
            type: "attacker",
            name: "zap",
            desc: "basic attack",
            cost: 0,
            sl: 0,
            atk: 0,
            always: true, // ever present: needs no slot, is never installed or shown in the maker, can't be attacked or destroyed
            targets: ["n", "p", "b"], // netrunners, programs, black ice
            game: {
                onattackhit(ctx) { ctx.damage(ctx.target, ctx.roll(6)); }, // 1d6 damage
            },
        },
        {
            id: "bs_test_boost",
            type: "booster",
            name: "Test Booster",
            desc: "1 slot booster.",
            cost: 20,
            sl: 1,
            hp: 7,
            status: "st_exmp_overclock", // the status the user has while it is active
        },
        {
            id: "df_test_shield",
            type: "defender",
            name: "Test Shield",
            desc: "1 slot defender.",
            cost: 50,
            sl: 1,
            hp: 7,
            status: "st_exmp_ward", // the status the user has while it is active
        },
        {
            id: "at_test_spike",
            type: "attacker",
            name: "Test Spike",
            desc: "1 slot attacker.",
            cost: 50,
            sl: 1,
            atk: 1,
            targets: ["n", "b"], // netrunners, black ice
            game: {
                onattackhit(ctx) { ctx.damage(ctx.target, ctx.roll(6)); }, // 1d6 damage
            },
        },
        {
            id: "at_test_heavy",
            type: "attacker",
            name: "Test Heavy",
            desc: "2 slot attacker. Good for testing the Compression Chip.",
            cost: 150,
            sl: 2,
            atk: 3,
            targets: ["n", "b"], // netrunners, black ice
            game: {
                onattackhit(ctx) { ctx.damage(ctx.target, ctx.roll(6)); }, // 1d6 damage
            },
        },
        {
            id: "bi_test_hound",
            type: "black_ice",
            name: "Test Hound",
            desc: "2 slot black ice.",
            cost: 100,
            sl: 2,
            hp: 15,
            per: 4,
            spd: 6,
            atk: 2,
            def: 2,
            targets: ["n", "p"], // netrunners and their active programs
            game: {
                onattackhit(ctx) {
                    const dmg = ctx.roll(6); // 1d6
                    if (ctx.targetProgram) ctx.damageprogram(ctx.target, ctx.targetProgram.upid, dmg); // hit an active program
                    else ctx.damage(ctx.target, dmg);                                                    // hit the netrunner
                },
            },
        },
    ],

    hardware: [{
            id: "hw_test_plug",
            name: "Test Plug",
            desc: "1 slot, no effects.",
            cost: 100,
            sl: 1,
        },
        {
            id: "hw_test_compress",
            name: "Compression Chip",
            desc: "Programs that use 2 or more slots use 1 fewer.",
            cost: 300,
            sl: 1,
            maker: {
                onProgramAdd(ctx) {
                    return { ok: true, sl: Math.max(1, ctx.program.sl - 1) };
                },
            },
        },
        {
            id: "hw_test_single",
            name: "Single Attacker Rig",
            desc: "Only one attacker program may be installed.",
            cost: 200,
            sl: 1,
            maker: {
                onProgramAdd(ctx) {
                    if (ctx.program.type !== "attacker") return { ok: true };
                    const has = ctx.installed.some(i => i.kind === "program" && i.def.type === "attacker");
                    return has ? { ok: false, reason: "Single Attacker Rig allows only one attacker." } : { ok: true };
                },
            },
        },
    ],

    effects: [{
        id: "ef_test",
        name: "Test Effect",
        desc: "Placeholder effect.",
    }],

    // actions: abilities a netrunner can use when reveal() says so (see actionhandler.js). global = every netrunner has it.
    // The effect names are hardcoded in ActionHandler.effects (not written yet for eye dee, control, pathfind and slide).
    actions: [{
            id: "act_eye_dee",
            name: "eye dee",
            desc: "looks for hidden files",
            global: true,
            reveal(ctx) { return ctx.objects.some(o => o.type === "file" && o.dv > 0); }, // in a floor with a file with a dv
            effect: "eye_dee_check",
        },
        {
            id: "act_control",
            name: "control",
            desc: "attempts to control control nodes",
            global: true,
            reveal(ctx) { return ctx.objects.some(o => o.type === "control"); }, // in a floor with a control node
            effect: "control_check",
        },
        {
            id: "act_pathfind",
            name: "pathfind",
            desc: "reveals a section of the map",
            global: true,
            reveal(ctx) { return !ctx.inCombat; }, // not in combat
            effect: "pathfind",
        },
        {
            id: "act_slide",
            name: "slide",
            desc: "attempts escape from combat",
            global: true,
            reveal(ctx) { return ctx.inCombat; }, // in combat
            effect: "slide",
        },
        {
            id: "act_meat",
            name: "meat action",
            desc: "skips turn to act outside of net", // narrative
            global: true,
            actcost: 0,
            reveal(ctx) { return ctx.self.act === ctx.self.actmax; },
            game: {
                onuse(ctx) { ctx.self.act = 0; },
            },
        },
        {
            id: "act_skip",
            name: "skip turn",
            desc: "skips rest of turn",
            global: true,
            actcost: 0,
            reveal(ctx) { return ctx.self.act < ctx.self.actmax; },
            game: {
                onuse(ctx) { ctx.self.act = 0; },
            },
        },
    ],
});
