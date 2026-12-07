import { describe, expect, test } from "bun:test";
import type { DraftReferenceAdmission, NodeDraft } from "@/mygo";
import { createDraftHarness, type DraftHarnessOptions } from "./helpers/draftController";
import {
  independentReferenceSlot as ir,
  makeAsset,
  makeDraft,
  nodeReferenceSlot as nr,
} from "./helpers/factories";

type DC = ReturnType<typeof createDraftHarness>["controller"];
const dr = (rev: number, prompt = "初始提示词", extra: Partial<NodeDraft> = {}) =>
  makeDraft({ revision: rev, prompt, ...extra });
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
function failWith(message: string): never {
  throw new Error(message);
}
const edit = (dc: DC, patch: Partial<NodeDraft>, refs = false) =>
  dc.editDraft({ ...dc.effectiveDraft()!, ...patch }, refs);
const sn = (dc: DC) => dc.snapshot;
const ef = (dc: DC) => dc.effectiveDraft();
const undoneOk = { undone: true };
const dur = (duration: string) => ({ params: { duration } });
const blockEdit = async (dc: DC, build: (base: NodeDraft) => NodeDraft) => {
  const edGate = gate();
  const promise = dc.enqueueDraftEdit(
    async (base) => (edGate.enter(), await edGate.wait, build(base)),
  );
  await edGate.started;
  return { gate: edGate, promise };
};

describe("NodeDraftController async draft edits", () => {
  test("serializes consecutive edits and records undo entries in trigger order", async () => {
    const { dc } = setup();
    const observed: string[] = [];
    const b1 = await blockEdit(
      dc,
      (base) => (observed.push(`first:${base.prompt}`), { ...base, ...dur("10") }),
    );
    const second = dc.enqueueDraftEdit(
      async (base) => (
        observed.push(`second:${base.params.duration}`),
        { ...base, input_mode: "first-frame" }
      ),
    );
    b1.gate.resolve();
    await Promise.all([b1.promise, second]);
    await dc.flush();
    expect(observed).toEqual(["first:初始提示词", "second:10"]);
    expect(ef(dc)).toMatchObject({ prompt: "初始提示词", input_mode: "first-frame", ...dur("10") });
    await expect(dc.undoDockEdit()).resolves.toEqual(undoneOk);
    await dc.flush();
    expect(ef(dc)).toMatchObject({ input_mode: "generate", ...dur("10") });
    await expect(dc.undoDockEdit()).resolves.toEqual(undoneOk);
    await dc.flush();
    expect(ef(dc)?.params).toEqual({});
  });

  test("keeps the latest prompt during an in-flight edit round trip", async () => {
    const { dc } = setup();
    const promptEpoch = sn(dc).promptEpoch;
    const ed = await blockEdit(dc, (base) => ({
      ...base,
      input_mode: "first-frame",
      ...dur("10"),
    }));
    edit(dc, { prompt: "最新提示词" });
    ed.gate.resolve();
    const applied = await ed.promise;
    await dc.flush();
    expect(applied).toMatchObject({
      prompt: "最新提示词",
      input_mode: "first-frame",
      ...dur("10"),
    });
    expect([sn(dc).promptEpoch, ef(dc)?.prompt]).toEqual([promptEpoch, "最新提示词"]);
  });

  test("skips stale model edits queued behind an in-flight switch", async () => {
    const { dc } = setup({ initialDraft: { model_id: "model-a", ...dur("5") } });
    const sw = await blockEdit(dc, (base) => ({
      ...base,
      model_id: "model-b",
      ...dur("6"),
      param_stash: { "provider|model-a": { ...base.params } },
    }));
    let stalePlans = 0;
    const acceptsOld = (base: NodeDraft) =>
      base.provider_id === "provider" && base.model_id === "model-a";
    const pEdit = dc.enqueueDraftEdit(async (base) => (++stalePlans, { ...base, ...dur("15") }), {
      accepts: acceptsOld,
    });
    const mEdit = dc.enqueueDraftEdit(
      async (base) => (++stalePlans, { ...base, input_mode: "stale" }),
      { accepts: acceptsOld },
    );
    sw.gate.resolve();
    await sw.promise;
    await expect(pEdit).resolves.toBeUndefined();
    await expect(mEdit).resolves.toBeUndefined();
    await dc.flush();
    expect(stalePlans).toBe(0);
    expect(ef(dc)).toMatchObject({ model_id: "model-b", input_mode: "generate", ...dur("6") });
    expect(sn(dc).canUndo).toBe(true);
    await expect(dc.undoDockEdit()).resolves.toEqual(undoneOk);
    await dc.flush();
    expect(ef(dc)).toMatchObject({ model_id: "model-a", input_mode: "generate", ...dur("5") });
    expect(sn(dc).canUndo).toBe(false);
  });

  test("serializes rapid model switches and keeps the latest prompt", async () => {
    const { dc } = setup({ initialDraft: { model_id: "model-a", ...dur("5") } });
    const promptEpoch = sn(dc).promptEpoch;
    const observed: Array<[string, string, string, string | undefined]> = [];
    const b1 = await blockEdit(
      dc,
      (base) => (
        observed.push(["first", base.model_id, base.prompt, base.params.duration]),
        { ...base, model_id: "model-b", ...dur("6") }
      ),
    );
    const second = dc.enqueueDraftEdit(
      async (base) => (
        observed.push(["second", base.model_id, base.prompt, base.params.duration]),
        { ...base, model_id: "model-c", ...dur("8") }
      ),
    );
    edit(dc, { prompt: "最新提示词" });
    b1.gate.resolve();
    await Promise.all([b1.promise, second]);
    await dc.flush();
    expect(observed).toEqual([
      ["first", "model-a", "初始提示词", "5"],
      ["second", "model-b", "最新提示词", "6"],
    ]);
    expect(sn(dc).promptEpoch).toBe(promptEpoch);
    expect(ef(dc)).toMatchObject({ model_id: "model-c", prompt: "最新提示词", ...dur("8") });
    await expect(dc.undoDockEdit()).resolves.toEqual(undoneOk);
    await dc.flush();
    expect(ef(dc)).toMatchObject({ model_id: "model-b", prompt: "最新提示词", ...dur("6") });
    await expect(dc.undoDockEdit()).resolves.toEqual(undoneOk);
    await dc.flush();
    expect(ef(dc)).toMatchObject({ model_id: "model-a", prompt: "最新提示词", ...dur("5") });
    expect(sn(dc).canUndo).toBe(false);
  });

  test("merges queued edits into a failed save and retries once", async () => {
    const { hd, dc } = setup();
    hd.failNextSave(new Error("首次保存失败"));
    edit(dc, { prompt: "触发失败" });
    await hd.waitFor(() => Boolean(sn(dc).failedSave));
    const attempts = sn(dc).saveAttempts;
    await Promise.all([
      dc.enqueueDraftEdit(async (base) => ({ ...base, ...dur("10") })),
      dc.enqueueDraftEdit(async (base) => ({
        ...base,
        input_mode: "first-frame",
        params: { ...base.params, aspect_ratio: "adaptive" },
      })),
    ]);
    expect([hd.saves.length, sn(dc).saveAttempts]).toEqual([1, attempts]);
    const expected = {
      prompt: "触发失败",
      input_mode: "first-frame",
      params: { duration: "10", aspect_ratio: "adaptive" },
    };
    expect(sn(dc).failedSave?.draft).toMatchObject(expected);
    await dc.retry();
    expect(hd.saves).toHaveLength(2);
    expect(hd.saves[1]).toMatchObject({ expected_revision: 1, ...expected });
    expect(sn(dc)).toMatchObject({ failedSave: undefined, pendingCount: 0 });
  });

  test("flushes, undoes, and handles coupled undo only after an in-flight edit settles", async () => {
    const h1 = setup({ initialDraft: dur("10") });
    edit(h1.dc, { prompt: "调整后的提示词" });
    await h1.dc.flush();
    const b1 = await blockEdit(h1.dc, (base) => ({ ...base, input_mode: "first-frame" }));
    let [flushed, undone] = [false, false];
    const fl = h1.dc.flush().then(() => (flushed = true));
    const un = h1.dc.undoDockEdit().then((res) => (undone = res.undone));
    await Promise.resolve();
    expect([flushed, undone]).toEqual([false, false]);
    b1.gate.resolve();
    await b1.promise;
    await Promise.all([fl, un]);
    expect([flushed, undone]).toEqual([true, true]);
    expect(ef(h1.dc)).toMatchObject({
      prompt: "调整后的提示词",
      input_mode: "generate",
      ...dur("10"),
    });

    const h2 = setup();
    await h2.dc.applyVersionConfig(
      async (rev, base) => ({
        draft: {
          ...structuredClone(base),
          revision: rev + 1,
          expected_revision: rev + 1,
          prompt: "版本提示词",
        },
        notice: "已应用版本配置",
      }),
      { coupledToken: "queued-edit" },
    );
    const b2 = await blockEdit(h2.dc, (base) => ({ ...base, ...dur("20") }));
    let settled = false;
    const undoing = h2.dc.tryUndoCoupledApply("queued-edit").then((res) => ((settled = true), res));
    await Promise.resolve();
    expect(settled).toBe(false);
    b2.gate.resolve();
    await b2.promise;
    await expect(undoing).resolves.toEqual({ reverted: false, skippedDueToIndependentEdit: true });
    await h2.dc.flush();
  });

  test.each(["discard", "reset", "dispose"] as const)(
    "drops in-flight edits after %s",
    async (action) => {
      const resetDraft = dr(5, "重置提示词");
      const { hd, dc } = setup({ load: async () => resetDraft });
      const first = await blockEdit(dc, (base) => ({ ...base, prompt: "过期提示词" }));
      const queued =
        action === "dispose"
          ? dc.enqueueDraftEdit(async (base) => ({ ...base, prompt: "排队的提示词" }))
          : undefined;
      const finishing = {
        discard: () => dc.discard(),
        reset: () => dc.reset(resetDraft),
        dispose: () => dc.dispose(),
      }[action]();
      first.gate.resolve();
      await expect(first.promise).resolves.toBeUndefined();
      if (queued) await expect(queued).resolves.toBeUndefined();
      await finishing;
      expect(hd.saves).toHaveLength(0);
      expect(sn(dc)).toMatchObject({ canUndo: false, planning: false });
      if (action === "dispose")
        await expect(dc.enqueueDraftEdit(async (base) => base)).resolves.toBeUndefined();
      else expect(ef(dc)?.prompt).toBe(action === "discard" ? "初始提示词" : "重置提示词");
    },
  );

  test("drops edits during conflict loading, blocks refresh while planning, and waits for concurrent edits", async () => {
    const loadGate = gate<NodeDraft>();
    let loads = 0;
    const conf = setup({
      load: async () => (++loads, loadGate.enter(), loadGate.wait),
      save: () => failWith("draft revision conflict"),
    });
    const ed = await blockEdit(conf.dc, (base) => ({ ...base, ...dur("10") }));
    edit(conf.dc, { prompt: "触发冲突" });
    await loadGate.started;
    const queued = conf.dc.enqueueDraftEdit(async (base) => ({ ...base, ...dur("20") }));
    ed.gate.resolve();
    loadGate.resolve(dr(9, "刷新后的提示词"));
    await expect(ed.promise).resolves.toBeUndefined();
    await expect(queued).resolves.toBeUndefined();
    await conf.hd.waitFor(() => sn(conf.dc).confirmedDraft?.revision === 9);
    expect([loads, sn(conf.dc).canUndo]).toEqual([1, false]);
    expect(ef(conf.dc)).toMatchObject({ revision: 9, prompt: "刷新后的提示词", params: {} });

    const ref = setup();
    const refreshBefore = sn(ref.dc).refreshEpoch;
    ref.dc.deferRefresh();
    const failPlan = Promise.withResolvers<NodeDraft>();
    const failEdit = ref.dc.enqueueDraftEdit(async () => failPlan.promise);
    const failFlush = ref.dc.flush();
    expect([sn(ref.dc).planning, ref.dc.canRefresh(), sn(ref.dc).refreshEpoch]).toEqual([
      true,
      false,
      refreshBefore,
    ]);
    failPlan.reject(new Error("推演失败"));
    await expect(failFlush).rejects.toThrow("推演失败");
    await expect(failEdit).rejects.toThrow("推演失败");
    expect(sn(ref.dc)).toMatchObject({
      planning: false,
      pendingCount: 0,
      canUndo: false,
      refreshEpoch: refreshBefore + 1,
    });
    expect(ref.dc.canRefresh()).toBe(true);

    const { hd, dc } = setup();
    hd.failNextSave(new Error("首次保存失败"));
    edit(dc, { prompt: "触发失败" });
    await hd.waitFor(() => Boolean(sn(dc).failedSave));
    const g1 = gate();
    const g2 = gate();
    const e1 = dc.enqueueDraftEdit(async () => (g1.enter(), await g1.wait, failWith("推演失败")));
    await g1.started;
    const e2 = dc.enqueueDraftEdit(
      async (base) => (g2.enter(), await g2.wait, { ...base, ...dur("10") }),
    );
    let flushErr: unknown;
    let retryErr: unknown;
    const flushing = dc.flush().catch((cause) => (flushErr = cause));
    const retrying = dc.retry().catch((cause) => (retryErr = cause));
    await Promise.resolve();
    expect([flushErr, retryErr]).toEqual([undefined, undefined]);
    g1.resolve();
    await expect(e1).rejects.toThrow("推演失败");
    await g2.started;
    await Promise.resolve();
    expect([flushErr, retryErr]).toEqual([undefined, undefined]);
    g2.resolve();
    await e2;
    await Promise.all([flushing, retrying]);
    expect([(flushErr as Error).message, (retryErr as Error).message, hd.saves.length]).toEqual([
      "推演失败",
      "推演失败",
      1,
    ]);
  });

  test.each(["discard", "reset"] as const)(
    "ignores late plan rejections after %s",
    async (action) => {
      const resetDraft = dr(5, "重置提示词");
      const { dc } = setup({ load: async () => resetDraft });
      const plan = gate();
      const editing = dc.enqueueDraftEdit(
        async () => (plan.enter(), await plan.wait, failWith("过期推演失败")),
      );
      await plan.started;
      if (action === "discard") await dc.discard();
      else dc.reset(resetDraft);
      plan.resolve();
      await expect(editing).resolves.toBeUndefined();
      expect([sn(dc).planning, ef(dc)?.prompt]).toEqual([
        false,
        action === "discard" ? "初始提示词" : "重置提示词",
      ]);
    },
  );

  test("commits queued upload from queued edit draft and deletes it if reset while waiting", async () => {
    const okH = setup();
    const okEdit = await blockEdit(okH.dc, (base) => ({ ...base, ...dur("10") }));
    const asset1 = makeAsset({ id: "queued-asset" });
    let [builtDur, committed] = ["", false];
    const committing = okH.dc
      .commitUploadedAsset(
        okH.dc.beginUpload("image"),
        asset1,
        (base) => (
          (builtDur = base.params.duration ?? ""),
          { ...base, references: [...base.references, ir(asset1.id)] }
        ),
      )
      .then(() => (committed = true));
    await Promise.resolve();
    expect(committed).toBe(false);
    okEdit.gate.resolve();
    await okEdit.promise;
    await committing;
    await okH.dc.flush();
    expect([builtDur, okH.hd.deletedAssets, ef(okH.dc)?.references]).toEqual([
      "10",
      [],
      [ir(asset1.id)],
    ]);

    const resetDraft = dr(5, "重置提示词");
    const rstH = setup({ load: async () => resetDraft });
    const rstEdit = await blockEdit(rstH.dc, (base) => ({ ...base, prompt: "过期的提示词" }));
    const asset2 = makeAsset({ id: "orphaned-asset" });
    const commitErr = rstH.dc
      .commitUploadedAsset(rstH.dc.beginUpload("image"), asset2, (base) => ({
        ...base,
        references: [...base.references, ir(asset2.id)],
      }))
      .catch((cause) => cause);
    rstH.dc.reset(resetDraft);
    rstEdit.gate.resolve();
    await expect(rstEdit.promise).resolves.toBeUndefined();
    expect([((await commitErr) as Error).message, rstH.hd.deletedAssets]).toEqual([
      "节点草稿已重置",
      [asset2.id],
    ]);
    expect(ef(rstH.dc)).toMatchObject({ prompt: "重置提示词", references: [] });
  });

  test("applyReferenceSlotEdit serializes back-to-back calls and re-plans on concurrent wire edit", async () => {
    const { hd, dc } = setup({ initialDraft: { references: [nr("node-a", "asset-a")] } });
    const g1 = gate();
    const g2 = gate();
    const order: string[] = [];
    let firstAttempts = 0;
    const e1 = dc
      .applyReferenceSlotEdit(async (base) => {
        firstAttempts += 1;
        order.push(`first-plan-${firstAttempts}`);
        if (firstAttempts === 1) {
          g1.enter();
          await g1.wait;
        }
        return {
          draft: { ...base, references: [...base.references, ir(`img-${firstAttempts}`)] },
          meta: `meta-${firstAttempts}`,
        };
      })
      .then((res) => (order.push(`first-after:${res?.meta ?? "none"}`), res));
    const e2 = dc
      .applyReferenceSlotEdit(
        async (base) => (
          order.push("second-plan"),
          g2.enter(),
          await g2.wait,
          { draft: { ...base, ...dur("15") }, meta: "meta-second" }
        ),
      )
      .then((res) => (order.push(`second-after:${res?.meta ?? "none"}`), res));

    await g1.started;
    edit(
      dc,
      { prompt: "并发修改提示词", references: [...hd.initial.references, nr("node-b", "asset-b")] },
      true,
    );
    g1.resolve();
    await g2.started;
    expect(order.indexOf("first-after:meta-2")).toBeGreaterThan(-1);
    expect(order.indexOf("first-after:meta-2")).toBeLessThan(order.indexOf("second-plan"));
    g2.resolve();
    const [r1, r2] = await Promise.all([e1, e2]);
    await dc.flush();
    expect([firstAttempts, r1?.meta, r2?.meta, ef(dc)?.prompt]).toEqual([
      2,
      "meta-2",
      "meta-second",
      "并发修改提示词",
    ]);
    expect(ef(dc)?.references.map((slot) => slot.source_node_id || slot.asset_id)).toEqual([
      "node-a",
      "node-b",
      "img-2",
    ]);
  });

  test("input_mode_switch merge strategy preserves concurrent params and param_stash", async () => {
    const adm = (
      used: number,
      has_limit: boolean,
      limit: number,
      role_available: boolean,
      default_role?: string,
    ): DraftReferenceAdmission => ({
      ready: true,
      kinds: {
        image: {
          accepted: true,
          used,
          has_limit,
          limit,
          role_available,
          ...(default_role ? { default_role } : {}),
        },
      },
    });
    const initialAdm = adm(0, true, 1, true, "first_frame");
    const plannedAdm = adm(1, false, 0, false);
    const { dc } = setup({
      initialDraft: {
        revision: 3,
        params: { aspect_ratio: "16:9" },
        param_stash: { "provider|model": { aspect_ratio: "16:9" } },
        reference_admission: initialAdm,
      },
    });
    const planGate = gate();
    const editing = dc.enqueueDraftEdit(
      async (base) => (
        await planGate.wait,
        {
          ...structuredClone(base),
          provider_name: "新服务商名",
          provider_available: false,
          model_available: false,
          ordered_image_mode: true,
          input_mode: "image-to-video",
          params: { aspect_ratio: "1:1" },
          param_stash: { "stale|key": { aspect_ratio: "1:1" } },
          references: [ir("asset-1", "first_frame")],
          reference_admission: plannedAdm,
          errors: ["模式错误"],
          warnings: ["模式警告"],
        }
      ),
      { mergeStrategy: "input_mode_switch" },
    );
    await Promise.resolve();
    edit(dc, {
      prompt: "并发更新提示词",
      params: { aspect_ratio: "9:16" },
      param_stash: { "provider|model": { aspect_ratio: "9:16" } },
      reference_admission: initialAdm,
    });
    planGate.resolve();
    const applied = await editing;
    expect(applied).toMatchObject({
      input_mode: "image-to-video",
      provider_name: "新服务商名",
      provider_available: false,
      model_available: false,
      ordered_image_mode: true,
      prompt: "并发更新提示词",
      params: { aspect_ratio: "9:16" },
      param_stash: { "provider|model": { aspect_ratio: "9:16" } },
      reference_admission: plannedAdm,
      errors: ["模式错误"],
      warnings: ["模式警告"],
    });
    expect(applied?.references).toHaveLength(1);
    await dc.flush();
    expect(ef(dc)?.params).toEqual({ aspect_ratio: "9:16" });
  });

  test("preceding failed draft plan blocks server applies and notification-enqueued apply", async () => {
    const h1 = setup();
    const plan = gate<NodeDraft>();
    const toMsg = (promise: Promise<unknown>) =>
      promise.then(
        () => "ok",
        (cause) => (cause as Error).message,
      );
    const editing = toMsg(h1.dc.enqueueDraftEdit(async () => (plan.enter(), plan.wait)));
    await plan.started;
    let [serverSent, versionSent] = [false, false];
    const serverCall = toMsg(
      h1.dc.applyServerDraft(async () => ((serverSent = true), dr(2, "服务端写入"))),
    );
    const versionCall = toMsg(
      h1.dc.applyVersionConfig(
        async () => ((versionSent = true), { draft: dr(2, "版本写入"), notice: "" }),
      ),
    );
    plan.reject(new Error("推演失败"));
    expect(await Promise.all([editing, serverCall, versionCall])).toEqual([
      "推演失败",
      "推演失败",
      "推演失败",
    ]);
    expect([serverSent, versionSent]).toEqual([false, false]);

    const h2 = setup();
    let writes = 0;
    let applied: Promise<string> | undefined;
    const unsub = h2.dc.subscribe(() => {
      if (!sn(h2.dc).planning) return;
      unsub();
      applied = toMsg(h2.dc.applyServerDraft(async () => ((writes += 1), dr(2, "written"))));
    });
    await expect(h2.dc.enqueueDraftEdit(async () => failWith("plan failed"))).rejects.toThrow(
      "plan failed",
    );
    expect([writes, await applied]).toEqual([0, "plan failed"]);
  });
});
