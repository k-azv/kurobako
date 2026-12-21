import { describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConfigurationTextReferences } from "@/features/configuration/configurationPanelView";
import { SortableReferenceSlot } from "@/features/configuration/configurationReferences";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { keyReferenceSlots } from "@/features/configuration/referenceSlotOrdering";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import {
  independentReferenceSlot,
  makeConfig,
  makeEvaluatedConfig,
  makeInputMode,
  makeMediaPreview,
  makeModelSummary,
  makeNode,
  nodeReferenceSlot,
} from "./helpers/factories";
import { render, waitFor } from "./helpers/dom";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

function installMockMygo(call: (method: string, ...args: unknown[]) => Promise<unknown>) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const globals = globalThis as Record<string, unknown>;
  const previousMygo = globals.mygo;
  globals.mygo = {
    call,
    on: (name: string, listener: (payload: unknown) => void) => {
      const set = listeners.get(name) ?? new Set();
      set.add(listener);
      listeners.set(name, set);
      return () => {
        set.delete(listener);
      };
    },
  };
  registerCleanup(async () => {
    await act(async () => flushAllEntityWriters());
    if (previousMygo === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previousMygo;
  });
  return {
    emit: (name: string, payload: unknown) => {
      for (const listener of listeners.get(name) ?? []) {
        listener(payload);
      }
    },
  };
}

async function hoverElement(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 60, clientY: 60 }));
  });
}

async function leaveElement(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.blur();
    target.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false, relatedTarget: null }));
  });
}

describe("SortableReferenceSlot two-tier captions and zero-redundancy tooltips", () => {
  test("fixed semantic role slot reads backend role_meta, shows role label in caption, and tooltips only full source name on hover and focus", async () => {
    const view = await render(
      <TooltipProvider>
        <SortableReferenceSlot
          id="slot-fixed"
          number={1}
          slot={nodeReferenceSlot(
            "source-1",
            "asset-1",
            "first_frame",
            makeMediaPreview({ name: "ignored-file.png" }),
          )}
          kind="image"
          displayName="主角设定_正脸"
          suspended={false}
          readOnly={false}
          roles={["first_frame"]}
          roleKinds={{ first_frame: ["image"] }}
          roleMeta={{ first_frame: { fixed: true } }}
          orderedImageMode={true}
          onRoleChange={() => {}}
          onRemove={() => {}}
        />
      </TooltipProvider>,
    );

    const slotEl = view.byTestID("reference-slot-1");
    const dragHandle = view.byTestID("reference-slot-1-drag");
    expect(view.byTestID("reference-slot-1-caption").textContent).toBe("首帧");
    expect(slotEl.getAttribute("role")).toBeNull();
    expect(slotEl.getAttribute("title")).toBeNull();

    // Hover shows ONLY full source name (no role prefix, no source-kind badge, no ordinal)
    await hoverElement(dragHandle);
    await waitFor(() => Boolean(document.querySelector(".ui-tooltip-popup")), "fixed hover tooltip");
    expect(document.querySelector(".ui-tooltip-popup")?.textContent).toBe("主角设定_正脸");

    await leaveElement(dragHandle);
    await waitFor(() => !document.querySelector(".ui-tooltip-popup"), "fixed tooltip closed");

    // Keyboard focus also shows ONLY full source name
    await act(async () => {
      dragHandle.focus();
    });
    await waitFor(() => Boolean(document.querySelector(".ui-tooltip-popup")), "fixed focus tooltip");
    expect(document.querySelector(".ui-tooltip-popup")?.textContent).toBe("主角设定_正脸");
  });

  test("generic reference slot suppresses tooltip when short name fits and shows full name only when middle-truncated", async () => {
    const shortView = await render(
      <TooltipProvider>
        <SortableReferenceSlot
          id="slot-short"
          number={1}
          slot={independentReferenceSlot("asset-short", "reference", makeMediaPreview({ name: "镜01.png" }))}
          kind="image"
          displayName="镜01"
          suspended={false}
          readOnly={false}
          roles={["reference"]}
          roleKinds={{ reference: ["image"] }}
          roleMeta={{ reference: { fixed: false } }}
          orderedImageMode={false}
          onRoleChange={() => {}}
          onRemove={() => {}}
        />
      </TooltipProvider>,
    );

    const shortSlot = shortView.byTestID("reference-slot-1");
    expect(shortView.byTestID("reference-slot-1-caption").textContent).toBe("镜01");
    await hoverElement(shortSlot);
    await act(async () => {
      shortSlot.focus();
    });
    expect(document.querySelector(".ui-tooltip-popup")).toBeNull();
    await shortView.unmount();

    const longView = await render(
      <TooltipProvider>
        <SortableReferenceSlot
          id="slot-long"
          number={1}
          slot={independentReferenceSlot(
            "asset-long",
            "reference",
            makeMediaPreview({ name: "主角设定_正脸.png" }),
          )}
          kind="image"
          displayName="主角设定_正脸"
          suspended={false}
          readOnly={false}
          roles={["reference"]}
          roleKinds={{ reference: ["image"] }}
          roleMeta={{ reference: { fixed: false } }}
          orderedImageMode={false}
          onRoleChange={() => {}}
          onRemove={() => {}}
        />
      </TooltipProvider>,
    );

    const longDragHandle = longView.byTestID("reference-slot-1-drag");
    const captionText = longView.byTestID("reference-slot-1-caption").textContent ?? "";
    expect(captionText).toContain("…");
    expect(captionText.startsWith("主")).toBe(true);
    expect(captionText.endsWith("脸")).toBe(true);
    expect(captionText).not.toBe("主角设定_正脸");

    await hoverElement(longDragHandle);
    await waitFor(() => Boolean(document.querySelector(".ui-tooltip-popup")), "long hover tooltip");
    expect(document.querySelector(".ui-tooltip-popup")?.textContent).toBe("主角设定_正脸");

    await leaveElement(longDragHandle);
    await waitFor(() => !document.querySelector(".ui-tooltip-popup"), "long tooltip closed");

    await act(async () => {
      longDragHandle.focus();
    });
    await waitFor(() => Boolean(document.querySelector(".ui-tooltip-popup")), "long focus tooltip");
    expect(document.querySelector(".ui-tooltip-popup")?.textContent).toBe("主角设定_正脸");
  });
});

describe("ConfigurationTextReferences zero-redundancy tooltips and live rename sync", () => {
  test("shows only body summary when name fits, suppresses tooltip when empty, and adds full name only when truncated", async () => {
    const longName = "非常非常长的开场旁白脚本节点名称_最终定稿版本_不要截断";
    const slots = keyReferenceSlots([
      nodeReferenceSlot("text-body-only", ""),
      nodeReferenceSlot("text-empty", ""),
      nodeReferenceSlot("text-truncated-body", ""),
      nodeReferenceSlot("text-truncated-empty", ""),
    ]);
    const view = await render(
      <TooltipProvider>
        <ConfigurationTextReferences
          slots={slots}
          sources={{
            "text-body-only": makeNode({
              id: "text-body-only",
              type: "text",
              name: "开场旁白",
              text_body: "雨夜街头的独白内容",
            }),
            "text-empty": makeNode({
              id: "text-empty",
              type: "text",
              name: "空白脚本",
              text_body: "   ",
            }),
            "text-truncated-body": makeNode({
              id: "text-truncated-body",
              type: "text",
              name: longName,
              text_body: "暴雨霓虹下的追逐戏",
            }),
            "text-truncated-empty": makeNode({
              id: "text-truncated-empty",
              type: "text",
              name: longName,
              text_body: "",
            }),
          }}
          readOnly={false}
          onRemove={() => {}}
        />
      </TooltipProvider>,
    );

    const pills = [...view.container.querySelectorAll<HTMLElement>(".configuration-text-pill")];
    expect(pills).toHaveLength(4);
    for (const pill of pills) {
      expect(pill.querySelector("span.truncate")?.getAttribute("title")).toBeNull();
    }

    // 1. Short name + body -> tooltip shows ONLY body summary (no repeated node name)
    await hoverElement(pills[0]!);
    await waitFor(() => Boolean(document.querySelector(".ui-tooltip-popup")), "body tooltip");
    expect(document.querySelector(".ui-tooltip-popup")?.textContent).toBe("雨夜街头的独白内容");
    await leaveElement(pills[0]!);
    await waitFor(() => !document.querySelector(".ui-tooltip-popup"), "body tooltip closed");

    await act(async () => {
      pills[0]!.focus();
    });
    await waitFor(() => Boolean(document.querySelector(".ui-tooltip-popup")), "body focus tooltip");
    expect(document.querySelector(".ui-tooltip-popup")?.textContent).toBe("雨夜街头的独白内容");
    await leaveElement(pills[0]!);
    await waitFor(() => !document.querySelector(".ui-tooltip-popup"), "body focus tooltip closed");

    // 2. Short name + empty body -> NO tooltip on hover or focus
    await hoverElement(pills[1]!);
    await act(async () => {
      pills[1]!.focus();
    });
    expect(document.querySelector(".ui-tooltip-popup")).toBeNull();

    // 3. Truncated name + body -> tooltip includes full name AND body summary
    await hoverElement(pills[2]!);
    await waitFor(() => Boolean(document.querySelector(".ui-tooltip-popup")), "truncated+body tooltip");
    const truncatedBodyText = document.querySelector(".ui-tooltip-popup")?.textContent ?? "";
    expect(truncatedBodyText).toContain(longName);
    expect(truncatedBodyText).toContain("暴雨霓虹下的追逐戏");
    await leaveElement(pills[2]!);
    await waitFor(() => !document.querySelector(".ui-tooltip-popup"), "truncated+body closed");

    // 4. Truncated name + empty body -> tooltip shows ONLY full name
    await act(async () => {
      pills[3]!.focus();
    });
    await waitFor(() => Boolean(document.querySelector(".ui-tooltip-popup")), "truncated-only tooltip");
    expect(document.querySelector(".ui-tooltip-popup")?.textContent).toBe(longName);
  });

  test("syncs media reference slot caption and text capsule live on source node rename without writing downstream config", async () => {
    const targetID = "target-video-rename-sync";
    const imageSourceID = "source-img-rename";
    const textSourceID = "source-text-rename";
    let imageSourceName = "旧图";
    let textSourceName = "旧词";
    const updateCalls: unknown[] = [];

    const modes = [
      makeInputMode({
        id: "omni-reference",
        roles: { reference: ["text", "image", "video", "audio"] },
        role_meta: { reference: { fixed: false } },
        limits: { image: 10, video: 5, audio: 5 },
      }),
    ];
    const modelSummary = makeModelSummary({
      provider_id: "provider-minimax",
      provider_name: "MiniMax",
      model_id: "MiniMax-H3",
      display_name: "MiniMax-H3",
      node_kind: "video",
    });

    const mockBus = installMockMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode") {
        const id = args[0] as string;
        if (id === targetID) {
          return makeNode({
            id: targetID,
            type: "video",
            node_references: [
              { source_node_id: imageSourceID, source_type: "image", current_asset_id: "asset-img" },
              { source_node_id: textSourceID, source_type: "text", current_asset_id: "" },
            ],
          });
        }
        if (id === imageSourceID) {
          return makeNode({ id: imageSourceID, type: "image", name: imageSourceName });
        }
        if (id === textSourceID) {
          return makeNode({
            id: textSourceID,
            type: "text",
            name: textSourceName,
            text_body: "镜头缓慢推进",
          });
        }
      }
      if (method === "Nodes.GetNodeConfig") {
        return makeConfig({
          provider_id: "provider-minimax",
          model_id: "MiniMax-H3",
          input_mode: "omni-reference",
          evaluated: makeEvaluatedConfig({
            provider_name: "MiniMax",
            model_display_name: "MiniMax-H3",
            active_mode: "omni-reference",
            modes,
          }),
          references: [
            nodeReferenceSlot(
              imageSourceID,
              "asset-img",
              "reference",
              makeMediaPreview({ name: "asset.png" }),
            ),
            nodeReferenceSlot(textSourceID, "", "reference"),
          ],
        });
      }
      if (method === "Generation.ListModels") return [modelSummary];
      if (method === "Nodes.UpdateNodeConfig") {
        updateCalls.push(args);
        throw new Error("UpdateNodeConfig must not be called on source rename");
      }
      throw new Error(`Unexpected call: ${method}`);
    });

    const view = await render(
      <SettingsModalProvider>
        <NodeConfiguration
          nodeID={targetID}
          projectID="project"
          anchor={{
            nodeID: targetID,
            type: "video",
            x: 100,
            y: 100,
            width: 224,
            height: 126,
            right: 324,
            bottom: 226,
            centerX: 212,
            centerY: 163,
          }}
          suspended={false}
          failureTask={null}
          enqueue={async (work) => {
            await work();
          }}
          close={mock(() => {})}
          closeCanvasLayer={mock(() => {})}
        />
      </SettingsModalProvider>,
    );

    await waitFor(
      () => view.queryTestID("reference-slot-1-caption")?.textContent === "旧图",
      "initial media source name",
    );
    expect(view.container.querySelector(".configuration-text-pill")?.textContent).toContain("旧词");

    imageSourceName = "新图";
    textSourceName = "新词";
    await act(async () => {
      mockBus.emit("resourceChanged", { resource: "node", kind: "updated", id: imageSourceID });
      mockBus.emit("resourceChanged", { resource: "node", kind: "updated", id: textSourceID });
    });

    await waitFor(
      () => view.queryTestID("reference-slot-1-caption")?.textContent === "新图",
      "updated media source name",
    );
    await waitFor(
      () =>
        Boolean(view.container.querySelector(".configuration-text-pill")?.textContent?.includes("新词")),
      "updated text source name",
    );
    expect(updateCalls).toHaveLength(0);
  });
});
