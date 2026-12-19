import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_ORB_STYLE,
  hexToRgb01,
  normalizeClientOrbStyle,
  perceivedLuma,
  type AgentOrbStyle,
} from './orb-style';

export type ZeroOrbState =
  | 'idle'
  | 'sleep'
  | 'composing'
  | 'thinking'
  | 'scanning'
  | 'acting'
  | 'needs_you'
  | 'error';

export type ZeroOrbVisualState = ZeroOrbState;

export interface ResolveZeroOrbStateInput {
  sessionStatus?: string | null;
  isRunning?: boolean;
  hasError?: boolean;
  needsYou?: boolean;
  isComposing?: boolean;
  activeToolName?: string | null;
  activeToolInputPreview?: string | null;
  heartbeatPhase?: 'thinking' | 'generating_tool' | 'executing_tool' | null;
}

const SCANNING_TOOL_NAMES = new Set([
  'hi0_screenshot',
  'read_file',
  'glob_files',
  'grep_files',
  'hi0_search',
  'connector_search_tools',
]);

const SCANNING_CODE_RE = /\b(observe|eval|screenshot|inspect|snapshot)\b/i;

export function resolveZeroOrbState(input: ResolveZeroOrbStateInput): ZeroOrbState {
  const running = Boolean(input.isRunning) || input.sessionStatus === 'running';
  if (input.sessionStatus === 'error' || Boolean(input.hasError && !running)) {
    return 'error';
  }
  if (
    Boolean(input.needsYou) ||
    input.sessionStatus === 'waiting_question' ||
    input.sessionStatus === 'waiting_human'
  ) {
    return 'needs_you';
  }
  if (running) {
    const tool = (input.activeToolName ?? '').trim();
    if (tool) {
      if (SCANNING_TOOL_NAMES.has(tool)) {
        return 'scanning';
      }
      if (tool === 'hi0_execute' && SCANNING_CODE_RE.test(input.activeToolInputPreview ?? '')) {
        return 'scanning';
      }
      return 'acting';
    }
    return 'thinking';
  }
  if (input.isComposing) {
    return 'composing';
  }
  return 'idle';
}

export interface ZeroSpiritOrbProps {
  state: ZeroOrbState;
  orbStyle?: AgentOrbStyle | null;
  hovered?: boolean;
  /** Smoothed real-time vocal RMS energy in [0..1] (max of mic & model speech) during Live Duplex Voice. */
  voiceLevel?: number;
  /** Whether Live Duplex Voice mode is actively connected/listening. */
  liveVoiceActive?: boolean;
  /** Milliseconds of inactivity in idle before gently tilting (~22°) and closing crescent eyes to nap. */
  sleepAfterMs?: number;
  /** Disable cursor proximity gaze & sleep timer for static settings preview swatches. */
  interactive?: boolean;
}

const DEFAULT_SLEEP_MS = 18_000;
const SLEEP_TILT_RAD = (22 * Math.PI) / 180;

const VERT_QUAD = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAG_SCENE = `
precision highp float;
varying vec2 vUv;

uniform float uTime;
uniform vec3 uRot;
uniform float uEnergy;
uniform float uError;
uniform float uDark;
uniform vec3 uBodyColor;
uniform vec3 uAccentColor;
uniform float uMist;
uniform float uAura;
uniform float uSilhouette;
uniform float uPrism;
uniform float uScan;
uniform float uAct;
uniform float uNeedsYou;
uniform float uCompose;
uniform float uVoice;
uniform float uCustomTint;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 m = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    v += a * noise(p);
    p = m * p * 2.02 + vec2(1.7, 9.2);
    a *= 0.5;
  }
  return v;
}

vec2 rotCCW(vec2 v, float a) {
  float c = cos(a), s = sin(a);
  return vec2(v.x * c - v.y * s, v.x * s + v.y * c);
}

vec3 rot3D(vec3 v, float yaw, float pitch) {
  float cy = cos(yaw), sy = sin(yaw);
  vec3 v1 = vec3(v.x * cy + v.z * sy, v.y, -v.x * sy + v.z * cy);
  float cp = cos(pitch), sp = sin(pitch);
  return vec3(v1.x, v1.y * cp - v1.z * sp, v1.y * sp + v1.z * cp);
}

float smin(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / max(k, 0.0001), 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

// Exact 2D triangle signed distance (Inigo Quilez)
float sdTriangle(vec2 p, vec2 p0, vec2 p1, vec2 p2) {
  vec2 e0 = p1 - p0, e1 = p2 - p1, e2 = p0 - p2;
  vec2 v0 = p - p0,  v1 = p - p1,  v2 = p - p2;
  vec2 pq0 = v0 - e0 * clamp(dot(v0, e0) / max(dot(e0, e0), 0.00001), 0.0, 1.0);
  vec2 pq1 = v1 - e1 * clamp(dot(v1, e1) / max(dot(e1, e1), 0.00001), 0.0, 1.0);
  vec2 pq2 = v2 - e2 * clamp(dot(v2, e2) / max(dot(e2, e2), 0.00001), 0.0, 1.0);
  float s = sign(e0.x * e2.y - e0.y * e2.x);
  vec2 d = min(
    min(
      vec2(dot(pq0, pq0), s * (v0.x * e0.y - v0.y * e0.x)),
      vec2(dot(pq1, pq1), s * (v1.x * e1.y - v1.y * e1.x))
    ),
    vec2(dot(pq2, pq2), s * (v2.x * e2.y - v2.y * e2.x))
  );
  return -sqrt(max(d.x, 0.0)) * sign(d.y);
}

float evalSilhouetteSdf(vec2 q, float pulse, float t, float energy) {
  float dSphere = length(q) - 0.475 * pulse;
  if (uSilhouette < 0.005) {
    return dSphere;
  }

  // Wide plush cat/owl spirit head pivoting slightly forward in 3D so extreme gaze yaw keeps eyes inside the velvety cheek
  vec2 headPivot = vec2(sin(uRot.x) * 0.068, -sin(uRot.y) * 0.045) * pulse;
  vec2 qHead = q - vec2(0.0, 0.018) - headPivot;
  vec2 headRad = vec2(0.456, 0.368) * pulse;
  float dHead = (length(qHead / headRad) - 1.0) * min(headRad.x, headRad.y);

  // Full rounded-triangle cat/owl spirit ears placed slightly behind the front eye plane (z = -0.10)
  // so 3D yaw naturally juts the trailing ear wide and tucks the leading ear over the brow.
  float twitchL = sin(t * 1.28) * 0.010 * (0.3 + 0.7 * energy);
  float twitchR = cos(t * 1.16 + 1.1) * 0.010 * (0.3 + 0.7 * energy);

  vec2 lA = rot3D(vec3(-0.408, -0.015, -0.05), uRot.x, uRot.y).xy * pulse;
  vec2 lB = rot3D(vec3(-0.452 + twitchL, 0.462, -0.11), uRot.x, uRot.y).xy * pulse;
  vec2 lC = rot3D(vec3(-0.012, 0.248, -0.07), uRot.x, uRot.y).xy * pulse;

  vec2 rA = rot3D(vec3(0.408, -0.015, -0.05), uRot.x, uRot.y).xy * pulse;
  vec2 rB = rot3D(vec3(0.452 + twitchR, 0.462, -0.11), uRot.x, uRot.y).xy * pulse;
  vec2 rC = rot3D(vec3(0.012, 0.248, -0.07), uRot.x, uRot.y).xy * pulse;

  float cornerR = 0.046 * pulse;
  float dEarL = sdTriangle(q, lA, lB, lC) - cornerR;
  float dEarR = sdTriangle(q, rA, rB, rC) - cornerR;

  float dHeadEars = smin(dHead, min(dEarL, dEarR), 0.055 * pulse);

  // Organic asymmetric lower ink-wisp tail lobe drifting gently below the right-center cheek
  vec2 tailDrift = vec2(
    0.125 + sin(t * 0.62) * 0.036 - uRot.x * 0.09,
    -0.295 + cos(t * 0.52) * 0.024
  ) * pulse;
  vec2 qTail = q - tailDrift;
  vec2 tailRad = vec2(0.225, 0.235) * pulse;
  float dTail = (length(qTail / tailRad) - 1.0) * min(tailRad.x, tailRad.y);

  float dSpirit = smin(dHeadEars, dTail, 0.185 * pulse);
  return mix(dSphere, dSpirit, uSilhouette);
}

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  p.y -= 0.02;

  vec2 pr = rotCCW(p, uRot.z);

  float t = uTime;
  float energy = uEnergy;

  // Keep upper ear peaks crisp & geometric while cheeks, crown valley & lower tail breathe like ink smoke
  float earPeakMask = smoothstep(0.14, 0.36, pr.y) * smoothstep(0.15, 0.34, abs(pr.x)) * uSilhouette;
  float smokeMask = clamp(1.0 - earPeakMask, 0.0, 1.0);
  float lowerMask = smoothstep(0.20, -0.56, pr.y);
  float mistScale = 0.30 + 0.95 * uMist + 0.24 * uVoice;

  float breathX = (fbm(pr * 2.10 + vec2(t * 0.28, -t * 0.22)) - 0.5) * 0.048 * lowerMask * mistScale;
  float breathY = (fbm(pr * 2.00 + vec2(-t * 0.20, t * 0.30) + 3.7) - 0.5) * 0.042 * lowerMask * mistScale;
  float actBeat = 1.0 + sin(t * 4.2) * 0.014 * uAct;
  float vocalBeat = 1.0 + uVoice * 0.052 + sin(t * 9.2) * 0.014 * uVoice;
  float pulse = (1.0 + sin(t * (1.05 + energy * 1.05)) * (0.010 + 0.008 * energy)) * actBeat * vocalBeat;

  vec2 q = pr - vec2(breathX, breathY) * smokeMask;

  float rawSdf = evalSilhouetteSdf(q, pulse, t, energy);
  float inkWisp = (fbm(q * 3.4 + vec2(t * 0.24, -t * 0.29)) - 0.5)
    * (0.004 + 0.040 * lowerMask * smokeMask) * mistScale;
  float sdf = rawSdf + inkWisp;

  float luma = dot(uBodyColor, vec3(0.2126, 0.7152, 0.0722));
  float isLight = smoothstep(0.45, 0.62, luma);

  // Chromatic dispersion palette: electric cyan -> royal blue -> vivid violet -> warm magenta
  vec3 cCyan = mix(vec3(0.13, 0.83, 0.94), uAccentColor, uCustomTint * 0.32);
  vec3 cBlue = mix(vec3(0.23, 0.51, 0.96), uAccentColor, uCustomTint * 0.26);
  vec3 cViolet = mix(vec3(0.55, 0.36, 0.96), uAccentColor, uCustomTint * 0.25);
  vec3 cMagenta = mix(vec3(0.93, 0.28, 0.60), uAccentColor, uCustomTint * 0.30);

  // Outer smoky chromatic dispersion halo (straddling the ink-to-air boundary, suppressed on sharp ear tips)
  float warp1 = fbm(q * 2.5 + vec2(t * 0.26, -t * 0.20));
  float warp2 = fbm(q * 2.4 + vec2(-t * 0.18, t * 0.24) + 5.1);

  // Optical prism offset: cyan-blue refracts along outer-left/crown mist, violet-magenta along inner-left/right/tail mist
  vec2 dispAxis = rotCCW(vec2(-0.72, 0.48), sin(t * 0.35) * 0.45);
  float sdfCool = sdf + dot(dispAxis, vec2(0.026, -0.022)) + (warp1 - 0.5) * 0.036;
  float sdfWarm = sdf - dot(dispAxis, vec2(0.024, -0.020)) + (warp2 - 0.5) * 0.040;

  // On dark Abyss themes, allow a subtle whisper rim around the upper ear contour so the cat-ear silhouette separates cleanly from #05070A
  float haloMask = mix(smokeMask, max(smokeMask, 0.19), uDark);
  float coolSpread = 0.056 + 0.024 * uVoice;
  float warmSpread = 0.064 + 0.026 * uVoice;
  float coolBand = exp(-pow((sdfCool - 0.004) / coolSpread, 2.0)) * haloMask;
  float warmBand = exp(-pow((sdfWarm + 0.010) / warmSpread, 2.0)) * haloMask;

  // Angular modulation so cyan-blue and violet-magenta dance organically around the smoky aura
  float angle = atan(q.y + 0.06, q.x);
  float coolWave = 0.5 + 0.5 * cos(angle - 2.35 + sin(t * 0.42) * 0.7 + warp1 * 1.4);
  float warmWave = 0.5 + 0.5 * sin(angle * 1.3 + 0.6 - t * 0.38 + warp2 * 1.6);

  vec3 coolCol = mix(cBlue, cCyan, smoothstep(0.25, 0.85, coolWave));
  vec3 warmCol = mix(cViolet, cMagenta, smoothstep(0.22, 0.82, warmWave));

  float activeBoost = clamp(uPrism * 0.58 + uCompose * 0.32 + uAct * 0.46 + uScan * 0.38 + uVoice * 0.56 + uAura * 0.45, 0.0, 0.92);
  // Subtle living prism dispersion at rest (0.48 in Cloud, 0.62 in Abyss for crisp dark separation)
  float baseDispersion = mix(0.48, 0.62, uDark) * (1.0 - uNeedsYou * 0.85) * (1.0 - uError * 0.85);
  float chromaStrength = clamp(baseDispersion + activeBoost, 0.0, 1.15);

  float coolAlpha = coolBand * (0.38 + 0.62 * coolWave) * chromaStrength;
  float warmAlpha = warmBand * (0.42 + 0.58 * warmWave) * chromaStrength;

  // Needs-You warm amber-gold smoky aura & Error restrained crimson rim aura
  vec3 amberCol = mix(vec3(0.96, 0.60, 0.12), vec3(1.0, 0.82, 0.38), warmWave);
  float amberHalo = exp(-pow((sdf + 0.004) / 0.066, 2.0)) * haloMask * (0.72 + 0.28 * sin(t * 2.2)) * uNeedsYou;

  vec3 errCol = mix(vec3(0.82, 0.14, 0.24), vec3(0.96, 0.32, 0.40), coolWave);
  float errHalo = exp(-pow((sdf + 0.002) / 0.062, 2.0)) * haloMask * uError;

  // Solid velvety body mask + dark smoky ink skirt so Cloud chromatic halo looks like refracted dark ink mist
  float edgeWidth = mix(0.011, 0.024 + 0.058 * uMist, lowerMask * smokeMask);
  float inkAlpha = 1.0 - smoothstep(-edgeWidth * 0.65, edgeWidth * 0.90, sdf);
  float smokeSkirt = exp(-pow(max(0.0, sdf) / (0.055 + 0.035 * lowerMask), 1.65)) * smokeMask * 0.42 * (1.0 - isLight);

  // Dark ink body: 100% pure matte velvety void black across the entire inner head & ear seams
  // (ZERO SDF-gradient pinch crease and ZERO grey rubber-ball specular lighting!).
  vec3 darkCore = uBodyColor * 0.85;
  // Light porcelain body: gentle soft dome shading without ear-seam creases
  float softDome = clamp(1.0 - length(q * vec2(1.0, 1.05)) * 0.85, 0.0, 1.0);
  vec3 lightCore = mix(mix(uBodyColor * 0.94, uAccentColor, 0.20), uBodyColor, smoothstep(0.05, 0.85, softDome));
  vec3 baseBody = mix(darkCore, lightCore, isLight);

  // Protect deep void-black eye & inner-face contrast: chromatic tint only kisses the outer penumbra (sdf > -0.075)
  float innerVoidLock = smoothstep(-0.015, -0.085, sdf);
  float penumbraMask = (1.0 - innerVoidLock) * smokeMask;

  vec3 bodyCol = baseBody;
  bodyCol = mix(bodyCol, warmCol, clamp(warmAlpha * 0.68 * penumbraMask, 0.0, 0.68));
  bodyCol = mix(bodyCol, coolCol, clamp(coolAlpha * 0.64 * penumbraMask, 0.0, 0.66));

  if (uPrism > 0.01 || uAct > 0.01 || uVoice > 0.02) {
    float swirl = fbm(q * 2.8 + vec2(t * 0.36, -t * 0.30));
    vec3 aurora = mix(cCyan, cViolet, smoothstep(0.2, 0.75, swirl));
    aurora = mix(aurora, cMagenta, smoothstep(0.45, 0.92, 1.0 - swirl));
    float actPulse = uAct > 0.01 ? (0.65 + 0.35 * sin(t * 4.2)) : 1.0;
    float rimAurora = smoothstep(-0.14, 0.02, sdf) * smokeMask * max(max(uPrism, uAct * 0.85), uVoice * 0.90) * actPulse;
    bodyCol = mix(bodyCol, aurora, clamp(rimAurora * mix(0.62, 0.42, isLight), 0.0, 0.64));
  }

  if (uScan > 0.004) {
    float diag = q.x * 0.74 + q.y * 0.67;
    float sweep = mix(-0.72, 0.72, fract(t * 0.48));
    float delta = diag - sweep;
    float scanCore = exp(-delta * delta * 110.0);
    float scanTrail = exp(-max(0.0, -delta) * 7.8) * step(delta, 0.0) * 0.42;
    vec3 scanCol = mix(cMagenta, cCyan, smoothstep(-0.12, 0.05, delta));
    // Keep inner eye zone crisp (cap interior mix at 0.56 so pure-white eyes stay unmistakable)
    float scanCap = mix(0.84, 0.54, innerVoidLock);
    float scanAmt = clamp((scanCore * 0.90 + scanTrail) * uScan, 0.0, scanCap);
    bodyCol = mix(bodyCol, scanCol, scanAmt);
  }

  if (uNeedsYou > 0.004) {
    bodyCol = mix(bodyCol, amberCol, clamp(amberHalo * 0.82 * (1.0 - innerVoidLock * 0.82), 0.0, 0.72));
  }

  if (uError > 0.004) {
    bodyCol = mix(bodyCol, errCol, clamp(errHalo * 0.85 * (1.0 - innerVoidLock * 0.78), 0.0, 0.74));
  }

  // Composite outer chromatic dispersion + dark ink-smoke skirt around the velvety ink silhouette
  vec3 smokeTint = mix(darkCore, mix(cViolet, cBlue, 0.5) * 0.22, 0.55);
  vec3 haloPremul =
    smokeTint * smokeSkirt +
    coolCol * (coolAlpha * 0.58) +
    warmCol * (warmAlpha * 0.60) +
    amberCol * (amberHalo * 0.76) +
    errCol * (errHalo * 0.76);
  float haloAlpha = clamp(
    smokeSkirt + coolAlpha * 0.52 + warmAlpha * 0.54 + amberHalo * 0.70 + errHalo * 0.70,
    0.0,
    0.88
  );

  // Over operator: solid velvety ink body sits cleanly over the outer chromatic mist halo
  vec3 outPremul = bodyCol * inkAlpha + haloPremul * (1.0 - inkAlpha);
  float outAlpha = clamp(inkAlpha + haloAlpha * (1.0 - inkAlpha), 0.0, 1.0);

  gl_FragColor = vec4(outPremul, outAlpha);
}
`;

const FRAG_COMPOUND_BLUR = `
precision highp float;
varying vec2 vUv;

uniform sampler2D uTex;
uniform float uTime;
uniform float uRoll;
uniform float uEnergy;
uniform float uMist;
uniform float uSilhouette;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

vec2 rotCCW(vec2 v, float a) {
  float c = cos(a), s = sin(a);
  return vec2(v.x * c - v.y * s, v.x * s + v.y * c);
}

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  p.y -= 0.02;
  vec2 pr = rotCCW(p, uRoll);

  // Keep triangular cat-ear peaks crisp while crown valley, cheeks, and wispy lower tail billow into ink smoke
  float earPeakSharpness = smoothstep(0.12, 0.36, pr.y) * smoothstep(0.15, 0.34, abs(pr.x)) * uSilhouette;
  float mistMod = noise(pr * 2.6 + vec2(uTime * 0.20, -uTime * 0.25));
  float verticalSmoke = smoothstep(0.34, -0.52, pr.y);
  float valleyMist = smoothstep(0.26, 0.0, abs(pr.x)) * smoothstep(0.05, 0.36, pr.y) * 0.42 * uSilhouette;
  float rawWeight = clamp(verticalSmoke + valleyMist + (mistMod - 0.5) * 0.14 * verticalSmoke, 0.0, 1.0);
  float blurWeight = rawWeight * (1.0 - 0.88 * earPeakSharpness);

  float maxRadius = mix(0.008, 0.106, uMist) + 0.012 * uEnergy * uMist;
  float radius = mix(0.0035, maxRadius, pow(blurWeight, 1.45));

  const float GOLDEN = 2.39996323;
  vec4 acc = vec4(0.0);
  float wSum = 0.0;

  vec4 center = texture2D(uTex, vUv);
  acc += center * 1.55;
  wSum += 1.55;

  for (int i = 1; i <= 22; i++) {
    float fi = float(i);
    float frac = sqrt(fi / 22.0);
    float ang = fi * GOLDEN + uTime * 0.10;
    vec2 off = vec2(cos(ang), sin(ang)) * (frac * radius);
    off.y -= blurWeight * 0.0075 * uMist * frac;
    float w = exp(-frac * frac * 2.05);
    vec2 sampleUv = clamp(vUv + off, vec2(0.002), vec2(0.998));
    acc += texture2D(uTex, sampleUv) * w;
    wSum += w;
  }

  vec4 outCol = acc / wSum;
  float edgeGuard = 1.0 - smoothstep(0.84, 0.99, length(vUv * 2.0 - 1.0));
  gl_FragColor = outCol * edgeGuard;
}
`;

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkProgram(gl: WebGLRenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

function rotate3D(x: number, y: number, z: number, yaw: number, pitch: number, roll: number) {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const x1 = x * cy + z * sy;
  const y1 = y;
  const z1 = -x * sy + z * cy;

  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const x2 = x1;
  const y2 = y1 * cp - z1 * sp;
  const z2 = y1 * sp + z1 * cp;

  const cr = Math.cos(roll);
  const sr = Math.sin(roll);
  return {
    x: x2 * cr + y2 * sr,
    y: -x2 * sr + y2 * cr,
    z: z2,
  };
}

function sparkPath(cx: number, cy: number, rx: number, ry: number): string {
  const inner = 0.34;
  return [
    `M ${cx.toFixed(2)} ${(cy - ry).toFixed(2)}`,
    `Q ${(cx + rx * inner).toFixed(2)} ${(cy - ry * inner).toFixed(2)} ${(cx + rx).toFixed(2)} ${cy.toFixed(2)}`,
    `Q ${(cx + rx * inner).toFixed(2)} ${(cy + ry * inner).toFixed(2)} ${cx.toFixed(2)} ${(cy + ry).toFixed(2)}`,
    `Q ${(cx - rx * inner).toFixed(2)} ${(cy + ry * inner).toFixed(2)} ${(cx - rx).toFixed(2)} ${cy.toFixed(2)}`,
    `Q ${(cx - rx * inner).toFixed(2)} ${(cy - ry * inner).toFixed(2)} ${cx.toFixed(2)} ${(cy - ry).toFixed(2)} Z`,
  ].join(' ');
}

export function ZeroSpiritOrb({
  state,
  orbStyle,
  hovered = false,
  voiceLevel = 0,
  liveVoiceActive = false,
  sleepAfterMs = DEFAULT_SLEEP_MS,
  interactive = true,
}: ZeroSpiritOrbProps) {
  const style = normalizeClientOrbStyle(orbStyle ?? DEFAULT_ORB_STYLE);
  const rootRef = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const leftEllipseRef = useRef<SVGEllipseElement>(null);
  const rightEllipseRef = useRef<SVGEllipseElement>(null);
  const leftPathRef = useRef<SVGPathElement>(null);
  const rightPathRef = useRef<SVGPathElement>(null);
  const spinnerRef = useRef<SVGGElement>(null);

  const [idleSleeping, setIdleSleeping] = useState(false);
  const [webglReady, setWebglReady] = useState(true);

  const visualState: ZeroOrbVisualState =
    state === 'sleep'
      ? (hovered || liveVoiceActive) && interactive
        ? 'idle'
        : 'sleep'
      : state !== 'idle'
        ? state
        : idleSleeping && !hovered && !liveVoiceActive
          ? 'sleep'
          : 'idle';

  const visualStateRef = useRef<ZeroOrbVisualState>(visualState);
  visualStateRef.current = visualState;
  const styleRef = useRef(style);
  styleRef.current = style;
  const hoveredRef = useRef(hovered);
  hoveredRef.current = hovered;
  const voiceLevelRef = useRef(voiceLevel);
  voiceLevelRef.current = Number.isFinite(voiceLevel) ? Math.max(0, Math.min(1, voiceLevel)) : 0;
  const liveVoiceActiveRef = useRef(liveVoiceActive);
  liveVoiceActiveRef.current = Boolean(liveVoiceActive);

  const errorShakeStartRef = useRef<number>(0);
  const prevStateForShakeRef = useRef<ZeroOrbVisualState>(visualState);
  if (visualState === 'error' && prevStateForShakeRef.current !== 'error') {
    errorShakeStartRef.current = typeof performance !== 'undefined' ? performance.now() : 0;
  }
  prevStateForShakeRef.current = visualState;

  const pointerRef = useRef({ x: 0, y: 0, active: false });
  const renderOnceRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!interactive) {
      setIdleSleeping(false);
      return;
    }
    if (state !== 'idle' || hovered || liveVoiceActive) {
      setIdleSleeping(false);
      return;
    }
    const timer = window.setTimeout(() => setIdleSleeping(true), sleepAfterMs);
    return () => window.clearTimeout(timer);
  }, [state, hovered, liveVoiceActive, sleepAfterMs, interactive]);

  useEffect(() => {
    if (!interactive) return;
    const handleMove = (ev: PointerEvent) => {
      const el = rootRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = ev.clientX - cx;
      const dy = ev.clientY - cy;
      const dist = Math.hypot(dx, dy);
      if (dist > 380 || dist < 1) {
        pointerRef.current = { x: 0, y: 0, active: false };
        return;
      }
      const strength = Math.min(1, dist / 115) * (1 - Math.max(0, (dist - 190) / 190));
      pointerRef.current = {
        x: (dx / dist) * strength,
        y: (dy / dist) * strength,
        active: true,
      };
    };
    window.addEventListener('pointermove', handleMove, { passive: true });
    return () => window.removeEventListener('pointermove', handleMove);
  }, [interactive]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const reducedMotion = Boolean(
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
    );
    const gl = canvas.getContext('webgl', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      powerPreference: 'low-power',
    });

    if (!gl) {
      setWebglReady(false);
      return;
    }

    const sceneProg = linkProgram(gl, VERT_QUAD, FRAG_SCENE);
    const blurProg = linkProgram(gl, VERT_QUAD, FRAG_COMPOUND_BLUR);
    if (!sceneProg || !blurProg) {
      if (sceneProg) gl.deleteProgram(sceneProg);
      if (blurProg) gl.deleteProgram(blurProg);
      setWebglReady(false);
      return;
    }

    const FBO_SIZE = 256;
    const fboTex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, fboTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, FBO_SIZE, FBO_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fboTex, 0);

    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(fboTex);
      gl.deleteProgram(sceneProg);
      gl.deleteProgram(blurProg);
      setWebglReady(false);
      return;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const scenePosLoc = gl.getAttribLocation(sceneProg, 'aPos');
    const blurPosLoc = gl.getAttribLocation(blurProg, 'aPos');

    const sU = {
      time: gl.getUniformLocation(sceneProg, 'uTime'),
      rot: gl.getUniformLocation(sceneProg, 'uRot'),
      energy: gl.getUniformLocation(sceneProg, 'uEnergy'),
      error: gl.getUniformLocation(sceneProg, 'uError'),
      dark: gl.getUniformLocation(sceneProg, 'uDark'),
      bodyColor: gl.getUniformLocation(sceneProg, 'uBodyColor'),
      accentColor: gl.getUniformLocation(sceneProg, 'uAccentColor'),
      mist: gl.getUniformLocation(sceneProg, 'uMist'),
      aura: gl.getUniformLocation(sceneProg, 'uAura'),
      silhouette: gl.getUniformLocation(sceneProg, 'uSilhouette'),
      prism: gl.getUniformLocation(sceneProg, 'uPrism'),
      scan: gl.getUniformLocation(sceneProg, 'uScan'),
      act: gl.getUniformLocation(sceneProg, 'uAct'),
      needsYou: gl.getUniformLocation(sceneProg, 'uNeedsYou'),
      compose: gl.getUniformLocation(sceneProg, 'uCompose'),
      voice: gl.getUniformLocation(sceneProg, 'uVoice'),
      customTint: gl.getUniformLocation(sceneProg, 'uCustomTint'),
    };
    const bU = {
      tex: gl.getUniformLocation(blurProg, 'uTex'),
      time: gl.getUniformLocation(blurProg, 'uTime'),
      roll: gl.getUniformLocation(blurProg, 'uRoll'),
      energy: gl.getUniformLocation(blurProg, 'uEnergy'),
      mist: gl.getUniformLocation(blurProg, 'uMist'),
      silhouette: gl.getUniformLocation(blurProg, 'uSilhouette'),
    };

    const syncCanvasBackingSize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const hostSize = rootRef.current?.clientWidth || 62;
      const targetPx = Math.max(84, Math.min(256, Math.round(hostSize * 1.74 * dpr)));
      if (canvas.width !== targetPx || canvas.height !== targetPx) {
        canvas.width = targetPx;
        canvas.height = targetPx;
      }
      return targetPx;
    };

    let canvasPx = syncCanvasBackingSize();
    const resizeObs =
      typeof ResizeObserver !== 'undefined' && rootRef.current
        ? new ResizeObserver(() => {
            canvasPx = syncCanvasBackingSize();
          })
        : null;
    if (resizeObs && rootRef.current) {
      resizeObs.observe(rootRef.current);
    }

    let simTime = Math.random() * 10;
    let lastTs = performance.now();
    let yaw = 0;
    let yawV = 0;
    let pitch = 0;
    let pitchV = 0;
    let roll = 0;
    let rollV = 0;
    let energy = 0.22;
    let errorMix = 0;
    let prismMix = 0;
    let scanMix = 0;
    let actMix = 0;
    let needsYouMix = 0;
    let composeMix = 0;
    let voiceMix = 0;
    let silhouetteMix = styleRef.current.silhouette === 'sphere' ? 0 : 1;

    const initBody = hexToRgb01(styleRef.current.bodyColor);
    const initAccent = hexToRgb01(styleRef.current.accentColor);
    const curBody: [number, number, number] = [...initBody];
    const curAccent: [number, number, number] = [...initAccent];
    let curMist = styleRef.current.mistSoftness;
    let curAura = styleRef.current.auraIntensity;

    let nextBlinkAt = lastTs + 2400 + Math.random() * 2600;
    let blinkEndAt = 0;
    let nextPoseAt = lastTs + 3800 + Math.random() * 3600;
    let poseUntil = 0;
    let idlePose = { yaw: 0, pitch: 0, roll: 0 };

    // Wide-set expressive Inkling eyes matching ref_contact_sheet.png while staying cleanly inside the cheek at full 3D yaw
    const EYE_THETA = 0.43;
    const EYE_PHI = -0.05;
    const leftBase = {
      x: Math.sin(-EYE_THETA) * Math.cos(EYE_PHI),
      y: Math.sin(EYE_PHI),
      z: Math.cos(-EYE_THETA) * Math.cos(EYE_PHI),
    };
    const rightBase = {
      x: Math.sin(EYE_THETA) * Math.cos(EYE_PHI),
      y: Math.sin(EYE_PHI),
      z: Math.cos(EYE_THETA) * Math.cos(EYE_PHI),
    };

    let rafId = 0;

    const stepFrame = (now: number, snapImmediate = false) => {
      const dt = snapImmediate ? 0.16 : Math.min((now - lastTs) / 1000, 0.05);
      lastTs = now;

      const curState = visualStateRef.current;
      const curStyle = styleRef.current;
      const isHovered = hoveredRef.current;
      const isSleeping = curState === 'sleep';

      if (interactive && curState === 'idle' && !reducedMotion && now >= nextPoseAt) {
        const dir = Math.random() < 0.5 ? -1 : 1;
        idlePose = {
          yaw: dir * (0.32 + Math.random() * 0.22),
          pitch: (Math.random() - 0.55) * 0.18,
          roll: dir * (0.10 + Math.random() * 0.10),
        };
        poseUntil = now + 1500 + Math.random() * 1400;
        nextPoseAt = now + 5000 + Math.random() * 4600;
      }

      if (
        !reducedMotion &&
        curState !== 'acting' &&
        curState !== 'scanning' &&
        !isSleeping &&
        now >= nextBlinkAt
      ) {
        blinkEndAt = now + 130;
        const doubleBlink = Math.random() < 0.28;
        nextBlinkAt = doubleBlink ? now + 230 : now + 3100 + Math.random() * 3200;
      }

      let wantYaw = 0;
      let wantPitch = 0;
      let wantRoll = 0;

      if (curState === 'error') {
        const errElapsed = Math.max(0, (now - errorShakeStartRef.current) / 1000);
        const shake = reducedMotion
          ? 0
          : Math.sin(errElapsed * 22) * Math.exp(-errElapsed * 5.2) * 0.44;
        wantYaw = shake;
        wantPitch = 0.05;
        wantRoll = shake * 0.26;
      } else if (curState === 'scanning') {
        wantYaw = reducedMotion ? 0 : Math.sin(simTime * 2.15) * 0.34;
        wantPitch = 0.22 + (reducedMotion ? 0 : Math.cos(simTime * 1.4) * 0.05);
        wantRoll = wantYaw * 0.20;
      } else if (curState === 'acting') {
        wantYaw = reducedMotion ? 0 : Math.sin(simTime * 1.85) * 0.44;
        wantPitch = reducedMotion ? 0 : Math.cos(simTime * 1.35) * 0.13;
        wantRoll = reducedMotion ? 0 : Math.sin(simTime * 1.15) * 0.14;
      } else if (curState === 'thinking') {
        wantYaw = reducedMotion ? 0.14 : Math.sin(simTime * 1.1) * 0.32 + 0.14;
        wantPitch = -0.20 + (reducedMotion ? 0 : Math.cos(simTime * 0.82) * 0.08);
        wantRoll = 0.11 + (reducedMotion ? 0 : Math.sin(simTime * 0.78) * 0.08);
      } else if (curState === 'composing') {
        wantYaw = pointerRef.current.active ? pointerRef.current.x * 0.32 : 0;
        wantPitch = 0.07;
        wantRoll = wantYaw * 0.16;
      } else if (curState === 'needs_you') {
        wantYaw = pointerRef.current.active ? pointerRef.current.x * 0.24 : 0;
        wantPitch = -0.03;
        wantRoll = 0;
      } else if (isSleeping) {
        wantYaw = 0.12;
        wantPitch = 0.08;
        wantRoll = SLEEP_TILT_RAD;
      } else if (pointerRef.current.active) {
        wantYaw = pointerRef.current.x * 0.58;
        wantPitch = pointerRef.current.y * 0.28;
        wantRoll = pointerRef.current.x * 0.18;
      } else if (now < poseUntil) {
        wantYaw = idlePose.yaw;
        wantPitch = idlePose.pitch;
        wantRoll = idlePose.roll;
      } else if (!reducedMotion) {
        wantYaw = Math.sin(simTime * 0.48) * 0.10;
        wantPitch = Math.cos(simTime * 0.38) * 0.05;
        wantRoll = Math.sin(simTime * 0.42) * 0.05;
      }

      if (snapImmediate || reducedMotion) {
        yaw = wantYaw;
        pitch = wantPitch;
        roll = wantRoll;
        yawV = 0;
        pitchV = 0;
        rollV = 0;
      } else {
        const k = 74;
        const d = 11.8;
        yawV += ((wantYaw - yaw) * k - yawV * d) * dt;
        pitchV += ((wantPitch - pitch) * k - pitchV * d) * dt;
        rollV += ((wantRoll - roll) * 62 - rollV * 10.8) * dt;
        yaw += yawV * dt;
        pitch += pitchV * dt;
        roll += rollV * dt;
      }

      const voiceActive = liveVoiceActiveRef.current;
      const rawVoiceLevel = voiceLevelRef.current;
      const targetVoice = voiceActive ? Math.max(0.14, rawVoiceLevel) : rawVoiceLevel;
      const voiceRate = snapImmediate
        ? 1
        : Math.min(1, dt * (targetVoice > voiceMix ? 18.0 : 8.5));
      voiceMix += (targetVoice - voiceMix) * voiceRate;

      const baseTargetEnergy =
        curState === 'acting' || curState === 'scanning'
          ? 0.94
          : curState === 'thinking'
            ? 0.80
            : curState === 'needs_you' || curState === 'composing'
              ? 0.62
              : curState === 'error'
                ? 0.58
                : isHovered
                  ? 0.68
                  : isSleeping
                    ? 0.10
                    : 0.24;
      const targetEnergy = voiceActive
        ? Math.max(baseTargetEnergy, 0.54 + voiceMix * 0.44)
        : Math.max(baseTargetEnergy, voiceMix * 0.85);

      const baseTargetPrism =
        curState === 'thinking'
          ? 0.95
          : curState === 'acting'
            ? 0.72
            : curState === 'scanning'
              ? 0.64
              : curState === 'composing'
                ? 0.44
                : isHovered && curState === 'idle'
                  ? 0.42
                  : 0.0;
      const targetPrism = voiceActive
        ? Math.max(baseTargetPrism, 0.34 + voiceMix * 0.62)
        : Math.max(baseTargetPrism, voiceMix * 0.75);
      const targetScan = curState === 'scanning' ? 1.0 : 0.0;
      const targetAct = curState === 'acting' ? 1.0 : 0.0;
      const targetNeedsYou = curState === 'needs_you' ? 1.0 : 0.0;
      const targetCompose = curState === 'composing' ? 1.0 : 0.0;
      const targetError = curState === 'error' ? 1.0 : 0.0;
      const targetSilhouette = curStyle.silhouette === 'sphere' ? 0.0 : 1.0;

      const lerpRate = snapImmediate ? 1 : Math.min(1, dt * 6.2);
      const targetBody = hexToRgb01(curStyle.bodyColor);
      const targetAccent = hexToRgb01(curStyle.accentColor);
      curBody[0] += (targetBody[0] - curBody[0]) * lerpRate;
      curBody[1] += (targetBody[1] - curBody[1]) * lerpRate;
      curBody[2] += (targetBody[2] - curBody[2]) * lerpRate;
      curAccent[0] += (targetAccent[0] - curAccent[0]) * lerpRate;
      curAccent[1] += (targetAccent[1] - curAccent[1]) * lerpRate;
      curAccent[2] += (targetAccent[2] - curAccent[2]) * lerpRate;
      curMist += (curStyle.mistSoftness - curMist) * lerpRate;
      curAura += (curStyle.auraIntensity - curAura) * lerpRate;

      energy += (targetEnergy - energy) * lerpRate;
      errorMix += (targetError - errorMix) * lerpRate;
      prismMix += (targetPrism - prismMix) * lerpRate;
      scanMix += (targetScan - scanMix) * lerpRate;
      actMix += (targetAct - actMix) * lerpRate;
      needsYouMix += (targetNeedsYou - needsYouMix) * lerpRate;
      composeMix += (targetCompose - composeMix) * lerpRate;
      silhouetteMix += (targetSilhouette - silhouetteMix) * lerpRate;

      if (!reducedMotion) {
        simTime += dt * (0.72 + energy * 0.70);
      }

      const isDark =
        document.documentElement.getAttribute('data-theme') === 'dark' ? 1.0 : 0.0;
      const customTint =
        curStyle.preset === 'ink' || curStyle.preset === 'cloud' ? 0.0 : 1.0;

      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, FBO_SIZE, FBO_SIZE);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(sceneProg);
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
      gl.enableVertexAttribArray(scenePosLoc);
      gl.vertexAttribPointer(scenePosLoc, 2, gl.FLOAT, false, 0, 0);

      gl.uniform1f(sU.time, simTime);
      gl.uniform3f(sU.rot, yaw, pitch, roll);
      gl.uniform1f(sU.energy, energy);
      gl.uniform1f(sU.error, errorMix);
      gl.uniform1f(sU.dark, isDark);
      gl.uniform3f(sU.bodyColor, curBody[0], curBody[1], curBody[2]);
      gl.uniform3f(sU.accentColor, curAccent[0], curAccent[1], curAccent[2]);
      gl.uniform1f(sU.mist, curMist);
      gl.uniform1f(sU.aura, curAura);
      gl.uniform1f(sU.silhouette, silhouetteMix);
      gl.uniform1f(sU.prism, prismMix);
      gl.uniform1f(sU.scan, scanMix);
      gl.uniform1f(sU.act, actMix);
      gl.uniform1f(sU.needsYou, needsYouMix);
      gl.uniform1f(sU.compose, composeMix);
      gl.uniform1f(sU.voice, voiceMix);
      gl.uniform1f(sU.customTint, customTint);
      gl.drawArrays(gl.TRIANGLES, 0, 6);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvasPx, canvasPx);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(blurProg);
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
      gl.enableVertexAttribArray(blurPosLoc);
      gl.vertexAttribPointer(blurPosLoc, 2, gl.FLOAT, false, 0, 0);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, fboTex);
      gl.uniform1i(bU.tex, 0);
      gl.uniform1f(bU.time, simTime);
      gl.uniform1f(bU.roll, roll);
      gl.uniform1f(bU.energy, energy);
      gl.uniform1f(bU.mist, curMist);
      gl.uniform1f(bU.silhouette, silhouetteMix);
      gl.drawArrays(gl.TRIANGLES, 0, 6);

      const cx = 50;
      const cy = 49.5;
      const rSvg = curState === 'composing' ? 24.4 : 23.6;
      const rollDeg = (roll * 180) / Math.PI;
      const blinking = !reducedMotion && now < blinkEndAt;

      const lp = rotate3D(leftBase.x, leftBase.y, leftBase.z, yaw, pitch, roll);
      const rp = rotate3D(rightBase.x, rightBase.y, rightBase.z, yaw, pitch, roll);

      const lx = cx + lp.x * rSvg;
      const ly = cy - lp.y * rSvg;
      const rx = cx + rp.x * rSvg;
      const ry = cy - rp.y * rSvg;

      const lScaleX = Math.max(0.45, Math.sqrt(Math.max(0, lp.z)));
      const rScaleX = Math.max(0.45, Math.sqrt(Math.max(0, rp.z)));

      const pupilBoost =
        (curState === 'composing'
          ? 1.15
          : curState === 'needs_you'
            ? 1.08
            : isHovered
              ? 1.07
              : 1.0) *
        (1.0 + voiceMix * 0.08);
      const baseR = 4.05 * pupilBoost;

      const eyeMode = isSleeping ? 'sleep' : curStyle.eyeStyle;

      if (leftEllipseRef.current && rightEllipseRef.current) {
        const rxScale =
          eyeMode === 'oval'
            ? 0.82
            : eyeMode === 'calm'
              ? 1.18
              : curState === 'scanning'
                ? 1.10
                : 1.0;
        const ryScale =
          eyeMode === 'oval'
            ? 1.30
            : eyeMode === 'calm'
              ? 0.48
              : curState === 'scanning'
                ? 0.76
                : 1.0;
        const ryFinal = blinking ? 0.42 : baseR * ryScale;

        leftEllipseRef.current.setAttribute('cx', lx.toFixed(2));
        leftEllipseRef.current.setAttribute('cy', ly.toFixed(2));
        leftEllipseRef.current.setAttribute('rx', (baseR * rxScale * lScaleX).toFixed(2));
        leftEllipseRef.current.setAttribute('ry', ryFinal.toFixed(2));
        leftEllipseRef.current.setAttribute(
          'transform',
          `rotate(${rollDeg.toFixed(2)} ${lx.toFixed(2)} ${ly.toFixed(2)})`,
        );

        rightEllipseRef.current.setAttribute('cx', rx.toFixed(2));
        rightEllipseRef.current.setAttribute('cy', ry.toFixed(2));
        rightEllipseRef.current.setAttribute('rx', (baseR * rxScale * rScaleX).toFixed(2));
        rightEllipseRef.current.setAttribute('ry', ryFinal.toFixed(2));
        rightEllipseRef.current.setAttribute(
          'transform',
          `rotate(${rollDeg.toFixed(2)} ${rx.toFixed(2)} ${ry.toFixed(2)})`,
        );
      }

      if (leftPathRef.current && rightPathRef.current) {
        if (eyeMode === 'spark') {
          const sRx = (baseR + 0.85) * lScaleX;
          const sRy = blinking ? 0.45 : baseR + 1.05;
          const rRx = (baseR + 0.85) * rScaleX;
          leftPathRef.current.setAttribute('d', sparkPath(lx, ly, sRx, sRy));
          leftPathRef.current.setAttribute(
            'transform',
            `rotate(${rollDeg.toFixed(2)} ${lx.toFixed(2)} ${ly.toFixed(2)})`,
          );
          rightPathRef.current.setAttribute('d', sparkPath(rx, ry, rRx, sRy));
          rightPathRef.current.setAttribute(
            'transform',
            `rotate(${rollDeg.toFixed(2)} ${rx.toFixed(2)} ${ry.toFixed(2)})`,
          );
        } else if (eyeMode === 'sleep') {
          const lw = 3.45 * lScaleX;
          const rw = 3.45 * rScaleX;
          const lRy = 2.95;
          const rRy = 2.95;
          const yOff = -0.6;
          // True semicircular downward crescent arcs (◡ ◡) aligned parallel with the tilted head
          leftPathRef.current.setAttribute(
            'd',
            `M ${(lx - lw).toFixed(2)} ${(ly + yOff).toFixed(2)} A ${lw.toFixed(2)} ${lRy.toFixed(2)} 0 0 0 ${(lx + lw).toFixed(2)} ${(ly + yOff).toFixed(2)}`,
          );
          leftPathRef.current.setAttribute(
            'transform',
            `rotate(${rollDeg.toFixed(2)} ${lx.toFixed(2)} ${ly.toFixed(2)})`,
          );

          rightPathRef.current.setAttribute(
            'd',
            `M ${(rx - rw).toFixed(2)} ${(ry + yOff).toFixed(2)} A ${rw.toFixed(2)} ${rRy.toFixed(2)} 0 0 0 ${(rx + rw).toFixed(2)} ${(ry + yOff).toFixed(2)}`,
          );
          rightPathRef.current.setAttribute(
            'transform',
            `rotate(${rollDeg.toFixed(2)} ${rx.toFixed(2)} ${ry.toFixed(2)})`,
          );
        } else {
          const lw = 3.55 * lScaleX;
          const rw = 3.55 * rScaleX;
          const curveDy = blinking ? -1.3 : -3.8;
          const yOff = 1.2;
          leftPathRef.current.setAttribute(
            'd',
            `M ${(lx - lw).toFixed(2)} ${(ly + yOff).toFixed(2)} Q ${lx.toFixed(2)} ${(ly + yOff + curveDy).toFixed(2)} ${(lx + lw).toFixed(2)} ${(ly + yOff).toFixed(2)}`,
          );
          leftPathRef.current.setAttribute(
            'transform',
            `rotate(${rollDeg.toFixed(2)} ${lx.toFixed(2)} ${ly.toFixed(2)})`,
          );

          rightPathRef.current.setAttribute(
            'd',
            `M ${(rx - rw).toFixed(2)} ${(ry + yOff).toFixed(2)} Q ${rx.toFixed(2)} ${(ry + yOff + curveDy).toFixed(2)} ${(rx + rw).toFixed(2)} ${(ry + yOff).toFixed(2)}`,
          );
          rightPathRef.current.setAttribute(
            'transform',
            `rotate(${rollDeg.toFixed(2)} ${rx.toFixed(2)} ${ry.toFixed(2)})`,
          );
        }
      }

      const spinEl = spinnerRef.current;
      if (spinEl) {
        spinEl.setAttribute('transform', 'translate(0 0)');
      }
    };

    const tick = (now: number) => {
      stepFrame(now, false);
      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    renderOnceRef.current = () => {
      stepFrame(performance.now(), true);
    };

    if (reducedMotion) {
      stepFrame(performance.now(), true);
    } else {
      rafId = window.requestAnimationFrame(tick);
    }

    return () => {
      renderOnceRef.current = null;
      resizeObs?.disconnect();
      window.cancelAnimationFrame(rafId);
      gl.deleteBuffer(quadBuf);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(fboTex);
      gl.deleteProgram(sceneProg);
      gl.deleteProgram(blurProg);
    };
  }, [interactive]);

  // Keep reduced-motion static renders up-to-date when visual state, hover, or palette changes
  useEffect(() => {
    renderOnceRef.current?.();
  }, [
    visualState,
    hovered,
    voiceLevel,
    liveVoiceActive,
    style.silhouette,
    style.bodyColor,
    style.accentColor,
    style.eyeStyle,
    style.mistSoftness,
    style.auraIntensity,
  ]);

  const isLightOrb = perceivedLuma(style.bodyColor) > 0.55;
  const effectiveEyeMode = visualState === 'sleep' ? 'sleep' : style.eyeStyle;
  const usesPathEyes =
    effectiveEyeMode === 'sleep' || effectiveEyeMode === 'happy' || effectiveEyeMode === 'spark';
  const isFilledPath = effectiveEyeMode === 'spark';
  const showHoverActRing = visualState === 'acting' && hovered;

  return (
    <span
      ref={rootRef}
      className="zero-orb"
      data-visual={visualState}
      data-silhouette={style.silhouette}
      data-tone={isLightOrb ? 'light' : 'dark'}
      data-hovered={hovered}
      data-live-voice={liveVoiceActive ? 'true' : undefined}
      data-webgl={webglReady}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className="zero-orb__canvas" />

      {!webglReady ? (
        <span
          className="zero-orb__fallback-body"
          data-silhouette={style.silhouette}
          style={{
            background: `radial-gradient(circle at 38% 32%, ${style.accentColor}, ${style.bodyColor} 72%)`,
          }}
        />
      ) : null}

      <svg
        className="zero-orb__svg"
        viewBox="0 0 100 100"
        focusable="false"
        overflow="visible"
      >
        {usesPathEyes ? (
          <g className="zero-orb__eyes">
            <path
              ref={leftPathRef}
              d="M 36.6 50.1 A 3.45 2.95 0 0 0 43.5 50.1"
              fill={isFilledPath ? style.eyeColor : 'none'}
              stroke={isFilledPath ? 'none' : style.eyeColor}
              strokeWidth="1.75"
              strokeLinecap="round"
            />
            <path
              ref={rightPathRef}
              d="M 56.5 50.1 A 3.45 2.95 0 0 0 63.4 50.1"
              fill={isFilledPath ? style.eyeColor : 'none'}
              stroke={isFilledPath ? 'none' : style.eyeColor}
              strokeWidth="1.75"
              strokeLinecap="round"
            />
          </g>
        ) : (
          <g className="zero-orb__eyes">
            <ellipse
              ref={leftEllipseRef}
              cx="40.05"
              cy="50.68"
              rx="4.05"
              ry="4.05"
              fill={style.eyeColor}
            />
            <ellipse
              ref={rightEllipseRef}
              cx="59.95"
              cy="50.68"
              rx="4.05"
              ry="4.05"
              fill={style.eyeColor}
            />
          </g>
        )}

        {showHoverActRing ? (
          <g ref={spinnerRef} aria-hidden="true">
            <g className="zero-orb__spinner">
              <path
                d="M 24.5 34.5 A 30 30 0 0 1 75.5 34.5"
                fill="none"
                stroke={style.eyeColor}
                strokeOpacity="0.52"
                strokeWidth="1.45"
                strokeLinecap="round"
              />
              <path
                d="M 75.5 65.5 A 30 30 0 0 1 24.5 65.5"
                fill="none"
                stroke={style.eyeColor}
                strokeOpacity="0.34"
                strokeWidth="1.45"
                strokeLinecap="round"
              />
            </g>
          </g>
        ) : null}
      </svg>
    </span>
  );
}
