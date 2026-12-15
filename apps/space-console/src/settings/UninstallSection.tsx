import { AlertTriangle, Check, Copy, Loader2, Trash2 } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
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
    appleContainerUninstallCommand: string | null;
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
    appleContainerUninstallCommand: string | null;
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
  const { t, tp } = useI18n();
  const reducedMotion = useReducedMotion();

  const [open, setOpen] = useState(false);
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [plan, setPlan] = useState<UninstallPlanResponse['plan'] | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);

  const [removeRuntime, setRemoveRuntime] = useState(true);
  const [removeMcpAndSkills, setRemoveMcpAndSkills] = useState(true);
  const [removeAppData, setRemoveAppData] = useState(true);
  const [removeWorkspace, setRemoveWorkspace] = useState(false);
  const [stopContainerEngine, setStopContainerEngine] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [execError, setExecError] = useState<string | null>(null);
  const [doneMessage, setDoneMessage] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const fetchPlan = useCallback(async () => {
    setLoadingPlan(true);
    setPlanError(null);
    try {
      const res = await hubFetch('/api/system/uninstall-plan', { method: 'GET' });
      const data = (await res.json()) as UninstallPlanResponse;
      if (!res.ok || !data.ok || !data.plan) {
        setPlanError(data.error || `HTTP ${res.status}`);
        setPlan(null);
      } else {
        setPlan(data.plan);
        setRemoveWorkspace(false);
      }
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : String(err));
      setPlan(null);
    } finally {
      setLoadingPlan(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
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
      const data = (await res.json()) as UninstallExecuteResponse;
      if (!res.ok || !data.ok) {
        setExecError(data.error || data.result?.errors?.join('; ') || `HTTP ${res.status}`);
      } else {
        setDoneMessage(t('settings.general.uninstallDone'));
        if (onUninstalled) {
          onUninstalled({ removedRuntime: removeRuntime, removedAppData: removeAppData });
        } else {
          void fetchPlan();
        }
      }
    } catch (err) {
      setExecError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyEngineCmd = async () => {
    const cmd = plan?.appleContainerUninstallCommand;
    if (!cmd) return;
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const runtimeSummary = plan
    ? [...plan.containers, ...plan.images].join(' · ') || t('settings.general.uninstallNone')
    : '';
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
        <span className="hi0-macset__row-title">{t('settings.general.uninstallTitle')}</span>
        <Button
          size="sm"
          variant="danger"
          disabled={disabled || submitting}
          onClick={() => setOpen((prev) => !prev)}
        >
          <Trash2 size={13} aria-hidden="true" />
          <span>{t('settings.general.uninstallButton')}</span>
        </Button>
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

              {loadingPlan && !plan ? (
                <div className="hi0-macset__uninstall-status">
                  <Loader2 size={13} className="hi0-spin" aria-hidden="true" />
                  <span>{t('settings.general.uninstallLoading')}</span>
                </div>
              ) : planError ? (
                <div className="hi0-macset__uninstall-error">{planError}</div>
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
                        <span className="hi0-macset__uninstall-item-meta hi0-macset__mono">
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
                          <span className="hi0-macset__uninstall-item-meta hi0-macset__mono">
                            {plan.workspaceProtectedReason
                              ? plan.workspaceProtectedReason
                              : `${plan.workspaceDir} (${formatSize(plan.workspaceBytes)})`}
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
                          <span className="hi0-macset__uninstall-item-meta hi0-macset__mono">
                            container system stop
                          </span>
                        </span>
                      </label>
                    ) : null}
                  </div>

                  {plan.appleContainerUninstallCommand ? (
                    <div className="hi0-macset__uninstall-hint">
                      <span className="hi0-macset__uninstall-hint-label">
                        {t('settings.general.uninstallEngineHint')}
                      </span>
                      <div className="hi0-macset__uninstall-cmd">
                        <code className="hi0-macset__mono">
                          {plan.appleContainerUninstallCommand}
                        </code>
                        <button
                          type="button"
                          className="hi0-macset__uninstall-copy"
                          onClick={() => void handleCopyEngineCmd()}
                          aria-label={copiedCmd ? t('common.copied') : t('common.copy')}
                        >
                          {copiedCmd ? (
                            <Check size={12} aria-hidden="true" />
                          ) : (
                            <Copy size={12} aria-hidden="true" />
                          )}
                          <span>{copiedCmd ? t('common.copied') : t('common.copy')}</span>
                        </button>
                      </div>
                    </div>
                  ) : null}
                </>
              ) : null}

              {execError ? <div className="hi0-macset__uninstall-error">{execError}</div> : null}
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
