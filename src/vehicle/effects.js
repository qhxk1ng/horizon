// Particle effects (tyre smoke, dust, sparks, splashes) as instanced camera-facing
// billboards, plus skid-mark ribbons.
import * as THREE from 'three';
import { makeSmokeTexture, makeSmokeDetailTexture } from '../world/textures.js';
import { fogUniforms } from '../world/sky.js';
import { SURFACE_INFO } from '../world/surfaces.js';
import { clamp, lerp } from '../core/math.js';
import { SandEffects, SandTracks } from './sand-effects.js';
import { SnowEffects } from './snow-effects.js';
import { SURF } from '../world/worldgen.js';

const TYRE_SMOKE_CORE = [0.94, 0.94, 0.93];
const TYRE_SMOKE_WAKE = [0.9, 0.92, 0.94];
const TYRE_SMOKE_LOCK = [0.76, 0.77, 0.79];
const DUST_RATE = { dirt: 1, gravel: 1, sand: 1, dry: 0.8, ash: 0.8, field: 0.55, rock: 0.4, verge: 0.4, grass: 0.18, forest: 0.25 };
const QUALITY_RATE = { low: 0.55, medium: 0.78, high: 1.0, ultra: 1.2 };
const WIND_DIR = new THREE.Vector2(0.92, 0.38).normalize();
const UP = new THREE.Vector3(0, 1, 0);
const TYRE_PUFFS = [
  { rate: 49, cap: 5, trail: false },
  { rate: 23, cap: 3, trail: true },
];

const MAX_SMOKE = 2400;
const MAX_SPRAY = 1200;
const MAX_SPARKS = 256;
const SPARK_STREAK = { stretch: 3.6, spin: 0 };
const SPARK_EMBER = { stretch: 0.65, spin: 0 };

const pVert = /* glsl */ `
attribute vec4 iPos;   // xyz, size
attribute vec4 iCol;   // rgb, alpha
attribute float iRot;
attribute vec4 iMeta;  // x: (tile+0.5)*flip, y: age01, z: groundY, w: seed
attribute vec4 iVel;   // xyz: velocity, w: stretch
uniform float uAtlas;
uniform vec3 uSunDir;
varying vec2 vUv;
varying vec2 vDetailUv;
varying vec4 vCol;
varying vec4 vTileBounds;
varying vec2 vRot;
varying float vFlip;
varying float vAge;
varying float vGroundY;
varying float vViewDist;
varying vec2 vTyre;   // tyre smoke flag and puff diameter
varying vec3 vWorldPos;
varying vec3 vViewDir;
varying vec3 vSunDirView;
varying vec3 vUpView;
varying vec2 vMacroNormal;
#include <fog_pars_vertex>
void main() {
  vCol = iCol;
  vAge = iMeta.y;
  vGroundY = iMeta.z;
  vTyre = vec2( step( 1.0, iMeta.w ), iPos.w );
  float c = cos( iRot ), s = sin( iRot );
  vRot = vec2( c, s );
  vec2 quad = vec2( position.x * c - position.y * s, position.x * s + position.y * c ) * iPos.w;
  if ( iVel.w > 0.001 ) {
    vec2 velView = ( viewMatrix * vec4( iVel.xyz, 0.0 ) ).xy;
    float vl = length( velView );
    if ( vl > 0.05 ) {
      vec2 vDir = velView / vl;
      quad += vDir * dot( quad, vDir ) * iVel.w;
    }
  }
  vec4 mvCenter = viewMatrix * vec4( iPos.xyz, 1.0 );
  vec4 mvPosition = mvCenter;
  mvPosition.xy += quad;
  vViewDist = -mvPosition.z;
  float mvLen = length( mvCenter.xyz );
  vViewDir = mvLen > 1e-4 ? -mvCenter.xyz / mvLen : vec3( 0.0, 0.0, 1.0 );
  vec3 camRight = vec3( viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0] );
  vec3 camUp = vec3( viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1] );
  vWorldPos = iPos.xyz + camRight * quad.x + camUp * quad.y;
  vSunDirView = normalize( ( viewMatrix * vec4( uSunDir, 0.0 ) ).xyz );
  vUpView = normalize( ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );
  vec2 localPos = position.xy * 1.3;
  vMacroNormal = vec2( localPos.x * c - localPos.y * s, localPos.x * s + localPos.y * c );

  if ( uAtlas > 0.5 ) {
    float flip = iMeta.x < 0.0 ? -1.0 : 1.0;
    vFlip = flip;
    float tile = floor( abs( iMeta.x ) );
    float col = mod( tile, 4.0 );
    float row = floor( tile * 0.25 );
    vec2 origin = vec2( col, row ) * 0.25;
    float pad = 1.5 / 512.0;
    vTileBounds = vec4( origin + pad, origin + 0.25 - pad );
    float u = flip < 0.0 ? 1.0 - uv.x : uv.x;
    vUv = origin + vec2( u, uv.y ) * 0.25;
    float seed = fract( iMeta.w );
    vDetailUv = uv * 1.45 + vec2( seed * 3.7 + vAge * 0.14, seed * 7.1 - vAge * 0.24 );
  } else {
    vFlip = 1.0;
    vTileBounds = vec4( 0.0, 0.0, 1.0, 1.0 );
    vUv = uv;
    vDetailUv = uv;
  }
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const pFrag = /* glsl */ `
uniform sampler2D map;
uniform sampler2D detailMap;
uniform float additive;
uniform float uAtlas;
uniform vec3 uSunLight;
uniform vec3 uSkyLight;
uniform vec3 uGroundLight;
uniform vec3 uHeadPos;
uniform vec3 uHeadDir;
uniform float uHeadOn;
uniform vec3 uTailPos;
uniform vec3 uTailDir;
uniform vec3 uTailColor;
uniform float uTailOn;
varying vec2 vUv;
varying vec2 vDetailUv;
varying vec4 vCol;
varying vec4 vTileBounds;
varying vec2 vRot;
varying float vFlip;
varying float vAge;
varying float vGroundY;
varying float vViewDist;
varying vec2 vTyre;
varying vec3 vWorldPos;
varying vec3 vViewDir;
varying vec3 vSunDirView;
varying vec3 vUpView;
varying vec2 vMacroNormal;
#include <fog_pars_fragment>
void main() {
  if ( uAtlas < 0.5 ) {
    vec4 t = texture2D( map, vUv );
    float a = t.a * vCol.a * smoothstep( 0.35, 1.0, vViewDist );
    if ( a < 0.004 ) discard;
    gl_FragColor = vec4( vCol.rgb * mix( 1.0, t.a * 2.0, additive ), a );
    #include <fog_fragment>
    return;
  }

  vec4 det = texture2D( detailMap, vDetailUv );
  bool tyre = vTyre.x > 0.5;
  vec2 curl = ( det.rg - 0.5 ) * ( tyre ? 0.017 + 0.052 * vAge : 0.012 + 0.036 * vAge );
  vec2 puffUv = clamp( vUv + curl, vTileBounds.xy, vTileBounds.zw );
  vec4 tex = texture2D( map, puffUv );

  float camFade = smoothstep( 0.75, 2.5, vViewDist );

  float a;
  vec3 lit;
  if ( tyre ) {
    // Treat the atlas as optical thickness. The thin outer filaments break
    // up first, while dense overlaps stay soft and let light scatter through.
    float thickness = pow( tex.a, 1.0 + vAge * 0.8 ) * mix( 0.62, 1.35, det.b );
    float smokeFade = smoothstep( 0.0, 0.035, vAge ) * ( 1.0 - smoothstep( 0.16, 1.0, vAge ) );
    float road = smoothstep( -0.035, 0.065 + vTyre.y * 0.11, vWorldPos.y - vGroundY );
    a = ( 1.0 - exp( -thickness * vCol.a * smokeFade ) ) * road * camFade;
    if ( a < 0.004 ) discard;
    // Estimate light penetrating the cloud from the sun-facing side.
    vec2 sun = vec2( dot( vSunDirView.xy, vRot ), dot( vSunDirView.xy, vec2( -vRot.y, vRot.x ) ) );
    vec2 lightUv = clamp( puffUv + vec2( vFlip * sun.x, sun.y ) * 0.025, vTileBounds.xy, vTileBounds.zw );
    float towardSun = texture2D( map, lightUv ).a;
    float transmission = exp( -1.7 * mix( tex.a, towardSun, 0.8 ) );
    float forward = pow( max( dot( -vViewDir, vSunDirView ), 0.0 ), 4.0 );
    float lift = smoothstep( 0.02, 0.95, vWorldPos.y - vGroundY );
    vec3 ambient = mix( uGroundLight, uSkyLight, 0.33 + lift * 0.50 ) * ( 0.69 + 0.14 * transmission );
    lit = vCol.rgb * ( ambient + uSunLight * ( 0.13 + transmission * ( 0.64 + 0.42 * forward ) ) );
  } else {
    float fadeIn = smoothstep( 0.0, 0.05, vAge );
    float fadeOut = pow( max( 0.0, 1.0 - vAge ), 1.35 );
    float erode = smoothstep( 0.24, 1.0, vAge ) * 0.44;
    float shape = smoothstep( erode, erode + 0.34, tex.a * mix( 0.85, 1.15, det.b ) );
    float groundFade = smoothstep( -0.14, 0.22, vWorldPos.y - vGroundY );
    a = shape * vCol.a * fadeIn * fadeOut * groundFade * camFade;
    if ( a < 0.004 ) discard;
    vec2 nLocal = tex.rg * 2.0 - 1.0;
    nLocal.x *= vFlip;
    vec2 nRot = vec2( nLocal.x * vRot.x - nLocal.y * vRot.y, nLocal.x * vRot.y + nLocal.y * vRot.x );
    vec2 nXY = mix( vMacroNormal, nRot, 0.74 );
    float nz = sqrt( max( 0.08, 1.0 - min( 0.92, dot( nXY, nXY ) * 0.72 ) ) );
    vec3 nView = normalize( vec3( nXY, nz ) );
    float sunWrap = clamp( ( dot( nView, vSunDirView ) + 0.62 ) / 1.62, 0.0, 1.0 );
    float ao = mix( 0.68, 1.06, tex.b );
    float backLit = pow( max( dot( -vViewDir, vSunDirView ), 0.0 ), 4.0 ) * ( 1.0 - tex.a * 0.55 ) * 0.58;
    float skyMix = dot( nView, vUpView ) * 0.5 + 0.5;
    vec3 ambient = mix( uGroundLight, uSkyLight, skyMix );
    lit = vCol.rgb * ( ambient * ao + uSunLight * ( sunWrap * ( 0.72 + 0.28 * tex.b ) + backLit ) );
  }

  if ( uHeadOn > 0.05 ) {
    vec3 toP = vWorldPos - uHeadPos;
    float hd = length( toP );
    float cone = smoothstep( 0.82, 0.96, dot( toP / max( hd, 1e-3 ), uHeadDir ) );
    float att = smoothstep( 0.5, 2.0, hd ) * ( 1.0 - smoothstep( 3.0, 36.0, hd ) );
    lit += vCol.rgb * vec3( 1.0, 0.94, 0.84 ) * cone * att * uHeadOn * 0.85;
  }
  if ( uTailOn > 0.01 ) {
    vec3 toP = vWorldPos - uTailPos;
    float td = length( toP );
    float cone = smoothstep( 0.05, 0.72, dot( toP / max( td, 1e-3 ), uTailDir ) );
    float att = 1.0 - smoothstep( 0.38, tyre ? 3.8 : 7.5, td );
    if ( tyre ) att *= 0.57;
    lit += vCol.rgb * uTailColor * cone * att * uTailOn;
  }

  gl_FragColor = vec4( lit, a );
  #include <fog_fragment>
}`;

class ParticlePool {
  constructor(texture, blending, lit = true, opts = {}) {
    const max = opts.max ?? 1400;
    const atlas = opts.atlas ?? false;
    this.max = max;
    this.atlas = atlas;
    this.world = opts.world || null;

    const base = new THREE.PlaneGeometry(1, 1);
    const g = new THREE.InstancedBufferGeometry();
    g.index = base.index;
    g.setAttribute('position', base.attributes.position);
    g.setAttribute('uv', base.attributes.uv);

    this.iPos = new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 4);
    this.iCol = new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 4);
    this.iRot = new THREE.InstancedBufferAttribute(new Float32Array(max), 1);
    this.iMeta = new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 4);
    this.iVel = new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 4);
    this.streamed = [this.iPos, this.iCol, this.iRot, this.iVel];
    if (atlas) this.streamed.push(this.iMeta);
    this.iPos.setUsage(THREE.DynamicDrawUsage);
    this.iCol.setUsage(THREE.DynamicDrawUsage);
    this.iRot.setUsage(THREE.DynamicDrawUsage);
    this.iMeta.setUsage(THREE.DynamicDrawUsage);
    this.iVel.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iPos', this.iPos);
    g.setAttribute('iCol', this.iCol);
    g.setAttribute('iRot', this.iRot);
    g.setAttribute('iMeta', this.iMeta);
    g.setAttribute('iVel', this.iVel);
    g.instanceCount = 0;

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        ...fogUniforms(),
        map: { value: texture },
        detailMap: { value: opts.detailMap || texture },
        additive: { value: blending === THREE.AdditiveBlending ? 1 : 0 },
        uAtlas: { value: atlas ? 1 : 0 },
        uSunDir: { value: new THREE.Vector3(0.35, 0.7, 0.45).normalize() },
        uSunLight: { value: new THREE.Vector3(0.82, 0.8, 0.76) },
        uSkyLight: { value: new THREE.Vector3(0.28, 0.32, 0.38) },
        uGroundLight: { value: new THREE.Vector3(0.18, 0.17, 0.15) },
        uHeadPos: { value: new THREE.Vector3() },
        uHeadDir: { value: new THREE.Vector3(0, 0, 1) },
        uHeadOn: { value: 0 },
        uTailPos: { value: new THREE.Vector3() },
        uTailDir: { value: new THREE.Vector3(0, 0, -1) },
        uTailColor: { value: new THREE.Vector3(1.0, 0.14, 0.06) },
        uTailOn: { value: 0 },
      },
      vertexShader: pVert,
      fragmentShader: pFrag,
      transparent: true,
      depthWrite: false,
      blending,
      fog: lit,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    this.geo = g;
    this.p = [];
    for (let i = 0; i < max; i++) this.p.push({ alive: false });
    this.cursor = 0;
    this.span = 0;
    this.count = 0;
    this.emitted = 0;
    this.windX = 0;
    this.windZ = 0;
  }

  spawn(x, y, z, vx, vy, vz, size, grow, life, r, g, b, a, drag = 1.5, gravity = -0.3, opts = null) {
    const p = this.p[this.cursor];
    this.cursor = (this.cursor + 1) % this.max;
    this.span = Math.min(this.max, this.span + 1);
    p.alive = true;
    p.x = x;
    p.y = y;
    p.z = z;
    p.vx = vx;
    p.vy = vy;
    p.vz = vz;
    p.size = size;
    p.grow = grow;
    p.life = life;
    p.age = 0;
    p.r = r;
    p.g = g;
    p.b = b;
    p.a = a;
    p.drag = drag;
    p.gravity = gravity;
    p.rot = Math.random() * 6.2831853;
    p.spin = opts?.spin ?? (Math.random() - 0.5) * 1.4;
    p.tile = opts?.tile ?? (Math.floor(Math.random() * 16) + 0.5) * (Math.random() < 0.5 ? -1 : 1);
    p.seed = Math.random();
    p.groundY = opts?.groundY ?? y - 0.2;
    p.stretch = opts?.stretch ?? 0;
    p.growDecay = opts?.growDecay ?? (this.atlas && grow > 0 ? 0.85 : 0);
    p.tyreSmoke = opts?.tyreSmoke ?? false;
    p.spawnFraction = opts?.spawnFraction ?? 0;
    p.groundX = x;
    p.groundZ = z;
    this.emitted++;
  }

  setFallbackLight(lightMul) {
    const u = this.material.uniforms;
    u.uSunDir.value.set(0.35, 0.72, 0.45).normalize();
    u.uSunLight.value.set(0.76 * lightMul, 0.74 * lightMul, 0.7 * lightMul);
    u.uSkyLight.value.set(0.28 * lightMul, 0.32 * lightMul, 0.38 * lightMul);
    u.uGroundLight.value.set(0.18 * lightMul, 0.17 * lightMul, 0.15 * lightMul);
    u.uHeadOn.value = 0;
    u.uTailOn.value = 0;
  }

  update(dt, lightMul) {
    if (!this.span) return;
    let n = 0;
    const P = this.iPos.array;
    const C = this.iCol.array;
    const R = this.iRot.array;
    const M = this.iMeta.array;
    const V = this.iVel.array;
    const windDamp = this.atlas ? 1 - Math.exp(-0.55 * dt) : 0;

    // Walk the occupied portion oldest-to-newest, preserving alpha draw order.
    const start = (this.cursor - this.span + this.max) % this.max;
    let first = this.span;
    for (let k = 0; k < this.span; k++) {
      const p = this.p[(start + k) % this.max];
      if (!p.alive) continue;
      // Keep a shared fade age for particles submitted in the same frame.
      // Emission timing controls their first movement along the road.
      const step = dt * (1 - p.spawnFraction);
      p.spawnFraction = 0;
      p.age += dt;
      if (p.age >= p.life) {
        p.alive = false;
        continue;
      }
      if (!n) first = k;
      const d = Math.exp(-p.drag * step);
      p.vx *= d;
      p.vz *= d;
      if (this.atlas && p.gravity >= -0.5) {
        p.vx += (this.windX - p.vx) * windDamp * 0.28;
        p.vz += (this.windZ - p.vz) * windDamp * 0.28;
      }
      if (p.tyreSmoke) {
        const curl = Math.min(p.age * 2.2, 1) * step;
        const phase = p.seed * Math.PI * 2 + p.age * 2.2;
        p.vx += ((this.windX - p.vx) * 0.46 + Math.cos(phase) * 0.64) * curl;
        p.vz += ((this.windZ - p.vz) * 0.46 + Math.sin(phase) * 0.64) * curl;
      }
      p.vy = p.vy * d + p.gravity * step;
      p.x += p.vx * step;
      p.y += p.vy * step;
      p.z += p.vz * step;
      p.size = Math.max(0.01, p.size + p.grow * step);
      if (p.growDecay > 0) p.grow *= Math.exp(-p.growDecay * step);
      p.rot += p.spin * step;
      if (this.atlas) p.spin *= Math.exp(-0.4 * dt);

      if (this.atlas && p.gravity >= -0.5) {
        // Keep grounded smoke following the road without a terrain query for
        // every puff on every frame while the cloud hangs over the same spot.
        if ((!p.tyreSmoke || (p.x - p.groundX) ** 2 + (p.z - p.groundZ) ** 2 > 0.22)
            && this.world?.hf && typeof this.world.height === 'function') {
          p.groundY = this.world.height(p.x, p.z);
          p.groundX = p.x;
          p.groundZ = p.z;
        }
        const minCenterY = p.groundY + p.size * (p.tyreSmoke ? 0.17 : 0.26);
        if (p.y < minCenterY) {
          p.y = lerp(p.y, minCenterY, Math.min(1, dt * 8));
          if (p.vy < 0) p.vy *= 0.25;
        }
      }

      const t = p.age / p.life;
      P[n * 4] = p.x;
      P[n * 4 + 1] = p.y;
      P[n * 4 + 2] = p.z;
      P[n * 4 + 3] = p.size;

      if (this.atlas) {
        C[n * 4] = p.r;
        C[n * 4 + 1] = p.g;
        C[n * 4 + 2] = p.b;
        C[n * 4 + 3] = p.a;
        M[n * 4] = p.tile;
        M[n * 4 + 1] = t;
        M[n * 4 + 2] = p.groundY;
        M[n * 4 + 3] = p.seed + (p.tyreSmoke ? 1 : 0);
      } else {
        const fade = 1 - t;
        C[n * 4] = p.r * lightMul;
        C[n * 4 + 1] = p.g * lightMul * (1 - t * 0.48);
        C[n * 4 + 2] = p.b * lightMul * fade;
        C[n * 4 + 3] = p.a * fade * fade;
      }
      V[n * 4] = p.vx;
      V[n * 4 + 1] = p.vy;
      V[n * 4 + 2] = p.vz;
      V[n * 4 + 3] = p.stretch * Math.exp(-t * (p.tyreSmoke ? 3.5 : this.atlas ? 5.5 : 1.8));
      R[n] = p.rot;
      n++;
    }
    this.span -= first;
    this.geo.instanceCount = n;
    if (n) this.upload(n);
    this.count = n;
  }

  upload(count) {
    for (const attribute of this.streamed) {
      attribute.clearUpdateRanges();
      attribute.addUpdateRange(0, count * attribute.itemSize);
      attribute.needsUpdate = true;
    }
  }
}

// ------------------------------------------------------------------ skid marks
const MAX_SKID = 3000;
class SkidMarks {
  constructor() {
    const g = new THREE.BufferGeometry();
    this.pos = new Float32Array(MAX_SKID * 4 * 3);
    this.alpha = new Float32Array(MAX_SKID * 4);
    const idx = new Uint32Array(MAX_SKID * 6);
    for (let i = 0; i < MAX_SKID; i++) {
      const v = i * 4;
      idx.set([v, v + 1, v + 2, v + 1, v + 3, v + 2], i * 6);
    }
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('alpha', new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    this.geo = g;
    this.material = new THREE.ShaderMaterial({
      uniforms: { ...fogUniforms(), color: { value: new THREE.Color(0.02, 0.02, 0.02) } },
      vertexShader: `attribute float alpha; varying float vA;
        #include <fog_pars_vertex>
        void main(){ vA = alpha; vec4 mvPosition = modelViewMatrix * vec4(position,1.0); gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
        }`,
      fragmentShader: `uniform vec3 color; varying float vA;
        #include <fog_pars_fragment>
        void main(){ gl_FragColor = vec4(color, vA);
        #include <fog_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      fog: true,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -6,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.cursor = 0;
    this.last = new Map();
  }

  // add a segment for a wheel key
  add(key, x, y, z, rx, rz, width, a) {
    const prev = this.last.get(key);
    const lx = x - rx * width * 0.5,
      lz = z - rz * width * 0.5;
    const hx = x + rx * width * 0.5,
      hz = z + rz * width * 0.5;
    if (prev && Math.hypot(prev.x - x, prev.z - z) < 4 && Math.hypot(prev.x - x, prev.z - z) > 0.25) {
      const i = this.cursor;
      this.cursor = (this.cursor + 1) % MAX_SKID;
      const v = i * 4;
      const P = this.pos;
      P.set([prev.lx, prev.y, prev.lz, prev.hx, prev.y, prev.hz, lx, y, lz, hx, y, hz], v * 3);
      this.alpha[v] = this.alpha[v + 1] = prev.a;
      this.alpha[v + 2] = this.alpha[v + 3] = a;
      this.geo.attributes.position.needsUpdate = true;
      this.geo.attributes.alpha.needsUpdate = true;
      this.last.set(key, { x, y, z, lx, lz, hx, hz, a });
    } else if (!prev || Math.hypot(prev.x - x, prev.z - z) >= 4) {
      this.last.set(key, { x, y, z, lx, lz, hx, hz, a });
    }
  }

  lift(key) {
    this.last.delete(key);
  }
}

// ------------------------------------------------------------------ manager
export class Effects {
  constructor(scene, world) {
    const smokeTex = makeSmokeTexture();
    const detailTex = makeSmokeDetailTexture();
    this.smoke = new ParticlePool(smokeTex, THREE.NormalBlending, true, { max: MAX_SMOKE, atlas: true, detailMap: detailTex, world });
    // road spray in the wet has its own pool, so a wet race can't starve the tyre smoke
    this.spray = new ParticlePool(smokeTex, THREE.NormalBlending, true, { max: MAX_SPRAY, atlas: true, detailMap: detailTex, world });
    this.wet = 0; // how wet the roads are (src/game/weather.js)
    this.sparks = new ParticlePool(makeSparkTexture(), THREE.AdditiveBlending, false, { max: MAX_SPARKS, atlas: false });
    this.skids = new SkidMarks();
    this.sand = new SandEffects(world, this.smoke);
    this.snow = new SnowEffects(world, this.smoke);
    this.soilTracks = world?.detailTex ? new SandTracks(world, world.detailTex) : null;
    scene.add(this.smoke.mesh, this.spray.mesh, this.sparks.mesh, this.skids.mesh);
    scene.add(this.sand.group);
    scene.add(this.snow.group);
    if (this.soilTracks) scene.add(this.soilTracks.mesh);
    this.light = 1;
    this.qualityRate = 1;
    this.prevWheelPos = new Map();
    this._envSynced = false;
    this._r = new THREE.Vector3();
    this._f = new THREE.Vector3();
    this._smokeForward = new THREE.Vector3();
    this._smokeSide = new THREE.Vector3();
    this._sunDir = new THREE.Vector3();
    this._tailPos = new THREE.Vector3();
    this._tailDir = new THREE.Vector3();
  }

  setQuality(name) {
    this.qualityRate = QUALITY_RATE[name] ?? 1;
  }

  syncEnvironment(env, lamp = null, player = null, climate = null) {
    if (!env) return;
    this._envSynced = true;
    this._sunDir.subVectors(env.sun.position, env.sun.target.position);
    if (this._sunDir.lengthSq() < 1e-6) this._sunDir.set(0.3, 0.7, 0.4);
    this._sunDir.normalize();

    const sunScale = Math.min(env.sun.intensity, 3.4) * 0.25;
    const flash = env.flash || 0;
    const sr = env.sun.color.r * sunScale + flash * 0.45;
    const sg = env.sun.color.g * sunScale + flash * 0.5;
    const sb = env.sun.color.b * sunScale + flash * 0.62;

    const hemiScale = 0.16 + env.hemi.intensity * 0.48;
    const kr = env.hemi.color.r * hemiScale + flash * 0.25;
    const kg = env.hemi.color.g * hemiScale + flash * 0.28;
    const kb = env.hemi.color.b * hemiScale + flash * 0.35;

    const gr = env.hemi.groundColor.r * (0.14 + env.hemi.intensity * 0.35);
    const gg = env.hemi.groundColor.g * (0.14 + env.hemi.intensity * 0.35);
    const gb = env.hemi.groundColor.b * (0.14 + env.hemi.intensity * 0.35);

    const windSpeed = 0.4 + (climate?.wind ?? 0) * 2.8;
    const wx = WIND_DIR.x * windSpeed;
    const wz = WIND_DIR.y * windSpeed;

    let tailOn = 0;
    let tailBrake = 0;
    if (player?.root?.visible && !player.interior) {
      const darkOrNight = Math.max(env.nightFactor || 0, (climate?.dark ?? 0) * 0.55);
      tailBrake = player.braking || 0;
      tailOn = darkOrNight * (env.lightsOn ? 0.55 : 0.15) + tailBrake * (0.18 + 0.95 * darkOrNight);
      if (tailOn > 0.01) {
        const st = player.spec.style;
        const rearZ = -(st.WB * player.spec.wf + st.ro);
        this._tailDir.set(0, -0.05, -1).applyQuaternion(player.root.quaternion).normalize();
        this._tailPos.set(0, 0.62 - player.physics.cgH, rearZ).applyQuaternion(player.root.quaternion).add(player.root.position);
      }
    }

    for (const pool of [this.smoke, this.spray]) {
      const u = pool.material.uniforms;
      u.uSunDir.value.copy(this._sunDir);
      u.uSunLight.value.set(sr, sg, sb);
      u.uSkyLight.value.set(kr, kg, kb);
      u.uGroundLight.value.set(gr, gg, gb);
      pool.windX = wx;
      pool.windZ = wz;
      if (lamp?.on) {
        u.uHeadOn.value = 1;
        u.uHeadPos.value.copy(lamp.pos);
        u.uHeadDir.value.copy(lamp.dir);
      } else {
        u.uHeadOn.value = 0;
      }
      u.uTailOn.value = tailOn;
      if (tailOn > 0.01) {
        u.uTailPos.value.copy(this._tailPos);
        u.uTailDir.value.copy(this._tailDir);
        u.uTailColor.value.set(1.0 + tailBrake * 0.35, 0.12, 0.05);
      }
    }
  }

  // per-frame wheel effects for a vehicle
  vehicle(v, dt, intensity = 1) {
    const p = v.physics;
    const speed = p.speed;
    const stepDt = Math.min(0.05, dt);
    const L = this._r;
    const F = this._f;
    F.set(0, 0, 1).applyQuaternion(p.quat);
    L.set(1, 0, 0).applyQuaternion(p.quat);
    const st = v.spec.style;

    for (let i = 0; i < 4; i++) {
      const w = p.wheels[i];
      const key = v.root.id * 4 + i;
      const looseSoil = w.contact && (w.surface === SURF.DIRT || w.surface === SURF.DIRTROAD ||
        w.surface === SURF.MUD || w.surface === SURF.GRAVEL);
      if (looseSoil && speed > 0.6 && this.soilTracks) {
        const point = w.point;
        const steer = w.steer || 0;
        const c = Math.cos(steer), s = Math.sin(steer);
        const width = i < 2 ? st.wheelW : (st.wheelWr ?? st.wheelW);
        const strength = (w.surface === SURF.MUD ? 0.9 : 0.63) + (w.slip || 0) * 0.25;
        this.soilTracks.add(key, point.x, point.z, L.x * c + F.x * s, L.z * c + F.z * s, width, strength);
      } else this.soilTracks?.lift(key);
      if (!w.contact) {
        this.skids.lift(key);
        this.sand.lift(key);
        this.snow.lift(key);
        this.prevWheelPos.delete(key);
        continue;
      }
      const surf = SURFACE_INFO[w.surface] || SURFACE_INFO[0];
      if (surf.name === 'sand') {
        this.snow.lift(key);
        this.skids.lift(key);
        this.prevWheelPos.delete(key);
        this.sand.wheel(v, w, i, dt, intensity);
        continue;
      }
      this.sand.lift(key);
      if (surf.name === 'snow') {
        this.skids.lift(key);
        this.prevWheelPos.delete(key);
        this.snow.wheel(v, w, i, dt, intensity);
        continue;
      }
      this.snow.lift(key);

      const slip = w.slip || 0;
      const spin = w.spinning || 0;
      const locked = w.locked || 0;
      const paved = !surf.offroad || surf.name === 'verge';
      const wet = paved ? this.wet : 0;

      const skidA = paved ? Math.max(0, slip - 0.35) * 0.9 * (1 - 0.65 * wet)
        : looseSoil && this.soilTracks ? 0 : Math.min(0.35, speed / 60) * 0.5;
      if (skidA > 0.04 && speed > 1) {
        this.skids.add(key, w.point.x, w.point.y + 0.03, w.point.z, L.x, L.z, st.wheelW * 0.95, Math.min(0.6, skidA) * (paved ? 1 : 0.5));
      } else this.skids.lift(key);

      // track wheel contact point for continuous interpolated emission
      let prev = this.prevWheelPos.get(key);
      if (!prev || Math.hypot(w.point.x - prev.x, w.point.z - prev.z) >= 4) {
        prev = { x: w.point.x, y: w.point.y, z: w.point.z, remainder: [0, 0] };
        this.prevWheelPos.set(key, prev);
      }

      if (paved) {
        if (wet > 0.06 && speed > 5) this.sprayFrom(p, w, i, speed, wet * intensity, stepDt);
        this.pavedSmoke(p, w, i, st, F, L, prev, slip, spin, locked, wet, intensity, stepDt);
      } else {
        prev.remainder.fill(0);
        this.offroadDust(p, w, surf, prev.x, prev.y, prev.z, speed, slip, intensity, stepDt);
      }
      prev.x = w.point.x;
      prev.y = w.point.y;
      prev.z = w.point.z;
    }
  }

  pavedSmoke(p, w, i, st, F, L, prev, slip, spin, locked, wet, intensity, dt) {
    const wheelR = w.r ?? (i < 2 ? st.wheelR : (st.wheelRr ?? st.wheelR)) ?? 0.35;
    const wheelW = (i < 2 ? st.wheelW : (st.wheelWr ?? st.wheelW)) ?? 0.26;
    const treadSpeed = (w.omega || 0) * wheelR;
    const wheelSpeed = w.vLong ?? p.forwardSpeed;
    const treadSlip = Math.abs(treadSpeed - wheelSpeed);
    const scrubSpeed = Math.abs(w.vLat ?? p.speed * 0.35) + locked * Math.abs(wheelSpeed);
    const wheelspin = spin * clamp((treadSlip - 0.7) / 7.5, 0, 1);
    const scrub = clamp((slip - 0.3) / 0.7, 0, 1) * clamp(scrubSpeed / 4.5, 0, 1);
    const smoke = Math.max(wheelspin, scrub * 0.88);
    const load = w.Fz === undefined ? 1 : clamp(w.Fz / 1400, 0.1, 1);
    const dryness = (1 - 0.91 * wet) ** 2;
    const power = smoke * load * dryness * intensity * this.qualityRate;
    if (power <= 0.005) {
      prev.remainder.fill(0);
      return;
    }

    const steer = w.steer || 0;
    const normal = w.normal ?? UP;
    const forward = this._smokeForward.copy(F).multiplyScalar(Math.cos(steer)).addScaledVector(L, -Math.sin(steer))
      .projectOnPlane(normal).normalize();
    const sideways = this._smokeSide.crossVectors(normal, forward);
    const dir = Math.sign((wheelspin > scrub ? treadSpeed : wheelSpeed) || treadSpeed || 1);
    const side = Math.sign(w.x) || 1;
    const jet = 1.4 + Math.min(3.1, treadSlip * wheelspin * 0.21) + scrub * 0.85;
    const tone = locked && wheelspin < 0.2 ? TYRE_SMOKE_LOCK : null;

    for (let layer = 0; layer < TYRE_PUFFS.length; layer++) {
      const { rate, cap, trail } = TYRE_PUFFS[layer];
      const advance = rate * power * dt;
      const carry = prev.remainder[layer];
      const total = carry + advance;
      const whole = Math.floor(total);
      prev.remainder[layer] = total - whole;
      const count = Math.min(whole, cap);
      for (let k = 0; k < count; k++) {
        // Place emissions where the tyre was when their sampling interval
        // elapsed, keeping the trail joined at varying render frame rates.
        const u = Math.min(1, (k + 1 - carry) / advance);
        const groundY = lerp(prev.y, w.point.y, u);
        const back = dir * wheelR * (0.46 + (trail ? 0.26 : 0) + Math.random() * 0.33);
        const lateral = (Math.random() - 0.5) * wheelW * (trail ? 1.28 : 0.62);
        const lift = (trail ? 0.16 : 0.075) + Math.random() * (trail ? 0.12 : 0.065);
        const speed = jet * (trail ? 0.62 : 1) * (0.82 + Math.random() * 0.36);
        const spread = side * 0.26 + (Math.random() - 0.5) * (trail ? 2.2 : 1.15);
        const drift = trail ? 0.34 : 0.45;
        const bright = tone ?? (trail ? TYRE_SMOKE_WAKE : TYRE_SMOKE_CORE);
        const variation = 0.94 + Math.random() * 0.09;
        this.smoke.spawn(
          lerp(prev.x, w.point.x, u) - forward.x * back + sideways.x * lateral + normal.x * lift,
          groundY - forward.y * back + sideways.y * lateral + normal.y * lift,
          lerp(prev.z, w.point.z, u) - forward.z * back + sideways.z * lateral + normal.z * lift,
          p.vel.x * drift - forward.x * dir * speed + sideways.x * spread,
          (trail ? 0.49 : 0.22) + Math.random() * (trail ? 0.48 : 0.24),
          p.vel.z * drift - forward.z * dir * speed + sideways.z * spread,
          (trail ? 0.57 : 0.34) + wheelW * 0.66 + Math.random() * (trail ? 0.25 : 0.16),
          (trail ? 1.34 : 1.72) + smoke * (trail ? 1.1 : 0.68),
          (trail ? 2.4 : 1.3) + Math.random() * (trail ? 1.15 : 0.48),
          bright[0] * variation, bright[1] * variation, bright[2] * variation,
          (trail ? 0.44 + smoke * 0.24 : 0.74 + smoke * 0.36) * (1 - wet * 0.7),
          trail ? 0.74 : 1.9, trail ? 0.45 : 0.30,
          { groundY, tyreSmoke: true, spawnFraction: u, stretch: (trail ? 0.44 : 0.91) + wheelspin * 0.45,
            growDecay: trail ? 0.68 : 1.55, spin: (Math.random() - 0.5) * (trail ? 1.75 : 1.05) }
        );
      }
    }
  }

  offroadDust(p, w, surf, px0, py0, pz0, speed, slip, intensity, dt) {
    const k = DUST_RATE[surf.name] ?? 0.5;
    const rate = (Math.min(1, speed / 25) * 12 + slip * 22) * k * intensity * this.qualityRate;
    const count = sampleCount(rate * dt, 4);
    const col = surf.dust;
    for (let i = 0; i < count; i++) {
      const u = (i + Math.random()) / Math.max(1, count);
      const sx = lerp(px0, w.point.x, u);
      const sy = lerp(py0, w.point.y, u);
      const sz = lerp(pz0, w.point.z, u);
      const jitter = 0.3;
      const tint = 0.92 + Math.random() * 0.14;
      this.smoke.spawn(
        sx + (Math.random() - 0.5) * jitter,
        sy + 0.22,
        sz + (Math.random() - 0.5) * jitter,
        p.vel.x * 0.25 + (Math.random() - 0.5) * 2,
        0.75 + Math.random() * 1.15,
        p.vel.z * 0.25 + (Math.random() - 0.5) * 2,
        0.75 + Math.random() * 0.2,
        2.3,
        1.4 + Math.random() * 0.8,
        col[0] * tint,
        col[1] * tint,
        col[2] * tint,
        0.34,
        1.4,
        0.14,
        { groundY: sy }
      );
    }
  }

  // a mist of road water thrown up behind a tyre, more at speed and off the rear wheels
  sprayFrom(p, w, i, speed, wet, dt) {
    let n = (speed - 5) * 1.3 * wet * (i >= 2 ? 1.5 : 0.7) * dt * this.qualityRate;
    const count = sampleCount(n, 4);
    for (let k = 0; k < count; k++) {
      this.spray.spawn(
        w.point.x - p.vel.x * 0.02 + (Math.random() - 0.5) * 0.4,
        w.point.y + 0.15 + Math.random() * 0.2,
        w.point.z - p.vel.z * 0.02 + (Math.random() - 0.5) * 0.4,
        p.vel.x * 0.55 + (Math.random() - 0.5) * 2.5,
        0.8 + Math.random() * 1.8,
        p.vel.z * 0.55 + (Math.random() - 0.5) * 2.5,
        0.5,
        2.4,
        0.7 + Math.random() * 0.6,
        0.8,
        0.82,
        0.85,
        0.12 + 0.14 * wet,
        2.4,
        -1.2,
        { groundY: w.point.y, stretch: 0.25 }
      );
    }
  }

  sparksAt(x, y, z, vx, vz, strength, dt, burst) {
    const count = burst
      ? sampleCount(Math.min(30, 5 + strength * 0.92) * this.qualityRate, 30)
      : sampleCount((12 + strength * 3) * dt * this.qualityRate, 5);
    for (let i = 0; i < count; i++) {
      const streak = i % 3 !== 2;
      const spread = burst ? 11 : 5;
      const along = burst ? 0.27 : 0.42;
      this.sparks.spawn(
        x, y, z,
        vx * along + (Math.random() - 0.5) * spread,
        Math.random() * (burst ? 4.8 : 2.1) + 0.8,
        vz * along + (Math.random() - 0.5) * spread,
        streak ? 0.085 : 0.13, -0.05,
        streak ? 0.16 + Math.random() * 0.14 : 0.31 + Math.random() * 0.21,
        1, streak ? 0.85 : 0.57, streak ? 0.55 : 0.19,
        1, 0.85, -14, streak ? SPARK_STREAK : SPARK_EMBER
      );
    }
  }

  splash(x, y, z, speed) {
    for (let i = 0; i < 60; i++) {
      this.smoke.spawn(x + (Math.random() - 0.5) * 3, y, z + (Math.random() - 0.5) * 3, (Math.random() - 0.5) * 6, 3 + Math.random() * speed * 0.3, (Math.random() - 0.5) * 6, 1.2, 2.2, 1.5, 0.85, 0.92, 0.95, 0.7, 1.2, -6, { groundY: y });
    }
  }

  // white water thrown up by a wheel or the hull pushing through water
  wake(x, y, z, vx, vz, strength = 1) {
    const n = 1 + Math.floor(Math.random() * 3 * strength);
    for (let i = 0; i < n; i++) {
      this.smoke.spawn(x + (Math.random() - 0.5) * 0.6, y + 0.05, z + (Math.random() - 0.5) * 0.6, vx * 0.35 + (Math.random() - 0.5) * 3, 1.2 + Math.random() * 2.5 * strength, vz * 0.35 + (Math.random() - 0.5) * 3, 0.5, 1.5, 0.7 + Math.random() * 0.4, 0.86, 0.92, 0.95, 0.55, 1.4, -7, { groundY: y });
    }
  }

  debris(x, y, z, vx, vz, col = [0.5, 0.4, 0.3], count = 14) {
    for (let i = 0; i < count; i++) {
      this.smoke.spawn(x, y + 0.5, z, vx * 0.5 + (Math.random() - 0.5) * 6, 2 + Math.random() * 4, vz * 0.5 + (Math.random() - 0.5) * 6, 0.35, 0.6, 1.2 + Math.random(), col[0], col[1], col[2], 0.8, 0.8, -9, { groundY: y });
    }
  }

  update(dt, lightLevel) {
    if (!this._envSynced) {
      this.smoke.setFallbackLight(lightLevel);
      this.spray.setFallbackLight(lightLevel);
    }
    this._envSynced = false;
    this.smoke.update(dt, lightLevel);
    this.spray.update(dt, lightLevel);
    this.sparks.update(dt, 3);
    this.sand.update(dt, lightLevel);
    this.snow.update(dt, lightLevel);
    this.soilTracks?.update(dt, lightLevel);
  }
}

function sampleCount(expected, cap) {
  if (expected <= 0) return 0;
  const whole = Math.floor(expected);
  const count = whole + (Math.random() < expected - whole ? 1 : 0);
  return count > cap ? cap : count;
}

function makeSparkTexture() {
  const S = 32;
  const data = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const r = Math.hypot(x - 15.5, y - 15.5) / 16;
      const i = (y * S + x) * 4;
      if (r >= 1) {
        data[i + 3] = 0;
        continue;
      }
      const core = clamp(1 - r / 0.3, 0, 1);
      const halo = Math.pow(1 - r, 1.8);
      data[i] = 255;
      data[i + 1] = Math.round(lerp(130, 255, core));
      data[i + 2] = Math.round(lerp(25, 255, core * core));
      data[i + 3] = Math.round(halo * 255);
    }
  }
  const t = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  t.needsUpdate = true;
  return t;
}
