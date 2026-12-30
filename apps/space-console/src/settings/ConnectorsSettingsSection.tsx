import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  GitBranch,
  KeyRound,
  MessageSquare,
  Send,
  X,
} from 'lucide-react';
import { isTrustedPhysicalEvent } from '../agent-island/NeedsYouTray';
import {
  Alert,
  Badge,
  Button,
  Input,
  PasswordField,
  SegmentedControl,
  Switch,
} from '../ui';
import { useI18n } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { formatUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import { hubMutate } from '../lib/hub-mutation';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';

interface BotGitAuthor {
  name: string;
  email: string;
}

interface GitHubConnectorStatus {
  id: 'github';
  connected: boolean;
  actorType: 'agent';
  identityLabel: string | null;
  appId: number | null;
  appSlug: string | null;
  htmlUrl: string | null;
  gitAuthor: BotGitAuthor | null;
  installationId: number | null;
  allowedRepos: string[];
  etagPollerEnabled: boolean;
  autoTriageMentions: boolean;
  processedMentionIds?: string[];
  lastEtag: string | null;
  lastVerifiedAt: number | null;
  updatedAt: number | null;
}

interface SlackConnectorStatus {
  id: 'slack';
  connected: boolean;
  actorType: 'agent';
  identityLabel: string | null;
  botUserId: string | null;
  teamName: string | null;
  socketConnected: boolean;
  allowedChannels: string[];
  lastVerifiedAt: number | null;
  updatedAt: number | null;
}

interface TelegramConnectorStatus {
  id: 'telegram';
  connected: boolean;
  actorType: 'agent';
  identityLabel: string | null;
  botUsername: string | null;
  botId: number | null;
  allowedChatIds: string[];
  pollingActive: boolean;
  lastUpdateOffset: number;
  pairingCodeExpiresAt: number | null;
  lastVerifiedAt: number | null;
  updatedAt: number | null;
}

interface ConnectorApprovalPolicy {
  requireApprovalForMergePr: boolean;
  requireApprovalForPushBranch: boolean;
  requireApprovalForUninvitedChannel: boolean;
  requireApprovalForAllWrites: boolean;
}

type ConnectorApprovalStatus =
  | 'pending'
  | 'approved'
  | 'consumed'
  | 'denied'
  | 'invalidated';

interface ConnectorApprovalItem {
  id: string;
  connector: 'github' | 'slack' | 'telegram';
  tool: string;
  summary: string;
  argHash: string;
  status: ConnectorApprovalStatus;
  createdAt: number;
}

interface ConnectorsStatusPayload {
  ok: boolean;
  github: GitHubConnectorStatus;
  slack: SlackConnectorStatus;
  telegram?: TelegramConnectorStatus;
  policy: ConnectorApprovalPolicy;
  pendingApprovalsCount: number;
  approvals: ConnectorApprovalItem[];
  error?: string;
}

export interface ConnectorsSettingsSectionProps {
  active: boolean;
  onChanged?: () => void;
}

const DEFAULT_GITHUB: GitHubConnectorStatus = {
  id: 'github',
  connected: false,
  actorType: 'agent',
  identityLabel: null,
  appId: null,
  appSlug: null,
  htmlUrl: null,
  gitAuthor: null,
  installationId: null,
  allowedRepos: [],
  etagPollerEnabled: false,
  autoTriageMentions: false,
  lastEtag: null,
  lastVerifiedAt: null,
  updatedAt: null,
};

const DEFAULT_SLACK: SlackConnectorStatus = {
  id: 'slack',
  connected: false,
  actorType: 'agent',
  identityLabel: null,
  botUserId: null,
  teamName: null,
  socketConnected: false,
  allowedChannels: [],
  lastVerifiedAt: null,
  updatedAt: null,
};

const DEFAULT_TELEGRAM: TelegramConnectorStatus = {
  id: 'telegram',
  connected: false,
  actorType: 'agent',
  identityLabel: null,
  botUsername: null,
  botId: null,
  allowedChatIds: [],
  pollingActive: false,
  lastUpdateOffset: 0,
  pairingCodeExpiresAt: null,
  lastVerifiedAt: null,
  updatedAt: null,
};

const DEFAULT_POLICY: ConnectorApprovalPolicy = {
  requireApprovalForMergePr: true,
  requireApprovalForPushBranch: true,
  requireApprovalForUninvitedChannel: true,
  requireApprovalForAllWrites: false,
};

export function ConnectorsSettingsSection({
  active,
  onChanged,
}: ConnectorsSettingsSectionProps) {
  const { t, locale } = useI18n();

  const localizeConnectorErr = useCallback(
    (err: unknown, fallback: string) =>
      formatUserError(err, { fallbackMessage: fallback, locale, context: 'connection' }).summary,
    [locale],
  );

  const [github, setGithub] = useState<GitHubConnectorStatus>(DEFAULT_GITHUB);
  const [slack, setSlack] = useState<SlackConnectorStatus>(DEFAULT_SLACK);
  const [telegram, setTelegram] = useState<TelegramConnectorStatus>(DEFAULT_TELEGRAM);
  const [policy, setPolicy] = useState<ConnectorApprovalPolicy>(DEFAULT_POLICY);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const policyMutationSeqRef = useRef(0);
  const [approvals, setApprovals] = useState<ConnectorApprovalItem[]>([]);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // GitHub form state
  const [ghSetupMode, setGhSetupMode] = useState<'manifest' | 'manual'>('manifest');
  const [ghAppNameDraft, setGhAppNameDraft] = useState('hi0-agent');
  const [ghManualAppId, setGhManualAppId] = useState('');
  const [ghManualSlug, setGhManualSlug] = useState('');
  const [ghManualPem, setGhManualPem] = useState('');
  const [ghManualErrors, setGhManualErrors] = useState<{
    appId?: string;
    slug?: string;
    pem?: string;
  }>({});
  const ghAppIdRef = useRef<HTMLInputElement>(null);
  const ghSlugRef = useRef<HTMLInputElement>(null);
  const ghPemRef = useRef<HTMLInputElement>(null);
  const [repoDraft, setRepoDraft] = useState('');
  const [ghBusy, setGhBusy] = useState(false);
  const [ghTesting, setGhTesting] = useState(false);
  const [ghTestFeedback, setGhTestFeedback] = useState<{
    ok: boolean;
    ms: number;
    error?: string;
  } | null>(null);

  // Slack form state
  const [slackXappDraft, setSlackXappDraft] = useState('');
  const [slackXoxbDraft, setSlackXoxbDraft] = useState('');
  const [slackErrors, setSlackErrors] = useState<{ xapp?: string; xoxb?: string }>({});
  const slackXappRef = useRef<HTMLInputElement>(null);
  const slackXoxbRef = useRef<HTMLInputElement>(null);
  const [slackChannelsDraft, setSlackChannelsDraft] = useState('');
  const [slackBusy, setSlackBusy] = useState(false);
  const [slackTesting, setSlackTesting] = useState(false);
  const [slackTestFeedback, setSlackTestFeedback] = useState<{
    ok: boolean;
    ms: number;
    error?: string;
  } | null>(null);

  // Telegram form state
  const [tgTokenDraft, setTgTokenDraft] = useState('');
  const [tgTokenError, setTgTokenError] = useState<string | null>(null);
  const tgTokenRef = useRef<HTMLInputElement>(null);
  const [tgChatDraft, setTgChatDraft] = useState('');
  const [tgBusy, setTgBusy] = useState(false);
  const [tgTesting, setTgTesting] = useState(false);
  const [tgTestFeedback, setTgTestFeedback] = useState<{
    ok: boolean;
    ms: number;
    error?: string;
  } | null>(null);
  const [tgPairingCode, setTgPairingCode] = useState<{
    code: string;
    expiresAt: number;
  } | null>(null);
  const { copied: tgPairCopied, copy: copyTgPairCommand } = useCopyFeedback(1800);

  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [approvalErrors, setApprovalErrors] = useState<Record<string, string>>({});
  const [expandedConnector, setExpandedConnector] = useState<
    'github' | 'slack' | 'telegram' | null
  >(null);

  const toggleConnector = (id: 'github' | 'slack' | 'telegram') => {
    setExpandedConnector((prev) => (prev === id ? null : id));
  };

  const loadStatus = useCallback(async () => {
    try {
      const res = await hubFetch('/api/connectors/status');
      if (res.status === 401 || res.status === 403) {
        return;
      }
      if (!res.ok) {
        setErrorBanner(t('settings.connectors.loadError'));
        return;
      }
      const data = (await res.json()) as ConnectorsStatusPayload;
      if (data.ok) {
        setGithub({ ...DEFAULT_GITHUB, ...data.github });
        setSlack({ ...DEFAULT_SLACK, ...data.slack });
        const nextTg = data.telegram ? { ...DEFAULT_TELEGRAM, ...data.telegram } : DEFAULT_TELEGRAM;
        setTelegram(nextTg);
        if (!nextTg.pairingCodeExpiresAt || nextTg.pairingCodeExpiresAt <= Date.now()) {
          setTgPairingCode(null);
        }
        setPolicy(data.policy);
        setApprovals(Array.isArray(data.approvals) ? data.approvals : []);
        setSlackChannelsDraft((data.slack.allowedChannels ?? []).join(', '));
        setErrorBanner(null);
      }
    } catch {
      setErrorBanner(t('settings.connectors.loadError'));
    }
  }, [t]);

  useEffect(() => {
    if (!active) return;
    void loadStatus();
  }, [active, loadStatus]);

  // Live refresh while a 6-digit Telegram pairing code is active so `/pair <code>` reveals the new chat ID chip immediately
  useEffect(() => {
    if (!active || !tgPairingCode || tgPairingCode.expiresAt <= Date.now()) {
      return;
    }
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void loadStatus();
    }, 2_500);
    return () => {
      window.clearInterval(timer);
    };
  }, [active, tgPairingCode, loadStatus]);

  const handleLaunchGitHubManifest = async () => {
    setGhBusy(true);
    setErrorBanner(null);
    try {
      const result = await hubMutate<{ ok?: boolean; launchUrl?: string; error?: string }>(
        '/api/connectors/github/manifest-session',
        {
          method: 'POST',
          json: {
            appName: ghAppNameDraft.trim() || 'hi0-agent',
            allowedRepos: github.allowedRepos,
          },
          fallbackError: t('settings.connectors.saveError'),
        },
      );
      if (!result.ok || !result.data.ok || !result.data.launchUrl) {
        setErrorBanner(
          !result.ok && result.status === 0
            ? t('settings.connectors.saveError')
            : localizeConnectorErr(
                result.ok ? result.data.error : result.error,
                t('settings.connectors.saveError'),
              ),
        );
        return;
      }
      await openUpdateExternalUrl(result.data.launchUrl);
    } catch {
      setErrorBanner(t('settings.connectors.saveError'));
    } finally {
      setGhBusy(false);
    }
  };

  const handleSaveManualGitHub = async () => {
    const rawAppId = ghManualAppId.trim();
    const parsedId = Number(rawAppId);
    const trimmedSlug = ghManualSlug.trim();
    const trimmedPem = ghManualPem.trim();
    const nextErrors: { appId?: string; slug?: string; pem?: string } = {};
    if (!rawAppId || !Number.isInteger(parsedId) || parsedId <= 0) {
      nextErrors.appId = t('settings.connectors.github.validationAppId');
    }
    if (!trimmedSlug) {
      nextErrors.slug = t('settings.connectors.github.validationAppSlug');
    }
    if (!trimmedPem) {
      nextErrors.pem = t('settings.connectors.github.validationPem');
    }
    if (nextErrors.appId || nextErrors.slug || nextErrors.pem) {
      setGhManualErrors(nextErrors);
      if (nextErrors.appId) {
        ghAppIdRef.current?.focus();
      } else if (nextErrors.slug) {
        ghSlugRef.current?.focus();
      } else if (nextErrors.pem) {
        ghPemRef.current?.focus();
      }
      return;
    }
    setGhBusy(true);
    setGhManualErrors({});
    setErrorBanner(null);
    try {
      const result = await hubMutate<{ ok?: boolean; github?: GitHubConnectorStatus; error?: string }>(
        '/api/connectors/github/config',
        {
          method: 'PUT',
          json: {
            appId: parsedId,
            appSlug: trimmedSlug,
            pem: trimmedPem,
            allowedRepos: github.allowedRepos,
          },
          fallbackError: t('settings.connectors.saveError'),
        },
      );
      if (!result.ok || !result.data.ok || !result.data.github) {
        if (!result.ok && result.status === 0) {
          setGhManualErrors({ pem: t('settings.connectors.saveError') });
          ghPemRef.current?.focus();
          return;
        }
        const rawMsg = (result.ok ? result.data.error : result.error) || '';
        const message = localizeConnectorErr(rawMsg, t('settings.connectors.saveError'));
        if (/app[\s_-]?id/i.test(rawMsg)) {
          setGhManualErrors({ appId: message });
          ghAppIdRef.current?.focus();
        } else if (/slug/i.test(rawMsg)) {
          setGhManualErrors({ slug: message });
          ghSlugRef.current?.focus();
        } else {
          setGhManualErrors({ pem: message });
          ghPemRef.current?.focus();
        }
        return;
      }
      setGithub({ ...DEFAULT_GITHUB, ...result.data.github! });
      setGhManualPem('');
      setGhManualErrors({});
      onChanged?.();
    } finally {
      setGhBusy(false);
    }
  };

  const updateGitHubReposOrPoller = async (patch: {
    allowedRepos?: string[];
    etagPollerEnabled?: boolean;
  }) => {
    setGhBusy(true);
    setErrorBanner(null);
    try {
      const result = await hubMutate<{ ok?: boolean; github?: GitHubConnectorStatus; error?: string }>(
        '/api/connectors/github/config',
        { method: 'PUT', json: patch, fallbackError: t('settings.connectors.saveError') },
      );
      if (!result.ok || !result.data.ok || !result.data.github) {
        setErrorBanner(
          !result.ok && result.status === 0
            ? t('settings.connectors.saveError')
            : localizeConnectorErr(
                result.ok ? result.data.error : result.error,
                t('settings.connectors.saveError'),
              ),
        );
        return;
      }
      setGithub({ ...DEFAULT_GITHUB, ...result.data.github });
      onChanged?.();
    } finally {
      setGhBusy(false);
    }
  };

  const handleToggleGitHubAutonomy = async (checked: boolean) => {
    setGhBusy(true);
    setErrorBanner(null);
    try {
      const result = await hubMutate<{ ok?: boolean; github?: GitHubConnectorStatus; error?: string }>(
        '/api/connectors/github/autonomy',
        {
          method: 'PUT',
          json: { autoTriageMentions: checked },
          fallbackError: t('settings.connectors.saveError'),
        },
      );
      if (!result.ok || !result.data.ok || !result.data.github) {
        setErrorBanner(
          !result.ok && result.status === 0
            ? t('settings.connectors.saveError')
            : localizeConnectorErr(
                result.ok ? result.data.error : result.error,
                t('settings.connectors.saveError'),
              ),
        );
        return;
      }
      setGithub({ ...DEFAULT_GITHUB, ...result.data.github });
      onChanged?.();
    } finally {
      setGhBusy(false);
    }
  };

  const handleAddRepo = () => {
    const entries = repoDraft
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (entries.length === 0) return;
    const merged = Array.from(new Set([...github.allowedRepos, ...entries]));
    setRepoDraft('');
    void updateGitHubReposOrPoller({ allowedRepos: merged });
  };

  const handleRemoveRepo = (repo: string) => {
    const next = github.allowedRepos.filter((r) => r !== repo);
    void updateGitHubReposOrPoller({ allowedRepos: next });
  };

  const handleTestGitHub = async () => {
    setGhTesting(true);
    setGhTestFeedback(null);
    try {
      let errorRecord: Record<string, unknown> | null = null;
      const result = await hubMutate<{
        ok?: boolean;
        latencyMs?: number;
        github?: GitHubConnectorStatus;
      }>('/api/connectors/github/test', {
        method: 'POST',
        fallbackError: t('settings.connectors.testFailed'),
        validate: (d) => Boolean(d && typeof d === 'object' && (d as { ok?: unknown }).ok),
        onErrorPayload: (record) => {
          errorRecord = record;
        },
      });
      if (result.ok) {
        if (result.data.github) setGithub({ ...DEFAULT_GITHUB, ...result.data.github });
        setGhTestFeedback({ ok: true, ms: result.data.latencyMs ?? 0 });
      } else {
        const errRec = errorRecord as {
          github?: GitHubConnectorStatus;
          latencyMs?: number;
          error?: string;
        } | null;
        if (errRec?.github) setGithub({ ...DEFAULT_GITHUB, ...errRec.github });
        setGhTestFeedback({
          ok: false,
          ms: errRec?.latencyMs ?? 0,
          error:
            result.status > 0 && errRec?.error
              ? localizeConnectorErr(errRec.error, t('settings.connectors.testFailed'))
              : undefined,
        });
      }
    } finally {
      setGhTesting(false);
    }
  };

  const handleDisconnectGitHub = async () => {
    setGhBusy(true);
    setGhTestFeedback(null);
    setErrorBanner(null);
    try {
      const result = await hubMutate<{ ok?: boolean; github?: GitHubConnectorStatus }>(
        '/api/connectors/github',
        {
          init: { method: 'DELETE' },
          fallbackError: t('settings.connectors.disconnectError'),
        },
      );
      if (!result.ok) {
        setErrorBanner(result.error);
        return;
      }
      if (result.data.github) setGithub({ ...DEFAULT_GITHUB, ...result.data.github });
      onChanged?.();
    } finally {
      setGhBusy(false);
    }
  };

  const handleOpenSlackManifest = async () => {
    setErrorBanner(null);
    const result = await hubMutate<{ ok?: boolean; manifestUrl?: string }>(
      '/api/connectors/slack/manifest-url',
      {
        fallbackError: t('settings.connectors.loadError'),
        validate: (data) =>
          Boolean(
            data &&
              typeof data === 'object' &&
              typeof (data as { manifestUrl?: unknown }).manifestUrl === 'string' &&
              (data as { manifestUrl: string }).manifestUrl.trim().length > 0,
          ),
      },
    );
    if (!result.ok) {
      setErrorBanner(result.error);
      return;
    }
    try {
      await openUpdateExternalUrl(result.data.manifestUrl!);
    } catch {
      setErrorBanner(t('settings.connectors.loadError'));
    }
  };

  const handleSaveSlack = async () => {
    const xapp = slackXappDraft.trim();
    const xoxb = slackXoxbDraft.trim();
    const nextErrors: { xapp?: string; xoxb?: string } = {};
    if ((!slack.connected && !xapp) || (xapp && !xapp.startsWith('xapp-'))) {
      nextErrors.xapp = t('settings.connectors.slack.validationXapp');
    }
    if ((!slack.connected && !xoxb) || (xoxb && !xoxb.startsWith('xoxb-'))) {
      nextErrors.xoxb = t('settings.connectors.slack.validationXoxb');
    }
    if (nextErrors.xapp || nextErrors.xoxb) {
      setSlackErrors(nextErrors);
      if (nextErrors.xapp) {
        slackXappRef.current?.focus();
      } else if (nextErrors.xoxb) {
        slackXoxbRef.current?.focus();
      }
      return;
    }
    setSlackBusy(true);
    setSlackErrors({});
    setErrorBanner(null);
    try {
      const channels = slackChannelsDraft
        .split(/[\n,]+/)
        .map((c) => c.trim())
        .filter(Boolean);
      const result = await hubMutate<{ ok?: boolean; slack?: SlackConnectorStatus; error?: string }>(
        '/api/connectors/slack/config',
        {
          method: 'PUT',
          json: {
            ...(xapp ? { xappToken: xapp } : {}),
            ...(xoxb ? { xoxbToken: xoxb } : {}),
            allowedChannels: channels,
          },
          fallbackError: t('settings.connectors.saveError'),
        },
      );
      if (!result.ok || !result.data.ok || !result.data.slack) {
        if (!result.ok && result.status === 0) {
          setSlackErrors({ xapp: t('settings.connectors.saveError') });
          slackXappRef.current?.focus();
          return;
        }
        const rawMsg = (result.ok ? result.data.error : result.error) || '';
        const message = localizeConnectorErr(rawMsg, t('settings.connectors.saveError'));
        if (/xoxb|bot[\s_-]?token/i.test(rawMsg)) {
          setSlackErrors({ xoxb: message });
          slackXoxbRef.current?.focus();
        } else {
          setSlackErrors({ xapp: message });
          slackXappRef.current?.focus();
        }
        return;
      }
      setSlack({ ...DEFAULT_SLACK, ...result.data.slack });
      setSlackXappDraft('');
      setSlackXoxbDraft('');
      setSlackErrors({});
      onChanged?.();
    } finally {
      setSlackBusy(false);
    }
  };

  const handleTestSlack = async () => {
    setSlackTesting(true);
    setSlackTestFeedback(null);
    try {
      let errorRecord: Record<string, unknown> | null = null;
      const result = await hubMutate<{
        ok?: boolean;
        latencyMs?: number;
        slack?: SlackConnectorStatus;
      }>('/api/connectors/slack/test', {
        method: 'POST',
        fallbackError: t('settings.connectors.testFailed'),
        validate: (d) => Boolean(d && typeof d === 'object' && (d as { ok?: unknown }).ok),
        onErrorPayload: (record) => {
          errorRecord = record;
        },
      });
      if (result.ok) {
        if (result.data.slack) setSlack({ ...DEFAULT_SLACK, ...result.data.slack });
        setSlackTestFeedback({ ok: true, ms: result.data.latencyMs ?? 0 });
      } else {
        const errRec = errorRecord as {
          slack?: SlackConnectorStatus;
          latencyMs?: number;
          error?: string;
        } | null;
        if (errRec?.slack) setSlack({ ...DEFAULT_SLACK, ...errRec.slack });
        setSlackTestFeedback({
          ok: false,
          ms: errRec?.latencyMs ?? 0,
          error:
            result.status > 0 && errRec?.error
              ? localizeConnectorErr(errRec.error, t('settings.connectors.testFailed'))
              : undefined,
        });
      }
    } finally {
      setSlackTesting(false);
    }
  };

  const handleDisconnectSlack = async () => {
    setSlackBusy(true);
    setSlackTestFeedback(null);
    setErrorBanner(null);
    try {
      const result = await hubMutate<{ ok?: boolean; slack?: SlackConnectorStatus }>(
        '/api/connectors/slack',
        {
          init: { method: 'DELETE' },
          fallbackError: t('settings.connectors.disconnectError'),
        },
      );
      if (!result.ok) {
        setErrorBanner(result.error);
        return;
      }
      if (result.data.slack) setSlack({ ...DEFAULT_SLACK, ...result.data.slack });
      onChanged?.();
    } finally {
      setSlackBusy(false);
    }
  };

  const handleConnectTelegram = async () => {
    const trimmed = tgTokenDraft.trim();
    if ((!telegram.connected && !trimmed) || (trimmed && !trimmed.includes(':'))) {
      setTgTokenError(t('settings.connectors.telegram.validationToken'));
      tgTokenRef.current?.focus();
      return;
    }
    setTgBusy(true);
    setTgTokenError(null);
    setErrorBanner(null);
    try {
      const result = await hubMutate<{ ok?: boolean; telegram?: TelegramConnectorStatus; error?: string }>(
        '/api/connectors/telegram/connect',
        {
          method: 'POST',
          json: {
            ...(trimmed ? { botToken: trimmed } : {}),
            allowedChatIds: telegram.allowedChatIds,
          },
          fallbackError: t('settings.connectors.saveError'),
        },
      );
      if (!result.ok || !result.data.ok || !result.data.telegram) {
        setTgTokenError(
          !result.ok && result.status === 0
            ? t('settings.connectors.saveError')
            : localizeConnectorErr(
                result.ok ? result.data.error : result.error,
                t('settings.connectors.saveError'),
              ),
        );
        tgTokenRef.current?.focus();
        return;
      }
      setTelegram({ ...DEFAULT_TELEGRAM, ...result.data.telegram });
      setTgTokenDraft('');
      setTgTokenError(null);
      onChanged?.();
    } finally {
      setTgBusy(false);
    }
  };

  const handleStartTelegramPairing = async () => {
    setTgBusy(true);
    setErrorBanner(null);
    try {
      const result = await hubMutate<{
        ok?: boolean;
        code?: string;
        expiresAt?: number;
        telegram?: TelegramConnectorStatus;
        error?: string;
      }>('/api/connectors/telegram/pair', {
        method: 'POST',
        json: {},
        fallbackError: t('settings.connectors.saveError'),
      });
      if (!result.ok || !result.data.ok || !result.data.code || !result.data.expiresAt) {
        setErrorBanner(
          !result.ok && result.status === 0
            ? t('settings.connectors.saveError')
            : localizeConnectorErr(
                result.ok ? result.data.error : result.error,
                t('settings.connectors.saveError'),
              ),
        );
        return;
      }
      if (result.data.telegram) {
        setTelegram({ ...DEFAULT_TELEGRAM, ...result.data.telegram });
      }
      setTgPairingCode({ code: result.data.code, expiresAt: result.data.expiresAt });
    } finally {
      setTgBusy(false);
    }
  };

  const handleCopyPairingCommand = async (code: string) => {
    await copyTgPairCommand(`/pair ${code}`);
  };

  const updateTelegramAllowlist = async (nextChatIds: string[]) => {
    setTgBusy(true);
    setErrorBanner(null);
    try {
      const result = await hubMutate<{ ok?: boolean; telegram?: TelegramConnectorStatus; error?: string }>(
        '/api/connectors/telegram/allowlist',
        {
          method: 'PUT',
          json: { allowedChatIds: nextChatIds },
          fallbackError: t('settings.connectors.saveError'),
        },
      );
      if (!result.ok || !result.data.ok || !result.data.telegram) {
        setErrorBanner(
          !result.ok && result.status === 0
            ? t('settings.connectors.saveError')
            : localizeConnectorErr(
                result.ok ? result.data.error : result.error,
                t('settings.connectors.saveError'),
              ),
        );
        return;
      }
      setTelegram({ ...DEFAULT_TELEGRAM, ...result.data.telegram });
      onChanged?.();
    } finally {
      setTgBusy(false);
    }
  };

  const handleAddTelegramChat = () => {
    const entries = tgChatDraft
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter((s) => /^-?\d{1,20}$/.test(s) && s !== '0');
    if (entries.length === 0) return;
    const merged = Array.from(new Set([...telegram.allowedChatIds, ...entries]));
    setTgChatDraft('');
    void updateTelegramAllowlist(merged);
  };

  const handleRemoveTelegramChat = (chatId: string) => {
    const next = telegram.allowedChatIds.filter((c) => c !== chatId);
    void updateTelegramAllowlist(next);
  };

  const handleTestTelegram = async () => {
    setTgTesting(true);
    setTgTestFeedback(null);
    try {
      let errorRecord: Record<string, unknown> | null = null;
      const result = await hubMutate<{
        ok?: boolean;
        latencyMs?: number;
        telegram?: TelegramConnectorStatus;
      }>('/api/connectors/telegram/test', {
        method: 'POST',
        fallbackError: t('settings.connectors.testFailed'),
        validate: (d) => Boolean(d && typeof d === 'object' && (d as { ok?: unknown }).ok),
        onErrorPayload: (record) => {
          errorRecord = record;
        },
      });
      if (result.ok) {
        if (result.data.telegram) setTelegram({ ...DEFAULT_TELEGRAM, ...result.data.telegram });
        setTgTestFeedback({ ok: true, ms: result.data.latencyMs ?? 0 });
      } else {
        const errRec = errorRecord as {
          telegram?: TelegramConnectorStatus;
          latencyMs?: number;
          error?: string;
        } | null;
        if (errRec?.telegram) setTelegram({ ...DEFAULT_TELEGRAM, ...errRec.telegram });
        setTgTestFeedback({
          ok: false,
          ms: errRec?.latencyMs ?? 0,
          error:
            result.status > 0 && errRec?.error
              ? localizeConnectorErr(errRec.error, t('settings.connectors.testFailed'))
              : undefined,
        });
      }
    } finally {
      setTgTesting(false);
    }
  };

  const handleDisconnectTelegram = async () => {
    setTgBusy(true);
    setTgTestFeedback(null);
    setErrorBanner(null);
    try {
      const result = await hubMutate<{ ok?: boolean; telegram?: TelegramConnectorStatus }>(
        '/api/connectors/telegram/disconnect',
        {
          init: { method: 'POST' },
          fallbackError: t('settings.connectors.disconnectError'),
        },
      );
      if (!result.ok) {
        setErrorBanner(result.error);
        return;
      }
      setTgPairingCode(null);
      if (result.data.telegram) setTelegram({ ...DEFAULT_TELEGRAM, ...result.data.telegram });
      onChanged?.();
    } finally {
      setTgBusy(false);
    }
  };

  const handleTogglePolicy = async (patch: Partial<ConnectorApprovalPolicy>) => {
    if (savingPolicy) return;
    const seq = ++policyMutationSeqRef.current;
    const previousPolicy = policy;
    const optimistic = { ...previousPolicy, ...patch };
    setSavingPolicy(true);
    setErrorBanner(null);
    setPolicy(optimistic);
    try {
      const result = await hubMutate<{ ok?: boolean; policy?: ConnectorApprovalPolicy }>(
        '/api/connectors/policy',
        {
          init: {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
          },
          fallbackError: t('settings.connectors.saveError'),
          validate: (data) =>
            Boolean(
              data &&
                typeof data === 'object' &&
                'policy' in data &&
                (data as { policy?: unknown }).policy &&
                typeof (data as { policy?: unknown }).policy === 'object',
            ),
        },
      );
      if (seq !== policyMutationSeqRef.current) return;
      if (!result.ok) {
        setPolicy(previousPolicy);
        setErrorBanner(result.error);
        return;
      }
      if (result.data.policy) {
        setPolicy(result.data.policy);
      }
    } finally {
      if (seq === policyMutationSeqRef.current) {
        setSavingPolicy(false);
      }
    }
  };

  const handleDecideApproval = async (id: string, decision: 'approve' | 'deny') => {
    setDecidingId(id);
    setErrorBanner(null);
    setApprovalErrors((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      const result = await hubMutate(`/api/connectors/approvals/${encodeURIComponent(id)}/decide`, {
        init: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision }),
        },
        fallbackError: t('settings.connectors.approvals.decideError'),
      });
      if (!result.ok) {
        setErrorBanner(result.error);
        setApprovalErrors((prev) => ({ ...prev, [id]: result.error }));
        return;
      }
      await loadStatus();
    } finally {
      setDecidingId(null);
    }
  };

  const pendingApprovalsCount = approvals.filter((item) => item.status === 'pending').length;

  const approvalTone = (
    status: ConnectorApprovalStatus,
  ): 'warning' | 'success' | 'info' | 'danger' | 'neutral' => {
    if (status === 'pending') return 'warning';
    if (status === 'approved' || status === 'consumed') return 'success';
    if (status === 'denied') return 'danger';
    return 'neutral';
  };

  const pairingValid = Boolean(tgPairingCode && tgPairingCode.expiresAt > Date.now());
  const isGithubOpen = expandedConnector === 'github';
  const isSlackOpen = expandedConnector === 'slack';
  const isTelegramOpen = expandedConnector === 'telegram' || pairingValid;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {errorBanner ? (
        <Alert
          tone="danger"
          title={errorBanner}
          onDismiss={() => setErrorBanner(null)}
        />
      ) : null}

      {/* ==================== 1–3. Collapsible Agent-Identity Integrations ==================== */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {/* 1. GitHub <slug>[bot] */}
        <div className="hi0-macset__group hi0-conn-card" data-connector="github">
          <button
            type="button"
            className="hi0-conn-card__head"
            aria-expanded={isGithubOpen}
            onClick={() => toggleConnector('github')}
          >
            <span className="hi0-macset__row-left" style={{ flex: 1, minWidth: 0 }}>
              <span
                className="hi0-conn-card__ico"
                data-connected={github.connected ? 'true' : undefined}
                aria-hidden="true"
              >
                <GitBranch size={15} />
              </span>
              <span className="hi0-macset__row-text">
                <span className="hi0-macset__row-title">
                  {t('settings.connectors.github.sectionTitle')}
                </span>
                <span className="hi0-macset__row-sub">
                  {github.connected && github.identityLabel
                    ? github.identityLabel
                    : t('settings.connectors.github.summary')}
                </span>
              </span>
            </span>

            <span className="hi0-conn-card__right">
              <Badge size="sm" tone={github.connected ? 'success' : 'neutral'}>
                {github.connected
                  ? t('settings.connectors.connected')
                  : t('settings.connectors.notConnected')}
              </Badge>
              <span className="hi0-conn-card__toggle">
                <span>
                  {isGithubOpen
                    ? t('settings.connectors.collapseAction')
                    : t('settings.connectors.configureAction')}
                </span>
                <ChevronDown size={13} className="hi0-conn-card__chev" aria-hidden="true" />
              </span>
            </span>
          </button>

          {isGithubOpen ? (
            <div className="hi0-conn-card__body">
              {github.connected || ghTestFeedback ? (
                <div className="hi0-macset__row">
                  <span className="hi0-macset__row-text">
                    <span className="hi0-macset__row-title">
                      {github.identityLabel ?? 'GitHub App [bot]'}
                    </span>
                    {github.gitAuthor ? (
                      <span className="hi0-macset__row-sub hi0-macset__mono">
                        {t('settings.connectors.github.gitAuthorLabel')}: {github.gitAuthor.name} &lt;
                        {github.gitAuthor.email}&gt;
                      </span>
                    ) : null}
                  </span>
                  <span className="hi0-macset__row-right" style={{ gap: 8 }}>
                    {ghTestFeedback ? (
                      <Badge size="sm" tone={ghTestFeedback.ok ? 'success' : 'danger'}>
                        {ghTestFeedback.ok
                          ? t('settings.connectors.testPassed', { ms: ghTestFeedback.ms })
                          : ghTestFeedback.error || t('settings.connectors.testFailed')}
                      </Badge>
                    ) : null}
                    {github.connected ? (
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={ghTesting}
                          onClick={() => void handleTestGitHub()}
                        >
                          {ghTesting
                            ? t('settings.connectors.testing')
                            : t('settings.connectors.testAction')}
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={ghBusy}
                          onClick={() => void handleDisconnectGitHub()}
                        >
                          {t('settings.connectors.disconnectAction')}
                        </Button>
                      </>
                    ) : null}
                  </span>
                </div>
              ) : null}

              {!github.connected ? (
                <>
                  <div className="hi0-macset__row">
                    <span className="hi0-macset__row-title">
                      {t('settings.connectors.github.modeLabel')}
                    </span>
                    <SegmentedControl
                      label={t('settings.connectors.github.modeLabel')}
                      value={ghSetupMode}
                      options={[
                        {
                          value: 'manifest',
                          label: t('settings.connectors.github.modeManifest'),
                        },
                        {
                          value: 'manual',
                          label: t('settings.connectors.github.modeManual'),
                        },
                      ]}
                      onValueChange={(val) => {
                        setGhSetupMode(val as 'manifest' | 'manual');
                        setGhManualErrors({});
                      }}
                    />
                  </div>

                  {ghSetupMode === 'manifest' ? (
                    <div className="hi0-macset__row hi0-macset__row--col">
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'flex-end',
                          gap: 8,
                          width: '100%',
                        }}
                      >
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <Input
                            label={t('settings.connectors.github.appNameLabel')}
                            value={ghAppNameDraft}
                            placeholder={t('settings.connectors.github.appNamePlaceholder')}
                            disabled={ghBusy}
                            onChange={(ev) => setGhAppNameDraft(ev.currentTarget.value)}
                          />
                        </div>
                        <Button
                          size="md"
                          variant="primary"
                          loading={ghBusy}
                          onClick={() => void handleLaunchGitHubManifest()}
                        >
                          <ExternalLink size={13} aria-hidden="true" />
                          <span>{t('settings.connectors.github.createManifestAction')}</span>
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <form
                      className="hi0-macset__row hi0-macset__row--col"
                      style={{ gap: 10 }}
                      noValidate
                      onSubmit={(ev) => {
                        ev.preventDefault();
                        void handleSaveManualGitHub();
                      }}
                    >
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, width: '100%' }}>
                        <Input
                          ref={ghAppIdRef}
                          label={t('settings.connectors.github.appIdLabel')}
                          description={t('settings.connectors.github.appIdHint')}
                          error={ghManualErrors.appId}
                          required
                          value={ghManualAppId}
                          placeholder="1049201"
                          disabled={ghBusy}
                          onChange={(ev) => {
                            setGhManualAppId(ev.currentTarget.value);
                            if (ghManualErrors.appId) {
                              setGhManualErrors((prev) => ({ ...prev, appId: undefined }));
                            }
                          }}
                        />
                        <Input
                          ref={ghSlugRef}
                          label={t('settings.connectors.github.appSlugLabel')}
                          description={t('settings.connectors.github.appSlugHint')}
                          error={ghManualErrors.slug}
                          required
                          value={ghManualSlug}
                          placeholder="acme-hi0"
                          disabled={ghBusy}
                          onChange={(ev) => {
                            setGhManualSlug(ev.currentTarget.value);
                            if (ghManualErrors.slug) {
                              setGhManualErrors((prev) => ({ ...prev, slug: undefined }));
                            }
                          }}
                        />
                      </div>
                      <div style={{ width: '100%' }}>
                        <PasswordField
                          ref={ghPemRef}
                          label={t('settings.connectors.github.pemLabel')}
                          description={t('settings.connectors.github.pemHint')}
                          error={ghManualErrors.pem}
                          required
                          value={ghManualPem}
                          placeholder={t('settings.connectors.github.pemPlaceholder')}
                          revealAriaLabel={t('settings.connectors.revealSecretAria')}
                          concealAriaLabel={t('settings.connectors.concealSecretAria')}
                          disabled={ghBusy}
                          onChange={(ev) => {
                            setGhManualPem(ev.currentTarget.value);
                            if (ghManualErrors.pem) {
                              setGhManualErrors((prev) => ({ ...prev, pem: undefined }));
                            }
                          }}
                        />
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'flex-end', width: '100%' }}>
                        <Button
                          type="submit"
                          size="sm"
                          variant="primary"
                          loading={ghBusy}
                        >
                          {t('settings.connectors.github.saveManualAction')}
                        </Button>
                      </div>
                    </form>
                  )}
                </>
              ) : null}

              {/* Per-Repo Allowlist Gatekeeper */}
              <div className="hi0-macset__row hi0-macset__row--col">
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, width: '100%' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Input
                      label={t('settings.connectors.github.allowlistLabel')}
                      value={repoDraft}
                      placeholder={t('settings.connectors.github.allowlistPlaceholder')}
                      disabled={ghBusy}
                      onChange={(ev) => setRepoDraft(ev.currentTarget.value)}
                      onKeyDown={(ev) => {
                        if (ev.key === 'Enter') {
                          ev.preventDefault();
                          handleAddRepo();
                        }
                      }}
                    />
                  </div>
                  <Badge
                    size="sm"
                    tone={github.allowedRepos.length > 0 ? 'info' : 'neutral'}
                  >
                    {github.allowedRepos.length > 0
                      ? t('settings.connectors.github.reposCountBadge', {
                          count: github.allowedRepos.length,
                        })
                      : t('settings.connectors.github.zeroReposBadge')}
                  </Badge>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={ghBusy || !repoDraft.trim()}
                    onClick={handleAddRepo}
                  >
                    {t('settings.connectors.github.addRepoAction')}
                  </Button>
                </div>

                {github.allowedRepos.length > 0 ? (
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: 6,
                      marginTop: 8,
                      width: '100%',
                    }}
                  >
                    {github.allowedRepos.map((repo) => (
                      <span
                        key={repo}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}
                      >
                        <Badge size="sm" tone="neutral" className="hi0-macset__mono">
                          {repo}
                        </Badge>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={ghBusy}
                          aria-label={t('settings.connectors.github.removeRepoAria', { repo })}
                          onClick={() => handleRemoveRepo(repo)}
                        >
                          <X size={11} aria-hidden="true" />
                        </Button>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="hi0-macset__row">
                <span className="hi0-macset__row-title">
                  {t('settings.connectors.github.etagPollerLabel')}
                </span>
                <Switch
                  checked={github.etagPollerEnabled}
                  aria-label={t('settings.connectors.github.etagPollerLabel')}
                  disabled={ghBusy}
                  onCheckedChange={(checked) => {
                    void updateGitHubReposOrPoller({ etagPollerEnabled: checked });
                  }}
                />
              </div>

              <div className="hi0-macset__row">
                <span className="hi0-macset__row-title">
                  {t('settings.connectors.github.autoTriageLabel')}
                </span>
                <Switch
                  checked={github.autoTriageMentions}
                  aria-label={t('settings.connectors.github.autoTriageLabel')}
                  disabled={ghBusy}
                  onCheckedChange={(checked) => {
                    void handleToggleGitHubAutonomy(checked);
                  }}
                />
              </div>
            </div>
          ) : null}
        </div>

        {/* 2. Slack @Hi0 · Socket Mode */}
        <div className="hi0-macset__group hi0-conn-card" data-connector="slack">
          <button
            type="button"
            className="hi0-conn-card__head"
            aria-expanded={isSlackOpen}
            onClick={() => toggleConnector('slack')}
          >
            <span className="hi0-macset__row-left" style={{ flex: 1, minWidth: 0 }}>
              <span
                className="hi0-conn-card__ico"
                data-connected={slack.connected ? 'true' : undefined}
                aria-hidden="true"
              >
                <MessageSquare size={15} />
              </span>
              <span className="hi0-macset__row-text">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span className="hi0-macset__row-title">
                    {t('settings.connectors.slack.sectionTitle')}
                  </span>
                  {slack.connected ? (
                    <Badge size="sm" tone={slack.socketConnected ? 'success' : 'info'}>
                      {slack.socketConnected
                        ? t('settings.connectors.slack.socketLiveBadge')
                        : t('settings.connectors.slack.socketIdleBadge')}
                    </Badge>
                  ) : null}
                </span>
                <span className="hi0-macset__row-sub">
                  {slack.connected
                    ? `${slack.identityLabel ?? '@Hi0'}${slack.teamName ? ` · ${slack.teamName}` : ''}`
                    : t('settings.connectors.slack.summary')}
                </span>
              </span>
            </span>

            <span className="hi0-conn-card__right">
              <Badge size="sm" tone={slack.connected ? 'success' : 'neutral'}>
                {slack.connected
                  ? t('settings.connectors.connected')
                  : t('settings.connectors.notConnected')}
              </Badge>
              <span className="hi0-conn-card__toggle">
                <span>
                  {isSlackOpen
                    ? t('settings.connectors.collapseAction')
                    : t('settings.connectors.configureAction')}
                </span>
                <ChevronDown size={13} className="hi0-conn-card__chev" aria-hidden="true" />
              </span>
            </span>
          </button>

          {isSlackOpen ? (
            <div className="hi0-conn-card__body">
              <div className="hi0-macset__row">
                <span className="hi0-macset__row-text">
                  <span className="hi0-macset__row-title">
                    {slack.connected
                      ? `${slack.identityLabel ?? '@Hi0'}${slack.teamName ? ` · ${slack.teamName}` : ''}`
                      : t('settings.connectors.slack.sectionTitle')}
                  </span>
                </span>

                <span className="hi0-macset__row-right" style={{ gap: 8 }}>
                  {slackTestFeedback ? (
                    <Badge size="sm" tone={slackTestFeedback.ok ? 'success' : 'danger'}>
                      {slackTestFeedback.ok
                        ? t('settings.connectors.testPassed', { ms: slackTestFeedback.ms })
                        : slackTestFeedback.error || t('settings.connectors.testFailed')}
                    </Badge>
                  ) : null}
                  <Button
                    size="sm"
                    variant={slack.connected ? 'secondary' : 'primary'}
                    onClick={() => void handleOpenSlackManifest()}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>{t('settings.connectors.slack.openManifestAction')}</span>
                  </Button>
                  {slack.connected ? (
                    <>
                      <Button
                        size="sm"
                        variant="secondary"
                        loading={slackTesting}
                        onClick={() => void handleTestSlack()}
                      >
                        {slackTesting
                          ? t('settings.connectors.testing')
                          : t('settings.connectors.testAction')}
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={slackBusy}
                        onClick={() => void handleDisconnectSlack()}
                      >
                        {t('settings.connectors.disconnectAction')}
                      </Button>
                    </>
                  ) : null}
                </span>
              </div>

              <form
                className="hi0-macset__row hi0-macset__row--col"
                style={{ gap: 10 }}
                noValidate
                onSubmit={(ev) => {
                  ev.preventDefault();
                  void handleSaveSlack();
                }}
              >
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, width: '100%' }}>
                  <PasswordField
                    ref={slackXappRef}
                    label={t('settings.connectors.slack.xappLabel')}
                    description={t('settings.connectors.slack.xappHint')}
                    error={slackErrors.xapp}
                    required={!slack.connected}
                    value={slackXappDraft}
                    placeholder={
                      slack.connected
                        ? t('settings.connectors.slack.xappSavedPlaceholder')
                        : t('settings.connectors.slack.xappPlaceholder')
                    }
                    revealAriaLabel={t('settings.connectors.revealSecretAria')}
                    concealAriaLabel={t('settings.connectors.concealSecretAria')}
                    disabled={slackBusy}
                    onChange={(ev) => {
                      setSlackXappDraft(ev.currentTarget.value);
                      if (slackErrors.xapp) {
                        setSlackErrors((prev) => ({ ...prev, xapp: undefined }));
                      }
                    }}
                  />
                  <PasswordField
                    ref={slackXoxbRef}
                    label={t('settings.connectors.slack.xoxbLabel')}
                    description={t('settings.connectors.slack.xoxbHint')}
                    error={slackErrors.xoxb}
                    required={!slack.connected}
                    value={slackXoxbDraft}
                    placeholder={
                      slack.connected
                        ? t('settings.connectors.slack.xoxbSavedPlaceholder')
                        : t('settings.connectors.slack.xoxbPlaceholder')
                    }
                    revealAriaLabel={t('settings.connectors.revealSecretAria')}
                    concealAriaLabel={t('settings.connectors.concealSecretAria')}
                    disabled={slackBusy}
                    onChange={(ev) => {
                      setSlackXoxbDraft(ev.currentTarget.value);
                      if (slackErrors.xoxb) {
                        setSlackErrors((prev) => ({ ...prev, xoxb: undefined }));
                      }
                    }}
                  />
                </div>

                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, width: '100%' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Input
                      label={t('settings.connectors.slack.channelsLabel')}
                      value={slackChannelsDraft}
                      placeholder={t('settings.connectors.slack.channelsPlaceholder')}
                      disabled={slackBusy}
                      onChange={(ev) => setSlackChannelsDraft(ev.currentTarget.value)}
                    />
                  </div>
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    loading={slackBusy}
                  >
                    {t('settings.connectors.slack.saveConnectAction')}
                  </Button>
                </div>
              </form>
            </div>
          ) : null}
        </div>

        {/* 3. Telegram Bot · Zero-IP Long-Polling */}
        <div className="hi0-macset__group hi0-conn-card" data-connector="telegram">
          <button
            type="button"
            className="hi0-conn-card__head"
            aria-expanded={isTelegramOpen}
            onClick={() => toggleConnector('telegram')}
          >
            <span className="hi0-macset__row-left" style={{ flex: 1, minWidth: 0 }}>
              <span
                className="hi0-conn-card__ico"
                data-connected={telegram.connected ? 'true' : undefined}
                aria-hidden="true"
              >
                <Send size={15} />
              </span>
              <span className="hi0-macset__row-text">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span className="hi0-macset__row-title">
                    {t('settings.connectors.telegram.sectionTitle')}
                  </span>
                  {telegram.connected ? (
                    <Badge size="sm" tone={telegram.pollingActive ? 'success' : 'info'}>
                      {telegram.pollingActive
                        ? t('settings.connectors.telegram.pollingLiveBadge')
                        : t('settings.connectors.telegram.pollingIdleBadge')}
                    </Badge>
                  ) : null}
                </span>
                <span className="hi0-macset__row-sub">
                  {telegram.connected && telegram.identityLabel
                    ? telegram.identityLabel
                    : t('settings.connectors.telegram.summary')}
                </span>
              </span>
            </span>

            <span className="hi0-conn-card__right">
              <Badge size="sm" tone={telegram.connected ? 'success' : 'neutral'}>
                {telegram.connected
                  ? t('settings.connectors.connected')
                  : t('settings.connectors.notConnected')}
              </Badge>
              <span className="hi0-conn-card__toggle">
                <span>
                  {isTelegramOpen
                    ? t('settings.connectors.collapseAction')
                    : t('settings.connectors.configureAction')}
                </span>
                <ChevronDown size={13} className="hi0-conn-card__chev" aria-hidden="true" />
              </span>
            </span>
          </button>

          {isTelegramOpen ? (
            <div className="hi0-conn-card__body">
              {telegram.connected || tgTestFeedback ? (
                <div className="hi0-macset__row">
                  <span className="hi0-macset__row-text">
                    <span className="hi0-macset__row-title">
                      {telegram.identityLabel ?? 'Telegram Bot'}
                    </span>
                    {telegram.connected && telegram.botId ? (
                      <span
                        className="hi0-macset__row-sub hi0-macset__mono"
                        style={{ fontVariantNumeric: 'tabular-nums' }}
                      >
                        ID: {telegram.botId}
                      </span>
                    ) : null}
                  </span>

                  <span className="hi0-macset__row-right" style={{ gap: 8 }}>
                    {tgTestFeedback ? (
                      <Badge size="sm" tone={tgTestFeedback.ok ? 'success' : 'danger'}>
                        {tgTestFeedback.ok
                          ? t('settings.connectors.testPassed', { ms: tgTestFeedback.ms })
                          : tgTestFeedback.error || t('settings.connectors.testFailed')}
                      </Badge>
                    ) : null}
                    {telegram.connected ? (
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={tgTesting}
                          onClick={() => void handleTestTelegram()}
                        >
                          {tgTesting
                            ? t('settings.connectors.testing')
                            : t('settings.connectors.testAction')}
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={tgBusy}
                          onClick={() => void handleDisconnectTelegram()}
                        >
                          {t('settings.connectors.disconnectAction')}
                        </Button>
                      </>
                    ) : null}
                  </span>
                </div>
              ) : null}

              <form
                className="hi0-macset__row hi0-macset__row--col"
                noValidate
                onSubmit={(ev) => {
                  ev.preventDefault();
                  void handleConnectTelegram();
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, width: '100%' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <PasswordField
                      ref={tgTokenRef}
                      label={t('settings.connectors.telegram.tokenLabel')}
                      description={t('settings.connectors.telegram.tokenHint')}
                      error={tgTokenError ?? undefined}
                      required={!telegram.connected}
                      value={tgTokenDraft}
                      placeholder={
                        telegram.connected
                          ? t('settings.connectors.telegram.tokenSavedPlaceholder')
                          : t('settings.connectors.telegram.tokenPlaceholder')
                      }
                      revealAriaLabel={t('settings.connectors.revealSecretAria')}
                      concealAriaLabel={t('settings.connectors.concealSecretAria')}
                      disabled={tgBusy}
                      onChange={(ev) => {
                        setTgTokenDraft(ev.currentTarget.value);
                        if (tgTokenError) {
                          setTgTokenError(null);
                        }
                      }}
                    />
                  </div>
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    loading={tgBusy}
                  >
                    {t('settings.connectors.telegram.saveConnectAction')}
                  </Button>
                </div>
              </form>

              {/* 1-Click 6-Digit Pairing Flow */}
              {telegram.connected ? (
                <div className="hi0-macset__row">
                  <span className="hi0-macset__row-left">
                    <span className="hi0-macset__row-icon" aria-hidden="true">
                      <KeyRound size={15} />
                    </span>
                    <span className="hi0-macset__row-text">
                      <span className="hi0-macset__row-title">
                        {t('settings.connectors.telegram.pairLabel')}
                      </span>
                      {pairingValid && tgPairingCode ? (
                        <span className="hi0-macset__row-sub">
                          {t('settings.connectors.telegram.pairSendCommandHint', {
                            bot: telegram.identityLabel ?? '@bot',
                          })}
                        </span>
                      ) : null}
                    </span>
                  </span>

                  <span className="hi0-macset__row-right" style={{ gap: 8 }}>
                    {pairingValid && tgPairingCode ? (
                      <>
                        <Badge
                          size="md"
                          tone="info"
                          className="hi0-macset__mono"
                          style={{ fontVariantNumeric: 'tabular-nums' }}
                        >
                          /pair {tgPairingCode.code}
                        </Badge>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => void handleCopyPairingCommand(tgPairingCode.code)}
                        >
                          {tgPairCopied ? (
                            <Check size={12} aria-hidden="true" />
                          ) : (
                            <Copy size={12} aria-hidden="true" />
                          )}
                          <span>
                            {tgPairCopied
                              ? t('settings.connectors.telegram.copiedPairBadge')
                              : t('settings.connectors.telegram.copyPairAction')}
                          </span>
                        </Button>
                      </>
                    ) : null}
                    <Button
                      size="sm"
                      variant={pairingValid ? 'secondary' : 'primary'}
                      disabled={tgBusy}
                      onClick={() => void handleStartTelegramPairing()}
                    >
                      {pairingValid
                        ? t('settings.connectors.telegram.pairRefreshAction')
                        : t('settings.connectors.telegram.pairAction')}
                    </Button>
                  </span>
                </div>
              ) : null}

              {/* Fail-Closed Allowed Chat IDs Chips */}
              <div className="hi0-macset__row hi0-macset__row--col">
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, width: '100%' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Input
                      label={t('settings.connectors.telegram.allowlistLabel')}
                      value={tgChatDraft}
                      placeholder={t('settings.connectors.telegram.allowlistPlaceholder')}
                      disabled={tgBusy}
                      onChange={(ev) => setTgChatDraft(ev.currentTarget.value)}
                      onKeyDown={(ev) => {
                        if (ev.key === 'Enter') {
                          ev.preventDefault();
                          handleAddTelegramChat();
                        }
                      }}
                    />
                  </div>
                  <Badge
                    size="sm"
                    tone={telegram.allowedChatIds.length > 0 ? 'info' : 'neutral'}
                  >
                    {telegram.allowedChatIds.length > 0
                      ? t('settings.connectors.telegram.chatsCountBadge', {
                          count: telegram.allowedChatIds.length,
                        })
                      : t('settings.connectors.telegram.zeroChatsBadge')}
                  </Badge>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={tgBusy || !tgChatDraft.trim()}
                    onClick={handleAddTelegramChat}
                  >
                    {t('settings.connectors.telegram.addChatAction')}
                  </Button>
                </div>

                {telegram.allowedChatIds.length > 0 ? (
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: 6,
                      marginTop: 8,
                      width: '100%',
                    }}
                  >
                    {telegram.allowedChatIds.map((chatId) => (
                      <span
                        key={chatId}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}
                      >
                        <Badge
                          size="sm"
                          tone="neutral"
                          className="hi0-macset__mono"
                          style={{ fontVariantNumeric: 'tabular-nums' }}
                        >
                          {chatId}
                        </Badge>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={tgBusy}
                          aria-label={t('settings.connectors.telegram.removeChatAria', { chatId })}
                          onClick={() => handleRemoveTelegramChat(chatId)}
                        >
                          <X size={11} aria-hidden="true" />
                        </Button>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* ==================== 4. Argument-Hash Approval Policy & Ledger (only when >=1 connector active) ==================== */}
      {github.connected || slack.connected || telegram.connected || approvals.length > 0 ? (
        <div>
          <h3 className="hi0-macset__section-label">
            {t('settings.connectors.policy.sectionTitle')}
          </h3>
          <div className="hi0-macset__group">
            <div className="hi0-macset__row">
              <span className="hi0-macset__row-title">
                {t('settings.connectors.policy.mergePr')}
              </span>
              <Switch
                checked={policy.requireApprovalForMergePr}
                disabled={savingPolicy}
                aria-label={t('settings.connectors.policy.mergePr')}
                onCheckedChange={(checked) =>
                  void handleTogglePolicy({ requireApprovalForMergePr: checked })
                }
              />
            </div>
            <div className="hi0-macset__row">
              <span className="hi0-macset__row-title">
                {t('settings.connectors.policy.uninvitedSlack')}
              </span>
              <Switch
                checked={policy.requireApprovalForUninvitedChannel}
                disabled={savingPolicy}
                aria-label={t('settings.connectors.policy.uninvitedSlack')}
                onCheckedChange={(checked) =>
                  void handleTogglePolicy({ requireApprovalForUninvitedChannel: checked })
                }
              />
            </div>
            <div className="hi0-macset__row">
              <span className="hi0-macset__row-title">
                {t('settings.connectors.policy.allWrites')}
              </span>
              <Switch
                checked={policy.requireApprovalForAllWrites}
                disabled={savingPolicy}
                aria-label={t('settings.connectors.policy.allWrites')}
                onCheckedChange={(checked) =>
                  void handleTogglePolicy({ requireApprovalForAllWrites: checked })
                }
              />
            </div>
          </div>
        </div>
      ) : null}

      {approvals.length > 0 ? (
        <div>
          <div className="hi0-macset__section-head">
            <h3 className="hi0-macset__section-label">
              {t('settings.connectors.approvals.sectionTitle')}
            </h3>
            {pendingApprovalsCount > 0 ? (
              <Badge size="sm" tone="warning">
                {t('settings.connectors.approvals.pendingBadge', {
                  count: pendingApprovalsCount,
                })}
              </Badge>
            ) : null}
          </div>

          <div className="hi0-macset__group">
            {approvals.slice(0, 12).map((item) => (
              <div
                key={item.id}
                className="hi0-macset__row"
                style={
                  approvalErrors[item.id]
                    ? { flexDirection: 'column', alignItems: 'stretch', gap: 8 }
                    : undefined
                }
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    width: '100%',
                  }}
                >
                  <span className="hi0-macset__row-text" style={{ flex: 1, minWidth: 0 }}>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span className="hi0-macset__row-title">{item.summary}</span>
                      <Badge size="sm" tone={approvalTone(item.status)}>
                        {t(`settings.connectors.approvals.status.${item.status}`)}
                      </Badge>
                    </span>
                    <span className="hi0-macset__row-sub">
                      {item.connector} · {item.tool}
                    </span>
                  </span>

                  {item.status === 'pending' ? (
                    <span className="hi0-macset__row-right" style={{ gap: 6 }}>
                      <Button
                        size="sm"
                        variant="primary"
                        loading={decidingId === item.id}
                        onClick={(ev) => {
                          if (!isTrustedPhysicalEvent(ev)) return;
                          void handleDecideApproval(item.id, 'approve');
                        }}
                      >
                        {t('settings.connectors.approvals.approveAction')}
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={decidingId === item.id}
                        onClick={(ev) => {
                          if (!isTrustedPhysicalEvent(ev)) return;
                          void handleDecideApproval(item.id, 'deny');
                        }}
                      >
                        {t('settings.connectors.approvals.denyAction')}
                      </Button>
                    </span>
                  ) : null}
                </div>
                {approvalErrors[item.id] ? (
                  <Alert
                    tone="danger"
                    title={approvalErrors[item.id]}
                    onDismiss={() =>
                      setApprovalErrors((prev) => {
                        const next = { ...prev };
                        delete next[item.id];
                        return next;
                      })
                    }
                  />
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
