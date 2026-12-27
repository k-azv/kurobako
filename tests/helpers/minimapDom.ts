import { act } from "react";
import { afterEach, beforeEach } from "bun:test";

export function mockRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

export function extractCssBlock(css: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(css);
  if (!match) return "";
  const openIndex = css.indexOf("{", match.index);
  if (openIndex === -1) return "";
  let depth = 0;
  for (let index = openIndex; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(openIndex + 1, index);
    }
  }
  return "";
}

export function extractCssBlocks(css: string, headerPattern: RegExp): string[] {
  const pattern = new RegExp(
    headerPattern.source,
    headerPattern.flags.includes("g") ? headerPattern.flags : `${headerPattern.flags}g`,
  );
  const blocks: string[] = [];
  for (const match of css.matchAll(pattern)) {
    const block = extractCssBlock(css.slice(match.index), headerPattern);
    if (block) blocks.push(block);
  }
  return blocks;
}

const resizeObservers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];

function makeResizeEntry(target: Element): ResizeObserverEntry {
  const raw = target.getBoundingClientRect();
  const rect =
    raw.width === 0 &&
    raw.height === 0 &&
    target instanceof HTMLElement &&
    (target.offsetWidth > 0 || target.offsetHeight > 0)
      ? mockRect(raw.left, raw.top, target.offsetWidth, target.offsetHeight)
      : raw;
  return {
    target,
    contentRect: rect,
    borderBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
    contentBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
    devicePixelContentBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
  } as ResizeObserverEntry;
}

export async function flushResizeObservers(): Promise<void> {
  await act(async () => {
    for (const observer of Array.from(resizeObservers)) {
      const targets = Array.from(observer.targets);
      if (targets.length === 0) continue;
      observer.callback(targets.map(makeResizeEntry), { targets } as unknown as ResizeObserver);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

export function installMinimapDomHarness(): void {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
  const originalOffsetHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "offsetHeight",
  );
  const originalElementsFromPoint = Object.getOwnPropertyDescriptor(document, "elementsFromPoint");
  const originalElementFromPoint = Object.getOwnPropertyDescriptor(document, "elementFromPoint");

  beforeEach(() => {
    resizeObservers.length = 0;
    globalThis.ResizeObserver = class MockResizeObserver {
      readonly callback: ResizeObserverCallback;
      readonly targets = new Set<Element>();
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        resizeObservers.push({ callback, targets: this.targets });
      }
      observe(target: Element): void {
        this.targets.add(target);
      }
      unobserve(target: Element): void {
        this.targets.delete(target);
      }
      disconnect(): void {
        this.targets.clear();
      }
    } as unknown as typeof ResizeObserver;
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: Element) {
        if (this.classList.contains("react-flow__node")) return 224;
        if (this.classList.contains("react-flow__handle")) return 9;
        if (
          this.classList.contains("react-flow") ||
          this.classList.contains("react-flow__renderer") ||
          this.classList.contains("react-flow__pane")
        ) {
          return 1000;
        }
        return typeof originalOffsetWidth?.get === "function"
          ? originalOffsetWidth.get.call(this)
          : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: Element) {
        if (this.classList.contains("react-flow__node-audio")) return 64;
        if (this.classList.contains("react-flow__node")) return 126;
        if (this.classList.contains("react-flow__handle")) return 9;
        if (
          this.classList.contains("react-flow") ||
          this.classList.contains("react-flow__renderer") ||
          this.classList.contains("react-flow__pane")
        ) {
          return 600;
        }
        return typeof originalOffsetHeight?.get === "function"
          ? originalOffsetHeight.get.call(this)
          : 0;
      },
    });
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    if (originalOffsetWidth) {
      Object.defineProperty(HTMLElement.prototype, "offsetWidth", originalOffsetWidth);
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth;
    }
    if (originalOffsetHeight) {
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", originalOffsetHeight);
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight;
    }
    if (originalElementsFromPoint) {
      Object.defineProperty(document, "elementsFromPoint", originalElementsFromPoint);
    } else {
      delete (document as unknown as Record<string, unknown>).elementsFromPoint;
    }
    if (originalElementFromPoint) {
      Object.defineProperty(document, "elementFromPoint", originalElementFromPoint);
    } else {
      delete (document as unknown as Record<string, unknown>).elementFromPoint;
    }
  });
}
