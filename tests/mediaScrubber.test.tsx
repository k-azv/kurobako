import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";

let scrubber: typeof import("@/features/media/MediaScrubber");

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  scrubber = await import("@/features/media/MediaScrubber");
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

async function renderScrubber(seeks: number[]) {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  let root: Root | undefined = createRoot(container);
  await act(async () => {
    root!.render(
      <scrubber.MediaScrubber
        value={20}
        max={100}
        label="进度"
        onSeek={(value) => seeks.push(value)}
      />,
    );
  });
  const track = container.querySelector<HTMLElement>('[role="slider"]')!;
  track.getBoundingClientRect = () =>
    ({
      bottom: 20,
      height: 20,
      left: 0,
      right: 100,
      top: 0,
      width: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  return {
    track,
    unmount: async () => {
      await act(async () => root?.unmount());
      root = undefined;
      container.remove();
    },
  };
}

describe("media scrubber pointer buttons", () => {
  test("ignores non-primary pointer presses and releases", async () => {
    const seeks: number[] = [];
    const rendered = await renderScrubber(seeks);
    try {
      await act(async () => {
        rendered.track.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 2,
            buttons: 2,
            clientX: 75,
            pointerId: 9,
          }),
        );
        rendered.track.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            cancelable: true,
            button: 2,
            buttons: 0,
            clientX: 75,
            pointerId: 9,
          }),
        );
      });
      expect(seeks).toEqual([]);
    } finally {
      await rendered.unmount();
    }
  });

  test("seeks for a primary pointer press", async () => {
    const seeks: number[] = [];
    const rendered = await renderScrubber(seeks);
    try {
      await act(async () => {
        rendered.track.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 1,
            clientX: 75,
            pointerId: 10,
          }),
        );
      });
      expect(seeks).toEqual([75]);
    } finally {
      await rendered.unmount();
    }
  });
});
