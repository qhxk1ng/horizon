// Repeatable high-resolution procedural PBR surface maps authored locally for the built
// environment (tents, Mediterranean town stucco, terracotta roof tiles, timber & stonework).
// Each textured surface pairs an sRGB albedo map with tangent-space normals and calibrated roughness.
import * as THREE from 'three';
import { mulberry32, clamp } from '../core/math.js';
import { getMaxAnisotropy } from './textures.js';

const TAU = Math.PI * 2;

function hash2(ix, iy, period, seed) {
  ix = ((ix % period) + period) % period;
  iy = ((iy % period) + period) % period;
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (((h ^ (h >>> 16)) >>> 0) / 4294967296) * 2 - 1;
}

function tileNoise(u, v, period, seed, octaves = 4) {
  let sum = 0, amp = 1, norm = 0, p = period;
  for (let o = 0; o < octaves; o++) {
    const x = u * p, y = v * p;
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = x - ix, fy = y - iy;
    const sx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
    const sy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
    const a = hash2(ix, iy, p, seed + o * 17);
    const b = hash2(ix + 1, iy, p, seed + o * 17);
    const c = hash2(ix, iy + 1, p, seed + o * 17);
    const d = hash2(ix + 1, iy + 1, p, seed + o * 17);
    sum += (a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy) * amp;
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

function makeTex(data, size, srgb) {
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = Math.min(16, Math.max(1, getMaxAnisotropy()));
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

let buildingDetail;

// RG holds surface slopes, B mineral grain, A long runoff streaks. All channels
// share one mip chain and are sampled in metres so large surfaces stay detailed.
export function getBuildingDetail() {
  if (buildingDetail) return buildingDetail;
  const size = 128;
  const data = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size, i = y * size + x;
      const grit = tileNoise(u, v, 21, 111, 2) * .65 + hash2(x, y, size, 112) * .35;
      const mottling = tileNoise(u, v, 5, 143, 3);
      const runoff = tileNoise(u * 8, v, 4, 161, 3);
      height[i] = grit * .7 + mottling * .3;
      data[i * 4 + 2] = Math.round(128 + 100 * (.65 * mottling + .35 * grit));
      data[i * 4 + 3] = Math.round(128 + 115 * runoff);
    }
  }
  const at = (x, y) => height[((y + size) % size) * size + (x + size) % size];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      data[i] = clamp(Math.round(128 + 96 * (at(x - 1, y) - at(x + 1, y))), 0, 255);
      data[i + 1] = clamp(Math.round(128 + 96 * (at(x, y - 1) - at(x, y + 1))), 0, 255);
    }
  }
  buildingDetail = makeTex(data, size, false);
  buildingDetail.name = 'Building detail';
  buildingDetail.anisotropy = Math.min(4, buildingDetail.anisotropy);
  return buildingDetail;
}

// The authored UVs wrap cylinders and roofs. Box instances scale their UVs
// along each face so a door and a wall can use the same panel finish.
export function buildingFinish(material, { metal = false, width = 1, height = 1 } = {}) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.tBuildingDetail = { value: getBuildingDetail() };
    shader.uniforms.finishSize = { value: new THREE.Vector2(width, height) };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n uniform vec2 finishSize; varying vec2 vFinish;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vFinish = uv * finishSize;
        #ifdef USE_INSTANCING
          vec3 span = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
          vec3 p = (position + .5) * span;
          ${metal ? 'vFinish *= vec2(abs(normal.x) > .7 ? span.z : span.x, abs(normal.y) > .7 ? span.z : span.y);' :
            'vFinish = vec2(abs(normal.x) > abs(normal.z) ? p.z : p.x, abs(normal.y) > .7 ? p.z : p.y);'}
        #endif`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n uniform sampler2D tBuildingDetail; varying vec2 vFinish;')
      .replace('#include <color_fragment>', `#include <color_fragment>
        vec4 finish = texture2D(tBuildingDetail, vFinish / vec2(3.3, 5.7)) - .5;
        vec2 panel = vFinish / ${metal ? 'vec2(1.12, 1.42)' : 'vec2(3.5, 2.4)'};
        vec2 edge = abs(fract(panel - .5) - .5);
        vec2 aa = max(fwidth(panel), vec2(.001));
        vec2 joint = (1.0 - smoothstep(vec2(.006), vec2(.019) + aa, edge)) * (1.0 - smoothstep(vec2(.025), vec2(.15), aa));
        float seal = max(joint.x, joint.y * .8);
        float stain = smoothstep(.02, .29, finish.a) * (.45 + .55 * (1.0 - fract(panel.y)));
        diffuseColor.rgb *= 1.0 + finish.b * .23 - stain * ${metal ? '.19' : '.25'} - seal * ${metal ? '.30' : '.14'};
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(.81, .68, .54), stain * seal * ${metal ? '.32' : '.10'});
        ${metal ? `
        vec2 fastenerDistance = vec2(edge.x * 1.12, abs(fract(vFinish.y / .36) - .5) * .36);
        float fastener = 1.0 - smoothstep(.012, .024, length(fastenerDistance));
        diffuseColor.rgb += vec3(.07) * fastener * (1.0 - smoothstep(.005, .028, max(fwidth(vFinish.x), fwidth(vFinish.y))));
        ` : ''}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor + finish.b * .18 + stain * .12 + seal * .12, .15, 1.0);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        vec2 du = dFdx(vFinish), dv = dFdy(vFinish);
        vec3 dp = dFdx(-vViewPosition), dq = dFdy(-vViewPosition);
        float pixels = max(length(du), length(dv));
        if (pixels < .12) {
          vec3 a = cross(dq, normal), b = cross(normal, dp);
          vec3 t = a * du.x + b * dv.x, bitangent = a * du.y + b * dv.y;
          float strength = (1.0 - smoothstep(.025, .12, pixels)) * ${metal ? '.12' : '.26'};
          vec3 relief = t * finish.r + bitangent * finish.g;
          normal = normalize(normal + relief * strength * inversesqrt(max(1e-16, max(dot(t,t), dot(bitangent,bitangent)))));
        }`);
  };
  material.customProgramCacheKey = () => `building-finish-${metal}`;
  return material;
}

function buildPbrMaps(size, normalStrength, sample) {
  const height = new Float32Array(size * size);
  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const normal = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;
      const [h, r, g, b, rg] = sample(u, v, x, y);
      height[idx] = h;
      albedo[p] = clamp(Math.round(r), 0, 255);
      albedo[p + 1] = clamp(Math.round(g), 0, 255);
      albedo[p + 2] = clamp(Math.round(b), 0, 255);
      albedo[p + 3] = 255;
      const rv = clamp(Math.round(rg * 255), 0, 255);
      rough[p] = rough[p + 1] = rough[p + 2] = rv;
      rough[p + 3] = 255;
    }
  }
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const nx = (height[y * size + xm] - height[y * size + xp]) * normalStrength;
      const ny = (height[ym * size + x] - height[yp * size + x]) * normalStrength;
      const l = Math.hypot(nx, ny, 1);
      const p = (y * size + x) * 4;
      normal[p] = clamp(Math.round((nx / l) * 127 + 128), 0, 255);
      normal[p + 1] = clamp(Math.round((ny / l) * 127 + 128), 0, 255);
      normal[p + 2] = clamp(Math.round((1 / l) * 127 + 128), 0, 255);
      normal[p + 3] = 255;
    }
  }
  return {
    map: makeTex(albedo, size, true),
    normalMap: makeTex(normal, size, false),
    roughnessMap: makeTex(rough, size, false),
  };
}

function surface(kind, seed) {
  const S = 512;
  const rnd = mulberry32(seed);
  if (kind === 'fabric') {
    return buildPbrMaps(S, 3.8, (u, v, x, y) => {
      // Crisply woven tent/sailcloth warp-weft basket weave + stitched seam lines
      const warp = Math.sin(x * TAU * 0.25);
      const weft = Math.sin(y * TAU * 0.25);
      const weave = ((x >> 1) + (y >> 1)) & 1 ? warp * 0.4 + weft * 0.25 : weft * 0.4 + warp * 0.25;
      const crease = tileNoise(u, v, 3, seed, 3) * 0.45;
      const seamX = Math.min(u, 1 - u, Math.abs(u - 0.5));
      const seamY = Math.min(v, 1 - v, Math.abs(v - 0.5));
      const seam = Math.exp(-((seamX / 0.008) ** 2)) + Math.exp(-((seamY / 0.008) ** 2));
      const stitch = seam > 0.35 && ((x + y) % 12 < 6) ? 0.14 : 0;
      const h = weave * 0.22 + crease * 0.3 + seam * 0.35 + stitch * 0.2;
      const shade = 1.0 + weave * 0.025 + crease * 0.045 - seam * 0.065 + stitch * 0.05;
      return [h, 232 * shade, 230 * shade, 219 * shade, 0.91 - crease * 0.04 + seam * 0.06];
    });
  }
  if (kind === 'tile') {
    return buildPbrMaps(S, 6.2, (u, v) => {
      // Interlocking terracotta barrel courses (4 rows, 8 cols across tile)
      const cols = 8, rows = 4;
      const cy = v * rows;
      const row = Math.floor(cy);
      const fy = cy - row;
      const cx = u * cols + (row % 2) * 0.5;
      const col = Math.floor(cx);
      const fx = cx - col;
      const arch = Math.sin(clamp(fx, 0, 1) * Math.PI);
      const overlap = fy < 0.09 ? fy / 0.09 : 1;
      const grain = tileNoise(u, v, 10, seed, 3) * 0.14;
      const variation = hash2(col, row, 16, seed + 5) * 0.12;
      const moss = Math.max(0, tileNoise(u, v, 6, seed + 29, 3) - 0.25) * (1 - fy) * 0.65;
      const h = (arch * 0.72 + fy * 0.28) * overlap + grain * 0.25;
      const ao = (0.72 + 0.28 * arch) * (0.65 + 0.35 * overlap);
      const r = (168 + variation * 110 + grain * 45) * ao * (1 - moss * 0.4);
      const g = (92 + variation * 55 + grain * 28) * ao * (1 - moss * 0.1) + moss * 35;
      const b = (62 + variation * 35 + grain * 20) * ao * (1 - moss * 0.35);
      return [h, r, g, b, clamp(0.84 - variation * 0.12 + moss * 0.12, 0.68, 0.96)];
    });
  }
  if (kind === 'wood') {
    return buildPbrMaps(S, 5.2, (u, v) => {
      const planks = 6;
      const cu = u * planks;
      const pi = Math.floor(cu);
      const fu = cu - pi;
      const edge = Math.min(fu, 1 - fu);
      const bevel = clamp(edge / 0.045, 0, 1);
      const shift = hash2(pi, 0, planks, seed + 3) * 1.9;
      const ring = Math.sin((fu * 3.8 + tileNoise(u, v * 0.25, 4, seed, 4) * 1.6 + shift) * TAU);
      const fibers = tileNoise(u * 2, v * 0.25, 16, seed + 19, 3);
      const boardTint = 0.88 + hash2(pi, 1, planks, seed + 9) * 0.14;
      const endJoint = Math.min(Math.abs(((v + pi * 0.37) % 1) - 0.5), 0.5);
      const seam = endJoint < 0.004 ? 0.2 : bevel;
      const h = (ring * 0.2 + fibers * 0.28) * seam + seam * 0.6;
      const ao = 0.55 + 0.45 * seam;
      const shade = boardTint * ao * (0.91 + ring * 0.08 + fibers * 0.07);
      return [h, 134 * shade, 108 * shade, 80 * shade, clamp(0.76 - ring * 0.06 + (1 - seam) * 0.18, 0.58, 0.94)];
    });
  }
  if (kind === 'stone') {
    return buildPbrMaps(S, 6.8, (u, v) => {
      const rows = 4, cols = 2;
      const cy = v * rows;
      const row = Math.floor(cy);
      const fy = cy - row;
      const cx = u * cols + (row % 2) * 0.45;
      const col = Math.floor(cx);
      const fx = cx - col;
      const mortar = Math.min(Math.min(fx, 1 - fx) * 0.8, Math.min(fy, 1 - fy));
      const inBlock = clamp((mortar - 0.025) / 0.05, 0, 1);
      const rockN = tileNoise(u, v, 8, seed + 13, 4);
      const pit = tileNoise(u, v, 24, seed + 41, 2);
      const blockVar = hash2(col, row, 8, seed + 7) * 0.11;
      const h = inBlock * (0.58 + rockN * 0.35 + pit * 0.12) + rockN * 0.1;
      const base = inBlock > 0.2 ? (164 + blockVar * 130 + rockN * 30 + pit * 14) : (132 + rockN * 18);
      return [h, base * 1.01, base * 0.98, base * 0.91, clamp(0.91 - rockN * 0.08 + (1 - inBlock) * 0.08, 0.74, 0.98)];
    });
  }
  // Mediterranean troweled plaster + subtle micro-aggregate
  return buildPbrMaps(S, 3.6, (u, v) => {
    const trowel = tileNoise(u, v, 5, seed, 4);
    const grit = tileNoise(u, v, 24, seed + 17, 2);
    const speckle = (rnd() - 0.5) * 0.06;
    const h = trowel * 0.65 + grit * 0.25 + speckle;
    const shade = 1.0 + trowel * 0.055 + grit * 0.025 + speckle * 0.4;
    return [h, 224 * shade, 220 * shade, 211 * shade, clamp(0.9 - trowel * 0.05, 0.78, 0.96)];
  });
}

function brushedMetalMaps(seed) {
  const S = 256;
  return buildPbrMaps(S, 1.8, (u, v) => {
    const streak = tileNoise(u * 0.25, v * 4, 16, seed, 3);
    const h = streak * 0.35;
    const c = 160 + streak * 14;
    return [h, c * 0.96, c * 1.0, c * 1.01, clamp(0.35 - streak * 0.07, 0.22, 0.48)];
  });
}

export function makeArchitecturalMaterials() {
  const plaster = surface('plaster', 912);
  const fabric = surface('fabric', 418);
  const tile = surface('tile', 206);
  const timber = surface('wood', 531);
  const stone = surface('stone', 733);
  const brush = brushedMetalMaps(311);
  return {
    plaster: new THREE.MeshStandardMaterial({ ...plaster, color: 0xffffff, roughness: 1.0, normalScale: new THREE.Vector2(0.45, 0.45) }),
    fabric: new THREE.MeshStandardMaterial({ ...fabric, color: 0xfaf7ee, roughness: 1.0, normalScale: new THREE.Vector2(0.6, 0.6), side: THREE.DoubleSide }),
    tile: new THREE.MeshStandardMaterial({ ...tile, color: 0xffffff, roughness: 1.0, normalScale: new THREE.Vector2(0.85, 0.85) }),
    wood: new THREE.MeshStandardMaterial({ ...timber, color: 0xf6ead6, roughness: 1.0, normalScale: new THREE.Vector2(0.75, 0.75) }),
    trim: new THREE.MeshStandardMaterial({ normalMap: plaster.normalMap, roughnessMap: plaster.roughnessMap, color: 0xd3cebd, roughness: 0.86, normalScale: new THREE.Vector2(0.28, 0.28) }),
    stone: new THREE.MeshStandardMaterial({ ...stone, color: 0xd4cfc0, roughness: 1.0, normalScale: new THREE.Vector2(0.9, 0.9) }),
    aluminum: new THREE.MeshStandardMaterial({ normalMap: brush.normalMap, roughnessMap: brush.roughnessMap, color: 0xaab7ba, roughness: 1.0, metalness: 0.84, normalScale: new THREE.Vector2(0.25, 0.25) }),
    charcoal: new THREE.MeshStandardMaterial({ normalMap: brush.normalMap, color: 0x2b3033, roughness: 0.64, metalness: 0.35, normalScale: new THREE.Vector2(0.2, 0.2) }),
    glazing: new THREE.MeshPhysicalMaterial({ color: 0x263a43, roughness: 0.15, metalness: 0.45, clearcoat: 0.85, clearcoatRoughness: 0.1 }),
    warmGlass: new THREE.MeshStandardMaterial({ color: 0x4b4d44, roughness: 0.24, metalness: 0.28, emissive: 0xffc98b, emissiveIntensity: 0 }),
    shutter: new THREE.MeshStandardMaterial({ normalMap: timber.normalMap, roughnessMap: timber.roughnessMap, color: 0x566d66, roughness: 0.96, normalScale: new THREE.Vector2(0.5, 0.5) }),
  };
}
