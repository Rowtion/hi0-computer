"use client";

import { Dialog as DialogPrimitive } from "radix-ui";
import { useLayoutEffect, useRef } from "react";
import type { ComponentPropsWithoutRef, ReactNode, RefObject } from "react";
import { AnimatePresence } from "motion/react";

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
    <DialogPrimitive.Content
      {...props}
      aria-modal={modal ? true : undefined}
      onOpenAutoFocus={onOpenAutoFocus}
      onCloseAutoFocus={handleCloseAutoFocus}
      onPointerDownOutside={handlePointerDownOutside}
      asChild={asChild}
      forceMount={forceMount}
    >
      {children}
    </DialogPrimitive.Content>
  );

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange} modal={modal}>
      <AnimatePresence>
        {open ? (
          typeof document === "undefined" ? (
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
