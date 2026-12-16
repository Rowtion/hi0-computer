import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { Check, ChevronDown, Globe } from 'lucide-react';
import { selectSpaceDir } from '../settings/space-types';
import { Hi0Wordmark } from '../components/Hi0BootLogo';
import { SUPPORTED_LOCALES, useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { applyMcpClientsPayload } from '../stores/mcp-clients-store';
import { Badge } from '../ui';
import {
  BUILTIN_AGENT_META,
  filterTier1Clients,
  TIER1_AGENT_IDS,
  type BuiltinClientId,
  type HostMcpClientStatus,
} from './ai-agents';
import './onboarding.css';

export type ThemePreference = 'light' | 'dark' | 'system';

type RuntimeBootstrapPhase =
  | 'idle'
  | 'checking'
  | 'need_container_cli'
  | 'starting_engine'
  | 'downloading'
  | 'verifying'
  | 'importing'
  | 'starting_vm'
  | 'ready'
  | 'error';

interface RuntimeBootstrapSnapshot {
  phase: RuntimeBootstrapPhase;
  ready: boolean;
  runtimeEngine?: 'apple-container' | 'wsl2' | 'docker' | 'podman';
  needsReboot?: boolean;
  containerCliInstalled?: boolean | null;
  imagePresent?: boolean | null;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  containerDownloadUrl?: string;
  error: string | null;
  errorCode?: string | null;
}

interface AppleContainerInstallSnapshot {
  phase: 'idle' | 'downloading' | 'verifying' | 'opened' | 'error';
  percent: number;
  speedBps: number;
  error: string | null;
}

interface WslInstallSnapshot {
  phase: 'idle' | 'downloading' | 'verifying' | 'installing' | 'done' | 'needs_reboot' | 'error';
  percent: number;
  speedBps: number;
  needsReboot: boolean;
  error: string | null;
}

export interface Hi0OnboardingProps {
  open: boolean;
  workspaceDir: string;
  defaultSpaceDir?: string | null;
  spaceInitialized: boolean;
  onSpaceInitialized: (spaceDir: string) => void;
  onAgentChanged?: () => void;
  onComplete: () => void;
  onClose?: () => void;
}

const WAVE_VS_SRC = `
  attribute vec2 a_pos;
  void main() {
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }
`;

const WAVE_FS_SRC = `
  precision highp float;
  uniform vec2 u_res;
  uniform float u_time;
  uniform float u_prog;
  uniform float u_lag;
  uniform float u_vel;
  uniform float u_energy;
  uniform float u_dark;

  float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  float waveFront(float y, float t, float prog, float amp, float vel) {
    float yc = y - 0.5;
    float bow = cos(yc * 3.14159) * 0.028 * amp;
    float slosh = yc * (sin(t * 0.85) * 0.068 + vel * 0.45) * amp;
    float sWave = sin(y * 3.35 - t * 1.15) * 0.032 * amp;
    float harmonic = cos(y * 5.2 + t * 0.72) * 0.008 * amp;
    return prog + bow + slosh + sWave + harmonic;
  }

  void main() {
    vec2 uv = gl_FragCoord.xy / u_res;
    float x = uv.x;
    float y = uv.y;
    float px = 1.4 / max(u_res.x, 1.0);

    float edgeDamp = smoothstep(0.0, 0.08, u_prog) * (1.0 - smoothstep(0.98, 1.08, u_prog));
    float amp = u_energy * (0.28 + 0.72 * edgeDamp);

    float front = waveFront(y, u_time, u_prog, amp, u_vel);
    float d = front - x;
    float inside = smoothstep(-px, px, d);

    vec3 bgCol = u_dark > 0.5
      ? vec3(0.063, 0.071, 0.094)
      : vec3(0.972, 0.980, 0.992);

    if (inside <= 0.001) {
      float n0 = (hash12(gl_FragCoord.xy) - 0.5) * 0.008;
      gl_FragColor = vec4(bgCol + n0, 1.0);
      return;
    }

    float dist = max(d, 0.0);
    float yc = y - 0.5;

    float echo1 = u_lag - 0.055
      - yc * (0.095 + sin(u_time * 0.72 + 0.8) * 0.045) * amp
      + sin(y * 3.8 + u_time * 0.95 + 1.1) * 0.036 * amp;
    float f1Dist = abs(x - echo1);
    float silk1 = exp(-f1Dist * 19.0) * (1.0 - smoothstep(0.02, 0.38, dist)) * (0.58 + 0.42 * sin(y * 3.14159));

    float echo2 = u_lag - 0.125
      + yc * (0.115 + cos(u_time * 0.63 + 2.1) * 0.04) * amp
      + cos(y * 3.1 - u_time * 0.82 + 2.4) * 0.042 * amp;
    float f2Dist = abs(x - echo2);
    float silk2 = exp(-f2Dist * 14.0) * (1.0 - smoothstep(0.03, 0.50, dist)) * (0.45 + 0.55 * cos(yc * 2.6));

    float causticPhase = (dist * 11.0 - y * 2.4) - u_time * 0.85 + sin(y * 4.2 + u_time * 0.6) * 0.65;
    float caustic = pow(0.5 + 0.5 * sin(causticPhase), 3.0) * exp(-dist * 4.8) * 0.16;
    float rimSpot = 0.74 + 0.34 * sin(y * 3.14159 + sin(u_time * 0.65) * 0.45);

    vec3 fillCol;
    if (u_dark > 0.5) {
      vec3 abyss    = vec3(0.012, 0.024, 0.068);
      vec3 deepBlue = vec3(0.035, 0.115, 0.390);
      vec3 cobalt   = vec3(0.115, 0.325, 0.940);
      vec3 electric = vec3(0.320, 0.620, 1.000);
      vec3 iceRim   = vec3(0.840, 0.960, 1.000);

      float bodyGlow = exp(-dist * 3.2);
      float coreGlow = exp(-dist * 9.5);
      float rimGlow  = exp(-dist * 26.0) * rimSpot;
      float hotCrest = exp(-dist * 88.0) * (0.82 + 0.28 * rimSpot);
      float leftFade = smoothstep(-0.05, 0.25, x);

      fillCol = mix(vec3(0.010, 0.018, 0.048), abyss, leftFade);
      fillCol += deepBlue * bodyGlow * 0.85;
      fillCol += cobalt   * (coreGlow * 0.82 + silk1 * 0.48 + silk2 * 0.30 + caustic);
      fillCol += electric * (rimGlow * 0.76 + silk1 * 0.22);
      fillCol += iceRim   * hotCrest * 0.82;
    } else {
      vec3 waterFar  = vec3(0.895, 0.942, 0.998);
      vec3 waterMid  = vec3(0.680, 0.835, 1.000);
      vec3 azure     = vec3(0.280, 0.585, 0.990);
      vec3 royalBlue = vec3(0.090, 0.365, 0.945);
      vec3 specular  = vec3(0.880, 0.960, 1.000);

      float bodyGlow = exp(-dist * 3.0);
      float coreGlow = exp(-dist * 8.5);
      float rimBand  = exp(-dist * 24.0) * rimSpot;
      float hotCrest = exp(-dist * 75.0);
      float edgeLine = exp(-dist * 140.0);

      fillCol = mix(vec3(0.935, 0.962, 0.998), waterFar, smoothstep(-0.05, 0.25, x));
      fillCol = mix(fillCol, waterMid,  clamp(bodyGlow * 0.78 + silk2 * 0.58, 0.0, 1.0));
      fillCol = mix(fillCol, azure,     clamp(coreGlow * 0.72 + silk1 * 0.68 + caustic * 0.85, 0.0, 1.0));
      fillCol = mix(fillCol, royalBlue, clamp(rimBand  * 0.76 + silk1 * 0.26, 0.0, 1.0));
      fillCol = mix(fillCol, specular,  clamp(hotCrest * 0.62, 0.0, 1.0));
      fillCol = mix(fillCol, vec3(0.08, 0.34, 0.92), clamp(edgeLine * 0.85, 0.0, 1.0));
    }

    vec3 col = mix(bgCol, fillCol, inside);
    float grain = (hash12(gl_FragCoord.xy + fract(u_time * 17.0) * 64.0) - 0.5) * (u_dark > 0.5 ? 0.018 : 0.010);
    col = clamp(col + grain, 0.0, 1.0);
    gl_FragColor = vec4(col, 1.0);
  }
`;

function formatDisplayPath(raw: string): string {
  if (!raw) return '~/Hi0-Computer';
  return raw.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~');
}

function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  const mbps = bps / (1024 * 1024);
  return mbps >= 1 ? `${mbps.toFixed(1)} MB/s` : `${Math.round(bps / 1024)} KB/s`;
}

const ONBOARDING_PRECHECK_CLIENT_IDS = new Set<BuiltinClientId>([
  'antigravity',
  'codex',
  'claude-desktop',
]);

export function selectOnboardingClients(
  clients: readonly HostMcpClientStatus[],
): HostMcpClientStatus[] {
  return filterTier1Clients(clients)
    .filter((c) => c.detected || c.connected)
    .sort((a, b) => {
      const aRank = TIER1_AGENT_IDS.indexOf(a.id);
      const bRank = TIER1_AGENT_IDS.indexOf(b.id);
      if (aRank !== bRank) return aRank - bRank;
      if (a.connected !== b.connected) return a.connected ? -1 : 1;
      return 0;
    });
}

export function computeDefaultSelectedClientIds(
  clients: readonly HostMcpClientStatus[],
): BuiltinClientId[] {
  return selectOnboardingClients(clients)
    .filter(
      (c) =>
        !c.connected &&
        (Boolean(c.needsUpgrade) || ONBOARDING_PRECHECK_CLIENT_IDS.has(c.id)),
    )
    .map((c) => c.id);
}

export function resolveDownloadPercent(
  snap: Pick<
    RuntimeBootstrapSnapshot,
    'phase' | 'ready' | 'downloadedBytes' | 'totalBytes' | 'percent'
  > | null,
  confirmed: boolean,
): number | null {
  if (!confirmed || !snap || snap.ready || snap.phase !== 'downloading') {
    return null;
  }
  const hasRealBytes =
    (Number.isFinite(snap.totalBytes) && snap.totalBytes > 0) ||
    (Number.isFinite(snap.downloadedBytes) && snap.downloadedBytes > 0) ||
    (Number.isFinite(snap.percent) && snap.percent > 0);
  if (!hasRealBytes) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(snap.percent)));
}

function resolveWaveStepRatio(snap: RuntimeBootstrapSnapshot | null, confirmed: boolean): number {
  if (!confirmed) return 0;
  if (!snap) return 0.04;
  if (snap.ready || snap.phase === 'ready') return 1;
  switch (snap.phase) {
    case 'idle':
    case 'checking':
      return 0.06;
    case 'need_container_cli':
      return 0.12;
    case 'starting_engine':
      return 0.14;
    case 'downloading': {
      const p = resolveDownloadPercent(snap, confirmed) ?? 0;
      return (14 + p * 0.7) / 100;
    }
    case 'verifying':
      return 0.88;
    case 'importing':
      return 0.93;
    case 'starting_vm':
      return 0.97;
    case 'error': {
      switch (snap.errorCode) {
        case 'VM_START_FAILED':
          return 0.97;
        case 'IMPORT_FAILED':
          return 0.93;
        case 'CHECKSUM_MISMATCH':
          return 0.88;
        case 'DOWNLOAD_FAILED':
        case 'MANIFEST_FETCH_FAILED': {
          const p = Math.max(0, Math.min(100, snap.percent || 0));
          return Math.max(14, Math.min(84, Math.round(14 + p * 0.7))) / 100;
        }
        default:
          return 0.12;
      }
    }
    default:
      return 0.08;
  }
}

function WaveBackgroundCanvas({
  targetProgress,
  energyMode,
  isDark,
  reducedMotion,
}: {
  targetProgress: number;
  energyMode: 'running' | 'paused' | 'done';
  isDark: boolean;
  reducedMotion: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [glFailed, setGlFailed] = useState(false);

  const propsRef = useRef({ targetProgress, energyMode, isDark, reducedMotion });
  propsRef.current = { targetProgress, energyMode, isDark, reducedMotion };
  const drawStaticRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext('webgl', {
      alpha: false,
      antialias: false,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      setGlFailed(true);
      return;
    }

    const compileShader = (type: number, src: string) => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    };

    const vs = compileShader(gl.VERTEX_SHADER, WAVE_VS_SRC);
    const fs = compileShader(gl.FRAGMENT_SHADER, WAVE_FS_SRC);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      setGlFailed(true);
      return;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      setGlFailed(true);
      return;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      setGlFailed(true);
      return;
    }

    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(program, 'a_pos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const loc = {
      res: gl.getUniformLocation(program, 'u_res'),
      time: gl.getUniformLocation(program, 'u_time'),
      prog: gl.getUniformLocation(program, 'u_prog'),
      lag: gl.getUniformLocation(program, 'u_lag'),
      vel: gl.getUniformLocation(program, 'u_vel'),
      energy: gl.getUniformLocation(program, 'u_energy'),
      dark: gl.getUniformLocation(program, 'u_dark'),
    };

    const state = {
      display: propsRef.current.targetProgress,
      lag: Math.max(0, propsRef.current.targetProgress - 0.03),
      vel: 0,
      energy: 1,
      t: 1.6,
      lastTs: 0,
    };

    const paintFrame = (
      timeVal: number,
      progVal: number,
      lagVal: number,
      velVal: number,
      energyVal: number,
      darkVal: boolean,
    ) => {
      const parent = canvas.parentElement;
      const rect = parent?.getBoundingClientRect();
      if (!rect || rect.width <= 1 || rect.height <= 1) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const tw = Math.round(rect.width * dpr);
      const th = Math.round(rect.height * dpr);
      if (canvas.width !== tw || canvas.height !== th) {
        canvas.width = tw;
        canvas.height = th;
        gl.viewport(0, 0, tw, th);
      }
      gl.uniform2f(loc.res, tw, th);
      gl.uniform1f(loc.time, timeVal);
      gl.uniform1f(loc.prog, progVal);
      gl.uniform1f(loc.lag, lagVal);
      gl.uniform1f(loc.vel, velVal);
      gl.uniform1f(loc.energy, energyVal);
      gl.uniform1f(loc.dark, darkVal ? 1.0 : 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };

    drawStaticRef.current = () => {
      const { targetProgress: tgt, isDark: dark } = propsRef.current;
      const clamped = Math.max(0, Math.min(1.07, tgt));
      const lag = clamped > 0 ? Math.max(0, clamped - 0.03) : 0;
      paintFrame(1.6, clamped, lag, 0, 0.72, dark);
    };

    let rafId = 0;
    const stopLoop = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const render = (ts: number) => {
      if (propsRef.current.reducedMotion) {
        stopLoop();
        drawStaticRef.current?.();
        return;
      }
      const dt = state.lastTs ? Math.min(0.05, (ts - state.lastTs) / 1000) : 0.016;
      state.lastTs = ts;
      state.t += dt;

      const { targetProgress: tgt, energyMode: mode, isDark: dark } = propsRef.current;
      const prevDisplay = state.display;
      const rate = 1 - Math.exp(-dt * 4.2);
      const lagRate = 1 - Math.exp(-dt * 2.2);
      state.display += (tgt - state.display) * rate;
      state.lag += (state.display - state.lag) * lagRate;

      const instVel = dt > 0 ? (state.display - prevDisplay) / dt : 0;
      state.vel += (instVel - state.vel) * (1 - Math.exp(-dt * 6.0));

      const targetEnergy = mode === 'done' ? 0.25 : mode === 'paused' ? 0.55 : 1.0;
      state.energy += (targetEnergy - state.energy) * (1 - Math.exp(-dt * 2.5));

      paintFrame(
        state.t,
        state.display,
        state.lag,
        Math.max(-0.35, Math.min(0.35, state.vel)),
        state.energy,
        dark,
      );
      rafId = window.requestAnimationFrame(render);
    };

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && canvas.parentElement) {
      ro = new ResizeObserver(() => {
        if (propsRef.current.reducedMotion) {
          drawStaticRef.current?.();
        }
      });
      ro.observe(canvas.parentElement);
    }

    if (propsRef.current.reducedMotion) {
      drawStaticRef.current();
    } else {
      rafId = window.requestAnimationFrame(render);
    }

    return () => {
      stopLoop();
      drawStaticRef.current = null;
      ro?.disconnect();
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    };
  }, [reducedMotion]);

  useEffect(() => {
    if (reducedMotion) {
      drawStaticRef.current?.();
    }
  }, [targetProgress, energyMode, isDark, reducedMotion]);

  if (glFailed) {
    const clamped = Math.max(0, Math.min(1, targetProgress));
    return (
      <div
        className="hi0-os-ob__reduced-bar"
        style={{ transform: `scaleX(${clamped})` }}
        aria-hidden="true"
      />
    );
  }

  return <canvas ref={canvasRef} className="hi0-os-ob__wave-canvas" aria-hidden="true" />;
}

function SpinnerIcon() {
  return (
    <svg className="hi0-os-ob__spinner" viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <circle cx="9" cy="9" r="6.5" stroke="currentColor" strokeOpacity="0.22" strokeWidth="2" />
      <path d="M9 2.5A6.5 6.5 0 0 1 15.5 9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function CheckBadge() {
  return (
    <span className="hi0-os-ob__check" aria-hidden="true">
      <Check size={11} strokeWidth={2.8} />
    </span>
  );
}

export function Hi0Onboarding({
  open,
  workspaceDir,
  defaultSpaceDir,
  spaceInitialized,
  onSpaceInitialized,
  onAgentChanged,
  onComplete,
}: Hi0OnboardingProps) {
  const { t, locale, setLocale } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;

  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof document === 'undefined') return true;
    return document.documentElement.dataset.theme === 'dark';
  });

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => setIsDark(document.documentElement.dataset.theme === 'dark');
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  const [langMenuOpen, setLangMenuOpen] = useState(false);
  const langWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!langMenuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (langWrapRef.current && ev.target instanceof Node && langWrapRef.current.contains(ev.target)) {
        return;
      }
      setLangMenuOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setLangMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [langMenuOpen]);

  const initialDir = workspaceDir || defaultSpaceDir || '';
  const [chosenDir, setChosenDir] = useState<string>(initialDir);
  const [editingDir, setEditingDir] = useState(false);
  const [draftDir, setDraftDir] = useState<string>(initialDir);
  const [wsError, setWsError] = useState<string | null>(null);

  useEffect(() => {
    const next = workspaceDir || defaultSpaceDir || '';
    if (next && !chosenDir) {
      setChosenDir(next);
      setDraftDir(next);
    }
  }, [workspaceDir, defaultSpaceDir, chosenDir]);

  const [confirmed, setConfirmed] = useState(false);
  const [startingAction, setStartingAction] = useState(false);
  const [exiting, setExiting] = useState(false);
  const exitTimerRef = useRef<number | null>(null);
  const [bootstrap, setBootstrap] = useState<RuntimeBootstrapSnapshot | null>(null);
  const [appleInstaller, setAppleInstaller] = useState<AppleContainerInstallSnapshot | null>(null);
  const [wslInstaller, setWslInstaller] = useState<WslInstallSnapshot | null>(null);
  const wslDoneHandledRef = useRef(false);
  const [engineBusy, setEngineBusy] = useState(false);
  const [wslNeedsReboot, setWslNeedsReboot] = useState(false);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [hostClients, setHostClients] = useState<HostMcpClientStatus[]>([]);
  const [selectedClientIds, setSelectedClientIds] = useState<BuiltinClientId[]>([]);
  const selectionInitializedRef = useRef(false);
  const [showAllConnectClients, setShowAllConnectClients] = useState(false);
  const [connectingClients, setConnectingClients] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);

  const isNeedEngine = confirmed && bootstrap?.phase === 'need_container_cli';
  const isWslEngine = bootstrap?.runtimeEngine === 'wsl2';
  const isReady = confirmed && Boolean(bootstrap?.ready || bootstrap?.phase === 'ready');
  const isError = confirmed && bootstrap?.phase === 'error';

  // On mount, inspect current bootstrap snapshot once WITHOUT triggering download.
  // If a download/boot was already underway (e.g. reload mid-setup), attach seamlessly.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void hubFetch('/api/system/bootstrap')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { ok?: boolean; bootstrap?: RuntimeBootstrapSnapshot } | null) => {
        if (cancelled || !data?.ok || !data.bootstrap) return;
        setBootstrap(data.bootstrap);
        if (data.bootstrap.phase !== 'idle') {
          setConfirmed(true);
        }
      })
      .catch(() => null);
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Poll bootstrap status while setup is running, stopping immediately once ready
  useEffect(() => {
    if (!open || !confirmed || isReady) return;
    let cancelled = false;
    let timer: number | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const poll = async () => {
      try {
        const res = await hubFetch('/api/system/bootstrap');
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { ok?: boolean; bootstrap?: RuntimeBootstrapSnapshot };
        if (!cancelled && data.ok && data.bootstrap) {
          setBootstrap(data.bootstrap);
          if (data.bootstrap.ready || data.bootstrap.phase === 'ready') {
            stopTimer();
          }
        }
      } catch {
        // Retry next tick
      }
    };
    void poll();
    timer = window.setInterval(() => {
      void poll();
    }, 450);
    return () => {
      cancelled = true;
      stopTimer();
    };
  }, [open, confirmed, isReady]);

  // Prefetch detected host AI clients during setup and refresh when ready so the checklist is instant
  useEffect(() => {
    if (!open || !confirmed) return;
    let cancelled = false;
    void hubFetch('/api/mcp/clients')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { ok?: boolean; clients?: HostMcpClientStatus[] } | null) => {
        if (cancelled || !data?.ok || !Array.isArray(data.clients)) return;
        applyMcpClientsPayload({ clients: data.clients });
        setHostClients(data.clients);
        if (!selectionInitializedRef.current) {
          selectionInitializedRef.current = true;
          setSelectedClientIds(computeDefaultSelectedClientIds(data.clients));
        } else {
          const connectedSet = new Set(
            data.clients.filter((c) => c.connected).map((c) => c.id),
          );
          setSelectedClientIds((prev) => prev.filter((id) => !connectedSet.has(id)));
        }
      })
      .catch(() => null);
    return () => {
      cancelled = true;
    };
  }, [open, confirmed, isReady]);

  const onboardingClients = useMemo(
    () => selectOnboardingClients(hostClients),
    [hostClients],
  );
  const connectableClients = useMemo(
    () => onboardingClients.filter((c) => !c.connected),
    [onboardingClients],
  );
  const alreadyConnectedClients = useMemo(
    () => onboardingClients.filter((c) => c.connected),
    [onboardingClients],
  );
  const pendingSelectedClients = useMemo(
    () => connectableClients.filter((c) => selectedClientIds.includes(c.id)),
    [connectableClients, selectedClientIds],
  );
  const showConnectChecklist = isReady && connectableClients.length > 0;
  const visibleConnectClients = useMemo(
    () => (showAllConnectClients ? connectableClients : connectableClients.slice(0, 6)),
    [connectableClients, showAllConnectClients],
  );
  const hiddenConnectCount = Math.max(0, connectableClients.length - visibleConnectClients.length);
  const alreadyConnectedSummary = useMemo(() => {
    if (alreadyConnectedClients.length === 0) return '';
    const sep = locale === 'zh-Hans' ? '、' : ', ';
    return alreadyConnectedClients
      .map((c) => BUILTIN_AGENT_META[c.id]?.name ?? c.name)
      .join(sep);
  }, [alreadyConnectedClients, locale]);

  // Poll Apple Container .pkg installer status & auto-recheck when user returns from macOS Installer
  useEffect(() => {
    if (!open || !isNeedEngine || isWslEngine) return;
    let cancelled = false;
    const pollInstaller = async () => {
      try {
        const res = await hubFetch('/api/system/bootstrap/apple-container');
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { ok?: boolean; installer?: AppleContainerInstallSnapshot };
        if (!cancelled && data.ok && data.installer) {
          setAppleInstaller(data.installer);
          if (data.installer.phase === 'error' && data.installer.error) {
            setEngineError(data.installer.error);
          }
          if (data.installer.phase === 'opened' || data.installer.phase === 'error') {
            setEngineBusy(false);
          }
        }
      } catch {
        // Ignore transient errors
      }
    };

    const recheckBootstrap = () => {
      void hubFetch('/api/system/bootstrap/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forceRetry: true }),
      }).catch(() => null);
    };

    void pollInstaller();
    const installerTimer = window.setInterval(() => void pollInstaller(), 500);
    const recheckTimer = window.setInterval(() => {
      if (appleInstaller?.phase === 'opened') {
        recheckBootstrap();
      }
    }, 2800);
    const onFocus = () => {
      if (appleInstaller?.phase === 'opened') {
        recheckBootstrap();
      }
    };
    window.addEventListener('focus', onFocus);

    return () => {
      cancelled = true;
      window.clearInterval(installerTimer);
      window.clearInterval(recheckTimer);
      window.removeEventListener('focus', onFocus);
    };
  }, [open, isNeedEngine, isWslEngine, appleInstaller?.phase]);

  const handleChangeWorkspace = useCallback(async () => {
    setWsError(null);
    if (window.hi0Native?.pickFolder) {
      try {
        const picked = await window.hi0Native.pickFolder();
        if (picked) {
          setChosenDir(picked);
          setDraftDir(picked);
        }
      } catch {
        // User cancelled picker
      }
      return;
    }
    setDraftDir(chosenDir);
    setEditingDir(true);
  }, [chosenDir]);

  const triggerBootstrapStart = useCallback(async () => {
    setEngineError(null);
    const res = await hubFetch('/api/system/bootstrap/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forceRetry: true }),
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as {
      ok?: boolean;
      bootstrap?: RuntimeBootstrapSnapshot;
    };
    if (data.ok && data.bootstrap) {
      setBootstrap(data.bootstrap);
    }
  }, []);

  // Poll Windows WSL 2 streaming/parallel MSI installer status
  useEffect(() => {
    if (!open || !isNeedEngine || !isWslEngine) return;
    let cancelled = false;
    const pollWsl = async () => {
      try {
        const res = await hubFetch('/api/system/bootstrap/wsl');
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { ok?: boolean; installer?: WslInstallSnapshot };
        if (cancelled || !data.ok || !data.installer) return;
        setWslInstaller(data.installer);
        if (data.installer.phase === 'error') {
          setEngineError(data.installer.error || t('onboarding.os.sError'));
          setEngineBusy(false);
        } else if (data.installer.phase === 'needs_reboot') {
          setWslNeedsReboot(true);
          setEngineBusy(false);
        } else if (data.installer.phase === 'done') {
          setEngineBusy(false);
          if (!wslDoneHandledRef.current) {
            wslDoneHandledRef.current = true;
            void triggerBootstrapStart();
          }
        }
      } catch {
        // Ignore transient errors
      }
    };
    void pollWsl();
    const timer = window.setInterval(() => void pollWsl(), 450);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, isNeedEngine, isWslEngine, t, triggerBootstrapStart]);

  const handleStartConfirm = useCallback(async () => {
    if (startingAction) return;
    setStartingAction(true);
    setWsError(null);
    try {
      const targetDir = (editingDir ? draftDir : chosenDir).trim();
      if (!spaceInitialized || (targetDir && targetDir !== workspaceDir)) {
        const res = await selectSpaceDir(targetDir);
        if (!res.ok) {
          setWsError(res.error || t('onboarding.os.sError'));
          setStartingAction(false);
          return;
        }
        const resolvedDir = res.spaceDir || targetDir;
        setChosenDir(resolvedDir);
        setDraftDir(resolvedDir);
        setEditingDir(false);
        onSpaceInitialized(resolvedDir);
      }
      setConfirmed(true);
      await triggerBootstrapStart();
    } catch {
      setWsError(t('onboarding.os.sError'));
    } finally {
      setStartingAction(false);
    }
  }, [
    chosenDir,
    draftDir,
    editingDir,
    onSpaceInitialized,
    spaceInitialized,
    startingAction,
    t,
    triggerBootstrapStart,
    workspaceDir,
  ]);

  const handleInstallEngine = useCallback(async () => {
    setEngineBusy(true);
    setEngineError(null);
    try {
      if (isWslEngine) {
        wslDoneHandledRef.current = false;
        const res = await hubFetch('/api/system/bootstrap/install-wsl', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ async: true }),
        });
        const data = (await res.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          installer?: WslInstallSnapshot;
          needsReboot?: boolean;
          error?: string;
          output?: string;
        };
        if (data.ok && data.installer) {
          setWslInstaller(data.installer);
          if (data.installer.phase === 'needs_reboot') {
            setWslNeedsReboot(true);
            setEngineBusy(false);
          } else if (data.installer.phase === 'done') {
            wslDoneHandledRef.current = true;
            setEngineBusy(false);
            await triggerBootstrapStart();
          } else if (data.installer.phase === 'error') {
            setEngineError(data.installer.error || t('onboarding.os.sError'));
            setEngineBusy(false);
          }
        } else if (data.needsReboot) {
          setWslNeedsReboot(true);
          setEngineBusy(false);
        } else if (data.ok) {
          setEngineBusy(false);
          await triggerBootstrapStart();
        } else {
          setEngineError(data.error || data.output || t('onboarding.os.sError'));
          setEngineBusy(false);
        }
      } else {
        const res = await hubFetch('/api/system/bootstrap/install-apple-container', { method: 'POST' });
        const data = (await res.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          installer?: AppleContainerInstallSnapshot;
          error?: string;
        };
        if (data.ok && data.installer) {
          setAppleInstaller(data.installer);
          if (data.installer.phase === 'opened' || data.installer.phase === 'error') {
            setEngineBusy(false);
          }
        } else {
          setEngineError(data.error || t('onboarding.os.sError'));
          setEngineBusy(false);
        }
      }
    } catch {
      setEngineError(t('onboarding.os.sError'));
      setEngineBusy(false);
    }
  }, [isWslEngine, t, triggerBootstrapStart]);

  const downloadPct = useMemo(
    () => resolveDownloadPercent(bootstrap, confirmed),
    [bootstrap, confirmed],
  );
  const waveRatio = useMemo(() => resolveWaveStepRatio(bootstrap, confirmed), [bootstrap, confirmed]);
  const waveTarget = isReady ? 1.07 : confirmed ? Math.max(0.04, waveRatio) : 0;

  // Map real backend bootstrap phase into the 4 strictly progressive rows
  const phase = bootstrap?.phase ?? 'idle';
  const errCode = phase === 'error' ? (bootstrap?.errorCode ?? null) : null;
  const errRowIndex: 0 | 1 | 2 | 3 | null =
    phase !== 'error'
      ? null
      : errCode === 'VM_START_FAILED' || bootstrap?.imagePresent === true
        ? 3
        : errCode === 'CHECKSUM_MISMATCH' || errCode === 'IMPORT_FAILED'
          ? 2
          : errCode === 'MANIFEST_FETCH_FAILED' || errCode === 'DOWNLOAD_FAILED'
            ? 1
            : 0;

  const row0State: 'active' | 'warn' | 'error' | 'done' =
    isReady ||
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'importing' ||
    phase === 'starting_vm' ||
    (errRowIndex !== null && errRowIndex > 0)
      ? 'done'
      : phase === 'need_container_cli'
        ? 'warn'
        : errRowIndex === 0
          ? 'error'
          : 'active';

  const row1Visible = confirmed && row0State === 'done';
  const row1State: 'active' | 'error' | 'done' =
    isReady ||
    phase === 'verifying' ||
    phase === 'importing' ||
    phase === 'starting_vm' ||
    (errRowIndex !== null && errRowIndex > 1)
      ? 'done'
      : errRowIndex === 1
        ? 'error'
        : 'active';

  const row2Visible = confirmed && row1Visible && row1State === 'done';
  const row2State: 'active' | 'error' | 'done' =
    isReady || phase === 'starting_vm' || (errRowIndex !== null && errRowIndex > 2)
      ? 'done'
      : errRowIndex === 2
        ? 'error'
        : 'active';

  const row3Visible = confirmed && row2Visible && row2State === 'done';
  const row3State: 'active' | 'error' | 'done' = isReady
    ? 'done'
    : errRowIndex === 3
      ? 'error'
      : 'active';

  const activeEngineSnap = isWslEngine ? wslInstaller : appleInstaller;
  const activeEngineSpeed = formatSpeed(activeEngineSnap?.speedBps ?? 0);
  const row0Sub =
    row0State === 'warn'
      ? activeEngineSnap?.phase === 'downloading'
        ? activeEngineSpeed
          ? `${Math.round(activeEngineSnap.percent)}% · ${activeEngineSpeed}`
          : `${Math.round(activeEngineSnap.percent)}%`
        : activeEngineSnap?.phase === 'verifying'
          ? t('onboarding.os.subVerifying')
          : t('onboarding.os.subNeedInstall')
      : row0State === 'active'
        ? t('onboarding.os.subChecking')
        : '';

  const downloadSpeed = formatSpeed(bootstrap?.speedBps ?? 0);
  const row1Sub =
    row1State === 'active'
      ? downloadPct !== null
        ? downloadSpeed
          ? `${downloadPct}% · ${downloadSpeed}`
          : `${downloadPct}%`
        : downloadSpeed
      : '';

  const phaseHeaderLabel =
    phase === 'need_container_cli'
      ? t('onboarding.os.subNeedInstall')
      : phase === 'checking' || phase === 'starting_engine'
        ? t('onboarding.os.subChecking')
        : phase === 'downloading'
          ? t('onboarding.os.taskDownload')
          : phase === 'verifying'
            ? t('onboarding.os.subVerifying')
            : phase === 'importing'
              ? t('onboarding.os.subImporting')
              : phase === 'starting_vm'
                ? t('onboarding.os.subBooting')
                : '';

  const row2Sub =
    row2State === 'active'
      ? phase === 'importing'
        ? t('onboarding.os.subImporting')
        : t('onboarding.os.subVerifying')
      : '';

  const row3Sub = row3State === 'active' ? t('onboarding.os.subBooting') : '';

  const currentLocaleObj = SUPPORTED_LOCALES.find((l) => l.id === locale) ?? SUPPORTED_LOCALES[0];

  const headingText = !confirmed
    ? t('onboarding.os.hIdle')
    : isReady
      ? t('onboarding.os.hDone')
      : isNeedEngine
        ? t('onboarding.os.hNeedEngine')
        : isError
          ? t('onboarding.os.hError')
          : t('onboarding.os.hRun');

  const subtitleText = !confirmed
    ? t('onboarding.os.sIdle')
    : isReady
      ? showConnectChecklist
        ? t('onboarding.os.sDoneConnect')
        : t('onboarding.os.sDone')
      : isNeedEngine
        ? t('onboarding.os.sNeedEngine')
        : isError
          ? t('onboarding.os.sError')
          : t('onboarding.os.sRun');

  const appleBtnText =
    appleInstaller?.phase === 'downloading'
      ? `${t('onboarding.os.appleInstalling')} ${Math.round(appleInstaller.percent)}%`
      : appleInstaller?.phase === 'verifying'
        ? t('onboarding.os.subVerifying')
        : engineBusy
          ? t('onboarding.os.appleInstalling')
          : t('onboarding.os.appleBtn');

  const wslBtnText =
    wslInstaller?.phase === 'downloading'
      ? `${t('onboarding.os.wslInstalling')} ${Math.round(wslInstaller.percent)}%`
      : wslInstaller?.phase === 'verifying'
        ? t('onboarding.os.subVerifying')
        : wslInstaller?.phase === 'installing' || engineBusy
          ? t('onboarding.os.wslInstalling')
          : t('onboarding.os.wslBtn');

  const engineDescText = isWslEngine
    ? wslNeedsReboot
      ? t('onboarding.os.wslReboot')
      : t('onboarding.os.wslDesc')
    : appleInstaller?.phase === 'opened'
      ? t('onboarding.os.appleOpened')
      : t('onboarding.os.appleDesc');

  useEffect(() => {
    if (!open) {
      setExiting(false);
      setConnectingClients(false);
      setConnectError(null);
      setShowAllConnectClients(false);
      selectionInitializedRef.current = false;
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    }
    return () => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [open]);

  const handleEnterDesktop = useCallback(() => {
    if (exiting) return;
    setExiting(true);
    const delayMs = reducedMotion ? 120 : 480;
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      onComplete();
    }, delayMs);
  }, [exiting, onComplete, reducedMotion]);

  const toggleClientSelection = useCallback((id: BuiltinClientId) => {
    setConnectError(null);
    setSelectedClientIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }, []);

  const handleReadyContinue = useCallback(async () => {
    if (exiting || connectingClients) return;
    if (pendingSelectedClients.length === 0) {
      handleEnterDesktop();
      return;
    }
    setConnectingClients(true);
    setConnectError(null);
    const failedNames: string[] = [];
    const succeededIds = new Set<BuiltinClientId>();
    let latestClients: HostMcpClientStatus[] | null = null;
    try {
      // Install sequentially to avoid concurrent writes to shared ~/.agents/skills/hi0-computer
      for (const client of pendingSelectedClients) {
        const displayName = BUILTIN_AGENT_META[client.id]?.name ?? client.name;
        try {
          const res = await hubFetch(`/api/mcp/clients/${encodeURIComponent(client.id)}/install`, {
            method: 'POST',
          });
          const data = (await res.json().catch(() => ({ ok: false }))) as {
            ok?: boolean;
            clients?: HostMcpClientStatus[];
          };
          if (res.ok && data.ok) {
            succeededIds.add(client.id);
            if (Array.isArray(data.clients)) {
              latestClients = data.clients;
            }
          } else {
            failedNames.push(displayName);
          }
        } catch {
          failedNames.push(displayName);
        }
      }

      if (latestClients) {
        applyMcpClientsPayload({ clients: latestClients });
        setHostClients(latestClients);
      } else if (succeededIds.size > 0) {
        setHostClients((prev) =>
          prev.map((c) => (succeededIds.has(c.id) ? { ...c, connected: true } : c)),
        );
      }
      if (succeededIds.size > 0) {
        setSelectedClientIds((prev) => prev.filter((id) => !succeededIds.has(id)));
        onAgentChanged?.();
      }
      if (failedNames.length > 0) {
        setConnectError(t('onboarding.os.connectError', { names: failedNames.join(', ') }));
        return;
      }
      handleEnterDesktop();
    } finally {
      setConnectingClients(false);
    }
  }, [
    connectingClients,
    exiting,
    handleEnterDesktop,
    onAgentChanged,
    pendingSelectedClients,
    t,
  ]);

  if (!open) return null;

  return (
    <div
      className="hi0-os-ob"
      data-exiting={exiting ? 'true' : undefined}
      role="dialog"
      aria-modal="true"
      aria-label={headingText}
    >
      {/* Top native shell drag strip (clears macOS traffic lights / Windows caption controls) */}
      <div
        className="hi0-os-ob__drag-strip"
        aria-hidden="true"
        onMouseDown={(ev) => {
          if (ev.button !== 0) return;
          window.hi0Native?.startWindowDrag?.();
        }}
        onDoubleClick={() => {
          window.hi0Native?.toggleWindowZoom?.();
        }}
      />

      {/* Top Bar: Pure Brand Mark + EN/ZH Autonym Picker */}
      <header
        className="hi0-os-ob__top"
        onMouseDown={(ev) => {
          if (ev.button !== 0) return;
          const target = ev.target as HTMLElement | null;
          if (target?.closest('button, a, input, [role="listbox"], .hi0-os-ob__lang-wrap')) return;
          window.hi0Native?.startWindowDrag?.();
        }}
        onDoubleClick={(ev) => {
          const target = ev.target as HTMLElement | null;
          if (target?.closest('button, a, input, [role="listbox"], .hi0-os-ob__lang-wrap')) return;
          window.hi0Native?.toggleWindowZoom?.();
        }}
      >
        <div className="hi0-os-ob__mark" aria-label="Hi0 Computer">
          <Hi0Wordmark aria-label="Hi0 Computer" />
        </div>

        <div className="hi0-os-ob__lang-wrap" ref={langWrapRef}>
          <button
            type="button"
            className="hi0-os-ob__lang-btn"
            aria-label={t('onboarding.os.langAria')}
            aria-haspopup="listbox"
            aria-expanded={langMenuOpen}
            onClick={() => setLangMenuOpen((v) => !v)}
          >
            <Globe size={15} strokeWidth={1.8} aria-hidden="true" />
            <span>{currentLocaleObj.autonym}</span>
            <ChevronDown size={13} strokeWidth={1.8} style={{ opacity: 0.6 }} aria-hidden="true" />
          </button>

          {langMenuOpen ? (
            <div className="hi0-os-ob__lang-menu" role="listbox" aria-label={t('onboarding.os.langAria')}>
              {SUPPORTED_LOCALES.map((opt) => {
                const selected = opt.id === locale;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="hi0-os-ob__lang-opt"
                    data-selected={selected}
                    onClick={() => {
                      void setLocale(opt.id, { persist: true });
                      setLangMenuOpen(false);
                    }}
                  >
                    <span>{opt.autonym}</span>
                    {selected ? <Check size={13} strokeWidth={2.2} style={{ opacity: 0.78 }} /> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      </header>

      {/* Center Stage */}
      <main className="hi0-os-ob__center">
        <h1 className="hi0-os-ob__title">{headingText}</h1>
        <p className="hi0-os-ob__subtitle">{subtitleText}</p>

        {/* Unified WebGL Liquid Wave Progress Vessel — retires cleanly when ready-state AI app picker appears */}
        <div
          className="hi0-os-ob__mount"
          data-shown={confirmed}
          data-connect-mode={showConnectChecklist || undefined}
        >
          <div className="hi0-os-ob__mount-inner">
            {!showConnectChecklist ? (
              <div className="hi0-os-ob__card">
                {confirmed ? (
                  <WaveBackgroundCanvas
                    targetProgress={waveTarget}
                    energyMode={isReady ? 'done' : isNeedEngine || isError ? 'paused' : 'running'}
                    isDark={isDark}
                    reducedMotion={reducedMotion}
                  />
                ) : null}

                <div className="hi0-os-ob__content">
                  <div className="hi0-os-ob__header">
                    <span className="hi0-os-ob__card-title">{t('onboarding.os.cardTitle')}</span>
                    <div className="hi0-os-ob__header-right">
                      {isReady ? (
                        <Badge size="sm" tone="success">
                          {t('onboarding.os.doneBadge')}
                        </Badge>
                      ) : downloadPct !== null ? (
                        <span className="hi0-os-ob__pct">{downloadPct}%</span>
                      ) : phaseHeaderLabel ? (
                        <span className="hi0-os-ob__phase-label">{phaseHeaderLabel}</span>
                      ) : null}
                    </div>
                  </div>

                  <div className="hi0-os-ob__list">
                    {/* Row 0: Runtime component check (+ inline single-button Apple Container / WSL 2) */}
                    <div className="hi0-os-ob__row" data-visible={confirmed} data-state={row0State}>
                      <div className="hi0-os-ob__row-inner">
                        <div className="hi0-os-ob__row-main">
                          <span className="hi0-os-ob__glyph">
                            {row0State === 'done' ? (
                              <CheckBadge />
                            ) : row0State === 'warn' ? (
                              <span className="hi0-os-ob__warn-dot" aria-hidden="true">!</span>
                            ) : row0State === 'error' ? (
                              <span className="hi0-os-ob__err-dot" aria-hidden="true">!</span>
                            ) : (
                              <SpinnerIcon />
                            )}
                          </span>
                          <span className="hi0-os-ob__row-label">{t('onboarding.os.taskCheck')}</span>
                          <span className="hi0-os-ob__row-sub">{row0Sub}</span>
                        </div>

                        <div className="hi0-os-ob__inline-wrap" data-open={isNeedEngine}>
                          <div className="hi0-os-ob__inline-inner">
                            <div className="hi0-os-ob__inline-box">
                              <p className="hi0-os-ob__inline-desc">
                                {engineError ? engineError : engineDescText}
                              </p>
                              <div className="hi0-os-ob__inline-actions">
                                {appleInstaller?.phase === 'opened' || wslNeedsReboot ? (
                                  <button
                                    type="button"
                                    className="hi0-os-ob__sm-btn"
                                    onClick={() => void triggerBootstrapStart()}
                                  >
                                    {t('onboarding.os.engineRecheck')}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="hi0-os-ob__sm-btn"
                                    disabled={
                                      engineBusy ||
                                      appleInstaller?.phase === 'downloading' ||
                                      appleInstaller?.phase === 'verifying' ||
                                      wslInstaller?.phase === 'downloading' ||
                                      wslInstaller?.phase === 'verifying' ||
                                      wslInstaller?.phase === 'installing'
                                    }
                                    onClick={() => void handleInstallEngine()}
                                  >
                                    {isWslEngine ? wslBtnText : appleBtnText}
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Row 1: Download desktop environment */}
                    <div className="hi0-os-ob__row" data-visible={row1Visible} data-state={row1State}>
                      <div className="hi0-os-ob__row-inner">
                        <div className="hi0-os-ob__row-main">
                          <span className="hi0-os-ob__glyph">
                            {row1State === 'done' ? (
                              <CheckBadge />
                            ) : row1State === 'error' ? (
                              <span className="hi0-os-ob__err-dot" aria-hidden="true">!</span>
                            ) : (
                              <SpinnerIcon />
                            )}
                          </span>
                          <span className="hi0-os-ob__row-label">{t('onboarding.os.taskDownload')}</span>
                          <span className="hi0-os-ob__row-sub">{row1Sub}</span>
                        </div>
                      </div>
                    </div>

                    {/* Row 2: Verify integrity & import */}
                    <div className="hi0-os-ob__row" data-visible={row2Visible} data-state={row2State}>
                      <div className="hi0-os-ob__row-inner">
                        <div className="hi0-os-ob__row-main">
                          <span className="hi0-os-ob__glyph">
                            {row2State === 'done' ? (
                              <CheckBadge />
                            ) : row2State === 'error' ? (
                              <span className="hi0-os-ob__err-dot" aria-hidden="true">!</span>
                            ) : (
                              <SpinnerIcon />
                            )}
                          </span>
                          <span className="hi0-os-ob__row-label">{t('onboarding.os.taskVerify')}</span>
                          <span className="hi0-os-ob__row-sub">{row2Sub}</span>
                        </div>
                      </div>
                    </div>

                    {/* Row 3: Start desktop */}
                    <div className="hi0-os-ob__row" data-visible={row3Visible} data-state={row3State}>
                      <div className="hi0-os-ob__row-inner">
                        <div className="hi0-os-ob__row-main">
                          <span className="hi0-os-ob__glyph">
                            {row3State === 'done' ? (
                              <CheckBadge />
                            ) : row3State === 'error' ? (
                              <span className="hi0-os-ob__err-dot" aria-hidden="true">!</span>
                            ) : (
                              <SpinnerIcon />
                            )}
                          </span>
                          <span className="hi0-os-ob__row-label">{t('onboarding.os.taskBoot')}</span>
                          <span className="hi0-os-ob__row-sub">{row3Sub}</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  {isError && bootstrap?.error ? (
                    <div className="hi0-os-ob__error-bar" role="alert">
                      {bootstrap.error}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : (
              <section
                className="hi0-os-ob__connect-card"
                aria-label={t('onboarding.os.connectTitle')}
              >
                <div className="hi0-os-ob__connect-head">
                  <span className="hi0-os-ob__card-title">{t('onboarding.os.connectTitle')}</span>
                  {pendingSelectedClients.length > 0 ? (
                    <Badge size="sm" tone="info">
                      {t('onboarding.os.connectSelectedCount', {
                        count: pendingSelectedClients.length,
                      })}
                    </Badge>
                  ) : null}
                </div>
                <div className="hi0-os-ob__connect-body">
                  <div
                    className="hi0-os-ob__orb-grid"
                    data-dense={visibleConnectClients.length > 5 || undefined}
                  >
                    {visibleConnectClients.map((client) => {
                      const meta = BUILTIN_AGENT_META[client.id];
                      const displayName = meta?.name ?? client.name;
                      const isChecked = selectedClientIds.includes(client.id);
                      const statusTone = client.needsUpgrade
                        ? 'warn'
                        : isChecked
                          ? 'selected'
                          : 'idle';
                      const statusLabel = client.needsUpgrade
                        ? t('onboarding.os.connectStatusUpgrade')
                        : isChecked
                          ? t('onboarding.os.connectStatusSelected')
                          : t('onboarding.os.connectStatusAvailable');
                      return (
                        <button
                          key={client.id}
                          type="button"
                          role="checkbox"
                          aria-checked={isChecked}
                          disabled={connectingClients}
                          className="hi0-os-ob__orb-tile"
                          data-selected={isChecked || undefined}
                          data-upgrade={client.needsUpgrade ? 'true' : undefined}
                          onClick={() => toggleClientSelection(client.id)}
                        >
                          <span
                            className={`hi0-os-ob__orb ${meta?.avClass ?? 'hi0-ob-av-light'}`}
                            aria-hidden="true"
                          >
                            {meta ? (
                              <img
                                src={meta.iconUrl}
                                alt=""
                                className={
                                  meta.invertIcon
                                    ? 'hi0-os-ob__orb-icon hi0-os-ob__orb-icon--invert'
                                    : 'hi0-os-ob__orb-icon'
                                }
                              />
                            ) : null}
                            <span className="hi0-os-ob__orb-check">
                              <Check size={12} strokeWidth={3} />
                            </span>
                          </span>
                          <span className="hi0-os-ob__orb-name">{displayName}</span>
                          <span className="hi0-os-ob__orb-status" data-tone={statusTone}>
                            {statusLabel}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  {hiddenConnectCount > 0 ? (
                    <button
                      type="button"
                      className="hi0-os-ob__orb-more"
                      onClick={() => setShowAllConnectClients(true)}
                    >
                      {t('onboarding.os.connectMore', { count: hiddenConnectCount })}
                    </button>
                  ) : null}
                  {connectError ? (
                    <div className="hi0-os-ob__connect-err" role="alert">
                      {connectError}
                    </div>
                  ) : null}
                </div>
                {alreadyConnectedSummary ? (
                  <div className="hi0-os-ob__connect-footer">
                    <div className="hi0-os-ob__connected-note">
                      <Check size={13} strokeWidth={2.4} aria-hidden="true" />
                      <span>
                        {t('onboarding.os.connectConnectedSummary', {
                          names: alreadyConnectedSummary,
                        })}
                      </span>
                    </div>
                  </div>
                ) : null}
              </section>
            )}
          </div>
        </div>
      </main>

      {/* Bottom Anchored Primary Action + Quiet Secondary Line */}
      <footer className="hi0-os-ob__bottom">
        <button
          type="button"
          className="hi0-os-ob__cta"
          data-hidden={confirmed && !isReady && !isError}
          disabled={startingAction || exiting || connectingClients}
          onClick={() => {
            if (isReady) {
              void handleReadyContinue();
            } else if (isError) {
              void triggerBootstrapStart();
            } else {
              void handleStartConfirm();
            }
          }}
        >
          {isReady
            ? connectingClients
              ? t('onboarding.os.ctaConnecting')
              : pendingSelectedClients.length > 0
                ? t('onboarding.os.ctaConnectEnter')
                : t('onboarding.os.ctaEnter')
            : isError
              ? t('onboarding.os.ctaRetry')
              : t('onboarding.os.ctaStart')}
        </button>

        {showConnectChecklist && pendingSelectedClients.length > 0 ? (
          <div className="hi0-os-ob__skip-wrap">
            <button
              type="button"
              className="hi0-os-ob__skip-btn"
              disabled={connectingClients || exiting}
              onClick={handleEnterDesktop}
            >
              {t('onboarding.os.ctaSkipConnect')}
            </button>
          </div>
        ) : (
          <div className="hi0-os-ob__ws" data-hidden={confirmed}>
          {editingDir ? (
            <div className="hi0-os-ob__ws-edit">
              <input
                type="text"
                className="hi0-os-ob__ws-input"
                aria-label={t('onboarding.os.wsPrefix')}
                value={draftDir}
                onChange={(ev) => setDraftDir(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter') {
                    setChosenDir(draftDir.trim() || chosenDir);
                    setEditingDir(false);
                  } else if (ev.key === 'Escape') {
                    setEditingDir(false);
                  }
                }}
                autoFocus
              />
              <button
                type="button"
                className="hi0-os-ob__ws-link"
                onClick={() => {
                  setChosenDir(draftDir.trim() || chosenDir);
                  setEditingDir(false);
                }}
              >
                {t('common.save')}
              </button>
            </div>
          ) : (
            <>
              <span>{t('onboarding.os.wsPrefix')}</span>
              <code>{formatDisplayPath(chosenDir)}</code>
              <span>·</span>
              <button
                type="button"
                className="hi0-os-ob__ws-link"
                onClick={() => void handleChangeWorkspace()}
              >
                {t('onboarding.os.wsChange')}
              </button>
            </>
          )}
          {wsError ? <div className="hi0-os-ob__ws-err">{wsError}</div> : null}
        </div>
        )}
      </footer>
    </div>
  );
}
