import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useReducedMotion } from 'motion/react';
import type { SpiritOrbAnchor } from './SpiritOrbDock';
import type { LiveVoiceStatus } from './useLiveDuplexVoice';

export interface LiveVoiceAmbientOverlayProps {
  active: boolean;
  status: LiveVoiceStatus;
  voiceLevel: number;
  originX: number;
  originY: number;
  anchor: SpiritOrbAnchor;
  wakePulseSeq: number;
  docTheme: 'light' | 'dark';
  usePortal?: boolean;
}

const EXIT_DISSOLVE_MS = 380;

// Pure ASCII GLSL shaders (Metal & WKWebView ANGLE compliant; zero negative-base pow; filmic dithered)
const VERT_AURORA = [
  'attribute vec2 aPos;',
  'varying vec2 vUv;',
  'void main() {',
  '  vUv = aPos * 0.5 + 0.5;',
  '  gl_Position = vec4(aPos, 0.0, 1.0);',
  '}',
].join('\n');

const FRAG_AURORA = [
  'precision highp float;',
  'varying vec2 vUv;',
  'uniform vec2 uRes;',
  'uniform vec2 uOrigin;',
  'uniform float uTime;',
  'uniform float uPresence;',
  'uniform float uWakeAge;',
  'uniform float uVoice;',
  'uniform float uSpeaking;',
  'uniform float uConnecting;',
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
  '    p = m * p * 2.02 + vec2(3.1, 7.4);',
  '    a *= 0.5;',
  '  }',
  '  return v;',
  '}',
  'float sdRoundedBox(vec2 p, vec2 b, float r) {',
  '  vec2 q = abs(p) - b + vec2(r);',
  '  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;',
  '}',
  'float lobe(float ang, float center, float sharp) {',
  '  return pow(max(0.0, 0.5 + 0.5 * cos(ang - center)), sharp);',
  '}',
  '',
  'void main() {',
  '  if (uPresence <= 0.002) {',
  '    gl_FragColor = vec4(0.0);',
  '    return;',
  '  }',
  '  vec2 px = vUv * uRes;',
  '  vec2 halfRes = uRes * 0.5;',
  '  float minDim = max(1.0, min(uRes.x, uRes.y));',
  '  float maxDim = max(1.0, max(uRes.x, uRes.y));',
  '  float diag = length(uRes);',
  '  float t = uTime * (1.0 - 0.85 * uReducedMotion);',
  '',
  '  // Tight macOS window corner radius so corners stay crisp with zero filled triangles',
  '  float cornerR = min(11.0, minDim * 0.018);',
  '  float edgeDistPx = max(0.0, -sdRoundedBox(px - halfRes, halfRes, cornerR));',
  '  float edgeNorm = edgeDistPx / minDim;',
  '',
  '  // Distance from Spirit Orb center (where wake silk wave originates)',
  '  vec2 fromOrb = px - uOrigin;',
  '  float orbDistPx = length(fromOrb);',
  '  float orbDistNorm = orbDistPx / diag;',
  '  float orbProx = exp(-orbDistPx / (minDim * 0.44));',
  '',
  '  // Flowing angular coordinate + smooth organic FBM distortion along bezel',
  '  float ang = atan(px.y - halfRes.y, px.x - halfRes.x);',
  '  vec2 nCoord = (px / maxDim) * 2.4;',
  '  float flowA = fbm(nCoord + vec2(t * 0.24, -t * 0.17));',
  '  float flowB = fbm(nCoord * 1.55 + vec2(-t * 0.19, t * 0.23) + vec2(5.1, 2.3));',
  '  float warpedAng = ang + (flowA - 0.5) * 0.72 + (flowB - 0.5) * 0.36;',
  '',
  '  // Distinct traveling iridescent color lobes (never averaged into flat lavender!)',
  '  float wCyan   = lobe(warpedAng, -1.57 + t * 0.58, 2.2) + 0.55 * lobe(warpedAng, 1.40 - t * 0.42, 3.0);',
  '  float wBlue   = lobe(warpedAng, -0.35 + t * 0.46, 2.0) + 0.50 * lobe(warpedAng, 2.55 + t * 0.35, 2.6);',
  '  float wViolet = lobe(warpedAng,  0.95 - t * 0.52, 2.3) + 0.45 * lobe(warpedAng, -2.55 + t * 0.40, 2.8);',
  '  float wRose   = lobe(warpedAng,  2.20 + t * 0.64, 3.4) + 0.45 * lobe(warpedAng, -0.95 - t * 0.48, 3.8);',
  '  float wPeach  = lobe(warpedAng, -2.05 - t * 0.54, 4.6);',
  '  float wSum    = max(0.001, wCyan + wBlue + wViolet + wRose + wPeach);',
  '',
  '  // Vivid, jewel-clean chromatic stops (adapted for Cloud light & Abyss dark)',
  '  vec3 cCyan   = mix(vec3(0.04, 0.62, 0.90), vec3(0.18, 0.86, 1.00), uDark);',
  '  vec3 cBlue   = mix(vec3(0.14, 0.42, 0.94), vec3(0.24, 0.54, 1.00), uDark);',
  '  vec3 cViolet = mix(vec3(0.46, 0.28, 0.92), vec3(0.58, 0.36, 1.00), uDark);',
  '  vec3 cRose   = mix(vec3(0.86, 0.26, 0.62), vec3(0.98, 0.38, 0.72), uDark);',
  '  vec3 cPeach  = mix(vec3(0.94, 0.48, 0.34), vec3(1.00, 0.62, 0.44), uDark);',
  '  vec3 listenCol = (cCyan * wCyan + cBlue * wBlue + cViolet * wViolet + cRose * wRose + cPeach * wPeach) / wSum;',
  '',
  '  // Speaking palette: opalescent emerald-mint, electric sky, soft iris-cyan',
  '  vec3 sMint   = mix(vec3(0.04, 0.68, 0.54), vec3(0.18, 0.92, 0.74), uDark);',
  '  vec3 sSky    = mix(vec3(0.08, 0.60, 0.94), vec3(0.24, 0.82, 1.00), uDark);',
  '  vec3 sIris   = mix(vec3(0.36, 0.44, 0.92), vec3(0.54, 0.58, 1.00), uDark);',
  '  float swSum  = max(0.001, wCyan + wBlue + wViolet);',
  '  vec3 speakCol = (sMint * wCyan + sSky * wBlue + sIris * wViolet) / swSum;',
  '',
  '  vec3 auraCol = mix(listenCol, speakCol, uSpeaking);',
  '',
  '  // Progressive radial wake sweep pouring out of the Orb and racing up both screen edges',
  '  float wakeNorm = clamp(uWakeAge / 0.95, 0.0, 1.0);',
  '  float wakeEase = 1.0 - pow(1.0 - wakeNorm, 2.8);',
  '  float perimeterIgnite = mix(smoothstep(orbDistNorm - 0.16, orbDistNorm + 0.05, wakeEase * 1.22), 1.0, uReducedMotion);',
  '',
  '  // Silky chromatic light-curtain sweeping smoothly outward across the viewport on click',
  '  float frontOffset = (flowA - 0.5) * 0.075 + (flowB - 0.5) * 0.045;',
  '  float wavePos = wakeEase * 0.98;',
  '  float dLead = (orbDistNorm - wavePos) + frontOffset;',
  '  float dTrail = (orbDistNorm - (wavePos - 0.055)) + frontOffset;',
  '  float bandW = 0.078 + 0.052 * wakeEase;',
  '  float wakeEnv = sin(wakeNorm * 3.14159265) * (1.0 - wakeNorm * 0.35);',
  '  float leadWave = exp(-(dLead * dLead) / (bandW * bandW)) * wakeEnv * (1.0 - uReducedMotion);',
  '  float trailWave = exp(-(dTrail * dTrail) / ((bandW * 1.35) * (bandW * 1.35))) * wakeEnv * (1.0 - uReducedMotion);',
  '  vec3 wakeCol = mix(cCyan, cRose, clamp(trailWave / max(0.01, leadWave + trailWave), 0.0, 1.0));',
  '  wakeCol = mix(wakeCol, sMint, uSpeaking * 0.7);',
  '  float orbBurst = exp(-orbDistPx / (minDim * (0.20 + 0.24 * wakeEase))) * exp(-uWakeAge * 3.2) * (1.0 - uReducedMotion);',
  '',
  '  // Asymmetric, breathing perimeter ribbon thickness (never a flat uniform bezel!)',
  '  float voiceGain = 0.18 + 0.82 * uVoice + 0.22 * uConnecting;',
  '  float waveThick = 0.58 + 0.62 * flowA + 0.34 * lobe(warpedAng, -1.57 + t * 0.95, 2.4);',
  '  // Slightly gentler around top corners so sidebar/controls stay crystal clean',
  '  float edgeBalance = 0.68 + 0.42 * orbProx + 0.20 * smoothstep(-0.3, 0.9, -sin(ang));',
  '  float thinRim = (0.0028 + 0.0018 * voiceGain + 0.0022 * orbProx) * (0.85 + 0.30 * flowB);',
  '  float midRibbon = (0.014 + 0.014 * voiceGain + 0.036 * orbProx) * waveThick * edgeBalance;',
  '  float airFeather = (0.052 + 0.036 * voiceGain + 0.095 * orbProx) * edgeBalance;',
  '',
  '  float gRim = exp(-pow(edgeNorm / max(thinRim, 0.0008), 1.55));',
  '  float gMid = exp(-pow(edgeNorm / max(midRibbon, 0.001), 1.45));',
  '  float gAir = exp(-pow(edgeNorm / max(airFeather, 0.001), 1.35)) * (0.30 + 0.70 * orbProx);',
  '',
  '  float breathe = 0.90 + 0.10 * sin(t * 1.75 + warpedAng * 0.65);',
  '  float themeAlpha = mix(0.72, 1.0, uDark);',
  '  float perimeterAlpha =',
  '    (gRim * 0.72 + gMid * 0.36 + gAir * 0.16) *',
  '    perimeterIgnite *',
  '    breathe *',
  '    (0.76 + 0.34 * voiceGain) *',
  '    themeAlpha;',
  '',
  '  // Soft radial light pool directly behind the Spirit Orb',
  '  float orbPool = exp(-pow(orbDistPx / (minDim * (0.14 + 0.07 * voiceGain)), 1.85)) *',
  '    (0.22 + 0.24 * voiceGain) * perimeterIgnite * themeAlpha;',
  '',
  '  // Silk wake curtain alpha (visible, airy, zero harsh lines)',
  '  float sweepAlpha = (leadWave * 0.28 + trailWave * 0.18 + orbBurst * 0.42) * themeAlpha;',
  '  float totalAlpha = clamp((perimeterAlpha + orbPool + sweepAlpha) * uPresence, 0.0, 0.86);',
  '',
  '  // Blend perimeter chromatic aurora with chromatic wake curtain (no chalky milky edge)',
  '  float sweepShare = sweepAlpha / max(0.001, perimeterAlpha + orbPool + sweepAlpha);',
  '  vec3 baseCol = mix(auraCol, wakeCol, sweepShare * 0.72);',
  '  // Delicate chromatic specular sheen only on traveling wave crests (never flat white)',
  '  float glint = pow(max(0.0, gRim * flowB), 1.8) * 0.22;',
  '  vec3 finalCol = mix(baseCol, baseCol * 1.18 + vec3(0.10, 0.12, 0.16), glint);',
  '  float dither = (hash(gl_FragCoord.xy + fract(t) * 19.0) - 0.5) / 255.0;',
  '  vec3 premul = clamp(finalCol * totalAlpha + dither * totalAlpha, 0.0, 1.0);',
  '  gl_FragColor = vec4(premul, totalAlpha);',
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

/**
 * Full-viewport WebGL liquid perimeter aurora & silk wake-wave overlay for Live Duplex Voice.
 *
 * - Renders at half-res with GPU bilinear filtering + filmic dithering for ultra-silky optical softness
 *   and zero color banding, using a macOS rounded-corner perimeter SDF (no crude CSS borders/circles).
 * - On activation (`t = 0ms`), a feathered silk light-wave pours out of the Spirit Orb and radially
 *   ignites the living iridescent edge aurora all the way around the viewport.
 * - Strictly `pointer-events: none`, zero `backdrop-filter`, `prefers-reduced-motion` aware,
 *   and cleanly releases WebGL after its 380ms dissolve when voice stops.
 */
export function LiveVoiceAmbientOverlay({
  active,
  status,
  voiceLevel,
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
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const activeRef = useRef(active);
  activeRef.current = active;
  const statusRef = useRef(status);
  statusRef.current = status;
  const voiceLevelRef = useRef(0);
  voiceLevelRef.current = Number.isFinite(voiceLevel) ? Math.max(0, Math.min(1, voiceLevel)) : 0;
  const originRef = useRef({ x: originX, y: originY });
  originRef.current = { x: originX, y: originY };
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

  // Keep overlay mounted briefly while presence smoothly dissolves 1 -> 0 on stop
  useEffect(() => {
    if (active) {
      setMounted(true);
      return;
    }
    if (!mounted || typeof window === 'undefined') return;
    const timer = window.setTimeout(() => setMounted(false), EXIT_DISSOLVE_MS);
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
    if (!gl) {
      setWebglReady(false);
      return;
    }
    setWebglReady(true);

    const prog = linkProgram(gl, VERT_AURORA, FRAG_AURORA);
    if (!prog) {
      setWebglReady(false);
      return;
    }

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const posLoc = gl.getAttribLocation(prog, 'aPos');
    const u = {
      res: gl.getUniformLocation(prog, 'uRes'),
      origin: gl.getUniformLocation(prog, 'uOrigin'),
      time: gl.getUniformLocation(prog, 'uTime'),
      presence: gl.getUniformLocation(prog, 'uPresence'),
      wakeAge: gl.getUniformLocation(prog, 'uWakeAge'),
      voice: gl.getUniformLocation(prog, 'uVoice'),
      speaking: gl.getUniformLocation(prog, 'uSpeaking'),
      connecting: gl.getUniformLocation(prog, 'uConnecting'),
      dark: gl.getUniformLocation(prog, 'uDark'),
      reducedMotion: gl.getUniformLocation(prog, 'uReducedMotion'),
    };

    const syncBackingSize = () => {
      const vw = Math.max(320, window.innerWidth || 1280);
      const vh = Math.max(240, window.innerHeight || 800);
      // Half-resolution optical buffer upscaled via GPU linear filtering for silky soft gradients & <1% GPU load
      const scale = Math.min(window.devicePixelRatio || 1, 1.5) * 0.52;
      const bw = Math.max(240, Math.min(1152, Math.round(vw * scale)));
      const bh = Math.max(180, Math.min(720, Math.round(vh * scale)));
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }
      return { vw, vh, bw, bh };
    };

    let dims = syncBackingSize();
    const onResize = () => {
      dims = syncBackingSize();
    };
    window.addEventListener('resize', onResize, { passive: true });

    let simTime = 0;
    let lastTs = performance.now();
    let presence = activeRef.current ? 0.08 : 0;
    let voiceMix = 0;
    let speakingMix = statusRef.current === 'speaking' ? 1 : 0;
    let connectingMix = statusRef.current === 'connecting' ? 1 : 0;
    let darkMix = themeRef.current === 'dark' ? 1 : 0;
    let rafId = 0;

    const renderFrame = (now: number) => {
      const dt = Math.min((now - lastTs) / 1000, 0.05);
      lastTs = now;
      simTime += dt;

      const isActive = activeRef.current;
      const curStatus = statusRef.current;
      const targetPresence = isActive ? 1 : 0;
      const presenceSpeed = targetPresence > presence ? 7.5 : 8.8;
      presence += (targetPresence - presence) * Math.min(1, dt * presenceSpeed);

      const targetVoice = voiceLevelRef.current;
      voiceMix += (targetVoice - voiceMix) * Math.min(1, dt * (targetVoice > voiceMix ? 14 : 6.5));
      speakingMix += ((curStatus === 'speaking' ? 1 : 0) - speakingMix) * Math.min(1, dt * 5.5);
      connectingMix += ((curStatus === 'connecting' ? 1 : 0) - connectingMix) * Math.min(1, dt * 6.0);
      darkMix += ((themeRef.current === 'dark' ? 1 : 0) - darkMix) * Math.min(1, dt * 8.0);

      const wakeAgeSec = Math.max(0, (now - wakeStartPerfRef.current) / 1000);
      const { vw, vh, bw, bh } = dims;
      const ox = (originRef.current.x / Math.max(1, vw)) * bw;
      const oy = (1 - originRef.current.y / Math.max(1, vh)) * bh;

      gl.viewport(0, 0, bw, bh);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.useProgram(prog);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

      gl.uniform2f(u.res, bw, bh);
      gl.uniform2f(u.origin, ox, oy);
      gl.uniform1f(u.time, simTime);
      gl.uniform1f(u.presence, presence);
      gl.uniform1f(u.wakeAge, wakeAgeSec);
      gl.uniform1f(u.voice, voiceMix);
      gl.uniform1f(u.speaking, speakingMix);
      gl.uniform1f(u.connecting, connectingMix);
      gl.uniform1f(u.dark, darkMix);
      gl.uniform1f(u.reducedMotion, reducedMotionRef.current ? 1 : 0);

      gl.drawArrays(gl.TRIANGLES, 0, 6);

      if (isActive || presence > 0.008) {
        rafId = window.requestAnimationFrame(renderFrame);
      } else {
        rafId = 0;
      }
    };

    rafId = window.requestAnimationFrame(renderFrame);

    return () => {
      window.removeEventListener('resize', onResize);
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      gl.deleteBuffer(buf);
      gl.deleteProgram(prog);
    };
  }, [mounted]);

  if (!mounted) {
    return null;
  }

  const effectiveStatus: LiveVoiceStatus =
    active && (status === 'idle' || status === 'error') ? 'listening' : status;
  const clampedLevel = Number.isFinite(voiceLevel) ? Math.max(0, Math.min(1, voiceLevel)) : 0;
  const verticalZone = anchor.startsWith('top') ? 'top' : 'bottom';

  const overlayNode = (
    <div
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
