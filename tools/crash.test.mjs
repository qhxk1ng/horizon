import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { BodyDents } from '../src/vehicle/crash-visuals.js';
import { VehiclePhysics } from '../src/vehicle/vehiclephysics.js';
import { CAR_BY_ID } from '../src/vehicle/carspecs.js';
import { CollisionWorld, resolveVehiclePair } from '../src/world/colliders.js';
import { SURF } from '../src/world/worldgen.js';
import { TrafficSystem } from '../src/game/traffic.js';
import { Props } from '../src/world/props.js';
import { SceneryDebris } from '../src/world/scenery-debris.js';

const DT = 1 / 120;
const forwardNormal = new THREE.Vector3(0, 0, -1);
const flat = { height: () => 0, surfaceAt: () => SURF.ROAD };

function step(car, ticks) {
  for (let i = 0; i < ticks; i++) car.step(DT);
}

function spawn(t, world = flat) {
  const car = new VehiclePhysics(CAR_BY_ID.gt, world);
  t.after(() => car.dispose());
  car.reset(0, 0, 0);
  step(car, 120);
  return car;
}

test('fence rails stop slow nudges, then break into independent pieces on a hard hit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const collision = new CollisionWorld();
  const group = new THREE.Group();
  const props = Object.assign(Object.create(Props.prototype), {
    group, game: { collision }, chunks: [], smashables: [], archMaterials: { wood: new THREE.MeshStandardMaterial() },
    debris: new SceneryDebris(group, flat.height),
  });
  props.buildFences([0, 0, 0, 0]);
  let hitCount = 0;
  collision.onSmash = (obj, phys, speed) => { hitCount++; obj.onSmash(obj, phys, speed); };
  const car = spawn(t);
  const fence = collision.smash[0];
  car.quat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
  car.pos.x = -2.48;
  car.pos.z = -2.3;
  car.vel.set(1, 0, 0);
  collision.resolveVehicle(car);
  assert.equal(hitCount, 0);
  assert.ok(fence.alive);
  assert.ok(car.vel.x < 1);

  car.pos.x = -2.48;
  car.vel.set(12, 0, 0);
  collision.resolveVehicle(car);
  assert.equal(hitCount, 1);
  assert.equal(fence.alive, false);
  assert.equal(props.debris.items.length, 3);
  const [post, lowerRail, upperRail] = props.debris.items;
  assert.notEqual(lowerRail.mesh.geometry, upperRail.mesh.geometry);
  const origin = post.pos.clone();
  for (let i = 0; i < 240; i++) props.debris.update(1 / 60);
  assert.ok(post.pos.distanceTo(origin) > 0.5);
  assert.ok(props.debris.items.every(piece => piece.pos.y >= 0 && piece.resting));
  assert.ok([lowerRail, upperRail].every(piece => piece.pos.y < 0.12 && !piece.settling));
  collision.resolveVehicle(car);
  assert.equal(hitCount, 1);
  t.mock.timers.tick(90000);
  assert.ok(fence.alive);
});

test('dents are local, leave shared geometry intact, and restore all model LODs on repair', () => {
  const geometry = new THREE.BoxGeometry(2, 1, 4, 10, 6, 16);
  const material = new THREE.MeshStandardMaterial();
  const mesh = new THREE.Mesh(geometry, material);
  const low = new THREE.Mesh(geometry, material);
  low.visible = false;
  const unaffected = new THREE.Mesh(geometry, material);
  const root = new THREE.Group();
  root.add(mesh, low);
  const visuals = new BodyDents(root, [mesh, low]);
  try {
    const original = geometry.attributes.position;
    const dents = [{ point: new THREE.Vector3(0, 0, 2), inward: forwardNormal, radius: 0.85, depth: 0.25 }];
    const budget = { vertices: original.count - 1 };
    visuals.sync(dents, budget);
    assert.equal(budget.vertices, 0);
    assert.equal(mesh.geometry, geometry, 'keep rendering the previous panel while a dent is in progress');
    visuals.sync(dents, { vertices: 1 });
    assert.notEqual(mesh.geometry, geometry);
    assert.equal(low.geometry, geometry);
    const damaged = mesh.geometry.attributes.position;
    let moved = 0;
    for (let i = 0; i < original.count; i++) {
      if (original.getZ(i) < 1) assert.equal(damaged.getZ(i), original.getZ(i));
      if (damaged.getZ(i) < original.getZ(i) - 0.05) moved++;
    }
    assert.ok(moved > 5);
    assert.equal(unaffected.geometry, geometry);
    mesh.visible = false;
    low.visible = true;
    visuals.sync(dents);
    assert.notEqual(low.geometry, geometry);
    assert.deepEqual(low.geometry.attributes.position.array, damaged.array);
    const previous = damaged.array.slice();
    low.visible = false;
    mesh.visible = true;
    const revised = [{ ...dents[0], depth: 0.4 }];
    visuals.sync(revised, { vertices: original.count - 1 });
    assert.deepEqual(damaged.array, previous, 'keep the existing dent intact until the next dent is complete');
    visuals.sync(revised, { vertices: 1 });
    assert.ok(damaged.array.some((value, i) => value < previous[i] - 0.08));
    visuals.sync([]);
    assert.equal(mesh.geometry, geometry);
    assert.equal(low.geometry, geometry);
  } finally {
    visuals.dispose();
    geometry.dispose();
    material.dispose();
  }
});

test('traffic wrecks interpolate their pose and build body detail as it becomes visible', (t) => {
  const geometry = new THREE.BoxGeometry(2, 1, 4, 10, 6, 16);
  const material = new THREE.MeshStandardMaterial();
  const traffic = Object.assign(Object.create(TrafficSystem.prototype), {
    group: new THREE.Group(),
    styles: [{ tiers: Array.from({ length: 3 }, () => [{ geometry, material, isPaint: true }]) }],
  });
  const car = {
    color: '#ff7700', styleIdx: 0,
    prevWreckPos: new THREE.Vector3(8, 1, 0), prevWreckQuat: new THREE.Quaternion(),
    phys: {
      cgModel: new THREE.Vector3(), pos: new THREE.Vector3(12, 1, 0), quat: new THREE.Quaternion(),
      dents: [{ point: new THREE.Vector3(0, 0, 2), inward: forwardNormal, radius: 0.85, depth: 0.25 }],
      crashParts: { items: [] }, dispose() {},
    },
  };
  t.after(() => {
    traffic.disposeWreck(car);
    material.dispose();
    geometry.dispose();
  });
  traffic.syncWreck(car, 0, 0.25);
  const visual = car.wreckModel;
  assert.equal(visual.root.position.x, 9);
  assert.equal(visual.tiers.length, 1);
  assert.equal(visual.tiers[0].dents.panels.size, 1);
  traffic.syncWreck(car, 2, 0.75);
  assert.equal(visual.root.position.x, 11);
  assert.equal(visual.tiers[0].group.visible, false);
  assert.equal(visual.tiers[1], undefined);
  assert.equal(visual.tiers[2].dents.panels.size, 1);
});

test('an offset high-speed impact spins the real chassis, dents the bumper and sheds physical trim', (t) => {
  const scenery = new CollisionWorld();
  scenery.addBox(0.62, 13, 0.42, 0.3, 0, 0.6, 3);
  const car = spawn(t, { ...flat, vehicleScenery: scenery });
  car.vel.z = 44;
  for (const wheel of car.wheels) wheel.omega = 44 / wheel.r;

  for (let i = 0; i < 90 && !car.crashTime; i++) car.step(DT);
  assert.ok(car.crashTime > 0);
  assert.ok(Math.abs(car.angVel.y) > 1);
  assert.ok(Math.hypot(car.angVel.x, car.angVel.z) > 1);
  assert.ok(car.damage.front > 0.3);
  assert.ok(car.dents[0].point.x > 0.2 && car.dents[0].point.z > 1);
  assert.ok(car.lastImpact < 58);
  assert.ok(car.crashParts.items.length >= 2);
  const part = car.crashParts.items[0].body;
  const initialY = part.translation().y;
  const initialRotation = part.rotation();
  step(car, 60);
  assert.ok(Math.abs(part.translation().y - initialY) > 0.02);
  assert.notDeepEqual(part.rotation(), initialRotation);
  car.repair();
  assert.equal(car.crashParts.items.length, 0);
  assert.equal(car.dents.length, 0);
  assert.deepEqual(car.damage, { front: 0, rear: 0, left: 0, right: 0 });
});

test('damage modes preserve physical contacts and rewind records do not mutate', (t) => {
  const car = spawn(t);
  const point = car.pos.clone().add(new THREE.Vector3(0, 0.2, 2));
  car.damageMode = 'off';
  car.addDamage(point, 20, forwardNormal);
  assert.equal(car.dents.length, 0);
  assert.equal(car.crashParts.items.length, 0);

  car.damageMode = 'cosmetic';
  car.addDamage(point, 9, forwardNormal);
  const earlier = car.dents;
  const depth = earlier[0].depth;
  car.addDamage(point, 12, forwardNormal);
  assert.equal(earlier[0].depth, depth);
  assert.ok(car.dents[0].depth > depth);
  assert.equal(car.damagePower, 1);
  car.damageMode = 'simulation';
  car.addDamage(point, 26, forwardNormal);
  assert.ok(car.damagePower < 1);
  car.reset(0, 0, 0);
  assert.ok(car.dents.length > 0);
  assert.equal(car.crashTime, 0);
  assert.equal(car.crashParts.items.length, 0);
});

test('a struck traffic car can join the same impact and takes equal and opposite momentum', (t) => {
  const player = spawn(t);
  const traffic = spawn(t);
  traffic.pos.set(0.65, player.pos.y, 0);
  player.pos.z = -3.9;
  player.vel.z = 21;
  player.gear = 4;
  const momentum = player.vel.clone().multiplyScalar(player.mass).addScaledVector(traffic.vel, traffic.mass);
  let promoted = false;
  const hit = resolveVehiclePair(player, traffic, true, (speed) => {
    assert.ok(speed >= 5);
    promoted = true;
    return traffic;
  });
  assert.ok(hit > 5 && promoted);
  assert.ok(player.shiftHold > 0);
  assert.equal(player.gear, 4);
  assert.ok(traffic.vel.z > 3 && player.vel.z < 19);
  assert.ok(traffic.angVel.length() > 0.4);
  const total = player.vel.clone().multiplyScalar(player.mass).addScaledVector(traffic.vel, traffic.mass);
  assert.ok(total.distanceTo(momentum) < 0.02);
  assert.ok(player.dents.length && traffic.dents.length);
});

test('a car landing on another car does not push the lower chassis through the road', (t) => {
  const slope = { ...flat, height: (x, z) => 10 + 0.12 * x + 0.025 * z };
  const lower = spawn(t, slope);
  const upper = spawn(t, slope);
  upper.pos.copy(lower.pos).add(new THREE.Vector3(0, 0.24, 0.12));
  upper.vel.set(0, -22, 0);
  const before = lower.pos.y;
  assert.ok(resolveVehiclePair(lower, upper) > 12);
  assert.equal(lower.pos.y, before);
  assert.ok(lower.vel.y < -4, 'the chassis should still take the vertical impulse');
  for (let i = 0; i < 180; i++) {
    lower.step(DT);
    upper.step(DT);
    resolveVehiclePair(lower, upper);
    assert.ok(lower.pos.y > slope.height(lower.pos.x, lower.pos.z) - 0.15);
  }
});

test('a chassis already beneath sloped terrain recovers with its momentum and dents', (t) => {
  const slope = {
    ...flat,
    height: (x, z) => 10 + 0.12 * x,
    sample(x, z, normal) {
      normal.set(-0.12, 1, 0).normalize();
      return this.height(x, z);
    },
  };
  const car = spawn(t, slope);
  car.addDamage(car.pos.clone().add(new THREE.Vector3(0, 0.2, 2)), 9, forwardNormal);
  const dents = car.dents;
  car.pos.y = 8;
  car.vel.set(1, -9, 3);
  car.step(DT);
  assert.ok(car.pos.y > slope.height(car.pos.x, car.pos.z));
  assert.ok(car.vel.z > 2.8);
  assert.ok(car.vel.y >= 0.12 * car.vel.x - 1e-5);
  assert.equal(car.dents, dents);
  step(car, 120);
  assert.ok(car.pos.y > slope.height(car.pos.x, car.pos.z));
});
