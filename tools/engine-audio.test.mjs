import assert from 'node:assert/strict';
import test from 'node:test';
import { engineProfile } from '../src/core/engine-profiles.js';
import { CAR_BY_ID } from '../src/vehicle/carspecs.js';

const sampleRate = 48000;
let Engine;
globalThis.sampleRate = sampleRate;
globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.port = {};
  }
};
globalThis.registerProcessor = (_name, processor) => { Engine = processor; };
await import('../src/core/engine-worklet.js');

function fixture(initial) {
  const spec = CAR_BY_ID.gt;
  return new Engine({ processorOptions: { profile: engineProfile(spec.sound, spec), init: { ...initial, gain: 1 } } });
}

function render(engine, seconds) {
  const channels = [new Float32Array(128), new Float32Array(128)];
  let peak = 0, rpmPeak = 0, throttlePeak = 0, samples = 0, energy = 0;
  for (let time = 0; time < seconds; time += 128 / sampleRate) {
    assert.equal(engine.process([], [channels]), true);
    rpmPeak = Math.max(rpmPeak, engine.rpm);
    throttlePeak = Math.max(throttlePeak, engine.thr);
    for (const channel of channels) {
      for (const sample of channel) {
        peak = Math.max(peak, Math.abs(sample));
        energy += sample * sample;
        samples++;
      }
    }
  }
  return { rpmPeak, throttlePeak, peak, rms: Math.sqrt(energy / samples) };
}

test('a rev match sweeps towards the gearbox target and tapers back to coasting', () => {
  const engine = fixture({ rpm: 3500, throttle: 0.03 });
  engine.set({ rpm: 5100, shift: -1, matchRpm: 5100 });
  const swell = render(engine, 0.13);
  assert.ok(swell.rpmPeak > 4750 && swell.rpmPeak <= 5100);
  assert.ok(swell.throttlePeak > 0.45 && swell.throttlePeak < 0.77);
  assert.ok(swell.rms > 0.01 && swell.peak < 0.94);
  const tail = render(engine, 0.28);
  assert.ok(tail.throttlePeak < swell.throttlePeak);
  assert.ok(engine.thr < 0.045);
  assert.ok(Math.abs(engine.rpm - 5100) < 8);
});

test('an impact cancels an ongoing rev match and ignores later shift transients', () => {
  const engine = fixture({ rpm: 3500 });
  engine.set({ shift: -1, matchRpm: 5200 });
  assert.ok(engine.blipDuration > 0);
  render(engine, 0.035);
  const preImpactRpm = engine.rpm;
  engine.set({ rpm: 900, throttle: 0, impact: true, shift: -1, matchRpm: 6100 });
  const postImpact = render(engine, 0.25);
  assert.ok(postImpact.rpmPeak < preImpactRpm);
  assert.ok(engine.rpm < 1500 && engine.thr < 0.02);
  assert.ok(postImpact.rms > 0 && postImpact.peak < 0.94);
  assert.equal(engine.shiftPop, 0);
  assert.equal(engine.blipDuration, 0);
  assert.equal(engine.pop, 0);
});

test('a passive gear change with no rev-match target never opens the throttle', () => {
  const engine = fixture({ rpm: 1700, throttle: 0 });
  engine.set({ rpm: 2100, shift: -1, matchRpm: 0 });
  const roll = render(engine, 0.22);
  assert.equal(roll.throttlePeak, 0);
  assert.ok(engine.rpm > 2050 && engine.rpm <= 2100);
});
