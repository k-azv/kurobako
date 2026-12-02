import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { normalizeCanvasShiftWheel } from "@/features/canvas/canvasWheel";

beforeAll(() => GlobalRegistrator.register());
afterAll(async () => GlobalRegistrator.unregister());

beforeEach(() => {
  document.body.innerHTML = `
    <div id="canvas">
      <div class="react-flow__renderer">
        <div id="pane"></div>
        <div class="nowheel"><span id="version"></span></div>
      </div>
      <div id="overlay"></div>
    </div>
  `;
});

function dispatchWheel(targetID: string, options: WheelEventInit) {
  const canvas = document.getElementById("canvas")!;
  const target = document.getElementById(targetID)!;
  const received: WheelEvent[] = [];
  const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...options });
  // Happy DOM's WheelEvent does not initialize MouseEvent modifiers.
  Object.assign(event, {
    shiftKey: options.shiftKey ?? false,
    ctrlKey: options.ctrlKey ?? false,
    metaKey: options.metaKey ?? false,
  });
  canvas.addEventListener("wheel", normalizeCanvasShiftWheel, { capture: true, passive: false });
  target.addEventListener("wheel", (value) => received.push(value));
  try {
    target.dispatchEvent(event);
  } finally {
    canvas.removeEventListener("wheel", normalizeCanvasShiftWheel, true);
  }
  return { event, received };
}

test.each([
  { deltaX: 80, deltaY: 0, deltaMode: 0, expected: 80 },
  { deltaX: 0, deltaY: -3, deltaMode: 1, expected: -3 },
  { deltaX: -40, deltaY: 3, deltaMode: 0, expected: -40 },
])("routes Shift wheel through one horizontal event: %o", ({ expected, ...deltas }) => {
  const { event, received } = dispatchWheel("pane", { shiftKey: true, ...deltas });

  expect(event.defaultPrevented).toBe(true);
  expect(received).toHaveLength(1);
  expect(received[0].shiftKey).toBeFalsy();
  expect(received[0]).toMatchObject({
    deltaX: expected,
    deltaY: 0,
    deltaMode: deltas.deltaMode,
  });
});

test.each([
  ["pane", { deltaX: 40, deltaY: 60 }],
  ["pane", { shiftKey: true }],
  ["pane", { shiftKey: true, ctrlKey: true, deltaY: 60 }],
  ["pane", { shiftKey: true, metaKey: true, deltaY: 60 }],
  ["version", { shiftKey: true, deltaX: 40 }],
  ["overlay", { shiftKey: true, deltaX: 40 }],
] as const)("leaves the original wheel event on %s: %o", (target, options) => {
  const { event, received } = dispatchWheel(target, options);

  expect(event.defaultPrevented).toBe(false);
  expect(received).toStrictEqual([event]);
});
