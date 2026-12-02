// statushandler.js - statuses on entities. HOST SIDE ONLY.
//
// Every entity has a status section, keyed by suid (status unique id, a counter in world.nextSuid):
//   entity.status = { "1": { source: "st_exmp_turndam", data: { ... } }, "2": { ... } }
//   source: the id of the status in the `statuses` content collection (its name, description and game hooks)
//   data:   anything the status wants to remember (counters and so on). Starts as a copy of the content item's `data`
//           (if it has one) overlaid with the data passed to add().
// Adding the same status twice makes two separate instances (they stack). A status's hooks can check for others themselves.
//
//   StatusHandler.add(world, entity, statusId, data?, events?)  -> suid, or null (unknown status / dead entity). Runs onstatusadd.
//   StatusHandler.remove(world, entity, suid, events?)          -> true if it was there. Runs onstatusremove first.
//   StatusHandler.list(entity)                                  -> [{ suid, def, status: { suid, source, data } }]
//                                                                  (statuses whose content is no longer available are skipped)
//
// events: { type: "status_add", ueid, suid, source, floor } | { type: "status_remove", ueid, suid, source, floor }
// The hooks themselves are described in hooks.js. Programs and attacks reach this through ctx.addstatus / ctx.removestatus.

const StatusHandler = (() => {
    const clone = v => JSON.parse(JSON.stringify(v));
    const defOf = id => (typeof Content !== "undefined" ? Content.get("statuses", id) : undefined);

    const floorId = (world, entity) => {
        const f = EntityHandler.floorOf(world, entity.ueid);
        return f ? f.id : null;
    };

    function list(entity) {
        return Object.entries(entity.status || {})
            .map(([suid, inst]) => ({ suid, def: defOf(inst.source), status: { suid, source: inst.source, data: inst.data } }))
            .filter(s => s.def);
    }

    // runs one hook of one status instance
    function runOne(world, entity, suid, name, events) {
        const inst = entity.status[suid];
        const def = defOf(inst.source);
        const fn = def && def.game && def.game[name];
        if (typeof fn !== "function") return;
        const ctx = Hooks.context(world, events);
        ctx.self = entity;
        ctx.source = def;
        ctx.status = { suid, source: inst.source, data: inst.data };
        try { fn(ctx); } catch (e) { console.warn(`[status] ${name} of "${def.id}" failed:`, e); }
    }

    function add(world, entity, statusId, data, events = []) {
        const def = defOf(statusId);
        if (!def || !entity || entity.dead || !entity.status) return null;
        const suid = String(world.nextSuid++);
        entity.status[suid] = { source: statusId, data: { ...clone(def.data || {}), ...clone(data || {}) } };
        events.push({ type: "status_add", ueid: entity.ueid, suid, source: statusId, floor: floorId(world, entity) });
        runOne(world, entity, suid, "onstatusadd", events);
        return suid;
    }

    function remove(world, entity, suid, events = []) {
        const inst = entity && entity.status && entity.status[suid];
        if (!inst) return false;
        runOne(world, entity, suid, "onstatusremove", events);
        delete entity.status[suid];
        events.push({ type: "status_remove", ueid: entity.ueid, suid, source: inst.source, floor: floorId(world, entity) });
        return true;
    }

    return { add, remove, list };
})();
