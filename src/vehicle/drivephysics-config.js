import { createVehicleGeometry, LabVehicleDynamics } from './drivephysics-engine.js';
import { clamp } from '../core/math.js';
import { torqueCurve } from './carspecs.js';

const RPM_PER_RADIAN = 60 / (2 * Math.PI);

export function drivePhysicsConfig(spec, wheels, center, half, bars) {
  const { style } = spec;
  const frontArea = style.W * style.H * 0.82;
  const pointsM = [];
  for (const x of [-1, 1]) {
    for (const y of [-1, 1]) {
      for (const z of [-1, 1]) {
        pointsM.push(x * (half.x - 0.04), center.y + y * (half.y - 0.04),
          -center.z + z * (half.z - 0.04) * (y > 0 ? 0.73 : 1));
      }
    }
  }
  return {
    geometry: createVehicleGeometry({
      wheelbase: style.WB,
      originHeight: spec.cgH,
      radius: style.wheelRr ?? style.wheelR,
      restLength: wheels[0].rest,
      frontArea,
      sideArea: style.L * style.H * 0.72,
      bodyScale: { x: style.W / 1.8, y: style.H / 1.5, z: style.L / 4.5 },
      wheels: wheels.map((w) => ({
        x: -w.local.x, y: w.local.y, z: -w.local.z,
        front: w.front, radius: w.r, width: w.front ? 0.24 : 0.28,
      })),
      chassisColliders: [{ type: 'roundedConvexHull', pointsM, radiusM: 0.04 }],
    }),
    tuning: {
      mass: spec.mass, frontWeight: spec.wf, centerHeight: spec.cgH,
      peakTorqueNm: spec.peakTorque, peakPowerPs: spec.powerKW / 0.73549875,
      engineMode: 'rated', drivetrain: spec.drive.toLowerCase(),
      speedLimitKph: spec.topKmh * 1.04,
      frontSpring: wheels[0].k / 1000, rearSpring: wheels[2].k / 1000,
      frontAntiRoll: bars[0] / 1000, rearAntiRoll: bars[1] / 1000,
      compression: (wheels[0].cBump + wheels[2].cBump) / 2,
      rebound: (wheels[0].cReb + wheels[2].cReb) / 2,
      grip: spec.grip, brake: spec.brake, tractionControl: true,
      targetSlip: spec.formula ? 0.09 : 0.12,
      rearPeakSlipDeg: spec.formula ? 5 : 6,
      rearDiffLockPct: spec.drive === 'FWD' ? 0 : 22,
      steering: (spec.steerScale ?? 1) * (spec.steeringLock ?? 0.56) / 0.56,
      dragCoefficient: spec.CdA / frontArea,
      frontLiftCoefficient: -spec.ClA * spec.wf / frontArea,
      rearLiftCoefficient: -spec.ClA * (1 - spec.wf) / frontArea,
    },
  };
}

// The SDK owns suspension, tyre forces, and rigid-body integration. Its engine
// hook receives Horizon's per-car crank curve and gearing, including 7/8 speeds.
export class HorizonDriveDynamics extends LabVehicleDynamics {
  constructor(geometry, owner) {
    super(geometry);
    this.owner = owner;
    this.rpm = owner.spec.idle;
  }

  reset() {
    super.reset();
    this.rpm = this.owner.spec.idle;
  }

  configure(vehicle) {
    super.configure(vehicle);
    const { spec } = this.owner;
    if (spec.drive === 'AWD' && Number.isFinite(spec.frontSplit)) {
      const frontShare = clamp(spec.frontSplit, 0, 1) * 0.5;
      this.driveShares = [frontShare, frontShare, 0.5 - frontShare, 0.5 - frontShare];
    }
  }

  selectDriveDirection() {
    return this.owner.driveDirection;
  }

  prepareSuspension(vehicle, dt) {
    const debris = this.owner.crashParts?.colliders;
    if (!debris?.size) return super.prepareSuspension(vehicle, dt);
    return super.prepareSuspension(vehicle, dt, collider =>
      collider.parent()?.handle !== vehicle.chassis.handle && !debris.has(collider.handle));
  }

  engineForce(request, tuning, speed, gear, dt) {
    const { spec } = this.owner;
    const ratio = Math.abs(this.owner.gearRatio());
    const coupled = this.drivenShaftSpeed() * ratio * RPM_PER_RADIAN;
    const pedal = this.owner.throttleOut;
    const launch = spec.launchRpm ?? Math.min(spec.redline * 0.36, 3000);
    const launchFloor = launch * pedal * clamp(1 - Math.abs(speed) / 11, 0, 1);
    const target = ratio ? Math.max(launchFloor, coupled, spec.idle) : spec.idle + pedal * (spec.redline - spec.idle);
    this.rpm += (Math.min(target, spec.redline * 1.02) - this.rpm) * (1 - Math.exp(-dt * 19));

    if (!ratio) return 0;
    const powerLimit = spec.powerKW * 1000 / Math.max(1, this.rpm / RPM_PER_RADIAN);
    const crank = spec.electric ? powerLimit : tuning.peakTorqueNm *
      torqueCurve(clamp(this.rpm / spec.redline, 0, 1), spec.tqPeak, spec.tqFall);
    if (!request) return 0;
    const limiter = clamp((spec.redline * 1.015 - coupled) / (spec.redline * 0.035), 0, 1);
    return Math.sign(request) * Math.min(crank, powerLimit, tuning.peakTorqueNm) * ratio * 0.9 * limiter / this.geometry.radius;
  }

  applyForces(vehicle, dt, drive, braking, handbrake) {
    super.applyForces(vehicle, dt, drive, braking, handbrake);
    this.owner.applyWaterForces(vehicle.chassis, dt);
    // Engine overrun only acts through an engaged drivetrain and loaded tyres.
    if (!drive && !braking && !handbrake && this.owner.gear && Math.abs(vehicle.speed) > 1) {
      const force = Math.min(this.owner.mass * 0.5, Math.abs(this.owner.gearRatio()) * this.owner.spec.peakTorque * 0.06);
      const load = this.wheels.reduce((sum, w, i) => sum + w.load * this.driveShares[i], 0);
      if (load > 0) {
        for (let i = 0; i < 4; i++) {
          const w = this.wheels[i];
          if (!w.contactForward || !this.driveShares[i]) continue;
          const f = -Math.sign(vehicle.speed) * force * w.load * this.driveShares[i] / load;
          const n = w.contactForward;
          vehicle.chassis.addForceAtPoint({ x: f * n.x, y: f * n.y, z: f * n.z }, w.contactPoint, true);
        }
      }
    }
  }
}
