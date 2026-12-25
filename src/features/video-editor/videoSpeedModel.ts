import {
  VIDEO_SPEED_MAX_PERCENT,
  VIDEO_SPEED_MAX_REVERSE_DURATION_MS,
  VIDEO_SPEED_MIN_OUTPUT_DURATION_MS,
  VIDEO_SPEED_MIN_PERCENT,
  type VideoSpeedMode,
} from "@/components/shared/videoSpeed";

export const VIDEO_SPEED_SCRUB_STEP_SMALL_MS = 100;
export const VIDEO_SPEED_SCRUB_STEP_LARGE_MS = 1000;

export type VideoSpeedValidationResult =
  | { readonly valid: true; readonly expectedOutputMs: number }
  | {
      readonly valid: false;
      readonly reason:
        | "loading"
        | "invalid_speed"
        | "unchanged"
        | "reverse_too_long"
        | "output_too_short";
    };

export interface VirtualTimelinePoint {
  readonly outputTimeMs: number;
  readonly sourceTimeMs: number;
  readonly isReverseLeg: boolean;
}

export function normalizeSpeedDurationMs(rawMs: number): number {
  if (!Number.isFinite(rawMs) || rawMs <= 0) return 0;
  return Math.round(rawMs);
}

export function isValidSpeedPercent(value: number | null): value is number {
  return (
    value !== null &&
    Number.isInteger(value) &&
    value >= VIDEO_SPEED_MIN_PERCENT &&
    value <= VIDEO_SPEED_MAX_PERCENT
  );
}

export function formatSpeedInput(speedPercent: number): string {
  if (!Number.isFinite(speedPercent) || speedPercent <= 0) return "";
  const whole = Math.floor(speedPercent / 100);
  const remainder = Math.round(speedPercent) % 100;
  if (remainder === 0) return String(whole);
  const frac = String(remainder).padStart(2, "0").replace(/0+$/, "");
  return `${whole}.${frac}`;
}

export function parseSpeedInput(raw: string): number | null {
  const trimmed = raw
    .trim()
    .replace(/[×xX]$/, "")
    .trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(trimmed);
  if (!match) return null;
  const whole = Number(match[1]);
  const frac = (match[2] ?? "").padEnd(2, "0");
  const percent = whole * 100 + Number(frac);
  return Number.isSafeInteger(percent) ? percent : null;
}

export function computeExpectedOutputMs(
  mode: VideoSpeedMode,
  speedPercent: number,
  sourceDurationMs: number,
): number {
  const duration = normalizeSpeedDurationMs(sourceDurationMs);
  if (duration <= 0 || !Number.isFinite(speedPercent) || speedPercent <= 0) return 0;
  const multiplier = mode === "ping_pong" ? 2 : 1;
  return Math.round((multiplier * duration * 100) / speedPercent);
}

export function validateVideoSpeedParams(
  mode: VideoSpeedMode,
  speedPercent: number | null,
  sourceDurationMs: number,
): VideoSpeedValidationResult {
  const duration = normalizeSpeedDurationMs(sourceDurationMs);
  if (duration <= 0) return { valid: false, reason: "loading" };
  if (!isValidSpeedPercent(speedPercent)) {
    return { valid: false, reason: "invalid_speed" };
  }
  if (mode === "normal" && speedPercent === 100) {
    return { valid: false, reason: "unchanged" };
  }
  if (
    (mode === "reverse" || mode === "ping_pong") &&
    duration > VIDEO_SPEED_MAX_REVERSE_DURATION_MS
  ) {
    return { valid: false, reason: "reverse_too_long" };
  }
  const expectedOutputMs = computeExpectedOutputMs(mode, speedPercent, duration);
  if (expectedOutputMs < VIDEO_SPEED_MIN_OUTPUT_DURATION_MS) {
    return { valid: false, reason: "output_too_short" };
  }
  return { valid: true, expectedOutputMs };
}

export function clampOutputTimeMs(ms: number, expectedOutputMs: number): number {
  const max = normalizeSpeedDurationMs(expectedOutputMs);
  if (!Number.isFinite(ms) || max <= 0) return 0;
  return Math.min(max, Math.max(0, Math.round(ms)));
}

export function mapOutputTimeToSource(
  outputTimeMs: number,
  mode: VideoSpeedMode,
  speedPercent: number,
  sourceDurationMs: number,
): VirtualTimelinePoint {
  const duration = normalizeSpeedDurationMs(sourceDurationMs);
  if (duration <= 0 || !Number.isFinite(speedPercent) || speedPercent <= 0) {
    return { outputTimeMs: 0, sourceTimeMs: 0, isReverseLeg: false };
  }
  const expectedOutputMs = computeExpectedOutputMs(mode, speedPercent, duration);
  const clampedOut = Math.min(
    expectedOutputMs,
    Math.max(0, Number.isFinite(outputTimeMs) ? outputTimeMs : 0),
  );
  const speed = speedPercent / 100;
  if (mode === "normal") {
    return {
      outputTimeMs: clampedOut,
      sourceTimeMs: Math.min(duration, Math.max(0, clampedOut * speed)),
      isReverseLeg: false,
    };
  }
  if (mode === "reverse") {
    return {
      outputTimeMs: clampedOut,
      sourceTimeMs: Math.min(duration, Math.max(0, duration - clampedOut * speed)),
      isReverseLeg: true,
    };
  }
  const halfOutputMs = expectedOutputMs / 2;
  if (clampedOut <= halfOutputMs) {
    return {
      outputTimeMs: clampedOut,
      sourceTimeMs: Math.min(duration, Math.max(0, clampedOut * speed)),
      isReverseLeg: false,
    };
  }
  return {
    outputTimeMs: clampedOut,
    sourceTimeMs: Math.min(duration, Math.max(0, duration - (clampedOut - halfOutputMs) * speed)),
    isReverseLeg: true,
  };
}

export function percentOnOutputTrack(outputTimeMs: number, expectedOutputMs: number): number {
  if (expectedOutputMs <= 0) return 0;
  return Math.min(100, Math.max(0, (outputTimeMs / expectedOutputMs) * 100));
}

export function pointerOutputMsFromTrack(
  clientX: number,
  track: HTMLElement | null,
  expectedOutputMs: number,
): number {
  const rect = track?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || expectedOutputMs <= 0) return 0;
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  return Math.round(ratio * expectedOutputMs);
}
