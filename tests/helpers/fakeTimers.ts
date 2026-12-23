import { act } from "react";
import { registerAfterEachCleanup } from "../setup";
import { flushMicrotasks } from "./dom";

// 保留 < 200ms 的短定时器走真实事件循环，避免干扰 flushMicrotasks 与 React/Base UI 内部微调度
const DEFAULT_INTERCEPT_MIN_DELAY_MS = 200;

interface PendingTimer {
  dueAt: number;
  callback: () => void;
}

export interface FakeClock {
  advance: (ms: number) => Promise<void>;
  pendingCount: () => number;
  restore: () => void;
}

let activeRestore: (() => void) | undefined;

export function installFakeClock(minDelayMs = DEFAULT_INTERCEPT_MIN_DELAY_MS): FakeClock {
  activeRestore?.();
  const realSet = window.setTimeout;
  const realClear = window.clearTimeout;
  const realDateNow = Date.now;
  const pending = new Map<number, PendingTimer>();
  let now = realDateNow();
  let nextID = 200_000;

  Date.now = () => now;
  window.setTimeout = ((fn: TimerHandler, ms = 0, ...args: unknown[]) => {
    if (typeof fn !== "function" || ms < minDelayMs) {
      return realSet(fn, ms, ...args);
    }
    const id = nextID++;
    pending.set(id, {
      dueAt: now + ms,
      callback: () => (fn as (...params: unknown[]) => void)(...args),
    });
    return id;
  }) as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) =>
    id !== undefined && pending.delete(id)
      ? undefined
      : realClear(id)) as typeof window.clearTimeout;

  let unregisterAfterEach = () => {};
  const restore = () => {
    unregisterAfterEach();
    pending.clear();
    Date.now = realDateNow;
    window.setTimeout = realSet;
    window.clearTimeout = realClear;
    if (activeRestore === restore) {
      activeRestore = undefined;
    }
  };
  unregisterAfterEach = registerAfterEachCleanup(restore);
  activeRestore = restore;

  return {
    advance: async (ms: number) => {
      now += ms;
      await act(async () => {
        for (const [id, entry] of [...pending.entries()].sort(
          (lhs, rhs) => lhs[1].dueAt - rhs[1].dueAt,
        )) {
          if (entry.dueAt <= now && pending.delete(id)) entry.callback();
        }
        await Promise.resolve();
      });
      await flushMicrotasks(1);
    },
    pendingCount: () => pending.size,
    restore,
  };
}
