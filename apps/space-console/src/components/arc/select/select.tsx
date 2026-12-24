"use client";

import { forwardRef } from "react";
import type { ComponentPropsWithoutRef, ElementRef } from "react";
import { Select as SelectPrimitive } from "radix-ui";

const SelectTrigger = forwardRef<
  ElementRef<typeof SelectPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger>
>(function SelectTrigger(props, ref) {
  return <SelectPrimitive.Trigger ref={ref} {...props} />;
});
SelectTrigger.displayName = "Select.Trigger";

const SelectContent = forwardRef<
  ElementRef<typeof SelectPrimitive.Content>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(function SelectContent({ position = "popper", ...props }, ref) {
  return <SelectPrimitive.Content ref={ref} position={position} {...props} />;
});
SelectContent.displayName = "Select.Content";

const SelectViewport = forwardRef<
  ElementRef<typeof SelectPrimitive.Viewport>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.Viewport>
>(function SelectViewport(props, ref) {
  return <SelectPrimitive.Viewport ref={ref} {...props} />;
});
SelectViewport.displayName = "Select.Viewport";

const SelectItem = forwardRef<
  ElementRef<typeof SelectPrimitive.Item>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.Item>
>(function SelectItem(props, ref) {
  return <SelectPrimitive.Item ref={ref} {...props} />;
});
SelectItem.displayName = "Select.Item";

const SelectItemText = forwardRef<
  ElementRef<typeof SelectPrimitive.ItemText>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.ItemText>
>(function SelectItemText(props, ref) {
  return <SelectPrimitive.ItemText ref={ref} {...props} />;
});
SelectItemText.displayName = "Select.ItemText";

const SelectItemIndicator = forwardRef<
  ElementRef<typeof SelectPrimitive.ItemIndicator>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.ItemIndicator>
>(function SelectItemIndicator(props, ref) {
  return <SelectPrimitive.ItemIndicator ref={ref} {...props} />;
});
SelectItemIndicator.displayName = "Select.ItemIndicator";

export const Select = {
  Root: SelectPrimitive.Root,
  Trigger: SelectTrigger,
  Value: SelectPrimitive.Value,
  Icon: SelectPrimitive.Icon,
  Portal: SelectPrimitive.Portal,
  Content: SelectContent,
  Viewport: SelectViewport,
  Item: SelectItem,
  ItemText: SelectItemText,
  ItemIndicator: SelectItemIndicator,
};
