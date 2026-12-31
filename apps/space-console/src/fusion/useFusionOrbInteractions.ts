import type { FusionCorner } from '@hi0/protocol';
import { normalizeFusionCorner } from '@hi0/protocol';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { decodeBase64ToFile, getFusionBridge } from './fusion-orb-helpers';

const ORB_CORNER_DRAG_THRESHOLD_PX = 14;
const ORB_LONG_PRESS_MS = 320;
const ORB_LONG_PRESS_VISUAL_DELAY_MS = 110;

interface FusionNativeDropFile {
  name: string;
  path?: string;
  mimeType?: string;
  base64?: string;
  size?: number;
}

interface FusionNativeDropDetail {
  files?: FusionNativeDropFile[];
  urls?: string[];
  text?: string;
}

interface UseFusionOrbInteractionsOptions {
  onToggleVoice: () => void;
  onToggleViewport: () => void;
  onOpenComposer: () => void;
  onSetCorner: (corner: FusionCorner) => void;
  onHoverChange: (hovered: boolean) => void;
  onUploadFiles: (files: File[]) => Promise<void>;
  onSendDroppedPrompt: (prompt: string) => Promise<void>;
  onDropError: (message: string) => void;
  formatUrlPrompt: (url: string) => string;
  formatTextPrompt: (text: string) => string;
  formatTooLargeError: (names: string) => string;
}

/**
 * Manages Layer 1 native shell events, bulletproof HTML5 + macOS AppKit drag-and-drop
 * (with `dragDepthRef` anti-flicker), and pointer-down corner-drag detection (> 14px).
 */
export function useFusionOrbInteractions({
  onToggleVoice,
  onToggleViewport,
  onOpenComposer,
  onSetCorner,
  onHoverChange,
  onUploadFiles,
  onSendDroppedPrompt,
  onDropError,
  formatUrlPrompt,
  formatTextPrompt,
  formatTooLargeError,
}: UseFusionOrbInteractionsOptions) {
  const [dropActive, setDropActive] = useState(false);
  const [systemDragActive, setSystemDragActive] = useState(false);
  const [longPressing, setLongPressing] = useState(false);
  const dragDepthRef = useRef(0);
  const dropActiveRef = useRef(false);
  dropActiveRef.current = dropActive;
  const suppressNextOrbClickRef = useRef(false);
  const suppressResetTimerRef = useRef<number | null>(null);
  const activePointerCleanupRef = useRef<(() => void) | null>(null);
  const onOpenComposerRef = useRef(onOpenComposer);
  onOpenComposerRef.current = onOpenComposer;

  useEffect(
    () => () => {
      activePointerCleanupRef.current?.();
      activePointerCleanupRef.current = null;
      if (suppressResetTimerRef.current !== null) {
        window.clearTimeout(suppressResetTimerRef.current);
        suppressResetTimerRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    const onNativeCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ command?: string; corner?: string }>).detail;
      if (!detail?.command) return;
      switch (detail.command) {
        case 'toggle-voice':
          onToggleVoice();
          break;
        case 'toggle-viewport':
          onToggleViewport();
          break;
        case 'open-composer':
          onOpenComposer();
          break;
        case 'set-corner':
          if (detail.corner) {
            onSetCorner(normalizeFusionCorner(detail.corner));
          }
          break;
        default:
          break;
      }
    };

    const onNativeHover = (ev: Event) => {
      const detail = (ev as CustomEvent<{ hovered?: boolean }>).detail;
      if (typeof detail?.hovered === 'boolean') {
        onHoverChange(detail.hovered);
      }
    };

    const onNativeDrag = (ev: Event) => {
      const detail = (ev as CustomEvent<{ active?: boolean }>).detail;
      const active = Boolean(detail?.active);
      if (!active) dragDepthRef.current = 0;
      setDropActive(active);
    };

    const onSystemDrag = (ev: Event) => {
      const detail = (ev as CustomEvent<{ active?: boolean }>).detail;
      const active = Boolean(detail?.active);
      setSystemDragActive(active);
      if (!active) {
        dragDepthRef.current = 0;
        setDropActive(false);
      }
    };

    const onNativeDrop = (ev: Event) => {
      dragDepthRef.current = 0;
      setDropActive(false);
      setSystemDragActive(false);
      const detail = (ev as CustomEvent<FusionNativeDropDetail>).detail;
      if (!detail) return;
      void (async () => {
        if (Array.isArray(detail.files) && detail.files.length > 0) {
          const decoded: File[] = [];
          const skippedNames: string[] = [];
          for (const item of detail.files) {
            if (typeof item.base64 === 'string' && item.base64.length > 0) {
              const file = decodeBase64ToFile(item.name, item.base64, item.mimeType);
              if (file) {
                decoded.push(file);
                continue;
              }
            }
            if (item.name) skippedNames.push(item.name);
          }
          if (decoded.length > 0) {
            await onUploadFiles(decoded);
          } else if (skippedNames.length > 0) {
            onDropError(formatTooLargeError(skippedNames.join(', ')));
          }
          return;
        }
        const validUrls = (detail.urls ?? [])
          .map((u) => u.trim())
          .filter((u) => /^https?:\/\//i.test(u));
        if (validUrls.length > 0) {
          await onSendDroppedPrompt(formatUrlPrompt(validUrls.join(' ')));
          return;
        }
        const rawText = (detail.text ?? '').trim();
        if (rawText) {
          const prompt = /^https?:\/\//i.test(rawText)
            ? formatUrlPrompt(rawText)
            : formatTextPrompt(rawText.slice(0, 2_000));
          await onSendDroppedPrompt(prompt);
        }
      })();
    };

    const resetDragState = () => {
      dragDepthRef.current = 0;
      setDropActive(false);
      setSystemDragActive(false);
    };

    window.addEventListener('hi0-fusion-command', onNativeCommand);
    window.addEventListener('hi0-fusion-hover', onNativeHover);
    window.addEventListener('hi0-fusion-native-drag', onNativeDrag);
    window.addEventListener('hi0-fusion-system-drag', onSystemDrag);
    window.addEventListener('hi0-fusion-native-drop', onNativeDrop);
    window.addEventListener('dragend', resetDragState);
    window.addEventListener('blur', resetDragState);
    return () => {
      window.removeEventListener('hi0-fusion-command', onNativeCommand);
      window.removeEventListener('hi0-fusion-hover', onNativeHover);
      window.removeEventListener('hi0-fusion-native-drag', onNativeDrag);
      window.removeEventListener('hi0-fusion-system-drag', onSystemDrag);
      window.removeEventListener('hi0-fusion-native-drop', onNativeDrop);
      window.removeEventListener('dragend', resetDragState);
      window.removeEventListener('blur', resetDragState);
    };
  }, [
    formatTextPrompt,
    formatTooLargeError,
    formatUrlPrompt,
    onDropError,
    onHoverChange,
    onOpenComposer,
    onSendDroppedPrompt,
    onSetCorner,
    onToggleViewport,
    onToggleVoice,
    onUploadFiles,
  ]);

  const handleDragEnter = useCallback((ev: ReactDragEvent) => {
    ev.preventDefault();
    dragDepthRef.current += 1;
    if (dragDepthRef.current === 1) {
      setDropActive(true);
    }
  }, []);

  const handleDragOver = useCallback((ev: ReactDragEvent) => {
    ev.preventDefault();
  }, []);

  const handleDragLeave = useCallback(() => {
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDropActive(false);
    }
  }, []);

  const handleDrop = useCallback(
    async (ev: ReactDragEvent) => {
      ev.preventDefault();
      dragDepthRef.current = 0;
      setDropActive(false);
      const files = Array.from(ev.dataTransfer.files ?? []);
      if (files.length > 0) {
        await onUploadFiles(files);
        return;
      }
      const rawUrl = (
        ev.dataTransfer.getData('text/uri-list') ||
        ev.dataTransfer.getData('text/plain') ||
        ''
      ).trim();
      if (!rawUrl) return;
      const prompt = /^https?:\/\//i.test(rawUrl)
        ? formatUrlPrompt(rawUrl)
        : formatTextPrompt(rawUrl.slice(0, 2_000));
      await onSendDroppedPrompt(prompt);
    },
    [formatTextPrompt, formatUrlPrompt, onSendDroppedPrompt, onUploadFiles],
  );

  const scheduleSuppressReset = useCallback(() => {
    if (suppressResetTimerRef.current !== null) {
      window.clearTimeout(suppressResetTimerRef.current);
    }
    suppressResetTimerRef.current = window.setTimeout(() => {
      suppressResetTimerRef.current = null;
      suppressNextOrbClickRef.current = false;
    }, 400);
  }, []);

  const handleOrbPointerDown = useCallback(
    (ev: ReactPointerEvent) => {
      if (ev.button !== 0) return;
      activePointerCleanupRef.current?.();
      activePointerCleanupRef.current = null;
      suppressNextOrbClickRef.current = false;
      const startX = ev.clientX;
      const startY = ev.clientY;
      const pointerId = ev.pointerId;
      let longPressTriggered = false;
      let visualTimer: number | null = null;
      let longPressTimer: number | null = null;

      const cleanup = () => {
        if (visualTimer !== null) {
          window.clearTimeout(visualTimer);
          visualTimer = null;
        }
        if (longPressTimer !== null) {
          window.clearTimeout(longPressTimer);
          longPressTimer = null;
        }
        setLongPressing(false);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onRelease);
        window.removeEventListener('pointercancel', onRelease);
        window.removeEventListener('blur', cleanup);
        if (activePointerCleanupRef.current === cleanup) {
          activePointerCleanupRef.current = null;
        }
      };

      const onMove = (moveEv: PointerEvent) => {
        if (moveEv.pointerId !== pointerId) return;
        if (
          Math.hypot(moveEv.clientX - startX, moveEv.clientY - startY) >=
          ORB_CORNER_DRAG_THRESHOLD_PX
        ) {
          cleanup();
          suppressNextOrbClickRef.current = true;
          scheduleSuppressReset();
          const bridge = getFusionBridge();
          if (bridge?.startOrbCornerDrag) {
            bridge.startOrbCornerDrag();
          } else {
            bridge?.startOrbDrag?.();
          }
        }
      };

      const onRelease = (upEv: PointerEvent) => {
        if (upEv.pointerId !== pointerId) return;
        cleanup();
        if (longPressTriggered) {
          scheduleSuppressReset();
        }
      };

      visualTimer = window.setTimeout(() => {
        visualTimer = null;
        setLongPressing(true);
      }, ORB_LONG_PRESS_VISUAL_DELAY_MS);

      longPressTimer = window.setTimeout(() => {
        longPressTimer = null;
        if (visualTimer !== null) {
          window.clearTimeout(visualTimer);
          visualTimer = null;
        }
        longPressTriggered = true;
        setLongPressing(false);
        suppressNextOrbClickRef.current = true;
        window.removeEventListener('pointermove', onMove);
        onOpenComposerRef.current();
      }, ORB_LONG_PRESS_MS);

      activePointerCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onRelease);
      window.addEventListener('pointercancel', onRelease);
      window.addEventListener('blur', cleanup);
    },
    [scheduleSuppressReset],
  );

  const consumeSuppressedOrbClick = useCallback(() => {
    if (!suppressNextOrbClickRef.current) return false;
    suppressNextOrbClickRef.current = false;
    if (suppressResetTimerRef.current !== null) {
      window.clearTimeout(suppressResetTimerRef.current);
      suppressResetTimerRef.current = null;
    }
    return true;
  }, []);

  return {
    dropActive,
    systemDragActive,
    longPressing,
    dropActiveRef,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    handleOrbPointerDown,
    consumeSuppressedOrbClick,
  };
}
