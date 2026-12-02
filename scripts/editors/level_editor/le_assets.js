// le_assets.js - icon images for the level editor canvas.
// SVGs live in content packs: the `icons` collection (core icons are in cdpr_rd.js) and the
// optional `svg` field on black ice programs. Anything without an image falls back to a coloured
// square so the editor never breaks.
//
// draw(ctx, key, x, y, size, color?): with a color the icon is drawn as a silhouette in that color (cached per key + color).
// The fallback square uses the color too.

const LEAssets = (() => {
    const cache = {};   // key -> HTMLImageElement
    const pending = {}; // key -> Promise
    const failed = {};  // key -> true (don't retry / re-warn)
    const tinted = {};  // key|color -> canvas holding the icon filled with that color
    const TINT_SIZE = 128;

    function make(key, svg) {
        if (cache[key]) return Promise.resolve(cache[key]);
        if (failed[key]) return Promise.resolve(null);
        if (pending[key]) return pending[key];
        pending[key] = new Promise(resolve => {
            const img = new Image();
            const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
            img.onload = () => { cache[key] = img; URL.revokeObjectURL(url); delete pending[key]; resolve(img); };
            img.onerror = () => {
                console.warn("[le] SVG load failed:", key);
                failed[key] = true;
                URL.revokeObjectURL(url);
                delete pending[key];
                resolve(null);
            };
            img.src = url;
        });
        return pending[key];
    }

    // loads every active pack icon plus every active black ice svg. Safe to call repeatedly (cached).
    function load() {
        const a = Content.getActive();
        const jobs = [];
        for (const ic of a.icons) if (ic.svg) jobs.push(make(ic.id, ic.svg));
        for (const p of a.programs) {
            if (p.type === "black_ice" && typeof p.svg === "string" && p.svg) jobs.push(make("ice_" + p.id, p.svg));
        }
        return Promise.all(jobs);
    }

    function iconKey(item) {
        if (item.type === "ice") return "ice_" + item.id;
        if (item.type === "control") return "control";
        if (item.type === "netrunner") return "netrunner";
        return "file";
    }

    function tint(key, color) {
        const id = key + "|" + color;
        if (tinted[id]) return tinted[id];
        const img = cache[key];
        if (!img) return null;
        const c = document.createElement("canvas");
        c.width = c.height = TINT_SIZE;
        const g = c.getContext("2d");
        g.drawImage(img, 0, 0, TINT_SIZE, TINT_SIZE);
        g.globalCompositeOperation = "source-in"; // keep only the icon's shape, fill it with the color
        g.fillStyle = color;
        g.fillRect(0, 0, TINT_SIZE, TINT_SIZE);
        tinted[id] = c;
        return c;
    }

    function draw(ctx, key, x, y, size, color) {
        const img = cache[key];
        if (!img) {
            ctx.fillStyle = color || ((key.startsWith("ice_") || key === "netrunner" || key === "lock") ? "#ff0066" : "#00ff41");
            ctx.fillRect(x - size / 2, y - size / 2, size, size);
            return;
        }
        ctx.drawImage(color ? tint(key, color) : img, x - size / 2, y - size / 2, size, size);
    }

    const has = key => !!cache[key]; // is this icon's image loaded?

    return { load, iconKey, draw, has };
})();
