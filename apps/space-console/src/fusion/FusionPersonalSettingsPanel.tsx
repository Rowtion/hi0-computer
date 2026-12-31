import {
  DEFAULT_PROACTIVE_DND_CONFIG,
  DEFAULT_SPEND_BUDGET_STATUS,
  getRemainingMonthlyBudgetUsd,
  getRemainingProactiveBudgetUsd,
  HI0_MEMORY_AREAS,
  WEB_VAULT_CSV_IMPORT_FORMATS,
  type Hi0MemoryArea,
  type Hi0MemoryEntryDto,
  type Hi0MemorySettingsDto,
  type Hi0PendingMemoryApprovalDto,
  type ProactiveDndConfigDto,
  type SpendBudgetStatusDto,
  type TakeoverCredentialSaveOfferDto,
  type WebVaultCsvImportFormat,
  type WebVaultCsvImportReceiptDto,
  type WebVaultSummaryItem,
} from '@hi0/protocol';
import { Check, ChevronRight, RefreshCw, RotateCcw, Trash2, Upload, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useI18n, type MessageKey } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { hubMutate } from '../lib/hub-mutation';
import { Badge, Button, IconButton, Input, SegmentedControl, Select, Switch, Textarea } from '../ui';

interface PersonalWatcherRow {
  id: string;
  name: string;
  cron: string;
  sleeping: boolean;
  runCount: number;
  llmWakeCount: number;
}

interface PersonalOverviewResponse {
  memory?: {
    entries: Hi0MemoryEntryDto[];
    pendingApprovals: Hi0PendingMemoryApprovalDto[];
    settings: Hi0MemorySettingsDto;
  };
  budget?: SpendBudgetStatusDto;
  vault?: { items: WebVaultSummaryItem[]; pendingOffers: TakeoverCredentialSaveOfferDto[] };
  watchers?: {
    items: PersonalWatcherRow[];
    dnd: ProactiveDndConfigDto;
    dndActive: boolean;
    morningBriefingCount: number;
  };
}

interface FusionPersonalSettingsPanelProps {
  section?: 'memory' | 'vault' | 'budget' | 'notifications' | 'all';
}

const MEMORY_AREA_KEYS: Record<Hi0MemoryArea, MessageKey> = {
  about: 'fusion.personal.memory.areaAbout',
  preferences: 'fusion.personal.memory.areaPreferences',
  people: 'fusion.personal.memory.areaPeople',
  routines: 'fusion.personal.memory.areaRoutines',
  lessons: 'fusion.personal.memory.areaLessons',
};

const formatUsd = (val: number): string =>
  !Number.isFinite(val) ? '$0' : Number.isInteger(val) ? `$${val}` : `$${val.toFixed(2)}`;

const formatHour = (hour: number): string =>
  `${String(Math.max(0, Math.min(23, Math.trunc(hour)))).padStart(2, '0')}:00`;

const parseHourOrFallback = (raw: string, fallback: number): number => {
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : fallback;
};

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: formatHour(h) }));

function SectionHeader({ title, subtitle, trailing }: { title: string; subtitle: string; trailing: ReactNode }) {
  return (
    <div className="hi0-fusion-pane-head">
      <div>
        <h2 className="hi0-fusion-pane-title">{title}</h2>
        <p className="hi0-fusion-pane-sub">{subtitle}</p>
      </div>
      <div className="hi0-fusion-pane-head__right">{trailing}</div>
    </div>
  );
}

/**
 * Consumer Personal Assistant sections rendered inside the unified Settings window.
 * Supports focused single-section mode (`memory` | `vault` | `budget` | `notifications`) or `all`.
 * Never renders plaintext credential secrets.
 */
export function FusionPersonalSettingsPanel({ section = 'all' }: FusionPersonalSettingsPanelProps) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const [selectedArea, setSelectedArea] = useState<'all' | Hi0MemoryArea>('all');
  const [memoryEntries, setMemoryEntries] = useState<Hi0MemoryEntryDto[]>([]);
  const [pendingMemories, setPendingMemories] = useState<Hi0PendingMemoryApprovalDto[]>([]);
  const [sensitiveMemoryEnabled, setSensitiveMemoryEnabled] = useState(false);

  const [vaultItems, setVaultItems] = useState<WebVaultSummaryItem[]>([]);
  const [vaultOffers, setVaultOffers] = useState<TakeoverCredentialSaveOfferDto[]>([]);
  const [csvFormat, setCsvFormat] = useState<WebVaultCsvImportFormat>('chrome');
  const [csvContent, setCsvContent] = useState('');
  const [csvOverwrite, setCsvOverwrite] = useState(false);
  const [csvReceipt, setCsvReceipt] = useState<WebVaultCsvImportReceiptDto | null>(null);

  const [budget, setBudget] = useState<SpendBudgetStatusDto>({ ...DEFAULT_SPEND_BUDGET_STATUS });
  const [monthlyInput, setMonthlyInput] = useState(String(DEFAULT_SPEND_BUDGET_STATUS.monthlyLimitUsd));
  const [taskInput, setTaskInput] = useState(String(DEFAULT_SPEND_BUDGET_STATUS.taskCheckpointUsd));
  const [proactiveInput, setProactiveInput] = useState(String(DEFAULT_SPEND_BUDGET_STATUS.proactiveMonthlyLimitUsd));

  const [watchers, setWatchers] = useState<PersonalWatcherRow[]>([]);
  const [morningBriefingCount, setMorningBriefingCount] = useState(0);
  const [dndActive, setDndActive] = useState(false);
  const [dndEnabled, setDndEnabled] = useState(DEFAULT_PROACTIVE_DND_CONFIG.enabled);
  const [dndStartHour, setDndStartHour] = useState(String(DEFAULT_PROACTIVE_DND_CONFIG.startHour));
  const [dndEndHour, setDndEndHour] = useState(String(DEFAULT_PROACTIVE_DND_CONFIG.endHour));
  const [dndTimezone, setDndTimezone] = useState('');

  const show = (target: 'memory' | 'vault' | 'budget' | 'notifications') => section === 'all' || section === target;
  useEffect(() => setNotice(null), [section]);

  const applyOverview = useCallback((data: PersonalOverviewResponse) => {
    if (data.memory) {
      setMemoryEntries(data.memory.entries ?? []);
      setPendingMemories(data.memory.pendingApprovals ?? []);
      setSensitiveMemoryEnabled(Boolean(data.memory.settings?.sensitiveMemoryEnabled));
    }
    if (data.budget) {
      setBudget(data.budget);
      setMonthlyInput(String(data.budget.monthlyLimitUsd));
      setTaskInput(String(data.budget.taskCheckpointUsd));
      setProactiveInput(String(data.budget.proactiveMonthlyLimitUsd));
    }
    if (data.vault) {
      setVaultItems(data.vault.items ?? []);
      setVaultOffers(data.vault.pendingOffers ?? []);
    }
    if (data.watchers) {
      setWatchers(data.watchers.items ?? []);
      setMorningBriefingCount(data.watchers.morningBriefingCount ?? 0);
      setDndActive(Boolean(data.watchers.dndActive));
      if (data.watchers.dnd) {
        setDndEnabled(data.watchers.dnd.enabled);
        setDndStartHour(String(data.watchers.dnd.startHour));
        setDndEndHour(String(data.watchers.dnd.endHour));
        setDndTimezone(data.watchers.dnd.timezone ?? '');
      }
    }
  }, []);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const res = await hubFetch('/api/personal/overview');
      if (!res.ok) {
        setNotice({ tone: 'error', text: t('fusion.personal.loadError') });
        return;
      }
      applyOverview((await res.json()) as PersonalOverviewResponse);
    } catch {
      setNotice({ tone: 'error', text: t('fusion.personal.loadError') });
    } finally {
      setLoading(false);
    }
  }, [applyOverview, t]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const runMutation = useCallback(
    async <T,>(url: string, opts: { method: string; json?: unknown }, onSuccess: (data: T) => void) => {
      setBusy(true);
      const res = await hubMutate<T>(url, opts);
      setBusy(false);
      if (!res.ok) {
        setNotice({ tone: 'error', text: res.error });
        return false;
      }
      onSuccess(res.data);
      setNotice({ tone: 'ok', text: t('fusion.personal.saved') });
      return true;
    },
    [t],
  );

  const filteredMemories = useMemo(
    () => (selectedArea === 'all' ? memoryEntries : memoryEntries.filter((e) => e.area === selectedArea)),
    [memoryEntries, selectedArea],
  );

  const areaOptions = useMemo(
    () => [
      { value: 'all', label: t('fusion.personal.memory.areaAll') },
      ...HI0_MEMORY_AREAS.map((area) => ({ value: area, label: t(MEMORY_AREA_KEYS[area]) })),
    ],
    [t],
  );

  const csvFormatOptions = useMemo(
    () =>
      WEB_VAULT_CSV_IMPORT_FORMATS.map((fmt) => ({
        value: fmt,
        label: fmt === '1password' ? '1Password' : fmt === 'bitwarden' ? 'Bitwarden' : 'Chrome',
      })),
    [],
  );

  const handleToggleSensitiveMemory = useCallback(
    async (checked: boolean) => {
      setSensitiveMemoryEnabled(checked);
      const ok = await runMutation('/api/personal/memory/settings', { method: 'POST', json: { sensitiveMemoryEnabled: checked } }, () => undefined);
      if (!ok) setSensitiveMemoryEnabled(!checked);
    },
    [runMutation],
  );

  const handleImportCsv = useCallback(
    async (ev: FormEvent) => {
      ev.preventDefault();
      if (!csvContent.trim()) return;
      await runMutation<{ receipt?: WebVaultCsvImportReceiptDto; items?: WebVaultSummaryItem[] }>(
        '/api/personal/vault/import-csv',
        { method: 'POST', json: { format: csvFormat, csvContent, overwriteExisting: csvOverwrite } },
        (data) => {
          setCsvContent('');
          if (data.receipt) setCsvReceipt(data.receipt);
          if (data.items) setVaultItems(data.items);
        },
      );
    },
    [csvContent, csvFormat, csvOverwrite, runMutation],
  );

  const handleSaveBudget = useCallback(
    async (ev: FormEvent) => {
      ev.preventDefault();
      const monthlyLimitUsd = Number(monthlyInput);
      const taskCheckpointUsd = Number(taskInput);
      const proactiveMonthlyLimitUsd = Number(proactiveInput);
      if (![monthlyLimitUsd, taskCheckpointUsd, proactiveMonthlyLimitUsd].every((n) => Number.isFinite(n) && n >= 0)) {
        setNotice({ tone: 'error', text: t('fusion.personal.budget.invalid') });
        return;
      }
      await runMutation<{ budget?: SpendBudgetStatusDto }>(
        '/api/personal/budget',
        { method: 'POST', json: { monthlyLimitUsd, taskCheckpointUsd, proactiveMonthlyLimitUsd } },
        (data) => { if (data.budget) applyOverview({ budget: data.budget }); },
      );
    },
    [applyOverview, monthlyInput, proactiveInput, runMutation, t, taskInput],
  );

  const handleSaveDnd = useCallback(
    async (ev: FormEvent) => {
      ev.preventDefault();
      const startHour = parseHourOrFallback(dndStartHour, 22);
      const endHour = parseHourOrFallback(dndEndHour, 8);
      await runMutation<{ dnd?: ProactiveDndConfigDto; dndActive?: boolean }>(
        '/api/personal/watchers/dnd',
        { method: 'POST', json: { enabled: dndEnabled, startHour, endHour, timezone: dndTimezone.trim() || '' } },
        (data) => {
          if (data.dnd) {
            setDndEnabled(data.dnd.enabled);
            setDndStartHour(String(data.dnd.startHour));
            setDndEndHour(String(data.dnd.endHour));
            setDndTimezone(data.dnd.timezone ?? '');
          }
          if (typeof data.dndActive === 'boolean') setDndActive(data.dndActive);
        },
      );
    },
    [dndEnabled, dndEndHour, dndStartHour, dndTimezone, runMutation],
  );

  const monthlyPct = budget.monthlyLimitUsd > 0 ? Math.min(100, Math.round((budget.monthlySpentUsd / budget.monthlyLimitUsd) * 100)) : 0;
  const budgetTone = monthlyPct >= 100 ? 'danger' : monthlyPct >= 80 ? 'warning' : 'normal';
  const everydaySpentUsd = Math.max(0, budget.monthlySpentUsd - budget.proactiveSpentUsd);
  const backgroundUsedUsd = budget.proactiveSpentUsd + budget.proactiveReservedUsd;
  const refreshBtn = (
    <IconButton size="sm" variant="ghost" disabled={loading || busy} aria-label={t('fusion.personal.refresh')} title={t('fusion.personal.refresh')} onClick={() => void loadOverview()}>
      <RefreshCw size={14} aria-hidden="true" />
    </IconButton>
  );

  return (
    <div className="hi0-fusion-personal-panel" data-section={section} data-testid="fusion-personal-settings-panel">
      {notice ? <div className="hi0-fusion-personal-banner" data-tone={notice.tone} role="status">{notice.text}</div> : null}

      {show('memory') ? (
        <section className="hi0-fusion-personal-section" data-testid="personal-memory-section">
          <SectionHeader title={t('fusion.personal.memory.title')} subtitle={t('fusion.personal.memory.subtitle')} trailing={refreshBtn} />
          <div className="hi0-fusion-settings-card">
            <div className="hi0-fusion-settings-row">
              <div className="hi0-fusion-settings-row__text">
                <span className="hi0-fusion-settings-row__title">{t('fusion.personal.memory.sensitiveToggle')}</span>
                <span className="hi0-fusion-settings-row__sub">{t('fusion.personal.memory.sensitiveHint')}</span>
              </div>
              <Switch aria-label={t('fusion.personal.memory.sensitiveToggle')} checked={sensitiveMemoryEnabled} onCheckedChange={(c) => void handleToggleSensitiveMemory(c)} />
            </div>
          </div>

          <div className="hi0-fusion-personal-tabs">
            <SegmentedControl label={t('fusion.personal.memory.areaFilter')} options={areaOptions} value={selectedArea} onValueChange={(v) => setSelectedArea(v as 'all' | Hi0MemoryArea)} />
          </div>

          {pendingMemories.length > 0 ? (
            <div className="hi0-fusion-settings-card" data-testid="personal-memory-pending-list">
              <h3 className="hi0-fusion-settings-card__label">{t('fusion.personal.memory.pendingTitle')}</h3>
              <div className="hi0-fusion-personal-list">
                {pendingMemories.map((p) => (
                  <div key={p.approvalId} className="hi0-fusion-personal-item">
                    <div className="hi0-fusion-personal-item__main">
                      <span className="hi0-fusion-personal-item__title"><Badge>{t(MEMORY_AREA_KEYS[p.area])}</Badge> {p.slug}</span>
                      <span className="hi0-fusion-personal-item__meta">{p.body}</span>
                    </div>
                    <div className="hi0-fusion-personal-item__actions">
                      <Button size="sm" variant="primary" disabled={busy} onClick={() => void runMutation<{ memory?: PersonalOverviewResponse['memory'] }>(`/api/personal/memory/pending/${encodeURIComponent(p.approvalId)}/resolve`, { method: 'POST', json: { action: 'approve' } }, (d) => { if (d.memory) applyOverview({ memory: d.memory }); })}>
                        <Check size={12} aria-hidden="true" /><span>{t('fusion.personal.memory.approve')}</span>
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runMutation<{ memory?: PersonalOverviewResponse['memory'] }>(`/api/personal/memory/pending/${encodeURIComponent(p.approvalId)}/resolve`, { method: 'POST', json: { action: 'reject' } }, (d) => { if (d.memory) applyOverview({ memory: d.memory }); })}>
                        <X size={12} aria-hidden="true" /><span>{t('fusion.personal.memory.ignore')}</span>
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {filteredMemories.length > 0 ? (
            <div className="hi0-fusion-personal-list">
              {filteredMemories.map((entry) => (
                <div key={entry.id} className="hi0-fusion-personal-item">
                  <div className="hi0-fusion-personal-item__main">
                    <span className="hi0-fusion-personal-item__title"><Badge>{t(MEMORY_AREA_KEYS[entry.area])}</Badge> {entry.slug}</span>
                    <span className="hi0-fusion-personal-item__meta">{entry.body}</span>
                  </div>
                  <div className="hi0-fusion-personal-item__actions">
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runMutation<{ memory?: PersonalOverviewResponse['memory'] }>('/api/personal/memory/rollback', { method: 'POST', json: { entryId: entry.id } }, (d) => { if (d.memory) applyOverview({ memory: d.memory }); })}>
                      <RotateCcw size={12} aria-hidden="true" /><span>{t('fusion.personal.memory.rollback')}</span>
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="hi0-fusion-personal-empty">{t('fusion.personal.memory.empty')}</p>
          )}
        </section>
      ) : null}

      {show('vault') ? (
        <section className="hi0-fusion-personal-section" data-testid="personal-vault-section">
          <SectionHeader
            title={t('fusion.personal.vault.title')}
            subtitle={t('fusion.personal.vault.subtitle')}
            trailing={<><Badge>{t('fusion.personal.vault.count', { count: String(vaultItems.length) })}</Badge>{refreshBtn}</>}
          />
          {vaultOffers.length > 0 ? (
            <div className="hi0-fusion-settings-card">
              <h3 className="hi0-fusion-settings-card__label">{t('fusion.personal.vault.pendingTitle')}</h3>
              <div className="hi0-fusion-personal-list">
                {vaultOffers.map((offer) => (
                  <div key={offer.offerId} className="hi0-fusion-personal-item">
                    <div className="hi0-fusion-personal-item__main">
                      <span className="hi0-fusion-personal-item__title">{offer.origin}</span>
                      <span className="hi0-fusion-personal-item__meta">{offer.usernameHint}</span>
                    </div>
                    <div className="hi0-fusion-personal-item__actions">
                      <Button size="sm" variant="primary" disabled={busy} onClick={() => void runMutation<{ items?: WebVaultSummaryItem[]; pendingOffers?: TakeoverCredentialSaveOfferDto[] }>(`/api/personal/vault/offers/${encodeURIComponent(offer.offerId)}/resolve`, { method: 'POST', json: { action: 'save' } }, (d) => { if (d.items) setVaultItems(d.items); if (d.pendingOffers) setVaultOffers(d.pendingOffers); })}>
                        {t('fusion.decision.vaultSaveAction')}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runMutation<{ items?: WebVaultSummaryItem[]; pendingOffers?: TakeoverCredentialSaveOfferDto[] }>(`/api/personal/vault/offers/${encodeURIComponent(offer.offerId)}/resolve`, { method: 'POST', json: { action: 'dismiss' } }, (d) => { if (d.items) setVaultItems(d.items); if (d.pendingOffers) setVaultOffers(d.pendingOffers); })}>
                        {t('fusion.decision.vaultDismissAction')}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {vaultItems.length > 0 ? (
            <div className="hi0-fusion-personal-list">
              {vaultItems.map((item) => (
                <div key={item.itemId} className="hi0-fusion-personal-item">
                  <div className="hi0-fusion-personal-item__main">
                    <span className="hi0-fusion-personal-item__title">
                      {item.label} {item.hasTotp ? <Badge>TOTP</Badge> : null}
                      {item.cardLast4 ? <Badge>•••• {item.cardLast4}</Badge> : null}
                    </span>
                    <span className="hi0-fusion-personal-item__meta">{item.origin} · {item.usernameHint}</span>
                  </div>
                  <div className="hi0-fusion-personal-item__actions">
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runMutation<{ items?: WebVaultSummaryItem[] }>(`/api/personal/vault/${encodeURIComponent(item.itemId)}`, { method: 'DELETE' }, (d) => { if (d.items) setVaultItems(d.items); })}>
                      <Trash2 size={12} aria-hidden="true" /><span>{t('fusion.personal.vault.delete')}</span>
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="hi0-fusion-personal-empty">{t('fusion.personal.vault.empty')}</p>
          )}

          <details className="hi0-fusion-disclosure" data-testid="personal-vault-import-disclosure">
            <summary className="hi0-fusion-disclosure__summary">
              <ChevronRight size={14} className="hi0-fusion-disclosure__chevron" aria-hidden="true" />
              <span>{t('fusion.personal.vault.importDisclosure')}</span>
            </summary>
            <form className="hi0-fusion-disclosure__body hi0-fusion-personal-fields" onSubmit={(ev) => void handleImportCsv(ev)}>
              <div className="hi0-fusion-personal-row">
                <Select label={t('fusion.personal.vault.csvFormat')} options={csvFormatOptions} value={csvFormat} onValueChange={(v) => setCsvFormat(v as WebVaultCsvImportFormat)} />
                <Switch label={t('fusion.personal.vault.overwrite')} checked={csvOverwrite} onCheckedChange={setCsvOverwrite} />
              </div>
              <Textarea label={t('fusion.personal.vault.csvLabel')} placeholder={t('fusion.personal.vault.csvPlaceholder')} value={csvContent} onChange={(ev) => setCsvContent(ev.target.value)} rows={3} />
              <div className="hi0-fusion-personal-row">
                <Button size="sm" variant="primary" type="submit" disabled={busy || !csvContent.trim()}>
                  <Upload size={12} aria-hidden="true" /><span>{t('fusion.personal.vault.importCsv')}</span>
                </Button>
                {csvReceipt ? (
                  <span className="hi0-fusion-personal-item__meta">
                    {t('fusion.personal.vault.importReceipt', { imported: String(csvReceipt.importedCount), updated: String(csvReceipt.updatedCount), skipped: String(csvReceipt.skippedCount), errors: String(csvReceipt.errorCount) })}
                  </span>
                ) : null}
              </div>
            </form>
          </details>
        </section>
      ) : null}

      {show('budget') ? (
        <section className="hi0-fusion-personal-section" data-testid="personal-budget-section">
          <SectionHeader title={t('fusion.personal.budget.title')} subtitle={t('fusion.personal.budget.subtitle')} trailing={refreshBtn} />
          <div className="hi0-fusion-settings-card hi0-fusion-budget-hero">
            <div className="hi0-fusion-budget-hero__top">
              <div>
                <span className="hi0-fusion-personal-item__meta">{t('fusion.personal.budget.heroLabel')}</span>
                <div className="hi0-fusion-budget-hero__value">
                  {t('fusion.personal.budget.heroValue', { spent: formatUsd(budget.monthlySpentUsd), limit: formatUsd(budget.monthlyLimitUsd) })}
                </div>
              </div>
              <Badge>{t('fusion.personal.budget.remaining', { amount: formatUsd(getRemainingMonthlyBudgetUsd(budget)) })}</Badge>
            </div>
            <div className="hi0-fusion-progress" role="progressbar" aria-label={t('fusion.personal.budget.heroLabel')} aria-valuenow={monthlyPct} aria-valuemin={0} aria-valuemax={100}>
              <div className="hi0-fusion-progress__fill" data-tone={budgetTone} style={{ width: `${monthlyPct}%` }} />
            </div>
            <div className="hi0-fusion-personal-stats">
              <div className="hi0-fusion-personal-stat">
                <span className="hi0-fusion-personal-item__meta">{t('fusion.personal.budget.everydayLabel')}</span>
                <strong className="hi0-fusion-personal-item__title">{formatUsd(everydaySpentUsd)}</strong>
              </div>
              <div className="hi0-fusion-personal-stat">
                <span className="hi0-fusion-personal-item__meta">{t('fusion.personal.budget.backgroundLabel')}</span>
                <strong className="hi0-fusion-personal-item__title">{formatUsd(backgroundUsedUsd)} / {formatUsd(budget.proactiveMonthlyLimitUsd)}</strong>
                <span className="hi0-fusion-personal-item__meta">{t('fusion.personal.budget.remaining', { amount: formatUsd(getRemainingProactiveBudgetUsd(budget)) })}</span>
              </div>
            </div>
          </div>

          <form className="hi0-fusion-settings-card hi0-fusion-personal-fields" onSubmit={(ev) => void handleSaveBudget(ev)}>
            <div className="hi0-fusion-personal-row">
              <Input label={t('fusion.personal.budget.monthlyLimit')} type="number" min="0" step="1" value={monthlyInput} onChange={(ev) => setMonthlyInput(ev.target.value)} />
              <Input label={t('fusion.personal.budget.taskCheckpoint')} type="number" min="0" step="0.5" value={taskInput} onChange={(ev) => setTaskInput(ev.target.value)} />
              <Input label={t('fusion.personal.budget.proactiveLimit')} type="number" min="0" step="0.5" value={proactiveInput} onChange={(ev) => setProactiveInput(ev.target.value)} />
            </div>
            <div><Button size="sm" variant="primary" type="submit" disabled={busy}>{t('fusion.personal.budget.save')}</Button></div>
          </form>
        </section>
      ) : null}

      {show('notifications') ? (
        <section className="hi0-fusion-personal-section" data-testid="personal-watchers-section">
          <SectionHeader
            title={t('fusion.personal.watchers.title')}
            subtitle={t('fusion.personal.watchers.windowSummary', {
              start: formatHour(parseHourOrFallback(dndStartHour, 22)),
              end: formatHour(parseHourOrFallback(dndEndHour, 8)),
            })}
            trailing={<><Badge>{dndActive ? t('fusion.personal.watchers.dndNow') : t('fusion.personal.watchers.awakeNow')}</Badge>{refreshBtn}</>}
          />
          <form className="hi0-fusion-settings-card hi0-fusion-personal-fields" onSubmit={(ev) => void handleSaveDnd(ev)}>
            <div className="hi0-fusion-settings-row">
              <span className="hi0-fusion-settings-row__title">{t('fusion.personal.watchers.dndEnabled')}</span>
              <Switch aria-label={t('fusion.personal.watchers.dndEnabled')} checked={dndEnabled} onCheckedChange={setDndEnabled} />
            </div>
            <div className="hi0-fusion-personal-row">
              <Select label={t('fusion.personal.watchers.startHour')} options={HOUR_OPTIONS} value={String(parseHourOrFallback(dndStartHour, 22))} onValueChange={setDndStartHour} />
              <Select label={t('fusion.personal.watchers.endHour')} options={HOUR_OPTIONS} value={String(parseHourOrFallback(dndEndHour, 8))} onValueChange={setDndEndHour} />
              <Input label={t('fusion.personal.watchers.timezone')} placeholder="UTC" value={dndTimezone} onChange={(ev) => setDndTimezone(ev.target.value)} />
            </div>
            <div className="hi0-fusion-personal-row">
              <Button size="sm" variant="primary" type="submit" disabled={busy}>{t('fusion.personal.watchers.saveDnd')}</Button>
              <Button size="sm" variant="secondary" type="button" disabled={busy || morningBriefingCount === 0} onClick={() => void runMutation<{ morningBriefingQueue?: unknown[] }>('/api/personal/watchers/flush-morning', { method: 'POST', json: { force: true } }, (d) => setMorningBriefingCount(Array.isArray(d.morningBriefingQueue) ? d.morningBriefingQueue.length : 0))}>
                {t('fusion.personal.watchers.flushMorning', { count: String(morningBriefingCount) })}
              </Button>
            </div>
          </form>

          <div className="hi0-fusion-settings-card">
            <h3 className="hi0-fusion-settings-card__label">{t('fusion.personal.watchers.listTitle')}</h3>
            {watchers.length > 0 ? (
              <div className="hi0-fusion-personal-list">
                {watchers.map((w) => (
                  <div key={w.id} className="hi0-fusion-personal-item">
                    <div className="hi0-fusion-personal-item__main">
                      <span className="hi0-fusion-personal-item__title">{w.name} <Badge>{w.sleeping ? t('fusion.personal.watchers.sleeping') : w.cron}</Badge></span>
                      <span className="hi0-fusion-personal-item__meta">{t('fusion.personal.watchers.stats', { runs: String(w.runCount), wakes: String(w.llmWakeCount) })}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="hi0-fusion-personal-empty">{t('fusion.personal.watchers.empty')}</p>
            )}
          </div>
        </section>
      ) : null}
    </div>
  );
}
