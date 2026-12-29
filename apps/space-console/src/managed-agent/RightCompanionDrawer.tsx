import { memo, useEffect, useLayoutEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { ChromeButton, InertLayer } from '../ui';
import { Hi0ImPanel, type Hi0ImLinkedArtifactInfo } from './Hi0ImPanel';
import type {
  ManagedInputMode,
  ManagedSessionDetail,
  ManagedSessionSummary,
  ManagedStreamingTurnState,
} from './types';
import {
  useManagedSessionStreaming,
  type ManagedPromptImageAttachment,
} from './useManagedAgent';
import './right-companion-drawer.css';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface RightCompanionDrawerProps {
  visible: boolean;
  open: boolean;
  hideHandle?: boolean;
  shellEdge?: 'left' | 'right';
  focusInputSeq?: number;
  prefillDraft?: { text: string; seq: number } | null;
  configured: boolean;
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  /** Optional streaming override (used by unit tests); when omitted, subscribes locally so root `App` stays 0Hz during token streaming. */
  streaming?: ManagedStreamingTurnState | null;
  artifactsBySessionId?: ReadonlyMap<string, Hi0ImLinkedArtifactInfo>;
  sending?: boolean;
  lastError?: string | null;
  onDismissError?: () => void;
  onOpenChange: (open: boolean) => void;
  onOpenLinkedArtifact?: (
    artifactId: string,
    meta?: { title?: string; previewUrl?: string | null },
  ) => void;
  onSendPrompt: (
    text: string,
    mode?: ManagedInputMode,
    sessionId?: string | null,
    images?: readonly ManagedPromptImageAttachment[],
  ) => void | Promise<unknown>;
  onCancel: (sessionId?: string | null) => void | Promise<unknown>;
  onEditMessage?: (
    sessionId: string,
    messageId: string,
    text: string,
  ) => void | Promise<unknown>;
  onRegenerateMessage?: (
    sessionId: string,
    messageId: string,
  ) => void | Promise<unknown>;
  onSwitchBranch?: (
    sessionId: string,
    messageId: string,
  ) => void | Promise<unknown>;
  onAnswerQuestion: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
    sessionId?: string | null,
  ) => void | Promise<unknown>;
  onOpenAgentSettings?: () => void;
}

/**
 * Single Persistent Borderless Right IM Drawer for Hi0.
 * Voice (bottom Spirit Orb) = face-to-face conversation;
 * This Cloud × Abyss + M3 Gemini matte Right IM Sheet = the single persistent text messaging venue sharing
 * the exact same long-lived session (100% decoupled from ManagedSessionDetailView).
 */
export const RightCompanionDrawer = memo(function RightCompanionDrawer({
  visible,
  open,
  hideHandle = false,
  shellEdge = 'left',
  focusInputSeq = 0,
  prefillDraft = null,
  configured,
  session,
  streaming,
  artifactsBySessionId,
  sending,
  lastError,
  onDismissError,
  onOpenChange,
  onOpenLinkedArtifact,
  onSendPrompt,
  onCancel,
  onEditMessage,
  onRegenerateMessage,
  onSwitchBranch,
  onAnswerQuestion,
  onOpenAgentSettings,
}: RightCompanionDrawerProps) {
  const { t } = useI18n();
  const handleRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(open);

  useIsomorphicLayoutEffect(() => {
    if (open && !wasOpenRef.current && typeof document !== 'undefined') {
      const active = document.activeElement;
      previousFocusRef.current =
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement
          ? active
          : null;
    }
    wasOpenRef.current = open;
  }, [open]);
  const liveStreaming = useManagedSessionStreaming(
    open && streaming === undefined ? (session?.id ?? null) : null,
  );
  const effectiveStreaming = streaming !== undefined ? streaming : liveStreaming;

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, () => {
    onOpenChange(false);
    return true;
  });

  if (!visible) return null;

  const dockSide = shellEdge === 'right' ? 'left' : 'right';

  return (
    <>
      {!open && !hideHandle ? (
        <ChromeButton
          ref={handleRef}
          className="hi0-companion-handle"
          data-companion-handle="true"
          aria-label={t('companionDrawer.handleAria' as never)}
          aria-expanded={false}
          onClick={() => onOpenChange(true)}
        >
          <span className="hi0-companion-handle__pill" aria-hidden="true" />
        </ChromeButton>
      ) : null}

      <InertLayer
        as="aside"
        active={!open}
        fallbackFocusRef={hideHandle ? previousFocusRef : handleRef}
        className="hi0-companion-sheet"
        data-companion-drawer="true"
        data-open={open ? 'true' : 'false'}
        data-dock-side={dockSide}
        aria-label={t('companionDrawer.aria' as never)}
      >
        <ChromeButton
          className="hi0-companion-sheet__close"
          aria-label={t('companionDrawer.closeAria' as never)}
          onClick={() => onOpenChange(false)}
        >
          <X size={15} strokeWidth={2} aria-hidden="true" />
        </ChromeButton>

        <Hi0ImPanel
          configured={configured}
          session={session}
          streaming={open ? effectiveStreaming : null}
          artifactsBySessionId={artifactsBySessionId}
          focusInputSeq={focusInputSeq}
          prefillDraft={prefillDraft}
          sending={sending}
          lastError={lastError}
          onDismissError={onDismissError}
          onOpenArtifact={onOpenLinkedArtifact}
          onSendPrompt={onSendPrompt}
          onCancel={onCancel}
          onEditMessage={onEditMessage}
          onRegenerateMessage={onRegenerateMessage}
          onSwitchBranch={onSwitchBranch}
          onAnswerQuestion={onAnswerQuestion}
          onOpenAgentSettings={onOpenAgentSettings}
        />
      </InertLayer>
    </>
  );
});
