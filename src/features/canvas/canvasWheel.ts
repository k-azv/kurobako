export function normalizeCanvasShiftWheel(event: WheelEvent): void {
  const target = event.target;
  if (
    !event.shiftKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.defaultPrevented ||
    !(target instanceof Element) ||
    !target.closest(".react-flow__renderer") ||
    target.closest(".nowheel")
  ) {
    return;
  }

  // React Flow replaces deltaX with deltaY when Shift is held on Linux.
  // WebKitGTK can already deliver the movement on deltaX.
  const deltaX = event.deltaX || event.deltaY;
  if (!deltaX) return;

  event.preventDefault();
  event.stopPropagation();
  target.dispatchEvent(
    new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      clientX: event.clientX,
      clientY: event.clientY,
      deltaMode: event.deltaMode,
      deltaX,
    }),
  );
}
