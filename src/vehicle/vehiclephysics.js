// Horizon's vehicle interface backed by the official DrivePhysicsLab SDK.
import * as THREE from 'three';
import { PhysicsVehicle } from './drivephysics-engine.js';
import { WORLD } from '../config.js';
import { clamp } from '../core/math.js';
import { GROUND, SURFACE_INFO, tireSurfaceGrip, weatherGrip } from '../world/surfaces.js';
import { SURF } from '../world/worldgen.js';
import { drivePhysicsConfig, HorizonDriveDynamics } from './drivephysics-config.js';
import { DrivePhysicsWorld } from './drivephysics-world.js';
import { CHASSIS_GROUPS, CrashParts } from './crash-parts.js';

const G = 9.81;
const UP = new THREE.Vector3(0, 1, 0);
const MODEL_TO_SDK = new THREE.Quaternion(0, 1, 0, 0);
const _fwd = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _tmp2 = new THREE.Vector3();
const _qInv = new THREE.Quaternion();
const _sdkQ = new THREE.Quaternion();
const _cp = new THREE.Vector3();
const _force = new THREE.Vector3();
const _torque = new THREE.Vector3();
const _damagePoint = new THREE.Vector3();
const _damageNormal = new THREE.Vector3();
const _contactPoint = new THREE.Vector3();
const _contactNormal = new THREE.Vector3();
const _closing = new THREE.Vector3();
const MAX_DENTS = 8;

export const ASSISTS_FULL = { steering: 'full', stability: true, abs: true, tc: true };
export const ASSISTS_OFF = { steering: 'off', stability: false, abs: false, tc: false };

class HorizonPhysicsVehicle extends PhysicsVehicle {
  prepareStep(dt, input) {
    const prepared = super.prepareStep(dt, input);
    if (input.rackResponse > 0) {
      const remaining = input.turn - this.steeringInput;
      const centering = remaining * this.steeringInput < 0;
      // Add rate only to the SDK's remaining travel, retaining its lock limit
      // and progressive input curve. Small corrections reach the tyres faster.
      const extraRate = centering ? 3.5 : 2.1 * (1 - clamp(Math.abs(this.steeringInput), 0, 1));
      const travel = input.rackResponse * extraRate * dt;
      this.steeringInput += clamp(remaining, -travel, travel);
      this.steer = this.steeringAngle(Math.sign(this.steeringInput) * Math.abs(this.steeringInput) ** 1.2);
    }
    return prepared;
  }

  reset(spawn) {
    // The SDK's resetState is the non-stepping reset used by its managed world.
    // Horizon settles the car through its fixed clock after streaming the ground.
    this.resetState(spawn);
  }
}

export class VehiclePhysics {
  constructor(spec, world) {
    this.spec = spec;
    this.world = world;
    const st = spec.style;
    const m = spec.mass;
    this.mass = m;

    const L = st.L;
    const W = st.W;
    const H = st.H;
    const sill = st.sill;
    this.invI = new THREE.Vector3();

    this.pos = new THREE.Vector3();
    this.quat = new THREE.Quaternion();
    this.vel = new THREE.Vector3();
    this.angVel = new THREE.Vector3();
    this.force = new THREE.Vector3();

    const wf = spec.wf;
    const a = st.WB * (1 - wf);
    const b = st.WB * wf;
    this.cgModel = new THREE.Vector3(0, spec.cgH, b - st.WB / 2);
    this.cgH = spec.cgH;
    const travel = spec.travel ?? 0.2;
    const freq = spec.susp ?? 1.9;
    const suspension = spec.suspension ?? {};
    const wheels = [];
    const defs = [
      { x: st.trackF / 2, z: a, r: st.wheelR, front: true },
      { x: -st.trackF / 2, z: a, r: st.wheelR, front: true },
      { x: st.trackR / 2, z: -b, r: st.wheelRr ?? st.wheelR, front: false },
      { x: -st.trackR / 2, z: -b, r: st.wheelRr ?? st.wheelR, front: false },
    ];
    for (const d of defs) {
      const corner = m * (d.front ? wf : 1 - wf) * 0.5;
      const w0 = 2 * Math.PI * freq;
      const k = (d.front ? suspension.frontSpring : suspension.rearSpring) ?? corner * w0 * w0;
      const c = 2 * 0.36 * Math.sqrt(k * corner);
      const x0 = (corner * G) / k;
      const rest = travel;
      const mountY = -spec.cgH + d.r + (rest - x0);
      wheels.push({
        ...d,
        local: new THREE.Vector3(d.x, mountY, d.z),
        rest,
        k,
        cBump: suspension.compression ?? c,
        cReb: suspension.rebound ?? c * 1.35,
        compression: x0,
        prevCompression: x0,
        contact: false,
        point: new THREE.Vector3(),
        normal: new THREE.Vector3(0, 1, 0),
        Fz: 0,
        slip: 0,
        slipAngle: 0,
        spinning: 0,
        locked: 0,
        omega: 0,
        angle: 0,
        steer: 0,
        surface: 8,
        surfTimer: 0,
        driven: spec.drive === 'AWD' || (spec.drive === 'RWD' && !d.front) || (spec.drive === 'FWD' && d.front),
        suspLen: rest - x0,
        longSlip: 0,
        vLong: 0,
        vLat: 0,
      });
    }
    this.wheels = wheels;
    this.arb = [suspension.frontAntiRoll ?? wheels[0].k * 0.7, suspension.rearAntiRoll ?? wheels[2].k * 0.45];

    this.rpm = spec.idle || 0;
    this.gear = 1;
    this.shiftTimer = 0;
    this.shiftHold = 0;
    this.recoverGear = false;
    this.shiftSound = 0;
    this.shiftMatchRpm = 0;
    this.boost = 0;
    this.throttleOut = 0;
    this.revLimiter = 0;
    this.redline = spec.redline;
    this.maxRpm = spec.redline * 1.02;
    this.autoGear = true;

    this.input = { throttle: 0, brake: 0, steer: 0, handbrake: 0, shiftUp: false, shiftDown: false };
    this.steerAngle = 0;
    this.assists = { ...ASSISTS_FULL };
    this.aid = { esc: 0, tcs: 0, abs: 0 };

    this.speed = 0;
    this.forwardSpeed = 0;
    this.airTime = 0;
    this.grounded = 0;
    this.slipAngleBody = 0;
    this.lastImpact = 0;
    this.upsideTimer = 0;
    this.bottomOut = 0;
    this.gripMul = 1;
    this.snowGrip = 1;
    this.lateralAcceleration = G * spec.grip;
    this.powerMul = 1;
    this.frozen = false;
    this.onRoad = true;
    this.offroadFactor = 0;
    this.kerbFactor = 0;
    this.water = { depth: 0, submerged: 0, wheelsWet: 0, floatTime: 0, flood: 0, stalled: false };
    this.damage = { front: 0, rear: 0, left: 0, right: 0 };
    this.dents = [];
    this.crashTime = 0;
    this.impactCooldown = 0;
    this.damageMode = 'cosmetic';
    this.damagePower = 1;
    this.damagePull = 0;
    this.lastDamage = 0;
    this.scrape = 0;
    this.scrapePoint = new THREE.Vector3();
    this.impactPoint = new THREE.Vector3();
    this.seaLevel = WORLD.seaLevel;

    const yLow = -spec.cgH + st.sill + 0.05;
    const zc = -this.cgModel.z;

    this.hullCols = [];
    for (const cz of [-1, 0, 1]) {
      for (const cx of [-1, 1]) this.hullCols.push(new THREE.Vector3(cx * W * 0.25, yLow - 0.05, zc + cz * L * 0.3));
    }
    this.hullColH = st.H - st.sill;
    this.hullColA = (L * W) / 6;
    this.halfExtents = new THREE.Vector3(W / 2, (st.H - st.sill) / 2, L / 2);
    this.boxCenterLocal = new THREE.Vector3(0, -spec.cgH + (st.H + st.sill) / 2, zc);

    const { geometry, tuning } = drivePhysicsConfig(spec, wheels, this.boxCenterLocal, this.halfExtents, this.arb);
    this.scenePhysics = new DrivePhysicsWorld(world);
    const dynamics = new HorizonDriveDynamics(geometry, this);
    this.native = new HorizonPhysicsVehicle(this.scenePhysics.world, { x: 0, y: 0, z: 0 }, { dynamics, tuning });
    for (const collider of [...this.native.colliders, ...this.native.tyres]) collider.setCollisionGroups(CHASSIS_GROUPS);
    this.crashParts = new CrashParts(this.scenePhysics.world);
    this.nativeScenery = world.vehicleScenery;
    this.invI.set(1 / dynamics.inertia.x, 1 / dynamics.inertia.y, 1 / dynamics.inertia.z);
    this._controls = {};
    this._sentPos = new THREE.Vector3(Infinity, Infinity, Infinity);
    this._sentQuat = new THREE.Quaternion();
    this._sentVel = new THREE.Vector3();
    this._sentAngular = new THREE.Vector3();
    this._sentWheels = new Float64Array(8);
    this.driveDirection = 1;
    this.reverseTimer = 0;
    this.justShifted = 0;
  }

  get heading() {
    _fwd.set(0, 0, 1).applyQuaternion(this.quat);
    return Math.atan2(_fwd.x, _fwd.z);
  }

  applyInvInertia(v, out) {
    out.copy(v).applyQuaternion(_qInv.copy(this.quat).invert());
    out.multiply(this.invI);
    return out.applyQuaternion(this.quat);
  }

  applyImpulse(J, point) {
    this._pushState();
    const body = this.native.chassis;
    body.applyImpulseAtPoint(J, point, true);
    this.vel.copy(body.linvel());
    this.angVel.copy(body.angvel());
    this._sentVel.copy(this.vel);
    this._sentAngular.copy(this.angVel);
  }

  invMassAt(p, n) {
    _tmp.subVectors(p, this.pos).cross(n);
    this.applyInvInertia(_tmp, _tmp2);
    _tmp.subVectors(p, this.pos);
    _tmp2.cross(_tmp);
    return 1 / this.mass + Math.max(0, _tmp2.dot(n));
  }

  noteScrape(p, vt) {
    if (vt > this.scrape) {
      this.scrape = vt;
      this.scrapePoint.copy(p);
    }
    if (this.damageMode !== 'off') this.hurt(p, vt * 0.0001);
  }

  addDamage(point, speed, normal = null) {
    this.impactPoint.copy(point);
    if (speed > 8) {
      // Impact speeds and wheel speeds can disagree until the car settles.
      // Hold the automatic gear even when cosmetic damage is disabled.
      this.shiftHold = Math.max(this.shiftHold, clamp(0.26 + (speed - 8) * 0.016, 0.26, 0.76));
      this.recoverGear = true;
      this.shiftSound = this.shiftMatchRpm = 0;
    }
    if (this.damageMode === 'off' || speed < 3.5) return;
    this.hurt(point, (speed - 3.5) ** 2 * 0.0015);

    const inverse = _qInv.copy(this.quat).invert();
    _damagePoint.subVectors(point, this.pos).applyQuaternion(inverse);
    const inward = _damageNormal.subVectors(this.boxCenterLocal, _damagePoint).normalize();
    if (normal && normal.lengthSq() > 0.01) {
      const measured = _tmp2.copy(normal).applyQuaternion(inverse).normalize();
      if (measured.dot(inward) < 0) measured.negate();
      if (measured.dot(inward) > 0.15) inward.copy(measured);
    }
    if (!inward.lengthSq()) inward.set(0, 0, -1);

    const nearby = this.dents.findIndex(dent => dent.point.distanceToSquared(_damagePoint) < 0.24 ** 2 &&
      dent.inward.dot(inward) > 0.7);
    const old = this.dents[nearby];
    const dent = {
      point: old?.point ?? _damagePoint.clone(),
      inward: old?.inward ?? inward.clone(),
      radius: Math.max(old?.radius ?? 0, clamp(0.39 + speed * 0.032, 0.52, 1.25)),
      depth: clamp((old?.depth ?? 0) + (speed - 3.5) * 0.022, 0.022, 0.42),
    };
    // Replace records so older rewind frames retain their original damage.
    this.dents = this.dents.filter((_, index) => index !== nearby).slice(1 - MAX_DENTS);
    this.dents.push(dent);

    if (speed >= 10.5) {
      const freshCrash = this.crashTime <= 0.05;
      this.crashTime = Math.max(this.crashTime, clamp(0.36 + (speed - 10.5) * 0.028, 0.36, 1.1));
      if (freshCrash && speed >= 15) {
        inward.applyQuaternion(this.quat);
        this.crashParts.shed(point, inward, this.native.chassis, speed);
      }
    }
  }

  hurt(p, amount) {
    _tmp.subVectors(p, this.pos).applyQuaternion(_qInv.copy(this.quat).invert());
    const he = this.halfExtents;
    const fz = (_tmp.z - this.boxCenterLocal.z) / he.z;
    const fx = _tmp.x / he.x;
    const d = this.damage;
    const zone = Math.abs(fz) * 1.15 > Math.abs(fx) ? (fz > 0 ? 'front' : 'rear') : fx > 0 ? 'left' : 'right';
    d[zone] = Math.min(1, d[zone] + amount);
    this.lastDamage += amount;
    this.updateDamageEffects();
  }

  updateDamageEffects() {
    const d = this.damage;
    if (this.damageMode !== 'simulation') {
      this.damagePower = 1;
      this.damagePull = 0;
      return;
    }
    const worst = Math.max(d.front, d.rear);
    const k = Math.min(1, Math.max(0, (worst - 0.35) / 0.65));
    this.damagePower = 1 - 0.22 * k * k * (3 - 2 * k);
    this.damagePull = 0.035 * (d.right - d.left) * (0.4 + 0.6 * d.front);
  }

  repair() {
    const d = this.damage;
    d.front = d.rear = d.left = d.right = 0;
    this.dents = [];
    this.crashTime = 0;
    this.crashParts.clear();
    this.updateDamageEffects();
  }

  setAssists(a) {
    Object.assign(this.assists, a);
  }
  get tractionControl() {
    return this.assists.tc;
  }
  set tractionControl(v) {
    this.assists.tc = !!v;
  }
  get abs() {
    return this.assists.abs;
  }
  set abs(v) {
    this.assists.abs = !!v;
  }

  gearRatio(gear = this.gear) {
    const ratio = gear < 0 ? -this.spec.ratios[0] * 1.1 : (this.spec.ratios[gear - 1] ?? 0);
    return ratio * this.spec.finalDrive;
  }

  reset(x, z, heading, y = null) {
    const ground = y ?? this.world.height(x, z);
    this.pos.set(x, ground + this.cgH + 0.15, z);
    this.quat.setFromAxisAngle(UP, heading);
    this.vel.set(0, 0, 0);
    this.angVel.set(0, 0, 0);
    this.native.reset({ x, y: ground, z, yaw: heading + Math.PI });
    this.crashTime = this.impactCooldown = 0;
    this.crashParts.clear();
    this._sentPos.x = Infinity;
    for (const w of this.wheels) {
      const sag = this.mass * G * (w.front ? this.spec.wf : 1 - this.spec.wf) / (2 * w.k);
      w.compression = w.prevCompression = sag;
      w.suspLen = w.rest - sag;
      w.omega = w.angle = w.steer = w.longSlip = w.slip = w.slipAngle = w.Fz = 0;
      w.vLong = w.vLat = w.spinning = w.locked = w.surfTimer = 0;
      w.contact = false;
    }
    this._sentWheels.fill(0);
    this.rpm = this.spec.idle;
    this.gear = this.driveDirection = 1;
    this.reverseTimer = this.shiftTimer = this.justShifted = this.shiftHold = this.shiftSound = this.shiftMatchRpm = 0;
    this.recoverGear = false;
    this.boost = this.throttleOut = this.revLimiter = this.steerAngle = 0;
    this.speed = this.forwardSpeed = this.grounded = this.airTime = this.upsideTimer = 0;
    this.slipAngleBody = this.bottomOut = this.lastImpact = this.scrape = 0;
    this.aid.esc = this.aid.tcs = this.aid.abs = 0;
    this.offroadFactor = this.kerbFactor = 0;
    this.snowGrip = this.powerMul = 1;
    this.onRoad = true;
    const water = this.water;
    water.depth = water.submerged = water.wheelsWet = water.floatTime = water.flood = 0;
    water.stalled = false;
  }

  _pushState() {
    const body = this.native.chassis;
    if (!this.pos.equals(this._sentPos)) body.setTranslation(this.pos, true);
    if (!this.quat.equals(this._sentQuat) || this._sentPos.x === Infinity) {
      body.setRotation(_sdkQ.copy(this.quat).multiply(MODEL_TO_SDK), true);
    }
    if (!this.vel.equals(this._sentVel)) body.setLinvel(this.vel, true);
    if (!this.angVel.equals(this._sentAngular)) body.setAngvel(this.angVel, true);
    for (let i = 0; i < 4; i++) {
      const w = this.wheels[i];
      const native = this.native.dynamics.wheels[i];
      if (w.omega !== this._sentWheels[i]) native.omega = w.omega;
      if (w.angle !== this._sentWheels[i + 4]) native.rotation = -w.angle;
    }
  }

  _pullState(dt) {
    const native = this.native;
    const pos = native.chassis.translation();
    const angular = native.chassis.angvel();
    this.force.set(native.velocity.x - this.vel.x, native.velocity.y - this.vel.y,
      native.velocity.z - this.vel.z).multiplyScalar(this.mass / dt);
    this.pos.set(pos.x, pos.y, pos.z);
    const q = native.rotation;
    this.quat.set(q.x, q.y, q.z, q.w).multiply(MODEL_TO_SDK).normalize();
    this.vel.set(native.velocity.x, native.velocity.y, native.velocity.z);
    this.angVel.set(angular.x, angular.y, angular.z);
    this.speed = this.vel.length();
    this.forwardSpeed = native.speed;
    this.steerAngle = -native.steer;
    this.grounded = native.grounded;
    this.slipAngleBody = Math.abs(native.speed) > 2 ? Math.atan2(-native.sideSpeed, Math.abs(native.speed)) : 0;
    this.airTime = this.grounded ? 0 : this.airTime + dt;
    this.upsideTimer = native.upY < 0.2 ? this.upsideTimer + dt : 0;
    this.rpm = native.dynamics.rpm;
    this.revLimiter = this.rpm > this.spec.redline ? dt : 0;
    this._sentPos.copy(this.pos);
    this._sentQuat.copy(this.quat);
    this._sentVel.copy(this.vel);
    this._sentAngular.copy(this.angVel);
  }

  _readWheels(dt) {
    let offroad = 0, kerbs = 0, load = 0, snowLoad = 0, grip = 0, lateral = 0, wet = 0;
    this.bottomOut = 0;
    for (let i = 0; i < 4; i++) {
      const w = this.wheels[i];
      const state = this.native.dynamics.wheels[i];
      w.prevCompression = w.compression;
      w.suspLen = state.length;
      w.compression = Math.max(0, w.rest - state.length);
      w.steer = -this.native.wheelState[i].steering;
      w.omega = this._sentWheels[i] = state.omega;
      w.angle = this._sentWheels[i + 4] = -state.rotation;
      w.contact = state.contact;
      w.Fz = state.load;
      w.longSlip = state.slipRatio;
      w.slipAngle = -(state.slipAngle ?? 0);
      w.vLong = state.rollingSpeed ?? 0;
      w.vLat = Math.sin(w.slipAngle) * state.contactSpeed;
      w.longitudinalForce = state.longitudinalForce;
      w.lateralForce = -state.lateralForce;
      w.locked = state.contact && Math.abs(w.vLong) > 1.5 && Math.abs(w.omega * w.r) < Math.abs(w.vLong) * 0.3 ? 1 : 0;
      w.spinning = w.contact && w.driven && this.throttleOut > 0.1 && w.longSlip * this.driveDirection > 0
        ? clamp(Math.abs(w.longSlip) * 1.5, 0, 1) : 0;
      w.slip = clamp(Math.abs(w.slipAngle) * 2.2 + w.spinning + w.locked * 0.8, 0, 1);
      if (!state.contactPoint) {
        w.surfTimer = 0;
        continue;
      }

      w.point.copy(state.contactPoint);
      w.normal.copy(state.contactNormal);
      w.surfTimer -= dt;
      if (w.surfTimer <= 0) {
        w.surface = this.world.surfaceAt(w.point.x, w.point.z);
        w.surfTimer = 0.05;
      }
      const surface = SURFACE_INFO[w.surface] ?? SURFACE_INFO[SURF.ROAD];
      const surfaceGrip = tireSurfaceGrip(surface, this.spec);
      const submersion = clamp((this.seaLevel - w.point.y) / 0.45, 0, 1);
      if (submersion > 0.04) wet++;
      if (surface.offroad) offroad++;
      if (surface.rumble) kerbs++;
      if (surface.name === 'snow') snowLoad += state.load;
      grip += state.load * surfaceGrip * weatherGrip(surface, Math.abs(w.vLong)) * (1 - 0.55 * submersion);
      lateral += state.lateralGripLimit;
      load += state.load;
      if (w.suspLen < 0.035) this.bottomOut = Math.max(this.bottomOut, (w.compression - w.prevCompression) / dt);
    }
    this.water.wheelsWet = wet;
    if (this.grounded) {
      this.offroadFactor = offroad / this.grounded;
      this.onRoad = this.offroadFactor < 0.5;
    }
    this.kerbFactor = kerbs / 4;
    this.snowGrip = load > 0 ? 1 - 0.66 * snowLoad / load : 1;
    this.lateralAcceleration = Math.max(0.2 * G, lateral / this.mass);
    const condition = snowLoad > load * 0.55 ? 'snow' : GROUND.wet > 0.5 ? 'wet' : 'dry';
    if (this.native.tuning.roadCondition !== condition) this.native.setTuning({ roadCondition: condition });
    if (load > 0) this.native.tuning.grip = this.spec.grip * this.gripMul * grip /
      (load * this.native.dynamics.road.peak);
  }

  _driverInput(dt) {
    const input = this.input;
    let throttle = clamp(input.throttle, 0, 1);
    let brake = clamp(input.brake, 0, 1);
    const speed = this.forwardSpeed;
    if (this.autoGear) {
      if (this.gear >= 0) {
        this.reverseTimer = !this.shiftHold && Math.abs(speed) < 0.55 && brake > 0.2 && throttle < 0.1 ? this.reverseTimer + dt : 0;
        if (this.reverseTimer > 0.25) this.gear = -1;
        else if (this.gear === 0 && throttle > 0.05) this.gear = 1;
      }
      if (this.gear < 0) {
        if (throttle > 0.1 && speed > -0.55) this.gear = 1;
        else {
          const pedal = throttle;
          throttle = brake;
          // An accelerator input while backing up is a request to change
          // direction. Stop decisively before coupling the forward gears.
          brake = pedal > 0.1 ? Math.max(pedal, 0.85) : pedal;
        }
      }
    }
    if (input.shiftUp) this.shift(1);
    if (input.shiftDown) this.shift(-1);
    input.shiftUp = input.shiftDown = false;
    this.shiftTimer = Math.max(0, this.shiftTimer - dt);
    this.driveDirection = Math.abs(speed) > 0.6 ? Math.sign(speed) : (this.gear < 0 ? -1 : 1);
    if (this.driveDirection * this.gear < 0 && throttle > 0) {
      brake = Math.max(brake, throttle);
      throttle = 0;
    }
    if (brake > 0.05 || this.shiftTimer > 0) throttle = 0;
    const handbrake = input.handbrake > 0.1;
    const slip = this.slipAngleBody;
    const assist = this.assists.steering;
    const correcting = !handbrake && speed > 4;
    let steer = input.steer + this.damagePull;
    this.aid.esc = correcting && this.assists.stability ? clamp((Math.abs(slip) - 0.075) * 3, 0, 1) : 0;
    throttle *= 1 - this.aid.esc * 0.75;
    const tuning = this.native.tuning;
    tuning.tractionControl = this.assists.tc;
    const grip = tuning.grip * this.native.dynamics.road.peak;
    const highwayGrip = correcting ? clamp((grip - 0.70) / 0.36, 0, 1) * clamp((speed - 20) / 23, 0, 1) : 0;
    const powerCornering = clamp((input.throttle - 0.48) / 0.52, 0, 1) * clamp((Math.abs(steer) - 0.57) / 0.43, 0, 1);
    const developingSlide = clamp((Math.abs(slip) - 0.014) / 0.022, 0, 1);
    // Leave a grip margin under full power once the tyres are already loaded.
    const roadResponse = highwayGrip * (1 - this.offroadFactor) ** 2 * (1 - 0.55 * GROUND.wet)
      * clamp((speed - (this.spec.formula ? 55 : 32)) / 17, 0, 1) * (1 - powerCornering * developingSlide);
    const transientResponse = assist !== 'off' && !this.spec.formula && this.grounded >= 3 &&
      this.native.upY > 0.8 && this.crashTime === 0 ? roadResponse : 0;
    // Body slip builds naturally while the car takes a set into a fast turn.
    // Leave room for that rotation before intervening against a real slide.
    const allowedSlip = highwayGrip * (assist === 'full' ? 0.016 : 0.023) + roadResponse * 0.024;
    const excessSlip = Math.max(0, Math.abs(slip) - allowedSlip);
    const reserve = correcting && assist !== 'off' ? Math.max(0, Math.abs(slip) - Math.max(0.025, allowedSlip)) : 0;
    tuning.steeringSpeedReduction = handbrake ? 0.40 : 1 / (1 + reserve * 15);
    tuning.highSpeedSteering = assist === 'off' ? (handbrake ? 1.4 : 1.55)
      : 1 + highwayGrip * 0.32 + roadResponse * 0.48 + Math.min(3, reserve * 12);
    tuning.rearSlideGripPct = handbrake ? 62 : 85;
    if (correcting && assist !== 'off') {
      const lock = this.native.steeringLimit();
      const lateral = Math.min(this.lateralAcceleration, grip * G * 1.25);
      const margin = (this.spec.formula ? 0.64 : 0.70) + highwayGrip * 0.15 + roadResponse * 0.17;
      const snowAllowance = tuning.roadCondition === 'snow'
        ? clamp((speed - 30) / 20, 0, 1) * clamp((this.spec.wf - 0.4) / 0.14, 0, 1) * 0.012 : 0;
      const limit = Math.min(lock, Math.atan2(this.spec.style.WB * lateral * margin, speed * speed) + 0.01 + snowAllowance);
      // Recover usable travel on a gamepad without increasing full lock.
      steer *= 1 + 0.50 * roadResponse * Math.max(0, 1 - Math.abs(steer));
      const requested = steer * limit;
      let correction = Math.min(0.24, excessSlip * (assist === 'full' ? 0.88 : 0.77));
      if (roadResponse > 0 && requested * slip > 0) {
        // Preserve steering into the bend when slip is small. Release this
        // cap progressively when the car starts to slide sideways.
        const tracking = roadResponse * (1 - clamp((Math.abs(slip) - 0.060) / 0.075, 0, 1));
        correction -= tracking * Math.max(0, correction - Math.abs(requested) * 0.55);
      }
      // Briefly oppose residual yaw when the driver centres the wheel or
      // changes direction. Apply it at the rack so the tyres still have to
      // generate the forces, and leave sustained cornering to the driver.
      const turnRate = -this.angVel.y;
      const returning = 1 - clamp(Math.abs(input.steer) / 0.40, 0, 1);
      const reversing = input.steer * turnRate < 0 ? 0.48 : 0;
      const settling = transientResponse * (1 - clamp((Math.abs(slip) - 0.070) / 0.06, 0, 1))
        * Math.max(returning, reversing);
      const yawCorrection = clamp(turnRate * 0.13, -limit * 1.15, limit * 1.15) * settling;
      const target = clamp((requested - Math.sign(slip) * correction - yawCorrection) / Math.max(0.001, lock), -1, 1);
      steer = Math.sign(target) * Math.abs(target) ** (1 / 1.2);
    }

    // The SDK exposes a scalar brake command and native per-wheel slip telemetry.
    // Pulse service brake pressure on wheel lock. The SDK still solves tyre forces.
    let brakeScale = brake;
    this.aid.abs = 0;
    if (brake > 0.08 && this.assists.abs && Math.abs(speed) > 2) {
      const brakeSlip = this.wheels.reduce((max, w) => w.contact && (!handbrake || w.front)
        ? Math.max(max, -w.longSlip * this.driveDirection) : max, 0);
      const peakSlip = tuning.roadCondition === 'snow' ? 0.58 : 0.30;
      const gripLimit = tuning.grip * this.native.dynamics.road.peak;
      const relief = clamp((brakeSlip - peakSlip) * 0.24, 0, 0.16);
      const pressureLimit = clamp(0.24 + gripLimit * 0.85, 0.27, 1);
      brakeScale = Math.min(brake, pressureLimit) * (1 - relief);
      this.aid.abs = clamp(brake - brakeScale, 0, 1);
    }
    const parking = Math.abs(speed) < 0.15 && this.speed < 0.25 && throttle < 0.02 && !handbrake;
    this._parking = parking;
    const service = brake > 0.05 || parking;
    tuning.brake = parking ? this.spec.brake : this.spec.brake * brakeScale;

    if (this.spec.turbo) {
      const boost = throttle * clamp((this.rpm / this.spec.redline - 0.25) / 0.35, 0, 1);
      this.boost += (boost - this.boost) * (1 - Math.exp(-dt * (boost > this.boost ? 2.4 : 6)));
    }
    this.throttleOut = throttle;
    const driven = throttle > 0.01 && this.gear !== 0 && !service;
    const reverse = this.driveDirection < 0;
    const out = this._controls;
    out.gas = reverse ? service : driven;
    out.brake = reverse ? driven : service;
    out.handbrake = handbrake;
    const recovery = 1 - 0.9 * clamp(this.crashTime / 0.55, 0, 1);
    this.throttleOut *= recovery;
    out.turn = parking && this.speed < 0.08 ? 0 : clamp(-steer, -1, 1) * recovery;
    out.rackResponse = transientResponse * (1 - clamp((Math.abs(slip) - 0.050) / 0.065, 0, 1));
    out.gear = this.gear;
    out.driveScale = this.throttleOut * this.damagePower * this.powerMul * (this.spec.turbo ? 0.62 + 0.38 * this.boost : 1);
    return out;
  }

  applyWaterForces(body, dt) {
    const water = this.water;
    water.depth = this.seaLevel - this.pos.y;
    let submersion = 0;
    const floatFactor = clamp(1 - water.flood * 0.7, 0.28, 1);
    if (water.depth > -this.cgH - 0.5) {
      for (const col of this.hullCols) {
        _cp.copy(col).applyQuaternion(this.quat).add(this.pos);
        const depth = clamp(this.seaLevel - _cp.y, 0, this.hullColH);
        if (depth <= 0) continue;
        submersion += depth / this.hullColH;
        _force.set(0, 1000 * G * this.hullColA * 1.4 * floatFactor * depth, 0);
        body.addForceAtPoint(_force, _cp, true);
      }
    }

    water.submerged = submersion / this.hullCols.length;
    if (water.submerged > 0.02) {
      water.floatTime += dt;
      water.flood = Math.min(1, water.flood + dt * (water.submerged > 0.45 ? 0.14 : 0.04));
      if (!this.spec.electric && water.submerged > 0.55) water.stalled = true;
      const drag = 180 * water.submerged * (1 + this.speed * 0.6);
      _force.copy(this.vel).multiplyScalar(-drag);
      _force.y *= 1.6;
      body.addForce(_force, true);
      body.addTorque(_torque.copy(this.angVel).multiplyScalar(-900 * water.submerged), true);
    } else {
      water.floatTime = Math.max(0, water.floatTime - dt * 0.5);
      water.flood = Math.max(0, water.flood - dt * 0.2);
      if (water.flood < 0.25) water.stalled = false;
    }
    this.powerMul = water.stalled ? 0 : 1 - water.submerged * 0.85;
  }

  step(dt) {
    if (this.frozen || !this.native) return;
    this.crashTime = Math.max(0, this.crashTime - dt);
    this.impactCooldown = Math.max(0, this.impactCooldown - dt);
    this.shiftHold = Math.max(0, this.shiftHold - dt);
    this.crashParts.step(dt);
    this.scenePhysics.update(this.pos.x, this.pos.z, this.nativeScenery);
    this._pushState();
    this.native.readState();
    this.speed = this.vel.length();
    this.forwardSpeed = this.native.speed;
    const controls = this._driverInput(dt);
    const oldX = this.pos.x, oldZ = this.pos.z;
    const event = this.native.step(dt, controls);
    if (this._parking && this.native.grounded >= 3 && Math.hypot(this.native.velocity.x, this.native.velocity.z) < 0.018) {
      const body = this.native.chassis;
      _tmp.set(oldX, this.native.y, oldZ);
      body.setTranslation(_tmp, true);
      _tmp.set(0, this.native.velocity.y, 0);
      this.native.setVelocity(_tmp);
    }
    const horizontalDelta = Math.hypot(this.native.velocity.x - this.vel.x, this.native.velocity.z - this.vel.z);
    this._reportImpact(Math.max(event.impact, event.collision, horizontalDelta), horizontalDelta);
    this._recoverBelowTerrain();
    this._pullState(dt);
    this._readWheels(dt);

    const { audioAvailableForce, audioDriveForce } = this.native;
    this.aid.tcs = this.assists.tc && audioAvailableForce > 1 && controls.driveScale > 0.02
      ? clamp(1 - audioDriveForce / (audioAvailableForce * controls.driveScale), 0, 1) : 0;
    this._automaticShift();
  }

  _recoverBelowTerrain() {
    const native = this.native;
    if (native.grounded || native.y >= this.world.height(native.x, native.z) - 0.2) return;
    // A chassis already beneath a sloped triangle mesh cannot roll back onto
    // its top face. Place the rotated hull above the ground without resetting it.
    const rotation = _sdkQ.copy(native.rotation).multiply(MODEL_TO_SDK);
    const half = this.halfExtents;
    let lift = 0;
    for (const x of [-half.x, half.x]) {
      for (const y of [-half.y, half.y]) {
        for (const z of [-half.z, half.z]) {
          _tmp.set(x, y, z).add(this.boxCenterLocal).applyQuaternion(rotation);
          const ground = this.world.height(native.x + _tmp.x, native.z + _tmp.z);
          lift = Math.max(lift, ground - (native.y + _tmp.y));
        }
      }
    }
    _tmp.set(native.x, native.y + lift + 0.06, native.z);
    native.chassis.setTranslation(_tmp, true);
    _tmp2.copy(UP);
    this.world.sample?.(native.x, native.z, _tmp2);
    _tmp.copy(native.velocity);
    _tmp.addScaledVector(_tmp2, -Math.min(0, _tmp.dot(_tmp2)));
    native.setVelocity(_tmp);
  }

  _reportImpact(magnitude, horizontalDelta) {
    const hit = magnitude > 3 && this.impactCooldown === 0;
    if (!hit && (this.native.grounded >= 2 || this.speed < 3)) return;
    const world = this.scenePhysics.world;
    let strongest = 0;
    let closingSpeed = 0;
    for (const collider of this.native.colliders) {
      world.contactPairsWith(collider, (other) => world.contactPair(collider, other, (manifold) => {
        if (manifold.numSolverContacts() === 0) return;
        const normal = manifold.normal();
        const point = manifold.solverContactPoint(0);
        if (!point || !normal) return;
        const velocity = this.native.chassis.velocityAtPoint(point);
        const along = velocity.x * normal.x + velocity.y * normal.y + velocity.z * normal.z;
        const sliding = Math.sqrt(Math.max(0, velocity.x ** 2 + velocity.y ** 2 + velocity.z ** 2 - along ** 2));
        if (sliding > 2.5) this.noteScrape(_cp.copy(point), sliding);
        const impulse = manifold.numContacts() ? manifold.contactImpulse(0) : 0;
        if (!hit) return;
        _cp.subVectors(point, this.pos);
        _closing.crossVectors(this.angVel, _cp).add(this.vel);
        const side = _cp.dot(normal) > 0 ? 1 : -1;
        const approach = Math.max(0, _closing.dot(normal) * side);
        const score = impulse / this.mass + approach;
        if (score > strongest) {
          strongest = score;
          closingSpeed = approach;
          _contactPoint.copy(point);
          _contactNormal.copy(normal);
        }
      }));
    }
    if (hit) {
      // The SDK's force-event peak can exceed the contact's actual approach
      // speed when several solver contacts fire in one tick.
      const velocityLimit = this.speed + Math.min(50, this.angVel.length() * this.halfExtents.length());
      const speed = Math.max(horizontalDelta, closingSpeed, Math.min(magnitude, Math.max(5, velocityLimit)));
      this.lastImpact = Math.max(speed, this.lastImpact);
      this.impactCooldown = 0.12;
      // A suspension landing can shake the car without contacting the body.
      if (strongest > 0) this.addDamage(_contactPoint, speed, _contactNormal);
      else if (horizontalDelta > 5) {
        // CCD can stop a chassis between ticks and leave no resting manifold.
        // Reconstruct the struck side from the change in horizontal momentum.
        _contactNormal.set(this.native.velocity.x - this.vel.x, 0, this.native.velocity.z - this.vel.z).normalize();
        _closing.copy(_contactNormal).applyQuaternion(_qInv.copy(this.quat).invert()).negate();
        const extent = this.halfExtents;
        const reach = 1 / Math.max(Math.abs(_closing.x) / extent.x, Math.abs(_closing.z) / extent.z, 0.001);
        _contactPoint.copy(_closing).multiplyScalar(reach).add(this.boxCenterLocal).applyQuaternion(this.quat).add(this.pos);
        this.addDamage(_contactPoint, speed, _contactNormal);
      } else this.impactPoint.copy(this.pos);
    }
  }

  _automaticShift() {
    const { ratios, redline } = this.spec;
    if (!this.autoGear || this.shiftTimer > 0 || this.shiftHold > 0 || this.grounded < 2 || this.gear < 1 || ratios.length < 2) return;
    if (this.speed > 8 && this.forwardSpeed < this.speed * 0.55) return;
    const roadRpm = this.roadShaftRpm();
    const shaftRpm = this.native.dynamics.drivenShaftSpeed() * 60 / (2 * Math.PI);
    const recovering = this.recoverGear;
    // A wreck can coast through several gear ranges. Keep those changes
    // passive until the driver gets back on the throttle.
    if (recovering && this.crashTime === 0 && this.throttleOut > 0.16) this.recoverGear = false;
    const upshiftRpm = (recovering ? roadRpm : shaftRpm) * this.gearRatio();
    if (this.gear < ratios.length && this.throttleOut > 0.1 && upshiftRpm > redline * 0.94) {
      this.shift(1, true, !recovering);
      return;
    }
    // Use road speed for downshifts. Locked or unloaded drive wheels can read
    // close to zero even while the car is still travelling at highway speed.
    const downshiftBelow = redline * (this.throttleOut > 0.6 ? 0.68 : 0.55);
    let gear = this.gear;
    while (gear > 1 && roadRpm * this.gearRatio(gear - 1) < downshiftBelow) gear--;
    if (gear !== this.gear) this.shift(gear - this.gear, true, !recovering);
  }

  roadShaftRpm() {
    return Math.abs(this.forwardSpeed) * 60 / (2 * Math.PI * this.native.dynamics.speedometerRadius);
  }

  shift(dir, automatic = false, audible = true) {
    if (!automatic && this.autoGear && this.gear >= 1 && dir > 0) return;
    const gear = clamp(this.gear + dir, -1, this.spec.ratios.length);
    if (gear === this.gear) return;
    const direction = Math.sign(dir);
    this.shiftSound = audible && !this.shiftHold && gear > 0 && this.gear > 0 ? direction : 0;
    this.shiftMatchRpm = this.shiftSound < 0
      ? Math.min(this.roadShaftRpm() * this.gearRatio(gear), this.spec.redline * 0.96)
      : 0;
    this.gear = gear;
    this.shiftTimer = 0.11;
    this.justShifted = direction;
  }

  getForward(out = new THREE.Vector3()) {
    return out.set(0, 0, 1).applyQuaternion(this.quat);
  }
  getUp(out = new THREE.Vector3()) {
    return out.set(0, 1, 0).applyQuaternion(this.quat);
  }
  getLeft(out = new THREE.Vector3()) {
    return out.set(1, 0, 0).applyQuaternion(this.quat);
  }

  dispose() {
    if (!this.native) return;
    this.crashParts.clear();
    this.native.dispose();
    this.native = null;
    this.scenePhysics.dispose();
  }
}
