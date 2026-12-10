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
  createDraftReferenceSlotTracker,
  SortableReferenceSlot,
  type ConfigurationReferencesProps,
} from "@/features/configuration/configurationReferences";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import {
  events,
  Generation,
  type DynamicOptionsResult,
  type ModelCapabilities,
  type NodeConfigPatch,
  type NodeDraft,
  type Parameter,
} from "@/mygo";
import { click, pressKey, render, waitFor } from "./helpers/dom";
import {
  independentReferenceSlot,
  makeDraft,
  makeInputMode,
  makeNode,
  makeTaskSummary,
  nodeReferenceSlot,
} from "./helpers/factories";
import { registerCleanup } from "./setup";

describe("configuration options & dynamic voice labels", () => {
  test("voice labels survive model switches and catalogue reloads, with a placeholder for a cold provider", async () => {
    const voice: Parameter = {
      key: "voice_id",
      label: "音色",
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
  const renderSlot = (slot: ReturnType<typeof nodeReferenceSlot>, kind: string) =>
    render(
      <SortableReferenceSlot
        id="slot"
        number={1}
        slot={slot}
        kind={kind}
        suspended={false}
        readOnly={false}
        imageOrdinal={1}
        roles={["reference"]}
        roleKinds={{}}
        orderedImageMode={false}
        onRoleChange={() => {}}
        onRemove={() => {}}
      />,
    );

  test.each([
    ["image", "图1"],
    ["video", "参考"],
    ["audio", "参考"],
  ])("shows the link inside a linked %s preview and the label below", async (kind, label) => {
    const view = await renderSlot(nodeReferenceSlot("source", "shared-asset"), kind);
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
    ["local upload", "image", "图1"],
    ["project asset", "video", "参考"],
    ["library asset", "audio", "参考"],
  ])("renders only the label below a %s preview", async (_source, kind, label) => {
    const view = await renderSlot(independentReferenceSlot("shared-asset"), kind);
    expect(view.byTestID("reference-slot-1").dataset.slotAsset).toBe("shared-asset");
    expect(view.byTestID("reference-slot-1-caption").textContent).toBe(label);
    expect(view.container.querySelector(linkSelector)).toBeNull();
  });

  test("shows referenced text node actual name with fallback chain inside text capsule", async () => {
    const slots = createDraftReferenceSlotTracker().resolve([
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
    expect(pills[0]?.querySelector<HTMLElement>("span.truncate")?.title).toBe("文本 1");
    expect(pills[0]?.textContent).toStartWith("T");
    expect(pills[0]?.querySelector(linkSelector)).not.toBeNull();
    expect(pills[0]?.querySelector('button[aria-label="断开文本引用"]')).not.toBeNull();
  });

  test("opens the picker at full quota and stays disabled in read-only mode", async () => {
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
      imageSlots: [],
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
    await click(
      editable.container.querySelector<HTMLButtonElement>('[aria-label="添加参考素材"]')!,
    );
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
    resetConfigurationCaches();
    const calls: string[] = [];
    const nodeID = "node-failed-task";
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        if (method === "Nodes.GetNode") return makeNode({ id: nodeID });
        if (method === "Nodes.GetNodeDraft") return makeDraft({ prompt: "失败后重试" });
        if (method === "Generation.ListModels") return [];
        if (method === "Nodes.ValidateNodeConfig") {
          calls.push("validate");
          return { valid: true, errors: [], warnings: [] };
        }
        if (method === "Nodes.SubmitNodeTask") return (calls.push("submit"), {});
        throw new Error(`Unexpected call: ${method}`);
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      resetConfigurationCaches();
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    const failureTask = makeTaskSummary({
      id: "failed-task",
      node_id: nodeID,
      node_kind: "video",
      status: "failed",
      remote_task_id: "remote",
      error_message: "参考图数量超出上限",
      finished_at: 2,
    });
    const anchor = {
      nodeID,
      type: "video" as const,
      x: 100,
      y: 100,
      width: 240,
      height: 160,
      right: 340,
      bottom: 260,
      centerX: 220,
      centerY: 180,
    };
    const view = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID={nodeID}
          projectID="project"
          anchor={anchor}
          suspended={false}
          failureTask={failureTask}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </ProviderManagerProvider>,
    );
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
      label: "快速预处理",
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
      label: "提示词优化",
      default: "false",
    };
    const model: ModelCapabilities = {
      id: "model",
      label: "图片模型",
      provider_id: "provider",
      provider_name: "服务商",
      preset_id: "",
      protocol: "",
      node_kind: "image",
      supports_cancel: false,
      modes: [makeInputMode()],
      parameters: [fast, promptOptimizer],
      constraints: [
        {
          when_param: "fast_pretreatment",
          when_values: ["true"],
          target_param: "prompt_optimizer",
          allowed_values: ["true"],
          disabled: false,
          message: "快速预处理仅在提示词优化开启时生效",
          severity: "warning",
        },
      ],
    };
    const nodeID = "node-readiness";
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "image" });
        if (method === "Nodes.GetNodeDraft") {
          return makeDraft({
            prompt: "",
            submit_errors: [
              {
                severity: "error",
                code: "prompt_required",
                message: "提交前需要填写提示词或提供文本参考",
                field: "prompt",
              },
            ],
          });
        }
        if (method === "Generation.ListModels") return [model];
        throw new Error(`Unexpected call: ${method}`);
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      resetConfigurationCaches();
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    const anchor = {
      nodeID,
      type: "image" as const,
      x: 100,
      y: 100,
      width: 240,
      height: 160,
      right: 340,
      bottom: 260,
      centerX: 220,
      centerY: 180,
    };
    const view = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID={nodeID}
          projectID="project"
          anchor={anchor}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </ProviderManagerProvider>,
    );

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
    await click(feedback.byTestID("retry-draft-save"));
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
      key: "duration",
      label: "时长",
      kind: "select",
      default: "5",
      options: [
        { value: "5", label: "5" },
        { value: "8", label: "8" },
        { value: "10", label: "10" },
        { value: "15", label: "15" },
      ],
      advanced: false,
      dynamic_options: false,
    };
    const resolution: Parameter = {
      key: "resolution",
      label: "分辨率",
      kind: "select",
      default: "768P",
      options: [
        { value: "768P", label: "768P" },
        { value: "2K", label: "2K" },
      ],
      advanced: false,
      dynamic_options: false,
    };
    const mode = makeInputMode();
    const model: ModelCapabilities = {
      id: "MiniMax-H3",
      label: "MiniMax-H3",
      provider_id: "provider",
      provider_name: "MiniMax",
      preset_id: "minimax",
      protocol: "",
      node_kind: "video",
      supports_cancel: false,
      modes: [mode],
      parameters: [duration, resolution],
      constraints: [
        {
          when_param: "resolution",
          when_values: ["2K"],
          target_param: "duration",
          allowed_values: ["5", "8", "10"],
          disabled: false,
          message: "2K 分辨率不支持 15 秒时长",
          severity: "error",
        },
      ],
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
    resetConfigurationCaches();
    const slowFirst = Promise.withResolvers<ModelCapabilities[]>();
    const fastSecond = Promise.withResolvers<ModelCapabilities[]>();
    let calls = 0;
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        if (method !== "Generation.ListModels") return [];
        calls += 1;
        return calls === 1 ? slowFirst.promise : fastSecond.promise;
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      resetConfigurationCaches();
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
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
      key: "aspect_ratio",
      label: "画幅",
      kind: "select",
      default: "16:9",
      options: [{ value: "16:9", label: "16:9" }],
      advanced: false,
      dynamic_options: false,
    };
    const model: ModelCapabilities = {
      id: "model",
      label: "图片模型",
      provider_id: "provider",
      provider_name: "服务商",
      preset_id: "",
      protocol: "",
      node_kind: "image",
      supports_cancel: false,
      modes: [makeInputMode()],
      parameters: [ratioParam],
      constraints: [],
    };
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        if (method === "Nodes.GetNode") return makeNode({ id: "node-resize", type: "image" });
        if (method === "Nodes.GetNodeDraft") return makeDraft({ prompt: "提示词" });
        if (method === "Generation.ListModels") return [model];
        return [];
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    const view = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID="node-resize"
          projectID="project"
          anchor={{
            nodeID: "node-resize",
            type: "image",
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

    await waitFor(
      () => Boolean(view.byTestID("configuration-footer").querySelector('[aria-label="画幅"]')),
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
    expect(view.byTestID("configuration-footer").querySelector('[aria-label="画幅"]')).toBeNull();

    await act(async () => {
      window.innerWidth = 900;
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(
      () => Boolean(view.byTestID("configuration-footer").querySelector('[aria-label="画幅"]')),
      "inline param restored on widen",
    );
  });

  test("catches rejected onUndo shortcut inside configuration dock and displays error feedback", async () => {
    resetConfigurationCaches();
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string) => {
        if (method === "Nodes.GetNode") return makeNode({ id: "node-undo-err", type: "image" });
        if (method === "Nodes.GetNodeDraft") return makeDraft({ prompt: "提示词" });
        if (method === "Generation.ListModels") return [];
        return [];
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      resetConfigurationCaches();
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    const view = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID="node-undo-err"
          projectID="project"
          anchor={{
            nodeID: "node-undo-err",
            type: "image",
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
          onUndo={async () => {
            throw new Error("撤销失败");
          }}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </ProviderManagerProvider>,
    );

    const dock = view.byTestID("node-configuration-dock");
    await waitFor(() => !view.byTestID<HTMLButtonElement>("configuration-generate").disabled, "ready");
    await pressKey(dock, "z", { ctrlKey: true });
    await waitFor(() => Boolean(view.queryTestID("configuration-feedback")), "undo error shown");
    expect(view.byTestID("configuration-feedback").textContent).toContain("撤销失败");
  });

  test("keeps mutation error and action buttons visible after prompt edits until retried or cleared", async () => {
    resetConfigurationCaches();
    const nodeID = "node-mutation-prompt";
    const ratioParam: Parameter = {
      key: "aspect_ratio",
      label: "画幅",
      kind: "select",
      default: "16:9",
      options: [
        { value: "16:9", label: "16:9" },
        { value: "1:1", label: "1:1" },
      ],
      advanced: false,
      dynamic_options: false,
    };
    const model: ModelCapabilities = {
      id: "model",
      label: "图片模型",
      provider_id: "provider",
      provider_name: "服务商",
      preset_id: "",
      protocol: "",
      node_kind: "image",
      supports_cancel: false,
      modes: [makeInputMode()],
      parameters: [ratioParam],
      constraints: [],
    };
    let draft: NodeDraft = makeDraft({
      prompt: "初始提示词",
      params: { aspect_ratio: "16:9" },
    });
    let failParamUpdate = true;
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "image" });
        if (method === "Nodes.GetNodeDraft") return structuredClone(draft);
        if (method === "Generation.ListModels") return [model];
        if (method === "Nodes.UpdateNodeConfig") {
          const patch = args[1] as NodeConfigPatch;
          if (patch.params && failParamUpdate) {
            throw new Error("参数写入失败");
          }
          draft = {
            ...draft,
            revision: draft.revision + 1,
            prompt: patch.prompt ?? draft.prompt,
            params: patch.params ? { ...draft.params, ...patch.params } : draft.params,
          };
          return structuredClone(draft);
        }
        return [];
      },
      on: () => () => {},
    };
    registerCleanup(async () => {
      await act(async () => flushAllEntityWriters());
      resetConfigurationCaches();
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    const view = await render(
      <ProviderManagerProvider>
        <NodeConfiguration
          nodeID={nodeID}
          projectID="project"
          anchor={{
            nodeID,
            type: "image",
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

    const generateButton = () => view.byTestID<HTMLButtonElement>("configuration-generate");
    await waitFor(() => !generateButton().disabled, "initial generate ready");

    const selectRatio = async (label: string) => {
      const trigger = view.container.querySelector<HTMLElement>('[aria-label="画幅"]')!;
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
    expect(draft.prompt).toBe("编辑后的新提示词");
    expect(view.byTestID("configuration-feedback").textContent).toContain("参数写入失败");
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
    expect(draft.params.aspect_ratio).toBe("1:1");
    expect(draft.prompt).toBe("编辑后的新提示词");

    // 再次失败并编辑提示词后，点击清除也可解除锁定
    failParamUpdate = true;
    await selectRatio("16:9");
    await waitFor(() => Boolean(view.queryTestID("configuration-feedback")), "second mutation error");
    await setPromptContent("再次编辑后的提示词");
    expect(view.byTestID("configuration-feedback").textContent).toContain("参数写入失败");
    expect(generateButton().disabled).toBe(true);

    await click(view.byTestID("clear-mutation-error"));
    await waitFor(
      () => view.queryTestID("configuration-feedback") === null && !generateButton().disabled,
      "recovered after clear",
    );
    expect(generateButton().dataset.generateState).toBe("ready");
  });
});
