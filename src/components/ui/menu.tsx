import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { cn } from "@/lib/utils";
import { focusConnectedElement, isConnectedFocusable } from "@/lib/focus";
import { Check, ChevronRight } from "@/components/ui/icons";

type PositionerProps = ComponentProps<typeof MenuPrimitive.Positioner>;
type PositionerAnchor = NonNullable<PositionerProps["anchor"]>;

export type MenuAnchor =
  | PositionerAnchor
  | { kind: "point"; x: number; y: number }
  | { kind: "rect"; rect: DOMRectReadOnly };

export const Menu = MenuPrimitive.Root;
export const MenuTrigger = MenuPrimitive.Trigger;
export const MenuRadioGroup = MenuPrimitive.RadioGroup;

const SUBMENU_DEFAULT_CLOSE_DELAY_MS = 260;
const SUBMENU_DEFAULT_SIDE_OFFSET = 2;
const SUBMENU_AIM_IDLE_MS = 320;
const SUBMENU_AIM_POPUP_TOLERANCE_PX = 2;
const SUBMENU_AIM_EDGE_EXPAND_PX = 12;

interface PointerPoint {
  readonly x: number;
  readonly y: number;
}

interface MenuSubmenuAimContextValue {
  readonly triggerRef: RefObject<HTMLElement | null>;
  readonly popupRef: RefObject<HTMLDivElement | null>;
  readonly recordTriggerPointer: (clientX: number, clientY: number) => void;
}

const MenuSubmenuAimContext = createContext<MenuSubmenuAimContextValue | null>(null);

export type MenuSubmenuProps = ComponentProps<typeof MenuPrimitive.SubmenuRoot>;

/**
 * Workaround for @base-ui/react 1.9.0 submenu hover closing:
 * - safePolygon closes immediately when diagonal pointer movement drops below 0.1 px/ms or stalls > 40ms.
 * - MenuPositioner starts closeTimeout on parent itemhover and never clears it when the pointer enters the submenu popup.
 * Without this guard, moving diagonally from a submenu trigger across sibling items/gap to lower items
 * flashes the submenu closed mid-flight or closes it after closeDelay via stale `sibling-open`.
 * Guarded by tests/canvasVideoExtractFrame.test.tsx and scripts/e2e/suites/video_editing.py.
 */
export function MenuSubmenu({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  actionsRef: callerActionsRef,
  children,
  ...props
}: MenuSubmenuProps): ReactElement {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const open = openProp ?? uncontrolledOpen;
  const triggerRef = useRef<HTMLElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const pointerRef = useRef<PointerPoint | null>(null);
  const leaveAnchorRef = useRef<PointerPoint | null>(null);
  const lastMoveAtRef = useRef(0);
  const deferredCloseRef = useRef(false);
  const idleTimerRef = useRef<number | null>(null);
  const internalActionsRef = useRef<MenuPrimitive.Root.Actions | null>(null);

  const mergedActionsRef = useMemo<RefObject<MenuPrimitive.Root.Actions | null>>(
    () => ({
      get current() {
        return internalActionsRef.current;
      },
      set current(value: MenuPrimitive.Root.Actions | null) {
        internalActionsRef.current = value;
        if (callerActionsRef) callerActionsRef.current = value;
      },
    }),
    [callerActionsRef],
  );

  const clearIdleTimer = useCallback((): void => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  const closeSubmenu = useCallback((): void => {
    clearIdleTimer();
    deferredCloseRef.current = false;
    internalActionsRef.current?.close();
  }, [clearIdleTimer]);

  const scheduleIdleClose = useCallback(
    (delayMs: number): void => {
      clearIdleTimer();
      idleTimerRef.current = window.setTimeout(
        () => {
          idleTimerRef.current = null;
          if (!deferredCloseRef.current) return;
          const point = pointerRef.current;
          const trigger = triggerRef.current;
          const popup = popupRef.current;
          if (
            point &&
            ((trigger && isPointInRect(point, trigger.getBoundingClientRect())) ||
              (popup &&
                isPointInRect(
                  point,
                  popup.getBoundingClientRect(),
                  SUBMENU_AIM_POPUP_TOLERANCE_PX,
                )))
          ) {
            deferredCloseRef.current = false;
            return;
          }
          closeSubmenu();
        },
        Math.max(0, delayMs),
      );
    },
    [clearIdleTimer, closeSubmenu],
  );

  const recordTriggerPointer = useCallback((clientX: number, clientY: number): void => {
    const point = { x: clientX, y: clientY };
    pointerRef.current = point;
    leaveAnchorRef.current = point;
    lastMoveAtRef.current = Date.now();
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const handleMove = (event: MouseEvent): void => {
      const point = { x: event.clientX, y: event.clientY };
      pointerRef.current = point;
      lastMoveAtRef.current = Date.now();
      const trigger = triggerRef.current;
      const popup = popupRef.current;
      if (trigger && isPointInRect(point, trigger.getBoundingClientRect())) {
        leaveAnchorRef.current = point;
        deferredCloseRef.current = false;
        clearIdleTimer();
        return;
      }
      if (
        popup &&
        isPointInRect(point, popup.getBoundingClientRect(), SUBMENU_AIM_POPUP_TOLERANCE_PX)
      ) {
        deferredCloseRef.current = false;
        clearIdleTimer();
        return;
      }
      if (!deferredCloseRef.current) return;
      if (
        trigger &&
        popup &&
        isParentMenuPopupOpen(trigger) &&
        isPointInSubmenuAimZone(
          point,
          leaveAnchorRef.current,
          trigger.getBoundingClientRect(),
          popup.getBoundingClientRect(),
        )
      ) {
        scheduleIdleClose(SUBMENU_AIM_IDLE_MS);
        return;
      }
      closeSubmenu();
    };
    document.addEventListener("pointermove", handleMove, true);
    document.addEventListener("mousemove", handleMove, true);
    return () => {
      document.removeEventListener("pointermove", handleMove, true);
      document.removeEventListener("mousemove", handleMove, true);
      clearIdleTimer();
      pointerRef.current = null;
      leaveAnchorRef.current = null;
      lastMoveAtRef.current = 0;
      deferredCloseRef.current = false;
    };
  }, [clearIdleTimer, closeSubmenu, open, scheduleIdleClose]);

  const handleOpenChange = useCallback<NonNullable<MenuSubmenuProps["onOpenChange"]>>(
    (nextOpen, eventDetails) => {
      if (
        !nextOpen &&
        (eventDetails.reason === "trigger-hover" || eventDetails.reason === "sibling-open")
      ) {
        const trigger = triggerRef.current;
        const popup = popupRef.current;
        const point = pointerRef.current;
        if (isParentMenuPopupOpen(trigger) && point) {
          if (
            popup &&
            isPointInRect(point, popup.getBoundingClientRect(), SUBMENU_AIM_POPUP_TOLERANCE_PX)
          ) {
            deferredCloseRef.current = false;
            clearIdleTimer();
            eventDetails.cancel();
            return;
          }
          if (trigger && isPointInRect(point, trigger.getBoundingClientRect())) {
            deferredCloseRef.current = false;
            clearIdleTimer();
            eventDetails.cancel();
            return;
          }
          const elapsed = Date.now() - lastMoveAtRef.current;
          if (
            trigger &&
            popup &&
            elapsed < SUBMENU_AIM_IDLE_MS &&
            isPointInSubmenuAimZone(
              point,
              leaveAnchorRef.current,
              trigger.getBoundingClientRect(),
              popup.getBoundingClientRect(),
            )
          ) {
            deferredCloseRef.current = true;
            scheduleIdleClose(SUBMENU_AIM_IDLE_MS - elapsed);
            eventDetails.cancel();
            return;
          }
        }
      }
      if (!nextOpen) {
        clearIdleTimer();
        deferredCloseRef.current = false;
      }
      onOpenChange?.(nextOpen, eventDetails);
      if (openProp === undefined && !eventDetails.isCanceled) {
        setUncontrolledOpen(nextOpen);
      }
    },
    [clearIdleTimer, onOpenChange, openProp, scheduleIdleClose],
  );

  const aimContext = useMemo<MenuSubmenuAimContextValue>(
    () => ({ triggerRef, popupRef, recordTriggerPointer }),
    [recordTriggerPointer],
  );

  return (
    <MenuSubmenuAimContext.Provider value={aimContext}>
      <MenuPrimitive.SubmenuRoot
        {...props}
        open={openProp}
        defaultOpen={defaultOpen}
        onOpenChange={handleOpenChange}
        actionsRef={mergedActionsRef}
      >
        {children}
      </MenuPrimitive.SubmenuRoot>
    </MenuSubmenuAimContext.Provider>
  );
}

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

export type MenuRadioItemProps = Omit<
  ComponentProps<typeof MenuPrimitive.RadioItem>,
  "className"
> & {
  className?: string;
  testID?: string;
  icon?: ReactNode;
};

export function MenuRadioItem({
  className,
  testID,
  icon,
  closeOnClick = true,
  children,
  ...props
}: MenuRadioItemProps): ReactElement {
  return (
    <MenuPrimitive.RadioItem
      {...props}
      closeOnClick={closeOnClick}
      data-testid={testID}
      className={cn("ui-menu-item", className)}
    >
      {icon}
      {children}
      <MenuPrimitive.RadioItemIndicator className="ui-menu-radio-check" aria-hidden="true">
        <Check size={14} />
      </MenuPrimitive.RadioItemIndicator>
    </MenuPrimitive.RadioItem>
  );
}

type MenuSeparatorProps = Omit<ComponentProps<typeof MenuPrimitive.Separator>, "className"> & {
  className?: string;
};

export function MenuSeparator({ className, ...props }: MenuSeparatorProps): ReactElement {
  return <MenuPrimitive.Separator {...props} className={cn("ui-menu-separator", className)} />;
}

export type MenuSubmenuTriggerProps = Omit<
  ComponentProps<typeof MenuPrimitive.SubmenuTrigger>,
  "className"
> & {
  className?: string;
  testID?: string;
  icon?: ReactNode;
};

export function MenuSubmenuTrigger({
  className,
  testID,
  icon,
  closeDelay = SUBMENU_DEFAULT_CLOSE_DELAY_MS,
  ref,
  onPointerMove,
  onMouseMove,
  children,
  ...props
}: MenuSubmenuTriggerProps): ReactElement {
  const aim = useContext(MenuSubmenuAimContext);
  const handleRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (aim) aim.triggerRef.current = node;
      assignRef(ref, node);
    },
    [aim, ref],
  );
  return (
    <MenuPrimitive.SubmenuTrigger
      {...props}
      ref={handleRef}
      closeDelay={closeDelay}
      data-testid={testID}
      className={cn("ui-menu-item ui-menu-submenu-trigger", className)}
      onPointerMove={(event) => {
        aim?.recordTriggerPointer(event.clientX, event.clientY);
        onPointerMove?.(event);
      }}
      onMouseMove={(event) => {
        aim?.recordTriggerPointer(event.clientX, event.clientY);
        onMouseMove?.(event);
      }}
    >
      {icon}
      {children}
      <ChevronRight size={14} className="ui-menu-submenu-arrow" aria-hidden="true" />
    </MenuPrimitive.SubmenuTrigger>
  );
}

export type MenuSubmenuContentProps = MenuContentBaseProps &
  Pick<PositionerProps, "alignOffset" | "collisionPadding"> & {
    className?: string;
    container?: ComponentProps<typeof MenuPrimitive.Portal>["container"];
    "data-testid"?: string;
  };

export function MenuSubmenuContent({
  className,
  align = "start",
  alignOffset = -4,
  side = "right",
  sideOffset = SUBMENU_DEFAULT_SIDE_OFFSET,
  collisionPadding = 8,
  container,
  "data-testid": testID,
  ref,
  children,
  ...props
}: MenuSubmenuContentProps): ReactElement {
  const aim = useContext(MenuSubmenuAimContext);
  const handleRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (aim) aim.popupRef.current = node;
      assignRef(ref, node);
    },
    [aim, ref],
  );
  return (
    <MenuPrimitive.Portal container={container}>
      <MenuPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className="ui-menu-positioner"
      >
        <MenuPrimitive.Popup
          {...props}
          ref={handleRef}
          data-testid={testID}
          className={cn("ui-menu-popup", className)}
        >
          {children}
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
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

/** 需受控传入 open 以便 portal 挂载后接管焦点，由 finalFocus 在关闭时恢复焦点 */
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
      const items = Array.from(
        popup.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]'),
      ).filter(
        (item) =>
          !item.hasAttribute("data-disabled") && item.getAttribute("aria-disabled") !== "true",
      );
      const checked = items.find(
        (item) =>
          item.getAttribute("role") === "menuitemradio" &&
          item.getAttribute("aria-checked") === "true",
      );
      (checked ?? items[0] ?? popup).focus({ preventScroll: true });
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

function assignRef<ElementType>(
  ref: Ref<ElementType> | undefined,
  value: ElementType | null,
): void {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

function hasPositiveBox(rect: DOMRectReadOnly): boolean {
  return rect.width > 0 && rect.height > 0;
}

function isPointInRect(point: PointerPoint, rect: DOMRectReadOnly, padding = 0): boolean {
  return (
    hasPositiveBox(rect) &&
    point.x >= rect.left - padding &&
    point.x <= rect.right + padding &&
    point.y >= rect.top - padding &&
    point.y <= rect.bottom + padding
  );
}

function pointSideSign(first: PointerPoint, second: PointerPoint, target: PointerPoint): number {
  return (
    (target.x - second.x) * (first.y - second.y) - (first.x - second.x) * (target.y - second.y)
  );
}

function isPointInTriangle(
  point: PointerPoint,
  apex: PointerPoint,
  edgeStart: PointerPoint,
  edgeEnd: PointerPoint,
): boolean {
  const s1 = pointSideSign(apex, edgeStart, point);
  const s2 = pointSideSign(edgeStart, edgeEnd, point);
  const s3 = pointSideSign(edgeEnd, apex, point);
  const hasNeg = s1 < 0 || s2 < 0 || s3 < 0;
  const hasPos = s1 > 0 || s2 > 0 || s3 > 0;
  return !(hasNeg && hasPos);
}

function isPointInSubmenuAimZone(
  point: PointerPoint,
  anchor: PointerPoint | null,
  triggerRect: DOMRectReadOnly,
  popupRect: DOMRectReadOnly,
): boolean {
  if (!hasPositiveBox(triggerRect) || !hasPositiveBox(popupRect)) return false;
  const opensLeft = popupRect.left + popupRect.width / 2 < triggerRect.left + triggerRect.width / 2;
  const nearX = opensLeft ? popupRect.right : popupRect.left;
  const triggerNearX = opensLeft ? triggerRect.left : triggerRect.right;
  const corridorLeft = Math.min(nearX, triggerNearX) - SUBMENU_AIM_POPUP_TOLERANCE_PX;
  const corridorRight = Math.max(nearX, triggerNearX) + SUBMENU_AIM_POPUP_TOLERANCE_PX;
  const corridorTop = Math.min(triggerRect.top, popupRect.top) - SUBMENU_AIM_EDGE_EXPAND_PX;
  const corridorBottom =
    Math.max(triggerRect.bottom, popupRect.bottom) + SUBMENU_AIM_EDGE_EXPAND_PX;
  if (
    point.x >= corridorLeft &&
    point.x <= corridorRight &&
    point.y >= corridorTop &&
    point.y <= corridorBottom
  ) {
    return true;
  }
  if (!anchor) return false;
  return isPointInTriangle(
    point,
    anchor,
    { x: nearX, y: popupRect.top - SUBMENU_AIM_EDGE_EXPAND_PX },
    { x: nearX, y: popupRect.bottom + SUBMENU_AIM_EDGE_EXPAND_PX },
  );
}

function isParentMenuPopupOpen(trigger: HTMLElement | null): boolean {
  if (!trigger?.isConnected) return false;
  const parentPopup = trigger.closest(".ui-menu-popup");
  if (!parentPopup?.isConnected) return false;
  if (parentPopup.hasAttribute("data-closed") || parentPopup.hasAttribute("data-ending-style")) {
    return false;
  }
  const positioner = parentPopup.closest(".ui-menu-positioner");
  if (positioner && (positioner.hasAttribute("hidden") || positioner.hasAttribute("inert"))) {
    return false;
  }
  return true;
}
