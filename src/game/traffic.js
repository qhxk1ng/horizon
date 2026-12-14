// Ambient traffic: instanced cars following road lanes; near misses; crash → physics wreck.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { getTrafficModel } from '../vehicle/trafficmodels.js';
import { TRAFFIC_SPECS, TRAFFIC_COLORS } from '../vehicle/trafficspecs.js';
import { VehiclePhysics } from '../vehicle/vehiclephysics.js';
import { resolveVehiclePair } from '../world/colliders.js';
import { clamp } from '../core/math.js';
import { BodyDents, CrashPartVisuals } from '../vehicle/crash-visuals.js';

const COLORS = TRAFFIC_COLORS;
const PER_STYLE = 16;
const NEAR_DIST = 60; // full civilian model and shadows
const MID_DIST = 320; // simplified mesh, then a coarse version of the same body shape

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _e = new THREE.Euler();
const _c = new THREE.Color();
const _fwd = new THREE.Vector3();
const _pv = new THREE.Vector3();

class KinBody {
  constructor(spec) {
    const st = spec.style;
    this.mass = spec.mass;
    this.pos = new THREE.Vector3();
    this.quat = new THREE.Quaternion();
    this.vel = new THREE.Vector3();
    this.angVel = new THREE.Vector3();
    this.halfExtents = new THREE.Vector3(st.W / 2, (st.H - st.sill) / 2, st.L / 2);
    this.boxCenterLocal = new THREE.Vector3(0, (st.H + st.sill) / 2, 0);
  }
  invMassAt() {
    return 0;
  }
  applyImpulse() {}
}

export class TrafficSystem {
  constructor(game, count = 44) {
    this.game = game;
    this.world = game.world;
    this.count = count;
    this.enabled = true;
    this.group = new THREE.Group();
    this.group.name = 'traffic';
    this.proxyPaint = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.4, metalness: 0.3 });
    this.proxyDark = new THREE.MeshStandardMaterial({ color: 0x15171b, roughness: 0.5, metalness: 0.2 });
    this.frustum = new THREE.Frustum();
    this.sphere = new THREE.Sphere();
    this.styles = TRAFFIC_SPECS.map(spec => this.buildStyle(spec));
    this.cars = [];
    this.roads = this.world.network.roads.filter((r) => r.kind === 'road' || r.kind === 'highway' || r.kind === 'street');
    this.roadWeights = this.roads.map((r) => r.length * (r.city ? 3 : 1));
    this.totalW = this.roadWeights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < count; i++) this.cars.push(this.newCar(i % this.styles.length));
    game.scene.add(this.group);
    this.nearMissCooldown = 0;
  }

  // Three instanced sets per civilian body style. No garage or race-car assets are used.
  buildStyle(spec) {
    const make = (geo, mat, isPaint, cast, tier) => {
      const im = new THREE.InstancedMesh(geo, mat, PER_STYLE);
      im.count = 0;
      im.castShadow = cast && !mat.transparent;
      im.receiveShadow = tier !== 'far';
      im.frustumCulled = false; // culled per car in writeInstances
      im.isPaint = isPaint;
      if (isPaint) for (let k = 0; k < PER_STYLE; k++) im.setColorAt(k, _c.set(0xffffff));
      im.name = `traffic:${spec.id}:${tier}`;
      this.group.add(im);
      return im;
    };
    const model = getTrafficModel(spec.style.trafficAsset);
    // A missing pack still produces civilian-sized traffic, never a player race car.
    const proxy = model ? null : buildProxy(spec.style);
    const tiers = ['near', 'mid', 'far'].map((tier, level) => model
      ? model[level].map(({ geometry, material, isPaint }) => make(geometry, material, isPaint, tier === 'near', tier))
      : [make(proxy.paint, this.proxyPaint, true, tier === 'near', tier), make(proxy.dark, this.proxyDark, false, tier === 'near', tier)]);
    return { spec, tiers, used: [0, 0, 0], radius: spec.style.L / 2 + 0.6 };
  }

  newCar(styleIdx) {
    const spec = this.styles[styleIdx].spec;
    return { id: this.cars.length, styleIdx, spec, alive: false, body: new KinBody(spec), color: COLORS[Math.floor(Math.random() * COLORS.length)], mode: 'kin', phys: null, speed: 0, target: 0, road: null, s: 0, dir: 1, lane: 0, timer: 0, passed: new Map() };
  }

  pickRoad() {
    let x = Math.random() * this.totalW;
    for (let i = 0; i < this.roads.length; i++) {
      x -= this.roadWeights[i];
      if (x <= 0) return this.roads[i];
    }
    return this.roads[0];
  }

  spawn(car, near) {
    // pick a road point 180-650 m from the player
    for (let tries = 0; tries < 30; tries++) {
      const road = this.pickRoad();
      const s = Math.random() * road.length;
      const pt = road.pointAt(s, {});
      const d = Math.hypot(pt.x - near.x, pt.z - near.z);
      if (d < (road.city ? 85 : 170) || d > 680) continue;
      car.road = road;
      car.s = s;
      car.dir = Math.random() < 0.5 ? 1 : -1;
      const lanes = road.kind === 'highway' ? [0.125, 0.375] : [0.25];
      car.lane = lanes[Math.floor(Math.random() * lanes.length)] * road.width;
      car.target = (road.kind === 'highway' ? 26 + Math.random() * 8 : road.kind === 'street' ? 6 + Math.random() * 4 : 17 + Math.random() * 5) * (0.95 + Math.random() * 0.1);
      car.speed = car.target;
      this.place(car, 0);
      if (this.cars.some(o => o !== car && o.alive && o.body.pos.distanceTo(car.body.pos) < 12)) continue;
      car.alive = true;
      car.mode = 'kin';
      car.phys = null;
      car.timer = 0;
      car.color = COLORS[Math.floor(Math.random() * COLORS.length)];
      car.passed.clear();
      this.place(car, 0);
      return true;
    }
    return false;
  }

  place(car, dt) {
    const road = car.road;
    const pt = road.pointAt(car.s, this._pt || (this._pt = {}));
    const tx = pt.tx * car.dir,
      tz = pt.tz * car.dir;
    // lane on the right-hand side of travel
    const rx = -tz,
      rz = tx;
    const x = pt.x + rx * car.lane,
      z = pt.z + rz * car.lane;
    const L = car.spec.style.L * 0.4;
    const hF = this.world.height(x + tx * L, z + tz * L),
      hB = this.world.height(x - tx * L, z - tz * L);
    const hL = this.world.height(x - rx * 0.8, z - rz * 0.8),
      hR = this.world.height(x + rx * 0.8, z + rz * 0.8);
    const y = (hF + hB) / 2;
    const heading = Math.atan2(tx, tz);
    const pitch = -Math.atan2(hF - hB, 2 * L);
    const roll = Math.atan2(hR - hL, 1.6);
    _e.set(pitch, heading, roll, 'YXZ');
    const b = car.body;
    if (dt > 0) b.vel.set((x - b.pos.x) / dt, 0, (z - b.pos.z) / dt);
    b.pos.set(x, y, z);
    b.quat.setFromEuler(_e);
  }

  update(dt, player, alpha = 1, dentBudget) {
    const game = this.game;
    const on = this.enabled && game.settings.traffic && !game.race.running;
    const pp = player.physics.pos;
    if (!on) {
      for (const st of this.styles) for (const tier of st.tiers) for (const m of tier) m.count = 0;
      for (const c of this.cars) {
        this.disposeWreck(c);
        c.alive = false;
      }
      return;
    }
    this.nearMissCooldown -= dt;
    for (const car of this.cars) {
      if (!car.alive) {
        this.spawn(car, pp);
        continue;
      }
      const d = Math.hypot(car.body.pos.x - pp.x, car.body.pos.z - pp.z);
      if (d > 760) {
        this.disposeWreck(car);
        car.alive = false;
        continue;
      }
      if (car.mode === 'dyn') {
        car.timer += dt;
        if (car.timer > 10 && d > 120) {
          this.disposeWreck(car);
          car.alive = false;
        }
        continue;
      }
      // follow distance: car ahead in the same lane
      let limit = car.target;
      for (const o of this.cars) {
        if (o === car || !o.alive || o.road !== car.road || o.dir !== car.dir || Math.abs(o.lane - car.lane) > 1) continue;
        let ds = (o.s - car.s) * car.dir;
        if (car.road.closed) ds = ((ds % car.road.length) + car.road.length) % car.road.length;
        if (ds > 0 && ds < 28) limit = Math.min(limit, o.mode === 'dyn' ? 0 : o.speed * (ds < 12 ? 0.6 : 1));
      }
      // Yield to crossing traffic already entering the junction. Stable priority
      // breaks ties so two cars do not both wait forever or drive through each other.
      const forward=car.road.pointAt(car.s,{});
      for(const o of this.cars){
        if(o===car||!o.alive||o.road===car.road)continue;
        const dx=o.body.pos.x-car.body.pos.x,dz=o.body.pos.z-car.body.pos.z;
        if(dx*dx+dz*dz>24*24)continue;
        const along=(dx*forward.tx+dz*forward.tz)*car.dir;
        const lateral=Math.abs(dx*forward.tz-dz*forward.tx);
        if(along>0&&along<15&&lateral<4.5&&(o.speed>1||o.id<car.id))limit=Math.min(limit,Math.max(0,(along-7)*.6));
      }
      // player ahead in our lane
      const hx = car.body.pos.x,
        hz = car.body.pos.z;
      const heading = _fwd.set(0, 0, 1).applyQuaternion(car.body.quat);
      const rpx = pp.x - hx,
        rpz = pp.z - hz;
      const ahead = rpx * heading.x + rpz * heading.z;
      const lat = Math.abs(rpx * heading.z - rpz * heading.x);
      if (ahead > 0 && ahead < 22 && lat < 2.4) limit = Math.min(limit, Math.max(0, player.physics.forwardSpeed * 0.8));
      car.speed += clamp(limit - car.speed, -9 * dt, 2.5 * dt);
      car.s += car.speed * car.dir * dt;
      if (!car.road.closed && (car.s < 0 || car.s > car.road.length)) {
        car.alive = false;
        continue;
      }
      if (car.road.closed) car.s = ((car.s % car.road.length) + car.road.length) % car.road.length;
      this.place(car, dt);
      // collisions with the player
      if (d < 12) {
        const imp = resolveVehiclePair(player.physics, car.body, true,
          speed => speed > 5 ? this.wreck(car) : null);
        if (imp > 0) {
          player.physics.lastImpact = Math.max(player.physics.lastImpact, imp);
        }
      }
      // near misses: player passes close at speed
      if (d < 14) {
        const rel = _pv.copy(player.physics.vel).sub(car.body.vel).length() * 3.6;
        const along = ahead;
        const key = along > 0 ? 1 : -1;
        const prev = car.passed.get('side');
        if (prev !== undefined && prev !== key && lat > 1.9 && lat < 4.2 && rel > 35 && this.nearMissCooldown <= 0) {
          game.skills.nearMiss(rel);
          this.nearMissCooldown = 0.25;
        }
        car.passed.set('side', key);
      } else car.passed.delete('side');
    }
    this.writeInstances(alpha, dentBudget);
  }

  wreck(car) {
    const phys = new VehiclePhysics(car.spec, this.world);
    phys.quat.copy(car.body.quat);
    phys.pos.copy(phys.cgModel).applyQuaternion(phys.quat).add(car.body.pos);
    phys.vel.copy(car.body.vel);
    phys.angVel.copy(car.body.angVel);
    phys.damageMode = this.game.settings?.damage ?? 'cosmetic';
    phys.autoGear = false;
    phys.input.brake = 1;
    phys.gear = 0;
    car.phys = phys;
    car.prevWreckPos = phys.pos.clone();
    car.prevWreckQuat = phys.quat.clone();
    car.mode = 'dyn';
    car.timer = 0;
    this.game.skills.add('WRECKED', 150);
    return phys;
  }

  disposeWreck(car) {
    if (car.wreckModel) {
      const { root, parts, ownedMaterials, tiers } = car.wreckModel;
      for (const tier of tiers) tier?.dents.dispose();
      parts?.dispose();
      root.removeFromParent();
      for (const material of ownedMaterials.values()) material.dispose();
      car.wreckModel = null;
    }
    car.phys?.dispose();
    car.phys = null;
  }

  syncWreck(car, tier, alpha, dentBudget) {
    if (!car.wreckModel) {
      const root = new THREE.Group();
      const offset = new THREE.Group();
      offset.position.copy(car.phys.cgModel).negate();
      root.add(offset);
      car.wreckModel = { root, offset, tiers: [], ownedMaterials: new Map() };
      this.group.add(root);
    }
    const visual = car.wreckModel;
    if (!visual.tiers[tier]) {
      const group = new THREE.Group();
      const { ownedMaterials } = visual;
      const deformable = [];
      for (const source of this.styles[car.styleIdx].tiers[tier]) {
        let material = source.material;
        if (source.isPaint) {
          if (!ownedMaterials.has(material)) {
            const tinted = material.clone();
            tinted.color.set(car.color);
            tinted.onBeforeCompile = material.onBeforeCompile;
            tinted.customProgramCacheKey = material.customProgramCacheKey;
            ownedMaterials.set(material, tinted);
          }
          material = ownedMaterials.get(material);
        }
        const mesh = new THREE.Mesh(source.geometry, material);
        mesh.castShadow = source.castShadow;
        mesh.receiveShadow = source.receiveShadow;
        group.add(mesh);
        if (source.isPaint || material.name.includes(':lamps')) deformable.push(mesh);
      }
      visual.offset.add(group);
      visual.tiers[tier] = { group, dents: new BodyDents(visual.root, deformable) };
    }
    visual.root.visible = true;
    visual.root.position.lerpVectors(car.prevWreckPos, car.phys.pos, alpha);
    visual.root.quaternion.slerpQuaternions(car.prevWreckQuat, car.phys.quat, alpha);
    if (visual.tier !== tier) {
      if (visual.tier !== undefined) visual.tiers[visual.tier].group.visible = false;
      visual.tier = tier;
      visual.tiers[tier].group.visible = true;
    }
    visual.tiers[tier].dents.sync(car.phys.dents, dentBudget);
    if (!visual.parts && car.phys.crashParts.items.length) visual.parts = new CrashPartVisuals(car.color);
    if (visual.parts) {
      visual.parts.group.visible = true;
      visual.parts.sync(this.group, car.phys.crashParts.items, alpha);
    }
  }

  // physics step for wrecked traffic (called from the fixed-step loop)
  stepPhysics(dt, player) {
    for (const car of this.cars) {
      if (!car.alive || car.mode !== 'dyn') continue;
      car.prevWreckPos.copy(car.phys.pos);
      car.prevWreckQuat.copy(car.phys.quat);
      car.phys.step(dt);
      this.game.collision.resolveVehicle(car.phys);
      resolveVehiclePair(player.physics, car.phys, false);
      car.body.pos.copy(car.phys.pos).y -= car.spec.cgH;
      car.body.quat.copy(car.phys.quat);
    }
  }

  writeInstances(alpha = 1, dentBudget) {
    const cam = this.game.camera;
    this.frustum.setFromProjectionMatrix(_m.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    const cp = cam.position;
    for (const st of this.styles) st.used.fill(0);
    for (const car of this.cars) {
      if (!car.alive) continue;
      const st = this.styles[car.styleIdx];
      _p.copy(car.body.pos);
      let rotation = car.body.quat;
      if (car.mode === 'dyn') {
        // physics origin is the CG; model origin is ground centre under the CG
        rotation = _q.slerpQuaternions(car.prevWreckQuat, car.phys.quat, alpha);
        _p.copy(car.phys.cgModel).negate().applyQuaternion(rotation);
        _p.addScaledVector(car.prevWreckPos, 1 - alpha).addScaledVector(car.phys.pos, alpha);
      }
      const d = Math.hypot(_p.x - cp.x, _p.z - cp.z);
      const tier = d < NEAR_DIST ? 0 : d < MID_DIST ? 1 : 2;
      this.sphere.center.copy(_p);
      this.sphere.center.y += 0.7;
      this.sphere.radius = st.radius;
      // off-screen cars are skipped, except very close ones whose shadow may be in view
      if (d > 30 && !this.frustum.intersectsSphere(this.sphere)) {
        if (car.wreckModel) {
          car.wreckModel.root.visible = false;
          if (car.wreckModel.parts) car.wreckModel.parts.group.visible = false;
        }
        continue;
      }
      if (car.mode === 'dyn' && (car.wreckModel || car.phys.dents.length)) {
        this.syncWreck(car, tier, alpha, dentBudget);
        continue;
      }
      if (st.used[tier] >= PER_STYLE) continue;
      const k = st.used[tier]++;
      _m.compose(_p, rotation, _s);
      for (const m of st.tiers[tier]) {
        m.setMatrixAt(k, _m);
        if (m.isPaint) m.setColorAt(k, _c.set(car.color));
      }
    }
    for (const st of this.styles)
      for (let t = 0; t < 3; t++)
        for (const m of st.tiers[t]) {
          m.count = st.used[t];
          if (!m.count) continue;
          m.instanceMatrix.needsUpdate = true;
          if (m.instanceColor) m.instanceColor.needsUpdate = true;
        }
  }
}

// ~60-triangle stand-in for a distant car: painted lower body + dark cabin and wheels.
function buildProxy(st) {
  const lowerH = Math.max(0.35, st.H * 0.62) - st.sill;
  const body = new THREE.BoxGeometry(st.W * 0.96, lowerH, st.L * 0.97);
  body.translate(0, st.sill + lowerH / 2, 0);
  const cabinH = Math.max(0.2, st.H - st.sill - lowerH);
  const cabin = new THREE.BoxGeometry(st.W * 0.78, cabinH, st.L * 0.45);
  cabin.translate(0, st.sill + lowerH + cabinH / 2, -0.15);
  const wheels = [];
  for (const [x, z, r] of [
    [st.trackF / 2, st.WB / 2, st.wheelR],
    [-st.trackF / 2, st.WB / 2, st.wheelR],
    [st.trackR / 2, -st.WB / 2, st.wheelRr ?? st.wheelR],
    [-st.trackR / 2, -st.WB / 2, st.wheelRr ?? st.wheelR],
  ]) {
    const w = new THREE.CylinderGeometry(r, r, 0.26, 6);
    w.rotateZ(Math.PI / 2);
    w.translate(x, r, z);
    wheels.push(w);
  }
  const strip = (g) => {
    g.deleteAttribute('uv');
    return g.index ? g.toNonIndexed() : g;
  };
  return { paint: strip(body), dark: mergeGeometries([cabin, ...wheels].map(strip)) };
}
