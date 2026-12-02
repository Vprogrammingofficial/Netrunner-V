// player.js - the local player. Sends its character to the host, receives the host's messages and passes them to the UI.
// Keeps the current world data (the latest known-world view from the host) that the UI's canvas draws.
// Controls will turn input into commands and call send(); nothing is wired to input yet.
//
// link = { connect(char), send(cmd), onMessage(fn), close() }
// Player.localLink(puid) is the solo link (in-process AutoHost). A network link will wrap GLNet instead.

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

    function leave() {
        stop();
        AutoHost.stop();
        Store.delete(GAME_PATH);
        showScreen("screen-gl");
    }

    // entering #screen-gm: read what the loader stored and start a solo game
    function enter() {
        const game = Store.get(GAME_PATH);
        if (!game || game.mode !== "solo" || !game.level || !game.char) { stop(); showScreen("screen-gl"); return; }
        AutoHost.start({ level: game.level, solo: true });
        start(localLink(SOLO_ID), game.char);
    }

    registerScreen("screen-gm", { enter });

    return { start, stop, leave, send, localLink, worldData: () => worldData, inCombat: () => !!(worldData && worldData.combat) };
})();
