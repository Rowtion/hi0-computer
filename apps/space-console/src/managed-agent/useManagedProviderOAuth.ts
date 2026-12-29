import { useCallback, useEffect, useRef, useState } from 'react';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';
import {
  completeManagedProviderOAuth,
  startManagedProviderOAuth,
  type FormatProviderError,
} from './provider-config-helpers';
import type { ManagedOAuthStartResponse, ManagedProviderId } from './types';
import { removeManagedProvider } from './useManagedAgent';

function isOAuthProviderId(id: ManagedProviderId): id is 'codex' | 'grok' {
  return id === 'codex' || id === 'grok';
}

interface UseManagedProviderOAuthOptions {
  providerId: ManagedProviderId;
  enabled?: boolean;
  fallbackError: string;
  formatError?: FormatProviderError;
  onError?: (message: string | null) => void;
  onCompleted?: () => Promise<void> | void;
}

export function useManagedProviderOAuth({
  providerId,
  enabled = true,
  fallbackError,
  formatError,
  onError,
  onCompleted,
}: UseManagedProviderOAuthOptions) {
  const [busy, setBusy] = useState(false);
  const [flow, setFlow] = useState<ManagedOAuthStartResponse | null>(null);
  const [callbackDraft, setCallbackDraft] = useState('');
  const [error, setErrorState] = useState<string | null>(null);

  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;

  const setError = useCallback((message: string | null) => {
    setErrorState(message);
    onErrorRef.current?.(message);
  }, []);

  const reset = useCallback(() => {
    setFlow(null);
    setCallbackDraft('');
    setError(null);
  }, [setError]);

  const start = useCallback(async () => {
    if (busy || !isOAuthProviderId(providerId)) return;
    setBusy(true);
    setError(null);
    setCallbackDraft('');
    try {
      const res = await startManagedProviderOAuth({
        providerId,
        fallbackError,
        formatError,
      });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setFlow(res.flow);
      const targetUrl = res.flow.verificationUrl || res.flow.url || res.flow.authUrl;
      if (targetUrl) {
        void openUpdateExternalUrl(targetUrl);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, fallbackError, formatError, providerId, setError]);

  const complete = useCallback(
    async (silentPoll = false) => {
      if (!flow?.flowId || !isOAuthProviderId(providerId)) return;
      if (!silentPoll) {
        setBusy(true);
        setError(null);
      }
      try {
        const res = await completeManagedProviderOAuth({
          flowId: flow.flowId,
          providerId,
          callbackUrl: callbackDraft,
          fallbackError,
          formatError,
        });
        if (!res.ok) {
          if (!silentPoll) {
            setError(res.error);
          }
          return;
        }
        if (res.pending) return;
        setFlow(null);
        setCallbackDraft('');
        setError(null);
        await onCompletedRef.current?.();
      } finally {
        if (!silentPoll) {
          setBusy(false);
        }
      }
    },
    [callbackDraft, fallbackError, flow, formatError, providerId, setError],
  );

  useEffect(() => {
    if (!enabled || !flow?.flowId) return;
    const isDevice = flow.mode === 'device' || Boolean(flow.userCode);
    if (!isDevice) return;
    const interval = Math.max(2500, flow.intervalMs ?? 3500);
    const timer = window.setInterval(() => {
      void complete(true);
    }, interval);
    return () => window.clearInterval(timer);
  }, [complete, enabled, flow]);

  const disconnect = useCallback(async () => {
    if (busy || !isOAuthProviderId(providerId)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await removeManagedProvider(providerId, { authKind: 'oauth' });
      if (res.ok) {
        setFlow(null);
      } else {
        setError(formatError ? formatError(res.error, fallbackError) : res.error || fallbackError);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, fallbackError, formatError, providerId, setError]);

  const targetUrl = flow?.verificationUrl || flow?.url || flow?.authUrl || '';
  const isDeviceFlow = flow?.mode === 'device' || Boolean(flow?.userCode);

  return {
    busy,
    flow,
    callbackDraft,
    setCallbackDraft,
    error,
    targetUrl,
    isDeviceFlow,
    start,
    complete,
    disconnect,
    reset,
  };
}
