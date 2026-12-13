// world.js - holder for the world state. Holds five things: the entities list, the objects list, the world map,
// the teams and the combats.
//   World.create() -> world;  world.load({ entitieslist, objectslist, worldmap, teams, combats });
//   world.entitieslist;  world.objectslist;  world.worldmap;  world.teams;  world.combats
//
// entitieslist: things that act (netrunners, black ice). Each has a ueid.
// objectslist:  fixtures (cores, files, control nodes). Each has a uoid. They never move and never change.
//   core:          { uoid, type: "core" }
//   file / control: { uoid, type, name, dv }
// worldmap: the level. Each floor holds two id lists: entities (ueids) and objects (uoids).
// teams: { team_0: { members: [ueid, ...], firewalls_passed: [connection id, ...] }, team_1: { ... }, ... }
//   A team is just a number saying which entities are allied. Team 0 is the network owner's team (all black ice).
//   firewalls_passed: the connections with a dv that the team has got through. Team 0 starts with all of them.
//   files_found: uoids of hidden files (files with a dv) the team found with eye dee. Team 0 is never hidden anything.
//   nodes_controlled: uoids of control nodes the team controls (teams can share a node). inventory: uoids of files copied to the team's deck.
//   viruses: [{ core: uoid, roll }] the cores the team has infected (best plant roll). See teamhandler.js.
// What the net looks like to a team (floors discovered, and where each entity was last seen) is team.knownworld, see teamhandler.js.
// A netrunner entity that has used slide has entity.sliding = { from: floorId } until it travels (slidehandler.js).
// A summoned black ice entity (summoner: { ueid, upid }) is on no floor until its program is activated, see summonhandler.js.
// nextUpid: the next program id (upid). Netrunners hold their programs in entity.programs, see initializer.js.
// nextSuid: the next status id (suid). Statuses live on the entities, see statushandler.js.
// combats: { floor_<id>: { members: [ueid, ...] }, ... }
//   One entry per floor with an active combat (entities of different teams on the same floor). See combathandler.js.

const World = (() => {
    function create() {
        return {
            entitieslist: [],
            objectslist: [],
            worldmap: null,
            teams: {},
            combats: {},
            nextSuid: 1,
            nextUpid: 1,
            load(data) {
                this.entitieslist = data.entitieslist;
                this.objectslist = data.objectslist || [];
                this.worldmap = data.worldmap;
                this.teams = data.teams || {};
                this.combats = data.combats || {};
                this.nextSuid = data.nextSuid || 1;
                this.nextUpid = data.nextUpid || 1;
            },
        };
    }

    return { create };
})();
