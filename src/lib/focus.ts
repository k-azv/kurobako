export type FocusableElement = HTMLElement | SVGElement;

export function activeFocusElement(): HTMLElement | null {
  return document.activeElement instanceof HTMLElement && document.activeElement !== document.body
    ? document.activeElement
    : null;
}

export function isConnectedFocusable(element: Element | null): element is FocusableElement {
  return (element instanceof HTMLElement || element instanceof SVGElement) && element.isConnected;
}

export function focusConnectedElement(element: Element | null): boolean {
  if (!isConnectedFocusable(element)) return false;
  element.focus({ preventScroll: true });
  return true;
}

/**
 * Restores focus only when a native chooser returned it to the document body. A new connected
 * focus owner created after the chooser remains authoritative.
 */
export function restoreFocusAfterNativeCommand(
  trigger: HTMLElement | null,
  fallback: HTMLElement | null,
): void {
  requestAnimationFrame(() => {
    const active = document.activeElement;
    if (active instanceof Element && active !== document.body && active.isConnected) return;
    if (!focusConnectedElement(trigger)) focusConnectedElement(fallback);
  });
}
