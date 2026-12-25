import {
  MIN_VIDEO_WATERMARK_DURATION_MS,
  WATERMARK_DEFAULT_POS_X_PERMILLE,
  WATERMARK_DEFAULT_POS_Y_PERMILLE,
  WATERMARK_OPACITY_DEFAULT,
  WATERMARK_OPACITY_MAX,
  WATERMARK_OPACITY_MIN,
  WATERMARK_PERMILLE_MAX,
  WATERMARK_PERMILLE_MIN,
  WATERMARK_SCALE_DEFAULT,
  WATERMARK_SCALE_MAX,
  WATERMARK_SCALE_MIN,
  isAllowedWatermarkMime,
} from "@/components/shared/videoWatermark";
import { normalizeDurationMs } from "./videoTrimModel";

const WATERMARK_KEY_STEP_PERMILLE = 10;
const WATERMARK_KEY_STEP_LARGE_PERMILLE = 50;

export interface VideoContentRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface WatermarkRect {
  readonly outW: number;
  readonly outH: number;
  readonly wmW: number;
  readonly wmH: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly leftPct: number;
  readonly topPct: number;
  readonly widthPct: number;
  readonly heightPct: number;
}

export interface WatermarkParams {
  readonly scalePct: number;
  readonly opacityPct: number;
  readonly positionXPermille: number;
  readonly positionYPermille: number;
}

export interface DragDeltaInput {
  readonly startPosXPermille: number;
  readonly startPosYPermille: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly widthPct: number;
  readonly heightPct: number;
}

export interface VideoWatermarkFormInput {
  readonly videoDurationMs: number;
  readonly hasSelectedImage: boolean;
  readonly watermarkMime: string;
  readonly watermarkWidth: number;
  readonly watermarkHeight: number;
  readonly scalePct: number;
  readonly opacityPct: number;
  readonly posXInput: string;
  readonly posYInput: string;
}

type VideoWatermarkValidationReason =
  | "source_too_short"
  | "no_image"
  | "unsupported_mime"
  | "invalid_image_dimensions"
  | "invalid_scale"
  | "invalid_opacity"
  | "invalid_position";

export type VideoWatermarkValidationResult =
  | {
      readonly valid: true;
      readonly positionXPermille: number;
      readonly positionYPermille: number;
    }
  | {
      readonly valid: false;
      readonly reason: VideoWatermarkValidationReason;
    };

export function createDefaultWatermarkParams(): WatermarkParams {
  return {
    scalePct: WATERMARK_SCALE_DEFAULT,
    opacityPct: WATERMARK_OPACITY_DEFAULT,
    positionXPermille: WATERMARK_DEFAULT_POS_X_PERMILLE,
    positionYPermille: WATERMARK_DEFAULT_POS_Y_PERMILLE,
  };
}

export function clampWatermarkScalePct(value: number): number {
  if (!Number.isFinite(value)) return WATERMARK_SCALE_DEFAULT;
  return Math.min(WATERMARK_SCALE_MAX, Math.max(WATERMARK_SCALE_MIN, Math.round(value)));
}

export function clampWatermarkOpacityPct(value: number): number {
  if (!Number.isFinite(value)) return WATERMARK_OPACITY_DEFAULT;
  return Math.min(WATERMARK_OPACITY_MAX, Math.max(WATERMARK_OPACITY_MIN, Math.round(value)));
}

function clampWatermarkPermille(value: number): number {
  if (!Number.isFinite(value)) return WATERMARK_PERMILLE_MIN;
  return Math.min(WATERMARK_PERMILLE_MAX, Math.max(WATERMARK_PERMILLE_MIN, Math.round(value)));
}

export function computeVideoContentRect(
  stageW: number,
  stageH: number,
  videoW: number,
  videoH: number,
): VideoContentRect | null {
  if (
    !Number.isFinite(stageW) ||
    !Number.isFinite(stageH) ||
    !Number.isFinite(videoW) ||
    !Number.isFinite(videoH) ||
    stageW <= 0 ||
    stageH <= 0 ||
    videoW <= 0 ||
    videoH <= 0
  ) {
    return null;
  }
  const stageRatio = stageW / stageH;
  const videoRatio = videoW / videoH;
  if (videoRatio >= stageRatio) {
    const width = stageW;
    const height = stageW / videoRatio;
    return {
      left: 0,
      top: (stageH - height) / 2,
      width,
      height,
    };
  }
  const height = stageH;
  const width = stageH * videoRatio;
  return {
    left: (stageW - width) / 2,
    top: 0,
    width,
    height,
  };
}

export interface ComputeWatermarkRectInput {
  readonly videoW: number;
  readonly videoH: number;
  readonly watermarkW: number;
  readonly watermarkH: number;
  readonly scalePct: number;
  readonly posXPermille: number;
  readonly posYPermille: number;
}

export function computeWatermarkRect(input: ComputeWatermarkRectInput): WatermarkRect | null {
  const { videoW, videoH, watermarkW, watermarkH, scalePct, posXPermille, posYPermille } = input;
  if (
    !Number.isFinite(videoW) ||
    !Number.isFinite(videoH) ||
    !Number.isFinite(watermarkW) ||
    !Number.isFinite(watermarkH) ||
    videoW <= 0 ||
    videoH <= 0 ||
    watermarkW <= 0 ||
    watermarkH <= 0
  ) {
    return null;
  }
  // Mirror internal/mediajob/video_overlay_watermark.go computeVideoWatermarkGeometry
  const outW = Math.ceil(Math.max(1, Math.round(videoW)) / 2) * 2;
  const outH = Math.ceil(Math.max(1, Math.round(videoH)) / 2) * 2;
  const clampedScalePct = clampWatermarkScalePct(scalePct);
  const clampedX = clampWatermarkPermille(posXPermille);
  const clampedY = clampWatermarkPermille(posYPermille);
  const scale = Math.min((outW * clampedScalePct) / 100 / watermarkW, outH / watermarkH);
  const wmW = Math.min(outW, Math.max(1, Math.round(watermarkW * scale)));
  const wmH = Math.min(outH, Math.max(1, Math.round(watermarkH * scale)));
  const offsetX = Math.round(((outW - wmW) * clampedX) / WATERMARK_PERMILLE_MAX);
  const offsetY = Math.round(((outH - wmH) * clampedY) / WATERMARK_PERMILLE_MAX);
  return {
    outW,
    outH,
    wmW,
    wmH,
    offsetX,
    offsetY,
    leftPct: (offsetX / outW) * 100,
    topPct: (offsetY / outH) * 100,
    widthPct: (wmW / outW) * 100,
    heightPct: (wmH / outH) * 100,
  };
}

export function applyDragDeltaToPermille(input: DragDeltaInput): {
  readonly positionXPermille: number;
  readonly positionYPermille: number;
} {
  const movableW = input.contentWidth * (1 - input.widthPct / 100);
  const movableH = input.contentHeight * (1 - input.heightPct / 100);
  const positionXPermille =
    movableW > 0
      ? clampWatermarkPermille(
          input.startPosXPermille + (input.deltaX / movableW) * WATERMARK_PERMILLE_MAX,
        )
      : clampWatermarkPermille(input.startPosXPermille);
  const positionYPermille =
    movableH > 0
      ? clampWatermarkPermille(
          input.startPosYPermille + (input.deltaY / movableH) * WATERMARK_PERMILLE_MAX,
        )
      : clampWatermarkPermille(input.startPosYPermille);
  return { positionXPermille, positionYPermille };
}

export function nudgeWatermarkPermille(
  posXPermille: number,
  posYPermille: number,
  key: string,
  shiftKey: boolean,
): { readonly positionXPermille: number; readonly positionYPermille: number } | null {
  const step = shiftKey ? WATERMARK_KEY_STEP_LARGE_PERMILLE : WATERMARK_KEY_STEP_PERMILLE;
  switch (key) {
    case "ArrowLeft":
      return {
        positionXPermille: clampWatermarkPermille(posXPermille - step),
        positionYPermille: clampWatermarkPermille(posYPermille),
      };
    case "ArrowRight":
      return {
        positionXPermille: clampWatermarkPermille(posXPermille + step),
        positionYPermille: clampWatermarkPermille(posYPermille),
      };
    case "ArrowUp":
      return {
        positionXPermille: clampWatermarkPermille(posXPermille),
        positionYPermille: clampWatermarkPermille(posYPermille - step),
      };
    case "ArrowDown":
      return {
        positionXPermille: clampWatermarkPermille(posXPermille),
        positionYPermille: clampWatermarkPermille(posYPermille + step),
      };
    default:
      return null;
  }
}

export function parsePositionPercentInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  return clampWatermarkPermille(value * 10);
}

export function validateVideoWatermarkForm(
  input: VideoWatermarkFormInput,
): VideoWatermarkValidationResult {
  const duration = normalizeDurationMs(input.videoDurationMs);
  if (duration < MIN_VIDEO_WATERMARK_DURATION_MS) {
    return { valid: false, reason: "source_too_short" };
  }
  if (!input.hasSelectedImage) {
    return { valid: false, reason: "no_image" };
  }
  if (!isAllowedWatermarkMime(input.watermarkMime)) {
    return { valid: false, reason: "unsupported_mime" };
  }
  if (
    !Number.isFinite(input.watermarkWidth) ||
    !Number.isFinite(input.watermarkHeight) ||
    input.watermarkWidth < 1 ||
    input.watermarkHeight < 1
  ) {
    return { valid: false, reason: "invalid_image_dimensions" };
  }
  if (
    !Number.isInteger(input.scalePct) ||
    input.scalePct < WATERMARK_SCALE_MIN ||
    input.scalePct > WATERMARK_SCALE_MAX
  ) {
    return { valid: false, reason: "invalid_scale" };
  }
  if (
    !Number.isInteger(input.opacityPct) ||
    input.opacityPct < WATERMARK_OPACITY_MIN ||
    input.opacityPct > WATERMARK_OPACITY_MAX
  ) {
    return { valid: false, reason: "invalid_opacity" };
  }
  const positionXPermille = parsePositionPercentInput(input.posXInput);
  const positionYPermille = parsePositionPercentInput(input.posYInput);
  if (positionXPermille === null || positionYPermille === null) {
    return { valid: false, reason: "invalid_position" };
  }
  return { valid: true, positionXPermille, positionYPermille };
}
