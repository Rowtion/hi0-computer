import { Check, Copy, Plus, Star, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ManagedAgentBlueprint } from '@hi0/protocol';
import {
  Alert,
  Badge,
  Button,
  ChromeButton,
  IconButton,
  Input,
  Textarea,
  useLiveAnnouncer,
} from '../ui';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { refreshManagedAgents } from '../managed-agent/useManagedAgent';

const DEFAULT_MAX_SYSTEM_PROMPT_CHARS = 16_000;
const DEFAULT_MAX_PREF_ENTRIES = 40;
const DEFAULT_MAX_PREF_CHARS = 200;

export interface CustomInstructionsSettingsSectionProps {
  active: boolean;
  onChanged?: () => void;
}

interface DraftProfile {
  id: string | null;
  name: string;
  description: string;
  systemPrompt: string;
  isBuiltin: boolean;
}

export function CustomInstructionsSettingsSection({
  active,
  onChanged,
}: CustomInstructionsSettingsSectionProps) {
  const { t } = useI18n();
  const { announce } = useLiveAnnouncer();

  const [agents, setAgents] = useState<ManagedAgentBlueprint[]>([]);
  const [defaultAgentId, setDefaultAgentId] = useState<string>('default-operator');
  const [maxPromptChars, setMaxPromptChars] = useState<number>(DEFAULT_MAX_SYSTEM_PROMPT_CHARS);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftProfile>({
    id: null,
    name: '',
    description: '',
    systemPrompt: '',
    isBuiltin: false,
  });

  const [preferences, setPreferences] = useState<string[]>([]);
  const [maxPrefEntries, setMaxPrefEntries] = useState<number>(DEFAULT_MAX_PREF_ENTRIES);
  const [maxPrefChars, setMaxPrefChars] = useState<number>(DEFAULT_MAX_PREF_CHARS);
  const [newPrefText, setNewPrefText] = useState<string>('');

  const [loading, setLoading] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savedFeedback, setSavedFeedback] = useState(false);
  const [deletingProfile, setDeletingProfile] = useState(false);
  const [settingDefault, setSettingDefault] = useState(false);
  const [savingPref, setSavingPref] = useState(false);
  const [deletingPrefKey, setDeletingPrefKey] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [prefError, setPrefError] = useState<string | null>(null);

  const savedTimerRef = useRef<number | null>(null);

  const syncDraftFromAgent = useCallback((agent: ManagedAgentBlueprint) => {
    setSelectedId(agent.id);
    setDraft({
      id: agent.id,
      name: agent.name,
      description: agent.description,
      systemPrompt: agent.systemPrompt,
      isBuiltin: agent.isBuiltin,
    });
    setProfileError(null);
    setSavedFeedback(false);
  }, []);

  const loadAll = useCallback(
    async (preferAgentId?: string | null) => {
      setLoading(true);
      setProfileError(null);
      setPrefError(null);
      try {
        const [agentsRes, profileRes] = await Promise.all([
          hubFetch('/api/managed/agents', { cache: 'no-store' }),
          hubFetch('/api/managed/user-profile', { cache: 'no-store' }),
        ]);

        if (agentsRes.ok) {
          const data = (await agentsRes.json()) as {
            ok?: boolean;
            agents?: ManagedAgentBlueprint[];
            defaultAgentId?: string;
            maxSystemPromptChars?: number;
          };
          if (data.ok && Array.isArray(data.agents)) {
            setAgents(data.agents);
            const nextDefault = data.defaultAgentId || 'default-operator';
            setDefaultAgentId(nextDefault);
            if (typeof data.maxSystemPromptChars === 'number' && data.maxSystemPromptChars > 0) {
              setMaxPromptChars(data.maxSystemPromptChars);
            }
            const targetId = preferAgentId ?? selectedId ?? nextDefault;
            const found =
              data.agents.find((a) => a.id === targetId) ??
              data.agents.find((a) => a.id === nextDefault) ??
              data.agents[0];
            if (found) {
              syncDraftFromAgent(found);
            }
          }
        } else {
          setProfileError(t('settings.instructions.loadError'));
        }

        if (profileRes.ok) {
          const data = (await profileRes.json()) as {
            ok?: boolean;
            entries?: string[];
            maxEntries?: number;
            maxFactChars?: number;
          };
          if (data.ok && Array.isArray(data.entries)) {
            setPreferences(data.entries);
            if (typeof data.maxEntries === 'number' && data.maxEntries > 0) {
              setMaxPrefEntries(data.maxEntries);
            }
            if (typeof data.maxFactChars === 'number' && data.maxFactChars > 0) {
              setMaxPrefChars(data.maxFactChars);
            }
          }
        } else {
          setPrefError(t('settings.instructions.loadError'));
        }
      } catch {
        setProfileError(t('settings.instructions.loadError'));
      } finally {
        setLoading(false);
      }
    },
    [selectedId, syncDraftFromAgent, t],
  );

  useEffect(() => {
    if (!active) return;
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  const selectedAgent = useMemo(
    () => (selectedId ? agents.find((a) => a.id === selectedId) ?? null : null),
    [agents, selectedId],
  );

  const isCreatingNew = draft.id === null;
  const isBuiltin = draft.isBuiltin;
  const isDefault = Boolean(draft.id && draft.id === defaultAgentId);
  const promptTooLong = draft.systemPrompt.length > maxPromptChars;

  const hasUnsavedChanges = useMemo(() => {
    if (isCreatingNew) {
      return Boolean(
        draft.name.trim() || draft.description.trim() || draft.systemPrompt.trim(),
      );
    }
    if (!selectedAgent) return false;
    return (
      draft.name !== selectedAgent.name ||
      draft.description !== selectedAgent.description ||
      draft.systemPrompt !== selectedAgent.systemPrompt
    );
  }, [draft, isCreatingNew, selectedAgent]);

  const handleNewProfile = () => {
    setSelectedId(null);
    setDraft({
      id: null,
      name: '',
      description: '',
      systemPrompt: '',
      isBuiltin: false,
    });
    setProfileError(null);
    setSavedFeedback(false);
  };

  const handleDuplicate = () => {
    const baseName = draft.name.trim() || t('settings.instructions.untitledProfile');
    setSelectedId(null);
    setDraft({
      id: null,
      name: `${baseName} (${t('settings.instructions.copySuffix')})`,
      description: draft.description,
      systemPrompt: draft.systemPrompt,
      isBuiltin: false,
    });
    setProfileError(null);
    setSavedFeedback(false);
  };

  const handleSaveProfile = async () => {
    if (isBuiltin) return;
    const trimmedName = draft.name.trim();
    if (!trimmedName) {
      setProfileError(t('settings.instructions.nameRequired'));
      return;
    }
    if (draft.systemPrompt.length > maxPromptChars) {
      setProfileError(
        t('settings.instructions.promptTooLong', { max: String(maxPromptChars) }),
      );
      return;
    }
    setSavingProfile(true);
    setProfileError(null);
    try {
      const url = isCreatingNew
        ? '/api/managed/agents'
        : `/api/managed/agents/${encodeURIComponent(draft.id!)}`;
      const method = isCreatingNew ? 'POST' : 'PUT';
      const res = await hubFetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmedName,
          description: draft.description.trim(),
          systemPrompt: draft.systemPrompt,
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        agent?: ManagedAgentBlueprint;
        defaultAgentId?: string;
        error?: string;
      };
      if (!res.ok || !payload.ok || !payload.agent) {
        setProfileError(payload.error || t('settings.instructions.saveError'));
        return;
      }
      const saved = payload.agent;
      setAgents((prev) => {
        const exists = prev.some((a) => a.id === saved.id);
        return exists ? prev.map((a) => (a.id === saved.id ? saved : a)) : [...prev, saved];
      });
      if (payload.defaultAgentId) {
        setDefaultAgentId(payload.defaultAgentId);
      }
      syncDraftFromAgent(saved);
      setSavedFeedback(true);
      announce(t('settings.instructions.saved'));
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
      savedTimerRef.current = window.setTimeout(() => {
        savedTimerRef.current = null;
        setSavedFeedback(false);
      }, 1500);
      void refreshManagedAgents();
      onChanged?.();
    } catch {
      setProfileError(t('settings.instructions.saveError'));
    } finally {
      setSavingProfile(false);
    }
  };

  const handleSetDefault = async () => {
    if (!draft.id || isDefault) return;
    setSettingDefault(true);
    setProfileError(null);
    try {
      const res = await hubFetch(`/api/managed/agents/${encodeURIComponent(draft.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ setDefault: true }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        defaultAgentId?: string;
        error?: string;
      };
      if (!res.ok || !payload.ok) {
        setProfileError(payload.error || t('settings.instructions.setDefaultError'));
        return;
      }
      if (payload.defaultAgentId) {
        setDefaultAgentId(payload.defaultAgentId);
      }
      void refreshManagedAgents();
      onChanged?.();
    } catch {
      setProfileError(t('settings.instructions.setDefaultError'));
    } finally {
      setSettingDefault(false);
    }
  };

  const handleDeleteProfile = async () => {
    if (!draft.id || isBuiltin) return;
    setDeletingProfile(true);
    setProfileError(null);
    const targetId = draft.id;
    try {
      const res = await hubFetch(`/api/managed/agents/${encodeURIComponent(targetId)}`, {
        method: 'DELETE',
      });
      const payload = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        defaultAgentId?: string;
        error?: string;
      };
      if (!res.ok || !payload.ok) {
        setProfileError(payload.error || t('settings.instructions.deleteError'));
        return;
      }
      const nextDefault = payload.defaultAgentId || 'default-operator';
      setDefaultAgentId(nextDefault);
      const remaining = agents.filter((a) => a.id !== targetId);
      setAgents(remaining);
      const fallback =
        remaining.find((a) => a.id === nextDefault) ?? remaining[0] ?? null;
      if (fallback) {
        syncDraftFromAgent(fallback);
      } else {
        handleNewProfile();
      }
      void refreshManagedAgents();
      onChanged?.();
    } catch {
      setProfileError(t('settings.instructions.deleteError'));
    } finally {
      setDeletingProfile(false);
    }
  };

  const trimmedNewPref = newPrefText.trim();
  const prefTooLong = trimmedNewPref.length > maxPrefChars;
  const prefsFull = preferences.length >= maxPrefEntries;

  const handleAddPreference = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!trimmedNewPref) return;
    if (prefTooLong) {
      setPrefError(t('settings.instructions.preferenceTooLong', { max: String(maxPrefChars) }));
      return;
    }
    if (prefsFull) {
      setPrefError(t('settings.instructions.preferencesFull', { max: String(maxPrefEntries) }));
      return;
    }
    setSavingPref(true);
    setPrefError(null);
    try {
      const res = await hubFetch('/api/managed/user-profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fact: trimmedNewPref }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        entries?: string[];
        error?: string;
      };
      if (!res.ok || !payload.ok) {
        setPrefError(payload.error || t('settings.instructions.preferenceAddError'));
        return;
      }
      if (Array.isArray(payload.entries)) {
        setPreferences(payload.entries);
      }
      setNewPrefText('');
      onChanged?.();
    } catch {
      setPrefError(t('settings.instructions.preferenceAddError'));
    } finally {
      setSavingPref(false);
    }
  };

  const handleDeletePreference = async (fact: string) => {
    setDeletingPrefKey(fact);
    setPrefError(null);
    try {
      const res = await hubFetch('/api/managed/user-profile', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fact }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        entries?: string[];
        error?: string;
      };
      if (!res.ok || !payload.ok) {
        setPrefError(payload.error || t('settings.instructions.preferenceDeleteError'));
        return;
      }
      if (Array.isArray(payload.entries)) {
        setPreferences(payload.entries);
      }
      onChanged?.();
    } catch {
      setPrefError(t('settings.instructions.preferenceDeleteError'));
    } finally {
      setDeletingPrefKey(null);
    }
  };

  return (
    <div className="hi0-inst" data-section="custom-instructions">
      <p className="hi0-inst__subtitle">{t('settings.instructions.subtitle')}</p>

      {/* Section 1: Agent Profiles */}
      <section className="hi0-macset__section" aria-labelledby="hi0-inst-profiles-heading">
        <div className="hi0-inst__section-head">
          <h3 id="hi0-inst-profiles-heading" className="hi0-macset__section-label hi0-inst__heading">
            {t('settings.instructions.profilesHeading')}
          </h3>
          <Button
            size="sm"
            variant="secondary"
            data-action="new-profile"
            onClick={handleNewProfile}
            disabled={loading}
          >
            <Plus size={13} aria-hidden="true" />
            <span>{t('settings.instructions.newProfile')}</span>
          </Button>
        </div>

        {/* Profile chips */}
        <div
          className="hi0-inst__chips"
          role="tablist"
          aria-label={t('settings.instructions.profileSelectorAria')}
        >
          {agents.map((agent) => {
            const activeChip = !isCreatingNew && selectedId === agent.id;
            const isDef = agent.id === defaultAgentId;
            return (
              <ChromeButton
                key={agent.id}
                role="tab"
                aria-selected={activeChip}
                className="hi0-inst__chip"
                data-active={activeChip ? 'true' : 'false'}
                data-profile-id={agent.id}
                onClick={() => syncDraftFromAgent(agent)}
              >
                <span className="hi0-inst__chip-label">
                  {agent.name}
                  {agent.isBuiltin ? ` ${t('settings.instructions.builtinSuffix')}` : ''}
                </span>
                {isDef ? (
                  <Badge size="sm" tone="info">
                    {t('settings.instructions.defaultBadge')}
                  </Badge>
                ) : null}
              </ChromeButton>
            );
          })}
          {isCreatingNew ? (
            <ChromeButton
              role="tab"
              aria-selected={true}
              className="hi0-inst__chip"
              data-active="true"
              data-profile-id="__new__"
            >
              <span className="hi0-inst__chip-label">
                {draft.name.trim() || t('settings.instructions.untitledProfile')}
              </span>
            </ChromeButton>
          ) : null}
        </div>

        {/* Detail editor card */}
        <div className="hi0-macset__group hi0-inst__card">
          {profileError ? (
            <Alert tone="danger" title={profileError} />
          ) : null}

          <div className="hi0-inst__grid">
            <Input
              label={t('settings.instructions.nameLabel')}
              value={draft.name}
              placeholder={t('settings.instructions.namePlaceholder')}
              disabled={isBuiltin || savingProfile}
              onChange={(ev) => setDraft((prev) => ({ ...prev, name: ev.target.value }))}
            />
            <Input
              label={t('settings.instructions.descriptionLabel')}
              value={draft.description}
              placeholder={t('settings.instructions.descriptionPlaceholder')}
              disabled={isBuiltin || savingProfile}
              onChange={(ev) => setDraft((prev) => ({ ...prev, description: ev.target.value }))}
            />
          </div>

          <div className="hi0-inst__prompt-wrap">
            <div className="hi0-inst__prompt-meta">
              <span className="hi0-inst__field-hint">
                {isBuiltin ? t('settings.instructions.builtinReadOnlyHint') : ''}
              </span>
              <span
                className="hi0-inst__char-count"
                data-over-limit={promptTooLong ? 'true' : 'false'}
              >
                {t('settings.instructions.charsCount', {
                  count: String(draft.systemPrompt.length),
                  max: String(maxPromptChars),
                })}
              </span>
            </div>
            <Textarea
              label={t('settings.instructions.systemPromptLabel')}
              className="hi0-inst__prompt-textarea"
              rows={5}
              value={draft.systemPrompt}
              placeholder={t('settings.instructions.systemPromptPlaceholder')}
              disabled={isBuiltin || savingProfile}
              onChange={(ev) => setDraft((prev) => ({ ...prev, systemPrompt: ev.target.value }))}
            />
          </div>

          <div className="hi0-inst__card-footer">
            <div className="hi0-inst__footer-left">
              {!isCreatingNew && !isDefault ? (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={settingDefault}
                  disabled={settingDefault || savingProfile || deletingProfile}
                  data-action="set-default-profile"
                  onClick={() => void handleSetDefault()}
                >
                  <Star size={12.5} aria-hidden="true" />
                  <span>{t('settings.instructions.setDefault')}</span>
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="secondary"
                disabled={savingProfile || deletingProfile}
                data-action="duplicate-profile"
                onClick={handleDuplicate}
              >
                <Copy size={12.5} aria-hidden="true" />
                <span>{t('settings.instructions.duplicate')}</span>
              </Button>
              {!isCreatingNew && !isBuiltin ? (
                <Button
                  size="sm"
                  variant="danger"
                  loading={deletingProfile}
                  disabled={deletingProfile || savingProfile}
                  data-action="delete-profile"
                  onClick={() => void handleDeleteProfile()}
                >
                  <Trash2 size={12.5} aria-hidden="true" />
                  <span>{t('settings.instructions.delete')}</span>
                </Button>
              ) : null}
            </div>

            {!isBuiltin ? (
              <Button
                size="sm"
                variant="primary"
                loading={savingProfile}
                disabled={
                  savingProfile ||
                  deletingProfile ||
                  !draft.name.trim() ||
                  promptTooLong ||
                  (!isCreatingNew && !hasUnsavedChanges)
                }
                data-action="save-profile"
                onClick={() => void handleSaveProfile()}
              >
                {savedFeedback ? <Check size={13} aria-hidden="true" /> : null}
                <span>
                  {savedFeedback
                    ? t('settings.instructions.saved')
                    : t('settings.instructions.saveProfile')}
                </span>
              </Button>
            ) : null}
          </div>
        </div>
      </section>

      {/* Section 2: Remembered Preferences */}
      <section className="hi0-macset__section" aria-labelledby="hi0-inst-prefs-heading">
        <div className="hi0-inst__section-head">
          <h3 id="hi0-inst-prefs-heading" className="hi0-macset__section-label hi0-inst__heading">
            {t('settings.instructions.preferencesHeading')}
          </h3>
          <span
            className="hi0-inst__pref-counter"
            data-testid="preferences-counter"
            data-full={prefsFull ? 'true' : 'false'}
          >
            {t('settings.instructions.preferencesCounter', {
              count: String(preferences.length),
              max: String(maxPrefEntries),
            })}
          </span>
        </div>

        <div className="hi0-macset__group hi0-inst__card">
          {prefError ? <Alert tone="danger" title={prefError} /> : null}

          <form className="hi0-inst__pref-form" onSubmit={(ev) => void handleAddPreference(ev)}>
            <div className="hi0-inst__pref-input">
              <Input
                label={t('settings.instructions.preferenceInputLabel')}
                hideLabel
                value={newPrefText}
                placeholder={t('settings.instructions.preferencePlaceholder')}
                disabled={savingPref || prefsFull}
                onChange={(ev) => {
                  setNewPrefText(ev.target.value);
                  if (prefError) setPrefError(null);
                }}
              />
            </div>
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              loading={savingPref}
              disabled={savingPref || !trimmedNewPref || prefTooLong || prefsFull}
              data-action="add-preference"
            >
              {t('settings.instructions.addPreference')}
            </Button>
          </form>

          {trimmedNewPref.length > 0 ? (
            <div
              className="hi0-inst__pref-char-hint"
              data-over-limit={prefTooLong ? 'true' : 'false'}
            >
              {t('settings.instructions.charsCount', {
                count: String(trimmedNewPref.length),
                max: String(maxPrefChars),
              })}
            </div>
          ) : null}

          {preferences.length === 0 ? (
            <p className="hi0-inst__empty">{t('settings.instructions.preferencesEmpty')}</p>
          ) : (
            <ul className="hi0-inst__pref-list" data-testid="preferences-list">
              {preferences.map((fact) => {
                const isDeletingThis = deletingPrefKey === fact;
                return (
                  <li key={fact} className="hi0-inst__pref-item">
                    <span className="hi0-inst__pref-text">{fact}</span>
                    <IconButton
                      size="sm"
                      variant="ghost"
                      disabled={isDeletingThis}
                      aria-label={t('settings.instructions.deletePreferenceAria', { fact })}
                      data-action="delete-preference"
                      onClick={() => void handleDeletePreference(fact)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </IconButton>
                  </li>
                );
              })}
            </ul>
          )}

          <p className="hi0-inst__footer-hint">{t('settings.instructions.preferencesFooterHint')}</p>
        </div>
      </section>
    </div>
  );
}
