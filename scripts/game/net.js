// net.js - PeerJS networking for the game loader (host lobby + clients). Exposes GLNet.
// Load AFTER the PeerJS script and le_state.js (for character sanitizing), BEFORE gameloader.js.
//
// Model: the host is the authority. Clients connect to the host only (star topology), never to each other.
//
//   GLNet.host({ level, options?, verify? }) -> Promise<code>              level is { name, data } (what the loader stores)
//                                        verify(hello) -> null | { reason, detail: [lines] }   checked for every joiner before they are
//                                        admitted (hello.char, hello.packs ...). A refusal is sent to the joiner and raised as "rejected".
//   GLNet.connect({ hostCode, char, packs?, identity? }) -> Promise<{ id, players }>   packs: whatever the host's verify wants (Content.manifest())
//                                        identity: { device, ip } is found automatically (see BANS below), only pass it to override
//                                        a refusal rejects with an Error whose .message is the reason and .detail the lines
//   GLNet.leave()                        -> Promise                         graceful: tells the other side first
//   GLNet.send(data)                     client: to the host. host: to every client.
//   GLNet.sendTo(id, data)               host only
//   GLNet.kick(id) / GLNet.setLocked(b)  host only
//   GLNet.players()                      [{ id, name, team, ping, host }]   id 0 is always the host
//   GLNet.on(event, fn) -> unsubscribe   events below
//   GLNet.role ("host"|"client"|null), .state, .code, .id, .level, .locked
//   GLNet.create(cfg)                    a separate instance (the test page runs host and client in one tab)
//
// Events: status {state, detail, role, code} | players [list] | join {player} | leave {player, reason}
//         rejected {name, reason, detail}   (host) a joiner was turned away by verify
//         blocked {name}                    (host) a banned player tried to come back (no popup: it would be spam)
//
// BANS (host, kept in memory for as long as this host session lives, never saved). A name means nothing (several netrunners can
// share one, and a troll just changes it), so a ban is made of what identifies the PERSON:
//   device    a random id the browser keeps in localStorage: survives a reload
//   ip        the public address the joiner found for itself with a STUN request and put in its hello: survives a new browser
//   observed  what the HOST sees on the connection itself (WebRTC stats). A joiner can't fake this one. Not used when the connection goes
//             through a TURN relay, the address is then the relay's and banning it would ban everybody on that relay.
// Banning someone bans every one of those that is known. A joiner matching ANY of them is refused ("BANNED"), and what the new
// attempt shows is learnt too (new device id, same ip: the new id is banned as well). Nothing beats a new ip AND cleared storage, or
// a joiner who edits his own hello and hides from the host's view, this makes the easy ways back fail.
//   GLNet.ban(id) -> bool     kick + ban the player      GLNet.bannedCount() -> n      GLNet.clearBans()
//         message {from, data} | latency {id, ping} | notice "text" | error Error | closed {reason}
//
// Wire protocol (all messages are objects with a string `t`):
//   client -> host   hello {proto, char, packs?, id?: { device, ip }} | pong {ts} | ping {ts} | app {data} | leave
//   host -> client   welcome {proto, id, players} | reject {reason, detail?} | players {players}
//                    ping {ts} | pong {ts} | app {from, data} | bye {reason}

const GLNet = (() => {
    const PROTO = 1;
    const HOST_ID = 0;
    const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I; 32 chars so a random byte maps without bias

    const DEFAULTS = {
        prefix: "nr-",          // peer ids are prefix + code, so codes can't clash with other apps on the public broker
        codeLength: 5,
        maxPlayers: 8,          // including the host
        maxMsgBytes: 1048576,   // incoming app messages larger than this (as JSON) are dropped (a game view of a big net is a large message)
        brokerTimeout: 10000,   // time allowed to reach the PeerJS broker
        connectTimeout: 25000,  // client: time allowed for open + welcome (ICE can take a while through a relay). host: time allowed for a hello
        hostRetries: 5,         // new random code if one is taken
        pingEvery: 3000,
        silentTimeout: 40000,   // no traffic for this long = peer is gone (generous: a hidden tab's timers can be throttled hard)
        relay: true,            // host re-broadcasts client app messages to the other clients
        cleanChar: null,        // (char) => cleanChar; defaults to LEState.cleanChar
        iceServers: [           // STUN finds your public address; the TURN entry is PeerJS's shared free relay (may be busy or down).
            { urls: "stun:stun.l.google.com:19302" },
            { urls: "stun:global.stun.twilio.com:3478" },
            { urls: ["turn:eu-0.turn.peerjs.com:3478", "turn:us-0.turn.peerjs.com:3478"], username: "peerjs", credential: "peerjsp" },
        ],
        turn: [],               // YOUR relay servers: [{ urls, username, credential }]. Usually set via net_config.js
        peerOptions: {},        // passed to new Peer(): host/port/path/key for your own broker; config overrides iceServers entirely
    };

    const PEER_ERRORS = {
        "peer-unavailable": "HOST NOT FOUND",
        "unavailable-id": "CODE ALREADY IN USE",
        "invalid-id": "INVALID CODE",
        "network": "NETWORK ERROR",
        "server-error": "BROKER ERROR",
        "socket-error": "BROKER CONNECTION ERROR",
        "socket-closed": "BROKER CONNECTION CLOSED",
        "browser-incompatible": "BROWSER NOT SUPPORTED",
        "webrtc": "WEBRTC ERROR",
    };

    const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const isMsg = m => !!m && typeof m === "object" && typeof m.t === "string";

    function randomCode(n) {
        const b = new Uint8Array(n);
        crypto.getRandomValues(b);
        return Array.from(b, x => CODE_CHARS[x % CODE_CHARS.length]).join("");
    }

    // PeerJS errors carry a `type`; turn them into short readable messages and keep the type for callers
    function peerErr(e) {
        // PeerJS raises this on the connection (no type) when ICE fails: signalling worked, the direct path didn't
        if (e && /negotiation of connection/i.test(String(e.message))) {
            const err = new Error("CONNECTION BLOCKED BY NAT/FIREWALL - A TURN RELAY IS NEEDED");
            err.type = "negotiation";
            return err;
        }
        const msg = PEER_ERRORS[e && e.type];
        if (!msg) return e instanceof Error ? e : new Error(String((e && e.message) || e));
        const err = new Error(msg);
        err.type = e.type;
        return err;
    }

    // Counts the ICE candidates a connection gathers, by type, so a failure can say WHY:
    //   host 0            -> the browser is hiding local addresses (Brave shields, WebRTC-blocking extension, VPN)
    //   relay 0           -> no working TURN relay (not configured, wrong credentials, or unreachable)
    //   ICE ERRORS 701 .. -> that STUN/TURN server could not be reached
    function watchIce(conn, turnCount) {
        const pc = conn && conn.peerConnection;
        const counts = { host: 0, srflx: 0, prflx: 0, relay: 0 };
        const errors = [];
        if (pc && pc.addEventListener) {
            pc.addEventListener("icecandidate", e => {
                const cand = e.candidate;
                if (!cand) return;
                const t = cand.type || (/ typ (\w+)/.exec(cand.candidate || "") || [])[1];
                if (t in counts) counts[t]++;
            });
            pc.addEventListener("icecandidateerror", e => {
                if (errors.length < 2) errors.push(`${e.errorCode || "?"}${e.url ? " " + String(e.url).split("?")[0] : ""}`);
            });
        }
        return {
            summary() {
                if (!pc) return "NO ICE INFO";
                const c = counts;
                return `ICE ${pc.iceConnectionState} | host ${c.host} srflx ${c.srflx} relay ${c.relay} | turn configured ${turnCount || 0}` +
                    (errors.length ? ` | ICE ERRORS ${errors.join(", ")}` : "");
            },
        };
    }

    // a public (routable) ip, v4 or v6. Private, loopback, link-local and mDNS ".local" names are no use as an identity.
    function isPublicIp(ip) {
        if (typeof ip !== "string" || ip.length > 45 || /\.local$/i.test(ip)) return false;
        const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
        if (v4) {
            const o = v4.slice(1).map(Number);
            if (o.some(n => n > 255)) return false;
            const [a, b] = o;
            return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
        }
        if (ip.includes(":") && /^[0-9a-f:]+$/i.test(ip)) {
            const l = ip.toLowerCase();
            return !(l === "::" || l === "::1" || /^fe[89ab]/.test(l) || /^f[cd]/.test(l));
        }
        return false;
    }

    // what a joiner says about itself, never trusted: only well-formed values survive
    function cleanIdent(raw) {
        const r = raw && typeof raw === "object" ? raw : {};
        return {
            device: typeof r.device === "string" && /^[a-z0-9-]{16,64}$/i.test(r.device) ? r.device : null,
            ip: isPublicIp(r.ip) ? r.ip : null,
        };
    }

    function create(userCfg) {
        const ext = (typeof window !== "undefined" && window.NET_CONFIG) || {}; // optional net_config.js
        const cfg = { ...DEFAULTS, ...ext, ...userCfg };
        cfg.peerOptions = { ...DEFAULTS.peerOptions, ...ext.peerOptions, ...(userCfg && userCfg.peerOptions) };
        if (!cfg.peerOptions.config) cfg.peerOptions.config = { iceServers: [...cfg.iceServers, ...cfg.turn] };

        const handlers = {};
        let peer = null;
        let role = null;           // "host" | "client" | null
        let state = "idle";        // idle | opening | hosting | connecting | connected
        let code = null;
        let myId = null;
        let level = null;
        let options = {};
        let verify = null; // host: (hello) -> null | { reason, detail }
        let locked = false;
        let timers = [];

        // host side
        const players = new Map(); // id -> { id, name, team, char, conn, ping, lastSeen, ident: { device, ip, observed } }
        const bans = { devices: new Set(), ips: new Set() };
        let nextId = 1;

        // client side
        let hostConn = null;
        let roster = [];
        let lastHost = 0;

        // ---------- events ----------
        function on(ev, fn) {
            (handlers[ev] = handlers[ev] || []).push(fn);
            return () => off(ev, fn);
        }
        function off(ev, fn) {
            const a = handlers[ev];
            const i = a ? a.indexOf(fn) : -1;
            if (i >= 0) a.splice(i, 1);
        }
        function emit(ev, payload) {
            for (const fn of (handlers[ev] || []).slice()) {
                try { fn(payload); } catch (e) { console.error("[net] handler for", ev, e); }
            }
        }
        function setState(s, detail) {
            state = s;
            emit("status", { state: s, detail: detail || "", role, code });
        }

        // ---------- helpers ----------
        function safeSend(conn, msg) {
            if (!conn || !conn.open) return false;
            try { conn.send(msg); return true; } catch (e) { emit("error", peerErr(e)); return false; }
        }

        function sizeOk(data) {
            try { return JSON.stringify(data).length <= cfg.maxMsgBytes; } catch { return false; }
        }

        const clean = c => (cfg.cleanChar || LEState.cleanChar)(c);

        // the address the host itself sees for this connection (null if it can't tell, or if a TURN relay is in the way)
        async function observeIp(conn) {
            try {
                const pc = conn.peerConnection;
                if (!pc || !pc.getStats) return null;
                const stats = await Promise.race([pc.getStats(), new Promise(r => setTimeout(() => r(null), 1500))]);
                if (!stats) return null;
                const byId = new Map();
                stats.forEach(s => byId.set(s.id, s));
                let pair = null;
                stats.forEach(s => { if (s.type === "transport" && s.selectedCandidatePairId) pair = byId.get(s.selectedCandidatePairId) || pair; });
                if (!pair) stats.forEach(s => { if (s.type === "candidate-pair" && (s.selected || (s.nominated && s.state === "succeeded"))) pair = s; });
                const remote = pair && byId.get(pair.remoteCandidateId);
                if (!remote || remote.candidateType === "relay") return null;
                const ip = remote.address || remote.ip;
                return isPublicIp(ip) ? ip : null;
            } catch { return null; }
        }

        function banIdent(ident) {
            let n = 0;
            for (const v of [ident.device]) if (v && !bans.devices.has(v)) { bans.devices.add(v); n++; }
            for (const v of [ident.ip, ident.observed]) if (v && !bans.ips.has(v)) { bans.ips.add(v); n++; }
            return n;
        }

        const isBanned = ident => !!((ident.device && bans.devices.has(ident.device)) || (ident.ip && bans.ips.has(ident.ip)) || (ident.observed && bans.ips.has(ident.observed)));

        // a device id the browser keeps (survives a page reload). Without storage it lasts as long as the page.
        let pageDevice = null;
        function deviceId() {
            const make = () => { const a = new Uint8Array(16); (typeof crypto !== "undefined" ? crypto : { getRandomValues: x => x.map(() => Math.floor(Math.random() * 256)) }).getRandomValues(a); return [...a].map(b => b.toString(16).padStart(2, "0")).join(""); };
            try {
                let d = localStorage.getItem("nr.device");
                if (!d || !/^[a-z0-9-]{16,64}$/i.test(d)) { d = make(); localStorage.setItem("nr.device", d); }
                return d;
            } catch { return pageDevice || (pageDevice = make()); }
        }

        // our own public ip, from a STUN request (no third-party website): the server-reflexive candidate is the address the world sees
        let ipFound = null;
        function discoverIp() {
            if (ipFound) return ipFound;
            return (ipFound = new Promise(resolve => {
                if (typeof RTCPeerConnection === "undefined") return resolve(null);
                let pc = null;
                const finish = ip => { try { pc && pc.close(); } catch {} resolve(ip); };
                const timer = setTimeout(() => finish(null), 2500);
                try {
                    pc = new RTCPeerConnection({ iceServers: cfg.iceServers });
                    pc.createDataChannel("x");
                    pc.onicecandidate = e => {
                        if (!e.candidate) { clearTimeout(timer); return finish(null); }
                        const m = /candidate:\S+ \d+ \w+ \d+ (\S+) \d+ typ (srflx|prflx)/.exec(e.candidate.candidate);
                        if (m && isPublicIp(m[1])) { clearTimeout(timer); finish(m[1]); }
                    };
                    pc.createOffer().then(o => pc.setLocalDescription(o)).catch(() => { clearTimeout(timer); finish(null); });
                } catch { clearTimeout(timer); finish(null); }
            }));
        }

        const identity = () => discoverIp().then(ip => ({ device: deviceId(), ip })).catch(() => ({ device: deviceId(), ip: null }));

        const pub = p => ({ id: p.id, name: p.name, team: p.team, ping: p.ping, host: false }); // (never includes the identity)
        const hostRoster = () => [{ id: HOST_ID, name: "HOST", team: 0, ping: 0, host: true }, ...[...players.values()].map(pub)];

        function openPeer(id) {
            return new Promise((resolve, reject) => {
                const p = id ? new Peer(id, cfg.peerOptions) : new Peer(cfg.peerOptions);
                const finish = (fn, v) => { clearTimeout(timer); p.off("open", onOpen); p.off("error", onErr); fn(v); };
                const onOpen = () => finish(resolve, p);
                const onErr = e => { try { p.destroy(); } catch {} finish(reject, peerErr(e)); };
                const timer = setTimeout(() => {
                    try { p.destroy(); } catch {}
                    finish(reject, new Error("BROKER TIMEOUT"));
                }, cfg.brokerTimeout);
                p.on("open", onOpen);
                p.on("error", onErr);
            });
        }

        // errors and signalling drops after the peer is up. Data connections survive a broker drop,
        // but new clients can't find the host until it reconnects.
        function wirePeer(p) {
            p.on("disconnected", () => {
                if (peer !== p || p.destroyed) return;
                emit("notice", "BROKER LINK LOST - RECONNECTING");
                setTimeout(() => { try { if (peer === p && !p.destroyed) p.reconnect(); } catch {} }, 1000);
            });
            p.on("error", e => { if (peer === p) emit("error", peerErr(e)); });
        }

        function teardown(reason, silent) {
            const wasActive = state !== "idle";
            state = "idle"; // first: close handlers below check the state and must not start a second teardown
            timers.forEach(clearInterval);
            timers = [];

            const conns = [...players.values()].map(p => p.conn);
            players.clear(); // first, so the close events below find nobody to remove
            if (hostConn) conns.push(hostConn);
            for (const c of conns) { try { c.close(); } catch {} }
            try { if (peer) peer.destroy(); } catch {}

            peer = null; hostConn = null; role = null; code = null; myId = null;
            level = null; options = {}; locked = false; nextId = 1; roster = [];

            if (!silent && wasActive) emit("closed", { reason });
            setState("idle", reason);
        }

        // ---------- host ----------
        async function host(o = {}) {
            if (state !== "idle") throw new Error("ALREADY ACTIVE");
            if (typeof Peer === "undefined") throw new Error("PEERJS NOT LOADED");
            if (!o.level) throw new Error("NO LEVEL");
            if (!cfg.cleanChar && typeof LEState === "undefined") throw new Error("LESTATE NOT LOADED");

            role = "host";
            level = o.level;
            options = o.options || {};
            verify = typeof o.verify === "function" ? o.verify : null;
            myId = HOST_ID;
            setState("opening");

            try {
                let lastErr = null;
                for (let i = 0; i < cfg.hostRetries && !peer; i++) {
                    const c = randomCode(cfg.codeLength);
                    try { peer = await openPeer(cfg.prefix + c); code = c; } catch (e) {
                        lastErr = e;
                        if (e.type !== "unavailable-id") throw e;
                    }
                }
                if (!peer) throw lastErr || new Error("COULD NOT OPEN HOST");
            } catch (e) {
                teardown("host failed", true);
                throw e;
            }

            wirePeer(peer);
            peer.on("connection", onIncoming);
            timers.push(setInterval(hostTick, cfg.pingEvery));
            setState("hosting");
            return code;
        }

        function onIncoming(conn) {
            let player = null;
            let admitting = false; // the hello is being looked at (its connection is being measured): ignore a second one
            let closed = false;
            const diag = watchIce(conn, cfg.turn.length);
            emit("notice", "INCOMING CONNECTION");
            const helloTimer = setTimeout(() => {
                if (player) return;
                emit("notice", `PLAYER NEVER SENT HELLO [${diag.summary()}]`);
                try { conn.close(); } catch {}
            }, cfg.connectTimeout);

            conn.on("data", raw => {
                if (!isMsg(raw)) return;
                if (!player) {
                    if (raw.t !== "hello" || admitting) return;
                    admitting = true;
                    clearTimeout(helloTimer);
                    observeIp(conn).then(observed => { if (!closed) player = admit(conn, raw, observed); });
                    return;
                }
                player.lastSeen = now();
                fromClient(player, raw);
            });

            const gone = () => {
                closed = true;
                clearTimeout(helloTimer);
                if (player) removePlayer(player, "left");
            };
            conn.on("close", gone);
            conn.on("error", gone);
        }

        function admit(conn, hello, observed) {
            const refuse = (reason, detail) => {
                safeSend(conn, { t: "reject", reason, detail: Array.isArray(detail) ? detail.slice(0, 12).map(s => String(s).slice(0, 200)) : undefined });
                setTimeout(() => { try { conn.close(); } catch {} }, 250); // let the reject get out first
                return null;
            };
            if (hello.proto !== PROTO) return refuse("VERSION MISMATCH");

            const ident = { ...cleanIdent(hello.id), observed: observed || null };
            if (isBanned(ident)) {
                banIdent(ident); // what is new about this attempt (another device id from the same ip...) is banned as well
                let name = "UNKNOWN";
                try { name = clean(hello.char).name; } catch {}
                emit("blocked", { name });
                return refuse("BANNED", ["you have been banned from this game"]);
            }
            if (verify) { // the host's own checks (content packs...): a failure means the joiner never gets in
                let bad = null;
                try { bad = verify(hello); } catch (e) { bad = { reason: "VERIFY FAILED", detail: [String((e && e.message) || e)] }; }
                if (bad) {
                    let name = "UNKNOWN";
                    try { name = clean(hello.char).name; } catch {}
                    const detail = Array.isArray(bad.detail) ? bad.detail : [];
                    emit("rejected", { name, reason: String(bad.reason || "REFUSED"), detail });
                    return refuse(String(bad.reason || "REFUSED"), detail);
                }
            }
            if (locked) return refuse("LOBBY LOCKED");
            if (players.size + 1 >= cfg.maxPlayers) return refuse("LOBBY FULL");

            const char = clean(hello.char); // never trust what a client sends
            const p = { id: nextId++, name: char.name, team: char.team, char, conn, ping: null, lastSeen: now(), ident };
            players.set(p.id, p);

            safeSend(conn, { t: "welcome", proto: PROTO, id: p.id, players: hostRoster() });
            emit("join", { player: pub(p) });
            broadcastRoster();
            return p;
        }

        function fromClient(p, msg) {
            switch (msg.t) {
                case "pong":
                    if (typeof msg.ts === "number") {
                        p.ping = Math.max(0, Math.round(now() - msg.ts));
                        emit("latency", { id: p.id, ping: p.ping });
                    }
                    break;
                case "ping":
                    safeSend(p.conn, { t: "pong", ts: msg.ts });
                    break;
                case "app":
                    if (!sizeOk(msg.data)) return;
                    emit("message", { from: p.id, data: msg.data });
                    if (cfg.relay) broadcast({ t: "app", from: p.id, data: msg.data }, p.id);
                    break;
                case "leave":
                    removePlayer(p, "left");
                    break;
            }
        }

        function broadcast(msg, exceptId) {
            let n = 0;
            for (const p of players.values()) if (p.id !== exceptId && safeSend(p.conn, msg)) n++;
            return n;
        }

        function broadcastRoster() {
            const list = hostRoster();
            broadcast({ t: "players", players: list });
            emit("players", list);
        }

        function removePlayer(p, reason) {
            if (!players.has(p.id)) return;
            players.delete(p.id);
            try { p.conn.close(); } catch {}
            emit("leave", { player: pub(p), reason });
            broadcastRoster();
        }

        function hostTick() {
            const t = now();
            for (const p of [...players.values()]) {
                if (t - p.lastSeen > cfg.silentTimeout) { removePlayer(p, "timeout"); continue; }
                safeSend(p.conn, { t: "ping", ts: t });
            }
            if (players.size) broadcastRoster(); // carries the latest ping values
        }

        // ---------- client ----------
        async function connect(o = {}) {
            if (state !== "idle") throw new Error("ALREADY ACTIVE");
            if (typeof Peer === "undefined") throw new Error("PEERJS NOT LOADED");
            const hostCode = String(o.hostCode || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
            if (hostCode.length !== cfg.codeLength) throw new Error("INVALID CODE");

            role = "client";
            code = hostCode;
            setState("connecting");

            const identP = Promise.resolve(o.identity || identity()); // found while the peer connects (a STUN request): the hello carries it
            try { peer = await openPeer(null); } catch (e) { teardown("connect failed", true); throw e; }

            return new Promise((resolve, reject) => {
                let done = false;
                let diag = null;
                const timer = setTimeout(() => fail(new Error("CONNECTION TIMED OUT"), true), cfg.connectTimeout);
                const fail = (err, withDiag) => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    if (withDiag && diag && err instanceof Error) err.message += ` [${diag.summary()}]`; // before teardown closes the connection
                    teardown("connect failed", true);
                    reject(err instanceof Error ? err : new Error(String(err)));
                };

                peer.on("error", e => { if (!done) fail(peerErr(e)); });

                const conn = peer.connect(cfg.prefix + hostCode, { reliable: true }); // ordered + reliable: the level arrives intact
                hostConn = conn;
                diag = watchIce(conn, cfg.turn.length);

                conn.on("open", () => identP.then(id => safeSend(conn, { t: "hello", proto: PROTO, char: o.char, packs: o.packs, id })));
                conn.on("error", e => { if (!done) fail(peerErr(e), true); else emit("error", peerErr(e)); });
                conn.on("close", () => {
                    if (!done) fail(new Error("HOST CLOSED THE CONNECTION"), true);
                    else if (state === "connected") teardown("HOST DISCONNECTED");
                });

                conn.on("data", msg => {
                    if (!isMsg(msg)) return;
                    lastHost = now();
                    switch (msg.t) {
                        case "welcome":
                            if (done) return;
                            done = true;
                            clearTimeout(timer);
                            myId = msg.id;
                            roster = Array.isArray(msg.players) ? msg.players : [];
                            wirePeer(peer);
                            timers.push(setInterval(() => {
                                if (now() - lastHost > cfg.silentTimeout) teardown("HOST TIMED OUT");
                            }, 1000));
                            setState("connected");
                            emit("players", roster);
                            resolve({ id: myId, players: roster });
                            break;
                        case "reject":
                            { const err = new Error(String(msg.reason || "REJECTED")); if (Array.isArray(msg.detail)) err.detail = msg.detail.map(String).slice(0, 12); fail(err); }
                            break;
                        case "players":
                            if (!Array.isArray(msg.players)) return;
                            roster = msg.players;
                            emit("players", roster);
                            break;
                        case "ping":
                            safeSend(conn, { t: "pong", ts: msg.ts });
                            break;
                        case "pong":
                            if (typeof msg.ts === "number") emit("latency", { id: HOST_ID, ping: Math.max(0, Math.round(now() - msg.ts)) });
                            break;
                        case "app":
                            if (done && sizeOk(msg.data)) emit("message", { from: msg.from, data: msg.data });
                            break;
                        case "bye":
                            if (done) teardown(String(msg.reason || "HOST CLOSED"));
                            break;
                    }
                });
            });
        }

        // ---------- shared actions ----------
        async function leave() {
            if (state === "idle") return;
            if (role === "host") broadcast({ t: "bye", reason: "HOST CLOSED" });
            else if (hostConn) safeSend(hostConn, { t: "leave" });
            await sleep(150); // give the goodbye time to leave before the connection is destroyed
            teardown("LEFT");
        }

        function send(data) {
            if (role === "host") return broadcast({ t: "app", from: HOST_ID, data }) > 0;
            if (role === "client" && state === "connected") return safeSend(hostConn, { t: "app", data });
            return false;
        }

        function sendTo(id, data) {
            const p = role === "host" ? players.get(id) : null;
            return p ? safeSend(p.conn, { t: "app", from: HOST_ID, data }) : false;
        }

        function kick(id, reason = "KICKED") {
            const p = role === "host" ? players.get(id) : null;
            if (!p) return false;
            safeSend(p.conn, { t: "bye", reason });
            setTimeout(() => removePlayer(p, reason === "KICKED" ? "kicked" : "banned"), 150);
            return true;
        }

        // kick and ban: they can't come back with this device, this ip, or the address the host saw them on
        function ban(id) {
            const p = role === "host" ? players.get(id) : null;
            if (!p) return false;
            banIdent(p.ident);
            return kick(id, "BANNED");
        }

        function setLocked(b) { if (role === "host") locked = !!b; return locked; }

        return {
            host, connect, leave, send, sendTo, kick, ban, setLocked, on, off,
            deviceOf: id => (role === "host" && players.get(id) ? players.get(id).ident.device : null), // the device id a joiner sent (to give a returning player their netrunner back)
            charOf: id => (role === "host" && players.get(id) ? players.get(id).char : null), // the (cleaned) character a joiner sent
            bannedCount: () => bans.devices.size + bans.ips.size,
            clearBans: () => { bans.devices.clear(); bans.ips.clear(); },
            players: () => (role === "host" ? hostRoster() : roster.slice()),
            get role() { return role; },
            get state() { return state; },
            get code() { return code; },
            get id() { return myId; },
            get level() { return level; },
            get locked() { return locked; },
            config: cfg,
        };
    }

    const api = create();
    api.create = create;
    return api;
})();

window.GLNet = GLNet; // top-level const isn't a window property, and gameloader.js looks it up on window
