import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

type PositionerProps = ComponentProps<typeof MenuPrimitive.Positioner>;

export const Menu = MenuPrimitive.Root;
export const MenuTrigger = MenuPrimitive.Trigger;

export function MenuContent({
  className,
  anchor,
  align = "end",
  side = "bottom",
  sideOffset = 6,
  children,
  ...props
}: Omit<ComponentProps<typeof MenuPrimitive.Popup>, "className"> &
  Pick<PositionerProps, "align" | "side" | "sideOffset" | "anchor"> & {
    className?: string;
  }) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner
        anchor={anchor}
        align={align}
        side={side}
        sideOffset={sideOffset}
        className="ui-menu-positioner"
      >
        <MenuPrimitive.Popup
          {...props}
          className={cn("ui-menu-popup", className)}
        >
          {children}
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

export function MenuItem({
  className,
  danger = false,
  confirming = false,
  ...props
}: Omit<ComponentProps<typeof MenuPrimitive.Item>, "className"> & {
  className?: string;
  danger?: boolean;
  confirming?: boolean;
}) {
  return (
    <MenuPrimitive.Item
      {...props}
      className={cn(
        "ui-menu-item",
        danger && "is-danger",
        confirming && "is-confirming",
        className,
      )}
    />
  );
}

export function MenuSeparator({
  className,
  ...props
}: Omit<ComponentProps<typeof MenuPrimitive.Separator>, "className"> & {
  className?: string;
}) {
  return (
    <MenuPrimitive.Separator
      {...props}
      className={cn("ui-menu-separator", className)}
    />
  );
}
