import { useEffect, useId, useRef, useState } from 'react';
import {
  DESKTOP_TASK_SLOT_COLORS,
  MAX_CONCURRENT_BACKGROUND_TASKS,
  type DesktopTaskColorSlot,
  type VoiceListeningMode,
  type ZeroOrbL2State,
  type ZeroOrbL3Override,
} from '@hi0/protocol';
import {
  DEFAULT_ORB_STYLE,
  hexToRgb01,
  perceivedLuma,
  resolveThemeAwareOrbStyle,
  type AgentOrbStyle,
} from './orb-style';

export type ZeroOrbState =
  | 'dormant'
  | 'idle'
  | 'sleep'
  | 'composing'
  | 'speaking'
  | 'thinking'
  | 'scanning'
  | 'acting'
  | 'needs_you'
  | 'error';

export type ZeroOrbVisualState = ZeroOrbState;

export interface ResolveZeroOrbStateInput {
  configured?: boolean;
  sessionStatus?: string | null;
  isRunning?: boolean;
  hasError?: boolean;
  /** Short-lived (~1.5s) wince reaction (`> <` + damped shake) on non-fatal step or voice errors. */
  transientError?: boolean;
  needsYou?: boolean;
  isComposing?: boolean;
  isSpeaking?: boolean;
  liveVoiceActive?: boolean;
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
  'quick_web_search',
  'open_url_or_app',
  'connector_search_tools',
  'get_live_stage_snapshot',
  'get_live_stage_status',
]);

const SCANNING_CODE_RE = /\b(observe|eval|screenshot|inspect|snapshot)\b/i;

export function resolveZeroOrbState(input: ResolveZeroOrbStateInput): ZeroOrbState {
  if (input.configured === false) {
    return 'dormant';
  }
  const running = Boolean(input.isRunning) || input.sessionStatus === 'running';
  if (
    input.sessionStatus === 'error' ||
    Boolean(input.transientError) ||
    Boolean(input.hasError && !running)
  ) {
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
      if (
        tool === 'browser_action' &&
        /\b(read_page|inspect|snapshot)\b/i.test(input.activeToolInputPreview ?? '')
      ) {
        return 'scanning';
      }
      return 'acting';
    }
    if (input.isSpeaking) {
      return 'speaking';
    }
    return 'thinking';
  }
  if (input.isSpeaking) {
    return 'speaking';
  }
  if (input.isComposing || input.liveVoiceActive) {
    return 'composing';
  }
  return 'idle';
}

export interface ZeroOrbL1Task {
  id: string;
  slot: DesktopTaskColorSlot;
  colorHex?: string;
}

export interface ResolveZeroOrbLayersInput {
  l1Tasks?: readonly ZeroOrbL1Task[] | null;
  l2State?: ZeroOrbL2State | null;
  l3Override?: ZeroOrbL3Override | null;
  voiceListeningMode?: VoiceListeningMode | null;
  state?: ZeroOrbState;
  isRunning?: boolean;
  hasError?: boolean;
  transientError?: boolean;
  needsYou?: boolean;
  isComposing?: boolean;
  isSpeaking?: boolean;
  liveVoiceActive?: boolean;
  sessionStatus?: string | null;
  sleeping?: boolean;
  idleElapsedMs?: number;
  sleepAfterMs?: number;
}

export interface ZeroOrbResolvedLayers {
  l1Tasks: Array<{ id: string; slot: DesktopTaskColorSlot; colorHex: string }>;
  l2State: ZeroOrbL2State;
  l3Override: ZeroOrbL3Override;
  l3ColorHex: '#FBBF24' | '#F06A6A' | null;
}

const VALID_HEX6_RE = /^#[0-9a-fA-F]{6}$/;

export function resolveZeroOrbLayers(input: ResolveZeroOrbLayersInput): ZeroOrbResolvedLayers {
  const rawTasks = Array.isArray(input.l1Tasks) ? input.l1Tasks : [];
  const l1Tasks = rawTasks.slice(0, MAX_CONCURRENT_BACKGROUND_TASKS).map((task) => {
    const rawSlot = Number.isFinite(task.slot) ? Math.floor(task.slot) : 0;
    const slot = Math.max(0, Math.min(2, rawSlot)) as DesktopTaskColorSlot;
    const colorHex =
      typeof task.colorHex === 'string' && VALID_HEX6_RE.test(task.colorHex.trim())
        ? task.colorHex.trim().toUpperCase()
        : DESKTOP_TASK_SLOT_COLORS[slot];
    return {
      id: task.id,
      slot,
      colorHex,
    };
  });

  // L3 highest-priority override: needs_you (#FBBF24) strictly overrides error (#F06A6A)
  const running = Boolean(input.isRunning) || input.sessionStatus === 'running';
  const hasNeedsYou =
    input.l3Override === 'needs_you' ||
    Boolean(input.needsYou) ||
    input.sessionStatus === 'waiting_question' ||
    input.sessionStatus === 'waiting_human' ||
    (input.l3Override == null && input.state === 'needs_you');
  const hasError =
    input.l3Override === 'error' ||
    input.sessionStatus === 'error' ||
    Boolean(input.transientError) ||
    Boolean(input.hasError && !running) ||
    (input.l3Override == null && input.state === 'error');

  const l3Override: ZeroOrbL3Override = hasNeedsYou
    ? 'needs_you'
    : hasError
      ? 'error'
      : 'none';
  const l3ColorHex: '#FBBF24' | '#F06A6A' | null =
    l3Override === 'needs_you'
      ? '#FBBF24'
      : l3Override === 'error'
        ? '#F06A6A'
        : null;

  // L2 live interaction state (orthogonal to L1 background tasks)
  const sleepThresholdMs =
    typeof input.sleepAfterMs === 'number' && Number.isFinite(input.sleepAfterMs)
      ? Math.max(0, input.sleepAfterMs)
      : DEFAULT_SLEEP_MS;
  const idleSleeping =
    typeof input.idleElapsedMs === 'number' &&
    Number.isFinite(input.idleElapsedMs) &&
    input.idleElapsedMs >= sleepThresholdMs;

  let l2State: ZeroOrbL2State;
  if (input.l2State) {
    l2State = input.l2State;
  } else if (input.isSpeaking || input.state === 'speaking') {
    l2State = 'speaking';
  } else if (input.voiceListeningMode === 'narration_guard') {
    l2State = 'narration_guard';
  } else if (input.liveVoiceActive || input.isComposing || input.state === 'composing') {
    l2State = 'listening';
  } else if (input.sleeping || input.state === 'sleep' || idleSleeping) {
    l2State = 'sleep';
  } else {
    l2State = 'idle';
  }

  return {
    l1Tasks,
    l2State,
    l3Override,
    l3ColorHex,
  };
}

export interface ZeroSpiritOrbProps {
  state?: ZeroOrbState;
  /** L1 background tasks (0..3 concurrent slots, orthogonal to L2 interaction & L3 override). */
  l1Tasks?: readonly ZeroOrbL1Task[] | null;
  /** L2 live interaction state ('listening' | 'narration_guard' | 'speaking' | 'idle' | 'sleep'). */
  l2State?: ZeroOrbL2State | null;
  /** L3 highest-priority override ('none' | 'needs_you' | 'error'; needs_you #FBBF24 > error #F06A6A). */
  l3Override?: ZeroOrbL3Override | null;
  /** Current VoiceListeningMode ('normal' | 'narration_guard' | 'standby'). */
  voiceListeningMode?: VoiceListeningMode | null;
  orbStyle?: AgentOrbStyle | null;
  hovered?: boolean;
  /** Smoothed real-time vocal RMS energy in [0..1] (max of mic & model speech) during Live Duplex Voice. */
  voiceLevel?: number;
  /** Whether Live Duplex Voice mode is actively connected/listening. */
  liveVoiceActive?: boolean;
  /** Monotonic counter bumped on each voice wake to drive an immediate 3D shader aurora surge. */
  voiceWakePulse?: number;
  /** Milliseconds of inactivity in idle before gently tilting (+18 deg) and closing crescent eyes to nap. */
  sleepAfterMs?: number;
  /** Disable cursor proximity gaze & sleep timer for static settings preview swatches. */
  interactive?: boolean;
  /** Whether the desktop backdrop behind the orb is occluded by windows, tabs, or overlays. */
  backdropOccluded?: boolean;
  /** External CSS transform scale multiplier (e.g. 2.5 in abyss awakening) so backing canvas stays Retina-sharp. */
  renderScale?: number;
}

const DEFAULT_SLEEP_MS = 18_000;
const ORB_CALM_IDLE_INTERVAL_MS = 62;
const ORB_OCCLUDED_OR_SLEEP_INTERVAL_MS = 83;
const ORB_SETTLE_EPSILON = 0.002;

const GAZE_IGNORED_STATES: ReadonlySet<ZeroOrbVisualState> = new Set([
  'dormant',
  'sleep',
  'error',
  'scanning',
  'acting',
  'thinking',
]);

export function isOrbGazeIgnoredState(state: ZeroOrbVisualState): boolean {
  return GAZE_IGNORED_STATES.has(state);
}

export interface DormantOrbSettleInput {
  yaw: number;
  pitch: number;
  roll: number;
  yawV: number;
  pitchV: number;
  rollV: number;
  energy: number;
  dormantMix: number;
  errorMix: number;
  prismMix: number;
  scanMix: number;
  actMix: number;
  needsYouMix: number;
  composeMix: number;
  speakMix: number;
  sleepMix: number;
  nebulaMix: number;
  voiceMix: number;
  curBody: readonly [number, number, number];
  targetBody: readonly [number, number, number];
  curAccent: readonly [number, number, number];
  targetAccent: readonly [number, number, number];
  curMist: number;
  targetMist: number;
  curAura: number;
  targetAura: number;
}

export function isDormantOrbSettled(input: DormantOrbSettleInput): boolean {
  const eps = ORB_SETTLE_EPSILON;
  return (
    Math.abs(input.yaw) <= eps &&
    Math.abs(input.pitch) <= eps &&
    Math.abs(input.roll) <= eps &&
    Math.abs(input.yawV) <= eps &&
    Math.abs(input.pitchV) <= eps &&
    Math.abs(input.rollV) <= eps &&
    Math.abs(input.energy) <= eps &&
    Math.abs(1 - input.dormantMix) <= eps &&
    Math.abs(input.errorMix) <= eps &&
    Math.abs(input.prismMix) <= eps &&
    Math.abs(input.scanMix) <= eps &&
    Math.abs(input.actMix) <= eps &&
    Math.abs(input.needsYouMix) <= eps &&
    Math.abs(input.composeMix) <= eps &&
    Math.abs(input.speakMix) <= eps &&
    Math.abs(input.sleepMix) <= eps &&
    Math.abs(input.nebulaMix) <= eps &&
    Math.abs(input.voiceMix) <= eps &&
    Math.abs(input.curBody[0] - input.targetBody[0]) <= eps &&
    Math.abs(input.curBody[1] - input.targetBody[1]) <= eps &&
    Math.abs(input.curBody[2] - input.targetBody[2]) <= eps &&
    Math.abs(input.curAccent[0] - input.targetAccent[0]) <= eps &&
    Math.abs(input.curAccent[1] - input.targetAccent[1]) <= eps &&
    Math.abs(input.curAccent[2] - input.targetAccent[2]) <= eps &&
    Math.abs(input.curMist - input.targetMist) <= eps &&
    Math.abs(input.curAura - input.targetAura) <= eps
  );
}

export type OrbScheduleMode = 'paused' | 'raf' | 'throttled';

export interface OrbScheduleDecision {
  mode: OrbScheduleMode;
  intervalMs: number;
}

export interface ResolveOrbScheduleInput {
  visualState: ZeroOrbVisualState;
  reducedMotion: boolean;
  documentHidden: boolean;
  hovered: boolean;
  liveVoiceActive: boolean;
  voiceLevel: number;
  voiceMix: number;
  blinking: boolean;
  pointerGazeActive: boolean;
  backdropOccluded: boolean;
  dormantSettled: boolean;
  hasL1Tasks?: boolean;
}

export function resolveOrbScheduleDecision(input: ResolveOrbScheduleInput): OrbScheduleDecision {
  if (input.reducedMotion || input.documentHidden) {
    return { mode: 'paused', intervalMs: 0 };
  }
  const hasActiveVoice =
    input.liveVoiceActive || input.voiceLevel > 0.01 || input.voiceMix > 0.01;
  if (input.visualState === 'dormant') {
    if (input.dormantSettled && !hasActiveVoice) {
      return { mode: 'paused', intervalMs: 0 };
    }
    return { mode: 'raf', intervalMs: 0 };
  }
  if (input.hasL1Tasks) {
    return { mode: 'raf', intervalMs: 0 };
  }
  if (input.visualState !== 'idle' && input.visualState !== 'sleep') {
    return { mode: 'raf', intervalMs: 0 };
  }
  if (
    input.hovered ||
    hasActiveVoice ||
    input.blinking ||
    (input.visualState === 'idle' && input.pointerGazeActive)
  ) {
    return { mode: 'raf', intervalMs: 0 };
  }
  if (input.visualState === 'sleep' || input.backdropOccluded) {
    return { mode: 'throttled', intervalMs: ORB_OCCLUDED_OR_SLEEP_INTERVAL_MS };
  }
  return { mode: 'throttled', intervalMs: ORB_CALM_IDLE_INTERVAL_MS };
}
const SLEEP_TILT_RAD = (18 * Math.PI) / 180;
const NEEDS_YOU_TILT_RAD = (-10 * Math.PI) / 180;
const LISTEN_TILT_RAD = (-6 * Math.PI) / 180;
const FLOAT_DEPTH = 0.72;

const EYE_THETA = 0.305;
const EYE_PHI = -0.035;
const LEFT_EYE_BASE = {
  x: Math.sin(-EYE_THETA) * Math.cos(EYE_PHI),
  y: Math.sin(EYE_PHI),
  z: Math.cos(-EYE_THETA) * Math.cos(EYE_PHI),
};
const RIGHT_EYE_BASE = {
  x: Math.sin(EYE_THETA) * Math.cos(EYE_PHI),
  y: Math.sin(EYE_PHI),
  z: Math.cos(EYE_THETA) * Math.cos(EYE_PHI),
};

const SCAN_SACCADES = [-0.35, -0.12, 0.13, 0.36] as const;
const THINK_POSES = [
  { yaw: -0.23, pitch: -0.26, roll: -0.08 },
  { yaw: 0.23, pitch: -0.26, roll: 0.08 },
  { yaw: 0.03, pitch: -0.30, roll: 0.02 },
] as const;

// 100% pure ASCII GLSL shaders (Metal & WKWebView ANGLE compliant; zero negative-base pow calls)
const VERT_QUAD = [
  'attribute vec2 aPos;',
  'varying vec2 vUv;',
  'void main() {',
  '  vUv = aPos * 0.5 + 0.5;',
  '  gl_Position = vec4(aPos, 0.0, 1.0);',
  '}',
].join('\n');

const FRAG_SCENE = [
  'precision highp float;',
  'varying vec2 vUv;',
  'uniform float uTime;',
  'uniform vec3 uRot;',
  'uniform float uEnergy;',
  'uniform float uError;',
  'uniform float uDark;',
  'uniform vec3 uBodyColor;',
  'uniform vec3 uAccentColor;',
  'uniform float uMist;',
  'uniform float uAura;',
  'uniform float uNebula;',
  'uniform float uPrism;',
  'uniform float uScan;',
  'uniform float uAct;',
  'uniform float uNeedsYou;',
  'uniform float uCompose;',
  'uniform float uSpeak;',
  'uniform float uSleep;',
  'uniform float uDormant;',
  'uniform float uVoice;',
  'uniform vec3 uBands;',
  'uniform float uTaskCount;',
  'uniform vec3 uTaskColors[3];',
  'uniform float uNarrationGuard;',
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
  '    p = m * p * 2.02 + vec2(1.7, 9.2);',
  '    a *= 0.5;',
  '  }',
  '  return v;',
  '}',
  'vec2 rotCCW(vec2 v, float a) {',
  '  float c = cos(a), s = sin(a);',
  '  return vec2(v.x * c - v.y * s, v.x * s + v.y * c);',
  '}',
  '',
  'void main() {',
  '  vec2 p = vUv * 2.0 - 1.0;',
  '  p.y -= 0.025;',
  '  vec2 pr = rotCCW(p, uRot.z);',
  '  float t = uTime;',
  '  float energy = uEnergy;',
  '',
  '  float nyCycle = fract(t * 0.72);',
  '  float nb1 = (nyCycle - 0.13) / 0.055;',
  '  float nb2 = (nyCycle - 0.29) / 0.065;',
  '  float nyBeat = (exp(-nb1 * nb1) + 0.65 * exp(-nb2 * nb2)) * uNeedsYou;',
  '',
  '  float specialBeat = 1.0 + nyBeat * 0.016 + uVoice * 0.024 + uSpeak * 0.018 * sin(t * 6.4);',
  '  float pulse = mix((1.0 + sin(t * (1.05 + energy * 0.80)) * (0.009 + 0.006 * energy)) * specialBeat, 1.0, uDormant);',
  '',
  '  vec2 bodyPivot = vec2(sin(uRot.x) * 0.044, -sin(uRot.y) * 0.034) * pulse;',
  '  vec2 qCenter = pr - bodyPivot;',
  '',
  '  float lowerMask = smoothstep(0.14, -0.56, qCenter.y);',
  '  float turbSpeed = 1.0 + 0.60 * uPrism + 0.55 * uAct + 0.70 * uSpeak + 0.85 * uError + 0.60 * uVoice - 0.55 * uSleep;',
  '  float mistScale = (0.26 + 0.95 * uMist + 0.30 * uVoice) * (1.0 - 0.30 * uSleep) * (1.0 - 0.92 * uDormant);',
  '',
  '  float breathX = (fbm(qCenter * 2.1 + vec2(t * 0.28 * turbSpeed, -t * 0.23 * turbSpeed)) - 0.5) * 0.042 * lowerMask * mistScale;',
  '  float breathY = (fbm(qCenter * 2.0 + vec2(-t * 0.20 * turbSpeed, t * 0.30 * turbSpeed) + 3.7) - 0.5) * 0.038 * lowerMask * mistScale;',
  '',
  '  vec2 qBody = qCenter - vec2(breathX, breathY);',
  '  float R = mix(0.456, 0.422, uNebula) * pulse;',
  '',
  '  float rPure = length(qCenter);',
  '  float sdfPure = rPure - R;',
  '',
  '  float inkWisp = (fbm(qBody * 3.3 + vec2(t * 0.24 * turbSpeed, -t * 0.28 * turbSpeed)) - 0.5)',
  '    * 0.028 * lowerMask * lowerMask * mistScale;',
  '  float sdfBody = length(qBody) + inkWisp - R;',
  '',
  '  float edgeWidth = mix(0.015, 0.026 + 0.070 * uMist, lowerMask);',
  '  float bodyAlpha = 1.0 - smoothstep(-edgeWidth * 0.65, edgeWidth * 0.85, sdfBody);',
  '',
  '  float luma = dot(uBodyColor, vec3(0.2126, 0.7152, 0.0722));',
  '  float isLight = smoothstep(0.45, 0.62, luma);',
  '',
  '  vec2 normXY = clamp(qBody / max(R, 0.001), -0.99, 0.99);',
  '  float nz = sqrt(max(0.005, 1.0 - dot(normXY, normXY)));',
  '  vec3 worldN = normalize(vec3(normXY.x, normXY.y, nz));',
  '  vec3 lightDir = normalize(vec3(-0.28 + sin(uRot.x) * 0.22, 0.50 - sin(uRot.y) * 0.20, 0.82));',
  '  float diff = clamp(dot(worldN, lightDir), 0.0, 1.0);',
  '  float fresnel = pow(max(0.0, 1.0 - nz), 2.1);',
  '',
  '  vec3 lightBelly = mix(mix(vec3(0.912, 0.930, 0.958), uBodyColor * 0.93, uAura), uAccentColor, 0.14 + uAura * 0.12);',
  '  vec3 lightShaded = mix(lightBelly, uBodyColor, smoothstep(0.04, 0.85, diff));',
  '',
  '  vec3 darkShaded = uBodyColor',
  '    + mix(vec3(0.09, 0.105, 0.145), uAccentColor * 0.44, 0.55) * pow(max(0.0, diff), 2.1) * (0.72 + 0.28 * energy)',
  '    + mix(vec3(0.26, 0.30, 0.38), uAccentColor, 0.4 + uAura * 0.3) * fresnel * max(uDark, uAura) * 0.32;',
  '',
  '  vec3 dormDarkCol = vec3(0.156, 0.168, 0.190)',
  '    + vec3(0.088, 0.094, 0.106) * pow(max(0.0, diff), 1.85)',
  '    + vec3(0.145, 0.155, 0.175) * fresnel * 0.42;',
  '  vec3 dormLightCol = mix(vec3(0.755, 0.778, 0.812), vec3(0.848, 0.864, 0.888), smoothstep(0.04, 0.85, diff))',
  '    - vec3(0.055, 0.060, 0.070) * fresnel * 0.45;',
  '  vec3 dormCol = mix(dormDarkCol, dormLightCol, isLight);',
  '  vec3 bodyCol = mix(mix(darkShaded, lightShaded, isLight), dormCol, uDormant);',
  '',
  '  vec3 cCyan = vec3(0.16, 0.82, 0.96);',
  '  vec3 cBlue = vec3(0.24, 0.54, 0.98);',
  '  vec3 cViolet = vec3(0.56, 0.38, 0.98);',
  '  vec3 cMagenta = vec3(0.92, 0.32, 0.64);',
  '  vec3 cMint = vec3(0.22, 0.86, 0.74);',
  '',
  '  float angle = atan(qCenter.y + 0.0001, qCenter.x);',
  '  float warp1 = fbm(qCenter * 2.4 + vec2(t * 0.26, -t * 0.20));',
  '  float warp2 = fbm(qCenter * 2.3 + vec2(-t * 0.18, t * 0.24) + 5.1);',
  '',
  '  // Optional custom Archetype 4: True-3D front-over-back orbital Nebula Ring',
  '  float backRingBand = 0.0;',
  '  float frontRingBand = 0.0;',
  '  float ringStream = 0.5;',
  '  if (uNebula > 0.01) {',
  '    float bankAngle = -0.25 - uRot.x * 0.22;',
  '    vec2 qRing = rotCCW(qBody - vec2(0.0, -0.042), bankAngle);',
  '    float pitchSquash = clamp(2.65 - sin(uRot.y) * 0.95, 1.65, 3.8);',
  '    vec2 eCoord = vec2(qRing.x * 0.72, qRing.y * pitchSquash);',
  '    float rOrbit = length(eCoord);',
  '    float orbitAng = atan(eCoord.y + 0.0001, eCoord.x);',
  '    float ringTurb = (fbm(vec2(cos(orbitAng), sin(orbitAng)) * 2.3 + vec2(t * 0.32, -t * 0.26)) - 0.5) * 0.036;',
  '    float ringTargetR = (0.492 - 0.014 * uScan + 0.016 * uVoice) * pulse;',
  '    float dRing = max(0.0, abs(rOrbit - ringTargetR + ringTurb) - (0.016 + 0.007 * uVoice) * pulse);',
  '    float ringSpread = 0.042 + 0.016 * uVoice;',
  '    float streamVel = 1.05 + 2.0 * energy + 1.3 * uAct + 1.7 * uScan;',
  '    ringStream = 0.5 + 0.5 * cos(orbitAng * 2.0 - t * streamVel + warp1 * 1.4);',
  '    float dRingN = dRing / ringSpread;',
  '    float ringGlow = exp(-dRingN * dRingN) * (0.62 + 0.58 * ringStream) * uNebula;',
  '    backRingBand = ringGlow * smoothstep(-0.04, 0.07, qRing.y);',
  '    frontRingBand = ringGlow * smoothstep(0.05, -0.07, qRing.y);',
  '  }',
  '',
  '  float idleSuppression = (1.0 - uDormant) * (1.0 - 0.82 * uSleep) * (1.0 - uNeedsYou * 0.92) * (1.0 - uError * 0.92) * (1.0 - uCompose * 0.72) * (1.0 - uSpeak * 0.78) * (1.0 - uAct * 0.65);',
  '  float lowerEnv = smoothstep(0.12, -0.44, qCenter.y);',
  '  vec2 dispAxis = rotCCW(vec2(-0.72, 0.48), sin(t * 0.34) * 0.45);',
  '  float dIdleCool = abs(sdfBody + dot(dispAxis, vec2(0.022, -0.018)) + (warp1 - 0.5) * 0.028) / 0.058;',
  '  float dIdleWarm = abs(sdfBody - dot(dispAxis, vec2(0.020, -0.016)) + (warp2 - 0.5) * 0.032) / 0.064;',
  '  float idleCoolA = (exp(-dIdleCool * dIdleCool) * lowerEnv * 0.34 + backRingBand * 0.52) * idleSuppression;',
  '  float idleWarmA = (exp(-dIdleWarm * dIdleWarm) * lowerEnv * 0.32 + backRingBand * 0.42) * idleSuppression;',
  '',
  '  float dOut360 = max(0.0, sdfPure + 0.008) + (warp1 - 0.5) * 0.014;',
  '  float spread360 = 0.084 + 0.034 * uVoice + 0.018 * nyBeat + 0.014 * uPrism;',
  '  float dN1 = dOut360 / spread360;',
  '  float dN2 = max(0.0, sdfPure) / (spread360 * 1.72);',
  '  float haloField360 = exp(-dN1 * dN1) + exp(-dN2 * dN2) * 0.42 + backRingBand * 0.65;',
  '',
  '  // L1 Outer Colored Task Ring (0..3 concurrent slots) + L3 Full Ring Tint (#FBBF24 > #F06A6A)',
  '  float twoBlend = clamp(uTaskCount - 1.0, 0.0, 1.0);',
  '  float threeBlend = clamp(uTaskCount - 2.0, 0.0, 1.0);',
  '  float uAng = fract((angle - t * 0.68) / 6.2831853);',
  '  float f2 = 0.5 - 0.5 * cos(uAng * 6.2831853);',
  '  float seg2 = smoothstep(0.18, 0.82, f2);',
  '  vec3 col2 = mix(uTaskColors[0], uTaskColors[1], seg2);',
  '  float w0 = pow(max(0.0, 0.5 + 0.5 * cos(uAng * 6.2831853)), 1.6);',
  '  float w1 = pow(max(0.0, 0.5 + 0.5 * cos((uAng - 0.3333333) * 6.2831853)), 1.6);',
  '  float w2 = pow(max(0.0, 0.5 + 0.5 * cos((uAng - 0.6666667) * 6.2831853)), 1.6);',
  '  float wSum = max(0.0001, w0 + w1 + w2);',
  '  vec3 col3 = (uTaskColors[0] * w0 + uTaskColors[1] * w1 + uTaskColors[2] * w2) / wSum;',
  '  vec3 l1RingCol = mix(mix(uTaskColors[0], col2, twoBlend), col3, threeBlend);',
  '  vec3 l3Amber = vec3(0.984, 0.749, 0.141);',
  '  vec3 l3Red = vec3(0.941, 0.416, 0.416);',
  '  float l3Active = clamp(max(uNeedsYou, uError), 0.0, 1.0);',
  '  float l3Priority = clamp(uNeedsYou / max(0.001, uNeedsYou + uError), 0.0, 1.0);',
  '  vec3 l3RingCol = mix(l3Red, l3Amber, l3Priority);',
  '  l1RingCol = mix(l1RingCol, l3RingCol, l3Active);',
  '  float taskRingVis = smoothstep(0.0, 0.22, uTaskCount) * (1.0 - uDormant);',
  '  float dTask = max(0.0, abs(sdfPure - 0.056) - 0.008) / 0.036;',
  '  float taskRingA = exp(-dTask * dTask) * 0.78 * taskRingVis;',
  '',
  '  // 1) Listening / Narration Guard: Restrained 360 aura + smooth voice-reactive bottom aurora swell (suppressed in narration_guard)',
  '  float guardQuiet = 1.0 - uNarrationGuard;',
  '  float listenFlow = 0.5 + 0.5 * sin(angle - t * 1.2);',
  '  vec3 baseListenCol = mix(cBlue, cCyan, listenFlow);',
  '  float baseListenA = haloField360 * (0.38 + 0.28 * uVoice * guardQuiet) * uCompose;',
  '',
  '  vec2 dirLow  = vec2(cos(-2.15 + sin(t * 1.2) * 0.16), sin(-2.15 + sin(t * 1.2) * 0.16));',
  '  vec2 dirMid  = vec2(cos(-1.57 + sin(t * 1.5) * 0.12), sin(-1.57 + sin(t * 1.5) * 0.12));',
  '  vec2 dirHigh = vec2(cos(-0.99 + cos(t * 1.3) * 0.16), sin(-0.99 + cos(t * 1.3) * 0.16));',
  '  vec2 qDir = normalize(qCenter + vec2(0.0, 0.0001));',
  '  float angLow  = pow(max(0.0, dot(qDir, dirLow)),  2.6);',
  '  float angMid  = pow(max(0.0, dot(qDir, dirMid)),  2.3);',
  '  float angHigh = pow(max(0.0, dot(qDir, dirHigh)), 2.6);',
  '  float spLow  = 0.066 + 0.110 * uBands.x * uVoice;',
  '  float spMid  = 0.072 + 0.132 * uBands.y * uVoice;',
  '  float spHigh = 0.066 + 0.110 * uBands.z * uVoice;',
  '  float rGlow = max(0.0, sdfBody + 0.020) + (warp1 - 0.5) * 0.022;',
  '  float rLow = rGlow / spLow;',
  '  float rMid = rGlow / spMid;',
  '  float rHigh = rGlow / spHigh;',
  '  float voiceEnv = max(uCompose * guardQuiet, uSpeak) * guardQuiet;',
  '  float aLow  = exp(-rLow  * rLow)  * angLow  * (0.20 + 0.82 * uBands.x * uVoice) * voiceEnv;',
  '  float aMid  = exp(-rMid  * rMid)  * angMid  * (0.24 + 0.90 * uBands.y * uVoice) * voiceEnv;',
  '  float aHigh = exp(-rHigh * rHigh) * angHigh * (0.20 + 0.82 * uBands.z * uVoice) * voiceEnv;',
  '  vec3 colLow  = mix(cViolet, cMagenta, 0.42);',
  '  vec3 colMid  = mix(cCyan, cMint, 0.45);',
  '  vec3 colHigh = mix(cBlue, cViolet, 0.55);',
  '  float innerDepth = smoothstep(-0.22 - 0.12 * uVoice, 0.02, sdfBody) * smoothstep(0.06, -0.46, qCenter.y);',
  '  float innerScale = mix(0.62, 0.42, isLight) * innerDepth;',
  '  bodyCol = mix(bodyCol, colLow,  clamp(aLow  * innerScale, 0.0, 0.46));',
  '  bodyCol = mix(bodyCol, colMid,  clamp(aMid  * innerScale, 0.0, 0.52));',
  '  bodyCol = mix(bodyCol, colHigh, clamp(aHigh * innerScale, 0.0, 0.46));',
  '',
  '  // 2) Thinking: Deep contemplative cyan -> indigo -> violet 360 aurora',
  '  float thinkWave1 = 0.5 + 0.5 * cos(angle - t * 1.65 + warp1 * 1.5);',
  '  float thinkWave2 = 0.5 + 0.5 * sin(angle * 2.0 + t * 1.25 + warp2 * 1.4);',
  '  vec3 thinkCol = mix(mix(cBlue, cCyan, thinkWave1), mix(cViolet, cMagenta, thinkWave2), 0.52);',
  '  float thinkA = haloField360 * (0.52 + 0.36 * thinkWave1) * uPrism;',
  '',
  '  // 3) Scanning: Precision 360 optical ring + orbiting spotlight',
  '  float radarAng = t * 3.4;',
  '  float radarBeam = pow(max(0.0, 0.5 + 0.5 * cos(angle - radarAng)), 3.2);',
  '  vec3 scanCol = mix(cBlue, vec3(0.36, 0.90, 1.0), radarBeam);',
  '  float scanA = haloField360 * (0.34 + 0.60 * radarBeam) * uScan;',
  '',
  '  // 4) Acting: Restrained, non-pulsing pearl-silk & soft jade-indigo dual-ribbon glide',
  '  float actStream = 0.5 + 0.5 * cos(angle * 2.0 - t * 2.5 + warp1 * 0.85);',
  '  float actShift = 0.5 + 0.5 * sin(angle - t * 1.6 + warp2 * 0.75);',
  '  vec3 actWarm = mix(vec3(0.84, 0.74, 0.96), vec3(0.62, 0.76, 0.98), actShift);',
  '  vec3 actFresh = mix(cMint, vec3(0.42, 0.72, 0.96), 1.0 - actShift);',
  '  vec3 actCol = mix(actWarm, actFresh, actStream);',
  '  float actA = haloField360 * (0.44 + 0.28 * actStream) * uAct;',
  '',
  '  // 5) Needs You: Warm 360 golden-amber (#FBBF24) double-beat aura',
  '  float ambWave = 0.5 + 0.5 * sin(angle - t * 0.9 + warp2);',
  '  vec3 amberCol = mix(l3Amber, vec3(1.0, 0.84, 0.36), ambWave);',
  '  float amberA = haloField360 * (0.68 + 0.34 * nyBeat) * uNeedsYou;',
  '',
  '  // 6) Error: Crisp 360 coral-red (#F06A6A) alert aura',
  '  float errPulse = 0.74 + 0.26 * sin(t * 5.2);',
  '  vec3 errCol = mix(l3Red, vec3(0.98, 0.48, 0.48), 0.5 + 0.5 * cos(angle + warp1));',
  '  float errA = haloField360 * (0.78 * errPulse) * uError;',
  '',
  '  // 7) Speaking: Opalescent pearl-mint & sky-cyan vocal ripple aura',
  '  float speakWave = 0.5 + 0.5 * sin(angle * 2.0 - t * 3.1 + warp1 * 1.1);',
  '  vec3 speakCol = mix(cMint, vec3(0.38, 0.86, 1.0), speakWave);',
  '  float speakA = haloField360 * (0.48 + 0.38 * uVoice + 0.14 * speakWave) * uSpeak;',
  '',
  '  float rim360 = smoothstep(-0.055, 0.008, sdfBody) * (0.35 + 0.65 * fresnel);',
  '  float rimScale = mix(0.46, 0.22, isLight) * rim360;',
  '  bodyCol = mix(bodyCol, l1RingCol, clamp(taskRingA * rimScale * 0.95, 0.0, 0.30));',
  '  bodyCol = mix(bodyCol, baseListenCol, clamp(baseListenA * rimScale, 0.0, 0.22));',
  '  bodyCol = mix(bodyCol, speakCol, clamp(speakA * rimScale * 1.15, 0.0, 0.34));',
  '  bodyCol = mix(bodyCol, thinkCol, clamp(thinkA * rimScale, 0.0, 0.36));',
  '  bodyCol = mix(bodyCol, scanCol, clamp(scanA * rimScale, 0.0, 0.34));',
  '  bodyCol = mix(bodyCol, actCol, clamp(actA * rimScale, 0.0, 0.32));',
  '  bodyCol = mix(bodyCol, amberCol, clamp(amberA * rimScale * 1.35, 0.0, 0.48));',
  '  bodyCol = mix(bodyCol, errCol, clamp(errA * rimScale * 1.40, 0.0, 0.52));',
  '',
  '  float lowerKiss = smoothstep(-0.08, 0.02, sdfBody) * lowerMask * mix(0.45, 0.24, isLight);',
  '  bodyCol = mix(bodyCol, cCyan, clamp(idleCoolA * lowerKiss, 0.0, 0.26));',
  '  bodyCol = mix(bodyCol, cViolet, clamp(idleWarmA * lowerKiss, 0.0, 0.26));',
  '',
  '  if (frontRingBand > 0.004) {',
  '    vec3 ringPalette = mix(mix(cBlue, cCyan, ringStream), mix(cViolet, cMagenta, 1.0 - ringStream), 0.46);',
  '    ringPalette = mix(ringPalette, vec3(0.86, 0.96, 1.0), pow(max(0.0, ringStream), 3.0) * 0.40);',
  '    ringPalette = mix(ringPalette, l1RingCol, taskRingVis * 0.65);',
  '    ringPalette = mix(ringPalette, errCol, uError * 0.88);',
  '    ringPalette = mix(ringPalette, amberCol, uNeedsYou * 0.92);',
  '    float frontIntensity = clamp(frontRingBand * (0.58 + 0.32 * energy) * (1.0 - 0.35 * uSleep), 0.0, 0.86);',
  '    bodyCol = mix(bodyCol, ringPalette, frontIntensity);',
  '  }',
  '',
  '  vec3 livingPremul = colLow * (aLow * 0.82) + colMid * (aMid * 0.85) + colHigh * (aHigh * 0.82);',
  '  float livingAlpha = aLow * 0.74 + aMid * 0.76 + aHigh * 0.74;',
  '',
  '  vec3 haloPremul =',
  '    l1RingCol * (taskRingA * 0.88) +',
  '    mix(cBlue, cCyan, 0.55) * (idleCoolA * 0.62) +',
  '    mix(cViolet, cMagenta, 0.45) * (idleWarmA * 0.62) +',
  '    baseListenCol * (baseListenA * 0.72) +',
  '    speakCol * (speakA * 0.78) +',
  '    livingPremul +',
  '    thinkCol * (thinkA * 0.76) +',
  '    scanCol * (scanA * 0.76) +',
  '    actCol * (actA * 0.74) +',
  '    amberCol * (amberA * 0.86) +',
  '    errCol * (errA * 0.86);',
  '',
  '  float dDormShadow = max(0.0, length((qCenter - vec2(0.0, -0.032)) * vec2(0.96, 1.10)) - R);',
  '  float dormShadowN = dDormShadow / 0.082;',
  '  float dormShadowA = exp(-dormShadowN * dormShadowN) * (0.24 + 0.10 * (1.0 - isLight)) * uDormant;',
  '',
  '  float haloAlpha = clamp(',
  '    dormShadowA +',
  '    taskRingA * 0.82 +',
  '    idleCoolA * 0.55 + idleWarmA * 0.55 +',
  '    baseListenA * 0.66 + speakA * 0.72 + livingAlpha +',
  '    thinkA * 0.70 + scanA * 0.70 + actA * 0.68 +',
  '    amberA * 0.82 + errA * 0.82,',
  '    0.0,',
  '    0.94',
  '  );',
  '',
  '  vec3 outPremul = bodyCol * bodyAlpha + haloPremul * (1.0 - bodyAlpha);',
  '  float outAlpha = clamp(bodyAlpha + haloAlpha * (1.0 - bodyAlpha), 0.0, 1.0);',
  '  gl_FragColor = vec4(outPremul, outAlpha);',
  '}',
].join('\n');

const FRAG_COMPOUND_BLUR = [
  'precision highp float;',
  'varying vec2 vUv;',
  'uniform sampler2D uTex;',
  'uniform float uTime;',
  'uniform float uRoll;',
  'uniform float uEnergy;',
  'uniform float uMist;',
  '',
  'float hash(vec2 p) {',
  '  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);',
  '}',
  'float noise(vec2 p) {',
  '  vec2 i = floor(p);',
  '  vec2 f = fract(p);',
  '  vec2 u = f * f * (3.0 - 2.0 * f);',
  '  return mix(',
  '    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),',
  '    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),',
  '    u.y',
  '  );',
  '}',
  'vec2 rotCCW(vec2 v, float a) {',
  '  float c = cos(a), s = sin(a);',
  '  return vec2(v.x * c - v.y * s, v.x * s + v.y * c);',
  '}',
  '',
  'void main() {',
  '  vec2 p = vUv * 2.0 - 1.0;',
  '  p.y -= 0.025;',
  '  vec2 pr = rotCCW(p, uRoll);',
  '  float edgeGuard = 1.0 - smoothstep(0.86, 0.995, length(vUv * 2.0 - 1.0));',
  '',
  '  float mistMod = noise(pr * 2.8 + vec2(uTime * 0.20, -uTime * 0.26));',
  '  float verticalWeight = smoothstep(0.18, -0.54, pr.y);',
  '  float blurWeight = clamp(verticalWeight + (mistMod - 0.5) * 0.13 * verticalWeight, 0.0, 1.0);',
  '',
  '  if (blurWeight < 0.002) {',
  '    gl_FragColor = texture2D(uTex, vUv) * edgeGuard;',
  '    return;',
  '  }',
  '',
  '  float maxRadius = mix(0.006, 0.114, uMist) + 0.015 * uEnergy * uMist;',
  '  float radius = maxRadius * (blurWeight * blurWeight);',
  '',
  '  const float GOLDEN = 2.39996323;',
  '  vec4 acc = texture2D(uTex, vUv) * 1.55;',
  '  float wSum = 1.55;',
  '',
  '  for (int i = 1; i <= 22; i++) {',
  '    float fi = float(i);',
  '    float frac = sqrt(fi / 22.0);',
  '    float ang = fi * GOLDEN + uTime * 0.10;',
  '    vec2 off = vec2(cos(ang), sin(ang)) * (frac * radius);',
  '    off.y -= blurWeight * 0.0082 * uMist * frac;',
  '    float w = exp(-frac * frac * 2.10);',
  '    vec2 sampleUv = clamp(vUv + off, vec2(0.002), vec2(0.998));',
  '    acc += texture2D(uTex, sampleUv) * w;',
  '    wSum += w;',
  '  }',
  '',
  '  gl_FragColor = (acc / wSum) * edgeGuard;',
  '}',
].join('\n');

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

function setDisplayIfChanged(el: SVGElement | null, value: string): void {
  if (el && el.style.display !== value) {
    el.style.display = value;
  }
}

function setOpacityIfChanged(el: SVGElement | null, value: string): void {
  if (el && el.style.opacity !== value) {
    el.style.opacity = value;
  }
}

function setAttrIfChanged(el: Element | null, name: string, value: string): void {
  if (el && el.getAttribute(name) !== value) {
    el.setAttribute(name, value);
  }
}

function setRectCapsule(
  el: SVGRectElement | null,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rollDeg: number,
): void {
  if (!el) return;
  if (rx <= 0.08 || ry <= 0.08) {
    setDisplayIfChanged(el, 'none');
    return;
  }
  setDisplayIfChanged(el, 'inline');
  const w = rx * 2;
  const h = ry * 2;
  const cr = Math.min(w, h) * 0.5;
  setAttrIfChanged(el, 'x', (cx - w / 2).toFixed(2));
  setAttrIfChanged(el, 'y', (cy - h / 2).toFixed(2));
  setAttrIfChanged(el, 'width', w.toFixed(2));
  setAttrIfChanged(el, 'height', h.toFixed(2));
  setAttrIfChanged(el, 'rx', cr.toFixed(2));
  setAttrIfChanged(el, 'ry', cr.toFixed(2));
  setAttrIfChanged(
    el,
    'transform',
    `rotate(${rollDeg.toFixed(2)} ${cx.toFixed(2)} ${cy.toFixed(2)})`,
  );
}

function chevronPath(cx: number, cy: number, w: number, h: number, dir: 1 | -1): string {
  const xOuter = cx - dir * w * 0.52;
  const xTip = cx + dir * w * 0.52;
  return `M ${xOuter.toFixed(2)} ${(cy - h).toFixed(2)} L ${xTip.toFixed(2)} ${cy.toFixed(2)} L ${xOuter.toFixed(2)} ${(cy + h).toFixed(2)}`;
}

function sleepCrescentPath(cx: number, cy: number, halfW: number): string {
  const cRy = 2.75;
  const yOff = -0.4;
  return `M ${(cx - halfW).toFixed(2)} ${(cy + yOff).toFixed(2)} A ${halfW.toFixed(2)} ${cRy} 0 0 0 ${(cx + halfW).toFixed(2)} ${(cy + yOff).toFixed(2)}`;
}

function readDocumentTheme(): 'light' | 'dark' {
  if (
    typeof document !== 'undefined' &&
    document.documentElement.getAttribute('data-theme') === 'dark'
  ) {
    return 'dark';
  }
  return 'light';
}

export function ZeroSpiritOrb({
  state = 'idle',
  l1Tasks,
  l2State,
  l3Override,
  voiceListeningMode,
  orbStyle,
  hovered = false,
  voiceLevel = 0,
  liveVoiceActive = false,
  voiceWakePulse = 0,
  sleepAfterMs = DEFAULT_SLEEP_MS,
  interactive = true,
  backdropOccluded = false,
  renderScale = 1,
}: ZeroSpiritOrbProps) {
  const rawUid = useId();
  const filterId = `hi0-orb-fblur-${rawUid.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const [docTheme, setDocTheme] = useState<'light' | 'dark'>(() => readDocumentTheme());
  const docThemeRef = useRef<'light' | 'dark'>(docTheme);
  docThemeRef.current = docTheme;
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const sync = () => {
      const next = readDocumentTheme();
      docThemeRef.current = next;
      setDocTheme(next);
    };
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => obs.disconnect();
  }, []);

  const style = resolveThemeAwareOrbStyle(orbStyle ?? DEFAULT_ORB_STYLE, docTheme);

  const rootRef = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const shadowGroupRef = useRef<SVGGElement>(null);
  const shRectLRef = useRef<SVGRectElement>(null);
  const shRectRRef = useRef<SVGRectElement>(null);
  const shPathLRef = useRef<SVGPathElement>(null);
  const shPathRRef = useRef<SVGPathElement>(null);
  const eyesOpenGRef = useRef<SVGGElement>(null);
  const eyesPathGRef = useRef<SVGGElement>(null);
  const eyeLRef = useRef<SVGRectElement>(null);
  const eyeRRef = useRef<SVGRectElement>(null);
  const pathLRef = useRef<SVGPathElement>(null);
  const pathRRef = useRef<SVGPathElement>(null);

  const [idleSleeping, setIdleSleeping] = useState(false);
  const [webglReady, setWebglReady] = useState(true);

  const baseLayers = resolveZeroOrbLayers({
    l1Tasks,
    l2State,
    l3Override,
    voiceListeningMode,
    state,
    liveVoiceActive,
  });

  const effectiveL2: ZeroOrbL2State =
    baseLayers.l2State === 'sleep'
      ? (hovered || liveVoiceActive) && interactive
        ? 'idle'
        : 'sleep'
      : baseLayers.l2State === 'idle' && idleSleeping && !hovered && !liveVoiceActive
        ? 'sleep'
        : baseLayers.l2State;

  const visualState: ZeroOrbVisualState =
    baseLayers.l3Override === 'needs_you'
      ? 'needs_you'
      : baseLayers.l3Override === 'error'
        ? 'error'
        : state === 'dormant'
          ? 'dormant'
          : !l2State && (state === 'thinking' || state === 'scanning' || state === 'acting')
            ? state
            : effectiveL2 === 'speaking'
              ? 'speaking'
              : effectiveL2 === 'listening' || effectiveL2 === 'narration_guard'
                ? 'composing'
                : effectiveL2 === 'sleep'
                  ? 'sleep'
                  : 'idle';

  const visualStateRef = useRef<ZeroOrbVisualState>(visualState);
  visualStateRef.current = visualState;
  const resolvedLayersRef = useRef<ZeroOrbResolvedLayers>(baseLayers);
  resolvedLayersRef.current = baseLayers;
  const effectiveL2Ref = useRef<ZeroOrbL2State>(effectiveL2);
  effectiveL2Ref.current = effectiveL2;
  const styleRef = useRef(style);
  styleRef.current = style;
  const hoveredRef = useRef(hovered);
  hoveredRef.current = hovered;
  const backdropOccludedRef = useRef(Boolean(backdropOccluded));
  backdropOccludedRef.current = Boolean(backdropOccluded);
  const normalizedRenderScale =
    Number.isFinite(renderScale) && renderScale > 0 ? Math.max(0.5, Math.min(4, renderScale)) : 1;
  const renderScaleRef = useRef<number>(normalizedRenderScale);
  renderScaleRef.current = normalizedRenderScale;
  const syncBackingSizeRef = useRef<(() => void) | null>(null);
  const voiceLevelRef = useRef(voiceLevel);
  voiceLevelRef.current = Number.isFinite(voiceLevel) ? Math.max(0, Math.min(1, voiceLevel)) : 0;
  const liveVoiceActiveRef = useRef(liveVoiceActive);
  liveVoiceActiveRef.current = Boolean(liveVoiceActive);
  const voiceWakeAtRef = useRef<number>(-10_000);
  const prevVoiceWakePulseRef = useRef<number>(voiceWakePulse);
  const prevLiveVoiceForWakeRef = useRef<boolean>(Boolean(liveVoiceActive));
  if (
    voiceWakePulse !== prevVoiceWakePulseRef.current ||
    (liveVoiceActive && !prevLiveVoiceForWakeRef.current)
  ) {
    if (liveVoiceActive || voiceWakePulse > prevVoiceWakePulseRef.current) {
      voiceWakeAtRef.current = typeof performance !== 'undefined' ? performance.now() : 0;
    }
    prevVoiceWakePulseRef.current = voiceWakePulse;
  }
  prevLiveVoiceForWakeRef.current = Boolean(liveVoiceActive);

  const errorShakeStartRef = useRef<number>(0);
  const prevStateForShakeRef = useRef<ZeroOrbVisualState>(visualState);
  if (visualState === 'error' && prevStateForShakeRef.current !== 'error') {
    errorShakeStartRef.current = typeof performance !== 'undefined' ? performance.now() : 0;
  }
  prevStateForShakeRef.current = visualState;

  const pointerRef = useRef({ x: 0, y: 0, active: false });
  const rawPointerRef = useRef({ clientX: 0, clientY: 0, dirty: false });
  const renderOnceRef = useRef<(() => void) | null>(null);
  const wakeLoopRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const legacyBusy =
      !l2State && (state === 'thinking' || state === 'scanning' || state === 'acting');
    if (
      !interactive ||
      state === 'dormant' ||
      legacyBusy ||
      baseLayers.l2State !== 'idle' ||
      hovered ||
      liveVoiceActive ||
      baseLayers.l3Override !== 'none'
    ) {
      setIdleSleeping(false);
      return;
    }
    const timer = window.setTimeout(() => setIdleSleeping(true), sleepAfterMs);
    return () => window.clearTimeout(timer);
  }, [
    state,
    l2State,
    baseLayers.l2State,
    baseLayers.l3Override,
    hovered,
    liveVoiceActive,
    sleepAfterMs,
    interactive,
  ]);

  useEffect(() => {
    if (!interactive) return;
    const handleMove = (ev: PointerEvent) => {
      if (isOrbGazeIgnoredState(visualStateRef.current)) return;
      rawPointerRef.current.clientX = ev.clientX;
      rawPointerRef.current.clientY = ev.clientY;
      rawPointerRef.current.dirty = true;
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
    let contextLost = false;
    const onContextLost = (ev: Event) => {
      ev.preventDefault();
      contextLost = true;
      setWebglReady(false);
    };
    canvas.addEventListener('webglcontextlost', onContextLost, false);

    const gl = canvas.getContext('webgl', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      powerPreference: 'low-power',
    });

    let sceneProg: WebGLProgram | null = null;
    let blurProg: WebGLProgram | null = null;
    let fboTex: WebGLTexture | null = null;
    let fbo: WebGLFramebuffer | null = null;
    let quadBuf: WebGLBuffer | null = null;
    let glReady = false;

    const FBO_SIZE = 248;
    if (gl && !gl.isContextLost()) {
      sceneProg = linkProgram(gl, VERT_QUAD, FRAG_SCENE);
      blurProg = linkProgram(gl, VERT_QUAD, FRAG_COMPOUND_BLUR);
      if (sceneProg && blurProg) {
        fboTex = gl.createTexture();
        fbo = gl.createFramebuffer();
        gl.bindTexture(gl.TEXTURE_2D, fboTex);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          FBO_SIZE,
          FBO_SIZE,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          null,
        );
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fboTex, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          quadBuf = gl.createBuffer();
          gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
          gl.bufferData(
            gl.ARRAY_BUFFER,
            new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
            gl.STATIC_DRAW,
          );
          glReady = true;
        } else {
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          if (fbo) gl.deleteFramebuffer(fbo);
          if (fboTex) gl.deleteTexture(fboTex);
          gl.deleteProgram(sceneProg);
          gl.deleteProgram(blurProg);
          fbo = null;
          fboTex = null;
          sceneProg = null;
          blurProg = null;
        }
      } else {
        if (sceneProg) gl.deleteProgram(sceneProg);
        if (blurProg) gl.deleteProgram(blurProg);
        sceneProg = null;
        blurProg = null;
      }
    }
    setWebglReady(glReady);

    const scenePosLoc = gl && sceneProg ? gl.getAttribLocation(sceneProg, 'aPos') : -1;
    const blurPosLoc = gl && blurProg ? gl.getAttribLocation(blurProg, 'aPos') : -1;

    const sU = gl && sceneProg
      ? {
          time: gl.getUniformLocation(sceneProg, 'uTime'),
          rot: gl.getUniformLocation(sceneProg, 'uRot'),
          energy: gl.getUniformLocation(sceneProg, 'uEnergy'),
          error: gl.getUniformLocation(sceneProg, 'uError'),
          dark: gl.getUniformLocation(sceneProg, 'uDark'),
          bodyColor: gl.getUniformLocation(sceneProg, 'uBodyColor'),
          accentColor: gl.getUniformLocation(sceneProg, 'uAccentColor'),
          mist: gl.getUniformLocation(sceneProg, 'uMist'),
          aura: gl.getUniformLocation(sceneProg, 'uAura'),
          nebula: gl.getUniformLocation(sceneProg, 'uNebula'),
          prism: gl.getUniformLocation(sceneProg, 'uPrism'),
          scan: gl.getUniformLocation(sceneProg, 'uScan'),
          act: gl.getUniformLocation(sceneProg, 'uAct'),
          needsYou: gl.getUniformLocation(sceneProg, 'uNeedsYou'),
          compose: gl.getUniformLocation(sceneProg, 'uCompose'),
          speak: gl.getUniformLocation(sceneProg, 'uSpeak'),
          sleep: gl.getUniformLocation(sceneProg, 'uSleep'),
          dormant: gl.getUniformLocation(sceneProg, 'uDormant'),
          voice: gl.getUniformLocation(sceneProg, 'uVoice'),
          bands: gl.getUniformLocation(sceneProg, 'uBands'),
          taskCount: gl.getUniformLocation(sceneProg, 'uTaskCount'),
          taskColors:
            gl.getUniformLocation(sceneProg, 'uTaskColors[0]') ??
            gl.getUniformLocation(sceneProg, 'uTaskColors'),
          narrationGuard: gl.getUniformLocation(sceneProg, 'uNarrationGuard'),
        }
      : null;
    const bU = gl && blurProg
      ? {
          tex: gl.getUniformLocation(blurProg, 'uTex'),
          time: gl.getUniformLocation(blurProg, 'uTime'),
          roll: gl.getUniformLocation(blurProg, 'uRoll'),
          energy: gl.getUniformLocation(blurProg, 'uEnergy'),
          mist: gl.getUniformLocation(blurProg, 'uMist'),
        }
      : null;

    const syncCanvasBackingSize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const hostSize = rootRef.current?.clientWidth || 62;
      const scale = renderScaleRef.current;
      // 384px exceeds 2x Retina native resolution for a 2.5x scaled 62px orb (310 physical px)
      // while cutting multi-FBM fragment shader load by 64% vs 640x640 during awakening.
      const maxBackingPx = scale > 1.05 ? 384 : 640;
      const targetPx = Math.max(92, Math.min(maxBackingPx, Math.round(hostSize * scale * 1.86 * dpr)));
      if (canvas.width !== targetPx || canvas.height !== targetPx) {
        canvas.width = targetPx;
        canvas.height = targetPx;
      }
      return targetPx;
    };

    let canvasPx = syncCanvasBackingSize();

    const initialDormant = visualStateRef.current === 'dormant';
    let simTime = Math.random() * 6;
    let lastTs = performance.now();
    let yaw = 0;
    let yawV = 0;
    let pitch = 0;
    let pitchV = 0;
    let roll = 0;
    let rollV = 0;
    let energy = initialDormant ? 0 : 0.24;
    let errorMix = 0;
    let prismMix = 0;
    let scanMix = 0;
    let actMix = 0;
    let needsYouMix = 0;
    let composeMix = 0;
    let speakMix = 0;
    let sleepMix = 0;
    let dormantMix = initialDormant ? 1 : 0;
    let voiceMix = 0;
    let bandLow = 0.16;
    let bandMid = 0.18;
    let bandHigh = 0.16;
    let nebulaMix = !initialDormant && styleRef.current.silhouette === 'nebula' ? 1 : 0;
    let taskCountMix = initialDormant ? 0 : resolvedLayersRef.current.l1Tasks.length;
    const curTaskColors = new Float32Array(9);
    for (let i = 0; i < 3; i += 1) {
      const hex = resolvedLayersRef.current.l1Tasks[i]?.colorHex ?? DESKTOP_TASK_SLOT_COLORS[i]!;
      const rgb = hexToRgb01(hex);
      curTaskColors[i * 3] = rgb[0];
      curTaskColors[i * 3 + 1] = rgb[1];
      curTaskColors[i * 3 + 2] = rgb[2];
    }
    let narrationGuardMix = effectiveL2Ref.current === 'narration_guard' ? 1 : 0;

    const initBody = hexToRgb01(styleRef.current.bodyColor);
    const initAccent = hexToRgb01(styleRef.current.accentColor);
    const curBody: [number, number, number] = [...initBody];
    const curAccent: [number, number, number] = [...initAccent];
    let curMist = initialDormant
      ? Math.max(0, Math.min(1, styleRef.current.mistSoftness * (0.06 / 0.58)))
      : styleRef.current.mistSoftness;
    let curAura = styleRef.current.auraIntensity;

    let nextBlinkAt = lastTs + 2600 + Math.random() * 2000;
    let blinkStartAt = -1000;
    let nextPoseAt = lastTs + 2400 + Math.random() * 2400;
    let poseUntil = 0;
    let idlePose = { yaw: 0, pitch: 0, roll: 0 };
    let ponderStep = 0;
    let nextPonderAt = 0;
    let actTarget = { yaw: 0.16, pitch: -0.04, roll: 0.03 };
    let nextActAt = 0;

    let rafId = 0;
    let timerId = 0;

    const cancelScheduled = () => {
      if (timerId) {
        window.clearTimeout(timerId);
        timerId = 0;
      }
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const stepFrame = (now: number, snapImmediate = false): OrbScheduleDecision => {
      const curState = visualStateRef.current;

      // Coalesce pointer reads: read layout at most once per rendered frame before any DOM writes.
      if (interactive && rawPointerRef.current.dirty) {
        rawPointerRef.current.dirty = false;
        if (isOrbGazeIgnoredState(curState)) {
          pointerRef.current.x = 0;
          pointerRef.current.y = 0;
          pointerRef.current.active = false;
        } else {
          const el = rootRef.current;
          if (el) {
            const rect = el.getBoundingClientRect();
            const cxRoot = rect.left + rect.width / 2;
            const cyRoot = rect.top + rect.height / 2;
            const dx = rawPointerRef.current.clientX - cxRoot;
            const dy = rawPointerRef.current.clientY - cyRoot;
            const dist = Math.hypot(dx, dy);
            if (dist > 380 || dist < 1) {
              pointerRef.current.x = 0;
              pointerRef.current.y = 0;
              pointerRef.current.active = false;
            } else {
              const strength =
                Math.min(1, dist / 110) * (1 - Math.max(0, (dist - 190) / 190));
              pointerRef.current.x = (dx / dist) * strength;
              pointerRef.current.y = (dy / dist) * strength;
              pointerRef.current.active = true;
            }
          }
        }
      } else if (isOrbGazeIgnoredState(curState) && pointerRef.current.active) {
        pointerRef.current.x = 0;
        pointerRef.current.y = 0;
        pointerRef.current.active = false;
      }

      const dt = snapImmediate ? 0.16 : Math.min((now - lastTs) / 1000, 0.05);
      lastTs = now;
      const tSec = now / 1000;

      const curStyle = styleRef.current;
      const curLayers = resolvedLayersRef.current;
      const curL2 = effectiveL2Ref.current;
      const isHovered = hoveredRef.current;
      const isDormant = curState === 'dormant';
      const isSleep = curState === 'sleep';
      const isError = curState === 'error';
      const isNeedsYou = curState === 'needs_you';
      const isChevronState = isError || isNeedsYou;
      const isNarrationGuard =
        curL2 === 'narration_guard' && !isDormant && !isChevronState;
      const isCompose = curState === 'composing' && !isNarrationGuard;
      const isSpeak = curState === 'speaking';

      if (interactive && curState === 'idle' && !reducedMotion && now >= nextPoseAt) {
        const dir = Math.random() < 0.5 ? -1 : 1;
        idlePose = {
          yaw: dir * (0.28 + Math.random() * 0.18),
          pitch: (Math.random() - 0.55) * 0.14,
          roll: dir * (0.10 + Math.random() * 0.06),
        };
        poseUntil = now + 1500 + Math.random() * 1400;
        nextPoseAt = now + 4800 + Math.random() * 4000;
      }

      if (curState === 'thinking' && !reducedMotion && now >= nextPonderAt) {
        ponderStep = (ponderStep + 1) % THINK_POSES.length;
        nextPonderAt = now + 1650 + Math.random() * 450;
        if (Math.random() < 0.65) {
          blinkStartAt = now;
        }
      }

      if (curState === 'acting' && !reducedMotion && now >= nextActAt) {
        actTarget = {
          yaw: (Math.random() - 0.5) * 0.56,
          pitch: (Math.random() - 0.45) * 0.22,
          roll: (Math.random() - 0.5) * 0.10,
        };
        nextActAt = now + 980 + Math.random() * 620;
      }

      if (
        !reducedMotion &&
        !isDormant &&
        !isSleep &&
        !isChevronState &&
        curState !== 'thinking' &&
        now >= nextBlinkAt
      ) {
        blinkStartAt = now;
        if (isNarrationGuard) {
          nextBlinkAt = now + 6200 + Math.random() * 600;
        } else {
          nextBlinkAt = Math.random() < 0.22 ? now + 240 : now + 3500 + Math.random() * 3200;
        }
      }

      let blinkClose = 0;
      const blinkElapsed = now - blinkStartAt;
      if (!reducedMotion && blinkElapsed >= 0 && blinkElapsed <= 150 && !isDormant && !isSleep && !isChevronState) {
        blinkClose = Math.pow(Math.sin((blinkElapsed / 150) * Math.PI), 2);
      }

      let wantYaw = 0;
      let wantPitch = 0;
      let wantRoll = 0;

      if (isError) {
        const errElapsed = Math.max(0, (now - errorShakeStartRef.current) / 1000);
        const errLoop = errElapsed > 3.2 ? (errElapsed - 3.2) % 3.4 : errElapsed;
        const shake = reducedMotion
          ? 0
          : Math.sin(errLoop * 24) * Math.exp(-errLoop * 5.0) * 0.44;
        wantYaw = shake;
        wantPitch = 0.04;
        wantRoll = shake * 0.24;
      } else if (curState === 'scanning') {
        if (reducedMotion) {
          wantYaw = 0.12;
          wantPitch = 0.06;
          wantRoll = 0.01;
        } else {
          const readStep = Math.floor((tSec * 2.3) % 4);
          const lineToggle = Math.floor((tSec * 0.58) % 2);
          wantYaw = SCAN_SACCADES[readStep] ?? 0;
          wantPitch = lineToggle === 0 ? 0.03 : 0.12;
          wantRoll = wantYaw * 0.08;
        }
      } else if (curState === 'acting') {
        wantYaw = reducedMotion ? 0.14 : actTarget.yaw;
        wantPitch = reducedMotion ? -0.04 : actTarget.pitch;
        wantRoll = reducedMotion ? 0.02 : actTarget.roll;
      } else if (curState === 'thinking') {
        const tp = THINK_POSES[ponderStep] ?? THINK_POSES[0];
        wantYaw = tp.yaw;
        wantPitch = tp.pitch;
        wantRoll = tp.roll;
      } else if (isSpeak) {
        const cadence = reducedMotion ? 0 : Math.sin(tSec * 4.8) * (0.045 + voiceLevelRef.current * 0.085);
        const sway = reducedMotion ? 0 : Math.sin(tSec * 2.1) * 0.075;
        wantYaw = (pointerRef.current.active ? pointerRef.current.x * 0.30 : 0) + sway;
        wantPitch = -0.04 + cadence;
        wantRoll = sway * 0.45;
      } else if (isNarrationGuard) {
        wantYaw = pointerRef.current.active ? pointerRef.current.x * 0.28 : 0;
        wantPitch = pointerRef.current.active ? pointerRef.current.y * 0.14 : -0.02;
        wantRoll = 0;
      } else if (isCompose) {
        wantYaw = pointerRef.current.active ? pointerRef.current.x * 0.32 : 0;
        wantPitch = pointerRef.current.active ? pointerRef.current.y * 0.16 : -0.06;
        wantRoll = LISTEN_TILT_RAD;
      } else if (isNeedsYou) {
        const nyCycle = (tSec * 0.72) % 1;
        const hop = reducedMotion ? 0 : Math.exp(-Math.pow((nyCycle - 0.15) / 0.08, 2)) * 0.05;
        wantYaw = pointerRef.current.active ? pointerRef.current.x * 0.24 : 0;
        wantPitch = -0.05 - hop;
        wantRoll = NEEDS_YOU_TILT_RAD;
      } else if (isDormant) {
        wantYaw = 0;
        wantPitch = 0;
        wantRoll = 0;
      } else if (isSleep) {
        wantYaw = 0.12;
        wantPitch = 0.08 + (reducedMotion ? 0 : Math.sin(tSec * 0.95) * 0.025);
        wantRoll = SLEEP_TILT_RAD;
      } else if (pointerRef.current.active) {
        wantYaw = pointerRef.current.x * 0.56;
        wantPitch = pointerRef.current.y * 0.26;
        wantRoll = pointerRef.current.x * 0.16;
      } else if (now < poseUntil) {
        wantYaw = idlePose.yaw;
        wantPitch = idlePose.pitch;
        wantRoll = idlePose.roll;
      } else if (!reducedMotion) {
        wantYaw = Math.sin(simTime * 0.45) * 0.09;
        wantPitch = Math.cos(simTime * 0.36) * 0.04;
        wantRoll = Math.sin(simTime * 0.40) * 0.05;
      }

      if (snapImmediate || reducedMotion) {
        yaw = wantYaw;
        pitch = wantPitch;
        roll = wantRoll;
        yawV = 0;
        pitchV = 0;
        rollV = 0;
      } else {
        const k = curState === 'scanning' || curState === 'acting' ? 86 : 72;
        const d = curState === 'scanning' || curState === 'acting' ? 13.5 : 11.8;
        yawV += ((wantYaw - yaw) * k - yawV * d) * dt;
        pitchV += ((wantPitch - pitch) * k - pitchV * d) * dt;
        rollV += ((wantRoll - roll) * 58 - rollV * 10.8) * dt;
        yaw += yawV * dt;
        pitch += pitchV * dt;
        roll += rollV * dt;
      }

      const voiceActive = liveVoiceActiveRef.current && !isNarrationGuard;
      const rawVoiceLevel = isNarrationGuard ? 0 : voiceLevelRef.current;
      const wakeElapsedSec = Math.max(0, (now - voiceWakeAtRef.current) / 1000);
      const wakeSurge =
        voiceActive && !reducedMotion && wakeElapsedSec < 0.9
          ? Math.exp(-wakeElapsedSec * 3.8) * 0.72
          : 0;
      const targetVoice = isNarrationGuard
        ? 0
        : voiceActive || isCompose || isSpeak
          ? Math.min(1, Math.max(isSpeak ? 0.36 : voiceActive ? 0.24 : 0.06, rawVoiceLevel) + wakeSurge)
          : rawVoiceLevel;
      const voiceRate = snapImmediate
        ? 1
        : Math.min(1, dt * (targetVoice > voiceMix ? 20.0 : 7.5));
      voiceMix += (targetVoice - voiceMix) * voiceRate;

      // Smooth 3-band organic dispersion modulated by real-time vocal energy
      const vAmp = Math.max(0.14, voiceMix);
      const rawLow = Math.min(
        1,
        vAmp * (0.68 + 0.32 * Math.max(0, Math.sin(tSec * 5.1) * 0.65 + Math.cos(tSec * 3.3) * 0.35)),
      );
      const rawMid = Math.min(
        1,
        vAmp * (0.72 + 0.34 * Math.max(0, Math.sin(tSec * 7.8 + 0.6) * 0.65 + Math.cos(tSec * 5.2) * 0.35)),
      );
      const rawHigh = Math.min(
        1,
        vAmp * (0.66 + 0.32 * Math.max(0, Math.sin(tSec * 11.4 + 1.4) * 0.65 + Math.cos(tSec * 8.6) * 0.35)),
      );
      bandLow += (rawLow - bandLow) * (snapImmediate ? 1 : Math.min(1, dt * 13.0));
      bandMid += (rawMid - bandMid) * (snapImmediate ? 1 : Math.min(1, dt * 15.0));
      bandHigh += (rawHigh - bandHigh) * (snapImmediate ? 1 : Math.min(1, dt * 16.0));

      const baseE =
        isDormant
          ? 0.0
          : curState === 'scanning'
            ? 0.86
            : isSpeak
              ? 0.78
              : curState === 'acting'
                ? 0.68
                : curState === 'thinking'
                  ? 0.74
                  : curState === 'needs_you' || isCompose
                    ? 0.56
                    : isError
                      ? 0.66
                      : isHovered
                        ? 0.64
                        : isSleep
                          ? 0.10
                          : 0.24;
      const targetEnergy =
        !isDormant && voiceMix > 0.02 ? Math.max(baseE, 0.52 + voiceMix * 0.40) : baseE;

      const stateMistFactor =
        isDormant
          ? 0.06 / 0.58
          : curState === 'thinking'
            ? 0.74 / 0.58
            : curState === 'acting'
              ? 0.66 / 0.58
              : isCompose
                ? (0.58 + 0.18 * voiceMix) / 0.58
                : isError
                  ? 0.66 / 0.58
                  : curState === 'needs_you'
                    ? 0.60 / 0.58
                    : curState === 'scanning'
                      ? 0.45 / 0.58
                      : isSleep
                        ? 0.42 / 0.58
                        : 1.0;
      const targetMist = Math.max(0, Math.min(1, curStyle.mistSoftness * stateMistFactor));
      const targetNebula = !isDormant && curStyle.silhouette === 'nebula' ? 1.0 : 0.0;

      const lr = snapImmediate ? 1 : Math.min(1, dt * 5.8);
      const targetBody = hexToRgb01(curStyle.bodyColor);
      const targetAccent = hexToRgb01(curStyle.accentColor);
      curBody[0] += (targetBody[0] - curBody[0]) * lr;
      curBody[1] += (targetBody[1] - curBody[1]) * lr;
      curBody[2] += (targetBody[2] - curBody[2]) * lr;
      curAccent[0] += (targetAccent[0] - curAccent[0]) * lr;
      curAccent[1] += (targetAccent[1] - curAccent[1]) * lr;
      curAccent[2] += (targetAccent[2] - curAccent[2]) * lr;
      curMist += (targetMist - curMist) * lr;
      curAura += (curStyle.auraIntensity - curAura) * lr;

      energy += (targetEnergy - energy) * lr;
      errorMix += ((isError ? 1 : 0) - errorMix) * lr;
      prismMix += ((curState === 'thinking' ? 1 : 0) - prismMix) * lr;
      scanMix += ((curState === 'scanning' ? 1 : 0) - scanMix) * lr;
      actMix += ((curState === 'acting' ? 1 : 0) - actMix) * lr;
      needsYouMix += ((isNeedsYou ? 1 : 0) - needsYouMix) * lr;
      composeMix += (((isCompose || isNarrationGuard) ? 1 : 0) - composeMix) * lr;
      speakMix += ((isSpeak ? 1 : 0) - speakMix) * lr;
      sleepMix += ((isSleep ? 1 : 0) - sleepMix) * lr;
      dormantMix += ((isDormant ? 1 : 0) - dormantMix) * lr;
      nebulaMix += (targetNebula - nebulaMix) * lr;

      const targetTaskCount = isDormant ? 0 : Math.min(3, curLayers.l1Tasks.length);
      taskCountMix += (targetTaskCount - taskCountMix) * lr;
      for (let i = 0; i < 3; i += 1) {
        const slotHex = curLayers.l1Tasks[i]?.colorHex ?? DESKTOP_TASK_SLOT_COLORS[i]!;
        const rgb = hexToRgb01(slotHex);
        const base = i * 3;
        curTaskColors[base] += (rgb[0] - curTaskColors[base]!) * lr;
        curTaskColors[base + 1] += (rgb[1] - curTaskColors[base + 1]!) * lr;
        curTaskColors[base + 2] += (rgb[2] - curTaskColors[base + 2]!) * lr;
      }
      narrationGuardMix += ((isNarrationGuard ? 1 : 0) - narrationGuardMix) * lr;

      if (!reducedMotion) {
        simTime += dt * (0.72 + energy * 0.66);
      }

      const isDark = docThemeRef.current === 'dark' ? 1.0 : 0.0;

      if (glReady && gl && !contextLost && !gl.isContextLost() && sceneProg && blurProg && fbo && fboTex && quadBuf && sU && bU) {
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
        gl.uniform1f(sU.nebula, nebulaMix);
        gl.uniform1f(sU.prism, prismMix);
        gl.uniform1f(sU.scan, scanMix);
        gl.uniform1f(sU.act, actMix);
        gl.uniform1f(sU.needsYou, needsYouMix);
        gl.uniform1f(sU.compose, composeMix);
        gl.uniform1f(sU.speak, speakMix);
        gl.uniform1f(sU.sleep, sleepMix);
        gl.uniform1f(sU.dormant, dormantMix);
        gl.uniform1f(sU.voice, voiceMix);
        gl.uniform3f(sU.bands, bandLow, bandMid, bandHigh);
        gl.uniform1f(sU.taskCount, taskCountMix);
        if (sU.taskColors) gl.uniform3fv(sU.taskColors, curTaskColors);
        gl.uniform1f(sU.narrationGuard, narrationGuardMix);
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
      }

      // Update 3D floating vector eyes + gaze-opposite cushion drop-shadow
      const cx = 50;
      const cy = 49.0;
      const rSvg = 23.2 + (curState === 'needs_you' || isCompose ? 0.4 : 0);
      const rollDeg = (roll * 180) / Math.PI;

      const lp = rotate3D(LEFT_EYE_BASE.x, LEFT_EYE_BASE.y, LEFT_EYE_BASE.z, yaw, pitch, roll);
      const rp = rotate3D(RIGHT_EYE_BASE.x, RIGHT_EYE_BASE.y, RIGHT_EYE_BASE.z, yaw, pitch, roll);
      const lx = cx + lp.x * rSvg;
      const ly = cy - lp.y * rSvg;
      const rx = cx + rp.x * rSvg;
      const ry = cy - rp.y * rSvg;
      const lScaleX = Math.max(0.46, Math.sqrt(Math.max(0, lp.z)));
      const rScaleX = Math.max(0.46, Math.sqrt(Math.max(0, rp.z)));

      const shDx = (-yaw * 2.3 + 0.45) * FLOAT_DEPTH;
      const shDy = (-pitch * 1.8 + 1.65) * FLOAT_DEPTH;
      setOpacityIfChanged(shadowGroupRef.current, isDormant ? '0' : String(FLOAT_DEPTH));

      if (isDormant) {
        setDisplayIfChanged(eyesPathGRef.current, 'none');
        setDisplayIfChanged(shPathLRef.current, 'none');
        setDisplayIfChanged(shPathRRef.current, 'none');
        setDisplayIfChanged(shRectLRef.current, 'none');
        setDisplayIfChanged(shRectRRef.current, 'none');
        setDisplayIfChanged(eyesOpenGRef.current, 'inline');
        setOpacityIfChanged(eyesOpenGRef.current, isHovered ? '0.46' : '0.26');
        const dormRx = 3.25;
        const dormRy = isHovered ? 1.04 : 0.88;
        setRectCapsule(eyeLRef.current, lx, ly, dormRx * lScaleX, dormRy, 0);
        setRectCapsule(eyeRRef.current, rx, ry, dormRx * rScaleX, dormRy, 0);
      } else if (isSleep || isChevronState) {
        setDisplayIfChanged(eyesOpenGRef.current, 'none');
        setOpacityIfChanged(eyesOpenGRef.current, '1');
        setDisplayIfChanged(shRectLRef.current, 'none');
        setDisplayIfChanged(shRectRRef.current, 'none');
        setDisplayIfChanged(eyesPathGRef.current, 'inline');
        setDisplayIfChanged(shPathLRef.current, 'inline');
        setDisplayIfChanged(shPathRRef.current, 'inline');

        const dL = isSleep
          ? sleepCrescentPath(lx, ly, 3.35 * lScaleX)
          : chevronPath(lx, ly, 4.3 * lScaleX, 3.1, 1);
        const dR = isSleep
          ? sleepCrescentPath(rx, ry, 3.35 * rScaleX)
          : chevronPath(rx, ry, 4.3 * rScaleX, 3.1, -1);
        const tL = `rotate(${rollDeg.toFixed(2)} ${lx.toFixed(2)} ${ly.toFixed(2)})`;
        const tR = `rotate(${rollDeg.toFixed(2)} ${rx.toFixed(2)} ${ry.toFixed(2)})`;
        const shTranslate = `translate(${shDx.toFixed(2)} ${shDy.toFixed(2)})`;

        setAttrIfChanged(pathLRef.current, 'd', dL);
        setAttrIfChanged(pathLRef.current, 'transform', tL);
        setAttrIfChanged(pathRRef.current, 'd', dR);
        setAttrIfChanged(pathRRef.current, 'transform', tR);
        setAttrIfChanged(shPathLRef.current, 'd', dL);
        setAttrIfChanged(shPathLRef.current, 'transform', `${shTranslate} ${tL}`);
        setAttrIfChanged(shPathRRef.current, 'd', dR);
        setAttrIfChanged(shPathRRef.current, 'transform', `${shTranslate} ${tR}`);
      } else {
        // All awake states keep pure, dignified vertical capsule eyes (|  |)
        setDisplayIfChanged(eyesPathGRef.current, 'none');
        setDisplayIfChanged(shPathLRef.current, 'none');
        setDisplayIfChanged(shPathRRef.current, 'none');
        setDisplayIfChanged(eyesOpenGRef.current, 'inline');
        setOpacityIfChanged(eyesOpenGRef.current, '1');

        const boost = isSpeak
          ? 1.06 + voiceMix * 0.11
          : isCompose
            ? 1.07 + voiceMix * 0.03
            : curState === 'acting'
              ? 1.04
              : isHovered
                ? 1.05
                : 1.0;
        const baseR = 3.60 * boost;
        const rxMul = curState === 'scanning' ? 0.78 : 0.85;
        const ryMul = curState === 'scanning' ? 1.24 : 1.22;

        const eRxL = baseR * rxMul * lScaleX;
        const eRxR = baseR * rxMul * rScaleX;
        const eRy = Math.max(0.38, baseR * ryMul * (1 - 0.90 * blinkClose));

        setRectCapsule(eyeLRef.current, lx, ly, eRxL, eRy, rollDeg);
        setRectCapsule(eyeRRef.current, rx, ry, eRxR, eRy, rollDeg);
        setRectCapsule(shRectLRef.current, lx + shDx, ly + shDy, eRxL * 1.06, eRy * 1.05, rollDeg);
        setRectCapsule(shRectRRef.current, rx + shDx, ry + shDy, eRxR * 1.06, eRy * 1.05, rollDeg);
      }

      const dormantSettled =
        isDormant &&
        isDormantOrbSettled({
          yaw,
          pitch,
          roll,
          yawV,
          pitchV,
          rollV,
          energy,
          dormantMix,
          errorMix,
          prismMix,
          scanMix,
          actMix,
          needsYouMix,
          composeMix,
          speakMix,
          sleepMix,
          nebulaMix,
          voiceMix,
          curBody,
          targetBody,
          curAccent,
          targetAccent,
          curMist,
          targetMist,
          curAura,
          targetAura: curStyle.auraIntensity,
        });

      return resolveOrbScheduleDecision({
        visualState: curState,
        reducedMotion,
        documentHidden: document.hidden,
        hovered: isHovered,
        liveVoiceActive: voiceActive,
        voiceLevel: rawVoiceLevel,
        voiceMix,
        blinking: blinkClose > 0.001,
        pointerGazeActive: pointerRef.current.active,
        backdropOccluded: backdropOccludedRef.current,
        dormantSettled,
        hasL1Tasks: curLayers.l1Tasks.length > 0 || taskCountMix > 0.01,
      });
    };

    const scheduleNext = (delayMs: number) => {
      cancelScheduled();
      if (reducedMotion || document.hidden) return;
      if (delayMs <= 0) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        timerId = window.setTimeout(() => {
          timerId = 0;
          if (reducedMotion || document.hidden) return;
          rafId = window.requestAnimationFrame(tick);
        }, delayMs);
      }
    };

    const tick = (now: number) => {
      rafId = 0;
      if (glReady && (contextLost || (gl && gl.isContextLost()))) {
        glReady = false;
        setWebglReady(false);
      }
      const decision = stepFrame(now, false);
      if (decision.mode === 'raf') {
        scheduleNext(0);
      } else if (decision.mode === 'throttled') {
        scheduleNext(decision.intervalMs);
      }
    };

    const wakeLoop = () => {
      if (reducedMotion || document.hidden) return;
      if (!rafId) {
        if (timerId) {
          window.clearTimeout(timerId);
          timerId = 0;
        }
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const resizeObs =
      typeof ResizeObserver !== 'undefined' && rootRef.current
        ? new ResizeObserver(() => {
            canvasPx = syncCanvasBackingSize();
            if (reducedMotion) {
              stepFrame(performance.now(), true);
            } else {
              wakeLoop();
            }
          })
        : null;
    if (resizeObs && rootRef.current) {
      resizeObs.observe(rootRef.current);
    }

    const onVisibilityChange = () => {
      if (reducedMotion) return;
      if (document.hidden) {
        cancelScheduled();
      } else {
        wakeLoop();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    // P0-4 Fix: ONLY expose snapImmediate static re-render when `reducedMotion` is true;
    // otherwise every 60Hz `voiceLevel` update would snap springs to zero and double-render WebGL.
    renderOnceRef.current = reducedMotion
      ? () => {
          stepFrame(performance.now(), true);
        }
      : null;
    wakeLoopRef.current = reducedMotion ? null : wakeLoop;
    syncBackingSizeRef.current = () => {
      canvasPx = syncCanvasBackingSize();
      if (reducedMotion) {
        stepFrame(performance.now(), true);
      } else {
        wakeLoop();
      }
    };

    if (reducedMotion) {
      stepFrame(performance.now(), true);
    } else if (!document.hidden) {
      rafId = window.requestAnimationFrame(tick);
    }

    return () => {
      canvas.removeEventListener('webglcontextlost', onContextLost, false);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      renderOnceRef.current = null;
      wakeLoopRef.current = null;
      syncBackingSizeRef.current = null;
      resizeObs?.disconnect();
      cancelScheduled();
      if (gl && !gl.isContextLost()) {
        if (quadBuf) gl.deleteBuffer(quadBuf);
        if (fbo) gl.deleteFramebuffer(fbo);
        if (fboTex) gl.deleteTexture(fboTex);
        if (sceneProg) gl.deleteProgram(sceneProg);
        if (blurProg) gl.deleteProgram(blurProg);
      }
    };
  }, [interactive]);

  // Keep reduced-motion static renders up-to-date and wake paused/throttled loops on prop/theme changes
  useEffect(() => {
    syncBackingSizeRef.current?.();
  }, [normalizedRenderScale]);

  useEffect(() => {
    if (renderOnceRef.current) {
      renderOnceRef.current();
    } else {
      wakeLoopRef.current?.();
    }
  }, [
    visualState,
    effectiveL2,
    baseLayers.l3Override,
    baseLayers.l1Tasks.length,
    hovered,
    voiceLevel,
    liveVoiceActive,
    voiceWakePulse,
    backdropOccluded,
    docTheme,
    style.silhouette,
    style.bodyColor,
    style.accentColor,
    style.eyeColor,
    style.mistSoftness,
    style.auraIntensity,
  ]);

  const isLightOrb = perceivedLuma(style.bodyColor) > 0.55;
  const shadowColor = isLightOrb
    ? 'rgba(13, 18, 30, 0.22)'
    : 'rgba(140, 210, 255, 0.30)';
  const isDormantInitial = visualState === 'dormant';
  const isChevronInitial = visualState === 'error' || visualState === 'needs_you';
  const isPathInitial = visualState === 'sleep' || isChevronInitial;
  const initPathL = isChevronInitial
    ? chevronPath(43.05, 49.81, 4.2, 3.1, 1)
    : sleepCrescentPath(43.05, 49.81, 3.27);
  const initPathR = isChevronInitial
    ? chevronPath(56.95, 49.81, 4.2, 3.1, -1)
    : sleepCrescentPath(56.95, 49.81, 3.27);
  const l1ColorsAttr =
    baseLayers.l1Tasks.length > 0
      ? baseLayers.l1Tasks.map((t) => t.colorHex).join(',')
      : undefined;

  return (
    <span
      ref={rootRef}
      className="zero-orb"
      data-visual={visualState}
      data-l1-count={String(baseLayers.l1Tasks.length)}
      data-l1-colors={l1ColorsAttr}
      data-l2={effectiveL2}
      data-l3={baseLayers.l3Override}
      data-l3-color={baseLayers.l3ColorHex ?? undefined}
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
        <defs>
          <filter id={filterId} x="-60%" y="-60%" width="220%" height="220%">
            <feGaussianBlur stdDeviation="1.35" />
          </filter>
        </defs>

        <g
          ref={shadowGroupRef}
          className="zero-orb__eyes-shadow"
          filter={`url(#${filterId})`}
          style={{
            opacity: isDormantInitial ? 0 : normalizedRenderScale > 1.2 ? 0.24 : FLOAT_DEPTH,
          }}
        >
          <rect
            ref={shRectLRef}
            x="40.12"
            y="46.40"
            width="6.48"
            height="9.22"
            rx="3.24"
            ry="3.24"
            fill={shadowColor}
            style={{ display: isPathInitial || isDormantInitial ? 'none' : 'inline' }}
          />
          <rect
            ref={shRectRRef}
            x="54.02"
            y="46.40"
            width="6.48"
            height="9.22"
            rx="3.24"
            ry="3.24"
            fill={shadowColor}
            style={{ display: isPathInitial || isDormantInitial ? 'none' : 'inline' }}
          />
          <path
            ref={shPathLRef}
            d={initPathL}
            fill="none"
            stroke={shadowColor}
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ display: isPathInitial ? 'inline' : 'none' }}
          />
          <path
            ref={shPathRRef}
            d={initPathR}
            fill="none"
            stroke={shadowColor}
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ display: isPathInitial ? 'inline' : 'none' }}
          />
        </g>

        <g
          ref={eyesOpenGRef}
          className="zero-orb__eyes"
          style={{
            display: isPathInitial ? 'none' : 'inline',
            ...(isDormantInitial ? { opacity: hovered ? 0.46 : 0.26 } : {}),
          }}
        >
          <rect
            ref={eyeLRef}
            x={isDormantInitial ? '39.88' : '39.99'}
            y={isDormantInitial ? '48.93' : '45.42'}
            width={isDormantInitial ? '6.34' : '6.12'}
            height={isDormantInitial ? '1.76' : '8.78'}
            rx={isDormantInitial ? '0.88' : '3.06'}
            ry={isDormantInitial ? '0.88' : '3.06'}
            fill={style.eyeColor}
          />
          <rect
            ref={eyeRRef}
            x={isDormantInitial ? '53.78' : '53.89'}
            y={isDormantInitial ? '48.93' : '45.42'}
            width={isDormantInitial ? '6.34' : '6.12'}
            height={isDormantInitial ? '1.76' : '8.78'}
            rx={isDormantInitial ? '0.88' : '3.06'}
            ry={isDormantInitial ? '0.88' : '3.06'}
            fill={style.eyeColor}
          />
        </g>

        <g
          ref={eyesPathGRef}
          className="zero-orb__eyes-path"
          style={{ display: isPathInitial ? 'inline' : 'none' }}
        >
          <path
            ref={pathLRef}
            d={initPathL}
            fill="none"
            stroke={style.eyeColor}
            strokeWidth="1.95"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            ref={pathRRef}
            d={initPathR}
            fill="none"
            stroke={style.eyeColor}
            strokeWidth="1.95"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      </svg>
    </span>
  );
}
