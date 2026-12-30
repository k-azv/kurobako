import { afterEach, describe, expect, test } from "bun:test";
import {
  formatByteSize,
  formatDate,
  formatDateTime,
  formatDimensions,
  formatDuration,
  formatFrameRate,
  formatList,
  formatNumber,
  formatPercent,
  formatPlaybackTime,
  formatRelativeTime,
  formatTime,
} from "@/lib/formatters";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";

afterEach(() => {
  resetLocaleForTest();
});

const instant = new Date(Date.UTC(2026, 0, 5, 13, 7));
const twoHoursEarlier = new Date(instant.getTime() - 2 * 60 * 60 * 1000);
const oneDayEarlier = new Date(instant.getTime() - 24 * 60 * 60 * 1000);
const threeMinutesLater = new Date(instant.getTime() + 3 * 60 * 1000);

describe("locale-driven Intl formatters", () => {
  test("formats dates and times in the active locale", () => {
    setLocaleForTest("en");
    expect(formatDate(instant, { dateStyle: "medium", timeZone: "UTC" })).toBe("Jan 5, 2026");
    expect(formatTime(instant, { timeStyle: "short", timeZone: "UTC" })).toBe("1:07 PM");
    expect(
      formatDateTime(instant, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }),
    ).toMatch(/^Jan 5, 2026(,| at) 1:07 PM$/);

    setLocaleForTest("zh-Hans");
    expect(formatDate(instant, { dateStyle: "medium", timeZone: "UTC" })).toBe("2026年1月5日");
    expect(formatTime(instant, { timeStyle: "short", timeZone: "UTC" })).toBe("13:07");
    expect(
      formatDateTime(instant, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }),
    ).toBe("2026年1月5日 13:07");
    expect(formatDate("not-a-date", { dateStyle: "medium" })).toBe("");
  });

  test("formats relative time with locale wording and pluralization", () => {
    setLocaleForTest("en");
    expect(formatRelativeTime(twoHoursEarlier, instant)).toBe("2 hours ago");
    expect(formatRelativeTime(oneDayEarlier, instant)).toBe("yesterday");
    expect(formatRelativeTime(threeMinutesLater, instant)).toBe("in 3 minutes");
    expect(formatRelativeTime(instant, instant)).toBe("now");

    setLocaleForTest("zh-Hans");
    expect(formatRelativeTime(twoHoursEarlier, instant)).toBe("2 小时前");
    expect(formatRelativeTime(oneDayEarlier, instant)).toBe("昨天");
    expect(formatRelativeTime(threeMinutesLater, instant)).toBe("3 分钟后");
    expect(formatRelativeTime(instant, instant)).toBe("现在");
  });

  test("formats numbers and percentages", () => {
    setLocaleForTest("en");
    expect(formatNumber(1234567.89)).toBe("1,234,567.89");
    expect(formatPercent(0.42)).toBe("42%");
    expect(formatPercent(0.1234, { maximumFractionDigits: 1 })).toBe("12.3%");

    setLocaleForTest("zh-Hans");
    expect(formatNumber(1234567.89)).toBe("1,234,567.89");
    expect(formatPercent(0.42)).toBe("42%");
    expect(formatNumber(Number.NaN)).toBe("");
  });

  test("formats durations and media specs consistently across locales", () => {
    for (const locale of ["en", "zh-Hans"]) {
      setLocaleForTest(locale);
      expect(formatDuration(65000)).toBe("1:05");
      expect(formatDuration(3661000)).toBe("1:01:01");
      expect(formatDuration(0)).toBe("0:00");
      expect(formatPlaybackTime(65.4)).toBe("01:05.4");
      expect(formatPlaybackTime(-1)).toBe("00:00.0");
      expect(formatByteSize(1024 * 1024 * 1.5)).toBe("1.5 MB");
      expect(formatByteSize(1024 * 12)).toBe("12 KB");
      expect(formatByteSize(0)).toBe("0 B");
      expect(formatDimensions(1920, 1080)).toBe("1920×1080");
      expect(formatDimensions(0, 1080)).toBe("");
      expect(formatFrameRate(24)).toBe("24 fps");
      expect(formatFrameRate(23.976)).toBe("23.98 fps");
      expect(formatFrameRate(0)).toBe("");
    }
  });

  test("formats localized narrow lists with locale-appropriate separators", () => {
    setLocaleForTest("en");
    expect(formatList(["Brush", "Arrow", "Rectangle", "Ellipse", "Text"])).toBe(
      "Brush, Arrow, Rectangle, Ellipse, Text",
    );

    setLocaleForTest("zh-Hans");
    expect(formatList(["画笔", "箭头", "矩形", "椭圆", "文字"])).toBe(
      "画笔、箭头、矩形、椭圆、文字",
    );
  });
});
