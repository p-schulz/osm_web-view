// Materials: procedural canvas textures (realistic mode) and a semantic palette.

import * as THREE from 'three';
import { GRIT, drawNeon, NEON_COLOURS, vendingGlow } from './surfaces.js';
import { CAR_COLOURS } from './traffic/sim.js';
import { skinMaterial } from './traffic/skins.js';

// Semantic colours follow Cityscapes / Mapillary Vistas where a class exists there.
export const SEMANTIC = {
  road: [128, 64, 128],
  junction: [128, 64, 128],
  parking: [250, 170, 160],
  sidewalk: [244, 35, 232],
  curb: [196, 196, 196],
  marking: [255, 255, 255],
  crossing: [200, 128, 128],
  path: [220, 160, 60],
  cycleway: [128, 64, 255],
  bus_lane: [190, 80, 60],
  pedestrian_area: [96, 96, 96],
  island: [180, 165, 180],
  bridge: [150, 100, 100],
  rail: [230, 150, 140],
  building: [70, 70, 70],
  stairs: [70, 70, 70],           // part of the building
  ground: [152, 251, 152],
  curb_shadow: [128, 64, 128],    // part of the road surface
  signage: [240, 0, 160],         // own colour (shop signs)
  landuse: [152, 251, 152],       // Cityscapes "terrain"
  landuse_paved: [81, 0, 81],     // Cityscapes "ground"
  landcover: [152, 251, 152],     // Cityscapes "terrain"
  parking_lot: [250, 170, 160],   // Cityscapes "parking"
  vegetation: [107, 142, 35],
  wall: [102, 102, 156],
  fence: [190, 153, 153],
  guard_rail: [180, 165, 180],
  pole: [153, 153, 153],
  traffic_sign: [220, 220, 0],
  // Not Cityscapes classes: own colours.
  water: [0, 120, 255],
  street_light: [210, 170, 100],
  furniture: [255, 128, 0],
  car: [0, 0, 142],               // Cityscapes car (parked cars)
  bicycle: [119, 11, 32],         // Cityscapes bicycle
  prop: [170, 110, 50],           // procedural props: stands, dumpsters, containers, pallets, barrels
};

export const GROUP_LABELS = {
  road: 'Road surface',
  junction: 'Junctions',
  parking: 'Parking lanes',
  sidewalk: 'Sidewalks',
  curb: 'Curbs',
  marking: 'Lane markings',
  crossing: 'Crossings',
  path: 'Footways / paths',
  cycleway: 'Cycle lanes / ways',
  bus_lane: 'Bus lanes',
  pedestrian_area: 'Pedestrian areas',
  island: 'Traffic islands',
  bridge: 'Bridge structure',
  rail: 'Railway track',
  building: 'Buildings',
  stairs: 'Roof stairs',
  curb_shadow: 'Curb shadows',
  signage: 'Shop signs',
  landuse: 'Land use (green)',
  landuse_paved: 'Land use (paved)',
  landcover: 'Land cover',
  parking_lot: 'Parking lots',
  water: 'Water',
  vegetation: 'Trees and hedges',
  wall: 'Walls',
  fence: 'Fences',
  guard_rail: 'Guard rails',
  pole: 'Poles',
  street_light: 'Street lights',
  traffic_sign: 'Signs',
  furniture: 'Street furniture',
  car: 'Parked cars',
  bicycle: 'Bicycles',
  prop: 'Props (procedural)',
  ground: 'Ground',
};

// Base colour, texture painter, metres per texture tile, roughness.
const LOOK = {
  // Worn asphalt by district (land use): neutral, greenish slate, blue-grey, warm grey. Light,
  // sun-bleached tones, so markings, stains and shadows read from above.
  road:             { color: '#777b80', grit: 'asphalt', tile: 11, size: 512, rough: 0.93, stains: 6, cracks: 4, patches: 2 },
  road_residential: { color: '#717b76', grit: 'asphalt', tile: 11, size: 512, rough: 0.94, tint: [0.92, 1.05, 1.0], stains: 4, cracks: 8, patches: 3 },
  road_commercial:  { color: '#6d7785', grit: 'asphalt', tile: 11, size: 512, rough: 0.9, tint: [0.92, 1.0, 1.12], stains: 7, cracks: 3, patches: 2 },
  road_industrial:  { color: '#7f776f', grit: 'asphalt', tile: 11, size: 512, rough: 0.95, tint: [1.1, 1.0, 0.9], stains: 14, cracks: 7, patches: 4 },
  road_sett:     { color: '#6a6560', paint: 'sett', tile: 2, rough: 0.9 },
  road_unpaved:  { color: '#8a7860', paint: 'gravel', tile: 3, rough: 1 },
  // Flagstone paving by district; u runs across the sidewalk from the curb, v along it.
  sidewalk:             { color: '#a9a7a2', grit: 'flags', tileU: 2, tileV: 8, w: 256, h: 1024, rough: 0.85 },
  sidewalk_commercial:  { color: '#c3b394', grit: 'flags', tileU: 2, tileV: 8, w: 256, h: 1024, rough: 0.8, stains: 2 },
  sidewalk_residential: { color: '#838970', grit: 'flags', tileU: 2, tileV: 8, w: 256, h: 1024, rough: 0.88, pattern: 'checker' },
  sidewalk_industrial:  { color: '#8a8985', grit: 'flags', tileU: 2, tileV: 8, w: 256, h: 1024, rough: 0.9, flagsU: 2, flagsV: 8, stains: 8, pattern: 'band' },
  curb:          { color: '#c9c7c2', paint: 'granite', tile: 1, rough: 0.7 },
  path_paved:    { color: '#9d928a', paint: 'pavers', tile: 1.5, rough: 0.85 },
  path_unpaved:  { color: '#a8916c', paint: 'gravel', tile: 2, rough: 1 },
  cycleway:      { color: '#8e4a43', paint: 'asphalt', tile: 4, rough: 0.9 },
  steps:         { color: '#8d8b87', paint: 'steps', tile: 1, rough: 0.8 },
  bus_lane:      { color: '#7d3b33', paint: 'asphalt', tile: 4, rough: 0.9 },
  ballast:       { color: '#7d766c', paint: 'gravel', tile: 2, rough: 1 },
  sleeper:       { color: '#9a958d', paint: 'granite', tile: 1, rough: 0.9 },
  rail_steel:    { color: '#6d6763', rough: 0.35, metal: 0.8 },
  // Facades: one window per 3 m tile (a storey); windows also drive the night glow.
  facade_residential: { color: '#cbbfa9', grit: 'plaster', tile: 3, rough: 0.85, windows: [[0.3, 0.23, 0.4, 0.49]] },
  facade_brick:       { color: '#8a4a36', grit: 'brick', tile: 3, rough: 0.9, windows: [[0.3, 0.23, 0.4, 0.49]] },
  facade_brick_dark:  { color: '#5c3a30', grit: 'brick', tile: 3, rough: 0.92, brick: [92, 58, 48], windows: [[0.12, 0.12, 0.76, 0.16]] },
  facade_concrete:    { color: '#8d8b86', grit: 'concrete', tile: 3, rough: 0.9, windows: [[0.06, 0.34, 0.88, 0.28]] },
  facade_commercial:  { color: '#2a3642', grit: 'office', tile: 3, rough: 0.35, metal: 0.3, windows: [[0.03, 0.18, 0.3, 0.72], [0.35, 0.18, 0.3, 0.72], [0.67, 0.18, 0.3, 0.72]] },
  facade_industrial:  { color: '#8f8d86', grit: 'corrugated', tile: 3, rough: 0.75, metal: 0.3, windows: [[0.05, 0.08, 0.9, 0.1]] },
  roof_flat:     { color: '#4c4b4c', grit: 'tar', tile: 8, size: 512, rough: 0.97 },
  roof_tiles:    { color: '#874634', grit: 'tiles', tile: 2, size: 256, rough: 0.85 },
  parapet:       { color: '#7b7974', grit: 'concrete', tile: 3, rough: 0.9 },
  bridge:        { color: '#8c8983', grit: 'bridgeConcrete', tile: 4, size: 512, rough: 0.9 },
  // Decals and rooftop equipment: the texture spans the part (unit UVs).
  manhole:       { color: '#3b3a38', grit: 'manhole', unit: true, size: 128, rough: 0.6, metal: 0.4, alphaTest: 0.5 },
  pothole:       { color: '#1a1917', grit: 'pothole', unit: true, size: 128, rough: 1, alphaTest: 0.5 },
  expansion_joint: { color: '#5c5f62', grit: 'expansion', unit: true, w: 256, h: 64, rough: 0.4, metal: 0.7 },
  roof_hvac:     { color: '#8d9296', grit: 'hvac', unit: true, size: 128, rough: 0.5, metal: 0.5 },
  skylight:      { color: '#2a333a', grit: 'skylight', unit: true, size: 128, rough: 0.15, metal: 0.3 },
  roof_fan:      { color: '#3c4044', grit: 'fan', unit: true, size: 128, rough: 0.5, metal: 0.5, alphaTest: 0.5 },
  helipad:       { color: '#3f4448', grit: 'helipad', unit: true, size: 256, rough: 0.8, alphaTest: 0.5 },
  roller_door:   { color: '#7b8084', grit: 'rollerDoor', unit: true, size: 256, rough: 0.5, metal: 0.4 },
  roller_door_hazard: { color: '#7b8084', grit: 'rollerDoor', unit: true, size: 256, rough: 0.5, metal: 0.4, hazard: true },
  curb_shadow:   { color: '#000000', grit: 'curbShadow', unit: true, w: 64, h: 4, rough: 1, shadowDecal: true },
  ground:        { color: '#5f7350', paint: 'grass', tile: 8, rough: 1 },
  // Land use is paved: lots, yards and plazas with weeds and patches (green only where mapped).
  lu_urban:      { color: '#7d7b75', grit: 'lot', slabs: [3, 3], mix: true, grass: 0.35, stains: 5, cracks: 5, tile: 12, size: 512, rough: 0.95 },
  lu_residential:{ color: '#8d897f', grit: 'lot', pavers: [12, 36], grass: 0.35, stains: 3, cracks: 3, tile: 12, size: 512, rough: 0.95 },
  lu_military:   { color: '#6f7062', grit: 'lot', slabs: [2, 2], grass: 0.5, stains: 4, cracks: 7, tile: 14, size: 512, rough: 0.95 },
  lu_education:  { color: '#908b80', grit: 'lot', slabs: [4, 4], grass: 0.4, stains: 2, cracks: 3, tile: 10, size: 512, rough: 0.95 },
  lu_civic:      { color: '#959084', grit: 'lot', pavers: [8, 16], grass: 0.25, stains: 2, cracks: 2, tile: 10, size: 512, rough: 0.95 },
  lu_industrial: { color: '#76756f', grit: 'lot', slabs: [2, 2], mix: true, grass: 0.25, stains: 12, cracks: 8, tile: 14, size: 512, rough: 0.95 },
  lu_railway:    { color: '#7a7166', paint: 'gravel', tile: 4, rough: 1 },
  lu_commercial: { color: '#a29a8b', grit: 'lot', pavers: [15, 45], grass: 0.06, stains: 5, cracks: 3, tile: 12, size: 512, rough: 0.9 },
  lu_retail:     { color: '#9e9286', grit: 'lot', pavers: [15, 45], grass: 0.04, stains: 6, cracks: 3, tile: 12, size: 512, rough: 0.9 },
  sign_back:     { color: '#9aa0a6', rough: 0.6, metal: 0.4 },
  grass:         { color: '#668f45', paint: 'grass', tile: 6, rough: 1 },
  forest_floor:  { color: '#4f5a37', paint: 'grass', tile: 6, rough: 1 },
  farmland:      { color: '#8f7d55', paint: 'gravel', tile: 6, rough: 1 },
  sand:          { color: '#d6c595', paint: 'gravel', tile: 3, rough: 1 },
  pitch:         { color: '#4f8f45', paint: 'stripes', tile: 10, rough: 0.95 },
  playground:    { color: '#c7ae84', paint: 'gravel', tile: 3, rough: 1 },
  water:         { color: '#3b6d8c', paint: 'water', tile: 12, rough: 0.12 },
  sea:           { color: '#2a5878', paint: 'water', tile: 24, rough: 0.1 },
  trunk:         { color: '#5a4434', rough: 0.95 },
  foliage:       { color: '#55803a', paint: 'leaves', tile: 3, rough: 0.9 },
  foliage_conifer: { color: '#2f5a33', paint: 'leaves', tile: 3, rough: 0.9 },
  hedge:         { color: '#4a7135', paint: 'leaves', tile: 2, rough: 0.95 },
  fence:         { color: '#8a8377', rough: 0.8 },
  wall:          { color: '#a69d8f', paint: 'granite', tile: 2, rough: 0.9 },
  guard_rail:    { color: '#b5bac0', rough: 0.4, metal: 0.7 },
  pole_metal:    { color: '#5b6066', rough: 0.5, metal: 0.6 },
  lamp:          { color: '#f4ecd0', rough: 0.3 },
  sign:          { color: '#e8e8e8', rough: 0.5 },
  // Procedural props in open spaces (src/props.js). Walls use metres (u along, v up).
  dumpster_green:  { color: '#2f5a3a', grit: 'paintedMetal', tileU: 2, tileV: 1.2, w: 256, h: 160, rough: 0.6, metal: 0.3 },
  dumpster_blue:   { color: '#2d4a7a', grit: 'paintedMetal', tileU: 2, tileV: 1.2, w: 256, h: 160, rough: 0.6, metal: 0.3 },
  dumpster_grey:   { color: '#5c6166', grit: 'paintedMetal', tileU: 2, tileV: 1.2, w: 256, h: 160, rough: 0.6, metal: 0.3 },
  wheelie_grey:    { color: '#3c4044', grit: 'paintedMetal', tileU: 0.7, tileV: 1.05, w: 128, h: 192, rough: 0.7 },
  wheelie_green:   { color: '#2f6b3a', grit: 'paintedMetal', tileU: 0.7, tileV: 1.05, w: 128, h: 192, rough: 0.7 },
  wheelie_blue:    { color: '#2a5598', grit: 'paintedMetal', tileU: 0.7, tileV: 1.05, w: 128, h: 192, rough: 0.7 },
  wheelie_brown:   { color: '#5e4127', grit: 'paintedMetal', tileU: 0.7, tileV: 1.05, w: 128, h: 192, rough: 0.7 },
  container_red:   { color: '#8c2f25', grit: 'container', tileU: 2.4, tileV: 2.6, w: 256, h: 256, rough: 0.7, metal: 0.3 },
  container_blue:  { color: '#2b4f7d', grit: 'container', tileU: 2.4, tileV: 2.6, w: 256, h: 256, rough: 0.7, metal: 0.3 },
  container_green: { color: '#2f6248', grit: 'container', tileU: 2.4, tileV: 2.6, w: 256, h: 256, rough: 0.7, metal: 0.3 },
  container_orange:{ color: '#b7652a', grit: 'container', tileU: 2.4, tileV: 2.6, w: 256, h: 256, rough: 0.7, metal: 0.3 },
  container_grey:  { color: '#6d7276', grit: 'container', tileU: 2.4, tileV: 2.6, w: 256, h: 256, rough: 0.7, metal: 0.3 },
  pallet:          { color: '#a5875e', grit: 'planks', planks: 3, gaps: 0.75, tileU: 1.2, tileV: 0.15, w: 128, h: 64, rough: 0.9 },
  crate:           { color: '#9b7a4c', grit: 'planks', planks: 4, gaps: 0.4, frame: true, tileU: 0.9, tileV: 0.9, w: 128, h: 128, rough: 0.9 },
  barrel_blue:     { color: '#244e8f', grit: 'paintedMetal', bands: [0.3, 0.65], tileU: 1.8, tileV: 0.9, w: 128, h: 96, rough: 0.5, metal: 0.4 },
  barrel_red:      { color: '#8f2a22', grit: 'paintedMetal', bands: [0.3, 0.65], tileU: 1.8, tileV: 0.9, w: 128, h: 96, rough: 0.5, metal: 0.4 },
  barrel_rust:     { color: '#6b4a2d', grit: 'paintedMetal', bands: [0.3, 0.65], tileU: 1.8, tileV: 0.9, w: 128, h: 96, rough: 0.6, metal: 0.4 },
  barrel_black:    { color: '#26282b', grit: 'paintedMetal', bands: [0.3, 0.65], tileU: 1.8, tileV: 0.9, w: 128, h: 96, rough: 0.5, metal: 0.4 },
  vending_body:    { color: '#b8262e', grit: 'paintedMetal', tileU: 1, tileV: 1.9, w: 128, h: 192, rough: 0.4, metal: 0.3 },
  vending_front:   { color: '#b8262e', grit: 'vendingFront', unit: true, w: 128, h: 256, rough: 0.3 },
  stand_white:     { color: '#d9d4c8', grit: 'paintedMetal', tileU: 2.6, tileV: 2.2, w: 256, h: 192, rough: 0.6, metal: 0.2 },
  stand_yellow:    { color: '#d8b13a', grit: 'paintedMetal', tileU: 2.6, tileV: 2.2, w: 256, h: 192, rough: 0.6, metal: 0.2 },
  stand_teal:      { color: '#3e8a86', grit: 'paintedMetal', tileU: 2.6, tileV: 2.2, w: 256, h: 192, rough: 0.6, metal: 0.2 },
  stand_front:     { color: '#d9d4c8', grit: 'standFront', unit: true, w: 256, h: 256, rough: 0.6 },
  awning_red:      { color: '#c23b2e', grit: 'stripes', stripes: ['#c23b2e', '#efe7da'], tileU: 1.2, tileV: 2, w: 128, h: 64, rough: 0.9 },
  awning_green:    { color: '#2f7a45', grit: 'stripes', stripes: ['#2f7a45', '#efe7da'], tileU: 1.2, tileV: 2, w: 128, h: 64, rough: 0.9 },
  awning_blue:     { color: '#2a5aa0', grit: 'stripes', stripes: ['#2a5aa0', '#f1d348'], tileU: 1.2, tileV: 2, w: 128, h: 64, rough: 0.9 },
  cone:            { color: '#e25c1d', rough: 0.6 },
  trash_bag:       { color: '#1d1f22', rough: 0.35 },
  // Ground decals (alpha blended, unit UVs); not exported.
  decal_oil:       { color: '#1d1d20', grit: 'decal', decal: 'oil', unit: true, size: 128, rough: 0.25, blend: true },
  decal_tyre:      { color: '#1d1d20', grit: 'decal', decal: 'tyre', unit: true, w: 64, h: 192, rough: 0.6, blend: true },
  decal_crack:     { color: '#2a2825', grit: 'decal', decal: 'crack', unit: true, size: 128, rough: 0.9, blend: true },
  decal_weeds:     { color: '#4f6e34', grit: 'decal', decal: 'weeds', unit: true, size: 128, rough: 0.9, blend: true },
  decal_litter:    { color: '#c8c2b5', grit: 'decal', decal: 'litter', unit: true, size: 128, rough: 0.8, blend: true },
  decal_drain:     { color: '#2b2b2b', grit: 'decal', decal: 'drain', unit: true, size: 128, rough: 0.6, metal: 0.4, blend: true },
  decal_dirt:      { color: '#6e5a40', grit: 'decal', decal: 'dirt', unit: true, size: 128, rough: 1, blend: true },
  decal_flowers:   { color: '#4f6e34', grit: 'decal', decal: 'flowers', unit: true, size: 128, rough: 0.9, blend: true },
  decal_leaves:    { color: '#8a5a2a', grit: 'decal', decal: 'leaves', unit: true, size: 128, rough: 0.9, blend: true },
  // Parked vehicles (same colours as the simulated traffic).
  car_glass:     { color: '#1c2630', rough: 0.18, metal: 0.25 },
  car_trim:      { color: '#232426', rough: 0.7 },
  stair_steel:   { color: '#4f5753', grit: 'paintedMetal', tileU: 2, tileV: 1.2, w: 256, h: 160, rough: 0.6, metal: 0.35 },
  car_tail:      { color: '#5a0f0c', rough: 0.4 },
  car_head:      { color: '#d9d4c4', rough: 0.3 },
  tyre:          { color: '#161718', rough: 0.85 },
  bike_0:        { color: '#1d1f22', rough: 0.4, metal: 0.5 },
  bike_1:        { color: '#9c1f1a', rough: 0.4, metal: 0.5 },
  bike_2:        { color: '#244f8c', rough: 0.4, metal: 0.5 },
  bike_3:        { color: '#b9bec4', rough: 0.35, metal: 0.7 },
  bike_4:        { color: '#2f6b3a', rough: 0.4, metal: 0.5 },
  bike_5:        { color: '#e6e3da', rough: 0.4, metal: 0.3 },
  bench_wood:    { color: '#7a5a3c', rough: 0.85 },
  bin:           { color: '#3d5a40', rough: 0.7 },
  bollard:       { color: '#4a4d52', rough: 0.6, metal: 0.4 },
  hydrant:       { color: '#b32a20', rough: 0.6 },
  post_box:      { color: '#d6a51c', rough: 0.6 },
  cabinet:       { color: '#8f948c', rough: 0.7 },
  ad_column:     { color: '#4f6d5a', rough: 0.8 },
  shelter_glass: { color: '#9fb7c4', rough: 0.15, metal: 0.3 },
  shelter_frame: { color: '#5d646b', rough: 0.5, metal: 0.5 },
  marking_white: { color: '#ecebe6', rough: 0.6 },
  marking_yellow:{ color: '#e0b21a', rough: 0.6 },
};
// Parked car paints: the simulated traffic's colours.
for (const [i, c] of CAR_COLOURS.entries()) LOOK['car_paint_' + i] = { color: '#' + c.toString(16).padStart(6, '0'), rough: 0.5, metal: 0.12 };


function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

function canvas(size) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  return [c, c.getContext('2d')];
}

function speckle(g, size, r, n, alpha, light = 255, dark = 0) {
  for (let i = 0; i < n; i++) {
    const v = r() < 0.5 ? light : dark;
    g.fillStyle = `rgba(${v},${v},${v},${alpha * r()})`;
    const s = 1 + r() * 2;
    g.fillRect(r() * size, r() * size, s, s);
  }
}

const PAINTERS = {
  asphalt(g, s, base, r) { g.fillStyle = base; g.fillRect(0, 0, s, s); speckle(g, s, r, 9000, 0.25); },
  gravel(g, s, base, r) { g.fillStyle = base; g.fillRect(0, 0, s, s); speckle(g, s, r, 12000, 0.35, 230, 40); },
  grass(g, s, base, r) {
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 9000; i++) {
      const gg = 90 + r() * 70;
      g.fillStyle = `rgba(${gg * 0.7},${gg},${gg * 0.5},0.35)`;
      g.fillRect(r() * s, r() * s, 1 + r() * 2, 1 + r() * 3);
    }
  },
  granite(g, s, base, r) { g.fillStyle = base; g.fillRect(0, 0, s, s); speckle(g, s, r, 6000, 0.3, 250, 60); },
  pavers(g, s, base, r) {
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    speckle(g, s, r, 4000, 0.15);
    const n = 4;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const v = (r() - 0.5) * 18;
      g.fillStyle = `rgba(${v > 0 ? 255 : 0},${v > 0 ? 255 : 0},${v > 0 ? 255 : 0},${Math.abs(v) / 255})`;
      g.fillRect((i * s) / n, (j * s) / n, s / n, s / n);
    }
    g.strokeStyle = 'rgba(40,40,40,0.45)';
    g.lineWidth = 2;
    for (let i = 0; i <= n; i++) {
      g.beginPath(); g.moveTo((i * s) / n, 0); g.lineTo((i * s) / n, s); g.stroke();
      g.beginPath(); g.moveTo(0, (i * s) / n); g.lineTo(s, (i * s) / n); g.stroke();
    }
  },
  sett(g, s, base, r) {
    g.fillStyle = '#3e3a36'; g.fillRect(0, 0, s, s);
    const n = 10;
    for (let j = 0; j < n; j++) for (let i = -1; i < n; i++) {
      const off = (j % 2) * 0.5;
      const v = 80 + r() * 50;
      g.fillStyle = `rgb(${v},${v * 0.96},${v * 0.92})`;
      g.fillRect(((i + off) * s) / n + 1.5, (j * s) / n + 1.5, s / n - 3, s / n - 3);
    }
  },
  facade(g, s, base, r) {
    g.fillStyle = base; g.fillRect(0, 0, s, s); speckle(g, s, r, 2500, 0.12);
    g.fillStyle = 'rgba(60,55,50,0.35)'; g.fillRect(0, s * 0.97, s, s * 0.03);          // floor band
    g.fillStyle = '#e8e4dc'; g.fillRect(s * 0.27, s * 0.2, s * 0.46, s * 0.55);           // frame
    g.fillStyle = '#3d4a55'; g.fillRect(s * 0.3, s * 0.23, s * 0.4, s * 0.49);            // glass
    g.fillStyle = 'rgba(255,255,255,0.18)'; g.fillRect(s * 0.3, s * 0.23, s * 0.12, s * 0.49);
  },
  glass(g, s, base, r) {
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    g.fillStyle = '#4b5a66'; g.fillRect(0, s * 0.18, s, s * 0.62);
    g.fillStyle = 'rgba(255,255,255,0.12)'; g.fillRect(0, s * 0.18, s, s * 0.2);
    g.fillStyle = 'rgba(30,30,30,0.6)';
    for (let i = 0; i < 3; i++) g.fillRect((i * s) / 3, s * 0.18, 3, s * 0.62);
  },
  corrugated(g, s, base, r) {
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 24; i++) { g.fillStyle = i % 2 ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.10)'; g.fillRect((i * s) / 24, 0, s / 24, s); }
  },
  tiles(g, s, base, r) {
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    const n = 6;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const v = (r() - 0.5) * 30;
      g.fillStyle = `rgba(${v > 0 ? 255 : 0},${v > 0 ? 200 : 0},${v > 0 ? 160 : 0},${Math.abs(v) / 300})`;
      g.fillRect(((i + (j % 2) * 0.5) * s) / n, (j * s) / n, s / n - 2, s / n - 3);
      g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(0, ((j + 1) * s) / n - 3, s, 3);
    }
  },
  leaves(g, s, base, r) {
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 1400; i++) {
      const v = r();
      g.fillStyle = v < 0.5 ? `rgba(20,40,10,${0.25 * r()})` : `rgba(170,210,110,${0.22 * r()})`;
      g.beginPath(); g.arc(r() * s, r() * s, 2 + r() * 6, 0, 7); g.fill();
    }
  },
  water(g, s, base, r) {
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 260; i++) {
      g.strokeStyle = `rgba(255,255,255,${0.05 + 0.08 * r()})`;
      g.lineWidth = 1 + r();
      const x = r() * s, y = r() * s, w = 10 + r() * 30;
      g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + w / 2, y - 3, x + w, y); g.stroke();
    }
  },
  stripes(g, s, base, r) {
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    g.fillStyle = 'rgba(255,255,255,0.07)'; g.fillRect(0, 0, s / 2, s);
    for (let i = 0; i < 5000; i++) { g.fillStyle = `rgba(30,60,20,${0.2 * r()})`; g.fillRect(r() * s, r() * s, 1, 2); }
  },
  steps(g, s, base, r) {
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    speckle(g, s, r, 3000, 0.2);
    g.fillStyle = 'rgba(30,30,30,0.5)';
    for (let i = 0; i < 3; i++) g.fillRect(0, (i * s) / 3, s, 3);
  },
};

const cache = new Map();
function texture(key, look) {
  if (cache.has(key)) return cache.get(key);
  let c;
  const r = rng([...key].reduce((a, ch) => a * 31 + ch.charCodeAt(0), 7) >>> 0);
  if (look.grit) {
    c = document.createElement('canvas');
    c.width = look.w ?? look.size ?? 256; c.height = look.h ?? look.size ?? 256;
    GRIT[look.grit](c.getContext('2d'), c.width, c.height, look, r);
  } else {
    const size = 256;
    let g;
    [c, g] = canvas(size);
    PAINTERS[look.paint](g, size, look.color, rng(key.length * 977 + 13));
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = look.unit ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  if (!look.unit) t.repeat.set(1 / (look.tileU ?? look.tile), 1 / (look.tileV ?? look.tile));
  if (key === 'roof_fan') t.center.set(0.5, 0.5);
  cache.set(key, t);
  return t;
}

// ---------- night ----------
// Lit windows as an emissive map over 4 x 4 facade tiles (each map has its own UV transform,
// so it lines up with the facade texture); null for facades without windows.
const glowCache = new Map();
export function windowGlow(key) {
  if (glowCache.has(key)) return glowCache.get(key);
  const look = LOOK[key];
  if (!look || !(look.windows || look.paint === 'facade' || look.paint === 'glass')) { glowCache.set(key, null); return null; }
  const size = 512, n = 4, cs = size / n;
  const [c, g] = canvas(size);
  const r = rng(key.length * 131 + 7);
  g.fillStyle = '#000000'; g.fillRect(0, 0, size, size);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = i * cs, y = j * cs;
    if (look.windows) {
      for (const [wx, wy, ww, wh] of look.windows) {
        if (r() > (look.grit === 'office' ? 0.4 : 0.3)) continue;
        const warm = look.grit !== 'office' && r() < 0.8, k = 0.45 + 0.55 * r();     // lamps of every brightness
        g.fillStyle = warm ? `rgb(${255 * k | 0},${(185 + r() * 45) * k | 0},${(100 + r() * 50) * k | 0})` : `rgb(${(190 + r() * 40) * k | 0},${(210 + r() * 30) * k | 0},${255 * k | 0})`;
        g.fillRect(x + cs * wx + 4, y + cs * wy + 4, cs * ww - 8, cs * wh - 8);
      }
      continue;
    }
    if (look.paint === 'facade') {
      if (r() > 0.3) continue;
      const warm = r() < 0.8, k = 0.45 + 0.55 * r();
      g.fillStyle = warm ? `rgb(${255 * k | 0},${(185 + r() * 45) * k | 0},${(100 + r() * 50) * k | 0})` : `rgb(${(180 + r() * 40) * k | 0},${(205 + r() * 30) * k | 0},${255 * k | 0})`;
      g.fillRect(x + cs * 0.3, y + cs * 0.23, cs * 0.4, cs * 0.49);
    } else {
      for (let k = 0; k < 3; k++) {
        if (r() > 0.5) continue;
        g.fillStyle = `rgb(${220 + r() * 35 | 0},${225 + r() * 30 | 0},${235 + r() * 20 | 0})`;
        g.fillRect(x + (k * cs) / 3 + 3, y + cs * 0.2, cs / 3 - 6, cs * 0.6);
      }
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.repeat.set(1 / (look.tile * n), 1 / (look.tile * n));
  glowCache.set(key, t);
  return t;
}

// Soft radial spot (lamp light pools) and a forward beam (headlights), for additive decals.
export function glowTexture(kind) {
  const key = 'glow:' + kind;
  if (glowCache.has(key)) return glowCache.get(key);
  const size = 128;
  const [c, g] = canvas(size);
  if (kind === 'spot') {
    const grd = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grd.addColorStop(0, 'rgba(255,255,255,1)'); grd.addColorStop(0.45, 'rgba(255,255,255,0.45)'); grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd; g.fillRect(0, 0, size, size);
  } else if (kind === 'beam2') {
    // Two headlamp cones along +u that start apart, widen and merge ahead; brightest a few
    // metres in front of the car, fading out at the far end.
    const img = g.createImageData(size, size);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size, v = ((y + 0.5) / size - 0.5) * 2;
      const sig = 0.07 + u * 0.42, off = 0.3 * (1 - u * 0.7);
      const lobe = c0 => Math.exp(-(((v - c0) / sig) ** 2));
      const across = Math.min(1, lobe(off) + lobe(-off) + 0.35 * lobe(0));
      const along = Math.min(1, u * 14) * (1 - u) ** 1.35 * (0.75 + 0.25 * Math.exp(-(((u - 0.12) / 0.12) ** 2)));
      const a = Math.min(1, across * along * 1.25);
      const o = (y * size + x) * 4;
      img.data[o] = img.data[o + 1] = img.data[o + 2] = 255; img.data[o + 3] = Math.round(a * 255);
    }
    g.putImageData(img, 0, 0);
  } else {
    // Beam along +u: bright near the car, widening and fading ahead.
    const img = g.createImageData(size, size);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const u = x / size, v = (y / size - 0.5) * 2;
      const width = 0.25 + u * 0.75;
      const a = Math.max(0, 1 - Math.abs(v) / width) ** 1.5 * (1 - u) ** 1.2 * Math.min(1, u * 8);
      const o = (y * size + x) * 4;
      img.data[o] = img.data[o + 1] = img.data[o + 2] = 255; img.data[o + 3] = Math.round(a * 255);
    }
    g.putImageData(img, 0, 0);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  glowCache.set(key, t);
  return t;
}

// ---------- traffic sign faces ----------
// key: sign_<type>[_<value>]; the plate UVs span the texture, so the drawing fills it.
const SIGN_COLOR = { stop: '#c4161c', give_way: '#ffffff', speed: '#ffffff', speedus: '#ffffff', no_entry: '#c4161c', prohibit: '#ffffff',
  no_parking: '#1e5aa8', mandatory: '#1e5aa8', crossing: '#1e5aa8', priority: '#f2c500', warning: '#ffffff', one_way: '#1e5aa8', city_limit: '#f2c500', info: '#1e5aa8' };
function signParts(key) {
  const m = key.match(/^sign_([a-z_]+?)(?:_(\d+))?$/);
  return m ? { type: m[1], value: m[2] } : { type: 'info' };
}
function drawSign(type, value) {
  const wide = type === 'one_way' || type === 'city_limit';
  const W = 256, H = wide ? 128 : type === 'speedus' ? 320 : 256;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  const RED = '#c4161c', BLUE = '#1e5aa8', path = pts => { g.beginPath(); pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath(); };
  const disc = (r, fill) => { g.beginPath(); g.arc(W / 2, H / 2, r, 0, Math.PI * 2); g.fillStyle = fill; g.fill(); };
  const text = (t, size, color, y = H / 2) => { g.fillStyle = color; g.font = `bold ${size}px Arial, Helvetica, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(t, W / 2, y); };
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, W, H);
  switch (type) {
    case 'stop': {
      const oct = r => { const p = []; for (let k = 0; k < 8; k++) { const a = Math.PI / 8 + (k * Math.PI) / 4; p.push([W / 2 + Math.cos(a) * r, H / 2 - Math.sin(a) * r]); } return p; };
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, W, H);
      path(oct(W / 2 / Math.cos(Math.PI / 8) * 0.92)); g.fillStyle = RED; g.fill();
      text('STOP', 70, '#ffffff');
      break;
    }
    case 'give_way': case 'warning': {
      const up = type === 'warning';
      const tri = (inset) => up ? [[W / 2, inset * 1.6], [W - inset, H - inset], [inset, H - inset]] : [[inset, inset], [W - inset, inset], [W / 2, H - inset * 1.6]];
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, W, H);
      path(tri(0)); g.fillStyle = RED; g.fill();
      path(tri(30)); g.fillStyle = '#ffffff'; g.fill();
      if (up) text('!', 120, '#111111', H * 0.62);
      break;
    }
    case 'speed': case 'prohibit': case 'no_entry': case 'no_parking': case 'mandatory': {
      if (type === 'no_entry') { disc(W / 2, RED); g.fillStyle = '#ffffff'; g.fillRect(W * 0.18, H * 0.42, W * 0.64, H * 0.16); break; }
      if (type === 'mandatory') { disc(W / 2, BLUE); g.strokeStyle = '#ffffff'; g.lineWidth = 16; g.beginPath(); g.arc(W / 2, H / 2, W * 0.26, 0.4, Math.PI * 1.8); g.stroke(); break; }
      disc(W / 2, RED);
      disc(W / 2 - 26, type === 'no_parking' ? BLUE : '#ffffff');
      if (type === 'no_parking') { g.strokeStyle = RED; g.lineWidth = 22; g.beginPath(); g.moveTo(W * 0.25, H * 0.25); g.lineTo(W * 0.75, H * 0.75); g.moveTo(W * 0.75, H * 0.25); g.lineTo(W * 0.25, H * 0.75); g.stroke(); }
      if (type === 'speed' && value) text(String(value), value >= 100 ? 92 : 116, '#111111');
      break;
    }
    case 'speedus': {
      g.strokeStyle = '#111111'; g.lineWidth = 10; g.strokeRect(10, 10, W - 20, H - 20);
      text('SPEED', 48, '#111111', H * 0.2); text('LIMIT', 48, '#111111', H * 0.36);
      if (value) text(String(value), 120, '#111111', H * 0.66);
      break;
    }
    case 'priority': {
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, W, H);
      path([[W / 2, 0], [W, H / 2], [W / 2, H], [0, H / 2]]); g.fillStyle = '#ffffff'; g.fill();
      path([[W / 2, 34], [W - 34, H / 2], [W / 2, H - 34], [34, H / 2]]); g.fillStyle = '#f2c500'; g.fill();
      break;
    }
    case 'crossing': {
      g.fillStyle = BLUE; g.fillRect(0, 0, W, H);
      path([[W / 2, 30], [W - 24, H - 34], [24, H - 34]]); g.fillStyle = '#ffffff'; g.fill();
      g.fillStyle = '#111111';
      for (let k = 0; k < 4; k++) g.fillRect(70 + k * 30, H - 70, 18, 24);
      g.beginPath(); g.arc(W / 2 + 6, 104, 12, 0, 7); g.fill();
      g.lineWidth = 10; g.strokeStyle = '#111111'; g.beginPath();
      g.moveTo(W / 2 + 2, 118); g.lineTo(W / 2 - 4, 160); g.lineTo(W / 2 - 22, 186); g.moveTo(W / 2 - 4, 160); g.lineTo(W / 2 + 18, 184); g.stroke();
      break;
    }
    case 'one_way': {
      g.fillStyle = BLUE; g.fillRect(0, 0, W, H);
      g.fillStyle = '#ffffff';
      path([[30, H * 0.42], [W - 80, H * 0.42], [W - 80, H * 0.25], [W - 24, H / 2], [W - 80, H * 0.75], [W - 80, H * 0.58], [30, H * 0.58]]); g.fill();
      break;
    }
    case 'city_limit': {
      g.fillStyle = '#f2c500'; g.fillRect(0, 0, W, H);
      g.strokeStyle = '#111111'; g.lineWidth = 8; g.strokeRect(10, 10, W - 20, H - 20);
      g.fillStyle = '#111111'; g.fillRect(40, H * 0.38, W - 80, 14); g.fillRect(70, H * 0.62, W - 140, 10);
      break;
    }
    default: {
      g.fillStyle = BLUE; g.fillRect(0, 0, W, H);
      g.strokeStyle = '#ffffff'; g.lineWidth = 12; g.strokeRect(16, 16, W - 32, H - 32);
      text('i', 130, '#ffffff');
    }
  }
  return c;
}
export function neonParts(key) {
  const m = key.match(/^neon_(.+)_(\d+)$/);
  return m ? { word: m[1].replace(/~([0-9a-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), colour: NEON_COLOURS[+m[2] % NEON_COLOURS.length] } : { word: '?', colour: NEON_COLOURS[0] };
}

export function realisticMaterial(key) {
  if (key.startsWith('neon_')) {
    if (!cache.has(key)) {
      const { word, colour } = neonParts(key);
      const t = new THREE.CanvasTexture(drawNeon(word, colour));
      t.colorSpace = THREE.SRGBColorSpace;
      cache.set(key, t);
    }
    const t = cache.get(key);
    const m = new THREE.MeshStandardMaterial({ color: '#ffffff', map: t, emissive: '#ffffff', emissiveMap: t, emissiveIntensity: 0.6, roughness: 0.4 });
    m.name = key;
    return m;
  }
  if (key.startsWith('sign_') && key !== 'sign_back') {
    if (!cache.has(key)) {
      const { type, value } = signParts(key);
      const t = new THREE.CanvasTexture(drawSign(type, value));
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = 8;
      cache.set(key, t);
    }
    const m = new THREE.MeshStandardMaterial({ color: '#ffffff', map: cache.get(key), roughness: 0.45 });
    m.name = key;
    return m;
  }
  const look = LOOK[key] ?? LOOK.road;
  const isMarking = key.startsWith('marking');
  const decal = !!look.unit && /manhole|pothole|expansion|curb_shadow|^decal_/.test(key);
  const textured = look.paint || look.grit;
  const m = new THREE.MeshStandardMaterial({
    color: look.shadowDecal ? '#000000' : textured ? '#ffffff' : look.color,
    map: textured ? texture(key, look) : null,
    roughness: look.rough,
    metalness: look.metal ?? 0,
    alphaTest: look.alphaTest ?? 0,
    transparent: !!look.shadowDecal || !!look.blend,
    depthWrite: !look.shadowDecal && !look.blend,
    polygonOffset: isMarking || decal,
    polygonOffsetFactor: isMarking || decal ? -2 : 0,
    polygonOffsetUnits: isMarking || decal ? -2 : 0,
  });
  if (look.shadowDecal) { m.alphaMap = m.map; m.map = null; m.opacity = 0.9; }
  if (key === 'vending_front') {
    // The can window and the panel glow; the night styling sets the strength.
    if (!cache.has('vending_glow')) {
      // The front picture itself (coloured cans), masked to the lit parts.
      const c = document.createElement('canvas'); c.width = look.w; c.height = look.h;
      const mask = document.createElement('canvas'); mask.width = look.w; mask.height = look.h;
      vendingGlow(mask.getContext('2d'), mask.width, mask.height);
      const g = c.getContext('2d');
      g.drawImage(m.map.image, 0, 0);
      g.globalCompositeOperation = 'multiply';
      g.drawImage(mask, 0, 0);
      g.globalCompositeOperation = 'source-over';
      const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
      cache.set('vending_glow', t);
    }
    m.emissiveMap = cache.get('vending_glow'); m.emissive.set('#fff4dc'); m.emissiveIntensity = 0.3;
  }
  // Parked cars: UVs into the painted vehicle atlas (src/traffic/skins.js).
  if (/^car_(paint_\d+|glass|trim)$/.test(key)) skinMaterial(m);
  m.name = key;
  return m;
}

// Plain-colour material for export (no textures, glTF-friendly).
export function exportMaterial(key) {
  const look = key.startsWith('sign_') && key !== 'sign_back' ? { color: SIGN_COLOR[signParts(key).type] ?? '#ffffff', rough: 0.5 }
    : key.startsWith('neon_') ? { color: neonParts(key).colour, rough: 0.4 } : LOOK[key] ?? LOOK.road;
  const m = new THREE.MeshStandardMaterial({ color: look.color, roughness: look.rough, metalness: look.metal ?? 0 });
  if (look.shadowDecal) { m.transparent = true; m.opacity = 0.35; m.depthWrite = false; }
  m.name = key;
  return m;
}

export function semanticMaterial(group) {
  const [r, g, b] = SEMANTIC[group] ?? [0, 0, 0];
  const m = new THREE.MeshBasicMaterial({
    color: new THREE.Color().setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace),
    toneMapped: false,
    polygonOffset: group === 'marking' || group === 'crossing',
    polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  m.name = 'semantic_' + group;
  return m;
}
