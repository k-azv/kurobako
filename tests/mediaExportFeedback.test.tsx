import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { MediaExportSnapshot } from "@/features/media/mediaExportCoordinator";

let MediaExportFeedback: typeof import("@/features/media/MediaExportFeedback").MediaExportFeedback;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ MediaExportFeedback } = await import("@/features/media/MediaExportFeedback"));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

async function renderFeedback(state: MediaExportSnapshot, placement: "viewer" | "canvas") {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(<MediaExportFeedback state={state} placement={placement} />);
  });
  return {
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function feedback() {
  return document.querySelector<HTMLElement>('[data-testid="media-export-feedback"]');
}

describe("media export feedback", () => {
  test("announces selection, writing, and the final filename and path", async () => {
    let rendered = await renderFeedback(
      {
        status: "choosing",
        source: { kind: "asset", id: "asset-v1" },
        fileName: "镜头.png",
      },
      "viewer",
    );
    try {
      expect(feedback()?.getAttribute("role")).toBe("status");
      expect(feedback()?.textContent).toContain("正在选择保存位置");
      expect(feedback()?.textContent).toContain("镜头.png");
    } finally {
      await rendered.unmount();
    }

    rendered = await renderFeedback(
      {
        status: "writing",
        source: { kind: "asset", id: "asset-v1" },
        fileName: "最终镜头.png",
        path: "/tmp/最终镜头.png",
      },
      "viewer",
    );
    try {
      expect(feedback()?.textContent).toContain("正在写入");
      expect(feedback()?.textContent).toContain("最终镜头.png");
    } finally {
      await rendered.unmount();
    }

    rendered = await renderFeedback(
      {
        status: "saved",
        receipt: {
          source: { kind: "asset", id: "asset-v1" },
          fileName: "最终镜头.png",
          path: "/tmp/最终镜头.png",
        },
      },
      "canvas",
    );
    try {
      expect(feedback()?.getAttribute("role")).toBe("status");
      expect(feedback()?.textContent).toContain("已保存");
      expect(feedback()?.textContent).toContain("最终镜头.png");
      expect(feedback()?.textContent).toContain("/tmp/最终镜头.png");
      expect(feedback()?.classList.contains("is-canvas")).toBe(true);
    } finally {
      await rendered.unmount();
    }
  });

  test("announces failures as alerts with the original destination", async () => {
    const rendered = await renderFeedback(
      {
        status: "failed",
        source: { kind: "asset", id: "asset-v1" },
        fileName: "失败.png",
        path: "/tmp/失败.png",
        message: "磁盘已满",
      },
      "viewer",
    );
    try {
      expect(feedback()?.getAttribute("role")).toBe("alert");
      expect(feedback()?.textContent).toContain("另存为失败");
      expect(feedback()?.textContent).toContain("磁盘已满");
      expect(feedback()?.textContent).toContain("/tmp/失败.png");
    } finally {
      await rendered.unmount();
    }
  });
});
