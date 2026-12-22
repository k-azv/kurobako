import { describe, expect, test } from "bun:test";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import type { EvaluatedParam, NodeConfigPatch } from "@/mygo";
import { click, pressKey, render, setInput, waitFor } from "./helpers/dom";
import {
  makeConfig,
  makeEvaluatedConfig,
  makeEvaluatedParam,
  makeInputMode,
  makeModelSummary,
  makeNode,
} from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

const TEXT_ANCHOR = {
  nodeID: "node-text-merged",
  type: "text" as const,
  x: 100,
  y: 100,
  width: 240,
  height: 160,
  right: 340,
  bottom: 260,
  centerX: 220,
  centerY: 180,
};

function installMockMygo(call: (method: string, ...args: unknown[]) => Promise<unknown>): void {
  const mygo = { call, on: () => () => {} };
  Object.assign(globalThis, { mygo });
  registerCleanup(async () => {
    await act(async () => flushAllEntityWriters());
    if ((globalThis as { mygo?: unknown }).mygo === mygo) {
      Reflect.deleteProperty(globalThis, "mygo");
    }
  });
}

function makeReasoningParam(effectiveValue: string, values: string[]): EvaluatedParam {
  return makeEvaluatedParam({
    key: "reasoning_effort",
    kind: "select",
    placement: "primary",
    group: "generation",
    effective_value: effectiveValue,
    default_value: values[0] ?? "high",
    options: values.map((value) => ({ value, disabled: false })),
  });
}

async function mountSingleEffortNode(nodeID: string, effort: "max" | "off") {
  const options = [effort];
  const currentConfig = makeConfig({
    revision: 1,
    provider_id: "prov-single",
    provider_name: "Single",
    model_id: "single-effort",
    input_mode: "script",
    prompt: "单档位测试",
    evaluated: makeEvaluatedConfig({
      provider_name: "Single",
      model_display_name: "Single Effort",
      active_mode: "script",
      modes: [makeInputMode({ id: "script", roles: { reference: ["text"] } })],
      parameters: [makeReasoningParam(effort, options)],
    }),
  });
  const updateCalls: NodeConfigPatch[] = [];
  installMockMygo(async (method, ...args) => {
    if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "text" });
    if (method === "Nodes.GetNodeConfig") return structuredClone(currentConfig);
    if (method === "Nodes.UpdateNodeConfig") {
      updateCalls.push(args[1] as NodeConfigPatch);
      return structuredClone(currentConfig);
    }
    if (method === "Generation.ListModels") {
      return [
        makeModelSummary({
          provider_id: "prov-single",
          provider_name: "Single",
          model_id: "single-effort",
          display_name: "Single Effort",
          node_kind: "text",
        }),
      ];
    }
    throw new Error(`Unexpected call: ${method}`);
  });
  const view = await render(
    <NodeConfiguration
      nodeID={nodeID}
      projectID="project"
      anchor={TEXT_ANCHOR}
      suspended={false}
      failureTask={null}
      enqueue={async (work) => {
        await work();
      }}
      close={() => {}}
      closeCanvasLayer={() => {}}
    />,
  );
  const expectedLabel = effort === "off" ? "Off" : "Max";
  await waitFor(
    () => view.queryTestID("configuration-effort-pill-label")?.textContent === expectedLabel,
    "single effort pill rendered",
  );
  await click(view.byTestID("configuration-model-trigger"));
  await waitFor(() => Boolean(view.queryTestID("configuration-effort-view")), "effort view open");
  return { view, updateCalls };
}

describe("text node merged model + thinking effort popover", () => {
  test("drives optical slider via tick click, keyboard, and pointer, and transitions between effort and model views", async () => {
    const nodeID = "node-text-merged";
    const modelsMeta = [
      {
        provider_id: "prov-magpie",
        provider_name: "Magpie",
        model_id: "deepseek",
        display_name: "DeepSeek",
        efforts: ["off", "low", "high", "max"],
        defaultEffort: "off",
      },
      {
        provider_id: "prov-minimax",
        provider_name: "MiniMax",
        model_id: "minimax-m3",
        display_name: "MiniMax-M3",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
      },
      {
        provider_id: "prov-magpie",
        provider_name: "Magpie",
        model_id: "gpt-4o-mini",
        display_name: "gpt-4o-mini",
        efforts: [],
        defaultEffort: "",
      },
    ];
    const buildConfig = (modelID: string, effort: string, revision: number) => {
      const meta = modelsMeta.find((item) => item.model_id === modelID)!;
      const params: EvaluatedParam[] =
        meta.efforts.length > 0 ? [makeReasoningParam(effort || meta.defaultEffort, meta.efforts)] : [];
      return makeConfig({
        revision,
        provider_id: meta.provider_id,
        provider_name: meta.provider_name,
        model_id: meta.model_id,
        input_mode: "script",
        prompt: "写一段脚本",
        evaluated: makeEvaluatedConfig({
          provider_name: meta.provider_name,
          model_display_name: meta.display_name,
          active_mode: "script",
          modes: [makeInputMode({ id: "script", roles: { reference: ["text"] } })],
          parameters: params,
        }),
      });
    };

    let currentConfig = buildConfig("deepseek", "off", 1);
    const patches: NodeConfigPatch[] = [];
    installMockMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "text" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(currentConfig);
      if (method === "Nodes.PlanNodeConfigEdit") {
        const req = args[1] as { model_id?: string };
        const nextModelID = req.model_id ?? currentConfig.model_id;
        return structuredClone(buildConfig(nextModelID, "", currentConfig.revision));
      }
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        patches.push(patch);
        const nextModelID = patch.model_id ?? currentConfig.model_id;
        const nextEffort = patch.params?.reasoning_effort ?? "";
        currentConfig = buildConfig(nextModelID, nextEffort, currentConfig.revision + 1);
        return structuredClone(currentConfig);
      }
      if (method === "Generation.ListModels") {
        return modelsMeta.map((item) =>
          makeModelSummary({
            provider_id: item.provider_id,
            provider_name: item.provider_name,
            model_id: item.model_id,
            display_name: item.display_name,
            node_kind: "text",
          }),
        );
      }
      throw new Error(`Unexpected call: ${method}`);
    });

    const view = await render(
      <NodeConfiguration
        nodeID={nodeID}
        projectID="project"
        anchor={TEXT_ANCHOR}
        suspended={false}
        failureTask={null}
        enqueue={async (work) => {
          await work();
        }}
        close={() => {}}
        closeCanvasLayer={() => {}}
      />,
    );

    await waitFor(
      () => view.queryTestID("configuration-effort-pill-label")?.textContent === "Off",
      "initial merged pill rendered",
    );
    const trigger = view.byTestID("configuration-model-trigger");
    expect(trigger.textContent).toContain("DeepSeek");
    expect(trigger.textContent).toContain("Magpie");
    expect(trigger.textContent).toContain("Off");
    expect(trigger.textContent).not.toContain("·");
    expect(view.byTestID("configuration-effort-pill-label").className).toContain("text-ink-muted");
    expect(view.queryTestID("configuration-parameter-reasoning_effort")).toBeNull();

    await click(trigger);
    await waitFor(() => Boolean(view.queryTestID("configuration-effort-view")), "view 1 open");
    expect(view.byTestID("configuration-effort-readout").textContent).toBe("Off");
    expect(view.queryTestID("config-manage-providers")).toBeNull();

    // Tick click updates effort to High
    await click(view.byTestID("configuration-effort-tick-high"));
    await waitFor(
      () => view.byTestID("configuration-effort-readout").textContent === "High",
      "tick click updated effort",
    );
    expect(patches.at(-1)).toMatchObject({ params: { reasoning_effort: "high" } });
    expect(view.byTestID("configuration-effort-pill-label").textContent).toBe("High");
    expect(view.byTestID("configuration-effort-pill-label").className).toContain(
      "text-ink-secondary",
    );

    // Keyboard navigation on optical slider moves High -> Max -> High
    const slider = view.byTestID("configuration-effort-slider");
    await pressKey(slider, "ArrowRight");
    await waitFor(
      () => view.byTestID("configuration-effort-readout").textContent === "Max",
      "arrow right moved to Max",
    );
    await pressKey(slider, "ArrowLeft");
    await waitFor(
      () => view.byTestID("configuration-effort-readout").textContent === "High",
      "arrow left moved back to High",
    );

    // Pointer click on rail left edge snaps to Off
    const rail = slider.querySelector<HTMLElement>(".effort-slider-rail")!;
    rail.getBoundingClientRect = () =>
      ({
        left: 100,
        right: 300,
        top: 0,
        bottom: 4,
        width: 200,
        height: 4,
        x: 100,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    await act(async () => {
      slider.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: 100, pointerId: 1 }),
      );
      slider.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, clientX: 100, pointerId: 1 }),
      );
    });
    await waitFor(
      () => view.byTestID("configuration-effort-readout").textContent === "Off",
      "pointer click snapped to Off",
    );

    // Drill down into View 2 (Model Picker)
    await click(view.byTestID("configuration-switch-model-row"));
    await waitFor(() => Boolean(view.queryTestID("configuration-models-view")), "view 2 open");
    expect(view.queryTestID("config-manage-providers")).toBeNull();
    expect(view.queryTestID("configuration-back-to-effort")).not.toBeNull();

    // Filter and switch to another thinking model -> returns smoothly to View 1 with new model ticks
    const search = document.querySelector<HTMLInputElement>('[aria-label="搜索模型"]')!;
    await setInput(search, "MiniMax");
    const minimaxOption = document.querySelector<HTMLElement>(
      '[data-testid="configuration-models-view"] [data-model-id="minimax-m3"]',
    )!;
    await click(minimaxOption);
    await waitFor(
      () =>
        Boolean(view.queryTestID("configuration-effort-view")) &&
        view.queryTestID("configuration-effort-tick-xhigh") !== null,
      "switched thinking model returned to view 1 with new levels",
    );
    expect(view.byTestID("configuration-effort-readout").textContent).toBe("High");
    expect(view.queryTestID("configuration-effort-tick-off")).toBeNull();

    // Switch to non-thinking model -> popover closes and hides effort separator/label
    await click(view.byTestID("configuration-switch-model-row"));
    await waitFor(() => Boolean(view.queryTestID("configuration-models-view")), "view 2 reopened");
    const plainOption = document.querySelector<HTMLElement>(
      '[data-testid="configuration-models-view"] [data-model-id="gpt-4o-mini"]',
    )!;
    await click(plainOption);
    await waitFor(
      () =>
        view.queryTestID("configuration-model-popover") === null &&
        view.queryTestID("configuration-effort-pill-label") === null,
      "non-thinking model closed popover and hid effort",
    );
    expect(view.queryTestID("configuration-effort-separator")).toBeNull();

    // Reopening on non-thinking model opens directly to View 2 without back button
    await click(view.byTestID("configuration-model-trigger"));
    await waitFor(
      () => Boolean(view.queryTestID("configuration-models-view")),
      "non-thinking model opens directly into model picker",
    );
    expect(view.queryTestID("configuration-back-to-effort")).toBeNull();

    // IME composition Enter/ArrowDown is ignored; aria-controls & spaceless group IDs are wired
    const reopenedSearch = document.querySelector<HTMLInputElement>('[aria-label="搜索模型"]')!;
    const listboxID = reopenedSearch.getAttribute("aria-controls");
    expect(listboxID).toBeTruthy();
    expect(document.getElementById(listboxID!)?.getAttribute("role")).toBe("listbox");
    const groupHeadingID = document
      .querySelector('[data-testid="configuration-models-view"] [role="group"]')
      ?.getAttribute("aria-labelledby");
    expect(groupHeadingID).toBeTruthy();
    expect(groupHeadingID).not.toContain(" ");
    await act(async () => {
      const imeDown = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true });
      Object.defineProperty(imeDown, "isComposing", { value: true });
      reopenedSearch.dispatchEvent(imeDown);
      const imeEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
      Object.defineProperty(imeEnter, "isComposing", { value: true });
      reopenedSearch.dispatchEvent(imeEnter);
    });
    expect(view.byTestID("configuration-model-trigger").textContent).toContain("gpt-4o-mini");
  });

  test("commits slider drag once on pointerup under delayed IPC and keeps out-of-range effort off the rail", async () => {
    const nodeID = "node-text-drag";
    const options = ["low", "medium", "high", "max"];
    let currentConfig = makeConfig({
      revision: 1,
      provider_id: "prov-minimax",
      provider_name: "MiniMax CN",
      model_id: "minimax-m4",
      input_mode: "script",
      prompt: "测试拖拽",
      evaluated: makeEvaluatedConfig({
        provider_name: "MiniMax CN",
        model_display_name: "MiniMax-M4",
        active_mode: "script",
        modes: [makeInputMode({ id: "script", roles: { reference: ["text"] } })],
        parameters: [makeReasoningParam("off", options)],
      }),
    });
    const updateCalls: Array<{ params?: Record<string, string>; model_id?: string }> = [];
    let pendingGate: PromiseWithResolvers<void> | null = null;
    installMockMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "text" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(currentConfig);
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        updateCalls.push({ params: patch.params, model_id: patch.model_id });
        if (pendingGate) {
          await pendingGate.promise;
        }
        const nextEffort = patch.params?.reasoning_effort ?? "low";
        currentConfig = makeConfig({
          revision: currentConfig.revision + 1,
          provider_id: patch.provider_id ?? currentConfig.provider_id,
          provider_name: currentConfig.provider_name,
          model_id: patch.model_id ?? currentConfig.model_id,
          input_mode: "script",
          prompt: "测试拖拽",
          evaluated: makeEvaluatedConfig({
            provider_name: "MiniMax CN",
            model_display_name: "MiniMax-M4",
            active_mode: "script",
            modes: [makeInputMode({ id: "script", roles: { reference: ["text"] } })],
            parameters: [makeReasoningParam(nextEffort, options)],
          }),
        });
        return structuredClone(currentConfig);
      }
      if (method === "Generation.ListModels") {
        return [
          makeModelSummary({
            provider_id: "prov-minimax",
            provider_name: "MiniMax CN",
            model_id: "minimax-m4",
            display_name: "MiniMax-M4",
            node_kind: "text",
          }),
          makeModelSummary({
            provider_id: "prov-minimax",
            provider_name: "MiniMax CN",
            model_id: "minimax-other",
            display_name: "MiniMax-Other",
            node_kind: "text",
          }),
        ];
      }
      throw new Error(`Unexpected call: ${method}`);
    });

    const view = await render(
      <NodeConfiguration
        nodeID={nodeID}
        projectID="project"
        anchor={TEXT_ANCHOR}
        suspended={false}
        failureTask={null}
        enqueue={async (work) => {
          await work();
        }}
        close={() => {}}
        closeCanvasLayer={() => {}}
      />,
    );

    await waitFor(
      () => view.queryTestID("configuration-effort-pill-label")?.textContent === "Off",
      "out-of-range initial effort pill rendered",
    );
    await click(view.byTestID("configuration-model-trigger"));
    await waitFor(() => Boolean(view.queryTestID("configuration-effort-view")), "effort view open");
    // Out-of-range "off" is displayed in readout but NOT appended to the rail ticks
    expect(view.byTestID("configuration-effort-readout").textContent).toBe("Off");
    expect(view.queryTestID("configuration-effort-tick-off")).toBeNull();

    // Update to valid "low" before testing drag
    await click(view.byTestID("configuration-effort-tick-low"));
    await waitFor(
      () => view.byTestID("configuration-effort-readout").textContent === "Low",
      "low selected",
    );
    const callsBeforeDrag = updateCalls.length;

    const slider = view.byTestID("configuration-effort-slider");
    const rail = slider.querySelector<HTMLElement>(".effort-slider-rail")!;
    rail.getBoundingClientRect = () =>
      ({
        left: 100,
        right: 400,
        top: 0,
        bottom: 4,
        width: 300,
        height: 4,
        x: 100,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    // Drag Low -> High -> back to Low before pointerup => ZERO IPC calls
    await act(async () => {
      slider.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: 100, pointerId: 1 }),
      );
      slider.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: 300, pointerId: 1 }),
      );
    });
    expect(view.byTestID("configuration-effort-readout").textContent).toBe("High");
    expect(updateCalls.length).toBe(callsBeforeDrag);
    await act(async () => {
      slider.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: 100, pointerId: 1 }),
      );
      slider.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, clientX: 100, pointerId: 1 }),
      );
    });
    expect(view.byTestID("configuration-effort-readout").textContent).toBe("Low");
    expect(updateCalls.length).toBe(callsBeforeDrag);

    // Drag Low -> Max with delayed IPC => exactly ONE IPC call on pointerup
    pendingGate = Promise.withResolvers<void>();
    await act(async () => {
      slider.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: 100, pointerId: 2 }),
      );
      slider.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: 300, pointerId: 2 }),
      );
      slider.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: 400, pointerId: 2 }),
      );
      slider.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, clientX: 400, pointerId: 2 }),
      );
    });
    expect(updateCalls.length).toBe(callsBeforeDrag + 1);
    expect(updateCalls.at(-1)?.params).toEqual({ reasoning_effort: "max" });
    await act(async () => {
      pendingGate?.resolve();
      pendingGate = null;
    });
    await waitFor(
      () => view.byTestID("configuration-effort-readout").textContent === "Max",
      "delayed drag commit settled on Max",
    );

    // Rapid model switch disables options while pendingModelSwitch is active
    await click(view.byTestID("configuration-switch-model-row"));
    await waitFor(() => Boolean(view.queryTestID("configuration-models-view")), "models view open");
    pendingGate = Promise.withResolvers<void>();
    const otherOption = document.querySelector<HTMLButtonElement>(
      '[data-testid="configuration-models-view"] [data-model-id="minimax-other"]',
    )!;
    const origOption = document.querySelector<HTMLButtonElement>(
      '[data-testid="configuration-models-view"] [data-model-id="minimax-m4"]',
    )!;
    await act(async () => {
      otherOption.click();
    });
    expect(origOption.disabled).toBe(true);
    expect(otherOption.disabled).toBe(true);
    await act(async () => {
      pendingGate?.resolve();
      pendingGate = null;
    });
  });

  test("locks single-option max slider at the right endpoint without updates", async () => {
    const { view, updateCalls } = await mountSingleEffortNode("node-text-single-max", "max");
    const slider = view.byTestID("configuration-effort-slider");
    expect(slider.className).toContain("is-fixed");
    expect(slider.getAttribute("aria-disabled")).toBe("true");
    expect(slider.getAttribute("tabindex")).toBe("-1");

    const indicator = slider.querySelector<HTMLElement>(".effort-slider-indicator")!;
    const thumbTrack = slider.querySelector<HTMLElement>(".effort-slider-thumb-track")!;
    const thumb = slider.querySelector<HTMLElement>(".effort-slider-thumb")!;
    expect(indicator.style.transform).toBe("scaleX(1)");
    expect(indicator.className).toContain("is-muted-fill");
    expect(indicator.className).not.toContain("is-off");
    expect(thumbTrack.style.transform).toBe("translateX(100%)");
    expect(thumb.className).toContain("is-locked-terminal");
    expect(thumb.className).not.toContain("is-off");

    const tick = view.byTestID<HTMLButtonElement>("configuration-effort-tick-max");
    expect(tick.style.left).toBe("100%");
    expect(tick.className).toContain("is-fixed");
    expect(tick.className).toContain("align-end");
    expect(tick.getAttribute("aria-pressed")).toBe("true");
    expect(tick.disabled).toBe(true);

    await act(async () => {
      tick.click();
      slider.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: 100, pointerId: 1 }),
      );
      slider.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, clientX: 100, pointerId: 1 }),
      );
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(updateCalls).toHaveLength(0);
    expect(view.byTestID("configuration-effort-readout").textContent).toBe("Max");
  });

  test("locks single-option off slider at the left empty endpoint without updates", async () => {
    const { view, updateCalls } = await mountSingleEffortNode("node-text-single-off", "off");
    const slider = view.byTestID("configuration-effort-slider");
    expect(slider.className).toContain("is-fixed");
    expect(slider.getAttribute("aria-disabled")).toBe("true");
    expect(slider.getAttribute("tabindex")).toBe("-1");

    const indicator = slider.querySelector<HTMLElement>(".effort-slider-indicator")!;
    const thumbTrack = slider.querySelector<HTMLElement>(".effort-slider-thumb-track")!;
    const thumb = slider.querySelector<HTMLElement>(".effort-slider-thumb")!;
    expect(indicator.style.transform).toBe("scaleX(0)");
    expect(indicator.className).toContain("is-off");
    expect(thumbTrack.style.transform).toBe("translateX(0%)");
    expect(thumb.className).toContain("is-locked-terminal");
    expect(thumb.className).toContain("is-off");

    const tick = view.byTestID<HTMLButtonElement>("configuration-effort-tick-off");
    expect(tick.style.left).toBe("0%");
    expect(tick.className).toContain("is-fixed");
    expect(tick.className).toContain("align-start");
    expect(tick.className).toContain("is-off");
    expect(tick.getAttribute("aria-pressed")).toBe("true");
    expect(tick.disabled).toBe(true);

    await act(async () => {
      tick.click();
      slider.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: 100, pointerId: 1 }),
      );
      slider.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, clientX: 100, pointerId: 1 }),
      );
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(updateCalls).toHaveLength(0);
    expect(view.byTestID("configuration-effort-readout").textContent).toBe("Off");
  });
});
