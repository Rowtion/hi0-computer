import type { TakeoverCredentialSaveOfferDto, WaitingOnYouDecisionCardDto } from '@hi0/protocol';
import { ArrowUp, ChevronDown, ChevronUp, Eye, EyeOff, Keyboard, Upload } from 'lucide-react';
import type { FormEvent, RefObject } from 'react';
import { useI18n } from '../i18n';
import { ChromeButton, IconButton, Input } from '../ui';
import {
  FusionDecisionCapsule,
  type FusionBudgetCheckpoint,
  type FusionDecisionCapsuleInput,
} from './FusionDecisionCapsule';
import type { FusionArtifactArrival } from './useFusionControlEvents';

interface FusionDynamicIslandProps {
  rendered: boolean;
  exiting: boolean;
  alertTone: 'warning' | 'danger' | null;
  dropTargetActive: boolean;
  dropHoverActive: boolean;
  composerOpen: boolean;
  draftText: string;
  inputRef: RefObject<HTMLInputElement | null>;
  hasDecisionCapsule: boolean;
  decisionCapsuleInput: FusionDecisionCapsuleInput;
  liveVoiceActive: boolean;
  browserHasActiveTab: boolean;
  activeTaskCount: number;
  tasksPopoverOpen: boolean;
  islandTitle: string;
  agentActivity: string | null;
  viewportOpen: boolean;
  onDraftChange: (value: string) => void;
  onSubmitQuickPrompt: (ev: FormEvent) => void;
  onOpenComposer: () => void;
  onCloseComposer: () => void;
  onToggleTasksPopover: () => void;
  onToggleViewport: () => void;
  onRespondBudgetCheckpoint: (checkpoint: FusionBudgetCheckpoint, action: 'continue' | 'stop') => void;
  onRespondDecisionCard: (card: WaitingOnYouDecisionCardDto, action: 'approve' | 'deny') => void;
  onOpenTakeoverView: () => void;
  onRespondVaultSaveOffer: (offer: TakeoverCredentialSaveOfferDto, action: 'save' | 'dismiss') => void;
  onDismissDropError: () => void;
  onOpenArtifact: (artifact: FusionArtifactArrival) => void;
  onDismissArtifact: () => void;
}

/**
 * Whisper-quiet Dynamic Island pill docked beside the corner Spirit Orb.
 * Shows only contextual controls:
 * - Voice active: calm status + single Type (Keyboard) button
 * - Tasks running: crisp task label (or multi-task trigger) + Eye button ONLY when browser tab is active
 * - Composer open: inline pill input (IME-safe Enter, Esc closes)
 * - Decision / Drop / Done beats: clear human-readable controls
 */
export function FusionDynamicIsland({
  rendered,
  exiting,
  alertTone,
  dropTargetActive,
  dropHoverActive,
  composerOpen,
  draftText,
  inputRef,
  hasDecisionCapsule,
  decisionCapsuleInput,
  liveVoiceActive,
  browserHasActiveTab,
  activeTaskCount,
  tasksPopoverOpen,
  islandTitle,
  agentActivity,
  viewportOpen,
  onDraftChange,
  onSubmitQuickPrompt,
  onOpenComposer,
  onCloseComposer,
  onToggleTasksPopover,
  onToggleViewport,
  onRespondBudgetCheckpoint,
  onRespondDecisionCard,
  onOpenTakeoverView,
  onRespondVaultSaveOffer,
  onDismissDropError,
  onOpenArtifact,
  onDismissArtifact,
}: FusionDynamicIslandProps) {
  const { t } = useI18n();
  if (!rendered) return null;

  const viewportLabel = viewportOpen ? t('fusion.orb.collapseViewport') : t('fusion.orb.viewLive');

  return (
    <div
      className="hi0-fusion-island"
      data-tone={alertTone ?? 'normal'}
      data-drop-target={dropTargetActive ? 'true' : 'false'}
      data-drop-hover={dropHoverActive ? 'true' : 'false'}
      data-exiting={exiting ? 'true' : 'false'}
      data-testid="fusion-dynamic-island"
    >
      {dropTargetActive ? (
        <div className="hi0-fusion-drop-banner" data-testid="fusion-drop-banner">
          <span className="hi0-fusion-drop-banner__icon" aria-hidden="true">
            <Upload size={14} />
          </span>
          <span className="hi0-fusion-island__text">
            <span className="hi0-fusion-island__label">
              {dropHoverActive ? t('fusion.orb.dropHint') : t('fusion.orb.systemDragHint')}
            </span>
          </span>
        </div>
      ) : composerOpen ? (
        <form className="hi0-fusion-composer-form" onSubmit={onSubmitQuickPrompt}>
          <Input
            ref={inputRef}
            label={t('fusion.orb.quickPromptPlaceholder')}
            hideLabel
            className="hi0-fusion-composer-input"
            value={draftText}
            onChange={(ev) => onDraftChange(ev.target.value)}
            placeholder={t('fusion.orb.quickPromptPlaceholder')}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' && (ev.nativeEvent.isComposing || ev.keyCode === 229)) {
                ev.preventDefault();
                return;
              }
              if (ev.key === 'Escape') {
                ev.preventDefault();
                onCloseComposer();
              }
            }}
          />
          <IconButton
            size="sm"
            variant="primary"
            aria-label={t('fusion.orb.quickPromptSend')}
            title={t('fusion.orb.quickPromptSend')}
            type="submit"
            disabled={!draftText.trim()}
          >
            <ArrowUp size={13} aria-hidden="true" />
          </IconButton>
        </form>
      ) : hasDecisionCapsule ? (
        <FusionDecisionCapsule
          {...decisionCapsuleInput}
          onRespondBudgetCheckpoint={onRespondBudgetCheckpoint}
          onRespondDecisionCard={onRespondDecisionCard}
          onOpenTakeoverView={onOpenTakeoverView}
          onRespondVaultSaveOffer={onRespondVaultSaveOffer}
          onDismissDropError={onDismissDropError}
          onOpenArtifact={onOpenArtifact}
          onDismissArtifact={onDismissArtifact}
        />
      ) : (
        <>
          {activeTaskCount >= 1 ? (
            <ChromeButton
              className="hi0-fusion-island__task-trigger"
              aria-expanded={tasksPopoverOpen}
              title={t('fusion.tasks.togglePopover')}
              data-testid="fusion-task-pill-trigger"
              onClick={onToggleTasksPopover}
            >
              <span className="hi0-fusion-island__text">
                <span className="hi0-fusion-island__label">{islandTitle}</span>
                {agentActivity && agentActivity !== islandTitle ? (
                  <span className="hi0-fusion-island__sub">{agentActivity}</span>
                ) : null}
              </span>
              <span className="hi0-fusion-island__chevron" aria-hidden="true">
                {tasksPopoverOpen ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
              </span>
            </ChromeButton>
          ) : (
            <div className="hi0-fusion-island__text">
              <span className="hi0-fusion-island__label">{islandTitle}</span>
              {agentActivity && agentActivity !== islandTitle ? (
                <span className="hi0-fusion-island__sub">{agentActivity}</span>
              ) : null}
            </div>
          )}

          {liveVoiceActive ? (
            <div className="hi0-fusion-island__actions">
              <IconButton
                size="sm"
                variant="ghost"
                aria-label={t('fusion.orb.typeInstead')}
                title={t('fusion.orb.typeInstead')}
                data-testid="fusion-island-type-btn"
                onClick={onOpenComposer}
              >
                <Keyboard size={13} aria-hidden="true" />
              </IconButton>
            </div>
          ) : browserHasActiveTab ? (
            <div className="hi0-fusion-island__actions">
              <IconButton
                size="sm"
                variant="ghost"
                aria-label={viewportLabel}
                title={viewportLabel}
                data-testid="fusion-island-viewport-btn"
                onClick={onToggleViewport}
              >
                {viewportOpen ? (
                  <EyeOff size={13} aria-hidden="true" />
                ) : (
                  <Eye size={13} aria-hidden="true" />
                )}
              </IconButton>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
