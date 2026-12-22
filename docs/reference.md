# OSM mesh generator: reference

The full documentation: how each part is generated, the simulation rules, the free-roam
game, tests, timings and limitations. The overview is in the [README](../README.md).

## Quick start

No build step and no dependencies to install. Three.js and earcut are vendored.

```sh
cd osm_web-view
python3 -m http.server 8000        # or: npm run serve
# open http://localhost:8000
```

A local server is required because the app uses ES modules, which browsers do not load from
`file://`.

1. Type a place name and press Enter (Nominatim geocoding), or enter `lat, lon` directly.
2. Pick the extent. The area is a square of ±extent metres around the target.
3. The tool fetches from Overpass: all `highway=*` ways, `area:highway` outlines, highway
   multipolygons, railways, and building outlines / parts / multipolygons (only building
   centres when buildings are off). It also fetches the terrain, then generates the mesh
   in a Web Worker, so the page stays responsive. It falls back to the main thread where
   workers are unavailable.
4. Changing a generation setting rebuilds from the cached data, with no new download.
5. Click any surface to see its OSM source (way/node/relation links, tags, local and WGS84
   position).
6. Export: GLB, GLB with semantic colours, GLB per feature (instances), OBJ, the road network
   as JSON, or a screenshot.

**Offline and reproducible use:** "Save bundle" writes one `*.osmmesh.json.gz` file. It holds
the raw OSM response, the terrain height grid, origin, extent, country and all settings.
"Load file" restores it without any network access and rebuilds the identical mesh (tested).
"Load file" also accepts plain OSM XML (`.osm`, for example a JOSM or osmium export), Overpass
JSON, and gzip-compressed versions of either. The URL hash (`#lat=…&lon=…&half=…`) reloads a
location.

## Output conventions

![Semantic classes view](semantic.jpg)

| Item | Convention |
|---|---|
| Units | metres |
| Axes | X = east, Y = up, Z = south (glTF: Y-up, right-handed) |
| Origin | the search point, (0, 0, 0) |
| Projection | WGS84 → local ENU tangent plane at the origin (exact ECEF-based; curvature drop ignored, ~0.18 m at 1.5 km) |
| Heights | Y = 0 at the origin's ground elevation. The absolute elevation (m above sea level, from Terrain Tiles) is in `extras.originElevation`. Flat mode: ground at Y = 0 |
| UVs | metres. Roads: u = lateral offset, v = arc length along the road; sidewalks and areas: planar world XY |
| Georeference | GLB root node `extras`: origin lat/lon, projection, axes, settings, attribution |

One mesh per (semantic class, surface material) pair, named `class__material`, for example
`road__road_sett` or `sidewalk__sidewalk`. The semantic classes and the colours used by the
semantic GLB / view follow Cityscapes and Mapillary Vistas where the class exists there:

| Class | RGB | Content |
|---|---|---|
| `road`, `junction` | 128, 64, 128 | carriageway ribbons, junction polygons |
| `parking` | 250, 170, 160 | parking bands from `parking:*` / `parking:lane:*`, and inferred street parking |
| `sidewalk` | 244, 35, 232 | raised sidewalk tops and outer faces, separately mapped `footway=sidewalk` |
| `curb` | 196, 196, 196 | vertical curb faces between road and sidewalk |
| `marking` | 255, 255, 255 | lane dividers, centre lines, edge lines |
| `crossing` | 200, 128, 128 | zebra stripes and signalised crossing lines |
| `path` | 220, 160, 60 | footways, paths, steps |
| `cycleway` | 128, 64, 255 | cycleways, painted cycle lanes, raised cycle tracks |
| `bus_lane` | 190, 80, 60 | bus lane surfaces (overlay on the carriageway) |
| `pedestrian_area` | 96, 96, 96 | `highway=pedestrian` + `area=yes`, multipolygons (with holes), `area:highway` footway/pedestrian/cycleway |
| `island` | 180, 165, 180 | raised traffic islands (`area:highway=traffic_island`), with curb walls |
| `bridge` | 150, 100, 100 | bridge deck slab and fascia, parapets, piers, retaining walls of lifted approaches |
| `rail` | 230, 150, 140 | ballast bed, sleepers, rails; tram rails in the street |
| `building` | 70, 70, 70 | walls and roofs |
| `ground` | 152, 251, 152 | ground plane |
| `curb_shadow` | 128, 64, 128 | soft shadow strip on the road along curbs (same colour as road) |
| `signage` | 240, 0, 160 | neon shop signs and their boxes (also on food stands) |
| `car` | 0, 0, 142 | parked cars and vans (procedural placement) |
| `bicycle` | 119, 11, 32 | parked bicycles (procedural placement) |
| `prop` | 170, 110, 50 | procedural props: food stands and carts, dumpsters, containers, pallets, crates, barrels, cones |

In Unreal Engine, import the GLB with the glTF / Interchange importer. It converts the axes and
the units (m → cm). Each class arrives as its own static mesh and material slot, ready for
material replacement and custom-depth / stencil based segmentation.

**Instance export (GLB per feature):** one node per OSM feature, for example a road edge, a
sidewalk side, a junction, a crossing or an area. Each node has one child mesh per semantic
class and surface. Nodes are named `<kind>_<w|n|r><osm id>[_<side>]_<instance>`, for example
`road_w4_12` or `sidewalk_w4_left_13`. `extras` holds the `instanceId`, kind, class, OSM
way/node/relation ids and tags, so instance masks rendered in UE map back to OSM objects.
Lane markings stay with their road's instance; filter by `semanticClass` if they need their
own.

The network JSON holds edges (centreline points in local metres, width, lanes per direction,
oneway, sidewalks with their source) and junctions with their incident edges. Downstream use:
traffic simulation, lane graphs, sensor ground truth.

## How the mesh is built

![Railway with a road bridge over the line (synthetic test data)](rail.jpg)
![Building roof types and parts (synthetic test data)](buildings.jpg)

```
Nominatim ──► centre ──► Overpass (way["highway"]) ──► parse (JSON or XML)
   ──► classify ways (road / path / crossing / area) ──► bridge elevation
   ──► project to ENU ──► clip to square ──► split into edges at junctions
   ──► solve junctions (trims, curb fillets) ──► emit ribbons, junction polygons,
       sidewalks, curbs, markings, crossings, areas ──► three.js / GLB / OBJ
```

| Module | Responsibility |
|---|---|
| `src/geocode.js` | Nominatim search (rate-limited, on submit only), `lat, lon` parsing |
| `src/osm.js` | Overpass query (highways, plus building centres) with endpoint fallback; Overpass-JSON and OSM-XML parsers (DOM-free, run in Node too) |
| `src/terrain.js`, `src/png.js` | Terrain Tiles loading (terrarium PNG), dependency-free PNG decoder, local height grid |
| `src/bundle.js` | Reproducible bundles (OSM text + terrain grid + settings, gzip) |
| `src/engine.js`, `src/worker.js` | Generation in a module Web Worker, main-thread fallback with request replay |
| `src/geo.js` | WGS84 → ENU projection and inverse, bbox |
| `src/profile.js` | Tag interpretation: road classes and defaults, width/lanes/oneway, `sidewalk*` schema, surfaces, crossings |
| `src/network.js` | Classification, clipping, densification, road grading, bridge decks and lifts, graph construction, sidewalk inference checks |
| `src/junction.js` | Corner geometry: boundary intersections, curb fillets, median corners, trims, sidewalk corner arcs |
| `src/generator.js` | Mesh emission (median split, cross-section bands, sidewalks, junctions, paths), stop-line and arrow placement, network JSON |
| `src/markings.js` | Lane lines, stop / give-way lines, turn arrows, parking bays, crossings |
| `src/ground.js` | Ground mesh conformed to roads, paths, tracks, areas and bridge decks |
| `src/rail.js` | Track geometry: ballast, sleepers, rails, flush rails (trams, level crossings) |
| `src/bridges.js` | Bridge spans: deck underside, parapets, pier placement clear of ways below |
| `src/buildings.js` | Building heights, roof shapes (plane-based roofs on the oriented bounding box), walls, parts |
| `src/meshbuf.js` | Triangle buffers, strips, walls, polygons (earcut with fallbacks) |
| `src/viewer.js`, `src/materials.js` | Viewer, procedural textures, semantic palette, picking |
| `src/exporters.js`, `src/main.js` | Export and UI |

Key steps:

- **Edges.** Ways are split at nodes shared by 3+ segments, at dead ends, and where the
  cross-section profile changes (width, lanes, sidewalks, layer, bridge). Consecutive ways
  with identical profiles are merged into one continuous edge, so markings and UVs run
  through. Profiles are orientation-aware: a reversed way with mirrored `sidewalk:left/right`
  still merges.
- **Cross-section.** Driving lanes are centred on the OSM line. Their width is `width` (or
  `width:carriageway`, `est_width`) minus on-street parking, otherwise lanes × the class lane
  width. Parking bands are added per side, which makes the section asymmetric: parallel 2.0 m,
  diagonal 4.5 m, perpendicular 5.0 m, or `parking:*:width`. Both the current `parking:*`
  schema and the older `parking:lane:*` schema are read. Lay-bys (`street_side`) widen the
  road; `on_kerb` does not.
- **Junctions.** Every edge end is modelled as a straight strip leaving the junction centre.
  The strip is aimed in two passes at the point where the edge is actually cut, so curved
  approaches fit. Ends are sorted counter-clockwise. For each pair of neighbouring ends, the
  left boundary of one is intersected with the right boundary of the next. Convex corners get
  a curb fillet: the radius depends on the class and is reduced when the edge is too short. The
  fillet tangent points determine how far each edge is trimmed back. The junction polygon is
  the ring of edge caps and fillet arcs, triangulated with earcut. Non-simple rings fall back
  to a fan.
- **Acute corners (median split).** Below 30°, or where the boundaries would only meet beyond
  the usable edge length (dual-carriageway splits, merges, link roads), there is no fillet.
  Each of the two carriageways keeps its share of the distance to the other centreline,
  measured by ray casting along the normal, until they separate. The result is one continuous
  surface with a gore point and no overlap. Sidewalks and markings on the inner sides start
  only where they fit.
- **Sidewalks.** From `sidewalk`, `sidewalk:both|left|right` and the `*:width` tags.
  Sidewalks are raised by the curb height and have a vertical curb face and an outer face.
  At convex junction corners they wrap around the fillet on a concentric outer arc. On
  straight-through sides they are joined, and they get end caps where they stop.
- **Sidewalk inference** (toggle). Untagged `primary`, `secondary`, `tertiary` and
  `residential` roads get sidewalks, but only in built-up areas (toggle). Explicit tagging
  decides first: `zone:traffic`, `zone:maxspeed`, `source:maxspeed` or `maxspeed:type` with
  urban/rural, then `maxspeed` (≤ 50 km/h urban, ≥ 70 km/h rural). Otherwise the density of
  building centres within 60 m of the road decides (≥ 1.5 per 100 m). The building centres come
  from the same Overpass request (`out ids center`, about 70 bytes per building).
  Inference is also suppressed for a side when a separately mapped footway runs parallel next
  to it, or when a parallel carriageway leaves no room (dual-carriageway medians).
  `sidewalk=separate` and `no` are always respected.
- **Terrain and grading** (toggle, off by default on both pages). Terrain Tiles (terrarium PNG, z15, about 3–5 m per pixel,
  source data typically 10–30 m) are resampled to a local grid. Road and path lines are
  densified to 8 m and sampled. Their heights are then smoothed along the network:
  screened-Poisson smoothing over about 12 m, then a grade limiter at 20 %, which removes DEM
  artefacts at coasts and cliffs. Carriageways stay level across their width.
- **Ground.** A grid mesh (about 300 × 300 cells) conformed to the network. Within each road
  corridor (carriageway plus sidewalks plus 1.5 cells) the ground sits 8 cm below the lowest
  overlapping surface. It blends back to the DEM over 12 m, which forms cuttings and
  embankments. Pedestrian areas are flattened onto their polygons, and bridge decks act as a
  ceiling. Walls reach 12 cm below road level so no gaps show.
- **Bridges.** A deck follows a straight line between its abutments instead of dipping into
  the valley. It is only lifted (5.5 m × max(1, `layer`)) when it actually crosses another
  road, path or railway at a lower level. Connected ways ramp at 6 %, track at 2.5 %. Bridges
  over water stay at abutment level. Each bridge span gets:
  - a deck slab: 1.0 m for roads, 0.5 m for paths, 1.2 m for rail, with underside and fascia;
  - parapets 1.0 m high (railings on footbridges);
  - piers about every 30 m (20 m for footbridges). A pier is moved up to 9 m along the deck to
    stay clear of any road, path or track below, or dropped if no position is clear.

  In flat mode, lifted approaches get retaining walls down to the ground; on terrain the
  ground forms the embankment instead. Tunnels are excluded by default.
- **Railways.** `railway=rail|light_rail|tram|subway|narrow_gauge|monorail|funicular|preserved`
  form their own network, joined to roads at level crossings and part of the height network:
  stronger smoothing and a 3.5 % grade limit. Rail points carry the formation level. On top
  sit a ballast bed (3.2 m top, 4.6 m base, 0.35 m), sleepers every 0.6 m (2.6 × 0.25 m) and
  two rails per track at the `gauge` (default 1435 mm). `tracks=n` adds parallel tracks
  4 m apart.
  - **Level crossings:** within the road the rails are flush with the road surface. The bed
    starts at the road edge, and the track sinks to road level over 20 m.
  - **Trams:** without `embedded=*`, a tram or light rail counts as in the street when at
    least 60 % of its length lies inside a carriageway. It is then drawn as flush rail heads
    on the road.
  - **Ground:** on terrain the ground follows the formation, but carriageways win where both
    meet.
- **Buildings.** Footprints come from `building=*` ways and multipolygons (courtyards as
  holes). `building:part` polygons replace the outline they lie in. Underground structures
  are left out: `location=underground`, `tunnel=yes`, all `level` values below zero, or a
  negative `layer` without `height`, `building:levels` or `location=surface` (station
  levels and garages would otherwise stand on the ground above them, often across a road).
  - **Heights:** from `height`, `min_height`, `building:levels`, `building:min_level`,
    `roof:levels` and `roof:height`. Otherwise a default by type (house 2 levels, apartments
    4–7, office 4–8, industrial 2 × 4 m, …) or by footprint area. Defaults are deterministic
    per OSM id, so the same data gives the same city; estimated heights are flagged in the
    inspector and the instance export.
  - **Roofs:** `roof:shape` flat, gabled, hipped, pyramidal or skillion (half-hipped and
    mansard map to hipped, dome and onion to pyramidal), oriented along the footprint's
    minimum-area bounding box, or across it with `roof:orientation=across`. Untagged houses,
    farms and churches get gabled roofs. A roof is the minimum of a few planes. The footprint
    is cut into one piece per plane, and wall tops follow the roof at every vertex, so gables
    are exact.
  - **Materials:** residential, commercial (glass bands) or industrial (corrugated) facade
    textures, with tiles on pitched roofs.
  - **Placement:** `building=roof` and carports are roof slabs only. Bases sit 0.3 m below the
    lowest ground point of the footprint; on slopes the eaves are referenced to the highest
    point.
- **Markings.** Lane dividers (dashed), centre separator (dashed below 4 lanes, solid from 4;
  double yellow for North America), and edge lines on major classes. They respect
  `lanes:forward/backward` and the driving side. Marking style and driving side default to the
  geocoded country. Parking bands get a boundary line when marked, and bay lines for diagonal
  or perpendicular parking.
- **Stop and give-way lines.** Sources: `highway=traffic_signals|stop|give_way` on the
  junction node, or on approach nodes. Signals on the junction node apply to all approaches;
  stop or give-way signs on the junction node apply to the minor roads unless `stop=all`.
  Approach nodes use `direction` / `traffic_signals:direction`; without a direction they belong
  to the approach toward the nearest junction within 40 m. Untagged mid-block signals control
  both directions. Lines cover the incoming lanes only and move in front of a crossing that
  lies ahead or up to 12 m behind.
- **Turn arrows.** From `turn:lanes`, `turn:lanes:forward` and `turn:lanes:backward` (when the
  count matches the lanes). The arrows (left, through, right and combinations) are placed 3 m and
  25 m before the stop position. Lane dividers of that approach turn solid over the last 30 m.
- **Crossings.** Crossing ways (`footway=crossing` etc.) and crossing nodes on roads.
  `crossing=zebra|marked|uncontrolled` or `crossing:markings=zebra|yes` give zebra stripes;
  `traffic_signals` or `lines` give two dashed lines; unmarked crossings give none. Crossing
  ways are clipped to the carriageway.
- **Cycle infrastructure.** `cycleway`, `cycleway:both|left|right` = `lane` gives a painted
  lane between the travel lanes and parking. It has a broad solid separator, dashed for
  `cycleway:*:lane=advisory`, and a red surface in countries that usually colour them.
  `track` gives a raised cycle track between curb and sidewalk. Widths come from
  `cycleway:*:width`, default 1.5 m (lane) and 1.6 m (track).
- **Bus lanes.** From `bus:lanes(:forward|:backward)` / `psv:lanes` (`designated` per lane),
  `lanes:bus(:forward|:backward)` and `busway(:left|:right|:both)=lane` (the outermost lanes).
  They get a surface overlay (red in GB, IE, US, CA, FR, ES, AU, NZ, CZ, PL) and broad solid
  edge lines.
- **Areas.** `highway=pedestrian|footway|…` with `area=yes`, multipolygon relations with
  outer and inner rings (ring assembly from split member ways), and `area:highway` for
  footway, pedestrian and cycleway surfaces. Carriageway outlines are skipped because the
  ribbons cover them. `area:highway=traffic_island` becomes a curbed island raised by the curb
  height. Area heights follow the graded network nearby, and the ground is flattened under
  them.
- **Paths.** A separate network with the same junction solver (small corner radii). Path ends
  that meet a road are cut back to the road edge. `footway=sidewalk` ways are raised to curb
  height.
- **Tight bends.** Offset lines are checked for reversed segments ("swallowtails" on curves
  tighter than the offset). Such runs are collapsed, so ribbons never fold over.

## Land cover, vegetation and street furniture

![Park with scattered and mapped trees, a pond, a playground, a hedge and a mixed wood (synthetic test data)](landscape.jpg)

Three generation options (all on by default) fetch and build what a top-down game needs
around the streets (`src/landscape.js`):

- **Land cover** from closed ways and multipolygons:
  - park: `leisure=park|garden|dog_park|common`, `landuse=village_green|recreation_ground`;
  - grass: `landuse=grass|meadow|cemetery|allotments|orchard|…`, `natural=grassland|wetland`;
  - wood: `landuse=forest`, `natural=wood`; scrub: `natural=scrub|heath`;
  - sand: `natural=beach|sand`;
  - pitch (with white outline): `leisure=pitch|track`; playground;
  - surface parking: `amenity=parking`;
  - water: `natural=water`, `waterway=riverbank`, `landuse=reservoir|basin`, swimming pools,
    fountains;
  - sea: from `natural=coastline` (below);
  - farmland and construction sites.

  **Sea.** OSM maps the sea only through its coastline: `natural=coastline` ways that run with
  the land on their left and the water on their right.
  - The ways are joined into chains and clipped to the extent. The water side is closed along
    the extent border: from where a coastline leaves the square, clockwise to where the next one
    enters.
  - Closed coastline rings inside the extent are islands and become holes. Chains that end
    inside the extent (truncated extracts) are extended straight out of it.
  - If only islands are present, everything around them is sea.
  - On flat ground the sea is draped like other water. On terrain it is a flat surface at
    0 m above sea level, not draped over the DEM (which includes bathymetry and is coarse at the
    shore). The ground under it is pushed at least 0.8 m below sea level, except in road and
    rail corridors (piers, causeways).
  - The sea is semantic class `water` with its own darker material `sea`. Trees, furniture and
    the free-roam walker stay out of it.
  - Built-up density ignores sea cells, so waterfront blocks count as dense as inland ones.

  On flat ground the polygons are triangulated directly. On terrain each polygon is cut along
  the ground mesh triangles, and each piece lies in the plane of its ground triangle, a few
  centimetres up (water highest, then parking, pitches, sand, woods, grass). The test checks
  that 99 % of land cover vertices sit 0.5–8 cm above the ground. Land cover stays below the
  road surfaces.
- **Trees.** `natural=tree` nodes (`height`, `diameter_crown`, `leaf_type`), `natural=tree_row`
  ways (one tree every 9 m), and a deterministic jittered scatter: one tree per 6.5 m in woods
  (`leaf_type` decides between conifers and broadleaved trees), one per 26 m in parks, and
  shrubs in scrub. Scattered trees keep clear of roads, sidewalks, paths, track beds and
  buildings, and stay out of water, pitches, playgrounds and parking. At most 12,000 trees;
  beyond that the spacing grows. The trees are low-poly: a hexagonal trunk with a faceted
  crown or a cone.
- **Barriers.** `barrier=hedge|fence|wall|city_wall|retaining_wall|guard_rail`, extruded along
  the way with typed defaults or `width`/`height` tags. Parts more than 0.3 m inside a
  carriageway on the same level are left out (the road is drawn wider than the street is,
  or the line is mapped loosely), so a wall never stands on a lane.
- **Street furniture** from nodes:
  - `highway=street_lamp` (pole with an arm toward the nearest road). Where none are mapped,
    lamps are inferred along streets with a sidewalk (on the road or mapped separately): 0.7 m
    behind the curb, every 32 m on both sides of wide streets (8 m poles) and every 26 m on
    alternating sides of narrow ones (6 m), clear of junction ends, crossings, buildings, other
    objects and mapped lamps (option `inferLamps`; Stuttgart: 279 mapped, 968 inferred);
  - `highway=bus_stop` (sign, and a glass shelter unless `shelter=no`);
  - `amenity=bench|waste_basket|post_box|telephone`, `leisure=picnic_table`;
  - `barrier=bollard`, `emergency=fire_hydrant`, `man_made=street_cabinet`,
    `advertising=column`.

  Objects mapped on a road centreline move to the curb, and everything stands on the sidewalk
  or path surface where there is one. Lamps, furniture, mapped trees and traffic signs that
  fall inside a carriageway move to the curb on their side (0.5–0.9 m behind it); where that
  lands in the next carriageway (a median between two roads drawn too wide) they are left out.
  Inferred lamps skip such spots. Collision shapes follow the objects: bicycle racks are a
  capsule along the row, long props a capsule along their length.
- **Land use.** `landuse=residential|commercial|retail|industrial|port|depot|railway|military|
  education|religious|institutional`, and school, university, hospital and civic grounds
  (`amenity=*`). They are draped like land cover, below it, as paved ground per use:
  small pavers with weeds and worn lawn patches for residential yards, beige plaza pavers for
  commercial and retail, stained concrete slabs and asphalt patches for industrial, concrete
  slabs for schools, civic and military grounds, gravel for railway land. Mapped parks,
  grass, gardens and woods lie on top and stay green. A generic `building=yes` takes its type from the smallest
  enclosing land use. That decides its facade and estimated height: commercial, retail,
  industrial (also on railway land), school, or public. Typed buildings keep their own type.
  The free-roam minimap shows land use, land cover and water.
- **Classes.** Land cover uses Cityscapes "terrain"; land use and built-up ground are paved
  and use Cityscapes "ground" (81,0,81). Parking lots are "parking", trees and hedges "vegetation";
  walls, fences, guard rails, poles and signs use their Cityscapes colours.
  Water (0,120,255), street lights (210,170,100) and furniture (255,128,0) are not Cityscapes
  classes and use our own colours. Every tree, area and object is its own feature in the
  per-feature GLB.

## Traffic signs

Option *Traffic signs* (`src/signs.js`). Each sign is a post with a double-sided plate (grey
back), 2.3 m above the sidewalk or verge. The plate stands at the outer edge of the driving
side, facing the traffic it is for. Faces are procedural textures. In the GLB they are plain
colours; per-feature nodes still separate every sign.

- **Mapped signs.** `traffic_sign=*` on nodes, with Vienna-convention codes (`DE:274[50]`,
  `DE:206`, `AT:…`) or plain values. Up to two signs share a post. Recognised: speed limit
  (with the number), stop, give way, no entry, pedestrian crossing, priority road, one way,
  city limit, no parking/stopping, mandatory (blue), warning (`1xx`), other prohibitory
  (`2xx`), and a blue information sign for the rest. On a road node, `direction=forward|
  backward` (or `traffic_sign:direction`) picks the side; otherwise both directions get one.
  A standalone node faces its `direction` bearing (degrees or compass), or else the traffic
  passing it on the driving side.
- **Derived signs:**
  - stop and give-way signs at every stop and give-way line from `highway=stop|give_way`;
  - speed limits where `maxspeed` (or `maxspeed:forward|backward`) changes along the way, or
    when turning into a street whose limit differs from 50 km/h (25 mph);
  - no-entry signs, on both sides, where a oneway street (not roundabouts or motorways) ends
    at a junction;
  - pedestrian-crossing signs at zebra crossings, for each direction.

  A derived sign is skipped next to a mapped one of the same type. With `us` marking style or
  mph tags, speed limits are white "SPEED LIMIT" plates.
- **Classes.** Plates are "traffic sign" (220,220,0) and posts "pole" (153,153,153).
  Sign posts block movement in free roam.

## Traffic and pedestrians

![Traffic and pedestrians at a signalised junction in Monaco](traffic.jpg)
![Pedestrians sitting in a bus shelter and waiting at the stop (synthetic test data)](seated.jpg)
![Trains and trams](trains.jpg)

The generator also builds a traffic graph (`src/traffic/graph.js`); the browser runs a
microscopic simulation on it (`src/traffic/sim.js`, DOM-free, deterministic for a seed) and
draws it with instanced meshes (`src/traffic/view.js`). Panel: *Traffic*.

- **Lanes and connectors.** Lanes follow the lane counts and directions of the cross-section,
  inside the full-width part of each edge. At junctions, connectors (cubic Béziers) link
  arriving to departing lanes. Turns are classified by heading change (±40°). `turn:lanes`
  decides which lane may turn where; without it, left turns use the leftmost lane, right turns
  the rightmost and straight on any lane. Buses get extra connectors into bus lanes, other
  vehicles stay out of them. Lanes shorter than 6 m between closely spaced junction nodes are
  folded into longer connectors, so a junction cluster is crossed in one decision. Lane ends
  that run into another carriageway (shallow merges, tight junctions) are cut back so that
  the overlap lies on connectors.
- **Conflicts and priority.** Two connectors conflict where they come within 2.4 m. Priority:
  signal phase first; then the roundabout ring; then the major road, which is the set of
  approaches without stop/give-way tags or else the straightest pair of highest-ranked arms;
  then right before left (left before right in left-hand traffic). Turns across oncoming
  traffic yield, a lane drop gives way to the straighter lane, and connectors that sweep over
  another arm's lane yield to it.
- **Signals.** A junction is signalised if its node is tagged `traffic_signals` or an approach
  has a signal node within 45 m. Signalised nodes closer than 45 m share one controller.
  Approaches are split into two phase groups by axis. Green lasts 12–22 s depending on road
  class, then 3 s amber, 2 s all-red and 1 s red-amber. Pedestrians get green with the
  parallel vehicle group, ending 6 s earlier. Mid-block pedestrian signals run 24 s vehicles
  and 9 s pedestrians. Cycle offsets come from a hash of the node id.
- **Crosswalks.** Mapped crossing ways and crossing nodes (signal, zebra or unmarked from their
  tags), unmarked crossings 2 m into each junction arm that has sidewalks on both sides (the
  drawn stop line moves behind them), and jaywalking links every 26 m on minor streets.
- **Walking graph.** Sidewalk centrelines, corner links around junctions, footways and paths,
  and the crosswalks. Path ends within 4.5 m of a sidewalk are joined to it.
- **Vehicles.** Car, van, truck and bus with IDM car-following (car: a = 1.7 m/s², b = 2.4 m/s²,
  s0 = 2 m, T = 1.15 s; slower for heavy vehicles). Desired speed comes from `maxspeed` or
  urban/rural class defaults, limited in curves to 2 m/s² lateral acceleration. On amber a
  vehicle stops if it can do so at 3.2 m/s², otherwise it goes. Before a conflict zone a
  vehicle needs a gap: it claims the zone, the earlier claim keeps precedence, and a physical
  occupancy check backs this up. A turn across oncoming traffic may roll in and wait inside
  the junction. Vehicles do not enter a junction without room on the exit lane, and they come
  to a full stop at stop signs. At crosswalks drivers project pedestrians 1.4 s ahead and keep
  1 m clear. At zebras they also yield to waiting pedestrians, and turning drivers yield to
  pedestrians on the street they turn into. Turns are random (straight 55 %, turns 22 %),
  weighted by free space on the exit lane; after 8 s at a blocked exit a driver picks another
  turn. Vehicles enter at dead ends on the area boundary at class-dependent rates, and park
  or leave at interior dead ends.
- **Pedestrians.** 1.20–1.58 m/s, with random walks that prefer going straight on. Signal:
  start only on green with at least 2.5 s left. Zebra: start when every approaching vehicle
  can still stop. Unmarked: a gap of the crossing time plus 2 s (jaywalking: plus 3.5 s).
  Nobody steps in front of a moving vehicle that cannot stop; after 40 s of waiting a
  pedestrian turns away.
- **Sitting and waiting.** The generator lists seats and standing spots for the simulation:
  - seats: two per bench (mapped and procedural), four per picnic table, three on a bench in
    every bus shelter (the shelters now have one);
  - standing spots: four next to each bus stop pole, facing the road.

  At the start about 30 % of bench seats, 22 % of picnic seats and 40 % of bus stop spots are
  taken (scaled by the pedestrian density). Free spots fill again over time (about every
  45 s at a stop, 160 s on a bench).

  A pedestrian arrives on foot from the nearest node of the walking graph (within 30 m), sits
  (seated pose) or waits standing, and looks up and down the road at a stop. After 1-6 minutes
  on a bench, or 0.5-3 minutes at a stop, they get up, walk back to that node and carry on as
  an ordinary walker. Spots with no walking graph nearby fade people in and out instead. The
  inspector shows "sitting on a bench", "waiting at a bus stop" and the time left. The
  trajectories CSV has them with speed 0 (height 1.3 m when seated). Free-roam vehicles do
  not push them aside.
- **Trams and trains.** `src/traffic/rail.js` runs them on the rail network, with their own
  random stream (road traffic stays as it was for a seed).
  - The generator turns each rail edge into a link along its running line: on the rail top,
    flush with the road on street track and at level crossings. It also records mapped stops
    (`railway=stop|halt|station|tram_stop`, stop positions), dead ends (border entries and
    buffer stops) and level crossings (rail edge ends on a road node).
  - Trains per class: one per 350 m of tram track, 500 m of light rail, 900 m of subway and
    1,200 m of main line, scaled by the vehicle density. Tram: three 10 m sections at up to
    43 km/h. Light rail: two 14 m sections. Main line: a locomotive and four coaches at up to
    90 km/h, or (35 %) a locomotive and five freight wagons. Narrow gauge, preserved and
    subway trains have their own sets.
  - Trains enter at border ends from outside the area and leave the same way. At a buffer
    stop inside the area they fade in, or wait and fade out. At a junction they take the
    straightest continuation within 50° (30 % the second one). On double track they keep to
    the right-hand track (`railway:tracks` / `tracks`).
  - Speed is the most that still stops in time for: the train ahead (6 m), anything on the
    track (road vehicles, the free-roam player, 3 m), a mapped stop (dwell 15–30 s), and the
    end of the line. Single track works in blocks: a train reserves the sections ahead, and a
    train facing a reservation in the other direction waits at the section boundary. A train
    still nose to nose with another after 25 s fades out.
  - Street track with one running line follows the road lane it lies in, so trams run with
    the cars beside them (`railway:preferred_direction` overrides it). Oncoming cars pass a
    tram in their own lane; cars on the track queue behind it.
  - Level crossings close (an obstacle box across the road) while a train is within about
    10 s (at least 60 m) or on the crossing. Vehicles already on the crossing clear it, and
    no vehicle enters the area where a road ends at a closed crossing.
- **Output.** *Trajectories CSV* writes agent states at 10 Hz in the GLB frame (x east, y
  north, z up, origin at the search point): `t, id, type, x, y, z, yaw, pitch, speed,
  length, width, height`, for about the last 10 minutes. Trams and trains are written per
  car (`tram`, `train`). In the semantic view, vehicles, persons, signal heads and poles use
  the Cityscapes colours (car 0,0,142; truck 0,0,70; bus 0,60,100; train and tram 0,80,100;
  person 220,20,60; traffic light 250,170,30; pole 153,153,153). The stats line counts
  trams, trains and crossing closures; the inspector shows a rail car's line, car number,
  speed and what it waits for. Click an agent
  to follow its state in the inspector. Traffic is not part of the GLB/OBJ exports. Bundles
  store the traffic settings and seed.
- **Cost.** Monaco ±600 m with about 300 vehicles and 900 pedestrians simulates 300 s in
  about 5 s in Node, about 1.5 % of a core at real time.

## Vehicle textures

![Textured traffic: a bus and cars in Monaco](vehicles.jpg)

Every vehicle (traffic, trams and trains, parked cars, the free-roam police cars and the tank)
wears one procedurally painted texture atlas (`src/traffic/skins.js`, 2048 × 2048, painted in
the browser at load in about 0.2 s). The style is original, hand-painted and worn, in the
spirit of late-1990s game cars; nothing comes from an existing game.
- **Shapes** (`src/traffic/shapes.js`, shared by the renderer and the generator). Cars have a
  sloped cabin (windscreen, rear window and side glass set in from the body), a roof panel,
  bumpers and mirrors; vans, buses, trucks, rail cars and the tank keep their boxes. Each face
  of a part shows one atlas cell: sides, front, back and top have their own drawings.
- **Painting.** Panel seams, door handles and creases, wheel arches, rubber and chrome trim,
  head, tail and indicator lamps, number plates without text, grilles, louvres, roof vents,
  window rows with pillars and reflections. Shading is painted on: lighter at the top, ambient
  occlusion along the bottom, darker panel edges on roofs and bonnets. Cars come in two body
  styles; police cars have their own livery; freight wagons carry abstract spray paint and an
  open load of coal; the tank is camouflaged.
- **Mask.** A second image marks paint (tinted with the vehicle colour), where dirt collects
  (low on the sides, along the seams, in streaks under windows) and where rust shows (around
  the wheel arches and along the sills). Each vehicle has its own dirt and rust level from its
  id: trucks, locomotives and wagons are dirtier and rustier, police cars clean, wrecks burnt
  black. Dirt and rust also make the surface rougher and less metallic.
- **Shadows.** A soft contact shadow lies on the ground under every vehicle, offset a little
  to the south-east, and under the generator's static parked cars while their layer is shown.
  It is lighter while sun shadows are on (free roam), since vehicles then cast real ones.
- **Parked cars** in the mesh use the same shapes with UVs into the atlas (materials
  `car_paint_*`, `car_glass` and the new `car_trim` for bumpers). The exports keep plain
  colours (no textures), as for every other material; the UVs are there for your own atlas.
  The new shapes add about 20 triangles per parked car.
- **Semantic view** is unchanged: flat class colours, no textures and no shadows.

## Pedestrian textures

People (simulated pedestrians, the free-roam walker, police officers) wear procedural textures
(`src/traffic/peds.js`): one small texture per body part (torso, leg, arm, head), drawn in the
browser at load, eight styles each, one row per style. Each person keeps a style per part,
picked from its id.
- **Tops:** T-shirt, shirt with collar and buttons, open jacket over a light shirt, hoodie
  (front pocket, drawstrings, the hood lying on the back and seen from above), striped top,
  zip jacket with a stand-up collar, long coat with a belt, and a vest with a backpack and
  its straps. Sleeves follow the top (stripes, cuffs, white shirt cuffs).
- **Trousers and shoes:** jeans (seams), chinos and suit trousers (creases), joggers with a
  white side stripe; black shoes, white sneakers, brown boots or grey trainers with soles.
- **Heads:** short dark or brown hair, long blond or black hair (down the back), grey hair, a
  bald head, a blue cap with a brim, a bun; eyes, brows and a mouth on the face.
- **Hands:** small skin-coloured spheres at the ends of the arms (and in the lap when seated).
- **Colour:** the alpha channel marks what takes the person's colour (cloth by the shirt and
  trouser colours, skin by the skin tone); shoes, buttons, zips, stripes, hair and eyes keep
  their own colours. Nearest-neighbour sampling, like the vehicle skins, keeps them crisp
  from above. The semantic colour mode stays flat (person red).

## Roof stairs

![Roof stairs on Monaco buildings](roof-stairs.jpg)

About 75 % of the flat-roofed buildings, and every flat roof over 1,000 m², get a steel
staircase up to the roof (`src/stairs.js`; option *stairs to flat roofs* under *Buildings*,
on by default), and roofs are linked to each other (below). They are meant for free roam,
where they lead onto the roofs and across them (Stuttgart ±950 m: 545 stairs, 259 catwalks
and 120 flights between roofs; Monaco ±600 m: 201, 78 and 17).
- **Where.** Preferably on the side away from the street: the entrance is taken to face the
  nearest road, and the walls whose outside faces away from it are tried first. Where none
  of those fits, any wall, but then clear of the sidewalks too. A flight runs along one wall,
  or turns once around an outside corner on a landing. At the top a landing reaches over the
  wall and the parapet onto the roof.
- **Size.** 1.3 m wide, 0.35 m from the wall, steps of 0.2 m at about 39° (0.8 rise per
  metre), so a 10 m roof needs about 13 m of wall. Buildings from 2.5 to 40 m high; not on
  pitched roofs, roofs with holes, building parts, small sheds, garages, kiosks or
  religious buildings.
- **Placement checks.** The stairs, and room to walk up to the first step, keep 0.8 m from
  other buildings, clear of roads and footpaths (their half width plus 0.4 m), of earlier
  stairs and of the area edge. The roof next to the top landing is free of rooftop
  equipment. The first step starts on the lowest walkable surface at the foot, and no
  walkable surface (terrain, road, sidewalk) may rise above a step, so they never run into
  the ground on slopes. They are planned after the ground mesh for that reason.
- **Geometry.** Open treads (no risers), stringers, a handrail on the open side with posts,
  support posts down to the ground, landings; about 250-350 triangles each (Monaco ±600 m:
  108 stairs, 30k triangles). Group `stairs` (semantic class: building), material
  `stair_steel`; part of their building's feature. Trees, props and parked cars keep clear.
- **Between roofs.** Every flat roof (building parts included, not raised parts or
  canopies) is matched with its neighbours by facing walls (anti-parallel within 14°,
  overlapping by 2.5 m or more); at most one link per pair and four per roof:
  - *Stairs between touching roofs*: where two roofs share a wall and the higher one stands
    1.2 m or more above the lower (up to 24 m), a straight flight on the lower roof runs
    along the shared wall, 0.35 m from it, to a landing that reaches over the wall and the
    parapet onto the higher roof. It must lie on the lower roof (0.3 m from its edges, clear
    of its holes and rooftop equipment), with room before the first step and on the higher
    roof beyond the landing. Lower differences are a step or a jump.
  - *Catwalks* across gaps of 1.2–8.5 m (alleys, courtyards, narrow streets): 1.3 m wide,
    from 0.95 m inside one roof to 0.95 m inside the other, level with the parapets (0.72 m
    above the roofs), with steps where the two differ (no steeper than the stairs), rails on
    both sides and no posts. They need room to step off at both ends, 2.4 m of headroom over
    the ground below, and no other building in the way that reaches within 3 m of the deck.
  Links keep clear of the roof stairs and of each other. Their walk lines are in
  `objects.roofLinks` ({ kind: 'steps' or 'bridge', path, roof, top, into, from, to }); the
  minimap draws them with the stairs.
- **In free roam** they are walkable on foot only: vehicles treat them as solid where they
  are within reach (catwalks high above a street let traffic and police pass beneath), and
  police route around them. The walking grid samples them every 0.25 m and smooths heights
  between stair cells, so the 1 m grid does not turn the slope into 0.8 m jumps.

## Free roam

![Free roam: driving, top-down with minimap](free-roam.jpg)
![Sun shadows in free roam](shadows.jpg)
![A phone-booth job: the pickup marker and the clock](jobs.jpg)
![Classic mode: heat and a police car](classic.jpg)
![Classic mode: the tank firing](tank.jpg)

`play.html` is a separate viewer for walking and driving through the generated area. Open it
with *Free roam ↗* in the Traffic panel: it receives the loaded data, settings and terrain
grid from the generator tab, so nothing is downloaded again. Opened on its own, it offers a
place search and bundle/OSM file loading.

| Key | Action |
| --- | --- |
| W / S or ↑ / ↓ | forward / back (accelerate / brake and reverse) |
| A / D or ← / → | turn / steer |
| Shift | run |
| Space | on foot: jump; driving: handbrake (drifts) |
| E (or F, Enter) | take over the nearest vehicle within about 2 m (a rolling one too) / get out, at any speed |
| O | sun shadows on / off |
| T | tilted camera |
| + / − or wheel | zoom |
| C | realistic / semantic colours |
| N | run the clock to the next preset (dawn → day → dusk → night) |
| , / . | one hour back / ahead (smooth) |
| G | weather: clear → fog → rain → heavy rain |
| R | retro pixel style on / off |
| V | hide / show trees |
| U | blood and splatter on / off |
| Alt+Enter | full screen on / off (also the button above the clock; Esc leaves it) |
| M, P | minimap, pause traffic |
| E at the booth | answer the phone (a job) |
| K | classic mode on / off |
| Q | classic mode: fire the pistol (on foot) or the tank gun |
| Z / X | classic mode: turn the tank turret |

- **On foot:** 1.7 m/s walking, 5 m/s running. You slide along building walls, and vehicles
  push you aside. Steps up to 1 m are climbed; walking off anything higher drops you with
  gravity (16 m/s², a little arcade). Space jumps 2.4 m high (1.1 s in the air): over fences,
  hedges and walls (they block up to their mapped or default height: fence and hedge 1.4 m,
  wall 1.8 m, guard rail 0.8 m; walking never passes them, city walls of 4 m stay in the way),
  over cars and vans (not buses or trucks), and onto roofs up to about 2.3 m. In the air the
  feet must clear a building's edge. Landing looks for the surface below where each falling
  step began (a fast fall crosses a roof in one step) or up to 0.6 m above (drifting into a
  raised edge or a rooftop unit lands on it); under stairs inside a building the walking grid
  keeps the roof as the lower layer. In classic mode a fall of more than 4 m hurts (11 health
  per metre beyond that).
- **Roofs:** building roofs are walkable. Reach them by the roof stairs (see below; yellow
  lines on the minimap), then walk across, jump over parapets, drop onto lower roofs next
  door or back to the street. Police cars and officers stay on the ground, and an arrest
  needs the officer on your level.
- **Vehicles:** the vehicle you take over leaves the simulation. Arcade handling per type:
  top speed, acceleration, wheelbase and grip differ between car, van, truck and bus.
  Collisions with buildings and vehicles stop you or bounce you off. Meeting a wall, post or
  barrier at a shallow angle (up to about 35°), the car glances off: it slides past with a
  little speed lost and turns slightly away, and only the part of the speed into the obstacle
  counts as a crash. Head-on it stops. A turn that would swing the body into something is
  refused. Vehicles you leave stay parked. Simulated traffic stops for you and for parked
  vehicles.
- **Getting out at speed:** possible at any speed. Above 4 m/s (14 km/h) you jump out beside
  the car and it rolls on with nobody at the wheel: engine braking and drag slow it (from
  43 km/h it rolls about 30 m), it knocks over posts, runs over people in its way and, in
  classic mode, damages what it hits. Jump back in while it rolls and you drive on at its
  speed. In classic mode jumping out above 8 m/s (about 30 km/h) costs 2.5 health per m/s
  beyond that (about 55 at 100 km/h).
- **Fright:** gunfire (people within 40 m), someone knocked down or run over (30 m) and
  explosions (60 m) send people running (`TrafficSim.scare`): about three times their walking
  speed for up to 9–14 s, less the further away they were. Walkers heading toward the spot turn
  round, people waiting at a crossing give up, seated and waiting people get up; at junctions
  they take the way leading away and keep off crossings, and one already on a crossing runs
  across. Then they walk on as before.
- **Pedestrians and your car:** below about 25 km/h everyone steps aside. Faster, about 60 %
  of them (fixed per pedestrian) freeze and do not. A pedestrian hit above 4 m/s (14 km/h)
  is run over: they fall, fade after 7 s and leave the simulation, and the car loses 15 % of
  its speed. Slower, the car stops. In classic mode it is a crime (heat 0.6).
- **Blood and splatter** (start-screen checkbox, U in the game, off by default, remembered in
  the browser; `Blood` in `src/play/fx.js`). Running over, shooting or blasting a pedestrian
  throws a cone of droplets along the hit, three to six splats up to about 6 m ahead and a
  pool that spreads over 3 s. Stains darken from fresh red to brown over 70 s and fade after
  about 2 min; droplets look darker at night. A car driven through a fresh pool (under 90 s
  old) leaves red tyre prints from the rear wheels for 15 m, fading as they go. Everything is
  instanced (about 1,100 decals and 900 droplets at most, the oldest replaced first) and lies
  on the walk grid's ground, so stains on a roof stay on the roof. Turned off, the stains are
  hidden and no new ones are made.
- **World:** heights and building outlines come from the generated mesh. Every walkable
  surface is rasterised into two height layers (lowest and highest), so you can drive on a
  bridge or under it. Building roofs, tree trunks, lamp posts, bollards and other furniture,
  walls, fences and hedges, and water without a road over it are blocked. Buildings, water
  and stairs use the 1 m grid; trunks, posts and furniture are exact circles and barriers
  exact thick segments (a hash of 4 m buckets), tested against the walker (0.25 m) and
  against a vehicle's whole rectangle, so a car passes a post with centimetres to spare and
  can weave between bollards. Vehicles roll over barriers lower than 0.3 m. *V* hides the
  trees when their crowns hide the street.
- **Clock and weather:** the clock runs at one minute per second (a day in 24 minutes)
  unless the generator page handed over its own rate. The start screen picks the start time
  and weather. Rain makes the roads slippery: about 45 % less lateral grip and 30 % weaker
  brakes when fully wet.
- **Shadows:** on by default (start-screen checkbox, O in the game). The sun (or the moon)
  casts shadows of buildings, roof stairs, bridges, trees, poles, signs, furniture, props,
  vehicles and people onto everything, vehicles and people included. The direction and
  length follow the clock and the date: long in the winter or the evening, short at summer
  noon. The shadow map (2048², sharp filtering) covers a square of 60-220 m around the
  player, growing with the camera height, and is snapped to whole texels so the edges stay
  still while you move. Flat layers (roads, ground, markings) only receive shadows, which
  saves rendering them twice. The generator view keeps its *Shadows* option: a 4096² map
  over the whole area, soft edges, off by default.
- **Districts:** entering a district shows its name and parent region in large letters; the
  HUD and the minimap show the current district and the borders.
- **Camera:** north up, straight down by default. It rises with speed and looks ahead in the
  direction of travel.
- **Trams and trains** run as in the generator view. They are solid, stop for a player
  standing or parked on the track, and show as teal dots on the minimap.

**Phone booth jobs** (`src/play/jobs.js`). A booth stands on the sidewalk next to the start
point, off the lanes. While it rings, its lamp flashes, the minimap marks it and an arrow at
the screen edge points to it. Walk up and press E to take a job:

| Job | What to do | Clock |
| --- | --- | --- |
| Courier run | collect a parcel on a sidewalk 60–220 m away, take it to another 120–320 m further | distance / 4.5 m/s + 60 s |
| Car delivery | take a car parked at the curb (its colour and type in the briefing), drive it to a garage marker on a road 150–350 m away and stop there | about 75 s plus driving time |
| Checkpoint run | three road markers 90–170 m apart, each with its own clock | distance / 8 m/s + 15 s each (35 s for the first) |

The first call is always a courier run. Briefings name places by the nearest street name
within 40 m, else by distance and direction from the booth and the district. The target has a
light column and a pulsing ring, a marker on the minimap (pinned to the rim when far away)
and an edge arrow with the distance; the clock runs at the top. Pay is about $150–500,
depending on the distance. A delivered car is driven into the garage (you step out, it fades). A job fails
when the clock runs out, when the car is wrecked, or on arrest or knock-out. The phone rings
again 6 s after each job.

**Dialog box** (`src/play/dialog.js`). Callers talk in a box at the bottom of the screen: a
portrait frame, the speaker's name in their colour and the line typed out (42 letters a
second, on the wall clock), held long enough to read (2.2 s, or 0.3 s a word) before the next
queued line; a blinking marker shows when more follow. A click or tap on the box, Tab or the
controller's B (on foot) finishes the line or moves on. Each job has its caller, who briefs you
when you answer (the job's title still comes up in large letters), speaks at each step and
reacts to the result: Rosa at dispatch (courier runs), Kessler at the garage (car
deliveries) and Dex (checkpoint runs); in classic mode a voice on the line tips you off about
the tank. The names and lines are original. Portraits are placeholders for now: a head and
shoulders silhouette on the speaker's colour with their initial and faint scanlines. A
portrait image can be set per speaker (`CONTACTS.<id>.face`, an image URL); the frame shows it
instead (72 px square, pixelated scaling). The box sits clear of the minimap on desktop and
above the buttons and clear of the button column on phones.

**No hint or control boxes.** The game shows no key help, no hint line under the speed and no
message box for status changes (shadows on, traffic paused, out of reach, ...); the controls
are in this reference and the README. What matters in the game comes through the dialog box:
the job callers, the tank tip, the police scanner as the heat rises (one line per level), and
your own warning when your car is on fire. Big banners stay for job titles and results,
arrests and knock-outs, and district names.

**Classic mode** (start-screen checkbox, *Free roam in classic mode* under *Free roam ↗* on
the generator page, or K in the game; `src/play/classic.js`). Police, heat, a pistol and a tank:
- **Heat** 0–5 (badges at the top right; they blink while the police see you). Crimes add to
  it (doubled, and at least 0.6, when the police are within 45 m): a shot fired 0.1, a pedestrian knocked down
  0.6, a vehicle wrecked 0.7, ramming at speed 0.15, taking a car from the traffic in sight
  of the police 1, hurting the police or their cars 1. Taking the tank sets heat 3. Heat
  cools by about one level per 8 s once no officer has seen you for 25 s.
- **Police.** One car per heat level comes in from 90–170 m away with flashing lights. The
  cars use the same driving physics as you and follow an A* route over a 2 m navigation grid
  (lanes cheapest, then paved ground, then open ground; buildings, trunks, posts and cars
  parked at the curb blocked); close up they drive straight at you. Stuck, they back up and
  try a few metres to the side. When you are on foot or stopped within 14 m, an officer gets
  out and runs after you (5.3 m/s, slightly faster than you run). Caught on foot, or stopped
  in a vehicle with an officer at the door: *Arrested*. They do not shoot. Officers who lose
  you to a fast car run back to theirs. Cars no longer needed drive off and fade.
- **Pistol** (Q, on foot): 30 m, auto-aim within 12° of where you face, stopped by buildings,
  a tracer and a muzzle flash. Pedestrians and officers hit fall over and fade after a few
  seconds; with blood on (see above) they bleed. Vehicles take 22 points per hit.
- **Damage.** Vehicles have hit points (car 260, van 320, bus and truck 520, police 340,
  tank 2,500). Collisions above 4 m/s (14 km/h) damage both sides, 7 per m/s above that, the
  vehicle you drive taking 80 % of it: a car survives about four crashes at 50 km/h or ten at
  30 km/h, or a dozen pistol rounds; a tank shell still destroys it. At zero a vehicle burns for 2 s (4 s
  with you in it: get out) and explodes: a fireball, smoke, a 6 m blast that knocks people
  down and damages vehicles, and a smoking wreck that stays. Wrecked traffic leaves the
  simulation. A car hitting a pedestrian above 4 m/s knocks them down (see free roam above).
- **Health** 100: vehicles hitting you on foot above 3 m/s and blasts hurt, and it comes back
  slowly after 8 s without damage. At zero: *Knocked out*.
- **Arrested / Knocked out.** The job fails, you pay a fine (10 %, at least $100) or a
  hospital bill ($150 + 5 %), and you start again on foot at the booth with no heat.
- **The tank.** Classic mode parks one in the generated region: in a military area if there is
  one, else industrial land, else a parking lot, else open paved or green ground, at least
  60 m from the booth and with room for its 7.4 × 3.6 m footprint. The minimap marks it.
  When classic mode starts, a banner tells where it is (*Army tank: unguarded, 770 m east, on
  industrial land in …*), and for 45 s, or until you are within 20 m, the edge arrow points
  to it (after a running job, before the ringing phone) and its minimap pin blinks.
  It turns on the spot, tops out at 40 km/h, shoves parked cars and wrecks aside and crushes
  what it runs into. Z / X turn the turret, Q fires a shell (70 m/s, 90 m range, every 1.4 s)
  that explodes on buildings, vehicles or people with a 7 m blast.

It is an original mode with genre mechanics (top-down camera, walking, taking over vehicles,
phone jobs, heat and police). It uses no names, characters, text, art or assets from any
existing game.

**Drawing only what is near.** Free roam splits every generated mesh into 160 m tiles by
triangle centre; the pieces share the mesh's vertex buffers, so this costs one index buffer
per piece and no extra geometry. Each frame a tile is drawn when its box meets the camera's
view, or the sun's shadow square around the player stretched toward the sun as far as the
tallest caster's shadow reaches (at most 400 m). Vehicles, people and signal lamps are drawn
within the view radius plus 25 m. On the Stuttgart map (1.9 km square, 1.95 M triangles) this
takes a frame from 4.5 M triangles to about 0.15–0.2 M with shadows and 0.08 M without.
`play.html?chunk=0` draws whole meshes for comparison; `?chunk=N` sets the tile size. The
generator page keeps whole meshes for its overview, picking and exports.

**Controls.** *Mouse aim* (the default on desktop): the character always faces the crosshair,
W A S D move up, left, down and right on screen whichever way it faces, a click fires (held:
repeats) and the shot goes to what is under the crosshair; in the tank the turret turns
toward it. *Turn and walk*: A / D turn, W / S walk, Z / X turn the turret. Vehicles steer
with W A S D in both. The choice is on the start screen and on L, and kept between visits.
Phones and tablets use the touch stick, with Map, *3D* (the perspective: straight down or
tilted, like T; lit while tilted), − and + buttons: along the top in landscape, a column on the
right edge in portrait (clear of the HUD text and the job objective). Clicks never select
surfaces or agents in free roam (that is the generator page's inspector).

**Game controllers** (`src/play/gamepad.js`; the browser's standard mapping, Xbox and
PlayStation layouts). A controller takes over once a stick or button is used (the crosshair
goes) and hands back on a key press or a mouse click. On the start
screen A (or Menu) plays the default map.

| Control | On foot | Driving |
|---|---|---|
| Left stick | walk where it points (north up; a full push or L3 runs) | steer |
| Right stick | aim: face it, the left stick strafes | the tank's turret turns toward it |
| A | jump | handbrake |
| X, RT | fire (held: repeats) | X: the tank gun; RT: gas (analog) |
| LT, B | | brake and reverse (analog) |
| LB / RB | | turn the tank's turret |
| Y | enter a vehicle, answer the phone | get out |
| D-pad | up / down zoom, right 3D, left map | same |
| Menu | pause the traffic | same |

**Full screen** (desktop): Alt+Enter or the button above the clock; the browser's Esc leaves
it. Hidden on touch devices (their browsers offer their own).

**Running over poles.** Lamp posts and sign posts (mapped, inferred and derived) give way to a
vehicle faster than 3 m/s (11 km/h); slower, they stop it like any post. The pole leaves the
static meshes (its triangles are hidden and copied into a piece of its own), topples along the
hit about its foot, bounces once, slides up to about a metre and lies in the street for 2 min
(at most 80 at a time; the spot stays empty). A lamp goes dark: its light, ground pool and halo
are off, and its head turns grey. The car loses about a fifth of its speed to a lamp post and
a twelfth to a sign post, and the hit counts as a small crash (60 % or 35 % of the speed) in
classic mode. The tank flattens them at any speed with hardly a loss, police cars knock them
down too, and blasts (wrecks, shells) take down those within 80 % of their radius. The
generator lists the poles in `objects.knock` (position, height, feature, lamp index); free roam
matches them to their collision circles.

**A car next to you.** At the start and after every respawn a car (or van) is parked 3–11 m
away: on level ground clear of buildings, stairs, water and other vehicles, off the traffic
lanes and not straight ahead where possible, lined up with the nearest street. One that was
never driven is moved, not duplicated.

**Under buildings.** What has no ground floor does not block the ground: canopies
(`building=roof`, carports), raised parts (`min_height`, `building:min_level`) and buildings over
a passage way (`tunnel=building_passage`, `covered=yes`, about 3 m clearance). They block only
what reaches into them, so people and cars pass beneath (a vehicle by its height), and their
roofs stay walkable. The player's ring shows through roofs.

**Traffic around the player.** Free roam simulates vehicles and pedestrians only within a
radius of the view: 250 m by default, set on the start screen or with Y (150, 250, 400, 600 m
or the whole map; kept between visits). Agents beyond the radius plus 25 m are dropped. New
ones appear between the edge of the view and the radius: lanes are topped up to a fifth of
the seeding density (what the whole network settles to once seeded vehicles have left through
its sinks), walkways to the whole network's pedestrian density, and benches and stops get
their sitters as they come into range. Map-edge entries only feed traffic inside the radius,
signals and trams run everywhere, and a teleport (arrest, wasted) reseeds the disc at once.
On Stuttgart this keeps the traffic seen near the player and cuts the simulation from about
1.1 to 0.4 ms per frame (550 to 50 vehicles, 2,700 to 370 pedestrians). Below the view radius
(zoomed out, or 150 m while driving fast) newcomers can appear in sight.

## Time of day and weather

![Morning, noon, evening and night](time-of-day.jpg)
![Night: lit windows on the synthetic building block](night.jpg)
![Rain after sunset: wet paving, puddles, rain streaks and neon glow](rain.jpg)

**Clock.** Both viewers run a continuous clock in local solar time (12:00 = sun due south,
or due north in the southern hemisphere). The sun's azimuth and elevation come from the
latitude, the date and the hour (declination and hour angle; refraction only for sunrise and
sunset). Lighting is interpolated over the sun's elevation, from deep night (below -14°)
through blue hour, sunrise / sunset and golden hour to full day (45° and up): sun colour and
strength, sky and ground light, exposure, a three-colour sky gradient and the fog colour.
Below the horizon a dim, fixed moon light takes over; the switch happens near -2°, where both
are nearly off, so the shadow direction never jumps.

- View panel: *Time of day* slider (00:00-24:00), *Date*, *Clock runs* (stopped, real time,
  1 min/s, 10 min/s, 1 h/s), and preset buttons. *Dawn* and *Dusk* are 25 minutes after
  sunrise / before sunset for the date and place, *Day* is 13:00, *Night* 23:30.
  A preset runs the clock forward to that time in 2.5 s instead of jumping.
- Darkness drives the night look: windows light up at random and in varied warmth from an
  emissive map aligned with the facade texture (about 30 % in residential facades, 40 % of
  the panes in glass facades), street lamps throw warm pools of light with a halo at the
  head, vehicles get twin headlight cones (26 m, 30 m for buses and trucks, 36 m for trains),
  glare at the lamps and red light behind them (stronger when braking), police cars throw
  red and blue light around them, shop signs, skylights and bus shelters glow.
- Free roam adds real light: the eight street lamps nearest the view (two on phones) and the
  headlights of the vehicle you drive light walls, cars and people. None of them casts
  shadows; only the sun (or moon) does, as before (O).
- **Glow and colour grade** (on by default on desktop, off on phones; generator checkbox,
  free roam B): bright light blooms (strongest at night). By day the image is a little
  brighter with a cool blue-grey cast, a light haze that lifts the darks, and softer contrast
  and colour; at night it gets teal shadows, warm highlights, more contrast and saturation
  and a vignette; dusk and dawn blend the two. The retro style replaces it while on.
- Streets have more character: damp dark patches, sealed cracks, flecks of spilt paint and
  gum spots on asphalt and paving.

**Weather.** *Rain* and *Fog* sliders (0-100 %), free roam key G.
- Both make it overcast: less direct sun, a greyer and darker sky and ambient light. Lamps,
  windows and headlights come on early in heavy weather.
- Fog shortens the visibility from the full extent down to about 45 m. Rain adds a light haze.
- Rain: falling streaks in a box around the view centre. They are fixed in the world and wrap
  around the box, so moving does not drag them along; their brightness follows the sky light.
- Wet surfaces: while it rains, paved and built surfaces darken and turn glossy within
  seconds (facades and grass less).
- Puddles: they grow over about 90 s of heavy rain to up to 22 % of flat paved ground (roads,
  sidewalks, paths, lots, flat roofs). Potholes and unpaved ground fill first. The *Puddles*
  slider shows the current coverage and sets it directly.
- Puddles reflect the current sky gradient with a Fresnel term (stylised, so they read from
  straight above), and the warm glow of street lights at night. Ripple rings show while it
  rains.
- After the rain the puddles dry in 2-8 minutes (faster in sun) and the ground around them
  stays damp until they are gone. Lamp and neon pools are brighter on wet ground.
- **Snow** (*Snow* slider, free roam presets *Snow* and *Blizzard*): soft flakes drift down
  around the view, the sky turns overcast and visibility drops. Snow settles on whatever faces
  up, in patches first that close up: in about a minute of heavy snow, three of light. The
  *Snow on the ground* slider shows the cover and sets it. Roads keep grey slush where traffic
  drives: the lanes and junction connectors are drawn into a top-down track map, so the wheel
  tracks follow the lanes, through turns too; trodden paths follow the footways. Pavements,
  grass, roofs, tree crowns and the roofs and bonnets of cars turn white; facades stay clear.
  The snow throws light back: a brighter, cooler ground bounce, stronger at night. Without
  snowfall it melts over minutes (faster in sun and rain).
- **Weather that changes by itself** (generator checkbox, free roam *Changing*, the default):
  a state holds for one to three minutes, then the next is drawn by season (snow and frost in
  winter, rain otherwise; never the same twice) and the weather eases into it over about
  20 s. The HUD names the current weather.
- **Christmas mode** (free roam start screen toggle, on by default from December to
  6 January; generator checkbox): the date is 24 December and the weather is fixed to winter:
  snowfall, light snow, overcast, a frosty clear sky and now and then a blizzard, never rain
  (G cycles only these). The snow stays (at least 80 % cover), and the street trees (near a
  road or path) carry coloured lights that glow at night.

The wet and snowy look is a shader patch on the realistic materials, driven by shared uniforms. Changing
the weather recompiles nothing. Semantic colours, exports and traffic are not affected. In
free roam, wet roads reduce grip. The free-roam tab takes over the clock (time, date, rate)
and the weather from the generator.

*Retro pixel style* (View panel, start screen, or R in free roam) renders the scene at a third
of the screen resolution into a half-float target. It then draws it with nearest-neighbour
upscaling, tone mapping, a saturation boost, 4 × 4 ordered dithering and 14 levels per colour
channel. It is our own low-resolution look; it does not copy any game's art.

## Weathered surfaces and detail

![Weathered surfaces in Monaco: concrete facades, asphalt, paving, rooftop units](gritty.jpg)
![Dusk with neon shop signs and their glow on the pavement](neon.jpg)

All realistic-mode textures are painted procedurally on canvases at load time (`src/surfaces.js`,
seeded per material, tileable). Nothing is downloaded and no image from any game is used. The
look is a worn, hand-painted city, our own take on the genre. Surfaces vary by **district**, which
comes from the OSM land use around each road:

| district (land use) | asphalt | sidewalk paving |
| --- | --- | --- |
| residential | light greenish slate | olive-grey checkered slabs |
| commercial, retail, civic, education | light warm grey | pale beige-tan slabs |
| industrial, railway, military | light blue-grey, more cracks and potholes | grey concrete bands |
| everything else | light neutral grey | grey slabs |

The asphalt is a light, sun-bleached grey (base colours around #70-#80 per channel), with
light oil stains and tyre wear, so markings, stains and the shadows of buildings and trees
read clearly from above.

- **Asphalt:** grain, tyre streaks along the lanes, patches, oil stains and cracks. Tiles repeat
  every 11 m.
- **Paving:** slabs with mortar grooves and bevels, plus drain grates on the curb side, utility
  hatches, scuffs and gum.
- **Facades:**
  - weathered brick (red and dark), plaster, brutalist concrete with ribbon windows;
  - offices with dark tinted glass;
  - corrugated metal for industry.
  All of them carry rain streaks and a grimy base band.
- **Roofs:** tar and gravel (flat) or tiles (pitched).
- **Bridges:** concrete with rust streaks and spalls with exposed rebar.

Geometry-level detail (option *Wear and detail*):
- a soft **curb shadow** strip along every curb and around junction corners;
- **manholes** every 30–60 m in a lane, and **potholes**, most frequent in industrial districts;
- **expansion joints** at the ends of bridge decks;
- stencilled **road text**: SLOW before zebra crossings, STOP before stop lines, BUS in bus
  lanes. The letters are stretched along the lane so they read from the driver's seat;
- **chevron hatching** at both noses of traffic islands;
- **flat roofs** with a parapet, HVAC units with fans, skylights (they glow at night), exhaust
  fans that spin in the viewer, and a helipad on large roofs of 35 m or more;
- a **roller door** on the road-facing wall of garages, and of industrial buildings with a
  yellow-black hazard frame.

**Neon shop signs** (option *Neon shop signs*) come from OSM `shop`, `amenity` (restaurant,
fast food, cafe, bar, pub, nightclub, cinema, pharmacy, bank, fuel, casino, ice cream, theatre),
`tourism` (hotel, motel, hostel, guest house) and `leisure=fitness_centre`. These are mapped as
nodes or on building outlines. Each sign hangs 3.1 m up on the nearest wall and shows a generic
category word (FOOD, PIZZA, BAR, HOTEL, CAFE, 24/7, +, …), never a mapped name or brand. Signs
glow from dusk and cast a coloured pool on the pavement. There are at most two signs per wall.

The GLB and OBJ exports keep plain colours per material (the textures are not embedded). The
curb shadow is exported as a 35 % transparent black strip. In semantic mode curb shadows,
manholes, potholes and joints count as road, and shop signs have their own class
`signage` [240, 0, 160].

## Districts and built-up ground

![Monaco: paved built-up ground, districts with their limits and names](districts.jpg)

**Districts** (option *Districts*, overlay *District limits and names* in the View panel):
- Sources: administrative boundaries (`boundary=administrative`, `admin_level` 7-11) and
  place areas (`place=city|town|village|hamlet|borough|suburb|quarter|neighbourhood|
  city_block` as closed ways or multipolygons), assembled from their member ways and clipped to
  the extent. A place mapped both as a boundary and as a place area is kept once.
- Every point belongs to the finest region around it, on a 10 m grid.
- If the polygons with a level finer than municipality (admin level 9 and up, suburb, quarter,
  ...) cover less than 40 % of the extent, place nodes fill the gaps. These are suburbs,
  quarters and neighbourhoods (else villages and towns), fetched from three times the extent.
  Each takes the Voronoi cell around it, inside the municipality that contains it, and is
  marked *approximate*. A node with the same name as a polygon extends that polygon.
- The overlay draws municipality borders wide and yellow, district borders narrow and magenta
  (dimmer for approximate cells), and names with their parent region. Approximate cell borders
  are drawn only where the owner actually changes.
- Hovering shows the district chain in the status line, e.g. "La Condamine, Monaco". The
  inspector adds a *district* row.
- Free roam shows a banner when you enter a district, plus the HUD line and the minimap
  borders.
- The GLB root extras carry every region: name, kind, level, parent, OSM reference and
  clipped outline in local metres. Use it to tag sensor data by district.

**Built-up ground** (option *Paved ground in built-up areas*): mapped land use is paved
already. Where nothing is mapped but the city is dense, the ground between buildings is paved
too:
- Density: the share of built surface in a 120 m window on a 10 m grid. Building footprints
  count fully, road surfaces (carriageway plus sidewalks) at 0.6.
- Threshold: 16 %, or 6 % inside suburb, quarter, neighbourhood and city-block polygons.
- The mask is contoured with marching squares on the smoothed density, simplified to 1.2 m,
  and draped like land use. Its surface is stained concrete slabs and asphalt patches with
  weeds (`lu_urban`, class `landuse_paved`).
- Mapped land cover (parks, grass, woods, water, pitches) lies on top and stays green. The
  rest of the ground stays grass.

On flat ground the ground plane and all draped layers are built on a 25 m grid. Two huge
triangles lose depth precision once they are clipped at the near plane, and the layers lifted
1-2 mm above them would flicker.

## Parked cars and bicycles (procedural)

![Parked cars on inferred street parking in Monaco](parked.jpg)

Option *Parked cars and bicycles* (on by default). Which slots are taken, and the type and
colour of each car, are procedural and deterministic; every car and bicycle is a feature with
`procedural: true`.

- **Street parking.** Cars stand in the parking bands of roads, at the band's orientation:
  - parallel, every 5.9 m, about 80 % taken on mapped bands and 70 % on inferred ones;
  - diagonal (turned 60° toward the curb, nose first) or perpendicular, every 2.6 m.
  They face the traffic on their side of the road. Cars keep clear of crossings (5 m), bus
  stops (13 m), traffic signals (8 m), fire hydrants, junction mouths (where the band is
  squeezed) and buildings. 12 % are vans; vans do not use angled stalls.
- **Inferred street parking** (option *infer street parking on residential streets*, on by
  default). Residential streets without any `parking:*` tag get a 2 m parallel band on each
  side. It is dropped again outside built-up areas, by the same test as inferred sidewalks.
  A tagged width must leave room for the lanes. This widens those streets by 4 m curb to
  curb; switch it off to keep the mapped cross-sections.
- **Parking lots** (`amenity=parking` surfaces): stalls of 2.5 × 5 m in double rows with 6 m
  aisles along the lot's longest edge, with painted stall lines (with the lane markings).
  About 65 % are taken, mostly nose in.
- **Bicycles:**
  - through about half of the hoops of procedural bike racks;
  - at mapped `amenity=bicycle_parking`, with hoops by `capacity`;
  - in groups of one to three leaning against facades at the back of sidewalks.
- **Meshes.** The same shapes as the simulated cars and vans, about 57 triangles each: body,
  cabin glass, roof, light panels and axle blocks. They are static meshes in class `car`
  (exported) and also come as a list (`objects.parked`).
- **Free roam.** The static cars are hidden and every parked car becomes a vehicle you can
  take over with E. Cars at the curb do not enter the traffic simulation's obstacle list,
  since they stand off the lanes, until you have moved one.

Monaco ±600 m gets about 1,280 parked cars (mostly inferred street parking) and 45 bicycles
for about 75k triangles; the number of cars is capped at 4,000.

The traffic simulation used to seed vehicles at full speed just before a red signal, which
could count as a red-light entry in the first second. Seeded vehicles now start slow enough
to stop at the line.

## Props and ground detail (procedural)

![A procedural food stand on open ground at dusk, with its neon sign and glow](props.jpg)

Option *Props and ground detail in open spaces* (on by default, density sparse / normal /
dense). The ground between roads and buildings gets the things a lived-in city has. None of
it comes from OSM: every prop is a feature with `procedural: true` and kind `prop` (decals:
`decal`), the inspector marks them "procedural", and the result is the same for the same data
and settings. Switch it off for sensor data that must contain only mapped objects.

Each point has a context: plaza (pedestrian area), park (park or grass), industrial,
commercial, residential, civic (from land use), urban (built-up ground) or rural. Props are
placed at anchors:

| anchor | what, by context |
| --- | --- |
| building walls away from the street | dumpsters with trash bags, wheelie bin rows, pallet stacks, crates, barrels, containers (industrial), bike racks |
| paths (not sidewalks) | benches facing the path every 18-32 m, a bin next to every second one, picnic tables in parks, food carts with umbrellas in busy places |
| outer edge of sidewalks | food stands, vending machines, bike racks, planters, bins, benches |
| plazas and open lots | planters, benches, stands and carts on plazas; container rows, pallets, barrels, crates and cone circles in industrial yards; picnic tables in parks |
| ground decals | oil stains, tyre marks, cracks, weeds, litter and drains on paved ground; dirt patches, flowers and leaves on grass |

- **Clearance.** Everything stays clear of carriageways, sidewalks, paths and rails. It also
  avoids buildings, water, sports pitches, playgrounds and parking lots, trees and mapped
  furniture, and other props. Wall props only go on walls facing away from a street.
  Slopes steeper than about 25 cm across a prop are skipped.
- **Looks.** The models are simple boxes and cylinders with painted, weathered textures.
  Containers are corrugated, dumpsters and barrels painted and rusty, pallets and crates
  wooden, awnings and umbrellas striped.
- **Food stands.** Each carries a generic word on a neon roof sign (FOOD, HOT DOGS, KEBAB,
  COFFEE, PIZZA, ...; never a brand) that glows from dusk and lights the pavement.
- **Night and weather.** Vending machines light up at night. Props get wet in the rain, and
  paved decals take puddles like the ground around them.
- **Free roam.** Props block movement like furniture: containers and other long props as
  thick lines, the rest as circles.
- **Export.** Props are exported (GLB, OBJ, instances; class `prop`, or `furniture` for
  benches, bins, planters, racks, picnic tables and vending machines). Ground decals are
  texture-only and are left out of exports, because a plain-colour export would show them
  as solid squares.

Monaco ±600 m gets about 280 props and 3,900 decals for about 20k extra triangles; ±1500 m
about 700 props and 3,300 decals for about 36k (the decal grid coarsens with the extent, and
both are capped). Generation takes about 0.05-0.2 s longer.

## Tests

```sh
npm test                      # Node: synthetic, Monaco, West Oakland; flat and with terrain
npm run serve & npm run e2e   # Browser: mocked Nominatim/Overpass/terrain tiles, search → mesh → pick → export (needs Playwright)
```

The Node test checks finite positions/UVs, index ranges, upward-facing horizontal surfaces and
degenerate triangle ratios. On terrain it also checks the maximum road grade and that no
driving-surface vertex lies below the conformed ground. The synthetic set gets semantic checks:
inferred sidewalks kept in the built-up centre and dropped on the rural road, stop, give-way
and arrow counts, the parking mesh, median corners without fallback, and the lifted bridge.
The e2e test runs the full UI flow against generated terrarium tiles and validates the GLB
structure and its georeference extras. It also checks the instance GLB (unique instance ids,
node naming), that generation ran in the worker, and the bundle round trip: a fresh page with
all outside requests blocked loads the bundle and reproduces the same triangle count. Both
GLB variants pass the Khronos glTF validator with 0 errors and 0 warnings.
The synthetic checks also cover:
- the multipolygon area with a hole (2,800 m²) and the traffic island;
- the cross-section width with bus, cycle and parking lanes, and the cycle tracks;
- four lifted bridges (over road and rail), the ballast bed and sleeper count, embedded tram
  detection and the flush-rail length;
- the building count, including the outline replaced by its parts;
- exact heights: a gabled house ridge at 9.3 m, a tagged office at 12 m and a 30 m tower part.
- the sea: a coastline in two ways across the south-west corner with an island, its area
  (80 × 80 m triangle minus the island), water / island / land points, and the free-roam
  block; on Monaco the sea share of the extent, water in the south-east and land in the
  north-west, and on terrain the sea surface at sea level with the seabed below it;
- sitting and waiting pedestrians (traffic runs): people on their seats and at stops, none
  off their spot or two on one seat, arrivals and departures during the run; the e2e test
  picks a seated pedestrian and checks the inspector text;
- parked vehicles: diagonal, inferred-street and lot cars and stalls in plausible numbers,
  no parked car on a travel or cycle lane or in a building, bicycles present, the same list
  on a second run, and nothing with the options off; the e2e test takes over a car parked at
  the curb in free roam;
- procedural props: more than 20 props of at least 8 kinds and 500 decals, no prop vertex
  on a carriageway, sidewalk or building, every prop marked procedural, the same result on a
  second run, and none with the option off;
- districts: the municipality relation, a quarter polygon (also mapped as a node), two suburb
  nodes as Voronoi cells, the lookup and parent chain at three points, borders and labels;
- paved built-up ground around the dense quarter and none in the forest corner, and every
  land use in the paved class;
- the sun position (Munich at the June solstice: 65.3° at noon, due south, sunrise near 04:00
  solar time), the southern hemisphere and polar day;
- wear and detail: SLOW, STOP and BUS stencils, manholes, island chevrons, expansion joints,
  rooftop units, a roller door, district asphalt and paving, curb shadows, and exactly four
  neon signs (24/7, BAR, HOTEL, PIZZA) from a shop, bar, hotel and pizza restaurant.

`tests/synthetic.mjs` contains the edge cases (+, T and Y junctions, an acute merge, a
dual-carriageway split, a width change, a curve with a dead end, a bridge over a road,
separately mapped sidewalks, a signalised junction with turn lanes and a signalised crossing,
stop and give-way signs, diagonal and parallel parking, a crossing way and crossing nodes, a
footway network with steps, a pedestrian area, a multipolygon square with a hole, a traffic
island, a 4-lane street with bus, cycle and parking lanes, cycle tracks, a roundabout, building
centres). It also has a double-track railway with a siding, a level crossing, a road bridge
over the line and a rail bridge over a road, trams in a street, and buildings covering every
roof type, a courtyard multipolygon, building parts with a tower, a canopy and a tagged
height. It also has land cover (park, playground, pond, wood, pitch, parking lot), land use
(residential, school, commercial, industrial with a generic building), barriers, street
furniture, and traffic signs (a stop sign, maxspeed changes, a forward-only mapped speed
limit, a warning sign and a city limit).
`tools/make-synthetic.mjs` writes it as Overpass JSON for loading in the browser.

Fixtures: `monaco.osm.gz` (GraphHopper test data) and `West-Oakland.osm` (OSMnx test data),
both © OpenStreetMap contributors, ODbL. `terrain/` holds 4 Terrain Tiles covering Monaco
±600 m.

Timing in the test container (parsed data to mesh, warm):
- Monaco ±600 m, 309 road edges and 460 buildings: about 140 ms for 54k triangles.
- Monaco ±1500 m, 964 buildings: about 220 ms for 110k triangles without the traffic graph,
  land use, land cover, furniture and signs. With them, about 0.8 s for 147k triangles: the
  traffic graph takes about 0.5 s, signs about 60 ms, land use about 30 ms. Districts take
  about 5 ms to parse, the built-up mask about 55 ms. Land use draped
  on terrain adds up to one ground mesh of triangles per layer it covers.
- With terrain add the ground grid (90k vertices) and grading: about 0.4–0.5 s, plus about
  0.2 s to decode and resample the tiles.
- *Wear and detail* and neon signs raise Monaco ±1500 m from 207k to 334k triangles (the flat
  ground grid and the paved layers account for about 42k of the base). The
  extra cost is mostly parapets, HVAC units and fans. Generation time stays at about
  0.6–0.75 s. Switch the option off for large areas or for sensor-data runs that need clean
  geometry.

About 4 % of junction rings (very acute or contradictory geometry) still use the fan fallback.

Land cover (Node, synthetic set, flat and on terrain): area counts, tree, barrier and
furniture counts, the exact pond (750 m²) and parking lot (2,000 m²) areas, no scattered tree
in water, on the playground or in a building, land cover lying on the ground on terrain, and
the free-roam collision grid (pond and trunks blocked, roads and the playground free). Land
use: four areas, generic buildings in industrial and commercial land use take that style while
typed ones keep theirs. Signs: every source produces signs, the stop sign and the mapped
forward-only 70 stand on the right of northbound traffic facing south, the derived 30 signs
stand on the right for both directions, and plates hang 1.8–3.2 m above the ground.

Trams and trains (Node, synthetic set, flat and on terrain): trains spawn, leave the area and
close the level crossings, at least 40 % of them are moving on average, no rail car overlaps a
road vehicle or another train (oriented boxes, every 0.3 s), and trams overlap road vehicles
at most twice. The e2e test picks a rail car (inspector text) and checks the stats line.

Roof stairs and moving on foot (Node, every case): a walker with the free-roam physics follows
every stair from its foot onto the roof (all 2 + 2 + 201 + 177 + 17 stairs of the five cases
make it), and across at least 97 % of the links between roofs from one end onto the other
roof (Monaco: 94 of 95); walkers jumping about on the roofs for 8 s (80 per case) never fall
through a roof, and walking on a lower roof beside a flight between roofs keeps you on it (at
most 5 % step off its edge), the stairs are no steeper than 40°, a walker stepping off the open side of a top
landing falls and lands on the ground or a lower roof, and a jump on flat ground rises
2.3 m and lands where it started after about 1.1 s; a running walker is stopped by a 1.4 m
fence and by a parked car and clears both with a jump, but not a 4 m city wall. The e2e test jumps with Space and walks
from a top landing onto its roof.

Dialog box (e2e): answering the phone opens the box with Rosa's two-line briefing and a
portrait placeholder.

Free roam jobs and classic mode (e2e): the booth rings, E answers it, the courier job runs
through its steps and pays; K switches classic mode on, the tank is placed, a shot knocks a
pedestrian down and raises the heat, at heat 2 a police car arrives and drives (two badges
lit), an arrest sends the player back to the booth with no heat or police, and the tank can be
entered (heat 3), its turret turned and its gun fired. Classic mode stays on while you sit in
the tank.

Fright (Node, every case with traffic): people within 30 m of a shot run; a walker 6 m short
of it is more than 9 m away 4 s later (about 24 m), most of them gain more than 4 m, and all
are calm again after 16 s. (e2e): classic-mode shots leave people running.

Game controller and full screen (e2e, a fake standard gamepad): A starts the default map, the
left stick walks north, Y takes the car next to you, RT drives it, a key press hands back to
the keyboard; Alt+Enter enters and leaves full screen and lights the button.

Getting out at speed (e2e): at 43 km/h E puts you on foot at once, and the car rolls on by
itself for more than 8 m and stops.

Running over poles (Node): at 50 km/h a car takes down a lamp post (losing more than 15 % of
its speed) and then a sign post, which no longer block; a car creeping into a lamp post is
stopped by it. (e2e): on the default map a lamp post and a sign post knocked down stop
blocking, topple as pieces of their own, and the lamp goes dark; on the phone, the 3D button
tilts the camera.

Driving past objects (Node): a car keeps its speed between posts 0.3 m beside its body, stops
at a post in its path, glances along a wall met at 10° at more than 8 m/s, rolls over a
kerb-high barrier and is stopped by a fence.

Tank hint, no hint boxes (e2e): classic mode on the default map starts the tank hint (arrow
target in its green) with the tip in the dialog box; the page has no key help, message box or
hint line. Terrain is off by default on both pages.

Pedestrian textures (e2e): on the default map the people in view have textured torsos, legs,
arms and heads, two legs, arms and hands each, and at least four clothing styles among them.

Blood (e2e): with the start-screen checkbox on, a pedestrian knocked down leaves one pool and
at least two splats; U turns it off, hides the stains and stores the choice.

Traffic (Node): on the synthetic set (300 s at triple vehicle density, also on terrain) and on
Monaco ±600 m (300 s), the test checks that connector endpoints and conflicts are consistent
and crosswalk references valid. It also checks that no vehicle enters on red and no pedestrian
starts on red. It counts overlapping vehicle pairs with an oriented-box test: 0 on the
synthetic set, at most 30 on Monaco, where carriageways in OSM overlap. It checks throughput,
the share of moving vehicles (no gridlock), that no vehicle waits longer than 150 s,
determinism for a seed, and the CSV header. The e2e test checks that traffic runs, the agent
inspector and the CSV download. It also covers the free-roam handoff: walking, taking over a
car, driving, and getting out. It runs the clock to the Night preset with heavy rain and the
retro style (night lighting, wet ground, growing puddles, rain, fog distance), shows the
district overlay, and in free roam checks the time key, the weather key, the district HUD and
the shadow key (sun shadows on at the start, following the player, off and on again with O).

## Known limitations

- **DEM quality.** Terrain Tiles are a mix of sources at 10–30 m in most of Europe and
  1–10 m in parts of the US. SRTM-derived areas include some buildings and vegetation (DSM
  effects). Grading hides most of it on roads; the ground between roads keeps the DEM's
  softness. Coastlines include bathymetry; the sea surface is laid flat at sea level over it.
- **Grade limit.** Road grades are capped at 20 % plus 6 % bridge ramps, track at 3.5 % plus
  2.5 % ramps. Real streets steeper than that are flattened.
- **Bridge heuristics.** Lift heights come from `layer`, not from clearance data. Bridges over
  water or valleys are not lifted; their decks run straight between the abutments. Piers are
  simple rectangular walls; there are no arch, cable or truss structures. Junction polygons on
  bridges have no underside.
- **Railways.** Switches and crossings are overlapping tracks, without frogs or check rails.
  There are no overhead lines, signals, platforms (`railway=platform`) or station buildings.
  Embedded tram detection is geometric. Sleepers make up most of the triangles in large yards;
  switch them off there.
- **Buildings.** Pitched roofs on non-rectangular footprints are plane-based approximations,
  not straight-skeleton roofs; footprints with holes get flat roofs. Windows are textures, not
  geometry. `building:colour` and `roof:colour` are not used. Estimated heights are only as
  good as the type defaults. Sidewalks inferred along roads can run into building footprints
  where the road width is overestimated.
- **Split widths.** Where a two-way road splits into two narrower one-ways at a node, the
  combined width at the node is that of the one-ways, so the surface narrows into a waist at
  the split.
- **Lane detail.** Lane-specific widths, `change:lanes` and `placement` are ignored. Parking
  bands run up to the junction trims (no curb extensions). Arrow shapes are generic, not
  country-specific. Road text is limited to SLOW, STOP and BUS, and there are no bike pictograms. Side-less tags
  (`cycleway=lane` on a oneway, `busway=lane`, `lanes:bus`) assume right-hand traffic for the
  side. Cycle tracks are not continued around junction corners; the corner piece is sidewalk.
- **Stop lines.** They are only generated from tags; untagged priority rules are not derived.
- **Built-up test.** Files without buildings fall back to tag hints. A partial building layer
  (some old extracts) can suppress sidewalks; switch off "only in built-up areas" then.
- **Fan fallback.** About 4 % of junction rings still use the fan, mainly where mapped geometry
  contradicts itself near a node.
- **Areas.** `area:highway` outlines of carriageways (detailed road-surface mapping) are not
  used to replace the generated ribbons. Areas are not clipped against roads that cross them.
- **Traffic.** Vehicles do not change lanes; the lane is fixed by the connector taken at the
  previous junction. There is no overtaking, no parking manoeuvre and no cyclists.
  Buses do not stop at bus stops, and the people waiting there do not board: they leave after
  a while. Signals run fixed time. Where carriageways overlap in OSM, or a connector
  through a junction cluster crosses itself, vehicles can overlap. Rare deadlocks are broken
  after 60–100 s (counted as "gridlock breaks"). Vehicles stuck for 150 s are removed.
- **Trams and trains.** Routes are random walks over the track, not timetabled lines. There
  are no signals on the track, and passing loops on single track are not used for planned
  crossings: an opposing train waits or, after 25 s nose to nose, fades out. Stops come only
  from mapped stop nodes on the track; no passengers board. Trains drop out of view at the
  area border and fade at buffer stops. Barriers at level crossings are invisible boxes (no
  booms or lights). A tram that meets a car on its track at a junction waits; there is no
  priority for trams at signals.
- **Land cover and objects.** Land cover on terrain follows the ground mesh in height, and
  its outlines are exact. Overlapping land use areas of the same kind can flicker where they
  overlap. Trees are generic shapes, not species models. Fountains are flat water. Street
  names, fire escapes and vending machines are not generated. Simulated pedestrians walk
  through street furniture.
- **Traffic signs.** Faces are generic Vienna-convention drawings (MUTCD only for stop and
  speed). There is no text other than numbers. City limit signs carry no place name, and
  additional panels are ignored. Signs on a road node without a direction stand on both
  sides. The plate faces follow the road direction at the node, not the mapped sign
  orientation. Signs for traffic signals are not drawn (the signal heads are).
- **Clock.** Solar time, not clock time: there is no time zone or daylight saving, so 12:00
  is solar noon, which is about 13:00-14:30 on a summer clock in central Europe. There is no
  moon phase, no stars and no twilight scattering model; the sky is a three-colour gradient.
- **Weather.** Rain is visual only: no wet-road sensor effects, spray, splashes on cars or
  wipers. Puddles come from a noise field, not from the terrain's low points. They reflect the
  sky and a warm night glow, not the buildings or lights (no screen-space reflections).
  There is no snow, wind or lightning.
- **Districts.** OSM coverage decides the quality: places mapped only as nodes give Voronoi
  cells, which are approximations. Very large municipality boundaries (whole cities at admin
  level 6) are not fetched. Unnamed regions are skipped.
- **Built-up ground.** Density with fixed thresholds: villages with large gardens stay grass,
  and wide industrial yards without buildings can stay grass.
- **Sea.** The sea needs a coastline inside the fetched area: an extent entirely offshore, with
  no coastline in it, shows as land. Coastline errors in OSM (wrong direction, gaps) give a
  wrong or missing sea; there is no repair beyond joining chains and extending loose ends.
  The sea is flat, with no waves, tides or shore foam.
- **Parked vehicles.** Placement is procedural: real parking occupancy, driveways and
  no-parking zones that are not mapped are unknown. Inferred street parking widens residential
  streets. There are no motorcycles, scooters or trailers, and bicycles cannot be ridden.
  Simulated pedestrians walk through bicycles. In the generator view, simulated traffic does
  not see parked cars (they stand off the lanes).
- **Props.** Procedural, not mapped: they can stand where nothing stands in reality, and the
  shapes are generic. Simulated pedestrians walk through them. Wall props need building
  outlines, so files with building centres only get none there. There are no parked cars,
  bicycles, people at stands or animated props.
- **Weathered surfaces.** Textures tile, so the wear pattern repeats every 11 m on asphalt and
  every few slabs on paving. Grime is per material, not per building. Roller doors are closed
  and do not animate. Exhaust fans spin only in the viewer. There are no rooftop pipes, fire
  escapes or water tanks. Rebar shows only in the bridge texture. Neon signs use the wall closest
  to the shop, which can be a side or back wall. Signs for shops inside large malls can cluster
  on one wall.
- **Vehicle textures.** One drawing per vehicle type and face: cars of a type differ by
  colour, body style (two for cars), dirt and rust, not by their artwork. The atlas runs at
  about 30-60 pixels per metre on cars and 10-20 on long rail cars. There are no reflections
  (no environment map) and no damage decals; wrecks are darkened, not deformed.
- **Free roam.** Keyboard only. Simulated vehicles are not pushed by collisions; they run on
  their lanes. Poles, fences and parapets do not collide. In the top-down perspective tall
  objects lean away from the screen centre. Money is not saved between sessions. Sun shadows
  draw the buildings, trees and vehicles a second time each frame; on slow machines switch them
  off with O. Shadows beyond the 60-220 m square around the player are not drawn.
- **Roof stairs.** Placement is procedural, not mapped: real fire escapes and roof access
  are unknown. Stairs need one long enough wall or a corner pair facing away from the street,
  so tall buildings on small plots get none. The entrance side is a guess (the nearest road).
  The straight wall test does not see balconies or bay windows, which can stand in the way.
  The handrail is a plate, not a tube; there is no safety cage or ladder.
- **Jobs and classic mode.** Job targets are not checked for reachability (water or fenced
  areas can lie between). Police route on a 2D grid, so bridges and the roads beneath them
  are one layer, and they ignore one-way streets and signals. Officers on foot walk through
  vehicles. Simulated traffic stops for police cars but is not pushed by them.
  Shot or blasted pedestrians simply fade; nobody flees or reacts. The tank turret does not
  aim by itself, and shells fly flat.
- **No tiling.** One merged mesh per class, generated in one worker task. Up to about
  3 × 3 km works well; the ground mesh resolution drops to 10 m at that size.

## Possible next steps

- A port of the free-roam game to Godot 4 for desktop, web and Android builds: see
  [godot-port-plan.md](godot-port-plan.md).

Lane changes and actuated signals; timetabled tram and train lines with boarding passengers;
more job kinds and a saved game; an OpenDRIVE export of the lane graph; curb extensions;
street name signs and lettering, sign textures in the GLB; using
`area:highway` road outlines as the carriageway surface; straight-skeleton roofs and building
colours; rail switches, platforms and catenary; tiling across several workers for large
areas.

## Data and usage policies

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), ODbL 1.0.
Generated meshes are derived databases / produced works under the ODbL and need attribution.
Respect the [Nominatim usage policy](https://operations.osmfoundation.org/policies/nominatim/)
(the app sends at most 1 request/s and only on submit) and the Overpass API fair use. For heavy
or batch use, run your own Overpass instance and enter it under *Overpass endpoint*.

Elevation: [Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) on AWS Open Data.
Attribution is required per source, see the
[source list](https://github.com/tilezen/joerd/blob/master/docs/attribution.md).
The GLB `extras.attribution` includes it when terrain is used.

Vendored libraries: three.js r187 (MIT), earcut 3.2 (ISC). Their licences are in `vendor/`.
