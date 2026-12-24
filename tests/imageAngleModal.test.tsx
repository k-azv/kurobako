import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  SettingsModalActionsContext,
  type OpenSettingsOptions,
} from "@/components/shared/settingsModalContext";
import {
  bridgeResourceChangesToQueries,
  createAppQueryClient,
} from "@/api/queries";
import { createResourceEventHub, type ResourceChange } from "@/api/events";
import { ImageAngleModal, type ImageAngleModalProps } from "@/features/image-editor/ImageAngleModal";
import type { ImageAngleCommitPayload } from "@/lib/imageAngle";
import * as mediaOrigin from "@/lib/mediaOrigin";
import { Generation, type ImageEditModelsResult } from "@/mygo";
import {
  click,
  dispatchPointer,
  flushMicrotasks,
  pressKey,
  render,
  setInput,
  waitFor,
} from "./helpers/dom";
import { makeModelSummary } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

const DEFAULT_MESSAGE = "正面 0° · 平视 0° · 保持原景别";

interface MockEnvOptions {
  naturalWidth?: number;
  naturalHeight?: number;
  failFetchCount?: number;
}

function installMockMediaEnv(options: MockEnvOptions = {}) {
  const naturalWidth = options.naturalWidth ?? 1280;
  const naturalHeight = options.naturalHeight ?? 720;
  let remainingFetchFailures = options.failFetchCount ?? 0;
  const events: string[] = [];
  const fetchCalls: Array<{ url: string; mode: RequestMode | undefined }> = [];
  const createdURLs: string[] = [];
  const revokedURLs: string[] = [];
  let objectCounter = 0;

  const originSpy = spyOn(mediaOrigin, "ensureMediaOrigin").mockImplementation(async () => {
    events.push("origin");
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    let url: string;
    if (typeof input === "string") url = input;
    else if (input instanceof URL) url = input.href;
    else url = input.url;
    events.push(`fetch:${url}`);
    fetchCalls.push({ url, mode: init?.mode });
    if (remainingFetchFailures > 0) {
      remainingFetchFailures -= 1;
      return new Response("boom", { status: 500 });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  }) as typeof fetch;

  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = () => {
    objectCounter += 1;
    const url = `blob:angle-${objectCounter}`;
    createdURLs.push(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    revokedURLs.push(url);
  };

  const originalImage = globalThis.Image;
  class MockImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = naturalWidth;
    naturalHeight = naturalHeight;
    private currentSrc = "";
    get src() {
      return this.currentSrc;
    }
    set src(value: string) {
      this.currentSrc = value;
      if (value) {
        queueMicrotask(() => {
          if (this.currentSrc === value) this.onload?.();
        });
      }
    }
  }
  globalThis.Image = MockImage as unknown as typeof Image;

  return {
    events,
    fetchCalls,
    createdURLs,
    revokedURLs,
    restore: () => {
      originSpy.mockRestore();
      globalThis.fetch = originalFetch;
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      globalThis.Image = originalImage;
    },
  };
}

let activeRestore: (() => void) | null = null;

beforeEach(() => {
  activeRestore = null;
});

afterEach(() => {
  activeRestore?.();
  activeRestore = null;
});

const defaultModel = () =>
  makeModelSummary({
    provider_id: "provider-minimax",
    provider_name: "MiniMax",
    model_id: "MiniMax-H3-Image",
    display_name: "MiniMax-H3-Image",
  });

const customModel = () =>
  makeModelSummary({
    provider_id: "provider-custom",
    provider_name: "自定义渠道",
    model_id: "Custom-Angle",
    display_name: "自定义视角模型",
  });

interface RenderModalOptions {
  result?: ImageEditModelsResult | (() => Promise<ImageEditModelsResult>);
  client?: ReturnType<typeof createAppQueryClient>;
  onCommit?: ImageAngleModalProps["onCommit"];
  onClose?: ImageAngleModalProps["onClose"];
  sourceURL?: string;
  props?: Partial<ImageAngleModalProps>;
}

async function renderModal(options: RenderModalOptions = {}) {
  const listSpy = spyOn(Generation, "listImageEditModels");
  if (typeof options.result === "function") {
    listSpy.mockImplementation(options.result);
  } else {
    listSpy.mockResolvedValue(
      options.result ?? { protected_mode: false, models: [defaultModel()] },
    );
  }
  const client = options.client ?? createAppQueryClient();
  const settingsCalls: OpenSettingsOptions[] = [];
  const onClose = options.onClose ?? (() => {});
  const onCommit = options.onCommit ?? (async () => {});
  const view = await render(
    <SettingsModalActionsContext.Provider
      value={{
        openForOwner: (_owner, settings) => {
          settingsCalls.push(settings ?? {});
        },
        closeForOwner: () => {},
        releaseOwner: () => {},
      }}
    >
      <QueryClientProvider client={client}>
        <ImageAngleModal
          open
          sourceURL={options.sourceURL ?? "http://127.0.0.1:43210/media/shot.png"}
          sourceName="shot.png"
          onClose={onClose}
          onCommit={onCommit}
          {...options.props}
        />
      </QueryClientProvider>
    </SettingsModalActionsContext.Provider>,
  );
  registerCleanup(() => {
    listSpy.mockRestore();
    client.clear();
  });
  return { view, client, settingsCalls, onClose, onCommit };
}

const summaryText = (view: Awaited<ReturnType<typeof renderModal>>["view"]) =>
  view.byTestID("image-angle-summary").textContent ?? "";

async function selectOption(
  view: Awaited<ReturnType<typeof renderModal>>["view"],
  triggerTestID: string,
  optionTestID: string,
) {
  await click(view.byTestID(triggerTestID));
  await waitFor(() => Boolean(document.querySelector(`[data-testid="${optionTestID}"]`)), optionTestID);
  const option = document.querySelector<HTMLElement>(`[data-testid="${optionTestID}"]`);
  await click(option!);
  await flushMicrotasks(2);
}

describe("ImageAngleModal 3D stage and controls", () => {
  test("loads the source over CORS, renders the 3D scene, supports drag with Escape rollback, wheel steps, keyboard steps, sliders, presets, distance and reset", async () => {
    const env = installMockMediaEnv();
    activeRestore = env.restore;
    const { view } = await renderModal();
    await waitFor(
      () => Boolean(view.queryTestID("image-angle-card")) && Boolean(view.queryTestID("image-angle-summary")),
      "angle stage ready",
    );

    expect(env.events[0]).toBe("origin");
    expect(env.fetchCalls[0]?.mode).toBe("cors");
    const scene = view.byTestID("image-angle-scene");
    expect(scene.querySelectorAll("polyline, polygon, line").length).toBeGreaterThan(10);
    const cameraLayer = view.byTestID("image-angle-camera-layer");
    expect(scene.querySelector(".image-angle-scene-camera")).toBeNull();
    expect(cameraLayer.querySelector(".image-angle-scene-camera")).not.toBeNull();
    expect(cameraLayer.querySelectorAll("polyline, polygon, line").length).toBeGreaterThan(2);
    expect(cameraLayer.getAttribute("class")).toContain("image-angle-scene");
    expect(view.byTestID("image-angle-card").style.transform).toContain("rotateY(0deg)");
    expect(summaryText(view)).toBe(DEFAULT_MESSAGE);
    expect(view.byTestID<HTMLButtonElement>("image-angle-submit").disabled).toBe(true);
    expect(view.queryTestID("image-angle-back-indicator")).toBeNull();

    const stage = view.byTestID("image-angle-stage");
    const card = view.byTestID("image-angle-card");
    expect(card.compareDocumentPosition(cameraLayer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await dispatchPointer(stage, "pointerdown", { pointerId: 1, clientX: 100, clientY: 100 });
    await dispatchPointer(stage, "pointermove", { pointerId: 1, clientX: 240, clientY: 100 });
    expect(summaryText(view)).toMatch(/右转 \d+°/);
    expect(view.byTestID<HTMLButtonElement>("image-angle-submit").disabled).toBe(false);

    // 拖拽未松手时按 Escape 无痕回弹且不关闭模态
    await pressKey(stage, "Escape");
    expect(summaryText(view)).toBe(DEFAULT_MESSAGE);
    expect(view.queryTestID("image-angle-modal")).not.toBeNull();
    await dispatchPointer(stage, "pointerup", { pointerId: 1, clientX: 240, clientY: 100 });

    // 正常松手提交本次拖拽；pointercancel / lostpointercapture 回弹到起拖前角度
    await dispatchPointer(stage, "pointerdown", { pointerId: 2, clientX: 100, clientY: 100 });
    await dispatchPointer(stage, "pointermove", { pointerId: 2, clientX: 180, clientY: 100 });
    const dragged = summaryText(view);
    expect(dragged).not.toBe(DEFAULT_MESSAGE);
    await dispatchPointer(stage, "pointerup", { pointerId: 2, clientX: 180, clientY: 100 });
    expect(summaryText(view)).toBe(dragged);

    await dispatchPointer(stage, "pointerdown", { pointerId: 3, clientX: 100, clientY: 100 });
    await dispatchPointer(stage, "pointermove", { pointerId: 3, clientX: 160, clientY: 100 });
    expect(summaryText(view)).not.toBe(dragged);
    await dispatchPointer(stage, "pointercancel", { pointerId: 3, clientX: 160, clientY: 100 });
    expect(summaryText(view)).toBe(dragged);

    await dispatchPointer(stage, "pointerdown", { pointerId: 4, clientX: 100, clientY: 100 });
    await dispatchPointer(stage, "pointermove", { pointerId: 4, clientX: 160, clientY: 100 });
    expect(summaryText(view)).not.toBe(dragged);
    await dispatchPointer(stage, "lostpointercapture", { pointerId: 4, clientX: 160, clientY: 100 });
    expect(summaryText(view)).toBe(dragged);

    // 重置视角保留补充说明，但恢复默认三轴
    const extra = view.byTestID<HTMLInputElement>("image-angle-extra-input");
    await setInput(extra, "保留红色外套");
    await click(view.byTestID("image-angle-reset"));
    expect(summaryText(view)).toBe(DEFAULT_MESSAGE);
    expect(view.byTestID<HTMLButtonElement>("image-angle-submit").disabled).toBe(false);
    await setInput(extra, "");
    expect(view.byTestID<HTMLButtonElement>("image-angle-submit").disabled).toBe(true);

    // 舞台持焦键盘方向键 ±5° 与 +/- 景别步进
    stage.focus();
    await pressKey(stage, "ArrowRight");
    expect(summaryText(view)).toBe("右转 5° · 平视 0° · 保持原景别");
    await pressKey(stage, "ArrowUp");
    expect(summaryText(view)).toBe("右转 5° · 俯拍 5° · 保持原景别");
    await pressKey(stage, "ArrowDown");
    await pressKey(stage, "ArrowLeft");
    expect(summaryText(view)).toBe(DEFAULT_MESSAGE);
    await pressKey(stage, "-");
    expect(summaryText(view)).toBe("正面 0° · 平视 0° · 远景");
    await pressKey(stage, "+");
    expect(summaryText(view)).toBe(DEFAULT_MESSAGE);
    await pressKey(stage, "+");
    await pressKey(stage, "+");
    expect(summaryText(view)).toBe("正面 0° · 平视 0° · 特写");

    await click(view.byTestID("image-angle-reset"));
    expect(summaryText(view)).toBe(DEFAULT_MESSAGE);

    // 滚轮步进景别并阻止页面滚动
    const wheel = new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true });
    await act(async () => {
      stage.dispatchEvent(wheel);
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(summaryText(view)).toBe("正面 0° · 平视 0° · 远景");
    const wheelBack = new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true });
    await act(async () => {
      stage.dispatchEvent(wheelBack);
    });
    expect(summaryText(view)).toBe(DEFAULT_MESSAGE);

    // 精度滑块按 1° 步进并显示等宽度数
    const azimuthSlider = document.querySelector<HTMLInputElement>(
      'input[type="range"][aria-label="水平旋转"]',
    );
    expect(azimuthSlider).not.toBeNull();
    await act(async () => {
      azimuthSlider!.focus();
    });
    await pressKey(azimuthSlider!, "ArrowRight");
    expect(summaryText(view)).toBe("右转 1° · 平视 0° · 保持原景别");
    expect(view.byTestID("image-angle-azimuth-value").textContent).toBe("+1°");
    expect(view.byTestID("image-angle-azimuth-value").className).toContain("image-angle-value");

    // 6 项预设下拉与 5 档景别下拉
    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-high");
    expect(summaryText(view)).toBe("正面 0° · 俯拍 45° · 远景");
    await click(view.byTestID("image-angle-reset"));
    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-front_left");
    expect(summaryText(view)).toBe("左转 45° · 俯拍 10° · 保持原景别");
    await click(view.byTestID("image-angle-reset"));
    await selectOption(view, "image-angle-distance-select", "image-angle-distance-option-close_up");
    expect(summaryText(view)).toBe("正面 0° · 平视 0° · 特写");

    // 背面朝向提示在 |azimuth| > 90° 时出现，重置后消失
    await click(view.byTestID("image-angle-reset"));
    stage.focus();
    for (let index = 0; index < 19; index += 1) {
      await pressKey(stage, "ArrowRight");
    }
    expect(summaryText(view)).toBe("右转 95° · 平视 0° · 保持原景别");
    const backIndicator = view.queryTestID("image-angle-back-indicator");
    expect(backIndicator).not.toBeNull();
    expect(backIndicator!.textContent).toContain("背面视角");
    expect(card.contains(backIndicator)).toBe(false);
    expect(backIndicator!.closest("[style*='rotateY']")).toBeNull();
    expect(backIndicator!.parentElement?.classList.contains("image-angle-card-poser")).toBe(true);
    expect(card.querySelector(".image-angle-back-overlay")).not.toBeNull();
    expect(card.getAttribute("data-back-facing")).toBe("true");
    await click(view.byTestID("image-angle-reset"));
    expect(view.queryTestID("image-angle-back-indicator")).toBeNull();
  });

  test("keeps distance and notes changed mid-drag when moving and rolling back", async () => {
    const env = installMockMediaEnv();
    activeRestore = env.restore;
    const { view } = await renderModal();
    await waitFor(() => Boolean(view.queryTestID("image-angle-card")), "stage ready");
    const stage = view.byTestID("image-angle-stage");
    const extra = view.byTestID<HTMLInputElement>("image-angle-extra-input");

    await dispatchPointer(stage, "pointerdown", { pointerId: 7, clientX: 100, clientY: 100 });
    await dispatchPointer(stage, "pointermove", { pointerId: 7, clientX: 160, clientY: 100 });
    expect(summaryText(view)).toBe("右转 30° · 平视 0° · 保持原景别");

    const wheel = new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true });
    await act(async () => {
      stage.dispatchEvent(wheel);
    });
    await setInput(extra, "拖拽中补充");
    expect(summaryText(view)).toBe("右转 30° · 平视 0° · 远景");

    await dispatchPointer(stage, "pointermove", { pointerId: 7, clientX: 200, clientY: 100 });
    expect(summaryText(view)).toBe("右转 50° · 平视 0° · 远景");
    await setInput(extra, "拖拽中补充二");

    await pressKey(stage, "Escape");
    expect(summaryText(view)).toBe("正面 0° · 平视 0° · 远景");
    expect(extra.value).toBe("拖拽中补充二");
    await dispatchPointer(stage, "pointerup", { pointerId: 7, clientX: 200, clientY: 100 });
    expect(summaryText(view)).toBe("正面 0° · 平视 0° · 远景");
    expect(extra.value).toBe("拖拽中补充二");
  });

  test("retries a failed CORS load statically and revokes the ObjectURL on unmount", async () => {
    const env = installMockMediaEnv({ failFetchCount: 1 });
    activeRestore = env.restore;
    const { view } = await renderModal();
    await waitFor(() => Boolean(view.queryRole("alert")), "load error");
    expect(view.byRole("alert").textContent).toContain("加载待编辑图片失败");
    await click(view.byRole("button", "重试"));
    await waitFor(() => Boolean(view.queryTestID("image-angle-card")), "card loaded after retry");
    expect(env.fetchCalls).toHaveLength(2);
    expect(env.createdURLs).toHaveLength(1);
    await view.unmount();
    expect(env.revokedURLs).toEqual(env.createdURLs);
  });

  test("isolates the optional notes input, validates 4000 Unicode characters, and guards submission until dirty", async () => {
    const env = installMockMediaEnv();
    activeRestore = env.restore;
    const { view } = await renderModal();
    await waitFor(() => Boolean(view.queryTestID("image-angle-card")), "stage ready");
    const extra = view.byTestID<HTMLInputElement>("image-angle-extra-input");
    const submit = view.byTestID<HTMLButtonElement>("image-angle-submit");

    // 聚焦输入框时原生按键不被球台拦截
    extra.focus();
    const event = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      extra.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(summaryText(view)).toBe(DEFAULT_MESSAGE);

    // 与后端 TrimSpace 后按 Unicode 码点计数对齐：首尾空白不占额度
    await setInput(extra, `  ${"😀".repeat(4001)}  `);
    expect(view.byTestID("image-angle-extra-error").textContent).toContain("4000");
    expect(submit.disabled).toBe(true);
    await setInput(extra, `  ${"😀".repeat(4000)}  `);
    expect(view.queryTestID("image-angle-extra-error")).toBeNull();
    expect(submit.disabled).toBe(false);
    await setInput(extra, "  keep hat  ");
    expect(submit.disabled).toBe(false);
    await setInput(extra, "   ");
    expect(submit.disabled).toBe(true);
  });
});

describe("ImageAngleModal model availability, submission lock, cancel, errors and refresh", () => {
  test("shows guidance banners with provider manager shortcut for protected mode and missing models", async () => {
    const env = installMockMediaEnv();
    activeRestore = env.restore;
    const protectedRender = await renderModal({
      result: { protected_mode: true, models: [] },
    });
    await waitFor(
      () => Boolean(protectedRender.view.queryTestID("image-angle-model-banner")),
      "protected banner",
    );
    expect(protectedRender.view.byTestID("image-angle-model-banner").textContent).toContain(
      "只读保护模式",
    );
    await pressKey(protectedRender.view.byTestID("image-angle-stage"), "ArrowRight");
    expect(protectedRender.view.byTestID<HTMLButtonElement>("image-angle-submit").disabled).toBe(true);
    await click(protectedRender.view.byTestID("image-angle-manage-providers"));
    expect(protectedRender.settingsCalls).toEqual([{ section: "providers" }]);
    await protectedRender.view.unmount();

    const emptyRender = await renderModal({
      result: { protected_mode: false, models: [] },
    });
    await waitFor(
      () => Boolean(emptyRender.view.queryTestID("image-angle-model-banner")),
      "empty banner",
    );
    expect(emptyRender.view.byTestID("image-angle-model-banner").textContent).toContain(
      "MiniMax-H3-Image",
    );
    expect(
      emptyRender.view.queryTestID("image-angle-manage-providers") !== null,
    ).toBe(true);
  });

  test("follows backend model order, switches models in place, commits payload with AbortSignal, and renders localized TaskError codes while keeping params", async () => {
    const env = installMockMediaEnv();
    activeRestore = env.restore;
    const commits: Array<{ payload: ImageAngleCommitPayload; signal: AbortSignal }> = [];
    const { view } = await renderModal({
      result: {
        protected_mode: false,
        models: [customModel(), defaultModel()],
      },
      onCommit: async (payload, signal) => {
        commits.push({ payload, signal });
        throw new Error('kurobako_err:{"code":"empty_image_output"}');
      },
    });
    await waitFor(() => Boolean(view.queryTestID("image-angle-model-select")), "model switch");
    expect(view.byTestID("image-angle-model-select").textContent).toContain("自定义视角模型");

    await selectOption(view, "image-angle-model-select", "image-angle-model-option-1");
    expect(view.byTestID("image-angle-model-select").textContent).toContain("MiniMax-H3-Image");

    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-high");
    const extra = view.byTestID<HTMLInputElement>("image-angle-extra-input");
    await setInput(extra, "保留红色外套");
    const submit = view.byTestID<HTMLButtonElement>("image-angle-submit");
    expect(submit.disabled).toBe(false);
    await click(submit);
    await waitFor(() => Boolean(view.queryTestID("image-angle-error")), "mapped error");

    expect(commits).toHaveLength(1);
    expect(commits[0]!.payload).toEqual({
      providerID: "provider-minimax",
      modelID: "MiniMax-H3-Image",
      params: {
        azimuth: 0,
        elevation: 45,
        distance: "wide",
        extra_prompt: "保留红色外套",
      },
      naturalWidth: 1280,
      naturalHeight: 720,
    });
    expect(commits[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(view.byTestID("image-angle-error").textContent).toBe("供应商未返回图片结果");
    expect(summaryText(view)).toBe("正面 0° · 俯拍 45° · 远景");
    expect(view.byTestID<HTMLInputElement>("image-angle-extra-input").value).toBe("保留红色外套");
    expect(submit.disabled).toBe(false);
    expect(submit.getAttribute("aria-busy")).not.toBe("true");
  });

  test("locks editing and Escape dismissal while submitting, aborts on cancel, and silently restores editable state with params", async () => {
    const env = installMockMediaEnv();
    activeRestore = env.restore;
    let closeCalls = 0;
    const signals: AbortSignal[] = [];
    const { view } = await renderModal({
      result: { protected_mode: false, models: [defaultModel(), customModel()] },
      onClose: () => {
        closeCalls += 1;
      },
      onCommit: (_payload, signal) =>
        new Promise<void>((_resolve, reject) => {
          signals.push(signal);
          signal.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    });
    await waitFor(() => Boolean(view.queryTestID("image-angle-card")), "stage ready");
    await selectOption(view, "image-angle-preset-select", "image-angle-preset-option-low");
    await setInput(view.byTestID<HTMLInputElement>("image-angle-extra-input"), "柔光");
    const submit = view.byTestID<HTMLButtonElement>("image-angle-submit");
    const cancel = view.byTestID<HTMLButtonElement>("image-angle-cancel");
    const closeButton = view.byTestID<HTMLButtonElement>("image-angle-close");
    const stage = view.byTestID("image-angle-stage");

    await click(submit);
    await waitFor(() => submit.getAttribute("aria-busy") === "true", "busy state");
    expect(submit.disabled).toBe(true);
    expect(cancel.textContent).toBe("取消生成");
    expect(closeButton.disabled).toBe(true);
    expect(stage.getAttribute("data-disabled")).toBe("true");
    expect(view.byTestID<HTMLInputElement>("image-angle-extra-input").disabled).toBe(true);
    expect(view.byTestID("image-angle-distance-select").hasAttribute("data-disabled")).toBe(true);
    expect(view.byTestID("image-angle-preset-select").hasAttribute("data-disabled")).toBe(true);
    expect(view.byTestID("image-angle-model-select").hasAttribute("data-disabled")).toBe(true);
    expect(view.byTestID<HTMLButtonElement>("image-angle-reset").disabled).toBe(true);
    for (const slider of Array.from(document.querySelectorAll<HTMLInputElement>('input[type="range"]'))) {
      expect(slider.disabled).toBe(true);
    }

    await pressKey(stage, "Escape");
    await flushMicrotasks(2);
    expect(closeCalls).toBe(0);
    expect(view.queryTestID("image-angle-modal")).not.toBeNull();

    await click(cancel);
    expect(signals[0]?.aborted).toBe(true);
    await waitFor(() => submit.getAttribute("aria-busy") !== "true", "editable after cancel");
    expect(cancel.textContent).toBe("取消");
    expect(closeCalls).toBe(0);
    expect(view.queryTestID("image-angle-error")).toBeNull();
    expect(summaryText(view)).toBe("正面 0° · 仰拍 35° · 特写");
    expect(view.byTestID<HTMLInputElement>("image-angle-extra-input").value).toBe("柔光");
    expect(submit.disabled).toBe(false);
  });

  test("refreshes available models on provider resourceChanged without reopening the modal", async () => {
    const env = installMockMediaEnv();
    activeRestore = env.restore;
    const client = createAppQueryClient();
    let dispatchChange!: (change: ResourceChange) => void;
    const hub = createResourceEventHub((listener) => {
      dispatchChange = listener;
      return () => {};
    });
    const unsub = bridgeResourceChangesToQueries(client, hub.subscribe);
    registerCleanup(() => unsub());
    let calls = 0;
    const { view } = await renderModal({
      client,
      result: async () => {
        calls += 1;
        return calls === 1
          ? { protected_mode: false, models: [] }
          : { protected_mode: false, models: [defaultModel()] };
      },
    });
    await waitFor(() => Boolean(view.queryTestID("image-angle-model-banner")), "empty banner");
    expect(calls).toBe(1);

    await act(async () => {
      dispatchChange({ resource: "provider", id: "provider-minimax", kind: "updated", revision: 1 });
    });
    await waitFor(
      () => Boolean(view.queryTestID("image-angle-model-display")),
      "models refreshed",
    );
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(view.queryTestID("image-angle-model-banner")).toBeNull();
    await pressKey(view.byTestID("image-angle-stage"), "ArrowRight");
    expect(view.byTestID<HTMLButtonElement>("image-angle-submit").disabled).toBe(false);
  });
});
