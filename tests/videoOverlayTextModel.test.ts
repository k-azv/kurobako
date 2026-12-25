import { describe, expect, test } from "bun:test";
import type { OverlayFontOption } from "@/api/client";
import {
  MAX_VIDEO_OVERLAY_TEXT_ITEMS,
  MAX_VIDEO_OVERLAY_TEXT_RUNES,
} from "@/components/shared/videoOverlayText";
import {
  computeContainedVideoRect,
  computePresetTimeWindow,
  containsCJK,
  createInitialSubtitleItem,
  createSubtitlePresetItem,
  createTitlePresetItem,
  filterOverlayFonts,
  formatTrimTimecode,
  formatOverlayFontLabel,
  groupVisibleOverlayItemsByAnchor,
  overlayContrastForColor,
  quantizeIntervalCS,
  validateOverlayTextDraft,
  type VideoOverlayTextDraftItem,
} from "@/features/video-editor/videoOverlayTextModel";

function makeDraftItem(
  overrides: Partial<VideoOverlayTextDraftItem> = {},
): VideoOverlayTextDraftItem {
  const startMs = overrides.startMs ?? 0;
  const endMs = overrides.endMs ?? 3000;
  return {
    id: overrides.id ?? "item-1",
    text: overrides.text ?? "示例字幕",
    startInput: overrides.startInput ?? formatTrimTimecode(startMs),
    endInput: overrides.endInput ?? formatTrimTimecode(endMs),
    startMs,
    endMs,
    position: overrides.position ?? "bottom_center",
    fontFamily: overrides.fontFamily ?? "Noto Sans CJK SC",
    fontSizePct: overrides.fontSizePct ?? 5,
    fontWeight: overrides.fontWeight ?? "normal",
    color: overrides.color ?? "white",
    backdrop: overrides.backdrop ?? "outline",
    opacityPct: overrides.opacityPct ?? 100,
  };
}

describe("videoOverlayTextModel", () => {
  test("creates full-duration blank initial subtitle and smart presets for title and subtitle", () => {
    const initial = createInitialSubtitleItem("i0", 12_000, "Noto Sans CJK SC");
    expect(initial.text).toBe("");
    expect(initial.startMs).toBe(0);
    expect(initial.endMs).toBe(12_000);
    expect(initial.position).toBe("bottom_center");
    expect(initial.fontSizePct).toBe(5);
    expect(initial.fontWeight).toBe("normal");
    expect(initial.color).toBe("white");
    expect(initial.backdrop).toBe("outline");
    expect(initial.opacityPct).toBe(100);
    expect(initial.fontFamily).toBe("Noto Sans CJK SC");

    const title = createTitlePresetItem("t1", 2500, 10_000, "Noto Sans CJK SC");
    expect(title.position).toBe("top_center");
    expect(title.fontSizePct).toBe(8);
    expect(title.fontWeight).toBe("bold");
    expect(title.startMs).toBe(2500);
    expect(title.endMs).toBe(5500);

    const nearEnd = createSubtitlePresetItem("s1", 9950, 10_000, "Noto Sans CJK SC");
    expect(nearEnd.startMs).toBe(7000);
    expect(nearEnd.endMs).toBe(10_000);

    expect(computePresetTimeWindow(1500, 1200)).toEqual({ startMs: 0, endMs: 1200 });
    expect(computePresetTimeWindow(50, 80)).toEqual({ startMs: 0, endMs: 80 });
  });

  test("computes object-contain videoRect accurately for landscape and portrait videos", () => {
    const landscapeInTall = computeContainedVideoRect(800, 600, 1920, 1080);
    expect(landscapeInTall.left).toBe(0);
    expect(landscapeInTall.width).toBe(800);
    expect(landscapeInTall.height).toBeCloseTo(450, 4);
    expect(landscapeInTall.top).toBeCloseTo(75, 4);

    const portraitInWide = computeContainedVideoRect(800, 400, 1080, 1920);
    expect(portraitInWide.top).toBe(0);
    expect(portraitInWide.height).toBe(400);
    expect(portraitInWide.width).toBeCloseTo(225, 4);
    expect(portraitInWide.left).toBeCloseTo(287.5, 4);

    expect(computeContainedVideoRect(800, 400, 0, 0)).toEqual({
      left: 0,
      top: 0,
      width: 800,
      height: 400,
    });
    expect(computeContainedVideoRect(0, 0, 1920, 1080)).toEqual({
      left: 0,
      top: 0,
      width: 0,
      height: 0,
    });
  });

  test("quantizes intervals to ASS centiseconds and groups active items with anchor-isolated stacking", () => {
    // 104ms -> 10cs, 105ms -> 11cs; equal quantized endpoints expand endCS by +1
    expect(quantizeIntervalCS(104, 104)).toEqual({ startCS: 10, endCS: 11 });
    expect(quantizeIntervalCS(100, 105)).toEqual({ startCS: 10, endCS: 11 });

    const items: VideoOverlayTextDraftItem[] = [
      makeDraftItem({
        id: "top-a",
        text: "顶部甲",
        position: "top_left",
        startMs: 0,
        endMs: 2000,
      }),
      makeDraftItem({
        id: "top-b",
        text: "顶部乙",
        position: "top_center",
        startMs: 0,
        endMs: 2000,
      }),
      makeDraftItem({
        id: "bot-1",
        text: "底一",
        position: "bottom_center",
        startMs: 0,
        endMs: 2000,
      }),
      makeDraftItem({
        id: "bot-2",
        text: "底二",
        position: "bottom_center",
        startMs: 1000,
        endMs: 4000,
      }),
      makeDraftItem({
        id: "mid-1",
        text: "中一",
        position: "middle_center",
        startMs: 0,
        endMs: 1500,
      }),
      makeDraftItem({
        id: "mid-2",
        text: "中二",
        position: "middle_center",
        startMs: 500,
        endMs: 1500,
      }),
      makeDraftItem({
        id: "blank",
        text: "   ",
        position: "bottom_center",
        startMs: 0,
        endMs: 4000,
      }),
      makeDraftItem({
        id: "end-tail",
        text: "片尾字幕",
        position: "bottom_right",
        startMs: 2000,
        endMs: 5000,
      }),
    ];

    // 重叠期 1200ms：顶部不同锚点互不挤行；中部正序向下堆叠；底部逆序向上堆叠（先入条目贴底）
    const atOverlap = groupVisibleOverlayItemsByAnchor(items, 1200, 5000, false);
    expect(atOverlap.top_left.map((entry) => entry.item.id)).toEqual(["top-a"]);
    expect(atOverlap.top_center.map((entry) => entry.item.id)).toEqual(["top-b"]);
    expect(atOverlap.middle_center.map((entry) => entry.item.id)).toEqual(["mid-1", "mid-2"]);
    expect(atOverlap.bottom_center.map((entry) => entry.item.id)).toEqual(["bot-2", "bot-1"]);

    // 重叠结束后 2500ms：存活条目 bot-2 自动回落为唯一底行
    const afterOverlap = groupVisibleOverlayItemsByAnchor(items, 2500, 5000, false);
    expect(afterOverlap.bottom_center.map((entry) => entry.item.id)).toEqual(["bot-2"]);
    expect(afterOverlap.bottom_right.map((entry) => entry.item.id)).toEqual(["end-tail"]);

    // 播放中到达 5000ms（endCS 排他）不保留；暂停于片尾时仅保留 endMs === durationMs 条目
    const playingAtEnd = groupVisibleOverlayItemsByAnchor(items, 5000, 5000, false);
    expect(playingAtEnd.bottom_right).toEqual([]);
    const pausedAtEnd = groupVisibleOverlayItemsByAnchor(items, 5000, 5000, true);
    expect(pausedAtEnd.bottom_right.map((entry) => entry.item.id)).toEqual(["end-tail"]);
    expect(pausedAtEnd.bottom_center).toEqual([]);

    // 厘秒量化边界：startMs=105 量化为 11cs (110ms)，在 104ms (10cs) 不可见、在 106ms (11cs) 可见
    const boundary = [makeDraftItem({ id: "q", text: "边", startMs: 105, endMs: 500 })];
    expect(groupVisibleOverlayItemsByAnchor(boundary, 104, 1000, false).bottom_center).toEqual([]);
    expect(
      groupVisibleOverlayItemsByAnchor(boundary, 106, 1000, false).bottom_center.map(
        (entry) => entry.item.id,
      ),
    ).toEqual(["q"]);
  });

  test("detects CJK characters, maps adaptive contrast, and filters/formats fonts bilingually", () => {
    expect(containsCJK("Hello World 123")).toBe(false);
    expect(containsCJK("夜幕降临")).toBe(true);
    expect(containsCJK("Scene 1：开场")).toBe(true);

    expect(overlayContrastForColor("black")).toBe("light");
    expect(overlayContrastForColor("white")).toBe("dark");
    expect(overlayContrastForColor("amber")).toBe("dark");
    expect(overlayContrastForColor("red")).toBe("dark");
    expect(overlayContrastForColor("green")).toBe("dark");
    expect(overlayContrastForColor("blue")).toBe("dark");

    const fonts: OverlayFontOption[] = [
      { family: "Noto Sans CJK SC", display_name_zh: "思源黑体 CN", supports_cjk: true },
      { family: "SimHei", display_name_zh: "黑体", supports_cjk: true },
      { family: "DejaVu Sans", supports_cjk: false },
    ];
    expect(formatOverlayFontLabel(fonts[1]!, "zh-Hans")).toBe("黑体");
    expect(formatOverlayFontLabel(fonts[1]!, "en")).toBe("SimHei");
    expect(formatOverlayFontLabel(fonts[2]!, "zh-Hans")).toBe("DejaVu Sans");
    expect(filterOverlayFonts(fonts, "黑体").map((font) => font.family)).toEqual([
      "Noto Sans CJK SC",
      "SimHei",
    ]);
    expect(filterOverlayFonts(fonts, "dejavu").map((font) => font.family)).toEqual(["DejaVu Sans"]);
    expect(filterOverlayFonts(fonts, "simhei").map((font) => font.family)).toEqual(["SimHei"]);
    expect(filterOverlayFonts(fonts, "   ").length).toBe(3);
  });

  test("validates multi-item drafts consistently with backend constraints", () => {
    expect(validateOverlayTextDraft([], 0)).toEqual({ valid: false, reason: "loading" });
    expect(validateOverlayTextDraft([], 80)).toEqual({ valid: false, reason: "source_too_short" });
    expect(validateOverlayTextDraft([], 5000)).toEqual({ valid: false, reason: "no_items" });

    const blank = createInitialSubtitleItem("0", 5000, "Noto Sans CJK SC");
    expect(validateOverlayTextDraft([blank], 5000)).toEqual({
      valid: false,
      reason: "item_invalid",
      itemIndex: 0,
      itemReason: "empty_text",
    });

    const tooLong = makeDraftItem({ text: "中".repeat(MAX_VIDEO_OVERLAY_TEXT_RUNES + 1) });
    expect(validateOverlayTextDraft([tooLong], 5000)).toMatchObject({
      valid: false,
      itemReason: "text_too_long",
    });

    const badFormat = makeDraftItem({ startInput: "abc" });
    expect(validateOverlayTextDraft([badFormat], 5000)).toMatchObject({
      valid: false,
      itemReason: "invalid_time_format",
    });

    const outOfBounds = makeDraftItem({ startInput: "00:01.000", endInput: "00:06.000" });
    expect(validateOverlayTextDraft([outOfBounds], 5000)).toMatchObject({
      valid: false,
      itemReason: "invalid_range",
    });

    const tooShort = makeDraftItem({ startInput: "00:01.000", endInput: "00:01.050" });
    expect(validateOverlayTextDraft([tooShort], 5000)).toMatchObject({
      valid: false,
      itemReason: "range_too_short",
    });

    const tooMany = Array.from({ length: MAX_VIDEO_OVERLAY_TEXT_ITEMS + 1 }, (_item, idx) =>
      makeDraftItem({ id: String(idx) }),
    );
    expect(validateOverlayTextDraft(tooMany, 5000)).toEqual({
      valid: false,
      reason: "too_many_items",
    });

    const badFont = makeDraftItem({ fontFamily: "Noto\nBad" });
    expect(validateOverlayTextDraft([badFont], 5000)).toMatchObject({
      valid: false,
      itemReason: "invalid_font_family",
    });

    const valid = validateOverlayTextDraft(
      [
        makeDraftItem({
          id: "1",
          text: "第一行\n第二行",
          startInput: "00:00.500",
          endInput: "00:03.250",
          fontFamily: " Noto Sans CJK SC ",
        }),
      ],
      5000,
    );
    expect(valid.valid).toBe(true);
    if (valid.valid) {
      expect(valid.payload).toEqual([
        {
          text: "第一行\n第二行",
          start_ms: 500,
          end_ms: 3250,
          position: "bottom_center",
          font_family: "Noto Sans CJK SC",
          font_size_pct: 5,
          font_weight: "normal",
          color: "white",
          backdrop: "outline",
          opacity_pct: 100,
        },
      ]);
    }
  });
});
