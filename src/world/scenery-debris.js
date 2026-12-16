import * as THREE from 'three';

const MAX_PIECES = 48;
const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);
const Z = new THREE.Vector3(0, 0, 1);

// Isolated, pooled scenery fragments. A broken prop does not add another
// collider to every car's physics world.
export class SceneryDebris {
  constructor(parent, heightAt) {
    this.heightAt = heightAt;
    this.group = new THREE.Group();
    this.group.name = 'broken roadside props';
    parent.add(this.group);
    this.items = [];
    this.cursor = 0;
    this.offset = new THREE.Vector3();
    this.turned = new THREE.Vector3();
    this.rotation = new THREE.Quaternion();
  }

  throwPart(geometry, material, matrix, velocity, speed, side) {
    const index = this.cursor;
    this.cursor = (index + 1) % MAX_PIECES;
    let part = this.items[index];
    if (!part) {
      const mesh = new THREE.Mesh(geometry, material);
      this.group.add(mesh);
      part = { mesh, center: new THREE.Vector3(), pos: new THREE.Vector3(), velocity: new THREE.Vector3(),
        axis: new THREE.Vector3(), half: new THREE.Vector3(), settledRotation: new THREE.Quaternion() };
      this.items[index] = part;
    }
    const { mesh } = part;
    mesh.geometry = geometry;
    mesh.material = material;
    mesh.visible = true;
    matrix.decompose(mesh.position, mesh.quaternion, mesh.scale);
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    geometry.boundingBox.getCenter(part.center).multiply(mesh.scale);
    geometry.boundingBox.getSize(part.half).multiply(mesh.scale).multiplyScalar(0.5);
    part.pos.copy(part.center).applyQuaternion(mesh.quaternion).add(mesh.position);
    part.velocity.copy(velocity).multiplyScalar(Math.min(0.53, 17 / Math.max(1, speed)));
    part.velocity.x += side * 1.15;
    part.velocity.z -= side * 0.65;
    part.velocity.y = Math.min(4.6, 0.9 + speed * 0.15) + Math.abs(side) * 0.4;
    part.axis.set(part.velocity.z, side * 2.2, -part.velocity.x).normalize();
    part.spin = 2.8 + Math.min(6.4, speed * 0.24);
    part.life = 19;
    part.resting = false;
    part.settling = false;
  }

  update(dt) {
    const steps = Math.max(1, Math.ceil(dt * 60));
    const step = dt / steps;
    for (const part of this.items) {
      if (!part.mesh.visible) continue;
      part.life -= dt;
      if (part.life <= 0) {
        part.mesh.visible = false;
        continue;
      }
      for (let i = 0; i < steps && !part.resting; i++) this.step(part, step);
      if (part.settling) {
        const { mesh, pos } = part;
        mesh.quaternion.rotateTowards(part.settledRotation, dt * 4.5);
        pos.y = this.floor(part);
        this.placeMesh(part);
        if (mesh.quaternion.angleTo(part.settledRotation) < 0.001) part.settling = false;
      }
    }
  }

  step(part, dt) {
    const { mesh, pos, velocity, axis, half } = part;
    mesh.quaternion.premultiply(this.rotation.setFromAxisAngle(axis, part.spin * dt));
    velocity.y -= 9.81 * dt;
    pos.addScaledVector(velocity, dt);
    const floor = this.floor(part);
    if (pos.y < floor) {
      pos.y = floor;
      if (velocity.y < 0) {
        velocity.y *= -0.22;
        velocity.x *= 0.65;
        velocity.z *= 0.65;
        part.spin *= 0.62;
        if (velocity.lengthSq() < 0.18 && part.spin < 0.55) {
          // Tip the piece onto its broad face when it loses its momentum.
          const thinAxis = half.x <= half.y && half.x <= half.z ? X : half.y <= half.z ? Y : Z;
          this.turned.copy(thinAxis).applyQuaternion(mesh.quaternion);
          if (this.turned.y < 0) this.turned.negate();
          part.settledRotation.setFromUnitVectors(this.turned, Y).multiply(mesh.quaternion);
          part.resting = part.settling = true;
        }
      }
    }
    this.placeMesh(part);
  }

  floor({ mesh, half, pos }) {
    const q = mesh.quaternion;
    const clearance = Math.abs(this.turned.copy(X).applyQuaternion(q).y) * half.x
      + Math.abs(this.turned.copy(Y).applyQuaternion(q).y) * half.y
      + Math.abs(this.turned.copy(Z).applyQuaternion(q).y) * half.z;
    return this.heightAt(pos.x, pos.z) + clearance + 0.018;
  }

  placeMesh({ mesh, pos, center }) {
    mesh.position.copy(pos).sub(this.offset.copy(center).applyQuaternion(mesh.quaternion));
  }
}
