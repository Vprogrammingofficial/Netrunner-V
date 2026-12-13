//screens hash-based routing so browser back/forward works
const sfx = n => { if (typeof SoundEngine !== "undefined") SoundEngine.play(n); }; // sound is optional

//screens that never play page sounds (entering or leaving them is silent)
const NO_PAGE_SFX = new Set(["screen-gm", "screen-ph"]);

//one sound per screen change: page_close when landing on the main menu, page_open otherwise
function pageSfx(prevEl, nextId) {
    if (!prevEl || prevEl.id === nextId) return;
    if (NO_PAGE_SFX.has(nextId) || NO_PAGE_SFX.has(prevEl.id)) return;
    sfx(nextId === "screen-mm" ? "page_close" : "page_open");
}
const HASH_TO_SCREEN = {
    "netrunnermaker": "screen-ne",
    "game": "screen-gm",
    "playerhost": "screen-ph",
    "leveleditor": "screen-le",
    "gameloader": "screen-gl",
    "mainmenu": "screen-mm",
};

const SCREEN_TO_HASH = {};
for (const [hash, id] of Object.entries(HASH_TO_SCREEN)) {
    SCREEN_TO_HASH[id] = hash;
}

//each screen registers an init (first visit only) and enter (every visit) function
//e.g. registerScreen('screen-ne', { init: initNetrunnerMaker, enter: enterNetrunnerMaker })
const SCREEN_HOOKS = {};
const _screenInited = {};

function registerScreen(id, hooks) {
    SCREEN_HOOKS[id] = hooks;
}

//called every time a screen becomes active
function onScreenEnter(id) {
    Store.set("session.screen", id);

    const hooks = SCREEN_HOOKS[id];
    if (!hooks) return;
    if (hooks.init && !_screenInited[id]) {
        _screenInited[id] = true;
        hooks.init();
    }
    if (hooks.enter) hooks.enter();
}

//sets which screen is visible (no history, no hooks)
function _activate(id) {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    const target = document.getElementById(id);
    if (target) target.classList.add('active');
}

//navs to screen adds history for b/f
function showScreen(id) {
    const prev = document.querySelector(".screen.active");
    _activate(id);
    const hash = SCREEN_TO_HASH[id] || "mainmenu";
    if (location.hash !== "#" + hash) history.pushState(null, "", "#" + hash);
    onScreenEnter(id);
    pageSfx(prev, id);
}

//syncs screen to any other hash change (back/forward)
window.addEventListener("hashchange", () => {
    const raw = location.hash.replace("#", "").toLowerCase();
    const id = HASH_TO_SCREEN[raw] || "screen-mm";
    const prev = document.querySelector(".screen.active");
    _activate(id);
    onScreenEnter(id);
    pageSfx(prev, id);
});

//popups
function showPopup(id, quiet) {
    document.getElementById(id).style.display = 'flex';
    Store.set("session.popup", id);
    if (!quiet) sfx("popup_open");
}

function hidePopup(id) {
    document.getElementById(id).style.display = 'none';
    sfx("popup_close");
    if (Store.get("session.popup") === id) Store.delete("session.popup");
}

//restores screen + popup on reload. Call once, AFTER all screen scripts have registered.
function restoreSession() {
    const raw = location.hash.replace("#", "").toLowerCase();
    //hash wins if present, otherwise fall back to the last saved screen
    let id = HASH_TO_SCREEN[raw] || Store.get("session.screen") || "screen-mm";
    if (!document.getElementById(id)) id = "screen-mm";
    _activate(id);
    history.replaceState(null, "", "#" + (SCREEN_TO_HASH[id] || "mainmenu"));
    onScreenEnter(id);

    const popup = Store.get("session.popup");
    if (popup && document.getElementById(popup)) showPopup(popup, true); //quiet: restoring after a reload
    else Store.delete("session.popup");
}

//escape: closes the open popup. With no popup open it leaves the current screen:
//level editor / game loader / netrunner maker -> main menu, game -> game loader
const ESCAPE_TO = {
    "screen-le": "screen-mm",
    "screen-gl": "screen-mm",
    "screen-ne": "screen-mm",
    "screen-gm": "screen-gl",
};

//the popup on top (popups are stacked in page order, so the last open one is the top one)
function topOpenPopup() {
    let top = null;
    document.querySelectorAll(".popup").forEach(p => { if (p.style.display === "flex") top = p; });
    return top;
}

function closePopupEl(p) {
    if (p.id === "pu-saveload" && typeof SaveLoad !== "undefined") SaveLoad.close(); //it has its own timers to clear
    else hidePopup(p.id);
}

function leaveScreen(id) {
    const target = ESCAPE_TO[id];
    if (!target) return;
    if (id === "screen-gm" && typeof Player !== "undefined") Player.leave(); //stops the game, then shows the game loader
    else showScreen(target);
}

document.addEventListener("keydown", e => {
    if (e.key !== "Escape" || e.repeat) return;
    const popup = topOpenPopup();
    if (popup) { closePopupEl(popup); return; }
    const screen = document.querySelector(".screen.active");
    if (screen) leaveScreen(screen.id);
});
