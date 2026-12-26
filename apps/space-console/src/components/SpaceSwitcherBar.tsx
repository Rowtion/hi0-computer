import { ChevronDown, Settings2 } from 'lucide-react';
import { useState } from 'react';
import { Button, ChromeButton, Dialog, DialogContent, DropdownMenu } from '../ui';
import { useI18n } from '../i18n';
import {
  startActiveSpace,
  stopActiveSpace,
  switchSpaceProfile,
  type SpaceProfile,
} from '../settings/space-types';
import { setHubSpacesState } from '../stores/hub-status-store';
import './space-switcher.css';

export interface SpaceSwitcherBarProps {
  activeSpaceId: string;
  activeSpace: SpaceProfile | null;
  spaces: readonly SpaceProfile[];
  vmRunning: boolean;
  busyActivity?: boolean;
  macosShell?: boolean;
  onOpenManageSpaces: () => void;
  onSpaceChanged: () => Promise<void> | void;
  onNotifySuccess?: (title: string) => void;
  onNotifyError?: (title: string, detail?: string) => void;
}

export function SpaceSwitcherBar({
  activeSpaceId,
  activeSpace,
  spaces,
  vmRunning,
  busyActivity = false,
  macosShell = false,
  onOpenManageSpaces,
  onSpaceChanged,
  onNotifySuccess,
  onNotifyError,
}: SpaceSwitcherBarProps) {
  const { t } = useI18n();
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [confirmRequest, setConfirmRequest] = useState<
    | { kind: 'switch'; space: SpaceProfile }
    | { kind: 'stop' }
    | null
  >(null);

  const effectiveActive =
    activeSpace ??
    spaces.find((s) => s.id === activeSpaceId) ??
    spaces[0] ??
    null;

  const activeName = effectiveActive?.name || 'Default';
  const pillText = vmRunning
    ? t('spaceSwitcher.activePill', { name: activeName })
    : t('spaceSwitcher.stoppedPill', { name: activeName });

  async function executeSwitch(target: SpaceProfile, force = false) {
    if (pendingAction) return;
    if (!force && busyActivity) {
      setConfirmRequest({ kind: 'switch', space: target });
      return;
    }
    setPendingAction(t('spaceSwitcher.switchingBanner', { name: target.name }));
    try {
      const res = await switchSpaceProfile(target.id, { force });
      if (!res.ok) {
        if (res.code === 'SPACE_BUSY' && !force) {
          setConfirmRequest({ kind: 'switch', space: target });
          return;
        }
        onNotifyError?.(t('spaceSwitcher.actionFailed'), res.error);
        return;
      }
      setHubSpacesState({
        activeSpaceId: res.activeSpaceId,
        activeSpace: res.activeSpace,
        spaces: res.spaces,
      });
      await onSpaceChanged();
      onNotifySuccess?.(t('spaceSwitcher.switchSuccess', { name: target.name }));
    } finally {
      setPendingAction(null);
    }
  }

  async function executeStop(force = false) {
    if (pendingAction) return;
    if (!force && busyActivity) {
      setConfirmRequest({ kind: 'stop' });
      return;
    }
    setPendingAction(t('spaceSwitcher.stoppingBanner', { name: activeName }));
    try {
      const res = await stopActiveSpace({ force });
      if (!res.ok) {
        if (res.code === 'SPACE_BUSY' && !force) {
          setConfirmRequest({ kind: 'stop' });
          return;
        }
        onNotifyError?.(t('spaceSwitcher.actionFailed'), res.error);
        return;
      }
      await onSpaceChanged();
      onNotifySuccess?.(t('spaceSwitcher.stopSuccess'));
    } finally {
      setPendingAction(null);
    }
  }

  async function executeStart() {
    if (pendingAction) return;
    setPendingAction(t('spaceSwitcher.startingBanner', { name: activeName }));
    try {
      const res = await startActiveSpace();
      if (!res.ok) {
        onNotifyError?.(t('spaceSwitcher.actionFailed'), res.error);
        return;
      }
      await onSpaceChanged();
      onNotifySuccess?.(t('spaceSwitcher.startSuccess', { name: activeName }));
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <>
      <div
        className={`hi0-space-bar${macosShell ? ' hi0-space-bar--macos' : ''}`}
        data-testid="space-switcher-bar"
      >
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <ChromeButton
              className="hi0-space-bar__pill"
              disabled={Boolean(pendingAction)}
              aria-label={pillText}
              data-testid="space-switcher-trigger"
            >
              <span
                className={`hi0-space-bar__dot${vmRunning ? ' hi0-space-bar__dot--active' : ''}`}
                aria-hidden="true"
              />
              <span className="hi0-space-bar__label">{pillText}</span>
              <ChevronDown size={14} aria-hidden="true" />
            </ChromeButton>
          </DropdownMenu.Trigger>

          <DropdownMenu.Portal>
            <DropdownMenu.Content
              className="hi0-space-menu"
              sideOffset={6}
              align="start"
            >
              <div className="hi0-space-menu__heading">
                {t('spaceSwitcher.menuHeading')}
              </div>
              {(spaces.length > 0
                ? spaces
                : effectiveActive
                  ? [effectiveActive]
                  : []
              ).map((space) => {
                const isActive = space.id === activeSpaceId;
                const isRunningHere = isActive && vmRunning;
                return (
                  <DropdownMenu.Item
                    key={space.id}
                    className="hi0-space-menu__item"
                    onSelect={() => {
                      if (!isActive) {
                        void executeSwitch(space, false);
                      } else if (!vmRunning) {
                        void executeStart();
                      }
                    }}
                  >
                    <span className="hi0-space-menu__item-left">
                      <span
                        className={`hi0-space-bar__dot${isRunningHere ? ' hi0-space-bar__dot--active' : ''}`}
                        aria-hidden="true"
                      />
                      <span className="hi0-space-menu__item-name">{space.name}</span>
                    </span>
                    <span
                      className={`hi0-space-menu__status${isRunningHere ? ' hi0-space-menu__status--active' : ''}`}
                    >
                      {isRunningHere
                        ? t('spaceSwitcher.statusActive')
                        : t('spaceSwitcher.statusStopped')}
                    </span>
                  </DropdownMenu.Item>
                );
              })}

              <DropdownMenu.Separator className="hi0-space-menu__sep" />

              <DropdownMenu.Item
                className="hi0-space-menu__item"
                onSelect={() => onOpenManageSpaces()}
              >
                <span className="hi0-space-menu__item-left">
                  <Settings2 size={14} aria-hidden="true" />
                  <span>{t('spaceSwitcher.manageSpaces')}</span>
                </span>
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>

        <ChromeButton
          className="hi0-space-bar__action"
          disabled={Boolean(pendingAction)}
          data-testid="space-power-btn"
          onClick={() => {
            if (vmRunning) {
              void executeStop(false);
            } else {
              void executeStart();
            }
          }}
        >
          {vmRunning ? t('spaceSwitcher.stopSpace') : t('spaceSwitcher.startSpace')}
        </ChromeButton>

        {pendingAction ? (
          <div className="hi0-space-bar__banner" role="status" aria-live="polite">
            {pendingAction}
          </div>
        ) : null}
      </div>

      <Dialog
        open={Boolean(confirmRequest)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConfirmRequest(null);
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
                onClick={() => setConfirmRequest(null)}
              >
                {t('settings.spaces.cancel')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                onClick={() => {
                  const req = confirmRequest;
                  setConfirmRequest(null);
                  if (!req) return;
                  if (req.kind === 'switch') {
                    void executeSwitch(req.space, true);
                  } else {
                    void executeStop(true);
                  }
                }}
              >
                {t('settings.spaces.busyConfirmProceed')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
