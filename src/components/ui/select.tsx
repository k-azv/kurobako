import { Select as SelectPrimitive } from "@base-ui/react/select";
import type { ComponentProps } from "react";
import { Check, ChevronDown } from "./icons";
import { cn } from "@/lib/utils";

type PositionerProps = ComponentProps<typeof SelectPrimitive.Positioner>;

export const Select = SelectPrimitive.Root;
export const SelectValue = SelectPrimitive.Value;

export function SelectTrigger({
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof SelectPrimitive.Trigger>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return (
    <SelectPrimitive.Trigger {...props} className={cn("ui-select-trigger", className)}>
      {children}
      <SelectPrimitive.Icon className="ui-select-icon">
        <ChevronDown size={14} />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectContent({
  className,
  align = "start",
  side = "bottom",
  sideOffset = 6,
  alignItemWithTrigger,
  children,
  ...props
}: Omit<ComponentProps<typeof SelectPrimitive.Popup>, "className"> &
  Pick<PositionerProps, "align" | "side" | "sideOffset" | "alignItemWithTrigger"> & {
    className?: string;
  }): React.JSX.Element {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Positioner
        align={align}
        side={side}
        sideOffset={sideOffset}
        alignItemWithTrigger={alignItemWithTrigger}
        className="ui-select-positioner"
      >
        <SelectPrimitive.Popup {...props} className={cn("ui-select-popup", className)}>
          <SelectPrimitive.List className="ui-select-list">{children}</SelectPrimitive.List>
        </SelectPrimitive.Popup>
      </SelectPrimitive.Positioner>
    </SelectPrimitive.Portal>
  );
}

export function SelectItem({
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof SelectPrimitive.Item>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return (
    <SelectPrimitive.Item {...props} className={cn("ui-select-item", className)}>
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator className="ui-select-indicator">
        <Check size={13} aria-hidden="true" />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );
}
