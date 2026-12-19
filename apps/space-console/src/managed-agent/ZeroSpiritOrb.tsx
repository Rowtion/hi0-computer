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
  /** Milliseconds of inactivity in idle before gently tilting (~22°) and closing crescent eyes to nap. */
  sleepAfterMs?: number;
  /** Disable cursor proximity gaze & sleep timer for static settings preview swatches. */
  interactive?: boolean;
}

const DEFAULT_SLEEP_MS = 18_000;
const SLEEP_TILT_RAD = (-22 * Math.PI) / 180;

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

float sdTaperedCapsule(vec2 p, vec2 a, vec2 b, float ra, float rb) {
  vec2 ba = b - a;
  float l2 = max(dot(ba, ba), 0.0001);
  float h = clamp(dot(p - a, ba) / l2, 0.0, 1.0);
  float r = mix(ra, rb, h * h * (3.0 - 2.0 * h));
  return length((p - a) - ba * h) - r;
}

float evalSilhouetteSdf(vec2 q, float pulse, float t, float energy) {
  float dSphere = length(q) - 0.495 * pulse;
  if (uSilhouette < 0.005) {
    return dSphere;
  }

  vec2 qBody = q + vec2(0.0, 0.032);
  qBody.x *= 1.0 + 0.075 * clamp(qBody.y, -0.45, 0.52);
  qBody.y *= 1.03;
  float dBody = length(qBody) - 0.468 * pulse;

  float twitchL = sin(t * 1.32) * 0.011 * (0.35 + 0.65 * energy);
  float twitchR = cos(t * 1.18 + 1.2) * 0.011 * (0.35 + 0.65 * energy);

  vec3 baseL = rot3D(vec3(-0.255, 0.305, 0.07), uRot.x, uRot.y);
  vec3 tipL = rot3D(vec3(-0.392 + twitchL, 0.562, 0.03), uRot.x, uRot.y);
  vec3 baseR = rot3D(vec3(0.255, 0.305, 0.07), uRot.x, uRot.y);
  vec3 tipR = rot3D(vec3(0.392 + twitchR, 0.562, 0.03), uRot.x, uRot.y);

  float depthScaleL = 0.86 + 0.16 * clamp(tipL.z + 0.55, 0.0, 1.0);
  float depthScaleR = 0.86 + 0.16 * clamp(tipR.z + 0.55, 0.0, 1.0);

  float dEarL = sdTaperedCapsule(
    q,
    baseL.xy * pulse,
    tipL.xy * pulse,
    0.132 * pulse * depthScaleL,
    0.050 * pulse * depthScaleL
  );
  float dEarR = sdTaperedCapsule(
    q,
    baseR.xy * pulse,
    tipR.xy * pulse,
    0.132 * pulse * depthScaleR,
    0.050 * pulse * depthScaleR
  );

  float dSpirit = smin(dBody, min(dEarL, dEarR), 0.092);
  return mix(dSphere, dSpirit, uSilhouette);
}

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  p.y -= 0.045;

  vec2 pr = rotCCW(p, uRot.z);

  float t = uTime;
  float energy = uEnergy;

  float lowerMask = smoothstep(0.18, -0.58, pr.y);
  float mistScale = 0.28 + 0.96 * uMist;
  float breathX = (fbm(pr * 2.15 + vec2(t * 0.30, -t * 0.24)) - 0.5) * 0.044 * lowerMask * mistScale;
  float breathY = (fbm(pr * 2.05 + vec2(-t * 0.22, t * 0.32) + 3.7) - 0.5) * 0.038 * lowerMask * mistScale;
  float actBeat = 1.0 + sin(t * 4.2) * 0.014 * uAct;
  float pulse = (1.0 + sin(t * (1.08 + energy * 1.05)) * (0.011 + 0.008 * energy)) * actBeat;

  vec2 qHead = pr - vec2(breathX, breathY);

  float rawSdf = evalSilhouetteSdf(qHead, pulse, t, energy);
  float inkDiffusion = (fbm(qHead * 3.8 + vec2(t * 0.26, -t * 0.31)) - 0.5)
    * (0.014 + 0.034 * lowerMask) * mistScale;
  float sdf = rawSdf + inkDiffusion;

  float edgeWidth = mix(0.018, 0.028 + 0.074 * uMist, lowerMask);
  float bodyAlpha = 1.0 - smoothstep(-edgeWidth * 0.55, edgeWidth * 0.92, sdf);

  float eps = 0.012;
  float gx = evalSilhouetteSdf(qHead + vec2(eps, 0.0), pulse, t, energy)
           - evalSilhouetteSdf(qHead - vec2(eps, 0.0), pulse, t, energy);
  float gy = evalSilhouetteSdf(qHead + vec2(0.0, eps), pulse, t, energy)
           - evalSilhouetteSdf(qHead - vec2(0.0, eps), pulse, t, energy);
  vec2 grad = vec2(gx, gy) / (2.0 * eps);
  float depthDome = clamp(-rawSdf / 0.48, 0.0, 1.0);
  vec2 domeXY = clamp(grad * (1.0 - depthDome * 0.72) + qHead * 0.72, -0.98, 0.98);
  float nz = sqrt(max(0.015, 1.0 - min(0.985, dot(domeXY, domeXY))));
  vec3 worldN = normalize(vec3(domeXY, nz));

  vec3 lightDir = normalize(vec3(-0.30 + uRot.x * 0.24, 0.50 - uRot.y * 0.22, 0.82));
  float diff = clamp(dot(worldN, lightDir), 0.0, 1.0);
  float fresnel = pow(1.0 - clamp(worldN.z, 0.0, 1.0), 2.15);

  float luma = dot(uBodyColor, vec3(0.2126, 0.7152, 0.0722));
  float isLight = smoothstep(0.45, 0.62, luma);

  vec3 darkShaded = uBodyColor
    + mix(vec3(0.08, 0.09, 0.13), uAccentColor * 0.44, 0.55) * pow(diff, 2.25) * (0.66 + 0.34 * energy)
    + mix(vec3(0.24, 0.28, 0.36), uAccentColor, 0.42) * fresnel * (0.14 + 0.22 * uDark);

  vec3 lightShadow = mix(uBodyColor * 0.93, uAccentColor, 0.25);
  vec3 lightShaded = mix(lightShadow, uBodyColor, smoothstep(0.10, 0.86, diff));
  lightShaded = mix(lightShaded, uBodyColor, fresnel * 0.62);

  vec3 color = mix(darkShaded, lightShaded, isLight);

  if (uAura > 0.005) {
    float n = fbm(worldN.xy * 2.1 + vec2(t * 0.20, -t * 0.16));
    float wash = smoothstep(0.28, 0.82, n * 0.72 + fresnel * 0.55) * uAura * 0.50;
    color = mix(color, uAccentColor, wash);
  }

  vec3 cCyan = mix(vec3(0.14, 0.86, 0.98), uAccentColor, uCustomTint * 0.35);
  vec3 cViolet = mix(vec3(0.54, 0.36, 0.98), uAccentColor, uCustomTint * 0.28);
  vec3 cMagenta = mix(vec3(0.95, 0.27, 0.74), uAccentColor, uCustomTint * 0.32);

  if (uPrism > 0.004) {
    float warpA = fbm(worldN.xy * 2.35 + vec2(t * 0.28, -t * 0.22));
    float warpB = fbm(worldN.xy * 2.25 + vec2(-t * 0.19, t * 0.25) + 4.3);
    vec2 flow = worldN.xy + vec2(warpA - 0.5, warpB - 0.5) * 0.62;
    float phase = flow.x * 1.45 + flow.y * 1.15 - t * 0.52;
    vec3 prism = mix(cCyan, cViolet, smoothstep(-0.45, 0.25, sin(phase * 1.8)));
    prism = mix(prism, cMagenta, smoothstep(0.15, 0.88, sin(phase * 1.8 - 1.3)));

    float ribbon = smoothstep(0.18, 0.78, warpA * 0.68 + fresnel * 0.48 + depthDome * 0.22);
    float prismAmt = ribbon * uPrism * mix(0.52, 0.36, isLight);
    color = mix(color, prism, clamp(prismAmt, 0.0, 0.72));
  }

  if (uCompose > 0.004) {
    float browFocus = exp(-dot(qHead - vec2(uRot.x * 0.16, 0.06), qHead - vec2(uRot.x * 0.16, 0.06)) * 11.0);
    vec3 focusTint = mix(cCyan, cViolet, 0.42);
    color = mix(color, focusTint, clamp((browFocus * 0.30 + fresnel * 0.22) * uCompose, 0.0, 0.46));
  }

  if (uAct > 0.004) {
    float pulseWave = 0.5 + 0.5 * sin(t * 4.2);
    float coreBand = smoothstep(0.52, 0.04, length(qHead)) * (0.28 + 0.42 * pulseWave);
    vec3 actTint = mix(cCyan, cViolet, 0.5 + 0.5 * sin(t * 2.1));
    color = mix(color, actTint, clamp((coreBand * 0.42 + fresnel * 0.32) * uAct, 0.0, 0.58));
  }

  if (uScan > 0.004) {
    float diag = qHead.x * 0.74 + qHead.y * 0.67;
    float sweep = mix(-0.74, 0.74, fract(t * 0.46));
    float delta = diag - sweep;
    float scanCore = exp(-delta * delta * 96.0);
    float scanTrail = exp(-max(0.0, -delta) * 7.2) * step(delta, 0.0) * 0.46;
    vec3 scanCol = mix(cMagenta, cCyan, smoothstep(-0.14, 0.06, delta));
    scanCol = mix(scanCol, vec3(0.96, 0.99, 1.0), scanCore * 0.45);
    float scanMask = clamp((scanCore * 0.92 + scanTrail) * uScan, 0.0, 0.88);
    color = mix(color, scanCol, scanMask);
  }

  if (uNeedsYou > 0.004) {
    float amberBreath = 0.5 + 0.5 * sin(t * 2.15);
    vec3 warmCore = vec3(0.96, 0.62, 0.16);
    vec3 warmRim = vec3(1.0, 0.82, 0.42);
    vec3 amberCol = mix(warmCore, warmRim, fresnel * 0.65 + amberBreath * 0.35);
    float amberAmt = (depthDome * 0.34 + fresnel * 0.52) * (0.68 + 0.32 * amberBreath) * uNeedsYou;
    color = mix(color, amberCol, clamp(amberAmt * mix(0.76, 0.52, isLight), 0.0, 0.68));
  }

  if (uError > 0.004) {
    vec3 crimsonRim = mix(vec3(0.84, 0.20, 0.25), vec3(0.88, 0.26, 0.30), isLight);
    vec3 crimsonCore = mix(vec3(0.24, 0.04, 0.06), vec3(0.99, 0.88, 0.89), isLight);
    color = mix(color, crimsonCore, uError * 0.36);
    color = mix(color, crimsonRim, clamp(fresnel * 0.78 * uError, 0.0, 0.72));
  }

  gl_FragColor = vec4(color * bodyAlpha, bodyAlpha);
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
  p.y -= 0.045;
  vec2 pr = rotCCW(p, uRoll);

  float mistMod = noise(pr * 2.8 + vec2(uTime * 0.20, -uTime * 0.26));
  float verticalWeight = smoothstep(0.24, -0.54, pr.y);
  float crownSoft = 0.12 * smoothstep(0.28, 0.62, length(pr));
  float blurWeight = clamp(verticalWeight + crownSoft + (mistMod - 0.5) * 0.12 * verticalWeight, 0.0, 1.0);

  float maxRadius = mix(0.006, 0.108, uMist) + 0.010 * uEnergy * uMist;
  float radius = mix(0.0045, maxRadius, blurWeight * blurWeight);

  const float GOLDEN = 2.39996323;
  vec4 acc = vec4(0.0);
  float wSum = 0.0;

  vec4 center = texture2D(uTex, vUv);
  acc += center * 1.65;
  wSum += 1.65;

  for (int i = 1; i <= 20; i++) {
    float fi = float(i);
    float frac = sqrt(fi / 20.0);
    float ang = fi * GOLDEN + uTime * 0.10;
    vec2 off = vec2(cos(ang), sin(ang)) * (frac * radius);
    off.y -= blurWeight * 0.0065 * uMist * frac;
    float w = exp(-frac * frac * 2.15);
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
      ? hovered && interactive
        ? 'idle'
        : 'sleep'
      : state !== 'idle'
        ? state
        : idleSleeping && !hovered
          ? 'sleep'
          : 'idle';

  const visualStateRef = useRef<ZeroOrbVisualState>(visualState);
  visualStateRef.current = visualState;
  const styleRef = useRef(style);
  styleRef.current = style;
  const hoveredRef = useRef(hovered);
  hoveredRef.current = hovered;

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
    if (state !== 'idle' || hovered) {
      setIdleSleeping(false);
      return;
    }
    const timer = window.setTimeout(() => setIdleSleeping(true), sleepAfterMs);
    return () => window.clearTimeout(timer);
  }, [state, hovered, sleepAfterMs, interactive]);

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
      customTint: gl.getUniformLocation(sceneProg, 'uCustomTint'),
    };
    const bU = {
      tex: gl.getUniformLocation(blurProg, 'uTex'),
      time: gl.getUniformLocation(blurProg, 'uTime'),
      roll: gl.getUniformLocation(blurProg, 'uRoll'),
      energy: gl.getUniformLocation(blurProg, 'uEnergy'),
      mist: gl.getUniformLocation(blurProg, 'uMist'),
    };

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const canvasPx = Math.round(108 * dpr);
    canvas.width = canvasPx;
    canvas.height = canvasPx;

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

    const EYE_THETA = 0.335;
    const EYE_PHI = -0.04;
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
          pitch: (Math.random() - 0.55) * 0.20,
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
        wantYaw = reducedMotion ? 0 : Math.sin(simTime * 2.15) * 0.36;
        wantPitch = 0.24 + (reducedMotion ? 0 : Math.cos(simTime * 1.4) * 0.05);
        wantRoll = wantYaw * 0.22;
      } else if (curState === 'acting') {
        wantYaw = reducedMotion ? 0 : Math.sin(simTime * 1.85) * 0.46;
        wantPitch = reducedMotion ? 0 : Math.cos(simTime * 1.35) * 0.14;
        wantRoll = reducedMotion ? 0 : Math.sin(simTime * 1.15) * 0.15;
      } else if (curState === 'thinking') {
        wantYaw = reducedMotion ? 0.14 : Math.sin(simTime * 1.1) * 0.34 + 0.15;
        wantPitch = -0.22 + (reducedMotion ? 0 : Math.cos(simTime * 0.82) * 0.08);
        wantRoll = 0.12 + (reducedMotion ? 0 : Math.sin(simTime * 0.78) * 0.08);
      } else if (curState === 'composing') {
        wantYaw = pointerRef.current.active ? pointerRef.current.x * 0.32 : 0;
        wantPitch = 0.08;
        wantRoll = wantYaw * 0.16;
      } else if (curState === 'needs_you') {
        wantYaw = pointerRef.current.active ? pointerRef.current.x * 0.24 : 0;
        wantPitch = -0.04;
        wantRoll = 0;
      } else if (isSleeping) {
        wantYaw = -0.18;
        wantPitch = 0.16;
        wantRoll = SLEEP_TILT_RAD;
      } else if (pointerRef.current.active) {
        wantYaw = pointerRef.current.x * 0.62;
        wantPitch = pointerRef.current.y * 0.30;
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

      const targetEnergy =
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
                    ? 0.08
                    : 0.22;

      const targetPrism =
        curState === 'thinking'
          ? 0.95
          : curState === 'acting'
            ? 0.72
            : curState === 'scanning'
              ? 0.64
              : curState === 'composing'
                ? 0.38
                : isHovered && curState === 'idle'
                  ? 0.26
                  : 0.0;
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
      gl.drawArrays(gl.TRIANGLES, 0, 6);

      const cx = 50;
      const cy = 49;
      const rSvg = curState === 'composing' ? 26.4 : 25.2;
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
        curState === 'composing'
          ? 1.18
          : curState === 'needs_you'
            ? 1.10
            : isHovered
              ? 1.07
              : 1.0;
      const baseR = 3.35 * pupilBoost;

      const eyeMode = isSleeping ? 'sleep' : curStyle.eyeStyle;

      if (leftEllipseRef.current && rightEllipseRef.current) {
        const rxScale =
          eyeMode === 'oval'
            ? 0.82
            : eyeMode === 'calm'
              ? 1.18
              : curState === 'scanning'
                ? 1.12
                : 1.0;
        const ryScale =
          eyeMode === 'oval'
            ? 1.32
            : eyeMode === 'calm'
              ? 0.48
              : curState === 'scanning'
                ? 0.74
                : 1.0;
        const ryFinal = blinking ? 0.35 : baseR * ryScale;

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
        } else {
          const lw = 3.35 * lScaleX;
          const rw = 3.35 * rScaleX;
          // In 'sleep' mode: happy closed downward crescent-arc eyes (◡ ◡, positive curveDy);
          // in 'happy' mode: cheerful upward smile arcs (◠ ◠, negative curveDy).
          const curveDy = eyeMode === 'happy' ? (blinking ? -1.2 : -3.4) : 3.45;
          const yOff = eyeMode === 'happy' ? 1.1 : -0.4;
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
  const showWakeGlyph = visualState === 'idle' && hovered;
  const showHoverActRing = visualState === 'acting' && hovered;

  return (
    <span
      ref={rootRef}
      className="zero-orb"
      data-visual={visualState}
      data-silhouette={style.silhouette}
      data-tone={isLightOrb ? 'light' : 'dark'}
      data-hovered={hovered}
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
              d="M 38.2 48.6 Q 41.5 52.05 44.8 48.6"
              fill={isFilledPath ? style.eyeColor : 'none'}
              stroke={isFilledPath ? 'none' : style.eyeColor}
              strokeWidth="1.95"
              strokeLinecap="round"
            />
            <path
              ref={rightPathRef}
              d="M 55.2 48.6 Q 58.5 52.05 61.8 48.6"
              fill={isFilledPath ? style.eyeColor : 'none'}
              stroke={isFilledPath ? 'none' : style.eyeColor}
              strokeWidth="1.95"
              strokeLinecap="round"
            />
          </g>
        ) : (
          <g className="zero-orb__eyes">
            <ellipse
              ref={leftEllipseRef}
              cx="41.5"
              cy="49"
              rx="3.35"
              ry="3.35"
              fill={style.eyeColor}
            />
            <ellipse
              ref={rightEllipseRef}
              cx="58.5"
              cy="49"
              rx="3.35"
              ry="3.35"
              fill={style.eyeColor}
            />
          </g>
        )}

        {showWakeGlyph ? (
          <g className="zero-orb__wake-glyph" aria-hidden="true">
            <path
              d="M 46.2 63.4 L 50 60.4 L 53.8 63.4"
              fill="none"
              stroke={style.eyeColor}
              strokeOpacity="0.86"
              strokeWidth="1.65"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>
        ) : null}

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
