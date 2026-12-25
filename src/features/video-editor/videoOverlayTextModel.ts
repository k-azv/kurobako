import type {
  OverlayFontOption,
  VideoOverlayTextBackdrop,
  VideoOverlayTextColor,
  VideoOverlayTextItem,
  VideoOverlayTextPosition,
  VideoOverlayTextWeight,
} from "@/api/client";
import {
  MAX_VIDEO_OVERLAY_TEXT_FONT_RUNES,
  MAX_VIDEO_OVERLAY_TEXT_ITEMS,
  MAX_VIDEO_OVERLAY_TEXT_OPACITY_PCT,
  MAX_VIDEO_OVERLAY_TEXT_RUNES,
  MAX_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT,
  MIN_VIDEO_OVERLAY_TEXT_DURATION_MS,
  MIN_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT,
  MIN_VIDEO_OVERLAY_TEXT_OPACITY_PCT,
  VIDEO_OVERLAY_TEXT_BACKDROPS,
  VIDEO_OVERLAY_TEXT_COLORS,
  VIDEO_OVERLAY_TEXT_POSITIONS,
  VIDEO_OVERLAY_TEXT_WEIGHTS,
} from "@/components/shared/videoOverlayText";
import {
  clampPlayheadMs,
  formatTrimTimecode,
  normalizeDurationMs,
  parseTrimTimecode,
  percentOnTrack,
  pointerMsFromTrack,
} from "./videoTrimModel";

export {
  clampPlayheadMs,
  formatTrimTimecode,
  normalizeDurationMs,
  parseTrimTimecode,
  percentOnTrack,
  pointerMsFromTrack,
};

const DEFAULT_OVERLAY_PRESET_DURATION_MS = 3000;

export interface VideoOverlayTextDraftItem {
  readonly id: string;
  readonly text: string;
  readonly startInput: string;
  readonly endInput: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly position: VideoOverlayTextPosition;
  readonly fontFamily: string;
  readonly fontSizePct: number;
  readonly fontWeight: VideoOverlayTextWeight;
  readonly color: VideoOverlayTextColor;
  readonly backdrop: VideoOverlayTextBackdrop;
  readonly opacityPct: number;
}

export interface VideoContentRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface VisibleOverlayItemEntry {
  readonly item: VideoOverlayTextDraftItem;
  readonly index: number;
}

export type OverlayAnchorGroups = Record<VideoOverlayTextPosition, VisibleOverlayItemEntry[]>;

type OverlayTextItemValidationReason =
  | "empty_text"
  | "text_too_long"
  | "invalid_time_format"
  | "invalid_range"
  | "range_too_short"
  | "invalid_font_family"
  | "invalid_style";

export type OverlayTextDraftValidationResult =
  | { readonly valid: true; readonly payload: VideoOverlayTextItem[] }
  | {
      readonly valid: false;
      readonly reason: "loading" | "source_too_short" | "no_items" | "too_many_items";
    }
  | {
      readonly valid: false;
      readonly reason: "item_invalid";
      readonly itemIndex: number;
      readonly itemReason: OverlayTextItemValidationReason;
    };

const POSITION_SET: ReadonlySet<string> = new Set(VIDEO_OVERLAY_TEXT_POSITIONS);
const WEIGHT_SET: ReadonlySet<string> = new Set(VIDEO_OVERLAY_TEXT_WEIGHTS);
const COLOR_SET: ReadonlySet<string> = new Set(VIDEO_OVERLAY_TEXT_COLORS);
const BACKDROP_SET: ReadonlySet<string> = new Set(VIDEO_OVERLAY_TEXT_BACKDROPS);
const CJK_PATTERN = /\p{Script=Han}/u;

export function countRunes(text: string): number {
  return Array.from(text).length;
}

function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code !== undefined && (code <= 0x1f || (code >= 0x7f && code <= 0x9f))) {
      return true;
    }
  }
  return false;
}

export function containsCJK(text: string): boolean {
  return CJK_PATTERN.test(text);
}

export function overlayContrastForColor(color: VideoOverlayTextColor): "dark" | "light" {
  return color === "black" ? "light" : "dark";
}

export function clampFontSizePct(value: number): number {
  if (!Number.isFinite(value)) return 5;
  return Math.min(
    MAX_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT,
    Math.max(MIN_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT, Math.round(value)),
  );
}

export function clampOpacityPct(value: number): number {
  if (!Number.isFinite(value)) return MAX_VIDEO_OVERLAY_TEXT_OPACITY_PCT;
  return Math.min(
    MAX_VIDEO_OVERLAY_TEXT_OPACITY_PCT,
    Math.max(MIN_VIDEO_OVERLAY_TEXT_OPACITY_PCT, Math.round(value)),
  );
}

export function computePresetTimeWindow(
  playheadMs: number,
  durationMs: number,
  windowMs = DEFAULT_OVERLAY_PRESET_DURATION_MS,
): { startMs: number; endMs: number } {
  const maxDuration = normalizeDurationMs(durationMs);
  if (maxDuration <= 0) return { startMs: 0, endMs: 0 };
  if (maxDuration < MIN_VIDEO_OVERLAY_TEXT_DURATION_MS) {
    return { startMs: 0, endMs: maxDuration };
  }
  const effectiveWindow = Math.max(MIN_VIDEO_OVERLAY_TEXT_DURATION_MS, Math.round(windowMs));
  const clampedPlayhead = clampPlayheadMs(playheadMs, maxDuration);
  if (maxDuration - clampedPlayhead >= MIN_VIDEO_OVERLAY_TEXT_DURATION_MS) {
    return {
      startMs: clampedPlayhead,
      endMs: Math.min(maxDuration, clampedPlayhead + effectiveWindow),
    };
  }
  return {
    startMs: Math.max(0, maxDuration - effectiveWindow),
    endMs: maxDuration,
  };
}

function createOverlayDraftItem(
  id: string,
  startMs: number,
  endMs: number,
  defaultFontFamily: string,
  overrides: Pick<VideoOverlayTextDraftItem, "position" | "fontSizePct" | "fontWeight">,
): VideoOverlayTextDraftItem {
  return {
    id,
    text: "",
    startInput: formatTrimTimecode(startMs),
    endInput: formatTrimTimecode(endMs),
    startMs,
    endMs,
    position: overrides.position,
    fontFamily: defaultFontFamily,
    fontSizePct: overrides.fontSizePct,
    fontWeight: overrides.fontWeight,
    color: "white",
    backdrop: "outline",
    opacityPct: MAX_VIDEO_OVERLAY_TEXT_OPACITY_PCT,
  };
}

export function createInitialSubtitleItem(
  id: string,
  durationMs: number,
  defaultFontFamily: string,
): VideoOverlayTextDraftItem {
  return createOverlayDraftItem(id, 0, normalizeDurationMs(durationMs), defaultFontFamily, {
    position: "bottom_center",
    fontSizePct: 5,
    fontWeight: "normal",
  });
}

export function createTitlePresetItem(
  id: string,
  playheadMs: number,
  durationMs: number,
  defaultFontFamily: string,
): VideoOverlayTextDraftItem {
  const window = computePresetTimeWindow(playheadMs, durationMs);
  return createOverlayDraftItem(id, window.startMs, window.endMs, defaultFontFamily, {
    position: "top_center",
    fontSizePct: 8,
    fontWeight: "bold",
  });
}

export function createSubtitlePresetItem(
  id: string,
  playheadMs: number,
  durationMs: number,
  defaultFontFamily: string,
): VideoOverlayTextDraftItem {
  const window = computePresetTimeWindow(playheadMs, durationMs);
  return createOverlayDraftItem(id, window.startMs, window.endMs, defaultFontFamily, {
    position: "bottom_center",
    fontSizePct: 5,
    fontWeight: "normal",
  });
}

export function computeContainedVideoRect(
  stageWidth: number,
  stageHeight: number,
  videoWidth: number,
  videoHeight: number,
): VideoContentRect {
  if (stageWidth <= 0 || stageHeight <= 0) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  if (videoWidth <= 0 || videoHeight <= 0) {
    return { left: 0, top: 0, width: stageWidth, height: stageHeight };
  }
  const stageRatio = stageWidth / stageHeight;
  const videoRatio = videoWidth / videoHeight;
  if (videoRatio > stageRatio) {
    const height = stageWidth / videoRatio;
    return {
      left: 0,
      top: (stageHeight - height) / 2,
      width: stageWidth,
      height,
    };
  }
  const width = stageHeight * videoRatio;
  return {
    left: (stageWidth - width) / 2,
    top: 0,
    width,
    height: stageHeight,
  };
}

function quantizeMsToCS(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  // 与后端 internal/mediajob/video_overlay_text.go quantizeIntervalCS 的 (ms + 5) / 10 对齐
  return Math.floor((Math.round(ms) + 5) / 10);
}

export function quantizeIntervalCS(
  startMs: number,
  endMs: number,
): { startCS: number; endCS: number } {
  const startCS = quantizeMsToCS(startMs);
  let endCS = quantizeMsToCS(endMs);
  if (endCS <= startCS) {
    endCS = startCS + 1;
  }
  return { startCS, endCS };
}

function createEmptyAnchorGroups(): OverlayAnchorGroups {
  return {
    top_left: [],
    top_center: [],
    top_right: [],
    middle_left: [],
    middle_center: [],
    middle_right: [],
    bottom_left: [],
    bottom_center: [],
    bottom_right: [],
  };
}

export function groupVisibleOverlayItemsByAnchor(
  items: readonly VideoOverlayTextDraftItem[],
  playheadMs: number,
  durationMs: number,
  includeEndFrame: boolean,
): OverlayAnchorGroups {
  const groups = createEmptyAnchorGroups();
  const normalizedDuration = normalizeDurationMs(durationMs);
  const currentCS = quantizeMsToCS(playheadMs);
  const durationCS = quantizeMsToCS(normalizedDuration);

  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    if (item.text.trim() === "") continue;
    const startMs = item.startMs;
    const endMs = item.endMs;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
    const { startCS, endCS } = quantizeIntervalCS(startMs, endMs);
    const isEndFrameMatch =
      includeEndFrame &&
      normalizedDuration > 0 &&
      Math.round(endMs) === normalizedDuration &&
      currentCS >= durationCS;
    if (currentCS < startCS || (currentCS >= endCS && !isEndFrameMatch)) {
      continue;
    }
    groups[item.position].push({ item, index });
  }

  // 与 libass 底部对齐垂直堆叠一致：顶部/中部按原序向下堆叠，底部逆序排列使先入条目贴近底边
  for (const position of ["bottom_left", "bottom_center", "bottom_right"] as const) {
    groups[position].reverse();
  }
  return groups;
}

export function formatOverlayFontLabel(font: OverlayFontOption, locale: string): string {
  if (
    locale.toLowerCase().startsWith("zh") &&
    font.display_name_zh &&
    font.display_name_zh.trim() !== ""
  ) {
    return font.display_name_zh.trim();
  }
  return font.family;
}

export function filterOverlayFonts(
  fonts: readonly OverlayFontOption[],
  query: string,
): OverlayFontOption[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return fonts.slice();
  return fonts.filter((font) => {
    const haystack = `${font.family} ${font.display_name_zh ?? ""}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

function validateOverlayItem(
  item: VideoOverlayTextDraftItem,
  maxDuration: number,
):
  | { readonly ok: true; readonly payload: VideoOverlayTextItem }
  | { readonly ok: false; readonly reason: OverlayTextItemValidationReason } {
  if (item.text.trim() === "") {
    return { ok: false, reason: "empty_text" };
  }
  if (countRunes(item.text) > MAX_VIDEO_OVERLAY_TEXT_RUNES) {
    return { ok: false, reason: "text_too_long" };
  }
  const startMs = parseTrimTimecode(item.startInput);
  const endMs = parseTrimTimecode(item.endInput);
  if (startMs === null || endMs === null) {
    return { ok: false, reason: "invalid_time_format" };
  }
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    startMs < 0 ||
    endMs <= startMs ||
    endMs > maxDuration
  ) {
    return { ok: false, reason: "invalid_range" };
  }
  if (endMs - startMs < MIN_VIDEO_OVERLAY_TEXT_DURATION_MS) {
    return { ok: false, reason: "range_too_short" };
  }
  if (
    countRunes(item.fontFamily) > MAX_VIDEO_OVERLAY_TEXT_FONT_RUNES ||
    hasControlChar(item.fontFamily)
  ) {
    return { ok: false, reason: "invalid_font_family" };
  }
  if (
    !POSITION_SET.has(item.position) ||
    !WEIGHT_SET.has(item.fontWeight) ||
    !COLOR_SET.has(item.color) ||
    !BACKDROP_SET.has(item.backdrop) ||
    !Number.isInteger(item.fontSizePct) ||
    item.fontSizePct < MIN_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT ||
    item.fontSizePct > MAX_VIDEO_OVERLAY_TEXT_FONT_SIZE_PCT ||
    !Number.isInteger(item.opacityPct) ||
    item.opacityPct < MIN_VIDEO_OVERLAY_TEXT_OPACITY_PCT ||
    item.opacityPct > MAX_VIDEO_OVERLAY_TEXT_OPACITY_PCT
  ) {
    return { ok: false, reason: "invalid_style" };
  }
  return {
    ok: true,
    payload: {
      text: item.text,
      start_ms: startMs,
      end_ms: endMs,
      position: item.position,
      font_family: item.fontFamily.trim(),
      font_size_pct: item.fontSizePct,
      font_weight: item.fontWeight,
      color: item.color,
      backdrop: item.backdrop,
      opacity_pct: item.opacityPct,
    },
  };
}

export function validateOverlayTextDraft(
  items: readonly VideoOverlayTextDraftItem[],
  durationMs: number,
): OverlayTextDraftValidationResult {
  const maxDuration = normalizeDurationMs(durationMs);
  if (maxDuration <= 0) return { valid: false, reason: "loading" };
  if (maxDuration < MIN_VIDEO_OVERLAY_TEXT_DURATION_MS) {
    return { valid: false, reason: "source_too_short" };
  }
  if (items.length === 0) return { valid: false, reason: "no_items" };
  if (items.length > MAX_VIDEO_OVERLAY_TEXT_ITEMS) {
    return { valid: false, reason: "too_many_items" };
  }
  const payload: VideoOverlayTextItem[] = [];
  for (let index = 0; index < items.length; index++) {
    const result = validateOverlayItem(items[index]!, maxDuration);
    if (!result.ok) {
      return {
        valid: false,
        reason: "item_invalid",
        itemIndex: index,
        itemReason: result.reason,
      };
    }
    payload.push(result.payload);
  }
  return { valid: true, payload };
}

export function overlayFontFamilyCSS(fontFamily: string): string {
  const trimmed = fontFamily.trim();
  if (!trimmed) return "var(--type-sans)";
  return `${JSON.stringify(trimmed)}, sans-serif`;
}
