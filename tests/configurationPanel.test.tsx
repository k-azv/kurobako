import { describe, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ParameterControl } from "@/features/configuration/ConfigurationControls";
import { ConfigurationTaskBar } from "@/features/configuration/ConfigurationTaskBar";
import { ConfigurationTextReferences } from "@/features/configuration/ConfigurationTextReferences";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { SortableReferenceSlot } from "@/features/configuration/SortableReferenceSlot";
import { ConfigurationOptionsProvider } from "@/features/configuration/configurationOptions";
import {
  ConfigurationReferences,
  type ConfigurationReferencesProps,
} from "@/features/configuration/configurationReferences";
import { DraftReferenceSlotTracker } from "@/features/configuration/draftReferenceSlots";
import { ProviderManagerProvider } from "@/features/providers/ProviderManagerContext";
import { events, Generation, type DynamicOptionsResult, type Parameter } from "@/mygo";
import { click, render, waitFor } from "./helpers/dom";
import { createDraftHarness } from "./helpers/draftController";
import {
  independentReferenceSlot,
  makeDraft,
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
          constraints={[]}
          params={{}}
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
  const linkLabel = 'aria-label="画布连线引用"';
  const renderSlot = (slot: ReturnType<typeof nodeReferenceSlot>, kind: string) =>
    renderToStaticMarkup(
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
  ])("shows the link inside a linked %s preview and the label below", (kind, label) => {
    const [visual, caption] = renderSlot(nodeReferenceSlot("source", "shared-asset"), kind).split(
      '</div><div class="reference-slot-caption">',
    );
    expect(visual).toContain('class="reference-slot-visual"');
    expect(visual).toContain(linkLabel);
    expect(visual).toContain('width="10" height="10"');
    expect(caption).toStartWith(`<span class="reference-slot-role-label">${label}</span></div>`);
    expect(caption).not.toContain(linkLabel);
    expect(caption).toContain('</div><button class="reference-slot-remove"');
  });

  test.each([
    ["local upload", "image", "图1"],
    ["project asset", "video", "参考"],
    ["library asset", "audio", "参考"],
  ])("renders only the label below a %s preview", (_source, kind, label) => {
    const html = renderSlot(independentReferenceSlot("shared-asset"), kind);
    expect(html).toContain('data-slot-asset="shared-asset"');
    expect(html).toContain(
      `</div><div class="reference-slot-caption"><span class="reference-slot-role-label">${label}</span></div>`,
    );
    expect(html).not.toContain(linkLabel);
  });

  test("shows the same link origin inside an upstream text capsule", () => {
    const slots = new DraftReferenceSlotTracker().resolve([nodeReferenceSlot("text-node", "")]);
    const html = renderToStaticMarkup(
      <ConfigurationTextReferences
        slots={slots}
        sources={{}}
        readOnly={false}
        onRemove={() => {}}
      />,
    );
    expect(html).toContain(`class="configuration-text-pill"><b aria-hidden="true">T</b><span`);
    expect(html).toContain(linkLabel);
    expect(html).toContain('aria-label="断开文本引用"');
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
    const calls: string[] = [];
    const hd = createDraftHarness({
      nodeID: "node-failed-task",
      initialDraft: { prompt: "失败后重试" },
      save: async (_id, req) => req,
    });
    const globals = globalThis as Record<string, unknown>;
    const previousMygo = globals.mygo;
    globals.mygo = {
      call: async (method: string, ...args: unknown[]) => {
        if (method === "Nodes.GetNode") return makeNode({ id: hd.controller.nodeID });
        if (method === "Nodes.GetNodeDraft") return makeDraft({ prompt: "失败后重试" });
        if (method === "Generation.ListModels") return [];
        if (method === "Nodes.ValidateNodeDraft") {
          const req = args[1] as { draft: ReturnType<typeof makeDraft> };
          calls.push(`validate:${req.draft.revision}:${req.draft.prompt}`);
          return { valid: true, errors: [], warnings: [] };
        }
        if (method === "Nodes.SubmitNodeTask") return (calls.push("submit"), {});
        throw new Error(`Unexpected call: ${method}`);
      },
      on: () => () => {},
    };
    registerCleanup(() => {
      hd.controller.dispose();
      if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previousMygo;
    });

    const failureTask = makeTaskSummary({
      id: "failed-task",
      node_id: hd.controller.nodeID,
      node_kind: "video",
      status: "failed",
      remote_task_id: "remote",
      error_message: "参考图数量超出上限",
      finished_at: 2,
    });
    const anchor = {
      nodeID: hd.controller.nodeID,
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
          nodeID={hd.controller.nodeID}
          projectID="project"
          anchor={anchor}
          controller={hd.controller}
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

    await click(view.container.querySelector<HTMLButtonElement>(".configuration-generate")!);
    await waitFor(() => calls.length === 2, "validate and submit");
    expect(calls).toEqual(["validate:1:失败后重试", "submit"]);
  });
});
