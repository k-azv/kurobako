import { MIN_VIDEO_TRIM_DURATION_MS } from "@/components/shared/videoTrim";
import { formatFrameTimestampMillis } from "@/lib/formatters";

export const TRIM_STEP_SMALL_MS = 100;
export const TRIM_STEP_LARGE_MS = 1000;

export interface VideoTrimRange {
  readonly startMs: number;
  readonly endMs: number;
}

export type VideoTrimValidationResult =
  | { readonly valid: true }
  | {
      readonly valid: false;
      readonly reason:
        | "loading"
        | "source_too_short"
        | "invalid_format"
        | "invalid_range"
        | "too_short"
        | "full_range_unchanged";
    };

export function normalizeDurationMs(rawMs: number): number {
  if (!Number.isFinite(rawMs) || rawMs <= 0) return 0;
  return Math.round(rawMs);
}

export function createInitialTrimRange(durationMs: number): VideoTrimRange {
  return { startMs: 0, endMs: normalizeDurationMs(durationMs) };
}

export function formatTrimTimecode(ms: number): string {
  return formatFrameTimestampMillis(ms);
}

export function parseTrimTimecode(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const plainSeconds = /^(\d+)(?:\.(\d{1,3}))?$/.exec(trimmed);
  if (plainSeconds) {
    const seconds = Number(plainSeconds[1]);
    const frac = (plainSeconds[2] ?? "").padEnd(3, "0");
    return seconds * 1000 + Number(frac);
  }

  const parts = trimmed.split(":");
  if (parts.length !== 2 && parts.length !== 3) return null;

  const secMatch = /^(\d{1,2})(?:\.(\d{1,3}))?$/.exec(parts[parts.length - 1] ?? "");
  if (!secMatch) return null;
  const seconds = Number(secMatch[1]);
  if (seconds >= 60) return null;
  const ms = Number((secMatch[2] ?? "").padEnd(3, "0"));

  const minRaw = parts[parts.length - 2] ?? "";
  if (!/^\d{1,2}$/.test(minRaw)) return null;
  const minutes = Number(minRaw);

  let hours = 0;
  if (parts.length === 3) {
    if (minutes >= 60) return null;
    const hourRaw = parts[0] ?? "";
    if (!/^\d+$/.test(hourRaw)) return null;
    hours = Number(hourRaw);
  }

  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

export function clampPlayheadMs(ms: number, durationMs: number): number {
  const max = normalizeDurationMs(durationMs);
  if (!Number.isFinite(ms) || max <= 0) return 0;
  return Math.min(max, Math.max(0, Math.round(ms)));
}

export function clampTrimStartMs(nextStartMs: number, endMs: number, durationMs: number): number {
  const maxDuration = normalizeDurationMs(durationMs);
  if (maxDuration <= MIN_VIDEO_TRIM_DURATION_MS) return 0;
  const maxStart = Math.max(0, Math.min(maxDuration, endMs) - MIN_VIDEO_TRIM_DURATION_MS);
  if (!Number.isFinite(nextStartMs)) return 0;
  return Math.min(maxStart, Math.max(0, Math.round(nextStartMs)));
}

export function clampTrimEndMs(nextEndMs: number, startMs: number, durationMs: number): number {
  const maxDuration = normalizeDurationMs(durationMs);
  if (maxDuration <= MIN_VIDEO_TRIM_DURATION_MS) return maxDuration;
  const minEnd = Math.min(maxDuration, Math.max(0, startMs) + MIN_VIDEO_TRIM_DURATION_MS);
  if (!Number.isFinite(nextEndMs)) return maxDuration;
  return Math.min(maxDuration, Math.max(minEnd, Math.round(nextEndMs)));
}

export function applySetInFromPlayhead(
  playheadMs: number,
  endMs: number,
  durationMs: number,
): VideoTrimRange | null {
  const maxDuration = normalizeDurationMs(durationMs);
  if (maxDuration <= MIN_VIDEO_TRIM_DURATION_MS) return null;
  const nextStart = clampPlayheadMs(playheadMs, maxDuration);
  if (endMs > maxDuration || endMs - nextStart < MIN_VIDEO_TRIM_DURATION_MS) return null;
  return { startMs: nextStart, endMs };
}

export function applySetOutFromPlayhead(
  playheadMs: number,
  startMs: number,
  durationMs: number,
): VideoTrimRange | null {
  const maxDuration = normalizeDurationMs(durationMs);
  if (maxDuration <= MIN_VIDEO_TRIM_DURATION_MS) return null;
  const nextEnd = clampPlayheadMs(playheadMs, maxDuration);
  if (startMs < 0 || nextEnd - startMs < MIN_VIDEO_TRIM_DURATION_MS) return null;
  return { startMs, endMs: nextEnd };
}

export function validateVideoTrimRange(
  startMs: number | null,
  endMs: number | null,
  durationMs: number,
): VideoTrimValidationResult {
  const maxDuration = normalizeDurationMs(durationMs);
  if (maxDuration <= 0) return { valid: false, reason: "loading" };
  if (maxDuration <= MIN_VIDEO_TRIM_DURATION_MS) {
    return { valid: false, reason: "source_too_short" };
  }
  if (startMs === null || endMs === null) {
    return { valid: false, reason: "invalid_format" };
  }
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    startMs < 0 ||
    endMs > maxDuration ||
    startMs >= endMs
  ) {
    return { valid: false, reason: "invalid_range" };
  }
  if (endMs - startMs < MIN_VIDEO_TRIM_DURATION_MS) {
    return { valid: false, reason: "too_short" };
  }
  if (startMs === 0 && endMs === maxDuration) {
    return { valid: false, reason: "full_range_unchanged" };
  }
  return { valid: true };
}

export function pointerMsFromTrack(
  clientX: number,
  track: HTMLElement | null,
  durationMs: number,
): number {
  const rect = track?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || durationMs <= 0) return 0;
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  return Math.round(ratio * durationMs);
}

export function percentOnTrack(ms: number, durationMs: number): number {
  if (durationMs <= 0) return 0;
  return Math.min(100, Math.max(0, (ms / durationMs) * 100));
}
