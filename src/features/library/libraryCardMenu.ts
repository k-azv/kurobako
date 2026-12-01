import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  menuPointAnchor,
  menuRectAnchor,
  useMenuFocusReturn,
  type MenuAnchor,
} from "@/components/ui/menu";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";

const INTERACTIVE_SELECTOR = "button,input,select,[role='menu'],[role='menuitem']";

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(INTERACTIVE_SELECTOR));
}

export interface CardMenu {
  readonly menuOpen: boolean;
  readonly menuAnchor: MenuAnchor | null;
  readonly confirmDelete: boolean;
  readonly setConfirmDelete: Dispatch<SetStateAction<boolean>>;
  readonly inlineEditActiveRef: RefObject<boolean>;
  onOpenChange(open: boolean): void;
  openAtPoint(event: MouseEvent<HTMLElement>): void;
  openFromKeyboard(event: KeyboardEvent<HTMLElement>): boolean;
  prepareTrigger(): void;
  handoffFocus(): void;
  finalFocus(): boolean | HTMLElement;
}

export function useCardMenu(
  renaming: boolean,
  onSelect: () => void,
  cardRef: RefObject<HTMLElement | null>,
): CardMenu {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const inlineEditActiveRef = useRef(renaming);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const focusReturn = useMenuFocusReturn({
    menuKey: menuAnchor,
    returnFocus: returnFocusRef.current,
    blockReturn: () => inlineEditActiveRef.current,
  });

  useEffect(() => {
    inlineEditActiveRef.current = renaming;
  }, [renaming]);

  const onOpenChange = (open: boolean): void => {
    setMenuOpen(open);
    if (!open) {
      setConfirmDelete(false);
      setMenuAnchor(null);
    }
  };

  const openAtPoint = (event: MouseEvent<HTMLElement>): void => {
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    onSelect();
    focusReturn.reset();
    returnFocusRef.current = cardRef.current;
    setMenuAnchor(menuPointAnchor(event.clientX, event.clientY));
    setConfirmDelete(false);
    setMenuOpen(true);
  };

  const openFromKeyboard = (event: KeyboardEvent<HTMLElement>): boolean => {
    const requested = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
    if (!requested || event.target !== event.currentTarget) return false;
    if (shouldPreserveNativeContextMenuForKeyboard(event.currentTarget)) return false;
    const card = cardRef.current;
    if (!card) return false;
    event.preventDefault();
    event.stopPropagation();
    onSelect();
    focusReturn.reset();
    returnFocusRef.current = card;
    setMenuAnchor(menuRectAnchor(card.getBoundingClientRect()));
    setConfirmDelete(false);
    setMenuOpen(true);
    return true;
  };

  const prepareTrigger = (): void => {
    focusReturn.reset();
    returnFocusRef.current = null;
    setMenuAnchor(null);
  };

  return {
    menuOpen,
    menuAnchor,
    confirmDelete,
    setConfirmDelete,
    inlineEditActiveRef,
    onOpenChange,
    openAtPoint,
    openFromKeyboard,
    prepareTrigger,
    handoffFocus: focusReturn.handoff,
    finalFocus: focusReturn.finalFocus,
  };
}

type CardInteractionOptions = {
  selected?: boolean;
  cut?: boolean;
  renaming?: boolean;
  onSelect: () => void;
  onActivate: () => void;
  onBeginDrag: (event: PointerEvent<HTMLElement>) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  onContextMenuFromKeyboard: (event: KeyboardEvent<HTMLElement>) => boolean;
};

export interface CardInteractions {
  readonly className: string;
  readonly role: "group";
  readonly tabIndex: number;
  onClick(event: MouseEvent<HTMLElement>): void;
  onDoubleClick(event: MouseEvent<HTMLElement>): void;
  onPointerDown(event: PointerEvent<HTMLElement>): void;
  onContextMenu(event: MouseEvent<HTMLElement>): void;
  onKeyDown(event: KeyboardEvent<HTMLElement>): void;
}

export function cardInteractions(
  baseClass: string,
  options: CardInteractionOptions,
): CardInteractions {
  return {
    className: [baseClass, options.selected ? "is-selected" : "", options.cut ? "is-cut" : ""]
      .filter(Boolean)
      .join(" "),
    role: "group" as const,
    tabIndex: 0,
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (!isInteractiveTarget(event.target)) options.onSelect();
    },
    onDoubleClick: (event: MouseEvent<HTMLElement>) => {
      if (!isInteractiveTarget(event.target)) options.onActivate();
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (!options.renaming && !isInteractiveTarget(event.target)) {
        options.onBeginDrag(event);
      }
    },
    onContextMenu: options.onContextMenu,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (options.onContextMenuFromKeyboard(event)) return;
      if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        options.onActivate();
      }
    },
  };
}
