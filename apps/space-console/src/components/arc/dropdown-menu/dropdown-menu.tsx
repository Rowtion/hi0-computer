"use client";

import { forwardRef } from "react";
import type { ComponentPropsWithoutRef, ElementRef } from "react";
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui";

const DropdownMenuTrigger = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Trigger>
>(function DropdownMenuTrigger(props, ref) {
  return <DropdownMenuPrimitive.Trigger ref={ref} {...props} />;
});
DropdownMenuTrigger.displayName = "DropdownMenu.Trigger";

const DropdownMenuContent = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.Content>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content>
>(function DropdownMenuContent(props, ref) {
  return <DropdownMenuPrimitive.Content ref={ref} {...props} />;
});
DropdownMenuContent.displayName = "DropdownMenu.Content";

const DropdownMenuItem = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.Item>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item>
>(function DropdownMenuItem(props, ref) {
  return <DropdownMenuPrimitive.Item ref={ref} {...props} />;
});
DropdownMenuItem.displayName = "DropdownMenu.Item";

const DropdownMenuSeparator = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.Separator>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>
>(function DropdownMenuSeparator(props, ref) {
  return <DropdownMenuPrimitive.Separator ref={ref} {...props} />;
});
DropdownMenuSeparator.displayName = "DropdownMenu.Separator";

const DropdownMenuRadioGroup = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.RadioGroup>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioGroup>
>(function DropdownMenuRadioGroup(props, ref) {
  return <DropdownMenuPrimitive.RadioGroup ref={ref} {...props} />;
});
DropdownMenuRadioGroup.displayName = "DropdownMenu.RadioGroup";

const DropdownMenuRadioItem = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.RadioItem>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem>
>(function DropdownMenuRadioItem(props, ref) {
  return <DropdownMenuPrimitive.RadioItem ref={ref} {...props} />;
});
DropdownMenuRadioItem.displayName = "DropdownMenu.RadioItem";

const DropdownMenuCheckboxItem = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.CheckboxItem>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.CheckboxItem>
>(function DropdownMenuCheckboxItem(props, ref) {
  return <DropdownMenuPrimitive.CheckboxItem ref={ref} {...props} />;
});
DropdownMenuCheckboxItem.displayName = "DropdownMenu.CheckboxItem";

const DropdownMenuItemIndicator = forwardRef<
  ElementRef<typeof DropdownMenuPrimitive.ItemIndicator>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.ItemIndicator>
>(function DropdownMenuItemIndicator(props, ref) {
  return <DropdownMenuPrimitive.ItemIndicator ref={ref} {...props} />;
});
DropdownMenuItemIndicator.displayName = "DropdownMenu.ItemIndicator";

export const DropdownMenu = {
  Root: DropdownMenuPrimitive.Root,
  Trigger: DropdownMenuTrigger,
  Portal: DropdownMenuPrimitive.Portal,
  Content: DropdownMenuContent,
  Item: DropdownMenuItem,
  CheckboxItem: DropdownMenuCheckboxItem,
  ItemIndicator: DropdownMenuItemIndicator,
  RadioGroup: DropdownMenuRadioGroup,
  RadioItem: DropdownMenuRadioItem,
  Separator: DropdownMenuSeparator,
};
