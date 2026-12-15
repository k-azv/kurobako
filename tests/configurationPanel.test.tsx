import { describe, expect, mock, spyOn, test } from "bun:test";
import { act, useState } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import {
  ConfigurationOptionsProvider,
  getCachedModels,
  loadModelsCached,
  ParameterControl,
  resetConfigurationCaches,
} from "@/features/configuration/ConfigurationControls";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import {
  ConfigurationFeedback,
  ConfigurationTaskBar,
  ConfigurationTextReferences,
  ConfigurationWarningStrip,
} from "@/features/configuration/configurationPanelView";
import {
  ConfigurationReferences,
  SortableReferenceSlot,
  type ConfigurationReferencesProps,
} from "@/features/configuration/configurationReferences";
import { keyReferenceSlots } from "@/features/configuration/referenceSlotOrdering";
import { promptTokensPlainText } from "@/lib/promptTokens";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import {
  events,
  Generation,
  type DynamicOptionsResult,
  type ModelCapabilities,
  type NodeConfigPatch,
  type NodeConfig,
  type Parameter,
} from "@/mygo";
import { click, pressKey, render, waitFor } from "./helpers/dom";
import {
  independentReferenceSlot,
  makeConfig,
  makeInputMode,
  makeNode,
  makeTaskSummary,
  nodeReferenceSlot,
} from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function installMockMygo(call: (method: string, ...args: unknown[]) => Promise<unknown>) {
  resetConfigurationCaches();
  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = { call, on: () => () => {} };
  registerCleanup(async () => {
    await act(async () => flushAllEntityWriters());
    resetConfigurationCaches();
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });
}

function makeDockAnchor(nodeID: string, type: "image" | "video" = "image") {
  return { nodeID, type, x: 100, y: 100, width: 240, height: 160, right: 340, bottom: 260, centerX: 220, centerY: 180 };
}

function renderDock(
  nodeID: string,
  options: {
    type?: "image" | "video";
    activeTask?: ReturnType<typeof makeTaskSummary>;
    failureTask?: ReturnType<typeof makeTaskSummary> | null;
    onUndo?: () => Promise<void>;
  } = {},
) {
  return render(
    <ProviderManagerProvider>
      <NodeConfiguration
        nodeID={nodeID}
        projectID="project"
        anchor={makeDockAnchor(nodeID, options.type ?? "image")}
        suspended={false}
        activeTask={options.activeTask}
        failureTask={options.failureTask ?? null}
        enqueue={(work) => work()}
        onUndo={options.onUndo}
        close={() => {}}
        closeCanvasLayer={() => {}}
      />
    </ProviderManagerProvider>,
  );
}

describe("configuration options & dynamic voice labels", () => {
  test("voice labels survive model switches and catalogue reloads, with a placeholder for a cold provider", async () => {
    const voice: Parameter = {
      key: "voice_id",
      kind: "dynamic_option",
      default: "voice-b",
      options: [],
      advanced: false,
      dynamic_options: true,
    };
    const subscribe = spyOn(events.resourceChanged, "on").mockReturnValue(() => {});
    const providerB = Promise.withResolvers<DynamicOptionsResult>();
    const listOptions = spyOn(Generation, "listOptions").mockImplementation((providerID) =>
      providerID === "b"
        ? providerB.promise
        : Promise.resolve({
            options: [{ value: "voice-a", label: "服务商 A 音色" }],
            from_cache: true,
            cached_at: 0,
          }),
    );
    registerCleanup(() => (listOptions.mockRestore(), subscribe.mockRestore()));

    const nodeFor = (providerID: string, modelID: string, parameter: Parameter) => (
      <ConfigurationOptionsProvider>
        <ParameterControl
          key={`${providerID}:${modelID}:voice_id`}
          providerID={providerID}
          modelID={modelID}
          parameter={parameter}
          value={`voice-${providerID}`}
          model={{
            id: modelID,
            label: "语音模型",
            provider_id: providerID,
            provider_name: `服务商 ${providerID}`,
            preset_id: "",
            protocol: "",
            node_kind: "audio",
            supports_cancel: false,
            modes: [makeInputMode()],
            parameters: [parameter],
            constraints: [],
          }}
          mode={makeInputMode()}
          params={{}}
          parameterState={{ severity: "none" }}
          suspended={false}
          readOnly={false}
          onChange={() => {}}
        />
      </ConfigurationOptionsProvider>
    );
    const view = await render(nodeFor("a", "turbo", voice));
    const check = async (
      providerID: string,
      modelID: string,
      parameter: Parameter,
      expected: string,
    ) => {
      await view.rerender(nodeFor(providerID, modelID, parameter));
      expect(view.container.querySelector("[data-dynamic-value]")?.textContent).toBe(expected);
    };
    expect(view.container.querySelector("[data-dynamic-value]")?.textContent).toBe("服务商 A 音色");
    await check("a", "hd", { ...voice, options: [] }, "服务商 A 音色");
    await check("a", "hd", { ...voice, options: [] }, "服务商 A 音色");
    expect(listOptions.mock.calls).toEqual([["a", "voice_id", false]]);

    await check("b", "hd", voice, "加载中");
    await check("b", "hd", { ...voice, options: [] }, "加载中");
    await act(async () =>
      providerB.resolve({
        options: [{ value: "voice-b", label: "服务商 B 音色" }],
        from_cache: false,
        cached_at: 0,
      }),
    );
    expect(view.container.querySelector("[data-dynamic-value]")?.textContent).toBe("服务商 B 音色");
    await check("a", "turbo", voice, "服务商 A 音色");
    expect(listOptions.mock.calls).toEqual([
      ["a", "voice_id", false],
      ["b", "voice_id", false],
    ]);
  });
});

describe("configuration reference origins & entry", () => {
  const linkSelector = '[role="img"][aria-label="画布连线引用"]';
  const renderSlot = (slot: ReturnType<typeof nodeReferenceSlot>, kind: string, displayName: string) =>
    render(
      <SortableReferenceSlot
        id="slot"
        number={1}
        slot={slot}
        kind={kind}
        displayName={displayName}
        suspended={false}
        readOnly={false}
        roles={["reference"]}
        roleKinds={{}}
        roleMeta={{ reference: { fixed: false } }}
        orderedImageMode={false}
        onRoleChange={() => {}}
        onRemove={() => {}}
      />,
    );

  test.each([
    ["image", "角色图"],
    ["video", "镜头一"],
    ["audio", "旁白"],
  ])("shows the link inside a linked %s preview and the display name below", async (kind, label) => {
    const view = await renderSlot(nodeReferenceSlot("source", "shared-asset"), kind, label);
    const visual = view.byTestID("reference-slot-1-visual");
    const caption = view.byTestID("reference-slot-1-caption");
    const linkBadge = visual.querySelector<HTMLElement>(linkSelector);
    expect(linkBadge).not.toBeNull();
    expect(linkBadge?.querySelector("svg")?.getAttribute("width")).toBe("10");
    expect(linkBadge?.querySelector("svg")?.getAttribute("height")).toBe("10");
    expect(caption.textContent).toBe(label);
    expect(caption.querySelector(linkSelector)).toBeNull();
    expect(view.queryTestID("reference-slot-remove-1")).not.toBeNull();
  });

  test.each([
    ["local upload", "image", "素材一"],
    ["project asset", "video", "视频一"],
    ["library asset", "audio", "音频一"],
  ])("renders only the display name below a %s preview", async (_source, kind, label) => {
    const view = await renderSlot(independentReferenceSlot("shared-asset"), kind, label);
    expect(view.byTestID("reference-slot-1").dataset.slotAsset).toBe("shared-asset");
    expect(view.byTestID("reference-slot-1-caption").textContent).toBe(label);
    expect(view.container.querySelector(linkSelector)).toBeNull();
  });

  test("shows referenced text node actual name with fallback chain inside text capsule", async () => {
    const slots = keyReferenceSlots([
      nodeReferenceSlot("text-named-empty", ""),
      nodeReferenceSlot("text-named-body", ""),
      nodeReferenceSlot("text-live-name", ""),
      nodeReferenceSlot("text-blank-name", ""),
      nodeReferenceSlot("text-missing", ""),
    ]);
    const view = await render(
      <ConfigurationTextReferences
        slots={slots}
        sources={{
          "text-named-empty": makeNode({
            id: "text-named-empty",
            type: "text",
            name: "文本 1",
            text_body: "",
          }),
          "text-named-body": makeNode({
            id: "text-named-body",
            type: "text",
            name: "开场旁白",
            text_body: "雨夜街头的独白内容",
          }),
          "text-blank-name": makeNode({
            id: "text-blank-name",
            type: "text",
            name: "   ",
            text_body: "无名节点正文兜底",
          }),
        }}
        nameFor={(id) => (id === "text-live-name" ? "文本 2" : undefined)}
        readOnly={false}
        onRemove={() => {}}
      />,
    );
    const pills = [...view.container.querySelectorAll<HTMLElement>(".configuration-text-pill")];
    expect(pills).toHaveLength(5);
    expect(pills.map((pill) => pill.querySelector<HTMLElement>("span.truncate")?.textContent)).toEqual(
      ["文本 1", "开场旁白", "文本 2", "无名节点正文兜底", "文本节点"],
    );
    expect(pills[0]?.querySelector<HTMLElement>("span.truncate")?.getAttribute("title")).toBeNull();
    expect(pills[0]?.textContent).toStartWith("T");
    expect(pills[0]?.querySelector(linkSelector)).not.toBeNull();
    expect(pills[0]?.querySelector('button[aria-label="断开文本引用"]')).not.toBeNull();
  });

  test("keeps the add trigger enabled while editable and disables it only when read-only", async () => {
    const noop = () => {};
    const baseRef: ConfigurationReferencesProps = {
      dropHover: false,
      readOnly: false,
      setDropHover: noop,
      addBrowserFile: async () => {},
      addLocalPath: async () => {},
      active: { current: true },
      nodeDeleted: { current: false },
      setError: noop,
      setPickerOpen: noop,
      mediaSlots: [],
      sensors: [],
      dragStart: noop,
      dragEnd: noop,
      setActiveSlot: noop,
      slotKind: () => "image",
      suspended: false,
      roles: ["first_frame"],
      roleKinds: {},
      orderedImageMode: false,
      changeReferenceRole: noop,
      removeReferenceSlot: noop,
      activeSlotValue: undefined,
    };
    const setPickerOpen = mock(noop);
    const setError = mock(noop);
    const editable = await render(
      <ConfigurationReferences {...baseRef} setPickerOpen={setPickerOpen} setError={setError} />,
    );
    const editableButton = editable.container.querySelector<HTMLButtonElement>(
      '[aria-label="添加参考素材"]',
    )!;
    expect(editableButton.disabled).toBe(false);
    await click(editableButton);
    expect(setPickerOpen).toHaveBeenCalledWith(true);
    expect(setError).not.toHaveBeenCalled();
    await editable.unmount();

    const readOnlyCalls = mock(noop);
    const readOnlyView = await render(
      <ConfigurationReferences {...baseRef} readOnly setPickerOpen={readOnlyCalls} />,
    );
    const button = readOnlyView.container.querySelector<HTMLButtonElement>(
      '[aria-label="添加参考素材"]',
    )!;
    expect(button.disabled).toBe(true);
    await click(button);
    expect(readOnlyCalls).not.toHaveBeenCalled();
  });
});

describe("configuration task bar & failure guidance", () => {
  test.each([
    ["running", ["refresh", "abandon"], true],
    ["cancelled", [], false],
  ] as const)("shows action failure on %s task", async (status, actions, hasRetry) => {
    const onTaskAction = mock(() => {});
    const onDismiss = mock(() => {});
    const task = makeTaskSummary({
      node_id: "node-1",
      provider_id: "provider-1",
      model_id: "image-model",
      status,
      supports_cancel: true,
      progress: 0.2,
    });
    const view = await render(
      <ConfigurationTaskBar
        task={task}
        taskActions={[...actions]}
        pendingTaskAction={undefined}
        onTaskAction={onTaskAction}
        taskActionError={{ action: "refresh", message: "远端状态暂不可用" }}
        onTaskActionErrorDismiss={onDismiss}
      />,
    );
    expect(view.byTestID("task-action-error-task-1").textContent).toContain(
      "重新查询失败：远端状态暂不可用",
    );
    if (hasRetry) {
      expect(view.byTestID("task-action-error-retry-task-1").textContent).toBe("重新查询");
      await click(view.byTestID("task-action-error-retry-task-1"));
      expect(onTaskAction).toHaveBeenCalledWith("refresh", "task-1");
    } else {
      expect(view.queryTestID("task-action-error-retry-task-1")).toBeNull();
    }
    await click(view.byTestID("task-action-error-dismiss-task-1"));
    expect(onDismiss).toHaveBeenCalledWith("task-1");
    if (!hasRetry) expect(onTaskAction).not.toHaveBeenCalled();
  });

  test("configuration failure guidance waits for the explicit generate button", async () => {
    const calls: string[] = [];
    const nodeID = "node-failed-task";
    installMockMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID });
      if (method === "Nodes.GetNodeConfig") return makeConfig({ prompt: "失败后重试" });
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.ValidateNodeConfig") return (calls.push("validate"), { valid: true, errors: [], warnings: [] });
      if (method === "Nodes.SubmitNodeTask") return (calls.push("submit"), {});
      throw new Error(`Unexpected call: ${method}`);
    });

    const failureTask = makeTaskSummary({
      id: "failed-task",
      node_id: nodeID,
      node_kind: "video",
      status: "failed",
      remote_task_id: "remote",
      error_code: "model_max_reference_images",
      error_params: { max: "16" },
      finished_at: 2,
    });
    const view = await renderDock(nodeID, { type: "video", failureTask });
    await waitFor(
      () => Boolean(view.queryTestID("task-failure-guidance-failed-task")),
      "failure guidance",
    );
    expect(view.byTestID("task-failure-guidance-failed-task").textContent).toContain(
      "检查提示词、输入模式与参考素材配额后重新提交",
    );
    expect(view.queryTestID("task-failure-resubmit-failed-task")).toBeNull();
    expect(calls).toEqual([]);

    await click(view.byTestID<HTMLButtonElement>("configuration-generate"));
    await waitFor(() => calls.length === 2, "validate and submit");
    expect(calls).toEqual(["validate", "submit"]);
  });
});

describe("generate readiness surface", () => {
  test("disabled generate button exposes state and a reachable darkroom tooltip", async () => {
    resetConfigurationCaches();
    const fast: Parameter = {
      key: "fast_pretreatment",
      kind: "toggle",
      default: "true",
      options: [
        { value: "true", label: "开启" },
        { value: "false", label: "关闭" },
      ],
      advanced: true,
      dynamic_options: false,
    };
    const promptOptimizer: Parameter = {
      ...fast,
      key: "prompt_optimizer",
      default: "false",
    };
    const model: ModelCapabilities = {
      id: "model", label: "图片模型", provider_id: "provider", provider_name: "服务商",
      preset_id: "", protocol: "", node_kind: "image", supports_cancel: false,
      modes: [makeInputMode()], parameters: [fast, promptOptimizer],
      constraints: [{
        when_param: "fast_pretreatment", when_values: ["true"], target_param: "prompt_optimizer",
        allowed_values: ["true"], disabled: false, code: "fast_pretreatment_requires_optimizer", severity: "warning",
      }],
    };
    const nodeID = "node-readiness";
    installMockMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "image" });
      if (method === "Nodes.GetNodeConfig") {
        return makeConfig({
          prompt: "",
          submit_errors: [{ severity: "error", code: "prompt_required", field: "prompt" }],
        });
      }
      if (method === "Generation.ListModels") return [model];
      throw new Error(`Unexpected call: ${method}`);
    });

    const view = await renderDock(nodeID);

    await waitFor(() => Boolean(view.queryTestID("configuration-warning")), "warning strip");
    expect(view.byTestID("configuration-warning").textContent).toContain(
      "快速预处理仅在提示词优化开启时生效",
    );
    expect(view.byTestID("configuration-warning").getAttribute("role")).toBe("status");
    expect(view.queryTestID("configuration-feedback")).toBeNull();

    const generate = view.byTestID<HTMLButtonElement>("configuration-generate");
    await waitFor(
      () => generate.disabled && generate.dataset.generateState === "incomplete",
      "incomplete generate state",
    );
    expect(generate.dataset.unavailableReason).toContain("提示词");

    const slot = view.byTestID("configuration-generate-slot");
    expect(slot.tabIndex).toBe(0);
    await act(async () => slot.focus());
    await waitFor(() => Boolean(document.querySelector(".ui-tooltip-popup")), "focus tooltip");
    expect(document.querySelector(".ui-tooltip-popup")?.textContent).toContain("提示词");

    await act(async () => {
      slot.blur();
      slot.dispatchEvent(
        new MouseEvent("mouseleave", { bubbles: false, relatedTarget: null }),
      );
    });
    await waitFor(() => !document.querySelector(".ui-tooltip-popup"), "tooltip closed");

    await act(async () => {
      slot.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
      slot.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, clientX: 120, clientY: 120 }),
      );
    });
    await waitFor(() => Boolean(document.querySelector(".ui-tooltip-popup")), "hover tooltip");
    expect(view.queryTestID("configuration-feedback")).toBeNull();
  });

  test("runtime failures render in the feedback alert with retry button while warnings stay separate", async () => {
    const onRetrySave = mock(() => {});
    const feedback = await render(
      <ConfigurationFeedback
        error="生成失败"
        saveError="草稿写入失败"
        onRetrySave={onRetrySave}
      />,
    );
    expect(
      [...feedback.container.querySelectorAll("p")].map((element) => element.textContent),
    ).toEqual(["生成失败", "草稿写入失败"]);
    expect(feedback.byTestID("configuration-feedback").getAttribute("role")).toBe("alert");
    await click(feedback.byTestID("retry-config-save"));
    expect(onRetrySave).toHaveBeenCalledTimes(1);
    await feedback.unmount();

    const empty = await render(<ConfigurationFeedback error="" saveError={undefined} />);
    expect(empty.queryTestID("configuration-feedback")).toBeNull();
    await empty.unmount();

    const warning = await render(
      <ConfigurationWarningStrip warnings={["快速预处理仅在提示词优化开启时生效"]} />,
    );
    expect(warning.queryTestID("configuration-warning")).not.toBeNull();
    expect(warning.byTestID("configuration-warning").getAttribute("role")).toBe("status");
    expect(warning.container.textContent).toContain("快速预处理仅在提示词优化开启时生效");
    expect(warning.queryTestID("configuration-feedback")).toBeNull();
  });

  test("selecting a valid option to replace an out-of-constraint fallback keeps the chosen value", async () => {
    const duration: Parameter = {
      key: "duration", kind: "select", default: "5",
      options: [{ value: "5" }, { value: "8" }, { value: "10" }, { value: "15" }],
      advanced: false, dynamic_options: false,
    };
    const resolution: Parameter = {
      key: "resolution", kind: "select", default: "768P",
      options: [{ value: "768P" }, { value: "2K" }],
      advanced: false, dynamic_options: false,
    };
    const mode = makeInputMode();
    const model: ModelCapabilities = {
      id: "MiniMax-H3", label: "MiniMax-H3", provider_id: "provider", provider_name: "MiniMax",
      preset_id: "minimax", protocol: "", node_kind: "video", supports_cancel: false,
      modes: [mode], parameters: [duration, resolution],
      constraints: [{
        when_param: "resolution", when_values: ["2K"], target_param: "duration",
        allowed_values: ["5", "8", "10"], disabled: false, code: "duration_2k", severity: "error",
      }],
    };
    const recorded: string[] = [];
    function Harness() {
      const [params, setParams] = useState<Record<string, string>>({
        duration: "5",
        resolution: "768P",
      });
      return (
        <div>
          <button
            type="button"
            data-testid="enter-conflict"
            onClick={() => setParams({ duration: "15", resolution: "2K" })}
          >
            conflict
          </button>
          <ParameterControl
            parameter={duration}
            value={params.duration ?? "5"}
            model={model}
            mode={mode}
            params={params}
            parameterState={
              params.duration === "15" && params.resolution === "2K"
                ? { severity: "invalid", message: "2K 分辨率不支持 15 秒时长" }
                : { severity: "none" }
            }
            providerID="provider"
            modelID="MiniMax-H3"
            suspended={false}
            readOnly={false}
            onChange={(nextValue) => {
              recorded.push(nextValue);
              setParams((current) => ({ ...current, duration: nextValue }));
            }}
          />
        </div>
      );
    }

    const view = await render(<Harness />);
    await click(view.byTestID("enter-conflict"));
    const trigger = view.container.querySelector<HTMLElement>('[aria-label="时长"]')!;
    expect(trigger.textContent).toContain("15 秒");

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    });
    await waitFor(
      () =>
        [...document.querySelectorAll('[role="option"]')].some(
          (item) => item.textContent?.trim() === "10 秒",
        ),
      "10s option rendered",
    );
    const option10 = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (item) => item.textContent?.trim() === "10 秒",
    )!;
    await act(async () => {
      option10.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0 }),
      );
      option10.click();
    });
    expect(recorded).toEqual(["10"]);
    expect(trigger.textContent).toContain("10 秒");
  });

  test("loadModelsCached rejects stale normal or forceRefresh responses and resolves consumers with latest list", async () => {
    const slowFirst = Promise.withResolvers<ModelCapabilities[]>();
    const fastSecond = Promise.withResolvers<ModelCapabilities[]>();
    let calls = 0;
    installMockMygo(async (method) => {
      if (method !== "Generation.ListModels") return [];
      calls += 1;
      return calls === 1 ? slowFirst.promise : fastSecond.promise;
    });

    const staleModel: ModelCapabilities = {
      id: "stale-model",
      label: "旧模型",
      provider_id: "p1",
      provider_name: "P1",
      preset_id: "",
      protocol: "",
      node_kind: "video",
      supports_cancel: false,
      modes: [],
      parameters: [],
      constraints: [],
    };
    const freshModel: ModelCapabilities = { ...staleModel, id: "fresh-model", label: "新模型" };

    const p1 = loadModelsCached("video", false);
    const p2 = loadModelsCached("video", true);
    fastSecond.resolve([freshModel]);
    expect((await p2).map((model) => model.id)).toEqual(["fresh-model"]);

    slowFirst.resolve([staleModel]);
    expect((await p1).map((model) => model.id)).toEqual(["fresh-model"]);
    expect(getCachedModels("video")?.map((model) => model.id)).toEqual(["fresh-model"]);
  });

  test("re-partitions inline footer parameters when viewportWidth crosses 760px", async () => {
    resetConfigurationCaches();
    const previousInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1000 });
    registerCleanup(() => {
      resetConfigurationCaches();
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: previousInnerWidth,
      });
    });

    const ratioParam: Parameter = {
      key: "aspect_ratio", kind: "select", default: "16:9",
      options: [{ value: "16:9" }], advanced: false, dynamic_options: false,
    };
    const model: ModelCapabilities = {
      id: "model", label: "图片模型", provider_id: "provider", provider_name: "服务商",
      preset_id: "", protocol: "", node_kind: "image", supports_cancel: false,
      modes: [makeInputMode()], parameters: [ratioParam], constraints: [],
    };
    installMockMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-resize", type: "image" });
      if (method === "Nodes.GetNodeConfig") return makeConfig({ prompt: "提示词" });
      if (method === "Generation.ListModels") return [model];
      return [];
    });

    const view = await renderDock("node-resize");

    await waitFor(
      () => Boolean(view.byTestID("configuration-footer").querySelector('[aria-label="宽高比"]')),
      "inline param at wide viewport",
    );
    expect(view.queryTestID("configuration-more-trigger")).toBeNull();

    await act(async () => {
      window.innerWidth = 700;
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(
      () => Boolean(view.queryTestID("configuration-more-trigger")),
      "more trigger at compact viewport",
    );
    expect(view.byTestID("configuration-footer").querySelector('[aria-label="宽高比"]')).toBeNull();

    await act(async () => {
      window.innerWidth = 900;
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(
      () => Boolean(view.byTestID("configuration-footer").querySelector('[aria-label="宽高比"]')),
      "inline param restored on widen",
    );
  });

  test("catches rejected onUndo shortcut inside configuration dock and displays error feedback", async () => {
    installMockMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-undo-err", type: "image" });
      if (method === "Nodes.GetNodeConfig") return makeConfig({ prompt: "提示词" });
      return [];
    });

    const view = await renderDock("node-undo-err", {
      onUndo: async () => {
        throw new Error('kurobako_err:{"code":"undo_target_changed"}');
      },
    });

    const dock = view.byTestID("node-configuration-dock");
    await waitFor(() => !view.byTestID<HTMLButtonElement>("configuration-generate").disabled, "ready");
    await pressKey(dock, "z", { ctrlKey: true });
    await waitFor(() => Boolean(view.queryTestID("configuration-feedback")), "undo error shown");
    expect(view.byTestID("configuration-feedback").textContent).toContain("节点当前状态已变更，无法撤销");
  });

  test("keeps initial focus on the panel shell and undoes from a read-only shell without intercepting text entry", async () => {
    installMockMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: "node-readonly-undo", type: "image" });
      if (method === "Nodes.GetNodeConfig") return makeConfig({ prompt: "提示词" });
      if (method === "Generation.ListModels") return [];
      return [];
    });
    const onUndo = mock(async () => {});
    const view = await renderDock("node-readonly-undo", {
      activeTask: makeTaskSummary({
        id: "task-lock",
        node_id: "node-readonly-undo",
        status: "running",
      }),
      onUndo,
    });
    const dock = view.byTestID("node-configuration-dock");
    await waitFor(() => dock.dataset.readOnly === "true", "read-only dock");
    await waitFor(() => document.activeElement === dock, "initial focus stays on panel shell");

    await pressKey(dock, "z", { ctrlKey: true });
    await waitFor(() => onUndo.mock.calls.length === 1, "read-only shell undo");
  });

  test("keeps mutation error and action buttons visible after prompt edits until retried or cleared", async () => {
    resetConfigurationCaches();
    const nodeID = "node-mutation-prompt";
    const ratioParam: Parameter = {
      key: "aspect_ratio", kind: "select", default: "16:9",
      options: [{ value: "16:9" }, { value: "1:1" }],
      advanced: false, dynamic_options: false,
    };
    const model: ModelCapabilities = {
      id: "model", label: "图片模型", provider_id: "provider", provider_name: "服务商",
      preset_id: "", protocol: "", node_kind: "image", supports_cancel: false,
      modes: [makeInputMode()], parameters: [ratioParam], constraints: [],
    };
    let config: NodeConfig = makeConfig({ prompt: "初始提示词", params: { aspect_ratio: "16:9" } });
    let failParamUpdate = true;
    installMockMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "image" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [model];
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        if (patch.params && failParamUpdate) throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
        config = {
          ...config,
          revision: config.revision + 1,
          prompt: patch.prompt ?? config.prompt,
          params: patch.params ? { ...config.params, ...patch.params } : config.params,
        };
        return structuredClone(config);
      }
      if (method === "Nodes.CommitPromptEdit") {
        const finalPrompt = args[3] as NodeConfig["prompt"];
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: finalPrompt,
        };
        return structuredClone(config);
      }
      return [];
    });

    const view = await renderDock(nodeID);

    const generateButton = () => view.byTestID<HTMLButtonElement>("configuration-generate");
    await waitFor(() => !generateButton().disabled, "initial generate ready");

    const selectRatio = async (label: string) => {
      const trigger = view.container.querySelector<HTMLElement>('[aria-label="宽高比"]')!;
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
        trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
      });
      await waitFor(
        () => [...document.querySelectorAll('[role="option"]')].some((el) => el.textContent?.trim() === label),
        `option ${label}`,
      );
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (el) => el.textContent?.trim() === label,
      )!;
      await act(async () => {
        option.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0 }),
        );
        option.click();
      });
    };

    const setPromptContent = async (nextPrompt: string) => {
      const promptInput = view.byTestID<
        HTMLElement & {
          editor?: {
            commands: {
              setContent: (doc: unknown, options: { emitUpdate: boolean }) => void;
            };
          };
        }
      >("configuration-prompt-input");
      await act(async () => {
        promptInput.editor!.commands.setContent(
          {
            type: "doc",
            content: [{ type: "paragraph", content: [{ type: "text", text: nextPrompt }] }],
          },
          { emitUpdate: true },
        );
      });
      await act(async () => flushAllEntityWriters());
    };

    // 非提示词参数变更失败，随后编辑提示词并成功保存提示词
    await selectRatio("1:1");
    await waitFor(() => Boolean(view.queryTestID("configuration-feedback")), "mutation error shown");
    expect(generateButton().disabled).toBe(true);
    expect(generateButton().dataset.generateState).toBe("invalid");

    await setPromptContent("编辑后的新提示词");
    expect(promptTokensPlainText(config.prompt)).toBe("编辑后的新提示词");
    expect(view.byTestID("configuration-feedback").textContent).toContain("节点配置已更新，请重新提交");
    expect(view.queryTestID("retry-mutation-error")).not.toBeNull();
    expect(view.queryTestID("clear-mutation-error")).not.toBeNull();
    expect(generateButton().disabled).toBe(true);
    expect(generateButton().dataset.generateState).toBe("invalid");

    // 点击重试成功后解除锁定并保留新提示词
    failParamUpdate = false;
    await click(view.byTestID("retry-mutation-error"));
    await waitFor(
      () => view.queryTestID("configuration-feedback") === null && !generateButton().disabled,
      "recovered after retry",
    );
    expect(generateButton().dataset.generateState).toBe("ready");
    expect(config.params.aspect_ratio).toBe("1:1");
    expect(promptTokensPlainText(config.prompt)).toBe("编辑后的新提示词");

    // 再次失败并编辑提示词后，点击清除也可解除锁定
    failParamUpdate = true;
    await selectRatio("16:9");
    await waitFor(() => Boolean(view.queryTestID("configuration-feedback")), "second mutation error");
    await setPromptContent("再次编辑后的提示词");
    expect(view.byTestID("configuration-feedback").textContent).toContain("节点配置已更新，请重新提交");
    expect(generateButton().disabled).toBe(true);

    await click(view.byTestID("clear-mutation-error"));
    await waitFor(
      () => view.queryTestID("configuration-feedback") === null && !generateButton().disabled,
      "recovered after clear",
    );
    expect(generateButton().dataset.generateState).toBe("ready");
  });

  test("adapts mode header and compact quota layout across single-mode with quota, single-mode without quota, and multi-mode models", async () => {
    const mountConfig = async ({
      nodeID,
      nodeType,
      model,
      config,
    }: {
      nodeID: string;
      nodeType: "text" | "audio" | "image";
      model: ModelCapabilities;
      config: NodeConfig;
    }) => {
      resetConfigurationCaches();
      const globals = globalThis as Record<string, unknown>;
      const previousMygo = globals.mygo;
      globals.mygo = {
        call: async (method: string) => {
          if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: nodeType });
          if (method === "Nodes.GetNodeConfig") return structuredClone(config);
          if (method === "Generation.ListModels") return [model];
          throw new Error(`Unexpected call: ${method}`);
        },
        on: () => () => {},
      };
      const restore = () => {
        if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
        else globals.mygo = previousMygo;
        resetConfigurationCaches();
      };
      const view = await render(
        <ProviderManagerProvider>
          <NodeConfiguration
            nodeID={nodeID}
            projectID="project"
            anchor={{
              nodeID,
              type: nodeType,
              x: 100,
              y: 100,
              width: 240,
              height: 160,
              right: 340,
              bottom: 260,
              centerX: 220,
              centerY: 180,
            }}
            suspended={false}
            failureTask={null}
            enqueue={(work) => work()}
            close={() => {}}
            closeCanvasLayer={() => {}}
          />
        </ProviderManagerProvider>,
      );
      return { view, restore };
    };

    // 1. 单模式 + 带参考配额（含超配额 .is-exceeded）：隐藏模式行，配额对齐摆放在参考槽位行右侧
    const textSingleModel: ModelCapabilities = {
      id: "MiniMax-M3",
      label: "MiniMax-M3",
      provider_id: "prov-text",
      provider_name: "TestLLM",
      preset_id: "",
      protocol: "openai_chat",
      node_kind: "text",
      supports_cancel: false,
      modes: [makeInputMode({ id: "script", })],
      parameters: [],
      constraints: [],
    };
    const textSession = await mountConfig({
      nodeID: "node-single-quota",
      nodeType: "text",
      model: textSingleModel,
      config: makeConfig({
        provider_id: "prov-text",
        model_id: "MiniMax-M3",
        input_mode: "script",
        reference_admission: {
          ready: true,
          kinds: {
            image: {
              accepted: true,
              used: 6,
              limit: 5,
              has_limit: true,
              role_available: false,
            },
          },
        },
      }),
    });
    try {
      await waitFor(
        () => Boolean(textSession.view.queryTestID("configuration-references-row")),
        "single-mode inline quota row rendered",
      );
      expect(textSession.view.queryTestID("configuration-mode-tabs")).toBeNull();
      const row = textSession.view.byTestID("configuration-references-row");
      const slots = textSession.view.byTestID("configuration-slots");
      const quota = textSession.view.byTestID("configuration-quota");
      expect(row.contains(slots)).toBe(true);
      expect(row.contains(quota)).toBe(true);
      expect(slots.contains(quota)).toBe(false);
      expect(
        textSession.view.container.querySelectorAll('[data-testid="configuration-quota"]'),
      ).toHaveLength(1);
      const chip = textSession.view.byTestID("quota-chip-image");
      expect(chip.textContent).toContain("6/5");
      expect(chip.classList.contains("is-exceeded")).toBe(true);
      expect(chip.dataset.exceeded).toBe("true");
      expect(chip.getAttribute("title")).toContain("已超出上限");
    } finally {
      await textSession.view.unmount();
      textSession.restore();
    }

    // 2. 单模式 + 无参考配额（通用规则同样适用于音频 TTS 模型）：顶部不渲染模式行，也不渲染配额
    const ttsSingleModel: ModelCapabilities = {
      id: "speech-2.8-turbo",
      label: "speech-2.8-turbo",
      provider_id: "prov-audio",
      provider_name: "MiniMax",
      preset_id: "minimax",
      protocol: "",
      node_kind: "audio",
      supports_cancel: false,
      modes: [makeInputMode({ id: "tts", })],
      parameters: [],
      constraints: [],
    };
    const audioSession = await mountConfig({
      nodeID: "node-single-no-quota",
      nodeType: "audio",
      model: ttsSingleModel,
      config: makeConfig({
        provider_id: "prov-audio",
        model_id: "speech-2.8-turbo",
        input_mode: "tts",
        reference_admission: { ready: true, kinds: {} },
      }),
    });
    try {
      await waitFor(
        () =>
          audioSession.view
            .byTestID("configuration-model-trigger")
            .textContent.includes("speech-2.8-turbo"),
        "audio model loaded",
      );
      expect(audioSession.view.queryTestID("configuration-mode-tabs")).toBeNull();
      expect(audioSession.view.queryTestID("configuration-quota")).toBeNull();
      expect(audioSession.view.queryTestID("configuration-references-row")).toBeNull();
    } finally {
      await audioSession.view.unmount();
      audioSession.restore();
    }

    // 3. 多模式（modes.length > 1）：保持顶部模式行（左侧模式切换 + 右侧配额），参考区不重复渲染配额
    const multiModeImageModel: ModelCapabilities = {
      id: "image-01",
      label: "image-01",
      provider_id: "prov-img",
      provider_name: "MiniMax",
      preset_id: "minimax",
      protocol: "",
      node_kind: "image",
      supports_cancel: false,
      modes: [
        makeInputMode({ id: "text-to-image", }),
        makeInputMode({ id: "reference", }),
      ],
      parameters: [],
      constraints: [],
    };
    const multiSession = await mountConfig({
      nodeID: "node-multi-mode",
      nodeType: "image",
      model: multiModeImageModel,
      config: makeConfig({
        provider_id: "prov-img",
        model_id: "image-01",
        input_mode: "reference",
        reference_admission: {
          ready: true,
          kinds: {
            image: {
              accepted: true,
              used: 1,
              limit: 4,
              has_limit: true,
              role_available: true,
            },
          },
        },
      }),
    });
    try {
      await waitFor(
        () => Boolean(multiSession.view.queryTestID("configuration-mode-tabs")),
        "multi-mode tabs rendered",
      );
      expect(multiSession.view.queryTestID("configuration-references-row")).toBeNull();
      expect(
        multiSession.view.container.querySelectorAll('[data-testid="configuration-quota"]'),
      ).toHaveLength(1);
      expect(multiSession.view.byTestID("quota-chip-image").textContent).toContain("1/4");
    } finally {
      await multiSession.view.unmount();
      multiSession.restore();
    }
  });
});
