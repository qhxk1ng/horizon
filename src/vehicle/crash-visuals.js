import * as THREE from 'three';
import { deinterleaveAttribute } from 'three/addons/utils/BufferGeometryUtils.js';

const _fromMesh = new THREE.Matrix4();
const _toMesh = new THREE.Matrix4();
const _point = new THREE.Vector3();
const _local = new THREE.Vector3();
const _vertex = new THREE.Vector3();
const _delta = new THREE.Vector3();
const _meshNormal = new THREE.Matrix3();
const _chassisNormal = new THREE.Matrix3();
const _normal = new THREE.Vector3();
const _gradient = new THREE.Vector3();

// Share this many vertex/dent checks across all cars in a render frame.
export const DENT_FRAME_BUDGET = 14000;
const MAX_DISPLACEMENT = 0.48;

function isVisible(mesh, root) {
  for (let part = mesh; part; part = part.parent) {
    if (!part.visible) return false;
    if (part === root) return true;
  }
  return false;
}

// Only visible, struck panels receive private geometry. Hidden LODs catch up
// when selected. Keep a panel's previous shape until its new shape is complete.
export class BodyDents {
  constructor(root, meshes) {
    this.root = root;
    this.meshes = meshes.filter(mesh => mesh.geometry?.attributes.position);
    this.panels = new Map();
    this.completed = new WeakMap();
    this.dents = null;
    this.job = null;
  }

  sync(dents, budget) {
    if (!dents?.length) {
      if (this.dents) this.restore();
      return;
    }
    if (dents !== this.dents) {
      this.cancelJob();
      this.dents = dents;
    }
    let remaining = budget?.vertices ?? DENT_FRAME_BUDGET;
    if (remaining <= 0) return;
    if (this.job && !isVisible(this.job.mesh, this.root)) this.cancelJob();

    for (const mesh of this.meshes) {
      if (this.completed.get(mesh) === dents || !isVisible(mesh, this.root)) continue;
      if (this.job && this.job.mesh !== mesh) continue;
      const job = this.job ?? this.startPanel(mesh);
      if (!job) {
        this.completed.set(mesh, dents);
        continue;
      }
      this.job = job;
      const count = Math.min(job.original.attributes.position.count - job.offset,
        Math.floor(remaining / job.localDents.length));
      if (!count) break;
      deformPanel(job, job.offset + count);
      job.offset += count;
      remaining -= count * job.localDents.length;
      if (job.offset < job.original.attributes.position.count) break;
      this.finishPanel(job);
      if (remaining <= 0) break;
    }
    if (budget) budget.vertices = remaining;
  }

  startPanel(mesh) {
    const panel = this.panels.get(mesh);
    const original = panel?.original ?? mesh.geometry;
    _fromMesh.identity();
    // Compose the chassis-relative transform directly, without updating the
    // whole car hierarchy or folding in its current world rotation.
    for (let part = mesh; part !== this.root; part = part.parent) {
      if (part.matrixAutoUpdate) part.updateMatrix();
      _fromMesh.premultiply(part.matrix);
    }
    _toMesh.copy(_fromMesh).invert();
    if (!original.boundingBox) original.computeBoundingBox();
    const m = _toMesh.elements;
    const reach = new THREE.Vector3(Math.hypot(m[0], m[4], m[8]),
      Math.hypot(m[1], m[5], m[9]), Math.hypot(m[2], m[6], m[10]));
    const localDents = [];
    for (const dent of this.dents) {
      const center = dent.point.clone().applyMatrix4(_toMesh);
      const margin = reach.clone().multiplyScalar(dent.radius);
      const bounds = new THREE.Box3(center.clone().sub(margin), center.add(margin));
      if (original.boundingBox.intersectsBox(bounds)) {
        localDents.push({ dent, bounds, inverseRadiusSq: 1 / (dent.radius * dent.radius) });
      }
    }
    if (!localDents.length) {
      this.restorePanel(mesh);
      return null;
    }
    const geometry = panel?.geometry ?? original.clone();
    if (!panel) {
      for (const key of ['position', 'normal']) {
        const attribute = geometry.attributes[key];
        if (attribute?.isInterleavedBufferAttribute) geometry.setAttribute(key, deinterleaveAttribute(attribute));
      }
    }
    return {
      mesh, original, geometry,
      positions: panel?.geometry.attributes.position.clone(),
      normals: original.attributes.normal && panel?.geometry.attributes.normal.clone(),
      fromMesh: _fromMesh.clone(), toMesh: _toMesh.clone(), reach, localDents, offset: 0,
    };
  }

  finishPanel(job) {
    const { mesh, original, geometry, reach } = job;
    if (job.positions) geometry.attributes.position.array.set(job.positions.array);
    if (job.normals) geometry.attributes.normal.array.set(job.normals.array);
    geometry.attributes.position.needsUpdate = true;
    if (original.attributes.normal) geometry.attributes.normal.needsUpdate = true;
    else geometry.computeVertexNormals();
    // The dent displacement is capped, so these bounds stay valid without
    // rescanning the whole deformed position buffer on the completion frame.
    geometry.boundingBox = (geometry.boundingBox ?? new THREE.Box3()).copy(original.boundingBox)
      .expandByVector(reach.multiplyScalar(MAX_DISPLACEMENT));
    geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(geometry.boundingSphere ?? new THREE.Sphere());
    mesh.geometry = geometry;
    this.panels.set(mesh, { original, geometry });
    this.completed.set(mesh, this.dents);
    this.job = null;
  }

  cancelJob() {
    if (this.job && !this.job.positions) this.job.geometry.dispose();
    this.job = null;
  }

  restorePanel(mesh) {
    const panel = this.panels.get(mesh);
    if (!panel) return;
    mesh.geometry = panel.original;
    panel.geometry.dispose();
    this.panels.delete(mesh);
  }

  restore() {
    this.cancelJob();
    for (const mesh of this.panels.keys()) this.restorePanel(mesh);
    this.completed = new WeakMap();
    this.dents = null;
  }

  dispose() {
    this.restore();
  }
}

function deformPanel({ original, geometry, positions, normals, fromMesh, toMesh, localDents, offset }, end) {
  const base = original.attributes.position;
  const target = positions ?? geometry.attributes.position;
  const restNormals = original.attributes.normal;
  const targetNormals = normals ?? geometry.attributes.normal;
  _meshNormal.getNormalMatrix(fromMesh);
  _chassisNormal.getNormalMatrix(toMesh);
  for (let i = offset; i < end; i++) {
    _local.fromBufferAttribute(base, i);
    let affected = false;
    _delta.set(0, 0, 0);
    for (const { dent: { point, inward, depth }, bounds, inverseRadiusSq } of localDents) {
      if (!bounds.containsPoint(_local)) continue;
      if (!affected) _vertex.copy(_local).applyMatrix4(fromMesh);
      _point.subVectors(_vertex, point);
      // Fade through the shell twice as fast as across its surface.
      const axial = _point.dot(inward);
      const distance = (_point.lengthSq() + 2.4 * axial * axial) * inverseRadiusSq;
      if (distance >= 1) continue;
      if (!affected && restNormals) _normal.fromBufferAttribute(restNormals, i).applyNormalMatrix(_meshNormal);
      affected = true;
      _delta.addScaledVector(inward, depth * (1 - distance) ** 2);
      if (restNormals) {
        // Transport the authored normal through the dent's displacement gradient.
        _gradient.copy(_point).addScaledVector(inward, 2.4 * axial)
          .multiplyScalar(-4 * depth * (1 - distance) * inverseRadiusSq);
        _normal.addScaledVector(_gradient, -_normal.dot(inward) / Math.max(0.35, 1 + _gradient.dot(inward)));
      }
    }
    if (affected && _delta.lengthSq() >= 1e-12) {
      _vertex.add(_delta.clampLength(0, MAX_DISPLACEMENT)).applyMatrix4(toMesh);
      if (restNormals) _normal.applyNormalMatrix(_chassisNormal);
    } else {
      _vertex.copy(_local);
      if (restNormals) _normal.fromBufferAttribute(restNormals, i);
    }
    target.setXYZ(i, _vertex.x, _vertex.y, _vertex.z);
    if (restNormals) targetNormals.setXYZ(i, _normal.x, _normal.y, _normal.z);
  }
}

export class CrashPartVisuals {
  constructor(color) {
    this.group = new THREE.Group();
    this.group.name = 'loose car trim';
    this.material = new THREE.MeshStandardMaterial({ color, metalness: 0.5, roughness: 0.66 });
    this.geometry = new THREE.BoxGeometry(1, 1, 1);
    const pos = this.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), z = pos.getZ(i);
      pos.setXYZ(i, z > 0 ? x * 0.72 + 0.08 : x, pos.getY(i) + x * z * 0.24, z);
    }
    this.geometry.computeVertexNormals();
    this.meshes = new Map();
  }

  sync(parent, parts, alpha = 1) {
    if (parts?.length && this.group.parent !== parent) parent?.add(this.group);
    for (const [part, mesh] of this.meshes) {
      if (!parts?.includes(part)) {
        mesh.removeFromParent();
        this.meshes.delete(part);
      }
    }
    for (const part of parts ?? []) {
      let mesh = this.meshes.get(part);
      if (!mesh) {
        mesh = new THREE.Mesh(this.geometry, this.material);
        mesh.scale.set(part.width, 0.048, part.length);
        mesh.castShadow = true;
        this.group.add(mesh);
        this.meshes.set(part, mesh);
      }
      const rotation = part.body.rotation();
      mesh.position.lerpVectors(part.prevPos, part.body.translation(), alpha);
      mesh.quaternion.set(rotation.x, rotation.y, rotation.z, rotation.w).slerp(part.prevQuat, 1 - alpha);
    }
  }

  dispose() {
    this.group.removeFromParent();
    this.group.clear();
    this.meshes.clear();
    this.geometry.dispose();
    this.material.dispose();
  }
}
