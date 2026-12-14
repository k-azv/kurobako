import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  isFixedSemanticRole,
  resolveReferenceDisplayNames,
  stripFileExtension,
  summarizeTextBody,
  truncateMiddleToWidth,
} from "@/features/configuration/referenceDisplayName";
import { roleLabel } from "@/lib/catalogLabels";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import {
  independentReferenceSlot,
  makeMediaPreview,
  makeNode,
  nodeReferenceSlot,
} from "./helpers/factories";

beforeEach(() => {
  setLocaleForTest("zh-Hans");
});

afterEach(() => {
  resetLocaleForTest();
});

describe("referenceDisplayName", () => {
  test("strips file extensions while preserving multi-dot stems and dotfiles", () => {
    expect(stripFileExtension("主角设定_正脸-V1.png")).toBe("主角设定_正脸-V1");
    expect(stripFileExtension("scene.01.final.MP4")).toBe("scene.01.final");
    expect(stripFileExtension("无扩展名素材")).toBe("无扩展名素材");
    expect(stripFileExtension(".hidden")).toBe(".hidden");
    expect(stripFileExtension("  镜头02.wav  ")).toBe("镜头02");
  });

  test("resolves node_reference display names from live nameFor then sources without altering named assets", () => {
    const slots = [
      nodeReferenceSlot("node-img", "asset-1", "reference", makeMediaPreview({ name: "old-file.png" })),
      nodeReferenceSlot("node-fallback", "asset-2", "reference", makeMediaPreview({ name: "fallback.png" })),
      nodeReferenceSlot("node-text", "", "reference"),
      independentReferenceSlot("asset-3", "reference", makeMediaPreview({ name: "主角设定_正脸.png" })),
    ];
    const sources = {
      "node-img": makeNode({ id: "node-img", type: "image", name: "旧节点名" }),
      "node-fallback": makeNode({ id: "node-fallback", type: "image", name: "源节点名" }),
      "node-text": makeNode({
        id: "node-text",
        type: "text",
        name: "   ",
        text_body: "雨夜街头的独白内容",
      }),
    };
    const names = resolveReferenceDisplayNames(slots, {
      sources,
      nameFor: (id) => (id === "node-img" ? "重命名后的节点" : undefined),
      slotKind: (slot) => (slot.source_node_id === "node-text" ? "text" : "image"),
    });
    expect(names).toEqual(["重命名后的节点", "源节点名", "雨夜街头的独白内容", "主角设定_正脸"]);
  });

  test("falls back unnamed or clipboard/media-default independent assets sequentially per media kind", () => {
    const slots = [
      independentReferenceSlot("img-named", "reference", makeMediaPreview({ name: "角色立绘.png", mime_type: "image/png" })),
      independentReferenceSlot("img-clip", "reference", makeMediaPreview({ name: "kurobako-clipboard-1710000000.png", mime_type: "image/png" })),
      independentReferenceSlot("vid-default", "reference", makeMediaPreview({ name: "MEDIA-12345.mp4", mime_type: "video/mp4" })),
      independentReferenceSlot("img-media", "reference", makeMediaPreview({ name: "media-987654.webp", mime_type: "image/webp" })),
      independentReferenceSlot("aud-empty", "reference", makeMediaPreview({ name: "   ", mime_type: "audio/mpeg" })),
      independentReferenceSlot("img-empty", "reference", makeMediaPreview({ name: "", mime_type: "image/png" })),
      independentReferenceSlot("vid-clip", "reference", makeMediaPreview({ name: "Kurobako-Clipboard-99.mov", mime_type: "video/quicktime" })),
    ];
    const names = resolveReferenceDisplayNames(slots, {
      slotKind: (slot) => {
        const mime = slot.media?.mime_type ?? "";
        if (mime.startsWith("video/")) return "video";
        if (mime.startsWith("audio/")) return "audio";
        return "image";
      },
    });
    expect(names).toEqual([
      "角色立绘",
      "图片 1",
      "视频 1",
      "图片 2",
      "音频 1",
      "图片 3",
      "视频 2",
    ]);
  });

  test("localizes unnamed mechanical asset ordinals on live locale switch while preserving named files and node names", () => {
    const slots = [
      independentReferenceSlot("img-named", "reference", makeMediaPreview({ name: "角色立绘.png", mime_type: "image/png" })),
      independentReferenceSlot("img-clip", "reference", makeMediaPreview({ name: "kurobako-clipboard-1710000000.png", mime_type: "image/png" })),
      independentReferenceSlot("vid-media", "reference", makeMediaPreview({ name: "media-12345.mp4", mime_type: "video/mp4" })),
      independentReferenceSlot("img-clip-2", "reference", makeMediaPreview({ name: "kurobako-clipboard-2.png", mime_type: "image/png" })),
      nodeReferenceSlot("node-named", "asset-node", "reference", makeMediaPreview({ name: "media-1.png", mime_type: "image/png" })),
      nodeReferenceSlot("node-text", "", "reference"),
    ];
    const sources = {
      "node-named": makeNode({ id: "node-named", type: "image", name: "自定义节点" }),
      "node-text": makeNode({ id: "node-text", type: "text", name: "   ", text_body: "   " }),
    };
    const resolve = () =>
      resolveReferenceDisplayNames(slots, {
        sources,
        slotKind: (slot) => {
          if (slot.source_node_id === "node-text") return "text";
          const mime = slot.media?.mime_type ?? "";
          if (mime.startsWith("video/")) return "video";
          if (mime.startsWith("audio/")) return "audio";
          return "image";
        },
      });
    expect(resolve()).toEqual([
      "角色立绘",
      "图片 1",
      "视频 1",
      "图片 2",
      "自定义节点",
      "文本节点",
    ]);
    setLocaleForTest("en");
    expect(resolve()).toEqual([
      "角色立绘",
      "Image 1",
      "Video 1",
      "Image 2",
      "自定义节点",
      "Text node",
    ]);
    setLocaleForTest("zh-Hans");
    expect(resolve()).toEqual([
      "角色立绘",
      "图片 1",
      "视频 1",
      "图片 2",
      "自定义节点",
      "文本节点",
    ]);
  });

  test("reads fixed semantic role authority and resolves localized role labels", () => {
    const roleMeta = {
      first_frame: { fixed: true },
      end_keyframe: { fixed: true },
      reference: { fixed: false },
    };
    expect(isFixedSemanticRole("first_frame", roleMeta)).toBe(true);
    expect(isFixedSemanticRole("end_keyframe", roleMeta)).toBe(true);
    expect(isFixedSemanticRole("reference", roleMeta)).toBe(false);
    expect(isFixedSemanticRole("first_frame", {})).toBe(false);
    expect(roleLabel("first_frame")).toBe("首帧");
    expect(roleLabel("end_keyframe")).toBe("当前用途");
    expect(roleLabel("reference")).toBe("参考");
  });

  test("truncates long strings in the middle based on measured width while preserving head and tail", () => {
    const fixedCharWidth = (value: string) => Array.from(value).length * 10;

    expect(truncateMiddleToWidth("镜01", 54, fixedCharWidth)).toEqual({
      text: "镜01",
      truncated: false,
    });
    expect(truncateMiddleToWidth("主角设定_正脸", 54, fixedCharWidth)).toEqual({
      text: "主角…正脸",
      truncated: true,
    });
    expect(truncateMiddleToWidth("主角设定_V12", 54, fixedCharWidth)).toEqual({
      text: "主角…12",
      truncated: true,
    });
    expect(truncateMiddleToWidth("ab", 54, fixedCharWidth)).toEqual({
      text: "ab",
      truncated: false,
    });
  });

  test("summarizes text body with normalized whitespace and ellipsis", () => {
    expect(summarizeTextBody("   \n\t  ")).toBe("");
    expect(summarizeTextBody("第一行\n\n  第二行", 24)).toBe("第一行 第二行");
    expect(summarizeTextBody("一二三四五六七八九十", 6)).toBe("一二三四五六…");
  });
});
