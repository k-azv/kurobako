import { afterEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { ReferencePickerPanel } from "@/features/configuration/ReferencePickerPanel";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import type { SaveDesignSheetSource } from "@/components/shared/workspaceContracts";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import type {
  ConfigReferenceAdmission,
  DesignSheet,
  Node,
  NodeConfig,
  ReferenceDesignSheetPreview,
} from "@/mygo";
import { click, flushMicrotasks, render, setInput, waitFor } from "./helpers/dom";
import {
  independentReferenceSlot,
  makeConfig,
  makeEvaluatedConfig,
  makeInputMode,
  makeMediaPreview,
  makeModelSummary,
  makeNode,
} from "./helpers/factories";
import { registerCleanup } from "./setup";

afterEach(async () => {
  await act(async () => {
    resetLocaleForTest();
  });
});

const fullAdmission = (
  overrides: Partial<ConfigReferenceAdmission> = {},
): ConfigReferenceAdmission => ({
  ready: true,
  design_sheet_accepted: true,
  reference_accepted_kinds: ["image", "text"],
  kinds: {
    image: {
      accepted: true,
      used: 0,
      has_limit: true,
      limit: 4,
      role_available: true,
      default_role: "reference",
    },
    video: {
      accepted: false,
      used: 0,
      has_limit: false,
      limit: 0,
      role_available: false,
    },
    audio: {
      accepted: false,
      used: 0,
      has_limit: false,
      limit: 0,
      role_available: false,
    },
    text: {
      accepted: true,
      used: 0,
      has_limit: false,
      limit: 0,
      role_available: true,
      default_role: "reference",
    },
  },
  ...overrides,
});

const makePreview = (
  overrides: Partial<ReferenceDesignSheetPreview> = {},
): ReferenceDesignSheetPreview => ({
  id: "ds-1",
  scope: "project",
  name: "林夏",
  description: "银发红瞳，深蓝水手服外套",
  missing: false,
  items: [
    {
      id: "i-1",
      item_index: 0,
      kind: "image",
      name: "正视图.png",
      blob_id: "blob-1",
      media: makeMediaPreview({
        name: "正视图.png",
        mime_type: "image/png",
        media_url: "http://media/1.png",
      }),
      compatible: true,
    },
    {
      id: "i-2",
      item_index: 1,
      kind: "image",
      name: "侧视图.png",
      blob_id: "blob-2",
      media: makeMediaPreview({
        name: "侧视图.png",
        mime_type: "image/png",
        media_url: "http://media/2.png",
      }),
      compatible: true,
    },
    {
      id: "i-3",
      item_index: 2,
      kind: "video",
      name: "步态.mp4",
      blob_id: "blob-3",
      media: makeMediaPreview({
        name: "步态.mp4",
        mime_type: "video/mp4",
        media_url: "http://media/3.mp4",
      }),
      compatible: false,
    },
  ],
  ...overrides,
});

const makeLibrarySheet = (overrides: Partial<DesignSheet> = {}): DesignSheet => ({
  id: "ds-lib-1",
  scope: "project",
  project_id: "project",
  folder_id: "",
  name: "林夏",
  description: "银发红瞳，雨夜站台",
  created_at: 0,
  updated_at: 0,
  items: [
    {
      id: "li-1",
      item_index: 0,
      kind: "image",
      name: "正视图.png",
      blob_id: "b1",
      media: makeMediaPreview({ name: "正视图.png", media_url: "http://media/1.png" }),
    },
    {
      id: "li-2",
      item_index: 1,
      kind: "video",
      name: "步态.mp4",
      blob_id: "b2",
      media: makeMediaPreview({
        name: "步态.mp4",
        mime_type: "video/mp4",
        media_url: "http://media/2.mp4",
      }),
    },
  ],
  ...overrides,
});

const baseAnchor = {
  nodeID: "node-1",
  type: "image" as const,
  x: 100,
  y: 100,
  width: 224,
  height: 126,
  right: 324,
  bottom: 226,
  centerX: 212,
  centerY: 163,
};

function installBackend(
  initialConfig: NodeConfig,
  options: {
    node?: Node;
    designSheets?: DesignSheet[];
    onConfigUpdate?: (method: string, args: unknown[]) => NodeConfig | undefined;
    onSubmit?: () => void;
    onAttachDesignSheet?: (nodeID: string, sheetID: string, rev: number) => NodeConfig;
  } = {},
) {
  let currentConfig = initialConfig;
  const nodeRecord = options.node ?? makeNode({ id: "node-1", type: "image", name: "分镜图" });
  const listeners: Array<(change: { resource: string; kind?: string; id?: string }) => void> = [];
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const globals = globalThis as Record<string, unknown>;
  const previous = globals.mygo;
  globals.mygo = {
    call: async (method: string, ...args: unknown[]) => {
      calls.push({ method, args });
      if (method === "Nodes.GetNode") return nodeRecord;
      if (method === "Nodes.GetNodeConfig") return currentConfig;
      if (method === "Generation.ListModels") {
        return [
          makeModelSummary({
            provider_id: "provider",
            provider_name: "MiniMax",
            model_id: "model",
            display_name: "MiniMax-H3-Image",
            node_kind: "image",
          }),
        ];
      }
      if (method === "Projects.GetCanvas") return { nodes: [] };
      if (method === "Assets.ListProjectAssets") return [];
      if (method === "Library.ListMediaItems") return [];
      if (method === "Library.ListDesignSheets") return options.designSheets ?? [];
      if (method === "Nodes.AddConfigDesignSheetReference" && options.onAttachDesignSheet) {
        currentConfig = options.onAttachDesignSheet(
          String(args[0]),
          String(args[1]),
          Number(args[2]),
        );
        return { config: currentConfig, slot_id: "slot-added" };
      }
      if (method === "Nodes.SubmitNodeTask") {
        options.onSubmit?.();
        return { id: "task-1" };
      }
      if (
        (method === "Nodes.PlanNodeConfigEdit" ||
          method === "Nodes.UpdateNodeConfig" ||
          method === "Nodes.CommitPromptEdit") &&
        options.onConfigUpdate
      ) {
        const next = options.onConfigUpdate(method, args);
        if (next) {
          currentConfig = next;
          return next;
        }
      }
      throw new Error(`unexpected call ${method}`);
    },
    on: (name: string, listener: (change: { resource: string; kind?: string; id?: string }) => void) => {
      if (name === "resourceChanged") listeners.push(listener);
      return () => {};
    },
  };
  registerCleanup(() => {
    if (previous === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previous;
  });
  return {
    calls,
    setConfig: (next: NodeConfig) => {
      currentConfig = next;
    },
    emit: (change: { resource: string; kind?: string; id?: string }) => {
      for (const listener of listeners) listener(change);
    },
  };
}

describe("NodeConfiguration design sheet aggregate slot and preview", () => {
  test("renders compact aggregate card, zero middle dots, darkroom preview with dimmed incompatible items, and bidirectional pill highlight", async () => {
    setLocaleForTest("zh-Hans");
    const preview = makePreview();
    const config = makeConfig({
      revision: 2,
      prompt: [
        { type: "ref", slot_id: "slot-ds-1", fallback_label: "林夏" },
        { type: "text", text: "站在雨夜站台" },
      ],
      references: [
        {
          id: "slot-ds-1",
          kind: "design_sheet",
          source_node_id: "",
          asset_id: "",
          design_sheet_id: "ds-1",
          role: "reference",
          design_sheet: preview,
        },
      ],
      reference_admission: fullAdmission(),
      evaluated: makeEvaluatedConfig({
        modes: [makeInputMode({ id: "reference", roles: { reference: ["image", "text"] } })],
        active_mode: "reference",
        can_submit: true,
        has_implicit_prompt_content: true,
      }),
    });
    installBackend(config);

    const view = await render(
      <SettingsModalProvider>
        <NodeConfiguration
          nodeID="node-1"
          projectID="project"
          anchor={baseAnchor}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </SettingsModalProvider>,
    );
    await waitFor(() => Boolean(view.queryTestID("reference-slot-1")), "design sheet slot rendered");

    const slot = view.byTestID("reference-slot-1");
    expect(slot.getAttribute("data-slot-kind")).toBe("design_sheet");
    expect(slot.textContent).toContain("林夏");
    expect(slot.textContent).toContain("2");
    expect(slot.textContent).toContain("1");
    expect(slot.textContent).not.toContain("·");
    expect(slot.textContent).not.toContain("图");
    expect(slot.textContent).not.toContain("视频");
    expect(slot.textContent).not.toContain("含描述");
    expect(slot.textContent).not.toContain("同步更新");

    // Hover slot card -> highlights matching @设定卡 pill and opens darkroom preview popover
    const slotDrag = view.byTestID("reference-slot-1-drag");
    await act(async () => {
      slotDrag.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="design-sheet-preview-popover"]')),
      "preview popover opened on slot hover",
    );
    const popover = document.querySelector<HTMLElement>('[data-testid="design-sheet-preview-popover"]')!;
    expect(popover.textContent).toContain("银发红瞳，深蓝水手服外套");
    expect(popover.textContent).not.toContain("特征描述：");
    expect(popover.textContent).not.toContain("·");
    expect(popover.querySelector('[data-preview-item-index="2"]')?.getAttribute("data-incompatible")).toBe(
      "true",
    );
    expect(popover.querySelector('[data-preview-item-index="0"]')?.getAttribute("data-incompatible")).toBeNull();

    const pill = document.querySelector<HTMLElement>('[data-testid="prompt-ref-pill"][data-slot-id="slot-ds-1"]')!;
    expect(pill.getAttribute("data-ref-highlighted")).toBe("true");

    // Click while hovered pins popover open even after mouseleave; clicking again closes it
    await click(slotDrag);
    await act(async () => {
      slotDrag.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    await flushMicrotasks(2);
    expect(document.querySelector('[data-testid="design-sheet-preview-popover"]')).not.toBeNull();
    await click(slotDrag);
    await flushMicrotasks(2);
    expect(document.querySelector('[data-testid="design-sheet-preview-popover"]')).toBeNull();

    // Click pill -> opens preview popover and highlights slot
    await click(pill);
    await waitFor(
      () => Boolean(document.querySelector('[data-testid="design-sheet-preview-popover"]')),
      "preview popover opened on pill click",
    );
    expect(slot.getAttribute("data-ref-highlighted")).toBe("true");
  });

  test("allows submitting empty prompt when valid design sheet sets has_implicit_prompt_content", async () => {
    setLocaleForTest("zh-Hans");
    let submitted = 0;
    const config = makeConfig({
      revision: 1,
      prompt: [],
      references: [
        {
          id: "slot-ds-1",
          kind: "design_sheet",
          source_node_id: "",
          asset_id: "",
          design_sheet_id: "ds-1",
          role: "reference",
          design_sheet: makePreview(),
        },
      ],
      reference_admission: fullAdmission(),
      evaluated: makeEvaluatedConfig({
        can_submit: true,
        submit_errors: [],
        has_implicit_prompt_content: true,
      }),
    });
    installBackend(config, {
      onSubmit: () => {
        submitted += 1;
      },
    });

    const view = await render(
      <SettingsModalProvider>
        <NodeConfiguration
          nodeID="node-1"
          projectID="project"
          anchor={baseAnchor}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </SettingsModalProvider>,
    );
    await waitFor(() => Boolean(view.queryTestID("reference-slot-1")), "slot ready");

    const generateButton = view.byTestID<HTMLButtonElement>("configuration-generate");
    expect(generateButton.disabled).toBe(false);
    await click(generateButton);
    await waitFor(() => submitted === 1, "submitted task with empty prompt + description sheet");
  });

  test("blocks deleted design sheet, then recovers after removing slot and orphan prompt pill", async () => {
    setLocaleForTest("zh-Hans");
    let submitted = 0;
    const missingConfig = makeConfig({
      revision: 2,
      prompt: [
        { type: "ref", slot_id: "slot-gone", fallback_label: "林夏旧名" },
        { type: "text", text: "回头微笑" },
      ],
      references: [
        {
          id: "slot-gone",
          kind: "design_sheet",
          source_node_id: "",
          asset_id: "",
          design_sheet_id: "ds-gone",
          role: "reference",
          design_sheet: makePreview({ id: "ds-gone", name: "", description: "", missing: true, items: [] }),
        },
      ],
      prompt_slot_issues: {
        "slot-gone": {
          severity: "error",
          code: "prompt_ref_invalid",
          field: "prompt",
          params: { reason: "missing_design_sheet" },
        },
      },
      reference_admission: fullAdmission(),
      evaluated: makeEvaluatedConfig({
        can_submit: false,
        submit_errors: [{ severity: "error", code: "design_sheet_missing", field: "references" }],
      }),
    });
    const afterRemoveSlotConfig = makeConfig({
      revision: 3,
      prompt: missingConfig.prompt,
      references: [],
      reference_admission: fullAdmission(),
      evaluated: makeEvaluatedConfig({ can_submit: true, submit_errors: [] }),
    });
    const afterRemovePillConfig = makeConfig({
      revision: 4,
      prompt: [{ type: "text", text: "回头微笑" }],
      references: [],
      reference_admission: fullAdmission(),
      evaluated: makeEvaluatedConfig({ can_submit: true, submit_errors: [] }),
    });

    installBackend(missingConfig, {
      onSubmit: () => {
        submitted += 1;
      },
      onConfigUpdate: (method) => {
        if (method === "Nodes.PlanNodeConfigEdit") return afterRemoveSlotConfig;
        if (method === "Nodes.UpdateNodeConfig") return afterRemoveSlotConfig;
        if (method === "Nodes.CommitPromptEdit") return afterRemovePillConfig;
        return undefined;
      },
    });

    const view = await render(
      <SettingsModalProvider>
        <NodeConfiguration
          nodeID="node-1"
          projectID="project"
          anchor={baseAnchor}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </SettingsModalProvider>,
    );
    await waitFor(() => Boolean(view.queryTestID("reference-slot-1")), "missing slot rendered");

    expect(view.byTestID("reference-slot-1").getAttribute("data-slot-invalid")).toBe("true");
    const pill = document.querySelector<HTMLElement>('[data-testid="prompt-ref-pill"][data-slot-id="slot-gone"]')!;
    expect(pill.getAttribute("data-valid")).toBe("false");
    expect(pill.textContent).toContain("林夏旧名");
    expect(view.byTestID<HTMLButtonElement>("configuration-generate").disabled).toBe(true);

    // Step 1: remove missing slot -> orphan pill still blocks generate
    await click(view.byTestID("reference-slot-remove-1"));
    await waitFor(() => !view.queryTestID("reference-slot-1"), "missing slot removed");
    expect(document.querySelector('[data-testid="prompt-ref-pill"][data-slot-id="slot-gone"]')?.getAttribute("data-valid")).toBe("false");
    expect(view.byTestID<HTMLButtonElement>("configuration-generate").disabled).toBe(true);

    // Step 2: remove orphan pill -> generate recovers and submits
    await click(document.querySelector<HTMLElement>('[data-testid="prompt-ref-remove"]')!);
    await waitFor(
      () => !view.byTestID<HTMLButtonElement>("configuration-generate").disabled,
      "generate enabled after removing orphan pill",
    );
    await click(view.byTestID("configuration-generate"));
    await waitFor(() => submitted === 1, "submitted after full recovery");
  });

  test("shows slot-subject microcopy in aggregate design sheet popover for unsupported mode, incompatible items, and quota overflow", async () => {
    setLocaleForTest("zh-Hans");
    const cases: Array<{
      label: string;
      locale: "zh-Hans" | "en";
      config: NodeConfig;
      expected: string;
      unexpected: string;
    }> = [
      {
        label: "empty prompt + unsupported first-frame mode (zh-Hans)",
        locale: "zh-Hans",
        config: makeConfig({
          revision: 1,
          prompt: [],
          references: [
            {
              id: "slot-ds-1",
              kind: "design_sheet",
              source_node_id: "",
              asset_id: "",
              design_sheet_id: "ds-1",
              role: "reference",
              design_sheet: makePreview(),
            },
          ],
          prompt_slot_issues: {
            "slot-ds-1": {
              severity: "error",
              code: "prompt_ref_invalid",
              field: "prompt",
              params: { reason: "unavailable_in_mode" },
            },
          },
          reference_admission: fullAdmission({ design_sheet_accepted: false }),
          evaluated: makeEvaluatedConfig({
            can_submit: false,
            submit_errors: [
              { severity: "error", code: "design_sheet_unavailable_in_mode", field: "references" },
            ],
          }),
        }),
        expected: "当前输入模式不支持设定卡参考，请切换模式或移除",
        unexpected: "提示词引用的参考",
      },
      {
        label: "empty prompt + unsupported first-frame mode (en)",
        locale: "en",
        config: makeConfig({
          revision: 1,
          prompt: [],
          references: [
            {
              id: "slot-ds-1",
              kind: "design_sheet",
              source_node_id: "",
              asset_id: "",
              design_sheet_id: "ds-1",
              role: "reference",
              design_sheet: makePreview(),
            },
          ],
          prompt_slot_issues: {
            "slot-ds-1": {
              severity: "error",
              code: "prompt_ref_invalid",
              field: "prompt",
              params: { reason: "unavailable_in_mode" },
            },
          },
          reference_admission: fullAdmission({ design_sheet_accepted: false }),
          evaluated: makeEvaluatedConfig({
            can_submit: false,
            submit_errors: [
              { severity: "error", code: "design_sheet_unavailable_in_mode", field: "references" },
            ],
          }),
        }),
        expected:
          "Design Sheet references are not supported in the current input mode. Switch modes or remove it.",
        unexpected: "Referenced input is unavailable",
      },
      {
        label: "no compatible inputs in mode",
        locale: "zh-Hans",
        config: makeConfig({
          revision: 1,
          prompt: [],
          references: [
            {
              id: "slot-ds-1",
              kind: "design_sheet",
              source_node_id: "",
              asset_id: "",
              design_sheet_id: "ds-1",
              role: "reference",
              design_sheet: makePreview({
                description: "",
                items: [
                  {
                    id: "i-vid",
                    item_index: 0,
                    kind: "video",
                    name: "walk.mp4",
                    blob_id: "bv",
                    compatible: false,
                  },
                ],
              }),
            },
          ],
          prompt_slot_issues: {
            "slot-ds-1": {
              severity: "error",
              code: "prompt_ref_invalid",
              field: "prompt",
              params: { reason: "unavailable_in_mode" },
            },
          },
          reference_admission: fullAdmission(),
          evaluated: makeEvaluatedConfig({
            can_submit: false,
            submit_errors: [
              { severity: "error", code: "design_sheet_no_compatible_inputs", field: "references" },
            ],
          }),
        }),
        expected: "该设定卡在当前输入模式下无兼容参考，请编辑或移除",
        unexpected: "提示词引用的参考",
      },
      {
        label: "quota exceeded for compatible items",
        locale: "zh-Hans",
        config: makeConfig({
          revision: 1,
          prompt: [],
          references: [
            {
              id: "slot-ds-1",
              kind: "design_sheet",
              source_node_id: "",
              asset_id: "",
              design_sheet_id: "ds-1",
              role: "reference",
              design_sheet: makePreview(),
            },
          ],
          prompt_slot_issues: {
            "slot-ds-1": {
              severity: "error",
              code: "prompt_ref_invalid",
              field: "prompt",
              params: { reason: "unavailable_in_mode" },
            },
          },
          reference_admission: fullAdmission(),
          evaluated: makeEvaluatedConfig({
            can_submit: false,
            submit_errors: [{ severity: "error", code: "limit_exceeded", field: "references" }],
          }),
        }),
        expected: "该设定卡的兼容参考超出当前输入模式配额上限，请切换模式或移除部分参考",
        unexpected: "提示词引用的参考",
      },
    ];

    for (const tc of cases) {
      setLocaleForTest(tc.locale);
      installBackend(tc.config);
      const view = await render(
        <SettingsModalProvider>
          <NodeConfiguration
            nodeID="node-1"
            projectID="project"
            anchor={baseAnchor}
            suspended={false}
            failureTask={null}
            enqueue={(work) => work()}
            close={() => {}}
            closeCanvasLayer={() => {}}
          />
        </SettingsModalProvider>,
      );
      await waitFor(() => Boolean(view.queryTestID("reference-slot-1")), `${tc.label}: slot ready`);
      expect(view.byTestID("reference-slot-1").getAttribute("data-slot-invalid")).toBe("true");
      await click(view.byTestID("reference-slot-1-drag"));
      await waitFor(
        () => Boolean(document.querySelector('[data-testid="design-sheet-preview-popover"]')),
        `${tc.label}: popover opened`,
      );
      const popover = document.querySelector<HTMLElement>(
        '[data-testid="design-sheet-preview-popover"]',
      )!;
      expect(popover.textContent).toContain(tc.expected);
      expect(popover.textContent).not.toContain(tc.unexpected);
      await view.unmount();
    }
  });

  test("refreshes design sheet metadata on library events without clobbering dirty prompt draft", async () => {
    setLocaleForTest("zh-Hans");
    const initialConfig = makeConfig({
      revision: 2,
      prompt: [{ type: "text", text: "草稿前文" }],
      references: [
        {
          id: "slot-ds-1",
          kind: "design_sheet",
          source_node_id: "",
          asset_id: "",
          design_sheet_id: "ds-1",
          role: "reference",
          design_sheet: makePreview({ name: "旧角色名" }),
        },
      ],
      reference_admission: fullAdmission(),
      evaluated: makeEvaluatedConfig({ can_submit: true }),
    });
    const backend = installBackend(initialConfig);

    const view = await render(
      <SettingsModalProvider>
        <NodeConfiguration
          nodeID="node-1"
          projectID="project"
          anchor={baseAnchor}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
        />
      </SettingsModalProvider>,
    );
    await waitFor(() => view.byTestID("reference-slot-1").textContent?.includes("旧角色名") ?? false, "initial name rendered");

    // Simulate an uncommitted prompt draft before library event arrives
    const editorEl = document.querySelector<HTMLElement>('[contenteditable="true"]')!;
    await act(async () => {
      editorEl.focus();
      editorEl.textContent = "本地未提交草稿";
      editorEl.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "本地未提交草稿" }));
    });
    await flushMicrotasks(2);

    // Simulate library rename/edit event with SAME node config revision
    backend.setConfig({
      ...initialConfig,
      prompt: [{ type: "text", text: "服务端旧提示词" }],
      references: [
        {
          ...initialConfig.references[0]!,
          design_sheet: makePreview({ name: "新角色名", description: "新版特征描述" }),
        },
      ],
    });
    await act(async () => {
      backend.emit({ resource: "library", kind: "updated", id: "ds-1" });
    });
    await waitFor(
      () => view.byTestID("reference-slot-1").textContent?.includes("新角色名") ?? false,
      "slot synced live from library event",
    );
    expect(editorEl.textContent).toContain("本地未提交草稿");
  });

  test("shows compact quick-save button when valid media references exist and passes deduplicated items", async () => {
    setLocaleForTest("zh-Hans");
    const onSaveDesignSheet = mock((_source: SaveDesignSheetSource) => {});
    const config = makeConfig({
      revision: 1,
      prompt: "测试",
      references: [
        independentReferenceSlot("asset-1", "reference", makeMediaPreview({ name: "a.png", mime_type: "image/png" })),
        independentReferenceSlot("asset-1", "reference", makeMediaPreview({ name: "a.png", mime_type: "image/png" })),
      ],
      reference_admission: fullAdmission(),
      evaluated: makeEvaluatedConfig({ can_submit: true }),
    });
    installBackend(config);

    const view = await render(
      <SettingsModalProvider>
        <NodeConfiguration
          nodeID="node-1"
          projectID="project"
          anchor={baseAnchor}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={() => {}}
          closeCanvasLayer={() => {}}
          onSaveDesignSheet={onSaveDesignSheet}
        />
      </SettingsModalProvider>,
    );
    await waitFor(() => Boolean(view.queryTestID("reference-save-design-sheet")), "quick save rendered");
    await click(view.byTestID("reference-save-design-sheet"));
    expect(onSaveDesignSheet).toHaveBeenCalledTimes(1);
    expect(onSaveDesignSheet.mock.calls[0]![0].items).toHaveLength(1);
    expect(onSaveDesignSheet.mock.calls[0]![0].items[0]!.source).toEqual({
      type: "project_asset",
      projectAssetID: "asset-1",
    });
  });
});

describe("ReferencePicker 5th source: design sheets", () => {
  test("lists design sheets between library and local upload with scope filter, description search, compatibility counts, and block reasons", async () => {
    setLocaleForTest("zh-Hans");
    const sheets: DesignSheet[] = [
      makeLibrarySheet({ id: "ds-ok", scope: "project", name: "林夏", description: "银发红瞳" }),
      makeLibrarySheet({ id: "ds-global", scope: "global", name: "站台", description: "潮湿霓虹" }),
      makeLibrarySheet({
        id: "ds-attached",
        scope: "project",
        name: "已挂卡",
        description: "已挂载",
      }),
      makeLibrarySheet({
        id: "ds-video-only",
        scope: "project",
        name: "纯视频卡",
        description: "",
        items: [
          {
            id: "v1",
            item_index: 0,
            kind: "video",
            name: "walk.mp4",
            blob_id: "bv1",
          },
        ],
      }),
    ];
    installBackend(makeConfig(), { designSheets: sheets });
    const onChooseDesignSheet = mock(async (_sheet: DesignSheet) => {});

    const view = await render(
      <ReferencePickerPanel
        open
        projectID="project"
        attachedDesignSheetIDs={["ds-attached"]}
        referenceAdmission={fullAdmission()}
        onOpenChange={() => {}}
        onChoose={async () => {}}
        onChooseLibraryItem={async () => {}}
        onChooseDesignSheet={onChooseDesignSheet}
        onChoosePath={async () => {}}
        title={<h2>添加参考素材</h2>}
        description={<p>选择来源</p>}
      />,
    );

    const tabs = Array.from(view.container.querySelectorAll('[role="tab"]')).map((el) =>
      el.getAttribute("data-testid"),
    );
    expect(tabs).toEqual([
      "reference-tab-canvas",
      "reference-tab-project",
      "reference-tab-library",
      "reference-tab-design_sheet",
      "reference-tab-local",
    ]);

    await click(view.byTestID("reference-tab-design_sheet"));
    await waitFor(() => Boolean(view.queryTestID("reference-design-sheet-ds-ok")), "sheets loaded");

    // Counts show zero dots and dim incompatible video
    const okCard = view.byTestID("reference-design-sheet-ds-ok");
    expect(okCard.textContent).not.toContain("·");
    expect(okCard.querySelector('[data-media-kind="video"]')?.getAttribute("data-incompatible")).toBe("true");

    // Already referenced & no compatible inputs blocked
    expect(view.byTestID("reference-design-sheet-ds-attached").getAttribute("aria-disabled")).toBe("true");
    expect(view.byTestID("reference-design-sheet-ds-attached").textContent).toContain("已引用");
    expect(view.byTestID("reference-design-sheet-ds-video-only").getAttribute("aria-disabled")).toBe("true");

    // Scope filter global
    await click(view.byTestID("reference-design-sheet-scope-global"));
    expect(view.queryTestID("reference-design-sheet-ds-global")).not.toBeNull();
    expect(view.queryTestID("reference-design-sheet-ds-ok")).toBeNull();

    // Search by description
    await click(view.byTestID("reference-design-sheet-scope-all"));
    await setInput(view.byTestID<HTMLInputElement>("reference-search-input"), "霓虹");
    expect(view.queryTestID("reference-design-sheet-ds-global")).not.toBeNull();
    expect(view.queryTestID("reference-design-sheet-ds-ok")).toBeNull();

    // Choose allowed sheet
    await click(view.byTestID("reference-design-sheet-ds-global"));
    expect(onChooseDesignSheet).toHaveBeenCalledTimes(1);
    expect(onChooseDesignSheet.mock.calls[0]![0].id).toBe("ds-global");
  });
});
