import type { Node, ReferenceSlot, RoleMetadata } from "@/api/client";
import { mediaKindLabel } from "@/lib/catalogLabels";
import { activeMessages } from "@/lib/i18n";
import { isUnnamedDefaultAssetStem, stripFileExtension } from "@/lib/promptTokens";

export { stripFileExtension };

const DEFAULT_FONT_SIZE_PX = 11;
const DEFAULT_CAPTION_FONT = '500 11px Inter, "PingFang SC", "Noto Sans SC", system-ui, sans-serif';
const NARROW_ASCII_RE = /^[ilI1.,:;'|!()[\] \-_]$/;
const WIDE_CHAR_RE = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;

let measureContext: CanvasRenderingContext2D | null | undefined;

export interface ReferenceDisplayNameOptions {
  sources?: Record<string, Node>;
  nameFor?: (sourceNodeID: string) => string | undefined;
  slotKind: (slot: ReferenceSlot) => string;
}

function defaultMediaPrefix(kind: string): string {
  const messages = activeMessages();
  switch (kind) {
    case "text":
      return messages.nodeDefaultPrefixText();
    case "image":
      return messages.nodeDefaultPrefixImage();
    case "video":
      return messages.nodeDefaultPrefixVideo();
    case "audio":
      return messages.nodeDefaultPrefixAudio();
    default:
      return messages.nodeDefaultPrefixFallback();
  }
}

export function summarizeTextBody(value?: string, maxChars = 60): string {
  const normalized = (value ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars).join("")}…`;
}

export function resolveReferenceDisplayNames(
  slots: readonly ReferenceSlot[],
  options: ReferenceDisplayNameOptions,
): string[] {
  const defaultCounts: Record<string, number> = {};
  return slots.map((slot) => {
    const kind = options.slotKind(slot);
    if (slot.kind === "node_reference") {
      const liveName =
        options.nameFor?.(slot.source_node_id)?.trim() ||
        options.sources?.[slot.source_node_id]?.name?.trim() ||
        "";
      if (liveName) return liveName;
      if (kind === "text") {
        return (
          summarizeTextBody(options.sources?.[slot.source_node_id]?.text_body, 24) ||
          activeMessages().panelUnnamedTextNode()
        );
      }
      const mediaStem = stripFileExtension(slot.media?.name ?? "");
      if (!isUnnamedDefaultAssetStem(mediaStem)) return mediaStem;
      return mediaKindLabel(kind);
    }

    if (slot.kind === "design_sheet") {
      const liveName = slot.design_sheet?.name?.trim() ?? "";
      if (liveName) return liveName;
      // Preserve empty string when missing so prompt pills fall back to fallback_label first.
      return slot.design_sheet?.missing ? "" : activeMessages().panelDesignSheetFallbackName();
    }

    const stem = stripFileExtension(slot.media?.name ?? "");
    if (!isUnnamedDefaultAssetStem(stem)) return stem;
    const nextOrdinal = (defaultCounts[kind] ?? 0) + 1;
    defaultCounts[kind] = nextOrdinal;
    return activeMessages().nodeDefaultNumberedName(defaultMediaPrefix(kind), nextOrdinal);
  });
}

export function isFixedSemanticRole(
  role: string,
  roleMeta?: Record<string, RoleMetadata>,
): boolean {
  return roleMeta?.[role]?.fixed === true;
}

export function truncateMiddleToWidth(
  text: string,
  maxWidth: number,
  measureWidth: (value: string) => number,
): { text: string; truncated: boolean } {
  if (!text || maxWidth <= 0) return { text, truncated: false };
  if (measureWidth(text) <= maxWidth) {
    return { text, truncated: false };
  }
  const chars = Array.from(text);
  if (chars.length <= 2) {
    return { text, truncated: false };
  }

  let low = 2;
  let high = chars.length - 1;
  let best = "";
  while (low <= high) {
    const keep = Math.floor((low + high) / 2);
    const headCount = Math.ceil(keep / 2);
    const tailCount = keep - headCount;
    const candidate = `${chars.slice(0, headCount).join("")}…${chars.slice(chars.length - tailCount).join("")}`;
    if (measureWidth(candidate) <= maxWidth) {
      best = candidate;
      low = keep + 1;
    } else {
      high = keep - 1;
    }
  }
  if (best) {
    return { text: best, truncated: true };
  }
  const singleHead = `${chars[0]}…`;
  return {
    text: measureWidth(singleHead) <= maxWidth ? singleHead : "…",
    truncated: true,
  };
}

function getCanvasMeasureContext(): CanvasRenderingContext2D | null {
  if (measureContext !== undefined) return measureContext;
  if (typeof document === "undefined") {
    measureContext = null;
    return null;
  }
  const canvas = document.createElement("canvas");
  measureContext = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
  return measureContext;
}

function resolveElementFont(element?: HTMLElement | null): { font: string; fontSizePx: number } {
  if (!element || typeof window === "undefined") {
    return { font: DEFAULT_CAPTION_FONT, fontSizePx: DEFAULT_FONT_SIZE_PX };
  }
  const style = window.getComputedStyle(element);
  const parsedSize = Number.parseFloat(style.fontSize);
  const fontSizePx =
    Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : DEFAULT_FONT_SIZE_PX;
  if (style.font && style.font.trim() !== "") {
    return { font: style.font, fontSizePx };
  }
  const weight = style.fontWeight || "500";
  const family = style.fontFamily || 'Inter, "PingFang SC", "Noto Sans SC", system-ui, sans-serif';
  return { font: `${weight} ${fontSizePx}px ${family}`, fontSizePx };
}

export function createTextWidthMeasurer(
  element?: HTMLElement | null,
  fallbackFontSizePx = DEFAULT_FONT_SIZE_PX,
): (text: string) => number {
  const ctx = getCanvasMeasureContext();
  if (ctx) {
    const { font } = resolveElementFont(element);
    ctx.font = font;
    return (text: string) => {
      if (!text) return 0;
      ctx.font = font;
      return ctx.measureText(text).width;
    };
  }
  const fontSizePx = element ? resolveElementFont(element).fontSizePx : fallbackFontSizePx;
  return (text: string) => {
    if (!text) return 0;
    let width = 0;
    for (const ch of Array.from(text)) {
      if (ch === "…") width += fontSizePx * 0.9;
      else if (WIDE_CHAR_RE.test(ch)) width += fontSizePx;
      else if (NARROW_ASCII_RE.test(ch)) width += fontSizePx * 0.38;
      else width += fontSizePx * 0.62;
    }
    return width;
  };
}

export function measureTextWidth(
  text: string,
  element?: HTMLElement | null,
  fallbackFontSizePx = DEFAULT_FONT_SIZE_PX,
): number {
  if (!text) return 0;
  return createTextWidthMeasurer(element, fallbackFontSizePx)(text);
}
