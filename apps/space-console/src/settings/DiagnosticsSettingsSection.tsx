import {
  BookOpen,
  Bug,
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  RefreshCw,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { TechnicalDetailsDisclosure } from '../components/TechnicalDetailsDisclosure';
import { useI18n } from '../i18n';
import { useKeyedCopyFeedback } from '../lib/clipboard';
import { formatRuntimeEnvironmentSummary, presentDoctorCheck } from '../lib/diagnostics-copy';
import { formatUserError, type FormattedUserError } from '../lib/error-format';
import { hubFetch } from '../lib/hub-auth';
import { hubMutate } from '../lib/hub-mutation';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';
import { Alert, Badge, Button, useLiveAnnouncer } from '../ui';
import {
  buildPrefilledIssueUrl,
  formatDoctorReportText,
  HI0_DOCS_URL,
  resolvePlatformLogPath,
  type DoctorCheckStatus,
  type DoctorReport,
} from './diagnostics-helpers';

interface DiagnosticsSettingsSectionProps {
  active: boolean;
  onOpenMcpSettings?: () => void;
}

function badgeToneForStatus(status: DoctorCheckStatus): 'success' | 'warning' | 'danger' {
  if (status === 'pass') return 'success';
  if (status === 'warn') return 'warning';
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
  const [exportError, setExportError] = useState<FormattedUserError | null>(null);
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
    const fallbackError = t('settings.diagnostics.exportSupportBundleError');
    setExportingBundle(true);
    setExportError(null);
    let contentDisposition = '';
    try {
      const result = await hubMutate<Record<string, unknown>>('/api/system/support-bundle', {
        fallbackError,
        onResponse: (res) => {
          contentDisposition = res.headers.get('content-disposition') ?? '';
        },
        validate: (data) => Boolean(data && typeof data === 'object' && !Array.isArray(data)),
      });
      if (!result.ok) {
        const rawInput =
          result.status >= 400 && result.error === fallbackError
            ? `HTTP ${result.status}`
            : result.error;
        const formatted = formatUserError(rawInput, {
          fallbackMessage: fallbackError,
          locale,
        });
        setExportError(formatted);
        announce(formatted.message, {
          politeness: 'assertive',
          dedupeKey: 'diagnostics:support-bundle-error',
        });
        return;
      }

      const filenameMatch = /filename="?([^";]+)"?/i.exec(contentDisposition);
      const filename = filenameMatch?.[1]?.trim() || 'hi0-support-bundle.json';
      const blob = new Blob([`${JSON.stringify(result.data, null, 2)}\n`], {
        type: 'application/json;charset=utf-8',
      });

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
    } finally {
      setExportingBundle(false);
    }
  }, [announce, locale, t]);

  const canOpenNativeLogs =
    typeof window !== 'undefined' && typeof window.hi0Native?.openLogsFolder === 'function';
  const fallbackLogPath = resolvePlatformLogPath(report?.platform);

  const statusLabel = (status: DoctorCheckStatus) => {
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

        {exportError ? (
          <Alert
            tone="danger"
            open
            title={exportError.summary}
            onDismiss={() => setExportError(null)}
          >
            {exportError.hint}
          </Alert>
        ) : null}

        <div className="hi0-macset__group">
          {report ? (
            <div className="hi0-macset__row hi0-macset__diag-meta">
              <div className="hi0-macset__row-text">
                <span className="hi0-macset__row-title">
                  {t('settings.diagnostics.envSummary')}
                </span>
                <span className="hi0-macset__row-sub">
                  {formatRuntimeEnvironmentSummary(report, locale)}
                </span>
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
                      <Badge size="sm" tone={badgeToneForStatus(item.status)}>
                        {statusLabel(item.status)}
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

      <section className="hi0-macset__section">
        <h3 className="hi0-macset__section-label">{t('settings.diagnostics.sectionSupport')}</h3>
        <div className="hi0-macset__group">
          <button
            type="button"
            className="hi0-macset__row hi0-macset__row--drill"
            onClick={() => void openUpdateExternalUrl(HI0_DOCS_URL)}
          >
            <span className="hi0-macset__row-text">
              <span className="hi0-macset__row-title-line">
                <BookOpen size={14} aria-hidden="true" />
                <span className="hi0-macset__row-title">
                  {t('settings.support.documentation')}
                </span>
              </span>
              <span className="hi0-macset__row-sub">
                {t('settings.support.documentationDesc')}
              </span>
            </span>
            <span className="hi0-macset__row-right">
              <ExternalLink size={14} aria-hidden="true" />
            </span>
          </button>

          <button
            type="button"
            className="hi0-macset__row hi0-macset__row--drill"
            onClick={() => void openUpdateExternalUrl(buildPrefilledIssueUrl(report))}
          >
            <span className="hi0-macset__row-text">
              <span className="hi0-macset__row-title-line">
                <Bug size={14} aria-hidden="true" />
                <span className="hi0-macset__row-title">
                  {t('settings.support.reportIssue')}
                </span>
              </span>
              <span className="hi0-macset__row-sub">
                {t('settings.support.reportIssueDesc')}
              </span>
            </span>
            <span className="hi0-macset__row-right">
              <ExternalLink size={14} aria-hidden="true" />
            </span>
          </button>
        </div>
      </section>
    </>
  );
}
