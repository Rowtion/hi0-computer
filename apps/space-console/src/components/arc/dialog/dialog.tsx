"use client";

import { Dialog as DialogPrimitive } from "radix-ui";
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import type { ComponentPropsWithoutRef, ReactNode, RefObject } from "react";
import { AnimatePresence, m, useReducedMotion } from "motion/react";
import type { Transition } from "motion/react";
import { X } from "lucide-react";
import { motionTokens } from "../motion-tokens";
import { OverlayDragStrip } from "../../OverlayDragStrip";
import styles from "./dialog.module.css";

/** Mirrors the open state so the content can stay mounted while it animates out, and retarget mid-flight if it is reopened or closed early. */
const OpenContext = createContext<boolean | null>(null);

/** Exposes the mounted DialogContent surface element so nested portals (e.g. DropdownMenu.Portal) stay inside the modal focus and aria-hidden boundary. */
const DialogPortalContainerContext = createContext<HTMLElement | null>(null);

/** Exposes the active modal OverlayDialog's in-dialog DOM container so child popovers can portal inside DialogPrimitive.Content. */
const OverlayDialogPortalContext = createContext<HTMLElement | null>(null);

export function useDialogPortalContainer(): HTMLElement | null {
  return useContext(DialogPortalContainerContext) ?? useContext(OverlayDialogPortalContext);
}

/** Returns the active OverlayDialog's DialogPrimitive.Content element when mounted inside an OverlayDialog, or null otherwise. */
export function useOverlayDialogPortalContainer(): HTMLElement | null {
  return useContext(OverlayDialogPortalContext) ?? useContext(DialogPortalContainerContext);
}

export function Dialog({ open: openProp, defaultOpen = false, onOpenChange, ...props }: ComponentPropsWithoutRef<typeof DialogPrimitive.Root>) {
  const [uncontrolled, setUncontrolled] = useState(defaultOpen);
  const open = openProp ?? uncontrolled;
  const setOpen = useCallback((next: boolean) => { if (openProp === undefined) setUncontrolled(next); onOpenChange?.(next); }, [openProp, onOpenChange]);
  return <OpenContext.Provider value={open}><DialogPrimitive.Root {...props} open={open} onOpenChange={setOpen}/></OpenContext.Provider>;
}

type DialogLayout = "modal" | "sheet" | "fullscreen";

export interface DialogContentProps extends ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  title?: string;
  description?: string;
  /** Optional custom header node replacing the default title/close bar. */
  header?: ReactNode;
  /** Render children directly without the default header/body chrome (e.g. sheet or fullscreen overlays). */
  hideHeader?: boolean;
  /** Layout preset controlling sizing, radius, and motion. */
  layout?: DialogLayout;
  /** Optional className for the backdrop overlay. */
  overlayClassName?: string;
  /** Set false to omit the backdrop overlay (e.g. opaque fullscreen views). */
  showOverlay?: boolean;
  /** Optional z-index override for the top native-shell OverlayDragStrip (defaults to 5002). */
  dragStripZIndex?: number;
  children: ReactNode;
  /** Localized accessible name for the close control. */
  closeLabel?: string;
}

const fade: Transition = { duration: motionTokens.duration.instant };
const leave: Transition = { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.standard] };

/** When the title or description changes while open, the new copy rises in and the old copy leaves upward. */
function SwapText({ text }: { text: string }) {
  const reduced = useReducedMotion();
  return <AnimatePresence mode="popLayout" initial={false}>
    <m.span key={text} className={styles.swap} initial={reduced ? false : { opacity: 0, y: "0.3em", filter: `blur(${motionTokens.blur.soft}px)` }} animate={{ opacity: 1, y: 0, filter: "blur(0px)" }} exit={reduced ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, y: "-0.3em", filter: `blur(${motionTokens.blur.subtle}px)`, transition: { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.standard] } }} transition={reduced ? { duration: 0 } : { duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter] }}>{text}</m.span>
  </AnimatePresence>;
}

export function DialogContent({
  title,
  description,
  header,
  hideHeader = false,
  layout = "modal",
  overlayClassName,
  showOverlay = true,
  dragStripZIndex = 5002,
  children,
  className,
  closeLabel = "Close dialog",
  onOpenAutoFocus,
  onCloseAutoFocus,
  onPointerDownOutside,
  ...props
}: DialogContentProps) {
  const open = useContext(OpenContext);
  const reduced = useReducedMotion();
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);
  // When the open state last changed. Radix waits for the click before treating a press as outside, and a press on the trigger
  // while the dialog leaves reopens it first, so that press must not close it again.
  const change = useRef({ open, at: 0 });
  const wasOpenRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    change.current = { open, at: performance.now() };
    if (open && !wasOpenRef.current) {
      const active = typeof document !== "undefined" ? document.activeElement : null;
      previousFocusRef.current =
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement
          ? active
          : null;
    }
    wasOpenRef.current = Boolean(open);
  }, [open]);
  const closeAutoFocus: DialogContentProps["onCloseAutoFocus"] = event => {
    onCloseAutoFocus?.(event);
    if (event.defaultPrevented) return;
    const target =
      previousFocusRef.current && previousFocusRef.current.isConnected
        ? previousFocusRef.current
        : null;
    previousFocusRef.current = null;
    if (target) {
      event.preventDefault();
      target.focus({ preventScroll: true });
    }
  };
  const pressOutside: DialogContentProps["onPointerDownOutside"] = event => {
    const target = (event.detail?.originalEvent?.target ?? event.target) as Element | null;
    if (target?.closest?.(".hi0-overlay-drag-strip")) {
      event.preventDefault();
      return;
    }
    onPointerDownOutside?.(event);
    if (open !== null && (!change.current.open || event.detail.originalEvent.timeStamp < change.current.at)) event.preventDefault();
  };
  const openAutoFocus: DialogContentProps["onOpenAutoFocus"] = event => {
    onOpenAutoFocus?.(event);
    if (event.defaultPrevented) return;
    const container = event.currentTarget as HTMLElement | null;
    if (!container) return;
    // Focus an explicit autofocus child if present; otherwise focus the dialog surface itself
    // instead of the top-right Close button so pointer opens never paint a focus ring on "×".
    const autoTarget = container.querySelector<HTMLElement>("[autofocus], [data-autofocus]");
    event.preventDefault();
    if (autoTarget) {
      autoTarget.focus({ preventScroll: true });
    } else {
      container.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
    }
  };
  const layoutClass = layout === "fullscreen" ? styles.fullscreen : layout === "sheet" ? styles.sheet : "";
  const classes = [styles.content, layoutClass, className].filter(Boolean).join(" ");
  const overlayClasses = [styles.overlay, overlayClassName].filter(Boolean).join(" ");
  const accessibleTitle = title ?? props["aria-label"] ?? "Dialog";
  const inner = hideHeader ? (
    <>
      <DialogPrimitive.Title className={styles.srOnly}>{accessibleTitle}</DialogPrimitive.Title>
      {description ? <DialogPrimitive.Description className={styles.srOnly}>{description}</DialogPrimitive.Description> : null}
      {children}
    </>
  ) : header !== undefined ? (
    <>
      <DialogPrimitive.Title className={styles.srOnly}>{accessibleTitle}</DialogPrimitive.Title>
      {description ? <DialogPrimitive.Description className={styles.srOnly}>{description}</DialogPrimitive.Description> : null}
      {header}
      <div className={styles.body}>{children}</div>
    </>
  ) : (
    <>
      <div className={styles.header}><div><DialogPrimitive.Title className={styles.title}><SwapText text={accessibleTitle}/></DialogPrimitive.Title>{description ? <DialogPrimitive.Description className={styles.description}><SwapText text={description}/></DialogPrimitive.Description> : null}</div><DialogPrimitive.Close className={styles.close} aria-label={closeLabel}><X size={16} strokeWidth={1.75} aria-hidden="true"/></DialogPrimitive.Close></div>
      <div className={styles.body}>{children}</div>
    </>
  );
  const canPortal = typeof document !== "undefined";
  const wrapPortal = (node: ReactNode, key?: string, forceMount?: true) =>
    canPortal ? (
      <DialogPrimitive.Portal key={key} forceMount={forceMount}>
        {node}
      </DialogPrimitive.Portal>
    ) : (
      node
    );
  // Under a bare Radix root the open state is unknown here, so CSS keyframes keyed off data-state animate the layers instead.
  if (open === null) return wrapPortal(
    <>
      {showOverlay ? <DialogPrimitive.Overlay className={`${overlayClasses} ${styles.keyframes}`}/> : null}
      {showOverlay ? <OverlayDragStrip zIndex={dragStripZIndex} /> : null}
      <DialogPrimitive.Content {...props} ref={setPortalContainer} onOpenAutoFocus={openAutoFocus} onCloseAutoFocus={closeAutoFocus} onPointerDownOutside={pressOutside} className={`${classes} ${styles.keyframes}`}>
        <DialogPortalContainerContext.Provider value={portalContainer}>
          {inner}
        </DialogPortalContainerContext.Provider>
      </DialogPrimitive.Content>
    </>,
  );
  const isFullscreen = layout === "fullscreen";
  // The overlay fades while the dialog rises 8px and scales up on a spring. Closing is shorter and quieter, and starts from wherever the entrance is.
  return <AnimatePresence>
    {open && wrapPortal(
      <>
        {showOverlay ? <DialogPrimitive.Overlay asChild forceMount><m.div className={overlayClasses} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: reduced ? fade : leave }} transition={reduced ? fade : { duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter] }}/></DialogPrimitive.Overlay> : null}
        {showOverlay ? <OverlayDragStrip zIndex={dragStripZIndex} /> : null}
        <DialogPrimitive.Content {...props} onOpenAutoFocus={openAutoFocus} onCloseAutoFocus={closeAutoFocus} onPointerDownOutside={pressOutside} asChild forceMount>
          <m.div
            ref={setPortalContainer}
            className={classes}
            initial={reduced || isFullscreen ? { opacity: 0 } : { opacity: 0, y: 8, scale: .96 }}
            animate={isFullscreen ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
            exit={reduced || isFullscreen ? { opacity: 0, transition: fade } : { opacity: 0, y: 4, scale: .98, transition: leave }}
            transition={reduced || isFullscreen ? fade : { default: motionTokens.spring.smooth, opacity: { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.enter] } }}
          >
            <DialogPortalContainerContext.Provider value={portalContainer}>
              {inner}
            </DialogPortalContainerContext.Provider>
          </m.div>
        </DialogPrimitive.Content>
      </>,
      "dialog",
      true,
    )}
  </AnimatePresence>;
}

export interface OverlayDialogProps
  extends Omit<ComponentPropsWithoutRef<typeof DialogPrimitive.Content>, "children"> {
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Whether the dialog traps focus and marks background siblings inert via aria-hidden. Defaults to true. */
  modal?: boolean;
  /** Optional portal mount container (defaults to document.body). */
  container?: HTMLElement | null;
  /** Optional fallback ref to restore focus to when closing (used if opener unmounts or is explicitly specified). */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Keep content mounted during AnimatePresence exit transitions. Defaults to true. */
  forceMount?: true;
  children: ReactNode;
}

/**
 * Headless modal overlay primitive built on Radix UI Dialog.
 * Handles focus placement, Tab/Shift+Tab trapping (including iframe/select/textarea),
 * stacked modal Escape scoping, background aria-hidden isolation, and focus restoration
 * while allowing full-screen or custom-styled motion/react surfaces via `asChild` + `forceMount`.
 */
export function OverlayDialog({
  open,
  onOpenChange,
  modal = true,
  container,
  returnFocusRef,
  asChild = false,
  forceMount = true,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onPointerDownOutside,
  children,
  ...props
}: OverlayDialogProps) {
  const change = useRef({ open, at: 0 });
  const wasOpenRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    change.current = { open, at: performance.now() };
    if (open && !wasOpenRef.current) {
      const active = typeof document !== "undefined" ? document.activeElement : null;
      previousFocusRef.current =
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement
          ? active
          : null;
    }
    wasOpenRef.current = open;
  }, [open]);

  const handlePointerDownOutside: OverlayDialogProps["onPointerDownOutside"] = (event) => {
    onPointerDownOutside?.(event);
    if (!change.current.open || event.detail.originalEvent.timeStamp < change.current.at) {
      event.preventDefault();
    }
  };

  const handleCloseAutoFocus: OverlayDialogProps["onCloseAutoFocus"] = (event) => {
    onCloseAutoFocus?.(event);
    if (event.defaultPrevented) return;
    event.preventDefault();
    const target =
      (previousFocusRef.current && previousFocusRef.current.isConnected
        ? previousFocusRef.current
        : null) ??
      (returnFocusRef?.current && returnFocusRef.current.isConnected
        ? returnFocusRef.current
        : null);
    previousFocusRef.current = null;
    target?.focus({ preventScroll: true });
  };

  const content = (
    <OverlayDialogPortalContext.Provider value={portalContainer}>
      <DialogPrimitive.Content
        {...props}
        ref={setPortalContainer}
        aria-modal={modal ? true : undefined}
        onOpenAutoFocus={onOpenAutoFocus}
        onCloseAutoFocus={handleCloseAutoFocus}
        onPointerDownOutside={handlePointerDownOutside}
        asChild={asChild}
        forceMount={forceMount}
      >
        {children}
      </DialogPrimitive.Content>
    </OverlayDialogPortalContext.Provider>
  );

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange} modal={modal}>
      <AnimatePresence>
        {open ? (
          typeof document === "undefined" || !document.body ? (
            content
          ) : (
            <DialogPrimitive.Portal key="overlay-dialog" container={container} forceMount={forceMount}>
              {content}
            </DialogPrimitive.Portal>
          )
        ) : null}
      </AnimatePresence>
    </DialogPrimitive.Root>
  );
}

