import { MIN_AUDIO_FADE_DURATION_MS } from "@/components/shared/audioFade";

export const AUDIO_FADE_STEP_SMALL_MS = 100;
export const AUDIO_FADE_STEP_LARGE_MS = 1000;
export const AUDIO_FADE_PRESET_MS = [0, 500, 1000, 2000, 3000] as const;

const FADE_SNAP_TO_ZERO_MS = 50;

export type AudioFadeValidationResult =
  | { readonly valid: true }
  | {
      readonly valid: false;
      readonly reason:
        | "loading"
        | "source_too_short"
        | "invalid_format"
        | "invalid_range"
        | "too_short"
        | "overlap"
        | "unchanged";
    };

export function normalizeAudioDurationMs(rawMs: number): number {
  if (!Number.isFinite(rawMs) || rawMs <= 0) return 0;
  return Math.round(rawMs);
}

export function clampAudioPlayheadMs(ms: number, durationMs: number): number {
  const max = normalizeAudioDurationMs(durationMs);
  if (!Number.isFinite(ms) || max <= 0) return 0;
  return Math.min(max, Math.max(0, Math.round(ms)));
}

function clampFadeSideMs(nextMs: number, oppositeMs: number, durationMs: number): number {
  const maxDuration = normalizeAudioDurationMs(durationMs);
  if (maxDuration < MIN_AUDIO_FADE_DURATION_MS) return 0;
  const safeOpposite = Number.isFinite(oppositeMs) && oppositeMs > 0 ? Math.round(oppositeMs) : 0;
  const available = Math.max(0, maxDuration - safeOpposite);
  if (available < MIN_AUDIO_FADE_DURATION_MS) return 0;
  if (!Number.isFinite(nextMs) || nextMs <= 0) return 0;
  const rounded = Math.round(nextMs);
  if (rounded < FADE_SNAP_TO_ZERO_MS) return 0;
  if (rounded < MIN_AUDIO_FADE_DURATION_MS) return MIN_AUDIO_FADE_DURATION_MS;
  return Math.min(available, rounded);
}

export function clampFadeInMs(nextMs: number, fadeOutMs: number, durationMs: number): number {
  return clampFadeSideMs(nextMs, fadeOutMs, durationMs);
}

export function clampFadeOutMs(nextMs: number, fadeInMs: number, durationMs: number): number {
  return clampFadeSideMs(nextMs, fadeInMs, durationMs);
}

export function computeLinearFadeGain(
  positionMs: number,
  durationMs: number,
  fadeInMs: number,
  fadeOutMs: number,
): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 1;
  const pos = Math.min(durationMs, Math.max(0, Number.isFinite(positionMs) ? positionMs : 0));
  const inMs = Number.isFinite(fadeInMs) && fadeInMs > 0 ? fadeInMs : 0;
  const outMs = Number.isFinite(fadeOutMs) && fadeOutMs > 0 ? fadeOutMs : 0;
  if (inMs > 0 && pos < inMs) {
    return Math.min(1, Math.max(0, pos / inMs));
  }
  if (outMs > 0 && pos > durationMs - outMs) {
    return Math.min(1, Math.max(0, (durationMs - pos) / outMs));
  }
  return 1;
}

export function formatFadeSecondsInput(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0";
  const rounded = Math.round(ms);
  const seconds = rounded / 1000;
  return seconds.toFixed(3).replace(/\.?0+$/, "");
}

export function parseFadeSecondsInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(-?\d+)(?:\.(\d{1,3}))?$/.exec(trimmed);
  if (!match) return null;
  const negative = match[1]!.startsWith("-");
  const whole = Math.abs(Number(match[1]));
  const frac = Number((match[2] ?? "").padEnd(3, "0"));
  const total = whole * 1000 + frac;
  if (!Number.isFinite(total)) return null;
  return negative && total > 0 ? -total : total;
}

export function isFadePresetAvailable(
  presetMs: number,
  oppositeMs: number,
  durationMs: number,
): boolean {
  const maxDuration = normalizeAudioDurationMs(durationMs);
  if (maxDuration < MIN_AUDIO_FADE_DURATION_MS) return false;
  if (presetMs === 0) return true;
  const safeOpposite = Number.isFinite(oppositeMs) && oppositeMs > 0 ? Math.round(oppositeMs) : 0;
  return presetMs <= maxDuration - safeOpposite;
}

export function validateAudioFadeParams(
  fadeInMs: number | null,
  fadeOutMs: number | null,
  durationMs: number,
): AudioFadeValidationResult {
  const maxDuration = normalizeAudioDurationMs(durationMs);
  if (maxDuration <= 0) return { valid: false, reason: "loading" };
  if (maxDuration < MIN_AUDIO_FADE_DURATION_MS) {
    return { valid: false, reason: "source_too_short" };
  }
  if (fadeInMs === null || fadeOutMs === null) {
    return { valid: false, reason: "invalid_format" };
  }
  if (!Number.isFinite(fadeInMs) || !Number.isFinite(fadeOutMs) || fadeInMs < 0 || fadeOutMs < 0) {
    return { valid: false, reason: "invalid_range" };
  }
  if (fadeInMs === 0 && fadeOutMs === 0) {
    return { valid: false, reason: "unchanged" };
  }
  if (
    (fadeInMs > 0 && fadeInMs < MIN_AUDIO_FADE_DURATION_MS) ||
    (fadeOutMs > 0 && fadeOutMs < MIN_AUDIO_FADE_DURATION_MS)
  ) {
    return { valid: false, reason: "too_short" };
  }
  if (fadeInMs + fadeOutMs > maxDuration) {
    return { valid: false, reason: "overlap" };
  }
  return { valid: true };
}

export function pointerMsFromAudioTrack(
  clientX: number,
  track: HTMLElement | null,
  durationMs: number,
): number {
  const rect = track?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || durationMs <= 0) return 0;
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  return Math.round(ratio * durationMs);
}

export function percentOnAudioTrack(ms: number, durationMs: number): number {
  if (durationMs <= 0) return 0;
  return Math.min(100, Math.max(0, (ms / durationMs) * 100));
}

export function formatFadeOffsetBadge(side: "in" | "out", ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const sign = side === "in" ? "+" : "-";
  const seconds = (Math.round(ms) / 1000).toFixed(2).padStart(5, "0");
  return `${sign}${seconds}s`;
}

export function extractAudioFormatLabel(sourceName?: string): string | null {
  if (!sourceName) return null;
  const trimmed = sourceName.trim();
  const dotIndex = trimmed.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex >= trimmed.length - 1) return null;
  const ext = trimmed.slice(dotIndex + 1).replace(/[^a-zA-Z0-9]/g, "");
  if (!ext || ext.length > 6) return null;
  return ext.toUpperCase();
}
