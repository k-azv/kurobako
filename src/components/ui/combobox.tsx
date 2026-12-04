import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import type { ComponentProps, ReactNode } from "react";
import { Search } from "./icons";
import { cn } from "@/lib/utils";

type PositionerProps = ComponentProps<typeof ComboboxPrimitive.Positioner>;

export const ComboboxRoot = ComboboxPrimitive.Root;
export const ComboboxCollection = ComboboxPrimitive.Collection;

export function ComboboxTrigger({
  className,
  ...props
}: Omit<ComponentProps<typeof ComboboxPrimitive.Trigger>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return <ComboboxPrimitive.Trigger {...props} className={cn("ui-combobox-trigger", className)} />;
}

type ComboboxSearchProps = ComponentProps<typeof ComboboxPrimitive.Input> & {
  children?: ReactNode;
  className?: string;
};

/**
 * Renders the filter input inside the popup with an optional trailing action.
 * The input owns the search query; the wrapper is presentational only.
 */
export function ComboboxSearch({
  children,
  className,
  ...props
}: ComboboxSearchProps): React.JSX.Element {
  return (
    <div className="ui-combobox-search">
      <Search size={12} aria-hidden="true" />
      <ComboboxPrimitive.Input {...props} className={cn("ui-combobox-input", className)} />
      {children}
    </div>
  );
}

type ComboboxPopupProps = Omit<ComponentProps<typeof ComboboxPrimitive.Popup>, "className"> &
  Pick<PositionerProps, "align" | "side" | "sideOffset"> & {
    className?: string;
  };

export function ComboboxPopup({
  align = "start",
  side = "bottom",
  sideOffset = 8,
  className,
  ...props
}: ComboboxPopupProps): React.JSX.Element {
  return (
    <ComboboxPrimitive.Portal>
      <ComboboxPrimitive.Positioner
        align={align}
        side={side}
        sideOffset={sideOffset}
        className="ui-combobox-positioner"
      >
        <ComboboxPrimitive.Popup {...props} className={cn("ui-combobox-popup", className)} />
      </ComboboxPrimitive.Positioner>
    </ComboboxPrimitive.Portal>
  );
}

export function ComboboxList({
  className,
  ...props
}: Omit<ComponentProps<typeof ComboboxPrimitive.List>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return <ComboboxPrimitive.List {...props} className={cn("ui-combobox-list", className)} />;
}

export function ComboboxGroup({
  className,
  ...props
}: Omit<ComponentProps<typeof ComboboxPrimitive.Group>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return <ComboboxPrimitive.Group {...props} className={cn("ui-combobox-group", className)} />;
}

export function ComboboxGroupLabel({
  className,
  ...props
}: Omit<ComponentProps<typeof ComboboxPrimitive.GroupLabel>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return (
    <ComboboxPrimitive.GroupLabel {...props} className={cn("ui-combobox-group-label", className)} />
  );
}

export function ComboboxItem({
  className,
  ...props
}: Omit<ComponentProps<typeof ComboboxPrimitive.Item>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return <ComboboxPrimitive.Item {...props} className={cn("ui-combobox-item", className)} />;
}

export function ComboboxEmpty({
  className,
  ...props
}: Omit<ComponentProps<typeof ComboboxPrimitive.Empty>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return <ComboboxPrimitive.Empty {...props} className={cn("ui-combobox-empty", className)} />;
}

export function ComboboxStatus({
  className,
  ...props
}: Omit<ComponentProps<typeof ComboboxPrimitive.Status>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return <ComboboxPrimitive.Status {...props} className={cn("ui-combobox-status", className)} />;
}
