import './managed-stage.css';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  ArrowUp,
  ChevronUp,
  ExternalLink,
  ImagePlus,
  Minus,
  Plus,
  Settings,
  Square,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { AgentAvatar } from './AgentAvatar';
import { ManagedMarkdown } from './ManagedMarkdown';
import { ManagedQuestionCard } from './ManagedQuestionCard';
import {
  DEFAULT_ORB_STYLE,
  normalizeClientOrbStyle,
  perceivedLuma,
  type AgentOrbStyle,
} from './orb-style';
import type {
  ManagedInputMode,
  ManagedSessionDetail,
  ManagedSessionSummary,
  ManagedStreamingTurnState,
  ManagedToolTrace,
} from './types';
import type { ManagedPromptImageAttachment } from './useManagedAgent';
import { ZeroSpiritOrb } from './ZeroSpiritOrb';

export type SpiritOrbStage = 'orb' | 'capsule' | 'panel';

export type SpiritOrbAnchor =
  | 'bottom-center'
  | 'bottom-left'
  | 'bottom-right'
  | 'top-left'
  | 'top-right';

const ANCHOR_STORAGE_KEY = 'hi0.spiritOrb.anchor';

const MORPH_SPRING = {
  type: 'spring' as const,
  stiffness: 250,
  damping: 27,
  mass: 0.85,
};

function readPersistedAnchor(): SpiritOrbAnchor {
  try {
    if (typeof localStorage === 'undefined') return 'bottom-center';
    const raw = localStorage.getItem(ANCHOR_STORAGE_KEY);
    if (
      raw === 'bottom-center' ||
      raw === 'bottom-left' ||
      raw === 'bottom-right' ||
      raw === 'top-left' ||
      raw === 'top-right'
    ) {
      return raw;
    }
  } catch {
    // Ignore storage errors
  }
  return 'bottom-center';
}

function writePersistedAnchor(anchor: SpiritOrbAnchor): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ANCHOR_STORAGE_KEY, anchor);
    }
  } catch {
    // Ignore storage errors
  }
}

function computeNearestAnchor(clientX: number, clientY: number): SpiritOrbAnchor {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const candidates: Array<{ anchor: SpiritOrbAnchor; x: number; y: number }> = [
    { anchor: 'bottom-center', x: vw * 0.5, y: vh - 48 },
    { anchor: 'bottom-left', x: 56, y: vh - 48 },
    { anchor: 'bottom-right', x: vw - 56, y: vh - 48 },
    { anchor: 'top-left', x: 56, y: 56 },
    { anchor: 'top-right', x: vw - 56, y: 56 },
  ];
  let best: SpiritOrbAnchor = 'bottom-center';
  let bestDist = Infinity;
  for (const c of candidates) {
    const d = Math.hypot(clientX - c.x, clientY - c.y);
    if (d < bestDist) {
      bestDist = d;
      best = c.anchor;
    }
  }
  return best;
}

export interface SpiritOrbDockProps {
  visible: boolean;
  configured: boolean;
  orbStyle?: AgentOrbStyle | null;
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  streaming: ManagedStreamingTurnState | null;
  lastError: string | null;
  liveActivityTail?: readonly string[];
  onSendPrompt: (
    text: string,
    mode?: ManagedInputMode,
    opts?: {
      sessionId?: string | null;
      forceNewSession?: boolean;
      images?: readonly ManagedPromptImageAttachment[];
    },
  ) => Promise<unknown> | void;
  onCancel: () => Promise<unknown> | void;
  onAnswerQuestion: (
    requestId: string,
    answers: Record<string, string | string[]>,
    action?: 'answered' | 'declined',
  ) => Promise<unknown> | void;
  onCreateNewSession: () => Promise<unknown> | void;
  onOpenFullActivitySession: (sessionId: string) => void;
  onOpenAgentSettings: () => void;
}

export function SpiritOrbDock({
  visible,
  configured,
  orbStyle,
  session,
  streaming,
  lastError,
  liveActivityTail,
  onSendPrompt,
  onCancel,
  onAnswerQuestion,
  onCreateNewSession,
  onOpenFullActivitySession,
  onOpenAgentSettings,
}: SpiritOrbDockProps) {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion();

  const [stage, setStage] = useState<SpiritOrbStage>('orb');
  const [anchor, setAnchor] = useState<SpiritOrbAnchor>(() => readPersistedAnchor());
  const [orbHovered, setOrbHovered] = useState(false);
  const [draft, setDraft] = useState('');
  const [pendingImages, setPendingImages] = useState<
    Array<ManagedPromptImageAttachment & { previewUrl: string; name: string }>
  >([]);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number } | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const capsuleInputRef = useRef<HTMLInputElement>(null);
  const panelInputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const bodyScrollRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);
  const lastAutoOpenedTurnKeyRef = useRef<string | null>(null);

  const resolvedOrbStyle = useMemo(
    () => normalizeClientOrbStyle(orbStyle ?? DEFAULT_ORB_STYLE),
    [orbStyle],
  );
  const isLightOrb = perceivedLuma(resolvedOrbStyle.bodyColor) > 0.55;

  const isRunning =
    session?.status === 'running' ||
    session?.status === 'waiting_question' ||
    session?.status === 'waiting_human';
  const pendingQuestion = session?.pendingQuestion ?? null;

  const activeTools: readonly ManagedToolTrace[] = streaming?.tools ?? [];
  const runningTool = useMemo(
    () => [...activeTools].reverse().find((tr) => tr.status === 'running') ?? null,
    [activeTools],
  );

  const orbVisualState: 'idle' | 'thinking' | 'acting' | 'error' = useMemo(() => {
    if (session?.status === 'error' || Boolean(lastError && !isRunning)) return 'error';
    if (!isRunning) return 'idle';
    if (runningTool) return 'acting';
    return 'thinking';
  }, [isRunning, lastError, runningTool, session?.status]);

  const messages = useMemo(
    () => (session && 'messages' in session && Array.isArray(session.messages) ? session.messages : []),
    [session],
  );

  const latestAssistantMsg = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'assistant') return messages[i];
    }
    return null;
  }, [messages]);

  // Auto-morph to capsule when Agent asks a structured clarifying question
  useEffect(() => {
    if (pendingQuestion && stage === 'orb' && visible) {
      setStage('capsule');
    }
  }, [pendingQuestion, stage, visible]);

  // Auto-dock side panel when a substantive Markdown answer arrives (without blocking center window!)
  useEffect(() => {
    if (!visible) return;
    const streamText = streaming?.text?.trim() ?? '';
    if (isRunning && streamText.length > 120 && stage !== 'panel') {
      const key = `${session?.id ?? 's'}:stream:${messages.length}`;
      if (lastAutoOpenedTurnKeyRef.current !== key) {
        lastAutoOpenedTurnKeyRef.current = key;
        setStage('panel');
      }
      return;
    }
    if (!isRunning && latestAssistantMsg?.text && latestAssistantMsg.text.trim().length > 80) {
      const key = `${session?.id ?? 's'}:msg:${latestAssistantMsg.id}`;
      if (lastAutoOpenedTurnKeyRef.current === null) {
        // Initial mount with historical session: stay as clean quiet Spirit Orb on Day 0 / reload!
        lastAutoOpenedTurnKeyRef.current = key;
      } else if (lastAutoOpenedTurnKeyRef.current !== key && stage !== 'panel') {
        lastAutoOpenedTurnKeyRef.current = key;
        setStage('panel');
      }
    }
  }, [isRunning, latestAssistantMsg, messages.length, session?.id, stage, streaming?.text, visible]);

  // Focus input when morphing to capsule or panel
  useEffect(() => {
    if (!visible) return;
    if (stage === 'capsule') {
      requestAnimationFrame(() => capsuleInputRef.current?.focus());
    } else if (stage === 'panel') {
      requestAnimationFrame(() => {
        if (bodyScrollRef.current) {
          bodyScrollRef.current.scrollTop = bodyScrollRef.current.scrollHeight;
        }
        panelInputRef.current?.focus();
      });
    }
  }, [stage, visible]);

  // Auto-scroll panel body on streaming updates
  useLayoutEffect(() => {
    if (stage !== 'panel' || !bodyScrollRef.current) return;
    const el = bodyScrollRef.current;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
    if (nearBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }, [stage, messages.length, streaming?.text, streaming?.thought, activeTools.length]);

  // Global Cmd+J / Ctrl+J toggle anywhere on desktop
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === 'j') {
        ev.preventDefault();
        if (ev.shiftKey) {
          setStage((prev) => (prev === 'panel' ? 'orb' : 'panel'));
          return;
        }
        setStage((prev) => {
          if (prev === 'orb') return 'capsule';
          if (prev === 'capsule' && !draft.trim()) return 'orb';
          return prev;
        });
        return;
      }
      if (ev.key === 'Escape' && (stage === 'capsule' || stage === 'panel')) {
        if (document.querySelector('[role="dialog"]')) return;
        ev.preventDefault();
        setStage('orb');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [draft, stage, visible]);

  // Click outside on bare desktop collapses `capsule` -> `orb` cleanly
  useEffect(() => {
    if (stage !== 'capsule' || pendingQuestion) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (!target || !rootRef.current) return;
      if (rootRef.current.contains(target)) return;
      setStage('orb');
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [pendingQuestion, stage]);

  const appendImageFiles = useCallback((files: FileList | File[]) => {
    const list = Array.from(files).filter((f) => f.type.startsWith('image/')).slice(0, 4);
    for (const file of list) {
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const commaIdx = result.indexOf(',');
        const base64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
        if (!base64) return;
        setPendingImages((prev) => [
          ...prev.slice(-3),
          {
            mimeType: file.type || 'image/png',
            data: base64,
            previewUrl: result,
            name: file.name || 'image.png',
          },
        ]);
      };
      reader.readAsDataURL(file);
    }
  }, []);

  const handlePaste = useCallback(
    (ev: React.ClipboardEvent) => {
      const items = ev.clipboardData?.items;
      if (!items) return;
      const imgFiles: File[] = [];
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) imgFiles.push(f);
        }
      }
      if (imgFiles.length > 0) {
        ev.preventDefault();
        appendImageFiles(imgFiles);
      }
    },
    [appendImageFiles],
  );

  const handleSubmit = useCallback(
    (ev?: React.FormEvent) => {
      ev?.preventDefault();
      if (!configured) {
        onOpenAgentSettings();
        return;
      }
      const trimmed = draft.trim();
      if (!trimmed && pendingImages.length === 0) return;

      const imgs = pendingImages.map(({ mimeType, data }) => ({ mimeType, data }));
      setDraft('');
      setPendingImages([]);

      // Zero mode-switch friction: `auto` steers immediately when running, or starts a turn when idle!
      const forceNew = !isRunning && stage === 'capsule' && Boolean(session && messages.length > 0);
      void onSendPrompt(trimmed || '请参考附图执行。', 'auto', {
        ...(forceNew ? { forceNewSession: true } : { sessionId: session?.id ?? null }),
        ...(imgs.length > 0 ? { images: imgs } : {}),
      });

      // If submitted from capsule, collapse to unobtrusive live Orb so stage window stays completely clear!
      if (stage === 'capsule') {
        setStage('orb');
      }
    },
    [
      configured,
      draft,
      isRunning,
      messages.length,
      onOpenAgentSettings,
      onSendPrompt,
      pendingImages,
      session,
      stage,
    ],
  );

  // Free 2D Pointer Drag on Orb with 5-zone edge/center snap
  const handleOrbPointerDown = (ev: React.PointerEvent<HTMLButtonElement>) => {
    if (ev.button !== 0) return;
    ev.currentTarget.setPointerCapture(ev.pointerId);
    dragStateRef.current = {
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      moved: false,
    };
  };

  const handleOrbPointerMove = (ev: React.PointerEvent<HTMLButtonElement>) => {
    const st = dragStateRef.current;
    if (!st || st.pointerId !== ev.pointerId) return;
    const dx = ev.clientX - st.startX;
    const dy = ev.clientY - st.startY;
    if (!st.moved && Math.hypot(dx, dy) < 6) return;
    st.moved = true;
    setDragOffset({ x: dx, y: dy });
  };

  const handleOrbPointerUp = (ev: React.PointerEvent<HTMLButtonElement>) => {
    const st = dragStateRef.current;
    if (!st || st.pointerId !== ev.pointerId) return;
    dragStateRef.current = null;
    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    }
    if (!st.moved) {
      setDragOffset(null);
      setStage('capsule');
      return;
    }
    const nextAnchor = computeNearestAnchor(ev.clientX, ev.clientY);
    setAnchor(nextAnchor);
    writePersistedAnchor(nextAnchor);
    setDragOffset(null);
  };

  const handleOrbPointerCancel = () => {
    dragStateRef.current = null;
    setDragOffset(null);
  };

  if (!visible) {
    return null;
  }

  // When stage === 'panel', automatically dock to left or right edge so center window is NEVER blocked!
  const panelSide: 'left' | 'right' =
    anchor === 'bottom-left' || anchor === 'top-left' ? 'left' : 'right';

  const liveStepSummary = runningTool
    ? `${runningTool.toolName}${liveActivityTail?.[0] ? ` · ${liveActivityTail[0]}` : ''}`
    : streaming?.thought
      ? streaming.thought.replace(/\s+/g, ' ').trim().slice(-64)
      : isRunning
        ? t('managed.stage.thinking')
        : '';

  return (
    <div
      ref={rootRef}
      className="hi0-spirit-dock"
      data-stage={stage}
      data-anchor={anchor}
      data-panel-side={panelSide}
      data-dragging={Boolean(dragOffset)}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hi0-spirit-dock__file-input"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(ev) => {
          if (ev.target.files && ev.target.files.length > 0) {
            appendImageFiles(ev.target.files);
            ev.target.value = '';
          }
        }}
      />

      {/* Overhead clarifying question card above Capsule */}
      {stage === 'capsule' && pendingQuestion ? (
        <div className="hi0-spirit-dock__overhead">
          <ManagedQuestionCard
            request={pendingQuestion}
            onAnswer={(reqId, answers) => onAnswerQuestion(reqId, answers, 'answered')}
            onDecline={(reqId) => onAnswerQuestion(reqId, {}, 'declined')}
          />
        </div>
      ) : null}

      {/* Compact live execution whisper pill beside/above resting Orb while working on stage */}
      {stage === 'orb' && isRunning ? (
        <div className="hi0-spirit-dock__live-pill" role="status" aria-live="polite">
          <button
            type="button"
            className="hi0-spirit-dock__live-text"
            onClick={() => setStage('capsule')}
            title={t('managed.orb.steerHint')}
          >
            <span className="hi0-spirit-dock__live-dot" aria-hidden="true" />
            <span>{liveStepSummary || t('managed.stage.running')}</span>
          </button>
          <button
            type="button"
            className="hi0-spirit-dock__live-expand"
            onClick={() => setStage('panel')}
            aria-label={t('managed.orb.openPanel')}
            title={t('managed.orb.openPanel')}
          >
            <ChevronUp size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="hi0-spirit-dock__live-stop"
            onClick={() => void onCancel()}
            aria-label={t('managed.stage.stop')}
            title={t('managed.stage.stop')}
          >
            <Square size={10} fill="currentColor" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {/* Single continuous morphing shell: Orb <-> Quick Capsule <-> Side-Docked Panel */}
      <motion.section
        layout={!reducedMotion && !dragOffset}
        className={`hi0-spirit-shell hi0-spirit-shell--${stage}`}
        data-stage={stage}
        data-tone={isLightOrb ? 'light' : 'dark'}
        data-busy={isRunning}
        aria-label="Hi0 Agent"
        style={
          stage === 'orb' && dragOffset
            ? { transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)` }
            : stage === 'capsule'
              ? { backgroundColor: resolvedOrbStyle.bodyColor }
              : undefined
        }
        initial={false}
        animate={{
          borderRadius: stage === 'orb' ? 999 : stage === 'capsule' ? 26 : 18,
        }}
        transition={reducedMotion ? { duration: 0.14 } : MORPH_SPRING}
      >
        <AnimatePresence mode="wait" initial={false}>
          {stage === 'orb' ? (
            <motion.button
              key="spirit-orb"
              type="button"
              className="hi0-spirit-orb-btn"
              aria-label={t('managed.orb.wakeAria')}
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.88 }}
              animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.88 }}
              transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              onPointerEnter={() => setOrbHovered(true)}
              onPointerLeave={() => setOrbHovered(false)}
              onFocus={() => setOrbHovered(true)}
              onBlur={() => setOrbHovered(false)}
              onPointerDown={handleOrbPointerDown}
              onPointerMove={handleOrbPointerMove}
              onPointerUp={handleOrbPointerUp}
              onPointerCancel={handleOrbPointerCancel}
            >
              <ZeroSpiritOrb
                state={orbVisualState}
                orbStyle={resolvedOrbStyle}
                hovered={orbHovered}
              />
            </motion.button>
          ) : stage === 'capsule' ? (
            <motion.form
              key="spirit-capsule"
              className="hi0-spirit-capsule"
              onSubmit={handleSubmit}
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16 }}
            >
              <button
                type="button"
                className="hi0-spirit-capsule__orb"
                onClick={() => setStage('orb')}
                aria-label={t('managed.orb.collapseAria')}
                title={t('managed.orb.collapseAria')}
              >
                <AgentAvatar orbStyle={resolvedOrbStyle} />
              </button>

              {pendingImages.length > 0 ? (
                <div className="hi0-spirit-capsule__imgs">
                  {pendingImages.map((img, idx) => (
                    <span key={`${img.name}-${idx}`} className="hi0-spirit-capsule__img-chip">
                      <img src={img.previewUrl} alt="" />
                      <button
                        type="button"
                        onClick={() =>
                          setPendingImages((prev) => prev.filter((_, i) => i !== idx))
                        }
                        aria-label={t('common.close')}
                      >
                        <X size={10} />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}

              {configured ? (
                <input
                  ref={capsuleInputRef}
                  type="text"
                  className="hi0-spirit-capsule__input"
                  value={draft}
                  onChange={(ev) => setDraft(ev.target.value)}
                  onPaste={handlePaste}
                  placeholder={
                    isRunning
                      ? t('managed.orb.steerPlaceholder')
                      : t('managed.orb.askPlaceholder')
                  }
                  aria-label={t('managed.orb.askPlaceholder')}
                />
              ) : (
                <button
                  type="button"
                  className="hi0-spirit-capsule__unconfigured"
                  onClick={onOpenAgentSettings}
                >
                  <Settings size={14} aria-hidden="true" />
                  <span>{t('managed.stage.connectModelHint')}</span>
                </button>
              )}

              <div className="hi0-spirit-capsule__actions">
                {configured ? (
                  <button
                    type="button"
                    className="hi0-spirit-capsule__icon-btn"
                    onClick={() => fileInputRef.current?.click()}
                    aria-label={t('managed.orb.attachImage')}
                    title={t('managed.orb.attachImage')}
                  >
                    <ImagePlus size={15} aria-hidden="true" />
                  </button>
                ) : null}

                {isRunning ? (
                  <button
                    type="button"
                    className="hi0-spirit-capsule__icon-btn hi0-spirit-capsule__icon-btn--stop"
                    onClick={() => void onCancel()}
                    aria-label={t('managed.stage.stop')}
                    title={t('managed.stage.stop')}
                  >
                    <Square size={11} fill="currentColor" aria-hidden="true" />
                  </button>
                ) : null}

                {draft.trim().length > 0 || pendingImages.length > 0 ? (
                  <button
                    type="submit"
                    className="hi0-spirit-capsule__send-btn"
                    aria-label={t('managed.stage.run')}
                  >
                    <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
                  </button>
                ) : messages.length > 0 || isRunning ? (
                  <button
                    type="button"
                    className="hi0-spirit-capsule__icon-btn"
                    onClick={() => setStage('panel')}
                    aria-label={t('managed.orb.openPanel')}
                    title={t('managed.orb.openPanel')}
                  >
                    <ChevronUp size={16} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            </motion.form>
          ) : (
            <motion.div
              key="spirit-panel"
              className="hi0-spirit-panel"
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18 }}
            >
              <header className="hi0-spirit-panel__header">
                <div className="hi0-spirit-panel__identity">
                  <span className="hi0-spirit-panel__avatar">
                    <AgentAvatar orbStyle={resolvedOrbStyle} />
                  </span>
                  <div className="hi0-spirit-panel__titles">
                    <strong className="hi0-spirit-panel__name">Hi0</strong>
                    <span className="hi0-spirit-panel__status" data-busy={isRunning}>
                      <span className="hi0-spirit-panel__dot" aria-hidden="true" />
                      <span>
                        {isRunning
                          ? runningTool
                            ? runningTool.toolName
                            : t('managed.stage.thinking')
                          : t('managed.orb.ready')}
                      </span>
                    </span>
                  </div>
                </div>

                <div className="hi0-spirit-panel__tools">
                  <button
                    type="button"
                    className="hi0-spirit-panel__tool-btn"
                    onClick={() => void onCreateNewSession()}
                    aria-label={t('managed.orb.newSession')}
                    title={t('managed.orb.newSession')}
                  >
                    <Plus size={15} aria-hidden="true" />
                  </button>
                  {session ? (
                    <button
                      type="button"
                      className="hi0-spirit-panel__tool-btn"
                      onClick={() => onOpenFullActivitySession(session.id)}
                      aria-label={t('managed.stage.fullSession')}
                      title={t('managed.stage.fullSession')}
                    >
                      <ExternalLink size={14} aria-hidden="true" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="hi0-spirit-panel__tool-btn"
                    onClick={() => setStage('orb')}
                    aria-label={t('managed.orb.collapseAria')}
                    title={t('managed.orb.collapseAria')}
                  >
                    <Minus size={16} aria-hidden="true" />
                  </button>
                </div>
              </header>

              <div ref={bodyScrollRef} className="hi0-spirit-panel__body">
                {messages.length === 0 && !isRunning ? (
                  <div className="hi0-spirit-panel__empty">
                    <p>{t('managed.orb.emptyHint')}</p>
                  </div>
                ) : null}

                {messages.map((msg) => (
                  <article
                    key={msg.id}
                    className={`hi0-spirit-msg hi0-spirit-msg--${msg.role}`}
                  >
                    {msg.role === 'user' ? (
                      <div className="hi0-spirit-msg__user-bubble">{msg.text}</div>
                    ) : (
                      <div className="hi0-spirit-msg__assistant">
                        {msg.toolTraces && msg.toolTraces.length > 0 ? (
                          <div className="hi0-spirit-msg__traces">
                            {msg.toolTraces.map((tr) => (
                              <span
                                key={tr.callId}
                                className="hi0-spirit-trace-chip"
                                data-status={tr.status}
                              >
                                {tr.toolName === 'shell' ? (
                                  <Terminal size={11} aria-hidden="true" />
                                ) : (
                                  <Wrench size={11} aria-hidden="true" />
                                )}
                                <span>{tr.toolName}</span>
                              </span>
                            ))}
                          </div>
                        ) : null}
                        {msg.text ? <ManagedMarkdown text={msg.text} /> : null}
                      </div>
                    )}
                  </article>
                ))}

                {isRunning && streaming ? (
                  <article className="hi0-spirit-msg hi0-spirit-msg--assistant">
                    <div className="hi0-spirit-msg__assistant">
                      {activeTools.length > 0 ? (
                        <div className="hi0-spirit-msg__traces">
                          {activeTools.map((tr) => (
                            <span
                              key={tr.callId}
                              className="hi0-spirit-trace-chip"
                              data-status={tr.status}
                            >
                              {tr.toolName === 'shell' ? (
                                <Terminal size={11} aria-hidden="true" />
                              ) : (
                                <Wrench size={11} aria-hidden="true" />
                              )}
                              <span>{tr.toolName}</span>
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {streaming.thought && !streaming.text ? (
                        <div className="hi0-spirit-msg__thought">
                          {streaming.thought.slice(-220)}
                        </div>
                      ) : null}
                      {streaming.text ? <ManagedMarkdown text={streaming.text} /> : null}
                    </div>
                  </article>
                ) : null}

                {lastError && !isRunning ? (
                  <div className="hi0-spirit-panel__error" role="alert">
                    {lastError}
                  </div>
                ) : null}
              </div>

              <footer className="hi0-spirit-panel__footer">
                {pendingQuestion ? (
                  <div className="hi0-spirit-panel__question">
                    <ManagedQuestionCard
                      request={pendingQuestion}
                      onAnswer={(reqId, answers) => onAnswerQuestion(reqId, answers, 'answered')}
                      onDecline={(reqId) => onAnswerQuestion(reqId, {}, 'declined')}
                    />
                  </div>
                ) : null}

                {pendingImages.length > 0 ? (
                  <div className="hi0-spirit-panel__imgs">
                    {pendingImages.map((img, idx) => (
                      <span key={`${img.name}-${idx}`} className="hi0-spirit-capsule__img-chip">
                        <img src={img.previewUrl} alt="" />
                        <button
                          type="button"
                          onClick={() =>
                            setPendingImages((prev) => prev.filter((_, i) => i !== idx))
                          }
                          aria-label={t('common.close')}
                        >
                          <X size={10} />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}

                <form className="hi0-spirit-panel__composer" onSubmit={handleSubmit}>
                  <textarea
                    ref={panelInputRef}
                    rows={1}
                    className="hi0-spirit-panel__textarea"
                    value={draft}
                    onChange={(ev) => setDraft(ev.target.value)}
                    onPaste={handlePaste}
                    onKeyDown={(ev) => {
                      if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) {
                        ev.preventDefault();
                        handleSubmit();
                      }
                    }}
                    placeholder={
                      isRunning
                        ? t('managed.orb.steerPlaceholder')
                        : t('managed.orb.askPlaceholder')
                    }
                    aria-label={t('managed.orb.askPlaceholder')}
                  />
                  <div className="hi0-spirit-panel__composer-btns">
                    <button
                      type="button"
                      className="hi0-spirit-panel__attach-btn"
                      onClick={() => fileInputRef.current?.click()}
                      aria-label={t('managed.orb.attachImage')}
                      title={t('managed.orb.attachImage')}
                    >
                      <ImagePlus size={15} aria-hidden="true" />
                    </button>
                    {isRunning ? (
                      <button
                        type="button"
                        className="hi0-spirit-panel__stop-btn"
                        onClick={() => void onCancel()}
                        aria-label={t('managed.stage.stop')}
                        title={t('managed.stage.stop')}
                      >
                        <Square size={11} fill="currentColor" aria-hidden="true" />
                      </button>
                    ) : null}
                    <button
                      type="submit"
                      className="hi0-spirit-panel__send-btn"
                      disabled={!draft.trim() && pendingImages.length === 0 && configured}
                      aria-label={t('managed.stage.run')}
                    >
                      <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
                    </button>
                  </div>
                </form>
              </footer>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.section>
    </div>
  );
}
