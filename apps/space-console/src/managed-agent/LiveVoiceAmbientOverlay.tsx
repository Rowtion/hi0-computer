import './live-voice-overlays.css';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useReducedMotion } from 'motion/react';
import type { SpiritOrbAnchor } from './SpiritOrbDock';
import type { LiveVoiceLevelChannel, LiveVoiceStatus } from './live-voice-preferences';

export interface LiveVoiceAmbientOverlayProps {
  active: boolean;
  status: LiveVoiceStatus;
  voiceLevel?: number;
  voiceLevelChannel?: LiveVoiceLevelChannel;
  originX: number;
  originY: number;
  anchor: SpiritOrbAnchor;
  wakePulseSeq: number;
  docTheme: 'light' | 'dark';
  usePortal?: boolean;
}

export interface AmbientOverlayUniformState {
  presence: number;
  spread: number;
  voiceMix: number;
  speakingMix: number;
  darkMix: number;
}

export interface AmbientOverlayUniformTargets {
  isActive: boolean;
  isSpeaking: boolean;
  isDark: boolean;
  voiceLevel: number;
}

export function stepAmbientOverlayUniforms(
  current: AmbientOverlayUniformState,
  targets: AmbientOverlayUniformTargets,
  dt: number,
  isReduced: boolean,
): AmbientOverlayUniformState {
  const targetPresence = targets.isActive ? 1 : 0;
  const targetSpread = targets.isActive ? 1 : 0;
  const targetVoice = targets.voiceLevel;
  const targetSpeaking = targets.isSpeaking ? 1 : 0;
  const targetDark = targets.isDark ? 1 : 0;

  if (isReduced) {
    return {
      presence: targetPresence,
      spread: targetSpread,
      voiceMix: targetVoice,
      speakingMix: targetSpeaking,
      darkMix: targetDark,
    };
  }

  return {
    presence:
      current.presence +
      (targetPresence - current.presence) * Math.min(1, dt * (targets.isActive ? 10.5 : 13.0)),
    spread:
      current.spread +
      (targetSpread - current.spread) * Math.min(1, dt * (targets.isActive ? 9.5 : 13.5)),
    voiceMix:
      current.voiceMix +
      (targetVoice - current.voiceMix) *
        Math.min(1, dt * (targetVoice > current.voiceMix ? 15 : 7.0)),
    speakingMix: current.speakingMix + (targetSpeaking - current.speakingMix) * Math.min(1, dt * 6.0),
    darkMix: current.darkMix + (targetDark - current.darkMix) * Math.min(1, dt * 8.0),
  };
}

/** Exit collapses ~20% faster than the 340ms entrance per Kites Motion Foundations. */
const EXIT_COLLAPSE_MS = 280;
const SPARK_COUNT = 26;

// Program 1: Restrained single-edge horizon light beam + living aurora mist (inspired by Kites Motion
// `voice-dictation-glow-along-the-screen-edge` & `ai-voice-input-with-a-living-glow`).
// Pure ASCII GLSL (Metal & WKWebView ANGLE compliant; zero negative-base pow; filmic dithered).
const VERT_HORIZON = [
  'attribute vec2 aPos;',
  'varying vec2 vUv;',
  'void main() {',
  '  vUv = aPos * 0.5 + 0.5;',
  '  gl_Position = vec4(aPos, 0.0, 1.0);',
  '}',
].join('\n');

const FRAG_HORIZON = [
  'precision highp float;',
  'varying vec2 vUv;',
  'uniform vec2 uRes;',
  'uniform float uDpr;',
  'uniform float uOriginX;',
  'uniform float uTopEdge;',
  'uniform float uTime;',
  'uniform float uSpread;',
  'uniform float uPresence;',
  'uniform float uWakePulse;',
  'uniform float uVoice;',
  'uniform float uSpeaking;',
  'uniform float uDark;',
  'uniform float uReducedMotion;',
  '',
  'float hash(vec2 p) {',
  '  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);',
  '}',
  'float noise(vec2 p) {',
  '  vec2 i = floor(p);',
  '  vec2 f = fract(p);',
  '  vec2 u = f * f * (3.0 - 2.0 * f);',
  '  return mix(',
  '    mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),',
  '    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),',
  '    u.y',
  '  );',
  '}',
  'float fbm(vec2 p) {',
  '  float v = 0.0;',
  '  float a = 0.5;',
  '  mat2 m = mat2(0.80, -0.60, 0.60, 0.80);',
  '  for (int i = 0; i < 3; i++) {',
  '    v += a * noise(p);',
  '    p = m * p * 2.03 + vec2(2.7, 6.1);',
  '    a *= 0.5;',
  '  }',
  '  return v;',
  '}',
  '',
  'vec3 sampleHorizonSpectrum(float u, float t, float speaking, float dark) {',
  '  // Silky horizontal chromatic spectrum (cyan -> azure -> iris-violet -> rose -> hint of warm peach)',
  '  float p = u * 1.45 - t * 0.24;',
  '  float wCyan   = 0.5 + 0.5 * cos((p + 0.15) * 6.28318);',
  '  float wBlue   = 0.5 + 0.5 * cos((p - 0.12) * 6.28318);',
  '  float wViolet = 0.5 + 0.5 * cos((p - 0.38) * 6.28318);',
  '  float wRose   = 0.5 + 0.5 * cos((p - 0.62) * 6.28318);',
  '  float wPeach  = pow(max(0.0, 0.5 + 0.5 * cos((p - 0.82) * 6.28318)), 2.2);',
  '  float wSum    = max(0.001, wCyan + wBlue + wViolet + wRose + wPeach * 0.7);',
  '',
  '  vec3 cCyan   = mix(vec3(0.04, 0.64, 0.90), vec3(0.18, 0.88, 1.00), dark);',
  '  vec3 cBlue   = mix(vec3(0.15, 0.44, 0.95), vec3(0.26, 0.56, 1.00), dark);',
  '  vec3 cViolet = mix(vec3(0.46, 0.28, 0.92), vec3(0.60, 0.38, 1.00), dark);',
  '  vec3 cRose   = mix(vec3(0.84, 0.28, 0.60), vec3(0.98, 0.40, 0.72), dark);',
  '  vec3 cPeach  = mix(vec3(0.92, 0.50, 0.30), vec3(1.00, 0.64, 0.40), dark);',
  '  vec3 listenCol = (cCyan * wCyan + cBlue * wBlue + cViolet * wViolet + cRose * wRose + cPeach * wPeach * 0.7) / wSum;',
  '',
  '  vec3 sMint = mix(vec3(0.04, 0.68, 0.56), vec3(0.20, 0.92, 0.76), dark);',
  '  vec3 sSky  = mix(vec3(0.08, 0.62, 0.92), vec3(0.26, 0.84, 1.00), dark);',
  '  vec3 sIris = mix(vec3(0.36, 0.44, 0.92), vec3(0.54, 0.62, 1.00), dark);',
  '  float sSum = max(0.001, wCyan + wBlue + wViolet * 0.75);',
  '  vec3 speakCol = (sMint * wCyan + sSky * wBlue + sIris * wViolet * 0.75) / sSum;',
  '  return mix(listenCol, speakCol, speaking);',
  '}',
  '',
  'void main() {',
  '  if (uPresence <= 0.002 || uSpread <= 0.002) {',
  '    gl_FragColor = vec4(0.0);',
  '    return;',
  '  }',
  '  vec2 cssRes = uRes / max(uDpr, 1.0);',
  '  vec2 px = vUv * cssRes;',
  '  float t = uTime * (1.0 - 0.88 * uReducedMotion);',
  '  // Distance in CSS pixels inward from the Orb screen edge (0 at edge, 180px at inner fade boundary)',
  '  float yEdge = mix(px.y, cssRes.y - px.y, uTopEdge);',
  '  float dx = px.x - (uOriginX / max(uDpr, 1.0));',
  '',
  '  // Restrained horizontal span centered on the Spirit Orb (unfolds out on wake, collapses in on stop)',
  '  float voiceLift = uVoice + uWakePulse * 0.65;',
  '  float halfSpan = min(cssRes.x * 0.44, 560.0) * (0.94 + 0.14 * voiceLift) * uSpread;',
  '  float xRatio = abs(dx) / max(halfSpan, 1.0);',
  '  float horizBell = pow(clamp(1.0 - xRatio, 0.0, 1.0), 1.45);',
  '  float horizCore = pow(clamp(1.0 - xRatio * 0.90, 0.0, 1.0), 1.15);',
  '  if (horizCore <= 0.001) {',
  '    gl_FragColor = vec4(0.0);',
  '    return;',
  '  }',
  '',
  '  // Organic living aurora hills rising gently from the edge (like Jakub Antalik living glow)',
  '  float nx = dx / max(halfSpan, 1.0);',
  '  float flow1 = fbm(vec2(nx * 2.4 + t * 0.28, yEdge * 0.011 - t * 0.22));',
  '  float flow2 = fbm(vec2(nx * 3.8 - t * 0.22 + 4.1, yEdge * 0.015 - t * 0.18));',
  '  float waveRidge = 0.72 + 0.42 * flow1 + 0.22 * sin(nx * 5.2 - t * 2.1 + flow2 * 2.4);',
  '',
  '  // 1) Razor-crisp luminous bottom horizon line hugging the screen edge (3-5px core)',
  '  float lineThick = 3.0 + 2.0 * voiceLift + 1.4 * horizBell;',
  '  float horizonLine = exp(-pow(yEdge / max(lineThick, 0.5), 1.52)) * horizCore;',
  '',
  '  // 2) Soft rising inner bloom cradling the Spirit Orb from below (28-56px)',
  '  float innerH = (28.0 + 34.0 * voiceLift) * (0.50 + 0.60 * horizBell) * waveRidge;',
  '  float innerBloom = exp(-pow(yEdge / max(innerH, 1.0), 1.42)) * horizBell;',
  '',
  '  // 3) Feathered living aurora mist rising softly behind the Orb (74-135px, vanishes cleanly before strip top)',
  '  float mistH = (74.0 + 68.0 * voiceLift) * (0.36 + 0.76 * horizBell) * (0.74 + 0.46 * flow1);',
  '  float auroraMist = exp(-pow(yEdge / max(mistH, 1.0), 1.34)) * horizBell;',
  '',
  '  // Guarantee zero hard seam at the upper edge of the 180px strip',
  '  float topGuard = smoothstep(cssRes.y, cssRes.y * 0.48, yEdge);',
  '  float themeAlpha = mix(0.84, 1.0, uDark);',
  '  float breathe = 0.90 + 0.10 * sin(t * 2.1 + nx * 1.4);',
  '',
  '  float alpha =',
  '    (horizonLine * 0.95 + innerBloom * 0.56 + auroraMist * 0.34) *',
  '    topGuard *',
  '    breathe *',
  '    (0.86 + 0.26 * voiceLift) *',
  '    themeAlpha *',
  '    uPresence;',
  '  alpha = clamp(alpha, 0.0, 0.94);',
  '',
  '  vec3 specCol = sampleHorizonSpectrum(nx * 0.55 + 0.5 + (flow2 - 0.5) * 0.14, t, uSpeaking, uDark);',
  '  // Crisp luminous opal-white hot filament strictly in the razor-thin center of the horizon line',
  '  float filament = horizonLine * exp(-xRatio * xRatio * 2.6) * (0.42 + 0.24 * voiceLift);',
  '  vec3 finalCol = mix(specCol, vec3(0.96, 0.99, 1.0), clamp(filament, 0.0, 0.58));',
  '',
  '  float dither = (hash(gl_FragCoord.xy + fract(t) * 23.0) - 0.5) / 255.0;',
  '  vec3 premul = clamp(finalCol * alpha + dither * alpha, 0.0, 1.0);',
  '  gl_FragColor = vec4(premul, alpha);',
  '}',
].join('\n');

// Program 2: Ultra-fine rising starlight micro-sparks drifting up from the active bottom edge
// (inspired by @tornikegomareli `voice-dictation-glow-along-the-screen-edge`).
const VERT_SPARKS = [
  'attribute vec4 aSeed;',
  'uniform vec2 uRes;',
  'uniform float uDpr;',
  'uniform float uOriginX;',
  'uniform float uTopEdge;',
  'uniform float uTime;',
  'uniform float uSpread;',
  'uniform float uPresence;',
  'uniform float uWakePulse;',
  'uniform float uVoice;',
  'uniform float uSpeaking;',
  'uniform float uDark;',
  'varying vec3 vColor;',
  'varying float vAlpha;',
  '',
  'vec3 sparkPalette(float idx, float speaking, float dark) {',
  '  vec3 c0 = mix(vec3(0.08, 0.68, 0.94), vec3(0.28, 0.90, 1.00), dark);',
  '  vec3 c1 = mix(vec3(0.46, 0.34, 0.94), vec3(0.66, 0.48, 1.00), dark);',
  '  vec3 c2 = mix(vec3(0.86, 0.32, 0.64), vec3(1.00, 0.48, 0.78), dark);',
  '  vec3 c3 = mix(vec3(0.94, 0.56, 0.32), vec3(1.00, 0.72, 0.46), dark);',
  '  vec3 listen = idx < 0.33 ? mix(c0, c1, idx * 3.0) : idx < 0.66 ? mix(c1, c2, (idx - 0.33) * 3.0) : mix(c2, c3, (idx - 0.66) * 3.0);',
  '  vec3 speak = mix(vec3(0.26, 0.94, 0.78), vec3(0.36, 0.86, 1.00), idx);',
  '  return mix(listen, speak, speaking);',
  '}',
  '',
  'void main() {',
  '  vec2 cssRes = uRes / max(uDpr, 1.0);',
  '  float lifeSpeed = 0.24 + aSeed.z * 0.22 + uVoice * 0.14;',
  '  float life = fract(aSeed.y + uTime * lifeSpeed);',
  '  float voiceLift = uVoice + uWakePulse * 0.65;',
  '  float halfSpan = min(cssRes.x * 0.39, 490.0) * uSpread;',
  '',
  '  float baseOffsetX = (aSeed.x * 2.0 - 1.0) * halfSpan;',
  '  float swayX = sin(uTime * (1.2 + aSeed.w * 1.4) + aSeed.x * 18.0) * (6.0 + life * 14.0);',
  '  float pxX = (uOriginX / max(uDpr, 1.0)) + baseOffsetX + swayX;',
  '',
  '  float maxRise = (44.0 + aSeed.w * 74.0) * (0.88 + 0.55 * voiceLift);',
  '  float yEdge = 4.0 + pow(life, 0.80) * maxRise;',
  '  float pxY = mix(yEdge, cssRes.y - yEdge, uTopEdge);',
  '',
  '  vec2 ndc = (vec2(pxX, pxY) / cssRes) * 2.0 - 1.0;',
  '  gl_Position = vec4(ndc, 0.0, 1.0);',
  '  gl_PointSize = (3.4 + aSeed.w * 3.2 + voiceLift * 1.4) * uDpr;',
  '',
  '  float fadeIn = smoothstep(0.0, 0.14, life);',
  '  float fadeOut = 1.0 - smoothstep(0.48, 1.0, life);',
  '  float edgeTaper = clamp(1.0 - abs(baseOffsetX) / max(halfSpan, 1.0), 0.0, 1.0);',
  '  float twinkle = 0.76 + 0.24 * sin(uTime * 5.2 + aSeed.y * 40.0);',
  '  vAlpha = fadeIn * fadeOut * pow(edgeTaper, 0.55) * twinkle * (0.72 + 0.28 * voiceLift) * uPresence * uSpread;',
  '  vColor = mix(sparkPalette(aSeed.x, uSpeaking, uDark), vec3(1.0), 0.36);',
  '}',
].join('\n');

const FRAG_SPARKS = [
  'precision highp float;',
  'varying vec3 vColor;',
  'varying float vAlpha;',
  'void main() {',
  '  vec2 d = gl_PointCoord - vec2(0.5);',
  '  float r2 = dot(d, d) * 4.0;',
  '  if (r2 > 1.0) discard;',
  '  float soft = exp(-r2 * 3.4) * (1.0 - r2);',
  '  float a = clamp(vAlpha * soft, 0.0, 0.95);',
  '  gl_FragColor = vec4(vColor * a, a);',
  '}',
].join('\n');

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh);
    return null;
  }
  return sh;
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

function buildDeterministicSparkSeeds(count: number): Float32Array {
  const out = new Float32Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    // Low-discrepancy golden-ratio sequence for evenly distributed organic spark motes
    const f1 = ((i + 0.5) / count + ((i * 0.61803398875) % 1) * 0.15) % 1;
    const f2 = (i * 0.7548776662) % 1;
    const f3 = (i * 0.5698402909) % 1;
    const f4 = (i * 0.3819660113) % 1;
    out[i * 4 + 0] = f1;
    out[i * 4 + 1] = f2;
    out[i * 4 + 2] = f3;
    out[i * 4 + 3] = f4;
  }
  return out;
}

/**
 * Restrained single-edge voice horizon overlay inspired by Kites Motion
 * (`voice-dictation-glow-along-the-screen-edge` & `ai-voice-input-with-a-living-glow`):
 *
 * - Confined strictly to a sleek 180px strip along the Spirit Orb's screen edge (bottom or top),
 *   leaving the rest of the desktop completely clean and unobstructed.
 * - On activation (`t = 0ms`), a razor-clean iridescent horizon unfolds outward from beneath the Orb
 *   while a soft living aurora rises gently with voice volume and delicate micro-sparks drift upward.
 * - On stop, collapses cleanly inward (~240ms) back into the Orb and releases WebGL completely.
 */
export function LiveVoiceAmbientOverlay({
  active,
  status,
  voiceLevel,
  voiceLevelChannel,
  originX,
  originY,
  anchor,
  wakePulseSeq,
  docTheme,
  usePortal = true,
}: LiveVoiceAmbientOverlayProps) {
  const reducedMotion = Boolean(useReducedMotion());
  const [mounted, setMounted] = useState<boolean>(active);
  const [webglReady, setWebglReady] = useState<boolean>(true);
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const renderOnceRef = useRef<(() => void) | null>(null);

  const activeRef = useRef(active);
  activeRef.current = active;
  const statusRef = useRef(status);
  statusRef.current = status;
  const controlledVoiceLevelRef = useRef<number | undefined>(voiceLevel);
  controlledVoiceLevelRef.current = voiceLevel;
  const voiceLevelChannelRef = useRef<LiveVoiceLevelChannel | undefined>(voiceLevelChannel);
  voiceLevelChannelRef.current = voiceLevelChannel;
  const readVoiceLevel = (): number => {
    const raw =
      controlledVoiceLevelRef.current !== undefined
        ? controlledVoiceLevelRef.current
        : voiceLevelChannelRef.current?.current;
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
  };
  const originRef = useRef({ x: originX, y: originY });
  originRef.current = { x: originX, y: originY };
  const topEdgeRef = useRef(anchor.startsWith('top'));
  topEdgeRef.current = anchor.startsWith('top');
  const themeRef = useRef(docTheme);
  themeRef.current = docTheme;
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;

  const wakeStartPerfRef = useRef<number>(typeof performance !== 'undefined' ? performance.now() : 0);
  const prevWakePulseRef = useRef<number>(wakePulseSeq);
  const prevActiveForWakeRef = useRef<boolean>(active);

  if (
    wakePulseSeq !== prevWakePulseRef.current ||
    (active && !prevActiveForWakeRef.current)
  ) {
    if (active || wakePulseSeq > prevWakePulseRef.current) {
      wakeStartPerfRef.current = typeof performance !== 'undefined' ? performance.now() : 0;
    }
    prevWakePulseRef.current = wakePulseSeq;
  }
  prevActiveForWakeRef.current = active;

  // Keep mounted briefly during inward collapse on deactivation
  useEffect(() => {
    if (active) {
      setMounted(true);
      return;
    }
    if (!mounted || typeof window === 'undefined') return;
    const timer = window.setTimeout(() => setMounted(false), EXIT_COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [active, mounted]);

  useEffect(() => {
    if (!mounted || typeof window === 'undefined') return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext('webgl', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: 'default',
    });
    if (!gl || gl.isContextLost()) {
      setWebglReady(false);
      return;
    }
    setWebglReady(true);

    const horizonProg = linkProgram(gl, VERT_HORIZON, FRAG_HORIZON);
    const sparkProg = linkProgram(gl, VERT_SPARKS, FRAG_SPARKS);
    if (!horizonProg) {
      if (sparkProg) gl.deleteProgram(sparkProg);
      setWebglReady(false);
      return;
    }

    const quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const sparkBuf = sparkProg ? gl.createBuffer() : null;
    if (sparkBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, sparkBuf);
      gl.bufferData(gl.ARRAY_BUFFER, buildDeterministicSparkSeeds(SPARK_COUNT), gl.STATIC_DRAW);
    }

    const hPosLoc = gl.getAttribLocation(horizonProg, 'aPos');
    const hU = {
      res: gl.getUniformLocation(horizonProg, 'uRes'),
      dpr: gl.getUniformLocation(horizonProg, 'uDpr'),
      originX: gl.getUniformLocation(horizonProg, 'uOriginX'),
      topEdge: gl.getUniformLocation(horizonProg, 'uTopEdge'),
      time: gl.getUniformLocation(horizonProg, 'uTime'),
      spread: gl.getUniformLocation(horizonProg, 'uSpread'),
      presence: gl.getUniformLocation(horizonProg, 'uPresence'),
      wakePulse: gl.getUniformLocation(horizonProg, 'uWakePulse'),
      voice: gl.getUniformLocation(horizonProg, 'uVoice'),
      speaking: gl.getUniformLocation(horizonProg, 'uSpeaking'),
      dark: gl.getUniformLocation(horizonProg, 'uDark'),
      reducedMotion: gl.getUniformLocation(horizonProg, 'uReducedMotion'),
    };

    const sSeedLoc = sparkProg ? gl.getAttribLocation(sparkProg, 'aSeed') : -1;
    const sU = sparkProg
      ? {
          res: gl.getUniformLocation(sparkProg, 'uRes'),
          originX: gl.getUniformLocation(sparkProg, 'uOriginX'),
          topEdge: gl.getUniformLocation(sparkProg, 'uTopEdge'),
          time: gl.getUniformLocation(sparkProg, 'uTime'),
          spread: gl.getUniformLocation(sparkProg, 'uSpread'),
          presence: gl.getUniformLocation(sparkProg, 'uPresence'),
          wakePulse: gl.getUniformLocation(sparkProg, 'uWakePulse'),
          voice: gl.getUniformLocation(sparkProg, 'uVoice'),
          speaking: gl.getUniformLocation(sparkProg, 'uSpeaking'),
          dark: gl.getUniformLocation(sparkProg, 'uDark'),
          dpr: gl.getUniformLocation(sparkProg, 'uDpr'),
        }
      : null;

    const STRIP_HEIGHT_CSS = 180;
    const syncBackingSize = () => {
      const vw = Math.max(320, window.innerWidth || 1280);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const bw = Math.max(320, Math.min(3200, Math.round(vw * dpr)));
      const bh = Math.round(STRIP_HEIGHT_CSS * dpr);
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }
      return { vw, bw, bh, dpr };
    };

    let dims = syncBackingSize();
    const onResize = () => {
      dims = syncBackingSize();
      renderOnceRef.current?.();
    };
    window.addEventListener('resize', onResize, { passive: true });

    let simTime = 0;
    let lastTs = performance.now();
    let presence = activeRef.current ? (reducedMotionRef.current ? 1 : 0.12) : 0;
    let spread = activeRef.current ? (reducedMotionRef.current ? 1 : 0.08) : 0;
    let voiceMix = 0;
    let speakingMix = statusRef.current === 'speaking' ? 1 : 0;
    let darkMix = themeRef.current === 'dark' ? 1 : 0;
    let rafId = 0;

    const renderFrame = (now: number) => {
      const dt = Math.min((now - lastTs) / 1000, 0.05);
      lastTs = now;
      simTime += dt;

      const isActive = activeRef.current;
      const curStatus = statusRef.current;
      const isReduced = reducedMotionRef.current;

      // Fast ease-out entrance (~320ms), ~20% snappier inward collapse on exit (~240ms);
      // snap all uniforms immediately to targets under reduced motion.
      const stepped = stepAmbientOverlayUniforms(
        { presence, spread, voiceMix, speakingMix, darkMix },
        {
          isActive,
          isSpeaking: curStatus === 'speaking',
          isDark: themeRef.current === 'dark',
          voiceLevel: readVoiceLevel(),
        },
        dt,
        isReduced,
      );
      presence = stepped.presence;
      spread = stepped.spread;
      voiceMix = stepped.voiceMix;
      speakingMix = stepped.speakingMix;
      darkMix = stepped.darkMix;

      const wakeAgeSec = Math.max(0, (now - wakeStartPerfRef.current) / 1000);
      const wakePulse = isActive && !isReduced ? Math.exp(-wakeAgeSec * 4.2) : 0;

      const { vw, bw, bh, dpr } = dims;
      const ox = (originRef.current.x / Math.max(1, vw)) * bw;
      const topEdge = topEdgeRef.current ? 1 : 0;

      gl.viewport(0, 0, bw, bh);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      // Pass 1: Edge Horizon + Living Aurora Mist
      gl.useProgram(horizonProg);
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
      gl.enableVertexAttribArray(hPosLoc);
      gl.vertexAttribPointer(hPosLoc, 2, gl.FLOAT, false, 0, 0);

      gl.uniform2f(hU.res, bw, bh);
      gl.uniform1f(hU.dpr, dpr);
      gl.uniform1f(hU.originX, ox);
      gl.uniform1f(hU.topEdge, topEdge);
      gl.uniform1f(hU.time, simTime);
      gl.uniform1f(hU.spread, spread);
      gl.uniform1f(hU.presence, presence);
      gl.uniform1f(hU.wakePulse, wakePulse);
      gl.uniform1f(hU.voice, voiceMix);
      gl.uniform1f(hU.speaking, speakingMix);
      gl.uniform1f(hU.dark, darkMix);
      gl.uniform1f(hU.reducedMotion, isReduced ? 1 : 0);

      gl.drawArrays(gl.TRIANGLES, 0, 6);

      // Pass 2: Additive rising delicate micro-sparks (disabled cleanly under reduced motion)
      if (sparkProg && sparkBuf && sU && sSeedLoc >= 0 && !isReduced && presence > 0.04) {
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.useProgram(sparkProg);
        gl.bindBuffer(gl.ARRAY_BUFFER, sparkBuf);
        gl.enableVertexAttribArray(sSeedLoc);
        gl.vertexAttribPointer(sSeedLoc, 4, gl.FLOAT, false, 0, 0);

        gl.uniform2f(sU.res, bw, bh);
        gl.uniform1f(sU.originX, ox);
        gl.uniform1f(sU.topEdge, topEdge);
        gl.uniform1f(sU.time, simTime);
        gl.uniform1f(sU.spread, spread);
        gl.uniform1f(sU.presence, presence);
        gl.uniform1f(sU.wakePulse, wakePulse);
        gl.uniform1f(sU.voice, voiceMix);
        gl.uniform1f(sU.speaking, speakingMix);
        gl.uniform1f(sU.dark, darkMix);
        gl.uniform1f(sU.dpr, dpr);

        gl.drawArrays(gl.POINTS, 0, SPARK_COUNT);
      }

      if ((isActive || presence > 0.008) && !isReduced) {
        rafId = window.requestAnimationFrame(renderFrame);
      } else {
        rafId = 0;
      }
    };

    renderOnceRef.current = () => {
      if (!reducedMotionRef.current || rafId) return;
      rafId = window.requestAnimationFrame(renderFrame);
    };

    rafId = window.requestAnimationFrame(renderFrame);

    return () => {
      renderOnceRef.current = null;
      window.removeEventListener('resize', onResize);
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      if (!gl.isContextLost()) {
        gl.deleteBuffer(quadBuf);
        if (sparkBuf) gl.deleteBuffer(sparkBuf);
        gl.deleteProgram(horizonProg);
        if (sparkProg) gl.deleteProgram(sparkProg);
      }
    };
  }, [mounted]);

  // In reduced-motion WebGL mode, schedule a single redraw when display props update
  useEffect(() => {
    if (!mounted || !webglReady || !reducedMotion) return;
    renderOnceRef.current?.();
  }, [mounted, webglReady, reducedMotion, active, status, docTheme, anchor, originX, voiceLevel]);

  // In reduced-motion WebGL mode, subscribe to imperative voiceLevelChannel updates without
  // re-subscribing when reactive display props change
  useEffect(() => {
    if (!mounted || !webglReady || !reducedMotion) return;
    if (voiceLevel !== undefined || !voiceLevelChannel) return;
    renderOnceRef.current?.();
    return voiceLevelChannel.subscribe(() => {
      renderOnceRef.current?.();
    });
  }, [mounted, webglReady, reducedMotion, voiceLevel, voiceLevelChannel]);

  // In non-WebGL CSS fallback mode, imperatively update `--hi0-voice-level` on the container
  useEffect(() => {
    if (!mounted || webglReady) return;
    const el = containerRef.current;
    if (!el) return;
    const applyLevel = (level: number) => {
      const clamped = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
      el.style.setProperty('--hi0-voice-level', clamped.toFixed(3));
    };
    applyLevel(readVoiceLevel());
    if (voiceLevel !== undefined || !voiceLevelChannel) return;
    return voiceLevelChannel.subscribe(applyLevel);
  }, [mounted, voiceLevel, voiceLevelChannel, webglReady]);

  if (!mounted) {
    return null;
  }

  const effectiveStatus: LiveVoiceStatus =
    active && (status === 'idle' || status === 'error') ? 'listening' : status;
  const clampedLevel = readVoiceLevel();
  const verticalZone = anchor.startsWith('top') ? 'top' : 'bottom';

  const overlayNode = (
    <div
      ref={containerRef}
      className="hi0-voice-ambient"
      data-active={active ? 'true' : 'false'}
      data-status={effectiveStatus}
      data-theme={docTheme}
      data-vzone={verticalZone}
      data-anchor={anchor}
      data-renderer={webglReady ? 'webgl' : 'fallback'}
      aria-hidden="true"
      style={
        {
          '--hi0-voice-level': clampedLevel.toFixed(3),
          '--hi0-voice-origin-x': `${Math.round(originX)}px`,
          '--hi0-voice-origin-y': `${Math.round(originY)}px`,
        } as React.CSSProperties
      }
    >
      <canvas ref={canvasRef} className="hi0-voice-ambient__canvas" />
      {!webglReady ? <div className="hi0-voice-ambient__fallback" /> : null}
    </div>
  );

  if (usePortal && typeof document !== 'undefined' && document.body) {
    return createPortal(overlayNode, document.body);
  }
  return overlayNode;
}
