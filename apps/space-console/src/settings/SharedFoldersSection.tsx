import { FolderInput, LoaderCircle, Plus } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useI18n } from '../i18n';
import { Button, Input, SegmentedControl, useLiveAnnouncer } from '../ui';
import {
  addLinkedFolder,
  listLinkedFolders,
  removeLinkedFolder,
  updateLinkedFolder,
  type LinkedHostFolder,
} from './space-types';

export interface SharedFoldersSectionProps {
  active: boolean;
}

export function SharedFoldersSection({ active }: SharedFoldersSectionProps) {
  const { t } = useI18n();
  const { announce } = useLiveAnnouncer();

  const [folders, setFolders] = useState<LinkedHostFolder[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [addFormOpen, setAddFormOpen] = useState(false);
  const [draftHostPath, setDraftHostPath] = useState('');
  const [draftName, setDraftName] = useState('');
  const [draftReadOnly, setDraftReadOnly] = useState(false);
  const [pickedNative, setPickedNative] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const isBusy = busyKey !== null;
  const canPickNative =
    typeof window !== 'undefined' && typeof window.hi0Native?.pickFolder === 'function';

  const loadFolders = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listLinkedFolders();
      if (!res.ok) {
        setError(res.error ?? t('settings.sharedFolders.loadError'));
        return;
      }
      setFolders(res.linkedFolders);
      setError(null);
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!active) {
      setAddFormOpen(false);
      setError(null);
      setStatusNotice(null);
      return;
    }
    void loadFolders();
  }, [active, loadFolders]);

  const handleAddClick = async () => {
    if (isBusy) return;
    setError(null);
    setStatusNotice(null);

    if (canPickNative) {
      const picked = await window.hi0Native?.pickFolder?.().catch(() => null);
      if (!picked) return;
      setDraftHostPath(picked);
      setDraftName('');
      setDraftReadOnly(false);
      setPickedNative(true);
      setAddFormOpen(true);
      return;
    }

    setDraftHostPath('');
    setDraftName('');
    setDraftReadOnly(false);
    setPickedNative(false);
    setAddFormOpen(true);
  };

  const handleRepickNative = async () => {
    if (isBusy || !canPickNative) return;
    const picked = await window.hi0Native?.pickFolder?.().catch(() => null);
    if (!picked) return;
    setDraftHostPath(picked);
    setError(null);
  };

  const handleCancelAdd = () => {
    if (isBusy) return;
    setAddFormOpen(false);
    setDraftHostPath('');
    setDraftName('');
    setDraftReadOnly(false);
    setPickedNative(false);
    setError(null);
  };

  const handleMountSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isBusy) return;
    const trimmedPath = draftHostPath.trim();
    if (!trimmedPath) {
      const msg = t('settings.sharedFolders.pathRequiredError');
      setError(msg);
      announce(msg, { politeness: 'assertive' });
      return;
    }

    setBusyKey('add');
    setError(null);
    setStatusNotice(t('settings.sharedFolders.syncing'));
    try {
      const res = await addLinkedFolder({
        hostPath: trimmedPath,
        name: draftName.trim() || undefined,
        readOnly: draftReadOnly,
      });

      if (!res.ok) {
        const msg = res.error ?? t('settings.sharedFolders.mountError');
        setError(msg);
        setStatusNotice(null);
        announce(msg, { politeness: 'assertive' });
        return;
      }

      if (res.linkedFolders) {
        setFolders(res.linkedFolders);
      }

      if (res.alreadyInSpace) {
        const msg = t('settings.sharedFolders.alreadyInSpace', {
          path: res.containerPath ?? '/workspace',
        });
        setError(msg);
        setStatusNotice(null);
        announce(msg, { politeness: 'assertive' });
        return;
      }

      if (res.alreadyLinked) {
        const msg = t('settings.sharedFolders.alreadyLinked', {
          path: res.containerPath ?? (res.folder ? `/projects/${res.folder.mountName}` : ''),
        });
        setError(msg);
        setStatusNotice(null);
        announce(msg, { politeness: 'assertive' });
        return;
      }

      if (!res.linkedFolders) {
        await loadFolders();
      }

      const displayName = res.folder?.name || draftName.trim() || trimmedPath;
      const guestPath =
        res.containerPath ?? (res.folder ? `/projects/${res.folder.mountName}` : '');
      const msg = res.reloaded
        ? t('settings.sharedFolders.mountedSynced', { name: displayName })
        : t('settings.sharedFolders.mountedStatus', { name: displayName, path: guestPath });

      setAddFormOpen(false);
      setDraftHostPath('');
      setDraftName('');
      setDraftReadOnly(false);
      setPickedNative(false);
      setStatusNotice(msg);
      announce(msg, { politeness: 'polite' });
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleMode = async (folder: LinkedHostFolder, nextMode: string) => {
    const nextReadOnly = nextMode === 'ro';
    if (isBusy || Boolean(folder.readOnly) === nextReadOnly) return;

    setBusyKey(`toggle:${folder.id}`);
    setError(null);
    setStatusNotice(t('settings.sharedFolders.syncing'));
    try {
      const res = await updateLinkedFolder(folder.id, { readOnly: nextReadOnly });
      if (!res.ok) {
        const msg = res.error ?? t('settings.sharedFolders.updateError');
        setError(msg);
        setStatusNotice(null);
        announce(msg, { politeness: 'assertive' });
        return;
      }

      if (res.linkedFolders) {
        setFolders(res.linkedFolders);
      } else {
        setFolders((prev) =>
          prev.map((item) =>
            item.id === folder.id
              ? { ...item, ...(nextReadOnly ? { readOnly: true } : { readOnly: undefined }) }
              : item,
          ),
        );
      }

      const modeLabel = nextReadOnly
        ? t('settings.sharedFolders.readOnly')
        : t('settings.sharedFolders.readWrite');
      const msg = res.reloaded
        ? t('settings.sharedFolders.updatedSynced', { name: folder.name, mode: modeLabel })
        : t('settings.sharedFolders.updatedStatus', { name: folder.name, mode: modeLabel });

      setStatusNotice(msg);
      announce(msg, { politeness: 'polite' });
    } finally {
      setBusyKey(null);
    }
  };

  const handleUnmount = async (folder: LinkedHostFolder) => {
    if (isBusy) return;

    setBusyKey(`unmount:${folder.id}`);
    setError(null);
    setStatusNotice(t('settings.sharedFolders.syncing'));
    try {
      const res = await removeLinkedFolder(folder.id);
      if (!res.ok) {
        const msg = res.error ?? t('settings.sharedFolders.unmountError');
        setError(msg);
        setStatusNotice(null);
        announce(msg, { politeness: 'assertive' });
        return;
      }

      if (res.linkedFolders) {
        setFolders(res.linkedFolders);
      } else {
        setFolders((prev) => prev.filter((item) => item.id !== folder.id));
      }

      const msg = res.reloaded
        ? t('settings.sharedFolders.unmountedSynced', { name: folder.name })
        : t('settings.sharedFolders.unmountedStatus', { name: folder.name });

      setStatusNotice(msg);
      announce(msg, { politeness: 'polite' });
    } finally {
      setBusyKey(null);
    }
  };

  const modeOptions = [
    { value: 'rw', label: t('settings.sharedFolders.readWrite') },
    { value: 'ro', label: t('settings.sharedFolders.readOnly') },
  ];

  return (
    <div className="hi0-macset__shared" data-setting-section="shared-folders">
      <div className="hi0-macset__shared-header">
        <h4 className="hi0-macset__section-label hi0-macset__shared-heading">
          {t('settings.sharedFolders.title')}
        </h4>
        <Button
          size="sm"
          variant="primary"
          disabled={isBusy}
          onClick={() => void handleAddClick()}
          data-shared-folders-add="true"
        >
          <Plus size={14} aria-hidden="true" />
          {t('settings.sharedFolders.addFolder')}
        </Button>
      </div>

      <div className="hi0-macset__group">
        {addFormOpen ? (
          <form className="hi0-macset__shared-form" onSubmit={(e) => void handleMountSubmit(e)}>
            {pickedNative ? (
              <div className="hi0-macset__shared-picked">
                <div className="hi0-macset__row-text">
                  <span className="hi0-macset__row-title">
                    {t('settings.sharedFolders.hostPathLabel')}
                  </span>
                  <span
                    className="hi0-macset__row-sub hi0-macset__mono hi0-macset__workspace-path"
                    title={draftHostPath}
                  >
                    {draftHostPath}
                  </span>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={isBusy}
                  onClick={() => void handleRepickNative()}
                >
                  {t('settings.sharedFolders.changePickedFolder')}
                </Button>
              </div>
            ) : (
              <Input
                label={t('settings.sharedFolders.hostPathLabel')}
                placeholder={t('settings.sharedFolders.hostPathPlaceholder')}
                value={draftHostPath}
                disabled={isBusy}
                onChange={(e) => {
                  setDraftHostPath(e.target.value);
                  if (error) setError(null);
                }}
              />
            )}

            <div className="hi0-macset__shared-form-grid">
              <Input
                label={t('settings.sharedFolders.mountNameLabel')}
                placeholder={t('settings.sharedFolders.mountNamePlaceholder')}
                value={draftName}
                disabled={isBusy}
                onChange={(e) => setDraftName(e.target.value)}
              />
              <div className="hi0-macset__shared-mode-field">
                <span className="hi0-macset__shared-field-label">
                  {t('settings.sharedFolders.accessModeLabel')}
                </span>
                <SegmentedControl
                  label={t('settings.sharedFolders.accessModeLabel')}
                  value={draftReadOnly ? 'ro' : 'rw'}
                  disabled={isBusy}
                  options={modeOptions}
                  onValueChange={(next) => setDraftReadOnly(next === 'ro')}
                />
              </div>
            </div>

            <div className="hi0-macset__shared-form-actions">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={isBusy}
                onClick={handleCancelAdd}
              >
                {t('common.cancel')}
              </Button>
              <Button type="submit" size="sm" variant="primary" disabled={isBusy}>
                {busyKey === 'add'
                  ? t('settings.sharedFolders.mounting')
                  : t('settings.sharedFolders.mountAction')}
              </Button>
            </div>
          </form>
        ) : null}

        {loading && folders.length === 0 ? (
          <div className="hi0-macset__row hi0-macset__shared-empty">
            <span className="hi0-macset__row-sub">{t('settings.sharedFolders.loading')}</span>
          </div>
        ) : folders.length === 0 ? (
          <div className="hi0-macset__row hi0-macset__shared-empty">
            <span className="hi0-macset__row-sub">{t('settings.sharedFolders.empty')}</span>
          </div>
        ) : (
          folders.map((folder) => {
            const guestPath = `/projects/${folder.mountName}`;
            const pathMapping = `${folder.hostPath} → ${guestPath}`;
            const isRowSyncing =
              busyKey === `toggle:${folder.id}` || busyKey === `unmount:${folder.id}`;
            const originLabel =
              !folder.addedBy || folder.addedBy === 'user'
                ? t('settings.sharedFolders.addedByUser')
                : t('settings.sharedFolders.addedByOrigin', { origin: folder.addedBy });

            return (
              <div
                key={folder.id}
                className="hi0-macset__row hi0-macset__shared-row"
                data-shared-folder-id={folder.id}
              >
                <div className="hi0-macset__row-text">
                  <span className="hi0-macset__shared-name-line">
                    <FolderInput
                      size={15}
                      className="hi0-macset__shared-icon"
                      aria-hidden="true"
                    />
                    <span className="hi0-macset__row-title">{folder.name}</span>
                    {isRowSyncing ? (
                      <LoaderCircle
                        size={13}
                        className="hi0-macset__shared-spinner"
                        aria-hidden="true"
                      />
                    ) : null}
                  </span>
                  <span
                    className="hi0-macset__row-sub hi0-macset__mono hi0-macset__workspace-path"
                    title={pathMapping}
                  >
                    {pathMapping}
                  </span>
                  <span className="hi0-macset__shared-origin">{originLabel}</span>
                </div>

                <div className="hi0-macset__row-right hi0-macset__shared-actions">
                  <SegmentedControl
                    label={t('settings.sharedFolders.permissionsAria', { name: folder.name })}
                    value={folder.readOnly ? 'ro' : 'rw'}
                    disabled={isBusy}
                    options={modeOptions}
                    onValueChange={(next) => void handleToggleMode(folder, next)}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    className="hi0-macset__shared-unmount"
                    disabled={isBusy}
                    onClick={() => void handleUnmount(folder)}
                  >
                    {busyKey === `unmount:${folder.id}`
                      ? t('settings.sharedFolders.unmounting')
                      : t('settings.sharedFolders.unmount')}
                  </Button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {error ? (
        <p className="hi0-macset__row-error hi0-macset__shared-feedback" role="alert">
          {error}
        </p>
      ) : null}

      {statusNotice ? (
        <p className="hi0-macset__shared-status hi0-macset__shared-feedback" role="status">
          {isBusy ? (
            <LoaderCircle size={13} className="hi0-macset__shared-spinner" aria-hidden="true" />
          ) : null}
          <span>{statusNotice}</span>
        </p>
      ) : null}

      <p className="hi0-macset__shared-hint">{t('settings.sharedFolders.footerHint')}</p>
    </div>
  );
}
