import { describe, expect, test } from "bun:test";
import { TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import type { EvaluatedMode, Node, PromptToken, ReferenceSlot } from "@/api/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PromptEditor } from "@/features/configuration/PromptEditor";
import { PromptMentionMenu } from "@/features/configuration/PromptMentionMenu";
import {
  buildPromptMentionGroups,
  buildPromptReferences,
} from "@/features/configuration/promptReferences";
import { setLocaleForTest } from "@/lib/i18n";
import { parseStructuredPromptPasteHTML } from "@/lib/promptTokens";
import { render, waitFor } from "./helpers/dom";
import {
  independentReferenceSlot,
  makeMediaPreview,
  makeNode,
  nodeReferenceSlot,
} from "./helpers/factories";
import { registerCleanup } from "./setup";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 25)));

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

function firstLastMode(): EvaluatedMode {
  return {
    id: "first-last-frame",
    roles: {
      first_frame: ["image"],
      last_frame: ["image"],
      reference: ["text"],
    },
    role_meta: {
      first_frame: { fixed: true },
      last_frame: { fixed: true },
      reference: { fixed: false },
    },
    role_rules: {
      first_frame: { kinds: ["image"], min: 1, max: 1, exclusive_with: [] },
      last_frame: { kinds: ["image"], min: 0, max: 1, exclusive_with: [] },
    },
    limits: { image: 2 },
    max_total_media: 2,
  };
}

function omniMode(): EvaluatedMode {
  return {
    id: "omni-reference",
    roles: {
      reference: ["image", "video", "audio", "text"],
    },
    role_meta: {
      reference: { fixed: false },
    },
    role_rules: {},
    limits: { image: 9, video: 3, audio: 3 },
    max_total_media: 12,
  };
}

const slotKindFrom = (sources: Record<string, Node>) => (slot: ReferenceSlot) => {
  const mime = slot.media?.mime_type ?? "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return sources[slot.source_node_id]?.type ?? "image";
};

describe("PromptEditor atomic reference pills", () => {
  test("renders live reference display name, syncs rename without firing onChange, and deletes atomically via x button and Backspace", async () => {
    const views = captureViews();
    const changes: PromptToken[][] = [];
    const highlighted: Array<string | null> = [];
    const mode = omniMode();

    const makeRefs = (heroName: string) => {
      const sources: Record<string, Node> = {
        "node-hero": makeNode({
          id: "node-hero",
          type: "image",
          name: heroName,
          current_asset_id: "asset-hero",
        }),
      };
      const slots: ReferenceSlot[] = [
        {
          ...nodeReferenceSlot(
            "node-hero",
            "asset-hero",
            "reference",
            makeMediaPreview({ media_url: "/hero.png", mime_type: "image/png", name: "hero.png" }),
          ),
          id: "slot-hero",
        },
      ];
      return buildPromptReferences(slots, { sources, slotKind: slotKindFrom(sources), mode });
    };

    const initialTokens: PromptToken[] = [
      { type: "text", text: "让" },
      { type: "ref", slot_id: "slot-hero", fallback_label: "主角旧名" },
      { type: "text", text: "登场" },
    ];

    const element = (heroName: string, tokens: PromptToken[]) => (
      <PromptEditor
        nodeID="node-1"
        resetKey="node-1:0"
        value={tokens}
        references={makeRefs(heroName)}
        readOnly={false}
        disabled={false}
        onChange={(next) => changes.push(next)}
        onHighlightSlot={(slotID) => highlighted.push(slotID)}
      />
    );

    const view = await render(element("主角旧名", initialTokens));
    registerCleanup(settle);
    await waitFor(
      () => view.container.querySelector('[data-testid="prompt-ref-pill"]') !== null,
      "pill mounted",
    );

    const pill = view.byTestID("prompt-ref-pill");
    expect(pill.textContent).toContain("主角旧名");
    expect(pill.dataset.valid).toBe("true");
    expect(changes).toEqual([]);

    // Hover & focus cross-highlight
    await act(async () => {
      pill.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      pill.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    });
    expect(highlighted.at(-1)).toBe("slot-hero");
    await act(async () => {
      pill.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(highlighted.at(-1)).toBeNull();

    // Source rename updates pill live WITHOUT calling onChange
    await view.rerender(element("主角新名", initialTokens));
    await waitFor(
      () => view.byTestID("prompt-ref-pill").textContent?.includes("主角新名") ?? false,
      "pill updated live after rename",
    );
    expect(changes).toEqual([]);

    // Inline remove button deletes atomically
    const removeButton = view.byTestID("prompt-ref-remove");
    await act(async () => {
      removeButton.click();
    });
    await waitFor(
      () => view.container.querySelector('[data-testid="prompt-ref-pill"]') === null,
      "pill removed by button",
    );
    expect(changes).toEqual([[{ type: "text", text: "让登场" }]]);

    // Test atomic Backspace deletion when caret is right after pill
    changes.length = 0;
    await view.rerender(
      <PromptEditor
        nodeID="node-1"
        resetKey="node-1:1"
        value={[
          { type: "text", text: "看" },
          { type: "ref", slot_id: "slot-hero", fallback_label: "主角新名" },
        ]}
        references={makeRefs("主角新名")}
        readOnly={false}
        disabled={false}
        onChange={(next) => changes.push(next)}
      />,
    );
    await waitFor(
      () => view.container.querySelector('[data-testid="prompt-ref-pill"]') !== null,
      "pill remounted for backspace",
    );
    const editorView = [...views][0]!;
    await act(async () => {
      const end = editorView.state.doc.content.size - 1;
      editorView.dispatch(
        editorView.state.tr.setSelection(TextSelection.create(editorView.state.doc, end)),
      );
      editorView.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      () => view.container.querySelector('[data-testid="prompt-ref-pill"]') === null,
      "pill deleted atomically by Backspace",
    );
    expect(changes).toEqual([[{ type: "text", text: "看" }]]);
  });

  test("enforces zero-redundancy tooltips across generic media, fixed-role media, text, and invalid pills", async () => {
    const mode = firstLastMode();
    const sources: Record<string, Node> = {
      "node-first": makeNode({
        id: "node-first",
        type: "image",
        name: "开场主角",
        current_asset_id: "asset-1",
      }),
      "node-script": makeNode({
        id: "node-script",
        type: "text",
        name: "场景说明",
        current_asset_id: "asset-text",
        text_body: "冷色调雨夜街头慢推",
      }),
    };
    const slots: ReferenceSlot[] = [
      {
        ...nodeReferenceSlot(
          "node-first",
          "asset-1",
          "first_frame",
          makeMediaPreview({ media_url: "/1.png", mime_type: "image/png", name: "first.png" }),
        ),
        id: "slot-first",
      },
      { ...nodeReferenceSlot("node-script", "asset-text", "reference"), id: "slot-text" },
    ];
    const firstLastRefs = buildPromptReferences(slots, {
      sources,
      slotKind: slotKindFrom(sources),
      mode,
    });

    const omniSlots: ReferenceSlot[] = [
      {
        ...independentReferenceSlot(
          "asset-generic",
          "reference",
          makeMediaPreview({ media_url: "/g.png", mime_type: "image/png", name: "通用素材.png" }),
        ),
        id: "slot-generic",
      },
    ];
    const omniRefs = buildPromptReferences(omniSlots, {
      sources: {},
      slotKind: slotKindFrom({}),
      mode: omniMode(),
    });

    // 1. Generic media pill: NO tooltip at all
    const genericView = await render(
      <TooltipProvider>
        <PromptEditor
          nodeID="node-g"
          resetKey="g:0"
          value={[{ type: "ref", slot_id: "slot-generic", fallback_label: "通用素材" }]}
          references={omniRefs}
          readOnly={false}
          disabled={false}
          onChange={() => {}}
        />
      </TooltipProvider>,
    );
    registerCleanup(settle);
    await waitFor(
      () => genericView.container.querySelector('[data-testid="prompt-ref-pill"]') !== null,
      "generic pill rendered",
    );
    const genericPill = genericView.byTestID("prompt-ref-pill");
    await act(async () => {
      genericPill.focus();
    });
    await settle();
    expect(document.querySelector(".ui-tooltip-popup")).toBeNull();
    await genericView.unmount();

    // 2. Fixed-role media pill (tooltip ONLY role label "首帧", NOT name), text pill (tooltip ONLY body), invalid pill (tooltip ONLY reason)
    const mixedView = await render(
      <TooltipProvider>
        <PromptEditor
          nodeID="node-m"
          resetKey="m:0"
          value={[
            { type: "ref", slot_id: "slot-first", fallback_label: "开场主角" },
            { type: "text", text: " " },
            { type: "ref", slot_id: "slot-text", fallback_label: "场景说明" },
            { type: "text", text: " " },
            { type: "ref", slot_id: "slot-missing", fallback_label: "已失联参考" },
          ]}
          references={firstLastRefs}
          readOnly={false}
          disabled={false}
          onChange={() => {}}
        />
      </TooltipProvider>,
    );
    await waitFor(
      () => mixedView.container.querySelectorAll('[data-testid="prompt-ref-pill"]').length === 3,
      "all 3 pills rendered",
    );

    const pills = Array.from(
      mixedView.container.querySelectorAll<HTMLElement>('[data-testid="prompt-ref-pill"]'),
    );
    const [fixedPill, textPill, invalidPill] = pills;

    // Fixed-role pill shows source name in pill, and tooltip shows ONLY "首帧"
    expect(fixedPill!.textContent).toContain("开场主角");
    await act(async () => {
      fixedPill!.focus();
    });
    await waitFor(
      () => document.querySelector(".ui-tooltip-popup")?.textContent?.trim() === "首帧",
      "fixed-role tooltip shows only role label",
    );
    expect(document.querySelector(".ui-tooltip-popup")?.textContent).not.toContain("开场主角");

    // Text pill shows tooltip ONLY body summary
    await act(async () => {
      textPill!.focus();
    });
    await waitFor(
      () =>
        document.querySelector(".ui-tooltip-popup")?.textContent?.trim() === "冷色调雨夜街头慢推",
      "text tooltip shows only body summary",
    );
    expect(document.querySelector(".ui-tooltip-popup")?.textContent).not.toContain("场景说明");

    // Invalid pill shows fallback_label and red invalid state, tooltip shows invalidation reason
    expect(invalidPill!.dataset.valid).toBe("false");
    expect(invalidPill!.textContent).toContain("已失联参考");
    await act(async () => {
      invalidPill!.focus();
    });
    await waitFor(
      () => (document.querySelector(".ui-tooltip-popup")?.textContent ?? "").includes("移除"),
      "invalid tooltip shows reason",
    );
  });
});

describe("PromptEditor @ mention floating candidate menu", () => {
  test("opens on @, filters by name/role/kind, navigates with Arrow keys, inserts via Enter/Tab/click, and closes on Esc without bubbling", async () => {
    const views = captureViews();
    const changes: PromptToken[][] = [];
    const parentEscapes: number[] = [];
    const mode = firstLastMode();
    const sources: Record<string, Node> = {
      "node-hero": makeNode({
        id: "node-hero",
        type: "image",
        name: "主角正脸",
        current_asset_id: "asset-hero",
      }),
      "node-script": makeNode({
        id: "node-script",
        type: "text",
        name: "镜头脚本",
        current_asset_id: "asset-text",
        text_body: "缓慢推进",
      }),
    };
    const slots: ReferenceSlot[] = [
      {
        ...nodeReferenceSlot(
          "node-hero",
          "asset-hero",
          "first_frame",
          makeMediaPreview({ media_url: "/hero.png", mime_type: "image/png", name: "hero.png" }),
        ),
        id: "slot-hero",
      },
      {
        ...independentReferenceSlot(
          "asset-end",
          "last_frame",
          makeMediaPreview({ media_url: "/end.png", mime_type: "image/png", name: "尾帧图.png" }),
        ),
        id: "slot-end",
      },
      { ...nodeReferenceSlot("node-script", "asset-text", "reference"), id: "slot-script" },
    ];
    const refs = buildPromptReferences(slots, { sources, slotKind: slotKindFrom(sources), mode });

    await render(
      <div
        onKeyDown={(event) => {
          if (event.key === "Escape") parentEscapes.push(1);
        }}
      >
        <PromptEditor
          nodeID="node-mention"
          resetKey="node-mention:0"
          value={[]}
          references={refs}
          readOnly={false}
          disabled={false}
          onChange={(next) => changes.push(next)}
        />
      </div>,
    );
    registerCleanup(settle);
    await waitFor(() => views.size === 1, "editor mounted");
    const editorView = [...views][0]!;

    // Email address "@" must NOT open candidate menu
    await act(async () => {
      editorView.dispatch(editorView.state.tr.insertText("user@example.com", 1));
    });
    expect(document.querySelector('[data-testid="prompt-mention-menu"]')).toBeNull();
    expect(editorView.dom.getAttribute("aria-expanded")).toBeNull();

    // Reset and type CJK + "@" to open candidate menu
    await act(async () => {
      editorView.dispatch(
        editorView.state.tr.delete(1, editorView.state.doc.content.size - 1).insertText("让@", 1),
      );
    });
    await waitFor(
      () => document.querySelector('[data-testid="prompt-mention-menu"]') !== null,
      "mention menu opened",
    );
    const menu = document.querySelector<HTMLElement>('[data-testid="prompt-mention-menu"]')!;
    const items = document.querySelectorAll('[data-testid="prompt-mention-item"]');
    expect(items).toHaveLength(3);
    expect(editorView.dom.getAttribute("aria-expanded")).toBe("true");
    expect(editorView.dom.getAttribute("aria-controls")).toBe(menu.id);
    expect(editorView.dom.getAttribute("aria-activedescendant")).toBe(items[0]!.id);

    // Filter by fixed role "尾帧"
    await act(async () => {
      editorView.dispatch(editorView.state.tr.insertText("尾帧", editorView.state.doc.content.size - 1));
    });
    await waitFor(
      () => document.querySelectorAll('[data-testid="prompt-mention-item"]').length === 1,
      "filtered to 1 item by role",
    );
    expect(document.querySelector('[data-testid="prompt-mention-item"]')?.textContent).toContain(
      "尾帧图",
    );

    // Esc closes menu WITHOUT triggering parent Escape handler
    await act(async () => {
      editorView.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      () => document.querySelector('[data-testid="prompt-mention-menu"]') === null,
      "mention menu closed by Esc",
    );
    expect(parentEscapes).toEqual([]);

    // Reopen with new "@" and navigate with ArrowDown + Enter to insert second item
    await act(async () => {
      const end = editorView.state.doc.content.size - 1;
      editorView.dispatch(editorView.state.tr.delete(2, end).insertText("@", 2));
    });
    await waitFor(
      () => document.querySelectorAll('[data-testid="prompt-mention-item"]').length === 3,
      "mention menu reopened with all 3 items",
    );
    await act(async () => {
      editorView.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
      editorView.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
      editorView.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      () => document.querySelector('[data-testid="prompt-mention-menu"]') === null,
      "mention menu closed after Enter insert",
    );
    expect(changes.at(-1)).toEqual([
      { type: "text", text: "让" },
      { type: "ref", slot_id: "slot-script", fallback_label: "镜头脚本" },
    ]);
  });

  test("preserves structured promptRef nodes when pasting HTML containing data-prompt-ref", async () => {
    const mode = omniMode();
    const sources: Record<string, Node> = {
      "node-hero": makeNode({
        id: "node-hero",
        type: "image",
        name: "主角正脸",
        current_asset_id: "asset-hero",
      }),
    };
    const slots: ReferenceSlot[] = [
      {
        ...nodeReferenceSlot(
          "node-hero",
          "asset-hero",
          "reference",
          makeMediaPreview({ media_url: "/hero.png", mime_type: "image/png", name: "hero.png" }),
        ),
        id: "slot-hero",
      },
    ];
    const refs = buildPromptReferences(slots, { sources, slotKind: slotKindFrom(sources), mode });
    const changes: PromptToken[][] = [];

    const view = await render(
      <TooltipProvider>
        <PromptEditor
          nodeID="node-paste"
          resetKey="paste:0"
          value={[]}
          references={refs}
          readOnly={false}
          disabled={false}
          onChange={(tokens) => changes.push(tokens)}
        />
      </TooltipProvider>,
    );
    registerCleanup(settle);

    const editorEl = view.container.querySelector(".ProseMirror") as HTMLElement & {
      pmViewDesc?: { view?: { dom: HTMLElement; state: { doc: { content: { size: number } } } } };
    };
    expect(editorEl).not.toBeNull();

    const dispatchPaste = (html: string, plain: string) => {
      const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(event, "clipboardData", {
        value: {
          getData: (type: string) => {
            if (type === "text/html") return html;
            if (type === "text/plain") return plain;
            return "";
          },
        },
      });
      editorEl.dispatchEvent(event);
    };

    // 1. Standalone promptRef pill HTML
    await act(async () => {
      dispatchPaste(
        '<span data-prompt-ref="" data-slot-id="slot-hero" data-fallback-label="主角正脸"></span>',
        "@主角正脸",
      );
    });
    await settle();
    expect(changes.at(-1)).toEqual([
      { type: "ref", slot_id: "slot-hero", fallback_label: "主角正脸" },
    ]);

    // 2. Mixed text + promptRef + unsafe script tag stripped
    await act(async () => {
      dispatchPaste(
        '<p> 镜头推进<script>alert(1)</script><span data-prompt-ref="" slotid="slot-hero" fallbacklabel="主角正脸"></span>特写</p>',
        " 镜头推进@主角正脸特写",
      );
    });
    await settle();
    expect(changes.at(-1)).toEqual([
      { type: "ref", slot_id: "slot-hero", fallback_label: "主角正脸" },
      { type: "text", text: " 镜头推进" },
      { type: "ref", slot_id: "slot-hero", fallback_label: "主角正脸" },
      { type: "text", text: "特写" },
    ]);

    // 3. Preserves empty paragraph boundaries and trailing inline text after block close
    expect(
      parseStructuredPromptPasteHTML(
        '<p>甲<span data-prompt-ref="" data-slot-id="slot-hero" data-fallback-label="主角正脸"></span></p><p></p><p>乙</p>',
      ),
    ).toEqual([
      { type: "text", text: "甲" },
      { type: "ref", slot_id: "slot-hero", fallback_label: "主角正脸" },
      { type: "text", text: "\n" },
      { type: "text", text: "\n" },
      { type: "text", text: "乙" },
    ]);
    expect(
      parseStructuredPromptPasteHTML(
        '<p>甲<span data-prompt-ref="" data-slot-id="slot-hero" data-fallback-label="主角正脸"></span></p><p><br class="ProseMirror-trailingBreak"></p><p>乙</p>',
      ),
    ).toEqual([
      { type: "text", text: "甲" },
      { type: "ref", slot_id: "slot-hero", fallback_label: "主角正脸" },
      { type: "text", text: "\n" },
      { type: "text", text: "\n" },
      { type: "text", text: "乙" },
    ]);
    expect(
      parseStructuredPromptPasteHTML(
        '<div>甲<span data-prompt-ref="" data-slot-id="slot-hero" data-fallback-label="主角正脸"></span></div>乙',
      ),
    ).toEqual([
      { type: "text", text: "甲" },
      { type: "ref", slot_id: "slot-hero", fallback_label: "主角正脸" },
      { type: "text", text: "\n" },
      { type: "text", text: "乙" },
    ]);
    expect(
      parseStructuredPromptPasteHTML(
        '<div><p>甲<span data-prompt-ref="" data-slot-id="slot-hero" data-fallback-label="主角正脸"></span></p><!--a-->\n<!--b--></div>',
      ),
    ).toEqual([
      { type: "text", text: "甲" },
      { type: "ref", slot_id: "slot-hero", fallback_label: "主角正脸" },
    ]);
    // 4. Linear-time whitespace filtering across many interleaved comments
    const manyComments = `<div><p>甲<span data-prompt-ref="" data-slot-id="slot-hero" data-fallback-label="主角正脸"></span></p>${"<!--a-->\n".repeat(4000)}</div>`;
    expect(parseStructuredPromptPasteHTML(manyComments)).toEqual([
      { type: "text", text: "甲" },
      { type: "ref", slot_id: "slot-hero", fallback_label: "主角正脸" },
    ]);
  });
});

describe("PromptEditor English mention menu and fallback labels", () => {
  test("renders localized @ mention candidates, empty states, and invalid fallback pills", async () => {
    await act(async () => {
      setLocaleForTest("en");
    });
    const views = captureViews();
    const slots: ReferenceSlot[] = [
      {
        ...independentReferenceSlot(
          "asset-clip",
          "reference",
          makeMediaPreview({
            media_url: "/c1.png",
            mime_type: "image/png",
            name: "kurobako-clipboard-1.png",
          }),
        ),
        id: "slot-clip",
      },
      {
        ...independentReferenceSlot(
          "asset-named",
          "reference",
          makeMediaPreview({
            media_url: "/a.png",
            mime_type: "image/png",
            name: "古风建筑.png",
          }),
        ),
        id: "slot-named",
      },
    ];
    const refs = buildPromptReferences(slots, {
      sources: {},
      slotKind: () => "image",
      mode: omniMode(),
    });
    const view = await render(
      <TooltipProvider>
        <PromptEditor
          nodeID="node-en"
          resetKey="node-en:0"
          value={[]}
          references={refs}
          readOnly={false}
          disabled={false}
          onChange={() => {}}
        />
      </TooltipProvider>,
    );
    registerCleanup(settle);
    await waitFor(() => views.size === 1, "editor mounted");
    const editorView = [...views][0]!;
    await act(async () => {
      editorView.dispatch(editorView.state.tr.insertText("@", 1));
    });
    await waitFor(
      () => document.querySelector('[data-testid="prompt-mention-menu"]') !== null,
      "mention menu opened",
    );
    const menu = document.querySelector<HTMLElement>('[data-testid="prompt-mention-menu"]')!;
    expect(menu.getAttribute("aria-label")).toBe(
      "Insert reference, link canvas node, or attach design sheet",
    );
    const items = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="prompt-mention-item"]'),
    );
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("Image 1");
    expect(items[0]?.textContent).toContain("Independent asset");
    expect(items[0]?.textContent).toContain("Image");
    expect(items[1]?.textContent).toContain("古风建筑");
    await act(async () => {
      editorView.dispatch(
        editorView.state.tr.insertText("zzz", editorView.state.doc.content.size - 1),
      );
    });
    await waitFor(
      () =>
        document
          .querySelector('[data-testid="prompt-mention-menu"]')
          ?.textContent?.includes("No matching references, canvas nodes, or design sheets") ??
        false,
      "mention menu no matches",
    );
    await view.unmount();

    const second = await render(
      <TooltipProvider>
        <PromptEditor
          nodeID="node-en-empty"
          resetKey="node-en-empty:0"
          value={[]}
          readOnly={false}
          disabled={false}
          onChange={() => {}}
        />
      </TooltipProvider>,
    );
    await waitFor(() => views.size === 2, "second editor mounted");
    const secondInput = second.byTestID("configuration-prompt-input");
    expect(secondInput.getAttribute("aria-label")).toBe("Prompt");
    expect(
      secondInput.querySelector("[data-placeholder]")?.getAttribute("data-placeholder"),
    ).toBe("Describe what to generate, type @ to reference or link");
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(secondInput.getAttribute("aria-label")).toBe("提示词");
    expect(
      secondInput.querySelector("[data-placeholder]")?.getAttribute("data-placeholder"),
    ).toBe("描述希望生成的内容，输入 @ 引用或连线节点");
    await act(async () => {
      setLocaleForTest("en");
    });
    const secondView = [...views][1]!;
    await act(async () => {
      secondView.dispatch(secondView.state.tr.insertText("@", 1));
    });
    await waitFor(
      () =>
        document
          .querySelector('[data-testid="prompt-mention-menu"]')
          ?.textContent?.includes("No references, canvas nodes, or design sheets available yet") ??
        false,
      "mention menu empty state",
    );
    await act(async () => {
      setLocaleForTest("zh-Hans");
    });
    expect(
      document.querySelector('[data-testid="prompt-mention-menu"]')?.getAttribute("aria-label"),
    ).toBe("插入引用、连线画布节点或挂载设定卡");
    expect(
      document.querySelector('[data-testid="prompt-mention-menu"]')?.textContent,
    ).toContain("暂无可引用的参考、画布节点或设定卡");
  });

  test("PromptMentionMenu stays below cursor and clamps maxHeight when anchor is near viewport top", async () => {
    const prevInnerHeightDescriptor = Object.getOwnPropertyDescriptor(window, "innerHeight");
    const prevInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", {
      value: 240,
      writable: true,
      configurable: true,
    });
    registerCleanup(() => {
      if (prevInnerHeightDescriptor) {
        Object.defineProperty(window, "innerHeight", prevInnerHeightDescriptor);
      } else {
        Object.defineProperty(window, "innerHeight", {
          value: prevInnerHeight,
          writable: true,
          configurable: true,
        });
      }
    });
    const slots: ReferenceSlot[] = Array.from({ length: 8 }, (_item, index) => ({
      ...independentReferenceSlot(
        `asset-${index}`,
        "reference",
        makeMediaPreview({
          media_url: `/ref-${index}.png`,
          mime_type: "image/png",
          name: `ref-${index}.png`,
        }),
      ),
      id: `slot-${index}`,
    }));
    const items = buildPromptReferences(slots, {
      sources: {},
      slotKind: () => "image",
      mode: omniMode(),
    }).items;
    const groups = buildPromptMentionGroups({
      attachedItems: items,
      query: "",
    });
    const view = await render(
      <PromptMentionMenu
        id="mention-top-test"
        groups={groups}
        hasAnyOptions
        activeIndex={0}
        anchorLeft={40}
        anchorTop={40}
        anchorBottom={68}
        onHoverIndex={() => {}}
        onSelect={() => {}}
      />,
    );
    const menu = view.byTestID("prompt-mention-menu");
    expect(Number.parseFloat(menu.style.top)).toBe(68);
    expect(Number.parseFloat(menu.style.maxHeight)).toBe(160);
  });

  test("skips invalid attached design sheet on keyboard navigation and shows block reason without middle dots", async () => {
    const views = captureViews();
    const changes: PromptToken[][] = [];
    const slots: ReferenceSlot[] = [
      {
        id: "slot-ds-invalid",
        kind: "design_sheet",
        source_node_id: "",
        asset_id: "",
        design_sheet_id: "ds-gone",
        role: "reference",
        design_sheet: {
          id: "ds-gone",
          scope: "project",
          name: "旧角色卡",
          description: "",
          missing: true,
          items: [],
        },
      },
      {
        ...independentReferenceSlot(
          "asset-ok",
          "reference",
          makeMediaPreview({ media_url: "/ok.png", mime_type: "image/png", name: "主角图.png" }),
        ),
        id: "slot-ok",
      },
    ];
    const refs = buildPromptReferences(slots, {
      sources: {},
      slotKind: (slot) => (slot.kind === "design_sheet" ? "design_sheet" : "image"),
      mode: omniMode(),
      promptSlotIssues: {
        "slot-ds-invalid": {
          severity: "error",
          code: "prompt_ref_invalid",
          field: "prompt",
          params: { reason: "missing_design_sheet" },
        },
      },
    });
    await render(
      <TooltipProvider>
        <PromptEditor
          nodeID="node-ds-skip"
          resetKey="ds-skip:0"
          value={[]}
          references={refs}
          readOnly={false}
          disabled={false}
          onChange={(next) => changes.push(next)}
        />
      </TooltipProvider>,
    );
    registerCleanup(settle);
    await waitFor(() => views.size === 1, "editor mounted");
    const editorView = [...views][0]!;
    await act(async () => {
      editorView.dispatch(editorView.state.tr.insertText("@", 1));
    });
    await waitFor(
      () => document.querySelectorAll('[data-testid="prompt-mention-item"]').length === 2,
      "mention items visible",
    );
    const items = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="prompt-mention-item"]'),
    );
    expect(items[0]?.getAttribute("data-slot-id")).toBe("slot-ok");
    expect(items[0]?.getAttribute("data-active")).toBe("true");
    expect(items[0]?.getAttribute("data-blocked")).toBeNull();
    expect(items[1]?.getAttribute("data-slot-id")).toBe("slot-ds-invalid");
    expect(items[1]?.getAttribute("data-blocked")).toBe("true");
    expect(items[1]?.getAttribute("aria-disabled")).toBe("true");
    expect(items[1]?.textContent).not.toContain("·");
    expect(items[1]?.textContent).toContain("旧角色卡");
    expect(items[1]?.textContent).toContain("设定卡");

    await act(async () => {
      editorView.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    await waitFor(
      () => document.querySelector('[data-testid="prompt-mention-menu"]') === null,
      "menu closed after enter",
    );
    expect(changes.at(-1)).toEqual([
      { type: "ref", slot_id: "slot-ok", fallback_label: "主角图" },
    ]);
  });

  test("shows and searches missing blank-name design sheet via prompt fallback_label or localized default", async () => {
    const views = captureViews();
    const slots: ReferenceSlot[] = [
      {
        id: "slot-ds-named",
        kind: "design_sheet",
        source_node_id: "",
        asset_id: "",
        design_sheet_id: "ds-gone-named",
        role: "reference",
        design_sheet: {
          id: "ds-gone-named",
          scope: "project",
          name: "",
          description: "",
          missing: true,
          items: [],
        },
      },
      {
        id: "slot-ds-unnamed",
        kind: "design_sheet",
        source_node_id: "",
        asset_id: "",
        design_sheet_id: "ds-gone-unnamed",
        role: "reference",
        design_sheet: {
          id: "ds-gone-unnamed",
          scope: "project",
          name: "",
          description: "",
          missing: true,
          items: [],
        },
      },
      {
        ...independentReferenceSlot(
          "asset-ok",
          "reference",
          makeMediaPreview({ media_url: "/ok.png", mime_type: "image/png", name: "主角图.png" }),
        ),
        id: "slot-ok",
      },
    ];
    const refs = buildPromptReferences(slots, {
      sources: {},
      slotKind: (slot) => (slot.kind === "design_sheet" ? "design_sheet" : "image"),
      mode: omniMode(),
    });
    const value: PromptToken[] = [
      { type: "ref", slot_id: "slot-ds-named", fallback_label: "林夏旧设定" },
      { type: "text", text: " " },
    ];
    await render(
      <TooltipProvider>
        <PromptEditor
          nodeID="node-ds-fallback"
          resetKey="ds-fallback:0"
          value={value}
          references={refs}
          readOnly={false}
          disabled={false}
          onChange={() => {}}
        />
      </TooltipProvider>,
    );
    registerCleanup(settle);
    await waitFor(() => views.size === 1, "editor mounted");
    const editorView = [...views][0]!;
    const inlinePill = document.querySelector<HTMLElement>(
      '[data-testid="prompt-ref-pill"][data-slot-id="slot-ds-named"]',
    );
    expect(inlinePill?.getAttribute("data-valid")).toBe("false");
    expect(inlinePill?.textContent).toContain("林夏旧设定");

    await act(async () => {
      const endPos = editorView.state.doc.content.size - 1;
      const tr = editorView.state.tr.insertText("@", endPos);
      tr.setSelection(TextSelection.create(tr.doc, endPos + 1));
      editorView.dispatch(tr);
    });
    await waitFor(
      () => document.querySelectorAll('[data-testid="prompt-mention-item"]').length === 3,
      "mention items visible",
    );
    let items = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="prompt-mention-item"]'),
    );
    expect(items.map((el) => el.getAttribute("data-slot-id"))).toEqual([
      "slot-ok",
      "slot-ds-named",
      "slot-ds-unnamed",
    ]);
    expect(items[0]?.getAttribute("data-active")).toBe("true");
    expect(items[1]?.textContent).toContain("林夏旧设定");
    expect(items[1]?.getAttribute("data-blocked")).toBe("true");
    expect(items[2]?.textContent).toContain("设定卡");
    expect(items[2]?.getAttribute("data-blocked")).toBe("true");

    await act(async () => {
      const endPos = editorView.state.doc.content.size - 1;
      const tr = editorView.state.tr.insertText("林夏旧", endPos);
      tr.setSelection(TextSelection.create(tr.doc, endPos + "林夏旧".length));
      editorView.dispatch(tr);
    });
    await waitFor(
      () => document.querySelectorAll('[data-testid="prompt-mention-item"]').length === 1,
      "mention filtered to missing design sheet fallback label",
    );
    items = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="prompt-mention-item"]'),
    );
    expect(items[0]?.getAttribute("data-slot-id")).toBe("slot-ds-named");
    expect(items[0]?.textContent).toContain("林夏旧设定");
    expect(items[0]?.getAttribute("data-blocked")).toBe("true");
  });
});
