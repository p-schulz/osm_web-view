# Plan: the free-roam game in Godot (desktop, web, Android)

Status: proposal. Scope: the free-roam game (`play.html`, `src/play/`) together with what it
needs from the generator and the traffic simulation. The generator page (`index.html`, mesh
export for research use) stays on the web stack; it remains the reference implementation and the
content tool during the port.

Engine facts below are from Godot 4.x as known when this plan was written. Items marked
**(verify)** are checked in phase 0 against the current stable release before anything depends
on them.

## 1. Goals

- One Godot 4 project, three targets: desktop (Windows, Linux, macOS), web (HTML5, hosted on
  GitHub Pages like today) and Android (phones and tablets, touch and gamepad).
- The same game: walking, jumping and roofs, vehicles and traffic, pedestrians, jobs and the
  dialog box, classic mode (heat, police, pistol, tank), weather, time of day, the night style,
  textures, the minimap.
- Behaviour parity proven by tests that run against both implementations (section 9).
- Original look and content only, as now: genre mechanics, no names, art, text or assets from an
  existing game.

Not in scope at first: the generator page, GLB/OBJ/CSV export, the research outputs
(trajectory CSV, instance IDs), multiplayer, audio (planned later, section 12).

## 2. Where the code is today

| Area | Files | Lines | Engine-specific |
|---|---|---|---|
| OSM input, network, profiles, junctions | `osm.js`, `geo.js`, `network.js`, `profile.js`, `junction.js`, `geom.js` | ~1,700 | no |
| Mesh generation | `generator.js`, `meshbuf.js`, `markings.js`, `buildings.js`, `stairs.js`, `landscape.js`, `props.js`, `signs.js`, `parked.js`, `decals.js`, `bridges.js`, `rail.js`, `coast.js`, `ground.js`, `urban.js`, `districts.js`, `neon.js`, `terrain.js`, `png.js` | ~5,600 | no |
| Traffic graph and simulation | `traffic/graph.js`, `traffic/sim.js`, `traffic/rail.js` | ~3,000 | no |
| Game logic | `play/world.js`, `player.js`, `nav.js`, `classic.js`, `jobs.js` | ~1,600 | no |
| Procedural textures | `materials.js`, `surfaces.js`, `traffic/skins.js`, `traffic/peds.js`, `lighting.js` (glow) | ~2,400 | canvas painters; the results are plain images |
| Rendering and effects | `viewer.js`, `post.js`, `weather.js`, `traffic/view.js`, `play/fx.js` | ~2,100 | three.js |
| UI and input | `play/main.js`, `dialog.js`, `touch.js`, `gamepad.js`, `play.html`, `css/play.css` | ~1,700 | DOM |
| Helpers and the generator page | `sun.js`, `weathercycle.js`, `traffic/shapes.js`, `geocode.js`, `bundle.js`, `exporters.js`, `engine.js`, `worker.js`, `main.js` | ~1,300 | mixed; the first four are plain logic |

About 12,500 of 19,000 lines are plain logic without a renderer: they port line by line. The
rest is replaced by Godot nodes, shaders and scenes.

The generator already writes what a separate client needs: glTF meshes with semantic material
names and per-feature ids, and JSON for the network, the traffic graph and the objects
(`result.objects`). That is the basis of the content pipeline (section 5).

## 3. Key decisions

1. **Godot 4, GDScript for the game, C++ (GDExtension, godot-cpp) for the heavy core.**
   GDScript is quick to write and runs everywhere; it is several times slower than the
   browser's JavaScript JIT, which matters for the generator (Stuttgart ±950 m takes about 8 s
   in Node) and for the traffic simulation with thousands of agents. C# is not an option for
   the web export as far as known **(verify)**. The core library `osmcore` (C++) holds the
   generator, the traffic simulation and the walk grid; everything else is GDScript.
2. **Baked map packages first, runtime generation later.** Phase 1 runs the existing JS
   generator in Node to bake map packages (meshes, objects, traffic, textures). The Godot
   client only loads packages. Generating any place at runtime (search a city, pick a box)
   follows in phase 6 with the C++ port of the generator. This puts a playable game on all
   three platforms early and keeps the JS generator as the reference.
3. **Renderer per platform.** Desktop: Forward+ (or Mobile for the low end). Android: Mobile,
   Compatibility as a fallback for old GPUs. Web: Compatibility only (WebGL 2). Godot supports
   per-platform overrides of the rendering method. Every shader and effect is written for
   Compatibility first; desktop extras (more lights, softer shadows) are optional.
4. **Keep the custom arcade physics.** Walking, jumping, driving, collisions against the walk
   grid and the exact object shapes, the bounce and glance rules: ported as they are (fixed
   steps, no physics engine). Godot physics bodies would change the feel and break parity.
5. **Instancing like today.** Vehicles and people as `MultiMeshInstance3D` pools (per part:
   body, cabin, wheels, torso, legs, arms, head, hands) with per-instance colour and custom data
   (`INSTANCE_CUSTOM`) for atlas cells, wear and clothing styles.
6. **Web hosting without special headers.** GitHub Pages cannot send the cross-origin
   isolation headers that threaded web builds need, so the web build uses the single-threaded
   export (available since 4.3) or a service-worker shim **(verify)**.

## 4. Target architecture

```
godot/                          the Godot project (in this repository)
  project.godot                 renderer overrides, input map, shader globals, autoloads
  core/                         GDExtension osmcore (C++, godot-cpp), built per platform
    src/generator/  src/traffic/  src/world/   tests/ (doctest, native)
  scenes/
    main.tscn                   state machine: start menu -> loading -> game
    world/World.tscn            map package loader, tile streamer, sun, weather, environment
    traffic/TrafficView.tscn    MultiMesh pools for vehicles, people, signal lamps
    player/Player.tscn          player controller and chase camera
    ui/Hud.tscn  ui/Dialog.tscn  ui/Minimap.tscn  ui/Touch.tscn  ui/StartMenu.tscn
  scripts/                      GDScript: game, jobs, classic, fx, input, settings
  shaders/                      roads, facades, skins, people, water, glow pools, weather, retro
  assets/textures/ models/ faces/   baked textures, vehicle and people meshes, portraits
  maps/stuttgart/               the default map package
tools/
  bake-map.mjs                  Node: OSM file or box -> map package (uses src/)
  bake-textures.mjs             headless browser: runs the canvas painters, writes PNGs
  bake-models.mjs               Node + three.js GLTFExporter: vehicle and people meshes
```

Autoloads: `Settings` (persisted in `user://settings.cfg`, the localStorage keys of today),
`Game` (state, money, heat), `Bus` (signals between systems).

## 5. Content pipeline: map packages

A map package is a folder (or one `.zip`/`.pck` for downloads):

| File | Content | Source today |
|---|---|---|
| `manifest.json` | name, origin lat/lon, half extent, country, generator version, attribution, settings | `bundle.js` settings |
| `tiles/t_<i>_<j>.glb` | meshes per 160 m tile and material, `_FEATURE_ID` vertex attribute | `viewer.addChunked` split, `exporters.js` |
| `features.json` | feature table (kind, class, OSM ids, tags) for picking and knock-downs | `result.features` |
| `objects.json` | posts, barriers, knockable poles, lamps, stairs, roof links, parked cars, seats, trees, neon | `result.objects` |
| `traffic.json` | lanes, connectors, conflicts, signals, crosswalks, walking graph, seats, rail | `result.traffic` |
| `districts.json` | regions, borders, labels | `result.districts` |
| `minimap.png` | pre-rendered minimap | `buildMinimap` |
| `grid.bin` (optional) | walk grid layers, 16-bit decimetres, compressed | `WorldGrid` |

`tools/bake-map.mjs` reuses `src/` in Node (the tests already run the generator there), splits
meshes by tile, and writes the files. The walk grid is cheaper to rebuild at load from the
meshes (as today) than to ship (a 2 km map has 3.6 million cells per layer); `grid.bin` is only
for slow devices, decided by measurement in phase 3.

Godot loads tiles at runtime with `GLTFDocument` / `GLTFState` (works in exported builds on
all platforms) and maps material names to Godot materials (`materials.gd`, the table of
`src/materials.js`).

### Textures

All textures today are painted at load by canvas code. Two options:

- **Bake (chosen):** `tools/bake-textures.mjs` opens a page in headless Chromium (Playwright is
  already set up), imports the painters (`surfaces.js`, `materials.js`, `skins.js`,
  `peds.js`, sign plates, neon, glow sprites) and writes each canvas as PNG, with a JSON of
  atlas cells. Godot imports them with VRAM compression: S3TC/BPTC on desktop, ETC2/ASTC on
  Android and the web (project setting for ETC2/ASTC import), mipmaps on, nearest filtering
  where the look is crisp (vehicle skins, people, signs).
- Porting the painters to GDScript `Image` drawing: possible (fills and pixels), but slow and
  without paths and arcs; only for textures that must vary per map, and only if needed.

Budgets: vehicle atlas 2048² (ASTC 6×6 on Android), surfaces 1024² per material set, people
4 × 256×512, signs and neon in one 1024² atlas.

### Models

- City meshes: from the map package (above).
- Vehicles: `tools/bake-models.mjs` builds every vehicle type from `traffic/shapes.js` with
  three.js in Node and exports one `vehicles.glb` (a mesh per type and part, UVs into the
  atlas). The tank, police car, tram and train cars included.
- People: unit box and sphere meshes with the face-column UVs of `peds.js`, exported the same
  way (`people.glb`). A later upgrade to rigged low-poly characters is possible (section 12).
- Street furniture, props and stairs stay part of the map meshes (as today). Knock-downs need
  the per-feature triangle ranges: the `_FEATURE_ID` attribute plus `features.json`.

## 6. Rendering in Godot

| Today (three.js) | Godot |
|---|---|
| Chunked meshes, frustum culling per tile | a `MeshInstance3D` per tile and material; Godot culls; visibility ranges for small detail |
| Materials with `onBeforeCompile` patches (wetness, puddles, snow cover, skins, people) | spatial shaders; weather as global shader uniforms (`wet`, `puddles`, `snow_cover`, `night`); snow tracks as a global texture |
| Sun, sky, hemisphere light, fog (`lighting.js`, `sun.js`) | `DirectionalLight3D`, `WorldEnvironment` (sky, ambient, fog), sun position ported from `sun.js` |
| Shadows (2048² map around the player) | directional shadow with a tight max distance; off by default on Android and the web |
| Real lights: 8 lamps + headlights | a small pool of `OmniLight3D` + one `SpotLight3D`, moved to the nearest lamps; Compatibility draws extra passes per light, so 2-4 on Android and the web |
| Lamp pools, halos, beams, glare (additive quads) | the same as `MultiMesh` additive quads (cheap everywhere; Godot `Decal` nodes do not exist in Compatibility) |
| Bloom and colour grade (`post.js`) | `WorldEnvironment` glow, tonemapping and adjustments (colour correction LUT); glow in Compatibility **(verify)**, else a light custom post pass |
| Retro pixel style | render the 3D view at a lower resolution with nearest upscaling (viewport scaling) |
| Rain and snow particles, puddles, snow build-up | `GPUParticles3D` (desktop, Android) and `CPUParticles3D` where needed; build-up in the shaders as today |
| Blood decals, tyre prints, droplets | `MultiMesh` quads with the same textures |
| Knocked-down poles | hide the feature's triangles (index buffer or a vertex mask per feature) and spawn a copy as its own node, as `viewer.detachFeature` does |
| Minimap (canvas) | baked `minimap.png` in a `TextureRect` with a circular mask shader; markers drawn in `_draw()` |

## 7. Logic port

| Module | Godot | Language | Notes |
|---|---|---|---|
| `play/world.js` (walk grid, exact obstacles) | `WalkGrid` | C++ (`osmcore`) | rasterising meshes at load is the heaviest step after generation |
| `play/player.js` | `PlayerController` | GDScript | fixed 20 ms substeps; same constants (`FOOT`, `CAR_SPECS`, `KNOCK_V`) |
| `play/nav.js` (police A*) | `AStarGrid2D` (built in) | GDScript | the 2 m grid and costs as today |
| `traffic/graph.js` | in the baker first; `osmcore` in phase 6 | JS -> C++ | |
| `traffic/sim.js` (+ rail) | `TrafficSim` | C++ (`osmcore`) | 10 Hz ticks, focus disc around the player; GDScript is a fallback for a first playable build |
| `traffic/view.js` | `TrafficView` | GDScript | `MultiMesh` pools; custom data for atlas cells and clothing styles |
| `play/jobs.js`, `classic.js`, `fx.js` | `Jobs`, `Classic`, `Effects` | GDScript | signals instead of callbacks (`say`, `banner`) |
| `play/dialog.js` | `Dialog.tscn` | GDScript | `RichTextLabel.visible_characters` for typing; portrait `TextureRect` with the placeholder shader; faces from `assets/faces/` |
| `play/main.js` | `Game` scene and state machine | GDScript | start menu, loading, play; settings in `Settings` |
| `sun.js`, `weathercycle.js` | `Sun`, `WeatherCycle` | GDScript | small, pure functions |
| Generator and traffic graph (`src/*.js`, `traffic/graph.js`; ~8,500 lines) | `osmcore` | C++ | phase 6; until then baked in Node |

Online data at runtime (phase 6): `HTTPRequest` for Overpass, Nominatim and Terrain Tiles (CORS
rules on the web as today), `Image.load_png_from_buffer` for terrain tiles, the OSM XML/JSON
parser in C++.

## 8. Input, UI and platforms

- **Input map:** actions for move, run, jump/brake, use, fire, turret, zoom, tilt, map, pause,
  next line. Keyboard and mouse (mouse aim with a crosshair), gamepad (the layout of
  `gamepad.js`; Godot reads gamepads on all three platforms, on the web through the browser's
  Gamepad API) and touch.
- **Touch:** a floating stick (the logic of `touch.js`: point where to go, reverse behind a slow
  vehicle), buttons for use, jump/brake, fire, turret, map, 3D, zoom; portrait and landscape
  layouts as in `css/play.css`.
- **HUD:** money, heat badges, health and vehicle bars, the clock, the objective, the edge
  arrow, banners and district names, the dialog box. No hint or control boxes (as now).
- **Full screen:** `DisplayServer.window_set_mode` (on the web only from an input event).
- **Settings:** controls, traffic radius, shadows, glow, blood, Christmas mode, terrain, weather
  and time at the start.

| | Desktop | Web | Android |
|---|---|---|---|
| Renderer | Forward+ (Mobile on low end) | Compatibility | Mobile (Compatibility fallback) |
| Default map size | up to 2 × 2 km | up to 1 × 1 km | up to 1 × 1 km |
| Shadows | on | off | off |
| Real lights | 8 + headlight | 2 + headlight | 2 + headlight |
| Threads | yes | no (single-threaded export) | yes |
| Distribution | itch.io / GitHub releases (zip per OS) | GitHub Pages | APK (GitHub releases), Play Store later (AAB, signing) |

Android: the `INTERNET` permission for online maps; ASTC textures; landscape and portrait;
back button pauses; memory watched on 3 GB devices. Web: the engine download is several MB
(compressed) where today's site is about 1 MB of scripts; a custom export template without
unused modules makes it smaller **(verify size)**; loading screen with progress.

## 9. Testing and parity

- **Core (C++):** native unit tests (doctest) for the walk grid, the traffic simulation and,
  in phase 6, the generator; run in CI on Linux.
- **Parity harness:** the Node tests of today (`tests/run-node.mjs`) write reference results
  for the fixtures (synthetic set, Monaco, West Oakland, a slice of Stuttgart): triangle counts
  per group, network statistics, traffic metrics after fixed seeds and times, stair and roof
  link walkability, the jump, fence and car checks, fright. The C++ core and the GDScript
  game logic must reproduce them within stated tolerances (exact for counts, small for
  floating-point paths). Fixed seeds keep runs deterministic.
- **Game logic (GDScript):** gdUnit4 or GUT tests for jobs, classic mode, player physics and
  dialog, headless (`godot --headless`).
- **Smoke tests per platform:** CI exports all targets; the web build runs a Playwright test
  like `tests/e2e.cjs` (load the default map, walk, drive, bail out, fire, gamepad); desktop
  runs a scripted session under a virtual display with screenshots; Android builds on CI and is
  checked by hand on two devices (one low-end) per release.
- **Visual checks:** reference screenshots per style (day, night, rain, snow, retro) compared
  against the web version by eye at each milestone.

## 10. CI and releases

GitHub Actions with a Godot export image: build `osmcore` for Linux, Windows, macOS, Android
(arm64, x86_64) and the web (Emscripten) **(verify GDExtension on the web)**; bake the default
map and the textures; export all targets; run the tests; publish the web build to GitHub Pages
and attach desktop zips and the APK to a release. Version tags trigger releases.

## 11. Phases

Estimates are for one experienced developer full time, ±30 %.

| Phase | Work | Weeks | Done when |
|---|---|---|---|
| 0. Spike | Project skeleton, renderer overrides, single-threaded web export on Pages, GDExtension built and loaded on all three targets (web included), runtime glTF loading, one baked tile shown on a phone | 1-2 | the risky assumptions marked (verify) are confirmed or have a fallback |
| 1. Content pipeline | `bake-map.mjs`, `bake-textures.mjs`, `bake-models.mjs`; package format; loader with material mapping; the default Stuttgart package | 2 | Stuttgart loads in Godot on all targets with the right materials |
| 2. World and rendering | tile streaming, shaders (roads, facades, water, skins, people), sun and time of day, weather and build-up, night lights and pools, glow and grade, retro, minimap | 3 | day, night, rain and snow look like the web version |
| 3. Core logic | walk grid and player physics (C++/GDScript), camera, vehicles and driving, traffic simulation (C++) and its rendering, pedestrians (dodging, fright, run-overs, seats) | 4-5 | the parity checks for player and traffic pass; 60 fps on desktop, 30 on a mid-range phone |
| 4. Gameplay | jobs and callers, dialog box, classic mode (heat, police and A*, pistol, tank, explosions), blood option, knock-downs, roofs and links, bail-out, start menu, settings | 3 | every feature of the web game is in |
| 5. Input and platforms | input map, gamepad, touch layouts, full screen, performance presets per platform, Android packaging | 2 | playable end to end with each input on each target |
| 6. Runtime generation | port of the generator and traffic graph to `osmcore` (~8,500 lines), online data, search and box selection, terrain | 6-8 | the parity harness passes on all fixtures; any place loads in the game |
| 7. Release | CI, store listing material, attribution screens (OSM ODbL, Terrain Tiles), docs | 1-2 | tagged release with all three builds |

Total: about 22-27 weeks with runtime generation, 16-19 weeks with baked maps only (phases
0-5 and 7). Phase 6 can run in parallel with phases 3-5 with a second developer.

## 12. Risks and mitigations

| Risk | Likelihood | Mitigation |
|---|---|---|
| GDExtension on the web is impractical (threads, linking, size) | medium | phase 0 spike; fallback: GDScript versions of the simulation and walk grid for the web (slower, smaller map), or the JS generator through `JavaScriptBridge` on the web only |
| Web build size and start-up time | high | custom export template, compressed packages, a loading screen; keep the three.js version online as the light web edition |
| Compatibility renderer gaps (glow, particles, decals, lights per object) | medium | the effects are already quads and pools; check glow early; a simple custom post pass |
| GDScript too slow for the simulation on phones | medium | C++ core; smaller traffic radius on phones |
| Memory on Android for large maps | medium | map size limits per platform, ASTC, mesh tiles unloaded outside the view |
| Behaviour drift between JS and the port | medium | the parity harness, fixed seeds, one owner per module |
| Generator port longer than estimated | medium | baked maps first, so the game ships without phase 6 |
| Store policies (violence, blood) | low | blood off by default (as now), age rating questionnaire |

Later upgrades (not in this plan): audio (engines, sirens, footsteps, ambience), rigged
low-poly characters with animation, portraits for the callers, controller vibration, cloud
saves.

## 13. Open decisions

1. Runtime generation on all platforms, or baked maps only (plus a downloadable map list)?
2. Minimum Android device (GPU class, RAM) and target frame rate.
3. Keep the three.js version as the web edition, or replace it with the Godot web build?
4. Godot version to pin (latest 4.x stable at the start of phase 0).
5. Store distribution (Play Store, itch.io, Steam) and the signing and rating work it brings.
