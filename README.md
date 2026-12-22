# OSM mesh generator

Procedural 3D cities from OpenStreetMap, in the browser. Search a place and get roads,
buildings, rail, vegetation and traffic as exportable meshes, plus a top-down free-roam game.
No build step; three.js and earcut are vendored.

**Live:** https://p-schulz.github.io/osm_web-view/

![Monaco with terrain, buildings, traffic and the sea](docs/hero.jpg)

## Features

**Generator**
- Roads, junctions, sidewalks and curbs, lane markings, stop lines, turn arrows, crossings
- Parking, bus and cycle lanes, footways, pedestrian areas, traffic islands
- Railways, trams in the street, bridges with decks and piers
- Buildings with five roof shapes, building parts, rooftop equipment, neon shop signs and roof stairs
- Terrain from AWS Terrain Tiles (optional), coastlines and sea
- Land use, land cover, trees, barriers, street furniture, traffic signs
- Districts and paved built-up ground
- Procedural props, ground decals, parked cars and bicycles
- Weathered procedural textures and semantic class colours
- Export: GLB (plain, semantic or per feature), OBJ, network JSON, offline bundles

**Simulation**
- Vehicles on a lane graph with signals and priority rules
- Pedestrians with crossings, benches and bus stops
- Trams and trains with level crossings
- Trajectory export as CSV

**Viewer**
- Time of day with the real sun position and night lighting: headlight cones, lamp pools,
  glow and a colour grade; street lamps inferred along streets where none are mapped
- Rain, fog, puddles and snow that settles, weather that changes by itself, Christmas mode
- Sun shadows
- Retro pixel style

**Free roam**
- Walk, jump, climb roof stairs, cross from roof to roof on stairs and catwalks, take over and drive any vehicle; a car waits next to you at the start
- Cars glance off walls and squeeze past posts, trees and bollards; lamp posts and street signs can be run over
- Mouse aim on desktop, touch controls on phones
- Top-down camera, minimap, district names
- Phone-booth jobs, briefed by their callers in a dialog box with a portrait frame
- Classic mode: heat, police, weapons and a tank (a banner and an arrow show where it stands)
- Pedestrians with textured clothes, shoes and hair; they run from gunfire and accidents
- Game controller support and full screen
- Optional blood and splatter: pedestrians can be run over, and the tyres leave red tracks

<table>
<tr>
<td><img src="docs/free-roam.jpg" alt="Free roam"><br>Free roam</td>
<td><img src="docs/shadows.jpg" alt="Sun shadows"><br>Sun shadows</td>
</tr>
<tr>
<td><img src="docs/time-of-day.jpg" alt="Time of day"><br>Time of day</td>
<td><img src="docs/vehicles.jpg" alt="Vehicle textures"><br>Vehicle textures</td>
</tr>
<tr>
<td><img src="docs/roof-stairs.jpg" alt="Roof stairs"><br>Roof stairs</td>
<td><img src="docs/trains.jpg" alt="Trains and trams"><br>Trains and trams</td>
</tr>
<tr>
<td><img src="docs/jobs.jpg" alt="Phone-booth job"><br>Phone-booth job</td>
<td><img src="docs/classic.jpg" alt="Classic mode"><br>Classic mode</td>
</tr>
<tr>
<td><img src="docs/tank.jpg" alt="The tank"><br>The tank</td>
<td><img src="docs/semantic.jpg" alt="Semantic classes"><br>Semantic classes</td>
</tr>
</table>

## Quick start

Use the live site, or run it locally:

```sh
python3 -m http.server 8000    # or: npm run serve
```

Open http://localhost:8000, search a place (or enter `lat, lon`) and press Enter. Export the
mesh from the side panel, or open **Free roam ↗** to play in the generated area.

`play.html` starts on Stuttgart in classic mode, over the full extent of `osm-files/map.osm`
(or `.osm.gz`; without the file, the same box live from Overpass). `play.html#play` skips the
start screen.

## Free roam controls

| Key | Action |
| --- | --- |
| W A S D / arrows | move (mouse aim: on screen; turn and walk: A / D turn), steer |
| Mouse, click | aim (the character faces the crosshair), fire; the tank's turret follows |
| Shift | run |
| Space | jump / handbrake |
| E | enter or leave a vehicle (at any speed: the car rolls on), answer the phone |
| K | classic mode |
| Q | fire (classic mode) |
| Z / X | turn the tank turret (turn and walk) |
| O | shadows |
| T, + / − | tilt, zoom |
| N, , / . | time of day |
| G | weather (clear, fog, rain, snow, blizzard, changing) |
| R | retro style |
| M, P | map, pause traffic |
| Y | traffic radius (150, 250, 400, 600 m, whole map) |
| L | controls: mouse aim / turn and walk |
| B | glow and colour grade |
| U | blood and splatter |
| Alt+Enter | full screen (or the button by the clock) |
| Tab | next line in the dialog box (or click it) |

With a game controller: left stick walk / steer, right stick aim (on foot) or turret (tank),
A jump / handbrake, Y enter / leave, X or RT fire, RT / LT gas / brake, D-pad zoom, map, 3D.
It takes over when used; the keyboard or mouse takes back.

On phones and tablets: a stick on the left points where to walk or drive (a full push runs;
pointing behind a slow vehicle reverses), with Use, Jump / Brake, Fire and turret buttons on
the right, and Map, 3D (perspective) and zoom buttons. Shadows start off there.

## Output

- Metres, origin at the search point, glTF Y-up
- One mesh per semantic class and material
- Georeference and settings in the GLB `extras`

## Tests

```sh
npm test                       # Node: geometry, traffic, rail, roof stairs
npm run serve & npm run e2e    # browser test (needs Playwright)
```

## Documentation

The full reference covers how each part is generated, the simulation, free roam, timings and
limitations: [docs/reference.md](docs/reference.md).

## Licence and data

MIT. Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), ODbL;
generated meshes need attribution. Elevation from
[Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (per-source attribution).
Please respect the Nominatim and Overpass usage policies. Vendored: three.js (MIT), earcut (ISC).
