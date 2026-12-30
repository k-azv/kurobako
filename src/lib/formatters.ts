import { activeLocale } from "@/lib/i18n";

type DateInput = Date | number | string;

const DEFAULT_DATE_OPTIONS: Intl.DateTimeFormatOptions = { dateStyle: "medium" };
const DEFAULT_TIME_OPTIONS: Intl.DateTimeFormatOptions = { timeStyle: "short" };
const DEFAULT_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  dateStyle: "medium",
  timeStyle: "short",
};
const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;
const RELATIVE_UNITS: ReadonlyArray<{
  unit: Intl.RelativeTimeFormatUnit;
  milliseconds: number;
}> = [
  { unit: "year", milliseconds: 365 * 24 * 60 * 60 * 1000 },
  { unit: "month", milliseconds: 30 * 24 * 60 * 60 * 1000 },
  { unit: "week", milliseconds: 7 * 24 * 60 * 60 * 1000 },
  { unit: "day", milliseconds: 24 * 60 * 60 * 1000 },
  { unit: "hour", milliseconds: 60 * 60 * 1000 },
  { unit: "minute", milliseconds: 60 * 1000 },
  { unit: "second", milliseconds: 1000 },
];

function toDate(value: DateInput): Date | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatDateValue(value: DateInput, options: Intl.DateTimeFormatOptions): string {
  const date = toDate(value);
  if (!date) return "";
  return new Intl.DateTimeFormat(activeLocale(), options).format(date);
}

function formatPaddedInteger(
  localeTag: string,
  value: number,
  minimumIntegerDigits: number,
): string {
  return new Intl.NumberFormat(localeTag, {
    minimumIntegerDigits,
    useGrouping: false,
  }).format(value);
}

export function formatDate(
  value: DateInput,
  options: Intl.DateTimeFormatOptions = DEFAULT_DATE_OPTIONS,
): string {
  return formatDateValue(value, options);
}

export function formatTime(
  value: DateInput,
  options: Intl.DateTimeFormatOptions = DEFAULT_TIME_OPTIONS,
): string {
  return formatDateValue(value, options);
}

export function formatDateTime(
  value: DateInput,
  options: Intl.DateTimeFormatOptions = DEFAULT_DATE_TIME_OPTIONS,
): string {
  return formatDateValue(value, options);
}

export function formatRelativeTime(value: DateInput, now: DateInput = Date.now()): string {
  const date = toDate(value);
  const reference = toDate(now);
  if (!date || !reference) return "";
  const delta = date.getTime() - reference.getTime();
  const absolute = Math.abs(delta);
  const selected = RELATIVE_UNITS.find(({ milliseconds }) => absolute >= milliseconds) ?? {
    unit: "second" as const,
    milliseconds: 1000,
  };
  const amount = Math.sign(delta) * Math.round(absolute / selected.milliseconds);
  const localeTag = activeLocale();
  const formatted = new Intl.RelativeTimeFormat(localeTag, { numeric: "auto" }).format(
    amount,
    selected.unit,
  );
  if (localeTag.toLowerCase().startsWith("zh")) {
    return formatted.replace(/(\d)([\u4e00-\u9fff])/g, "$1 $2");
  }
  return formatted;
}

export function formatConjunctionList(items: readonly string[]): string {
  const localeTag = activeLocale();
  if (localeTag.toLowerCase().startsWith("zh")) {
    return items.join("、");
  }
  return new Intl.ListFormat(localeTag, {
    type: "conjunction",
    style: "long",
  }).format(items);
}

export function formatList(items: readonly string[]): string {
  const localeTag = activeLocale();
  if (localeTag.toLowerCase().startsWith("zh")) {
    return items.join("、");
  }
  return new Intl.ListFormat(localeTag, {
    type: "conjunction",
    style: "narrow",
  }).format(items);
}

export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  if (!Number.isFinite(value)) return "";
  return new Intl.NumberFormat(activeLocale(), options).format(value);
}

// value 是小数比例，0.42 写作 42%
export function formatPercent(value: number, options: Intl.NumberFormatOptions = {}): string {
  if (!Number.isFinite(value)) return "";
  return new Intl.NumberFormat(activeLocale(), { ...options, style: "percent" }).format(value);
}

export function formatDuration(milliseconds: number): string {
  const totalSeconds =
    Number.isFinite(milliseconds) && milliseconds > 0 ? Math.round(milliseconds / 1000) : 0;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const localeTag = activeLocale();
  if (hours > 0) {
    return `${formatPaddedInteger(localeTag, hours, 1)}:${formatPaddedInteger(localeTag, minutes, 2)}:${formatPaddedInteger(localeTag, seconds, 2)}`;
  }
  return `${formatPaddedInteger(localeTag, minutes, 1)}:${formatPaddedInteger(localeTag, seconds, 2)}`;
}

export function formatPlaybackTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00.0";
  const localeTag = activeLocale();
  const tenths = Math.floor(seconds * 10);
  const minutes = Math.floor(tenths / 600);
  const remainder = tenths % 600;
  const paddedSeconds = formatPaddedInteger(localeTag, Math.floor(remainder / 10), 2);
  const padTenth = formatPaddedInteger(localeTag, remainder % 10, 1);
  return `${formatPaddedInteger(localeTag, minutes, 2)}:${paddedSeconds}.${padTenth}`;
}

export function formatFrameTimestampTenths(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return "00:00.0";
  const localeTag = activeLocale();
  const totalTenths = Math.floor(milliseconds / 100);
  const hours = Math.floor(totalTenths / 36000);
  const minutes = Math.floor((totalTenths % 36000) / 600);
  const seconds = Math.floor((totalTenths % 600) / 10);
  const tenth = totalTenths % 10;
  const clock = `${formatPaddedInteger(localeTag, minutes, 2)}:${formatPaddedInteger(localeTag, seconds, 2)}.${formatPaddedInteger(localeTag, tenth, 1)}`;
  if (hours > 0) {
    return `${formatPaddedInteger(localeTag, hours, 2)}:${clock}`;
  }
  return clock;
}

export function formatFrameTimestampMillis(milliseconds: number): string {
  const totalMilliseconds =
    Number.isFinite(milliseconds) && milliseconds > 0 ? Math.round(milliseconds) : 0;
  const hours = Math.floor(totalMilliseconds / 3_600_000);
  const minutes = Math.floor((totalMilliseconds % 3_600_000) / 60_000);
  const seconds = Math.floor((totalMilliseconds % 60_000) / 1000);
  const ms = totalMilliseconds % 1000;
  const localeTag = activeLocale();
  const base = `${formatPaddedInteger(localeTag, minutes, 2)}:${formatPaddedInteger(localeTag, seconds, 2)}.${formatPaddedInteger(localeTag, ms, 3)}`;
  if (hours > 0) {
    return `${formatPaddedInteger(localeTag, hours, 2)}:${base}`;
  }
  return base;
}

export function formatByteSize(bytes: number): string {
  const localeTag = activeLocale();
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return `${formatPaddedInteger(localeTag, 0, 1)} B`;
  }
  const index = Math.min(
    BYTE_UNITS.length - 1,
    Math.max(0, Math.floor(Math.log(bytes) / Math.log(1024))),
  );
  const size = bytes / 1024 ** index;
  const fractionDigits = index === 0 || size >= 10 ? 0 : 1;
  const formatted = new Intl.NumberFormat(localeTag, {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(size);
  return `${formatted} ${BYTE_UNITS[index] ?? BYTE_UNITS[0]}`;
}

export function formatDimensions(width: number, height: number): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return "";
  }
  const formatter = new Intl.NumberFormat(activeLocale(), {
    useGrouping: false,
    maximumFractionDigits: 2,
  });
  return `${formatter.format(width)}×${formatter.format(height)}`;
}

export function formatFrameRate(fps: number): string {
  if (!Number.isFinite(fps) || fps <= 0) return "";
  const formatted = new Intl.NumberFormat(activeLocale(), {
    maximumFractionDigits: 2,
  }).format(fps);
  return `${formatted} fps`;
}

export function formatShortcutHint(label: string, shortcut: string): string {
  return `${label} (${shortcut})`;
}
