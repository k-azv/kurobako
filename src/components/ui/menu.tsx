import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { cn } from "@/lib/utils";
import { focusConnectedElement, isConnectedFocusable } from "@/lib/focus";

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

type MenuContentBaseProps = Omit<ComponentProps<typeof MenuPrimitive.Popup>, "className"> &
  Pick<PositionerProps, "align" | "side" | "sideOffset">;

export type MenuContentProps = MenuContentBaseProps & {
  className?: string;
  anchor?: MenuAnchor;
  container?: ComponentProps<typeof MenuPrimitive.Portal>["container"];
  open?: boolean;
  "data-testid"?: string;
};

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
}: MenuContentProps): ReactElement {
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

export type MenuItemProps = Omit<ComponentProps<typeof MenuPrimitive.Item>, "className"> & {
  className?: string;
  danger?: boolean;
  confirming?: boolean;
  testID?: string;
  icon?: ReactNode;
};

export function MenuItem({
  className,
  danger = false,
  confirming = false,
  testID,
  icon,
  children,
  ...props
}: MenuItemProps): ReactElement {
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

type MenuSeparatorProps = Omit<ComponentProps<typeof MenuPrimitive.Separator>, "className"> & {
  className?: string;
};

export function MenuSeparator({ className, ...props }: MenuSeparatorProps): ReactElement {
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
}: ContextMenuProps): ReactElement {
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

export interface MenuFocusReturnOptions {
  readonly menuKey: unknown;
  readonly returnFocus: Element | null;
  readonly fallbackFocus?: Element | null;
  readonly blockReturn?: () => boolean;
}

export interface MenuFocusReturn {
  readonly handoff: () => void;
  readonly reset: () => void;
  readonly finalFocus: () => boolean | HTMLElement;
}

export function useMenuFocusReturn({
  menuKey,
  returnFocus,
  fallbackFocus,
  blockReturn,
}: MenuFocusReturnOptions): MenuFocusReturn {
  const suppressReturn = useRef(false);

  useEffect(() => {
    suppressReturn.current = false;
  }, [menuKey]);

  const reset = useCallback((): void => {
    suppressReturn.current = false;
  }, []);

  const handoff = useCallback((): void => {
    suppressReturn.current = true;
  }, []);

  const finalFocus = useCallback((): boolean | HTMLElement => {
    if (suppressReturn.current || blockReturn?.()) return false;
    let target = null;
    if (isConnectedFocusable(returnFocus)) {
      target = returnFocus;
    } else if (fallbackFocus && isConnectedFocusable(fallbackFocus)) {
      target = fallbackFocus;
    }
    if (target instanceof HTMLElement) return target;
    if (target) {
      const svgTarget = target as SVGElement;
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (
          active instanceof Element &&
          active !== document.body &&
          active.isConnected &&
          !active.closest(".ui-menu-popup")
        ) {
          return;
        }
        focusConnectedElement(svgTarget);
      });
    }
    return true;
  }, [blockReturn, fallbackFocus, returnFocus]);

  return { handoff, reset, finalFocus };
}

function useMenuEntryFocus(
  popupRef: React.RefObject<HTMLDivElement | null>,
  open: boolean | undefined,
): void {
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
