const nonTextInputTypes = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

type ContextMenuPoint = Pick<MouseEvent, "clientX" | "clientY" | "target">;

export function isNativeTextEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;

  const editable = target.closest("[contenteditable]");
  if (editable && editable.getAttribute("contenteditable") !== "false") {
    return true;
  }
  if (target.closest("textarea")) {
    return true;
  }
  const input = target.closest("input");
  return input instanceof HTMLInputElement && !nonTextInputTypes.has(input.type.toLowerCase());
}

export function shouldPreserveNativeContextMenu(event: ContextMenuPoint): boolean {
  if (isNativeTextEditingTarget(event.target)) return true;
  if (!(event.target instanceof Node)) return false;
  const ownerDocument = event.target instanceof Element ? event.target.ownerDocument : document;
  const selection = ownerDocument.defaultView?.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
  const hitNode = caretNodeAtPoint(ownerDocument, event.clientX, event.clientY);
  if (!hitNode) return false;
  for (let rangeIndex = 0; rangeIndex < selection.rangeCount; rangeIndex += 1) {
    const range = selection.getRangeAt(rangeIndex);
    if (range.toString().trim().length > 0 && range.intersectsNode(hitNode)) {
      return true;
    }
  }
  return false;
}

export function shouldPreserveNativeContextMenuForKeyboard(target: EventTarget | null): boolean {
  const focusTarget = target instanceof Element ? target : document.activeElement;
  return isNativeTextEditingTarget(focusTarget);
}

export function installDesktopContextMenuFallback(targetWindow: Window = window): () => void {
  const suppress = (event: MouseEvent) => {
    if (event.defaultPrevented || shouldPreserveNativeContextMenu(event)) return;
    event.preventDefault();
  };
  targetWindow.addEventListener("contextmenu", suppress);
  return () => targetWindow.removeEventListener("contextmenu", suppress);
}

function caretNodeAtPoint(document: Document, clientX: number, clientY: number): Node | null {
  const withCaretPosition = document as Document & {
    caretPositionFromPoint?: (left: number, top: number) => { offsetNode: Node } | null;
    caretRangeFromPoint?: (left: number, top: number) => Range | null;
  };
  const position = withCaretPosition.caretPositionFromPoint?.(clientX, clientY);
  if (position) return position.offsetNode;
  return withCaretPosition.caretRangeFromPoint?.(clientX, clientY)?.startContainer ?? null;
}
