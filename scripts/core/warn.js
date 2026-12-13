// warn.js - a warning popup you can show from anywhere (#pu-warn in index.html). Sits above every other popup.
//
//   Warn.show({ title, lines: [text...], button? })   opens it; one OK button closes it
//   Warn.hide()
//
// Used for things the player must not miss, like the host turning someone away because their content packs don't match (net.js "rejected").

const Warn = (() => {
    const $ = id => document.getElementById(id);
    let wired = false;

    function hide() {
        const pop = $("pu-warn");
        if (pop) pop.style.display = "none";
    }

    function show({ title = "WARNING", lines = [], button = "OK" } = {}) {
        const pop = $("pu-warn");
        if (!pop) { console.warn("[warn]", title, lines); return; }
        if (!wired) { wired = true; $("warn-ok").addEventListener("click", hide); }
        $("warn-title").textContent = String(title).toUpperCase();
        $("warn-body").replaceChildren(...lines.map(l => {
            const d = document.createElement("div");
            d.className = "warn-line";
            d.textContent = String(l);
            return d;
        }));
        $("warn-ok").textContent = String(button).toUpperCase();
        pop.style.display = "flex";
        if (typeof SoundEngine !== "undefined") SoundEngine.play("error");
    }

    return { show, hide };
})();
