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
type CaretPosition = { node: Node; offset: number };

const nonTextSelectionControlSelector =
  "button,a,select,[role='button'],[role='menuitem'],[role='slider']";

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
  const caret = caretPositionAtPoint(ownerDocument, event.clientX, event.clientY);
  if (!caret) return false;
  for (let rangeIndex = 0; rangeIndex < selection.rangeCount; rangeIndex += 1) {
    const range = selection.getRangeAt(rangeIndex);
    if (
      range.toString().trim().length > 0 &&
      caretInsideRange(caret, range) &&
      pointInsideRange(event, range)
    ) {
      return true;
    }
  }
  return false;
}

export function shouldPreserveNativeContextMenuForKeyboard(target: EventTarget | null): boolean {
  const focusTarget = target instanceof Element ? target : document.activeElement;
  if (isNativeTextEditingTarget(focusTarget)) return true;
  if (!(focusTarget instanceof Element) || isNonTextControl(focusTarget)) return false;
  const selection = focusTarget.ownerDocument.defaultView?.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
  for (let rangeIndex = 0; rangeIndex < selection.rangeCount; rangeIndex += 1) {
    const range = selection.getRangeAt(rangeIndex);
    if (range.toString().trim().length === 0) continue;
    const common = range.commonAncestorContainer;
    const context = common instanceof Element ? common : common.parentElement;
    if (context && (focusTarget.contains(context) || context.contains(focusTarget))) {
      return true;
    }
  }
  return false;
}

export function installDesktopContextMenuFallback(targetWindow: Window = window): () => void {
  const suppress = (event: MouseEvent) => {
    if (event.defaultPrevented || shouldPreserveNativeContextMenu(event)) return;
    event.preventDefault();
  };
  targetWindow.addEventListener("contextmenu", suppress);
  return () => targetWindow.removeEventListener("contextmenu", suppress);
}

function isNonTextControl(target: Element): boolean {
  if (target.closest(nonTextSelectionControlSelector)) return true;
  const input = target.closest("input");
  return input instanceof HTMLInputElement && nonTextInputTypes.has(input.type.toLowerCase());
}

function caretInsideRange(caret: CaretPosition, range: Range): boolean {
  try {
    return range.comparePoint(caret.node, caret.offset) === 0;
  } catch {
    if (
      caret.node.nodeType === Node.TEXT_NODE &&
      range.startContainer === caret.node &&
      range.endContainer === caret.node
    ) {
      return caret.offset >= range.startOffset && caret.offset <= range.endOffset;
    }
    return false;
  }
}

function pointInsideRange({ clientX, clientY }: ContextMenuPoint, range: Range): boolean {
  // A caret hit may resolve to the nearest insertion position outside the selected glyphs.
  return Array.from(range.getClientRects()).some(
    ({ left, right, top, bottom }) =>
      clientX >= left && clientX < right && clientY >= top && clientY < bottom,
  );
}

function caretPositionAtPoint(
  document: Document,
  clientX: number,
  clientY: number,
): CaretPosition | null {
  const withCaretPosition = document as Document & {
    caretPositionFromPoint?: (
      left: number,
      top: number,
    ) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (left: number, top: number) => Range | null;
  };
  // WebKitGTK only exposes caretRangeFromPoint; both APIs produce the hit position used for
  // offset checks, so the fallback keeps selection ownership identical across WebView engines.
  const position = withCaretPosition.caretPositionFromPoint?.(clientX, clientY);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = withCaretPosition.caretRangeFromPoint?.(clientX, clientY);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}
