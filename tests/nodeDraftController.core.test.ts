import { describe, expect, test } from "bun:test";
import type { NodeDraft } from "@/mygo";
import { createDraftHarness, type DraftHarnessOptions } from "./helpers/draftController";
import {
  independentReferenceSlot as ir,
  makeDraft,
  nodeReferenceSlot as nr,
} from "./helpers/factories";

type DC = ReturnType<typeof createDraftHarness>["controller"];
const dr = (rev: number, prompt = "初始提示词", extra: Partial<NodeDraft> = {}) =>
  makeDraft({ revision: rev, prompt, ...extra });
const nextRev = (req: NodeDraft): NodeDraft => {
  const revision = req.expected_revision + 1;
  return { ...structuredClone(req), revision, expected_revision: revision };
};
const setup = (opts?: DraftHarnessOptions) => {
  const hd = createDraftHarness(opts);
  return { hd, dc: hd.controller };
};
const gate = <Value = void>() => {
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<Value>();
  return {
    started: started.promise,
    enter: started.resolve,
    wait: done.promise,
    resolve: done.resolve,
    reject: done.reject,
  };
};
const edit = (dc: DC, patch: Partial<NodeDraft>, refs = false) =>
  dc.editDraft({ ...dc.effectiveDraft()!, ...patch }, refs);
const sn = (dc: DC) => dc.snapshot;
const cf = (dc: DC) => dc.snapshot.confirmedDraft;
const ef = (dc: DC) => dc.effectiveDraft();
function failWith(message: string): never {
  throw new Error(message);
}

describe("NodeDraftController core & server apply", () => {
  test("flushes local edits before executing and loads missing draft", async () => {
    const { dc } = setup({ initialDraft: { prompt: "initial" } });
    edit(dc, { prompt: "locally saved" });
    let executed: [number, string] | undefined;
    const applied = await dc.applyServerDraft(
      async (rev, base) => (
        (executed = [rev, base.prompt]),
        { ...nextRev(base), prompt: "server result" }
      ),
    );
    expect([executed, applied.revision, sn(dc).pendingDraft?.prompt, sn(dc).pendingCount]).toEqual([
      [2, "locally saved"],
      3,
      "server result",
      0,
    ]);

    const loaded = dr(6, "loaded");
    const missing = setup({
      initialize: false,
      initialDraft: loaded,
      save: () => failWith("no save"),
    });
    let revSeen = 0;
    await missing.dc.applyServerDraft(
      async (rev) => ((revSeen = rev), { ...loaded, revision: rev + 1 }),
    );
    expect([revSeen, cf(missing.dc)?.revision]).toEqual([6, 7]);
  });

  test("blocks the server write when reset lands during an async preflight", async () => {
    const { dc } = setup({ save: () => failWith("unexpected save") });
    const preflight = gate();
    let [aborted, writes] = [false, 0];
    const applying = dc.applyServerDraft(async (rev, base, signal) => {
      preflight.enter();
      await preflight.wait;
      aborted = signal.aborted;
      if (signal.aborted) throw signal.reason ?? new Error("节点草稿已重置");
      writes += 1;
      return { ...base, revision: rev + 1, expected_revision: rev + 1 };
    });
    await preflight.started;
    dc.reset(dr(4, "重置提示词"));
    preflight.resolve();
    await expect(applying).rejects.toBeDefined();
    expect([aborted, writes, ef(dc)?.revision]).toEqual([true, 0, 4]);
  });

  test("refreshes after a revision conflict and preserves undoing on success", async () => {
    let loads = 0;
    const conflict = setup({
      initialDraft: { prompt: "initial" },
      load: async () => (++loads, dr(9, "refreshed")),
    });
    const undoBefore = sn(conflict.dc).undoEpoch;
    await expect(
      conflict.dc.applyServerDraft(async () => failWith("draft revision conflict")),
    ).rejects.toThrow("已刷新为最新保存版本");
    expect([loads, cf(conflict.dc)?.revision, sn(conflict.dc).undoEpoch]).toEqual([
      1,
      9,
      undoBefore + 1,
    ]);

    const success = setup({ initialDraft: { prompt: "initial" } });
    const undoSuccess = sn(success.dc).undoEpoch;
    await success.dc.applyServerDraft(async (rev, base) => ({ ...base, revision: rev + 1 }));
    expect(sn(success.dc).undoEpoch).toBe(undoSuccess);
  });

  test.each(["revision conflict", "REVISION CONFLICT"])(
    "recognizes %p case-insensitively",
    async (msg) => {
      let loads = 0;
      const { dc } = setup({ load: async () => (++loads, dr(9, "refreshed")) });
      await expect(dc.applyServerDraft(async () => failWith(msg))).rejects.toThrow(
        "已刷新为最新保存版本",
      );
      expect([loads, cf(dc)?.revision]).toEqual([1, 9]);
    },
  );

  test("preserves local edits made while applyServerDraft is in flight", async () => {
    const { hd, dc } = setup({ initialDraft: { prompt: "initial" } });
    const refreshBefore = sn(dc).refreshEpoch;
    const refreshable: (number | undefined)[] = [];
    const unsub = dc.subscribe(() => {
      if (sn(dc).refreshEpoch !== refreshBefore && dc.canRefresh())
        refreshable.push(cf(dc)?.revision);
    });
    const server = gate<NodeDraft>();
    const applying = dc.applyServerDraft(() => (server.enter(), server.wait));
    const flushedRev = dc.flush().then(() => cf(dc)?.revision);
    await server.started;
    edit(dc, { prompt: "typed during server apply" });
    dc.deferRefresh();
    server.resolve(dr(2, "applied recipe"));
    await applying;
    expect(await flushedRev).toBe(3);
    unsub();
    expect(hd.saves.map((req) => [req.expected_revision, req.prompt])).toEqual([
      [2, "typed during server apply"],
    ]);
    expect(cf(dc)).toMatchObject({ prompt: "typed during server apply", revision: 3 });
    expect([sn(dc).refreshEpoch, refreshable]).toEqual([refreshBefore + 1, [3]]);
  });

  test("server draft apply preserves server prompt when only wires change concurrently", async () => {
    const { dc } = setup({
      initialDraft: { prompt: "旧提示词", references: [nr("node-a", "asset-a")] },
    });
    const exec = gate();
    const applying = dc.applyServerDraft(
      async (rev) => (
        exec.enter(),
        await exec.wait,
        dr(rev + 1, "服务端应用后提示词", { references: [nr("node-b", "asset-b")] })
      ),
    );
    await exec.started;
    edit(dc, { references: [...ef(dc)!.references, nr("node-c", "asset-c")] }, true);
    exec.resolve();
    await applying;
    await dc.flush();
    expect(cf(dc)?.prompt).toBe("服务端应用后提示词");
    expect(ef(dc)?.references.map((slot) => slot.source_node_id)).toEqual(["node-b", "node-c"]);
  });

  test("resumes deferred refresh after failed server apply and hands off concurrent local edit", async () => {
    const deferred = setup({ initialDraft: { prompt: "initial" } });
    const refreshBefore = sn(deferred.dc).refreshEpoch;
    const err = deferred.dc.applyServerDraft(
      async () => (deferred.dc.deferRefresh(), failWith("server apply failed")),
    );
    await expect(err).rejects.toThrow("server apply failed");
    expect([deferred.dc.canRefresh(), sn(deferred.dc).refreshEpoch]).toEqual([
      true,
      refreshBefore + 1,
    ]);

    const { hd, dc } = setup({ initialDraft: { prompt: "initial" } });
    const localSave = hd.blockNextSave();
    const server = gate<NodeDraft>();
    const applying = dc.applyServerDraft(() => (server.enter(), server.wait));
    await server.started;
    edit(dc, { prompt: "local edit" });
    server.reject(new Error("server apply failed"));
    await expect(applying).rejects.toThrow("server apply failed");
    expect(sn(dc).saving).toBe(true);
    localSave.release(dr(2, "local edit"));
    await dc.flush();
    expect(cf(dc)?.prompt).toBe("local edit");
  });
});

describe("NodeDraftController refresh checks", () => {
  test("rejects lower revision or stale refresh tokens and retries idle stale refresh once", async () => {
    const idle = setup({ initialDraft: { revision: 5, prompt: "latest" } });
    const promptEpoch = sn(idle.dc).promptEpoch;
    expect(idle.dc.syncFromServer(dr(4, "stale"))).toBe(false);
    expect([
      cf(idle.dc)?.revision,
      cf(idle.dc)?.prompt,
      sn(idle.dc).pendingDraft?.prompt,
      sn(idle.dc).promptEpoch,
    ]).toEqual([5, "latest", "latest", promptEpoch]);

    const retryToken = idle.dc.captureRefreshToken();
    const refreshEpoch = sn(idle.dc).refreshEpoch;
    for (const _step of [1, 2]) {
      expect(idle.dc.syncFromServer(dr(4, "stale"), retryToken)).toBe(false);
      idle.dc.scheduleRefreshRetry(retryToken);
      expect(sn(idle.dc).refreshEpoch).toBe(refreshEpoch + 1);
    }

    const local = setup({ initialDraft: { prompt: "initial" } });
    const localTok = local.dc.captureRefreshToken();
    edit(local.dc, { prompt: "local edit" });
    await local.dc.flush();
    const localEpoch = sn(local.dc).promptEpoch;
    expect(local.dc.syncFromServer(dr(3, "late"), localTok)).toBe(false);
    expect([cf(local.dc)?.prompt, sn(local.dc).promptEpoch]).toEqual(["local edit", localEpoch]);

    const applied = setup({ initialDraft: { prompt: "initial" } });
    const applyTok = applied.dc.captureRefreshToken();
    await applied.dc.applyServerDraft(async (rev, base) => nextRev({ ...base, revision: rev }));
    expect(applied.dc.syncFromServer(dr(3, "late"), applyTok)).toBe(false);
    expect(cf(applied.dc)?.revision).toBe(2);

    const reset = setup({ initialDraft: { prompt: "initial" } });
    const resetTok = reset.dc.captureRefreshToken();
    reset.dc.reset(dr(1, "after reset"));
    expect(reset.dc.syncFromServer(dr(2, "late"), resetTok)).toBe(false);
    expect(cf(reset.dc)?.prompt).toBe("after reset");
  });

  test("initialize rejects stale loads and accepts a fresh higher revision", async () => {
    const { dc } = setup({ initialDraft: { prompt: "initial" } });
    const token = dc.captureRefreshToken();
    edit(dc, { prompt: "user typing" });
    await dc.flush();
    expect(dc.initialize(dr(9, "late load"), token)).toBe(false);
    expect([cf(dc)?.revision, cf(dc)?.prompt]).toEqual([2, "user typing"]);
    expect(dc.initialize(dr(0, "older load"))).toBe(false);
    expect(cf(dc)?.prompt).toBe("user typing");
    expect(dc.initialize(dr(5, "fresh load"), dc.captureRefreshToken())).toBe(true);
    expect(cf(dc)?.prompt).toBe("fresh load");
  });
});

describe("NodeDraftController snapshot & reset barriers", () => {
  test("keeps earlier published snapshot pendingDraft immutable when background drain advances revision", async () => {
    const { hd, dc } = setup({ initialDraft: { prompt: "v1" } });
    const firstSave = hd.blockNextSave();
    edit(dc, { prompt: "first" });
    await Promise.resolve();
    edit(dc, { prompt: "second" });
    const beforeAck = dc.getSnapshot();
    expect(beforeAck.pendingDraft).toMatchObject({ revision: 1, expected_revision: 1 });
    let midRev = 0;
    const stop = dc.subscribe(() => {
      if (cf(dc)?.revision === 2 && midRev === 0)
        midRev = dc.getSnapshot().pendingDraft?.revision ?? 0;
    });
    firstSave.release();
    await hd.waitFor(() => cf(dc)?.revision === 3 && !sn(dc).saving);
    stop();
    expect(midRev).toBe(2);
    expect(beforeAck.pendingDraft).toMatchObject({ revision: 1, expected_revision: 1 });
    expect(dc.getSnapshot().confirmedDraft?.revision).toBe(3);
  });

  test("dispatches execute before microtask reset and skips execute on sync reset", async () => {
    const resetTarget = dr(9, "reset");
    const micro = setup({ initialDraft: { prompt: "initial" } });
    const microEvents: string[] = [];
    let scheduled = false;
    const unsub = micro.dc.subscribe(() => {
      if (!sn(micro.dc).saving || scheduled) return;
      scheduled = true;
      queueMicrotask(() => (microEvents.push("reset"), micro.dc.reset(resetTarget)));
    });
    await expect(
      micro.dc.applyServerDraft(
        async (rev, base) => (
          microEvents.push("execute"),
          { ...base, revision: rev + 1, expected_revision: rev + 1 }
        ),
      ),
    ).rejects.toThrow();
    unsub();
    expect([microEvents, ef(micro.dc)?.prompt]).toEqual([["execute", "reset"], "reset"]);

    const sync = setup({ initialDraft: { prompt: "initial" } });
    let syncExecuted = false;
    sync.dc.subscribe(() => {
      if (sn(sync.dc).saving && ef(sync.dc)?.prompt !== "reset") sync.dc.reset(resetTarget);
    });
    await expect(
      sync.dc.applyVersionConfig(
        async () => ((syncExecuted = true), { draft: dr(2, "applied"), notice: "ok" }),
      ),
    ).rejects.toThrow();
    expect([syncExecuted, ef(sync.dc)?.prompt]).toEqual([false, "reset"]);
  });

  test("does not overwrite reset draft when queued reset runs right before planned edit commit", async () => {
    const resetTarget = dr(7, "reset");
    const { dc } = setup({ initialDraft: { prompt: "initial" } });
    await expect(
      dc.enqueueDraftEdit(
        async (base) => (
          queueMicrotask(() => dc.reset(resetTarget)),
          { ...base, model_id: "stale-model" }
        ),
      ),
    ).resolves.toBeUndefined();
    expect(ef(dc)).toEqual(resetTarget);
    await expect(
      dc.applyReferenceSlotEdit(
        async (base) => (
          queueMicrotask(() => dc.reset(resetTarget)),
          { draft: { ...base, references: [ir("stale-asset")] }, meta: [] }
        ),
      ),
    ).resolves.toBeUndefined();
    expect(ef(dc)).toEqual(resetTarget);
  });

  test("keeps concurrent microtask edit queued after applyServerDraft dispatch without losing input", async () => {
    const { hd, dc } = setup({ initialize: false, initialDraft: dr(2, "loaded") });
    const events: string[] = [];
    let scheduled = false;
    dc.subscribe(() => {
      if (scheduled || cf(dc)?.revision !== 2 || sn(dc).saving) return;
      scheduled = true;
      queueMicrotask(() => (events.push("local-edit"), edit(dc, { prompt: "local" })));
    });
    const applied = await dc.applyServerDraft(
      async (rev, base) => (
        events.push(`execute:${base.prompt}`),
        expect([rev, base.prompt]).toEqual([2, "loaded"]),
        dr(rev + 1, "server")
      ),
    );
    expect([applied.revision, events.slice(0, 2), ef(dc)?.prompt]).toEqual([
      3,
      ["execute:loaded", "local-edit"],
      "local",
    ]);
    await dc.flush();
    expect(hd.saves.map((req) => [req.prompt, req.expected_revision])).toEqual([["local", 3]]);
    expect(cf(dc)).toMatchObject({ revision: 4, prompt: "local" });
  });
});
