import { useSyncExternalStore } from "react";
import { direction, isMyGo, locale, onLocaleChange } from "mygo-runtime";
import { messagesIn, type Messages } from "@/locales";

export type LocaleDirection = "ltr" | "rtl";

export interface LocaleSnapshot {
  readonly locale: string;
  readonly direction: LocaleDirection;
  readonly messages: Messages;
}

interface TestLocaleOverride {
  readonly locale: string;
  readonly direction: LocaleDirection;
}

const listeners = new Set<() => void>();
let testLocaleOverride: TestLocaleOverride | null = null;

function detectInitialLocale(): string {
  if (isMyGo()) {
    const tag = locale();
    if (tag) return tag;
  }
  const browser =
    typeof navigator !== "undefined" ? (navigator.languages?.[0] ?? navigator.language) : "";
  return browser || "en";
}

function detectInitialDirection(): LocaleDirection {
  return safeRuntimeDirection();
}

function safeRuntimeDirection(): LocaleDirection {
  return isMyGo() && direction() === "rtl" ? "rtl" : "ltr";
}

function createSnapshot(localeTag: string, dir: LocaleDirection): LocaleSnapshot {
  return { locale: localeTag, direction: dir, messages: messagesIn(localeTag) };
}

function syncDocument(target: LocaleSnapshot): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = target.locale;
  document.documentElement.dir = target.direction;
}

const initialSnapshot = createSnapshot(detectInitialLocale(), detectInitialDirection());
let snapshot = initialSnapshot;
syncDocument(snapshot);

if (isMyGo()) {
  onLocaleChange((nextLocale, nextDirection) => {
    if (testLocaleOverride !== null) return;
    applyLocale(nextLocale, nextDirection === "rtl" ? "rtl" : "ltr");
  });
}

function applyLocale(nextLocale: string, nextDirection: LocaleDirection): void {
  if (snapshot.locale === nextLocale && snapshot.direction === nextDirection) return;
  snapshot = createSnapshot(nextLocale, nextDirection);
  syncDocument(snapshot);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): LocaleSnapshot {
  return snapshot;
}

export function useLocale(): LocaleSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function activeLocale(): string {
  return snapshot.locale;
}

export function activeMessages(): Messages {
  return snapshot.messages;
}

export function syncEffectiveLocale(effectiveLocale: string): void {
  if (!effectiveLocale || snapshot.locale === effectiveLocale) return;
  const nextDir = safeRuntimeDirection();
  if (testLocaleOverride !== null) {
    testLocaleOverride = { locale: effectiveLocale, direction: nextDir };
  }
  applyLocale(effectiveLocale, nextDir);
}

// 仅供测试切换界面语言与验证运行期更新
export function setLocaleForTest(localeTag: string, dir: LocaleDirection = "ltr"): void {
  testLocaleOverride = { locale: localeTag, direction: dir };
  applyLocale(localeTag, dir);
}

export function resetLocaleForTest(): void {
  testLocaleOverride = null;
  if (
    snapshot.locale === initialSnapshot.locale &&
    snapshot.direction === initialSnapshot.direction
  ) {
    return;
  }
  snapshot = initialSnapshot;
  syncDocument(snapshot);
  for (const listener of listeners) listener();
}
