// netgame.js - carries a game over GLNet (net.js). Host and client halves.
//
// The game messages are the same ones the solo game uses (AutoHost <-> Player), put inside GLNet app messages:
//   host -> player   { g: "msg", m: <AutoHost message: { kind: "init" | "update", ... }> }     one per player (sendTo)
//   player -> host   { g: "cmd", cmd: <a GameCore command> }
// The host takes the sender from the connection (GLNet's `from`), never from the message, so nobody can play someone else's turn.
//
// HOST  (playerhost.js)   NetGame.hostStart()  AutoHost.addPlayer for everybody who joins (their character comes from GLNet.charOf), removePlayer
//                         for everybody who leaves, every "cmd" goes to AutoHost.command.  NetGame.hostStop()
// CLIENT (player.js)      NetGame.clientLink() is the link Player.start takes. It listens from the moment this file loads (not from the
//                         moment the game screen opens), because the host sends the first messages as soon as the welcome has gone out;
//                         whatever arrives before the player is ready is kept and handed over when the link gets its handler.

const NetGame = (() => {
    const net = () => window.GLNet;

    // ---------- host ----------
    let hostHandlers = null;

    function add(p) {
        const n = net();
        const char = n.charOf(p.id);
        if (!char) return;
        AutoHost.addPlayer(p.id, char, msg => n.sendTo(p.id, { g: "msg", m: msg }), n.deviceOf(p.id)); // (the device: a returning player gets their netrunner back)
    }

    function hostStart() {
        const n = net();
        if (!n || n.role !== "host" || hostHandlers) return false;
        hostHandlers = {
            join: e => add(e.player),
            leave: e => AutoHost.removePlayer(e.player.id),
            message: e => {
                const d = e.data;
                if (d && d.g === "cmd" && d.cmd && typeof d.cmd === "object") AutoHost.command(e.from, d.cmd);
            },
        };
        for (const [ev, fn] of Object.entries(hostHandlers)) n.on(ev, fn);
        for (const p of n.players()) if (!p.host) add(p); // somebody got in before this screen was up
        return true;
    }

    function hostStop() {
        const n = net();
        if (n && hostHandlers) for (const [ev, fn] of Object.entries(hostHandlers)) n.off(ev, fn);
        hostHandlers = null;
    }

    // ---------- client ----------
    const buffer = [];
    let consumer = null;

    function onHostMessage(e) {
        const n = net();
        if (!n || n.role !== "client") return;
        const d = e.data;
        if (!d || d.g !== "msg" || !d.m) return;
        if (consumer) consumer(d.m);
        else { buffer.push(d.m); if (buffer.length > 200) buffer.shift(); }
    }

    function clientLink() {
        return {
            connect() {}, // already joined: the host sends init by itself
            send: cmd => { const n = net(); return !!n && n.send({ g: "cmd", cmd }); },
            onMessage: fn => { consumer = fn; for (const m of buffer.splice(0)) fn(m); },
            close: () => { consumer = null; buffer.length = 0; },
        };
    }

    if (net()) net().on("message", onHostMessage);

    return { hostStart, hostStop, clientLink };
})();
