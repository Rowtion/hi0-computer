import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_ORB_STYLE,
  hexToRgb01,
  normalizeClientOrbStyle,
  perceivedLuma,
  type AgentOrbStyle,
} from './orb-style';

export type ZeroOrbVisualState = 'idle' | 'sleep' | 'thinking' | 'acting' | 'error';

export interface ZeroSpiritOrbProps {
  state: 'idle' | 'thinking' | 'acting' | 'error';
  orbStyle?: AgentOrbStyle | null;
  hovered?: boolean;
  /** Milliseconds of inactivity in idle before gently tilting and closing eyes to nap. */
  sleepAfterMs?: number;
  /** Disable cursor proximity gaze & sleep timer for static settings preview swatches. */
  interactive?: boolean;
}

const DEFAULT_SLEEP_MS = 18_000;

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

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  p.y -= 0.04;

  vec2 pr = rotCCW(p, uRot.z);

  float t = uTime;
  float energy = uEnergy;

  float lowerMask = smoothstep(0.15, -0.58, pr.y);
  float mistScale = 0.25 + 0.95 * uMist;
  float breathX = (fbm(pr * 2.1 + vec2(t * 0.30, -t * 0.24)) - 0.5) * 0.042 * lowerMask * mistScale;
  float breathY = (fbm(pr * 2.0 + vec2(-t * 0.22, t * 0.32) + 3.7) - 0.5) * 0.036 * lowerMask * mistScale;
  float pulse = 1.0 + sin(t * (1.1 + energy * 1.1)) * (0.011 + 0.008 * energy);

  vec2 qHead = pr - vec2(breathX, breathY);

  float R = 0.50 * pulse;
  float r = length(qHead);

  float edgeWidth = mix(0.020, 0.024 + 0.072 * uMist, lowerMask);
  float bodyAlpha = 1.0 - smoothstep(R - edgeWidth, R + edgeWidth * 0.75, r);

  vec2 normXY = clamp(qHead / R, -0.99, 0.99);
  float nz = sqrt(max(0.001, 1.0 - dot(normXY, normXY)));
  vec3 worldN = normalize(vec3(normXY.x, normXY.y, nz));

  vec3 lightDir = normalize(vec3(-0.32 + uRot.x * 0.22, 0.48 - uRot.y * 0.22, 0.82));
  float diff = clamp(dot(worldN, lightDir), 0.0, 1.0);
  float fresnel = pow(1.0 - clamp(worldN.z, 0.0, 1.0), 2.1);

  float luma = dot(uBodyColor, vec3(0.2126, 0.7152, 0.0722));
  float isLight = smoothstep(0.45, 0.62, luma);

  vec3 darkShaded = uBodyColor
    + mix(vec3(0.09, 0.10, 0.13), uAccentColor * 0.42, 0.55) * pow(diff, 2.3) * (0.68 + 0.32 * energy)
    + mix(vec3(0.28, 0.31, 0.38), uAccentColor, 0.4) * fresnel * uDark * 0.32;

  vec3 lightShadow = mix(uBodyColor * 0.94, uAccentColor, 0.24);
  vec3 lightShaded = mix(lightShadow, uBodyColor, smoothstep(0.12, 0.85, diff));
  lightShaded = mix(lightShaded, uBodyColor, fresnel * 0.65);

  vec3 color = mix(darkShaded, lightShaded, isLight);

  if (uAura > 0.005) {
    float n = fbm(worldN.xy * 2.1 + vec2(t * 0.20, -t * 0.16));
    float wash = smoothstep(0.28, 0.82, n * 0.72 + fresnel * 0.55) * uAura * 0.52;
    color = mix(color, uAccentColor, wash);
  }

  vec3 errTint = mix(vec3(0.28, 0.04, 0.06), vec3(1.0, 0.89, 0.89), isLight);
  color = mix(color, errTint, uError * 0.65);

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
  p.y -= 0.04;
  vec2 pr = rotCCW(p, uRoll);

  float mistMod = noise(pr * 2.8 + vec2(uTime * 0.20, -uTime * 0.26));
  float verticalWeight = smoothstep(0.22, -0.52, pr.y);
  float blurWeight = clamp(verticalWeight + (mistMod - 0.5) * 0.12 * verticalWeight, 0.0, 1.0);

  float maxRadius = mix(0.005, 0.105, uMist) + 0.010 * uEnergy * uMist;
  float radius = mix(0.004, maxRadius, blurWeight * blurWeight);

  const float GOLDEN = 2.39996323;
  vec4 acc = vec4(0.0);
  float wSum = 0.0;

  vec4 center = texture2D(uTex, vUv);
  acc += center * 1.6;
  wSum += 1.6;

  for (int i = 1; i <= 20; i++) {
    float fi = float(i);
    float frac = sqrt(fi / 20.0);
    float ang = fi * GOLDEN + uTime * 0.10;
    vec2 off = vec2(cos(ang), sin(ang)) * (frac * radius);
    off.y -= blurWeight * 0.006 * uMist * frac;
    float w = exp(-frac * frac * 2.2);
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

  const [sleeping, setSleeping] = useState(false);
  const [webglReady, setWebglReady] = useState(true);

  const stateRef = useRef(state);
  stateRef.current = state;
  const styleRef = useRef(style);
  styleRef.current = style;
  const hoveredRef = useRef(hovered);
  hoveredRef.current = hovered;
  const sleepingRef = useRef(sleeping);
  sleepingRef.current = sleeping;

  const pointerRef = useRef({ x: 0, y: 0, active: false });

  useEffect(() => {
    if (!interactive) {
      setSleeping(false);
      return;
    }
    if (state !== 'idle' || hovered) {
      setSleeping(false);
      return;
    }
    const timer = window.setTimeout(() => setSleeping(true), sleepAfterMs);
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
      if (dist > 360 || dist < 1) {
        pointerRef.current = { x: 0, y: 0, active: false };
        return;
      }
      const strength = Math.min(1, dist / 120) * (1 - Math.max(0, (dist - 180) / 180));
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

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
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
    };
    const bU = {
      tex: gl.getUniformLocation(blurProg, 'uTex'),
      time: gl.getUniformLocation(blurProg, 'uTime'),
      roll: gl.getUniformLocation(blurProg, 'uRoll'),
      energy: gl.getUniformLocation(blurProg, 'uEnergy'),
      mist: gl.getUniformLocation(blurProg, 'uMist'),
    };

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const canvasPx = Math.round(104 * dpr);
    canvas.width = canvasPx;
    canvas.height = canvasPx;

    let simTime = Math.random() * 12;
    let lastTs = performance.now();
    let yaw = 0;
    let yawV = 0;
    let pitch = 0;
    let pitchV = 0;
    let roll = 0;
    let rollV = 0;
    let energy = 0.22;
    let errorMix = 0;

    const initBody = hexToRgb01(styleRef.current.bodyColor);
    const initAccent = hexToRgb01(styleRef.current.accentColor);
    const curBody: [number, number, number] = [...initBody];
    const curAccent: [number, number, number] = [...initAccent];
    let curMist = styleRef.current.mistSoftness;
    let curAura = styleRef.current.auraIntensity;

    let nextBlinkAt = lastTs + 2600 + Math.random() * 2600;
    let blinkEndAt = 0;
    let nextPoseAt = lastTs + 3800 + Math.random() * 3600;
    let poseUntil = 0;
    let idlePose = { yaw: 0, pitch: 0, roll: 0 };

    const EYE_THETA = 0.335;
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

    const tick = (now: number) => {
      const dt = Math.min((now - lastTs) / 1000, 0.05);
      lastTs = now;

      const curState = stateRef.current;
      const curStyle = styleRef.current;
      const isHovered = hoveredRef.current;
      const isSleeping = curState === 'idle' && sleepingRef.current;

      if (interactive && curState === 'idle' && !isSleeping && now >= nextPoseAt) {
        const dir = Math.random() < 0.5 ? -1 : 1;
        idlePose = {
          yaw: dir * (0.34 + Math.random() * 0.24),
          pitch: (Math.random() - 0.55) * 0.22,
          roll: dir * (0.11 + Math.random() * 0.12),
        };
        poseUntil = now + 1500 + Math.random() * 1400;
        nextPoseAt = now + 5200 + Math.random() * 4800;
      }

      if (curState !== 'acting' && !isSleeping && now >= nextBlinkAt) {
        blinkEndAt = now + 130;
        const doubleBlink = Math.random() < 0.22;
        nextBlinkAt = doubleBlink ? now + 235 : now + 3200 + Math.random() * 3400;
      }

      let wantYaw = 0;
      let wantPitch = 0;
      let wantRoll = 0;

      if (curState === 'acting') {
        wantYaw = Math.sin(simTime * 1.9) * 0.58;
        wantPitch = Math.cos(simTime * 1.4) * 0.16;
        wantRoll = Math.sin(simTime * 1.2) * 0.18;
      } else if (curState === 'thinking') {
        wantYaw = Math.sin(simTime * 1.15) * 0.38 + 0.14;
        wantPitch = -0.15 + Math.cos(simTime * 0.85) * 0.10;
        wantRoll = 0.14 + Math.sin(simTime * 0.8) * 0.10;
      } else if (isSleeping) {
        wantYaw = -0.22;
        wantPitch = 0.18;
        wantRoll = -0.22;
      } else if (pointerRef.current.active) {
        wantYaw = pointerRef.current.x * 0.62;
        wantPitch = pointerRef.current.y * 0.30;
        wantRoll = pointerRef.current.x * 0.18;
      } else if (now < poseUntil) {
        wantYaw = idlePose.yaw;
        wantPitch = idlePose.pitch;
        wantRoll = idlePose.roll;
      } else {
        wantYaw = Math.sin(simTime * 0.48) * 0.10;
        wantPitch = Math.cos(simTime * 0.38) * 0.05;
        wantRoll = Math.sin(simTime * 0.42) * 0.05;
      }

      const k = 72;
      const d = 11.6;
      yawV += ((wantYaw - yaw) * k - yawV * d) * dt;
      pitchV += ((wantPitch - pitch) * k - pitchV * d) * dt;
      rollV += ((wantRoll - roll) * 60 - rollV * 10.6) * dt;
      yaw += yawV * dt;
      pitch += pitchV * dt;
      roll += rollV * dt;

      const targetEnergy =
        curState === 'acting'
          ? 0.95
          : curState === 'thinking'
            ? 0.78
            : curState === 'error'
              ? 0.65
              : isHovered
                ? 0.72
                : isSleeping
                  ? 0.10
                  : 0.24;

      const styleRate = Math.min(1, dt * 6.5);
      const targetBody = hexToRgb01(curStyle.bodyColor);
      const targetAccent = hexToRgb01(curStyle.accentColor);
      curBody[0] += (targetBody[0] - curBody[0]) * styleRate;
      curBody[1] += (targetBody[1] - curBody[1]) * styleRate;
      curBody[2] += (targetBody[2] - curBody[2]) * styleRate;
      curAccent[0] += (targetAccent[0] - curAccent[0]) * styleRate;
      curAccent[1] += (targetAccent[1] - curAccent[1]) * styleRate;
      curAccent[2] += (targetAccent[2] - curAccent[2]) * styleRate;
      curMist += (curStyle.mistSoftness - curMist) * styleRate;
      curAura += (curStyle.auraIntensity - curAura) * styleRate;

      energy += (targetEnergy - energy) * Math.min(1, dt * 4.0);
      errorMix += ((curState === 'error' ? 1 : 0) - errorMix) * Math.min(1, dt * 4.5);
      simTime += dt * (reducedMotion ? 0.10 : 0.72 + energy * 0.68);

      const isDark =
        document.documentElement.getAttribute('data-theme') === 'dark' ? 1.0 : 0.0;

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
      const cy = 48;
      const R_SVG = 25.5;
      const rollDeg = (roll * 180) / Math.PI;
      const blinking = now < blinkEndAt;

      const lp = rotate3D(leftBase.x, leftBase.y, leftBase.z, yaw, pitch, roll);
      const rp = rotate3D(rightBase.x, rightBase.y, rightBase.z, yaw, pitch, roll);

      const lx = cx + lp.x * R_SVG;
      const ly = cy - lp.y * R_SVG;
      const rx = cx + rp.x * R_SVG;
      const ry = cy - rp.y * R_SVG;

      const lScaleX = Math.max(0.45, Math.sqrt(Math.max(0, lp.z)));
      const rScaleX = Math.max(0.45, Math.sqrt(Math.max(0, rp.z)));
      const baseR = isHovered ? 3.55 : 3.35;

      const eyeMode = isSleeping ? 'sleep' : curStyle.eyeStyle;

      if (leftEllipseRef.current && rightEllipseRef.current) {
        const rxScale =
          eyeMode === 'oval' ? 0.82 : eyeMode === 'calm' ? 1.18 : 1.0;
        const ryScale =
          eyeMode === 'oval' ? 1.32 : eyeMode === 'calm' ? 0.48 : 1.0;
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
          const lw = 3.3 * lScaleX;
          const rw = 3.3 * rScaleX;
          const curveDy = eyeMode === 'happy' ? (blinking ? -1.2 : -3.4) : 3.5;
          const yOff = eyeMode === 'happy' ? 1.1 : 0;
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
        const mx = (lx + rx) / 2;
        const my = (ly + ry) / 2;
        spinEl.setAttribute('transform', `translate(${(mx - 50).toFixed(2)} ${(my - 50).toFixed(2)})`);
      }

      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      window.cancelAnimationFrame(rafId);
      gl.deleteBuffer(quadBuf);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(fboTex);
      gl.deleteProgram(sceneProg);
      gl.deleteProgram(blurProg);
    };
  }, [interactive]);

  const visualState: ZeroOrbVisualState =
    state !== 'idle' ? state : sleeping ? 'sleep' : 'idle';
  const isLightOrb = perceivedLuma(style.bodyColor) > 0.55;
  const effectiveEyeMode = visualState === 'sleep' ? 'sleep' : style.eyeStyle;
  const usesPathEyes =
    effectiveEyeMode === 'sleep' || effectiveEyeMode === 'happy' || effectiveEyeMode === 'spark';
  const isFilledPath = effectiveEyeMode === 'spark';

  return (
    <span
      ref={rootRef}
      className="zero-orb"
      data-visual={visualState}
      data-tone={isLightOrb ? 'light' : 'dark'}
      data-hovered={hovered}
      data-webgl={webglReady}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className="zero-orb__canvas" />

      {!webglReady ? (
        <span
          className="zero-orb__fallback-body"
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
              d="M 38 49 Q 41 52.5 44 49"
              fill={isFilledPath ? style.eyeColor : 'none'}
              stroke={isFilledPath ? 'none' : style.eyeColor}
              strokeWidth="1.95"
              strokeLinecap="round"
            />
            <path
              ref={rightPathRef}
              d="M 56 49 Q 59 52.5 62 49"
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

        {visualState === 'acting' ? (
          <g ref={spinnerRef} aria-hidden="true">
            <g className="zero-orb__spinner">
              <path
                d="M 46.2 46.2 A 4.8 4.8 0 0 1 53.8 46.2"
                fill="none"
                stroke={style.eyeColor}
                strokeWidth="1.7"
                strokeLinecap="round"
              />
              <path
                d="M 53.8 53.8 A 4.8 4.8 0 0 1 46.2 53.8"
                fill="none"
                stroke={style.eyeColor}
                strokeWidth="1.7"
                strokeLinecap="round"
              />
            </g>
          </g>
        ) : null}
      </svg>
    </span>
  );
}
