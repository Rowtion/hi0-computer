import { memo, useEffect, useLayoutEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { ChromeButton, useInertSubtree } from '../ui';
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
  onOpenChange,
  onOpenLinkedArtifact,
  onSendPrompt,
  onCancel,
  onAnswerQuestion,
  onOpenAgentSettings,
}: RightCompanionDrawerProps) {
  const { t } = useI18n();
  const sheetRef = useRef<HTMLElement | null>(null);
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

  useInertSubtree(sheetRef, !open, { fallbackFocusRef: previousFocusRef });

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
  const isSsr = typeof window === 'undefined' || typeof document === 'undefined';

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
        ref={sheetRef}
        className="hi0-companion-sheet"
        data-companion-drawer="true"
        data-open={open ? 'true' : 'false'}
        data-dock-side={dockSide}
        aria-label={t('companionDrawer.aria' as never)}
        aria-hidden={!open}
        inert={isSsr && !open ? true : undefined}
      >
        <ChromeButton
          className="hi0-companion-sheet__close"
          aria-label={t('companionDrawer.closeAria' as never)}
          onClick={() => onOpenChange(false)}
        >
          <X size={15} strokeWidth={2} aria-hidden="true" />
        </ChromeButton>

        {open ? (
          <Hi0ImPanel
            configured={configured}
            session={session}
            streaming={effectiveStreaming}
            artifactsBySessionId={artifactsBySessionId}
            focusInputSeq={focusInputSeq}
            prefillDraft={prefillDraft}
            sending={sending}
            lastError={lastError}
            onOpenArtifact={onOpenLinkedArtifact}
            onSendPrompt={onSendPrompt}
            onCancel={onCancel}
            onAnswerQuestion={onAnswerQuestion}
            onOpenAgentSettings={onOpenAgentSettings}
          />
        ) : null}
      </aside>
    </>
  );
});
