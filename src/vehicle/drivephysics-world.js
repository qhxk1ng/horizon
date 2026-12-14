import { createWorld, initPhysics, RAPIER } from './drivephysics-engine.js';

await initPhysics();

const CELL = 1.5;
const SIZE = 12;
const SPAN = SIZE * CELL;
const SCENERY_RANGE = 25;
const terrainCache = new WeakMap();
const surfaceIndices = new Map();
const triangles = new Uint32Array(SIZE * SIZE * 6);
for (let z = 0, i = 0; z < SIZE; z++) {
  for (let x = 0; x < SIZE; x++) {
    const a = z * (SIZE + 1) + x;
    triangles.set([a, a + SIZE + 1, a + 1, a + 1, a + SIZE + 1, a + SIZE + 2], i);
    i += 6;
  }
}

function terrainShape(world, x, z) {
  let cache = terrainCache.get(world);
  if (!cache) terrainCache.set(world, cache = new Map());
  const key = `${x},${z}`;
  let vertices = cache.get(key);
  if (vertices === undefined) {
    vertices = new Float32Array((SIZE + 1) ** 2 * 3);
    let min = Infinity, max = -Infinity;
    for (let iz = 0, i = 0; iz <= SIZE; iz++) {
      for (let ix = 0; ix <= SIZE; ix++, i += 3) {
        const dx = ix * CELL - SPAN / 2;
        const dz = iz * CELL - SPAN / 2;
        vertices[i] = dx;
        const height = world.height(x + dx, z + dz);
        vertices[i + 1] = height;
        min = Math.min(min, height);
        max = Math.max(max, height);
        vertices[i + 2] = dz;
      }
    }
    if (cache.size >= 64) cache.delete(cache.keys().next().value);
    if (min === max) vertices = min;
    cache.set(key, vertices);
  }
  if (typeof vertices === 'number') {
    return RAPIER.ColliderDesc.cuboid(SPAN / 2, 0.5, SPAN / 2)
      .setTranslation(x, vertices - 0.5, z).setFriction(0.55);
  }
  return RAPIER.ColliderDesc.trimesh(vertices, triangles, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES)
    .setTranslation(x, 0, z).setFriction(0.55);
}

function sceneryShape(s) {
  const halfHeight = Math.max(0.05, (s.y1 - s.y0) * 0.5);
  const desc = s.type === 0 ? RAPIER.ColliderDesc.cylinder(halfHeight, s.r)
    : RAPIER.ColliderDesc.cuboid(s.hx, halfHeight, s.hz);
  if (s.type !== 0) {
    const angle = Math.atan2(s.s, s.c) * -0.5;
    desc.setRotation({ x: 0, y: Math.sin(angle), z: 0, w: Math.cos(angle) });
  }
  return desc.setTranslation(s.x, (s.y0 + s.y1) * 0.5, s.z).setFriction(0.55);
}

function driveSurfaceShape({ vertices }) {
  const count = vertices.length / 3;
  let indices = surfaceIndices.get(count);
  if (!indices) surfaceIndices.set(count, indices = Uint32Array.from({ length: count }, (_, i) => i));
  return RAPIER.ColliderDesc.trimesh(vertices, indices,
    RAPIER.TriMeshFlags.MERGE_DUPLICATE_VERTICES | RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES).setFriction(0.55);
}

// A local collision window feeds the SDK's Rapier world with Horizon's graded
// terrain and static shapes. Vehicle-pair rules and breakable props stay game-owned.
export class DrivePhysicsWorld {
  constructor(terrain) {
    this.terrain = terrain;
    this.world = createWorld();
    this.tiles = new Map();
    this.scenery = null;
    this.colliders = new Map();
    this.candidates = [];
    this.seen = new Set();
  }

  update(x, z, scenery = null) {
    const column = Math.round(x / SPAN);
    const row = Math.round(z / SPAN);
    const moved = column !== this.column || row !== this.row;
    const size = scenery && scenery.statics.length + scenery.driveSurfaces.length;
    const changed = scenery !== this.scenery || size !== this.scenerySize;
    if (!moved && !changed) return;
    if (moved) {
      this.column = column;
      this.row = row;
      for (let iz = row - 1; iz <= row + 1; iz++) {
        for (let ix = column - 1; ix <= column + 1; ix++) {
          const key = `${ix},${iz}`;
          if (!this.tiles.has(key)) {
            const collider = this.world.createCollider(terrainShape(this.terrain, ix * SPAN, iz * SPAN));
            this.tiles.set(key, { ix, iz, collider });
          }
        }
      }
      for (const [key, { ix, iz, collider }] of this.tiles) {
        if (Math.abs(ix - column) <= 1 && Math.abs(iz - row) <= 1) continue;
        this.world.removeCollider(collider, false);
        this.tiles.delete(key);
      }
    }

    if (scenery !== this.scenery) {
      for (const collider of this.colliders.values()) this.world.removeCollider(collider, false);
      this.colliders.clear();
    }
    this.scenery = scenery;
    this.scenerySize = size;
    if (!scenery) return;
    this.seen.clear();
    for (const id of scenery.query(scenery.grid, scenery.statics, x, z, SCENERY_RANGE, this.candidates)) {
      this.seen.add(id);
      if (!this.colliders.has(id)) this.colliders.set(id, this.world.createCollider(sceneryShape(scenery.statics[id])));
    }
    for (const id of scenery.query(scenery.driveSurfaceGrid, scenery.driveSurfaces, x, z, SCENERY_RANGE, this.candidates)) {
      const surface = scenery.driveSurfaces[id];
      this.seen.add(surface);
      if (!this.colliders.has(surface)) this.colliders.set(surface, this.world.createCollider(driveSurfaceShape(surface)));
    }
    for (const [id, collider] of this.colliders) {
      if (this.seen.has(id)) continue;
      this.world.removeCollider(collider, false);
      this.colliders.delete(id);
    }
  }

  dispose() {
    this.world.free();
    this.colliders.clear();
    this.tiles.clear();
  }
}
