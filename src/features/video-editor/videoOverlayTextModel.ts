import type {
  OverlayFontOption,
  VideoOverlayTextBackdrop,
  VideoOverlayTextColor,
  VideoOverlayTextItem,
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
  VIDEO_OVERLAY_TEXT_MAX_PERMILLE,
  VIDEO_OVERLAY_TEXT_MIN_PERMILLE,
  VIDEO_OVERLAY_TEXT_SAFE_MARGIN_RATIO,
  VIDEO_OVERLAY_TEXT_SUBTITLE_DEFAULT_COORDS,
  VIDEO_OVERLAY_TEXT_TITLE_DEFAULT_COORDS,
  VIDEO_OVERLAY_TEXT_WEIGHTS,
} from "@/components/shared/videoOverlayText";
import { computeContainedMediaRect, type VideoContentRect } from "./videoContentRect";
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
  readonly positionXPermille: number;
  readonly positionYPermille: number;
  readonly fontFamily: string;
  readonly fontSizePct: number;
  readonly fontWeight: VideoOverlayTextWeight;
  readonly color: VideoOverlayTextColor;
  readonly backdrop: VideoOverlayTextBackdrop;
  readonly opacityPct: number;
}

export type { VideoContentRect };

interface VisibleOverlayItemEntry {
  readonly item: VideoOverlayTextDraftItem;
  readonly index: number;
}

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

export function clampPositionPermille(value: number): number {
  if (!Number.isFinite(value)) return 500;
  return Math.min(
    VIDEO_OVERLAY_TEXT_MAX_PERMILLE,
    Math.max(VIDEO_OVERLAY_TEXT_MIN_PERMILLE, Math.round(value)),
  );
}

export function clampOverlayPreviewCoords(
  positionXPermille: number,
  positionYPermille: number,
): { xPct: number; yPct: number } {
  const marginPct = VIDEO_OVERLAY_TEXT_SAFE_MARGIN_RATIO * 100;
  const maxPct = 100 - marginPct;
  return {
    xPct: Math.min(maxPct, Math.max(marginPct, positionXPermille / 10)),
    yPct: Math.min(maxPct, Math.max(marginPct, positionYPermille / 10)),
  };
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
  overrides: Pick<
    VideoOverlayTextDraftItem,
    "positionXPermille" | "positionYPermille" | "fontSizePct" | "fontWeight"
  >,
): VideoOverlayTextDraftItem {
  return {
    id,
    text: "",
    startInput: formatTrimTimecode(startMs),
    endInput: formatTrimTimecode(endMs),
    startMs,
    endMs,
    positionXPermille: overrides.positionXPermille,
    positionYPermille: overrides.positionYPermille,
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
    positionXPermille: VIDEO_OVERLAY_TEXT_SUBTITLE_DEFAULT_COORDS.xPermille,
    positionYPermille: VIDEO_OVERLAY_TEXT_SUBTITLE_DEFAULT_COORDS.yPermille,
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
    positionXPermille: VIDEO_OVERLAY_TEXT_TITLE_DEFAULT_COORDS.xPermille,
    positionYPermille: VIDEO_OVERLAY_TEXT_TITLE_DEFAULT_COORDS.yPermille,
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
    positionXPermille: VIDEO_OVERLAY_TEXT_SUBTITLE_DEFAULT_COORDS.xPermille,
    positionYPermille: VIDEO_OVERLAY_TEXT_SUBTITLE_DEFAULT_COORDS.yPermille,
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
  const rect = computeContainedMediaRect(stageWidth, stageHeight, videoWidth, videoHeight);
  if (rect) return rect;
  if (stageWidth <= 0 || stageHeight <= 0) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  return { left: 0, top: 0, width: stageWidth, height: stageHeight };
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

export function listVisibleOverlayItems(
  items: readonly VideoOverlayTextDraftItem[],
  playheadMs: number,
  durationMs: number,
  includeEndFrame: boolean,
): VisibleOverlayItemEntry[] {
  const visible: VisibleOverlayItemEntry[] = [];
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
    visible.push({ item, index });
  }
  return visible;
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
    !Number.isInteger(item.positionXPermille) ||
    item.positionXPermille < VIDEO_OVERLAY_TEXT_MIN_PERMILLE ||
    item.positionXPermille > VIDEO_OVERLAY_TEXT_MAX_PERMILLE ||
    !Number.isInteger(item.positionYPermille) ||
    item.positionYPermille < VIDEO_OVERLAY_TEXT_MIN_PERMILLE ||
    item.positionYPermille > VIDEO_OVERLAY_TEXT_MAX_PERMILLE ||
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
      position_x_permille: item.positionXPermille,
      position_y_permille: item.positionYPermille,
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

export type OverlayTextStylePresetID =
  | "default_outline"
  | "translucent_box"
  | "cinema_yellow"
  | "big_title";

export interface OverlayTextStylePatch {
  readonly color: VideoOverlayTextColor;
  readonly backdrop: VideoOverlayTextBackdrop;
  readonly fontWeight: VideoOverlayTextWeight;
  readonly fontSizePct: number;
  readonly opacityPct: number;
}

export interface OverlayTextStylePreset extends OverlayTextStylePatch {
  readonly id: OverlayTextStylePresetID;
}

export const VIDEO_OVERLAY_TEXT_STYLE_PRESETS: readonly OverlayTextStylePreset[] = [
  {
    id: "default_outline",
    color: "white",
    backdrop: "outline",
    fontWeight: "normal",
    fontSizePct: 5,
    opacityPct: 100,
  },
  {
    id: "translucent_box",
    color: "white",
    backdrop: "box",
    fontWeight: "normal",
    fontSizePct: 5,
    opacityPct: 95,
  },
  {
    id: "cinema_yellow",
    color: "amber",
    backdrop: "outline",
    fontWeight: "bold",
    fontSizePct: 5,
    opacityPct: 100,
  },
  {
    id: "big_title",
    color: "white",
    backdrop: "outline",
    fontWeight: "bold",
    fontSizePct: 8,
    opacityPct: 100,
  },
];

export function applyOverlayStylePreset(id: OverlayTextStylePresetID): OverlayTextStylePatch {
  const preset =
    VIDEO_OVERLAY_TEXT_STYLE_PRESETS.find((entry) => entry.id === id) ??
    VIDEO_OVERLAY_TEXT_STYLE_PRESETS[0]!;
  return {
    color: preset.color,
    backdrop: preset.backdrop,
    fontWeight: preset.fontWeight,
    fontSizePct: preset.fontSizePct,
    opacityPct: preset.opacityPct,
  };
}

export function matchOverlayStylePreset(
  item: Pick<
    VideoOverlayTextDraftItem,
    "color" | "backdrop" | "fontWeight" | "fontSizePct" | "opacityPct"
  >,
): OverlayTextStylePresetID | null {
  for (const preset of VIDEO_OVERLAY_TEXT_STYLE_PRESETS) {
    if (
      item.color === preset.color &&
      item.backdrop === preset.backdrop &&
      item.fontWeight === preset.fontWeight &&
      item.fontSizePct === preset.fontSizePct &&
      item.opacityPct === preset.opacityPct
    ) {
      return preset.id;
    }
  }
  return null;
}

export const OVERLAY_SNAP_X_PERMILLE: readonly number[] = [500];
export const OVERLAY_SNAP_Y_PERMILLE: readonly number[] = [180, 500, 840];
const OVERLAY_SNAP_THRESHOLD_PERMILLE = 25;

// 与后端 internal/mediajob/video_overlay_text.go clampOverlayAnchorPosition 的 6% 安全边距一致
export function clampOverlayDragPermille(value: number): number {
  const marginPermille = Math.round(VIDEO_OVERLAY_TEXT_SAFE_MARGIN_RATIO * 1000);
  const maxPermille = VIDEO_OVERLAY_TEXT_MAX_PERMILLE - marginPermille;
  return Math.min(maxPermille, Math.max(marginPermille, clampPositionPermille(value)));
}

function findNearestSnapTarget(value: number, targets: readonly number[]): number | null {
  let matched: number | null = null;
  let bestDist = OVERLAY_SNAP_THRESHOLD_PERMILLE + 1;
  for (const target of targets) {
    const dist = Math.abs(value - target);
    if (dist <= OVERLAY_SNAP_THRESHOLD_PERMILLE && dist < bestDist) {
      matched = target;
      bestDist = dist;
    }
  }
  return matched;
}

export function snapOverlayCoords(
  rawXPermille: number,
  rawYPermille: number,
  enabled: boolean,
): {
  xPermille: number;
  yPermille: number;
  snappedX: number | null;
  snappedY: number | null;
} {
  const clampedX = clampOverlayDragPermille(rawXPermille);
  const clampedY = clampOverlayDragPermille(rawYPermille);
  if (!enabled) {
    return { xPermille: clampedX, yPermille: clampedY, snappedX: null, snappedY: null };
  }
  const snappedX = findNearestSnapTarget(clampedX, OVERLAY_SNAP_X_PERMILLE);
  const snappedY = findNearestSnapTarget(clampedY, OVERLAY_SNAP_Y_PERMILLE);
  return {
    xPermille: snappedX ?? clampedX,
    yPermille: snappedY ?? clampedY,
    snappedX,
    snappedY,
  };
}

export function formatPermilleAsPctInput(permille: number): string {
  const tenths = Math.round(clampPositionPermille(permille)) / 10;
  return Number.isInteger(tenths) ? String(tenths) : tenths.toFixed(1);
}

export function parsePctInputToPermille(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return clampPositionPermille(parsed * 10);
}

const MAX_OVERLAY_TEXT_HISTORY = 100;

export interface OverlayTextSnapshot {
  readonly items: readonly VideoOverlayTextDraftItem[];
  readonly selectedIndex: number;
}

export interface OverlayTextHistoryState {
  readonly past: readonly OverlayTextSnapshot[];
  readonly present: OverlayTextSnapshot;
  readonly future: readonly OverlayTextSnapshot[];
}

export function createOverlayHistory(
  items: readonly VideoOverlayTextDraftItem[],
  selectedIndex = 0,
): OverlayTextHistoryState {
  return {
    past: [],
    present: {
      items,
      selectedIndex: Math.max(0, Math.min(selectedIndex, Math.max(0, items.length - 1))),
    },
    future: [],
  };
}

function areOverlayItemsEqualSingle(
  left: VideoOverlayTextDraftItem,
  right: VideoOverlayTextDraftItem,
): boolean {
  return (
    left.id === right.id &&
    left.text === right.text &&
    left.startInput === right.startInput &&
    left.endInput === right.endInput &&
    left.startMs === right.startMs &&
    left.endMs === right.endMs &&
    left.positionXPermille === right.positionXPermille &&
    left.positionYPermille === right.positionYPermille &&
    left.fontFamily === right.fontFamily &&
    left.fontSizePct === right.fontSizePct &&
    left.fontWeight === right.fontWeight &&
    left.color === right.color &&
    left.backdrop === right.backdrop &&
    left.opacityPct === right.opacityPct
  );
}

export function areOverlayItemsEqual(
  left: readonly VideoOverlayTextDraftItem[],
  right: readonly VideoOverlayTextDraftItem[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (!areOverlayItemsEqualSingle(left[index]!, right[index]!)) return false;
  }
  return true;
}

function fillEmptyFontInSnapshot(
  snapshot: OverlayTextSnapshot,
  defaultFamily: string,
): OverlayTextSnapshot {
  if (!snapshot.items.some((item) => item.fontFamily === "")) return snapshot;
  return {
    ...snapshot,
    items: snapshot.items.map((item) =>
      item.fontFamily === "" ? { ...item, fontFamily: defaultFamily } : item,
    ),
  };
}

export function applyDefaultFontToHistory(
  history: OverlayTextHistoryState,
  defaultFamily: string,
): OverlayTextHistoryState {
  if (!defaultFamily) return history;
  return {
    past: history.past.map((snapshot) => fillEmptyFontInSnapshot(snapshot, defaultFamily)),
    present: fillEmptyFontInSnapshot(history.present, defaultFamily),
    future: history.future.map((snapshot) => fillEmptyFontInSnapshot(snapshot, defaultFamily)),
  };
}

export function pushOverlayHistory(
  history: OverlayTextHistoryState,
  nextItems: readonly VideoOverlayTextDraftItem[],
  nextSelectedIndex: number,
  previousSnapshot: OverlayTextSnapshot = history.present,
): OverlayTextHistoryState {
  const clampedIndex = Math.max(0, Math.min(nextSelectedIndex, Math.max(0, nextItems.length - 1)));
  if (areOverlayItemsEqual(previousSnapshot.items, nextItems)) {
    return history.present.selectedIndex === clampedIndex
      ? history
      : { ...history, present: { ...history.present, selectedIndex: clampedIndex } };
  }
  const nextPast =
    history.past.length >= MAX_OVERLAY_TEXT_HISTORY
      ? [
          ...history.past.slice(history.past.length - MAX_OVERLAY_TEXT_HISTORY + 1),
          previousSnapshot,
        ]
      : [...history.past, previousSnapshot];
  return {
    past: nextPast,
    present: { items: nextItems, selectedIndex: clampedIndex },
    future: [],
  };
}

export function undoOverlayHistory(history: OverlayTextHistoryState): OverlayTextHistoryState {
  if (history.past.length === 0) return history;
  const previous = history.past[history.past.length - 1]!;
  return {
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future].slice(0, MAX_OVERLAY_TEXT_HISTORY),
  };
}

export function redoOverlayHistory(history: OverlayTextHistoryState): OverlayTextHistoryState {
  if (history.future.length === 0) return history;
  const next = history.future[0]!;
  return {
    past: [...history.past, history.present].slice(-MAX_OVERLAY_TEXT_HISTORY),
    present: next,
    future: history.future.slice(1),
  };
}
