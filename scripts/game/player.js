// player.js - the local player. Sends its character to the host, receives the host's messages and passes them to the UI.
// Keeps the current world data (the latest known-world view from the host) that the UI's canvas draws.
// Controls will turn input into commands and call send(); nothing is wired to input yet.
//
// link = { connect(char), send(cmd), onMessage(fn), close() }
// Player.localLink(puid) is the solo link (in-process AutoHost). NetGame.clientLink() is the network one (a joined GLNet connection).
// Modes (what the game loader stored in session.game): "solo" starts the in-process host, "connect" plays on a host already joined.
// ("host" has its own screen, playerhost.js.) If the connection closes the player is told why and is back at the game loader.

const Player = (() => {
    const GAME_PATH = "session.game";
    const SOLO_ID = 1; // 0 is the host

    let link = null;
    let worldData = null;

    function localLink(puid) {
        const handlers = [];
        const deliver = msg => queueMicrotask(() => handlers.slice().forEach(h => h(msg)));
        return {
            connect: char => AutoHost.connect(puid, char, deliver),
            send: cmd => queueMicrotask(() => AutoHost.command(puid, cmd)),
            onMessage: fn => handlers.push(fn),
            close: () => AutoHost.detach(puid),
        };
    }

    function send(cmd) {
        if (!link) return false;
        link.send(cmd);
        return true;
    }

    function onMessage(m) {
        if (!m || typeof m !== "object" || !link) return;
        if (m.kind === "init") PlayerUI.init(m);
        else if (m.kind === "update") { worldData = m.view; PlayerUI.update(m.view, m.yourTurn, m.events); }
    }

    function stop() {
        if (link) link.close();
        link = null;
        worldData = null;
        PlayerUI.reset();
    }

    function start(lnk, char) {
        stop();
        link = lnk;
        PlayerUI.start(() => worldData, send);
        link.onMessage(onMessage);
        link.connect(char);
    }

    let unwatch = null;

    function leave() {
        stop();
        AutoHost.stop();
        if (unwatch) { unwatch(); unwatch = null; }
        const net = window.GLNet;
        if (net && net.role === "client" && net.state !== "idle") net.leave(); // leaving the game leaves the host
        Store.delete(GAME_PATH);
        showScreen("screen-gl");
    }

    // a joined game: when the connection is lost (kicked, banned, the host closed it...) say why and go back
    function watch(net) {
        if (unwatch) unwatch();
        const onClosed = e => {
            unwatch = null;
            net.off("closed", onClosed);
            stop();
            Store.delete(GAME_PATH);
            if (typeof Warn !== "undefined") Warn.show({ title: "DISCONNECTED", lines: [String((e && e.reason) || "CONNECTION LOST")] });
            showScreen("screen-gl");
        };
        net.on("closed", onClosed);
        unwatch = () => net.off("closed", onClosed);
    }

    // the death / jack out screen: RESTART starts the same solo game again from scratch, QUIT goes back to the main menu
    function restart() { enter(); }

    function quit() {
        stop();
        AutoHost.stop();
        if (unwatch) { unwatch(); unwatch = null; }
        const net = window.GLNet;
        if (net && net.role === "client" && net.state !== "idle") net.leave();
        Store.delete(GAME_PATH);
        showScreen("screen-mm");
    }

    // entering #screen-gm: read what the loader stored and start a solo game, or play on the host we have joined
    function enter() {
        const game = Store.get(GAME_PATH);
        if (game && game.mode === "solo" && game.level && game.char) {
            AutoHost.start({ level: game.level, solo: true });
            start(localLink(SOLO_ID), game.char);
            return;
        }
        const net = window.GLNet;
        if (game && game.mode === "connect" && game.char && net && net.role === "client" && net.state === "connected") {
            watch(net);
            start(NetGame.clientLink(), game.char);
            return;
        }
        stop();
        showScreen("screen-gl"); // nothing to play (a reload loses the connection)
    }

    registerScreen("screen-gm", { enter });

    return { start, stop, leave, restart, quit, send, localLink, worldData: () => worldData, inCombat: () => !!(worldData && worldData.combat) };
})();
