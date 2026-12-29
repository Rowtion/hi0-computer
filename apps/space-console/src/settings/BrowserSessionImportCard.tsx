import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { FileText, Globe, ShieldCheck, Upload } from 'lucide-react';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { Button, Checkbox, SegmentedControl, Textarea, useLiveAnnouncer } from '../ui';
import {
  BROWSER_SESSION_TTL_SECONDS,
  formatSessionExpiryRemaining,
  MAX_CLIENT_SESSION_BUNDLE_BYTES,
  parseStorageStateBundle,
  pickJsonFile,
  type BrowserSessionStatus,
  type BrowserSessionTtlOption,
  type ParsedSessionBundle,
} from './browser-session-helpers';

export interface BrowserSessionImportCardProps {
  active: boolean;
  refreshSignal: number;
  maintenanceBusy: boolean;
  clearingBrowserData: boolean;
  clearDataButton: ReactNode;
}

const EMPTY_STATUS: BrowserSessionStatus = {
  state: 'none',
  sourceLabel: null,
  allowedDomains: [],
  importedAt: null,
  expiresAt: null,
  ttlSeconds: null,
  cookieCount: 0,
  originCount: 0,
  expiredAt: null,
};

export function BrowserSessionImportCard({
  active,
  refreshSignal,
  maintenanceBusy,
  clearingBrowserData,
  clearDataButton,
}: BrowserSessionImportCardProps) {
  const { t } = useI18n();
  const { announce } = useLiveAnnouncer();

  const [status, setStatus] = useState<BrowserSessionStatus>(EMPTY_STATUS);
  const [loadedBundle, setLoadedBundle] = useState<ParsedSessionBundle | null>(null);
  const [sourceLabel, setSourceLabel] = useState<string>('');
  const [selectedDomains, setSelectedDomains] = useState<string[]>([]);
  const [ttlOption, setTtlOption] = useState<BrowserSessionTtlOption>('24h');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [wiping, setWiping] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const fetchStatus = useCallback(async () => {
    try {
      const res = await hubFetch('/api/browser/session/status');
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        session?: BrowserSessionStatus;
      } | null;
      if (res.ok && data?.ok && data.session) {
        setStatus(data.session);
      }
    } catch {
      // Keep last known status
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void fetchStatus();
  }, [active, refreshSignal, fetchStatus]);

  useEffect(() => {
    if (!active || status.state !== 'active' || !status.expiresAt) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setNowTick(now);
      if (status.expiresAt && now >= Date.parse(status.expiresAt)) {
        void fetchStatus();
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [active, status.state, status.expiresAt, fetchStatus]);

  const applyRawBundle = useCallback(
    (rawText: string, label: string): boolean => {
      const parsed = parseStorageStateBundle(rawText);
      if (!parsed.ok) {
        setLoadedBundle(null);
        setSelectedDomains([]);
        const msg =
          parsed.code === 'too_large'
            ? t('settings.general.sessionErrorTooLarge')
            : parsed.code === 'no_domains'
              ? t('settings.general.sessionErrorNoDomains')
              : t('settings.general.sessionErrorInvalidJson');
        setErrorMsg(msg);
        return false;
      }
      setErrorMsg(null);
      setLoadedBundle(parsed.bundle);
      setSourceLabel(label);
      setSelectedDomains(parsed.bundle.domains);
      return true;
    },
    [t],
  );

  const handleFileSelected = useCallback(
    async (file: File) => {
      if (file.size > MAX_CLIENT_SESSION_BUNDLE_BYTES) {
        setLoadedBundle(null);
        setSelectedDomains([]);
        setErrorMsg(t('settings.general.sessionErrorTooLarge'));
        return;
      }
      try {
        const text = await file.text();
        setPasteOpen(false);
        setPasteText('');
        applyRawBundle(text, file.name || 'storageState.json');
      } catch {
        setErrorMsg(t('settings.general.sessionErrorInvalidJson'));
      }
    },
    [applyRawBundle, t],
  );

  const handleOpenFilePicker = useCallback(() => {
    pickJsonFile((file) => {
      void handleFileSelected(file);
    });
  }, [handleFileSelected]);

  const handlePasteChange = useCallback(
    (nextText: string) => {
      setPasteText(nextText);
      if (!nextText.trim()) {
        setLoadedBundle(null);
        setSelectedDomains([]);
        setErrorMsg(null);
        return;
      }
      if (applyRawBundle(nextText, t('settings.general.sessionPastedLabel'))) {
        setPasteOpen(false);
      }
    },
    [applyRawBundle, t],
  );

  const toggleDomain = useCallback((domain: string, checked: boolean) => {
    setSelectedDomains((prev) => {
      if (checked) {
        return prev.includes(domain) ? prev : [...prev, domain];
      }
      return prev.filter((d) => d !== domain);
    });
  }, []);

  const handleImport = useCallback(async () => {
    if (!loadedBundle || selectedDomains.length === 0) return;
    setImporting(true);
    setErrorMsg(null);
    announce(t('settings.general.sessionImporting'), { politeness: 'polite' });
    try {
      const res = await hubFetch('/api/browser/session/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storageState: loadedBundle.storageState,
          allowedDomains: selectedDomains,
          ttlSeconds: BROWSER_SESSION_TTL_SECONDS[ttlOption],
          sourceLabel: sourceLabel || 'storageState.json',
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        session?: BrowserSessionStatus;
      } | null;
      if (!res.ok || !data?.ok || !data.session) {
        const errText = data?.error || t('settings.general.sessionImportFailed');
        setErrorMsg(errText);
        announce(errText, { politeness: 'assertive' });
        return;
      }
      setStatus(data.session);
      setNowTick(Date.now());
      setPasteOpen(false);
      setPasteText('');
      announce(t('settings.general.sessionImportedAnnounce'), { politeness: 'polite' });
    } catch {
      const errText = t('settings.general.sessionImportFailed');
      setErrorMsg(errText);
      announce(errText, { politeness: 'assertive' });
    } finally {
      setImporting(false);
    }
  }, [announce, loadedBundle, selectedDomains, sourceLabel, t, ttlOption]);

  const handleWipe = useCallback(async () => {
    setWiping(true);
    setErrorMsg(null);
    announce(t('settings.general.sessionWiping'), { politeness: 'polite' });
    try {
      const res = await hubFetch('/api/browser/session/wipe', { method: 'POST' });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        session?: BrowserSessionStatus;
      } | null;
      if (!res.ok || !data?.ok) {
        const errText = data?.error || t('settings.general.sessionWipeFailed');
        setErrorMsg(errText);
        announce(errText, { politeness: 'assertive' });
        return;
      }
      setStatus(data.session ?? EMPTY_STATUS);
      setLoadedBundle(null);
      setSelectedDomains([]);
      setSourceLabel('');
      setPasteOpen(false);
      setPasteText('');
      announce(t('settings.general.sessionWipedAnnounce'), { politeness: 'polite' });
    } catch {
      const errText = t('settings.general.sessionWipeFailed');
      setErrorMsg(errText);
      announce(errText, { politeness: 'assertive' });
    } finally {
      setWiping(false);
    }
  }, [announce, t]);

  const ttlSegmentOptions = useMemo(
    () => [
      { value: '1h', label: t('settings.general.sessionTtl1h') },
      { value: '24h', label: t('settings.general.sessionTtl24h') },
      { value: '7d', label: t('settings.general.sessionTtl7d') },
      { value: 'manual', label: t('settings.general.sessionTtlManual') },
    ],
    [t],
  );

  const expiryDisplay = useMemo(
    () => formatSessionExpiryRemaining(status.expiresAt, nowTick),
    [status.expiresAt, nowTick],
  );

  const activeSummaryText = useMemo(() => {
    if (status.state === 'active') {
      const domainCount = status.allowedDomains.length;
      const domainPart = t('settings.general.sessionDomainsActive', { count: domainCount });
      if (expiryDisplay.kind === 'manual') {
        return `${domainPart} · ${t('settings.general.sessionManualExpiry')}`;
      }
      if (expiryDisplay.kind === 'expired') {
        return t('settings.general.sessionExpiredDesc');
      }
      return `${domainPart} · ${t('settings.general.sessionExpiresIn', { time: expiryDisplay.text })}`;
    }
    if (status.state === 'expired') {
      return t('settings.general.sessionExpiredDesc');
    }
    return t('settings.general.browserDataDesc');
  }, [expiryDisplay, status.allowedDomains.length, status.state, t]);

  const busy = importing || wiping || clearingBrowserData || maintenanceBusy;

  return (
    <div className="hi0-macset__group" data-group="browser-session">
      {/* Row 1: Import Scoped Session */}
      <div className="hi0-macset__row hi0-bsess__row" data-row="session-import-source">
        <div className="hi0-macset__row-left">
          <span className="hi0-macset__row-icon" aria-hidden="true">
            <Globe size={17} strokeWidth={1.9} />
          </span>
          <div className="hi0-macset__row-text">
            <span className="hi0-macset__row-title">
              {t('settings.general.sessionImportTitle')}
            </span>
            <span className="hi0-macset__row-sub">
              {t('settings.general.sessionImportDesc')}
            </span>
          </div>
        </div>
        <div className="hi0-macset__row-right hi0-bsess__source-actions">
          {loadedBundle ? (
            <>
              <span className="hi0-bsess__file-chip" title={sourceLabel}>
                <FileText size={13} aria-hidden="true" />
                <span className="hi0-bsess__file-chip-name">{sourceLabel}</span>
              </span>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={handleOpenFilePicker}
              >
                {t('settings.general.sessionChangeFile')}
              </Button>
            </>
          ) : (
            <>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={handleOpenFilePicker}
              >
                <Upload size={13} aria-hidden="true" />
                <span>{t('settings.general.sessionUploadButton')}</span>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setPasteOpen((prev) => !prev)}
              >
                {t('settings.general.sessionPasteButton')}
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Optional Paste JSON panel or Domain Allowlist & Expiry Row */}
      {pasteOpen || loadedBundle || errorMsg ? (
        <div className="hi0-macset__row hi0-macset__row--col hi0-bsess__config-row" data-row="session-import-config">
          {pasteOpen ? (
            <div className="hi0-bsess__paste-wrap">
              <Textarea
                label={t('settings.general.sessionPasteButton')}
                rows={4}
                value={pasteText}
                onChange={(ev) => handlePasteChange(ev.target.value)}
                placeholder={t('settings.general.sessionPastePlaceholder')}
              />
            </div>
          ) : null}

          {errorMsg ? (
            <p className="hi0-bsess__error" role="alert">
              {errorMsg}
            </p>
          ) : null}

          {loadedBundle ? (
            <>
              <div className="hi0-bsess__domains" role="group" aria-label={t('settings.general.sessionDomainsAria')}>
                {loadedBundle.domains.map((domain) => (
                  <Checkbox
                    key={domain}
                    label={domain}
                    checked={selectedDomains.includes(domain)}
                    disabled={busy}
                    onCheckedChange={(checked) => toggleDomain(domain, checked)}
                  />
                ))}
              </div>
              <div className="hi0-bsess__controls">
                <SegmentedControl
                  label={t('settings.general.sessionTtlAria')}
                  options={ttlSegmentOptions}
                  value={ttlOption}
                  onValueChange={(next) => setTtlOption(next as BrowserSessionTtlOption)}
                />
                <Button
                  size="sm"
                  variant="primary"
                  loading={importing}
                  disabled={busy || selectedDomains.length === 0}
                  data-action="import-browser-session"
                  onClick={() => void handleImport()}
                >
                  <span>
                    {importing
                      ? t('settings.general.sessionImporting')
                      : t('settings.general.sessionImportAction')}
                  </span>
                </Button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      {/* Row 3: Active Imported Session & Clear Data */}
      <div className="hi0-macset__row hi0-bsess__row" data-row="session-active-status">
        <div className="hi0-macset__row-left">
          <span className="hi0-macset__row-icon" aria-hidden="true">
            {status.state === 'active' ? (
              <ShieldCheck size={17} strokeWidth={1.9} />
            ) : (
              <Globe size={17} strokeWidth={1.9} />
            )}
          </span>
          <div className="hi0-macset__row-text">
            <span className="hi0-macset__row-title">
              {status.state === 'active'
                ? t('settings.general.sessionActiveTitle')
                : status.state === 'expired'
                  ? t('settings.general.sessionExpiredTitle')
                  : t('settings.general.browserData')}
            </span>
            <span
              className="hi0-macset__row-sub"
              title={
                status.state === 'active' && status.allowedDomains.length > 0
                  ? status.allowedDomains.join(', ')
                  : undefined
              }
            >
              {activeSummaryText}
            </span>
          </div>
        </div>
        <div className="hi0-macset__row-right hi0-bsess__status-actions">
          {status.state === 'active' ? (
            <Button
              size="sm"
              variant="secondary"
              loading={wiping}
              disabled={busy}
              data-action="wipe-imported-session"
              onClick={() => void handleWipe()}
            >
              <span>
                {wiping
                  ? t('settings.general.sessionWiping')
                  : t('settings.general.sessionWipeButton')}
              </span>
            </Button>
          ) : null}
          {clearDataButton}
        </div>
      </div>
    </div>
  );
}
