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
        { id: "virus",     name: "Virus",        svg: `` }, // shown on a core the viewer's team has infected (empty = green box for now)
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
            aipriority: 1, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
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
        // base boosters. Each adds its status to the user while active; the status adds +2 to one kind of check through
        // onpreroll (hooks.js). Two copies active = two status instances = +4 (they stack).
        {
            id: "bs_speedy_gonzales",
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
            type: "booster",
            name: "speedy gonzales",
            desc: "increases slide checks by +2",
            cost: 20,
            sl: 1,
            hp: 7,
            status: "st_speedy_gonzales",
        },
        {
            id: "bs_see_ya",
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
            type: "booster",
            name: "see ya",
            desc: "increases pathfinder checks by +2",
            cost: 20,
            sl: 1,
            hp: 7,
            status: "st_see_ya",
        },
        {
            id: "bs_worm",
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
            type: "booster",
            name: "worm",
            desc: "increases backdoor checks by +2",
            cost: 20,
            sl: 1,
            hp: 7,
            status: "st_worm",
        },
        {
            id: "bs_test_boost",
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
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
            aipriority: 5, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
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
            aipriority: 3, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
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
            aipriority: 4, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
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
            aipriority: 5, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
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

    // statuses: held by entities (see statushandler.js). Their hooks are in `game`.
    // rollKind: "slide" (slidehandler.js) | "pathfind" (actioneffects.js) | "backdoor" = the roll that gets past a firewall / locked connection (netrunnerhandler.js)
    statuses: [{
            id: "st_speedy_gonzales",
            name: "speedy gonzales",
            desc: "booster status: +2 to slide checks while the booster is active",
            game: {
                onpreroll(ctx) { if (ctx.rollKind === "slide") ctx.rollBonus += 2; },
            },
        },
        {
            id: "st_see_ya",
            name: "see ya",
            desc: "booster status: +2 to pathfinder checks while the booster is active",
            game: {
                onpreroll(ctx) { if (ctx.rollKind === "pathfind") ctx.rollBonus += 2; },
            },
        },
        {
            id: "st_worm",
            name: "worm",
            desc: "booster status: +2 to backdoor checks while the booster is active",
            game: {
                onpreroll(ctx) { if (ctx.rollKind === "backdoor") ctx.rollBonus += 2; },
            },
        },
    ],

    // actions: abilities a netrunner can use when reveal() says so (see actionhandler.js). global = every netrunner has it.
    // The effect names are hardcoded: actioneffects.js (eye dee, control, pathfind, copy, plant / destroy virus) and slidehandler.js (slide).
    // `each(ctx, object)` makes an action per-object: it shows up once for every object it returns true for (control <node>, copy <file>).
    actions: [{
            id: "act_eye_dee",
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
            name: "eye dee",
            desc: "finds hidden files on the same floor",
            global: true,
            reveal(ctx) { return ctx.objects.some(o => ctx.hidden(o)); }, // on a floor with a file the team hasn't found yet
            effect: "eye_dee_check", // 1d10 + interface + bonus: finds every hidden file here with dv < the roll
        },
        {
            id: "act_control",
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
            name: "control",
            desc: "activates control node",
            global: true,
            each(ctx, o) { return o.type === "control" && !ctx.controlled(o); }, // one "control <node>" per node here the team doesn't control yet
            effect: "control_check", // 1d10 + interface + bonus: the team controls the node if its dv < the roll
        },
        {
            id: "act_pathfind",
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
            name: "pathfind",
            desc: "reveals a portion of the net to you",
            global: true,
            reveal(ctx) { return !ctx.inCombat; }, // not in combat
            effect: "pathfind", // 1d10 + interface + bonus: reveals floors that many connections away, stopped by firewalls it can't beat
        },
        {
            id: "act_copy",
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
            name: "copy",
            desc: "copies file to teams deck",
            global: true,
            each(ctx, o) { return o.type === "file" && !ctx.hidden(o) && !ctx.inInventory(o); }, // one "copy <file>" per visible file here not in the inventory
            effect: "copy_file", // adds the file to the team's inventory
        },
        {
            id: "act_plant_virus",
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
            name: "plant virus",
            desc: "infects a net core with a virus",
            global: true,
            each(ctx, o) { return o.type === "core" && ctx.self.team !== 0; }, // one per core on the floor, not for the net's owners
            effect: "plant_virus", // 1d10 + interface + virus bonus, stored under the team; a better roll later replaces it
        },
        {
            id: "act_destroy_virus",
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
            name: "destroy virus",
            desc: "destroys viral infections in your core",
            global: true,
            reveal(ctx) { return ctx.self.team === 0 && ctx.virusHere; }, // net owners, on a floor with an infected core
            effect: "destroy_virus", // 1d10 + interface + eye dee bonus: destroys every virus here with a lower roll
        },
        {
            id: "act_slide",
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
            name: "slide",
            desc: "attempts escape from combat",
            global: true,
            reveal(ctx) { return ctx.inCombat && !ctx.self.sliding; }, // in combat, and not already sliding
            effect: "slide", // then a normal travel command; once out, 1d10 + interface + bonus vs each hostile ice's 1d10 + per (slidehandler.js)
        },
        {
            id: "act_meat",
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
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
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (aihandler.js)
            name: "skip turn",
            desc: "skips rest of turn",
            global: true,
            actcost: 0,
            reveal(ctx) { return ctx.self.act < ctx.self.actmax; },
            game: {
                onuse(ctx) { ctx.self.act = 0; },
            },
        },
        {
            id: "act_jackout", // keep it the LAST action: it is listed below all the others
            aipriority: 0, // NPC netrunner AI: higher = used first, 0 = never (the attackers jack out by themselves when they are done, aihandler.js)
            name: "jack out",
            desc: "leaves the net and ends your turn. In combat it is an unsafe jackout: you are traced back to your spawn and every enemy black ice on the way hits you",
            global: true,
            actcost: 0,
            effect: "jackout", // jackouthandler.js
        },
    ],
});
