// Vehicle = physics body + visual model + lights + visual interpolation.
import * as THREE from 'three';
import { VehiclePhysics } from './vehiclephysics.js';
import { buildCar } from './carmodel.js';
import { setInteriorView } from './cockpit.js';
import { clamp } from '../core/math.js';
import { BodyDents, CrashPartVisuals } from './crash-visuals.js';

export class Vehicle {
  constructor(spec, world, paint = {}, opts = {}) {
    this.spec = spec;
    this.world = world;
    this.paint = { color: spec.color, finish: 'gloss', ...paint };
    this.physics = new VehiclePhysics(spec, world);
    this.root = new THREE.Group();
    this.root.name = 'vehicle:' + spec.id;
    this.isPlayer = !!opts.isPlayer;
    this.buildModel();
    this.prevPos = new THREE.Vector3();
    this.prevQuat = new THREE.Quaternion();
    this.prevWheelPose = new Float64Array(12);
    this.lightsOn = false;
    this.braking = 0;
    this.headLights = null;
    if (opts.headlights) this.addHeadlights();
  }

  buildModel() {
    if (this.model) {
      this.dentVisual.dispose();
      this.root.remove(this.model.group);
      this.model.dispose();
      this.model.paintMat.dispose();
    }
    this.model = buildCar(this.spec.style, this.paint);
    this.model.group.position.copy(this.physics.cgModel).negate();
    if (this.interior) setInteriorView(this.model, true);
    this.root.add(this.model.group);
    this.dentVisual = new BodyDents(this.root, this.model.damageMeshes ?? this.model.merged);
    // the authored car brings its own low-poly shadow caster
    if (!this.model.group.userData.visualAsset)
      this.model.group.traverse((o) => {
        if (o.isMesh) o.castShadow = !(Array.isArray(o.material) ? o.material.some((m) => m.transparent) : o.material.transparent);
      });
  }

  // in-car camera: render the cabin from inside (shell inner faces, clear glass, gauges)
  setInteriorView(on) {
    this.interior = on;
    setInteriorView(this.model, on);
  }

  setPaint(paint) {
    this.paint = { ...this.paint, ...paint };
    this.partVisuals?.material.color.set(this.paint.color);
    this.buildModel();
    if (this.headLights) {
      this.model.group.add(this.headLights.group);
    }
  }

  addHeadlights() {
    const g = new THREE.Group();
    const lights = [];
    const st = this.spec.style;
    for (const sd of [-1, 1]) {
      const l = new THREE.SpotLight(0xfff1dc, 0, 90, 0.42, 0.55, 1.6);
      l.position.set(sd * (st.W / 2 - 0.35), (st.headlight?.y ?? 0.7) + 0.02, st.WB / 2 + st.fo - 0.2);
      l.target.position.set(sd * 1.2, 0, st.WB / 2 + st.fo + 25);
      g.add(l, l.target);
      lights.push(l);
    }
    this.model.group.add(g);
    this.headLights = { group: g, lights };
  }

  place(x, z, heading, y = null) {
    this.physics.reset(x, z, heading, y);
    this.saveState();
    this.syncVisual(1);
  }

  saveState() {
    this.prevPos.copy(this.physics.pos);
    this.prevQuat.copy(this.physics.quat);
    for (let i = 0; i < 4; i++) {
      const w = this.physics.wheels[i];
      this.prevWheelPose[i * 3] = w.suspLen;
      this.prevWheelPose[i * 3 + 1] = w.steer;
      this.prevWheelPose[i * 3 + 2] = w.angle;
    }
  }

  syncVisual(alpha, dentBudget) {
    const p = this.physics;
    this.root.position.lerpVectors(this.prevPos, p.pos, alpha);
    this.root.quaternion.slerpQuaternions(this.prevQuat, p.quat, alpha);
    const cgH = p.cgH;
    for (let i = 0; i < 4; i++) {
      const w = p.wheels[i];
      const mw = this.model.wheels[i];
      const prev = this.prevWheelPose;
      mw.steer.position.y = w.local.y - THREE.MathUtils.lerp(prev[i * 3], w.suspLen, alpha) + cgH;
      if (w.front) mw.steer.rotation.y = -THREE.MathUtils.lerp(prev[i * 3 + 1], w.steer, alpha);
      const spin = prev[i * 3 + 2];
      const turn = THREE.MathUtils.euclideanModulo(w.angle - spin + Math.PI, 2 * Math.PI) - Math.PI;
      mw.spin.rotation.x = spin + turn * alpha;
    }
    // steering wheel: counter-clockwise (about the column, towards the driver) turns left
    const sw = this.model.steeringWheel;
    if (sw) sw.rotation.z = -p.steerAngle * (this.spec.style.cockpit?.ratio ?? 14);
    if (this.interior) this.model.updateCockpit?.(p.forwardSpeed * 3.6, p.rpm, this.lightsOn);
    const showDamage = p.damageMode !== 'off';
    this.dentVisual.sync(showDamage ? p.dents : null, dentBudget);
    if (showDamage && p.crashParts.items.length && !this.partVisuals) {
      this.partVisuals = new CrashPartVisuals(this.paint.color);
    }
    this.partVisuals?.sync(this.root.parent, showDamage ? p.crashParts.items : null, alpha);
  }

  updateLights(dt, nightLights, reverse, braking) {
    const L = this.model.lights;
    const damage = this.physics.damage;
    const visibleDamage = this.physics.damageMode !== 'off';
    const frontPower = visibleDamage ? 1 - 0.82 * clamp((damage.front - 0.3) / 0.7, 0, 1) : 1;
    const rearPower = visibleDamage ? 1 - 0.82 * clamp((damage.rear - 0.3) / 0.7, 0, 1) : 1;
    this.lightsOn = nightLights;
    this.braking += ((braking ? 1 : 0) - this.braking) * Math.min(1, dt * 18);
    L.tailMat.emissiveIntensity = ((nightLights ? 1.4 : 0.5) + this.braking * 5.5) * rearPower;
    L.revMat.emissiveIntensity = reverse ? 3 * rearPower : 0;
    L.headMat.emissiveIntensity = (nightLights ? 6 : 1.4) * frontPower;
    if (this.headLights) for (const l of this.headLights.lights) l.intensity = nightLights ? 90 * frontPower : 0;
  }

  get position() {
    return this.root.position;
  }

  dispose() {
    this.dentVisual.dispose();
    this.partVisuals?.dispose();
    this.physics?.dispose();
    this.root.parent?.remove(this.root);
    this.model.dispose();
    this.model.paintMat.dispose();
  }
}

export function speedKmh(v) {
  return v * 3.6;
}
export function clampSteer(s) {
  return clamp(s, -1, 1);
}
