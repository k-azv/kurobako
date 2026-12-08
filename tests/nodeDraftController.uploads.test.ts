import { describe, expect, test } from "bun:test";
import type { DraftReferenceAdmission, NodeDraft } from "@/mygo";
import { createDraftHarness, type DraftHarnessOptions } from "./helpers/draftController";
import { independentReferenceSlot as ir, makeAsset, makeDraft } from "./helpers/factories";

type DC = ReturnType<typeof createDraftHarness>["controller"];
const dr = (rev: number, prompt = "初始提示词", extra: Partial<NodeDraft> = {}) =>
  makeDraft({ revision: rev, prompt, ...extra });
const setup = (opts?: DraftHarnessOptions) => {
  const hd = createDraftHarness(opts);
  return { hd, dc: hd.controller };
};
const gate = () => {
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  return {
    started: started.promise,
    enter: started.resolve,
    wait: done.promise,
    resolve: done.resolve,
  };
};
const edit = (dc: DC, patch: Partial<NodeDraft>) =>
  dc.editDraft({ ...dc.effectiveDraft()!, ...patch });
const rec = (dc: DC, patch: Partial<NodeDraft>) =>
  dc.recordLocalEdit(dc.effectiveDraft()!, { ...dc.effectiveDraft()!, ...patch });
const sn = (dc: DC) => dc.snapshot;
const ef = (dc: DC) => dc.effectiveDraft();
function failWith(message: string): never {
  throw new Error(message);
}

describe("NodeDraftController uploads & failed saves", () => {
  test.each([
    ["build throws", true, "图片参考数量已达上限"],
    ["node is no longer live", false, "节点已删除"],
  ] as const)("releases reservation and deletes asset when %s", async (_l, live, expectedError) => {
    const { hd, dc } = setup({ isLive: () => live });
    const token = dc.beginUpload("image");
    expect(dc.reservedKinds()).toEqual({ image: 1 });
    const asset = makeAsset({ id: live ? "failed-build" : "deleted-node" });
    await expect(
      dc.commitUploadedAsset(token, asset, (base) => {
        if (live) throw new Error(expectedError);
        return { ...base, references: [...base.references, ir(asset.id, "first_frame")] };
      }),
    ).rejects.toThrow(expectedError);
    expect(dc.reservedKinds()).toEqual({});
    expect(hd.deletedAssets).toEqual([asset.id]);
    expect(hd.saves).toHaveLength(0);
    expect(sn(dc).canUndo).toBe(false);
    expect(sn(dc).pendingDraft?.references).toEqual([]);
  });

  test("keeps the latest prompt and holds reservation while upload plan is in flight", async () => {
    const adm: DraftReferenceAdmission = {
      ready: true,
      kinds: {
        image: {
          accepted: true,
          used: 1,
          has_limit: true,
          limit: 2,
          role_available: true,
          default_role: "last_frame",
        },
      },
    };
    const pr = setup({ refreshView: async () => failWith("上传提交不应刷新只读视图") });
    const g1 = gate();
    const a1 = makeAsset({ id: "planned-asset" });
    const c1 = pr.dc.commitUploadedAsset(pr.dc.beginUpload("image"), a1, async (base) => {
      g1.enter();
      await g1.wait;
      return {
        ...base,
        references: [...base.references, ir(a1.id, "last_frame")],
        reference_admission: adm,
      };
    });
    await g1.started;
    edit(pr.dc, { prompt: "计划期间输入" });
    g1.resolve();
    await c1;
    expect(ef(pr.dc)).toMatchObject({ prompt: "计划期间输入", reference_admission: adm });
    expect(ef(pr.dc)?.references.map((slot) => slot.asset_id)).toEqual([a1.id]);

    const res = setup();
    const g2 = gate();
    let planReserved: Record<string, number> | undefined;
    let committed: { reserved: Record<string, number>; referenceCount: number } | undefined;
    const a2 = makeAsset({ id: "atomic-reservation" });
    const c2 = res.dc.commitUploadedAsset(
      res.dc.beginUpload("image"),
      a2,
      async (base, reserved) => {
        planReserved = reserved;
        g2.enter();
        await g2.wait;
        return { ...base, references: [...base.references, ir(a2.id)] };
      },
    );
    await g2.started;
    expect([planReserved, res.dc.reservedKinds(), sn(res.dc).pendingDraft?.references]).toEqual([
      {},
      { image: 1 },
      [],
    ]);
    const tok2 = res.dc.beginUpload("image");
    expect(res.dc.reservedKinds()).toEqual({ image: 2 });
    const unsub = res.dc.subscribe(() => {
      const pending = sn(res.dc).pendingDraft;
      if (pending?.references.some((slot) => slot.asset_id === a2.id))
        committed ??= {
          reserved: res.dc.reservedKinds(),
          referenceCount: pending.references.length,
        };
    });
    g2.resolve();
    await c2;
    unsub();
    expect(committed).toEqual({ reserved: { image: 1 }, referenceCount: 1 });
    res.dc.cancelUpload(tok2);
    expect(res.dc.reservedKinds()).toEqual({});
  });

  test("deletes the uploaded asset when an async upload plan rejects or reset lands mid-plan", async () => {
    const rej = setup();
    const rejG = gate();
    const rejA = makeAsset({ id: "plan-rejected" });
    const rejCall = rej.dc.commitUploadedAsset(
      rej.dc.beginUpload("image"),
      rejA,
      async () => (rejG.enter(), await rejG.wait, failWith("图片参考数量已达上限")),
    );
    await rejG.started;
    expect(rej.dc.reservedKinds()).toEqual({ image: 1 });
    rejG.resolve();
    await expect(rejCall).rejects.toThrow("图片参考数量已达上限");
    expect([
      rej.dc.reservedKinds(),
      rej.hd.deletedAssets,
      sn(rej.dc).canUndo,
      sn(rej.dc).pendingDraft?.references,
    ]).toEqual([{}, [rejA.id], false, []]);

    const rst = setup({ load: async () => dr(6, "重置提示词") });
    const rstG = gate();
    const rstA = makeAsset({ id: "reset-during-plan" });
    const rstCall = rst.dc.commitUploadedAsset(
      rst.dc.beginUpload("image"),
      rstA,
      async (base) => (
        rstG.enter(),
        await rstG.wait,
        { ...base, references: [...base.references, ir(rstA.id)] }
      ),
    );
    await rstG.started;
    rst.dc.reset(dr(6, "重置提示词"));
    expect(rst.dc.reservedKinds()).toEqual({});
    rstG.resolve();
    await expect(rstCall).rejects.toThrow("节点草稿已重置");
    expect([rst.hd.deletedAssets, ef(rst.dc)?.prompt]).toEqual([[rstA.id], "重置提示词"]);
  });

  test("authorizes uploads after queued edits, rejects post-reset auth/commit, and enforces concurrent slot quota", async () => {
    const { dc } = setup();
    const editGate = gate();
    const editing = dc.enqueueDraftEdit(
      async (base) => (
        editGate.enter(),
        await editGate.wait,
        { ...base, input_mode: "first-last-frame" }
      ),
    );
    await editGate.started;
    const token = dc.beginUpload("image");
    let assessedMode = "";
    const authCall = dc.authorizeUpload(
      token,
      async (base) => ((assessedMode = base.input_mode), { allowed: true }),
    );
    await Promise.resolve();
    expect(assessedMode).toBe("");
    editGate.resolve();
    await editing;
    await authCall;
    expect([assessedMode, dc.reservedKinds()]).toEqual(["first-last-frame", { image: 1 }]);

    const auth = setup();
    const assess = gate();
    const authRes = auth.dc.authorizeUpload(
      auth.dc.beginUpload("image"),
      async () => (assess.enter(), await assess.wait, { allowed: true }),
    );
    await assess.started;
    expect(auth.dc.reservedKinds()).toEqual({ image: 1 });
    auth.dc.reset(dr(2, "重置提示词"));
    expect(auth.dc.reservedKinds()).toEqual({});
    assess.resolve();
    await expect(authRes).rejects.toThrow("节点草稿已重置");
    expect(auth.dc.reservedKinds()).toEqual({});

    const cmt = setup();
    const commitTok = cmt.dc.beginUpload("image");
    const asset = makeAsset({ id: "reset-before-commit" });
    cmt.dc.reset(dr(2, "重置提示词"));
    let planCalls = 0;
    const cmtCall = cmt.dc.commitUploadedAsset(
      commitTok,
      asset,
      (base) => ((planCalls += 1), { ...base, references: [...base.references, ir(asset.id)] }),
    );
    await expect(cmtCall).rejects.toThrow("节点草稿已重置");
    expect([planCalls, cmt.hd.deletedAssets, ef(cmt.dc)?.references]).toEqual([0, [asset.id], []]);

    const quota = setup();
    const t1 = quota.dc.beginUpload("image");
    const t2 = quota.dc.beginUpload("image");
    let secondReserved: Record<string, number> | undefined;
    const qCall = quota.dc.authorizeUpload(
      t2,
      async (_base, reserved) => (
        (secondReserved = reserved),
        { allowed: (reserved.image ?? 0) === 0, reason: "该输入模式最多支持 1 个图片参考" }
      ),
    );
    await expect(qCall).rejects.toThrow("该输入模式最多支持 1 个图片参考");
    expect([secondReserved, quota.dc.reservedKinds()]).toEqual([{ image: 1 }, { image: 1 }]);
    quota.dc.cancelUpload(t1);
    expect(quota.dc.reservedKinds()).toEqual({});
  });

  test("merges an upload into failedSave, releases ownership on retry, and discards only unconfirmed uploads", async () => {
    const rt = setup();
    rt.hd.failNextSave(new Error("首次保存失败"));
    rec(rt.dc, { prompt: "失败草稿" });
    await rt.hd.waitFor(() => Boolean(sn(rt.dc).failedSave) && !sn(rt.dc).saving);
    expect(rt.hd.saves).toHaveLength(1);
    const a1 = makeAsset({ id: "retry-owned" });
    await rt.dc.commitUploadedAsset(rt.dc.beginUpload("image"), a1, (base) => ({
      ...base,
      references: [...base.references, ir(a1.id, "first_frame")],
    }));
    expect(rt.hd.saves).toHaveLength(1);
    expect(sn(rt.dc).failedSave?.draft).toMatchObject({
      prompt: "失败草稿",
      references: [ir(a1.id, "first_frame")],
    });
    await rt.dc.retry();
    expect(rt.hd.saves).toHaveLength(2);
    expect(rt.hd.saves[1]!.references).toEqual([ir(a1.id, "first_frame")]);
    expect(sn(rt.dc).failedSave).toBeUndefined();
    expect(sn(rt.dc).confirmedDraft?.references).toEqual([ir(a1.id, "first_frame")]);
    await rt.dc.discard();
    await new Promise((resolve) => setTimeout(resolve, 0));
    rt.dc.reset(ef(rt.dc)!);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rt.hd.deletedAssets).toEqual([]);

    const dis = setup({
      initialDraft: { references: [ir("confirmed-asset")] },
      save: async () => failWith("首次保存失败"),
    });
    rec(dis.dc, { prompt: "失败草稿" });
    await dis.hd.waitFor(() => Boolean(sn(dis.dc).failedSave) && !sn(dis.dc).saving);
    const a2 = makeAsset({ id: "discarded-upload" });
    await dis.dc.commitUploadedAsset(dis.dc.beginUpload("image"), a2, (base) => ({
      ...base,
      references: [...base.references, ir(a2.id, "last_frame")],
    }));
    expect(sn(dis.dc).failedSave?.draft.references).toEqual([
      ir("confirmed-asset"),
      ir(a2.id, "last_frame"),
    ]);
    await dis.dc.discard();
    expect([dis.hd.deletedAssets, ef(dis.dc)?.references, sn(dis.dc).pendingDraft?.prompt]).toEqual(
      [[a2.id], [ir("confirmed-asset")], "初始提示词"],
    );
  });

  test("retries once with original confirmation revision and paused edits, and clears uploads on conflict", async () => {
    const rt = setup({ initialDraft: { input_mode: "generate", params: { duration: "5" } } });
    rt.hd.failNextSave(new Error("首次保存失败"));
    rec(rt.dc, { params: { duration: "10" } });
    await rt.hd.waitFor(() => Boolean(sn(rt.dc).failedSave));
    rt.hd.saves.length = 0;

    rec(rt.dc, {
      input_mode: "first-last-frame",
      params: { duration: "10", aspect_ratio: "adaptive" },
    });
    rec(rt.dc, { params: { duration: "15", aspect_ratio: "adaptive" } });
    rec(rt.dc, { prompt: "失败期间编辑的完整提示词" });
    await rt.dc.retry();
    expect(rt.hd.saves).toHaveLength(1);
    const expected = {
      input_mode: "first-last-frame",
      params: { duration: "15", aspect_ratio: "adaptive" },
      prompt: "失败期间编辑的完整提示词",
    };
    expect(rt.hd.saves[0]).toMatchObject({ expected_revision: 1, ...expected });
    expect([sn(rt.dc).failedSave, sn(rt.dc).pendingCount]).toEqual([undefined, 0]);
    expect(sn(rt.dc).confirmedDraft).toMatchObject({ revision: 2, ...expected });

    const conf = setup({ load: async () => dr(7, "服务端最新提示词") });
    conf.hd.failNextSave(new Error("首次保存失败"));
    const asset = makeAsset({ id: "pending-upload" });
    await conf.dc.commitUploadedAsset(conf.dc.beginUpload("image"), asset, (base) => ({
      ...base,
      references: [...base.references, ir(asset.id, "first_frame")],
    }));
    await conf.hd.waitFor(() => Boolean(sn(conf.dc).failedSave));
    rec(conf.dc, {
      input_mode: "first-frame",
      params: { duration: "10" },
      prompt: "待冲突丢弃的本地编辑",
    });
    expect(sn(conf.dc).canUndo).toBe(true);
    conf.hd.failNextSave(new Error("draft revision conflict"));
    await expect(conf.dc.flush()).rejects.toThrow("检测到草稿版本冲突，已刷新为最新保存版本");
    expect(sn(conf.dc).canUndo).toBe(false);
    await expect(conf.dc.undoDockEdit()).resolves.toEqual({ undone: false });
    expect([conf.hd.deletedAssets, sn(conf.dc).failedSave]).toEqual([[asset.id], undefined]);
    expect(sn(conf.dc).pendingDraft).toMatchObject({
      revision: 7,
      prompt: "服务端最新提示词",
      references: [],
    });
  });

  test("tracks snapshot stability, failureError, and empty-message save failure via hasFailure", async () => {
    const { hd, dc } = setup({ load: async () => dr(5, "服务端初始") });
    const stableBefore = dc.getSnapshot();
    expect([dc.snapshot === stableBefore, dc.getSnapshot() === stableBefore]).toEqual([true, true]);
    expect(stableBefore).toMatchObject({ hasFailure: false, failureError: undefined });

    hd.failNextSave(new Error("保存失败"));
    edit(dc, { prompt: "本地编辑" });
    await hd.waitFor(() => sn(dc).hasFailure);
    const failedSaveSnap = dc.getSnapshot();
    expect([failedSaveSnap !== stableBefore, dc.getSnapshot() === failedSaveSnap]).toEqual([
      true,
      true,
    ]);
    expect(failedSaveSnap).toMatchObject({ hasFailure: true, failureError: "保存失败" });

    const discarding = dc.discard();
    expect(dc.getSnapshot()).not.toBe(failedSaveSnap);
    await discarding;
    expect(dc.getSnapshot()).toMatchObject({ hasFailure: false, failureError: undefined });
    expect(dc.getSnapshot()).toBe(dc.getSnapshot());

    await dc.applyVersionConfig(async () => ({ draft: dr(2, "应用版本"), notice: "已应用" }));
    hd.failNextSave(new Error("保存失败"));
    await expect(dc.undoDockEdit()).resolves.toEqual({ undone: false, error: "保存失败" });
    expect(dc.getSnapshot()).toMatchObject({
      hasFailure: true,
      failureError: "保存失败",
      failedUndoError: "保存失败",
    });
    await dc.retry();
    expect(dc.getSnapshot()).toMatchObject({
      hasFailure: false,
      failureError: undefined,
      failedUndoError: undefined,
    });

    let failEmpty = true;
    const emptyH = setup({
      save: async (_id, _req, defaultSave) => (failEmpty ? failWith("") : defaultSave()),
    });
    edit(emptyH.dc, { prompt: "空报错失败" });
    await emptyH.hd.waitFor(() => sn(emptyH.dc).hasFailure);
    expect(sn(emptyH.dc).failedSave).toEqual({
      draft: expect.objectContaining({ prompt: "空报错失败" }),
      error: "节点草稿保存失败",
    });
    expect(sn(emptyH.dc)).toMatchObject({ hasFailure: true, failureError: "节点草稿保存失败" });
    await expect(emptyH.dc.flush()).rejects.toThrow("节点草稿保存失败");
    failEmpty = false;
    await emptyH.dc.retry();
    expect(sn(emptyH.dc)).toMatchObject({ hasFailure: false, failureError: undefined });
  });
});
