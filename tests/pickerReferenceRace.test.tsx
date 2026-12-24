import { describe, expect, test } from "bun:test";
import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import { promptTokensFromText, promptTokensPlainText } from "@/lib/promptTokens";
import type { NodeConfig, PromptToken } from "@/mygo";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeConfig, makeNode } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 25)));
const insertEnd = (view: EditorView, text: string) =>
  act(async () => {
    view.dispatch(view.state.tr.insertText(text, view.state.doc.content.size - 1));
  });

function captureViews() {
  const views = new Set<EditorView>();
  const proto = EditorView.prototype as unknown as {
    updatePluginViews: (...args: unknown[]) => void;
  };
  const original = proto.updatePluginViews;
  proto.updatePluginViews = function (this: EditorView, ...args: unknown[]) {
    return (views.add(this), original.apply(this, args));
  };
  registerCleanup(() => {
    proto.updatePluginViews = original;
  });
  return views;
}

function installMygo(call: (method: string, ...args: unknown[]) => Promise<unknown>) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const globals = globalThis as Record<string, unknown>;
  const previous = globals.mygo;
  globals.mygo = {
    call,
    on: (name: string, listener: (payload: unknown) => void) => {
      const set = listeners.get(name) ?? new Set();
      set.add(listener);
      listeners.set(name, set);
      return () => set.delete(listener);
    },
  };
  registerCleanup(async () => {
    await act(async () => {
      await flushAllEntityWriters().catch(() => {});
    });
    await settle();
    if (previous === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previous;
  });
  return {
    emit: (name: string, payload: unknown) => {
      for (const listener of listeners.get(name) ?? []) {
        listener(payload);
      }
    },
  };
}

describe("picker reference race and conditional revision guard", () => {
  test("early NodeResource updated before AddPickerNodeReference preserves dirty prompt, local history, and conditionally advances confirmed revision", async () => {
    for (const scenario of [
      {
        name: "matching prompt advances revision",
        nodeID: "node-picker-race-ok",
        externalPrompt: null as string | null,
        wantExpectedRevision: 2,
        wantConflict: false,
      },
      {
        name: "concurrent external prompt keeps old revision for conflict guard",
        nodeID: "node-picker-race-conflict",
        externalPrompt: "外部改写",
        wantExpectedRevision: 1,
        wantConflict: true,
      },
    ]) {
      const views = captureViews();
      const textSource = makeNode({
        id: `src-text-${scenario.nodeID}`,
        type: "text",
        name: "脚本源",
        current_asset_id: "text-asset-1",
        text_body: "参考内容",
      });
      let config = makeConfig({
        revision: 1,
        prompt: "A",
        reference_admission: {
          ready: true,
          kinds: {
            text: {
              accepted: true,
              used: 0,
              has_limit: false,
              limit: 0,
              role_available: true,
              default_role: "reference",
            },
          },
        },
      });
      const pickerGate = Promise.withResolvers<{ config: NodeConfig; slot_id: string }>();
      let pickerStarted = false;
      let getConfigCallsAfterPicker = 0;
      const commitCalls: unknown[][] = [];

      const bus = installMygo(async (method, ...args) => {
        if (method === "Nodes.GetNode") {
          return String(args[0]) === textSource.id
            ? textSource
            : makeNode({ id: scenario.nodeID, type: "image" });
        }
        if (method === "Nodes.GetNodeConfig") {
          if (pickerStarted) getConfigCallsAfterPicker += 1;
          return structuredClone(config);
        }
        if (method === "Generation.ListModels") return [];
        if (method === "Projects.GetCanvas") {
          return {
            nodes: [
              makeCanvasNode({ node: { id: scenario.nodeID, type: "image", name: "目标" } }),
              makeCanvasNode({ node: textSource }),
            ],
          };
        }
        if (method === "Assets.ListProjectAssets") return [];
        if (method === "Library.ListMediaItems") return [];
        if (method === "Nodes.AddPickerNodeReference") {
          pickerStarted = true;
          return pickerGate.promise;
        }
        if (method === "Nodes.CommitPromptEdit") {
          commitCalls.push(args);
          const expectedRevision = Number(args[1]);
          const finalPrompt = args[3] as PromptToken[];
          if (expectedRevision !== config.revision) {
            throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
          }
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

      const rendered = await render(
        <SettingsModalProvider>
          <NodeConfiguration
            nodeID={scenario.nodeID}
            projectID="project"
            anchor={{
              nodeID: scenario.nodeID,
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
        </SettingsModalProvider>,
      );
      registerCleanup(settle);
      await waitFor(() => views.size >= 1, `${scenario.name}: editor ready`);
      const view = [...views][0]!;
      const dom = rendered.byTestID("configuration-prompt-input");
      await waitFor(() => view.state.doc.textContent === "A", `${scenario.name}: initial prompt`);

      // 通过真实参考选择器发起建连并阻塞响应
      await click(rendered.byTestID("reference-slot-add"));
      await waitFor(
        () => Boolean(document.querySelector(`[data-node-id="${textSource.id}"]`)),
        `${scenario.name}: canvas text node listed`,
      );
      await click(document.querySelector<HTMLElement>(`[data-node-id="${textSource.id}"]`)!);
      await waitFor(() => pickerStarted, `${scenario.name}: picker RPC started`);

      // 响应在途期间产生本地脏编辑（含独立局部撤销历史）
      await insertEnd(view, "B");
      expect(view.state.doc.textContent).toBe("AB");

      // 后端已提交建连并在响应到达前先推送 NodeResource updated
      config = {
        ...config,
        revision: 2,
        expected_revision: 2,
        prompt: scenario.externalPrompt
          ? promptTokensFromText(scenario.externalPrompt)
          : config.prompt,
        references: [
          {
            id: "slot-race-1",
            kind: "node_reference",
            source_node_id: textSource.id,
            asset_id: "text-asset-1",
            role: "reference",
          },
        ],
      };
      await act(async () => {
        bus.emit("resourceChanged", { resource: "node", kind: "updated", id: scenario.nodeID });
        await flushMicrotasks(3);
      });

      // 本地提示词与局部 Ctrl+Z/Ctrl+Shift+Z 历史不受抢跑更新影响
      expect(view.state.doc.textContent).toBe("AB");
      await pressKey(dom, "z", { ctrlKey: true });
      expect(view.state.doc.textContent).toBe("A");
      await pressKey(dom, "z", { ctrlKey: true, shiftKey: true });
      expect(view.state.doc.textContent).toBe("AB");

      // 释放 AddPickerNodeReference 响应，确认直接消费返回配置（仅后台 NodeResource updated 触发 1 次 GetNodeConfig）
      await act(async () => {
        pickerGate.resolve({ config: structuredClone(config), slot_id: "slot-race-1" });
        await flushMicrotasks(6);
      });
      await waitFor(
        () => Boolean(document.querySelector('[data-slot-id="slot-race-1"]')),
        `${scenario.name}: returned slot rendered`,
      );
      expect(getConfigCallsAfterPicker).toBe(1);
      expect(view.state.doc.textContent).toBe("AB");
      await pressKey(dom, "z", { ctrlKey: true });
      expect(view.state.doc.textContent).toBe("A");
      await pressKey(dom, "z", { ctrlKey: true, shiftKey: true });
      expect(view.state.doc.textContent).toBe("AB");

      // 失焦结算验证条件修订号推进语义
      await act(async () => {
        dom.dispatchEvent(new FocusEvent("blur"));
        await flushAllEntityWriters().catch(() => {});
        await flushMicrotasks(3);
      });
      expect(commitCalls).toHaveLength(1);
      expect(commitCalls[0]![1]).toBe(scenario.wantExpectedRevision);
      expect(promptTokensPlainText(commitCalls[0]![2] as PromptToken[])).toBe("A");
      expect(promptTokensPlainText(commitCalls[0]![3] as PromptToken[])).toBe("AB");
      if (scenario.wantConflict) {
        await waitFor(
          () => Boolean(rendered.queryTestID("retry-config-save")),
          `${scenario.name}: conflict retry shown`,
        );
        expect(promptTokensPlainText(config.prompt)).toBe(scenario.externalPrompt!);
      } else {
        await waitFor(
          () => rendered.byTestID("node-configuration-dock").dataset.configDirty === "false",
          `${scenario.name}: clean after commit`,
        );
        expect(promptTokensPlainText(config.prompt)).toBe("AB");
      }

      await rendered.unmount();
    }
  });
});
