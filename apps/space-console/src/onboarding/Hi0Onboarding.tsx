import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
import { selectSpaceDir, type SpaceSelectResponse } from '../settings/space-types';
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
  ensureOnboardingSpaceInitialized,
  requestBootstrapStart,
  runOnboardingPrewarm,
  shouldClearBootstrapStartError,
  type BootstrapStartResult,
  type RuntimeBootstrapSnapshot,
} from './bootstrap-start';
import {
  resolveOnboardingGeminiModel,
  runDirectWakeWithGeminiActivation,
  saveOnboardingGeminiKey,
} from './gemini-key-save';
import {
  canStartDirectWake,
  isAct0EngineCheckPending,
  resolveAct0PendingBrainWakeAction,
  resolveOnboardingExitAction,
} from './voice-bootstrap-state';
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
  onStartVoiceBootstrap?: (opts: {
    runtimeReady: boolean;
    silent?: boolean;
    skipLiveVoice?: boolean;
  }) => void;
  onStartVoiceSession?: () => void;
  onHeroOrbSlotChange?: (slot: { centerX: number; centerY: number } | null) => void;
  onClose?: () => void;
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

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
  activeProviderConfigured: boolean;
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
  onHeroOrbSlotChange,
  onClose,
}: Hi0OnboardingProps) {
  const { t, locale, setLocale } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;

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
  const [pendingAct0BrainWake, setPendingAct0BrainWake] = useState<SavedBrainSummary | null>(null);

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
  const spaceSelectStartedRef = useRef(false);
  const spaceInitializedRef = useRef(spaceInitialized);
  const prevSpaceInitializedPropRef = useRef(spaceInitialized);
  if (spaceInitialized !== prevSpaceInitializedPropRef.current) {
    prevSpaceInitializedPropRef.current = spaceInitialized;
    spaceInitializedRef.current = spaceInitialized;
  } else if (spaceInitialized) {
    spaceInitializedRef.current = true;
  }
  const spaceSelectInFlightRef = useRef<{
    dir: string;
    promise: Promise<SpaceSelectResponse>;
  } | null>(null);
  const [geminiVaultStatus, setGeminiVaultStatus] = useState<{
    configured: boolean;
    maskedKey?: string;
    storageBackend?: string;
    verifiedAt?: number;
  } | null>(null);
  const [micCheckState, setMicCheckState] = useState<'idle' | 'checking' | 'ready' | 'denied'>('idle');
  const [micLevel, setMicLevel] = useState(0);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micAudioCtxRef = useRef<AudioContext | null>(null);
  const micRafRef = useRef<number | null>(null);

  const stopMicCheck = useCallback(() => {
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
    setMicLevel(0);
  }, []);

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

  useEffect(() => {
    if (!spaceInitialized) {
      spaceSelectStartedRef.current = false;
    }
  }, [spaceInitialized]);

  const prewarmTargetDir = chosenDir || defaultSpaceDir || '';
  const onSpaceInitializedRef = useRef(onSpaceInitialized);
  onSpaceInitializedRef.current = onSpaceInitialized;

  const applySpaceInitialized = useCallback((resolvedDir: string) => {
    const alreadyInitialized = spaceInitializedRef.current;
    spaceInitializedRef.current = true;
    spaceSelectStartedRef.current = true;
    setChosenDir(resolvedDir);
    setDraftDir(resolvedDir);
    setWsError(null);
    if (!alreadyInitialized) {
      onSpaceInitializedRef.current(resolvedDir);
    }
  }, []);

  const selectSpaceDirDeduped = useCallback(
    (dir: string): Promise<SpaceSelectResponse> => {
      const trimmed = dir.trim();
      if (spaceSelectInFlightRef.current && spaceSelectInFlightRef.current.dir === trimmed) {
        return spaceSelectInFlightRef.current.promise;
      }
      const promise = selectSpaceDir(trimmed)
        .then((res) => {
          if (res.ok) {
            const resolvedDir = res.spaceDir?.trim() || trimmed;
            applySpaceInitialized(resolvedDir);
            return { ...res, ok: true, spaceDir: resolvedDir };
          }
          spaceSelectStartedRef.current = false;
          return { ok: false, error: res.error };
        })
        .catch((err: unknown) => {
          spaceSelectStartedRef.current = false;
          const msg = err instanceof Error ? err.message.trim() : '';
          return { ok: false, error: msg || undefined };
        })
        .finally(() => {
          if (spaceSelectInFlightRef.current?.promise === promise) {
            spaceSelectInFlightRef.current = null;
          }
        });
      spaceSelectInFlightRef.current = { dir: trimmed, promise };
      return promise;
    },
    [applySpaceInitialized],
  );

  const ensureSpaceInitialized = useCallback(
    () =>
      ensureOnboardingSpaceInitialized({
        reconfigureMode,
        isSpaceInitialized: () => spaceInitialized || spaceInitializedRef.current,
        candidateDir: editingDir ? draftDir : chosenDir || defaultSpaceDir || '',
        fetchFn: hubFetch,
        selectSpaceDir: selectSpaceDirDeduped,
        onSpaceSelected: applySpaceInitialized,
        onClearWsError: () => setWsError(null),
        onError: (message) => setWsError(message),
        fallbackError: t('onboarding.os.sError'),
      }),
    [
      applySpaceInitialized,
      chosenDir,
      defaultSpaceDir,
      draftDir,
      editingDir,
      reconfigureMode,
      selectSpaceDirDeduped,
      spaceInitialized,
      t,
    ],
  );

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
      hasStartedSpaceSelect: () => spaceSelectStartedRef.current,
      markSpaceSelectStarted: () => {
        spaceSelectStartedRef.current = true;
      },
      resetSpaceSelectStarted: () => {
        spaceSelectStartedRef.current = false;
      },
      spaceInitialized: spaceInitialized || spaceInitializedRef.current,
      targetDir: prewarmTargetDir,
      selectSpaceDir: selectSpaceDirDeduped,
      onSpaceSelected: applySpaceInitialized,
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
  }, [open, reconfigureMode, spaceInitialized, prewarmTargetDir, applySpaceInitialized, selectSpaceDirDeduped]);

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
    if (!open) return;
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
          const activeProviderConfigured = Boolean(data.configured);
          const anyConfigured = Boolean(
            activeProviderConfigured ||
              data.config?.hasApiKey ||
              data.config?.oauthConnected ||
              Object.values(entries).some((c) => Boolean(c?.hasApiKey || c?.oauthConnected)),
          );
          const activeId = data.config?.activeProvider || (geminiConfigured ? 'gemini' : '');
          setManagedProbe({
            configured: anyConfigured,
            activeProviderConfigured,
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
      if (/Bootstrap manager not configured/i.test(result.error)) {
        const syntheticReady: RuntimeBootstrapSnapshot = {
          phase: 'ready',
          ready: true,
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 100,
          speedBps: 0,
          error: null,
        };
        setBootstrap(syntheticReady);
        return { ok: true, bootstrap: syntheticReady };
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

  const needsEngineRecovery =
    isNeedEngine || (!reconfigureMode && Boolean(bootstrap?.needsReboot || wsl.needsReboot));

  const wslInstaller = wsl.installer;
  const activeEngineSnap = isWslEngine ? wslInstaller : isAppleEngine ? appleInstaller : null;
  const activeEngineSpeed = formatSpeed(activeEngineSnap?.speedBps ?? 0);
  const engineRecoverySub = needsEngineRecovery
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
    : '';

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

  const directWakeAllowedRef = useRef(directWakeAllowed);
  directWakeAllowedRef.current = directWakeAllowed;
  const isReadyRef = useRef(isReady);
  isReadyRef.current = isReady;
  const openRef = useRef(open);
  openRef.current = open;
  const setupStepRef = useRef(setupStep);
  setupStepRef.current = setupStep;
  const isEngineRecoveryOrErrorView = !reconfigureMode && (needsEngineRecovery || isError);

  const showAct0KeyGate =
    !isNeedEngine &&
    !bootstrap?.needsReboot &&
    !wsl.needsReboot &&
    bootstrap?.phase !== 'need_container_cli' &&
    bootstrap?.phase !== 'error' &&
    (setupStep === 'login' || setupStep === 'gemini-guide');

  const showAct0HeroOrb =
    open && !exiting && !wakingToAbyss && showAct0KeyGate && setupStep === 'login';
  const [heroOrbSlotEl, setHeroOrbSlotEl] = useState<HTMLDivElement | null>(null);

  useIsomorphicLayoutEffect(() => {
    if (!onHeroOrbSlotChange) return;
    if (!showAct0HeroOrb || !heroOrbSlotEl) {
      onHeroOrbSlotChange(null);
      return;
    }
    const sync = () => {
      const rect = heroOrbSlotEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      onHeroOrbSlotChange({
        centerX: Math.round(rect.left + rect.width / 2),
        centerY: Math.round(rect.top + rect.height / 2),
      });
    };
    sync();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    if (ro) {
      ro.observe(heroOrbSlotEl);
      if (heroOrbSlotEl.parentElement) ro.observe(heroOrbSlotEl.parentElement);
    }
    const scroller = heroOrbSlotEl.closest('.hi0-os-ob');
    scroller?.addEventListener('scroll', sync, { passive: true });
    window.addEventListener('resize', sync, { passive: true });
    return () => {
      ro?.disconnect();
      scroller?.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
      onHeroOrbSlotChange(null);
    };
  }, [heroOrbSlotEl, onHeroOrbSlotChange, showAct0HeroOrb]);

  const headingText = showAct0KeyGate
    ? setupStep === 'gemini-guide'
      ? t('onboarding.os.geminiGuideTitle')
      : t('onboarding.os.geminiKeyGateTitle')
    : !reconfigureMode && needsEngineRecovery
      ? t('onboarding.os.hNeedEngine')
      : !reconfigureMode && isError
        ? t('onboarding.os.hError')
        : setupStep === 'login'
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
                    : t('onboarding.os.voiceStepTitle');

  const subtitleText = showAct0KeyGate
    ? setupStep === 'gemini-guide'
      ? t('onboarding.os.geminiGuideSubtitle')
      : t('onboarding.os.geminiKeyGateSubtitle')
    : !reconfigureMode && needsEngineRecovery
      ? t('onboarding.os.sNeedEngine')
      : !reconfigureMode && isError
        ? t('onboarding.os.sError')
        : setupStep === 'login'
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
                    : t('onboarding.os.voiceStepSubtitle');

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
      setPendingAct0BrainWake(null);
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
    if (exiting || wakingToAbyss) return;
    const exitAction = resolveOnboardingExitAction({
      reconfigureMode,
      directWakeAllowed,
      isReady,
      hasVoiceBootstrap: Boolean(onStartVoiceBootstrap),
    });
    if (exitAction === 'block') return;
    if (exitAction === 'abyss' && onStartVoiceBootstrap) {
      setWakingToAbyss(true);
      onStartVoiceBootstrap({ runtimeReady: false, silent: true, skipLiveVoice: true });
      return;
    }
    setExiting(true);
    const delayMs = reducedMotion ? 120 : reconfigureMode ? 240 : 480;
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      onComplete();
    }, delayMs);
  }, [
    directWakeAllowed,
    exiting,
    isReady,
    onComplete,
    onStartVoiceBootstrap,
    reconfigureMode,
    reducedMotion,
    wakingToAbyss,
  ]);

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
        activeProviderConfigured: true,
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
        activeProviderConfigured: true,
        geminiConfigured: summary.includesLiveVoice || Boolean(prev?.geminiConfigured),
        activeProviderLabel: summary.providerLabel,
        activeModelLabel: summary.model,
      }));
      await awaitAgentChangedRefresh(onAgentChanged);
      if (!openRef.current || setupStepRef.current !== 'byok-brain') {
        setPendingAct0BrainWake(null);
        return;
      }
      if (isError) void triggerBootstrapStart({ recordStartError: false });
      if (!reconfigureMode && !directWakeAllowedRef.current) {
        setPendingAct0BrainWake(summary);
        return;
      }
      setPendingAct0BrainWake(null);
      if (!(await ensureSpaceInitialized())) {
        onCancelVoiceBootstrapPrep?.();
        return;
      }
      if (!reconfigureMode && !isReady && onStartVoiceBootstrap) {
        setWakingToAbyss(true);
        onStartVoiceBootstrap({ runtimeReady: false, silent: true, skipLiveVoice: !summary.includesLiveVoice });
      } else {
        handleEnterDesktop();
      }
    },
    [
      ensureSpaceInitialized,
      handleEnterDesktop,
      isError,
      isReady,
      onAgentChanged,
      onCancelVoiceBootstrapPrep,
      onStartVoiceBootstrap,
      reconfigureMode,
      triggerBootstrapStart,
    ],
  );

  useEffect(() => {
    const action = resolveAct0PendingBrainWakeAction({
      hasPendingWake: pendingAct0BrainWake !== null,
      open,
      reconfigureMode,
      setupStep,
      exiting,
      wakingToAbyss,
      isReady,
      isNeedEngine,
      isError,
      bootstrap,
      wslNeedsReboot: wsl.needsReboot,
      directWakeAllowed,
      hasVoiceBootstrapHandler: Boolean(onStartVoiceBootstrap),
    });
    if (action === 'none' || action === 'wait') return;
    if (action === 'clear') {
      setPendingAct0BrainWake(null);
      return;
    }
    const summary = pendingAct0BrainWake;
    setPendingAct0BrainWake(null);
    if (!summary) return;
    void (async () => {
      if (!(await ensureSpaceInitialized())) {
        onCancelVoiceBootstrapPrep?.();
        return;
      }
      if (action === 'wake_abyss' && onStartVoiceBootstrap) {
        setWakingToAbyss(true);
        onStartVoiceBootstrap({
          runtimeReady: false,
          silent: true,
          skipLiveVoice: !summary.includesLiveVoice,
        });
        return;
      }
      handleEnterDesktop();
    })();
  }, [
    bootstrap,
    directWakeAllowed,
    ensureSpaceInitialized,
    exiting,
    handleEnterDesktop,
    isError,
    isNeedEngine,
    isReady,
    onCancelVoiceBootstrapPrep,
    onStartVoiceBootstrap,
    open,
    pendingAct0BrainWake,
    reconfigureMode,
    setupStep,
    wakingToAbyss,
    wsl.needsReboot,
  ]);

  const handleSkipAct0 = useCallback(async () => {
    if (exiting || wakingToAbyss || (!reconfigureMode && !directWakeAllowed)) return;
    if (!(await ensureSpaceInitialized())) {
      onCancelVoiceBootstrapPrep?.();
      return;
    }
    if (!reconfigureMode && !isReady && onStartVoiceBootstrap) {
      setWakingToAbyss(true);
      onStartVoiceBootstrap({ runtimeReady: false, silent: true, skipLiveVoice: true });
      return;
    }
    handleEnterDesktop();
  }, [
    directWakeAllowed,
    ensureSpaceInitialized,
    exiting,
    handleEnterDesktop,
    isReady,
    onCancelVoiceBootstrapPrep,
    onStartVoiceBootstrap,
    reconfigureMode,
    wakingToAbyss,
  ]);

  // Act 0 Gemini API Key verification: unlocks audio + prewarms mic SYNCHRONOUSLY inside the user's
  // click stack before async Hub key validation, resolves the best Gemini model from discovered
  // models, persists provider config, and transitions straight into abyss awakening in a SINGLE click.
  const geminiVoiceAlreadyReady =
    Boolean(geminiVaultStatus?.configured || managedProbe?.geminiConfigured) && !editingVoiceKey;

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
          discoveredModels?: string[];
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

        const resolvedModel = await resolveOnboardingGeminiModel(
          keyData.discoveredModels,
          () =>
            fetchManagedProviderModels({
              providerId: 'gemini',
              apiKey: trimmedKey,
            }),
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
          activeProviderConfigured: true,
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

        if (!openRef.current) {
          if (!reconfigureMode) {
            onCancelVoiceBootstrapPrep?.();
          }
          return;
        }
        if (reconfigureMode) {
          if (directWakeAllowedRef.current) {
            handleEnterDesktop();
          }
          return;
        }
        if (onStartVoiceBootstrap && directWakeAllowedRef.current) {
          const spaceReady = await ensureSpaceInitialized();
          if (!spaceReady || !openRef.current || !directWakeAllowedRef.current) {
            onCancelVoiceBootstrapPrep?.();
            return;
          }
          setWakingToAbyss(true);
          onStartVoiceBootstrap({ runtimeReady: isReadyRef.current, silent });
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
      ensureSpaceInitialized,
      exiting,
      handleEnterDesktop,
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
    async (silent: boolean) => {
      if (!directWakeAllowed) return;
      if (exiting || savingVoiceKey || wakingToAbyss) return;

      const canStillWake = () => openRef.current && directWakeAllowedRef.current;

      const proceedToWake = () => {
        if (!canStillWake()) {
          if (!reconfigureMode) {
            onCancelVoiceBootstrapPrep?.();
          }
          return;
        }
        if (reconfigureMode) {
          handleEnterDesktop();
          return;
        }
        if (onStartVoiceBootstrap) {
          setWakingToAbyss(true);
          // Synchronously invoke inside the click stack so SpiritOrbDock resumes AudioContext & prewarms mic immediately
          onStartVoiceBootstrap({ runtimeReady: isReadyRef.current, silent });
          return;
        }
        if (!silent && onStartVoiceSession) {
          onStartVoiceSession();
          return;
        }
        handleEnterDesktop();
      };

      await runDirectWakeWithGeminiActivation({
        silent,
        reconfigureMode,
        geminiVoiceAlreadyReady,
        activeProviderConfigured: Boolean(managedProbe?.activeProviderConfigured),
        spaceInitialized: spaceInitialized || spaceInitializedRef.current,
        ensureSpaceInitialized,
        canProceed: canStillWake,
        onPrepareVoiceBootstrap,
        onCancelVoiceBootstrapPrep,
        onStartSaving: () => {
          setSavingVoiceKey(true);
          setVoiceKeyError(null);
          setVoiceKeyErrorCode(null);
        },
        onFinishSaving: () => {
          setSavingVoiceKey(false);
        },
        onError: (error, code) => {
          setVoiceKeyErrorCode(code ?? null);
          setVoiceKeyError(error);
        },
        fetchModels: () => fetchManagedProviderModels({ providerId: 'gemini' }),
        fetchFn: hubFetch,
        fallbackError: t('onboarding.os.voiceSaveError'),
        networkError: t('onboarding.os.voiceErrNetwork'),
        onActivated: async (resolvedModel) => {
          setManagedProbe({
            configured: true,
            activeProviderConfigured: true,
            geminiConfigured: true,
            activeProviderLabel: 'Gemini',
            activeModelLabel: resolvedModel,
          });
          void refreshManagedProviders();
          void refreshManagedStatus();
          void refreshGeminiVaultStatus();
          await awaitAgentChangedRefresh(onAgentChanged);
        },
        onProceed: proceedToWake,
      });
    },
    [
      directWakeAllowed,
      ensureSpaceInitialized,
      exiting,
      geminiVoiceAlreadyReady,
      handleEnterDesktop,
      managedProbe?.activeProviderConfigured,
      onAgentChanged,
      onCancelVoiceBootstrapPrep,
      onPrepareVoiceBootstrap,
      onStartVoiceBootstrap,
      onStartVoiceSession,
      reconfigureMode,
      refreshGeminiVaultStatus,
      savingVoiceKey,
      spaceInitialized,
      t,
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
        activeProviderConfigured: Boolean(prev?.activeProviderConfigured),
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
      const AudioCtx = window.AudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        micAudioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        const dataArray = new Uint8Array(analyser.fftSize);
        const tick = () => {
          analyser.getByteTimeDomainData(dataArray);
          let sum = 0;
          for (let i = 0; i < dataArray.length; i += 1) {
            const v = (dataArray[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / dataArray.length);
          setMicLevel(Math.min(100, Math.round(rms * 280)));
          micRafRef.current = window.requestAnimationFrame(tick);
        };
        micRafRef.current = window.requestAnimationFrame(tick);
      }
      setMicCheckState('ready');
      return true;
    } catch {
      stopMicCheck();
      setMicCheckState('denied');
      return false;
    }
  }, [stopMicCheck]);

  const handleStartVoiceFromOnboarding = useCallback(async () => {
    if (exiting || wakingToAbyss) return;
    const exitAction = resolveOnboardingExitAction({
      reconfigureMode,
      directWakeAllowed,
      isReady,
      hasVoiceBootstrap: Boolean(onStartVoiceBootstrap),
    });
    if (exitAction === 'block') return;
    if (micCheckState !== 'ready') {
      const granted = await startMicCheck();
      if (!granted) return;
    }
    stopMicCheck();
    if (exitAction === 'abyss' && onStartVoiceBootstrap) {
      setWakingToAbyss(true);
      onStartVoiceBootstrap({ runtimeReady: false, silent: false, skipLiveVoice: false });
      return;
    }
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
  }, [
    directWakeAllowed,
    exiting,
    isReady,
    micCheckState,
    onComplete,
    onStartVoiceBootstrap,
    onStartVoiceSession,
    reconfigureMode,
    reducedMotion,
    startMicCheck,
    stopMicCheck,
    wakingToAbyss,
  ]);

  const handleUseExternalAgentEnter = useCallback(async () => {
    if (exiting || connectingClients || wakingToAbyss) return;
    if (!reconfigureMode && !directWakeAllowed) return;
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
  }, [
    connectingClients,
    directWakeAllowed,
    exiting,
    handleEnterDesktop,
    onAgentChanged,
    reconfigureMode,
    wakingToAbyss,
  ]);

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
    if (exiting || connectingClients || wakingToAbyss) return;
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
  }, [
    connectingClients,
    exiting,
    handleEnterDesktop,
    hostClients,
    onAgentChanged,
    pendingSelectedClients,
    t,
    wakingToAbyss,
  ]);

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

  const wizardExitBlocked = !reconfigureMode && !directWakeAllowed;
  const footerExitBlocked =
    !isError &&
    wizardExitBlocked &&
    (setupStep === 'byo-agent-handoff' ||
      (setupStep === 'byo-agent' && pendingSelectedClients.length === 0));

  const showWizardCta =
    !needsEngineRecovery &&
    !isError &&
    (setupStep === 'byo-agent' || setupStep === 'byo-agent-handoff');

  const primaryCtaLabel = isError
    ? t('onboarding.os.ctaRetry')
    : isReady || showWizardCta
      ? setupStep === 'byo-agent-handoff'
        ? t('onboarding.os.handoffContinueDesktop')
        : connectingClients
          ? t('onboarding.os.ctaConnecting')
          : pendingSelectedClients.length > 0
            ? t('onboarding.os.ctaConnectEnter')
            : reconfigureMode
              ? t('onboarding.os.ctaFinishDone')
              : t('onboarding.os.ctaEnter')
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
        data-awakening={showAct0KeyGate && setupStep === 'login' ? 'true' : undefined}
        data-ready={isReady ? 'true' : undefined}
        data-step={setupStep}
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
        {showAct0HeroOrb ? (
          <div
            ref={setHeroOrbSlotEl}
            className="hi0-os-ob__hero-orb-slot"
            aria-hidden="true"
          />
        ) : null}
        <h1 className="hi0-os-ob__title">{headingText}</h1>
        <p className="hi0-os-ob__subtitle">{subtitleText}</p>

        <div
          className="hi0-os-ob__mount"
          data-shown={confirmed || reconfigureMode || showAct0KeyGate}
          data-connect-mode={isReady || showAct0KeyGate || !isEngineRecoveryOrErrorView || undefined}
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
              <div className="hi0-os-ob__login-stack hi0-os-ob__login-stack--awakening">
                <section
                  className="hi0-os-ob__awakening-gate"
                  aria-label={t('onboarding.os.geminiKeyGateTitle')}
                >
                  {geminiVoiceAlreadyReady ? (
                    <div className="hi0-os-ob__wake-ready">
                      <div className="hi0-os-ob__wake-verified-bar">
                        <span className="hi0-os-ob__wake-verified-pill">
                          <Check size={13.5} strokeWidth={2.6} aria-hidden="true" />
                          <span>{t('onboarding.os.geminiKeyAlreadyConfigured')}</span>
                        </span>
                        <ChromeButton
                          type="button"
                          className="hi0-os-ob__awakening-change-btn"
                          onClick={() => {
                            setEditingVoiceKey(true);
                            setVoiceKeyError(null);
                            requestAnimationFrame(() => geminiKeyInputRef.current?.focus());
                          }}
                        >
                          {t('onboarding.os.geminiKeyChangeLink')}
                        </ChromeButton>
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
                          type="button"
                          className="hi0-os-ob__wake-primary-pill"
                          data-action="wake-with-voice"
                          disabled={!directWakeAllowed || savingVoiceKey || exiting || wakingToAbyss}
                          onClick={() => {
                            void handleDirectWakeClick(false);
                          }}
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
                          className="hi0-os-ob__wake-silent-pill"
                          data-action="wake-silent"
                          disabled={!directWakeAllowed || savingVoiceKey || exiting || wakingToAbyss}
                          onClick={() => {
                            void handleDirectWakeClick(true);
                          }}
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
                      <div
                        className="hi0-os-ob__awakening-capsule"
                        data-invalid={voiceKeyError ? 'true' : undefined}
                      >
                        <Input
                          ref={geminiKeyInputRef}
                          id={geminiKeyInputId}
                          name="gemini_api_key"
                          label="Gemini API Key"
                          hideLabel
                          type={showVoiceKey ? 'text' : 'password'}
                          className="hi0-os-ob__awakening-input"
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
                        <div className="hi0-os-ob__awakening-trailing">
                          <ChromeButton
                            type="button"
                            className="hi0-os-ob__awakening-eye"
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
                          <span className="hi0-os-ob__awakening-sep" aria-hidden="true" />
                          <ChromeButton
                            type="button"
                            className="hi0-os-ob__awakening-get-key"
                            data-action="open-gemini-guide"
                            onClick={() => setSetupStep('gemini-guide')}
                          >
                            <span>{t('onboarding.os.voiceGetKey')}</span>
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
                          className="hi0-os-ob__wake-primary-pill"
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
                          className="hi0-os-ob__wake-silent-pill"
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
                  )}
                </section>

                <div className="hi0-os-ob__awakening-links">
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
                    onClick={() => setSetupStep(reconfigureMode ? 'byo-agent' : 'choose')}
                  >
                    <span>{t('onboarding.os.externalMcpOnlyLink')}</span>
                    <ArrowRight size={12.5} strokeWidth={2} aria-hidden="true" />
                  </ChromeButton>
                </div>
              </div>
            ) : !reconfigureMode && (needsEngineRecovery || isError) ? (
              <div className="hi0-os-ob__card">
                <div className="hi0-os-ob__content">
                  <div className="hi0-os-ob__header">
                    <span className="hi0-os-ob__card-title">
                      {needsEngineRecovery
                        ? t('onboarding.os.taskCheck')
                        : t('onboarding.os.cardTitle')}
                    </span>
                    <div className="hi0-os-ob__header-right">
                      {needsEngineRecovery && engineRecoverySub ? (
                        <span className="hi0-os-ob__phase-label">{engineRecoverySub}</span>
                      ) : null}
                    </div>
                  </div>

                  {needsEngineRecovery ? (
                    <div className="hi0-os-ob__recovery-body">
                      <div className="hi0-os-ob__inline-box">
                        <p className="hi0-os-ob__inline-desc">{inlineEngineDescText}</p>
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
                  ) : null}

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
                    <span>{t('onboarding.os.backPrev')}</span>
                  </ChromeButton>
                </div>

                <div className="hi0-os-ob__choice-group">
                  <ChromeButton
                    type="button"
                    className="hi0-os-ob__choice-row"
                    data-choice="byo-agent"
                    disabled={connectingClients || exiting || wakingToAbyss || wizardExitBlocked}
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
                    active={open && (isReady || !reconfigureMode) && setupStep === 'byok-brain'}
                    submitDisabled={!reconfigureMode && !isReady && !directWakeAllowed}
                    engineCheckPending={!reconfigureMode && !isReady && engineCheckPending}
                    onSavedBrain={(summary) =>
                      !reconfigureMode && !isReady
                        ? void handleAct0BrainSaved(summary)
                        : handleBrainSaved(summary)
                    }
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
                    finishDisabled={exiting || wakingToAbyss || wizardExitBlocked}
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
                              disabled={exiting || wakingToAbyss || wizardExitBlocked}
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
                            className="hi0-os-ob__mic-meter-track"
                            role="progressbar"
                            aria-label={t('onboarding.os.voiceMicCheckTitle')}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={micLevel}
                          >
                            <div
                              className="hi0-os-ob__mic-meter-fill"
                              style={{ width: `${micLevel}%` }}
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
                          disabled={
                            exiting ||
                            wakingToAbyss ||
                            micCheckState === 'checking' ||
                            wizardExitBlocked
                          }
                          onClick={() => void handleStartVoiceFromOnboarding()}
                        >
                          {t('onboarding.os.voiceStartSession')}
                        </ChromeButton>
                        <ChromeButton
                          type="button"
                          className="hi0-os-ob__quiet-skip"
                          disabled={exiting || wakingToAbyss || wizardExitBlocked}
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
                        disabled={
                          savingVoiceKey ||
                          exiting ||
                          wakingToAbyss ||
                          (!hasVoiceDraft && wizardExitBlocked)
                        }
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
                          disabled={savingVoiceKey || exiting || wakingToAbyss || wizardExitBlocked}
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
          data-hidden={(hidePrimaryFooterCta && !showWizardCta) || showAct0KeyGate || undefined}
          disabled={
            startingAction || exiting || wakingToAbyss || connectingClients || footerExitBlocked
          }
          onClick={() => {
            if (isError) {
              void handleRetryBootstrap();
            } else if (isReady || showWizardCta) {
              if (setupStep === 'byo-agent') {
                void handleConnectAgentsContinue();
              } else if (setupStep === 'byo-agent-handoff') {
                handleEnterDesktop();
              }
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
              disabled={exiting || startingAction || wakingToAbyss || wizardExitBlocked}
              onClick={() => void handleSkipAct0()}
            >
              {t('onboarding.os.ctaSkipKey')}
            </ChromeButton>
          </div>
        ) : showAct0KeyGate ? null : (isReady || showWizardCta) && setupStep === 'byo-agent' && pendingSelectedClients.length > 0 ? (
          <div className="hi0-os-ob__skip-wrap">
            <ChromeButton
              type="button"
              className="hi0-os-ob__skip-btn"
              disabled={connectingClients || exiting || wakingToAbyss || wizardExitBlocked}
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
          </div>
        ) : null}
        {wsError ? (
          <div className="hi0-os-ob__ws-err" role="alert">
            {wsError}
          </div>
        ) : null}
      </footer>
      </div>
    </OverlayDialog>
  );
}
