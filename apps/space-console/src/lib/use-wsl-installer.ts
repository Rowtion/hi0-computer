import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../i18n';
import { hubFetch } from './hub-auth';

export type WslInstallPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'done'
  | 'needs_reboot'
  | 'error';

export interface WslInstallSnapshot {
  phase: WslInstallPhase;
  percent: number;
  speedBps: number;
  needsReboot: boolean;
  error: string | null;
}

export interface WslBootstrapContext {
  needsReboot?: boolean | null;
  error?: string | null;
}

export interface DerivedWslInstallerState {
  installer: WslInstallSnapshot | null;
  phase: WslInstallPhase;
  percent: number;
  speedBps: number;
  busy: boolean;
  needsReboot: boolean;
  installerError: string | null;
  diagnosticText: string | null;
}

export function deriveWslInstallerState(options: {
  enabled?: boolean;
  installer: WslInstallSnapshot | null;
  bootstrap?: WslBootstrapContext | null;
  localError?: string | null;
  localNeedsReboot?: boolean;
  starting?: boolean;
}): DerivedWslInstallerState {
  const { enabled = true, bootstrap } = options;
  const installer = enabled ? options.installer : null;
  const localError = enabled ? (options.localError ?? null) : null;
  const localNeedsReboot = enabled ? Boolean(options.localNeedsReboot) : false;
  const starting = enabled ? Boolean(options.starting) : false;
  const phase: WslInstallPhase = installer?.phase ?? 'idle';
  const percent = Math.max(0, Math.min(100, Math.round(installer?.percent ?? 0)));
  const speedBps = installer?.speedBps ?? 0;
  const localTriggeredReboot = Boolean(
    localNeedsReboot || (phase !== 'error' && (installer?.needsReboot || phase === 'needs_reboot')),
  );
  const needsReboot = Boolean(bootstrap?.needsReboot || localTriggeredReboot);
  const busy = Boolean(
    starting || phase === 'downloading' || phase === 'verifying' || phase === 'installing',
  );
  const installerError =
    localError?.trim() || (phase === 'error' ? installer?.error?.trim() || null : null);
  const bootstrapError = bootstrap?.error?.trim() || null;

  // If the local installer just transitioned to needs_reboot, avoid surfacing a stale pre-install
  // bootstrap.error (e.g. "WSL2 not installed") in place of the reboot prompt.
  const diagnosticText =
    installerError ??
    (localTriggeredReboot && !bootstrap?.needsReboot ? null : bootstrapError);

  return {
    installer,
    phase,
    percent,
    speedBps,
    busy,
    needsReboot,
    installerError,
    diagnosticText,
  };
}

export function formatWslRowSub(options: {
  phase: WslInstallPhase;
  percent: number;
  speedLabel: string;
}): string {
  if (options.phase === 'downloading') {
    return options.speedLabel
      ? `${options.percent}% · ${options.speedLabel}`
      : `${options.percent}%`;
  }
  if (options.phase === 'verifying') {
    return t('onboarding.os.subVerifying');
  }
  if (options.phase === 'installing') {
    return t('onboarding.os.wslInstalling');
  }
  return t('onboarding.os.subNeedInstall');
}

interface WslInstallApiResponse {
  ok?: boolean;
  installer?: WslInstallSnapshot;
  needsReboot?: boolean;
  error?: string;
  output?: string;
}

export interface RequestWslInstallResult {
  ok: boolean;
  installer?: WslInstallSnapshot;
  needsReboot: boolean;
  done: boolean;
  error: string | null;
}

export async function requestWslInstall(
  fetchImpl: typeof hubFetch = hubFetch,
): Promise<RequestWslInstallResult> {
  try {
    const res = await fetchImpl('/api/system/bootstrap/install-wsl', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ async: true }),
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as WslInstallApiResponse;
    if (res.ok && data.ok && data.installer) {
      const inst = data.installer;
      if (inst.phase === 'error') {
        return {
          ok: false,
          installer: inst,
          needsReboot: false,
          done: false,
          error: inst.error || t('onboarding.os.sError'),
        };
      }
      if (inst.phase === 'needs_reboot' || inst.needsReboot) {
        return { ok: true, installer: inst, needsReboot: true, done: false, error: null };
      }
      if (inst.phase === 'done') {
        return { ok: true, installer: inst, needsReboot: false, done: true, error: null };
      }
      return { ok: true, installer: inst, needsReboot: false, done: false, error: null };
    }
    if (res.ok && data.needsReboot) {
      return { ok: true, needsReboot: true, done: false, error: null };
    }
    if (res.ok && data.ok) {
      return { ok: true, needsReboot: false, done: true, error: null };
    }
    return {
      ok: false,
      needsReboot: false,
      done: false,
      error: data.error || data.output || t('onboarding.os.sError'),
    };
  } catch {
    return {
      ok: false,
      needsReboot: false,
      done: false,
      error: t('onboarding.os.sError'),
    };
  }
}

export interface UseWslInstallerOptions {
  enabled: boolean;
  bootstrap?: WslBootstrapContext | null;
  onInstallDone?: () => void | Promise<void>;
  onInstallFailed?: (error: string) => void;
}

export interface UseWslInstallerResult extends DerivedWslInstallerState {
  startInstall: () => Promise<RequestWslInstallResult>;
  clearError: () => void;
}

export function useWslInstaller(options: UseWslInstallerOptions): UseWslInstallerResult {
  const { enabled, bootstrap, onInstallDone, onInstallFailed } = options;
  const [installer, setInstaller] = useState<WslInstallSnapshot | null>(null);
  const [starting, setStarting] = useState(false);
  const [localNeedsReboot, setLocalNeedsReboot] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const runSeqRef = useRef(0);
  const doneHandledRef = useRef(false);
  const errorNotifiedRef = useRef<string | null>(null);
  const onInstallDoneRef = useRef(onInstallDone);
  const onInstallFailedRef = useRef(onInstallFailed);
  onInstallDoneRef.current = onInstallDone;
  onInstallFailedRef.current = onInstallFailed;

  useEffect(() => {
    if (!enabled) {
      runSeqRef.current += 1;
      setInstaller(null);
      setStarting(false);
      setLocalError(null);
      setLocalNeedsReboot(false);
      doneHandledRef.current = false;
      errorNotifiedRef.current = null;
      return;
    }

    let cancelled = false;
    const pollWsl = async () => {
      try {
        const res = await hubFetch('/api/system/bootstrap/wsl');
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { ok?: boolean; installer?: WslInstallSnapshot };
        if (cancelled || !data.ok || !data.installer) return;
        const snap = data.installer;
        setInstaller(snap);
        if (snap.phase === 'error') {
          const errMsg = snap.error || t('onboarding.os.sError');
          setLocalError(errMsg);
          setStarting(false);
          if (errorNotifiedRef.current !== errMsg) {
            errorNotifiedRef.current = errMsg;
            onInstallFailedRef.current?.(errMsg);
          }
        } else if (snap.phase === 'needs_reboot' || snap.needsReboot) {
          setLocalNeedsReboot(true);
          setStarting(false);
        } else if (snap.phase === 'done') {
          setStarting(false);
          if (!doneHandledRef.current) {
            doneHandledRef.current = true;
            void onInstallDoneRef.current?.();
          }
        }
      } catch {
        // Ignore transient poll errors
      }
    };

    void pollWsl();
    const timer = window.setInterval(() => void pollWsl(), 450);
    return () => {
      cancelled = true;
      runSeqRef.current += 1;
      window.clearInterval(timer);
    };
  }, [enabled]);

  const startInstall = useCallback(async (): Promise<RequestWslInstallResult> => {
    const seq = runSeqRef.current;
    if (enabledRef.current) {
      setStarting(true);
      setLocalError(null);
      doneHandledRef.current = false;
      errorNotifiedRef.current = null;
    }
    const result = await requestWslInstall();
    if (!enabledRef.current || runSeqRef.current !== seq) {
      return result;
    }
    if (result.installer) {
      setInstaller(result.installer);
    }
    if (result.needsReboot) {
      setLocalNeedsReboot(true);
      setStarting(false);
    } else if (result.done) {
      doneHandledRef.current = true;
      setStarting(false);
      await onInstallDoneRef.current?.();
    } else if (!result.ok) {
      const errMsg = result.error || t('onboarding.os.sError');
      setLocalError(errMsg);
      setStarting(false);
      errorNotifiedRef.current = errMsg;
      onInstallFailedRef.current?.(errMsg);
    }
    return result;
  }, []);

  const clearError = useCallback(() => {
    setLocalError(null);
    errorNotifiedRef.current = null;
  }, []);

  const derived = useMemo(
    () =>
      deriveWslInstallerState({
        enabled,
        installer,
        bootstrap,
        localError,
        localNeedsReboot,
        starting,
      }),
    [enabled, installer, bootstrap?.needsReboot, bootstrap?.error, localError, localNeedsReboot, starting],
  );

  return {
    ...derived,
    startInstall,
    clearError,
  };
}
