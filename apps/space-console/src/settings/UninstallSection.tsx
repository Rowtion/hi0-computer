import { AlertTriangle, Archive, Loader2, RotateCw, Trash2 } from 'lucide-react';
import { m, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  TechnicalDetailsDisclosure,
  type TechnicalDetailEntry,
} from '../components/TechnicalDetailsDisclosure';
import { useI18n } from '../i18n';
import { formatUserError } from '../lib/error-format';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { hubFetch } from '../lib/hub-auth';
import { hubMutate } from '../lib/hub-mutation';
import {
  normalizeHubNetworkError,
  parseHubJsonResponse,
  resolveHubErrorMessage,
  type HubApiError,
} from '../lib/hub-response';
import { Button, Checkbox, motionTokens, OverlayDialog, useLiveAnnouncer } from '../ui';

interface UninstallPlanResponse {
  ok: boolean;
  plan?: {
    platform: string;
    runtimeKind: string;
    containers: string[];
    images: string[];
    connectedMcpClients: Array<{ id: string; name: string; configPath: string }>;
    installedSkillDirs: string[];
    appDataPaths: Array<{ path: string; exists: boolean; bytes: number }>;
    workspaceDir: string | null;
    workspaceExists: boolean;
    workspaceBytes: number;
    workspaceProtectedReason: string | null;
    appBundlePath: string | null;
    appleContainerInstalled: boolean;
    estimatedAppDataBytes: number;
  };
  error?: string;
}

interface UninstallExecuteResponse {
  ok: boolean;
  result?: {
    ok: boolean;
    willQuit: boolean;
    steps: Array<{ id: string; status: string; detail: string }>;
    errors: string[];
  };
  error?: string;
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export interface UninstallSectionProps {
  disabled?: boolean;
  onOpenBackup?: () => void;
  onUninstalled?: (opts: { removedRuntime: boolean; removedAppData: boolean }) => void;
}

export function UninstallSection({
  disabled = false,
  onOpenBackup,
  onUninstalled,
}: UninstallSectionProps) {
  const { t, tp, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
  const reducedMotion = useReducedMotion();

  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [plan, setPlan] = useState<UninstallPlanResponse['plan'] | null>(null);
  const [planError, setPlanError] = useState<HubApiError | null>(null);

  const [removeRuntime, setRemoveRuntime] = useState(true);
  const [removeMcpAndSkills, setRemoveMcpAndSkills] = useState(true);
  const [removeAppData, setRemoveAppData] = useState(true);
  const [removeWorkspace, setRemoveWorkspace] = useState(false);
  const [stopContainerEngine, setStopContainerEngine] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [execError, setExecError] = useState<HubApiError | null>(null);
  const [doneMessage, setDoneMessage] = useState<string | null>(null);

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM, () => {
    if (!submitting) setOpen(false);
  });

  const fetchPlan = useCallback(async () => {
    setLoadingPlan(true);
    try {
      const res = await hubFetch('/api/system/uninstall-plan', { method: 'GET' });
      const parsed = await parseHubJsonResponse<UninstallPlanResponse>(res);
      if (!parsed.ok) {
        setPlanError(parsed.error);
        setPlan(null);
      } else if (!parsed.data.plan) {
        setPlanError({
          status: parsed.status,
          errorCode: 'UNINSTALL_PLAN_FAILED',
          retryable: true,
          detail: 'Missing plan payload in /api/system/uninstall-plan response',
        });
        setPlan(null);
      } else {
        setPlanError(null);
        setPlan(parsed.data.plan);
        setRemoveWorkspace(false);
      }
    } catch (err) {
      setPlanError(normalizeHubNetworkError(err));
      setPlan(null);
    } finally {
      setLoadingPlan(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setPlanError(null);
    setExecError(null);
    setDoneMessage(null);
    void fetchPlan();
  }, [open, fetchPlan]);

  useEffect(() => {
    if (open && loadingPlan && !plan) {
      announce(t('settings.general.uninstallLoading'), {
        politeness: 'polite',
        dedupeKey: 'uninstall-loading',
      });
    }
  }, [announce, loadingPlan, open, plan, t]);

  useEffect(() => {
    if (planError) {
      announce(resolveHubErrorMessage(planError, 'errors.api.uninstallPlanFailed'), {
        politeness: 'assertive',
      });
    }
  }, [announce, planError]);

  useEffect(() => {
    if (execError) {
      announce(resolveHubErrorMessage(execError, 'errors.api.uninstallFailed'), {
        politeness: 'assertive',
      });
    }
  }, [announce, execError]);

  useEffect(() => {
    if (doneMessage) {
      announce(doneMessage, { politeness: 'polite' });
    }
  }, [announce, doneMessage]);

  const anySelected =
    removeRuntime ||
    removeMcpAndSkills ||
    removeAppData ||
    (!plan?.workspaceProtectedReason && Boolean(plan?.workspaceExists) && removeWorkspace) ||
    (Boolean(plan?.appleContainerInstalled) && stopContainerEngine);

  const handleConfirm = async () => {
    if (submitting || !anySelected) return;
    setSubmitting(true);
    setExecError(null);
    try {
      let errorRecord: Record<string, unknown> | null = null;
      const result = await hubMutate<UninstallExecuteResponse>('/api/system/uninstall', {
        method: 'POST',
        json: {
          confirm: true,
          removeRuntime,
          removeMcpAndSkills,
          removeAppData,
          removeWorkspace:
            !plan?.workspaceProtectedReason && Boolean(plan?.workspaceExists) && removeWorkspace,
          stopContainerEngine: Boolean(plan?.appleContainerInstalled) && stopContainerEngine,
          removeAppBundle: false,
        },
        onErrorPayload: (record) => {
          errorRecord = record;
        },
      });
      if (!result.ok) {
        if (result.status === 0) {
          setExecError({
            status: 0,
            errorCode: 'NETWORK_ERROR',
            retryable: true,
            detail: result.error,
          });
        } else {
          const rec = errorRecord as {
            errorCode?: unknown;
            retryable?: unknown;
            error?: unknown;
          } | null;
          const errorCode =
            typeof rec?.errorCode === 'string' && rec.errorCode.trim().length > 0
              ? rec.errorCode.trim()
              : result.status >= 500
                ? 'HUB_UNAVAILABLE'
                : 'INVALID_RESPONSE';
          const retryable =
            typeof rec?.retryable === 'boolean'
              ? rec.retryable
              : result.status === 409 || result.status === 429 || result.status >= 500;
          const serverMsg =
            typeof rec?.error === 'string' && rec.error.trim().length > 0
              ? rec.error.trim()
              : undefined;
          setExecError({
            status: result.status,
            errorCode,
            retryable,
            detail: serverMsg
              ? `HTTP ${result.status} [${errorCode}]: ${serverMsg}`
              : `HTTP ${result.status} [${errorCode}]`,
          });
        }
      } else {
        setDoneMessage(t('settings.general.uninstallDone'));
        if (onUninstalled) {
          onUninstalled({ removedRuntime: removeRuntime, removedAppData: removeAppData });
        } else {
          void fetchPlan();
        }
      }
    } finally {
      setSubmitting(false);
    }
  };

  const planErrorFormatted = useMemo(
    () =>
      planError
        ? formatUserError(planError.detail || `HTTP ${planError.status}`, {
            fallbackMessage: resolveHubErrorMessage(
              planError,
              'errors.api.uninstallPlanFailed',
              locale,
            ),
            locale,
            context: 'uninstall',
          })
        : null,
    [planError, locale],
  );
  const execErrorFormatted = useMemo(
    () =>
      execError
        ? formatUserError(execError.detail || `HTTP ${execError.status}`, {
            fallbackMessage: resolveHubErrorMessage(execError, 'errors.api.uninstallFailed', locale),
            locale,
            context: 'uninstall',
          })
        : null,
    [execError, locale],
  );

  const runtimeItemCount = plan ? plan.containers.length + plan.images.length : 0;
  const runtimeSummary = plan
    ? runtimeItemCount > 0
      ? tp('settings.general.uninstallRuntimeCount', runtimeItemCount)
      : t('settings.general.uninstallNone')
    : '';
  const planTechnicalDetails = useMemo<TechnicalDetailEntry[]>(() => {
    if (!plan) return [];
    const entries: TechnicalDetailEntry[] = [];
    if (plan.containers.length > 0) {
      entries.push({ label: 'Containers', value: plan.containers.join(', ') });
    }
    if (plan.images.length > 0) {
      entries.push({ label: 'Images', value: plan.images.join(', ') });
    }
    if (plan.connectedMcpClients.length > 0) {
      entries.push({
        label: 'Config paths',
        value: plan.connectedMcpClients.map((c) => `${c.name}: ${c.configPath}`).join('\n'),
      });
    }
    if (plan.workspaceDir) {
      entries.push({ label: 'Workspace', value: plan.workspaceDir });
    }
    if (plan.appleContainerInstalled) {
      entries.push({ label: 'Stop command', value: 'container system stop' });
    }
    return entries;
  }, [plan]);
  const mcpSummary = plan
    ? plan.connectedMcpClients.length > 0 || plan.installedSkillDirs.length > 0
      ? [
          plan.connectedMcpClients.length > 0
            ? plan.connectedMcpClients.map((c) => c.name).join(', ')
            : null,
          plan.installedSkillDirs.length > 0
            ? tp('settings.general.uninstallSkills', plan.installedSkillDirs.length)
            : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : t('settings.general.uninstallNone')
    : '';
  const dataCount = plan ? plan.appDataPaths.filter((p) => p.exists).length : 0;
  const dataSummary = plan
    ? dataCount > 0
      ? `${formatSize(plan.estimatedAppDataBytes)} (${dataCount})`
      : t('settings.general.uninstallNone')
    : '';

  return (
    <>
      {onOpenBackup ? (
        <div
          className="hi0-macset__row hi0-macset__uninstall-backup-row"
          data-testid="pre-uninstall-backup-shortcut"
        >
          <div className="hi0-macset__row-left">
            <span className="hi0-macset__row-icon" aria-hidden="true">
              <Archive size={17} strokeWidth={1.9} />
            </span>
            <div className="hi0-macset__row-text">
              <span className="hi0-macset__row-title">
                {t('settings.general.uninstallBackupTitle')}
              </span>
              <span className="hi0-macset__row-sub">
                {t('settings.general.uninstallBackupDesc')}
              </span>
            </div>
          </div>
          <div className="hi0-macset__row-right">
            <Button
              size="sm"
              variant="secondary"
              disabled={disabled || submitting}
              data-action="pre-uninstall-backup"
              onClick={onOpenBackup}
            >
              <span>{t('settings.general.uninstallBackupAction')}</span>
            </Button>
          </div>
        </div>
      ) : null}

      <div className="hi0-macset__row">
        <div className="hi0-macset__row-left">
          <span className="hi0-macset__row-icon" aria-hidden="true">
            <Trash2 size={17} strokeWidth={1.9} />
          </span>
          <div className="hi0-macset__row-text">
            <span className="hi0-macset__row-title">{t('settings.general.uninstallTitle')}</span>
            <span className="hi0-macset__row-sub">{t('settings.general.uninstallDesc')}</span>
          </div>
        </div>
        <div className="hi0-macset__row-right">
          <Button
            ref={triggerRef}
            size="sm"
            variant="danger"
            disabled={disabled || submitting}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen((prev) => !prev)}
          >
            <span>{t('settings.general.uninstallButton')}</span>
          </Button>
        </div>
      </div>

      <OverlayDialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!submitting) setOpen(nextOpen);
        }}
        role="alertdialog"
        aria-labelledby="hi0-uninstall-confirm-title"
        returnFocusRef={triggerRef}
        asChild
      >
        <m.div
          key="overlay-uninstall-confirm"
          className="hi0-macset__confirm-overlay arc-ui"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reducedMotion ? 0 : motionTokens.duration.fast }}
          onPointerDown={(ev) => {
            if (ev.target === ev.currentTarget && !submitting) {
              setOpen(false);
            }
          }}
        >
          <m.div
            className="hi0-macset__confirm-dialog hi0-macset__confirm-dialog--wide hi0-macset__inline-confirm"
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.98 }}
            transition={
              reducedMotion
                ? { duration: 0 }
                : {
                    default: motionTokens.spring.smooth,
                    opacity: {
                      duration: motionTokens.duration.fast,
                      ease: [...motionTokens.ease.enter],
                    },
                  }
            }
          >
              <div className="hi0-macset__inline-confirm-head">
                <span className="hi0-macset__inline-confirm-ico" aria-hidden="true">
                  <AlertTriangle size={15} />
                </span>
                <div className="hi0-macset__inline-confirm-copy">
                  <strong
                    id="hi0-uninstall-confirm-title"
                    className="hi0-macset__inline-confirm-title"
                  >
                    {t('settings.general.uninstallConfirmTitle')}
                  </strong>
                </div>
              </div>

              {loadingPlan && !plan && !planError ? (
                <div className="hi0-macset__uninstall-status">
                  <Loader2 size={13} className="hi0-spin" aria-hidden="true" />
                  <span>{t('settings.general.uninstallLoading')}</span>
                </div>
              ) : planError ? (
                <div className="hi0-macset__uninstall-error-block">
                  <div className="hi0-macset__uninstall-error-row">
                    <span className="hi0-macset__uninstall-error">
                      {resolveHubErrorMessage(planError, 'errors.api.uninstallPlanFailed')}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={loadingPlan}
                      disabled={loadingPlan}
                      onClick={() => void fetchPlan()}
                    >
                      <RotateCw size={12} aria-hidden="true" />
                      <span>{t('errorBoundary.retry')}</span>
                    </Button>
                  </div>
                  <TechnicalDetailsDisclosure
                    compact
                    details={planErrorFormatted?.technicalDetail ?? planError.detail}
                  />
                </div>
              ) : plan ? (
                <>
                  <div className="hi0-macset__uninstall-list">
                    <div className="hi0-macset__uninstall-item">
                      <Checkbox
                        tone="danger"
                        checked={removeRuntime}
                        disabled={submitting}
                        onCheckedChange={setRemoveRuntime}
                        label={
                          <span className="hi0-macset__uninstall-item-label">
                            {t('settings.general.uninstallOptRuntime')}
                          </span>
                        }
                        description={
                          <span className="hi0-macset__uninstall-item-meta">
                            {runtimeSummary}
                          </span>
                        }
                      />
                    </div>

                    <div className="hi0-macset__uninstall-item">
                      <Checkbox
                        tone="danger"
                        checked={removeMcpAndSkills}
                        disabled={submitting}
                        onCheckedChange={setRemoveMcpAndSkills}
                        label={
                          <span className="hi0-macset__uninstall-item-label">
                            {t('settings.general.uninstallOptMcp')}
                          </span>
                        }
                        description={
                          <span className="hi0-macset__uninstall-item-meta">{mcpSummary}</span>
                        }
                      />
                    </div>

                    <div className="hi0-macset__uninstall-item">
                      <Checkbox
                        tone="danger"
                        checked={removeAppData}
                        disabled={submitting}
                        onCheckedChange={setRemoveAppData}
                        label={
                          <span className="hi0-macset__uninstall-item-label">
                            {t('settings.general.uninstallOptData')}
                          </span>
                        }
                        description={
                          <span className="hi0-macset__uninstall-item-meta hi0-macset__mono">
                            {dataSummary}
                          </span>
                        }
                      />
                    </div>

                    {plan.workspaceDir ? (
                      <div
                        className={`hi0-macset__uninstall-item${
                          plan.workspaceProtectedReason || !plan.workspaceExists
                            ? ' hi0-macset__uninstall-item--disabled'
                            : ''
                        }`}
                      >
                        <Checkbox
                          tone="danger"
                          checked={removeWorkspace}
                          disabled={
                            submitting ||
                            Boolean(plan.workspaceProtectedReason) ||
                            !plan.workspaceExists
                          }
                          onCheckedChange={setRemoveWorkspace}
                          label={
                            <span className="hi0-macset__uninstall-item-label">
                              {t('settings.general.uninstallOptWorkspace')}
                            </span>
                          }
                          description={
                            <span className="hi0-macset__uninstall-item-meta">
                              {plan.workspaceProtectedReason
                                ? plan.workspaceProtectedReason
                                : t('settings.general.uninstallWorkspaceSize', {
                                    size: formatSize(plan.workspaceBytes),
                                  })}
                            </span>
                          }
                        />
                      </div>
                    ) : null}

                    {plan.appleContainerInstalled ? (
                      <div className="hi0-macset__uninstall-item">
                        <Checkbox
                          tone="danger"
                          checked={stopContainerEngine}
                          disabled={submitting}
                          onCheckedChange={setStopContainerEngine}
                          label={
                            <span className="hi0-macset__uninstall-item-label">
                              {t('settings.general.uninstallOptStopEngine')}
                            </span>
                          }
                          description={
                            <span className="hi0-macset__uninstall-item-meta">
                              {t('settings.general.uninstallStopEngineMeta')}
                            </span>
                          }
                        />
                      </div>
                    ) : null}
                  </div>
                  {onOpenBackup && removeAppData ? (
                    <div
                      className="hi0-macset__uninstall-backup-callout"
                      data-testid="uninstall-dialog-backup-callout"
                    >
                      <div className="hi0-macset__uninstall-backup-callout-copy">
                        <Archive size={15} aria-hidden="true" />
                        <span>{t('settings.general.uninstallBackupTitle')}</span>
                      </div>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={submitting}
                        onClick={() => {
                          setOpen(false);
                          onOpenBackup();
                        }}
                      >
                        <span>{t('settings.general.uninstallBackupAction')}</span>
                      </Button>
                    </div>
                  ) : null}
                  <TechnicalDetailsDisclosure compact details={planTechnicalDetails} />
                </>
              ) : null}

              {execError ? (
                <div className="hi0-macset__uninstall-error-block">
                  <div className="hi0-macset__uninstall-error">
                    {resolveHubErrorMessage(execError, 'errors.api.uninstallFailed')}
                  </div>
                  <TechnicalDetailsDisclosure
                    compact
                    details={execErrorFormatted?.technicalDetail ?? execError.detail}
                  />
                </div>
              ) : null}
              {doneMessage ? (
                <div className="hi0-macset__uninstall-done">
                  {doneMessage}
                </div>
              ) : null}

              <div className="hi0-macset__inline-confirm-actions">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={submitting}
                  onClick={() => setOpen(false)}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  loading={submitting}
                  disabled={!plan || !anySelected || submitting}
                  onClick={() => void handleConfirm()}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  <span>
                    {submitting
                      ? t('settings.general.uninstallRunning')
                      : t('settings.general.uninstallConfirmAction')}
                  </span>
                </Button>
              </div>
          </m.div>
        </m.div>
      </OverlayDialog>
    </>
  );
}
