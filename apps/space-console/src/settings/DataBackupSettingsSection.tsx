import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderArchive,
  KeyRound,
  Loader2,
  Shield,
} from 'lucide-react';
import { m, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n, type MessageKey } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { hubMutate } from '../lib/hub-mutation';
import { Button, motionTokens, OverlayDialog, useLiveAnnouncer } from '../ui';

export const BACKUP_ERROR_CODE_KEYS: Readonly<Record<string, MessageKey>> = {
  ACTIVE_AGENT_RUN: 'settings.backup.error.activeAgentRun',
  ARCHIVE_TOO_LARGE: 'settings.backup.error.archiveTooLarge',
  ARCHIVE_TOO_MANY_ENTRIES: 'settings.backup.error.archiveTooManyEntries',
  CHECKSUM_MISMATCH: 'settings.backup.error.checksumMismatch',
  CORRUPTED_ARCHIVE: 'settings.backup.error.corruptedArchive',
  CORRUPTED_DATABASE: 'settings.backup.error.corruptedDatabase',
  DUPLICATE_ENTRY: 'settings.backup.error.duplicateEntry',
  EMPTY_ARCHIVE: 'settings.backup.error.emptyArchive',
  FORBIDDEN_SECRET_FILE: 'settings.backup.error.forbiddenSecretFile',
  FORBIDDEN_SYMLINK: 'settings.backup.error.forbiddenSymlink',
  INVALID_ARCHIVE: 'settings.backup.error.invalidArchive',
  INVALID_ARTIFACT_PATH: 'settings.backup.error.invalidArtifactPath',
  INVALID_CONNECTORS: 'settings.backup.error.invalidConnectors',
  INVALID_DATABASE_SCHEMA: 'settings.backup.error.invalidDatabaseSchema',
  INVALID_ENTRY_PATH: 'settings.backup.error.invalidEntryPath',
  INVALID_MANIFEST: 'settings.backup.error.invalidManifest',
  INVALID_PREFERENCES: 'settings.backup.error.invalidPreferences',
  MISSING_MANIFEST: 'settings.backup.error.missingManifest',
  MISSING_PAYLOAD_FILE: 'settings.backup.error.missingPayloadFile',
  RESTORE_FAILED: 'settings.backup.error.restoreFailed',
  RESTORE_IN_PROGRESS: 'settings.backup.error.restoreInProgress',
  RESTORE_ROLLBACK_PARTIAL: 'settings.backup.error.restoreRollbackPartial',
  SUPPORT_BUNDLE_NOT_BACKUP: 'settings.backup.error.supportBundleNotBackup',
  UNSUPPORTED_COMPRESSION: 'settings.backup.error.unsupportedCompression',
  UNSUPPORTED_FORMAT: 'settings.backup.error.unsupportedFormat',
  UNSUPPORTED_SCHEMA_VERSION: 'settings.backup.error.unsupportedSchemaVersion',
  UNVERIFIED_FILE: 'settings.backup.error.unverifiedFile',
  UPLOAD_TIMEOUT: 'settings.backup.error.uploadTimeout',
  BACKUP_EXPORT_FAILED: 'settings.backup.exportError',
  BACKUP_INSPECT_FAILED: 'settings.backup.invalidFallback',
  BACKUP_RESTORE_FAILED: 'settings.backup.restoreError',
  BACKUP_UPLOAD_FAILED: 'settings.backup.error.uploadFailed',
};

export function resolveBackupErrorMessage(
  errorCode: string | undefined,
  fallbackKey: MessageKey,
  translate: (key: MessageKey) => string,
): string {
  const normalized = typeof errorCode === 'string' ? errorCode.trim() : '';
  const mappedKey = normalized ? BACKUP_ERROR_CODE_KEYS[normalized] : undefined;
  return translate(mappedKey ?? fallbackKey);
}

interface BackupCounts {
  preferences: number;
  conversations: number;
  memories: number;
  providerProfiles: number;
  connectorConfigs: number;
  artifacts: number;
}

interface BackupSummaryResponse {
  ok: boolean;
  counts?: BackupCounts;
  appVersion?: string;
  error?: string;
}

interface BackupInspectResponse {
  ok: boolean;
  valid?: boolean;
  createdAt?: string;
  appVersion?: string;
  schemaVersion?: number;
  archiveBytes?: number;
  excludedSecrets?: boolean;
  checksumVerified?: boolean;
  counts?: BackupCounts;
  requiresCredentialReconnect?: boolean;
  providerIds?: string[];
  configuredConnectors?: string[];
  error?: string;
  errorCode?: string;
}

interface BackupRestoreResponse {
  ok: boolean;
  restored?: boolean;
  createdAt?: string;
  appVersion?: string;
  counts?: BackupCounts;
  requiresCredentialReconnect?: boolean;
  providerIds?: string[];
  configuredConnectors?: string[];
  error?: string;
  errorCode?: string;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function formatArchiveDate(iso: string, locale: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale === 'zh-Hans' ? 'zh-CN' : 'en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(parsed);
  } catch {
    return iso.slice(0, 10);
  }
}

function parseFilenameFromDisposition(header: string | null): string {
  if (!header) {
    const today = new Date().toISOString().slice(0, 10);
    return `hi0-workspace-${today}.hi0backup`;
  }
  const match = /filename="([^"]+)"/i.exec(header);
  if (match?.[1]) return match[1];
  const today = new Date().toISOString().slice(0, 10);
  return `hi0-workspace-${today}.hi0backup`;
}

export interface DataBackupSettingsSectionProps {
  active: boolean;
  onOpenProviderSettings?: () => void;
  onOpenConnectorSettings?: () => void;
  onWorkspaceRestored?: () => void;
}

export function DataBackupSettingsSection({
  active,
  onOpenProviderSettings,
  onOpenConnectorSettings,
  onWorkspaceRestored,
}: DataBackupSettingsSectionProps) {
  const { t, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
  const reducedMotion = useReducedMotion() ?? false;
  const restoreTriggerRef = useRef<HTMLButtonElement | null>(null);

  const [summary, setSummary] = useState<BackupCounts | null>(null);
  const [exportStatus, setExportStatus] = useState<'idle' | 'exporting' | 'exported'>('idle');
  const [exportError, setExportError] = useState<string | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [inspection, setInspection] = useState<BackupInspectResponse | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);

  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreResult, setRestoreResult] = useState<BackupRestoreResponse | null>(null);

  const filePickerButtonRef = useRef<HTMLButtonElement | null>(null);
  const inspectSeqRef = useRef(0);

  const fetchSummary = useCallback(async () => {
    try {
      const res = await hubFetch('/api/system/backup/summary', { method: 'GET' });
      if (!res.ok) return;
      const data = (await res.json()) as BackupSummaryResponse;
      if (data.ok && data.counts) {
        setSummary(data.counts);
      }
    } catch {
      // Non-fatal: fallback copy renders cleanly without live counts
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void fetchSummary();
  }, [active, fetchSummary]);

  const handleExport = useCallback(async () => {
    if (exportStatus === 'exporting' || restoring) return;
    setExportStatus('exporting');
    setExportError(null);
    try {
      const res = await hubFetch('/api/system/backup/export', { method: 'POST' });
      if (!res.ok) {
        let errorCode: string | undefined;
        try {
          const payload = (await res.json()) as { errorCode?: string };
          errorCode = payload.errorCode;
        } catch {
          // Keep fallback message
        }
        const message = resolveBackupErrorMessage(errorCode, 'settings.backup.exportError', t);
        setExportError(message);
        setExportStatus('idle');
        announce(message, { politeness: 'assertive' });
        return;
      }

      const blob = await res.blob();
      const filename = parseFilenameFromDisposition(res.headers.get('Content-Disposition'));
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);

      setExportStatus('exported');
      announce(t('settings.backup.exported'), { politeness: 'polite' });
      setTimeout(() => {
        setExportStatus((cur) => (cur === 'exported' ? 'idle' : cur));
      }, 1800);
    } catch {
      const message = t('settings.backup.exportError');
      setExportError(message);
      setExportStatus('idle');
      announce(message, { politeness: 'assertive' });
    }
  }, [announce, exportStatus, restoring, t]);

  const handleSelectFile = useCallback(
    async (file: File | undefined) => {
      if (!file) return;
      const seq = ++inspectSeqRef.current;
      if (
        typeof document !== 'undefined' &&
        (!document.activeElement ||
          document.activeElement === document.body ||
          document.activeElement === document.documentElement)
      ) {
        filePickerButtonRef.current?.focus();
      }
      setSelectedFile(file);
      setInspection(null);
      setInspectError(null);
      setRestoreConfirmOpen(false);
      setRestoreError(null);
      setRestoreResult(null);
      setInspecting(true);
      announce(t('settings.backup.inspecting'), { politeness: 'polite' });

      try {
        const buffer = await file.arrayBuffer();
        if (inspectSeqRef.current !== seq) return;
        let inspectErrorCode: string | undefined;
        const result = await hubMutate<BackupInspectResponse>('/api/system/backup/inspect', {
          method: 'POST',
          init: {
            headers: { 'Content-Type': 'application/octet-stream' },
            body: buffer,
          },
          fallbackError: t('settings.backup.invalidFallback'),
          validate: (d) =>
            Boolean(
              d &&
                typeof d === 'object' &&
                (d as BackupInspectResponse).ok &&
                (d as BackupInspectResponse).valid &&
                (d as BackupInspectResponse).counts,
            ),
          onErrorPayload: (record) => {
            if (typeof record?.errorCode === 'string') inspectErrorCode = record.errorCode;
          },
        });
        if (inspectSeqRef.current !== seq) return;
        if (!result.ok) {
          const msg = resolveBackupErrorMessage(
            inspectErrorCode,
            'settings.backup.invalidFallback',
            t,
          );
          setInspectError(msg);
          announce(msg, { politeness: 'assertive' });
        } else {
          const data = result.data;
          setInspection(data);
          announce(
            t('settings.backup.inspectReady', {
              conversations: data.counts!.conversations,
              memories: data.counts!.memories,
              connectors: data.counts!.connectorConfigs,
              artifacts: data.counts!.artifacts,
            }),
            { politeness: 'polite' },
          );
        }
      } catch {
        if (inspectSeqRef.current !== seq) return;
        const msg = t('settings.backup.invalidFallback');
        setInspectError(msg);
        announce(msg, { politeness: 'assertive' });
      } finally {
        if (inspectSeqRef.current === seq) {
          setInspecting(false);
        }
      }
    },
    [announce, t],
  );

  const handleRestore = useCallback(async () => {
    if (!selectedFile || !inspection?.valid || restoring || inspecting) return;
    setRestoring(true);
    setRestoreError(null);
    setRestoreResult(null);

    try {
      const buffer = await selectedFile.arrayBuffer();
      let restoreErrorCode: string | undefined;
      const result = await hubMutate<BackupRestoreResponse>('/api/system/backup/restore', {
        method: 'POST',
        init: {
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buffer,
        },
        fallbackError: t('settings.backup.restoreError'),
        validate: (d) =>
          Boolean(
            d &&
              typeof d === 'object' &&
              (d as BackupRestoreResponse).ok &&
              (d as BackupRestoreResponse).restored,
          ),
        onErrorPayload: (record) => {
          if (typeof record?.errorCode === 'string') restoreErrorCode = record.errorCode;
        },
      });
      if (!result.ok) {
        const msg = resolveBackupErrorMessage(
          restoreErrorCode,
          'settings.backup.restoreError',
          t,
        );
        setRestoreError(msg);
        announce(msg, { politeness: 'assertive' });
      } else {
        setRestoreResult(result.data);
        announce(t('settings.backup.restoreSuccessTitle'), { politeness: 'polite' });
        void fetchSummary();
        onWorkspaceRestored?.();
      }
    } catch {
      const msg = t('settings.backup.restoreError');
      setRestoreError(msg);
      announce(msg, { politeness: 'assertive' });
    } finally {
      setRestoring(false);
      setRestoreConfirmOpen(false);
    }
  }, [
    announce,
    fetchSummary,
    inspecting,
    inspection,
    onWorkspaceRestored,
    restoring,
    selectedFile,
    t,
  ]);

  const triggerFilePicker = () => {
    if (inspecting || restoring) return;
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = '.hi0backup,application/octet-stream,application/zip';
    picker.onchange = () => {
      void handleSelectFile(picker.files?.[0]);
    };
    picker.click();
  };

  return (
    <div className="hi0-backup" data-section="general-backup">
      {/* Section 1: EXPORT WORKSPACE */}
      <section className="hi0-macset__section" aria-labelledby="hi0-backup-export-heading">
        <h3 id="hi0-backup-export-heading" className="hi0-macset__section-label">
          {t('settings.backup.exportSection')}
        </h3>
        <div className="hi0-backup__card">
          <div className="hi0-backup__top-row">
            <div className="hi0-backup__lead">
              <span className="hi0-macset__row-icon hi0-backup__icon" aria-hidden="true">
                <Download size={18} strokeWidth={1.9} />
              </span>
              <div className="hi0-backup__copy">
                <h4 className="hi0-backup__card-title">{t('settings.backup.createTitle')}</h4>
                <p className="hi0-backup__card-desc">
                  {summary
                    ? t('settings.backup.createDesc', {
                        conversations: summary.conversations,
                        memories: summary.memories,
                        connectors: summary.connectorConfigs,
                        artifacts: summary.artifacts,
                      })
                    : t('settings.backup.createDescLoading')}
                </p>
              </div>
            </div>
            <Button
              size="sm"
              variant="primary"
              loading={exportStatus === 'exporting'}
              aria-disabled={exportStatus === 'exporting' || restoring || undefined}
              data-action="export-workspace-backup"
              onClick={() => void handleExport()}
            >
              {exportStatus === 'exporting'
                ? t('settings.backup.exporting')
                : exportStatus === 'exported'
                  ? t('settings.backup.exported')
                  : t('settings.backup.exportButton')}
            </Button>
          </div>

          {exportError ? (
            <div className="hi0-backup__callout hi0-backup__callout--danger">
              <AlertTriangle size={15} className="hi0-backup__callout-icon" aria-hidden="true" />
              <span>{exportError}</span>
            </div>
          ) : null}

          <div className="hi0-backup__footnote">
            <Shield size={15} className="hi0-backup__footnote-icon" aria-hidden="true" />
            <p className="hi0-backup__footnote-text">{t('settings.backup.securityNote')}</p>
          </div>
        </div>
      </section>

      {/* Section 2: RESTORE FROM ARCHIVE */}
      <section className="hi0-macset__section" aria-labelledby="hi0-backup-restore-heading">
        <h3 id="hi0-backup-restore-heading" className="hi0-macset__section-label">
          {t('settings.backup.restoreSection')}
        </h3>

        <div className="hi0-backup__card">
          <div className="hi0-backup__top-row hi0-backup__top-row--center">
            <div className="hi0-backup__lead">
              <span className="hi0-macset__row-icon hi0-backup__icon" aria-hidden="true">
                <FolderArchive size={18} strokeWidth={1.9} />
              </span>
              <div className="hi0-backup__copy">
                {!selectedFile ? (
                  <>
                    <h4 className="hi0-backup__card-title">{t('settings.backup.selectTitle')}</h4>
                    <p className="hi0-backup__card-desc">{t('settings.backup.selectDesc')}</p>
                  </>
                ) : (
                  <>
                    <div className="hi0-backup__filename hi0-macset__mono" title={selectedFile.name}>
                      {selectedFile.name}
                    </div>
                    <div className="hi0-backup__meta">
                      {inspecting ? (
                        <span className="hi0-backup__meta-loading">
                          <Loader2 size={12} className="hi0-spin" aria-hidden="true" />
                          <span>{t('settings.backup.inspecting')}</span>
                        </span>
                      ) : inspection?.valid && inspection.createdAt ? (
                        t('settings.backup.metaLine', {
                          date: formatArchiveDate(inspection.createdAt, locale),
                          size: formatBytes(inspection.archiveBytes ?? selectedFile.size),
                        })
                      ) : (
                        formatBytes(selectedFile.size)
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
            <Button
              ref={filePickerButtonRef}
              size="sm"
              variant="secondary"
              loading={inspecting}
              aria-disabled={inspecting || restoring || undefined}
              data-action={selectedFile ? 'choose-other-backup' : 'choose-backup-archive'}
              onClick={triggerFilePicker}
            >
              {selectedFile
                ? t('settings.backup.chooseOtherButton')
                : t('settings.backup.chooseButton')}
            </Button>
          </div>

          {selectedFile ? (
            <>
              {inspectError ? (
                <div
                  className="hi0-backup__callout hi0-backup__callout--danger"
                  data-testid="backup-inspect-error"
                >
                  <AlertTriangle size={15} className="hi0-backup__callout-icon" aria-hidden="true" />
                  <div className="hi0-backup__callout-body">
                    <strong>{t('settings.backup.invalidTitle')}</strong>
                    <p>{inspectError}</p>
                  </div>
                </div>
              ) : null}

              {inspection?.valid && inspection.counts ? (
                <>
                  <div className="hi0-backup__summary-grid" data-testid="backup-inspect-summary">
                    <div className="hi0-backup__summary-item">
                      <span className="hi0-backup__summary-label">
                        {t('settings.backup.countPreferences')}
                      </span>
                      <span className="hi0-backup__summary-val hi0-macset__mono">
                        {inspection.counts.preferences}
                      </span>
                    </div>
                    <div className="hi0-backup__summary-item">
                      <span className="hi0-backup__summary-label">
                        {t('settings.backup.countConnectors')}
                      </span>
                      <span className="hi0-backup__summary-val hi0-macset__mono">
                        {inspection.counts.connectorConfigs}
                      </span>
                    </div>
                    <div className="hi0-backup__summary-item">
                      <span className="hi0-backup__summary-label">
                        {t('settings.backup.countConversationsMemory')}
                      </span>
                      <span className="hi0-backup__summary-val hi0-macset__mono">
                        {t('settings.backup.countConversationsMemoryValue', {
                          conversations: inspection.counts.conversations,
                          memories: inspection.counts.memories,
                        })}
                      </span>
                    </div>
                    <div className="hi0-backup__summary-item">
                      <span className="hi0-backup__summary-label">
                        {t('settings.backup.countArtifacts')}
                      </span>
                      <span className="hi0-backup__summary-val hi0-macset__mono">
                        {inspection.counts.artifacts}
                      </span>
                    </div>
                  </div>

                  {restoreError ? (
                    <div
                      className="hi0-backup__callout hi0-backup__callout--danger"
                      data-testid="backup-restore-error"
                    >
                      <AlertTriangle
                        size={15}
                        className="hi0-backup__callout-icon"
                        aria-hidden="true"
                      />
                      <span>{restoreError}</span>
                    </div>
                  ) : null}

                  {restoreResult?.restored && restoreResult.counts ? (
                    <div
                      className="hi0-backup__callout hi0-backup__callout--success"
                      data-testid="backup-restore-success"
                    >
                      <CheckCircle2
                        size={16}
                        className="hi0-backup__callout-icon"
                        aria-hidden="true"
                      />
                      <div className="hi0-backup__callout-body">
                        <strong>{t('settings.backup.restoreSuccessTitle')}</strong>
                        <p>
                          {t('settings.backup.restoreSuccessDesc', {
                            conversations: restoreResult.counts.conversations,
                            memories: restoreResult.counts.memories,
                            connectors: restoreResult.counts.connectorConfigs,
                            artifacts: restoreResult.counts.artifacts,
                          })}
                        </p>
                        {restoreResult.requiresCredentialReconnect ? (
                          <div className="hi0-backup__reconnect-box" data-testid="backup-reconnect-box">
                            <div className="hi0-backup__reconnect-copy">
                              <KeyRound size={14} aria-hidden="true" />
                              <span>{t('settings.backup.reconnectPrompt')}</span>
                            </div>
                            {(onOpenProviderSettings && (restoreResult.providerIds?.length ?? 0) > 0) ||
                            (onOpenConnectorSettings &&
                              (restoreResult.configuredConnectors?.length ?? 0) > 0) ? (
                              <div className="hi0-backup__reconnect-actions">
                                {onOpenProviderSettings &&
                                (restoreResult.providerIds?.length ?? 0) > 0 ? (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    data-action="backup-open-models"
                                    onClick={onOpenProviderSettings}
                                  >
                                    {t('settings.backup.openModelsAction')}
                                  </Button>
                                ) : null}
                                {onOpenConnectorSettings &&
                                (restoreResult.configuredConnectors?.length ?? 0) > 0 ? (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    data-action="backup-open-connectors"
                                    onClick={onOpenConnectorSettings}
                                  >
                                    {t('settings.backup.openConnectorsAction')}
                                  </Button>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  <div className="hi0-backup__footer-row">
                    <p className="hi0-backup__rollback-hint">{t('settings.backup.rollbackHint')}</p>
                    <Button
                      ref={restoreTriggerRef}
                      size="sm"
                      variant="danger"
                      loading={restoring}
                      aria-disabled={restoring || inspecting || undefined}
                      data-action="restore-workspace-backup"
                      aria-haspopup="dialog"
                      aria-expanded={restoreConfirmOpen}
                      onClick={() => {
                        if (restoring || inspecting) return;
                        setRestoreConfirmOpen(true);
                      }}
                    >
                      {restoring
                        ? t('settings.backup.restoring')
                        : t('settings.backup.restoreButton')}
                    </Button>
                  </div>

                  <OverlayDialog
                    open={restoreConfirmOpen}
                    onOpenChange={(nextOpen) => {
                      if (!restoring) setRestoreConfirmOpen(nextOpen);
                    }}
                    onEscapeKeyDown={(ev) => {
                      if (restoring) ev.preventDefault();
                    }}
                    onPointerDownOutside={(ev) => {
                      if (restoring) ev.preventDefault();
                    }}
                    role="alertdialog"
                    aria-labelledby="hi0-backup-restore-confirm-title"
                    aria-describedby="hi0-backup-restore-confirm-desc"
                    returnFocusRef={restoreTriggerRef}
                    asChild
                  >
                    <m.div
                      key="overlay-backup-restore-confirm"
                      className="hi0-macset__confirm-overlay arc-ui"
                      data-testid="backup-restore-confirm-overlay"
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: reducedMotion ? 0 : motionTokens.duration.fast }}
                      onPointerDown={(ev) => {
                        if (ev.target === ev.currentTarget && !restoring) {
                          setRestoreConfirmOpen(false);
                        }
                      }}
                    >
                      <m.div
                        className="hi0-macset__confirm-dialog hi0-macset__inline-confirm hi0-backup__confirm-dialog"
                        data-testid="backup-restore-confirm-dialog"
                        initial={
                          reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }
                        }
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
                              id="hi0-backup-restore-confirm-title"
                              className="hi0-macset__inline-confirm-title"
                            >
                              {t('settings.backup.confirmTitle')}
                            </strong>
                            <p
                              id="hi0-backup-restore-confirm-desc"
                              className="hi0-macset__inline-confirm-desc"
                            >
                              {t('settings.backup.confirmDesc', {
                                filename: selectedFile.name,
                              })}
                            </p>
                          </div>
                        </div>

                        <div
                          className="hi0-backup__confirm-compare"
                          data-testid="backup-restore-confirm-compare"
                        >
                          <div className="hi0-backup__confirm-row">
                            <span className="hi0-backup__confirm-label">
                              {t('settings.backup.confirmCurrentLabel')}
                            </span>
                            <span className="hi0-backup__confirm-values hi0-macset__mono">
                              {summary
                                ? t('settings.backup.confirmCountsSummary', {
                                    conversations: summary.conversations,
                                    memories: summary.memories,
                                    connectors: summary.connectorConfigs,
                                    artifacts: summary.artifacts,
                                  })
                                : t('settings.backup.confirmCountsUnavailable')}
                            </span>
                          </div>
                          <div className="hi0-backup__confirm-row">
                            <span className="hi0-backup__confirm-label">
                              {t('settings.backup.confirmArchiveLabel')}
                            </span>
                            <span className="hi0-backup__confirm-values hi0-macset__mono">
                              {t('settings.backup.confirmCountsSummary', {
                                conversations: inspection.counts.conversations,
                                memories: inspection.counts.memories,
                                connectors: inspection.counts.connectorConfigs,
                                artifacts: inspection.counts.artifacts,
                              })}
                            </span>
                          </div>
                        </div>

                        <p className="hi0-backup__confirm-footnote">
                          {t('settings.backup.confirmFootnote')}
                        </p>

                        {exportError ? (
                          <div className="hi0-backup__callout hi0-backup__callout--danger">
                            <AlertTriangle
                              size={15}
                              className="hi0-backup__callout-icon"
                              aria-hidden="true"
                            />
                            <span>{exportError}</span>
                          </div>
                        ) : null}

                        <div className="hi0-backup__confirm-actions">
                          <Button
                            size="sm"
                            variant="secondary"
                            loading={exportStatus === 'exporting'}
                            aria-disabled={exportStatus === 'exporting' || restoring || undefined}
                            data-action="confirm-export-current-backup"
                            onClick={() => void handleExport()}
                          >
                            {exportStatus === 'exporting'
                              ? t('settings.backup.exporting')
                              : exportStatus === 'exported'
                                ? t('settings.backup.exported')
                                : t('settings.backup.confirmExportAction')}
                          </Button>
                          <div className="hi0-backup__confirm-actions-right">
                            <Button
                              size="sm"
                              variant="secondary"
                              aria-disabled={restoring || undefined}
                              data-action="cancel-restore-workspace-backup"
                              onClick={() => {
                                if (!restoring) setRestoreConfirmOpen(false);
                              }}
                            >
                              {t('common.cancel')}
                            </Button>
                            <Button
                              size="sm"
                              variant="danger"
                              loading={restoring}
                              aria-disabled={
                                restoring || exportStatus === 'exporting' || undefined
                              }
                              data-action="confirm-restore-workspace-backup"
                              onClick={() => {
                                if (!restoring && exportStatus !== 'exporting') {
                                  void handleRestore();
                                }
                              }}
                            >
                              {restoring
                                ? t('settings.backup.restoring')
                                : t('settings.backup.restoreButton')}
                            </Button>
                          </div>
                        </div>
                      </m.div>
                    </m.div>
                  </OverlayDialog>
                </>
              ) : null}
            </>
          ) : null}
        </div>
      </section>
    </div>
  );
}
