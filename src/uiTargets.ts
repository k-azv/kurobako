const textEntrySelector =
  "input,textarea,select,[contenteditable='true'],.text-editor-window";

const blockingOverlaySelector = [
  ".ui-dialog",
  ".ui-popover",
  ".ui-select-popup",
  ".text-editor-window",
  ".version-switch-dialog",
  "[role='dialog']:not(.node-configuration)",
  "[role='menu']",
  ".library-backdrop",
  ".media-viewer",
].join(",");

export function isTextEntryTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    Boolean(target.closest(textEntrySelector))
  );
}

export function hasBlockingOverlay(target?: EventTarget | null) {
  if (target !== undefined) {
    const overlay =
      target instanceof Element
        ? target.closest(blockingOverlaySelector)
        : null;
    return Boolean(overlay && isVisibleOverlay(overlay));
  }
  return Array.from(
    document.querySelectorAll(blockingOverlaySelector),
  ).some(isVisibleOverlay);
}

function isVisibleOverlay(element: Element) {
  if (!(element instanceof HTMLElement) || element.hidden) return false;
  if (element.getClientRects().length === 0) return false;
  const style = getComputedStyle(element);
  return (
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    style.opacity !== "0"
  );
}
