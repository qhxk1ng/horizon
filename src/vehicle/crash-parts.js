import * as THREE from 'three';
import { RAPIER } from './drivephysics-engine.js';

export const CHASSIS_GROUPS = 0x00020001;
const PART_GROUPS = 0x00040001;
const MAX_PARTS = 5;
const LIFETIME = 5;
const _axis = new THREE.Vector3();
const _edge = new THREE.Vector3();
const _point = new THREE.Vector3();
const _velocity = new THREE.Vector3();
const _spin = new THREE.Vector3();

// Lightweight torn trim shares the car's terrain solver. Its collision group
// keeps it out of gameplay contacts with the chassis and other loose pieces.
export class CrashParts {
  constructor(world) {
    this.world = world;
    this.items = [];
    this.colliders = new Set();
  }

  shed(point, inward, chassis, severity) {
    const count = severity > 20 ? 3 : 2;
    _axis.copy(inward).normalize();
    _edge.set(-_axis.z, 0, _axis.x);
    if (_edge.lengthSq() < 0.01) _edge.set(1, 0, 0);
    _edge.normalize();
    const inherited = chassis.velocityAtPoint(point);
    for (let i = 0; i < count && this.items.length < MAX_PARTS; i++) {
      const offset = i % 2 ? -1 : 1;
      const width = 0.27 + i * 0.09;
      const length = 0.15 + i * 0.045;
      _point.copy(point).addScaledVector(_axis, 0.14).addScaledVector(_edge, offset * width * 0.45);
      _point.y += 0.17 + i * 0.09;
      _velocity.copy(inherited).multiplyScalar(0.72)
        .addScaledVector(_axis, Math.min(5, severity * 0.20)).addScaledVector(_edge, offset * (1.3 + i));
      _velocity.y += Math.min(4.2, severity * 0.14) + i * 0.35;
      _spin.set(-_velocity.z, offset * (3 + i), _velocity.x).multiplyScalar(0.75);
      const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setCcdEnabled(true)
        .setTranslation(_point.x, _point.y, _point.z).setLinvel(_velocity.x, _velocity.y, _velocity.z)
        .setAngvel(_spin).setLinearDamping(0.3).setAngularDamping(0.65));
      const collider = this.world.createCollider(RAPIER.ColliderDesc.cuboid(width / 2, 0.024, length / 2)
        .setMass(0.65 + i * 0.38).setFriction(0.62).setRestitution(0.22).setCollisionGroups(PART_GROUPS), body);
      this.colliders.add(collider.handle);
      this.items.push({
        body, collider, width, length, life: LIFETIME,
        prevPos: _point.clone(), prevQuat: new THREE.Quaternion(),
      });
    }
  }

  step(dt) {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const part = this.items[i];
      part.life -= dt;
      if (part.life <= 0) {
        this.remove(i);
      } else {
        const rotation = part.body.rotation();
        part.prevPos.copy(part.body.translation());
        part.prevQuat.set(rotation.x, rotation.y, rotation.z, rotation.w);
      }
    }
  }

  remove(i) {
    const [part] = this.items.splice(i, 1);
    this.colliders.delete(part.collider.handle);
    this.world.removeRigidBody(part.body);
  }

  clear() {
    while (this.items.length) this.remove(this.items.length - 1);
  }
}
