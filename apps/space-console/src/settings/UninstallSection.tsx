import { AlertTriangle, Loader2, RotateCw, Trash2 } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  TechnicalDetailsDisclosure,
  type TechnicalDetailEntry,
} from '../components/TechnicalDetailsDisclosure';
import { useI18n } from '../i18n';
import { formatUserError, type FormattedUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import {
  normalizeHubNetworkError,
  parseHubJsonResponse,
  resolveHubErrorMessage,
} from '../lib/hub-response';
import { Button } from '../ui';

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
  onUninstalled?: (opts: { removedRuntime: boolean; removedAppData: boolean }) => void;
}

export function UninstallSection({ disabled = false, onUninstalled }: UninstallSectionProps) {
  const { t, tp, locale } = useI18n();
  const reducedMotion = useReducedMotion();

  const [open, setOpen] = useState(false);
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [plan, setPlan] = useState<UninstallPlanResponse['plan'] | null>(null);
  const [planError, setPlanError] = useState<FormattedUserError | null>(null);

  const [removeRuntime, setRemoveRuntime] = useState(true);
  const [removeMcpAndSkills, setRemoveMcpAndSkills] = useState(true);
  const [removeAppData, setRemoveAppData] = useState(true);
  const [removeWorkspace, setRemoveWorkspace] = useState(false);
  const [stopContainerEngine, setStopContainerEngine] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [execError, setExecError] = useState<FormattedUserError | null>(null);
  const [doneMessage, setDoneMessage] = useState<string | null>(null);

  const fetchPlan = useCallback(async () => {
    setLoadingPlan(true);
    try {
      const res = await hubFetch('/api/system/uninstall-plan', { method: 'GET' });
      const parsed = await parseHubJsonResponse<UninstallPlanResponse>(res);
      if (!parsed.ok) {
        setPlanError(
          formatUserError(parsed.error.detail ?? parsed.error.errorCode, {
            fallbackMessage: resolveHubErrorMessage(
              parsed.error,
              'errors.api.uninstallPlanFailed',
              locale,
            ),
            locale,
            context: 'uninstall',
          }),
        );
        setPlan(null);
      } else if (!parsed.data.plan) {
        const missingPlanError = {
          status: parsed.status,
          errorCode: 'UNINSTALL_PLAN_FAILED',
          retryable: true,
          detail: 'Missing plan payload in /api/system/uninstall-plan response',
        };
        setPlanError(
          formatUserError(missingPlanError.detail, {
            fallbackMessage: resolveHubErrorMessage(
              missingPlanError,
              'errors.api.uninstallPlanFailed',
              locale,
            ),
            locale,
            context: 'uninstall',
          }),
        );
        setPlan(null);
      } else {
        setPlanError(null);
        setPlan(parsed.data.plan);
        setRemoveWorkspace(false);
      }
    } catch (err) {
      const netErr = normalizeHubNetworkError(err);
      setPlanError(
        formatUserError(netErr.detail ?? err, {
          fallbackMessage: resolveHubErrorMessage(
            netErr,
            'errors.api.uninstallPlanFailed',
            locale,
          ),
          locale,
          context: 'uninstall',
        }),
      );
      setPlan(null);
    } finally {
      setLoadingPlan(false);
    }
  }, [locale]);

  useEffect(() => {
    if (!open) return;
    setPlanError(null);
    setExecError(null);
    setDoneMessage(null);
    void fetchPlan();
  }, [open, fetchPlan]);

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
      const res = await hubFetch('/api/system/uninstall', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          confirm: true,
          removeRuntime,
          removeMcpAndSkills,
          removeAppData,
          removeWorkspace:
            !plan?.workspaceProtectedReason && Boolean(plan?.workspaceExists) && removeWorkspace,
          stopContainerEngine: Boolean(plan?.appleContainerInstalled) && stopContainerEngine,
          removeAppBundle: false,
        }),
      });
      const parsed = await parseHubJsonResponse<UninstallExecuteResponse>(res);
      if (!parsed.ok) {
        setExecError(
          formatUserError(parsed.error.detail ?? parsed.error.errorCode, {
            fallbackMessage: resolveHubErrorMessage(
              parsed.error,
              'errors.api.uninstallFailed',
              locale,
            ),
            locale,
            context: 'uninstall',
          }),
        );
      } else {
        setDoneMessage(t('settings.general.uninstallDone'));
        if (onUninstalled) {
          onUninstalled({ removedRuntime: removeRuntime, removedAppData: removeAppData });
        } else {
          void fetchPlan();
        }
      }
    } catch (err) {
      const netErr = normalizeHubNetworkError(err);
      setExecError(
        formatUserError(netErr.detail ?? err, {
          fallbackMessage: resolveHubErrorMessage(netErr, 'errors.api.uninstallFailed', locale),
          locale,
          context: 'uninstall',
        }),
      );
    } finally {
      setSubmitting(false);
    }
  };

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
      <div className="hi0-macset__row">
        <div className="hi0-macset__row-text">
          <span className="hi0-macset__row-title">{t('settings.general.uninstallTitle')}</span>
          <span className="hi0-macset__row-sub">{t('settings.general.uninstallDesc')}</span>
        </div>
        <div className="hi0-macset__row-right">
          <Button
            size="sm"
            variant="danger"
            disabled={disabled || submitting}
            onClick={() => setOpen((prev) => !prev)}
          >
            <span>{t('settings.general.uninstallButton')}</span>
          </Button>
        </div>
      </div>

      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            key="inline-uninstall-confirm"
            className="hi0-macset__inline-confirm-wrap"
            role="alertdialog"
            aria-labelledby="hi0-uninstall-confirm-title"
            initial={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
            animate={reducedMotion ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
            transition={
              reducedMotion
                ? { duration: 0.1 }
                : {
                    height: { type: 'spring', stiffness: 380, damping: 34, mass: 0.8 },
                    opacity: { duration: 0.16, ease: [0.16, 1, 0.3, 1] },
                  }
            }
          >
            <div className="hi0-macset__inline-confirm">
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
                <div className="hi0-macset__uninstall-error-block" role="alert">
                  <div className="hi0-macset__uninstall-error-row">
                    <span className="hi0-macset__uninstall-error">{planError.message}</span>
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
                  <TechnicalDetailsDisclosure compact details={planError.technicalDetail} />
                </div>
              ) : plan ? (
                <>
                  <div className="hi0-macset__uninstall-list">
                    <label className="hi0-macset__uninstall-item">
                      <input
                        type="checkbox"
                        checked={removeRuntime}
                        disabled={submitting}
                        onChange={(e) => setRemoveRuntime(e.target.checked)}
                      />
                      <span className="hi0-macset__uninstall-item-body">
                        <span className="hi0-macset__uninstall-item-label">
                          {t('settings.general.uninstallOptRuntime')}
                        </span>
                        <span className="hi0-macset__uninstall-item-meta">
                          {runtimeSummary}
                        </span>
                      </span>
                    </label>

                    <label className="hi0-macset__uninstall-item">
                      <input
                        type="checkbox"
                        checked={removeMcpAndSkills}
                        disabled={submitting}
                        onChange={(e) => setRemoveMcpAndSkills(e.target.checked)}
                      />
                      <span className="hi0-macset__uninstall-item-body">
                        <span className="hi0-macset__uninstall-item-label">
                          {t('settings.general.uninstallOptMcp')}
                        </span>
                        <span className="hi0-macset__uninstall-item-meta">{mcpSummary}</span>
                      </span>
                    </label>

                    <label className="hi0-macset__uninstall-item">
                      <input
                        type="checkbox"
                        checked={removeAppData}
                        disabled={submitting}
                        onChange={(e) => setRemoveAppData(e.target.checked)}
                      />
                      <span className="hi0-macset__uninstall-item-body">
                        <span className="hi0-macset__uninstall-item-label">
                          {t('settings.general.uninstallOptData')}
                        </span>
                        <span className="hi0-macset__uninstall-item-meta hi0-macset__mono">
                          {dataSummary}
                        </span>
                      </span>
                    </label>

                    {plan.workspaceDir ? (
                      <label
                        className={`hi0-macset__uninstall-item${
                          plan.workspaceProtectedReason || !plan.workspaceExists
                            ? ' hi0-macset__uninstall-item--disabled'
                            : ''
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={removeWorkspace}
                          disabled={
                            submitting ||
                            Boolean(plan.workspaceProtectedReason) ||
                            !plan.workspaceExists
                          }
                          onChange={(e) => setRemoveWorkspace(e.target.checked)}
                        />
                        <span className="hi0-macset__uninstall-item-body">
                          <span className="hi0-macset__uninstall-item-label">
                            {t('settings.general.uninstallOptWorkspace')}
                          </span>
                          <span className="hi0-macset__uninstall-item-meta">
                            {plan.workspaceProtectedReason
                              ? plan.workspaceProtectedReason
                              : t('settings.general.uninstallWorkspaceSize', {
                                  size: formatSize(plan.workspaceBytes),
                                })}
                          </span>
                        </span>
                      </label>
                    ) : null}

                    {plan.appleContainerInstalled ? (
                      <label className="hi0-macset__uninstall-item">
                        <input
                          type="checkbox"
                          checked={stopContainerEngine}
                          disabled={submitting}
                          onChange={(e) => setStopContainerEngine(e.target.checked)}
                        />
                        <span className="hi0-macset__uninstall-item-body">
                          <span className="hi0-macset__uninstall-item-label">
                            {t('settings.general.uninstallOptStopEngine')}
                          </span>
                          <span className="hi0-macset__uninstall-item-meta">
                            {t('settings.general.uninstallStopEngineMeta')}
                          </span>
                        </span>
                      </label>
                    ) : null}
                  </div>
                  <TechnicalDetailsDisclosure compact details={planTechnicalDetails} />
                </>
              ) : null}

              {execError ? (
                <div className="hi0-macset__uninstall-error-block" role="alert">
                  <div className="hi0-macset__uninstall-error">{execError.message}</div>
                  <TechnicalDetailsDisclosure compact details={execError.technicalDetail} />
                </div>
              ) : null}
              {doneMessage ? (
                <div className="hi0-macset__uninstall-done" role="status">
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
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </>
  );
}
