// Always-online autonomous drivers ("Grok", "Kelvin", "Rudolf", "Claude", "Marky")
// running inside the multiplayer world. Uses pre-baked island road geometry so it
// needs no Three.js, DOM, or full worldgen at server startup.
import roadData from './bot-roads.js';
import { S, STATE_LEN } from './protocol.js';
import { climateAt } from '../src/world/climate.js';

export const BOT_PROFILES = [
  { name: 'Grok', car: 'gt', paint: '#1fd8ff', style: 'sport', road: 'Costa Ring', frac: 0.2, dir: 1 },
  { name: 'Kelvin', car: 'gt3', paint: '#ff2d87', style: 'sport', road: 'Via Central', frac: 0.06, dir: 1 },
  { name: 'Rudolf', car: 'shelby', paint: '#ff8a1f', style: 'drift', road: 'Costa Ring', frac: 0.25, dir: -1 },
  { name: 'Claude', car: 'rb19', paint: '#2f6ff0', style: 'track', road: 'Autopista Isla', frac: 0.5, dir: 1 },
  { name: 'Marky', car: 'fastback', paint: '#ffd21f', style: 'cruiser', road: 'Market Street', frac: 0.35, dir: 1 },
];

export const BOT_NAMES = new Set(BOT_PROFILES.map((b) => b.name.toLowerCase()));

// Vehicle proportions matching src/vehicle/carspecs.js so tyres sit flush on roads
// and engine audio / gear shifts sound authentic.
const BOT_CARS = {
  gt: { cgH: 0.44, wf: 0.42, WB: 2.65, topKmh: 325, redline: 9000, idle: 900, gears: 7, latGrip: 14.5, cruise: 1.05 },
  gt3: { cgH: 0.43, wf: 0.39, WB: 2.457, topKmh: 318, redline: 9000, idle: 900, gears: 7, latGrip: 15.5, cruise: 1.08 },
  shelby: { cgH: 0.51, wf: 0.56, WB: 2.72, topKmh: 290, redline: 7500, idle: 900, gears: 7, latGrip: 12.2, cruise: 1.04 },
  rb19: { cgH: 0.29, wf: 0.45, WB: 3.6, topKmh: 340, redline: 12000, idle: 3500, gears: 8, latGrip: 19.0, cruise: 1.18 },
  fastback: { cgH: 0.54, wf: 0.55, WB: 2.743, topKmh: 205, redline: 6000, idle: 900, gears: 4, latGrip: 10.2, cruise: 0.86 },
};

const KIND_SPEED = { highway: 44, track: 50, runway: 48, road: 30, street: 16, dirt: 22 };
const SURF_ROAD = 8;
const SURF_SNOW = 12;
const SNOW_CONTACT_Y = 165;
const TWO_PI = Math.PI * 2;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a, b, t) => a + (b - a) * t;
const damp = (a, b, k, dt) => a + (b - a) * (1 - Math.exp(-k * dt));

function wrapAngle(a) {
  a = (a + Math.PI) % TWO_PI;
  if (a < 0) a += TWO_PI;
  return a - Math.PI;
}

function dampAngle(a, b, k, dt) {
  return a + wrapAngle(b - a) * (1 - Math.exp(-k * dt));
}

// ------------------------------------------------------------------ road index
let cachedIndex = null;

function buildRoadIndex() {
  if (cachedIndex) return cachedIndex;
  const roads = roadData.roads.map((r, idx) => {
    const n = r.pts.length / 4;
    const pts = Float32Array.from(r.pts);
    const s = new Float32Array(n + 1);
    const tx = new Float32Array(n);
    const tz = new Float32Array(n);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      s[i] = acc;
      const j = i + 1 < n ? i + 1 : r.closed ? 0 : -1;
      if (j >= 0) acc += Math.hypot(pts[j * 4] - pts[i * 4], pts[j * 4 + 2] - pts[i * 4 + 2]);
    }
    s[n] = acc;
    for (let i = 0; i < n; i++) {
      let a = i - 1;
      let b = i + 1;
      if (r.closed) {
        a = (a + n) % n;
        b = b % n;
      } else {
        a = Math.max(0, a);
        b = Math.min(n - 1, b);
      }
      const dx = pts[b * 4] - pts[a * 4];
      const dz = pts[b * 4 + 2] - pts[a * 4 + 2];
      const len = Math.hypot(dx, dz) || 1;
      tx[i] = dx / len;
      tz[i] = dz / len;
    }
    return { id: idx, name: r.name, kind: r.kind, width: r.width, closed: r.closed, surf: r.surf, n, pts, s, tx, tz, length: acc, links: roadData.links[idx] || [] };
  });
  const byName = new Map(roads.map((r) => [r.name, r]));
  cachedIndex = { roads, byName };
  return cachedIndex;
}

function wrapS(road, arcS) {
  const L = road.length;
  if (road.closed) return ((arcS % L) + L) % L;
  return clamp(arcS, 0, Math.max(0, L - 0.01));
}

function sampleRoad(road, arcS, out = {}) {
  const sVal = wrapS(road, arcS);
  let lo = 0;
  let hi = road.n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (road.s[mid] <= sVal) lo = mid;
    else hi = mid - 1;
  }
  const i = lo;
  const j = i + 1 < road.n ? i + 1 : road.closed ? 0 : i;
  const seg = road.s[i + 1] - road.s[i] || 1;
  const t = j === i ? 0 : (sVal - road.s[i]) / seg;
  const p = road.pts;
  out.x = p[i * 4] + (p[j * 4] - p[i * 4]) * t;
  out.y = p[i * 4 + 1] + (p[j * 4 + 1] - p[i * 4 + 1]) * t;
  out.z = p[i * 4 + 2] + (p[j * 4 + 2] - p[i * 4 + 2]) * t;
  out.bank = p[i * 4 + 3] + (p[j * 4 + 3] - p[i * 4 + 3]) * t;
  const tx = road.tx[i] + (road.tx[j] - road.tx[i]) * t;
  const tz = road.tz[i] + (road.tz[j] - road.tz[i]) * t;
  const len = Math.hypot(tx, tz) || 1;
  out.tx = tx / len;
  out.tz = tz / len;
  out.s = sVal;
  return out;
}

function roadCurvature(road, arcS, span = 14) {
  const a = sampleRoad(road, arcS - span, _tmpA);
  const b = sampleRoad(road, arcS + span, _tmpB);
  const da = wrapAngle(Math.atan2(b.tz, b.tx) - Math.atan2(a.tz, a.tx));
  return da / (2 * span);
}

// Local arc-length search around guessS so progress stays synced with the car's 2D pose.
function closestS(road, guessS, x, z, window = 60) {
  const step = 6;
  const steps = Math.ceil(window / step);
  let bestS = wrapS(road, guessS);
  let bestD2 = Infinity;
  for (let k = -steps; k <= steps; k++) {
    const cand = guessS + k * step;
    if (!road.closed && (cand < 0 || cand > road.length)) continue;
    const pt = sampleRoad(road, cand, _tmpA);
    const d2 = (pt.x - x) ** 2 + (pt.z - z) ** 2;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestS = pt.s;
    }
  }
  // Refine within +-step
  for (let k = -4; k <= 4; k++) {
    const cand = bestS + k * 1.5;
    if (!road.closed && (cand < 0 || cand > road.length)) continue;
    const pt = sampleRoad(road, cand, _tmpA);
    const d2 = (pt.x - x) ** 2 + (pt.z - z) ** 2;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestS = pt.s;
    }
  }
  return { s: bestS, dist: Math.sqrt(bestD2) };
}

function lanePoint(road, s, dir, laneFrac, out = {}) {
  const pt = sampleRoad(road, s, out);
  const lat = dir * laneFrac * road.width;
  const rx = -pt.tz;
  const rz = pt.tx;
  pt.lx = pt.x + rx * lat;
  pt.lz = pt.z + rz * lat;
  pt.ly = pt.y + pt.bank * lat;
  return pt;
}

const _tmpA = {};
const _tmpB = {};
const _tmpC = {};

function writeEulerYXZ(out, offset, pitch, heading, roll) {
  const c1 = Math.cos(pitch * 0.5);
  const s1 = Math.sin(pitch * 0.5);
  const c2 = Math.cos(heading * 0.5);
  const s2 = Math.sin(heading * 0.5);
  const c3 = Math.cos(roll * 0.5);
  const s3 = Math.sin(roll * 0.5);
  out[offset] = Math.round((s1 * c2 * c3 + c1 * s2 * s3) * 1000) / 1000;
  out[offset + 1] = Math.round((c1 * s2 * c3 - s1 * c2 * s3) * 1000) / 1000;
  out[offset + 2] = Math.round((c1 * c2 * s3 - s1 * s2 * c3) * 1000) / 1000;
  out[offset + 3] = Math.round((c1 * c2 * c3 + s1 * s2 * s3) * 1000) / 1000;
}

// Approximate server-world darkness / night for bot headlights.
function isWorldLightsOn(nowMs, settings) {
  const tod = settings?.timeOfDay || 'dynamic';
  if (tod === 'night') return true;
  const cl = climateAt(nowMs, settings || {});
  if (cl.dark > 0.72 || cl.fog > 0.8) return true;
  if (tod === 'noon' || tod === 'morning' || tod === 'golden') return false;
  if (tod === 'sunset') return true;
  const dayMinutes = Math.max(4, Number(settings?.dayLength) || 40);
  const secsPerHour = (dayMinutes * 60) / 24;
  const approxCycle = secsPerHour * 19; // nights pass 3x faster (~24 -> ~19 real hours/cycle)
  const phase = (((nowMs / 1000) % approxCycle) + approxCycle) % approxCycle;
  const frac = phase / approxCycle;
  return frac > 0.72 || frac < 0.2;
}

// ------------------------------------------------------------------ bot driver
class BotDriver {
  constructor(profile, index, roadIndex) {
    this.profile = profile;
    this.index = index;
    this.roadIndex = roadIndex;
    this.spec = BOT_CARS[profile.car] || BOT_CARS.gt3;
    this.laneFrac = profile.road === 'Autopista Isla' ? (index % 2 === 0 ? 0.14 : 0.34) : 0.25;
    this.road = roadIndex.byName.get(profile.road) || roadIndex.roads[0];
    this.dir = profile.dir || 1;
    this.s = wrapS(this.road, this.road.length * (profile.frac ?? 0.25));
    const init = lanePoint(this.road, this.s, this.dir, this.laneFrac, {});
    this.x = init.lx;
    this.y = init.ly;
    this.z = init.lz;
    this.heading = Math.atan2(init.tx * this.dir, init.tz * this.dir);
    this.pitch = 0;
    this.roll = -Math.atan(init.bank * this.dir);
    this.speed = (KIND_SPEED[this.road.kind] || 24) * 0.75;
    this.steer = 0;
    this.yawRate = 0;
    this.driftSlip = 0;
    this.vx = Math.sin(this.heading) * this.speed;
    this.vz = Math.cos(this.heading) * this.speed;
    this.ax = 0;
    this.az = 0;
    this.braking = 0;
    this.gear = 3;
    this.rpm = this.spec.idle;
    this.juncCooldown = 3 + index * 0.7;
    this.lastRoadId = -1;
    this.rng = ((index + 1) * 0x9e3779b1) >>> 0;
    this.emitAccum = (index * 0.01) % 0.05;
  }

  rand() {
    this.rng = (Math.imul(this.rng, 1664525) + 1013904223) >>> 0;
    return this.rng / 4294967296;
  }

  pickNextRoad(atEnd) {
    const r = this.road;
    const curPt = sampleRoad(r, this.s, _tmpA);
    const fwdX = curPt.tx * this.dir;
    const fwdZ = curPt.tz * this.dir;
    const candidates = [];

    for (const [sHere, nextIdx, sNext] of r.links) {
      let dist = (sHere - this.s) * this.dir;
      if (r.closed) dist = ((dist % r.length) + r.length) % r.length;
      if (atEnd) {
        const endS = this.dir > 0 ? r.length : 0;
        if (Math.abs(sHere - endS) > 35 && (dist < -5 || dist > 35)) continue;
      } else {
        if (dist < -2 || dist > 14) continue;
      }
      const nextR = this.roadIndex.roads[nextIdx];
      if (!nextR) continue;
      for (const nd of [1, -1]) {
        if (!nextR.closed && ((nd > 0 && sNext > nextR.length - 20) || (nd < 0 && sNext < 20))) continue;
        const np = sampleRoad(nextR, sNext + nd * 10, _tmpB);
        const dot = fwdX * np.tx * nd + fwdZ * np.tz * nd;
        if (dot < (atEnd ? -0.45 : -0.22)) continue;
        let weight = 1 + Math.max(0, dot) * 1.5;
        if (nextR.id === this.lastRoadId) weight *= 0.15;
        if (nextR.kind === 'dirt' && this.profile.car === 'rb19') weight *= 0.2;
        if (nextR.kind === 'highway' || nextR.kind === 'road') weight *= 1.4;
        candidates.push({ road: nextR, s: sNext, dir: nd, weight });
      }
    }

    if (!candidates.length) {
      if (atEnd) {
        this.dir = -this.dir;
        this.juncCooldown = 4;
      }
      return false;
    }

    let total = 0;
    for (const c of candidates) total += c.weight;
    let pick = this.rand() * total;
    let chosen = candidates[0];
    for (const c of candidates) {
      pick -= c.weight;
      if (pick <= 0) {
        chosen = c;
        break;
      }
    }
    this.lastRoadId = this.road.id;
    this.road = chosen.road;
    this.s = wrapS(chosen.road, chosen.s);
    this.dir = chosen.dir;
    this.laneFrac = chosen.road.kind === 'highway' ? (this.index % 2 === 0 ? 0.14 : 0.34) : 0.25;
    this.juncCooldown = 5.5 + this.rand() * 3.5;
    return true;
  }

  step(dt, allBots, humans) {
    this.juncCooldown = Math.max(0, this.juncCooldown - dt);
    const proj = closestS(this.road, this.s, this.x, this.z, 55);
    if (proj.dist > 55) {
      // Smooth recovery onto current road waypoint if wildly off-line
      const resetPt = lanePoint(this.road, this.s, this.dir, this.laneFrac, {});
      this.x = resetPt.lx;
      this.y = resetPt.ly;
      this.z = resetPt.lz;
      this.heading = Math.atan2(resetPt.tx * this.dir, resetPt.tz * this.dir);
    } else {
      this.s = proj.s;
    }

    // Check road end or random intersection turn
    if (!this.road.closed) {
      const rem = this.dir > 0 ? this.road.length - this.s : this.s;
      if (rem < 16) this.pickNextRoad(true);
    }
    if (this.juncCooldown <= 0 && this.rand() < 0.28) {
      this.pickNextRoad(false);
    }

    const lookahead = clamp(10 + this.speed * 0.44, 10, 26);
    const targetS = this.s + this.dir * lookahead;
    const target = lanePoint(this.road, targetS, this.dir, this.laneFrac, _tmpC);

    // Steering toward lane lookahead point
    const dx = target.lx - this.x;
    const dz = target.lz - this.z;
    const desiredHeading = Math.atan2(dx, dz);
    const err = wrapAngle(desiredHeading - this.heading);
    const desiredSteer = clamp(err * 1.45, -0.6, 0.6);
    this.steer = damp(this.steer, desiredSteer, 11, dt);

    // Curvature lookahead for natural braking into corners
    const curvNow = Math.abs(roadCurvature(this.road, this.s + this.dir * 12, 14));
    const curvAhead = Math.abs(roadCurvature(this.road, this.s + this.dir * (18 + this.speed * 0.9), 18));
    const maxCurv = Math.max(curvNow, curvAhead);
    const baseMax = (KIND_SPEED[this.road.kind] || 28) * this.spec.cruise;
    const topCar = (this.spec.topKmh / 3.6) * 0.92;
    let vTarget = Math.min(baseMax, topCar);
    if (maxCurv > 0.004) {
      const cornerMax = Math.sqrt(this.spec.latGrip / maxCurv);
      vTarget = Math.min(vTarget, Math.max(7.5, cornerMax));
    }

    // Spacing behind other bots and human players ahead
    const fwdX = Math.sin(this.heading);
    const fwdZ = Math.cos(this.heading);
    for (const o of allBots) {
      if (o === this) continue;
      const odx = o.x - this.x;
      const odz = o.z - this.z;
      const d2 = odx * odx + odz * odz;
      if (d2 > 34 * 34) continue;
      const along = odx * fwdX + odz * fwdZ;
      const lat = Math.abs(odx * fwdZ - odz * fwdX);
      if (along > 0 && along < 28 && lat < 3.1) {
        vTarget = Math.min(vTarget, Math.max(4, o.speed * (along < 12 ? 0.6 : 0.92)));
      }
    }
    if (humans) {
      for (const h of humans) {
        if (!h.state) continue;
        const odx = h.state[S.pos] - this.x;
        const odz = h.state[S.pos + 2] - this.z;
        if (odx * odx + odz * odz > 32 * 32) continue;
        const along = odx * fwdX + odz * fwdZ;
        const lat = Math.abs(odx * fwdZ - odz * fwdX);
        if (along > 0 && along < 24 && lat < 3.2) {
          const hs = Math.hypot(h.state[S.vel], h.state[S.vel + 2]);
          vTarget = Math.min(vTarget, Math.max(0, hs * (along < 11 ? 0.5 : 0.85)));
        }
      }
    }

    // Longitudinal acceleration / braking
    const prevVx = this.vx;
    const prevVz = this.vz;
    const diff = vTarget - this.speed;
    const maxAccel = this.profile.car === 'rb19' ? 14 : this.profile.car === 'fastback' ? 6.5 : 10.5;
    const maxBrake = 16;
    const accel = diff >= 0 ? Math.min(diff * 1.8, maxAccel) : Math.max(diff * 2.5, -maxBrake);
    this.speed = clamp(this.speed + accel * dt, 0, topCar);
    this.braking = accel < -2.2 ? 1 : 0;

    // Bicycle turning kinematics + playful rear-wheel slip on hard cornering
    this.yawRate = (this.speed / Math.max(2.2, this.spec.WB)) * Math.tan(this.steer);
    this.heading = wrapAngle(this.heading + this.yawRate * dt);
    const latAccel = Math.abs(this.speed * this.yawRate);
    const slipThreshold = this.profile.style === 'drift' ? 0.62 : 0.82;
    const over = Math.max(0, latAccel / this.spec.latGrip - slipThreshold);
    const targetSlip = over > 0 ? Math.sign(-this.steer) * Math.min(0.26, over * 0.45) : 0;
    this.driftSlip = damp(this.driftSlip, targetSlip, 6, dt);

    const moveHeading = this.heading + this.driftSlip * 0.65;
    this.vx = Math.sin(moveHeading) * this.speed;
    this.vz = Math.cos(moveHeading) * this.speed;
    this.x += this.vx * dt;
    this.z += this.vz * dt;
    this.ax = clamp((this.vx - prevVx) / Math.max(dt, 1e-4), -35, 35);
    this.az = clamp((this.vz - prevVz) / Math.max(dt, 1e-4), -35, 35);

    // Sample surface height, pitch, and banking roll flush to the road
    const curLane = lanePoint(this.road, this.s, this.dir, this.laneFrac, _tmpA);
    const halfWB = this.spec.WB * 0.5;
    const front = lanePoint(this.road, this.s + this.dir * halfWB, this.dir, this.laneFrac, _tmpB);
    const back = lanePoint(this.road, this.s - this.dir * halfWB, this.dir, this.laneFrac, _tmpC);
    const targetY = (front.ly + back.ly) * 0.5;
    const targetPitch = -Math.atan2(front.ly - back.ly, this.spec.WB);
    const targetRoll = -Math.atan(curLane.bank * this.dir);
    this.y = damp(this.y, targetY, 16, dt);
    this.pitch = dampAngle(this.pitch, targetPitch, 12, dt);
    this.roll = dampAngle(this.roll, targetRoll, 12, dt);

    // Automatic gearbox & RPM matching engine audio
    const ratioTop = (this.spec.topKmh / 3.6) * 0.96;
    const speedFrac = clamp(this.speed / ratioTop, 0, 1);
    const gFloat = speedFrac * this.spec.gears;
    this.gear = clamp(Math.floor(gFloat) + 1, 1, this.spec.gears);
    const gLow = ((this.gear - 1) / this.spec.gears) * ratioTop;
    const gHigh = (this.gear / this.spec.gears) * ratioTop;
    const gNorm = clamp((this.speed - gLow * 0.62) / Math.max(1, gHigh - gLow * 0.62), 0, 1);
    const red = Math.min(12000, this.spec.redline);
    this.rpm = Math.round(lerp(this.spec.idle + 500, red * 0.96, gNorm));
  }

  writeSnapshot(out, id, lightsOn) {
    const cgZ = this.spec.WB * this.spec.wf - this.spec.WB / 2;
    const hx = Math.sin(this.heading);
    const hz = Math.cos(this.heading);
    const cx = this.x + hx * cgZ;
    const cz = this.z + hz * cgZ;
    const cy = this.y + this.spec.cgH;

    const r2 = (x) => Math.round(x * 100) / 100;
    const r3 = (x) => Math.round(x * 1000) / 1000;

    out[S.id] = id;
    out[S.age] = 0;
    out[S.pos] = r2(cx);
    out[S.pos + 1] = r2(cy);
    out[S.pos + 2] = r2(cz);
    writeEulerYXZ(out, S.quat, this.pitch, this.heading, this.roll);
    out[S.vel] = r2(this.vx);
    out[S.vel + 1] = r2(-Math.sin(this.pitch) * this.speed);
    out[S.vel + 2] = r2(this.vz);
    out[S.angVel] = 0;
    out[S.angVel + 1] = r3(this.yawRate);
    out[S.angVel + 2] = 0;
    out[S.acc] = r2(this.ax);
    out[S.acc + 1] = r2(this.az);
    out[S.steer] = r2(clamp(this.steer, -1, 1));
    out[S.flags] = (this.braking ? 1 : 0) | (lightsOn ? 2 : 0);
    out[S.rpm] = this.rpm;
    out[S.gear] = this.gear;

    const surf = this.road.name === 'Paso Nevado' && this.y >= SNOW_CONTACT_Y ? SURF_SNOW : (this.road.surf ?? SURF_ROAD);
    const frontSlip = Math.min(0.3, Math.abs(this.steer) * 0.35);
    const rearSlip = Math.abs(this.driftSlip) > 0.08 ? clamp(0.42 + Math.abs(this.driftSlip) * 1.9, 0, 0.95) : frontSlip;
    const rearSpin = Math.abs(this.driftSlip) > 0.1 ? clamp(Math.abs(this.driftSlip) * 2.2, 0, 0.65) : 0;
    const fCode = surf * 1000 + Math.round(frontSlip * 50);
    const rCode = surf * 1000 + Math.round(rearSpin * 9) * 100 + Math.round(rearSlip * 50);
    out[S.wheels] = fCode;
    out[S.wheels + 1] = fCode;
    out[S.wheels + 2] = rCode;
    out[S.wheels + 3] = rCode;
    return out;
  }
}

const NOOP_SOCKET = { send() {}, close() {} };

export class BotFleet {
  constructor(world) {
    this.world = world;
    this.roadIndex = buildRoadIndex();
    this.bots = [];
    this.lastStepAt = Date.now();
    this.init();
  }

  init() {
    const t = Date.now();
    for (let i = 0; i < BOT_PROFILES.length; i++) {
      const p = BOT_PROFILES[i];
      const driver = new BotDriver(p, i, this.roadIndex);
      const client = {
        id: this.world.nextId++,
        socket: NOOP_SOCKET,
        bot: true,
        playerId: null,
        authType: 'bot',
        authPlayer: null,
        name: p.name,
        car: p.car,
        paint: p.paint,
        state: new Array(STATE_LEN).fill(0),
        stateT: t,
        fresh: true,
        joined: true,
        gone: false,
        lastSeen: t,
        budget: 160,
        chatBudget: 5,
        lastBudget: t,
        race: null,
        lastWorldChange: 0,
        driver,
      };
      driver.writeSnapshot(client.state, client.id, false);
      this.world.clients.add(client);
      this.bots.push(client);
    }
    this.world.retune();
  }

  step(nowMs) {
    const rawDt = Math.max(0, Math.min(2.0, (nowMs - this.lastStepAt) / 1000));
    this.lastStepAt = nowMs;
    if (rawDt <= 0) return;

    const drivers = this.bots.map((b) => b.driver);
    const humans = [];
    for (const c of this.world.clients) if (!c.bot) humans.push(c);

    let rem = rawDt;
    while (rem > 1e-4) {
      const sub = Math.min(0.05, rem);
      for (const b of this.bots) b.driver.step(sub, drivers, humans);
      rem -= sub;
    }

    const lightsOn = isWorldLightsOn(nowMs, this.world.settings);
    const hasHumans = humans.length > 0;
    for (const b of this.bots) {
      b.lastSeen = nowMs;
      b.driver.emitAccum += rawDt;
      if (hasHumans && b.driver.emitAccum < 0.05) continue;
      b.driver.emitAccum = 0;
      b.driver.writeSnapshot(b.state, b.id, lightsOn);
      b.stateT = nowMs;
      b.fresh = hasHumans;
    }
  }
}
