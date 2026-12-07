import { describe, expect, test } from "bun:test";
import type { NodeDraft, ReferenceSlot } from "@/mygo";
import { createDraftHarness, type DraftHarnessOptions } from "./helpers/draftController";
import {
  independentReferenceSlot as ir,
  makeAsset,
  makeDraft,
  nodeReferenceSlot as nr,
} from "./helpers/factories";

type HD = ReturnType<typeof createDraftHarness>;
type DC = HD["controller"];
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
const sn = (dc: DC) => dc.snapshot;
const ef = (dc: DC) => dc.effectiveDraft();
const edit = (dc: DC, patch: Partial<NodeDraft>, refs = false) =>
  dc.editDraft({ ...ef(dc)!, ...patch }, refs);
const rec = (dc: DC, patch: Partial<NodeDraft>, refs = false) =>
  dc.recordLocalEdit(ef(dc)!, { ...ef(dc)!, ...patch }, refs, false);
const applyVer = (
  dc: DC,
  prompt: string,
  opts: { coupledToken?: string; notice?: string; references?: ReferenceSlot[] } = {},
) =>
  dc.applyVersionConfig(
    async (rev, base) => ({
      draft: {
        ...structuredClone(base),
        revision: rev + 1,
        expected_revision: rev + 1,
        prompt,
        ...(opts.references ? { references: opts.references } : {}),
      },
      notice: opts.notice ?? `已应用 ${prompt}`,
    }),
    opts.coupledToken ? { coupledToken: opts.coupledToken } : {},
  );
const dur = (duration: string) => ({ params: { duration } });
const uOk = { undone: true };
const uNo = { undone: false };
const rOk = { reverted: true, skippedDueToIndependentEdit: false };
const rSkip = { reverted: false, skippedDueToIndependentEdit: true };
const msg = (promise: Promise<unknown>) =>
  promise.then(
    () => "ok",
    (cause) => (cause as Error).message,
  );
const tick = async () => (await Promise.resolve(), await Promise.resolve());
const failOnce = async (
  patch: Partial<NodeDraft>,
  editPatch: Partial<NodeDraft>,
  useRec = false,
) => {
  const inst = setup({ initialDraft: patch });
  inst.hd.failNextSave(new Error("首次保存失败"));
  if (useRec) rec(inst.dc, editPatch);
  else edit(inst.dc, editPatch);
  await inst.hd.waitFor(() => Boolean(sn(inst.dc).failedSave) && !sn(inst.dc).saving);
  return inst;
};
const blockRefresh = async (hd: HD, dc: DC) => {
  const rf = hd.blockNextRefresh();
  const undo = dc.undoDockEdit();
  await rf.started;
  return { rf, undo };
};
const checkVer = (dc: DC, prompt: string, canUndo: boolean, notice?: string) => {
  expect(sn(dc).pendingDraft?.prompt).toBe(prompt);
  expect(sn(dc).canUndo).toBe(canUndo);
  if (notice !== undefined) expect(sn(dc).applyNotice).toBe(notice);
};

describe("NodeDraftController local & coupled undo", () => {
  test("undoing a configuration edit keeps a later prompt edit", async () => {
    const { dc } = setup({ initialDraft: { prompt: "旧提示词", ...dur("5") } });
    rec(dc, dur("10"));
    edit(dc, { prompt: "后来编辑的提示词" });
    await expect(dc.undoDockEdit()).resolves.toEqual(uOk);
    expect(sn(dc).pendingDraft).toMatchObject({ prompt: "后来编辑的提示词", ...dur("5") });

    const ep1 = sn(dc).promptEpoch;
    await dc.applyServerDraft(async (rev, base) => ({
      ...base,
      revision: rev + 1,
      expected_revision: rev + 1,
      prompt: "后来编辑的提示词",
    }));
    expect(sn(dc).promptEpoch).toBeGreaterThan(ep1);
    const ep2 = sn(dc).promptEpoch;
    expect(
      dc.syncFromServer({
        ...sn(dc).confirmedDraft!,
        revision: 12,
        expected_revision: 12,
        prompt: "后来编辑的提示词",
      }),
    ).toBe(true);
    expect(sn(dc).promptEpoch).toBe(ep2);
    expect(
      dc.syncFromServer({
        ...sn(dc).confirmedDraft!,
        revision: 13,
        expected_revision: 13,
        prompt: "外部刷新提示词",
      }),
    ).toBe(true);
    expect(sn(dc).promptEpoch).toBeGreaterThan(ep2);
  });

  const first = ir("first", "first_frame");
  const second = ir("second", "first_frame");
  const added = ir("added", "last_frame");
  const liveA = nr("source-a", "live-a");
  const liveB = nr("source-b", "live-b");
  const oldA = nr("source-a", "old-a");
  test.each([
    [
      "reorder",
      [oldA, first, second],
      [oldA, second, first],
      [liveA, liveB, second, first],
      [liveA, first, second, liveB],
    ],
    [
      "slot",
      [oldA, first],
      [oldA, first, added],
      [liveA, liveB, first, added],
      [liveA, first, liveB],
    ],
  ] as const)(
    "undoing a %s change keeps later node references",
    async (_l, initRefs, editRefs, liveRefs, expected) => {
      const { dc } = setup({ initialDraft: { references: [...initRefs] } });
      rec(dc, { references: [...editRefs] }, true);
      edit(dc, { references: [...liveRefs] }, true);
      await expect(dc.undoDockEdit()).resolves.toEqual(uOk);
      expect(sn(dc).pendingDraft?.references).toEqual([...expected]);
    },
  );

  test.each(["dock", "coupled"] as const)(
    "applies a version config and reverts via %s undo",
    async (mode) => {
      const { hd, dc } = setup({
        initialDraft: {
          prompt: "草稿原提示词",
          references: [nr("source-a", "source-a-old"), ir("old-input", "first_frame")],
        },
      });
      const applied = await applyVer(dc, "版本提示词", {
        coupledToken: mode,
        notice: "已跳过 1 项已删除参考图",
        references: [nr("source-a", "source-a-live"), ir("version-input", "first_frame")],
      });
      expect(applied.coupledTracked).toBe(true);
      checkVer(dc, "版本提示词", true, "已跳过 1 项已删除参考图");
      await expect(
        mode === "dock" ? dc.undoDockEdit() : dc.tryUndoCoupledApply(mode),
      ).resolves.toEqual(mode === "dock" ? uOk : rOk);
      expect(hd.saves).toHaveLength(1);
      expect(hd.saves[0]).toMatchObject({
        expected_revision: 2,
        prompt: "草稿原提示词",
        references: [nr("source-a", "source-a-live"), ir("old-input", "first_frame")],
      });
      checkVer(dc, "草稿原提示词", false, "");
      await expect(dc.tryUndoCoupledApply(mode)).resolves.toEqual(rSkip);
      expect(hd.saves).toHaveLength(1);
    },
  );

  test("does not track coupled apply on in-flight edit and skips coupled undo after dock edit", async () => {
    const fl = setup();
    const exec = gate();
    const applying = fl.dc.applyVersionConfig(
      async (rev, base) => (
        exec.enter(),
        await exec.wait,
        {
          draft: {
            ...structuredClone(base),
            revision: rev + 1,
            expected_revision: rev + 1,
            prompt: "版本提示词",
          },
          notice: "已应用版本配置",
        }
      ),
      { coupledToken: "in-flight" },
    );
    await exec.started;
    edit(fl.dc, { prompt: "应用期间输入" });
    exec.resolve();
    expect([(await applying).coupledTracked, sn(fl.dc).canUndo]).toEqual([false, false]);
    await fl.dc.flush();
    expect(fl.hd.saves.map((req) => req.prompt)).toEqual(["应用期间输入"]);
    await expect(fl.dc.tryUndoCoupledApply("in-flight")).resolves.toEqual(rSkip);
    expect([fl.hd.saves.length, sn(fl.dc).pendingDraft?.prompt]).toEqual([1, "应用期间输入"]);

    const { hd, dc } = setup();
    await applyVer(dc, "版本提示词", { coupledToken: "edited" });
    rec(dc, { prompt: "浮舱编辑" });
    await dc.flush();
    const savesBefore = hd.saves.length;
    await expect(dc.tryUndoCoupledApply("edited")).resolves.toEqual(rSkip);
    expect(hd.saves).toHaveLength(savesBefore);
    checkVer(dc, "浮舱编辑", true);
  });

  test("handles consecutive coupled applies, reverse undos, and intermediate edit degradation", async () => {
    const { hd, dc } = setup();
    await applyVer(dc, "第一次版本", { coupledToken: "first" });
    await applyVer(dc, "第二次版本", { coupledToken: "second" });
    await expect(dc.tryUndoCoupledApply("first")).resolves.toEqual(rSkip);
    expect(hd.saves).toHaveLength(0);
    await expect(dc.tryUndoCoupledApply("second")).resolves.toEqual(rOk);
    expect(hd.saves[0]).toMatchObject({ expected_revision: 3, prompt: "第一次版本" });
    await expect(dc.tryUndoCoupledApply("first")).resolves.toEqual(rOk);
    expect(hd.saves[1]).toMatchObject({ expected_revision: 4, prompt: "初始提示词" });
    expect(sn(dc).canUndo).toBe(false);

    const deg = setup();
    await applyVer(deg.dc, "第一次版本", { coupledToken: "first" });
    await applyVer(deg.dc, "第二次版本", { coupledToken: "second" });
    await deg.dc.tryUndoCoupledApply("second");
    edit(deg.dc, { prompt: "撤销之间的独立编辑" });
    await deg.dc.flush();
    await expect(deg.dc.tryUndoCoupledApply("first")).resolves.toEqual(rSkip);
    expect([deg.hd.saves.length, sn(deg.dc).pendingDraft?.prompt]).toEqual([
      2,
      "撤销之间的独立编辑",
    ]);
  });

  test("keeps a version undo entry on save failure and clears state on reset or conflict", async () => {
    const { hd, dc } = setup();
    await applyVer(dc, "版本提示词", { coupledToken: "failing-save", notice: "已应用版本配置" });
    hd.failNextSave(new Error("参考素材已删除"));
    await expect(dc.undoDockEdit()).resolves.toEqual({ undone: false, error: "参考素材已删除" });
    checkVer(dc, "版本提示词", true, "已应用版本配置");
    await expect(dc.undoDockEdit()).resolves.toEqual(uOk);
    checkVer(dc, "初始提示词", false, "");

    dc.setApplyNotice("旧提示");
    await expect(
      dc.applyVersionConfig(async () => failWith("version draft conflict")),
    ).rejects.toThrow("version draft conflict");
    expect([sn(dc).applyNotice, sn(dc).canUndo]).toEqual(["旧提示", false]);

    for (const action of ["reset", "conflict"] as const) {
      const inst = setup(
        action === "conflict" ? { load: async () => dr(7, "刷新提示词") } : undefined,
      );
      await applyVer(inst.dc, "版本提示词", { coupledToken: action });
      if (action === "reset") inst.dc.reset(dr(5, "重置提示词"));
      else
        await expect(
          inst.dc.applyServerDraft(async () => failWith("draft revision conflict")),
        ).rejects.toThrow("已刷新为最新保存版本");
      expect([sn(inst.dc).applyNotice, sn(inst.dc).canUndo]).toEqual(["", false]);
      await expect(inst.dc.tryUndoCoupledApply(action)).resolves.toEqual(rSkip);
      expect(inst.hd.saves).toHaveLength(0);
    }
  });
});

describe("NodeDraftController refreshed dock undo & barriers", () => {
  test("refreshes the view while preserving an in-flight prompt", async () => {
    const initialRefs = [nr("source-a", "asset-a")];
    const { hd, dc } = setup({
      initialDraft: { ordered_image_mode: false, errors: ["旧错误"], references: initialRefs },
    });
    rec(
      dc,
      {
        ordered_image_mode: true,
        errors: [],
        references: [...initialRefs, ir("changed", "first_frame")],
      },
      true,
    );
    await dc.flush();
    const promptEpoch = sn(dc).promptEpoch;
    const { rf, undo } = await blockRefresh(hd, dc);
    edit(dc, { prompt: "刷新期间输入" });
    rf.release({
      ...hd.refreshes[0]!,
      ordered_image_mode: true,
      errors: ["刷新后的错误"],
      warnings: ["刷新后的警告"],
    });
    await expect(undo).resolves.toEqual(uOk);
    expect(hd.refreshes[0]).toMatchObject({ prompt: "初始提示词", references: initialRefs });
    expect(sn(dc).promptEpoch).toBe(promptEpoch);
    expect(ef(dc)).toMatchObject({
      prompt: "刷新期间输入",
      ordered_image_mode: true,
      errors: ["刷新后的错误"],
      warnings: ["刷新后的警告"],
      references: initialRefs,
    });
    await dc.flush();
  });

  test("serializes two un-awaited undo requests and keeps entry when refreshView fails", async () => {
    const ser = setup();
    rec(ser.dc, dur("10"));
    rec(ser.dc, { input_mode: "first-frame", ...dur("20") });
    await ser.dc.flush();
    const { rf, undo: u1 } = await blockRefresh(ser.hd, ser.dc);
    const u2 = ser.dc.undoDockEdit();
    await Promise.resolve();
    expect(ser.hd.refreshes).toHaveLength(1);
    rf.release();
    await expect(u1).resolves.toEqual(uOk);
    await expect(u2).resolves.toEqual(uOk);
    await ser.dc.flush();
    expect(ser.hd.refreshes).toHaveLength(2);
    expect(ef(ser.dc)).toMatchObject({ input_mode: "generate", prompt: "初始提示词", params: {} });
    expect(sn(ser.dc).canUndo).toBe(false);

    const failH = setup({
      refreshView: async (_id, recDraft) => ({ ...recDraft, ordered_image_mode: true }),
    });
    rec(failH.dc, dur("10"));
    await failH.dc.flush();
    failH.hd.failNextRefresh(new Error("刷新失败"));
    await expect(failH.dc.undoDockEdit()).resolves.toEqual({ undone: false, error: "刷新失败" });
    expect([sn(failH.dc).canUndo, ef(failH.dc)?.params]).toEqual([true, { duration: "10" }]);
    await expect(failH.dc.undoDockEdit()).resolves.toEqual(uOk);
    await failH.dc.flush();
    expect([sn(failH.dc).canUndo, ef(failH.dc)?.ordered_image_mode, ef(failH.dc)?.params]).toEqual([
      false,
      true,
      {},
    ]);
  });

  test.each(["reset", "discard"] as const)(
    "drops an in-flight refresh result after %s",
    async (action) => {
      const resetDraft = dr(7, "重置提示词", dur("7"));
      const { hd, dc } = setup({ initialDraft: dur("5"), load: async () => resetDraft });
      rec(dc, dur("10"));
      await dc.flush();
      const { rf, undo } = await blockRefresh(hd, dc);
      await (action === "reset" ? dc.reset(resetDraft) : dc.discard());
      rf.release({
        ...hd.refreshes[0]!,
        prompt: "过期刷新提示词",
        ordered_image_mode: true,
        errors: ["过期刷新错误"],
      });
      await expect(undo).resolves.toEqual(uNo);
      expect(ef(dc)?.prompt).toBe(action === "reset" ? "重置提示词" : "初始提示词");
      expect(ef(dc)?.params).toEqual(action === "reset" ? { duration: "7" } : { duration: "10" });
      expect(ef(dc)?.ordered_image_mode).toBeFalsy();
      expect(sn(dc).canUndo).toBe(false);
    },
  );

  test("drops an in-flight refresh result after a conflict", async () => {
    const conflict = gate<NodeDraft>();
    let saves = 0;
    const { hd, dc } = setup({
      load: async () => (conflict.enter(), conflict.wait),
      save: async (_id, _req, defaultSave) =>
        ++saves === 1 ? defaultSave() : failWith("draft revision conflict"),
    });
    rec(dc, dur("10"));
    await dc.flush();
    const { rf, undo } = await blockRefresh(hd, dc);
    edit(dc, { prompt: "触发冲突" });
    await conflict.started;
    let settled = false;
    void undo.then(() => (settled = true));
    rf.release({ ...hd.refreshes[0]!, ordered_image_mode: true });
    await Promise.resolve();
    expect(settled).toBe(false);
    conflict.resolve(dr(9, "服务端最新提示词"));
    await expect(undo).resolves.toEqual(uNo);
    expect(ef(dc)).toMatchObject({ revision: 9, prompt: "服务端最新提示词", params: {} });
    expect(ef(dc)?.ordered_image_mode).toBeFalsy();
    expect(sn(dc).canUndo).toBe(false);
  });

  test.each(["flush", "retry"] as const)(
    "%s waits for an in-flight undo refresh before saving",
    async (op) => {
      const refreshView = async (_id: string, recDraft: NodeDraft) => ({
        ...recDraft,
        ordered_image_mode: true,
      });
      const inst = setup(
        op === "retry"
          ? { initialDraft: { ...dur("5"), params: {} }, refreshView }
          : { refreshView },
      );
      if (op === "retry") inst.hd.failNextSave(new Error("首次保存失败"));
      rec(inst.dc, dur("10"));
      if (op === "retry") await inst.hd.waitFor(() => Boolean(sn(inst.dc).failedSave));
      else await inst.dc.flush();
      const savesBefore = inst.hd.saves.length;
      const { rf, undo } = await blockRefresh(inst.hd, inst.dc);
      let settled = false;
      const waiting = (op === "flush" ? inst.dc.flush() : inst.dc.retry()).then(
        () => (settled = true),
      );
      await tick();
      expect([settled, inst.hd.saves.length]).toEqual([false, savesBefore]);
      rf.release({ ...inst.hd.refreshes[0]!, ordered_image_mode: true });
      await expect(undo).resolves.toEqual(uOk);
      await waiting;
      expect(inst.hd.saves).toHaveLength(savesBefore + 1);
      if (op === "retry")
        expect(inst.hd.saves[1]).toMatchObject({
          expected_revision: 1,
          prompt: "初始提示词",
          params: {},
          ordered_image_mode: true,
        });
      else expect(ef(inst.dc)).toMatchObject({ params: {}, ordered_image_mode: true });
    },
  );

  test("recomputes a stale refresh after the server sequence advances", async () => {
    const { hd, dc } = setup({
      initialDraft: { references: [nr("source-a", "old-a"), ir("old-image")] },
      refreshView: async (_id, recDraft) => ({ ...recDraft, errors: ["最新刷新"] }),
    });
    rec(dc, { references: [nr("source-a", "old-a"), ir("new-image")] }, true);
    await dc.flush();
    const { rf, undo } = await blockRefresh(hd, dc);
    edit(dc, { references: [nr("source-a", "server-new-a"), ir("new-image")] }, true);
    (dc as unknown as { serverApplySeq: number }).serverApplySeq += 1;
    rf.release({ ...hd.refreshes[0]!, errors: ["过期刷新"] });
    await expect(undo).resolves.toEqual(uOk);
    await dc.flush();
    expect(hd.refreshes).toHaveLength(2);
    expect(hd.refreshes[1]!.references).toEqual([nr("source-a", "server-new-a"), ir("old-image")]);
    expect(ef(dc)?.references).toEqual([nr("source-a", "server-new-a"), ir("old-image")]);
    expect(ef(dc)?.errors).toEqual(["最新刷新"]);
  });

  test("retry waits for two queued undos during failedSave and cancels queued second undo on reset", async () => {
    const rt = await failOnce(dur("5"), dur("8"), true);
    rec(rt.dc, dur("10"));
    rt.hd.saves.length = 0;
    const { rf: rRf, undo: ru1 } = await blockRefresh(rt.hd, rt.dc);
    const ru2 = rt.dc.undoDockEdit();
    const retrying = rt.dc.retry();
    await tick();
    expect(rt.hd.saves).toHaveLength(0);
    rRf.release();
    await expect(ru1).resolves.toEqual(uOk);
    await expect(ru2).resolves.toEqual(uOk);
    await retrying;
    expect(rt.hd.saves).toHaveLength(1);
    expect(rt.hd.saves[0]).toMatchObject({ expected_revision: 1, ...dur("5") });
    expect(sn(rt.dc).canUndo).toBe(false);

    const resetDraft = dr(7, "重置提示词", dur("7"));
    const rst = setup({ initialDraft: dur("5"), load: async () => resetDraft });
    rec(rst.dc, dur("8"));
    rec(rst.dc, dur("10"));
    await rst.dc.flush();
    const { rf, undo: u1 } = await blockRefresh(rst.hd, rst.dc);
    const u2 = rst.dc.undoDockEdit();
    rst.dc.reset(resetDraft);
    rec(rst.dc, dur("15"));
    rf.release();
    await expect(u1).resolves.toEqual(uNo);
    await expect(u2).resolves.toEqual(uNo);
    await rst.dc.flush();
    expect([rst.hd.refreshes.length, ef(rst.dc)?.params, sn(rst.dc).canUndo]).toEqual([
      1,
      { duration: "15" },
      true,
    ]);
  });

  test("serializes version undos, server apply, and queued edit in trigger order", async () => {
    const { hd, dc } = setup();
    await applyVer(dc, "版本一提示词");
    await applyVer(dc, "版本二提示词");
    const server = gate();
    const serverCall = dc.applyServerDraft(
      async (rev, base) => (
        server.enter(),
        await server.wait,
        { ...base, prompt: "服务端先行", revision: rev + 1, expected_revision: rev + 1 }
      ),
    );
    const u1 = dc.undoDockEdit();
    const u2 = dc.undoDockEdit();
    const tail = dc.applyServerDraft(async (rev, base) => ({
      ...base,
      prompt: "服务端尾部",
      revision: rev + 1,
      expected_revision: rev + 1,
    }));
    await server.started;
    server.resolve();
    await serverCall;
    await expect(u1).resolves.toEqual(uOk);
    await expect(u2).resolves.toEqual(uOk);
    await tail;
    expect([hd.saves.map((req) => req.prompt), ef(dc)?.prompt]).toEqual([
      ["版本一提示词", "初始提示词"],
      "服务端尾部",
    ]);

    const ord = setup({ initialDraft: dur("5") });
    await ord.dc.enqueueDraftEdit(async (base) => ({ ...base, ...dur("10") }));
    await ord.dc.enqueueDraftEdit(async (base) => ({ ...base, ...dur("20") }));
    await ord.dc.flush();
    const { rf, undo: ou1 } = await blockRefresh(ord.hd, ord.dc);
    const ou2 = ord.dc.undoDockEdit();
    const editC = ord.dc.enqueueDraftEdit(async (base) => ({ ...base, ...dur("30") }));
    rf.release();
    await expect(ou1).resolves.toEqual(uOk);
    await expect(ou2).resolves.toEqual(uOk);
    await editC;
    await ord.dc.flush();
    expect([ef(ord.dc)?.params, sn(ord.dc).confirmedDraft?.params, sn(ord.dc).canUndo]).toEqual([
      { duration: "30" },
      { duration: "30" },
      true,
    ]);
  });

  test("failedSave before queued version undo retries internally and flush waits for version undo save", async () => {
    const rt = setup();
    await applyVer(rt.dc, "版本提示词");
    rt.hd.failNextSave(new Error("暂时保存失败"));
    edit(rt.dc, { prompt: "待重试提示词" });
    await rt.hd.waitFor(() => Boolean(sn(rt.dc).failedSave));
    rt.hd.saves.length = 0;
    await expect(rt.dc.undoDockEdit()).resolves.toEqual(uOk);
    expect([rt.hd.saves.map((req) => req.prompt), ef(rt.dc)?.prompt, sn(rt.dc).canUndo]).toEqual([
      ["待重试提示词", "初始提示词"],
      "初始提示词",
      false,
    ]);

    const fl = setup();
    await applyVer(fl.dc, "版本提示词");
    const undoSave = fl.hd.blockNextSave();
    const undoing = fl.dc.undoDockEdit();
    let flushed = false;
    const flushing = fl.dc.flush().then(() => (flushed = true));
    await undoSave.started;
    await tick();
    expect(flushed).toBe(false);
    undoSave.release();
    await flushing;
    expect(flushed).toBe(true);
    await expect(undoing).resolves.toEqual(uOk);
    expect(ef(fl.dc)?.prompt).toBe("初始提示词");
  });

  test("reset while version undo waits on local save or undo save ignores stale response and auto-drains", async () => {
    const resetDraft = dr(8, "重置后提示词");
    const waitH = setup({ load: async () => resetDraft });
    await applyVer(waitH.dc, "版本提示词");
    const localSave = waitH.hd.blockNextSave();
    edit(waitH.dc, { prompt: "等待中的本地修改" });
    await localSave.started;
    const undoing = waitH.dc.undoDockEdit();
    waitH.dc.reset(resetDraft);
    localSave.release();
    await expect(undoing).resolves.toEqual(uNo);
    expect(waitH.hd.saves.map((req) => [req.expected_revision, req.prompt])).toEqual([
      [2, "等待中的本地修改"],
    ]);
    expect(ef(waitH.dc)).toMatchObject({ revision: 8, prompt: "重置后提示词" });

    const flightReset = dr(9, "重置后提示词");
    const flightH = setup({ load: async () => flightReset });
    await applyVer(flightH.dc, "版本提示词");
    const undoSave = flightH.hd.blockNextSave();
    const flightUndo = flightH.dc.undoDockEdit();
    await undoSave.started;
    flightH.dc.reset(flightReset);
    edit(flightH.dc, { prompt: "重置后新输入" });
    undoSave.release();
    await expect(flightUndo).resolves.toEqual(uNo);
    await flightH.hd.waitFor(() => !sn(flightH.dc).saving && sn(flightH.dc).pendingCount === 0);
    expect(flightH.hd.saves.map((req) => req.prompt)).toEqual(["初始提示词", "重置后新输入"]);
    expect(sn(flightH.dc).confirmedDraft).toMatchObject({ revision: 10, prompt: "重置后新输入" });
  });

  test.each([false, true])(
    "reset while version undo conflict load is in flight ignores stale load (rejectLoad=%p)",
    async (failLoad) => {
      const resetDraft = dr(9, "重置后提示词");
      const loadGate = gate<NodeDraft>();
      const { dc } = setup({
        load: async () => (loadGate.enter(), loadGate.wait),
        save: async () => failWith("draft revision conflict: expected 2, got 5"),
      });
      await applyVer(dc, "版本提示词");
      const undoing = dc.undoDockEdit();
      await loadGate.started;
      dc.reset(resetDraft);
      if (failLoad) loadGate.reject(new Error("冲突读取失败"));
      else loadGate.resolve(dr(5, "冲突读取旧草稿"));
      await expect(undoing).resolves.toEqual(uNo);
      expect(sn(dc).confirmedDraft).toMatchObject({ revision: 9, prompt: "重置后提示词" });
      expect(sn(dc).pendingDraft).toMatchObject({ revision: 9, prompt: "重置后提示词" });
      expect([sn(dc).failedSave, sn(dc).conflictNotice]).toEqual([undefined, ""]);
    },
  );

  test("failed version undo write blocks flush and recovers, while concurrent prompt preserves reverted config", async () => {
    const fl = setup();
    await applyVer(fl.dc, "版本 A");
    fl.hd.failNextSave(new Error("disk full"));
    const undo = fl.dc.undoDockEdit();
    const flushed = msg(fl.dc.flush());
    await expect(undo).resolves.toEqual({ undone: false, error: "disk full" });
    await expect(flushed).resolves.toBe("disk full");
    expect([sn(fl.dc).canUndo, ef(fl.dc)?.prompt]).toEqual([true, "版本 A"]);
    await expect(fl.dc.undoDockEdit()).resolves.toEqual(uOk);
    await expect(fl.dc.flush()).resolves.toBeUndefined();

    const pr = setup({ initialDraft: { params: { aspect: "initial" } } });
    await pr.dc.applyVersionConfig(async () => ({
      draft: dr(2, "版本 A", { params: { aspect: "version" } }),
      notice: "",
    }));
    const undoSave = pr.hd.blockNextSave();
    const prUndo = pr.dc.undoDockEdit();
    await undoSave.started;
    edit(pr.dc, { prompt: "撤销中输入的提示词" });
    const prFlush = pr.dc.flush();
    undoSave.release();
    await expect(prUndo).resolves.toEqual(uOk);
    await prFlush;
    expect(pr.hd.getServerDraft()).toMatchObject({
      prompt: "撤销中输入的提示词",
      params: { aspect: "initial" },
    });
  });

  test("later version apply keeps queued coupled undo and conflict readback keeps fresh revision for prompt", async () => {
    const laterH = setup();
    await applyVer(laterH.dc, "版本 A", { coupledToken: "token-a" });
    const undo = laterH.dc.tryUndoCoupledApply("token-a");
    const later = applyVer(laterH.dc, "版本 B");
    await expect(undo).resolves.toEqual(rOk);
    await later;
    expect(ef(laterH.dc)?.prompt).toBe("版本 B");

    const loadGate = gate<NodeDraft>();
    const { hd, dc } = setup({
      load: async () => (loadGate.enter(), loadGate.wait),
      save: async (_id, req, defaultSave) =>
        req.expected_revision === 2
          ? failWith("draft revision conflict: expected 2, got 10")
          : defaultSave(),
    });
    await applyVer(dc, "版本 A");
    const undoing = dc.undoDockEdit();
    await loadGate.started;
    edit(dc, { prompt: "读回期间输入" });
    expect(hd.saves.map((req) => req.expected_revision)).toEqual([2]);
    loadGate.resolve(dr(10, "最新保存版本"));
    await undoing;
    await dc.flush();
    expect(hd.saves.map((req) => req.expected_revision)).toEqual([2, 10]);
    expect(ef(dc)).toMatchObject({ revision: 11, prompt: "读回期间输入" });
  });

  test("reset during conflict upload cleanup ignores stale notice and synchronous reset skips drain", async () => {
    const clean = gate();
    const cleanH = setup({
      nodeID: "node-a",
      load: async () => dr(10, "服务端版本"),
      save: async () => failWith("draft revision conflict: expected 1, got 10"),
      deleteAsset: async () => (clean.enter(), clean.wait),
    });
    await cleanH.dc.commitUploadedAsset(
      cleanH.dc.beginUpload("image"),
      makeAsset({ id: "asset-1" }),
      (base) => ({ ...base, references: [ir("asset-1")] }),
    );
    await clean.started;
    cleanH.dc.reset(dr(11, "已重置"));
    const refreshAfterReset = sn(cleanH.dc).refreshEpoch;
    const settled = cleanH.hd.waitFor(() => !sn(cleanH.dc).saving);
    clean.resolve();
    await settled;
    expect([sn(cleanH.dc).conflictNotice, sn(cleanH.dc).refreshEpoch]).toEqual([
      "",
      refreshAfterReset,
    ]);

    const syncH = setup();
    let versionExecuteCalls = 0;
    const unsub1 = syncH.dc.subscribe(() => {
      if (sn(syncH.dc).saveAttempts === 1) {
        unsub1();
        syncH.dc.reset(dr(10, "同步重置"));
      }
    });
    await syncH.dc
      .applyVersionConfig(
        async () => ((versionExecuteCalls += 1), { draft: dr(2, "版本 A"), notice: "" }),
      )
      .catch(() => {});
    expect(versionExecuteCalls).toBe(0);
    const unsub2 = syncH.dc.subscribe(() => {
      if (sn(syncH.dc).saveAttempts === 2) {
        unsub2();
        syncH.dc.reset(dr(12, "派发前重置"));
      }
    });
    syncH.dc.editDraft({ ...dr(10, "同步重置"), prompt: "取消保存" });
    await syncH.dc.flush();
    expect(syncH.hd.saves).toEqual([]);
    expect(ef(syncH.dc)).toMatchObject({ revision: 12, prompt: "派发前重置" });
  });

  test.each([false, true])(
    "version apply conflict readback respects reset and auto-drains (rejectLoad=%p)",
    async (rejectLoad) => {
      const readback = gate<NodeDraft>();
      const { hd, dc } = setup({ load: async () => (readback.enter(), readback.wait) });
      const apply = dc
        .applyVersionConfig(async () => failWith("draft revision conflict: expected 1, got 10"))
        .catch((cause) => cause);
      await readback.started;
      const resetDraft = dr(11, "已重置");
      dc.reset(resetDraft);
      dc.editDraft({ ...resetDraft, prompt: "重置后输入" });
      if (rejectLoad) readback.reject(new Error("load failed"));
      else readback.resolve(dr(10, "旧服务端草稿"));
      await apply;
      await hd.waitFor(() => !sn(dc).saving && sn(dc).pendingCount === 0);
      expect(ef(dc)).toMatchObject({ revision: 12, prompt: "重置后输入" });
      expect([sn(dc).conflictNotice, hd.saves.map((req) => req.expected_revision)]).toEqual([
        "",
        [11],
      ]);
    },
  );

  test("failed version undo and coupled undo block flush, while concurrent wire preserves reverted assets", async () => {
    const { hd, dc } = setup({ initialDraft: { params: { size: "original" } } });
    await dc.applyVersionConfig(async () => ({
      draft: dr(2, "版本 A", { params: { size: "version" } }),
      notice: "",
    }));
    const undoSave = hd.blockNextSave();
    const promptSave = hd.blockNextSave();
    const undo = dc.undoDockEdit();
    await undoSave.started;
    edit(dc, { prompt: "撤销期间输入" });
    undoSave.fail(new Error("undo save failed"));
    await expect(undo).resolves.toEqual({ undone: false, error: "undo save failed" });
    const saved = hd.waitFor(() => !sn(dc).saving);
    promptSave.release();
    await saved;
    expect(ef(dc)).toMatchObject({ prompt: "撤销期间输入", params: { size: "version" } });
    expect(sn(dc).canUndo).toBe(true);
    await expect(dc.flush()).rejects.toThrow("undo save failed");

    const cpl = setup();
    await applyVer(cpl.dc, "版本 A", { coupledToken: "coupled-fail" });
    cpl.hd.failNextSave(new Error("undo save failed"));
    const cplUndo = cpl.dc.tryUndoCoupledApply("coupled-fail");
    const cplFlush = msg(cpl.dc.flush());
    await expect(cplUndo).resolves.toEqual({
      reverted: false,
      skippedDueToIndependentEdit: false,
      error: "undo save failed",
    });
    await expect(cplFlush).resolves.toBe("undo save failed");

    const wireH = setup({ initialDraft: { references: [ir("original-ref")] } });
    await applyVer(wireH.dc, "版本 A", { references: [ir("version-ref")] });
    const wireSave = wireH.hd.blockNextSave();
    const wireUndo = wireH.dc.undoDockEdit();
    await wireSave.started;
    edit(
      wireH.dc,
      {
        prompt: "并发连线输入",
        references: [...ef(wireH.dc)!.references, nr("added-node", "added-asset")],
      },
      true,
    );
    wireSave.release();
    await expect(wireUndo).resolves.toEqual(uOk);
    await wireH.dc.flush();
    expect(ef(wireH.dc)?.prompt).toBe("并发连线输入");
    expect(ef(wireH.dc)?.references.map((slot) => slot.asset_id)).toEqual([
      "original-ref",
      "added-asset",
    ]);
  });

  test("retry queued before reset and discard cleanup do not leak across reset", async () => {
    const { hd, dc } = await failOnce({ prompt: "旧草稿" }, { prompt: "旧失败草稿" });
    const plan = gate();
    const editing = dc.enqueueDraftEdit(async (base) => (plan.enter(), await plan.wait, base));
    await plan.started;
    const retrying = msg(dc.retry());
    const replacement = dr(10, "新草稿");
    hd.failNextSave(new Error("save failed"));
    dc.reset(replacement);
    dc.editDraft({ ...replacement, prompt: "重置后失败草稿" });
    await hd.waitFor(() => Boolean(sn(dc).failedSave) && !sn(dc).saving);
    plan.resolve();
    await expect(editing).resolves.toBeUndefined();
    expect(await retrying).toBe("ok");
    expect(hd.saves.map((req) => req.expected_revision)).toEqual([1, 10]);

    const del = gate();
    const cleanH = setup({
      nodeID: "node-discard",
      deleteAsset: async () => (del.enter(), del.wait),
    });
    cleanH.hd.failNextSave(new Error("save failed"));
    await cleanH.dc.commitUploadedAsset(
      cleanH.dc.beginUpload("image"),
      makeAsset({ id: "pending-asset" }),
      (base) => ({ ...base, references: [ir("pending-asset")] }),
    );
    await cleanH.hd.waitFor(() => Boolean(sn(cleanH.dc).failedSave) && !sn(cleanH.dc).saving);
    const discarding = cleanH.dc.discard();
    await del.started;
    cleanH.dc.reset(dr(10, "新草稿"));
    const refreshAfterReset = sn(cleanH.dc).refreshEpoch;
    del.resolve();
    await discarding;
    expect(sn(cleanH.dc).refreshEpoch).toBe(refreshAfterReset);
  });

  test.each([
    ["coupled", "retry"],
    ["coupled", "discard"],
    ["dock", "retry"],
  ] as const)(
    "failed %s version undo exposes failedUndoError and recovers via %s",
    async (mode, action) => {
      const { hd, dc } = setup();
      await applyVer(dc, "版本 A", mode === "coupled" ? { coupledToken: "tok" } : {});
      hd.failNextSave(new Error("undo failed"));
      if (mode === "coupled")
        await expect(dc.tryUndoCoupledApply("tok")).resolves.toEqual({
          reverted: false,
          skippedDueToIndependentEdit: false,
          error: "undo failed",
        });
      else
        await expect(dc.undoDockEdit()).resolves.toEqual({ undone: false, error: "undo failed" });
      expect(sn(dc).failedUndoError).toBe("undo failed");
      await expect(dc.flush()).rejects.toThrow("undo failed");
      if (action === "retry") await dc.retry();
      else await dc.discard();
      expect([ef(dc)?.prompt, sn(dc).failedUndoError, sn(dc).canUndo]).toEqual([
        action === "retry" ? "初始提示词" : "版本 A",
        undefined,
        false,
      ]);
      await expect(dc.flush()).resolves.toBeUndefined();
    },
  );

  test.each([false, true])(
    "conflict readback preserves server additions and concurrent wires (preConflictRefs=%p)",
    async (preRefs) => {
      const loadGate = gate<NodeDraft>();
      const { hd, dc } = setup({
        initialDraft: { prompt: "旧本地提示词", references: [nr("node-a", "asset-a")] },
        load: async () => (loadGate.enter(), loadGate.wait),
        save: async (_id, req, defaultSave) =>
          req.expected_revision === 1
            ? failWith("draft revision conflict: expected 1, got 5")
            : defaultSave(),
      });
      edit(
        dc,
        {
          prompt: "触发冲突前提示词",
          references: preRefs
            ? [...hd.initial.references, nr("node-pre", "asset-pre")]
            : hd.initial.references,
        },
        preRefs,
      );
      await loadGate.started;
      edit(dc, { references: [...ef(dc)!.references, nr("node-c", "asset-c")] }, true);
      loadGate.resolve(dr(5, "服务端新提示词", { references: [nr("node-b", "asset-b")] }));
      await hd.waitFor(() => !sn(dc).saving && sn(dc).confirmedDraft?.revision === 6);
      const postSaves = hd.saves.filter((req) => req.expected_revision !== 1);
      expect([postSaves.length, postSaves[0]?.prompt, ef(dc)?.prompt]).toEqual([
        1,
        "服务端新提示词",
        "服务端新提示词",
      ]);
      expect(ef(dc)?.references.map((slot) => slot.source_node_id)).toEqual(["node-b", "node-c"]);
    },
  );

  test.each(["retry", "flush", "directFlush"] as const)(
    "%s propagates conflict readback errors",
    async (entry) => {
      const { hd, dc } = setup({ load: async () => failWith("readback db error") });
      if (entry !== "directFlush") {
        hd.failNextSave(new Error("首次保存失败"));
        edit(dc, { prompt: "等待重试" });
        await hd.waitFor(() => Boolean(sn(dc).failedSave) && !sn(dc).saving);
        hd.failNextSave(new Error("draft revision conflict"));
        await expect(entry === "retry" ? dc.retry() : dc.flush()).rejects.toThrow(
          "draft revision conflict: readback db error",
        );
      } else {
        hd.failNextSave(new Error("draft revision conflict"));
        edit(dc, { prompt: "直接冲突" });
        await expect(dc.flush()).rejects.toThrow("draft revision conflict: readback db error");
      }
      expect(sn(dc).failedSave?.error).toBe("draft revision conflict: readback db error");
    },
  );

  test("in-flight retry interrupted by reset does not throw post-reset save error", async () => {
    const { hd, dc } = await failOnce({ prompt: "旧草稿" }, { prompt: "旧修改" });
    const retrySave = hd.blockNextSave();
    const retrying = msg(dc.retry());
    await retrySave.started;
    const replacement = dr(10, "新草稿");
    hd.failNextSave(new Error("新草稿保存失败"));
    dc.reset(replacement);
    dc.editDraft({ ...replacement, prompt: "新修改" });
    retrySave.release();
    await hd.waitFor(() => Boolean(sn(dc).failedSave) && !sn(dc).saving);
    expect([await retrying, sn(dc).failedSave?.error]).toEqual(["ok", "新草稿保存失败"]);
  });

  test("queued flush, applyServerDraft, undoDockEdit, and coupled undo propagate prior failures", async () => {
    const refH = setup({ initialDraft: dur("5") });
    rec(refH.dc, dur("10"));
    await refH.dc.flush();
    const { rf, undo: undoing } = await blockRefresh(refH.hd, refH.dc);
    let serverCalls = 0;
    const flushing = msg(refH.dc.flush());
    const applying = msg(
      refH.dc.applyServerDraft(async () => ((serverCalls += 1), dr(3, "不应写入"))),
    );
    rf.fail(new Error("刷新视图失败"));
    await expect(undoing).resolves.toEqual({ undone: false, error: "刷新视图失败" });
    expect([
      await flushing,
      await applying,
      serverCalls,
      ef(refH.dc)?.params.duration,
      sn(refH.dc).canUndo,
    ]).toEqual(["刷新视图失败", "刷新视图失败", 0, "10", true]);

    for (const mode of ["dock", "coupled"] as const) {
      const inst = setup(mode === "dock" ? { initialDraft: dur("5") } : undefined);
      if (mode === "dock") {
        rec(inst.dc, dur("10"));
        await inst.dc.flush();
      } else {
        await applyVer(inst.dc, "版本 A", { coupledToken: "tok" });
      }
      inst.hd.saves.length = 0;
      const plan = gate<NodeDraft>();
      const ed = msg(inst.dc.enqueueDraftEdit(async () => (plan.enter(), plan.wait)));
      await plan.started;
      const rev = msg(
        mode === "dock" ? inst.dc.undoDockEdit() : inst.dc.tryUndoCoupledApply("tok"),
      );
      plan.reject(new Error("推演失败"));
      expect(await Promise.all([ed, rev])).toEqual(["推演失败", "推演失败"]);
      expect([inst.hd.refreshes.length, inst.hd.saves.length]).toEqual([0, 0]);
      if (mode === "dock") {
        expect(ef(inst.dc)?.params.duration).toBe("10");
        await expect(inst.dc.undoDockEdit()).resolves.toEqual(uOk);
        await inst.dc.flush();
        expect(ef(inst.dc)?.params.duration).toBe("5");
      } else {
        expect(ef(inst.dc)?.prompt).toBe("版本 A");
        await expect(inst.dc.tryUndoCoupledApply("tok")).resolves.toEqual(rOk);
        expect(ef(inst.dc)?.prompt).toBe("初始提示词");
      }
    }
  });

  test("preserves getSnapshot reference stability when coupled undo skips or server undo clears no prior failure", async () => {
    const skipped = setup();
    await applyVer(skipped.dc, "applied", { coupledToken: "tok" });
    edit(skipped.dc, { prompt: "local edit" });
    await skipped.dc.flush();
    const beforeSkip = skipped.dc.getSnapshot();
    await expect(skipped.dc.tryUndoCoupledApply("tok")).resolves.toEqual(rSkip);
    expect(skipped.dc.getSnapshot()).toBe(beforeSkip);

    const server = setup({ initialDraft: { prompt: "initial" } });
    await applyVer(server.dc, "applied");
    const pendingSave = server.hd.blockNextSave();
    edit(server.dc, { prompt: "pending" });
    const undoing = server.dc.undoDockEdit();
    const snapWhileWaiting = server.dc.getSnapshot();
    // 等待一轮宏任务使队列推进到 performServerUndo 并在 flushLocal 上等待 activeDrain，期间无状态变化不得使快照失效
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([server.dc.getSnapshot().version, server.dc.getSnapshot() === snapWhileWaiting]).toEqual(
      [snapWhileWaiting.version, true],
    );
    pendingSave.release();
    await expect(undoing).resolves.toEqual(uOk);
    expect(ef(server.dc)?.prompt).toBe("initial");
  });
});
