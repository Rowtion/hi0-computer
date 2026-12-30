import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { AlertCircle, CheckCircle2, Globe, RefreshCw, Shield, Trash2, X } from 'lucide-react';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { Alert, Badge, Button, ChromeButton, Input, SegmentedControl, useLiveAnnouncer } from '../ui';
import { useI18n, type LocaleId } from '../i18n';
import { useActionFeedback } from '../lib/action-feedback';
import { formatUserError, type FormattedUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import { hubMutate } from '../lib/hub-mutation';
import { setHubEgressMode, type NetworkEgressMode } from '../stores/hub-status-store';
import './settings-macos.css';

type ProxyMode = 'system' | 'custom' | 'off';
type ProxyAuthAction = 'keep' | 'replace' | 'clear';

interface ProxyAuthPayload {
  action: ProxyAuthAction;
  username?: string;
  password?: string;
}

interface SavedProxySnapshot {
  proxyMode: ProxyMode;
  proxyUrl: string;
  proxyBypass: string;
  proxyHasAuth: boolean;
  proxyUsername: string;
}

export interface NetworkProxyDraftActions {
  save: () => Promise<boolean>;
  discard: () => void;
}

type ProxyTestErrorCategory =
  | 'invalid_url'
  | 'unsupported_scheme'
  | 'auth_failed'
  | 'timeout'
  | 'unreachable'
  | 'proxy_error';

const DEFAULT_PROXY_BYPASS = 'localhost, 127.0.0.1, ::1';
const PROXY_TEST_CLIENT_TIMEOUT_MS = 8_500;

interface EgressLedgerEntry {
  id: number;
  timestamp: number;
  action: 'allowed' | 'blocked';
  method: 'CONNECT' | 'HTTP';
  host: string;
  port: number;
  source: 'container' | 'browser';
  reason?: string;
  detail?: string;
}

interface EgressLedgerResponse {
  ok?: boolean;
  entries?: EgressLedgerEntry[];
  counts?: { total: number; allowed: number; blocked: number };
}

type LedgerFilter = 'all' | 'allowed' | 'blocked';

function formatLedgerTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return '--:--:--';
  }
}

interface NetworkEgressStatus {
  ok?: boolean;
  firewallActive?: boolean;
  mode?: NetworkEgressMode;
  allowedDomains?: string[];
  resolvedIpCount?: number;
  error?: string;
}

interface PreferencesResponse {
  ok?: boolean;
  preferences?: {
    language: LocaleId;
    network?: {
      mode?: NetworkEgressMode | 'standard' | 'offline';
      allowedDomains?: string[];
      followHostProxy?: boolean;
      cnMirror?: boolean;
      proxyMode?: ProxyMode;
      proxyUrl?: string;
      proxyBypass?: string;
      proxyHasAuth?: boolean;
      proxyUsername?: string;
    };
  };
  egressStatus?: NetworkEgressStatus;
  restartRequired?: boolean;
  error?: string;
  category?: ProxyTestErrorCategory;
}

interface ProxyTestResponse {
  ok?: boolean;
  mode?: ProxyMode;
  usedProxy?: boolean;
  latencyMs?: number;
  proxyHost?: string | null;
  statusCode?: number;
  category?: ProxyTestErrorCategory;
  message?: string;
  detail?: string;
  error?: string;
}

interface ProxyFeedbackState {
  tone: 'ok' | 'error';
  message: string;
  technicalDetail?: string | null;
  fromTest?: boolean;
}

function normalizeClientEgressMode(raw: string | undefined): NetworkEgressMode {
  if (raw === 'allowlist') return 'allowlist';
  if (raw === 'none' || raw === 'offline') return 'none';
  return 'all';
}

function normalizeClientProxyMode(raw: string | undefined): ProxyMode {
  if (raw === 'custom') return 'custom';
  if (raw === 'off') return 'off';
  return 'system';
}

function redactProxyUrlCredentials(text: string): string {
  if (!text) return text;
  return text.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^\s/@?#]+)@/gi,
    '$1***@',
  );
}

function validateClientProxyUrl(
  raw: string,
):
  | { ok: true }
  | { ok: false; category: 'required' | 'invalid_url' | 'unsupported_scheme' | 'embedded_credentials' } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, category: 'required' };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i.test(trimmed)) {
    return { ok: false, category: 'embedded_credentials' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, category: 'invalid_url' };
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') {
    return { ok: false, category: 'unsupported_scheme' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, category: 'embedded_credentials' };
  }
  if (!parsed.hostname) {
    return { ok: false, category: 'invalid_url' };
  }
  return { ok: true };
}

export interface NetworkSettingsSectionProps {
  active: boolean;
  restarting?: boolean;
  onRestartVm?: () => void;
  onProxyDirtyChange?: (dirty: boolean) => void;
  proxyDraftActionsRef?: RefObject<NetworkProxyDraftActions | null>;
}

export function NetworkSettingsSection({
  active,
  restarting = false,
  onRestartVm,
  onProxyDirtyChange,
  proxyDraftActionsRef,
}: NetworkSettingsSectionProps) {
  const { t, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
  const { notifyWarning } = useActionFeedback();
  const [egressMode, setEgressMode] = useState<NetworkEgressMode>('all');
  const [allowedDomains, setAllowedDomains] = useState<string[]>([]);
  const [domainDraft, setDomainDraft] = useState('');
  const [egressError, setEgressError] = useState<FormattedUserError | null>(null);
  const [savingNetwork, setSavingNetwork] = useState(false);
  const [restartRequired, setRestartRequired] = useState(false);
  const [savedProxy, setSavedProxy] = useState<SavedProxySnapshot>({
    proxyMode: 'system',
    proxyUrl: '',
    proxyBypass: DEFAULT_PROXY_BYPASS,
    proxyHasAuth: false,
    proxyUsername: '',
  });
  const [proxyMode, setProxyMode] = useState<ProxyMode>('system');
  const [proxyUrl, setProxyUrl] = useState('');
  const [proxyBypass, setProxyBypass] = useState(DEFAULT_PROXY_BYPASS);
  const [proxyUsername, setProxyUsername] = useState('');
  const [proxyPassword, setProxyPassword] = useState('');
  const [proxyAuthAction, setProxyAuthAction] = useState<ProxyAuthAction>('keep');
  const [proxyUrlError, setProxyUrlError] = useState<string | undefined>(undefined);
  const [proxyFeedback, setProxyFeedback] = useState<ProxyFeedbackState | null>(null);
  const [savingProxy, setSavingProxy] = useState(false);
  const [testingProxy, setTestingProxy] = useState(false);
  const [ledgerFilter, setLedgerFilter] = useState<LedgerFilter>('all');
  const [ledgerEntries, setLedgerEntries] = useState<EgressLedgerEntry[]>([]);
  const [ledgerCounts, setLedgerCounts] = useState<{ total: number; allowed: number; blocked: number }>({
    total: 0,
    allowed: 0,
    blocked: 0,
  });
  const [loadingLedger, setLoadingLedger] = useState(false);
  const [quickAllowFocusTick, setQuickAllowFocusTick] = useState(0);
  const domainInputRef = useRef<HTMLInputElement>(null);
  const proxyUrlInputRef = useRef<HTMLInputElement>(null);
  const proxyPasswordInputRef = useRef<HTMLInputElement>(null);
  const proxyTestAbortRef = useRef<AbortController | null>(null);
  const proxyTestInFlightRef = useRef(false);
  const ledgerRegionRef = useRef<HTMLDivElement>(null);
  const quickAllowBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingQuickAllowFocusRef = useRef<{
    originEntryId: string;
    nextEntryIds: string[];
    prevEntryIds: string[];
    outcome: 'pending' | 'succeeded' | 'failed';
  } | null>(null);

  const normalizedDraftUrl = proxyUrl.trim();
  const normalizedDraftBypass = proxyBypass.trim();
  const normalizedDraftUsername = proxyUsername.trim();
  const authDirty = savedProxy.proxyHasAuth
    ? proxyAuthAction === 'clear' ||
      (proxyAuthAction === 'replace' &&
        (proxyPassword.length > 0 || normalizedDraftUsername !== savedProxy.proxyUsername)) ||
      (proxyAuthAction === 'keep' && normalizedDraftUsername !== savedProxy.proxyUsername)
    : normalizedDraftUsername.length > 0 || proxyPassword.length > 0;
  const isProxyDirty =
    proxyMode === 'custom' &&
    (savedProxy.proxyMode !== 'custom' ||
      normalizedDraftUrl !== savedProxy.proxyUrl ||
      normalizedDraftBypass !== savedProxy.proxyBypass ||
      authDirty);

  const errorBoundToDomainField = egressMode === 'allowlist';
  const domainFieldError =
    errorBoundToDomainField && egressError
      ? egressError.hint
        ? `${egressError.summary} ${egressError.hint}`
        : egressError.summary
      : undefined;

  const getProxyValidationMessage = useCallback(
    (category: 'required' | 'invalid_url' | 'unsupported_scheme' | 'embedded_credentials'): string => {
      if (category === 'required') return t('settings.network.proxyValidationRequired');
      if (category === 'unsupported_scheme') {
        return t('settings.network.proxyValidationUnsupportedScheme');
      }
      if (category === 'embedded_credentials') {
        return t('settings.network.proxyValidationEmbeddedCredentials');
      }
      return t('settings.network.proxyValidationInvalid');
    },
    [t],
  );

  const applySavedProxySnapshot = useCallback(
    (network?: {
      proxyMode?: ProxyMode;
      proxyUrl?: string;
      proxyBypass?: string;
      proxyHasAuth?: boolean;
      proxyUsername?: string;
    }) => {
      const nextSaved: SavedProxySnapshot = {
        proxyMode: normalizeClientProxyMode(network?.proxyMode),
        proxyUrl: typeof network?.proxyUrl === 'string' ? network.proxyUrl.trim() : '',
        proxyBypass:
          typeof network?.proxyBypass === 'string' && network.proxyBypass.trim().length > 0
            ? network.proxyBypass.trim()
            : DEFAULT_PROXY_BYPASS,
        proxyHasAuth: Boolean(network?.proxyHasAuth),
        proxyUsername:
          network?.proxyHasAuth && typeof network?.proxyUsername === 'string'
            ? network.proxyUsername
            : '',
      };
      setSavedProxy(nextSaved);
      setProxyMode(nextSaved.proxyMode);
      setProxyUrl(nextSaved.proxyUrl);
      setProxyBypass(nextSaved.proxyBypass);
      setProxyUsername(nextSaved.proxyUsername);
      setProxyPassword('');
      setProxyAuthAction('keep');
    },
    [],
  );

  const buildProxyAuthPayload = useCallback((): ProxyAuthPayload => {
    const trimmedUser = proxyUsername.trim();
    if (proxyAuthAction === 'clear') {
      return { action: 'clear' };
    }
    if (proxyAuthAction === 'replace') {
      if (savedProxy.proxyHasAuth && proxyPassword.length === 0) {
        return trimmedUser !== savedProxy.proxyUsername
          ? { action: 'keep', username: trimmedUser }
          : { action: 'keep' };
      }
      return {
        action: 'replace',
        username: trimmedUser,
        password: proxyPassword,
      };
    }
    if (savedProxy.proxyHasAuth && trimmedUser !== savedProxy.proxyUsername) {
      return { action: 'keep', username: trimmedUser };
    }
    return { action: 'keep' };
  }, [proxyAuthAction, proxyPassword, proxyUsername, savedProxy.proxyHasAuth, savedProxy.proxyUsername]);

  const getProxyTestErrorMessage = useCallback(
    (category?: ProxyTestErrorCategory, fallback?: string): string => {
      switch (category) {
        case 'auth_failed':
          return t('settings.network.proxyErrorAuth');
        case 'timeout':
          return t('settings.network.proxyErrorTimeout');
        case 'unreachable':
          return t('settings.network.proxyErrorUnreachable');
        case 'unsupported_scheme':
          return t('settings.network.proxyValidationUnsupportedScheme');
        case 'invalid_url':
          return t('settings.network.proxyValidationInvalid');
        default:
          return fallback
            ? redactProxyUrlCredentials(fallback)
            : t('settings.network.proxyErrorGeneric');
      }
    },
    [t],
  );

  const loadPreferences = useCallback(async () => {
    try {
      const res = await hubFetch('/api/system/preferences');
      if (!res.ok) return;
      const data = (await res.json()) as PreferencesResponse;
      if (data.ok && data.preferences) {
        const mode = normalizeClientEgressMode(data.preferences.network?.mode);
        setEgressMode(mode);
        setHubEgressMode(mode);
        setAllowedDomains(
          Array.isArray(data.preferences.network?.allowedDomains)
            ? data.preferences.network.allowedDomains
            : [],
        );
        applySavedProxySnapshot(data.preferences.network);
        setProxyUrlError(undefined);
        setProxyFeedback(null);
        setEgressError(
          data.egressStatus?.error
            ? formatUserError(data.egressStatus.error, {
                fallbackMessage: t('settings.network.applyError'),
                locale,
                context: 'networkPolicy',
              })
            : null,
        );
        setRestartRequired(Boolean(data.restartRequired));
      }
    } catch {
      // Ignore while booting
    }
  }, [applySavedProxySnapshot, locale, t]);

  const loadLedger = useCallback(
    async (filterOverride?: LedgerFilter) => {
      const targetFilter = filterOverride ?? ledgerFilter;
      setLoadingLedger(true);
      try {
        const qs = new URLSearchParams({ limit: '60' });
        if (targetFilter !== 'all') {
          qs.set('action', targetFilter);
        }
        const res = await hubFetch(`/api/system/egress/ledger?${qs.toString()}`);
        if (!res.ok) return;
        const data = (await res.json()) as EgressLedgerResponse;
        if (data.ok) {
          setLedgerEntries(Array.isArray(data.entries) ? data.entries : []);
          if (data.counts) {
            setLedgerCounts({
              total: Number(data.counts.total) || 0,
              allowed: Number(data.counts.allowed) || 0,
              blocked: Number(data.counts.blocked) || 0,
            });
          }
        }
      } catch {
        // Ignore transient polling errors
      } finally {
        setLoadingLedger(false);
      }
    },
    [ledgerFilter],
  );

  const handleClearLedger = useCallback(async () => {
    const result = await hubMutate('/api/system/egress/ledger', { method: 'DELETE' });
    if (result.ok) {
      setLedgerEntries([]);
      setLedgerCounts({ total: 0, allowed: 0, blocked: 0 });
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void loadPreferences();
  }, [active, loadPreferences]);

  useEffect(() => {
    return () => {
      proxyTestAbortRef.current?.abort();
      proxyTestAbortRef.current = null;
      proxyTestInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    void loadLedger();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadLedger();
      }
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [active, loadLedger]);

  useEffect(() => {
    if (egressError && !errorBoundToDomainField) {
      const message = egressError.hint
        ? `${egressError.summary} ${egressError.hint}`
        : egressError.summary;
      announce(message, { politeness: 'assertive' });
    }
  }, [announce, egressError, errorBoundToDomainField]);

  useEffect(() => {
    if (restartRequired) {
      announce(t('settings.resources.restartNotice'), { politeness: 'polite' });
    }
  }, [announce, restartRequired, t]);

  useEffect(() => {
    if (savingNetwork) return;
    const pending = pendingQuickAllowFocusRef.current;
    if (!pending || pending.outcome === 'pending') return;

    pendingQuickAllowFocusRef.current = null;

    const region = ledgerRegionRef.current;
    const activeEl = document.activeElement;
    const focusWithinLedgerOrBody =
      !activeEl ||
      activeEl === document.body ||
      activeEl === document.documentElement ||
      (region ? region.contains(activeEl) : false);
    if (!focusWithinLedgerOrBody) return;

    if (pending.outcome === 'failed') {
      const originBtn = quickAllowBtnRefs.current.get(pending.originEntryId);
      if (originBtn && !originBtn.disabled && originBtn.isConnected) {
        originBtn.focus();
        return;
      }
      region?.focus({ preventScroll: true });
      return;
    }

    for (const candidateId of [...pending.nextEntryIds, ...pending.prevEntryIds]) {
      const candidateBtn = quickAllowBtnRefs.current.get(candidateId);
      if (candidateBtn && !candidateBtn.disabled && candidateBtn.isConnected) {
        candidateBtn.focus();
        return;
      }
    }
    region?.focus({ preventScroll: true });
  }, [savingNetwork, quickAllowFocusTick]);

  const saveNetworkPolicy = async (next: {
    mode?: NetworkEgressMode;
    allowedDomains?: string[];
  }): Promise<boolean> => {
    if (savingNetwork) return false;
    const prevMode = egressMode;
    const prevDomains = allowedDomains;
    const targetMode = next.mode ?? egressMode;
    const targetDomains = next.allowedDomains ?? allowedDomains;
    const rollback = (rawError: unknown) => {
      const formatted = formatUserError(rawError, {
        fallbackMessage: t('settings.network.applyError'),
        locale,
        context: 'networkPolicy',
      });
      setEgressMode(prevMode);
      setHubEgressMode(prevMode);
      setAllowedDomains(prevDomains);
      setEgressError(formatted);
      notifyWarning(formatted.summary, formatted.hint || undefined);
    };
    setEgressMode(targetMode);
    setHubEgressMode(targetMode);
    setAllowedDomains(targetDomains);
    setEgressError(null);
    setSavingNetwork(true);
    try {
      let errorRecord: Record<string, unknown> | null = null;
      const result = await hubMutate<PreferencesResponse>('/api/system/preferences', {
        method: 'PUT',
        json: {
          language: locale,
          network: {
            mode: targetMode,
            allowedDomains: targetDomains,
          },
        },
        validate: (d) =>
          Boolean(
            d &&
              typeof d === 'object' &&
              (d as PreferencesResponse).ok &&
              (d as PreferencesResponse).preferences?.network,
          ),
        onErrorPayload: (record) => {
          errorRecord = record;
        },
      });
      if (result.ok) {
        const data = result.data;
        const applied = normalizeClientEgressMode(data.preferences!.network!.mode);
        setEgressMode(applied);
        setHubEgressMode(applied);
        setAllowedDomains(
          Array.isArray(data.preferences!.network!.allowedDomains)
            ? data.preferences!.network!.allowedDomains
            : [],
        );
        const statusErr = data.egressStatus?.error
          ? formatUserError(data.egressStatus.error, {
              fallbackMessage: t('settings.network.applyError'),
              locale,
              context: 'networkPolicy',
            })
          : null;
        setEgressError(statusErr);
        setRestartRequired(Boolean(data.restartRequired));
        if (statusErr) {
          notifyWarning(statusErr.summary, statusErr.hint || undefined);
        }
        return true;
      }
      const errData = errorRecord as PreferencesResponse | null;
      rollback(errData?.egressStatus?.error ?? result.error);
      return false;
    } finally {
      setSavingNetwork(false);
    }
  };

  const saveProxySettings = useCallback(
    async (
      overrides?: Partial<{ proxyMode: ProxyMode; proxyUrl: string; proxyBypass: string }>,
      opts?: { silentSavedStatus?: boolean },
    ): Promise<boolean> => {
      if (savingProxy) return false;
      const targetMode = overrides?.proxyMode ?? proxyMode;
      const targetUrl = (overrides?.proxyUrl ?? proxyUrl).trim();
      const targetBypass = (overrides?.proxyBypass ?? proxyBypass).trim();

      if (targetMode === 'custom') {
        const check = validateClientProxyUrl(targetUrl);
        if (!check.ok) {
          const msg = getProxyValidationMessage(check.category);
          setProxyUrlError(msg);
          setProxyFeedback(null);
          proxyUrlInputRef.current?.focus();
          return false;
        }
      }

      const prevMode = proxyMode;
      setProxyUrlError(undefined);
      setSavingProxy(true);
      try {
        const networkPayload: Record<string, unknown> =
          targetMode === 'custom'
            ? {
                proxyMode: 'custom',
                proxyUrl: targetUrl,
                proxyBypass: targetBypass,
                proxyAuth: buildProxyAuthPayload(),
              }
            : {
                proxyMode: targetMode,
              };
        let errorRecord: Record<string, unknown> | null = null;
        const result = await hubMutate<PreferencesResponse>('/api/system/preferences', {
          method: 'PUT',
          json: {
            language: locale,
            network: networkPayload,
          },
          validate: (d) =>
            Boolean(
              d &&
                typeof d === 'object' &&
                (d as PreferencesResponse).ok &&
                (d as PreferencesResponse).preferences?.network,
            ),
          onErrorPayload: (record) => {
            errorRecord = record;
          },
        });
        if (!result.ok) {
          if (result.status === 0) {
            setProxyMode(prevMode);
            const safeDetail = redactProxyUrlCredentials(result.error);
            setProxyFeedback({
              tone: 'error',
              message: t('settings.network.proxySaveError'),
              technicalDetail: safeDetail,
            });
            notifyWarning(t('settings.network.proxySaveError'));
            return false;
          }
          const errData = errorRecord as PreferencesResponse | null;
          if (
            targetMode === 'custom' &&
            (errData?.category === 'invalid_url' || errData?.category === 'unsupported_scheme')
          ) {
            const msg = getProxyValidationMessage(errData.category);
            setProxyUrlError(msg);
            proxyUrlInputRef.current?.focus();
          } else {
            setProxyMode(prevMode);
            const safeMsg = errData?.error
              ? redactProxyUrlCredentials(errData.error)
              : t('settings.network.proxySaveError');
            setProxyFeedback({ tone: 'error', message: safeMsg });
            notifyWarning(t('settings.network.proxySaveError'), safeMsg);
          }
          return false;
        }

        applySavedProxySnapshot(result.data.preferences!.network!);
        if (!opts?.silentSavedStatus) {
          setProxyFeedback({
            tone: 'ok',
            message: t('settings.network.proxySaved'),
          });
          announce(t('settings.network.proxySaved'), { politeness: 'polite' });
        }
        return true;
      } finally {
        setSavingProxy(false);
      }
    },
    [
      announce,
      applySavedProxySnapshot,
      buildProxyAuthPayload,
      getProxyValidationMessage,
      locale,
      notifyWarning,
      proxyBypass,
      proxyMode,
      proxyUrl,
      savingProxy,
      t,
    ],
  );

  const handleDiscardProxyDraft = useCallback(() => {
    if (proxyTestAbortRef.current) {
      proxyTestAbortRef.current.abort();
      proxyTestAbortRef.current = null;
      proxyTestInFlightRef.current = false;
      setTestingProxy(false);
    }
    setProxyMode(savedProxy.proxyMode);
    setProxyUrl(savedProxy.proxyUrl);
    setProxyBypass(savedProxy.proxyBypass);
    setProxyUsername(savedProxy.proxyUsername);
    setProxyPassword('');
    setProxyAuthAction('keep');
    setProxyUrlError(undefined);
    setProxyFeedback(null);
  }, [savedProxy]);

  useEffect(() => {
    onProxyDirtyChange?.(isProxyDirty);
  }, [isProxyDirty, onProxyDirtyChange]);

  useEffect(() => {
    return () => {
      onProxyDirtyChange?.(false);
    };
  }, [onProxyDirtyChange]);

  useEffect(() => {
    if (!proxyDraftActionsRef) return;
    proxyDraftActionsRef.current = {
      save: () => saveProxySettings(),
      discard: handleDiscardProxyDraft,
    };
    return () => {
      proxyDraftActionsRef.current = null;
    };
  }, [handleDiscardProxyDraft, proxyDraftActionsRef, saveProxySettings]);

  const handleProxyModeChange = (nextRaw: string) => {
    const nextMode = normalizeClientProxyMode(nextRaw);
    if (nextMode === proxyMode || savingProxy) return;

    if (proxyTestAbortRef.current) {
      proxyTestAbortRef.current.abort();
      proxyTestAbortRef.current = null;
      proxyTestInFlightRef.current = false;
      setTestingProxy(false);
    }

    setProxyMode(nextMode);
    setProxyUrlError(undefined);
    setProxyFeedback(null);

    if (nextMode === 'custom') {
      if (!proxyBypass.trim()) {
        setProxyBypass(DEFAULT_PROXY_BYPASS);
      }
      return;
    }

    void saveProxySettings({ proxyMode: nextMode }, { silentSavedStatus: true });
  };

  const handleTestProxyConnection = async () => {
    if (proxyTestInFlightRef.current || testingProxy) return;

    if (proxyMode === 'custom') {
      const check = validateClientProxyUrl(proxyUrl);
      if (!check.ok) {
        const msg = getProxyValidationMessage(check.category);
        setProxyUrlError(msg);
        setProxyFeedback(null);
        proxyUrlInputRef.current?.focus();
        return;
      }
    }

    setProxyUrlError(undefined);
    setProxyFeedback(null);
    proxyTestInFlightRef.current = true;
    setTestingProxy(true);

    const controller = new AbortController();
    proxyTestAbortRef.current = controller;
    const timeoutId = window.setTimeout(() => {
      controller.abort();
    }, PROXY_TEST_CLIENT_TIMEOUT_MS);

    try {
      let errorRecord: Record<string, unknown> | null = null;
      const result = await hubMutate<ProxyTestResponse>('/api/system/network/proxy-test', {
        method: 'POST',
        init: { signal: controller.signal },
        json: {
          proxyMode,
          ...(proxyMode === 'custom'
            ? {
                proxyUrl: proxyUrl.trim(),
                proxyBypass: proxyBypass.trim(),
                proxyAuth: buildProxyAuthPayload(),
              }
            : {}),
        },
        validate: (d) => Boolean(d && typeof d === 'object' && (d as ProxyTestResponse).ok),
        onErrorPayload: (record) => {
          errorRecord = record;
        },
      });
      if (result.ok) {
        const data = result.data;
        const ms = typeof data.latencyMs === 'number' ? Math.max(1, Math.round(data.latencyMs)) : 1;
        const message = data.usedProxy
          ? t('settings.network.proxyConnected', { ms })
          : t('settings.network.proxyConnectedDirect', { ms });
        setProxyFeedback({ tone: 'ok', message, fromTest: true });
        const announcement = isProxyDirty
          ? `${message} ${t('settings.network.proxyConnectedUnsavedNotice')}`
          : message;
        announce(announcement, { politeness: 'polite' });
        return;
      }

      if (result.status === 0) {
        if (controller.signal.aborted) {
          const msg = t('settings.network.proxyErrorTimeout');
          setProxyFeedback({ tone: 'error', message: msg });
          announce(msg, { politeness: 'assertive' });
        } else {
          const safeDetail = redactProxyUrlCredentials(result.error);
          const msg = t('settings.network.proxyErrorGeneric');
          setProxyFeedback({
            tone: 'error',
            message: msg,
            technicalDetail: safeDetail,
          });
          announce(msg, { politeness: 'assertive' });
        }
        return;
      }

      const data = (errorRecord ?? {}) as ProxyTestResponse;
      if (
        proxyMode === 'custom' &&
        (data.category === 'invalid_url' || data.category === 'unsupported_scheme')
      ) {
        setProxyUrlError(getProxyValidationMessage(data.category));
        proxyUrlInputRef.current?.focus();
        return;
      }

      const errorMessage = getProxyTestErrorMessage(data.category, data.message ?? data.error);
      const safeDetail = data.detail ? redactProxyUrlCredentials(data.detail) : null;
      setProxyFeedback({
        tone: 'error',
        message: errorMessage,
        technicalDetail: safeDetail,
      });
      announce(errorMessage, { politeness: 'assertive' });
    } finally {
      window.clearTimeout(timeoutId);
      if (proxyTestAbortRef.current === controller) {
        proxyTestAbortRef.current = null;
      }
      proxyTestInFlightRef.current = false;
      setTestingProxy(false);
    }
  };

  const handleAddDomains = async () => {
    if (savingNetwork) return;
    const rawTokens = domainDraft
      .split(/[\s,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (rawTokens.length === 0) {
      const validationMsg = t('settings.network.validationDomainRequired');
      setEgressError({
        summary: validationMsg,
        hint: '',
        message: validationMsg,
        technicalDetail: null,
      });
      domainInputRef.current?.focus();
      return;
    }
    const merged = Array.from(new Set([...allowedDomains, ...rawTokens]));
    const ok = await saveNetworkPolicy({ mode: 'allowlist', allowedDomains: merged });
    if (ok) {
      setDomainDraft('');
    } else {
      domainInputRef.current?.focus();
    }
  };

  const handleRemoveDomain = (domain: string) => {
    if (savingNetwork) return;
    const next = allowedDomains.filter((d) => d !== domain);
    void saveNetworkPolicy({ mode: 'allowlist', allowedDomains: next });
  };

  const handleQuickAllow = async (entry: EgressLedgerEntry) => {
    if (savingNetwork) return;
    const entryId = String(entry.id);
    const normalizedHost = entry.host.toLowerCase();
    const quickAllowable = ledgerEntries.filter(
      (candidate) =>
        candidate.action === 'blocked' &&
        candidate.reason === 'domain_not_allowlisted' &&
        egressMode === 'allowlist' &&
        !allowedDomains.includes(candidate.host.toLowerCase()),
    );
    const currentIndex = quickAllowable.findIndex((candidate) => candidate.id === entry.id);
    const nextEntryIds =
      currentIndex >= 0
        ? quickAllowable
            .slice(currentIndex + 1)
            .filter((candidate) => candidate.host.toLowerCase() !== normalizedHost)
            .map((candidate) => String(candidate.id))
        : [];
    const prevEntryIds =
      currentIndex > 0
        ? quickAllowable
            .slice(0, currentIndex)
            .filter((candidate) => candidate.host.toLowerCase() !== normalizedHost)
            .reverse()
            .map((candidate) => String(candidate.id))
        : [];

    pendingQuickAllowFocusRef.current = {
      originEntryId: entryId,
      nextEntryIds,
      prevEntryIds,
      outcome: 'pending',
    };

    const region = ledgerRegionRef.current;
    const activeEl = document.activeElement;
    if (
      region &&
      (!activeEl ||
        activeEl === document.body ||
        activeEl === document.documentElement ||
        region.contains(activeEl))
    ) {
      region.focus({ preventScroll: true });
    }

    const merged = Array.from(new Set([...allowedDomains, normalizedHost]));
    const ok = await saveNetworkPolicy({
      mode: 'allowlist',
      allowedDomains: merged,
    });
    if (ok) {
      announce(t('settings.network.ledgerAllowDomainSuccess', { domain: entry.host }), {
        politeness: 'polite',
      });
    }
    if (pendingQuickAllowFocusRef.current?.originEntryId === entryId) {
      pendingQuickAllowFocusRef.current.outcome = ok ? 'succeeded' : 'failed';
      setQuickAllowFocusTick((tick) => tick + 1);
    }
  };

  return (
    <>
      <section className="hi0-macset__section" data-section="network-egress">
        <h3 className="hi0-macset__section-label">{t('settings.network.section')}</h3>

        <div className="hi0-macset__group">
          <div className="hi0-macset__row">
            <div className="hi0-macset__row-left">
              <span className="hi0-macset__row-icon" aria-hidden="true">
                <Shield size={17} strokeWidth={1.9} />
              </span>
              <span className="hi0-macset__row-title">{t('settings.network.egressLabel')}</span>
            </div>
            <SegmentedControl
              label={t('settings.network.egressLabel')}
              value={egressMode}
              options={[
                { value: 'all', label: t('settings.network.modeAll') },
                { value: 'allowlist', label: t('settings.network.modeAllowlist') },
                { value: 'none', label: t('settings.network.modeNone') },
              ]}
              onValueChange={(next) => {
                const mode = next as NetworkEgressMode;
                if (!savingNetwork && mode !== egressMode) {
                  void saveNetworkPolicy({ mode });
                }
              }}
            />
          </div>

          {egressMode === 'allowlist' ? (
            <div className="hi0-macset__row hi0-macset__row--col">
              <form
                noValidate
                style={{ display: 'flex', alignItems: 'flex-end', gap: 8, width: '100%' }}
                onSubmit={(ev) => {
                  ev.preventDefault();
                  void handleAddDomains();
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <Input
                    ref={domainInputRef}
                    label={t('settings.network.allowedDomainsAria')}
                    description={t('settings.network.domainDelimiterHint')}
                    error={domainFieldError}
                    value={domainDraft}
                    disabled={savingNetwork}
                    placeholder={t('settings.network.domainPlaceholder')}
                    onChange={(ev) => {
                      setDomainDraft(ev.currentTarget.value);
                      if (egressError) {
                        setEgressError(null);
                      }
                    }}
                  />
                </div>
                <Button
                  type="submit"
                  size="sm"
                  variant="secondary"
                  disabled={savingNetwork}
                >
                  {t('settings.network.addDomain')}
                </Button>
              </form>
              {allowedDomains.length > 0 ? (
                <div className="hi0-mcp-caps__chips" style={{ marginTop: 8 }}>
                  {allowedDomains.map((domain) => (
                    <span
                      key={domain}
                      className="hi0-mcp-caps__chip hi0-mcp-caps__chip--removable hi0-macset__mono"
                    >
                      <span>{domain}</span>
                      <button
                        type="button"
                        className="hi0-mcp-caps__chip-remove"
                        aria-label={t('settings.network.removeDomainAria', { domain })}
                        disabled={savingNetwork}
                        onClick={() => handleRemoveDomain(domain)}
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {restartRequired && onRestartVm ? (
            <div className="hi0-macset__row">
              <Alert tone="warning" role="" title={t('settings.resources.restartNotice')} />
              <div className="hi0-macset__row-right">
                <Button
                  size="sm"
                  variant="secondary"
                  loading={restarting}
                  disabled={restarting}
                  onClick={() => onRestartVm()}
                >
                  {restarting
                    ? t('settings.general.restarting')
                    : t('settings.resources.applyAndRestart')}
                </Button>
              </div>
            </div>
          ) : null}

          {egressError && !errorBoundToDomainField ? (
            <div className="hi0-macset__row hi0-macset__row--col">
              <Alert tone="danger" role="" title={egressError.summary}>
                {egressError.hint}
              </Alert>
              <TechnicalDetailsDisclosure compact details={egressError.technicalDetail} />
            </div>
          ) : egressError && egressError.technicalDetail ? (
            <div className="hi0-macset__row hi0-macset__row--col">
              <TechnicalDetailsDisclosure compact details={egressError.technicalDetail} />
            </div>
          ) : null}

          <div className="hi0-macset__row hi0-macset__row--col hi0-net-ledger" data-testid="egress-network-ledger">
            <div className="hi0-net-ledger__header">
              <div className="hi0-macset__row-left">
                <span className="hi0-macset__row-icon" aria-hidden="true">
                  <Globe size={16} strokeWidth={1.9} />
                </span>
                <div className="hi0-macset__row-text">
                  <span className="hi0-macset__row-title">{t('settings.network.ledgerTitle')}</span>
                  <span className="hi0-macset__row-desc tabular-nums">
                    {t('settings.network.ledgerSummary', {
                      allowed: ledgerCounts.allowed,
                      blocked: ledgerCounts.blocked,
                    })}
                  </span>
                </div>
              </div>
              <div className="hi0-net-ledger__controls">
                <SegmentedControl
                  label={t('settings.network.ledgerTitle')}
                  value={ledgerFilter}
                  options={[
                    { value: 'all', label: t('settings.network.ledgerFilterAll') },
                    { value: 'allowed', label: t('settings.network.ledgerFilterAllowed') },
                    { value: 'blocked', label: t('settings.network.ledgerFilterBlocked') },
                  ]}
                  onValueChange={(next) => {
                    const f = next as LedgerFilter;
                    setLedgerFilter(f);
                    void loadLedger(f);
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={t('settings.network.ledgerRefresh')}
                  title={t('settings.network.ledgerRefresh')}
                  disabled={loadingLedger}
                  onClick={() => void loadLedger()}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                </Button>
                {ledgerCounts.total > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={t('settings.network.ledgerClear')}
                    title={t('settings.network.ledgerClear')}
                    onClick={() => void handleClearLedger()}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
            </div>

            {ledgerEntries.length === 0 ? (
              <div className="hi0-net-ledger__empty">
                {ledgerCounts.total > 0 && ledgerFilter !== 'all'
                  ? t('settings.network.ledgerEmptyFiltered')
                  : t('settings.network.ledgerEmpty')}
              </div>
            ) : (
              <div
                ref={ledgerRegionRef}
                tabIndex={0}
                role="region"
                aria-label={t('settings.network.ledgerRegionAria')}
                className="hi0-net-ledger__table-wrap"
              >
                <table className="hi0-net-ledger__table">
                  <thead>
                    <tr>
                      <th scope="col">{t('settings.network.ledgerColTime')}</th>
                      <th scope="col">{t('settings.network.ledgerColHost')}</th>
                      <th scope="col">{t('settings.network.ledgerColSource')}</th>
                      <th scope="col">{t('settings.network.ledgerColStatus')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledgerEntries.map((entry) => {
                      const canQuickAllow =
                        entry.action === 'blocked' &&
                        entry.reason === 'domain_not_allowlisted' &&
                        egressMode === 'allowlist' &&
                        !allowedDomains.includes(entry.host.toLowerCase());
                      return (
                        <tr key={entry.id} data-action={entry.action}>
                          <td className="hi0-net-ledger__time tabular-nums">
                            {formatLedgerTime(entry.timestamp)}
                          </td>
                          <td className="hi0-net-ledger__host hi0-macset__mono" title={entry.detail ?? `${entry.host}:${entry.port}`}>
                            <span>{entry.host}</span>
                            {entry.port !== 443 && entry.port !== 80 ? (
                              <span className="hi0-net-ledger__port">:{entry.port}</span>
                            ) : null}
                          </td>
                          <td className="hi0-net-ledger__source">
                            {entry.source === 'browser'
                              ? t('settings.network.ledgerSourceBrowser')
                              : t('settings.network.ledgerSourceContainer')}
                          </td>
                          <td className="hi0-net-ledger__status-cell">
                            <span
                              className={`hi0-net-ledger__pill hi0-net-ledger__pill--${entry.action}`}
                              title={entry.detail}
                            >
                              {entry.action === 'allowed'
                                ? t('settings.network.ledgerStatusAllowed')
                                : t('settings.network.ledgerStatusBlocked')}
                            </span>
                            {canQuickAllow ? (
                              <ChromeButton
                                ref={(node) => {
                                  const key = String(entry.id);
                                  if (node) {
                                    quickAllowBtnRefs.current.set(key, node);
                                  } else {
                                    quickAllowBtnRefs.current.delete(key);
                                  }
                                }}
                                className="hi0-net-ledger__allow-btn"
                                aria-label={t('settings.network.ledgerAllowDomainAria', {
                                  domain: entry.host,
                                })}
                                disabled={savingNetwork}
                                onClick={() => void handleQuickAllow(entry)}
                              >
                                {t('settings.network.ledgerAllowDomain')}
                              </ChromeButton>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="hi0-macset__section" data-section="network-proxy">
        <h3 className="hi0-macset__section-label">{t('settings.network.proxySection')}</h3>

        <div className="hi0-macset__group">
          <div className="hi0-macset__row hi0-macset__row--col hi0-macset__proxy-mode-row">
            <div className="hi0-macset__proxy-mode-head">
              <div className="hi0-macset__row-left">
                <span className="hi0-macset__row-icon" aria-hidden="true">
                  <Globe size={17} strokeWidth={1.9} />
                </span>
                <span className="hi0-macset__row-title">{t('settings.network.proxyModeLabel')}</span>
              </div>
              <SegmentedControl
                label={t('settings.network.proxyModeLabel')}
                value={proxyMode}
                options={[
                  { value: 'system', label: t('settings.network.proxyModeSystem') },
                  { value: 'custom', label: t('settings.network.proxyModeCustom') },
                  { value: 'off', label: t('settings.network.proxyModeOff') },
                ]}
                onValueChange={handleProxyModeChange}
              />
            </div>
            <p className="hi0-macset__proxy-scope-note" data-testid="proxy-scope-note">
              {t('settings.network.proxyScopeNote')}
            </p>
          </div>

          {proxyMode === 'custom' ? (
            <>
              <div className="hi0-macset__row hi0-macset__row--col">
                <Input
                  ref={proxyUrlInputRef}
                  label={t('settings.network.proxyUrlLabel')}
                  description={t('settings.network.proxyUrlHint')}
                  error={proxyUrlError}
                  className="hi0-macset__mono"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={proxyUrl}
                  disabled={savingProxy}
                  placeholder={t('settings.network.proxyUrlPlaceholder')}
                  onChange={(ev) => {
                    setProxyUrl(ev.currentTarget.value);
                    if (proxyUrlError) {
                      setProxyUrlError(undefined);
                    }
                    if (proxyFeedback) {
                      setProxyFeedback(null);
                    }
                  }}
                />
              </div>

              <div className="hi0-macset__row hi0-macset__row--col" data-testid="proxy-auth-row">
                <span className="hi0-macset__proxy-auth-title">
                  {t('settings.network.proxyAuthTitle')}
                </span>
                <div className="hi0-macset__proxy-auth-grid">
                  <div className="hi0-macset__proxy-auth-field">
                    <Input
                      label={t('settings.network.proxyUsernameLabel')}
                      className="hi0-macset__mono"
                      type="text"
                      autoComplete="username"
                      spellCheck={false}
                      value={proxyUsername}
                      disabled={savingProxy}
                      placeholder={t('settings.network.proxyUsernamePlaceholder')}
                      onChange={(ev) => {
                        setProxyUsername(ev.currentTarget.value);
                        if (proxyAuthAction === 'clear' || !savedProxy.proxyHasAuth) {
                          setProxyAuthAction('replace');
                        }
                        if (proxyFeedback) {
                          setProxyFeedback(null);
                        }
                      }}
                    />
                  </div>
                  <div className="hi0-macset__proxy-auth-field">
                    <Input
                      ref={proxyPasswordInputRef}
                      label={t('settings.network.proxyPasswordLabel')}
                      className="hi0-macset__mono"
                      type="password"
                      autoComplete="new-password"
                      spellCheck={false}
                      value={proxyAuthAction === 'replace' ? proxyPassword : ''}
                      disabled={savingProxy}
                      placeholder={
                        savedProxy.proxyHasAuth && proxyAuthAction === 'keep'
                          ? '••••••••••••'
                          : savedProxy.proxyHasAuth && proxyAuthAction === 'replace'
                            ? t('settings.network.proxyPasswordReplacePlaceholder')
                            : t('settings.network.proxyPasswordPlaceholder')
                      }
                      onChange={(ev) => {
                        setProxyPassword(ev.currentTarget.value);
                        setProxyAuthAction('replace');
                        if (proxyFeedback) {
                          setProxyFeedback(null);
                        }
                      }}
                    />
                    {savedProxy.proxyHasAuth ||
                    proxyUsername.trim().length > 0 ||
                    proxyPassword.length > 0 ? (
                      <div className="hi0-macset__proxy-auth-meta">
                        {savedProxy.proxyHasAuth ? (
                          <span
                            className="hi0-macset__proxy-auth-hint"
                            data-testid="proxy-auth-status"
                          >
                            {proxyAuthAction === 'keep'
                              ? t('settings.network.proxyPasswordSavedHint')
                              : proxyAuthAction === 'replace'
                                ? t('settings.network.proxyPasswordReplaceHint')
                                : t('settings.network.proxyPasswordClearedHint')}
                          </span>
                        ) : null}
                        <div className="hi0-macset__proxy-auth-actions">
                          {savedProxy.proxyHasAuth && proxyAuthAction === 'keep' ? (
                            <ChromeButton
                              className="hi0-macset__proxy-auth-link"
                              disabled={savingProxy}
                              onClick={() => {
                                setProxyAuthAction('replace');
                                setProxyPassword('');
                                if (proxyFeedback) {
                                  setProxyFeedback(null);
                                }
                                window.requestAnimationFrame(() => {
                                  proxyPasswordInputRef.current?.focus();
                                });
                              }}
                            >
                              {t('settings.network.proxyAuthReplaceAction')}
                            </ChromeButton>
                          ) : null}
                          {savedProxy.proxyHasAuth && proxyAuthAction !== 'keep' ? (
                            <ChromeButton
                              className="hi0-macset__proxy-auth-link"
                              disabled={savingProxy}
                              onClick={() => {
                                setProxyAuthAction('keep');
                                setProxyUsername(savedProxy.proxyUsername);
                                setProxyPassword('');
                                if (proxyFeedback) {
                                  setProxyFeedback(null);
                                }
                              }}
                            >
                              {t('settings.network.proxyAuthKeepAction')}
                            </ChromeButton>
                          ) : null}
                          {(savedProxy.proxyHasAuth && proxyAuthAction !== 'clear') ||
                          (!savedProxy.proxyHasAuth &&
                            (proxyUsername.trim().length > 0 || proxyPassword.length > 0)) ? (
                            <ChromeButton
                              className="hi0-macset__proxy-auth-link"
                              data-action="clear-proxy-credentials"
                              disabled={savingProxy}
                              onClick={() => {
                                setProxyUsername('');
                                setProxyPassword('');
                                setProxyAuthAction(savedProxy.proxyHasAuth ? 'clear' : 'keep');
                                if (proxyFeedback) {
                                  setProxyFeedback(null);
                                }
                              }}
                            >
                              {t('settings.network.proxyAuthClearAction')}
                            </ChromeButton>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>

              <div className="hi0-macset__row hi0-macset__row--col">
                <Input
                  label={t('settings.network.proxyBypassLabel')}
                  description={t('settings.network.proxyBypassHint')}
                  className="hi0-macset__mono"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={proxyBypass}
                  disabled={savingProxy}
                  placeholder={t('settings.network.proxyBypassPlaceholder')}
                  onChange={(ev) => {
                    setProxyBypass(ev.currentTarget.value);
                    if (proxyFeedback) {
                      setProxyFeedback(null);
                    }
                  }}
                />
              </div>
            </>
          ) : null}

          {proxyMode === 'system' || proxyMode === 'custom' ? (
            <div className="hi0-macset__row hi0-macset__row--col">
              <div className="hi0-macset__proxy-footer">
                {proxyFeedback || isProxyDirty ? (
                  <div className="hi0-macset__proxy-footer-status">
                    {proxyFeedback ? (
                      <div
                        className={`hi0-macset__proxy-status ${
                          proxyFeedback.tone === 'ok'
                            ? 'hi0-macset__proxy-status--ok'
                            : 'hi0-macset__proxy-status--error'
                        }`}
                        role={proxyFeedback.tone === 'error' ? 'alert' : 'status'}
                      >
                        {proxyFeedback.tone === 'ok' ? (
                          <CheckCircle2
                            size={15}
                            className="hi0-macset__proxy-status-icon"
                            aria-hidden="true"
                          />
                        ) : (
                          <AlertCircle
                            size={15}
                            className="hi0-macset__proxy-status-icon"
                            aria-hidden="true"
                          />
                        )}
                        <span>{proxyFeedback.message}</span>
                      </div>
                    ) : null}
                    {isProxyDirty ? (
                      <Badge size="sm" tone="warning" data-testid="proxy-unsaved-badge">
                        {proxyFeedback?.tone === 'ok' && proxyFeedback.fromTest
                          ? t('settings.network.proxyConnectedUnsavedNotice')
                          : t('settings.network.proxyUnsavedBadge')}
                      </Badge>
                    ) : null}
                  </div>
                ) : null}

                <div className="hi0-macset__proxy-actions">
                  {proxyMode === 'custom' && isProxyDirty ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={savingProxy || testingProxy}
                      data-action="discard-proxy-draft"
                      onClick={handleDiscardProxyDraft}
                    >
                      {t('settings.network.proxyDiscardAction')}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    loading={testingProxy}
                    disabled={testingProxy || savingProxy}
                    onClick={() => {
                      void handleTestProxyConnection();
                    }}
                  >
                    {testingProxy
                      ? t('settings.network.proxyTesting')
                      : t('settings.network.proxyTestAction')}
                  </Button>
                  {proxyMode === 'custom' ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      loading={savingProxy}
                      disabled={savingProxy || testingProxy || !isProxyDirty}
                      onClick={() => {
                        void saveProxySettings();
                      }}
                    >
                      {savingProxy
                        ? t('settings.network.proxySaving')
                        : t('settings.network.proxySaveAction')}
                    </Button>
                  ) : null}
                </div>
              </div>

              {proxyFeedback?.technicalDetail ? (
                <TechnicalDetailsDisclosure
                  compact
                  details={redactProxyUrlCredentials(proxyFeedback.technicalDetail)}
                />
              ) : null}
            </div>
          ) : proxyFeedback?.tone === 'error' ? (
            <div className="hi0-macset__row hi0-macset__row--col">
              <Alert tone="danger" role="alert" title={proxyFeedback.message} />
              {proxyFeedback.technicalDetail ? (
                <TechnicalDetailsDisclosure
                  compact
                  details={redactProxyUrlCredentials(proxyFeedback.technicalDetail)}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </section>
    </>
  );
}
