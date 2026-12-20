// End-to-end browser test with mocked Nominatim and Overpass.
// Requires Playwright (npm i -D playwright) and a static server on BASE (npm run serve).
// Usage: node tests/e2e.cjs [screenshot-dir]

const { chromium } = require('playwright');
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
  await page.fill('#q', 'Test Square Munich');
  await page.press('#q', 'Enter');
  await page.waitForFunction(() => /triangles/.test(document.querySelector('#status').textContent), null, { timeout: 30000 });
  const status = await page.textContent('#status');
  const ok = (c, m) => { if (!c) { errors.push('assert: ' + m); } };
  ok(overpassCalls === 1, `expected 1 Overpass call, got ${overpassCalls}`);
  ok(/29 road edges/.test(status), `status: ${status}`);
  ok(tiles > 0 && /Terrain \d+ m at origin/.test(status), `terrain: ${tiles} tiles, status ${status}`);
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
  const [csv] = await Promise.all([page.waitForEvent('download'), page.click('#tCsv')]);
  const csvText = fs.readFileSync(await csv.path(), 'utf8');
  ok(csvText.startsWith('t,id,type,x,y,z') && csvText.split('\n').length > 10, 'trajectory csv');
  console.log(`traffic: ${tr.veh} vehicles, ${tr.peds} pedestrians (${sit.sitting} sitting, ${sit.atStops} at bus stops), ${tr.heads} signal heads, csv ${csvText.split('\n').length - 2} rows`);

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
  await page.click('#presets button[data-preset="day"]');
  await page.uncheck('#retro');
  await page.waitForTimeout(2800);
  console.log(`clock: night preset ${look.clock}, wet ${look.wet.toFixed(2)}, puddles ${look.puddles.toFixed(3)}, ${dist.labels} district labels`);

  // Free roam: handoff to a new tab, walk, take over a car, drive, get out.
  const [play] = await Promise.all([page.waitForEvent('popup'), page.click('#btn-play')]);
  play.on('pageerror', e => errors.push('play: ' + e.message));
  await play.waitForFunction(() => window.__game?.running, null, { timeout: 60000 });
  const pst = () => play.evaluate(() => { const p = window.__game.player; return { mode: p.mode, x: p.x, y: p.y, speed: p.speed, parked: window.__game.parked.filter(v => !v.curb).length, curb: window.__game.parked.filter(v => v.curb).length }; });
  const p0 = await pst();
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
    const g = window.__game, p = g.player, v = g.parked.find(c => c.curb);
    if (!v) return null;
    p.x = v.x - Math.sin(v.yaw) * (v.W / 2 + 0.6); p.y = v.y + Math.cos(v.yaw) * (v.W / 2 + 0.6); p.h = v.h;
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
  console.log(`free roam: walked ${Math.hypot(p1.x - p0.x, p1.y - p0.y).toFixed(1)} m, drove at ${(p2.speed * 3.6).toFixed(0)} km/h, parked ${p3.parked}, took over 1 of ${curb?.n} curb-parked cars`);
  await play.close();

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
  await offline.waitForFunction(() => /triangles/.test(document.querySelector('#status').textContent), null, { timeout: 30000 });
  const after = await offline.textContent('#status');
  const tri = t => t.match(/([\d,]+) triangles/)?.[1];
  ok(tri(after) && tri(after) === tri(status) && /Terrain 500 m/.test(after) && blocked === 0, `bundle rebuild: "${after}" vs "${status}", blocked requests ${blocked}`);
  console.log(`bundle: ${(fs.statSync(bundleFile).size / 1024).toFixed(0)} kB, offline rebuild ${tri(after)} triangles`);

  await browser.close();
  if (errors.length) { console.log('FAILED\n' + errors.join('\n')); process.exit(1); }
  console.log('e2e passed:', status);
})();
