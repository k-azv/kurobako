import { describe, expect, test } from "bun:test";
import type { OverlayFontOption } from "@/api/client";
import {
  MAX_VIDEO_OVERLAY_TEXT_ITEMS,
  MAX_VIDEO_OVERLAY_TEXT_RUNES,
} from "@/components/shared/videoOverlayText";
import {
  OVERLAY_SNAP_X_PERMILLE,
  OVERLAY_SNAP_Y_PERMILLE,
  VIDEO_OVERLAY_TEXT_STYLE_PRESETS,
  applyDefaultFontToHistory,
  applyOverlayStylePreset,
  areOverlayItemsEqual,
  clampOverlayDragPermille,
  clampOverlayPreviewCoords,
  clampPositionPermille,
  computeContainedVideoRect,
  computePresetTimeWindow,
  containsCJK,
  createInitialSubtitleItem,
  createOverlayHistory,
  createSubtitlePresetItem,
  createTitlePresetItem,
  filterOverlayFonts,
  formatOverlayFontLabel,
  formatPermilleAsPctInput,
  formatTrimTimecode,
  listVisibleOverlayItems,
  matchOverlayStylePreset,
  overlayContrastForColor,
  parsePctInputToPermille,
  pushOverlayHistory,
  quantizeIntervalCS,
  redoOverlayHistory,
  snapOverlayCoords,
  undoOverlayHistory,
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
    positionXPermille: overrides.positionXPermille ?? 500,
    positionYPermille: overrides.positionYPermille ?? 840,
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
    expect(initial.positionXPermille).toBe(500);
    expect(initial.positionYPermille).toBe(840);
    expect(initial.fontSizePct).toBe(5);
    expect(initial.fontWeight).toBe("normal");
    expect(initial.color).toBe("white");
    expect(initial.backdrop).toBe("outline");
    expect(initial.opacityPct).toBe(100);
    expect(initial.fontFamily).toBe("Noto Sans CJK SC");

    const title = createTitlePresetItem("t1", 2500, 10_000, "Noto Sans CJK SC");
    expect(title.positionXPermille).toBe(500);
    expect(title.positionYPermille).toBe(180);
    expect(title.fontSizePct).toBe(8);
    expect(title.fontWeight).toBe("bold");
    expect(title.startMs).toBe(2500);
    expect(title.endMs).toBe(5500);

    const nearEnd = createSubtitlePresetItem("s1", 9950, 10_000, "Noto Sans CJK SC");
    expect(nearEnd.positionXPermille).toBe(500);
    expect(nearEnd.positionYPermille).toBe(840);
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

  test("quantizes intervals to ASS centiseconds, clamps preview coords to safe margin, and lists visible items in layer order", () => {
    // 104ms -> 10cs, 105ms -> 11cs; equal quantized endpoints expand endCS by +1
    expect(quantizeIntervalCS(104, 104)).toEqual({ startCS: 10, endCS: 11 });
    expect(quantizeIntervalCS(100, 105)).toEqual({ startCS: 10, endCS: 11 });

    expect(clampPositionPermille(-20)).toBe(0);
    expect(clampPositionPermille(1200)).toBe(1000);
    expect(clampPositionPermille(345.6)).toBe(346);
    expect(clampPositionPermille(Number.NaN)).toBe(500);
    expect(clampOverlayPreviewCoords(0, 1000)).toEqual({ xPct: 6, yPct: 94 });
    expect(clampOverlayPreviewCoords(275, 625)).toEqual({ xPct: 27.5, yPct: 62.5 });

    const items: VideoOverlayTextDraftItem[] = [
      makeDraftItem({
        id: "first",
        text: "先入底层",
        positionXPermille: 500,
        positionYPermille: 840,
        startMs: 0,
        endMs: 2000,
      }),
      makeDraftItem({
        id: "second",
        text: "后入上层",
        positionXPermille: 500,
        positionYPermille: 840,
        startMs: 1000,
        endMs: 4000,
      }),
      makeDraftItem({
        id: "blank",
        text: "   ",
        startMs: 0,
        endMs: 4000,
      }),
      makeDraftItem({
        id: "end-tail",
        text: "片尾字幕",
        positionXPermille: 840,
        positionYPermille: 840,
        startMs: 2000,
        endMs: 5000,
      }),
    ];

    // 重叠期保留数组先后层序（与后端 Layer=i 一致）
    expect(listVisibleOverlayItems(items, 1200, 5000, false).map((entry) => entry.item.id)).toEqual([
      "first",
      "second",
    ]);
    expect(listVisibleOverlayItems(items, 2500, 5000, false).map((entry) => entry.item.id)).toEqual([
      "second",
      "end-tail",
    ]);

    // 播放中到达 5000ms（endCS 排他）不保留；暂停于片尾时仅保留 endMs === durationMs 条目
    expect(listVisibleOverlayItems(items, 5000, 5000, false)).toEqual([]);
    expect(listVisibleOverlayItems(items, 5000, 5000, true).map((entry) => entry.item.id)).toEqual([
      "end-tail",
    ]);

    // 厘秒量化边界：startMs=105 量化为 11cs (110ms)，在 104ms (10cs) 不可见、在 106ms (11cs) 可见
    const boundary = [makeDraftItem({ id: "q", text: "边", startMs: 105, endMs: 500 })];
    expect(listVisibleOverlayItems(boundary, 104, 1000, false)).toEqual([]);
    expect(listVisibleOverlayItems(boundary, 106, 1000, false).map((entry) => entry.item.id)).toEqual([
      "q",
    ]);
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

    for (const coords of [
      { positionXPermille: -1, positionYPermille: 500 },
      { positionXPermille: 1001, positionYPermille: 500 },
      { positionXPermille: 500, positionYPermille: -1 },
      { positionXPermille: 500, positionYPermille: 1001 },
      { positionXPermille: 500.5, positionYPermille: 500 },
    ]) {
      expect(validateOverlayTextDraft([makeDraftItem(coords)], 5000)).toMatchObject({
        valid: false,
        itemReason: "invalid_style",
      });
    }

    const valid = validateOverlayTextDraft(
      [
        makeDraftItem({
          id: "1",
          text: "第一行\n第二行",
          startInput: "00:00.500",
          endInput: "00:03.250",
          positionXPermille: 275,
          positionYPermille: 625,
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
          position_x_permille: 275,
          position_y_permille: 625,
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

  test("applies and matches the 4 pure-frontend style presets without altering text, coords, or timing", () => {
    expect(VIDEO_OVERLAY_TEXT_STYLE_PRESETS.map((preset) => preset.id)).toEqual([
      "default_outline",
      "translucent_box",
      "cinema_yellow",
      "big_title",
    ]);

    const base = makeDraftItem({
      text: "保留文本",
      startMs: 1200,
      endMs: 3400,
      startInput: "00:01.200",
      endInput: "00:03.400",
      positionXPermille: 320,
      positionYPermille: 710,
    });
    expect(matchOverlayStylePreset(base)).toBe("default_outline");

    const boxed = { ...base, ...applyOverlayStylePreset("translucent_box") };
    expect(boxed.backdrop).toBe("box");
    expect(boxed.opacityPct).toBe(95);
    expect(boxed.text).toBe("保留文本");
    expect(boxed.positionXPermille).toBe(320);
    expect(boxed.startMs).toBe(1200);
    expect(matchOverlayStylePreset(boxed)).toBe("translucent_box");

    const cinema = { ...base, ...applyOverlayStylePreset("cinema_yellow") };
    expect(cinema.color).toBe("amber");
    expect(cinema.fontWeight).toBe("bold");
    expect(matchOverlayStylePreset(cinema)).toBe("cinema_yellow");

    const bigTitle = { ...base, ...applyOverlayStylePreset("big_title") };
    expect(bigTitle.fontSizePct).toBe(8);
    expect(bigTitle.fontWeight).toBe("bold");
    expect(matchOverlayStylePreset(bigTitle)).toBe("big_title");

    expect(matchOverlayStylePreset({ ...base, color: "red" })).toBeNull();
  });

  test("clamps drag coords to backend safe margin, snaps to center and safe lines when enabled, and converts pct inputs", () => {
    expect(OVERLAY_SNAP_X_PERMILLE).toEqual([500]);
    expect(OVERLAY_SNAP_Y_PERMILLE).toEqual([180, 500, 840]);

    expect(clampOverlayDragPermille(0)).toBe(60);
    expect(clampOverlayDragPermille(1000)).toBe(940);
    expect(clampOverlayDragPermille(482.4)).toBe(482);

    expect(snapOverlayCoords(488, 825, true)).toEqual({
      xPermille: 500,
      yPermille: 840,
      snappedX: 500,
      snappedY: 840,
    });
    expect(snapOverlayCoords(310, 512, true)).toEqual({
      xPermille: 310,
      yPermille: 500,
      snappedX: null,
      snappedY: 500,
    });
    expect(snapOverlayCoords(488, 825, false)).toEqual({
      xPermille: 488,
      yPermille: 825,
      snappedX: null,
      snappedY: null,
    });

    expect(formatPermilleAsPctInput(500)).toBe("50");
    expect(formatPermilleAsPctInput(275)).toBe("27.5");
    expect(parsePctInputToPermille("50")).toBe(500);
    expect(parsePctInputToPermille("27.5")).toBe(275);
    expect(parsePctInputToPermille("120")).toBe(1000);
    expect(parsePctInputToPermille("-5")).toBe(0);
    expect(parsePctInputToPermille("abc")).toBeNull();
  });

  test("tracks undo/redo history, ignores no-op pushes, and fills default font without polluting history", () => {
    const initialItem = createInitialSubtitleItem("i0", 5000, "");
    let history = createOverlayHistory([initialItem], 0);
    history = applyDefaultFontToHistory(history, "Noto Sans CJK SC");
    expect(history.past).toHaveLength(0);
    expect(history.present.items[0]?.fontFamily).toBe("Noto Sans CJK SC");

    const edited = { ...history.present.items[0]!, text: "第一句" };
    history = pushOverlayHistory(history, [edited], 0);
    expect(history.past).toHaveLength(1);
    expect(areOverlayItemsEqual(history.past[0]!.items, history.present.items)).toBe(false);

    // Pushing identical items is a no-op
    history = pushOverlayHistory(history, [edited], 0);
    expect(history.past).toHaveLength(1);

    // Add second item then undo/redo across both steps
    const added = makeDraftItem({ id: "i1", text: "第二句", startMs: 1000, endMs: 3000 });
    history = pushOverlayHistory(history, [edited, added], 1);
    expect(history.past).toHaveLength(2);
    expect(history.present.selectedIndex).toBe(1);

    history = undoOverlayHistory(history);
    expect(history.present.items).toHaveLength(1);
    expect(history.present.items[0]?.text).toBe("第一句");
    expect(history.future).toHaveLength(1);

    history = redoOverlayHistory(history);
    expect(history.present.items).toHaveLength(2);
    expect(history.present.selectedIndex).toBe(1);
    expect(history.future).toHaveLength(0);
  });
});
