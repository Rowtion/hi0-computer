import {
  Activity,
  Check,
  Copy,
  Download,
  FolderOpen,
  RefreshCw,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { useI18n } from '../i18n';
import { useKeyedCopyFeedback } from '../lib/clipboard';
import { formatRuntimeEnvironmentSummary, presentDoctorCheck } from '../lib/diagnostics-copy';
import { hubFetch } from '../lib/hub-auth';
import { Badge, Button, useLiveAnnouncer } from '../ui';
import {
  formatDoctorReportText,
  resolvePlatformLogPath,
  type DoctorCheckItem,
  type DoctorCheckStatus,
  type DoctorReport,
} from './diagnostics-helpers';

interface DiagnosticsSettingsSectionProps {
  active: boolean;
  onOpenMcpSettings?: () => void;
}

function isOptionalMcpUnconnectedCheck(item: DoctorCheckItem): boolean {
  return (
    item.id === 'mcp-clients' &&
    item.status === 'warn' &&
    (item.code === 'mcp_none_connected' || item.code === 'mcp_none_detected')
  );
}

function badgeToneForCheck(item: DoctorCheckItem): 'success' | 'warning' | 'danger' | 'neutral' {
  if (isOptionalMcpUnconnectedCheck(item)) return 'neutral';
  if (item.status === 'pass') return 'success';
  if (item.status === 'warn') return 'warning';
  return 'danger';
}

export function DiagnosticsSettingsSection({
  active,
  onOpenMcpSettings,
}: DiagnosticsSettingsSectionProps) {
  const { t, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
  const [report, setReport] = useState<DoctorReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [exportingBundle, setExportingBundle] = useState(false);
  const [error, setError] = useState<{ message?: string } | null>(null);
  const { copiedKeys, copyKey } = useKeyedCopyFeedback(2000);
  const seqRef = useRef(0);
  const prevErrorRef = useRef<string | null>(null);
  const prevLoadingRef = useRef(false);

  const runDiagnostics = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await hubFetch('/api/system/doctor');
      const data = (await res.json().catch(() => null)) as
        | (DoctorReport & { error?: string })
        | null;
      if (seq !== seqRef.current) return;
      if (!res.ok || !data || !Array.isArray(data.checks)) {
        setError({ message: data?.error || undefined });
        return;
      }
      setReport(data);
    } catch {
      if (seq !== seqRef.current) return;
      setError({});
    } finally {
      if (seq === seqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void runDiagnostics();
  }, [active, runDiagnostics]);

  useEffect(() => {
    const loadErrorLabel = t('settings.diagnostics.loadError');
    const errorText = error ? error.message?.trim() || loadErrorLabel : null;
    if (errorText && errorText !== prevErrorRef.current) {
      const message = errorText === loadErrorLabel ? errorText : `${loadErrorLabel} ${errorText}`;
      announce(message, {
        politeness: 'assertive',
        dedupeKey: 'diagnostics:error',
      });
    }
    prevErrorRef.current = errorText;
  }, [announce, error, t]);

  useEffect(() => {
    if (loading && !prevLoadingRef.current) {
      announce(t('settings.diagnostics.running'), {
        politeness: 'polite',
        dedupeKey: 'diagnostics:running',
      });
    }
    prevLoadingRef.current = loading;
  }, [announce, loading, t]);

  const handleCopyText = useCallback(
    async (key: string, text: string) => {
      await copyKey(key, text);
    },
    [copyKey],
  );

  const handleExportSupportBundle = useCallback(async () => {
    setExportingBundle(true);
    try {
      const res = await hubFetch('/api/system/support-bundle');
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(errBody?.error || t('settings.diagnostics.exportSupportBundleError'));
      }
      const blob = await res.blob();
      const disposition = res.headers.get('content-disposition') ?? '';
      const filenameMatch = /filename="?([^";]+)"?/i.exec(disposition);
      const filename = filenameMatch?.[1]?.trim() || 'hi0-support-bundle.json';

      if (typeof document !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = filename;
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
        window.setTimeout(() => {
          URL.revokeObjectURL(objectUrl);
        }, 1000);
      }
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : t('settings.diagnostics.exportSupportBundleError');
      announce(message, {
        politeness: 'assertive',
        dedupeKey: 'diagnostics:support-bundle-error',
      });
    } finally {
      setExportingBundle(false);
    }
  }, [announce, t]);

  const canOpenNativeLogs =
    typeof window !== 'undefined' && typeof window.hi0Native?.openLogsFolder === 'function';
  const fallbackLogPath = resolvePlatformLogPath(report?.platform);

  const statusLabel = (item: DoctorCheckItem) => {
    if (isOptionalMcpUnconnectedCheck(item)) return t('settings.mcp.status.notConnected');
    const status: DoctorCheckStatus = item.status;
    if (status === 'pass') return t('settings.diagnostics.statusPass');
    if (status === 'warn') return t('settings.diagnostics.statusWarn');
    return t('settings.diagnostics.statusFail');
  };

  return (
    <>
      <section className="hi0-macset__section">
        <div className="hi0-macset__diag-head">
          <h3 className="hi0-macset__section-label">{t('settings.diagnostics.sectionChecks')}</h3>
          <div className="hi0-macset__diag-actions">
            {report ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void handleCopyText('full-report', formatDoctorReportText(report))}
              >
                {copiedKeys['full-report'] ? (
                  <Check size={13} aria-hidden="true" />
                ) : (
                  <Copy size={13} aria-hidden="true" />
                )}
                <span>
                  {copiedKeys['full-report']
                    ? t('settings.diagnostics.copied')
                    : t('settings.diagnostics.copyFullReport')}
                </span>
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              disabled={exportingBundle}
              onClick={() => void handleExportSupportBundle()}
            >
              <Download size={13} aria-hidden="true" />
              <span>
                {exportingBundle
                  ? t('settings.diagnostics.exportingSupportBundle')
                  : t('settings.diagnostics.exportSupportBundle')}
              </span>
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={loading}
              onClick={() => void runDiagnostics()}
            >
              <RefreshCw
                size={13}
                className={loading ? 'hi0-spin' : undefined}
                aria-hidden="true"
              />
              <span>
                {loading
                  ? t('settings.diagnostics.running')
                  : t('settings.diagnostics.runAction')}
              </span>
            </Button>
          </div>
        </div>

        <div className="hi0-macset__group">
          {report ? (
            <div className="hi0-macset__row hi0-macset__diag-meta">
              <div className="hi0-macset__row-left">
                <span className="hi0-macset__row-icon" aria-hidden="true">
                  <Activity size={17} strokeWidth={1.9} />
                </span>
                <div className="hi0-macset__row-text">
                  <span className="hi0-macset__row-title">
                    {t('settings.diagnostics.envSummary')}
                  </span>
                  <span className="hi0-macset__row-sub">
                    {formatRuntimeEnvironmentSummary(report, locale)}
                  </span>
                </div>
              </div>
              <div className="hi0-macset__row-right">
                <Badge size="sm" tone={report.ok ? 'success' : 'danger'}>
                  {report.ok
                    ? t('settings.diagnostics.overallOk')
                    : t('settings.diagnostics.overallIssues')}
                </Badge>
              </div>
            </div>
          ) : null}

          {error ? (
            <div className="hi0-macset__row">
              <div className="hi0-macset__row-text">
                <span className="hi0-macset__row-title">{t('settings.diagnostics.loadError')}</span>
                <span className="hi0-macset__row-sub">
                  {error.message || t('settings.diagnostics.loadError')}
                </span>
              </div>
            </div>
          ) : null}

          {!report && loading ? (
            <div className="hi0-macset__row">
              <div className="hi0-macset__row-text">
                <span className="hi0-macset__row-sub">{t('settings.diagnostics.running')}</span>
              </div>
            </div>
          ) : null}

          {report?.checks.map((item) => {
            const presented = presentDoctorCheck(item, locale);
            return (
              <div key={item.id} className="hi0-macset__diag-item">
                <div className="hi0-macset__diag-item-row">
                  <div className="hi0-macset__diag-item-main">
                    <div className="hi0-macset__diag-item-top">
                      <span className="hi0-macset__row-title">{presented.title}</span>
                      <Badge size="sm" tone={badgeToneForCheck(item)}>
                        {statusLabel(item)}
                      </Badge>
                    </div>
                    <p className="hi0-macset__diag-detail">{presented.summary}</p>
                    {presented.guidance ? (
                      <p className="hi0-macset__diag-guidance">{presented.guidance}</p>
                    ) : null}
                  </div>
                  {presented.action === 'openMcpSettings' && onOpenMcpSettings ? (
                    <div className="hi0-macset__diag-item-cta">
                      <Button size="sm" variant="secondary" onClick={onOpenMcpSettings}>
                        <span>{t('settings.diagnostics.openMcpSettings')}</span>
                      </Button>
                    </div>
                  ) : null}
                </div>
                {presented.technicalDetails.length > 0 ? (
                  <TechnicalDetailsDisclosure compact details={presented.technicalDetails} />
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      <section className="hi0-macset__section">
        <h3 className="hi0-macset__section-label">{t('settings.diagnostics.sectionLogs')}</h3>
        <div className="hi0-macset__group">
          <div className="hi0-macset__row">
            <div className="hi0-macset__row-left">
              <span className="hi0-macset__row-icon" aria-hidden="true">
                <FolderOpen size={17} strokeWidth={1.9} />
              </span>
              <div className="hi0-macset__row-text">
                <span className="hi0-macset__row-title">
                  {t('settings.diagnostics.logsFolderTitle')}
                </span>
                <span className="hi0-macset__row-sub hi0-macset__mono">
                  {canOpenNativeLogs
                    ? t('settings.diagnostics.logsFolderDesc')
                    : fallbackLogPath}
                </span>
              </div>
            </div>
            <div className="hi0-macset__row-right">
              {canOpenNativeLogs ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => window.hi0Native?.openLogsFolder?.()}
                >
                  <FolderOpen size={13} aria-hidden="true" />
                  <span>{t('settings.diagnostics.openLogsFolder')}</span>
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void handleCopyText('log-path', fallbackLogPath)}
                >
                  {copiedKeys['log-path'] ? (
                    <Check size={13} aria-hidden="true" />
                  ) : (
                    <Copy size={13} aria-hidden="true" />
                  )}
                  <span>
                    {copiedKeys['log-path']
                      ? t('settings.diagnostics.copied')
                      : t('settings.diagnostics.copyLogPath')}
                  </span>
                </Button>
              )}
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
