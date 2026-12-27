import { lazy, memo, Suspense } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { ModalSuspenseFallback } from '../components/ModalSuspenseFallback';
import type { QuickLookOriginRect } from '../components/SpaceQuickLookOverlay';
import type { LiveWorkspaceOutput } from '../types/activity';
import { ChromeButton } from '../ui';
import type { LinkedTaskDesktopCardInfo } from './ManagedSessionDetailView';
import type {
  ManagedInputMode,
  ManagedSessionBudget,
  ManagedSessionDetail,
  ManagedSessionSummary,
  ManagedStreamingTurnState,
} from './types';
import type { ManagedPromptImageAttachment } from './useManagedAgent';
import './right-companion-drawer.css';

const ManagedSessionDetailView = lazy(() =>
  import('./ManagedSessionDetailView').then((mod) => ({
    default: mod.ManagedSessionDetailView,
  })),
);

export interface RightCompanionDrawerProps {
  visible: boolean;
  open: boolean;
  hideHandle?: boolean;
  shellEdge?: 'left' | 'right';
  contextLabel: string;
  activeDesktopId?: 'home' | string;
  activeContextRunning?: boolean;
  focusInputSeq?: number;
  prefillDraft?: { text: string; seq: number } | null;
  configured: boolean;
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  streaming: ManagedStreamingTurnState | null;
  linkedDesktopsById?: ReadonlyMap<string, LinkedTaskDesktopCardInfo>;
  runningUnlinkedDesktops?: readonly LinkedTaskDesktopCardInfo[];
  taskOutputs?: readonly LiveWorkspaceOutput[];
  outputsByRel?: ReadonlyMap<string, LiveWorkspaceOutput>;
  sending?: boolean;
  lastError?: string | null;
  onOpenChange: (open: boolean) => void;
  onOpenLinkedDesktop?: (sessionId: string) => void;
  onOpenLinkedArtifact?: (
    artifactId: string,
    meta?: { title?: string; previewUrl?: string | null },
  ) => void;
  onCancelLinkedSession?: (sessionId: string) => void;
  onCreateSession: () => void | Promise<unknown>;
  onDeleteSession: (sessionId: string) => void | Promise<unknown>;
  onOpenOutput?: (
    path: string,
    siblings?: LiveWorkspaceOutput[],
    originRect?: QuickLookOriginRect | null,
  ) => void;
  onSendPrompt: (
    text: string,
    mode?: ManagedInputMode,
    sessionId?: string | null,
    images?: readonly ManagedPromptImageAttachment[],
  ) => void | Promise<unknown>;
  onSteer: (text: string, sessionId?: string | null) => void | Promise<unknown>;
  onCancel: (sessionId?: string | null) => void | Promise<unknown>;
  onAnswerQuestion: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
    sessionId?: string | null,
  ) => void | Promise<unknown>;
  onUpdateBudget?: (
    sessionId: string,
    budget: ManagedSessionBudget | null,
  ) => void | Promise<unknown>;
  onOpenAgentSettings?: () => void;
}

/**
 * Single Persistent IM Conversation Venue for Hi0.
 * Voice (bottom Spirit Orb) = face-to-face conversation;
 * This Right IM Sheet = the single persistent text messaging venue sharing the exact same long-lived session.
 */
export const RightCompanionDrawer = memo(function RightCompanionDrawer({
  visible,
  open,
  hideHandle = false,
  shellEdge = 'left',
  contextLabel,
  activeDesktopId = 'home',
  activeContextRunning = false,
  focusInputSeq = 0,
  prefillDraft = null,
  configured,
  session,
  streaming,
  linkedDesktopsById,
  runningUnlinkedDesktops,
  taskOutputs,
  outputsByRel,
  sending,
  lastError,
  onOpenChange,
  onOpenLinkedDesktop,
  onOpenLinkedArtifact,
  onCancelLinkedSession,
  onCreateSession,
  onDeleteSession,
  onOpenOutput,
  onSendPrompt,
  onSteer,
  onCancel,
  onAnswerQuestion,
  onUpdateBudget,
  onOpenAgentSettings,
}: RightCompanionDrawerProps) {
  const { t } = useI18n();

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, () => {
    onOpenChange(false);
    return true;
  });

  if (!visible) return null;

  // Dock IM sheet on the opposite screen edge from the M3 rail so they never collide.
  const dockSide = shellEdge === 'right' ? 'left' : 'right';

  return (
    <>
      {!open && !hideHandle ? (
        <ChromeButton
          className="hi0-companion-handle"
          data-companion-handle="true"
          aria-label={t('companionDrawer.handleAria' as never)}
          aria-expanded={false}
          onClick={() => onOpenChange(true)}
        >
          <span className="hi0-companion-handle__pill" aria-hidden="true" />
        </ChromeButton>
      ) : null}

      <aside
        className="hi0-companion-sheet"
        data-companion-drawer="true"
        data-open={open ? 'true' : 'false'}
        data-dock-side={dockSide}
        aria-label={t('companionDrawer.aria' as never)}
        aria-hidden={!open}
      >
        <header className="hi0-companion-sheet__header">
          <div className="hi0-companion-sheet__identity">
            <span className="hi0-companion-sheet__brand">Hi0</span>
            <span className="hi0-companion-sheet__sep" aria-hidden="true">
              ·
            </span>
            <span
              className="hi0-companion-sheet__context-chip"
              data-running={activeContextRunning ? 'true' : undefined}
              title={contextLabel}
            >
              {activeContextRunning ? (
                <span className="hi0-companion-sheet__context-dot" aria-hidden="true" />
              ) : null}
              <span className="hi0-companion-sheet__context">{contextLabel}</span>
            </span>
          </div>
          <ChromeButton
            className="hi0-companion-sheet__close"
            aria-label={t('companionDrawer.closeAria' as never)}
            onClick={() => onOpenChange(false)}
          >
            <X size={16} strokeWidth={2} aria-hidden="true" />
          </ChromeButton>
        </header>

        {open ? (
          <div className="hi0-companion-sheet__body">
            <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
              <ManagedSessionDetailView
                configured={configured}
                session={session}
                streaming={streaming}
                activeDesktopId={activeDesktopId}
                linkedDesktopsById={linkedDesktopsById}
                runningUnlinkedDesktops={runningUnlinkedDesktops}
                focusInputSeq={focusInputSeq}
                prefillDraft={prefillDraft}
                taskOutputs={taskOutputs}
                outputsByRel={outputsByRel}
                sending={sending}
                lastError={lastError}
                compactCompanion
                onOpenLinkedDesktop={onOpenLinkedDesktop}
                onOpenLinkedArtifact={onOpenLinkedArtifact}
                onCancelLinkedSession={onCancelLinkedSession}
                onCreateSession={onCreateSession}
                onDeleteSession={onDeleteSession}
                onOpenOutput={onOpenOutput}
                onSendPrompt={onSendPrompt}
                onSteer={onSteer}
                onCancel={onCancel}
                onAnswerQuestion={onAnswerQuestion}
                onUpdateBudget={onUpdateBudget}
                onOpenAgentSettings={onOpenAgentSettings}
              />
            </Suspense>
          </div>
        ) : null}
      </aside>
    </>
  );
});
