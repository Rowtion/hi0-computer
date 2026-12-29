"use client";

import type { ComponentProps } from "react";
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui";
import { useDialogPortalContainer } from "../dialog/dialog";

function DropdownMenuPortal({
  container,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Portal>) {
  const dialogContainer = useDialogPortalContainer();
  const resolvedContainer = container === undefined ? (dialogContainer ?? undefined) : container;
  return <DropdownMenuPrimitive.Portal {...props} container={resolvedContainer} />;
}
DropdownMenuPortal.displayName = "DropdownMenu.Portal";

function DropdownMenuTrigger(props: ComponentProps<typeof DropdownMenuPrimitive.Trigger>) {
  return <DropdownMenuPrimitive.Trigger {...props} />;
}
DropdownMenuTrigger.displayName = "DropdownMenu.Trigger";

function DropdownMenuContent(props: ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  return <DropdownMenuPrimitive.Content {...props} />;
}
DropdownMenuContent.displayName = "DropdownMenu.Content";

function DropdownMenuItem(props: ComponentProps<typeof DropdownMenuPrimitive.Item>) {
  return <DropdownMenuPrimitive.Item {...props} />;
}
DropdownMenuItem.displayName = "DropdownMenu.Item";

function DropdownMenuSeparator(props: ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return <DropdownMenuPrimitive.Separator {...props} />;
}
DropdownMenuSeparator.displayName = "DropdownMenu.Separator";

function DropdownMenuRadioGroup(props: ComponentProps<typeof DropdownMenuPrimitive.RadioGroup>) {
  return <DropdownMenuPrimitive.RadioGroup {...props} />;
}
DropdownMenuRadioGroup.displayName = "DropdownMenu.RadioGroup";

function DropdownMenuRadioItem(props: ComponentProps<typeof DropdownMenuPrimitive.RadioItem>) {
  return <DropdownMenuPrimitive.RadioItem {...props} />;
}
DropdownMenuRadioItem.displayName = "DropdownMenu.RadioItem";

function DropdownMenuCheckboxItem(
  props: ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>,
) {
  return <DropdownMenuPrimitive.CheckboxItem {...props} />;
}
DropdownMenuCheckboxItem.displayName = "DropdownMenu.CheckboxItem";

function DropdownMenuItemIndicator(
  props: ComponentProps<typeof DropdownMenuPrimitive.ItemIndicator>,
) {
  return <DropdownMenuPrimitive.ItemIndicator {...props} />;
}
DropdownMenuItemIndicator.displayName = "DropdownMenu.ItemIndicator";

function DropdownMenuGroup(props: ComponentProps<typeof DropdownMenuPrimitive.Group>) {
  return <DropdownMenuPrimitive.Group {...props} />;
}
DropdownMenuGroup.displayName = "DropdownMenu.Group";

function DropdownMenuLabel(props: ComponentProps<typeof DropdownMenuPrimitive.Label>) {
  return <DropdownMenuPrimitive.Label {...props} />;
}
DropdownMenuLabel.displayName = "DropdownMenu.Label";

function DropdownMenuSubTrigger(props: ComponentProps<typeof DropdownMenuPrimitive.SubTrigger>) {
  return <DropdownMenuPrimitive.SubTrigger {...props} />;
}
DropdownMenuSubTrigger.displayName = "DropdownMenu.SubTrigger";

function DropdownMenuSubContent(props: ComponentProps<typeof DropdownMenuPrimitive.SubContent>) {
  return <DropdownMenuPrimitive.SubContent {...props} />;
}
DropdownMenuSubContent.displayName = "DropdownMenu.SubContent";

export const DropdownMenu = {
  Root: DropdownMenuPrimitive.Root,
  Trigger: DropdownMenuTrigger,
  Portal: DropdownMenuPortal,
  Content: DropdownMenuContent,
  Group: DropdownMenuGroup,
  Label: DropdownMenuLabel,
  Item: DropdownMenuItem,
  CheckboxItem: DropdownMenuCheckboxItem,
  ItemIndicator: DropdownMenuItemIndicator,
  RadioGroup: DropdownMenuRadioGroup,
  RadioItem: DropdownMenuRadioItem,
  Separator: DropdownMenuSeparator,
  Sub: DropdownMenuPrimitive.Sub,
  SubTrigger: DropdownMenuSubTrigger,
  SubContent: DropdownMenuSubContent,
};
