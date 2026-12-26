import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Dialog, DialogContent, Input, Select } from '../ui';
import { useI18n } from '../i18n';
import { useActionFeedback } from '../lib/action-feedback';
import {
  createSpaceProfile,
  deleteSpaceProfile,
  fetchSpaces,
  openInFinder,
  startActiveSpace,
  stopActiveSpace,
  switchSpaceProfile,
  updateSpaceProfile,
  type SpaceNetworkEgressMode,
  type SpaceProfile,
} from './space-types';
import { setHubSpacesState } from '../stores/hub-status-store';
import '../components/space-switcher.css';

const MODEL_PROVIDER_OPTIONS = [
  { value: '__default__', label: 'Default' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'gemini', label: 'Google Gemini' },
  { value: 'ollama', label: 'Local Ollama' },
];

function formatProviderLabel(
  provider: string | null | undefined,
  defaultLabel: string,
): string {
  if (!provider) return defaultLabel;
  const match = MODEL_PROVIDER_OPTIONS.find(
    (opt) => opt.value.toLowerCase() === provider.toLowerCase(),
  );
  return match ? match.label : provider;
}

export interface SpacesSettingsSectionProps {
  open: boolean;
  activeSpaceId: string;
  spaces: readonly SpaceProfile[];
  vmRunning: boolean;
  onSpacesMutated?: () => Promise<void> | void;
}

export function SpacesSettingsSection({
  open,
  activeSpaceId,
  spaces,
  vmRunning,
  onSpacesMutated,
}: SpacesSettingsSectionProps) {
  const { t } = useI18n();
  const { notifyWarning } = useActionFeedback();
  const [localSpaces, setLocalSpaces] = useState<SpaceProfile[]>([...spaces]);
  const [localActiveId, setLocalActiveId] = useState<string>(activeSpaceId);
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
  const [editingSpace, setEditingSpace] = useState<SpaceProfile | null>(null);
  const [formName, setFormName] = useState('');
  const [formDir, setFormDir] = useState('');
  const [formNetworkMode, setFormNetworkMode] = useState<SpaceNetworkEgressMode>('all');
  const [formAllowedDomains, setFormAllowedDomains] = useState('');
  const [formProvider, setFormProvider] = useState('__default__');
  const [savingForm, setSavingForm] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [busyConfirm, setBusyConfirm] = useState<
    | { kind: 'switch'; space: SpaceProfile }
    | { kind: 'stop' }
    | null
  >(null);

  useEffect(() => {
    if (spaces.length > 0) {
      setLocalSpaces([...spaces]);
    }
    if (activeSpaceId) {
      setLocalActiveId(activeSpaceId);
    }
  }, [spaces, activeSpaceId]);

  const reloadSpaces = useCallback(async () => {
    const res = await fetchSpaces();
    if (res.ok && Array.isArray(res.spaces)) {
      setLocalSpaces(res.spaces);
      if (res.activeSpaceId) setLocalActiveId(res.activeSpaceId);
      setHubSpacesState({
        activeSpaceId: res.activeSpaceId,
        activeSpace: res.activeSpace,
        spaces: res.spaces,
      });
    }
  }, []);

  useEffect(() => {
    if (open) {
      void reloadSpaces();
    }
  }, [open, reloadSpaces]);

  function openCreateDialog() {
    setEditorMode('create');
    setEditingSpace(null);
    setFormName('');
    setFormDir('');
    setFormNetworkMode('all');
    setFormAllowedDomains('');
    setFormProvider('__default__');
    setFormError(null);
  }

  function openEditDialog(space: SpaceProfile) {
    setEditorMode('edit');
    setEditingSpace(space);
    setFormName(space.name);
    setFormDir(space.spaceDir);
    setFormNetworkMode(space.networkEgress.mode);
    setFormAllowedDomains(space.networkEgress.allowedDomains.join(', '));
    setFormProvider(space.preferredModelProvider || '__default__');
    setFormError(null);
  }

  async function handlePickFolder() {
    if (typeof window === 'undefined' || typeof window.hi0Native?.pickFolder !== 'function') {
      return;
    }
    try {
      const picked = await window.hi0Native.pickFolder();
      if (picked) {
        setFormDir(picked);
      }
    } catch {
      // Ignore picker cancel
    }
  }

  async function handleSaveForm() {
    if (savingForm) return;
    setSavingForm(true);
    setFormError(null);
    const allowedDomains = formAllowedDomains
      .split(/[\s,;]+/)
      .map((d) => d.trim())
      .filter(Boolean);
    const networkEgress = {
      mode: formNetworkMode,
      allowedDomains: formNetworkMode === 'allowlist' ? allowedDomains : [],
    };
    const preferredModelProvider = formProvider === '__default__' ? null : formProvider;

    try {
      const res =
        editorMode === 'create'
          ? await createSpaceProfile({
              name: formName,
              spaceDir: formDir,
              networkEgress,
              preferredModelProvider,
            })
          : editingSpace
            ? await updateSpaceProfile(editingSpace.id, {
                name: formName,
                spaceDir: formDir,
                networkEgress,
                preferredModelProvider,
              })
            : { ok: false, error: 'Missing Space target' };

      if (!res.ok) {
        setFormError(res.error ?? t('space.switchError'));
        return;
      }
      if (Array.isArray(res.spaces)) {
        setLocalSpaces(res.spaces);
      }
      if (res.activeSpaceId) {
        setLocalActiveId(res.activeSpaceId);
      }
      setHubSpacesState({
        activeSpaceId: res.activeSpaceId,
        activeSpace: res.activeSpace,
        spaces: res.spaces,
      });
      setEditorMode(null);
      setEditingSpace(null);
      await onSpacesMutated?.();
    } finally {
      setSavingForm(false);
    }
  }

  async function handleDeleteSpace(space: SpaceProfile) {
    if (savingForm) return;
    if (space.id === localActiveId) {
      setFormError(t('settings.spaces.deleteActiveBlocked'));
      return;
    }
    setSavingForm(true);
    setFormError(null);
    try {
      const res = await deleteSpaceProfile(space.id);
      if (!res.ok) {
        setFormError(res.error ?? t('space.switchError'));
        return;
      }
      if (Array.isArray(res.spaces)) {
        setLocalSpaces(res.spaces);
      }
      setHubSpacesState({
        activeSpaceId: res.activeSpaceId,
        activeSpace: res.activeSpace,
        spaces: res.spaces,
      });
      setEditorMode(null);
      setEditingSpace(null);
      await onSpacesMutated?.();
    } finally {
      setSavingForm(false);
    }
  }

  async function handleSwitch(space: SpaceProfile, force = false) {
    if (busyMessage) return;
    setErrorBanner(null);
    setBusyMessage(t('settings.spaces.switchingProgress', { name: space.name }));
    try {
      const res = await switchSpaceProfile(space.id, { force });
      if (!res.ok) {
        if (res.code === 'SPACE_BUSY' && !force) {
          setBusyConfirm({ kind: 'switch', space });
          return;
        }
        setErrorBanner(res.error ?? t('space.switchError'));
        return;
      }
      if (Array.isArray(res.spaces)) setLocalSpaces(res.spaces);
      if (res.activeSpaceId) setLocalActiveId(res.activeSpaceId);
      setHubSpacesState({
        activeSpaceId: res.activeSpaceId,
        activeSpace: res.activeSpace,
        spaces: res.spaces,
      });
      await onSpacesMutated?.();
    } finally {
      setBusyMessage(null);
    }
  }

  async function handleStop(force = false) {
    if (busyMessage) return;
    setErrorBanner(null);
    setBusyMessage(t('settings.spaces.stoppingProgress'));
    try {
      const res = await stopActiveSpace({ force });
      if (!res.ok) {
        if (res.code === 'SPACE_BUSY' && !force) {
          setBusyConfirm({ kind: 'stop' });
          return;
        }
        setErrorBanner(res.error ?? t('space.switchError'));
        return;
      }
      await onSpacesMutated?.();
    } finally {
      setBusyMessage(null);
    }
  }

  async function handleStart(space: SpaceProfile) {
    if (busyMessage) return;
    setErrorBanner(null);
    setBusyMessage(t('settings.spaces.startingProgress', { name: space.name }));
    try {
      const res = await startActiveSpace();
      if (!res.ok) {
        setErrorBanner(res.error ?? t('space.switchError'));
        return;
      }
      await onSpacesMutated?.();
    } finally {
      setBusyMessage(null);
    }
  }

  async function handleOpenSpaceFolder(space: SpaceProfile) {
    const ok = await openInFinder(undefined, 'open', space.id);
    if (!ok) {
      notifyWarning(t('feedback.finderOpenFailed'), space.spaceDir || undefined);
    }
  }

  function renderEgressLabel(mode: SpaceNetworkEgressMode): string {
    if (mode === 'none') return t('settings.network.modeNone');
    if (mode === 'allowlist') return t('settings.network.modeAllowlist');
    return t('settings.network.modeAll');
  }

  const providerOptions = MODEL_PROVIDER_OPTIONS.map((opt) => ({
    value: opt.value,
    label: opt.value === '__default__' ? t('settings.spaces.providerDefault') : opt.label,
  }));

  const networkOptions = [
    { value: 'all', label: t('settings.network.modeAll') },
    { value: 'allowlist', label: t('settings.network.modeAllowlist') },
    { value: 'none', label: t('settings.network.modeNone') },
  ];

  const canPickFolder =
    typeof window !== 'undefined' && typeof window.hi0Native?.pickFolder === 'function';

  return (
    <section className="hi0-macset__section" data-testid="settings-spaces-section">
      <div className="hi0-spaces-section__head">
        <h3 className="hi0-macset__section-label">{t('settings.spaces.title')}</h3>
        <Button
          size="sm"
          variant="primary"
          disabled={Boolean(busyMessage)}
          onClick={openCreateDialog}
          data-testid="new-space-btn"
        >
          {t('settings.spaces.newSpace')}
        </Button>
      </div>

      {busyMessage ? (
        <div className="hi0-spaces-section__progress" role="status" aria-live="polite">
          {busyMessage}
        </div>
      ) : null}

      {errorBanner ? (
        <div className="hi0-spaces-section__error" role="alert">
          {errorBanner}
        </div>
      ) : null}

      <div className="hi0-macset__group">
        {localSpaces.map((space) => {
          const isActive = space.id === localActiveId;
          const isRunningHere = isActive && vmRunning;
          return (
            <div
              key={space.id}
              className="hi0-spaces-section__row"
              data-space-id={space.id}
            >
              <div className="hi0-spaces-section__meta">
                <div className="hi0-spaces-section__title-line">
                  <span className="hi0-spaces-section__name">{space.name}</span>
                  <Badge size="sm" tone={isRunningHere ? 'info' : 'neutral'}>
                    {isRunningHere
                      ? t('settings.spaces.activeBadge')
                      : t('settings.spaces.stoppedBadge')}
                  </Badge>
                </div>
                <div className="hi0-spaces-section__sub-line">
                  <span className="hi0-spaces-section__path" title={space.spaceDir}>
                    {space.spaceDir}
                  </span>
                  <Badge size="sm" tone="neutral">
                    {renderEgressLabel(space.networkEgress.mode)}
                  </Badge>
                  <span className="hi0-spaces-section__provider">
                    {formatProviderLabel(
                      space.preferredModelProvider,
                      t('settings.spaces.providerDefault'),
                    )}
                  </span>
                </div>
              </div>

              <div className="hi0-spaces-section__actions">
                {isActive ? (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={Boolean(busyMessage)}
                      onClick={() => void handleOpenSpaceFolder(space)}
                    >
                      {t('settings.spaces.open')}
                    </Button>
                    {vmRunning ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={Boolean(busyMessage)}
                        onClick={() => void handleStop(false)}
                      >
                        {t('settings.spaces.stop')}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={Boolean(busyMessage)}
                        onClick={() => void handleStart(space)}
                      >
                        {t('settings.spaces.start')}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={Boolean(busyMessage)}
                      onClick={() => openEditDialog(space)}
                    >
                      {t('settings.spaces.edit')}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={Boolean(busyMessage)}
                      onClick={() => void handleSwitch(space, false)}
                    >
                      {t('settings.spaces.switch')}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={Boolean(busyMessage)}
                      onClick={() => openEditDialog(space)}
                    >
                      {t('settings.spaces.edit')}
                    </Button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <p className="hi0-spaces-section__note">{t('settings.spaces.note')}</p>

      <Dialog
        open={editorMode !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setEditorMode(null);
            setEditingSpace(null);
          }
        }}
      >
        <DialogContent
          className="hi0-spaces-dialog"
          aria-label={
            editorMode === 'create'
              ? t('settings.spaces.createTitle')
              : t('settings.spaces.editTitle')
          }
        >
          {formError ? (
            <div className="hi0-spaces-section__error" role="alert">
              {formError}
            </div>
          ) : null}

          <div className="hi0-spaces-dialog__fields">
            <Input
              label={t('settings.spaces.nameLabel')}
              placeholder={t('settings.spaces.namePlaceholder')}
              value={formName}
              onChange={(ev) => setFormName(ev.target.value)}
            />

            <div className="hi0-spaces-dialog__folder-row">
              <div className="hi0-spaces-dialog__folder-input">
                <Input
                  label={t('settings.spaces.folderLabel')}
                  placeholder={t('settings.spaces.folderPlaceholder')}
                  value={formDir}
                  onChange={(ev) => setFormDir(ev.target.value)}
                />
              </div>
              {canPickFolder ? (
                <Button size="sm" variant="secondary" onClick={() => void handlePickFolder()}>
                  {t('settings.spaces.browse')}
                </Button>
              ) : null}
            </div>

            <Select
              size="sm"
              label={t('settings.spaces.networkLabel')}
              value={formNetworkMode}
              options={networkOptions}
              onValueChange={(next) => setFormNetworkMode(next as SpaceNetworkEgressMode)}
            />

            {formNetworkMode === 'allowlist' ? (
              <Input
                label={t('settings.spaces.allowedDomainsLabel')}
                placeholder={t('settings.spaces.allowedDomainsPlaceholder')}
                value={formAllowedDomains}
                onChange={(ev) => setFormAllowedDomains(ev.target.value)}
              />
            ) : null}

            <Select
              size="sm"
              label={t('settings.spaces.providerLabel')}
              value={formProvider}
              options={providerOptions}
              onValueChange={(next) => setFormProvider(next)}
            />

            {editorMode === 'edit' && editingSpace?.id === localActiveId ? (
              <p className="hi0-spaces-dialog__blocked-note">
                {t('settings.spaces.deleteActiveBlocked')}
              </p>
            ) : null}
          </div>

          <div className="hi0-spaces-dialog__footer">
            {editorMode === 'edit' && editingSpace ? (
              <Button
                size="sm"
                variant="danger"
                disabled={savingForm || editingSpace.id === localActiveId}
                onClick={() => void handleDeleteSpace(editingSpace)}
              >
                {t('settings.spaces.delete')}
              </Button>
            ) : null}

            <div className="hi0-spaces-dialog__footer-right">
              <Button
                size="sm"
                variant="secondary"
                disabled={savingForm}
                onClick={() => {
                  setEditorMode(null);
                  setEditingSpace(null);
                }}
              >
                {t('settings.spaces.cancel')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={savingForm || !formName.trim() || !formDir.trim()}
                onClick={() => void handleSaveForm()}
              >
                {editorMode === 'create'
                  ? t('settings.spaces.create')
                  : t('settings.spaces.save')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(busyConfirm)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setBusyConfirm(null);
        }}
      >
        <DialogContent
          className="hi0-spaces-dialog"
          aria-label={t('settings.spaces.busyConfirmTitle')}
        >
          <p className="hi0-spaces-section__note">
            {t('settings.spaces.busyConfirmBody')}
          </p>
          <div className="hi0-spaces-dialog__footer">
            <div className="hi0-spaces-dialog__footer-right">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setBusyConfirm(null)}
              >
                {t('settings.spaces.cancel')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                onClick={() => {
                  const req = busyConfirm;
                  setBusyConfirm(null);
                  if (!req) return;
                  if (req.kind === 'switch') {
                    void handleSwitch(req.space, true);
                  } else {
                    void handleStop(true);
                  }
                }}
              >
                {t('settings.spaces.busyConfirmProceed')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}
