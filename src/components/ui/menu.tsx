import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { useEffect, useMemo, useRef, type ComponentProps, type ReactNode } from "react";
import { cn } from "@/lib/utils";

type PositionerProps = ComponentProps<typeof MenuPrimitive.Positioner>;
type PositionerAnchor = NonNullable<PositionerProps["anchor"]>;

export type MenuAnchor =
  | PositionerAnchor
  | { kind: "point"; x: number; y: number }
  | { kind: "rect"; rect: DOMRectReadOnly };

export const Menu = MenuPrimitive.Root;
export const MenuTrigger = MenuPrimitive.Trigger;

export function menuPointAnchor(left: number, top: number): MenuAnchor {
  return { kind: "point", x: left, y: top };
}

export function menuRectAnchor(rect: DOMRectReadOnly): MenuAnchor {
  return { kind: "rect", rect };
}

export function MenuContent({
  className,
  anchor,
  align = "end",
  side = "bottom",
  sideOffset = 6,
  container,
  open,
  "data-testid": testID,
  children,
  ...props
}: Omit<ComponentProps<typeof MenuPrimitive.Popup>, "className"> &
  Pick<PositionerProps, "align" | "side" | "sideOffset"> & {
    className?: string;
    anchor?: MenuAnchor;
    container?: ComponentProps<typeof MenuPrimitive.Portal>["container"];
    open?: boolean;
    "data-testid"?: string;
  }) {
  const popupRef = useRef<HTMLDivElement>(null);
  const resolvedAnchor = useMemo(() => resolveMenuAnchor(anchor), [anchor]);
  useMenuEntryFocus(popupRef, open);
  return (
    <MenuPrimitive.Portal container={container}>
      <MenuPrimitive.Positioner
        anchor={resolvedAnchor}
        align={align}
        side={side}
        sideOffset={sideOffset}
        className="ui-menu-positioner"
      >
        <MenuPrimitive.Popup
          {...props}
          ref={popupRef}
          data-testid={testID}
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
  testID,
  icon,
  children,
  ...props
}: Omit<ComponentProps<typeof MenuPrimitive.Item>, "className"> & {
  className?: string;
  danger?: boolean;
  confirming?: boolean;
  testID?: string;
  icon?: ReactNode;
}) {
  return (
    <MenuPrimitive.Item
      {...props}
      data-testid={testID}
      className={cn(
        "ui-menu-item",
        danger && "is-danger",
        confirming && "is-confirming",
        className,
      )}
    >
      {icon}
      {children}
    </MenuPrimitive.Item>
  );
}

export function MenuSeparator({
  className,
  ...props
}: Omit<ComponentProps<typeof MenuPrimitive.Separator>, "className"> & {
  className?: string;
}) {
  return <MenuPrimitive.Separator {...props} className={cn("ui-menu-separator", className)} />;
}

type ContextMenuProps = Omit<ComponentProps<typeof MenuPrimitive.Root>, "children"> & {
  anchor: MenuAnchor;
  children: ReactNode;
  className?: string;
  align?: PositionerProps["align"];
  side?: PositionerProps["side"];
  sideOffset?: number;
  finalFocus?: ComponentProps<typeof MenuPrimitive.Popup>["finalFocus"];
  container?: ComponentProps<typeof MenuPrimitive.Portal>["container"];
  testID?: string;
  ariaLabel?: string;
};

/**
 * Renders a triggerless context menu. Keep `open` controlled so focus entry can run after the
 * portal mounts; `finalFocus` owns focus restoration when the owning layer closes the menu.
 */
export function ContextMenu({
  anchor,
  children,
  className,
  align = "start",
  side = "bottom",
  sideOffset = 0,
  finalFocus,
  container,
  testID,
  ariaLabel,
  open,
  ...rootProps
}: ContextMenuProps) {
  return (
    <Menu {...rootProps} open={open}>
      <MenuContent
        anchor={anchor}
        align={align}
        side={side}
        sideOffset={sideOffset}
        className={className}
        finalFocus={finalFocus}
        container={container}
        open={open}
        data-testid={testID}
        aria-label={ariaLabel}
      >
        {children}
      </MenuContent>
    </Menu>
  );
}

function useMenuEntryFocus(
  popupRef: React.RefObject<HTMLDivElement | null>,
  open: boolean | undefined,
) {
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const popup = popupRef.current;
      if (!popup) return;
      const firstEnabled = Array.from(
        popup.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find(
        (item) =>
          !item.hasAttribute("data-disabled") && item.getAttribute("aria-disabled") !== "true",
      );
      (firstEnabled ?? popup).focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, popupRef]);
}

function resolveMenuAnchor(anchor: MenuAnchor | undefined): PositionerAnchor | null {
  if (!anchor) return null;
  if (!isGeneratedAnchor(anchor)) return anchor;
  const rect =
    anchor.kind === "point"
      ? new DOMRect(anchor.x, anchor.y, 0, 0)
      : new DOMRect(anchor.rect.x, anchor.rect.y, anchor.rect.width, anchor.rect.height);
  return {
    getBoundingClientRect: () => rect,
  };
}

function isGeneratedAnchor(
  anchor: MenuAnchor,
): anchor is { kind: "point"; x: number; y: number } | { kind: "rect"; rect: DOMRectReadOnly } {
  return (
    typeof anchor === "object" &&
    anchor !== null &&
    "kind" in anchor &&
    (anchor.kind === "point" || anchor.kind === "rect")
  );
}
