import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { makeSmokeTexture, makeSmokeDetailTexture } from '../src/world/textures.js';
import { Effects } from '../src/vehicle/effects.js';
import { SURF } from '../src/world/worldgen.js';

function makeVehicleFixture(speed = 18, slip = 0, spinning = 0) {
  const v = {
    root: { id: 42 },
    spec: { style: { wheelW: 0.25, wheelWr: 0.3, wheelR: 0.35, wheelRr: 0.36, WB: 2.65, ro: 0.77 }, wf: 0.45 },
    physics: {
      speed,
      forwardSpeed: speed,
      vel: new THREE.Vector3(0, 0, speed),
      quat: new THREE.Quaternion(),
      cgH: 0.44,
      wheels: [0, 1, 2, 3].map((i) => ({
        contact: true,
        surface: SURF.ROAD,
        point: new THREE.Vector3(i % 2 === 0 ? 0.8 : -0.8, 0, i < 2 ? 1.3 : -1.3),
        x: i % 2 === 0 ? 0.8 : -0.8,
        steer: 0,
        slip,
        spinning,
        locked: 0,
        omega: speed / 0.35,
      })),
    },
  };
  return v;
}

function makeEffectsFixture(detailTex) {
  const scene = new THREE.Scene();
  const world = { hf: { height: () => 0 }, height: () => 0, data: {}, detailTex };
  return { scene, world, effects: new Effects(scene, world) };
}

test('dirt and mud wheels leave bounded granular ruts that stop at gaps', () => {
  const detailTex = new THREE.Texture();
  const { effects } = makeEffectsFixture(detailTex);
  const car = makeVehicleFixture();
  const tracks = effects.soilTracks;
  const [dirt, mud, air, road] = car.physics.wheels;
  dirt.surface = SURF.DIRTROAD;
  mud.surface = SURF.MUD;
  air.surface = SURF.GRAVEL;
  air.contact = false;
  effects.vehicle(car, 1 / 60);
  for (const wheel of car.physics.wheels) wheel.point.z += 0.6;
  effects.vehicle(car, 1 / 60);
  assert.equal(tracks.count, 4);
  assert.equal(tracks.material.uniforms.soilDetail.value, detailTex);
  assert.ok(tracks.position.getY(0) >= 0.05);
  assert.ok(tracks.position.updateRanges.length > 0);
  dirt.contact = false;
  mud.point.z += 25;
  road.point.z += 0.6;
  effects.vehicle(car, 1 / 60);
  assert.equal(tracks.count, 4);
});

test('impact particles respect quality, upload only live particles, and idle after the sparks fade', () => {
  const { effects } = makeEffectsFixture();
  const { sparks } = effects;
  effects.setQuality('low');
  effects.sparksAt(0, 1, 0, 0, 25, 35, 1 / 60, true);
  const lowCount = sparks.emitted;
  assert.ok(lowCount > 0 && lowCount < 30);
  effects.update(1 / 60, 1);
  assert.equal(sparks.iVel.updateRanges[0].count, lowCount * 4);
  assert.ok(sparks.iVel.array[3] > 1, 'impact particles have visible velocity-aligned trails');
  effects.update(1, 1);
  assert.equal(sparks.geo.instanceCount, 0);
  const version = sparks.iPos.version;
  effects.update(1 / 60, 1);
  assert.equal(sparks.iPos.version, version);
  effects.setQuality('high');
  effects.sparksAt(0, 1, 0, 0, 25, 35, 1 / 60, true);
  assert.equal(sparks.emitted - lowCount, 30);
});

test('makeSmokeTexture builds a 4x4 512x512 atlas with distinct tiles and zero-alpha borders', () => {
  const tex = makeSmokeTexture();
  assert.equal(tex.image.width, 512);
  assert.equal(tex.image.height, 512);
  assert.equal(tex.colorSpace, THREE.NoColorSpace);
  const data = tex.image.data;
  assert.equal(data.length, 512 * 512 * 4);

  const tileSums = [];
  for (let ty = 0; ty < 4; ty++) {
    for (let tx = 0; tx < 4; tx++) {
      let sum = 0;
      let maxA = 0;
      for (let py = 0; py < 128; py++) {
        for (let px = 0; px < 128; px++) {
          const idx = ((ty * 128 + py) * 512 + (tx * 128 + px)) * 4;
          const a = data[idx + 3];
          if (px < 4 || px >= 124 || py < 4 || py >= 124) {
            assert.equal(a, 0, `tile (${tx},${ty}) border pixel (${px},${py}) leaked alpha`);
          }
          sum += a;
          if (a > maxA) maxA = a;
        }
      }
      assert.ok(maxA > 180, `tile (${tx},${ty}) peak alpha too dim: ${maxA}`);
      tileSums.push(sum);
    }
  }
  const unique = new Set(tileSums);
  assert.ok(unique.size >= 14, `expected distinct tiles, got ${unique.size}/16 unique alpha sums`);

  const detail = makeSmokeDetailTexture(256);
  assert.equal(detail.image.width, 256);
  assert.equal(detail.image.height, 256);
  assert.equal(detail.wrapS, THREE.RepeatWrapping);
  assert.equal(detail.wrapT, THREE.RepeatWrapping);
});

test('dry asphalt rolling emits no smoke; drifting and stationary burnouts emit backward plumes', () => {
  const { effects } = makeEffectsFixture();
  const v = makeVehicleFixture(20, 0.1, 0);
  for (let i = 0; i < 30; i++) effects.vehicle(v, 1 / 60, 1);
  assert.equal(effects.smoke.emitted, 0);

  // Stationary burnout on rear wheels
  v.physics.speed = 0;
  v.physics.forwardSpeed = 0;
  v.physics.vel.set(0, 0, 0);
  v.physics.wheels[2].slip = 1.0;
  v.physics.wheels[2].spinning = 0.95;
  v.physics.wheels[3].slip = 1.0;
  v.physics.wheels[3].spinning = 0.95;
  for (let i = 0; i < 20; i++) effects.vehicle(v, 1 / 60, 1);
  assert.ok(effects.smoke.emitted > 30);

  const alive = effects.smoke.p.filter((p) => p.alive);
  assert.ok(alive.length > 0);
  // Smoke from spinning forward tyres throws backward (-Z) and rises (+Y)
  assert.ok(alive.every((p) => p.vz < 0 && p.vy > 0));
});

test('high-speed drift interpolates smoke along wheel travel and decelerates growth', (t) => {
  t.mock.method(Math, 'random', () => 0.2);
  const { effects } = makeEffectsFixture();
  const v = makeVehicleFixture(36, 0.95, 0.4);
  for (const wheel of v.physics.wheels.slice(1)) wheel.contact = false;
  effects.vehicle(v, 1 / 60, 1);
  const before = effects.smoke.emitted;

  v.physics.wheels[0].point.z += 2;
  effects.vehicle(v, 1 / 20, 1);
  const spawned = effects.smoke.p.slice(before, effects.smoke.emitted).filter((p) => p.alive);
  assert.ok(spawned.length >= 2);
  const zs = spawned.map((p) => p.z);
  assert.ok(Math.max(...zs) - Math.min(...zs) > 0.2, 'expected interpolated emission span across frame step');

  // Verify growth decelerates instead of growing unboundedly linearly
  const sample = spawned[0];
  const initialGrow = sample.grow;
  for (let i = 0; i < 90; i++) effects.update(1 / 60, 1);
  if (sample.alive) assert.ok(sample.grow < initialGrow * 0.5);
});

test('burnout smoke follows tread direction and slip speed consistently across frame rates', () => {
  const { effects } = makeEffectsFixture();
  const v = makeVehicleFixture(0);
  const wheel = v.physics.wheels[2];
  for (const w of v.physics.wheels) w.contact = w === wheel;
  Object.assign(wheel, { slip: 1, spinning: 1, vLong: 0, vLat: 0, r: 0.36, Fz: 3500, omega: 1 });
  function sample(fps, omega, wet, wheelId) {
    v.root.id = wheelId;
    wheel.omega = omega;
    effects.wet = wet;
    const start = effects.smoke.emitted;
    for (let frame = 0; frame < fps; frame++) effects.vehicle(v, 1 / fps);
    return effects.smoke.p.slice(start, effects.smoke.emitted);
  }
  assert.equal(sample(60, 1, 0, 1).length, 0, 'slow wheel rotation should not produce burnout smoke');
  const forwards = sample(30, 85, 0, 2);
  const reverse = sample(120, -85, 0, 3);
  assert.ok(forwards.length >= 70);
  assert.ok(Math.abs(forwards.length - reverse.length) <= 2);
  assert.ok(forwards.every(p => p.tyreSmoke && p.z < wheel.point.z && p.vz < 0));
  assert.ok(reverse.every(p => p.tyreSmoke && p.z > wheel.point.z && p.vz > 0));
  assert.ok(sample(60, 85, 0.85, 4).length < forwards.length * 0.12);
});

test('wet asphalt reduces tyre smoke and emits road spray; lighting syncs with environment', () => {
  const { effects } = makeEffectsFixture();
  const v = makeVehicleFixture(25, 0.9, 0.3);
  effects.wet = 0.9;
  for (let i = 0; i < 25; i++) effects.vehicle(v, 1 / 60, 1);
  assert.ok(effects.spray.emitted > 5, 'expected wet road spray');

  const env = {
    sun: { position: new THREE.Vector3(10, 40, 20), target: { position: new THREE.Vector3() }, color: new THREE.Color(1, 0.6, 0.3), intensity: 2.5 },
    hemi: { color: new THREE.Color(0.5, 0.6, 0.9), groundColor: new THREE.Color(0.2, 0.18, 0.15), intensity: 0.25 },
    flash: 0.2,
    nightFactor: 0.8,
    lightsOn: true,
  };
  const lamp = { on: true, pos: new THREE.Vector3(0, 0.7, 2), dir: new THREE.Vector3(0, -0.05, 1).normalize() };
  const player = { root: { visible: true, position: new THREE.Vector3(), quaternion: new THREE.Quaternion() }, interior: false, braking: 1, spec: v.spec, physics: v.physics };
  effects.syncEnvironment(env, lamp, player, { wind: 0.5, dark: 0.4 });
  effects.update(1 / 60, 1);

  const u = effects.smoke.material.uniforms;
  assert.equal(u.uHeadOn.value, 1);
  assert.ok(u.uTailOn.value > 0.5);
  assert.ok(u.uSunLight.value.x > u.uSunLight.value.z, 'golden hour sun tint did not carry through');

  // Standalone update without syncEnvironment falls back cleanly
  effects.update(1 / 60, 1.1);
  assert.equal(u.uHeadOn.value, 0);
  assert.equal(u.uTailOn.value, 0);
});

test('long frame and sustained drifting remain within bounded pool budgets and preserve oldest-first order', () => {
  const { effects } = makeEffectsFixture();
  const v = makeVehicleFixture(45, 1.0, 1.0);
  effects.vehicle(v, 10, 1);
  assert.ok(effects.smoke.emitted < 60, `long frame spawned too many particles: ${effects.smoke.emitted}`);

  for (let i = 0; i < 400; i++) {
    for (const w of v.physics.wheels) w.point.z += 0.5;
    effects.vehicle(v, 1 / 60, 1);
    effects.update(1 / 60, 1);
  }
  assert.ok(effects.smoke.count <= effects.smoke.max);
  assert.ok(effects.smoke.geo.instanceCount <= effects.smoke.max);

  // Check oldest-to-newest spawn age ordering in the ring-buffer draw order
  let prevAge = Infinity;
  for (let k = 0; k < effects.smoke.max; k++) {
    const p = effects.smoke.p[(effects.smoke.cursor + k) % effects.smoke.max];
    if (!p.alive) continue;
    assert.ok(prevAge >= p.age - 1e-6, `age inversion at slot ${k}: ${prevAge} < ${p.age}`);
    prevAge = p.age;
  }
});
