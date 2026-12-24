// Hi0 Design System v2 — Official UI Primitives Entry
// All product views MUST import UI primitives and motionTokens from `src/ui`.
import type { ComponentProps } from "react";
import { Button as BaseButton } from "../components/arc/button/button";
import { Input as BaseInput } from "../components/arc/input/input";
import { Switch as BaseSwitch } from "../components/arc/switch/switch";
import { EmptyState as BaseEmptyState } from "../components/arc/empty-state/empty-state";
import BaseSegmentedControl from "../components/arc/segmented-control/segmented-control";
import {
  Dialog as BaseDialog,
  DialogContent as BaseDialogContent,
} from "../components/arc/dialog/dialog";
import { Tooltip as BaseTooltip } from "../components/arc/tooltip/tooltip";
import {
  ExpandingSearch as BaseExpandingSearch,
  type ExpandingSearchItem,
  type ExpandingSearchProps,
} from "../components/arc/expanding-search/expanding-search";
import { Badge as BaseBadge } from "../vendor/arc/registry/components/badge/badge";
import { Alert as BaseAlert } from "../vendor/arc/registry/components/alert/alert";
import "./arc.css";

export { motionTokens } from "../components/arc/motion-tokens";
export { Tabs } from "../components/arc/tabs/tabs";
export { RadioGroup } from "../components/arc/radio-group/radio-group";
export { Select } from "../components/arc/select/select";
export { DropdownMenu } from "../components/arc/dropdown-menu/dropdown-menu";
export type { ExpandingSearchItem, ExpandingSearchProps };

export function Button({ className, ...props }: ComponentProps<typeof BaseButton>) {
  return <BaseButton {...props} className={["arc-ui", className].filter(Boolean).join(" ")} />;
}

export function Badge({ className, ...props }: ComponentProps<typeof BaseBadge>) {
  return <BaseBadge {...props} className={["arc-ui", className].filter(Boolean).join(" ")} />;
}

export function Alert(props: ComponentProps<typeof BaseAlert>) {
  return (
    <div className="arc-ui">
      <BaseAlert {...props} />
    </div>
  );
}

export function Input(props: ComponentProps<typeof BaseInput>) {
  return (
    <div className="arc-ui">
      <BaseInput {...props} />
    </div>
  );
}

export function Switch(props: ComponentProps<typeof BaseSwitch>) {
  return (
    <div className="arc-ui">
      <BaseSwitch {...props} />
    </div>
  );
}

export function SegmentedControl(props: ComponentProps<typeof BaseSegmentedControl>) {
  return (
    <div className="arc-ui">
      <BaseSegmentedControl {...props} />
    </div>
  );
}

export function Tooltip(props: ComponentProps<typeof BaseTooltip>) {
  return (
    <div className="arc-ui">
      <BaseTooltip {...props} />
    </div>
  );
}

export function Dialog(props: ComponentProps<typeof BaseDialog>) {
  return <BaseDialog {...props} />;
}

export function DialogContent({ className, ...props }: ComponentProps<typeof BaseDialogContent>) {
  return <BaseDialogContent {...props} className={["arc-ui", className].filter(Boolean).join(" ")} />;
}

export function EmptyState(props: ComponentProps<typeof BaseEmptyState>) {
  return (
    <div className="arc-ui">
      <BaseEmptyState {...props} />
    </div>
  );
}

export function ExpandingSearch({ className, ...props }: ExpandingSearchProps) {
  return <BaseExpandingSearch {...props} className={["arc-ui", className].filter(Boolean).join(" ")} />;
}
