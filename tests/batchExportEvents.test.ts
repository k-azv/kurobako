import { describe, expect, test } from "bun:test";
import {
  createBatchExportProgressHub,
  subscribeBatchExportProgress,
  type BatchExportProgressEventHub,
  type BatchExportProgressSource,
} from "@/api/events";
import type { BatchExportProgress } from "@/mygo";

function makeProgress(seq: number, overrides: Partial<BatchExportProgress> = {}): BatchExportProgress {
  return {
    job_id: "job-1",
    seq,
    phase: "running",
    total: 2,
    completed: seq - 1,
    exported: seq - 1,
    failed: 0,
    deduped: 0,
    current_name: `item-${seq}`,
    ...overrides,
  };
}

describe("batchExportProgress event bridge", () => {
  test("hub shares one upstream subscription, switches on runtime change, and releases when empty", () => {
    let runtimeKey = "runtime-a";
    const sourceListeners = new Set<(payload: BatchExportProgress) => void>();
    let sourceSubscriptions = 0;
    let sourceReleases = 0;
    const source: BatchExportProgressSource = (listener) => {
      sourceSubscriptions += 1;
      sourceListeners.add(listener);
      return () => {
        sourceReleases += 1;
        sourceListeners.delete(listener);
      };
    };
    const hub: BatchExportProgressEventHub = createBatchExportProgressHub(
      (listener) => {
        const key = runtimeKey;
        return source((payload) => {
          listener(key === "runtime-a" ? payload : { ...payload, job_id: "job-runtime-b" });
        });
      },
      () => runtimeKey,
    );

    const firstReceived: number[] = [];
    const secondReceived: number[] = [];
    const unsub1 = hub.subscribe((payload) => firstReceived.push(payload.seq));
    const unsub2 = hub.subscribe((payload) => secondReceived.push(payload.seq));
    expect(sourceSubscriptions).toBe(1);
    for (const listener of sourceListeners) listener(makeProgress(1));
    expect(firstReceived).toEqual([1]);
    expect(secondReceived).toEqual([1]);

    unsub1();
    unsub1();
    expect(sourceReleases).toBe(0);
    unsub2();
    expect(sourceReleases).toBe(1);

    runtimeKey = "runtime-b";
    const thirdReceived: string[] = [];
    const unsub3 = hub.subscribe((payload) => thirdReceived.push(payload.job_id));
    for (const listener of sourceListeners) listener(makeProgress(2));
    unsub3();
    expect(sourceSubscriptions).toBe(2);
    expect(thirdReceived).toEqual(["job-runtime-b"]);
  });

  test("subscribeBatchExportProgress binds and unsubscribes on the active mygo runtime", () => {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const globals = globalThis as Record<string, unknown>;
    const previous = globals.mygo;
    globals.mygo = {
      on: (name: string, listener: (payload: unknown) => void) => {
        const bucket = listeners.get(name) ?? new Set<(payload: unknown) => void>();
        bucket.add(listener);
        listeners.set(name, bucket);
        return () => {
          bucket.delete(listener);
        };
      },
    };
    try {
      const received: BatchExportProgress[] = [];
      const unsubscribe = subscribeBatchExportProgress((payload) => received.push(payload));
      expect(listeners.get("batchExportProgress")?.size).toBe(1);
      for (const listener of listeners.get("batchExportProgress") ?? []) {
        listener(makeProgress(1));
      }
      unsubscribe();
      expect(listeners.get("batchExportProgress")?.size).toBe(0);
      expect(received).toEqual([makeProgress(1)]);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previous;
    }
  });
});
