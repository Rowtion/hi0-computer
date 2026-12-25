"use client";

import { forwardRef } from "react";
import type { ComponentPropsWithoutRef, ElementRef } from "react";
import { Popover as PopoverPrimitive } from "radix-ui";

const PopoverTrigger = forwardRef<
  ElementRef<typeof PopoverPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Trigger>
>(function PopoverTrigger(props, ref) {
  return <PopoverPrimitive.Trigger ref={ref} {...props} />;
});
PopoverTrigger.displayName = "Popover.Trigger";

const PopoverContent = forwardRef<
  ElementRef<typeof PopoverPrimitive.Content>,
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(function PopoverContent(props, ref) {
  return <PopoverPrimitive.Content ref={ref} {...props} />;
});
PopoverContent.displayName = "Popover.Content";

const PopoverClose = forwardRef<
  ElementRef<typeof PopoverPrimitive.Close>,
  ComponentPropsWithoutRef<typeof PopoverPrimitive.Close>
>(function PopoverClose(props, ref) {
  return <PopoverPrimitive.Close ref={ref} {...props} />;
});
PopoverClose.displayName = "Popover.Close";

export const Popover = {
  Root: PopoverPrimitive.Root,
  Trigger: PopoverTrigger,
  Portal: PopoverPrimitive.Portal,
  Content: PopoverContent,
  Close: PopoverClose,
};
