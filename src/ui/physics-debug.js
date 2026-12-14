import { PHYSICS_HZ } from '../config.js';

const WHEELS = ['FL', 'FR', 'RL', 'RR'];

export class PhysicsDebug {
  constructor(parent) {
    this.parent = parent;
    this.panel = null;
    this.elapsed = 0;
    this.fps = 0;
  }

  toggle() {
    if (!this.panel) {
      this.panel = document.createElement('pre');
      this.panel.className = 'physics-debug';
      this.panel.setAttribute('aria-label', 'DrivePhysicsLab telemetry');
      this.panel.hidden = true;
      this.parent.append(this.panel);
    }
    this.panel.hidden = !this.panel.hidden;
    this.elapsed = 1;
  }

  update(dt, physics, frameSeconds = dt) {
    if (!this.panel || this.panel.hidden) return;
    const fps = 1 / Math.max(0.001, frameSeconds);
    this.fps += (fps - this.fps) * Math.min(1, dt * 5);
    this.elapsed += dt;
    if (this.elapsed < 0.1) return;
    this.elapsed = 0;
    const gear = physics.gear < 0 ? 'R' : physics.gear || 'N';
    const header = `DrivePhysicsLab  ·  ${Math.round(this.fps)} FPS  ·  ${(1000 / PHYSICS_HZ).toFixed(2)} ms\n` +
      `${(physics.speed * 3.6).toFixed(1)} km/h  ·  ${Math.round(physics.rpm)} RPM  ·  ${gear}  ·  ${(physics.steerAngle * 180 / Math.PI).toFixed(1)}°\n\n` +
      '    Contact    Slip     Travel    Fx / Fy (N)';
    const rows = physics.wheels.map((w, i) =>
      `${WHEELS[i]}  ${w.contact ? 'ground ' : 'air    '}  ${(w.longSlip * 100).toFixed(0).padStart(4)}%` +
      `   ${(w.compression * 1000).toFixed(0).padStart(4)} mm` +
      `   ${Math.round(w.longitudinalForce ?? 0)} / ${Math.round(w.lateralForce ?? 0)}`);
    this.panel.textContent = [header, ...rows].join('\n');
  }
}
