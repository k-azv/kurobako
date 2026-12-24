import { describe, expect, test } from "bun:test";
import { history, redo, undo } from "@tiptap/pm/history";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import type { PromptToken } from "@/api/client";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import {
  createPendingMentionReplacement,
  dispatchMentionReplacementWithHistoryBoundary,
  freezePendingMentionReplacement,
  mapPendingMentionReplacement,
  replaceMentionInSnapshot,
} from "@/features/configuration/promptMentionLink";
import { promptTokensPlainText } from "@/lib/promptTokens";
import type { NodeConfig } from "@/mygo";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { makeCanvasNode, makeConfig, makeEvaluatedConfig, makeNode } from "./helpers/factories";
import {
  captureViews,
  imageAndTextMode,
  insertAtEnd,
  installMygo,
  makeReadyAdmission,
  mentionItems,
  mountMentionPanel,
} from "./helpers/mentionLinkHarness";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";

useZhLocale();

const testSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*", toDOM: () => ["p", 0] },
    text: { group: "inline" },
    promptRef: {
      group: "inline",
      inline: true,
      atom: true,
      attrs: { slotId: { default: "" }, fallbackLabel: { default: "" } },
      toDOM: (node) => ["span", { "data-prompt-ref": "", "data-slot-id": node.attrs.slotId }],
    },
  },
});

function docToTokens(doc: EditorState["doc"]): PromptToken[] {
  const tokens: PromptToken[] = [];
  let text = "";
  const flush = () => {
    if (!text) return;
    tokens.push({ type: "text", text });
    text = "";
  };
  for (let blockIndex = 0; blockIndex < doc.childCount; blockIndex += 1) {
    if (blockIndex > 0) text += "\n";
    doc.child(blockIndex).forEach((child) => {
      if (child.isText) text += child.text ?? "";
      else if (child.type.name === "promptRef") {
        flush();
        tokens.push({
          type: "ref",
          slot_id: String(child.attrs.slotId ?? ""),
          fallback_label: String(child.attrs.fallbackLabel ?? ""),
        });
      }
    });
  }
  flush();
  return tokens;
}

function mountView(text: string) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const state = EditorState.create({
    schema: testSchema,
    doc: testSchema.node("doc", null, [
      text
        ? testSchema.node("paragraph", null, [testSchema.text(text)])
        : testSchema.node("paragraph"),
    ]),
    plugins: [history({ newGroupDelay: 500 })],
  });
  const view = new EditorView(host, { state });
  registerCleanup(() => {
    view.destroy();
    host.remove();
  });
  return view;
}

describe("promptMentionLink ProseMirror mechanics", () => {
  test("maps @query range across concurrent edits, splits history into independent undo/redo steps, and invalidates when @ is deleted", () => {
    const view2 = mountView("前文 @角色");
    const pending2 = createPendingMentionReplacement("target", "src-1", "主角", 4, 7);
    mapPendingMentionReplacement(pending2, view2.state.tr);
    expect(pending2.from).toBe(4);
    const trBefore = view2.state.tr.insertText("甲", 1);
    mapPendingMentionReplacement(pending2, trBefore);
    view2.dispatch(trBefore);

    const trInside = view2.state.tr.insertText("乙", 6);
    mapPendingMentionReplacement(pending2, trInside);
    view2.dispatch(trInside);

    const trAfter = view2.state.tr.insertText("后文", view2.state.doc.content.size - 1);
    mapPendingMentionReplacement(pending2, trAfter);
    view2.dispatch(trAfter);

    expect(pending2.valid).toBe(true);
    expect(view2.state.doc.textBetween(pending2.from, pending2.to)).toBe("@乙角色");

    const replaced = dispatchMentionReplacementWithHistoryBoundary(view2, pending2, "slot-1");
    expect(replaced).toBe(true);
    expect(docToTokens(view2.state.doc)).toEqual([
      { type: "text", text: "甲前文 " },
      { type: "ref", slot_id: "slot-1", fallback_label: "主角" },
      { type: "text", text: "后文" },
    ]);

    const trTail = view2.state.tr.insertText("。", view2.state.doc.content.size - 1);
    view2.dispatch(trTail);
    expect(undo(view2.state, view2.dispatch)).toBe(true);
    expect(docToTokens(view2.state.doc)).toEqual([
      { type: "text", text: "甲前文 " },
      { type: "ref", slot_id: "slot-1", fallback_label: "主角" },
      { type: "text", text: "后文" },
    ]);
    expect(undo(view2.state, view2.dispatch)).toBe(true);
    expect(docToTokens(view2.state.doc)).toEqual([{ type: "text", text: "甲前文 @乙角色后文" }]);
    expect(undo(view2.state, view2.dispatch)).toBe(true);
    expect(docToTokens(view2.state.doc)).toEqual([{ type: "text", text: "甲前文 @乙角色" }]);
    expect(redo(view2.state, view2.dispatch)).toBe(true);
    expect(redo(view2.state, view2.dispatch)).toBe(true);
    expect(docToTokens(view2.state.doc)).toEqual([
      { type: "text", text: "甲前文 " },
      { type: "ref", slot_id: "slot-1", fallback_label: "主角" },
      { type: "text", text: "后文" },
    ]);

    const view3 = mountView("前文 @角色");
    const pending3 = createPendingMentionReplacement("target", "src-1", "主角", 4, 7);
    const delAt = view3.state.tr.delete(4, 5);
    mapPendingMentionReplacement(pending3, delAt);
    view3.dispatch(delAt);
    expect(pending3.valid).toBe(false);
    expect(dispatchMentionReplacementWithHistoryBoundary(view3, pending3, "slot-1")).toBe(false);
  });

  test("freezes detached snapshot across single-paragraph, multi-paragraph, start-of-doc, and existing pill ranges", () => {
    const doc1 = testSchema.node("doc", null, [
      testSchema.node("paragraph", null, [
        testSchema.node("promptRef", { slotId: "old", fallbackLabel: "旧图" }),
        testSchema.text(" @新后文"),
      ]),
    ]);
    const p1 = createPendingMentionReplacement("target", "src-2", "新图", 3, 5);
    freezePendingMentionReplacement(p1, doc1, docToTokens);
    expect(replaceMentionInSnapshot(p1.detachedSnapshot!, "slot-new")).toEqual([
      { type: "ref", slot_id: "old", fallback_label: "旧图" },
      { type: "text", text: " " },
      { type: "ref", slot_id: "slot-new", fallback_label: "新图" },
      { type: "text", text: "后文" },
    ]);

    const doc2 = testSchema.node("doc", null, [
      testSchema.node("paragraph", null, [testSchema.text("第一段")]),
      testSchema.node("paragraph", null, [testSchema.text("甲 @词 乙")]),
      testSchema.node("paragraph", null, [testSchema.text("第三段")]),
    ]);
    const p2 = createPendingMentionReplacement("target", "src-3", "剧本", 8, 10);
    freezePendingMentionReplacement(p2, doc2, docToTokens);
    expect(replaceMentionInSnapshot(p2.detachedSnapshot!, "slot-txt")).toEqual([
      { type: "text", text: "第一段\n甲 " },
      { type: "ref", slot_id: "slot-txt", fallback_label: "剧本" },
      { type: "text", text: " 乙\n第三段" },
    ]);

    const doc3 = testSchema.node("doc", null, [
      testSchema.node("paragraph", null, [testSchema.text("@词")]),
    ]);
    const p3 = createPendingMentionReplacement("target", "src-4", "角色", 1, 3);
    freezePendingMentionReplacement(p3, doc3, docToTokens);
    expect(replaceMentionInSnapshot(p3.detachedSnapshot!, "slot-only")).toEqual([
      { type: "ref", slot_id: "slot-only", fallback_label: "角色" },
    ]);
  });
});

describe("NodeConfiguration @ mention barriers and local undo boundary", () => {
  test("generate awaits in-flight @ link before readOnly lock: submits pill on success and aborts preserving error on failure", async () => {
    for (const shouldFail of [false, true]) {
      const views = captureViews();
      const nodeID = shouldFail ? "target-gen-fail" : "target-gen-ok";
      const srcImg = makeNode({
        id: `src-${nodeID}`,
        type: "image",
        name: "角色",
        current_asset_id: "asset-gen",
      });
      let config = makeConfig({
        revision: 1,
        input_mode: "omni-reference",
        evaluated: makeEvaluatedConfig({
          active_mode: "omni-reference",
          modes: [imageAndTextMode()],
          can_submit: true,
        }),
        reference_admission: makeReadyAdmission(),
      });
      const linkGate = Promise.withResolvers<void>();
      let linkStarted = false;
      let committedPrompt: PromptToken[] | null = null;
      let submitCount = 0;

      installMygo(async (method, ...args) => {
        if (method === "Nodes.GetNode")
          return String(args[0]) === srcImg.id ? srcImg : makeNode({ id: String(args[0]), type: "video" });
        if (method === "Nodes.GetNodeConfig") return structuredClone(config);
        if (method === "Generation.ListModels") return [];
        if (method === "Projects.GetCanvas") return { nodes: [makeCanvasNode({ node: srcImg })] };
        if (method === "Nodes.AddPickerNodeReference") {
          linkStarted = true;
          await linkGate.promise;
          if (shouldFail) throw new Error('kurobako_err:{"code":"node_locked"}');
          config = {
            ...config,
            revision: 2,
            expected_revision: 2,
            references: [
              {
                id: "slot-gen",
                kind: "node_reference",
                source_node_id: srcImg.id,
                asset_id: "asset-gen",
                role: "reference",
              },
            ],
          };
          return { config: structuredClone(config), slot_id: "slot-gen" };
        }
        if (method === "Nodes.CommitPromptEdit") {
          committedPrompt = args[3] as PromptToken[];
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: committedPrompt,
          };
          return structuredClone(config);
        }
        if (method === "Nodes.SubmitNodeTask") {
          submitCount += 1;
          return {};
        }
        return [];
      });

      const rendered = await render(mountMentionPanel(nodeID));
      await waitFor(() => views.size === 1, "editor ready");
      const view = [...views][0]!;
      const dom = rendered.byTestID("configuration-prompt-input");
      await waitFor(() => dom.getAttribute("aria-disabled") === "false", "config ready");

      await insertAtEnd(view, "@角色");
      await waitFor(() => mentionItems().length === 1, "candidate ready");
      await click(mentionItems()[0]!);
      await waitFor(() => linkStarted, "link started");

      await click(rendered.byTestID("configuration-generate"));
      await act(async () => {
        await flushMicrotasks(2);
      });
      expect(dom.getAttribute("aria-readonly")).toBe("false");
      expect(submitCount).toBe(0);

      await act(async () => {
        linkGate.resolve();
        await flushMicrotasks(10);
      });

      if (shouldFail) {
        await waitFor(
          () => Boolean(rendered.container.querySelector('[role="alert"]')?.textContent),
          "failure alert preserved",
        );
        expect(submitCount).toBe(0);
        expect(committedPrompt).toBeNull();
        expect(dom.getAttribute("aria-readonly")).toBe("false");
      } else {
        await waitFor(() => submitCount === 1, "submitted after pill commit");
        expect(committedPrompt).toEqual([
          { type: "ref", slot_id: "slot-gen", fallback_label: "角色" },
        ]);
      }
      await rendered.unmount();
    }
  });

  test("closing panel and rapid A -> B -> A during in-flight @ link persist detached pill on A without leaking to B", async () => {
    {
      const views = captureViews();
      const srcImg = makeNode({
        id: "src-unmount",
        type: "image",
        name: "主角",
        current_asset_id: "a-u",
      });
      let config = makeConfig({
        revision: 1,
        prompt: "前文 ",
        input_mode: "omni-reference",
        evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
        reference_admission: makeReadyAdmission(),
      });
      const gate = Promise.withResolvers<void>();
      let committed: PromptToken[] | null = null;
      installMygo(async (method, ...args) => {
        if (method === "Nodes.GetNode")
          return String(args[0]) === srcImg.id ? srcImg : makeNode({ id: String(args[0]), type: "video" });
        if (method === "Nodes.GetNodeConfig") return structuredClone(config);
        if (method === "Generation.ListModels") return [];
        if (method === "Projects.GetCanvas") return { nodes: [makeCanvasNode({ node: srcImg })] };
        if (method === "Nodes.AddPickerNodeReference") {
          await gate.promise;
          config = {
            ...config,
            revision: 2,
            expected_revision: 2,
            references: [
              { id: "slot-u", kind: "node_reference", source_node_id: srcImg.id, asset_id: "a-u", role: "reference" },
            ],
          };
          return { config: structuredClone(config), slot_id: "slot-u" };
        }
        if (method === "Nodes.CommitPromptEdit") {
          committed = args[3] as PromptToken[];
          config = {
            ...config,
            revision: config.revision + 1,
            expected_revision: config.revision + 1,
            prompt: committed,
          };
          return structuredClone(config);
        }
        return [];
      });
      const rendered = await render(mountMentionPanel("node-unmount"));
      await waitFor(() => views.size === 1, "unmount editor ready");
      const view = [...views][0]!;
      await waitFor(() => view.state.doc.textContent === "前文 ", "unmount loaded");
      await insertAtEnd(view, "@主角");
      await waitFor(() => mentionItems().length === 1, "unmount candidate");
      await click(mentionItems()[0]!);
      await rendered.unmount();
      await act(async () => {
        gate.resolve();
        await flushAllEntityWriters();
      });
      expect(committed).toEqual([
        { type: "text", text: "前文 " },
        { type: "ref", slot_id: "slot-u", fallback_label: "主角" },
      ]);
    }

    {
      const views = captureViews();
      const srcImg = makeNode({
        id: "src-ab",
        type: "image",
        name: "主角",
        current_asset_id: "a-ab",
      });
      const configs: Record<string, NodeConfig> = {
        "node-a": makeConfig({
          revision: 1,
          prompt: "甲",
          input_mode: "omni-reference",
          evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
          reference_admission: makeReadyAdmission(),
        }),
        "node-b": makeConfig({
          revision: 1,
          prompt: "乙",
          input_mode: "omni-reference",
          evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
          reference_admission: makeReadyAdmission(),
        }),
      };
      const gate = Promise.withResolvers<void>();
      let linkStarted = false;
      installMygo(async (method, ...args) => {
        if (method === "Nodes.GetNode")
          return String(args[0]) === srcImg.id ? srcImg : makeNode({ id: String(args[0]), type: "video" });
        if (method === "Nodes.GetNodeConfig") return structuredClone(configs[String(args[0])]!);
        if (method === "Generation.ListModels") return [];
        if (method === "Projects.GetCanvas") return { nodes: [makeCanvasNode({ node: srcImg })] };
        if (method === "Nodes.AddPickerNodeReference") {
          linkStarted = true;
          await gate.promise;
          const targetID = String(args[1]);
          configs[targetID] = {
            ...configs[targetID]!,
            revision: configs[targetID]!.revision + 1,
            expected_revision: configs[targetID]!.revision + 1,
            references: [
              { id: "slot-ab", kind: "node_reference", source_node_id: srcImg.id, asset_id: "a-ab", role: "reference" },
            ],
          };
          return { config: structuredClone(configs[targetID]!), slot_id: "slot-ab" };
        }
        if (method === "Nodes.CommitPromptEdit") {
          const targetID = String(args[0]);
          if (Number(args[1]) !== configs[targetID]!.revision) {
            throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
          }
          configs[targetID] = {
            ...configs[targetID]!,
            revision: configs[targetID]!.revision + 1,
            expected_revision: configs[targetID]!.revision + 1,
            prompt: args[3] as PromptToken[],
          };
          return structuredClone(configs[targetID]!);
        }
        return [];
      });
      const rendered = await render(mountMentionPanel("node-a"));
      await waitFor(() => views.size === 1, "ab editor ready");
      const view = [...views][0]!;
      await waitFor(() => view.state.doc.textContent === "甲", "node-a loaded");
      await insertAtEnd(view, " @主角");
      await waitFor(() => mentionItems().length === 1, "ab candidate");
      await click(mentionItems()[0]!);
      await waitFor(() => linkStarted, "ab link started");
      await rendered.rerender(mountMentionPanel("node-b"));
      await waitFor(() => view.state.doc.textContent === "乙", "node-b loaded");
      await rendered.rerender(mountMentionPanel("node-a"));
      await act(async () => {
        gate.resolve();
        await flushAllEntityWriters();
        await flushMicrotasks(8);
      });
      await waitFor(
        () => Boolean(rendered.queryTestID("prompt-ref-pill")),
        "node-a reloaded with pill",
      );
      expect(configs["node-a"]!.prompt).toEqual([
        { type: "text", text: "甲 " },
        { type: "ref", slot_id: "slot-ab", fallback_label: "主角" },
      ]);
      expect(configs["node-b"]!.prompt).toEqual([{ type: "text", text: "乙" }]);
      await rendered.unmount();
    }
  });

  test("splits fast consecutive edit -> @ link -> trailing edit into independent local undo/redo steps keeping canvas slot, and commits zero net change when undone to baseline", async () => {
    const views = captureViews();
    const srcImg = makeNode({
      id: "src-undo",
      type: "image",
      name: "主角",
      current_asset_id: "a-undo",
    });
    let config = makeConfig({
      revision: 1,
      prompt: "基线",
      input_mode: "omni-reference",
      evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
      reference_admission: makeReadyAdmission(),
    });
    const commitCalls: unknown[][] = [];
    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode")
        return String(args[0]) === srcImg.id ? srcImg : makeNode({ id: String(args[0]), type: "video" });
      if (method === "Nodes.GetNodeConfig") return structuredClone(config);
      if (method === "Generation.ListModels") return [];
      if (method === "Projects.GetCanvas") return { nodes: [makeCanvasNode({ node: srcImg })] };
      if (method === "Nodes.AddPickerNodeReference") {
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          references: [
            { id: "slot-undo", kind: "node_reference", source_node_id: srcImg.id, asset_id: "a-undo", role: "reference" },
          ],
        };
        return { config: structuredClone(config), slot_id: "slot-undo" };
      }
      if (method === "Nodes.CommitPromptEdit") {
        commitCalls.push(args);
        config = {
          ...config,
          revision: config.revision + 1,
          expected_revision: config.revision + 1,
          prompt: args[3] as PromptToken[],
        };
        return structuredClone(config);
      }
      return [];
    });

    const rendered = await render(mountMentionPanel("target-undo"));
    await waitFor(() => views.size === 1, "undo editor ready");
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => view.state.doc.textContent === "基线", "baseline loaded");

    await insertAtEnd(view, " @主角");
    await waitFor(() => mentionItems().length === 1, "undo candidate");
    await click(mentionItems()[0]!);
    await waitFor(() => Boolean(rendered.queryTestID("prompt-ref-pill")), "pill inserted");
    await insertAtEnd(view, "后文");
    expect(view.state.doc.textContent).toBe("基线 后文");

    await pressKey(dom, "z", { ctrlKey: true });
    expect(rendered.queryTestID("prompt-ref-pill")).not.toBeNull();
    expect(view.state.doc.textContent).toBe("基线 ");
    await pressKey(dom, "z", { ctrlKey: true });
    expect(rendered.queryTestID("prompt-ref-pill")).toBeNull();
    expect(view.state.doc.textContent).toBe("基线 @主角");
    expect(document.querySelector('[data-slot-id="slot-undo"]')).not.toBeNull();

    await pressKey(dom, "z", { ctrlKey: true, shiftKey: true });
    await waitFor(
      () => rendered.queryTestID("prompt-ref-pill")?.dataset.valid === "true",
      "restored valid pill",
    );

    await pressKey(dom, "z", { ctrlKey: true });
    await pressKey(dom, "z", { ctrlKey: true });
    expect(view.state.doc.textContent).toBe("基线");
    await act(async () => {
      dom.dispatchEvent(new FocusEvent("blur"));
      await flushAllEntityWriters();
      await flushMicrotasks(4);
    });
    expect(commitCalls).toHaveLength(1);
    expect(promptTokensPlainText(commitCalls[0]![2] as PromptToken[])).toBe("基线");
    expect(promptTokensPlainText(commitCalls[0]![3] as PromptToken[])).toBe("基线");
  });

  test("rapid A -> B -> A with an in-flight blur commit and subsequent @ link keeps order commit-1 -> link -> commit-2 -> reload", async () => {
    const views = captureViews();
    const srcImg = makeNode({
      id: "src-seq",
      type: "image",
      name: "主角",
      current_asset_id: "a-seq",
    });
    const configs: Record<string, NodeConfig> = {
      "node-a": makeConfig({
        revision: 1,
        prompt: "甲",
        input_mode: "omni-reference",
        evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
        reference_admission: makeReadyAdmission(),
      }),
      "node-b": makeConfig({
        revision: 1,
        prompt: "乙",
        input_mode: "omni-reference",
        evaluated: makeEvaluatedConfig({ active_mode: "omni-reference", modes: [imageAndTextMode()] }),
        reference_admission: makeReadyAdmission(),
      }),
    };
    const events: string[] = [];
    const firstCommitGate = Promise.withResolvers<void>();
    const linkGate = Promise.withResolvers<void>();
    let firstCommitStarted = false;
    let linkStarted = false;
    let commitCount = 0;
    let switchedBackToA = false;

    installMygo(async (method, ...args) => {
      if (method === "Nodes.GetNode")
        return String(args[0]) === srcImg.id ? srcImg : makeNode({ id: String(args[0]), type: "video" });
      if (method === "Nodes.GetNodeConfig") {
        const targetID = String(args[0]);
        if (targetID === "node-a" && switchedBackToA) {
          events.push("load-a-reloaded");
        }
        return structuredClone(configs[targetID]!);
      }
      if (method === "Generation.ListModels") return [];
      if (method === "Projects.GetCanvas") return { nodes: [makeCanvasNode({ node: srcImg })] };
      if (method === "Nodes.AddPickerNodeReference") {
        linkStarted = true;
        await linkGate.promise;
        const targetID = String(args[1]);
        configs[targetID] = {
          ...configs[targetID]!,
          revision: configs[targetID]!.revision + 1,
          expected_revision: configs[targetID]!.revision + 1,
          references: [
            { id: "slot-seq", kind: "node_reference", source_node_id: srcImg.id, asset_id: "a-seq", role: "reference" },
          ],
        };
        events.push("link");
        return { config: structuredClone(configs[targetID]!), slot_id: "slot-seq" };
      }
      if (method === "Nodes.CommitPromptEdit") {
        const targetID = String(args[0]);
        commitCount += 1;
        const label = `commit-${commitCount}`;
        if (commitCount === 1) {
          firstCommitStarted = true;
          await firstCommitGate.promise;
        }
        if (Number(args[1]) !== configs[targetID]!.revision) {
          throw new Error('kurobako_err:{"code":"config_revision_conflict"}');
        }
        configs[targetID] = {
          ...configs[targetID]!,
          revision: configs[targetID]!.revision + 1,
          expected_revision: configs[targetID]!.revision + 1,
          prompt: args[3] as PromptToken[],
        };
        events.push(label);
        return structuredClone(configs[targetID]!);
      }
      return [];
    });

    const rendered = await render(mountMentionPanel("node-a"));
    await waitFor(() => views.size === 1, "seq editor ready");
    const view = [...views][0]!;
    const dom = rendered.byTestID("configuration-prompt-input");
    await waitFor(() => view.state.doc.textContent === "甲", "node-a loaded");

    await insertAtEnd(view, " 丙");
    await act(async () => {
      dom.dispatchEvent(new FocusEvent("blur"));
      await flushMicrotasks(2);
    });
    await waitFor(() => firstCommitStarted, "first blur commit started");

    await insertAtEnd(view, " @主角");
    await waitFor(() => mentionItems().length === 1, "seq candidate");
    await click(mentionItems()[0]!);
    await act(async () => {
      await flushMicrotasks(2);
    });
    // AddPickerNodeReference 与首次失焦提交共用 entityQueues，此时尚未真正进入 IPC，但会话已持有 pendingMentionLinks
    expect(linkStarted).toBe(false);

    await rendered.rerender(mountMentionPanel("node-b"));
    await waitFor(() => view.state.doc.textContent === "乙", "node-b loaded");

    switchedBackToA = true;
    await rendered.rerender(mountMentionPanel("node-a"));
    await act(async () => {
      await flushMicrotasks(4);
    });
    expect(events).toEqual([]);

    await act(async () => {
      firstCommitGate.resolve();
      await flushMicrotasks(6);
    });
    await waitFor(() => linkStarted, "seq link started after commit-1");
    expect(events).toEqual(["commit-1"]);

    await act(async () => {
      linkGate.resolve();
      await flushAllEntityWriters();
      await flushMicrotasks(8);
    });
    await waitFor(() => events.includes("load-a-reloaded"), "node-a reloaded");
    expect(events).toEqual(["commit-1", "link", "commit-2", "load-a-reloaded"]);
    await waitFor(
      () => rendered.queryTestID("prompt-ref-pill")?.dataset.valid === "true",
      "node-a reloaded with valid pill",
    );
    expect(configs["node-a"]!.prompt).toEqual([
      { type: "text", text: "甲 丙 " },
      { type: "ref", slot_id: "slot-seq", fallback_label: "主角" },
    ]);
    expect(configs["node-b"]!.prompt).toEqual([{ type: "text", text: "乙" }]);
    expect(docToTokens(view.state.doc)).toEqual([
      { type: "text", text: "甲 丙 " },
      { type: "ref", slot_id: "slot-seq", fallback_label: "主角" },
    ]);
    expect(rendered.container.querySelector('[role="alert"]')).toBeNull();
    await rendered.unmount();
  });
});
