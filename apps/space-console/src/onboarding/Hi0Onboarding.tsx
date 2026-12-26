import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import {
  ArrowLeft,
  ArrowRight,
  Bug,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  Globe,
  KeyRound,
  LoaderCircle,
  Mic,
  MicOff,
  PlugZap,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  buildPrefilledIssueUrl,
  formatSetupErrorDiagnostics,
  resolvePlatformLogPath,
  type DoctorReport,
} from '../settings/diagnostics-helpers';
import { selectSpaceDir } from '../settings/space-types';
import { Hi0Wordmark } from '../components/Hi0BootLogo';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { SUPPORTED_LOCALES, useI18n, type LocaleId, type MessageKey } from '../i18n';
import { useKeyedCopyFeedback } from '../lib/clipboard';
import { formatUserError } from '../lib/error-format';
import { ESCAPE_LAYER_PRIORITY, hasHigherEscapeLayer, useEscapeLayer } from '../lib/escape-stack';
import { hubFetch } from '../lib/hub-auth';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';
import { formatWslRowSub, useWslInstaller } from '../lib/use-wsl-installer';
import {
  fetchManagedProviderModels,
  refreshManagedProviders,
  refreshManagedStatus,
} from '../managed-agent/useManagedAgent';
import {
  applyMcpClientsPayload,
  refreshMcpClients,
  useMcpClientsLease,
  type McpOsUser,
} from '../stores/mcp-clients-store';
import {
  Badge,
  Button,
  ChromeButton,
  Input,
  OverlayDialog,
  PasswordField,
  Select,
  useLiveAnnouncer,
} from '../ui';
import {
  BUILTIN_AGENT_META,
  isBuiltinClientConfigured,
  resolveBuiltinClientState,
  resolveBuiltinClientStatus,
  selectDetectedBuiltinClients,
  type BuiltinClientId,
  type HostMcpClientStatus,
} from './ai-agents';
import {
  awaitAgentChangedRefresh,
  computeOnboardingErrorVisibility,
  requestBootstrapStart,
  runOnboardingPrewarm,
  shouldClearBootstrapStartError,
  type BootstrapStartResult,
  type RuntimeBootstrapSnapshot,
} from './bootstrap-start';
import { saveOnboardingGeminiKey } from './gemini-key-save';
import { resolveGeminiModelFromDiscovered } from './gemini-model-resolver';
import { canStartDirectWake, isAct0EngineCheckPending } from './voice-bootstrap-state';
import { OnboardingByokBrainForm, type SavedBrainSummary } from './OnboardingByokBrainForm';
import { OnboardingModelSystemStep } from './OnboardingModelSystemStep';
import '../settings/agent-models.css';
import './onboarding.css';

export type ThemePreference = 'light' | 'dark' | 'system';

export type OnboardingSetupStep =
  | 'login'
  | 'gemini-guide'
  | 'choose'
  | 'byo-agent'
  | 'byo-agent-handoff'
  | 'byok-brain'
  | 'byok-models'
  | 'byok-voice';

interface AppleContainerInstallSnapshot {
  phase: 'idle' | 'downloading' | 'verifying' | 'opened' | 'error';
  percent: number;
  speedBps: number;
  error: string | null;
}

export interface Hi0OnboardingProps {
  open: boolean;
  workspaceDir: string;
  defaultSpaceDir?: string | null;
  spaceInitialized: boolean;
  reconfigureMode?: boolean;
  initialStep?: OnboardingSetupStep;
  stepSeq?: number;
  onSpaceInitialized: (spaceDir: string) => void;
  onAgentChanged?: () => Promise<unknown> | void;
  onComplete: () => void;
  onPrepareVoiceBootstrap?: (opts?: { silent?: boolean }) => void;
  onCancelVoiceBootstrapPrep?: () => void;
  onStartVoiceBootstrap?: (opts: { runtimeReady: boolean; silent?: boolean }) => void;
  onStartVoiceSession?: () => void;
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

type OnboardingQuickProviderId = 'gemini' | 'openai' | 'anthropic' | 'openrouter';

interface OnboardingQuickProviderMeta {
  readonly id: OnboardingQuickProviderId;
  readonly name: string;
  readonly placeholder: string;
  readonly keyUrl: string;
  readonly supportsLiveVoice: boolean;
}

export const ONBOARDING_QUICK_PROVIDERS: readonly OnboardingQuickProviderMeta[] = [
  {
    id: 'gemini',
    name: 'Gemini',
    placeholder: 'AIzaSy…',
    keyUrl: 'https://aistudio.google.com/apikey',
    supportsLiveVoice: true,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    placeholder: 'sk-…',
    keyUrl: 'https://platform.openai.com/api-keys',
    supportsLiveVoice: false,
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    placeholder: 'sk-ant-…',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    supportsLiveVoice: false,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    placeholder: 'sk-or-v1-…',
    keyUrl: 'https://openrouter.ai/keys',
    supportsLiveVoice: false,
  },
];

interface ManagedStatusProbe {
  configured: boolean;
  geminiConfigured: boolean;
  activeProviderLabel: string;
  activeModelLabel: string;
}

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  gemini: 'Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter',
  deepseek: 'DeepSeek',
  qwen: 'Qwen',
  moonshot: 'Moonshot',
  zai: 'Z.AI',
  codex: 'Codex',
  grok: 'Grok',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  gateway: 'Gateway',
  custom: 'Custom',
};

function openOnboardingExternalUrl(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  window.open(url, '_blank', 'noopener,noreferrer');
}

const ONBOARDING_PRECHECK_CLIENT_IDS = new Set<BuiltinClientId>([
  'antigravity',
  'codex',
  'claude-desktop',
]);

export function selectOnboardingClients(
  clients: readonly HostMcpClientStatus[],
): HostMcpClientStatus[] {
  return selectDetectedBuiltinClients(clients);
}

export function computeDefaultSelectedClientIds(
  clients: readonly HostMcpClientStatus[],
): BuiltinClientId[] {
  return selectOnboardingClients(clients)
    .filter(
      (c) =>
        !isBuiltinClientConfigured(c) &&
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

export interface OnboardingEngineState {
  runtimeEngine: 'apple-container' | 'wsl2' | 'docker' | 'podman' | null;
  isAppleEngine: boolean;
  isWslEngine: boolean;
  isLinuxEngine: boolean;
}

export function resolveOnboardingEngineState(
  bootstrap: Pick<RuntimeBootstrapSnapshot, 'runtimeEngine' | 'hostPlatform'> | null,
): OnboardingEngineState {
  const runtimeEngine =
    bootstrap?.runtimeEngine ??
    (bootstrap?.hostPlatform === 'win32'
      ? 'wsl2'
      : bootstrap?.hostPlatform === 'darwin'
        ? 'apple-container'
        : bootstrap?.hostPlatform
          ? 'docker'
          : null);
  return {
    runtimeEngine,
    isAppleEngine: runtimeEngine === 'apple-container',
    isWslEngine: runtimeEngine === 'wsl2',
    isLinuxEngine: runtimeEngine === 'docker' || runtimeEngine === 'podman',
  };
}

export function resolveEngineDescKey(
  engineState: OnboardingEngineState,
  opts: {
    wslNeedsReboot?: boolean;
    appleInstallerPhase?: AppleContainerInstallSnapshot['phase'];
  } = {},
): MessageKey {
  if (engineState.isWslEngine) {
    return opts.wslNeedsReboot ? 'onboarding.os.wslReboot' : 'onboarding.os.wslDesc';
  }
  if (engineState.isLinuxEngine) {
    return engineState.runtimeEngine === 'podman'
      ? 'onboarding.os.linuxPodmanDesc'
      : 'onboarding.os.linuxDockerDesc';
  }
  if (engineState.isAppleEngine) {
    return opts.appleInstallerPhase === 'opened'
      ? 'onboarding.os.appleOpened'
      : 'onboarding.os.appleDesc';
  }
  return 'onboarding.os.linuxDockerDesc';
}

export function shouldShowEngineRecheckAction(
  engineState: OnboardingEngineState,
  opts: {
    wslNeedsReboot?: boolean;
    appleInstallerPhase?: AppleContainerInstallSnapshot['phase'];
  } = {},
): boolean {
  return (
    engineState.isLinuxEngine ||
    (!engineState.isAppleEngine && !engineState.isWslEngine) ||
    opts.appleInstallerPhase === 'opened' ||
    Boolean(opts.wslNeedsReboot)
  );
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

function GoogleAuthMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09Z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23Z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84Z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53Z"
      />
    </svg>
  );
}

function GithubAuthMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .5A11.5 11.5 0 0 0 .5 12.3c0 5.23 3.3 9.66 7.88 11.23.58.11.79-.26.79-.57v-2.18c-3.2.71-3.88-1.42-3.88-1.42-.52-1.37-1.28-1.73-1.28-1.73-1.05-.73.08-.72.08-.72 1.16.08 1.77 1.22 1.77 1.22 1.03 1.81 2.7 1.29 3.36.98.1-.77.4-1.29.73-1.58-2.55-.3-5.24-1.31-5.24-5.84 0-1.29.45-2.35 1.19-3.18-.12-.3-.52-1.51.11-3.14 0 0 .97-.32 3.18 1.21a10.76 10.76 0 0 1 5.8 0c2.2-1.53 3.17-1.21 3.17-1.21.63 1.63.24 2.84.12 3.14.74.83 1.18 1.89 1.18 3.18 0 4.54-2.69 5.54-5.25 5.83.41.37.78 1.09.78 2.21v3.27c0 .31.21.69.8.57A11.51 11.51 0 0 0 23.5 12.3 11.5 11.5 0 0 0 12 .5Z" />
    </svg>
  );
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

    let cachedWidth = 0;
    let cachedHeight = 0;
    let cachedDpr = Math.min(2, window.devicePixelRatio || 1);

    const syncCachedDimensions = () => {
      const parent = canvas.parentElement;
      const rect = parent?.getBoundingClientRect();
      if (rect && rect.width > 1 && rect.height > 1) {
        cachedWidth = rect.width;
        cachedHeight = rect.height;
      } else {
        cachedWidth = 0;
        cachedHeight = 0;
      }
      cachedDpr = Math.min(2, window.devicePixelRatio || 1);
    };
    syncCachedDimensions();

    const paintFrame = (
      timeVal: number,
      progVal: number,
      lagVal: number,
      velVal: number,
      energyVal: number,
      darkVal: boolean,
    ) => {
      if (cachedWidth <= 1 || cachedHeight <= 1) return;
      const tw = Math.round(cachedWidth * cachedDpr);
      const th = Math.round(cachedHeight * cachedDpr);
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

    const isDocumentHidden = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden';

    let rafId = 0;
    const stopLoop = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const render = (ts: number) => {
      rafId = 0;
      if (isDocumentHidden()) {
        return;
      }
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
      if (!isDocumentHidden()) {
        rafId = window.requestAnimationFrame(render);
      }
    };

    const onVisibilityChange = () => {
      if (isDocumentHidden()) {
        stopLoop();
        return;
      }
      if (propsRef.current.reducedMotion) {
        drawStaticRef.current?.();
      } else if (!rafId) {
        state.lastTs = 0;
        rafId = window.requestAnimationFrame(render);
      }
    };

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    const onWindowResize = () => {
      syncCachedDimensions();
      if (propsRef.current.reducedMotion && !isDocumentHidden()) {
        drawStaticRef.current?.();
      }
    };
    window.addEventListener('resize', onWindowResize, { passive: true });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && canvas.parentElement) {
      ro = new ResizeObserver(() => {
        syncCachedDimensions();
        if (propsRef.current.reducedMotion && !isDocumentHidden()) {
          drawStaticRef.current?.();
        }
      });
      ro.observe(canvas.parentElement);
    }

    if (propsRef.current.reducedMotion) {
      if (!isDocumentHidden()) {
        drawStaticRef.current();
      }
    } else if (!isDocumentHidden()) {
      rafId = window.requestAnimationFrame(render);
    }

    return () => {
      stopLoop();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      window.removeEventListener('resize', onWindowResize);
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
  reconfigureMode = false,
  initialStep = 'login',
  stepSeq = 0,
  onSpaceInitialized,
  onAgentChanged,
  onComplete,
  onPrepareVoiceBootstrap,
  onCancelVoiceBootstrapPrep,
  onStartVoiceBootstrap,
  onStartVoiceSession,
  onClose,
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

  const [langPortalContainer, setLangPortalContainer] = useState<HTMLDivElement | null>(null);
  const [langMenuOpen, setLangMenuOpen] = useState(false);

  const initialDir = workspaceDir || defaultSpaceDir || '';
  const [chosenDir, setChosenDir] = useState<string>(initialDir);
  const [editingDir, setEditingDir] = useState(false);
  const [draftDir, setDraftDir] = useState<string>(initialDir);
  const [wsError, setWsError] = useState<string | null>(null);
  const { announce } = useLiveAnnouncer();

  useEffect(() => {
    const next = workspaceDir || defaultSpaceDir || '';
    if (next && !chosenDir) {
      setChosenDir(next);
      setDraftDir(next);
    }
  }, [workspaceDir, defaultSpaceDir, chosenDir]);

  const [confirmed, setConfirmed] = useState<boolean>(() => reconfigureMode);
  const [startingAction, setStartingAction] = useState(false);
  const [exiting, setExiting] = useState(false);
  const [wakingToAbyss, setWakingToAbyss] = useState(false);
  const exitTimerRef = useRef<number | null>(null);
  const [bootstrap, setBootstrap] = useState<RuntimeBootstrapSnapshot | null>(() =>
    reconfigureMode
      ? {
          phase: 'ready',
          ready: true,
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 100,
          speedBps: 0,
          error: null,
        }
      : null,
  );
  const [bootstrapStartError, setBootstrapStartError] = useState<string | null>(null);
  const [appleInstaller, setAppleInstaller] = useState<AppleContainerInstallSnapshot | null>(null);
  const [engineBusy, setEngineBusy] = useState(false);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [setupStep, setSetupStep] = useState<OnboardingSetupStep>(initialStep);
  const mcpClientsStore = useMcpClientsLease(
    open && (confirmed || reconfigureMode),
    open && setupStep === 'byo-agent-handoff',
  );
  const hostClients = mcpClientsStore.clients;

  useEffect(() => {
    if (engineError) {
      announce(engineError, { politeness: 'assertive' });
    }
  }, [announce, engineError]);

  useEffect(() => {
    if (wsError) {
      announce(wsError, { politeness: 'assertive' });
    }
  }, [announce, wsError]);
  const [selectedClientIds, setSelectedClientIds] = useState<BuiltinClientId[]>([]);
  const selectionInitializedRef = useRef(false);
  const [showAllConnectClients, setShowAllConnectClients] = useState(false);
  const [connectingClients, setConnectingClients] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [handoffClientIds, setHandoffClientIds] = useState<BuiltinClientId[]>([]);
  const [openingClientId, setOpeningClientId] = useState<BuiltinClientId | null>(null);

  const [emailDraft, setEmailDraft] = useState('');
  const [cloudSoonNotice, setCloudSoonNotice] = useState(false);
  const [managedProbe, setManagedProbe] = useState<ManagedStatusProbe | null>(null);
  const [savedBrain, setSavedBrain] = useState<SavedBrainSummary | null>(null);

  const [voiceKeyDraft, setVoiceKeyDraft] = useState('');
  const [showVoiceKey, setShowVoiceKey] = useState(false);
  const [editingVoiceKey, setEditingVoiceKey] = useState(false);
  const [savingVoiceKey, setSavingVoiceKey] = useState(false);
  const [clearingVoiceKey, setClearingVoiceKey] = useState(false);
  const [voiceKeyError, setVoiceKeyError] = useState<string | null>(null);
  const [voiceKeyErrorCode, setVoiceKeyErrorCode] = useState<string | null>(null);
  const geminiKeyInputId = useId();
  const geminiKeyErrorId = useId();
  const geminiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const silentPrewarmStartedRef = useRef(false);
  const [geminiVaultStatus, setGeminiVaultStatus] = useState<{
    configured: boolean;
    maskedKey?: string;
    storageBackend?: string;
    verifiedAt?: number;
  } | null>(null);
  const [micCheckState, setMicCheckState] = useState<'idle' | 'checking' | 'ready' | 'denied'>('idle');
  const micMeterTrackRef = useRef<HTMLDivElement | null>(null);
  const micMeterFillRef = useRef<HTMLDivElement | null>(null);
  const micVisibilityHandlerRef = useRef<(() => void) | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micAudioCtxRef = useRef<AudioContext | null>(null);
  const micRafRef = useRef<number | null>(null);

  const applyMicMeterLevel = useCallback((level: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(level)));
    if (micMeterTrackRef.current) {
      micMeterTrackRef.current.setAttribute('aria-valuenow', String(clamped));
    }
    if (micMeterFillRef.current) {
      micMeterFillRef.current.style.width = `${clamped}%`;
    }
  }, []);

  const stopMicCheck = useCallback(() => {
    if (
      micVisibilityHandlerRef.current &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      document.removeEventListener('visibilitychange', micVisibilityHandlerRef.current);
      micVisibilityHandlerRef.current = null;
    }
    if (micRafRef.current !== null) {
      window.cancelAnimationFrame(micRafRef.current);
      micRafRef.current = null;
    }
    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      micStreamRef.current = null;
    }
    if (micAudioCtxRef.current) {
      void micAudioCtxRef.current.close().catch(() => undefined);
      micAudioCtxRef.current = null;
    }
    applyMicMeterLevel(0);
  }, [applyMicMeterLevel]);

  useEffect(() => {
    if (!open || setupStep !== 'byok-voice') {
      stopMicCheck();
      setMicCheckState((prev) => (prev === 'ready' ? 'idle' : prev));
    }
  }, [open, setupStep, stopMicCheck]);

  useEffect(() => () => stopMicCheck(), [stopMicCheck]);

  const refreshGeminiVaultStatus = useCallback(async () => {
    try {
      const res = await hubFetch('/api/gemini/key');
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        configured?: boolean;
        maskedKey?: string;
        storageBackend?: string;
        verifiedAt?: number;
      } | null;
      if (data?.ok) {
        setGeminiVaultStatus({
          configured: Boolean(data.configured),
          maskedKey: data.maskedKey,
          storageBackend: data.storageBackend,
          verifiedAt: data.verifiedAt,
        });
      }
    } catch {
      // Ignore transient poll errors
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void refreshGeminiVaultStatus();
  }, [open, refreshGeminiVaultStatus]);

  useEffect(() => {
    if (!open) return;
    setSetupStep(initialStep);
    setWakingToAbyss(false);
    setCloudSoonNotice(false);
    if (reconfigureMode) {
      setConfirmed(true);
      setBootstrap((prev) =>
        prev?.ready
          ? prev
          : {
              phase: 'ready',
              ready: true,
              downloadedBytes: 0,
              totalBytes: 0,
              percent: 100,
              speedBps: 0,
              error: null,
            },
      );
    }
  }, [open, initialStep, stepSeq, reconfigureMode]);

  const isNeedEngine = !reconfigureMode && confirmed && bootstrap?.phase === 'need_container_cli';
  const engineState = resolveOnboardingEngineState(bootstrap);
  const { isAppleEngine, isWslEngine } = engineState;
  const { isReady, isError, errorBarMessage, hidePrimaryFooterCta } =
    computeOnboardingErrorVisibility({
      reconfigureMode,
      confirmed,
      bootstrap,
      bootstrapStartError,
      wsError,
      setupStep,
    });

  const { copiedKeys: errorCopiedKeys, copyKey: copyErrorKey } = useKeyedCopyFeedback(2000);
  const [errorActionBusy, setErrorActionBusy] = useState<'copy' | 'report' | null>(null);

  const fetchOnboardingDoctorReport = useCallback(async (): Promise<DoctorReport | null> => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer =
      controller && typeof window !== 'undefined'
        ? window.setTimeout(() => controller.abort(), 4000)
        : null;
    try {
      const res = await hubFetch(
        '/api/system/doctor',
        controller ? { signal: controller.signal } : undefined,
      );
      if (!res.ok) return null;
      const data = (await res.json().catch(() => null)) as DoctorReport | null;
      if (!data || !Array.isArray(data.checks)) return null;
      return data;
    } catch {
      return null;
    } finally {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    }
  }, []);

  const handleCopyOnboardingDiagnostics = useCallback(
    async (message: string, technicalDetail?: string | null) => {
      setErrorActionBusy('copy');
      try {
        const report = await fetchOnboardingDoctorReport();
        const text = formatSetupErrorDiagnostics({
          errorMessage: message,
          technicalDetail,
          report,
        });
        await copyErrorKey('ob-diag', text);
      } finally {
        setErrorActionBusy(null);
      }
    },
    [copyErrorKey, fetchOnboardingDoctorReport],
  );

  const handleOpenOnboardingLogs = useCallback(async () => {
    if (typeof window !== 'undefined' && typeof window.hi0Native?.openLogsFolder === 'function') {
      window.hi0Native.openLogsFolder();
      return;
    }
    await copyErrorKey('ob-logs', resolvePlatformLogPath());
  }, [copyErrorKey]);

  const handleReportOnboardingIssue = useCallback(
    async (setupError: string) => {
      setErrorActionBusy('report');
      try {
        const report = await fetchOnboardingDoctorReport();
        const url = buildPrefilledIssueUrl(report, { setupError });
        await openUpdateExternalUrl(url);
      } finally {
        setErrorActionBusy(null);
      }
    },
    [fetchOnboardingDoctorReport],
  );

  const handleCloseToDesktop = useCallback(() => {
    if (exiting) return;
    setExiting(true);
    const delayMs = reducedMotion ? 100 : 220;
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      if (onClose) {
        onClose();
      } else {
        onComplete();
      }
    }, delayMs);
  }, [exiting, onClose, onComplete, reducedMotion]);

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.ONBOARDING, () => {
    const activeEl =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    if (
      activeEl?.closest(
        '.hi0-mpick__popover, [role="listbox"], [data-open="true"].hi0-mpick__trigger, [data-expanded="true"] [role="combobox"], [aria-expanded="true"][aria-haspopup]',
      )
    ) {
      return false;
    }
    if (langMenuOpen) {
      setLangMenuOpen(false);
      return true;
    }
    if (editingDir) {
      setEditingDir(false);
      return true;
    }
    if ((!reconfigureMode && (!spaceInitialized || !isReady)) || !onClose) {
      return false;
    }
    handleCloseToDesktop();
    return true;
  });

  // On mount in first-boot mode, inspect bootstrap status AND silently prewarm the default
  // visible workspace directory + `POST /api/system/bootstrap/start` in the background while
  // the user pastes their Gemini API Key in Act 0.
  useEffect(() => {
    if (!open || reconfigureMode) return;
    let cancelled = false;
    void runOnboardingPrewarm({
      fetchFn: hubFetch,
      isCancelled: () => cancelled,
      hasStartedPrewarm: () => silentPrewarmStartedRef.current,
      markPrewarmStarted: () => {
        silentPrewarmStartedRef.current = true;
      },
      spaceInitialized,
      targetDir: chosenDir || defaultSpaceDir || '',
      selectSpaceDir,
      onSpaceSelected: (resolvedDir) => {
        setChosenDir(resolvedDir);
        setDraftDir(resolvedDir);
        onSpaceInitialized(resolvedDir);
      },
      onBootstrap: (snapshot) => {
        setBootstrap(snapshot);
      },
      onClearWsError: () => {
        setWsError(null);
      },
      onClearBootstrapStartError: () => {
        setBootstrapStartError(null);
      },
      onConfirmed: () => {
        setConfirmed(true);
      },
      onVmAlreadyLive: (existingBootstrap) => {
        setBootstrap((prev) => {
          const base = existingBootstrap ?? prev;
          if (base) {
            return base.ready && base.phase === 'ready'
              ? base
              : { ...base, phase: 'ready', ready: true };
          }
          return {
            phase: 'ready',
            ready: true,
            downloadedBytes: 0,
            totalBytes: 0,
            percent: 100,
            speedBps: 0,
            error: null,
          };
        });
        setWsError(null);
        setBootstrapStartError(null);
        setConfirmed(true);
      },
    }).catch(() => {
      // Non-fatal: polling will continue retrying
    });
    return () => {
      cancelled = true;
    };
  }, [open, reconfigureMode, spaceInitialized, chosenDir, defaultSpaceDir, onSpaceInitialized]);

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
          if (data.bootstrap.phase !== 'idle') {
            setWsError(null);
          }
          if (shouldClearBootstrapStartError(data.bootstrap)) {
            setBootstrapStartError(null);
          }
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

  // Refresh shared MCP client store when onboarding reaches ready state
  useEffect(() => {
    if (!open || (!confirmed && !reconfigureMode) || !isReady) return;
    void refreshMcpClients();
  }, [open, confirmed, isReady, reconfigureMode]);

  // Keep default selection synchronized with shared MCP client store
  useEffect(() => {
    if (!open || !mcpClientsStore.loaded) return;
    if (!selectionInitializedRef.current) {
      selectionInitializedRef.current = true;
      setSelectedClientIds(computeDefaultSelectedClientIds(hostClients));
    } else {
      const configuredSet = new Set(
        hostClients.filter((c) => isBuiltinClientConfigured(c)).map((c) => c.id),
      );
      setSelectedClientIds((prev) => prev.filter((id) => !configuredSet.has(id)));
    }
  }, [open, mcpClientsStore.loaded, hostClients]);

  // Prefetch managed agent status so voice & brain steps reflect existing credentials
  useEffect(() => {
    if (!open || (!confirmed && !reconfigureMode)) return;
    let cancelled = false;
    void hubFetch('/api/managed/status', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (
          data: {
            configured?: boolean;
            config?: {
              activeProvider?: string;
              model?: string;
              hasApiKey?: boolean;
              oauthConnected?: boolean;
              configuredProviders?: Record<
                string,
                { hasApiKey?: boolean; oauthConnected?: boolean }
              >;
            };
          } | null,
        ) => {
          if (cancelled || !data || typeof data !== 'object') return;
          const entries = data.config?.configuredProviders ?? {};
          const geminiConfigured = Boolean(
            entries.gemini?.hasApiKey ||
              (data.config?.activeProvider === 'gemini' && data.config?.hasApiKey),
          );
          const anyConfigured = Boolean(
            data.configured ||
              data.config?.hasApiKey ||
              data.config?.oauthConnected ||
              Object.values(entries).some((c) => Boolean(c?.hasApiKey || c?.oauthConnected)),
          );
          const activeId = data.config?.activeProvider || (geminiConfigured ? 'gemini' : '');
          setManagedProbe({
            configured: anyConfigured,
            geminiConfigured,
            activeProviderLabel: PROVIDER_DISPLAY_NAMES[activeId] ?? (activeId || 'AI'),
            activeModelLabel: data.config?.model || '',
          });
        },
      )
      .catch(() => null);
    return () => {
      cancelled = true;
    };
  }, [open, confirmed, isReady, reconfigureMode]);

  const effectiveHostClients = hostClients;
  const onboardingClients = useMemo(
    () => selectOnboardingClients(effectiveHostClients),
    [effectiveHostClients],
  );
  const connectableClients = useMemo(
    () => onboardingClients.filter((c) => !isBuiltinClientConfigured(c)),
    [onboardingClients],
  );
  const alreadyConnectedClients = useMemo(
    () => onboardingClients.filter((c) => resolveBuiltinClientState(c) === 'connected'),
    [onboardingClients],
  );
  const awaitingHandshakeClients = useMemo(
    () => onboardingClients.filter((c) => resolveBuiltinClientState(c) === 'awaiting_handshake'),
    [onboardingClients],
  );
  const pendingSelectedClients = useMemo(
    () => connectableClients.filter((c) => selectedClientIds.includes(c.id)),
    [connectableClients, selectedClientIds],
  );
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
  const awaitingHandshakeSummary = useMemo(() => {
    if (awaitingHandshakeClients.length === 0) return '';
    const sep = locale === 'zh-Hans' ? '、' : ', ';
    return awaitingHandshakeClients
      .map((c) => BUILTIN_AGENT_META[c.id]?.name ?? c.name)
      .join(sep);
  }, [awaitingHandshakeClients, locale]);
  const handoffClients = useMemo(() => {
    const byId = new Map(effectiveHostClients.map((c) => [c.id, c]));
    return handoffClientIds.map((id) => ({
      id,
      client: byId.get(id) ?? null,
      meta: BUILTIN_AGENT_META[id],
    }));
  }, [effectiveHostClients, handoffClientIds]);

  // Poll Apple Container .pkg installer status & auto-recheck when user returns from macOS Installer
  useEffect(() => {
    if (!open || !isNeedEngine || !isAppleEngine) return;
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
  }, [open, isNeedEngine, isAppleEngine, appleInstaller?.phase]);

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

  const triggerBootstrapStart = useCallback(
    async (options?: { recordStartError?: boolean }): Promise<BootstrapStartResult> => {
      setEngineError(null);
      setWsError(null);
      setBootstrapStartError(null);
      const result = await requestBootstrapStart(hubFetch, t('onboarding.os.sError'));
      if (result.ok) {
        if (result.bootstrap) {
          setBootstrap(result.bootstrap);
        }
        return result;
      }
      if (options?.recordStartError !== false) {
        setBootstrapStartError(result.error);
      }
      return result;
    },
    [t],
  );

  const wsl = useWslInstaller({
    enabled: open && isNeedEngine && isWslEngine,
    bootstrap,
    onInstallDone: async () => {
      await triggerBootstrapStart();
    },
  });

  const handleStartConfirm = useCallback(async () => {
    if (startingAction) return;
    setStartingAction(true);
    setWsError(null);
    setBootstrapStartError(null);
    try {
      const targetDir = (editingDir ? draftDir : chosenDir).trim();
      if (!spaceInitialized || (targetDir && targetDir !== workspaceDir)) {
        const res = await selectSpaceDir(targetDir);
        if (!res.ok) {
          setWsError(res.error || t('onboarding.os.sError'));
          return;
        }
        const resolvedDir = res.spaceDir || targetDir;
        setChosenDir(resolvedDir);
        setDraftDir(resolvedDir);
        setEditingDir(false);
        onSpaceInitialized(resolvedDir);
      }
      const startResult = await triggerBootstrapStart({ recordStartError: false });
      if (!startResult.ok) {
        setWsError(startResult.error || t('onboarding.os.sError'));
        return;
      }
      setConfirmed(true);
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

  const handleRetryBootstrap = useCallback(async () => {
    if (startingAction) return;
    setStartingAction(true);
    try {
      await triggerBootstrapStart();
    } finally {
      setStartingAction(false);
    }
  }, [startingAction, triggerBootstrapStart]);

  const handleInstallEngine = useCallback(async () => {
    if (!isWslEngine) {
      setEngineBusy(true);
      setEngineError(null);
    }
    try {
      if (isWslEngine) {
        await wsl.startInstall();
        return;
      } else if (isAppleEngine) {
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
      } else {
        setEngineBusy(false);
        await triggerBootstrapStart();
      }
    } catch {
      if (!isWslEngine) {
        setEngineError(t('onboarding.os.sError'));
        setEngineBusy(false);
      }
    }
  }, [isAppleEngine, isWslEngine, t, triggerBootstrapStart, wsl.startInstall]);

  const downloadPct = useMemo(
    () => resolveDownloadPercent(bootstrap, confirmed),
    [bootstrap, confirmed],
  );
  const waveRatio = useMemo(() => resolveWaveStepRatio(bootstrap, confirmed), [bootstrap, confirmed]);
  const waveTarget = isReady ? 1.07 : confirmed ? Math.max(0.04, waveRatio) : 0;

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

  const needsEngineRecovery =
    isNeedEngine || (!reconfigureMode && Boolean(bootstrap?.needsReboot || wsl.needsReboot));

  const row0State: 'active' | 'warn' | 'error' | 'done' =
    isReady ||
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'importing' ||
    phase === 'starting_vm' ||
    (errRowIndex !== null && errRowIndex > 0)
      ? 'done'
      : phase === 'need_container_cli' || Boolean(bootstrap?.needsReboot || wsl.needsReboot)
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

  const wslInstaller = wsl.installer;
  const activeEngineSnap = isWslEngine ? wslInstaller : isAppleEngine ? appleInstaller : null;
  const activeEngineSpeed = formatSpeed(activeEngineSnap?.speedBps ?? 0);
  const row0Sub =
    row0State === 'warn'
      ? isWslEngine
        ? formatWslRowSub({
            phase: wsl.phase,
            percent: wsl.percent,
            speedLabel: activeEngineSpeed,
          })
        : appleInstaller?.phase === 'downloading'
          ? activeEngineSpeed
            ? `${Math.round(appleInstaller.percent)}% · ${activeEngineSpeed}`
            : `${Math.round(appleInstaller.percent)}%`
          : appleInstaller?.phase === 'verifying'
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

  const currentLocaleObj = SUPPORTED_LOCALES.find((l) => l.id === locale) ?? SUPPORTED_LOCALES[0]!;

  const engineCheckPending = isAct0EngineCheckPending({
    reconfigureMode,
    isReady,
    bootstrap,
  });

  const directWakeAllowed = canStartDirectWake({
    reconfigureMode,
    exiting,
    isReady,
    isNeedEngine,
    isError,
    bootstrap,
    wslNeedsReboot: wsl.needsReboot,
  });

  const showAct0KeyGate =
    !isNeedEngine &&
    !bootstrap?.needsReboot &&
    !wsl.needsReboot &&
    bootstrap?.phase !== 'need_container_cli' &&
    bootstrap?.phase !== 'error' &&
    (setupStep === 'login' || setupStep === 'gemini-guide');

  const headingText = showAct0KeyGate
    ? setupStep === 'gemini-guide'
      ? t('onboarding.os.geminiGuideTitle')
      : t('onboarding.os.geminiKeyGateTitle')
    : !confirmed && !reconfigureMode
      ? t('onboarding.os.hIdle')
      : isReady
        ? setupStep === 'login'
          ? t('onboarding.os.loginTitle')
          : setupStep === 'choose'
            ? t('onboarding.os.chooseTitle')
            : setupStep === 'byo-agent'
              ? t('onboarding.os.connectTitle')
              : setupStep === 'byo-agent-handoff'
                ? t('onboarding.os.handoffTitle')
                : setupStep === 'byok-brain'
                  ? t('onboarding.os.brainTitle')
                  : setupStep === 'byok-models'
                    ? t('onboarding.os.modelSysTitle')
                    : t('onboarding.os.voiceStepTitle')
        : needsEngineRecovery
          ? t('onboarding.os.hNeedEngine')
          : isError
            ? t('onboarding.os.hError')
            : t('onboarding.os.hRun');

  const subtitleText = showAct0KeyGate
    ? setupStep === 'gemini-guide'
      ? t('onboarding.os.geminiGuideSubtitle')
      : t('onboarding.os.geminiKeyGateSubtitle')
    : !confirmed && !reconfigureMode
      ? t('onboarding.os.sIdle')
      : isReady
        ? setupStep === 'login'
          ? t('onboarding.os.loginSubtitle')
          : setupStep === 'choose'
            ? t('onboarding.os.chooseSubtitle')
            : setupStep === 'byo-agent'
              ? t('onboarding.os.sDoneConnect')
              : setupStep === 'byo-agent-handoff'
                ? t('onboarding.os.handoffSubtitle')
                : setupStep === 'byok-brain'
                  ? t('onboarding.os.brainSubtitle')
                  : setupStep === 'byok-models'
                    ? t('onboarding.os.modelSysSubtitle')
                    : t('onboarding.os.voiceStepSubtitle')
        : needsEngineRecovery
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
    wsl.phase === 'downloading'
      ? `${t('onboarding.os.wslInstalling')} ${wsl.percent}%`
      : wsl.phase === 'verifying'
        ? t('onboarding.os.subVerifying')
        : wsl.phase === 'installing' || wsl.busy
          ? t('onboarding.os.wslInstalling')
          : t('onboarding.os.wslBtn');

  const engineDescText = t(
    resolveEngineDescKey(engineState, {
      appleInstallerPhase: appleInstaller?.phase,
      wslNeedsReboot: wsl.needsReboot,
    }),
  );
  const inlineEngineDescText = isWslEngine
    ? wsl.diagnosticText || engineDescText
    : engineError || engineDescText;

  useEffect(() => {
    if (!open) {
      setExiting(false);
      setWakingToAbyss(false);
      setBootstrapStartError(null);
      setConnectingClients(false);
      setConnectError(null);
      setShowAllConnectClients(false);
      setVoiceKeyDraft('');
      setShowVoiceKey(false);
      setEditingVoiceKey(false);
      setSavingVoiceKey(false);
      setVoiceKeyError(null);
      setCloudSoonNotice(false);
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
    const delayMs = reducedMotion ? 120 : reconfigureMode ? 240 : 480;
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      onComplete();
    }, delayMs);
  }, [exiting, onComplete, reconfigureMode, reducedMotion]);

  const toggleClientSelection = useCallback((id: BuiltinClientId) => {
    setConnectError(null);
    setSelectedClientIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }, []);

  const handleBrainSaved = useCallback(
    (summary: SavedBrainSummary) => {
      setSavedBrain(summary);
      setManagedProbe((prev) => ({
        configured: true,
        geminiConfigured: summary.includesLiveVoice || Boolean(prev?.geminiConfigured),
        activeProviderLabel: summary.providerLabel,
        activeModelLabel: summary.model,
      }));
      onAgentChanged?.();
      setSetupStep('byok-models');
    },
    [onAgentChanged],
  );

  const handleAct0BrainSaved = useCallback(
    async (summary: SavedBrainSummary) => {
      setSavedBrain(summary);
      setManagedProbe((prev) => ({
        configured: true,
        geminiConfigured: summary.includesLiveVoice || Boolean(prev?.geminiConfigured),
        activeProviderLabel: summary.providerLabel,
        activeModelLabel: summary.model,
      }));
      await awaitAgentChangedRefresh(onAgentChanged);
      if (isError) {
        void triggerBootstrapStart({ recordStartError: false });
      }
      if (!reconfigureMode && !directWakeAllowed) {
        return;
      }
      if (!reconfigureMode && !isReady && onStartVoiceBootstrap) {
        setWakingToAbyss(true);
        onStartVoiceBootstrap({ runtimeReady: false, silent: true });
        return;
      }
      handleEnterDesktop();
    },
    [
      directWakeAllowed,
      handleEnterDesktop,
      isError,
      isReady,
      onAgentChanged,
      onStartVoiceBootstrap,
      reconfigureMode,
      triggerBootstrapStart,
    ],
  );

  const handleSkipAct0 = useCallback(() => {
    if (exiting || wakingToAbyss) return;
    if (!reconfigureMode && !directWakeAllowed) return;
    if (!reconfigureMode && !isReady && onStartVoiceBootstrap) {
      setWakingToAbyss(true);
      onStartVoiceBootstrap({ runtimeReady: false, silent: true });
      return;
    }
    handleEnterDesktop();
  }, [
    directWakeAllowed,
    exiting,
    handleEnterDesktop,
    isReady,
    onStartVoiceBootstrap,
    reconfigureMode,
    wakingToAbyss,
  ]);

  // Act 0 Gemini API Key verification: unlocks audio + prewarms mic SYNCHRONOUSLY inside the user's
  // click stack before async Hub key validation, resolves the best Gemini model from discovered
  // models, persists provider config, and transitions straight into abyss awakening in a SINGLE click.
  const handleVerifyGeminiKeyAndWake = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (exiting || savingVoiceKey) return;
      if (!reconfigureMode && !directWakeAllowed) return;
      const silent = Boolean(opts?.silent);
      const trimmedKey = voiceKeyDraft.trim();
      if (!trimmedKey) {
        setVoiceKeyError(t('onboarding.os.brainNeedAuthHint'));
        setVoiceKeyErrorCode(null);
        geminiKeyInputRef.current?.focus();
        return;
      }

      // Synchronously unlock WebAudio & kick off mic prewarm inside the live user click gesture BEFORE any await!
      if (!reconfigureMode) {
        onPrepareVoiceBootstrap?.({ silent });
      }

      setSavingVoiceKey(true);
      setVoiceKeyError(null);
      setVoiceKeyErrorCode(null);
      try {
        const keyRes = await hubFetch('/api/gemini/key', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            apiKey: trimmedKey,
            validate: true,
            setActive: false,
          }),
        });
        const keyData = (await keyRes.json().catch(() => ({ ok: false }))) as {
          ok?: boolean;
          code?: string;
          error?: string;
          configured?: boolean;
          maskedKey?: string;
          storageBackend?: string;
          verifiedAt?: number;
        };
        if (!keyRes.ok || keyData.ok === false) {
          if (!reconfigureMode) {
            onCancelVoiceBootstrapPrep?.();
          }
          const code = keyData.code || '';
          setVoiceKeyErrorCode(code || null);
          if (code === 'INVALID_KEY') {
            setVoiceKeyError(t('onboarding.os.voiceErrInvalidKey'));
          } else if (code === 'QUOTA_EXCEEDED') {
            setVoiceKeyError(t('onboarding.os.voiceErrQuota'));
          } else if (code === 'NETWORK_ERROR') {
            setVoiceKeyError(t('onboarding.os.voiceErrNetwork'));
          } else {
            setVoiceKeyError(keyData.error || t('onboarding.os.voiceSaveError'));
          }
          geminiKeyInputRef.current?.focus();
          return;
        }

        const probeRes = await fetchManagedProviderModels({
          providerId: 'gemini',
          apiKey: trimmedKey,
        });
        const { model: resolvedModel } = resolveGeminiModelFromDiscovered(
          probeRes.ok ? probeRes.models : [],
        );

        const saveResult = await saveOnboardingGeminiKey(
          resolvedModel,
          hubFetch,
          t('onboarding.os.voiceSaveError'),
        );
        if (!saveResult.ok) {
          if (!reconfigureMode) {
            onCancelVoiceBootstrapPrep?.();
          }
          setVoiceKeyError(saveResult.error);
          return;
        }

        setGeminiVaultStatus((prev) => ({
          configured: Boolean(keyData.configured ?? true),
          maskedKey: keyData.maskedKey ?? prev?.maskedKey,
          storageBackend: keyData.storageBackend ?? prev?.storageBackend,
          verifiedAt: keyData.verifiedAt ?? Date.now(),
        }));
        setManagedProbe({
          configured: true,
          geminiConfigured: true,
          activeProviderLabel: 'Gemini',
          activeModelLabel: resolvedModel,
        });
        setVoiceKeyDraft('');
        setEditingVoiceKey(false);
        void refreshManagedProviders();
        void refreshManagedStatus();
        void refreshGeminiVaultStatus();
        await awaitAgentChangedRefresh(onAgentChanged);

        if (reconfigureMode) {
          handleEnterDesktop();
          return;
        }
        if (onStartVoiceBootstrap && directWakeAllowed) {
          setWakingToAbyss(true);
          onStartVoiceBootstrap({ runtimeReady: isReady, silent });
        } else {
          onCancelVoiceBootstrapPrep?.();
        }
      } catch {
        if (!reconfigureMode) {
          onCancelVoiceBootstrapPrep?.();
        }
        setVoiceKeyErrorCode('NETWORK_ERROR');
        setVoiceKeyError(t('onboarding.os.voiceErrNetwork'));
      } finally {
        setSavingVoiceKey(false);
      }
    },
    [
      directWakeAllowed,
      exiting,
      handleEnterDesktop,
      isReady,
      onAgentChanged,
      onCancelVoiceBootstrapPrep,
      onPrepareVoiceBootstrap,
      onStartVoiceBootstrap,
      reconfigureMode,
      refreshGeminiVaultStatus,
      savingVoiceKey,
      t,
      voiceKeyDraft,
    ],
  );

  const handleDirectWakeClick = useCallback(
    (silent: boolean) => {
      if (!directWakeAllowed) return;
      if (wakingToAbyss) return;
      if (reconfigureMode) {
        handleEnterDesktop();
        return;
      }
      if (onStartVoiceBootstrap) {
        setWakingToAbyss(true);
        // Synchronously invoke inside the click stack so SpiritOrbDock resumes AudioContext & prewarms mic immediately
        onStartVoiceBootstrap({ runtimeReady: isReady, silent });
        return;
      }
      if (!silent && onStartVoiceSession) {
        onStartVoiceSession();
        return;
      }
      handleEnterDesktop();
    },
    [
      directWakeAllowed,
      handleEnterDesktop,
      isReady,
      onStartVoiceBootstrap,
      onStartVoiceSession,
      reconfigureMode,
      wakingToAbyss,
    ],
  );

  const handleSaveVoiceAndEnter = useCallback(async () => {
    if (exiting || savingVoiceKey) return;
    const trimmedKey = voiceKeyDraft.trim();
    if (!trimmedKey) {
      handleEnterDesktop();
      return;
    }
    setSavingVoiceKey(true);
    setVoiceKeyError(null);
    setVoiceKeyErrorCode(null);
    try {
      const res = await hubFetch('/api/gemini/key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey: trimmedKey,
          validate: true,
          setActive: false,
        }),
      });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        code?: string;
        error?: string;
        configured?: boolean;
        maskedKey?: string;
        storageBackend?: string;
        verifiedAt?: number;
      };
      if (!res.ok || data.ok === false) {
        const code = data.code || '';
        setVoiceKeyErrorCode(code || null);
        if (code === 'INVALID_KEY') {
          setVoiceKeyError(t('onboarding.os.voiceErrInvalidKey'));
        } else if (code === 'QUOTA_EXCEEDED') {
          setVoiceKeyError(t('onboarding.os.voiceErrQuota'));
        } else if (code === 'NETWORK_ERROR') {
          setVoiceKeyError(t('onboarding.os.voiceErrNetwork'));
        } else {
          setVoiceKeyError(data.error || t('onboarding.os.voiceSaveError'));
        }
        return;
      }
      setGeminiVaultStatus({
        configured: Boolean(data.configured ?? true),
        maskedKey: data.maskedKey,
        storageBackend: data.storageBackend,
        verifiedAt: data.verifiedAt ?? Date.now(),
      });
      setManagedProbe((prev) => ({
        configured: true,
        geminiConfigured: true,
        activeProviderLabel: prev?.activeProviderLabel || 'Gemini',
        activeModelLabel: prev?.activeModelLabel || '',
      }));
      setVoiceKeyDraft('');
      setEditingVoiceKey(false);
      void refreshManagedStatus();
      onAgentChanged?.();
    } catch {
      setVoiceKeyErrorCode('NETWORK_ERROR');
      setVoiceKeyError(t('onboarding.os.voiceErrNetwork'));
    } finally {
      setSavingVoiceKey(false);
    }
  }, [exiting, handleEnterDesktop, onAgentChanged, savingVoiceKey, t, voiceKeyDraft]);

  const handleClearVoiceKey = useCallback(async () => {
    if (exiting || clearingVoiceKey) return;
    setClearingVoiceKey(true);
    setVoiceKeyError(null);
    setVoiceKeyErrorCode(null);
    stopMicCheck();
    setMicCheckState('idle');
    try {
      const res = await hubFetch('/api/gemini/key', { method: 'DELETE' });
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        storageBackend?: string;
      };
      if (res.ok && data.ok !== false) {
        setGeminiVaultStatus({
          configured: false,
          storageBackend: data.storageBackend,
        });
        setManagedProbe((prev) =>
          prev ? { ...prev, geminiConfigured: false } : prev,
        );
        setEditingVoiceKey(false);
        setVoiceKeyDraft('');
        void refreshManagedStatus();
        onAgentChanged?.();
      }
    } finally {
      setClearingVoiceKey(false);
    }
  }, [clearingVoiceKey, exiting, onAgentChanged, stopMicCheck]);

  const startMicCheck = useCallback(async (): Promise<boolean> => {
    stopMicCheck();
    setMicCheckState('checking');
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      setMicCheckState('denied');
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        micAudioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        const dataArray = new Uint8Array(analyser.fftSize);
        const isHidden = () =>
          typeof document !== 'undefined' && document.visibilityState === 'hidden';
        const tick = () => {
          micRafRef.current = null;
          if (micAudioCtxRef.current !== ctx || isHidden()) return;
          analyser.getByteTimeDomainData(dataArray);
          let sum = 0;
          for (let i = 0; i < dataArray.length; i += 1) {
            const v = (dataArray[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / dataArray.length);
          applyMicMeterLevel(Math.min(100, Math.round(rms * 280)));
          if (!isHidden()) {
            micRafRef.current = window.requestAnimationFrame(tick);
          }
        };
        const onVisibilityChange = () => {
          if (micAudioCtxRef.current !== ctx) return;
          if (isHidden()) {
            if (micRafRef.current !== null) {
              window.cancelAnimationFrame(micRafRef.current);
              micRafRef.current = null;
            }
          } else if (micRafRef.current === null) {
            micRafRef.current = window.requestAnimationFrame(tick);
          }
        };
        micVisibilityHandlerRef.current = onVisibilityChange;
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibilityChange);
        }
        if (!isHidden()) {
          micRafRef.current = window.requestAnimationFrame(tick);
        }
      }
      setMicCheckState('ready');
      return true;
    } catch {
      stopMicCheck();
      setMicCheckState('denied');
      return false;
    }
  }, [applyMicMeterLevel, stopMicCheck]);

  const handleStartVoiceFromOnboarding = useCallback(async () => {
    if (exiting) return;
    if (micCheckState !== 'ready') {
      const granted = await startMicCheck();
      if (!granted) return;
    }
    stopMicCheck();
    setExiting(true);
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
    }
    exitTimerRef.current = window.setTimeout(() => {
      if (onStartVoiceSession) {
        onStartVoiceSession();
      } else {
        onComplete();
      }
    }, reducedMotion ? 16 : 220);
  }, [exiting, micCheckState, onComplete, onStartVoiceSession, reducedMotion, startMicCheck, stopMicCheck]);

  const handleUseExternalAgentEnter = useCallback(async () => {
    if (exiting || connectingClients) return;
    setConnectingClients(true);
    try {
      await hubFetch('/api/system/external-agent-access', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      }).catch(() => null);
      onAgentChanged?.();
    } finally {
      setConnectingClients(false);
    }
    handleEnterDesktop();
  }, [connectingClients, exiting, handleEnterDesktop, onAgentChanged]);

  const handleOpenHandoffClient = useCallback(async (clientId: BuiltinClientId) => {
    if (openingClientId) return;
    setOpeningClientId(clientId);
    try {
      await hubFetch(`/api/mcp/clients/${encodeURIComponent(clientId)}/open`, {
        method: 'POST',
      }).catch(() => null);
    } finally {
      window.setTimeout(() => {
        setOpeningClientId((prev) => (prev === clientId ? null : prev));
      }, 600);
    }
  }, [openingClientId]);

  const handleConnectAgentsContinue = useCallback(async () => {
    if (exiting || connectingClients) return;
    if (pendingSelectedClients.length === 0) {
      handleEnterDesktop();
      return;
    }
    setConnectingClients(true);
    setConnectError(null);
    const failedNames: string[] = [];
    const succeededIds: BuiltinClientId[] = [];
    let latestClients: HostMcpClientStatus[] | null = null;
    let latestUsers: McpOsUser[] | null = null;
    try {
      for (const client of pendingSelectedClients) {
        const displayName = BUILTIN_AGENT_META[client.id]?.name ?? client.name;
        try {
          const res = await hubFetch(`/api/mcp/clients/${encodeURIComponent(client.id)}/install`, {
            method: 'POST',
          });
          const data = (await res.json().catch(() => ({ ok: false }))) as {
            ok?: boolean;
            clients?: HostMcpClientStatus[];
            users?: McpOsUser[];
          };
          if (res.ok && data.ok) {
            succeededIds.push(client.id);
            if (Array.isArray(data.clients)) {
              latestClients = data.clients;
            }
            if (Array.isArray(data.users)) {
              latestUsers = data.users;
            }
          } else {
            failedNames.push(displayName);
          }
        } catch {
          failedNames.push(displayName);
        }
      }

      const succeededSet = new Set<BuiltinClientId>(succeededIds);
      if (latestClients || latestUsers) {
        applyMcpClientsPayload({
          ...(latestClients ? { clients: latestClients } : {}),
          ...(latestUsers ? { users: latestUsers } : {}),
        });
      } else if (succeededIds.length > 0) {
        applyMcpClientsPayload({
          clients: hostClients.map((c) =>
            succeededSet.has(c.id)
              ? {
                  ...c,
                  configured: true,
                  connected: true,
                  needsUpgrade: false,
                  liveHandshake: false,
                  lastSeenAt: null,
                }
              : c,
          ),
        });
      }
      if (succeededIds.length > 0) {
        setSelectedClientIds((prev) => prev.filter((id) => !succeededSet.has(id)));
        onAgentChanged?.();
      }
      if (failedNames.length > 0) {
        setConnectError(t('onboarding.os.connectError', { names: failedNames.join(', ') }));
        return;
      }
      setHandoffClientIds(succeededIds);
      setSetupStep('byo-agent-handoff');
    } finally {
      setConnectingClients(false);
    }
  }, [connectingClients, exiting, handleEnterDesktop, hostClients, onAgentChanged, pendingSelectedClients, t]);

  const geminiVoiceAlreadyReady =
    Boolean(geminiVaultStatus?.configured || managedProbe?.geminiConfigured) && !editingVoiceKey;
  const hasVoiceDraft = voiceKeyDraft.trim().length > 0;
  const hostPlatform =
    typeof document !== 'undefined' ? document.documentElement.dataset.hi0Shell : undefined;
  const micDeniedInstructions =
    hostPlatform === 'macos'
      ? t('onboarding.os.voiceMicDeniedMac')
      : hostPlatform === 'windows'
        ? t('onboarding.os.voiceMicDeniedWin')
        : t('onboarding.os.voiceMicDeniedLinux');
  const vaultBackend =
    geminiVaultStatus?.storageBackend ??
    (typeof window !== 'undefined' ? window.hi0Native?.secretStorageBackend : undefined);
  const voiceVaultBadgeKey: MessageKey =
    vaultBackend === 'macos-keychain'
      ? 'onboarding.os.voiceVaultBadge'
      : vaultBackend === 'windows-dpapi'
        ? 'onboarding.os.voiceVaultBadgeWin'
        : vaultBackend === 'encrypted-vault'
          ? 'onboarding.os.voiceVaultBadgeEncrypted'
          : hostPlatform === 'macos'
            ? 'onboarding.os.voiceVaultBadge'
            : hostPlatform === 'windows'
              ? 'onboarding.os.voiceVaultBadgeWin'
              : 'onboarding.os.voiceVaultBadgeEncrypted';

  const primaryCtaLabel = isReady
    ? setupStep === 'byo-agent-handoff'
      ? t('onboarding.os.handoffContinueDesktop')
      : connectingClients
        ? t('onboarding.os.ctaConnecting')
        : pendingSelectedClients.length > 0
          ? t('onboarding.os.ctaConnectEnter')
          : reconfigureMode
            ? t('onboarding.os.ctaFinishDone')
            : t('onboarding.os.ctaEnter')
    : isError
      ? t('onboarding.os.ctaRetry')
      : t('onboarding.os.ctaStart');

  return (
    <OverlayDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && (reconfigureMode || (spaceInitialized && isReady))) {
          onClose?.();
        }
      }}
      onOpenAutoFocus={(ev) => {
        ev.preventDefault();
        if (geminiKeyInputRef.current) {
          geminiKeyInputRef.current.focus();
          return;
        }
        document.getElementById('hi0-onboarding-main')?.focus();
      }}
      aria-label={headingText}
      onEscapeKeyDown={(ev) => {
        if (hasHigherEscapeLayer(ESCAPE_LAYER_PRIORITY.ONBOARDING)) {
          ev.preventDefault();
          return;
        }
        if (langMenuOpen) {
          ev.preventDefault();
          setLangMenuOpen(false);
          return;
        }
        if (editingDir) {
          ev.preventDefault();
          setEditingDir(false);
          return;
        }
        if ((!reconfigureMode && (!spaceInitialized || !isReady)) || !onClose) {
          ev.preventDefault();
        }
      }}
      onPointerDownOutside={(ev) => ev.preventDefault()}
      onInteractOutside={(ev) => ev.preventDefault()}
      asChild
    >
      <div
        className="hi0-os-ob"
        data-exiting={exiting ? 'true' : undefined}
        data-waking={wakingToAbyss ? 'true' : undefined}
        data-ready={isReady ? 'true' : undefined}
        data-step={isReady ? setupStep : undefined}
        style={wakingToAbyss ? ({ '--hi0-wake-abyss-bg': '#05070B' } as React.CSSProperties) : undefined}
      >
      {/* Skip link for keyboard navigation */}
      <a
        href="#hi0-onboarding-main"
        className="hi0-skip-link"
        onClick={() => document.getElementById('hi0-onboarding-main')?.focus()}
      >
        {t('shell.skipToMain')}
      </a>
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

      {/* Top Bar: Brand Mark + Autonym Language Picker + Optional Return-to-Desktop Close */}
      <header
        className="hi0-os-ob__top"
        onMouseDown={(ev) => {
          if (ev.button !== 0) return;
          const target = ev.target as HTMLElement | null;
          if (target?.closest('button, a, input, [role="listbox"], [role="combobox"], .hi0-os-ob__lang-wrap, .hi0-os-ob__top-actions')) return;
          window.hi0Native?.startWindowDrag?.();
        }}
        onDoubleClick={(ev) => {
          const target = ev.target as HTMLElement | null;
          if (target?.closest('button, a, input, [role="listbox"], [role="combobox"], .hi0-os-ob__lang-wrap, .hi0-os-ob__top-actions')) return;
          window.hi0Native?.toggleWindowZoom?.();
        }}
      >
        <div className="hi0-os-ob__mark">
          <Hi0Wordmark aria-label="Hi0 Computer" />
        </div>

        <div className="hi0-os-ob__top-actions">
          <div className="hi0-os-ob__lang-wrap" ref={setLangPortalContainer}>
            <Select.Root
              open={langMenuOpen}
              onOpenChange={setLangMenuOpen}
              value={locale}
              onValueChange={(next) => {
                void setLocale(next as LocaleId, { persist: true });
              }}
            >
              <Select.Trigger
                className="hi0-os-ob__lang-btn"
                aria-label={`${t('onboarding.os.langAria')}: ${currentLocaleObj.autonym}`}
              >
                <Globe size={15} strokeWidth={1.8} aria-hidden="true" />
                <Select.Value>{currentLocaleObj.autonym}</Select.Value>
                <Select.Icon asChild>
                  <ChevronDown size={13} strokeWidth={1.8} style={{ opacity: 0.6 }} aria-hidden="true" />
                </Select.Icon>
              </Select.Trigger>

              <Select.Portal container={langPortalContainer ?? undefined}>
                <Select.Content
                  className="hi0-os-ob__lang-menu"
                  position="popper"
                  align="end"
                  sideOffset={8}
                  aria-label={t('onboarding.os.langAria')}
                >
                  <Select.Viewport>
                    {SUPPORTED_LOCALES.map((opt) => (
                      <Select.Item
                        key={opt.id}
                        value={opt.id}
                        className="hi0-os-ob__lang-opt"
                      >
                        <Select.ItemText>{opt.autonym}</Select.ItemText>
                        <Select.ItemIndicator asChild>
                          <Check size={13} strokeWidth={2.2} style={{ opacity: 0.78 }} aria-hidden="true" />
                        </Select.ItemIndicator>
                      </Select.Item>
                    ))}
                  </Select.Viewport>
                </Select.Content>
              </Select.Portal>
            </Select.Root>
          </div>

          {reconfigureMode && onClose ? (
            <ChromeButton
              type="button"
              className="hi0-os-ob__close-btn"
              data-action="close-onboarding"
              onClick={handleCloseToDesktop}
            >
              <X size={14} strokeWidth={2} aria-hidden="true" />
              <span>{t('onboarding.os.closeToDesktop')}</span>
            </ChromeButton>
          ) : null}
        </div>
      </header>

      {/* Center Stage */}
      <main id="hi0-onboarding-main" className="hi0-os-ob__center" tabIndex={-1}>
        <h1 className="hi0-os-ob__title">{headingText}</h1>
        <p className="hi0-os-ob__subtitle">{subtitleText}</p>

        <div
          className="hi0-os-ob__mount"
          data-shown={confirmed || reconfigureMode || showAct0KeyGate}
          data-connect-mode={isReady || showAct0KeyGate || undefined}
        >
          <div className="hi0-os-ob__mount-inner">
            {showAct0KeyGate && setupStep === 'gemini-guide' ? (
              <section
                className="hi0-os-ob__wizard-card hi0-os-ob__guide-card"
                aria-label={t('onboarding.os.geminiGuideTitle')}
              >
                <div className="hi0-os-ob__wizard-nav">
                  <ChromeButton
                    type="button"
                    className="hi0-os-ob__nav-link"
                    onClick={() => setSetupStep('login')}
                  >
                    <ArrowLeft size={13} strokeWidth={2} aria-hidden="true" />
                    <span>{t('onboarding.os.geminiGuideBackPasteCta')}</span>
                  </ChromeButton>
                  <Badge size="sm" tone="neutral">{t('onboarding.os.geminiGuideBadge')}</Badge>
                </div>

                <ol className="hi0-os-ob__guide-steps">
                  <li className="hi0-os-ob__guide-step">
                    <span className="hi0-os-ob__guide-num">1</span>
                    <div className="hi0-os-ob__guide-copy">
                      <strong>{t('onboarding.os.geminiGuideStep1Title')}</strong>
                      <span>{t('onboarding.os.geminiGuideStep1Desc')}</span>
                    </div>
                  </li>
                  <li className="hi0-os-ob__guide-step">
                    <span className="hi0-os-ob__guide-num">2</span>
                    <div className="hi0-os-ob__guide-copy">
                      <strong>{t('onboarding.os.geminiGuideStep2Title')}</strong>
                      <span>{t('onboarding.os.geminiGuideStep2Desc')}</span>
                    </div>
                  </li>
                  <li className="hi0-os-ob__guide-step">
                    <span className="hi0-os-ob__guide-num">3</span>
                    <div className="hi0-os-ob__guide-copy">
                      <strong>{t('onboarding.os.geminiGuideStep3Title')}</strong>
                      <span>{t('onboarding.os.geminiGuideStep3Desc')}</span>
                    </div>
                  </li>
                </ol>

                <div className="hi0-os-ob__guide-actions">
                  <ChromeButton
                    type="button"
                    className="hi0-os-ob__email-submit"
                    onClick={() => openOnboardingExternalUrl('https://aistudio.google.com/apikey')}
                  >
                    <span>{t('onboarding.os.geminiGuideOpenStudioCta')}</span>
                    <ExternalLink size={13} strokeWidth={2} aria-hidden="true" />
                  </ChromeButton>
                  <ChromeButton
                    type="button"
                    className="hi0-os-ob__quiet-skip"
                    onClick={() => setSetupStep('login')}
                  >
                    {t('onboarding.os.geminiGuideBackPasteCta')}
                  </ChromeButton>
                </div>
              </section>
            ) : showAct0KeyGate ? (
              <div className="hi0-os-ob__login-stack">
                <section
                  className="hi0-os-ob__auth-card hi0-os-ob__key-gate-card"
                  aria-label={t('onboarding.os.geminiKeyGateTitle')}
                >
                  <OnboardingByokBrainForm
                    active={open && showAct0KeyGate && setupStep === 'login'}
                    onSavedBrain={(summary) => void handleAct0BrainSaved(summary)}
                    renderGeminiPanel={() =>
                      geminiVoiceAlreadyReady ? (
                        <div className="hi0-os-ob__wake-ready">
                          <div className="hi0-os-ob__wake-verified-row">
                            <span className="hi0-os-ob__wake-verified-pill">
                              <Check size={13} strokeWidth={2.6} aria-hidden="true" />
                              <span>{t('onboarding.os.geminiKeyAlreadyConfigured')}</span>
                            </span>
                            <ChromeButton
                              type="button"
                              className="hi0-os-ob__key-link"
                              onClick={() => {
                                setEditingVoiceKey(true);
                                setVoiceKeyError(null);
                                requestAnimationFrame(() => geminiKeyInputRef.current?.focus());
                              }}
                            >
                              {t('onboarding.os.geminiKeyChangeLink')}
                            </ChromeButton>
                          </div>

                          {engineCheckPending ? (
                            <div
                              className="hi0-os-ob__wake-checking"
                              data-status="engine-checking"
                              role="status"
                              aria-live="polite"
                            >
                              <SpinnerIcon />
                              <span>{t('onboarding.os.subChecking')}</span>
                            </div>
                          ) : null}

                          <div className="hi0-os-ob__wake-actions">
                            <ChromeButton
                              type="button"
                              className="hi0-os-ob__email-submit hi0-os-ob__wake-primary"
                              data-action="wake-with-voice"
                              disabled={!directWakeAllowed}
                              onClick={() => handleDirectWakeClick(false)}
                            >
                              <Mic size={15} strokeWidth={2.1} aria-hidden="true" />
                              <span>{t('onboarding.voice.wakeCta')}</span>
                            </ChromeButton>
                            <ChromeButton
                              type="button"
                              className="hi0-os-ob__wake-silent"
                              data-action="wake-silent"
                              disabled={!directWakeAllowed}
                              onClick={() => handleDirectWakeClick(true)}
                            >
                              {t('onboarding.voice.silentCta')}
                            </ChromeButton>
                          </div>
                        </div>
                      ) : (
                        <form
                          className="hi0-os-ob__key-form"
                          onSubmit={(ev) => {
                            ev.preventDefault();
                            void handleVerifyGeminiKeyAndWake({ silent: false });
                          }}
                        >
                          <div className="hi0-os-ob__field-stack">
                            <div className="hi0-os-ob__field-head">
                              <label htmlFor={geminiKeyInputId} className="hi0-os-ob__field-label">
                                Gemini API Key
                              </label>
                              <ChromeButton
                                type="button"
                                className="hi0-os-ob__key-link"
                                data-action="open-gemini-guide"
                                onClick={() => setSetupStep('gemini-guide')}
                              >
                                <span>{t('onboarding.os.voiceGetKey')}</span>
                                <ChevronRight size={12.5} strokeWidth={2} aria-hidden="true" />
                              </ChromeButton>
                            </div>

                            <div className="hi0-os-ob__key-row">
                              <Input
                                ref={geminiKeyInputRef}
                                id={geminiKeyInputId}
                                name="gemini_api_key"
                                label="Gemini API Key"
                                hideLabel
                                type={showVoiceKey ? 'text' : 'password'}
                                className="hi0-os-ob__key-input hi0-os-ob__key-input--hero"
                                value={voiceKeyDraft}
                                disabled={savingVoiceKey}
                                autoComplete="off"
                                autoCorrect="off"
                                autoCapitalize="none"
                                spellCheck={false}
                                enterKeyHint="done"
                                aria-invalid={voiceKeyError ? 'true' : undefined}
                                aria-describedby={voiceKeyError ? geminiKeyErrorId : undefined}
                                placeholder={t('onboarding.os.geminiKeyPlaceholder')}
                                onChange={(ev) => {
                                  setVoiceKeyDraft(ev.target.value);
                                  if (voiceKeyError) {
                                    setVoiceKeyError(null);
                                    setVoiceKeyErrorCode(null);
                                  }
                                }}
                              />
                              <ChromeButton
                                type="button"
                                className="hi0-os-ob__key-eye"
                                aria-label={
                                  showVoiceKey
                                    ? t('onboarding.os.voiceHideKeyAria')
                                    : t('onboarding.os.voiceShowKeyAria')
                                }
                                aria-pressed={showVoiceKey}
                                onClick={() => setShowVoiceKey((v) => !v)}
                              >
                                {showVoiceKey ? (
                                  <EyeOff size={15} strokeWidth={1.9} aria-hidden="true" />
                                ) : (
                                  <Eye size={15} strokeWidth={1.9} aria-hidden="true" />
                                )}
                              </ChromeButton>
                            </div>
                          </div>

                          {voiceKeyError ? (
                            <div
                              id={geminiKeyErrorId}
                              className="hi0-os-ob__connect-err hi0-os-ob__key-err"
                              role="alert"
                              data-error-code={voiceKeyErrorCode ?? undefined}
                            >
                              {voiceKeyError}
                            </div>
                          ) : null}

                          {engineCheckPending ? (
                            <div
                              className="hi0-os-ob__wake-checking"
                              data-status="engine-checking"
                              role="status"
                              aria-live="polite"
                            >
                              <SpinnerIcon />
                              <span>{t('onboarding.os.subChecking')}</span>
                            </div>
                          ) : null}

                          <div className="hi0-os-ob__wake-actions">
                            <ChromeButton
                              type="submit"
                              className="hi0-os-ob__email-submit hi0-os-ob__wake-primary"
                              data-action="verify-gemini-key"
                              disabled={
                                savingVoiceKey || exiting || (!reconfigureMode && !directWakeAllowed)
                              }
                            >
                              <Mic size={15} strokeWidth={2.1} aria-hidden="true" />
                              <span>
                                {savingVoiceKey
                                  ? t('onboarding.os.authVerifying')
                                  : t('onboarding.voice.wakeCta')}
                              </span>
                            </ChromeButton>
                            <ChromeButton
                              type="button"
                              className="hi0-os-ob__wake-silent"
                              data-action="verify-gemini-key-silent"
                              disabled={
                                savingVoiceKey || exiting || (!reconfigureMode && !directWakeAllowed)
                              }
                              onClick={() => {
                                void handleVerifyGeminiKeyAndWake({ silent: true });
                              }}
                            >
                              {t('onboarding.voice.silentCta')}
                            </ChromeButton>
                          </div>
                        </form>
                      )
                    }
                  />
                </section>

                {reconfigureMode ? (
                  <ChromeButton
                    type="button"
                    className="hi0-os-ob__byo-entry hi0-os-ob__byo-entry--clean"
                    data-action="open-byo-flow"
                    onClick={() => setSetupStep('choose')}
                  >
                    <span>{t('onboarding.os.byoEntryLink')}</span>
                    <ArrowRight size={12.5} strokeWidth={2} aria-hidden="true" />
                  </ChromeButton>
                ) : null}

                <ChromeButton
                  type="button"
                  className="hi0-os-ob__byo-entry hi0-os-ob__byo-entry--clean"
                  data-action="open-external-mcp-flow"
                  onClick={() => setSetupStep('byo-agent')}
                >
                  <span>{t('onboarding.os.externalMcpOnlyLink')}</span>
                  <ArrowRight size={12.5} strokeWidth={2} aria-hidden="true" />
                </ChromeButton>
              </div>
            ) : !isReady ? (
              <div className="hi0-os-ob__card">
                {confirmed ? (
                  <WaveBackgroundCanvas
                    targetProgress={waveTarget}
                    energyMode={isReady ? 'done' : needsEngineRecovery || isError ? 'paused' : 'running'}
                    isDark={isDark}
                    reducedMotion={reducedMotion}
                  />
                ) : null}

                <div className="hi0-os-ob__content">
                  <div className="hi0-os-ob__header">
                    <span className="hi0-os-ob__card-title">{t('onboarding.os.cardTitle')}</span>
                    <div className="hi0-os-ob__header-right">
                      {downloadPct !== null ? (
                        <span className="hi0-os-ob__pct">{downloadPct}%</span>
                      ) : phaseHeaderLabel ? (
                        <span className="hi0-os-ob__phase-label">{phaseHeaderLabel}</span>
                      ) : null}
                    </div>
                  </div>

                  <div className="hi0-os-ob__list">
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

                        <div className="hi0-os-ob__inline-wrap" data-open={needsEngineRecovery}>
                          <div className="hi0-os-ob__inline-inner">
                            <div className="hi0-os-ob__inline-box">
                              <p className="hi0-os-ob__inline-desc">
                                {inlineEngineDescText}
                              </p>
                              <div className="hi0-os-ob__inline-actions">
                                {shouldShowEngineRecheckAction(engineState, {
                                  appleInstallerPhase: appleInstaller?.phase,
                                  wslNeedsReboot: wsl.needsReboot,
                                }) ? (
                                  <ChromeButton
                                    type="button"
                                    className="hi0-os-ob__sm-btn"
                                    onClick={() => {
                                      if (isWslEngine) wsl.clearError();
                                      void triggerBootstrapStart();
                                    }}
                                  >
                                    {t('onboarding.os.engineRecheck')}
                                  </ChromeButton>
                                ) : (
                                  <ChromeButton
                                    type="button"
                                    className="hi0-os-ob__sm-btn"
                                    disabled={
                                      isWslEngine
                                        ? wsl.busy
                                        : engineBusy ||
                                          appleInstaller?.phase === 'downloading' ||
                                          appleInstaller?.phase === 'verifying'
                                    }
                                    onClick={() => void handleInstallEngine()}
                                  >
                                    {isWslEngine ? wslBtnText : appleBtnText}
                                  </ChromeButton>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>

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

                  {isError && errorBarMessage
                    ? (() => {
                        const formattedError = formatUserError(errorBarMessage, {
                          fallbackMessage: t('onboarding.os.sError'),
                          locale,
                          context: 'setup',
                        });
                        const setupErrorForIssue =
                          formattedError.technicalDetail || formattedError.message;
                        return (
                          <div className="hi0-os-ob__error-bar" role="alert">
                            <div>{formattedError.message}</div>
                            <TechnicalDetailsDisclosure
                              compact
                              details={formattedError.technicalDetail}
                            />
                            <div className="hi0-os-ob__error-actions">
                              <Button
                                size="sm"
                                variant="secondary"
                                className="hi0-os-ob__error-action-btn"
                                disabled={errorActionBusy === 'copy'}
                                onClick={() =>
                                  void handleCopyOnboardingDiagnostics(
                                    formattedError.message,
                                    formattedError.technicalDetail,
                                  )
                                }
                              >
                                {errorCopiedKeys['ob-diag'] ? (
                                  <Check size={12} aria-hidden="true" />
                                ) : (
                                  <Copy size={12} aria-hidden="true" />
                                )}
                                <span>
                                  {errorCopiedKeys['ob-diag']
                                    ? t('settings.diagnostics.copied')
                                    : t('settings.diagnostics.copyDiagnostics')}
                                </span>
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                className="hi0-os-ob__error-action-btn"
                                onClick={() => void handleOpenOnboardingLogs()}
                              >
                                {errorCopiedKeys['ob-logs'] ? (
                                  <Check size={12} aria-hidden="true" />
                                ) : (
                                  <FolderOpen size={12} aria-hidden="true" />
                                )}
                                <span>
                                  {errorCopiedKeys['ob-logs']
                                    ? t('settings.diagnostics.copied')
                                    : t('settings.diagnostics.openLogs')}
                                </span>
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                className="hi0-os-ob__error-action-btn"
                                disabled={errorActionBusy === 'report'}
                                onClick={() =>
                                  void handleReportOnboardingIssue(setupErrorForIssue)
                                }
                              >
                                <Bug size={12} aria-hidden="true" />
                                <span>{t('settings.diagnostics.reportIssue')}</span>
                              </Button>
                            </div>
                          </div>
                        );
                      })()
                    : null}
                </div>
              </div>
            ) : setupStep === 'login' ? (
              /* Screen 0: Account-First Sign-In Hero */
              <div className="hi0-os-ob__login-stack">
                <section
                  className="hi0-os-ob__auth-card"
                  aria-label={t('onboarding.os.loginTitle')}
                >
                  <div className="hi0-os-ob__oauth-stack">
                    <ChromeButton
                      type="button"
                      className="hi0-os-ob__oauth-btn"
                      onClick={() => setCloudSoonNotice(true)}
                    >
                      <GoogleAuthMark />
                      <span>{t('onboarding.os.loginGoogle')}</span>
                    </ChromeButton>
                    <ChromeButton
                      type="button"
                      className="hi0-os-ob__oauth-btn"
                      onClick={() => setCloudSoonNotice(true)}
                    >
                      <GithubAuthMark />
                      <span>{t('onboarding.os.loginGithub')}</span>
                    </ChromeButton>
                  </div>

                  <div className="hi0-os-ob__divider">{t('onboarding.os.loginOrEmail')}</div>

                  <form
                    className="hi0-os-ob__email-form"
                    onSubmit={(ev) => {
                      ev.preventDefault();
                      setCloudSoonNotice(true);
                    }}
                  >
                    <input
                      type="email"
                      className="hi0-os-ob__email-input"
                      value={emailDraft}
                      placeholder={t('onboarding.os.loginEmailPlaceholder')}
                      aria-label={t('onboarding.os.loginEmailPlaceholder')}
                      autoComplete="email"
                      onChange={(ev) => setEmailDraft(ev.target.value)}
                    />
                    <ChromeButton type="submit" className="hi0-os-ob__email-submit">
                      {t('onboarding.os.loginEmailCta')}
                    </ChromeButton>
                  </form>

                  {cloudSoonNotice ? (
                    <p className="hi0-os-ob__cloud-note" role="status">
                      <strong>{t('onboarding.os.loginSoonTitle')}</strong> —{' '}
                      {t('onboarding.os.loginSoonBody')}
                    </p>
                  ) : null}
                </section>

                <ChromeButton
                  type="button"
                  className="hi0-os-ob__byo-entry"
                  data-action="open-byo-flow"
                  onClick={() => setSetupStep('choose')}
                >
                  <span>{t('onboarding.os.byoEntryLink')}</span>
                  <ArrowRight size={12.5} strokeWidth={2} aria-hidden="true" />
                </ChromeButton>
              </div>
            ) : setupStep === 'choose' ? (
              /* Step 1: Clean 2-Row Divided Card (Zero Nested Box-in-Box) */
              <section
                className="hi0-os-ob__wizard-card"
                aria-label={t('onboarding.os.chooseTitle')}
              >
                <div className="hi0-os-ob__wizard-nav">
                  <ChromeButton
                    type="button"
                    className="hi0-os-ob__nav-link"
                    onClick={() => setSetupStep('login')}
                  >
                    <ArrowLeft size={13} strokeWidth={2} aria-hidden="true" />
                    <span>{t('onboarding.os.backToLogin')}</span>
                  </ChromeButton>
                  <span className="hi0-os-ob__step-num">{t('onboarding.os.stepBadge1')}</span>
                </div>

                <div className="hi0-os-ob__choice-group">
                  <ChromeButton
                    type="button"
                    className="hi0-os-ob__choice-row"
                    data-choice="byo-agent"
                    disabled={connectingClients || exiting}
                    onClick={() => void handleUseExternalAgentEnter()}
                  >
                    <PlugZap size={17} strokeWidth={1.85} className="hi0-os-ob__choice-glyph" aria-hidden="true" />
                    <span className="hi0-os-ob__choice-copy">
                      <span className="hi0-os-ob__choice-title">
                        {t('onboarding.os.choiceAgentTitle')}
                      </span>
                      <span className="hi0-os-ob__choice-desc">
                        {t('onboarding.os.choiceAgentDesc')}
                      </span>
                    </span>
                    <ChevronRight size={15} className="hi0-os-ob__choice-arrow" aria-hidden="true" />
                  </ChromeButton>

                  <ChromeButton
                    type="button"
                    className="hi0-os-ob__choice-row"
                    data-choice="byok-brain"
                    onClick={() => setSetupStep('byok-brain')}
                  >
                    <KeyRound size={16.5} strokeWidth={1.85} className="hi0-os-ob__choice-glyph" aria-hidden="true" />
                    <span className="hi0-os-ob__choice-copy">
                      <span className="hi0-os-ob__choice-title">
                        {t('onboarding.os.choiceKeyTitle')}
                      </span>
                      <span className="hi0-os-ob__choice-desc">
                        {t('onboarding.os.choiceKeyDesc')}
                      </span>
                    </span>
                    <ChevronRight size={15} className="hi0-os-ob__choice-arrow" aria-hidden="true" />
                  </ChromeButton>
                </div>
              </section>
            ) : setupStep === 'byo-agent' ? (
              /* Step 2A: Connect Local External Agents */
              <section
                className="hi0-os-ob__connect-card"
                aria-label={t('onboarding.os.connectTitle')}
              >
                <div className="hi0-os-ob__connect-head">
                  <div className="hi0-os-ob__connect-head-left">
                    <ChromeButton
                      type="button"
                      className="hi0-os-ob__back-chip"
                      onClick={() => setSetupStep('choose')}
                    >
                      <ArrowLeft size={13} strokeWidth={2} aria-hidden="true" />
                      <span>{t('onboarding.os.backPrev')}</span>
                    </ChromeButton>
                    <span className="hi0-os-ob__card-title">{t('onboarding.os.connectTitle')}</span>
                  </div>
                  <Badge size="sm" tone={pendingSelectedClients.length > 0 ? 'info' : 'neutral'}>
                    {pendingSelectedClients.length > 0
                      ? t('onboarding.os.connectSelectedCount', {
                          count: pendingSelectedClients.length,
                        })
                      : t('onboarding.os.stepBadge2of2')}
                  </Badge>
                </div>

                <div className="hi0-os-ob__connect-body">
                  {visibleConnectClients.length > 0 ? (
                    <div
                      className="hi0-os-ob__orb-grid"
                      data-dense={visibleConnectClients.length > 5 || undefined}
                    >
                      {visibleConnectClients.map((client) => {
                        const meta = BUILTIN_AGENT_META[client.id];
                        const displayName = meta?.name ?? client.name;
                        const isChecked = selectedClientIds.includes(client.id);
                        const clientStatus = resolveBuiltinClientStatus(client);
                        const needsUpgrade = clientStatus === 'upgrade';
                        const statusTone = needsUpgrade
                          ? 'warn'
                          : isChecked
                            ? 'selected'
                            : 'idle';
                        const statusLabel = needsUpgrade
                          ? t('onboarding.os.connectStatusUpgrade')
                          : isChecked
                            ? t('onboarding.os.connectStatusSelected')
                            : t('onboarding.os.connectStatusAvailable');
                        return (
                          <ChromeButton
                            key={client.id}
                            type="button"
                            role="checkbox"
                            aria-checked={isChecked}
                            disabled={connectingClients}
                            className="hi0-os-ob__orb-tile"
                            data-selected={isChecked || undefined}
                            data-upgrade={needsUpgrade ? 'true' : undefined}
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
                          </ChromeButton>
                        );
                      })}
                    </div>
                  ) : !alreadyConnectedSummary && !awaitingHandshakeSummary ? (
                    <p className="hi0-os-ob__agent-empty">{t('onboarding.os.agentEmptyHint')}</p>
                  ) : null}

                  {hiddenConnectCount > 0 ? (
                    <ChromeButton
                      type="button"
                      className="hi0-os-ob__orb-more"
                      onClick={() => setShowAllConnectClients(true)}
                    >
                      {t('onboarding.os.connectMore', { count: hiddenConnectCount })}
                    </ChromeButton>
                  ) : null}

                  {connectError ? (
                    <div className="hi0-os-ob__connect-err" role="alert">
                      {connectError}
                    </div>
                  ) : null}
                </div>

                {alreadyConnectedSummary || awaitingHandshakeSummary ? (
                  <div className="hi0-os-ob__connect-footer">
                    {alreadyConnectedSummary ? (
                      <div className="hi0-os-ob__connected-note">
                        <Check size={13} strokeWidth={2.4} aria-hidden="true" />
                        <span>
                          {t('onboarding.os.connectConnectedSummary', {
                            names: alreadyConnectedSummary,
                          })}
                        </span>
                      </div>
                    ) : null}
                    {awaitingHandshakeSummary ? (
                      <div className="hi0-os-ob__awaiting-note">
                        <LoaderCircle size={12.5} className="hi0-os-ob__spin" aria-hidden="true" />
                        <span>
                          {t('settings.mcp.status.awaitingHandshake')}: {awaitingHandshakeSummary}
                        </span>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </section>
            ) : setupStep === 'byo-agent-handoff' ? (
              /* Step 2A-2: Non-blocking Activation Handoff with Per-Client Reload Steps */
              <section
                className="hi0-os-ob__connect-card hi0-os-ob__handoff-card"
                aria-label={t('onboarding.os.handoffTitle')}
              >
                <div className="hi0-os-ob__connect-head">
                  <div className="hi0-os-ob__connect-head-left">
                    <ChromeButton
                      type="button"
                      className="hi0-os-ob__back-chip"
                      onClick={() => setSetupStep('byo-agent')}
                    >
                      <ArrowLeft size={13} strokeWidth={2} aria-hidden="true" />
                      <span>{t('onboarding.os.backPrev')}</span>
                    </ChromeButton>
                    <span className="hi0-os-ob__card-title">
                      {t('onboarding.os.handoffTitle')}
                    </span>
                  </div>
                  <Badge
                    size="sm"
                    tone={
                      handoffClients.length > 0 &&
                      handoffClients.every(
                        (item) =>
                          item.client && resolveBuiltinClientState(item.client) === 'connected',
                      )
                        ? 'success'
                        : 'warning'
                    }
                  >
                    {handoffClients.length > 0 &&
                    handoffClients.every(
                      (item) =>
                        item.client && resolveBuiltinClientState(item.client) === 'connected',
                    )
                      ? t('settings.mcp.status.connected')
                      : t('settings.mcp.status.awaitingHandshake')}
                  </Badge>
                </div>

                <div className="hi0-os-ob__handoff-list">
                  {handoffClients.map(({ id, client, meta }) => {
                    const state = client
                      ? resolveBuiltinClientState(client)
                      : 'awaiting_handshake';
                    const isLive = state === 'connected';
                    const isAwaiting = state === 'awaiting_handshake';
                    const isOpening = openingClientId === id;
                    return (
                      <div
                        key={id}
                        className="hi0-os-ob__handoff-row"
                        data-client-id={id}
                        data-state={state}
                      >
                        <div className="hi0-os-ob__handoff-lead">
                          <span
                            className={`hi0-os-ob__handoff-orb ${meta.avClass}`}
                            aria-hidden="true"
                          >
                            <img
                              src={meta.iconUrl}
                              alt=""
                              className={
                                meta.invertIcon
                                  ? 'hi0-os-ob__handoff-icon hi0-os-ob__orb-icon--invert'
                                  : 'hi0-os-ob__handoff-icon'
                              }
                            />
                          </span>
                          <div className="hi0-os-ob__handoff-copy">
                            <div className="hi0-os-ob__handoff-head">
                              <span className="hi0-os-ob__handoff-name">{meta.name}</span>
                              <Badge
                                size="sm"
                                tone={isLive ? 'success' : isAwaiting ? 'warning' : 'neutral'}
                              >
                                {isLive
                                  ? t('settings.mcp.status.connected')
                                  : isAwaiting
                                    ? t('settings.mcp.status.awaitingHandshake')
                                    : t('settings.mcp.status.notConnected')}
                              </Badge>
                            </div>
                            <p className="hi0-os-ob__handoff-tip">
                              {t(meta.openTipKey, { name: meta.name })}
                            </p>
                            <p className="hi0-os-ob__handoff-hint">
                              {t(meta.connectHintKey, { name: meta.name })}
                            </p>
                          </div>
                        </div>
                        <ChromeButton
                          type="button"
                          className="hi0-os-ob__handoff-open-btn"
                          data-action="open-handoff-client"
                          disabled={isOpening}
                          onClick={() => void handleOpenHandoffClient(id)}
                        >
                          <ExternalLink size={12.5} strokeWidth={2} aria-hidden="true" />
                          <span>
                            {isOpening
                              ? t('onboarding.os.handoffOpeningClient')
                              : t('onboarding.os.handoffOpenClient')}
                          </span>
                        </ChromeButton>
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : setupStep === 'byok-brain' ? (
              /* Step 2B-1: Dedicated Provider Authentication */
              <section
                className="hi0-os-ob__wizard-card"
                aria-label={t('onboarding.os.brainTitle')}
              >
                <div className="hi0-os-ob__wizard-nav">
                  <ChromeButton
                    type="button"
                    className="hi0-os-ob__nav-link"
                    onClick={() => setSetupStep('choose')}
                  >
                    <ArrowLeft size={13} strokeWidth={2} aria-hidden="true" />
                    <span>{t('onboarding.os.backPrev')}</span>
                  </ChromeButton>
                  <span className="hi0-os-ob__step-num">{t('onboarding.os.stepBadge1')}</span>
                </div>

                <div className="hi0-os-ob__wizard-body">
                  <OnboardingByokBrainForm
                    active={open && isReady && setupStep === 'byok-brain'}
                    onSavedBrain={handleBrainSaved}
                  />
                </div>
              </section>
            ) : setupStep === 'byok-models' ? (
              /* Step 2B-2: Transparent Multi-Model System Configuration */
              <section
                className="hi0-os-ob__wizard-card hi0-os-ob__wizard-card--models"
                aria-label={t('onboarding.os.modelSysTitle')}
              >
                <div className="hi0-os-ob__wizard-nav">
                  <ChromeButton
                    type="button"
                    className="hi0-os-ob__nav-link"
                    onClick={() => setSetupStep('byok-brain')}
                  >
                    <ArrowLeft size={13} strokeWidth={2} aria-hidden="true" />
                    <span>{t('onboarding.os.backPrev')}</span>
                  </ChromeButton>
                  <span className="hi0-os-ob__step-num">
                    {savedBrain?.providerLabel
                      ? t('onboarding.os.modelSysVerifiedBadge', {
                          provider: savedBrain.providerLabel,
                        })
                      : t('onboarding.os.stepBadge2of2')}
                  </span>
                </div>

                <div className="hi0-os-ob__wizard-body">
                  <OnboardingModelSystemStep
                    active={open && isReady && setupStep === 'byok-models'}
                    savedBrain={savedBrain}
                    geminiVoiceConfigured={Boolean(managedProbe?.geminiConfigured)}
                    onChanged={onAgentChanged}
                    onFinish={handleEnterDesktop}
                  />
                </div>
              </section>
            ) : (
              /* Step 2B-2: Configure Live Duplex Voice (Gemini Live) */
              <section
                className="hi0-os-ob__wizard-card"
                aria-label={t('onboarding.os.voiceStepCardTitle')}
              >
                <div className="hi0-os-ob__wizard-nav">
                  <ChromeButton
                    type="button"
                    className="hi0-os-ob__nav-link"
                    onClick={() => setSetupStep('byok-brain')}
                  >
                    <ArrowLeft size={13} strokeWidth={2} aria-hidden="true" />
                    <span>{t('onboarding.os.backPrev')}</span>
                  </ChromeButton>
                  <span className="hi0-os-ob__step-num">{t('onboarding.os.stepBadge3of3')}</span>
                </div>

                <div className="hi0-os-ob__wizard-body">
                  {savedBrain || managedProbe?.configured ? (
                    <div className="hi0-os-ob__brain-status-line">
                      <Check size={13} strokeWidth={2.5} aria-hidden="true" />
                      <span>
                        {t('onboarding.os.voiceBrainSaved', {
                          provider:
                            savedBrain?.providerLabel ||
                            managedProbe?.activeProviderLabel ||
                            'AI',
                          model:
                            savedBrain?.model ||
                            managedProbe?.activeModelLabel ||
                            'default',
                        })}
                      </span>
                    </div>
                  ) : null}

                  {geminiVoiceAlreadyReady ? (
                    <div className="hi0-os-ob__voice-form" data-testid="gemini-voice-activation-card">
                      <div className="hi0-os-ob__voice-ready-row">
                        <span className="hi0-os-ob__voice-ready-title">
                          <CheckBadge />
                          <span>{t('onboarding.os.voiceAlreadyActive')}</span>
                        </span>
                        <div className="hi0-os-ob__voice-key-actions">
                          <ChromeButton
                            type="button"
                            className="hi0-os-ob__quiet-link"
                            disabled={clearingVoiceKey}
                            onClick={() => {
                              setVoiceKeyError(null);
                              setVoiceKeyErrorCode(null);
                              setEditingVoiceKey(true);
                            }}
                          >
                            {t('onboarding.os.voiceChangeKey')}
                          </ChromeButton>
                          <ChromeButton
                            type="button"
                            className="hi0-os-ob__quiet-link"
                            disabled={clearingVoiceKey}
                            onClick={() => void handleClearVoiceKey()}
                          >
                            {clearingVoiceKey
                              ? t('onboarding.os.voiceClearingKey')
                              : t('onboarding.os.voiceClearKey')}
                          </ChromeButton>
                        </div>
                      </div>

                      <div className="hi0-os-ob__voice-key-meta">
                        <span className="hi0-os-ob__vault-badge">
                          <ShieldCheck size={13} strokeWidth={2} aria-hidden="true" />
                          <span>{t(voiceVaultBadgeKey)}</span>
                        </span>
                        {geminiVaultStatus?.maskedKey ? (
                          <span className="hi0-os-ob__voice-key-masked">
                            {geminiVaultStatus.maskedKey}
                          </span>
                        ) : null}
                      </div>

                      {micCheckState === 'denied' ? (
                        <div className="hi0-os-ob__mic-denied" role="alert">
                          <span className="hi0-os-ob__mic-denied-title">
                            <MicOff size={14} strokeWidth={2} aria-hidden="true" />
                            <span>{t('onboarding.os.voiceMicDeniedTitle')}</span>
                          </span>
                          <span className="hi0-os-ob__mic-denied-body">
                            {micDeniedInstructions}
                          </span>
                          <div className="hi0-os-ob__mic-denied-actions">
                            <ChromeButton
                              type="button"
                              className="hi0-os-ob__quiet-link"
                              onClick={() => void startMicCheck()}
                            >
                              {t('onboarding.os.voiceMicRetry')}
                            </ChromeButton>
                            <ChromeButton
                              type="button"
                              className="hi0-os-ob__quiet-link"
                              onClick={handleEnterDesktop}
                            >
                              {t('onboarding.os.voiceFallbackText')}
                            </ChromeButton>
                          </div>
                        </div>
                      ) : (
                        <div className="hi0-os-ob__mic-card">
                          <div className="hi0-os-ob__mic-head">
                            <span className="hi0-os-ob__mic-label">
                              <Mic size={14} strokeWidth={2} aria-hidden="true" />
                              <span>{t('onboarding.os.voiceMicCheckTitle')}</span>
                            </span>
                            <ChromeButton
                              type="button"
                              className="hi0-os-ob__quiet-link"
                              disabled={micCheckState === 'checking'}
                              onClick={() => {
                                if (micCheckState === 'ready') {
                                  stopMicCheck();
                                  setMicCheckState('idle');
                                } else {
                                  void startMicCheck();
                                }
                              }}
                            >
                              {micCheckState === 'ready'
                                ? t('onboarding.os.voiceMicStopBtn')
                                : t('onboarding.os.voiceMicTestBtn')}
                            </ChromeButton>
                          </div>
                          <div
                            ref={micMeterTrackRef}
                            className="hi0-os-ob__mic-meter-track"
                            role="progressbar"
                            aria-label={t('onboarding.os.voiceMicCheckTitle')}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={0}
                          >
                            <div
                              ref={micMeterFillRef}
                              className="hi0-os-ob__mic-meter-fill"
                              style={{ width: '0%' }}
                            />
                          </div>
                          {micCheckState === 'ready' ? (
                            <span className="hi0-os-ob__mic-hint">
                              {t('onboarding.os.voiceMicReady')}
                            </span>
                          ) : null}
                        </div>
                      )}

                      <div className="hi0-os-ob__voice-cta-stack">
                        <ChromeButton
                          type="button"
                          className="hi0-os-ob__email-submit"
                          disabled={exiting || micCheckState === 'checking'}
                          onClick={() => void handleStartVoiceFromOnboarding()}
                        >
                          {t('onboarding.os.voiceStartSession')}
                        </ChromeButton>
                        <ChromeButton
                          type="button"
                          className="hi0-os-ob__quiet-skip"
                          disabled={exiting}
                          onClick={handleEnterDesktop}
                        >
                          {t('onboarding.os.voiceFallbackText')}
                        </ChromeButton>
                      </div>
                    </div>
                  ) : (
                    <form
                      className="hi0-os-ob__voice-form"
                      onSubmit={(ev) => {
                        ev.preventDefault();
                        void handleSaveVoiceAndEnter();
                      }}
                    >
                      <div className="hi0-os-ob__field-group">
                        <PasswordField
                          label={t('onboarding.os.voiceKeyLabel', { provider: 'Gemini' })}
                          labelAccessory={
                            <ChromeButton
                              type="button"
                              className="hi0-os-ob__key-link"
                              onClick={() =>
                                openOnboardingExternalUrl('https://aistudio.google.com/apikey')
                              }
                            >
                              <span>{t('onboarding.os.voiceGetKey')}</span>
                              <ExternalLink size={11.5} strokeWidth={2} aria-hidden="true" />
                            </ChromeButton>
                          }
                          className="hi0-os-ob__key-input"
                          value={voiceKeyDraft}
                          disabled={savingVoiceKey}
                          autoComplete="off"
                          placeholder="AIzaSy…"
                          revealAriaLabel={t('onboarding.os.voiceShowKeyAria')}
                          concealAriaLabel={t('onboarding.os.voiceHideKeyAria')}
                          error={voiceKeyError ?? undefined}
                          errorDataCode={voiceKeyErrorCode ?? undefined}
                          onChange={(ev) => {
                            setVoiceKeyDraft(ev.target.value);
                            if (voiceKeyError) {
                              setVoiceKeyError(null);
                              setVoiceKeyErrorCode(null);
                            }
                          }}
                        />

                        <span className="hi0-os-ob__vault-badge">
                          <ShieldCheck size={13} strokeWidth={2} aria-hidden="true" />
                          <span>{t(voiceVaultBadgeKey)}</span>
                        </span>
                      </div>

                      <ChromeButton
                        type="submit"
                        className="hi0-os-ob__email-submit"
                        disabled={savingVoiceKey || exiting}
                      >
                        {savingVoiceKey
                          ? t('onboarding.os.voiceValidating')
                          : hasVoiceDraft
                            ? t('onboarding.os.voiceValidateBtn')
                            : t('onboarding.os.voiceSkipFinish')}
                      </ChromeButton>

                      {hasVoiceDraft ? (
                        <ChromeButton
                          type="button"
                          className="hi0-os-ob__quiet-skip"
                          disabled={savingVoiceKey || exiting}
                          onClick={handleEnterDesktop}
                        >
                          {t('onboarding.os.voiceSkipFinish')}
                        </ChromeButton>
                      ) : null}
                    </form>
                  )}
                </div>
              </section>
            )}
          </div>
        </div>
      </main>

      {/* Bottom Anchored Primary Action + Quiet Secondary Line */}
      <footer className="hi0-os-ob__bottom">
        <ChromeButton
          type="button"
          className="hi0-os-ob__cta"
          data-hidden={hidePrimaryFooterCta || showAct0KeyGate || undefined}
          disabled={startingAction || exiting || connectingClients}
          onClick={() => {
            if (isReady) {
              if (setupStep === 'byo-agent') {
                void handleConnectAgentsContinue();
              } else if (setupStep === 'byo-agent-handoff') {
                handleEnterDesktop();
              }
            } else if (isError) {
              void handleRetryBootstrap();
            } else {
              void handleStartConfirm();
            }
          }}
        >
          {primaryCtaLabel}
        </ChromeButton>

        {(showAct0KeyGate || isReady) && setupStep === 'login' && !reconfigureMode ? (
          <div className="hi0-os-ob__skip-wrap">
            <ChromeButton
              type="button"
              className="hi0-os-ob__skip-btn"
              data-action="skip-onboarding"
              disabled={exiting || (showAct0KeyGate && !directWakeAllowed)}
              onClick={handleSkipAct0}
            >
              {t('onboarding.os.ctaSkipKey')}
            </ChromeButton>
          </div>
        ) : showAct0KeyGate ? null : isReady && setupStep === 'byo-agent' && pendingSelectedClients.length > 0 ? (
          <div className="hi0-os-ob__skip-wrap">
            <ChromeButton
              type="button"
              className="hi0-os-ob__skip-btn"
              disabled={connectingClients || exiting}
              onClick={handleEnterDesktop}
            >
              {t('onboarding.os.ctaSkipConnect')}
            </ChromeButton>
          </div>
        ) : !isReady ? (
          <div className="hi0-os-ob__ws" data-hidden={confirmed}>
            {editingDir ? (
              <div className="hi0-os-ob__ws-edit">
                <Input
                  type="text"
                  label={t('onboarding.os.wsPrefix')}
                  hideLabel
                  className="hi0-os-ob__ws-input"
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
                <ChromeButton
                  type="button"
                  className="hi0-os-ob__ws-link"
                  onClick={() => {
                    setChosenDir(draftDir.trim() || chosenDir);
                    setEditingDir(false);
                  }}
                >
                  {t('common.save')}
                </ChromeButton>
              </div>
            ) : (
              <>
                <span>{t('onboarding.os.wsPrefix')}</span>
                <code>{formatDisplayPath(chosenDir)}</code>
                <span>·</span>
                <ChromeButton
                  type="button"
                  className="hi0-os-ob__ws-link"
                  onClick={() => void handleChangeWorkspace()}
                >
                  {t('onboarding.os.wsChange')}
                </ChromeButton>
              </>
            )}
            {wsError ? <div className="hi0-os-ob__ws-err">{wsError}</div> : null}
          </div>
        ) : null}
      </footer>
      </div>
    </OverlayDialog>
  );
}
