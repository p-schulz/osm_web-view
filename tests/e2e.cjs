// End-to-end browser test with mocked Nominatim and Overpass.
// Requires Playwright (npm i -D playwright) and a static server on BASE (npm run serve).
// Usage: node tests/e2e.cjs [screenshot-dir]

const { chromium, devices } = require('playwright');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// Terrarium PNG tile for a known terrain: 500 m + 2 % rising to the east (Web Mercator x).
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = b => { let c = -1; for (const v of b) c = CRC[(c ^ v) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
function terrariumTile(z, x, y) {
  const metresPerPx = (40075016.7 * Math.cos((48.137 * Math.PI) / 180)) / (256 * 2 ** z);
  const X0 = ((11.575 + 180) / 360) * 2 ** z * 256;   // origin, global pixel x
  const rows = [];
  for (let j = 0; j < 256; j++) {
    const row = Buffer.alloc(1 + 256 * 3);
    for (let i = 0; i < 256; i++) {
      const h = 500 + 0.02 * (x * 256 + i - X0) * metresPerPx + 32768;
      row[1 + i * 3] = Math.floor(h / 256); row[2 + i * 3] = Math.floor(h) % 256; row[3 + i * 3] = Math.floor((h % 1) * 256);
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(256, 0); ihdr.writeUInt32BE(256, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

const BASE = process.env.BASE ?? 'http://127.0.0.1:8000/';
const outDir = process.argv[2] ?? path.join(__dirname, 'out');
const synthetic = fs.readFileSync(path.join(__dirname, 'fixtures', 'synthetic.json'), 'utf8');

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

  const ok0 = {};
  let overpassCalls = 0;
  await page.route('https://nominatim.openstreetmap.org/**', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify([{ lat: '48.137', lon: '11.575', display_name: 'Test Square, Testing District, Munich, Bavaria, Germany', category: 'place', type: 'square', address: { country_code: 'de' } }]),
  }));
  await page.route(/overpass/, route => { overpassCalls++; route.fulfill({ contentType: 'application/json', body: synthetic }); });
  let tiles = 0;
  await page.route(/elevation-tiles-prod/, route => {
    const [z, x, y] = route.request().url().match(/(\d+)\/(\d+)\/(\d+)\.png$/).slice(1).map(Number);
    tiles++;
    route.fulfill({ contentType: 'image/png', body: terrariumTile(z, x, y) });
  });

  await page.goto(BASE);
  ok0.terrainOff = !(await page.isChecked('#terrain'));   // off by default
  await page.check('#terrain');
  await page.fill('#q', 'Test Square Munich');
  await page.press('#q', 'Enter');
  await page.waitForFunction(() => /triangles/.test(document.querySelector('#status').textContent), null, { timeout: 30000 });
  const status = await page.textContent('#status');
  const ok = (c, m) => { if (!c) { errors.push('assert: ' + m); } };
  ok(overpassCalls === 1, `expected 1 Overpass call, got ${overpassCalls}`);
  ok(/29 road edges/.test(status), `status: ${status}`);
  ok(tiles > 0 && /Terrain \d+ m at origin/.test(status), `terrain: ${tiles} tiles, status ${status}`);
  ok(ok0.terrainOff, 'terrain checkbox off by default');
  const scene = await page.evaluate(() => {
    const v = window.__viewer;
    const ground = v.meshes.find(m => m.userData.group === 'ground');
    const ys = ground.geometry.attributes.position.array.filter((_, i) => i % 3 === 1);
    return { groups: [...v.groups.keys()], groundVerts: ys.length, minY: Math.min(...ys), maxY: Math.max(...ys) };
  });
  ok(scene.groundVerts > 1000 && scene.maxY - scene.minY > 5, `terrain ground mesh ${JSON.stringify({ ...scene, groups: undefined })}`);
  ok(['parking', 'marking', 'crossing', 'curb', 'rail', 'bridge', 'building'].every(g => scene.groups.includes(g)), `groups ${scene.groups}`);
  console.log(`terrain: ${tiles} tiles, ground ${scene.groundVerts} vertices, relief ${(scene.maxY - scene.minY).toFixed(1)} m`);

  // Settings change triggers a rebuild without refetching.
  await page.uncheck('#markings');
  await page.uncheck('#controls');
  const gone = await page.waitForFunction(() => !window.__viewer.groups.has('marking'), null, { timeout: 15000 }).then(() => true, () => false);
  ok(gone, 'markings still present after disabling lane markings and stop lines');
  ok(overpassCalls === 1, 'settings change refetched data');
  await page.check('#markings');
  await page.check('#controls');
  await page.waitForFunction(() => window.__viewer.groups.has('marking'), null, { timeout: 15000 });

  // Top-down camera over the + junction, then click it.
  await page.evaluate(() => { const v = window.__viewer; v.controls.target.set(0, 0, 0); v.camera.position.set(0, 60, 0.01); v.controls.update(); });
  await page.waitForTimeout(500);
  const box = await page.locator('#view canvas').boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(300);
  const inspector = await page.textContent('#inspector');
  ok(/Junction/.test(inspector), `inspector: ${inspector?.slice(0, 80)}`);
  await page.screenshot({ path: path.join(outDir, 'e2e_junction.png') });

  // Exports
  for (const [btn, ext] of [['#btn-glb', '.glb'], ['#btn-glb-inst', '_instances.glb'], ['#btn-obj', '.obj'], ['#btn-json', '_network.json']]) {
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click(btn)]);
    const file = path.join(outDir, dl.suggestedFilename());
    await dl.saveAs(file);
    const buf = fs.readFileSync(file);
    ok(dl.suggestedFilename().endsWith(ext), `download name ${dl.suggestedFilename()}`);
    if (ext === '_instances.glb') {
      const gltf = JSON.parse(buf.toString('utf8', 20, 20 + buf.readUInt32LE(12)));
      const inst = gltf.nodes.filter(n => n.extras && Number.isInteger(n.extras.instanceId));
      const ids = new Set(inst.map(n => n.extras.instanceId));
      const road = inst.find(n => n.extras.kind === 'road' && n.extras.osm.ways.length);
      ok(inst.length > 50 && ids.size === inst.length && road && /^road_w\d+_\d+$/.test(road.name), `instance nodes ${inst.length}, unique ${ids.size}, sample ${road?.name}`);
      console.log(`instances GLB: ${(buf.length / 1048576).toFixed(1)} MB, ${inst.length} feature nodes, e.g. ${road?.name}`);
    }
    if (ext === '.glb') {
      ok(buf.toString('ascii', 0, 4) === 'glTF', 'GLB magic');
      const jsonLen = buf.readUInt32LE(12);
      const gltf = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen));
      ok(gltf.meshes.length > 5, `GLB meshes ${gltf.meshes.length}`);
      const extras = gltf.nodes.find(n => n.extras?.origin)?.extras;
      ok(extras && Math.abs(extras.origin.lat - 48.137) < 1e-6 && extras.originElevation > 400, `GLB extras origin ${JSON.stringify(extras?.origin)} elevation ${extras?.originElevation}`);
      console.log(`GLB: ${buf.length} bytes, ${gltf.meshes.length} meshes, materials: ${gltf.materials.map(m => m.name).join(', ')}`);
    }
    if (ext === '.obj') ok(/^v /m.test(buf.toString()) && /^f /m.test(buf.toString()), 'OBJ content');
    if (ext === '_network.json') ok(JSON.parse(buf).edges.length === 29, 'network json edges');
  }

  await page.evaluate(() => { const v = window.__viewer; v.controls.target.set(-60, 0, 0); v.camera.position.set(-10, 45, 70); v.controls.update(); });
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(outDir, 'e2e_perspective.png') });

  // Generation ran in the worker.
  const statsText = await page.textContent('#stats');
  ok(/\(worker\)/.test(statsText), `engine mode: ${statsText.match(/Build time[^)]*\)/)?.[0]}`);

  // Traffic: vehicles and pedestrians move, signal heads exist, the agent inspector updates.
  await page.waitForTimeout(1500);
  const tr = await page.evaluate(() => { const s = window.__traffic(); return s && { veh: s.vehicles.length, peds: s.peds.length, t: s.t, heads: s.T.heads.length }; });
  ok(tr && tr.veh > 0 && tr.peds > 0 && tr.t > 0.5 && tr.heads > 0, `traffic ${JSON.stringify(tr)}`);
  await page.evaluate(() => window.__viewer.onPickAgent(window.__traffic().vehicles[0]));
  ok(/km\/h/.test(await page.textContent('#inspector')), 'vehicle inspector');
  // Pedestrians sitting on benches and waiting at bus stops, with their own inspector text.
  const sit = await page.evaluate(() => { const s = window.__traffic(), st = s.stats(), p = s.peds.find(q => q.state === 3); if (p) window.__viewer.onPickAgent(p); return { sitting: st.sitting, atStops: st.atStops, picked: !!p }; });
  ok(sit.sitting > 0 && sit.atStops > 0 && sit.picked && /sitting (on a bench|at a picnic table|at a bus stop)/.test(await page.textContent('#inspector')), `seated pedestrians ${JSON.stringify(sit)}`);
  // Trams and trains: running, in the stats line, with their own inspector text.
  const rail = await page.evaluate(() => { const s = window.__traffic(), c = s.rail?.cars.find(c => c.out < 1.2); if (c) window.__viewer.onPickAgent(c); return { trains: s.rail?.trains.length ?? 0, picked: !!c, type: c?.type }; });
  await page.waitForTimeout(700);
  ok(rail.trains > 0 && rail.picked && /(Tram|Locomotive|Coach|Freight wagon) · train #\d+/.test(await page.textContent('#inspector')) && /trams, \d+ trains/.test(await page.textContent('#tStats')), `trams and trains ${JSON.stringify(rail)}`);
  const [csv] = await Promise.all([page.waitForEvent('download'), page.click('#tCsv')]);
  const csvText = fs.readFileSync(await csv.path(), 'utf8');
  ok(csvText.startsWith('t,id,type,x,y,z') && csvText.split('\n').length > 10, 'trajectory csv');
  console.log(`traffic: ${tr.veh} vehicles, ${tr.peds} pedestrians (${sit.sitting} sitting, ${sit.atStops} at bus stops), ${tr.heads} signal heads, ${rail.trains} trams/trains, csv ${csvText.split('\n').length - 2} rows`);

  // Clock, weather and retro style: the Night preset runs the clock forward to 23:30 and
  // lights windows and lamps; rain wets the ground and grows puddles; retro renders offscreen.
  await page.click('#presets button[data-preset="night"]');
  await page.check('#retro');
  await page.fill('#rain', '1'); await page.dispatchEvent('#rain', 'input');
  await page.waitForTimeout(3200);
  const look = await page.evaluate(() => { const v = window.__viewer; return { hour: +v.clock.hour.toFixed(2), night: v.night, retro: !!v.retro, wet: v.weather.wet, puddles: v.weather.puddles, rain: v.weather.rainFx.mesh.visible, fog: v.scene.fog.far, clock: document.querySelector('#clockOut').textContent }; });
  ok(look.hour === 23.5 && look.night > 0.99 && look.retro && look.clock === '23:30', `night / retro ${JSON.stringify(look)}`);
  ok(look.wet > 0.5 && look.puddles > 0 && look.rain && look.fog < 1000, `rain ${JSON.stringify(look)}`);
  await page.check('#showDistricts');
  const dist = await page.evaluate(() => ({ visible: window.__viewer.districtGroup?.visible, labels: window.__viewer.districtGroup?.children.filter(c => c.isSprite).length, cursor: document.querySelector('#cursor').textContent }));
  ok(dist.visible && dist.labels >= 3, `district overlay ${JSON.stringify(dist)}`);
  await page.screenshot({ path: path.join(outDir, 'e2e_night_retro.png') });
  await page.uncheck('#showDistricts');
  await page.fill('#rain', '0'); await page.dispatchEvent('#rain', 'input');
  await page.fill('#puddles', '0'); await page.dispatchEvent('#puddles', 'input');
  // Snow: flakes fall and the cover builds up; Christmas tree lights at night.
  await page.fill('#snow', '1'); await page.dispatchEvent('#snow', 'input');
  await page.check('#xmas');
  await page.waitForTimeout(2500);
  const snow = await page.evaluate(() => { const v = window.__viewer, W = v.weather; return { snow: W.snow, cover: W.snowCover, flakes: W.snowFx.mesh.visible, tracks: !!v.trackTex, lights: v.treeLights?.visible ?? null, out: document.querySelector('#coverOut').textContent }; });
  ok(snow.snow === 1 && snow.cover >= 0.8 && snow.flakes && snow.tracks, `snow ${JSON.stringify(snow)}`);
  await page.uncheck('#xmas');
  await page.fill('#snow', '0'); await page.dispatchEvent('#snow', 'input');
  await page.fill('#snowCover', '0'); await page.dispatchEvent('#snowCover', 'input');
  const cover0 = await page.evaluate(() => window.__viewer.weather.snowCover);
  ok(cover0 === 0, `snow cover reset ${cover0}`);
  console.log(`snow: cover ${snow.cover.toFixed(2)} with Christmas, flakes ${snow.flakes}, tree lights ${snow.lights}`);
  await page.click('#presets button[data-preset="day"]');
  await page.uncheck('#retro');
  await page.waitForTimeout(2800);
  console.log(`clock: night preset ${look.clock}, wet ${look.wet.toFixed(2)}, puddles ${look.puddles.toFixed(3)}, ${dist.labels} district labels`);

  // Free roam: handoff to a new tab, walk, take over a car, drive, get out.
  // The keyboard checks below drive with turn-and-walk controls; mouse aim is checked after them.
  await page.evaluate(() => localStorage.setItem('osmControls', 'turn'));
  const [play] = await Promise.all([page.waitForEvent('popup'), page.click('#btn-play')]);
  play.on('pageerror', e => errors.push('play: ' + e.message));
  await play.waitForFunction(() => window.__game?.running, null, { timeout: 60000 });
  const pst = () => play.evaluate(() => { const p = window.__game.player; return { mode: p.mode, x: p.x, y: p.y, speed: p.speed, parked: window.__game.parked.filter(v => !v.curb && !v.starter).length, curb: window.__game.parked.filter(v => v.curb).length }; });
  const p0 = await pst();
  const starterAt = () => play.evaluate(() => { const g = window.__game, q = g.player; return g.parked.filter(v => v.starter && !v.used).map(v => +Math.hypot(v.x - q.x, v.y - q.y).toFixed(1)); });
  const st0 = await starterAt();
  ok(st0.length === 1 && st0[0] >= 2 && st0[0] < 12, `a car parked next to the player at the start ${JSON.stringify(st0)}`);
  // Hold W until the walker has moved (software rendering can run at about 1 frame/s).
  await play.keyboard.down('KeyW');
  await play.waitForFunction(([x, y]) => { const p = window.__game.player; return Math.hypot(p.x - x, p.y - y) > 0.5; }, [p0.x, p0.y], { timeout: 20000 }).catch(() => {});
  await play.keyboard.up('KeyW');
  const p1 = await pst();
  ok(p0.mode === 'foot' && Math.hypot(p1.x - p0.x, p1.y - p0.y) > 0.3, `walking ${JSON.stringify([p0, p1])}`);
  await play.evaluate(() => {
    const g = window.__game, p = g.player, v = g.sim.vehicles[0];
    p.x = v.x - Math.sin(v.yaw) * (v.W / 2 + 0.6); p.y = v.y + Math.cos(v.yaw) * (v.W / 2 + 0.6); p.h = v.h;
  });
  await play.keyboard.press('KeyE');
  await play.waitForTimeout(200);
  ok((await pst()).mode === 'car', 'took over a vehicle');
  await play.keyboard.down('KeyW'); await play.waitForTimeout(2500); await play.keyboard.up('KeyW');
  const p2 = await pst();
  ok(p2.speed > 1, `driving speed ${p2.speed}`);
  await play.screenshot({ path: path.join(outDir, 'e2e_free_roam.png') });
  await play.evaluate(() => { const p = window.__game.player; p.vx = p.vy = 0; });
  await play.waitForTimeout(200);
  await play.keyboard.press('KeyE');
  await play.waitForTimeout(200);
  const p3 = await pst();
  ok(p3.mode === 'foot' && p3.parked === 1, `got out ${JSON.stringify(p3)}`);
  // A car parked at the curb by the generator can be taken over too; its static mesh is hidden.
  const curb = await play.evaluate(() => {
    const g = window.__game, p = g.player, v = g.parked.find(c => c.curb && !g.parked.some(o => o.starter && Math.hypot(o.x - c.x, o.y - c.y) < 9));
    if (!v) return null;
    p.x = v.x - Math.sin(v.yaw) * (v.W / 2 + 0.6); p.y = v.y + Math.cos(v.yaw) * (v.W / 2 + 0.6); p.h = v.h;
    for (const u of [...g.sim.vehicles]) if (Math.hypot(u.x - p.x, u.y - p.y) < 8) g.sim.removeVehicle(u);   // no passing car within reach
    return { n: g.parked.filter(c => c.curb).length, hidden: !window.__viewer.groups.get('car')?.visible };
  });
  await play.keyboard.press('KeyE');
  await play.waitForTimeout(200);
  const p4 = await pst();
  ok(curb && curb.n > 50 && curb.hidden && p4.mode === 'car' && p4.curb === curb.n - 1, `curb-parked car ${JSON.stringify([curb, p4])}`);
  await play.keyboard.press('KeyN');
  ok(await play.evaluate(() => window.__game.time) === 'dusk', 'time of day key');
  await play.keyboard.press('KeyG'); await play.keyboard.press('KeyG');
  const wx = await play.evaluate(() => ({ name: window.__game.weatherName, fog: window.__viewer.weather.fog, district: document.querySelector('#hudDistrict').textContent, clock: document.querySelector('#clockTime').textContent }));
  ok(wx.name === 'fog' && wx.fog === 0.75 && /Synthburg/.test(wx.district) && /^\d\d:\d\d$/.test(wx.clock), `free-roam weather / district ${JSON.stringify(wx)}`);
  // Sun shadows follow the player; O switches them off and on again.
  const sh = () => play.evaluate(() => ({ on: window.__viewer.renderer.shadowMap.enabled && window.__viewer.sun.castShadow, R: window.__viewer.shadowFollow?.R ?? 0 }));
  const sh0 = await sh();
  await play.keyboard.press('KeyO'); const sh1 = await sh();
  // Chunked meshes: without shadows only the tiles around the view are drawn.
  await play.waitForTimeout(300);
  const ck = await play.evaluate(() => { const v = window.__viewer; return { tiles: v.tiles.length, drawn: v.tilesDrawn, tris: v.renderer.info.render.triangles }; });
  ok(ck.tiles >= 9 && ck.drawn >= 1 && ck.drawn < ck.tiles, `tile culling ${JSON.stringify(ck)}`);
  // Traffic around the player: 250 m by default; Y cycles 400, 600, whole map, 150, 250.
  const trR = () => play.evaluate(() => { const g = window.__game; return { R: g.trafficR, f: g.sim.focus?.r ?? 0, v: g.sim.vehicles.length }; });
  const trs = [await trR()];
  for (let i = 0; i < 5; i++) { await play.keyboard.press('KeyY'); await play.waitForTimeout(150); trs.push(await trR()); }
  ok(trs.map(t => `${t.R}/${t.f}`).join(' ') === '250/250 400/400 600/600 0/0 150/150 250/250' && trs.every(t => t.v > 0), `traffic radius ${JSON.stringify(trs)}`);
  await play.keyboard.press('KeyO'); const sh2 = await sh();
  ok(sh0.on && sh0.R >= 60 && !sh1.on && sh2.on && sh2.R >= 60, `free-roam shadows ${JSON.stringify([sh0, sh1, sh2])}`);
  console.log(`free roam: walked ${Math.hypot(p1.x - p0.x, p1.y - p0.y).toFixed(1)} m, drove at ${(p2.speed * 3.6).toFixed(0)} km/h, parked ${p3.parked}, took over 1 of ${curb?.n} curb-parked cars; ${ck.drawn} of ${ck.tiles} tiles drawn`);

  // Phone booth: answer the ringing phone, run the courier job's steps, get paid.
  await play.evaluate(() => { const p = window.__game.player; p.vx = p.vy = 0; });
  await play.waitForTimeout(200);
  await play.keyboard.press('KeyE');
  await play.waitForFunction(() => window.__game.player.mode === 'foot', null, { timeout: 10000 });
  const ring = await play.evaluate(() => { const g = window.__game, b = g.jobs.boothPos, p = g.player; p.x = b.nx; p.y = b.ny; return { state: g.jobs.state, booth: g.jobs.booth.group.visible, rail: g.sim.rail?.trains.length ?? 0 }; });
  await play.waitForTimeout(300);
  await play.keyboard.press('KeyE');
  await play.waitForFunction(() => window.__game.jobs.state === 'active', null, { timeout: 10000 }).catch(() => {});
  const job = await play.evaluate(() => { const J = window.__game.jobs; return J.job && { kind: J.job.kind, n: J.job.steps.length, brief: J.job.brief, banner: document.querySelector('#bannerTitle').textContent, obj: document.querySelector('#objLabel').textContent, limit: J.job.limit,
    dlg: { open: !document.querySelector('#dialog').hidden, name: document.querySelector('.dlgName').textContent, face: !!document.querySelector('.dlgFace svg, .dlgFace img'), lines: window.__game.dialog.queue.length + 1 } }; });
  ok(ring.state === 'ringing' && ring.booth && job?.kind === 'parcel' && job.banner === 'Courier run' && /parcel/i.test(job.obj) && job.limit > 30, `phone job ${JSON.stringify([ring, job])}`);
  ok(job?.dlg.open && /Rosa/.test(job.dlg.name) && job.dlg.face && job.dlg.lines === 2, `the caller briefs in the dialog box ${JSON.stringify(job?.dlg)}`);
  for (let k = 0; k < (job?.n ?? 0); k++) {
    await play.evaluate(() => { const g = window.__game, J = g.jobs.job, s = J.steps[J.i], p = g.player; p.x = s.x; p.y = s.y; p.h = s.h; });
    await play.waitForFunction(k => !window.__game.jobs.job || window.__game.jobs.job.i > k, k, { timeout: 10000 }).catch(() => {});
  }
  const paid = await play.evaluate(() => ({ money: window.__game.money, state: window.__game.jobs.state, done: window.__game.jobs.done, hud: document.querySelector('#moneyVal').textContent }));
  ok(paid.done === 1 && paid.money > 0 && paid.state === 'idle', `job paid ${JSON.stringify(paid)}`);

  // Classic mode (K): the tank is parked somewhere, a shot knocks a pedestrian down and
  // raises the heat, police cars come, an arrest sends the player back to the booth.
  await play.keyboard.press('KeyK');
  await play.waitForFunction(() => window.__game.classic.on, null, { timeout: 5000 }).catch(() => {});
  const cl = await play.evaluate(() => {
    const g = window.__game, C = g.classic, p = g.player;
    const q = g.sim.peds.find(q => !q.seat) ?? g.sim.peds[0];
    p.x = q.x - 5; p.y = q.y; p.yaw = 0; q.x = p.x + 5; q.y = p.y; C.cool = 0;
    C.fire();
    return { on: C.on, tank: C.tank && { where: C.tank.where, x: Math.round(C.tank.x), y: Math.round(C.tank.y) }, hud: !document.querySelector('#classicHud').hidden };
  });
  await play.waitForTimeout(500);
  await play.evaluate(() => { window.__game.classic.cool = 0; });
  await play.keyboard.press('KeyQ');
  const shot = await play.evaluate(() => ({ downed: window.__game.classic.downed.length, heat: window.__game.classic.heat, shots: window.__game.classic.stats.shots,
    afraid: window.__game.sim.peds.filter(q => q.fear > 0).length, near: window.__game.sim.peds.filter(q => Math.hypot(q.x - window.__game.player.x, q.y - window.__game.player.y) < 30).length }));
  ok(cl.on && cl.hud && cl.tank && shot.downed >= 1 && shot.shots === 2 && shot.heat >= 0.6, `classic mode, pistol ${JSON.stringify([cl, shot])}`);
  ok(shot.near === 0 || shot.afraid >= 1, `people flee from gunfire ${JSON.stringify(shot)}`);
  console.log(`fright: ${shot.afraid} people running from the shots (${shot.near} within 30 m)`);
  await play.evaluate(() => { const C = window.__game.classic; C.heat = 2.5; C.seen = 0; });
  const chase = await play.waitForFunction(() => window.__game.classic.police.some(u => u.drv.speed > 1), null, { timeout: 60000 }).then(() => true).catch(() => false);
  const pol = await play.evaluate(() => ({ units: window.__game.classic.police.length, badges: document.querySelectorAll('#heatBadges b.on').length }));
  ok(chase && pol.units >= 1 && pol.badges === 2, `police chase ${JSON.stringify(pol)}`);
  await play.evaluate(() => window.__game.classic.bust('arrest'));
  await play.waitForFunction(() => !window.__game.classic.down, null, { timeout: 30000 }).catch(() => {});
  const back = await play.evaluate(() => { const g = window.__game, b = g.jobs.boothPos, p = g.player; return { heat: g.classic.heat, units: g.classic.police.length, d: Math.hypot(p.x - b.x, p.y - b.y), arrests: g.classic.stats.arrests }; });
  ok(back.heat === 0 && back.units === 0 && back.d < 4 && back.arrests === 1, `arrest and respawn ${JSON.stringify(back)}`);
  const st1 = await starterAt();
  ok(st1.length === 1 && st1[0] < 12, `a car next to the player after the respawn ${JSON.stringify(st1)}`);
  // Durability: a car burns on the 5th crash at 50 km/h and the 11th at 30 km/h.
  const crashes = await play.evaluate(() => {
    const g = window.__game, C = g.classic, out = {};
    for (const kmh of [30, 50]) {
      const car = { type: 'car', x: 0, y: 0 }; let n = 0;
      while (!car.burn && n < 30) { n++; C.damage(car, Math.max(0, kmh / 3.6 - 4) * 7 * 0.8, 'self'); }
      C.burning.splice(C.burning.indexOf(car), 1);
      out[kmh] = n;
    }
    return out;
  });
  ok(crashes[30] === 11 && crashes[50] === 5, `crashes until a car burns ${JSON.stringify(crashes)}`);
  // The tank: get in (heat 3), turn the turret, fire the gun.
  await play.evaluate(() => { const g = window.__game, t = g.classic.tank, p = g.player; if (!t) return; p.x = t.x - Math.sin(t.yaw) * (t.W / 2 + 0.6); p.y = t.y + Math.cos(t.yaw) * (t.W / 2 + 0.6); p.h = t.h; });
  await play.keyboard.press('KeyE');
  await play.waitForFunction(() => window.__game.player.car?.type === 'tank', null, { timeout: 10000 }).catch(() => {});
  await play.keyboard.down('KeyZ');
  await play.waitForFunction(() => Math.abs(window.__game.player.car?.turretYaw ?? 0) > 0.05, null, { timeout: 15000 }).catch(() => {});
  await play.keyboard.up('KeyZ');
  await play.evaluate(() => { window.__game.classic.cool = 0; });
  await play.keyboard.press('KeyQ');
  await play.waitForTimeout(300);
  await play.screenshot({ path: path.join(outDir, 'e2e_classic_tank.png') });
  const tank = await play.evaluate(() => { const g = window.__game, C = g.classic; return { car: g.player.car?.type, heat: C.heat, turret: g.player.car?.turretYaw ?? 0, fired: C.stats.shells }; });
  ok(tank.car === 'tank' && tank.heat >= 3 && Math.abs(tank.turret) > 0.05 && tank.fired > 0, `tank ${JSON.stringify(tank)}`);
  await play.keyboard.press('KeyK');
  ok(await play.evaluate(() => window.__game.classic.on), 'classic mode stays on while in the tank');
  // Out of the tank: jump (Space), then onto a roof from the top of its stairs.
  await play.evaluate(() => { const p = window.__game.player; p.vx = p.vy = 0; });
  await play.keyboard.press('KeyE');
  await play.waitForFunction(() => window.__game.player.mode === 'foot', null, { timeout: 10000 }).catch(() => {});
  const h0 = await play.evaluate(() => window.__game.player.h);
  await play.keyboard.press('Space');
  const jumped = await play.waitForFunction(() => window.__game.player.air, null, { timeout: 5000 }).then(() => true).catch(() => false);
  await play.waitForFunction(() => !window.__game.player.air, null, { timeout: 20000 }).catch(() => {});
  const jump = await play.evaluate(h0 => ({ air: window.__game.player.air, dh: window.__game.player.h - h0 }), h0);
  ok(jumped && !jump.air && Math.abs(jump.dh) < 0.3, `jump ${JSON.stringify({ jumped, ...jump })}`);
  const roof = await play.evaluate(() => {
    const g = window.__game, s = g.result.objects.stairs?.[0], p = g.player;
    if (!s) return null;
    const L = s.path[s.path.length - 1];
    p.x = L.x; p.y = L.y; p.h = L.h; p.air = false; p.yaw = Math.atan2(s.into.y, s.into.x);
    return { n: g.result.objects.stairs.length, roof: s.roof, x: L.x, y: L.y };
  });
  await play.keyboard.down('KeyW');
  await play.waitForFunction(r => { const p = window.__game.player; return Math.hypot(p.x - r.x, p.y - r.y) > 2.5; }, roof ?? { x: 0, y: 0 }, { timeout: 30000 }).catch(() => {});
  await play.keyboard.up('KeyW');
  const onRoof = await play.evaluate(() => ({ h: window.__game.player.h, air: window.__game.player.air }));
  ok(roof && roof.n >= 1 && !onRoof.air && onRoof.h > roof.roof - 0.3 && onRoof.h < roof.roof + 0.8, `onto the roof from the stairs ${JSON.stringify([roof, onRoof])}`);
  console.log(`jobs and classic mode: earned $${paid.money}, tank at ${cl.tank?.where} (${cl.tank?.x}, ${cl.tank?.y}), ${pol.units} police unit(s), ${ring.rail} trains/trams running; ${roof?.n} roof stairs, on a roof at ${onRoof.h.toFixed(1)} m`);
  // Mouse aim (L): the walker faces the crosshair, W walks north (screen up) while still
  // facing it, and a click fires.
  // A sidewalk spot away from the booth with free ground to the north.
  await play.evaluate(() => {
    const g = window.__game, q = g.player, b = g.jobs.boothPos, N = g.result.traffic.ped.nodes;
    g.parked = g.parked.filter(v => !v.starter);
    if (q.mode === 'car') { q.mode = 'foot'; q.car = null; }
    for (let i = 0; i < N.length; i += 3) {
      const x = N[i], y = N[i + 1], h = N[i + 2];
      if (Math.hypot(x - b.x, y - b.y) < 15 || [0.5, 1, 1.5, 2, 2.5].some(d => g.world.blocked(x, y + d, h) || g.world.blocked(x + 0.4, y + d, h) || g.world.blocked(x - 0.4, y + d, h))) continue;
      if ([...g.parked, ...g.sim.vehicles].some(v => Math.hypot(v.x - x, v.y - y) < 8)) continue;
      q.x = x; q.y = y; q.h = h; break;
    }
    q.air = false; q.vx = q.vy = 0; q.v = 0;
  });
  await play.keyboard.press('KeyL');
  await play.waitForTimeout(400);
  const east = await play.evaluate(() => {
    const g = window.__game, q = g.player, v = new window.__viewer.camera.position.constructor(q.x + 6, q.h + 1, -q.y).project(window.__viewer.camera);
    const r = window.__viewer.renderer.domElement.getBoundingClientRect();
    return { x: r.left + (v.x + 1) / 2 * r.width, y: r.top + (1 - v.y) / 2 * r.height, controls: g.controls };
  });
  await play.mouse.move(east.x, east.y);
  await play.waitForTimeout(300);
  const a0 = await play.evaluate(() => { const q = window.__game.player; return { x: q.x, y: q.y, yaw: q.yaw, cross: !document.querySelector('#crosshair').hidden, cursor: getComputedStyle(document.querySelector('#view')).cursor }; });
  const north = true, key = 'KeyW';
  await play.keyboard.down(key);
  await play.waitForFunction(y0 => window.__game.player.y - y0 > 0.8, a0.y, { timeout: 30000 }).catch(() => {});
  await play.keyboard.up(key);
  await play.waitForTimeout(200);
  const a1 = await play.evaluate(() => { const g = window.__game, q = g.player; return { x: q.x, y: q.y, yaw: q.yaw, h: +q.h.toFixed(2), wallN: [0.5, 1, 1.5].map(d => g.world.blocked(q.x, q.y + d, q.h)), near: [...g.parked, ...g.sim.vehicles].filter(v => Math.hypot(v.x - q.x, v.y - q.y) < 5).map(v => [v.type, +v.x.toFixed(1), +v.y.toFixed(1)]), frozen: g.classic.frozen }; });
  if (!(await play.evaluate(() => window.__game.classic.on))) await play.keyboard.press('KeyK');
  await play.evaluate(() => { window.__game.classic.cool = 0; });
  const shots0 = await play.evaluate(() => window.__game.classic.stats.shots);
  await play.mouse.down(); await play.waitForTimeout(120); await play.mouse.up();
  const shots1 = await play.evaluate(() => window.__game.classic.stats.shots);
  // Clicks on roads and buildings select nothing in free roam.
  const vb = await play.locator('#view').boundingBox();
  const spots = [[0.2, 0.3], [0.8, 0.3], [0.5, 0.75], [0.25, 0.8], [0.75, 0.75]].map(([u, v]) => [vb.x + u * vb.width, vb.y + v * vb.height]);
  for (const [x, y] of spots) await play.mouse.click(x, y);
  const pickOff = await play.evaluate(sp => {
    const v = window.__viewer, r = v.renderer.domElement.getBoundingClientRect();
    const targets = v.meshes.filter(m => m.parent.visible && m.userData.group !== 'ground');
    const hits = sp.filter(([x, y]) => { v.raycaster.setFromCamera({ x: (x - r.left) / r.width * 2 - 1, y: -(y - r.top) / r.height * 2 + 1 }, v.camera); return v.raycaster.intersectObjects(targets, false).length; }).length;
    return { hits, highlight: !!v.highlightMesh, pickable: v.pickable };
  }, spots);
  ok(pickOff.hits > 0 && !pickOff.highlight && !pickOff.pickable, `free roam clicks select nothing ${JSON.stringify(pickOff)}`);
  ok(east.controls === 'standard' && a0.cross && a0.cursor === 'none' && Math.abs(a0.yaw) < 0.15, `mouse aim faces the crosshair ${JSON.stringify([east, a0])}`);
  ok(a1.y - a0.y > 0.4 && Math.abs(a1.x - a0.x) < 0.3 && Math.abs(a1.yaw) < 0.2 && shots1 > shots0, `mouse aim: ${key} strafes, click fires ${JSON.stringify([a0, a1, shots0, shots1])}`);
  console.log(`mouse aim: faces the crosshair (yaw ${a0.yaw.toFixed(2)}), walked ${(a1.y - a0.y).toFixed(1)} m ${north ? 'north' : 'south'} while facing east, ${shots1 - shots0} shot by click`);
  await play.close();

  // Default start map: play.html offers osm-files/map.osm and plays it over its full <bounds>,
  // in classic mode. West Oakland's export (about 380 × 330 m) stands in for the real file.
  const oakland = fs.readFileSync(path.join(__dirname, 'fixtures', 'West-Oakland.osm'));
  const defaultMap = async hash => {
    const pg = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    pg.on('pageerror', e => errors.push('default map: ' + e.message));
    await pg.route(/osm-files\/map\.osm$/, route => route.fulfill({ contentType: 'application/xml', body: oakland }));
    await pg.route(/elevation-tiles-prod/, route => {
      const [z, x, y] = route.request().url().match(/(\d+)\/(\d+)\/(\d+)\.png$/).slice(1).map(Number);
      route.fulfill({ contentType: 'image/png', body: terrariumTile(z, x, y) });
    });
    await pg.goto(BASE + 'play.html' + hash);
    return pg;
  };
  const def = await defaultMap('');
  await def.waitForSelector('#defaultMap:not([hidden])', { timeout: 10000 });
  // Christmas mode on the start screen fixes the weather to winter (and 24 December).
  await def.evaluate(() => { const x = document.querySelector('#startXmas'); x.checked = true; x.dispatchEvent(new Event('change')); });
  await def.evaluate(() => { const b = document.querySelector('#startBlood'); b.checked = true; b.dispatchEvent(new Event('change')); });
  const xsel = await def.evaluate(() => ({ value: document.querySelector('#startWeather').value, disabled: document.querySelector('#startWeather').disabled }));
  const offer = await def.evaluate(() => ({ terrainOff: !document.querySelector('#terrain').checked, label: document.querySelector('#btn-default').textContent, info: document.querySelector('#defaultInfo').textContent, focus: document.activeElement?.id }));
  await def.click('#btn-default');
  await def.waitForFunction(() => window.__game?.running, null, { timeout: 60000 });
  const xm = await def.evaluate(() => { const g = window.__game, v = window.__viewer; return { name: g.weatherName, doy: v.clock.doy, cover: v.weather.snowCover, rain: v.weather.rain, cycle: !!v.cycle?.xmas }; });
  ok(xsel.value === 'xmas' && xsel.disabled && xm.name === 'xmas' && xm.doy === 358 && xm.cover >= 0.8 && xm.rain === 0 && xm.cycle, `Christmas mode ${JSON.stringify([xsel, xm])}`);
  // Blood on: a pedestrian knocked down leaves a pool and splatter; U turns it off again.
  const gore = await def.evaluate(() => {
    const g = window.__game, q = g.sim?.peds[0] ?? { id: 1, x: g.player.x + 3, y: g.player.y, h: g.player.h, yaw: 0 };
    g.classic.knockdown(q, q.x - 3, q.y, false, 1.5);
    return { on: g.blood, pools: g.gore.pools.n, splats: g.gore.splats.n, stored: localStorage.getItem('osmBlood') };
  });
  await def.keyboard.press('u');
  const goreOff = await def.evaluate(() => ({ on: window.__game.blood, shown: window.__game.gore.pools.mesh.visible, stored: localStorage.getItem('osmBlood') }));
  ok(gore.on && gore.pools === 1 && gore.splats >= 2 && gore.stored === '1' && !goreOff.on && !goreOff.shown && goreOff.stored === '0', `blood toggle ${JSON.stringify([gore, goreOff])}`);
  // Getting out at speed: you jump out beside the car, which rolls on by itself and stops.
  const bail = await def.evaluate(async () => {
    const g = window.__game, p = g.player, W = g.world;
    const car = g.parked.find(c => c.starter) ?? g.parked.find(c => c.curb);
    if (p.mode === 'car') return { skipped: 'already driving' };
    // A straight stretch of lane, clear for 40 m.
    let spot = null;
    for (const L of g.sim.P) {
      if (L.kind !== 'lane' || L.len < 60) continue;
      const F = L.pts, ax = F[0], ay = F[1], bx = F[3], by = F[4], d = Math.hypot(bx - ax, by - ay);
      if (d < 45) continue;
      const yaw = Math.atan2(by - ay, bx - ax), h = W.height(ax, ay, F[2], 0.6);
      let clear = true;
      for (let k = 0; k <= 40 && clear; k += 2) clear = !W.carBlocked(ax + Math.cos(yaw) * k, ay + Math.sin(yaw) * k, yaw, car.L, car.W, h, car.H ?? 2, []);
      if (clear) { spot = { x: ax, y: ay, h, yaw }; break; }
    }
    if (!spot) return { skipped: 'no clear lane' };
    g.paused = true;                                     // no traffic in the way
    g.parked.splice(g.parked.indexOf(car), 1);
    Object.assign(car, { x: spot.x, y: spot.y, h: spot.h, yaw: spot.yaw });
    p.enter(car);
    p.vx = Math.cos(spot.yaw) * 12; p.vy = Math.sin(spot.yaw) * 12;
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE' }));
    const out = { mode: p.mode, coasting: g.coasting.length, from: [car.x, car.y] };
    await new Promise(r => setTimeout(r, 600));
    out.rolling = +(g.coasting[0]?.drv.speed ?? 0).toFixed(1);
    for (let i = 0; i < 100 && g.coasting.length; i++) await new Promise(r => setTimeout(r, 200));
    out.stopped = g.coasting.length === 0;
    out.rolled = +Math.hypot(car.x - out.from[0], car.y - out.from[1]).toFixed(1);
    g.paused = false;
    return out;
  });
  ok(bail.skipped || (bail.mode === 'foot' && bail.coasting === 1 && bail.rolling > 3 && bail.stopped && bail.rolled > 8), `bail out at speed ${JSON.stringify(bail)}`);
  console.log(`bail out: at 43 km/h on foot at once, the car rolled ${bail.rolled} m on its own and stopped ${bail.stopped}${bail.skipped ? ' (skipped: ' + bail.skipped + ')' : ''}`);
  // Classic mode at the start: a banner says where the tank is and the edge arrow points there;
  // the key help fades out after 15 s.
  // No hint or control boxes: the key help, the message box and the hint line are gone; the
  // tank tip comes through the dialog box.
  const tankHint = await def.evaluate(() => { const C = window.__game.classic; return { hint: C.tankHint, tank: !!C.tank, target: C.hintTarget(),
    boxes: ['keys', 'flash', 'hint'].filter(id => document.getElementById(id)), tip: document.querySelector('.dlgName')?.textContent }; });
  ok(tankHint.tank && tankHint.hint > 0 && tankHint.target?.color === 0x9bb06a && tankHint.boxes.length === 0 && /voice/i.test(tankHint.tip ?? ''), `tank hint, no hint boxes ${JSON.stringify(tankHint)}`);
  // A lamp post and a sign post knocked down: they stop blocking, topple as a piece of the scene,
  // and the lamp's light goes out.
  const poles = await def.evaluate(async () => {
    const g = window.__game, v = window.__viewer, K = g.result.objects.knock ?? [];
    const lamp = K.find(k => k.kind === 'lamp'), sign = K.find(k => k.kind === 'sign');
    const before = { lamp: lamp && g.world.blocked(lamp.x, lamp.y, lamp.h), sign: sign && g.world.blocked(sign.x, sign.y, sign.h) };
    for (const k of [lamp, sign]) if (k) g.world.knockNear(k.x, k.y, 0.3, 9);
    // Toppling takes about a second of game time (slow frames under swiftshader stretch it).
    for (let i = 0; i < 100 && !(g.fallen.length >= 2 && g.fallen.every(f => f.th > 1)); i++) await new Promise(r => setTimeout(r, 150));
    return { lamps: K.filter(k => k.kind === 'lamp').length, signs: K.filter(k => k.kind === 'sign').length, before,
      after: { lamp: lamp && g.world.blocked(lamp.x, lamp.y, lamp.h), sign: sign && g.world.blocked(sign.x, sign.y, sign.h) },
      knocked: g.knocked, fallen: g.fallen.map(f => ({ parts: f.grp.children.length, th: +f.th.toFixed(2) })), dark: lamp ? !!v.lampDead?.[lamp.lamp] : null };
  });
  ok(poles.lamps > 0 && poles.signs > 0 && poles.before.lamp && poles.before.sign && !poles.after.lamp && !poles.after.sign && poles.knocked === 2
    && poles.fallen.length === 2 && poles.fallen.every(f => f.parts > 0 && f.th > 1) && poles.dark, `poles knocked down ${JSON.stringify(poles)}`);
  console.log(`poles: ${poles.lamps} lamp posts and ${poles.signs} sign posts can be run over; knocked 2, fallen ${JSON.stringify(poles.fallen)}`);
  // Pedestrians wear textures (clothing, shoes, hair), one style per person, and have hands.
  const peds = await def.evaluate(() => {
    const S = window.__viewer.scene, get = n => S.getObjectByName(n);
    const T = get('pedestrian_torso'), L = get('pedestrian_legs'), A = get('pedestrian_arms'), H = get('pedestrian_head'), K = get('pedestrian_hands');
    const styles = new Set(Array.from(T.geometry.attributes.aVar.array.slice(0, T.count)));
    return { torso: T.count, legs: L.count, arms: A.count, heads: H.count, hands: K.count, textured: [T, L, A, H].every(m => !!m.material.map), styles: styles.size };
  });
  ok(peds.torso > 5 && peds.legs >= 2 * peds.torso && peds.arms === 2 * peds.torso && peds.hands === 2 * peds.torso && peds.textured && peds.styles >= 4, `textured pedestrians ${JSON.stringify(peds)}`);
  console.log(`pedestrians: ${peds.torso} drawn, ${peds.styles} clothing styles in view, textured ${peds.textured}`);
  const dm = await def.evaluate(() => { const g = window.__game; return { half: g.half, classic: g.classic.on, hud: !document.querySelector('#classicHud').hidden, edges: g.result.stats.roadEdges, cell: g.world.cell, relief: g.result.meshes.some(m => m.group === 'ground') }; });
  ok(/Stuttgart/.test(offer.label) && /full extent/.test(offer.info) && offer.focus === 'btn-default' && offer.terrainOff, `default map offered (terrain off) ${JSON.stringify(offer)}`);
  ok(dm.half === 200 && dm.classic && dm.hud && dm.edges > 10 && dm.cell === 1, `default map over its full bounds, classic mode ${JSON.stringify(dm)}`);
  await def.close();
  const auto = await defaultMap('#play');
  const autoRan = await auto.waitForFunction(() => window.__game?.running, null, { timeout: 60000 }).then(() => true).catch(() => false);
  ok(autoRan && await auto.evaluate(() => window.__game.half === 200), 'play.html#play starts the default map');
  await auto.close();
  // Touch controls on a phone: the stick points where to walk (north-up camera), Use enters
  // a car, Fire shoots in classic mode; shadows start off.
  {
    const phone = await browser.newContext({ ...devices['Pixel 7'] });
    const ph = await phone.newPage();
    ph.on('pageerror', e => errors.push('phone: ' + e.message));
    await ph.route(/osm-files\/map\.osm$/, route => route.fulfill({ contentType: 'application/xml', body: oakland }));
    await ph.route(/elevation-tiles-prod/, route => {
      const [z, x, y] = route.request().url().match(/(\d+)\/(\d+)\/(\d+)\.png$/).slice(1).map(Number);
      route.fulfill({ contentType: 'image/png', body: terrariumTile(z, x, y) });
    });
    await ph.goto(BASE + 'play.html');
    await ph.waitForSelector('#defaultMap:not([hidden])', { timeout: 10000 });
    const pre = await ph.evaluate(() => ({ touch: document.body.classList.contains('touch'), shadows: document.querySelector('#startShadows').checked }));
    await ph.tap('#btn-default');
    await ph.waitForFunction(() => window.__game?.running, null, { timeout: 60000 });
    const cdp = await phone.newCDPSession(ph);
    const T = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts });
    const at = async sel => { const bb = await ph.locator(sel).boundingBox(); return { x: bb.x + bb.width / 2, y: bb.y + bb.height / 2, id: 2 }; };
    const tap = async sel => { await T('touchStart', [await at(sel)]); await ph.waitForTimeout(60); await T('touchEnd', []); };
    const pos = () => ph.evaluate(() => { const q = window.__game.player; return { x: q.x, y: q.y, yaw: q.yaw, mode: q.mode }; });
    const a = await pos();
    await T('touchStart', [{ x: 110, y: 640, id: 1 }]);
    for (let i = 1; i <= 4; i++) { await T('touchMove', [{ x: 110, y: 640 - 20 * i, id: 1 }]); await ph.waitForTimeout(16); }
    await ph.waitForTimeout(1200);
    await T('touchEnd', []);
    const b = await pos();
    await tap('#tFire');
    await ph.waitForTimeout(300);
    await ph.evaluate(() => { const g = window.__game, q = g.player, v = g.parked.find(c => c.curb); q.x = v.x - Math.sin(v.yaw) * (v.W / 2 + 0.7); q.y = v.y + Math.cos(v.yaw) * (v.W / 2 + 0.7); q.h = v.h; });
    await ph.waitForTimeout(250);
    await tap('#tUse');
    await ph.waitForTimeout(300);
    await tap('#tTilt');
    const c = await ph.evaluate(() => ({ tilt: window.__game.tilt, tiltOn: document.querySelector('#tTilt').classList.contains('on'), mode: window.__game.player.mode, shots: window.__game.classic.stats.shots, use: document.querySelector('#tUse').textContent, fire: !document.querySelector('#tFire').hidden }));
    ok(pre.touch && !pre.shadows, `phone: touch controls on, shadows off ${JSON.stringify(pre)}`);
    ok(b.y - a.y > 2 && Math.abs(b.x - a.x) < 1 && Math.abs(b.yaw - Math.PI / 2) < 0.1, `phone: stick up walks north ${JSON.stringify([a, b])}`);
    ok(c.mode === 'car' && c.shots >= 1 && c.use === 'Exit' && c.fire, `phone: fire and enter a car ${JSON.stringify(c)}`);
    ok(c.tilt && c.tiltOn, `phone: the 3D button tilts the camera ${JSON.stringify(c)}`);
    await ph.screenshot({ path: path.join(outDir, 'phone-tilt.png') });
    console.log(`touch: walked ${(b.y - a.y).toFixed(1)} m north by stick, ${c.shots} shot, entered a car with Use`);
    await phone.close();
  }
  // A game controller (a fake standard gamepad): A starts the default map, the left stick walks
  // north, Y takes the car next to you, RT drives it; a key press hands back to the keyboard.
  // Alt+Enter switches to full screen and back.
  {
    const pg = await browser.newPage({ viewport: { width: 1100, height: 700 } });
    pg.on('pageerror', e => errors.push('gamepad: ' + e.message));
    await pg.addInitScript(() => {
      const pad = { id: 'Test pad (STANDARD GAMEPAD)', index: 0, connected: true, mapping: 'standard', timestamp: 0, axes: [0, 0, 0, 0],
        buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })) };
      window.__pad = pad;
      navigator.getGamepads = () => [pad, null, null, null];
    });
    await pg.route(/osm-files\/map\.osm$/, route => route.fulfill({ contentType: 'application/xml', body: oakland }));
    await pg.goto(BASE + 'play.html');
    await pg.waitForSelector('#defaultMap:not([hidden])', { timeout: 10000 });
    const btn = (i, v) => pg.evaluate(([i, v]) => { window.__pad.buttons[i] = { pressed: v > 0.5, touched: v > 0, value: v }; }, [i, v]);
    const stick = (i, v) => pg.evaluate(([i, v]) => { window.__pad.axes[i] = v; }, [i, v]);
    const tap = async i => { await btn(i, 1); await pg.waitForTimeout(250); await btn(i, 0); await pg.waitForTimeout(150); };
    await tap(0);
    const started = await pg.waitForFunction(() => window.__game?.running, null, { timeout: 60000 }).then(() => true).catch(() => false);
    const a = await pg.evaluate(() => ({ y: window.__game.player.y, active: window.__game.pad.active }));
    await stick(1, -1);
    await pg.waitForFunction(y0 => window.__game.player.y - y0 > 1.5, a.y, { timeout: 30000 }).catch(() => {});
    await stick(1, 0);
    const b = await pg.evaluate(() => ({ y: window.__game.player.y }));
    await pg.evaluate(() => { const g = window.__game, q = g.player, v = g.parked.find(c => c.starter) ?? g.parked.find(c => c.curb);
      q.x = v.x - Math.sin(v.yaw) * (v.W / 2 + 0.7); q.y = v.y + Math.cos(v.yaw) * (v.W / 2 + 0.7); q.h = v.h; });
    await pg.waitForTimeout(300);
    await tap(3);
    const mode = await pg.evaluate(() => window.__game.player.mode);
    await btn(7, 1);
    await pg.waitForFunction(() => window.__game.player.speed > 3, null, { timeout: 30000 }).catch(() => {});
    const sp = await pg.evaluate(() => +window.__game.player.speed.toFixed(1));
    await btn(7, 0);
    await pg.keyboard.press('KeyM');
    const back = await pg.evaluate(() => !window.__game.pad.active);
    await pg.keyboard.press('Alt+Enter');
    const fsOn = await pg.waitForFunction(() => !!document.fullscreenElement, null, { timeout: 5000 }).then(() => true).catch(() => false);
    const btnOn = await pg.evaluate(() => document.querySelector('#btnFull').classList.contains('on'));
    await pg.keyboard.press('Alt+Enter');
    const fsOff = await pg.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 }).then(() => true).catch(() => false);
    const pad = { started, active: a.active, walked: +(b.y - a.y).toFixed(1), mode, sp, back, fsOn, btnOn, fsOff };
    ok(started && a.active && b.y - a.y > 1.5 && mode === 'car' && sp > 3 && back, `gamepad ${JSON.stringify(pad)}`);
    ok(fsOn && btnOn && fsOff, `full screen ${JSON.stringify(pad)}`);
    console.log(`gamepad: A started, walked ${pad.walked} m north by stick, Y entered the car, RT reached ${sp} m/s; full screen on and off with Alt+Enter`);
    await pg.close();
  }
  // Without the file the button stays, and the same box comes live from Overpass.
  const nofile = await browser.newPage();
  await nofile.route(/osm-files\//, route => route.fulfill({ status: 404, body: 'not found' }));
  await nofile.goto(BASE + 'play.html');
  await nofile.waitForSelector('#defaultMap:not([hidden])', { timeout: 10000 });
  ok(/live from Overpass/.test(await nofile.textContent('#defaultInfo')), 'default map without the file falls back to Overpass');
  await nofile.close();
  console.log(`default map: ${offer.label}, ${2 * dm.half} m square, ${dm.edges} road edges, classic ${dm.classic ? 'on' : 'off'}`);

  // Bundle round trip, offline: a fresh page with all network blocked rebuilds the same mesh.
  const [bdl] = await Promise.all([page.waitForEvent('download'), page.click('#btn-save-osm')]);
  const bundleFile = path.join(outDir, bdl.suggestedFilename());
  await bdl.saveAs(bundleFile);
  ok(/\.osmmesh\.json\.gz$/.test(bundleFile), `bundle name ${bundleFile}`);
  const offline = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  let blocked = 0;
  await offline.route(/^https?:\/\/(?!127\.0\.0\.1)/, route => { blocked++; route.abort(); });
  offline.on('pageerror', e => errors.push('offline: ' + e.message));
  await offline.goto(BASE);
  await offline.setInputFiles('#file', bundleFile);
  await offline.waitForFunction(() => /triangles/.test(document.querySelector('#status').textContent), null, { timeout: 120000 });
  const after = await offline.textContent('#status');
  const tri = t => t.match(/([\d,]+) triangles/)?.[1];
  ok(tri(after) && tri(after) === tri(status) && /Terrain 500 m/.test(after) && blocked === 0, `bundle rebuild: "${after}" vs "${status}", blocked requests ${blocked}`);
  console.log(`bundle: ${(fs.statSync(bundleFile).size / 1024).toFixed(0)} kB, offline rebuild ${tri(after)} triangles`);

  await browser.close();
  if (errors.length) { console.log('FAILED\n' + errors.join('\n')); process.exit(1); }
  console.log('e2e passed:', status);
})();
