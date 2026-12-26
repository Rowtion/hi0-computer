// Hi0 Design System v2 — Official UI Primitives Entry
// All product views MUST import UI primitives and motionTokens from `src/ui`.
import type { ComponentProps } from "react";
import {
  Button as BaseButton,
  IconButton as BaseIconButton,
  type ButtonProps,
  type IconButtonProps,
} from "../components/arc/button/button";
import { Input as BaseInput } from "../components/arc/input/input";
import {
  Textarea as BaseTextarea,
  type TextareaProps,
} from "../components/arc/textarea/textarea";
import {
  PasswordField as BasePasswordField,
  type PasswordFieldProps,
} from "../components/arc/password-field/password-field";
import {
  Select as BaseSelect,
  type SelectOption,
  type SelectProps,
} from "../components/arc/select/select";
import { Switch as BaseSwitch } from "../components/arc/switch/switch";
import { Checkbox as BaseCheckbox } from "../components/arc/checkbox/checkbox";
import { EmptyState as BaseEmptyState } from "../components/arc/empty-state/empty-state";
import BaseSegmentedControl from "../components/arc/segmented-control/segmented-control";
import {
  Dialog as BaseDialog,
  DialogContent as BaseDialogContent,
  OverlayDialog as BaseOverlayDialog,
  type OverlayDialogProps,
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
export {
  LiveAnnouncerProvider,
  useLiveAnnouncer,
  type AnnounceOptions,
  type AnnouncePoliteness,
} from "./live-announcer";
export { Tabs } from "../components/arc/tabs/tabs";
export { RadioGroup } from "../components/arc/radio-group/radio-group";
export { DropdownMenu } from "../components/arc/dropdown-menu/dropdown-menu";
export type {
  ButtonProps,
  ExpandingSearchItem,
  ExpandingSearchProps,
  IconButtonProps,
  OverlayDialogProps,
  PasswordFieldProps,
  SelectOption,
  SelectProps,
  TextareaProps,
};
import {
  ConfirmAlertDialog as BaseConfirmAlertDialog,
  type ConfirmAlertDialogProps,
} from "./a11y-primitives";
export {
  ChromeButton,
  Combobox,
  DisclosureButton,
  InertLayer,
  useInertSubtree,
  useViewFocusTransition,
  VisuallyHidden,
  StatusBadge,
  ToggleButton,
  ResourceMeter,
  useRovingList,
  type ChromeButtonProps,
  type DisclosureButtonProps,
  type VisuallyHiddenProps,
  type StatusBadgeProps,
  type ToggleButtonProps,
  type ResourceMeterProps,
} from "./a11y-primitives";

export function Button(props: ButtonProps) {
  return <BaseButton {...props} className={["arc-ui", props.className].filter(Boolean).join(" ")} />;
}

export function ConfirmAlertDialog(props: Omit<ConfirmAlertDialogProps, "ActionButton">) {
  return <BaseConfirmAlertDialog {...props} ActionButton={Button} />;
}

export function IconButton(props: IconButtonProps) {
  return (
    <BaseIconButton {...props} className={["arc-ui", props.className].filter(Boolean).join(" ")} />
  );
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

export function Textarea(props: ComponentProps<typeof BaseTextarea>) {
  return (
    <div className="arc-ui">
      <BaseTextarea {...props} />
    </div>
  );
}

export function PasswordField(props: ComponentProps<typeof BasePasswordField>) {
  return (
    <div className="arc-ui">
      <BasePasswordField {...props} />
    </div>
  );
}

function SelectField(props: ComponentProps<typeof BaseSelect>) {
  return (
    <div className="arc-ui">
      <BaseSelect {...props} />
    </div>
  );
}

const Select = Object.assign(SelectField, {
  Root: BaseSelect.Root,
  Trigger: BaseSelect.Trigger,
  Value: BaseSelect.Value,
  Icon: BaseSelect.Icon,
  Portal: BaseSelect.Portal,
  Content: BaseSelect.Content,
  Viewport: BaseSelect.Viewport,
  Item: BaseSelect.Item,
  ItemText: BaseSelect.ItemText,
  ItemIndicator: BaseSelect.ItemIndicator,
});

export { Select };

export function Switch(props: ComponentProps<typeof BaseSwitch>) {
  return (
    <div className="arc-ui">
      <BaseSwitch {...props} />
    </div>
  );
}

export function Checkbox({ className, ...props }: ComponentProps<typeof BaseCheckbox>) {
  return <BaseCheckbox {...props} className={["arc-ui", className].filter(Boolean).join(" ")} />;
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

export function OverlayDialog(props: OverlayDialogProps) {
  return <BaseOverlayDialog {...props} />;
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
