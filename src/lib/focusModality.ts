import { isNativeTextEditingTarget } from "@/lib/desktopContextMenu";

export type FocusModality = "pointer" | "keyboard";

export const FOCUS_MODALITY_ATTR = "data-focus-modality";

const deadKeys = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Fn",
  "Super",
  "Hyper",
  "OS",
  "Dead",
  "Process",
  "Unidentified",
]);

const textEditingModalityKeys = new Set(["Tab", "Escape", "ContextMenu"]);

const comboboxNavigationKeys = new Set(["ArrowDown", "ArrowUp", "Enter"]);

export function getFocusModality(targetDocument: Document = document): FocusModality {
  return targetDocument.documentElement.dataset.focusModality === "keyboard"
    ? "keyboard"
    : "pointer";
}

export function enterKeyboardFocusModality(targetDocument: Document = document): void {
  targetDocument.documentElement.dataset.focusModality = "keyboard";
}

export function installFocusModalityTracking(targetWindow: Window = window): () => void {
  const targetDocument = targetWindow.document;
  const setPointerModality = () => {
    targetDocument.documentElement.dataset.focusModality = "pointer";
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    if (shouldEnterKeyboardModality(event)) enterKeyboardFocusModality(targetDocument);
  };
  setPointerModality();
  const listenerOptions = { capture: true, passive: true } as const;
  targetWindow.addEventListener("pointerdown", setPointerModality, listenerOptions);
  targetWindow.addEventListener("mousedown", setPointerModality, listenerOptions);
  targetWindow.addEventListener("touchstart", setPointerModality, listenerOptions);
  targetWindow.addEventListener("keydown", handleKeyDown, listenerOptions);
  return () => {
    targetWindow.removeEventListener("pointerdown", setPointerModality, listenerOptions);
    targetWindow.removeEventListener("mousedown", setPointerModality, listenerOptions);
    targetWindow.removeEventListener("touchstart", setPointerModality, listenerOptions);
    targetWindow.removeEventListener("keydown", handleKeyDown, listenerOptions);
    delete targetDocument.documentElement.dataset.focusModality;
  };
}

function shouldEnterKeyboardModality(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  if (deadKeys.has(event.key)) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (!isNativeTextEditingTarget(event.target)) return true;
  if (textEditingModalityKeys.has(event.key)) return true;
  if (event.shiftKey && event.key === "F10") return true;
  return (
    event.target instanceof Element &&
    event.target.closest('[role="combobox"]') !== null &&
    comboboxNavigationKeys.has(event.key)
  );
}
