import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import { menuPointAnchor, menuRectAnchor, type MenuAnchor } from "@/components/ui/menu";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";

const INTERACTIVE_SELECTOR = "button,input,select,[role='menu'],[role='menuitem']";

function isInteractiveTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest(INTERACTIVE_SELECTOR));
}

export function useCardMenu(
  renaming: boolean,
  onSelect: () => void,
  cardRef: RefObject<HTMLElement | null>,
) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const inlineEditActiveRef = useRef(renaming);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const suppressFocusReturnRef = useRef(false);

  useEffect(() => {
    inlineEditActiveRef.current = renaming;
  }, [renaming]);

  const onOpenChange = (open: boolean) => {
    setMenuOpen(open);
    if (!open) {
      setConfirmDelete(false);
      setMenuAnchor(null);
    }
  };

  const openAtPoint = (event: MouseEvent<HTMLElement>) => {
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    onSelect();
    suppressFocusReturnRef.current = false;
    returnFocusRef.current = cardRef.current;
    setMenuAnchor(menuPointAnchor(event.clientX, event.clientY));
    setConfirmDelete(false);
    setMenuOpen(true);
  };

  const openFromKeyboard = (event: KeyboardEvent<HTMLElement>) => {
    const requested = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
    if (!requested || event.target !== event.currentTarget) return false;
    if (shouldPreserveNativeContextMenuForKeyboard(event.currentTarget)) return false;
    const card = cardRef.current;
    if (!card) return false;
    event.preventDefault();
    event.stopPropagation();
    onSelect();
    suppressFocusReturnRef.current = false;
    returnFocusRef.current = card;
    setMenuAnchor(menuRectAnchor(card.getBoundingClientRect()));
    setConfirmDelete(false);
    setMenuOpen(true);
    return true;
  };

  const prepareTrigger = () => {
    suppressFocusReturnRef.current = false;
    returnFocusRef.current = null;
    setMenuAnchor(null);
  };

  const handoffFocus = () => {
    suppressFocusReturnRef.current = true;
  };

  const finalFocus = () => {
    if (inlineEditActiveRef.current || suppressFocusReturnRef.current) return false;
    return returnFocusRef.current ?? true;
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
    handoffFocus,
    finalFocus,
  };
}

export type CardMenu = ReturnType<typeof useCardMenu>;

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

export function cardInteractions(baseClass: string, options: CardInteractionOptions) {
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
