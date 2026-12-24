import {
  BookOpen,
  Bug,
  Check,
  Copy,
  ExternalLink,
  FolderOpen,
  RefreshCw,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { openUpdateExternalUrl } from '../lib/use-in-app-updater';
import { Badge, Button } from '../ui';
import {
  copyTextSafely,
  extractAdviceCommands,
  formatDoctorReportText,
  HI0_DOCS_URL,
  HI0_ISSUES_URL,
  resolvePlatformLogPath,
  type DoctorCheckStatus,
  type DoctorReport,
} from './diagnostics-helpers';

interface DiagnosticsSettingsSectionProps {
  active: boolean;
}

function badgeToneForStatus(status: DoctorCheckStatus): 'success' | 'warning' | 'danger' {
  if (status === 'pass') return 'success';
  if (status === 'warn') return 'warning';
  return 'danger';
}

export function DiagnosticsSettingsSection({ active }: DiagnosticsSettingsSectionProps) {
  const { t } = useI18n();
  const [report, setReport] = useState<DoctorReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const seqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  const flashCopied = useCallback((key: string) => {
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
      copyTimerRef.current = null;
    }, 2000);
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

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
        setError(data?.error || t('settings.diagnostics.loadError'));
        return;
      }
      setReport(data);
    } catch {
      if (seq !== seqRef.current) return;
      setError(t('settings.diagnostics.loadError'));
    } finally {
      if (seq === seqRef.current) {
        setLoading(false);
      }
    }
  }, [t]);

  useEffect(() => {
    if (!active) return;
    void runDiagnostics();
  }, [active, runDiagnostics]);

  const handleCopyText = useCallback(
    async (key: string, text: string) => {
      const ok = await copyTextSafely(text);
      if (ok) flashCopied(key);
    },
    [flashCopied],
  );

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
                {copiedKey === 'full-report' ? (
                  <Check size={13} aria-hidden="true" />
                ) : (
                  <Copy size={13} aria-hidden="true" />
                )}
                <span>
                  {copiedKey === 'full-report'
                    ? t('settings.diagnostics.copied')
                    : t('settings.diagnostics.copyFullReport')}
                </span>
              </Button>
            ) : null}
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
              <div className="hi0-macset__row-text">
                <span className="hi0-macset__row-title">
                  {t('settings.diagnostics.envSummary')}
                </span>
                <span className="hi0-macset__row-sub hi0-macset__mono">
                  {`v${report.version} · ${report.platform}/${report.arch} · ${report.runtimeKind}`}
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
                <span className="hi0-macset__row-sub">{error}</span>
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
            const commands = extractAdviceCommands(item.advice);
            return (
              <div key={item.id} className="hi0-macset__diag-item">
                <div className="hi0-macset__diag-item-top">
                  <span className="hi0-macset__row-title">{item.label}</span>
                  <Badge size="sm" tone={badgeToneForStatus(item.status)}>
                    {statusLabel(item.status)}
                  </Badge>
                </div>
                <p className="hi0-macset__diag-detail">{item.detail}</p>
                {item.advice ? (
                  <div className="hi0-macset__diag-advice">
                    <p className="hi0-macset__diag-advice-text">{item.advice}</p>
                    {commands.length > 0 ? (
                      <div className="hi0-macset__diag-cmd-list">
                        {commands.map((cmd, idx) => {
                          const key = `cmd:${item.id}:${idx}`;
                          const isCopied = copiedKey === key;
                          return (
                            <div key={key} className="hi0-macset__diag-cmd">
                              <code className="hi0-macset__diag-cmd-code">{cmd}</code>
                              <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => void handleCopyText(key, cmd)}
                              >
                                {isCopied ? (
                                  <Check size={12} aria-hidden="true" />
                                ) : (
                                  <Copy size={12} aria-hidden="true" />
                                )}
                                <span>
                                  {isCopied
                                    ? t('settings.diagnostics.copied')
                                    : t('settings.diagnostics.copyCommand')}
                                </span>
                              </Button>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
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
                  {copiedKey === 'log-path' ? (
                    <Check size={13} aria-hidden="true" />
                  ) : (
                    <Copy size={13} aria-hidden="true" />
                  )}
                  <span>
                    {copiedKey === 'log-path'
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
            onClick={() => void openUpdateExternalUrl(HI0_ISSUES_URL)}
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
