// le_input.js - mouse + keyboard for the level editor canvas. Turns input into LEState / LECamera calls.

const LEInput = (() => {
    const KEYS = { s: "select", f: "floor", c: "connection", t: "delete" };
    const sfx = n => { if (typeof SoundEngine !== "undefined") SoundEngine.play(n); }; // sound is optional

    let canvas = null;
    let drag = null; // { type: "pan", x, y } | { type: "move", id, dx, dy }

    const isActive = () => {
        const s = document.getElementById("screen-le");
        return !!s && s.classList.contains("active");
    };

    function local(e) {
        const r = canvas.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    // pan with either mouse button. The one exception: with SELECT, dragging the
    // already-selected floor moves it (double-click selects, then drag moves).
    function onDown(e) {
        if (e.button !== 0 && e.button !== 2) return;

        if (e.button === 0) {
            const v = LEState.getView();
            if (v.tool === "select" && v.selected && v.selected.kind === "floor") {
                const p = local(e);
                const w = LECamera.toWorld(p.x, p.y);
                const floor = LEState.floorAt(w.x, w.y);
                if (floor && floor.id === v.selected.id && floor.type !== "entrance") {
                    drag = { type: "move", id: floor.id, dx: floor.x - w.x, dy: floor.y - w.y };
                    return;
                }
            }
        }
        drag = { type: "pan", x: e.clientX, y: e.clientY };
        canvas.classList.add("grabbing");
    }

    // tools act on double-click
    function onDblClick(e) {
        if (e.button !== 0) return;
        const p = local(e);
        const w = LECamera.toWorld(p.x, p.y);
        const v = LEState.getView();

        switch (v.tool) {
            case "select": {
                const floor = LEState.floorAt(w.x, w.y);
                if (floor) { LEState.select({ kind: "floor", id: floor.id }); return; }
                const conn = LEState.connectionAt(w.x, w.y);
                LEState.select(conn ? { kind: "connection", id: conn.id } : null);
                return;
            }
            case "floor":
                LEState.addFloor(w.x, w.y);
                sfx("room_created");
                return;
            case "connection": {
                const floor = LEState.floorAt(w.x, w.y);
                if (!floor) { LEState.setConnecting(null); return; } // double-click empty space cancels
                if (v.connecting === null) {
                    LEState.setConnecting(floor.id);
                    sfx("connection_start");
                } else if (v.connecting !== floor.id) {
                    sfx(LEState.addConnection(v.connecting, floor.id) ? "connection_complete" : "error"); // error: pair already linked
                    LEState.setConnecting(null);
                }
                return;
            }
            case "delete": {
                const floor = LEState.floorAt(w.x, w.y);
                if (floor) { sfx(LEState.deleteFloor(floor.id) ? "room_removed" : "error"); return; } // entrance is refused by the state
                const conn = LEState.connectionAt(w.x, w.y);
                if (conn && LEState.deleteConnection(conn.id)) sfx("connection_broken");
                return;
            }
        }
    }

    // move/up live on window so releasing outside the canvas can't leave a drag stuck
    function onMove(e) {
        if (!drag) return;
        if (drag.type === "pan") {
            LECamera.panBy(e.clientX - drag.x, e.clientY - drag.y);
            drag.x = e.clientX;
            drag.y = e.clientY;
        } else {
            const p = local(e);
            const w = LECamera.toWorld(p.x, p.y);
            LEState.moveFloor(drag.id, w.x + drag.dx, w.y + drag.dy);
        }
    }

    function endDrag() {
        if (!drag) return;
        if (drag.type === "pan") LECamera.save();
        else LEState.endMove();
        drag = null;
        canvas.classList.remove("grabbing");
    }

    function onWheel(e) {
        e.preventDefault();
        const p = local(e);
        LECamera.zoomAt(p.x, p.y, e.deltaY > 0 ? 0.9 : 1.1);
        LECamera.save();
    }

    function onKey(e) {
        if (!isActive()) return;
        const t = e.target && e.target.tagName;
        if (t === "INPUT" || t === "TEXTAREA" || t === "SELECT") return;
        if (e.ctrlKey || e.metaKey || e.altKey) return; // leave Ctrl+C etc. alone

        const k = e.key.toLowerCase();
        if (KEYS[k]) { LEState.setTool(KEYS[k]); return; }

        if (k === "delete" || k === "backspace") {
            const s = LEState.getView().selected;
            if (!s) return;
            e.preventDefault();
            if (s.kind === "floor") sfx(LEState.deleteFloor(s.id) ? "room_removed" : "error");
            else if (LEState.deleteConnection(s.id)) sfx("connection_broken");
        }
    }

    function init(c) {
        canvas = c;
        canvas.addEventListener("mousedown", onDown);
        canvas.addEventListener("dblclick", onDblClick);
        canvas.addEventListener("contextmenu", e => e.preventDefault());
        canvas.addEventListener("wheel", onWheel, { passive: false });
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", endDrag);
        window.addEventListener("blur", endDrag);
        document.addEventListener("keydown", onKey);
    }

    return { init };
})();
