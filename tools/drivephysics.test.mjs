import assert from 'node:assert/strict';
import test from 'node:test';
import { PhysicsVehicle, PHYSICS_TICK_SECONDS } from 'drive-physics-lab/core';
import { PHYSICS_HZ } from '../src/config.js';
import { CAR_BY_ID } from '../src/vehicle/carspecs.js';
import { ASSISTS_OFF, VehiclePhysics } from '../src/vehicle/vehiclephysics.js';
import { CollisionWorld } from '../src/world/colliders.js';
import { SURF } from '../src/world/worldgen.js';

const dt = 1 / PHYSICS_HZ;
const spec = CAR_BY_ID.gt;
const flat = { height: () => 10, surfaceAt: () => SURF.ROAD };

function step(p, count) {
  for (let i = 0; i < count; i++) p.step(dt);
}

function spawn(t, terrain = flat, vehicle = spec) {
  const p = new VehiclePhysics(vehicle, terrain);
  t.after(() => p.dispose());
  p.reset(0, 0, 0);
  step(p, PHYSICS_HZ);
  return p;
}

for (const [drive, driven] of Object.entries({
  RWD: [false, false, true, true],
  FWD: [true, true, false, false],
  AWD: [true, true, true, true],
})) {
  test(`${drive} applies native drive torque at the expected wheels in both directions`, (t) => {
    const p = spawn(t, flat, { ...spec, drive, frontSplit: 0.6 });
    assert.ok(p.native instanceof PhysicsVehicle);
    p.autoGear = false;
    p.setAssists(ASSISTS_OFF);
    for (const gear of [1, -1]) {
      p.reset(0, 0, 0, 25);
      p.input.throttle = 1;
      p.gear = gear;
      step(p, 24);
      assert.equal(p.grounded, 0);
      assert.deepEqual(p.wheels.map((w) => gear * w.omega > 1), driven);
    }
    if (drive === 'AWD') assert.deepEqual(p.native.dynamics.driveShares, [0.3, 0.3, 0.2, 0.2]);
  });
}

test('acceleration, gear selection, braking and reset use the SDK chassis and telemetry', (t) => {
  const p = spawn(t);
  p.input.throttle = 1;
  step(p, PHYSICS_HZ * 6);
  assert.ok(p.forwardSpeed > 100 / 3.6);
  assert.ok(p.gear > 1);
  assert.ok(p.rpm > spec.idle && p.rpm <= spec.redline * 1.02);
  const gear = p.gear;
  p.autoGear = false;
  p.input.shiftDown = true;
  step(p, 3);
  assert.equal(p.gear, gear - 1);
  assert.equal(p.justShifted, -1);
  p.input.throttle = 0;
  p.input.brake = 1;
  step(p, PHYSICS_HZ * 5);
  assert.ok(p.speed < 0.5);
  p.reset(20, 52, Math.PI / 2);
  p.input.brake = 0;
  step(p, 120);
  assert.ok(Math.hypot(p.pos.x - 20, p.pos.z - 52) < 0.05);
  assert.ok(Math.abs(p.heading - Math.PI / 2) < 0.01);
  assert.equal(p.grounded, 4);
  assert.equal(p.gear, 1);
});

test('the SDK hits a thin building at highway speed without tunnelling through it', (t) => {
  const scenery = new CollisionWorld();
  scenery.addBox(0, 24, 6, 0.11, 0, 9, 18, 'building');
  const p = spawn(t, { ...flat, vehicleScenery: scenery });
  p.vel.z = 66;
  for (const w of p.wheels) w.omega = p.vel.z / w.r;
  step(p, 85);
  assert.ok(p.pos.z < 24, `chassis passed the building at z=${p.pos.z.toFixed(2)}`);
  assert.ok(p.lastImpact > 3);
  assert.ok(p.vel.z < 10);
});

test('a highway-speed collision holds the gear and recovers to first without a burst of rev matches', (t) => {
  const scenery = new CollisionWorld();
  scenery.addBox(0, 24, 6, 0.35, 0, 5, 18, 'wall');
  const p = spawn(t, { ...flat, vehicleScenery: scenery });
  p.damageMode = 'off';
  p.gear = 6;
  p.vel.z = 66;
  for (const w of p.wheels) w.omega = p.vel.z / w.r;
  for (let i = 0; i < 90 && !p.shiftHold; i++) p.step(dt);
  assert.ok(p.shiftHold >= 0.26);
  assert.equal(p.gear, 6);
  const downshifts = [];
  for (let i = 0; i < 300; i++) {
    const prevGear = p.gear;
    p.step(dt);
    if (p.shiftHold > 0) assert.equal(p.gear, 6);
    if (p.gear !== prevGear) downshifts.push([p.gear, p.shiftSound, p.shiftMatchRpm]);
  }
  assert.deepEqual(downshifts, [[1, 0, 0]]);
  p.input.throttle = 0.5;
  step(p, 90);
  assert.ok(p.rpm > spec.idle);
});

test('automatic downshifts use road speed even with locked drive wheels', (t) => {
  const p = spawn(t);
  p.gear = 6;
  p.speed = p.forwardSpeed = 66;
  for (const wheel of p.native.dynamics.wheels) wheel.omega = 0;
  p._automaticShift();
  assert.equal(p.gear, 6);
  p.speed = p.forwardSpeed = 28;
  p._automaticShift();
  assert.ok(p.gear < 6 && p.gear > 1);
  assert.equal(p.shiftSound, -1);
  assert.ok(p.shiftMatchRpm > spec.idle * 2 && p.shiftMatchRpm < spec.redline);
});

test('automatic gear changes stay quiet while coasting after an impact', (t) => {
  const p = spawn(t);
  p.gear = 6;
  p.damageMode = 'off';
  p.addDamage(p.pos, 30);
  p.shiftHold = 0;
  for (const speed of [30, 23, 8]) {
    p.speed = p.forwardSpeed = speed;
    p.shiftTimer = 0;
    const previousGear = p.gear;
    p._automaticShift();
    assert.ok(p.gear < previousGear);
    assert.equal(p.shiftSound, 0);
    assert.equal(p.shiftMatchRpm, 0);
  }
  assert.equal(p.gear, 1);
  p.shiftTimer = 0;
  p.throttleOut = 0.5;
  p._automaticShift();
  assert.equal(p.recoverGear, false);
});

test('light accelerator input stops reverse and pulls away uphill in automatic mode', (t) => {
  const p = spawn(t, { ...flat, height: (x, z) => 10 + z * 0.13 });
  p.input.brake = 1;
  step(p, PHYSICS_HZ);
  assert.equal(p.gear, -1);
  assert.ok(p.forwardSpeed < -0.5);
  p.input.brake = 0;
  p.input.throttle = 0.25;
  step(p, PHYSICS_HZ * 4);
  assert.equal(p.gear, 1);
  assert.ok(p.forwardSpeed > 1 && p.pos.z > 2);
});

test('raised pavement and slopes are drivable and wheel travel remains independent', (t) => {
  const scenery = new CollisionWorld();
  scenery.addDriveSurface(new Float32Array([
    0.25, 10.16, -7, 0.25, 10.16, 12, 4, 10.16, -7,
    4, 10.16, -7, 0.25, 10.16, 12, 4, 10.16, 12,
  ]));
  const p = spawn(t, { ...flat, vehicleScenery: scenery });
  assert.equal(p.grounded, 4);
  assert.ok(p.wheels[0].point.y - p.wheels[1].point.y > 0.10);
  assert.ok(Math.abs(p.wheels[0].compression - p.wheels[1].compression) > 0.003);
  assert.ok(p.native.tuning.frontAntiRoll > 0 && p.native.tuning.rearAntiRoll > 0);
  const grade = { ...flat, height: (x, z) => 10 + Math.min(3, Math.max(0, (z - 5) * 0.14)) };
  const uphill = spawn(t, grade);
  uphill.input.throttle = 0.55;
  step(uphill, PHYSICS_HZ * 4);
  assert.ok(uphill.pos.z > 27 && uphill.pos.y > 13, `failed to climb grade at z=${uphill.pos.z}, y=${uphill.pos.y}`);
});

test('a ramp unloads the wheels, then the SDK lands and recovers on streamed terrain', (t) => {
  const jump = { ...flat, height: (x, z) => 10 + (z >= 8 && z < 23 ? Math.min((z - 8) * 0.16, 1.8) : 0) };
  const p = spawn(t, jump);
  p.vel.z = 26;
  for (const w of p.wheels) w.omega = p.vel.z / w.r;
  let airborne = 0;
  for (let i = 0; i < PHYSICS_HZ * 3; i++) {
    p.step(dt);
    airborne = Math.max(airborne, p.airTime);
  }
  assert.ok(airborne > 0.15, `only ${airborne.toFixed(2)} s airborne`);
  assert.ok(p.grounded >= 3 && p.pos.y > 10, `did not recover at y=${p.pos.y}`);
});

test('30, 60 and 120 FPS deliver the same result with fixed SDK steps and interpolated poses', (t) => {
  assert.equal(dt, PHYSICS_TICK_SECONDS);
  function drive(fps) {
    const p = spawn(t);
    let tick = 0;
    let accumulator = 0;
    let renderX = 0;
    for (let frame = 0; frame < fps * 4; frame++) {
      accumulator += 1 / fps;
      let previousX = p.pos.x;
      while (accumulator + 1e-10 >= dt) {
        previousX = p.pos.x;
        p.input.throttle = tick < 400 ? 0.8 : 0;
        p.input.steer = tick > 190 ? 0.25 : 0;
        p.input.brake = tick >= 400 ? 0.6 : 0;
        p.step(dt);
        accumulator -= dt;
        tick++;
      }
      renderX = previousX + (p.pos.x - previousX) * (accumulator / dt);
    }
    assert.equal(tick, PHYSICS_HZ * 4);
    assert.ok(Number.isFinite(renderX));
    return [...p.pos, ...p.vel, p.rpm, p.gear];
  }
  assert.deepEqual(drive(30), drive(60));
  assert.deepEqual(drive(120), drive(60));
});
