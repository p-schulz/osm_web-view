// Export: GLB (glTF binary), OBJ, network JSON, raw OSM data.

import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { OBJExporter } from 'three/addons/exporters/OBJExporter.js';
import { exportMaterial, semanticMaterial } from './materials.js';

export function download(data, name, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// Builds an export scene from the visible viewer meshes.
function exportScene(viewer, meta, { semantic = false } = {}) {
  const root = new THREE.Group();
  root.name = 'osm_mesh';
  root.userData = meta;
  const mats = new Map();
  for (const m of viewer.meshes) {
    if (!m.parent.visible || m.userData.material.startsWith('decal_')) continue;   // ground decals are texture-only
    const { group, material } = m.userData;
    const key = semantic ? 'S:' + group : material;
    if (!mats.has(key)) mats.set(key, semantic ? semanticMaterial(group) : exportMaterial(material));
    const g = m.geometry.clone();
    const mesh = new THREE.Mesh(g, mats.get(key));
    mesh.name = m.name;
    mesh.userData = { semanticClass: group, surface: material };
    root.add(mesh);
  }
  return root;
}

// One node per OSM feature (instance), with one child mesh per semantic class / surface.
// Node names: <kind>_<w|n|r><osm id>[_<side>]_<instance>; extras carry the instance id,
// OSM references and tags, so instance masks can be mapped back to OSM.
function featureName(f, i) {
  const ref = f.relationIds?.length ? 'r' + f.relationIds[0] : f.nodeId > 0 && (f.kind === 'junction' || f.corner || !f.wayIds?.length) ? 'n' + f.nodeId : f.wayIds?.length ? 'w' + f.wayIds[0] : '';
  return [f.kind + (f.corner ? '_corner' : f.junction ? '_junction' : ''), ref, f.side, i].filter(x => x != null && x !== '').join('_');
}

function featureScene(viewer, meta, features) {
  const root = new THREE.Group();
  root.name = 'osm_mesh';
  root.userData = { ...meta, instances: 'one node per OSM feature; extras.instanceId is unique per node' };
  const mats = new Map();
  const nodes = new Map();
  const nodeOf = fi => {
    let g = nodes.get(fi);
    if (!g) {
      const f = features[fi] ?? { kind: 'unknown' };
      g = new THREE.Group();
      g.name = featureName(f, fi);
      g.userData = {
        instanceId: fi, kind: f.kind, class: f.cls,
        osm: { ways: f.wayIds ?? [], nodes: f.nodeId > 0 ? [f.nodeId] : [], relations: f.relationIds ?? [] },
        tags: f.tags ?? {},
      };
      nodes.set(fi, g);
      root.add(g);
    }
    return g;
  };
  for (const m of viewer.meshes) {
    if (!m.parent.visible || m.userData.material.startsWith('decal_')) continue;   // ground decals are texture-only
    const { group, material, triFeature } = m.userData;
    if (!mats.has(material)) mats.set(material, exportMaterial(material));
    const A = m.geometry.attributes, I = m.geometry.index.array;
    const buckets = new Map();
    for (let t = 0; t < triFeature.length; t++) {
      let b = buckets.get(triFeature[t]);
      if (!b) buckets.set(triFeature[t], b = []);
      b.push(t);
    }
    for (const [fi, tris] of buckets) {
      const remap = new Map(), P = [], N = [], U = [], idx = [];
      for (const t of tris) for (let k = 0; k < 3; k++) {
        const v = I[t * 3 + k];
        let r = remap.get(v);
        if (r === undefined) {
          r = remap.size; remap.set(v, r);
          P.push(A.position.array[v * 3], A.position.array[v * 3 + 1], A.position.array[v * 3 + 2]);
          N.push(A.normal.array[v * 3], A.normal.array[v * 3 + 1], A.normal.array[v * 3 + 2]);
          U.push(A.uv.array[v * 2], A.uv.array[v * 2 + 1]);
        }
        idx.push(r);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
      g.setIndex(idx);
      const mesh = new THREE.Mesh(g, mats.get(material));
      mesh.name = `${group}__${material}`;
      mesh.userData = { semanticClass: group, surface: material };
      nodeOf(fi).add(mesh);
    }
  }
  return root;
}

export async function exportGLB(viewer, meta, name, opts = {}) {
  const root = opts.perFeature ? featureScene(viewer, meta, viewer.features) : exportScene(viewer, meta, opts);
  const exporter = new GLTFExporter();
  const glb = await exporter.parseAsync(root, { binary: true, onlyVisible: true });
  download(new Blob([glb], { type: 'model/gltf-binary' }), name, 'model/gltf-binary');
}

export function exportOBJ(viewer, meta, name) {
  const root = exportScene(viewer, meta);
  const header = `# osm-mesh-generator\n# ${meta.attribution}\n# origin lat ${meta.origin.lat} lon ${meta.origin.lon}\n# axes: ${meta.axes}\n`;
  download(header + new OBJExporter().parse(root), name, 'text/plain');
}

export function exportJSON(obj, name) {
  download(JSON.stringify(obj), name, 'application/json');
}
