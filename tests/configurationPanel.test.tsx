import { describe, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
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
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import {
  Generation,
  type DynamicOptionsResult,
  type EvaluatedParam,
  type NodeConfigPatch,
  type NodeConfig,
} from "@/mygo";
import { click, pressKey, render, waitFor } from "./helpers/dom";
import {
  independentReferenceSlot,
  makeConfig,
  makeEvaluatedConfig,
  makeEvaluatedParam,
  makeInputMode,
  makeModelSummary,
  makeNode,
  makeTaskUnit,
  nodeReferenceSlot,
} from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function installMockMygo(call: (method: string, ...args: unknown[]) => Promise<unknown>) {
  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = { call, on: () => () => {} };
  registerCleanup(async () => {
    await act(async () => flushAllEntityWriters());
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });
}

function makeDockAnchor(nodeID: string, type: "image" | "video" | "audio" | "text" = "image") {
  return { nodeID, type, x: 100, y: 100, width: 240, height: 160, right: 340, bottom: 260, centerX: 220, centerY: 180 };
}

function renderDock(
  nodeID: string,
  options: {
    type?: "image" | "video" | "audio" | "text";
    activeTask?: ReturnType<typeof makeTaskUnit>;
    failureTask?: ReturnType<typeof makeTaskUnit> | null;
    onUndo?: () => Promise<void>;
  } = {},
) {
  return render(
    <SettingsModalProvider>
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
    </SettingsModalProvider>,
  );
}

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
    expect(linkBadge?.querySelector("svg")?.getAttribute("width")).toBe("11");
    expect(linkBadge?.querySelector("svg")?.getAttribute("height")).toBe("11");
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
    const task = makeTaskUnit({
      node_id: "node-1",
      provider_id: "provider-1",
      model_id: "image-model",
      status,
      allowed_actions: [...actions],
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
        onTaskActionNoticeDismiss={onDismiss}
      />,
    );
    expect(view.byTestID("task-action-error-task-1").textContent).toContain(
      "重新查询失败：远端状态暂不可用",
    );
    if (hasRetry) {
      expect(view.byTestID("task-action-error-retry-task-1").textContent).toBe("重新查询");
      await click(view.byTestID("task-action-error-retry-task-1"));
      expect(onTaskAction).toHaveBeenCalledWith(
        "refresh",
        expect.objectContaining({ id: "task-1", key: "t:task-1" }),
      );
    } else {
      expect(view.queryTestID("task-action-error-retry-task-1")).toBeNull();
    }
    await click(view.byTestID("task-action-error-dismiss-task-1"));
    expect(onDismiss).toHaveBeenCalledWith("t:task-1");
    if (!hasRetry) expect(onTaskAction).not.toHaveBeenCalled();
  });

  test("configuration failure guidance waits for the explicit generate button", async () => {
    const calls: string[] = [];
    const nodeID = "node-failed-task";
    installMockMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID });
      if (method === "Nodes.GetNodeConfig") return makeConfig({ prompt: "失败后重试" });
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.SubmitNodeTask") return (calls.push("submit"), {});
      throw new Error(`Unexpected call: ${method}`);
    });

    const failureTask = makeTaskUnit({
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
    await waitFor(() => calls.length === 1, "submit");
    expect(calls).toEqual(["submit"]);
  });
});

describe("generate readiness surface", () => {
  test("disabled generate button exposes state and a reachable darkroom tooltip", async () => {
    const nodeID = "node-readiness";
    installMockMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "image" });
      if (method === "Nodes.GetNodeConfig") {
        return makeConfig({
          prompt: "",
          evaluated: makeEvaluatedConfig({
            can_submit: false,
            submit_errors: [{ severity: "error", code: "prompt_required", field: "prompt" }],
            warnings: [{ severity: "warning", code: "duration_2k", field: "params.duration" }],
          }),
        });
      }
      if (method === "Generation.ListModels") return [];
      throw new Error(`Unexpected call: ${method}`);
    });

    const view = await renderDock(nodeID);

    await waitFor(() => Boolean(view.queryTestID("configuration-warning")), "warning strip");
    expect(view.byTestID("configuration-warning").textContent).toContain(
      "2K 分辨率下时长仅支持 5、8、10 秒",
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
      <ConfigurationWarningStrip warnings={["2K 分辨率下时长仅支持 5、8、10 秒"]} />,
    );
    expect(warning.queryTestID("configuration-warning")).not.toBeNull();
    expect(warning.byTestID("configuration-warning").getAttribute("role")).toBe("status");
    expect(warning.container.textContent).toContain("2K 分辨率下时长仅支持 5、8、10 秒");
    expect(warning.queryTestID("configuration-feedback")).toBeNull();
  });

  test("image and video footer shows one summary capsule and syncs auto-snapped parameters from evaluated", async () => {
    const duration = (value: string): EvaluatedParam =>
      makeEvaluatedParam({
        key: "duration",
        kind: "select",
        placement: "popover",
        group: "output_spec",
        effective_value: value,
        default_value: "5",
        options: [
          { value: "5", disabled: false },
          { value: "8", disabled: false },
          { value: "10", disabled: false },
          { value: "15", disabled: false },
        ],
      });
    const resolution = (value: string): EvaluatedParam =>
      makeEvaluatedParam({
        key: "resolution",
        kind: "select",
        placement: "popover",
        group: "output_spec",
        effective_value: value,
        default_value: "768P",
        options: [
          { value: "768P", disabled: false },
          { value: "2K", disabled: false },
        ],
      });
    const aspect = makeEvaluatedParam({
      key: "aspect_ratio",
      kind: "select",
      placement: "popover",
      group: "output_spec",
      effective_value: "16:9",
      default_value: "16:9",
      options: [{ value: "16:9", disabled: false }],
    });
    const buildConfig = (resolutionValue: string, durationValue: string): NodeConfig =>
      makeConfig({
        provider_id: "provider",
        model_id: "model",
        input_mode: "text-to-video",
        prompt: "镜头推进",
        params: { resolution: resolutionValue, duration: durationValue, aspect_ratio: "16:9" },
        evaluated: makeEvaluatedConfig({
          provider_name: "供应商",
          model_display_name: "MiniMax-H3-Max",
          active_mode: "text-to-video",
          modes: [makeInputMode({ id: "text-to-video" })],
          parameters: [aspect, resolution(resolutionValue), duration(durationValue)],
          summary_items: [
            { param_key: "aspect_ratio", value: "16:9", locked: false },
            { param_key: "resolution", value: resolutionValue, locked: false },
            { param_key: "duration", value: durationValue, locked: false },
          ],
        }),
      });
    const nodeID = "node-summary";
    let config = buildConfig("768P", "15");
    const patches: NodeConfigPatch[] = [];
    installMockMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "video" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") {
        return [makeModelSummary({ provider_id: "provider", model_id: "model", display_name: "MiniMax-H3-Max", node_kind: "video" })];
      }
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        patches.push(structuredClone(patch));
        config = {
          ...buildConfig("2K", "10"),
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
        };
        return structuredClone(config);
      }
      throw new Error(`Unexpected call: ${method}`);
    });

    const view = await renderDock(nodeID, { type: "video" });
    const trigger = () => view.byTestID("configuration-parameters-trigger");
    await waitFor(() => trigger().textContent?.includes("16:9 · 768P · 15 秒"), "summary capsule");
    expect(view.queryTestID("configuration-footer")?.querySelectorAll('[aria-label="分辨率"]')).toHaveLength(0);

    await click(trigger());
    await waitFor(() => Boolean(view.queryTestID("configuration-parameter-popover")), "parameter popover");
    const resolutionTrigger = () =>
      document.querySelector<HTMLButtonElement>('[aria-label="分辨率"]')!;
    await click(resolutionTrigger());
    await waitFor(
      () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].some((item) => item.textContent === "2K"),
      "2K option",
    );
    await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === "2K")!);
    await waitFor(() => patches.length === 1, "resolution patched");
    expect(patches[0]).toMatchObject({
      params: { resolution: "2K" },
      expected_provider_id: "provider",
      expected_model_id: "model",
    });
    await waitFor(() => trigger().textContent?.includes("16:9 · 2K · 10 秒"), "snapped summary");
    expect(
      document.querySelector<HTMLButtonElement>('[aria-label="时长"]')?.textContent,
    ).toContain("10 秒");
  });

  test("audio footer renders primary searchable capsule, custom IDs, unknown values and popover settings", async () => {
    const voice = (value: string): EvaluatedParam =>
      makeEvaluatedParam({
        key: "voice_id",
        kind: "searchable_select",
        placement: "primary",
        effective_value: value,
        default_value: value,
        dynamic_options: true,
        allow_custom_value: true,
        options: [],
      });
    const format = makeEvaluatedParam({
      key: "audio_format",
      kind: "select",
      placement: "popover",
      group: "output_spec",
      effective_value: "mp3",
      default_value: "mp3",
      options: [
        { value: "mp3", disabled: false },
        { value: "wav", disabled: false },
      ],
    });
    const buildConfig = (voiceValue: string): NodeConfig =>
      makeConfig({
        provider_id: "provider",
        model_id: "tts-model",
        input_mode: "tts",
        prompt: "你好世界",
        params: { voice_id: voiceValue, audio_format: "mp3" },
        evaluated: makeEvaluatedConfig({
          provider_name: "供应商",
          model_display_name: "speech-2.8-turbo",
          active_mode: "tts",
          modes: [makeInputMode({ id: "tts", roles: { reference: ["text"] } })],
          parameters: [voice(voiceValue), format],
        }),
      });
    const nodeID = "node-audio";
    let config = buildConfig("custom-existing");
    const listOptions = spyOn(Generation, "listOptions").mockImplementation(
      (_providerID, _modelID, _paramKey, refresh): Promise<DynamicOptionsResult> =>
        Promise.resolve({
          options: [{ value: "voice-a", label: "音色 A" }],
          source: refresh ? "remote" : "cache",
          cached_at: 1,
          allow_custom_value: true,
        }),
    );
    const patches: NodeConfigPatch[] = [];
    installMockMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "audio" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") {
        return [makeModelSummary({ provider_id: "provider", model_id: "tts-model", display_name: "speech-2.8-turbo", node_kind: "audio" })];
      }
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        patches.push(structuredClone(patch));
        config = { ...buildConfig("custom-clone"), revision: config.revision + 1, expected_revision: config.revision + 1 };
        return structuredClone(config);
      }
      throw new Error(`Unexpected call: ${method}`);
    });
    registerCleanup(() => listOptions.mockRestore());

    const view = await renderDock(nodeID, { type: "audio" });
    const voiceTrigger = () => view.byTestID("configuration-dynamic-voice_id");
    await waitFor(
      () => voiceTrigger().querySelector("[data-dynamic-value]")?.textContent === "custom-existing",
      "unknown custom value displayed verbatim",
    );
    expect(listOptions).toHaveBeenCalledWith("provider", "tts-model", "voice_id", false);

    await click(voiceTrigger());
    await waitFor(() => Boolean(view.queryTestID("dynamic-option-popover")), "voice popover");
    const search = () => document.querySelector<HTMLInputElement>('[aria-label="搜索音色"]')!;
    const setSearchValue = async (value: string) => {
      await act(async () => {
        const input = search();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await setSearchValue("custom-clone");
    await waitFor(() => Boolean(view.queryTestID("configuration-use-custom-value")), "custom action");
    expect(view.byTestID("configuration-use-custom-value").textContent).toBe("使用“custom-clone”");
    await click(view.byTestID("configuration-use-custom-value"));
    await waitFor(() => patches.length === 1, "custom voice patched");
    expect(patches[0]).toMatchObject({ params: { voice_id: "custom-clone" } });
    await waitFor(
      () => voiceTrigger().querySelector("[data-dynamic-value]")?.textContent === "custom-clone",
      "custom value reflected",
    );

    await click(view.byTestID("configuration-parameters-trigger"));
    await waitFor(() => Boolean(view.queryTestID("configuration-parameter-popover")), "audio settings popover");
    expect(
      view.byTestID("configuration-parameter-popover").querySelector('[aria-label="音频格式"]'),
    ).not.toBeNull();
  });

  test("text footer merges reasoning effort into model trigger pill only when evaluated projects one", async () => {
    const nodeID = "node-text-reasoning";
    const reasoning = makeEvaluatedParam({
      key: "reasoning_effort",
      kind: "select",
      placement: "primary",
      group: "generation",
      effective_value: "off",
      default_value: "off",
      options: [
        { value: "off", disabled: false },
        { value: "low", disabled: false },
        { value: "medium", disabled: false },
        { value: "high", disabled: false },
      ],
    });
    const makeTextConfig = (parameters: EvaluatedParam[]) =>
      makeConfig({
        provider_id: "provider",
        model_id: "text-model",
        input_mode: "script",
        prompt: "写一段",
        evaluated: makeEvaluatedConfig({
          provider_name: "供应商",
          model_display_name: "文本模型",
          active_mode: "script",
          modes: [makeInputMode({ id: "script", roles: { reference: ["text"] } })],
          parameters,
        }),
      });
    let config = makeTextConfig([reasoning]);
    installMockMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "text" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") {
        return [makeModelSummary({ provider_id: "provider", model_id: "text-model", display_name: "文本模型", node_kind: "text" })];
      }
      throw new Error(`Unexpected call: ${method}`);
    });

    const view = await renderDock(nodeID, { type: "text" });
    await waitFor(
      () => view.queryTestID("configuration-effort-pill-label")?.textContent === "Off",
      "merged reasoning effort shown",
    );
    expect(view.queryTestID("configuration-parameters-trigger")).toBeNull();
    expect(view.queryTestID("configuration-parameter-reasoning_effort")).toBeNull();
    expect(view.byTestID("configuration-model-trigger").textContent).not.toContain("·");
    await view.unmount();

    config = makeTextConfig([]);
    const plain = await renderDock(nodeID, { type: "text" });
    await waitFor(
      () => plain.byTestID("configuration-model-trigger").textContent?.includes("文本模型") ?? false,
      "plain text model loaded",
    );
    expect(plain.queryTestID("configuration-parameters-trigger")).toBeNull();
    expect(plain.queryTestID("configuration-effort-pill-label")).toBeNull();
    expect(plain.queryTestID("configuration-effort-separator")).toBeNull();
  });

  test("model trigger reads evaluated status for disabled models missing from ListModels", async () => {
    const nodeID = "node-disabled-model";
    installMockMygo(async (method) => {
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "video" });
      if (method === "Nodes.GetNodeConfig") {
        return makeConfig({
          provider_id: "provider",
          provider_name: "供应商 X",
          model_id: "disabled-model",
          input_mode: "text-to-video",
          prompt: "镜头",
          evaluated: makeEvaluatedConfig({
            model_status: "disabled",
            provider_name: "供应商 X",
            model_display_name: "禁用模型",
            can_submit: false,
            submit_errors: [{ severity: "error", code: "model_disabled", field: "model_id" }],
          }),
        });
      }
      if (method === "Generation.ListModels") return [];
      throw new Error(`Unexpected call: ${method}`);
    });

    const view = await renderDock(nodeID, { type: "video" });
    const trigger = view.byTestID("configuration-model-trigger");
    await waitFor(() => (trigger.textContent?.includes("禁用模型") && trigger.textContent?.includes("已禁用")) ?? false, "disabled trigger");
    expect(trigger.getAttribute("data-unavailable")).toBe("true");
    const generate = view.byTestID<HTMLButtonElement>("configuration-generate");
    await waitFor(() => generate.disabled, "generate disabled");
    expect(generate.getAttribute("title")).toBeNull();
    expect(generate.dataset.unavailableReason).toContain("所选模型已停用");
    const slot = view.byTestID("configuration-generate-slot");
    await act(async () => slot.focus());
    await waitFor(() => Boolean(document.querySelector(".ui-tooltip-popup")), "disabled tooltip");
    expect(document.querySelector(".ui-tooltip-popup")?.textContent).toContain("所选模型已停用");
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
      activeTask: makeTaskUnit({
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
    const nodeID = "node-mutation-prompt";
    const ratioParam = (value: string): EvaluatedParam =>
      makeEvaluatedParam({
        key: "aspect_ratio",
        kind: "select",
        placement: "popover",
        group: "output_spec",
        effective_value: value,
        default_value: "16:9",
        options: [
          { value: "16:9", disabled: false },
          { value: "1:1", disabled: false },
        ],
      });
    const buildConfig = (value: string): NodeConfig =>
      makeConfig({
        prompt: "初始提示词",
        params: { aspect_ratio: value },
        evaluated: makeEvaluatedConfig({
          parameters: [ratioParam(value)],
        }),
      });
    let config: NodeConfig = buildConfig("16:9");
    let failParamUpdate = true;
    installMockMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: "image" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Nodes.UpdateNodeConfig") {
        const patch = args[1] as NodeConfigPatch;
        if (patch.params && failParamUpdate) throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
        config = {
          ...config,
          revision: config.revision + 1,
          prompt: patch.prompt ?? config.prompt,
          params: patch.params ? { ...config.params, ...patch.params } : config.params,
          evaluated: makeEvaluatedConfig({
            parameters: [ratioParam(patch.params?.aspect_ratio ?? config.params.aspect_ratio ?? "16:9")],
          }),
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
      if (!view.queryTestID("configuration-parameter-popover")) {
        await click(view.byTestID("configuration-parameters-trigger"));
        await waitFor(
          () => Boolean(document.querySelector('[aria-label="宽高比"]')),
          "ratio control",
        );
      }
      const trigger = document.querySelector<HTMLElement>('[aria-label="宽高比"]')!;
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

    failParamUpdate = false;
    await click(view.byTestID("retry-mutation-error"));
    await waitFor(
      () => view.queryTestID("configuration-feedback") === null && !generateButton().disabled,
      "recovered after retry",
    );
    expect(generateButton().dataset.generateState).toBe("ready");
    expect(config.params.aspect_ratio).toBe("1:1");
    expect(promptTokensPlainText(config.prompt)).toBe("编辑后的新提示词");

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
      config,
    }: {
      nodeID: string;
      nodeType: "text" | "audio" | "image";
      config: NodeConfig;
    }) => {
      const globals = globalThis as Record<string, unknown>;
      const previousMygo = globals.mygo;
      globals.mygo = {
        call: async (method: string) => {
          if (method === "Nodes.GetNode") return makeNode({ id: nodeID, type: nodeType });
          if (method === "Nodes.GetNodeConfig") return structuredClone(config);
          if (method === "Generation.ListModels") return [];
          throw new Error(`Unexpected call: ${method}`);
        },
        on: () => () => {},
      };
      const restore = () => {
        if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
        else globals.mygo = previousMygo;
      };
      const view = await render(
        <SettingsModalProvider>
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
        </SettingsModalProvider>,
      );
      return { view, restore };
    };

    const textSession = await mountConfig({
      nodeID: "node-single-quota",
      nodeType: "text",
      config: makeConfig({
        provider_id: "prov-text",
        provider_name: "TestLLM",
        model_id: "MiniMax-M3",
        input_mode: "script",
        evaluated: makeEvaluatedConfig({
          provider_name: "TestLLM",
          model_display_name: "MiniMax-M3",
          active_mode: "script",
          modes: [makeInputMode({ id: "script" })],
        }),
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

    const audioSession = await mountConfig({
      nodeID: "node-single-no-quota",
      nodeType: "audio",
      config: makeConfig({
        provider_id: "prov-audio",
        provider_name: "MiniMax",
        model_id: "speech-2.8-turbo",
        input_mode: "tts",
        evaluated: makeEvaluatedConfig({
          provider_name: "MiniMax",
          model_display_name: "speech-2.8-turbo",
          active_mode: "tts",
          modes: [makeInputMode({ id: "tts" })],
        }),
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

    const multiSession = await mountConfig({
      nodeID: "node-multi-mode",
      nodeType: "image",
      config: makeConfig({
        provider_id: "prov-img",
        provider_name: "MiniMax",
        model_id: "image-01",
        input_mode: "reference",
        evaluated: makeEvaluatedConfig({
          provider_name: "MiniMax",
          model_display_name: "image-01",
          active_mode: "reference",
          modes: [
            makeInputMode({ id: "text-to-image" }),
            makeInputMode({ id: "reference" }),
          ],
        }),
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
