// WebAudio sound engine: synthesized engines, tyres, wind, impacts, UI and a radio bus.
// Engines run in an AudioWorklet (engine-worklet.js) that fires each cylinder in its real
// firing order through a modelled exhaust; the older oscillator engine is the fallback.
import { clamp, lerp } from './math.js';
import { engineProfile } from './engine-profiles.js';
import engineWorkletUrl from './engine-worklet.js?url';

const PROFILES = {
  v8: { cyl: 8, sub: 0.9, saw: 0.55, sq: 0.25, noise: 0.35, cutoff: 900, rough: 0.35, drive: 3.2 },
  v8t: { cyl: 8, sub: 0.7, saw: 0.6, sq: 0.3, noise: 0.3, cutoff: 1300, rough: 0.2, drive: 2.6 },
  // flat-plane crank, naturally aspirated: a harder, higher-pitched howl than a cross-plane V8
  v8flat: { cyl: 8, sub: 0.3, saw: 0.72, sq: 0.4, noise: 0.24, cutoff: 2300, rough: 0.07, drive: 2.5 },
  v12: { cyl: 12, sub: 0.25, saw: 0.7, sq: 0.35, noise: 0.25, cutoff: 2400, rough: 0.08, drive: 2.2 },
  flat6: { cyl: 6, sub: 0.5, saw: 0.6, sq: 0.45, noise: 0.35, cutoff: 1800, rough: 0.2, drive: 2.8 },
  i6: { cyl: 6, sub: 0.35, saw: 0.65, sq: 0.25, noise: 0.25, cutoff: 1500, rough: 0.12, drive: 2.2 },
  i4: { cyl: 4, sub: 0.3, saw: 0.45, sq: 0.6, noise: 0.35, cutoff: 1400, rough: 0.2, drive: 2.6 },
  boxer: { cyl: 4, sub: 0.8, saw: 0.5, sq: 0.45, noise: 0.4, cutoff: 1100, rough: 0.6, drive: 3.0 },
  ev: { cyl: 0, sub: 0, saw: 0, sq: 0, noise: 0.05, cutoff: 4000, rough: 0, drive: 1 },
};

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.ready = false;
    this.vol = { master: 0.8, engine: 0.8, music: 0.45, sfx: 0.8 };
    this.engines = new Map();
  }

  // must be called from a user gesture
  init() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = (this.ctx = new AC());
    this.master = ctx.createGain();
    this.master.gain.value = this.vol.master;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.knee.value = 12;
    comp.ratio.value = 5;
    comp.attack.value = 0.004;
    comp.release.value = 0.18;
    this.master.connect(comp).connect(ctx.destination);
    this.engineBus = ctx.createGain();
    this.engineBus.gain.value = this.vol.engine;
    this.engineBus.connect(this.master);
    this.sfxBus = ctx.createGain();
    this.sfxBus.gain.value = this.vol.sfx;
    this.sfxBus.connect(this.master);
    this.musicBus = ctx.createGain();
    this.musicBus.gain.value = this.vol.music;
    this.musicBus.connect(this.master);
    // shared noise buffer
    const len = ctx.sampleRate * 2;
    this.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    this.shaperCurve = makeShaper(2.5);
    this.buildEnvLoops();
    this.ready = true;
    // engines created before the worklet module loads are upgraded once it is ready
    this.worklet = false;
    this.workletLoading = ctx.audioWorklet
      ? ctx.audioWorklet
          .addModule(engineWorkletUrl)
          .then(() => {
            this.worklet = true;
            for (const [id, e] of this.engines) if (!e.node && e.pr.cyl) this.upgradeEngine(id, e);
          })
          .catch((err) => console.warn('[horizon] engine worklet unavailable; using oscillator engines', err))
      : null;
  }

  setVolumes(v) {
    Object.assign(this.vol, v);
    if (!this.ready) return;
    const t = this.ctx.currentTime;
    this.master.gain.setTargetAtTime(this.vol.master, t, 0.05);
    this.engineBus.gain.setTargetAtTime(this.vol.engine, t, 0.05);
    this.sfxBus.gain.setTargetAtTime(this.vol.sfx, t, 0.05);
    this.musicBus.gain.setTargetAtTime(this.vol.music, t, 0.05);
  }

  noiseSource() {
    const s = this.ctx.createBufferSource();
    s.buffer = this.noiseBuf;
    s.loop = true;
    s.loopStart = Math.random();
    s.start(0, Math.random() * 1.5);
    return s;
  }

  buildEnvLoops() {
    const ctx = this.ctx;
    // tyre squeal: band-passed noise
    const tn = this.noiseSource();
    this.squealBP = ctx.createBiquadFilter();
    this.squealBP.type = 'bandpass';
    this.squealBP.frequency.value = 1100;
    this.squealBP.Q.value = 4.6;
    const bp2 = ctx.createBiquadFilter();
    bp2.type = 'bandpass';
    bp2.frequency.value = 2300;
    bp2.Q.value = 5.4;
    this.squealGain = ctx.createGain();
    this.squealGain.gain.value = 0;
    tn.connect(this.squealBP).connect(this.squealGain);
    tn.connect(bp2).connect(this.squealGain);
    this.squealGain.connect(this.sfxBus);
    // gravel / dirt rumble
    const gn = this.noiseSource();
    this.gravelLP = ctx.createBiquadFilter();
    this.gravelLP.type = 'lowpass';
    this.gravelLP.frequency.value = 700;
    this.gravelGain = ctx.createGain();
    this.gravelGain.gain.value = 0;
    gn.connect(this.gravelLP).connect(this.gravelGain).connect(this.sfxBus);
    // wind
    const wn = this.noiseSource();
    this.windLP = ctx.createBiquadFilter();
    this.windLP.type = 'lowpass';
    this.windLP.frequency.value = 500;
    this.windGain = ctx.createGain();
    this.windGain.gain.value = 0;
    wn.connect(this.windLP).connect(this.windGain).connect(this.sfxBus);
    // rain: a hiss of drops on the land outside, a lower drumming on the roof from inside
    const pn = this.noiseSource();
    this.rainHP = ctx.createBiquadFilter();
    this.rainHP.type = 'highpass';
    this.rainHP.frequency.value = 600;
    this.rainLP = ctx.createBiquadFilter();
    this.rainLP.type = 'lowpass';
    this.rainLP.frequency.value = 7000;
    this.rainGain = ctx.createGain();
    this.rainGain.gain.value = 0;
    pn.connect(this.rainHP).connect(this.rainLP).connect(this.rainGain).connect(this.sfxBus);
    // weather wind: gusts in the trees and round the car, whatever the car's speed
    const gn2 = this.noiseSource();
    this.gustLP = ctx.createBiquadFilter();
    this.gustLP.type = 'lowpass';
    this.gustLP.frequency.value = 300;
    this.gustGain = ctx.createGain();
    this.gustGain.gain.value = 0;
    gn2.connect(this.gustLP).connect(this.gustGain).connect(this.sfxBus);
    // road rumble (tyre on asphalt)
    const rn = this.noiseSource();
    this.roadLP = ctx.createBiquadFilter();
    this.roadLP.type = 'lowpass';
    this.roadLP.frequency.value = 180;
    this.roadGain = ctx.createGain();
    this.roadGain.gain.value = 0;
    rn.connect(this.roadLP).connect(this.roadGain).connect(this.sfxBus);
    // circuit kerbs: a buzz whose pitch follows speed over the ridges (~0.3 m apart)
    this.kerbOsc = ctx.createOscillator();
    this.kerbOsc.type = 'sawtooth';
    this.kerbOsc.frequency.value = 60;
    this.kerbLP = ctx.createBiquadFilter();
    this.kerbLP.type = 'lowpass';
    this.kerbLP.frequency.value = 420;
    this.kerbGain = ctx.createGain();
    this.kerbGain.gain.value = 0;
    this.kerbOsc.connect(this.kerbLP).connect(this.kerbGain).connect(this.sfxBus);
    this.kerbOsc.start();
    // metal scraping along a wall or rail: gritty band-passed noise
    const sn = this.noiseSource();
    this.scrapeBP = ctx.createBiquadFilter();
    this.scrapeBP.type = 'bandpass';
    this.scrapeBP.frequency.value = 2600;
    this.scrapeBP.Q.value = 1.6;
    this.scrapeGain = ctx.createGain();
    this.scrapeGain.gain.value = 0;
    sn.connect(this.scrapeBP).connect(this.scrapeGain).connect(this.sfxBus);
  }

  // level 0..1 while the car slides along something solid
  updateScrape(level, speed) {
    if (!this.ready) return;
    const t = this.ctx.currentTime;
    this.scrapeGain.gain.setTargetAtTime(clamp(level, 0, 1) * 0.28, t, level > 0 ? 0.02 : 0.08);
    this.scrapeBP.frequency.setTargetAtTime(1800 + Math.min(speed, 40) * 45 + Math.random() * 400, t, 0.03);
  }

  // --------------------------------------------------------------- engines
  createEngine(id, profileName, positional = false, spec = null) {
    if (!this.ready) return null;
    if (this.worklet && profileName !== 'ev') return this.createWorkletEngine(id, profileName, positional, spec);
    const e = this.createOscEngine(id, profileName, positional, spec);
    if (e) Object.assign(e, { profileName, spec, positional });
    return e;
  }

  // positional output chain shared by both engine kinds
  engineOutput(positional) {
    const ctx = this.ctx;
    const out = ctx.createGain();
    out.gain.value = 0;
    let panner = null;
    if (positional) {
      panner = ctx.createPanner();
      panner.panningModel = 'equalpower';
      panner.distanceModel = 'inverse';
      panner.refDistance = 8;
      panner.rolloffFactor = 1.4;
      out.connect(panner).connect(this.engineBus);
    } else out.connect(this.engineBus);
    return { out, panner };
  }

  createWorkletEngine(id, profileName, positional, spec) {
    const ctx = this.ctx;
    const node = new AudioWorkletNode(ctx, 'engine-synth', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2], processorOptions: { profile: engineProfile(profileName, spec) } });
    const { out, panner } = this.engineOutput(positional);
    out.gain.value = 1;
    node.connect(out);
    const e = { id, node, out, panner, profileName, spec, positional, last: {} };
    this.engines.set(id, e);
    return e;
  }

  // swap an oscillator engine for the synthesized one when the worklet finishes loading
  upgradeEngine(id, old) {
    this.removeEngine(id);
    this.createWorkletEngine(id, old.profileName, old.positional, old.spec);
  }

  createOscEngine(id, profileName, positional = false, spec = null) {
    const ctx = this.ctx;
    const pr = PROFILES[profileName] ?? { ...PROFILES.v8, cyl: engineProfile(profileName, spec).fire.length };
    const out = ctx.createGain();
    out.gain.value = 0;
    let dest = this.engineBus;
    let panner = null;
    if (positional) {
      panner = ctx.createPanner();
      panner.panningModel = 'equalpower';
      panner.distanceModel = 'inverse';
      panner.refDistance = 8;
      panner.rolloffFactor = 1.4;
      panner.connect(this.engineBus);
      dest = panner;
    }
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = pr.cutoff;
    lp.Q.value = 0.72;
    const shaper = ctx.createWaveShaper();
    shaper.curve = makeShaper(pr.drive);
    shaper.oversample = '2x';
    const pre = ctx.createGain();
    pre.gain.value = 0.5;
    pre.connect(shaper).connect(lp).connect(out).connect(dest);
    const mk = (type, gain) => {
      const o = ctx.createOscillator();
      o.type = type;
      const g = ctx.createGain();
      g.gain.value = gain;
      o.connect(g).connect(pre);
      o.start();
      return { o, g };
    };
    const e = { id, pr, out, lp, pre, panner, oscs: [], throttle: 0, t: 0, pops: 0 };
    if (profileName === 'ev') {
      e.oscs.push(mk('sine', 0.35), mk('triangle', 0.12), mk('sine', 0.08));
      lp.frequency.value = 5000;
    } else {
      e.oscs.push(mk('sawtooth', pr.saw), mk('triangle', pr.sub), mk('triangle', pr.sq), mk('sawtooth', pr.saw * 0.22));
      // combustion noise
      const n = this.noiseSource();
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = 0.9;
      const ng = ctx.createGain();
      ng.gain.value = pr.noise;
      n.connect(bp).connect(ng).connect(pre);
      e.noise = n;
      e.noiseBP = bp;
      e.noiseG = ng;
      // roughness: amplitude modulation at half firing freq
      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      const lfoG = ctx.createGain();
      lfoG.gain.value = pr.rough * 0.35;
      lfo.connect(lfoG).connect(pre.gain);
      lfo.start();
      e.lfo = lfo;
    }
    // turbo whistle
    const tw = ctx.createOscillator();
    tw.type = 'sine';
    const twg = ctx.createGain();
    twg.gain.value = 0;
    tw.connect(twg).connect(out);
    tw.start();
    e.turbo = { o: tw, g: twg };
    this.engines.set(id, e);
    return e;
  }

  removeEngine(id) {
    const e = this.engines.get(id);
    if (!e) return;
    if (e.node) {
      e.out.gain.setTargetAtTime(0, this.ctx.currentTime, 0.05);
      setTimeout(() => {
        e.node.port.postMessage({ stop: true });
        e.node.disconnect();
        e.out.disconnect();
        e.panner?.disconnect();
      }, 300);
      this.engines.delete(id);
      return;
    }
    try {
      e.out.gain.setTargetAtTime(0, this.ctx.currentTime, 0.05);
      setTimeout(() => {
        e.oscs.forEach((x) => x.o.stop());
        e.turbo.o.stop();
        if (e.lfo) e.lfo.stop();
        e.noise?.stop();
        e.out.disconnect();
        e.panner?.disconnect();
      }, 300);
    } catch {}
    this.engines.delete(id);
  }

  // A shift event can include the target RPM for a rev match. Impact recovery
  // leaves the engine running but suppresses gearbox and overrun transients.
  updateEngine(id, rpm, throttle, load, boost, volume = 1, pos = null, spec = null, opts = null) {
    const e = this.engines.get(id);
    if (!e || !this.ready) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    if (e.node) {
      const m = e.last;
      m.rpm = rpm;
      m.throttle = throttle;
      m.load = load;
      m.boost = boost ?? 0;
      m.gain = volume;
      m.cut = !!opts?.cut;
      m.impact = !!opts?.impact;
      m.interior = opts?.interior ?? 0;
      m.shift = opts?.shift || 0;
      m.matchRpm = opts?.matchRpm || 0;
      e.node.port.postMessage(m);
      if (pos && e.panner) this.placePanner(e.panner, pos, t);
      return;
    }
    const pr = e.pr;
    const tc = opts?.impact ? 0.1 : 0.036;
    if (pr.cyl === 0) {
      const f = 60 + rpm * 0.055;
      e.oscs[0].o.frequency.setTargetAtTime(f, t, tc);
      e.oscs[1].o.frequency.setTargetAtTime(f * 1.5, t, tc);
      e.oscs[2].o.frequency.setTargetAtTime(f * 3.01, t, tc);
      e.out.gain.setTargetAtTime((0.07 + throttle * 0.18) * volume, t, 0.05);
    } else {
      const f = (Math.max(rpm, 600) / 60) * (pr.cyl / 2);
      e.oscs[0].o.frequency.setTargetAtTime(f, t, tc);
      e.oscs[1].o.frequency.setTargetAtTime(f * 0.5, t, tc);
      e.oscs[2].o.frequency.setTargetAtTime(f, t, tc);
      e.oscs[3].o.frequency.setTargetAtTime(f * 2.005, t, tc);
      e.noiseBP.frequency.setTargetAtTime(f * 3.2, t, tc);
      e.noiseG.gain.setTargetAtTime(pr.noise * (0.3 + throttle * 0.9), t, 0.03);
      e.lfo.frequency.setTargetAtTime(f * 0.5, t, tc);
      const cutoff = pr.cutoff * (0.55 + throttle * 0.68 + load * 0.25) + rpm * (opts?.interior ? 0.10 : 0.21);
      e.lp.frequency.setTargetAtTime(clamp(cutoff, 200, 9000), t, 0.03);
      const vol = (0.1 + throttle * 0.2 + (rpm / 9000) * 0.1) * volume;
      e.out.gain.setTargetAtTime(vol, t, 0.04);
      // exhaust pops when lifting at high rpm
      if (opts?.impact) e.pops = 0;
      else if (e.throttle > 0.7 && throttle < 0.15 && rpm > 4000) e.pops = 0.32;
      if (e.pops > 0 && Math.random() < 0.25) this.pop(volume * 0.7, e.panner);
      e.pops = Math.max(0, e.pops - 0.026);
    }
    // turbo whistle + blow-off
    if (boost !== undefined && boost !== null) {
      e.turbo.o.frequency.setTargetAtTime(1800 + boost * 5200, t, 0.05);
      e.turbo.g.gain.setTargetAtTime(boost * 0.03 * volume, t, 0.05);
      if (!opts?.impact && e.boost > 0.6 && throttle < 0.1) this.blowOff(volume * e.boost, e.panner);
      e.boost = throttle < 0.1 ? 0 : boost;
    } else {
      e.turbo.g.gain.setTargetAtTime(0, t, 0.05);
      e.boost = 0;
    }
    e.throttle = throttle;
    if (pos && e.panner) this.placePanner(e.panner, pos, t);
  }

  placePanner(panner, pos, t) {
    if (panner.positionX) {
      panner.positionX.setTargetAtTime(pos.x, t, 0.05);
      panner.positionY.setTargetAtTime(pos.y, t, 0.05);
      panner.positionZ.setTargetAtTime(pos.z, t, 0.05);
    } else panner.setPosition(pos.x, pos.y, pos.z);
  }

  setListener(pos, fwd, up) {
    if (!this.ready) return;
    const l = this.ctx.listener;
    const t = this.ctx.currentTime;
    if (l.positionX) {
      l.positionX.setTargetAtTime(pos.x, t, 0.02);
      l.positionY.setTargetAtTime(pos.y, t, 0.02);
      l.positionZ.setTargetAtTime(pos.z, t, 0.02);
      l.forwardX.setTargetAtTime(fwd.x, t, 0.02);
      l.forwardY.setTargetAtTime(fwd.y, t, 0.02);
      l.forwardZ.setTargetAtTime(fwd.z, t, 0.02);
      l.upX.setTargetAtTime(up.x, t, 0.02);
      l.upY.setTargetAtTime(up.y, t, 0.02);
      l.upZ.setTargetAtTime(up.z, t, 0.02);
    } else {
      l.setPosition(pos.x, pos.y, pos.z);
      l.setOrientation(fwd.x, fwd.y, fwd.z, up.x, up.y, up.z);
    }
  }

  // --------------------------------------------------------------- continuous env sounds
  // interior 0..1: from the driver's seat the wind is a muffled rush and the tyres rumble
  // through the floor
  updateEnv(speed, squeal, offroad, grounded, interior = 0, kerb = 0) {
    if (!this.ready) return;
    const t = this.ctx.currentTime;
    this.kerbGain.gain.setTargetAtTime(grounded && kerb > 0 && speed > 4 ? clamp(kerb * 2, 0, 1) * clamp(speed / 25, 0.3, 1) * 0.22 * (1 + interior * 0.3) : 0, t, 0.03);
    this.kerbOsc.frequency.setTargetAtTime(clamp(speed / 0.3, 20, 180), t, 0.03);
    const cabin = 1 - interior;
    this.squealGain.gain.setTargetAtTime(clamp(squeal, 0, 1) * 0.16 * (1 - offroad) * (1 - interior * 0.45), t, 0.04);
    this.squealBP.frequency.setTargetAtTime(900 + squeal * 500 + Math.sin(t * 13) * 60, t, 0.05);
    this.gravelGain.gain.setTargetAtTime(grounded ? (clamp(speed / 30, 0, 1) * 0.22 * offroad + squeal * 0.12 * offroad) * (1 + interior * 0.3) : 0, t, 0.05);
    this.gravelLP.frequency.setTargetAtTime((400 + speed * 12) * (1 - interior * 0.4), t, 0.1);
    const w = clamp(speed / 85, 0, 1);
    this.windGain.gain.setTargetAtTime(Math.pow(w, 1.6) * 0.2 * (0.55 + 0.45 * cabin), t, 0.1);
    this.windLP.frequency.setTargetAtTime((300 + speed * 18) * (0.45 + 0.55 * cabin), t, 0.1);
    this.roadGain.gain.setTargetAtTime(grounded ? clamp(speed / 40, 0, 1) * 0.12 * (1 - offroad) * (1 + interior * 0.8) : 0, t, 0.08);
  }

  // weather beds: rain / snow 0..1, wind 0..1 (already gusting), interior 0..1 (cockpit)
  setWeather(rain, snow, wind, interior = 0) {
    if (!this.ready) return;
    const t = this.ctx.currentTime;
    this.rainGain.gain.setTargetAtTime(Math.pow(rain, 0.8) * 0.15 * (1 - interior * 0.3), t, 0.5);
    this.rainHP.frequency.setTargetAtTime(interior ? 160 : 600, t, 0.2);
    this.rainLP.frequency.setTargetAtTime(interior ? 1600 : 7000, t, 0.2);
    this.gustGain.gain.setTargetAtTime((wind * wind * 0.08 + snow * 0.015) * (1 - interior * 0.55), t, 0.6);
    this.gustLP.frequency.setTargetAtTime(220 + wind * 520, t, 0.6);
  }

  // Thunder from a strike `dist` metres away: a sharp crack when it is close, then a long
  // rumble that rolls a few times (longer and duller the farther away it is).
  thunder(dist, power = 1) {
    if (!this.ready) return;
    const ctx = this.ctx;
    const near = 1 / (1 + dist / 700);
    const vol = power * (0.2 + 0.8 * near);
    const len = 2.6 + Math.min(4.5, dist / 800);
    if (dist < 1200) this.burst({ freq: 2400, q: 0.5, type: 'bandpass', dur: 0.4, gain: 0.45 * vol * near, attack: 0.003 });
    const s = ctx.createBufferSource();
    s.buffer = this.noiseBuf;
    s.loop = true;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 110 + 260 * near;
    lp.Q.value = 0.8;
    const g = ctx.createGain();
    const t = ctx.currentTime;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.9 * vol, t + 0.06 + (1 - near) * 0.6);
    for (let i = 1; i < 4; i++) g.gain.exponentialRampToValueAtTime(0.9 * vol * (0.3 + 0.55 * Math.random()), t + (len * i) / 4.4);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    s.connect(lp).connect(g).connect(this.sfxBus);
    s.start(t, Math.random() * 1.5);
    s.stop(t + len + 0.1);
  }

  // --------------------------------------------------------------- one-shots
  burst({ freq = 800, q = 1, type = 'lowpass', dur = 0.25, gain = 0.4, dest = null, attack = 0.002 }) {
    if (!this.ready) return;
    const ctx = this.ctx;
    const s = ctx.createBufferSource();
    s.buffer = this.noiseBuf;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    const t = ctx.currentTime;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f).connect(g).connect(dest || this.sfxBus);
    s.start(t, Math.random() * 1.5);
    s.stop(t + dur + 0.05);
  }

  pop(vol, panner) {
    this.burst({ freq: 300 + Math.random() * 500, q: 0.8, dur: 0.07 + Math.random() * 0.05, gain: 0.5 * vol, dest: panner || this.engineBus });
  }

  blowOff(vol, panner) {
    this.burst({ freq: 3200, q: 1.5, type: 'bandpass', dur: 0.35, gain: 0.25 * vol, dest: panner || this.engineBus, attack: 0.01 });
  }

  impact(strength) {
    if (!this.ready) return;
    const now = this.ctx.currentTime;
    if (now < (this.nextImpactSound ?? 0)) return;
    this.nextImpactSound = now + 0.095;
    const s = clamp(strength / 23, 0.14, 1);
    this.burst({ freq: 175 + 125 * s, q: 0.68, dur: 0.19 + s * 0.22, gain: 1.75 * s });
    this.burst({ freq: 650 + 640 * s, q: 0.85, type: 'bandpass', dur: 0.08 + s * 0.12, gain: 0.72 * s });
    if (strength > 11) this.burst({ freq: 3850, q: 1.05, type: 'bandpass', dur: 0.15 + s * 0.1, gain: 0.22 * s, attack: 0.006 });
  }

  smash() {
    this.burst({ freq: 1600, q: 1.2, type: 'bandpass', dur: 0.25, gain: 0.35 });
    this.burst({ freq: 500, q: 0.8, dur: 0.18, gain: 0.3 });
  }

  splash() {
    this.burst({ freq: 900, q: 0.5, dur: 1.2, gain: 0.6, attack: 0.02 });
  }

  tone(freq, dur, gain = 0.2, type = 'sine', endFreq = null, delay = 0, dest = null) {
    if (!this.ready) return;
    const ctx = this.ctx;
    const o = ctx.createOscillator();
    o.type = type;
    const g = ctx.createGain();
    const t = ctx.currentTime + delay;
    o.frequency.setValueAtTime(freq, t);
    if (endFreq) o.frequency.exponentialRampToValueAtTime(endFreq, t + dur);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(dest || this.sfxBus);
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  ui(kind) {
    if (!this.ready) return;
    switch (kind) {
      case 'move':
        this.tone(1400, 0.05, 0.05, 'sine');
        break;
      case 'select':
        this.tone(880, 0.08, 0.1, 'triangle');
        this.tone(1320, 0.12, 0.1, 'triangle', null, 0.06);
        break;
      case 'back':
        this.tone(700, 0.08, 0.08, 'triangle', 500);
        break;
      case 'notify':
        this.tone(1046, 0.18, 0.08, 'sine');
        this.tone(1568, 0.3, 0.07, 'sine', null, 0.08);
        break;
      case 'skill':
        this.tone(1760, 0.06, 0.05, 'square', null);
        break;
      case 'bank':
        [659, 784, 988, 1319].forEach((f, i) => this.tone(f, 0.25, 0.08, 'triangle', null, i * 0.07));
        break;
      case 'fail':
        this.tone(300, 0.4, 0.12, 'sawtooth', 150);
        break;
      case 'count':
        this.tone(440, 0.35, 0.18, 'square');
        break;
      case 'go':
        this.tone(880, 0.7, 0.2, 'square');
        break;
      case 'checkpoint':
        this.tone(1318, 0.12, 0.08, 'triangle');
        this.tone(1976, 0.2, 0.07, 'triangle', null, 0.05);
        break;
      case 'levelup':
        [523, 659, 784, 1046, 1318].forEach((f, i) => this.tone(f, 0.4, 0.1, 'triangle', null, i * 0.09));
        break;
      case 'horn':
        this.tone(415, 0.5, 0.15, 'square');
        this.tone(523, 0.5, 0.12, 'square');
        break;
      case 'star':
        this.tone(1568, 0.3, 0.1, 'triangle');
        break;
      case 'wheel':
        this.tone(2000 + Math.random() * 400, 0.03, 0.05, 'square');
        break;
    }
  }
}

function makeShaper(k) {
  const n = 1024;
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    c[i] = Math.tanh(x * k) / Math.tanh(k);
  }
  return c;
}

export function lerpVol(a, b, t) {
  return lerp(a, b, t);
}
