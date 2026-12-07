import { afterEach, describe, expect, test } from "bun:test";
import type { Change, Viewport } from "@/mygo";
import {
  WorkspaceSaveCoordinator,
  type WorkspaceSaveSnapshot,
  sameViewport,
  syncWorkspaceProjectChange,
} from "@/features/workspace/workspaceSaveCoordinator";
import { waitFor } from "./helpers/dom";

const active: WorkspaceSaveCoordinator[] = [];
const vp = (px = 0, py = 0, zoom = 1): Viewport => ({ x: px, y: py, zoom });
const defer = () => Promise.withResolvers<void>();
const failWith = (msg: string) => async () => {
  throw new Error(msg);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const gate = (msg: string) => {
  let blocked = true;
  return {
    fn: async () => (blocked ? Promise.reject(new Error(msg)) : undefined),
    set: (val: boolean) => void (blocked = val),
  };
};

afterEach(() => {
  for (const co of active.splice(0)) co.dispose();
});

function harness(debounceMs = 1000) {
  const rec = {
    calls: [] as string[],
    renameArgs: [] as string[],
    renameTimes: [] as number[],
    viewportArgs: [] as Viewport[],
    extViewports: [] as Viewport[],
    extNames: [] as string[],
    backCalls: 0,
    hooks: { rename: async (_id: string, name: string) => ({ name }), flush: async () => {} },
  };
  const co = new WorkspaceSaveCoordinator({
    projectID: "project",
    initialName: "Project",
    initialViewport: vp(),
    debounceMs,
    renameProject: async (id, name) => (
      rec.calls.push("rename"),
      rec.renameArgs.push(name),
      rec.renameTimes.push(performance.now()),
      rec.hooks.rename(id, name)
    ),
    updateViewport: async (_id, val) => (
      rec.calls.push("viewport"),
      rec.viewportArgs.push(val),
      { viewport: val }
    ),
    flushCanvas: async () => (rec.calls.push("canvas"), await rec.hooks.flush()),
    onBack: () => (rec.calls.push("back"), void (rec.backCalls += 1)),
    onExternalViewport: (val) => (
      rec.calls.push("external-viewport"),
      rec.extViewports.push(val),
      void rec.extNames.push(co.getSnapshot().name)
    ),
    formatError: (cause) => (cause instanceof Error ? cause.message : "格式化失败"),
  });
  active.push(co);
  return Object.assign(rec, {
    co,
    snap: () => co.getSnapshot(),
    at: (part: Partial<WorkspaceSaveSnapshot>) => expect(co.getSnapshot()).toMatchObject(part),
  });
}
function gateHarness(cErr = "canvas blocked", rErr = "disk full", debounceMs = 60_000) {
  const kit = harness(debounceMs);
  const canv = gate(cErr);
  const proj = gate(rErr);
  kit.hooks.flush = canv.fn;
  kit.hooks.rename = async (_id, name) => (await proj.fn(), { name });
  return { kit, canv, proj };
}
function pauseRename(kit: ReturnType<typeof harness>, match?: string) {
  const started = defer();
  const release = defer();
  kit.hooks.rename = async (_id, name) => (
    (!match || name === match) && (started.resolve(), await release.promise),
    { name }
  );
  return { started: started.promise, release: () => release.resolve() };
}

const sync = (
  co: WorkspaceSaveCoordinator,
  change: Change,
  fetch: (id: string) => Promise<{ name: string; viewport: Viewport }>,
) => syncWorkspaceProjectChange(change, "project", co, fetch);
const chg = (kind = "updated", id = "project", resource = "project"): Change => ({
  resource,
  id,
  kind,
});

describe("WorkspaceSaveCoordinator", () => {
  test("keeps snapshot stable until one of five fields changes", () => {
    const { co, snap, at } = harness();
    const initial = snap();
    expect(snap()).toBe(initial);
    co.updateViewport(vp(0.0005, -0.0005, 1.00005));
    expect(snap()).toBe(initial);
    co.updateName("Next");
    const renamed = snap();
    expect(renamed).not.toBe(initial);
    at({ name: "Next", status: "pending", saveError: "", leaving: false });
    expect(snap()).toBe(renamed);
  });

  test("debounces, resets on viewport update, saves name before viewport, and normalizes", async () => {
    const kit = harness(35);
    kit.hooks.rename = async (_id, name) => ({ name: name.trim() });
    kit.co.updateName("  Next  ");
    await sleep(15);
    kit.co.updateViewport(vp(5, 6, 1.5));
    const changedAt = performance.now();
    await waitFor(() => kit.calls.length === 2 && kit.snap().status === "saved", { intervalMs: 5 });
    expect(kit.calls).toEqual(["rename", "viewport"]);
    expect(kit.renameTimes[0]! - changedAt).toBeGreaterThan(20);
    expect(kit.renameArgs).toEqual(["  Next  "]);
    expect(kit.viewportArgs).toEqual([vp(5, 6, 1.5)]);
    kit.at({ name: "Next", viewport: vp(5, 6, 1.5), status: "saved" });
  });

  test("skips debounce after error, retries on blur/leave, and keeps error name on unchanged external", async () => {
    const trimRename = async (_id: string, name: string) => ({ name: name.trim() });
    const kit = harness(10);
    kit.hooks.rename = failWith("write failed");
    kit.co.updateName(" broken ");
    expect(await kit.co.flushNow()).toBe(false);
    kit.at({ name: " broken ", status: "error", saveError: "write failed" });

    const failedCalls = kit.calls.length;
    kit.co.updateName(" fixed ");
    await sleep(25);
    expect(kit.calls).toHaveLength(failedCalls);

    kit.hooks.rename = trimRename;
    kit.co.commitName();
    await waitFor(() => kit.snap().status === "saved", { intervalMs: 5 });
    expect(kit.snap().name).toBe("fixed");
    expect(kit.renameArgs).toEqual([" broken ", " fixed "]);

    const cErr = harness();
    const extVp = vp(4, 5, 1.25);
    cErr.hooks.flush = failWith("canvas blocked");
    await expect(cErr.co.flushForQuit()).rejects.toThrow("canvas blocked");
    cErr.co.updateName("Local edit");
    cErr.co.applyExternalProject({ name: "Project", viewport: extVp });
    cErr.at({ name: "Local edit", viewport: extVp, status: "error", saveError: "canvas blocked" });

    const { kit: lr, canv, proj } = gateHarness("c", "write failed", 10);
    canv.set(false);
    lr.hooks.rename = async (_id, name) => (await proj.fn(), { name: name.trim() });
    lr.co.updateName(" broken ");
    expect(await lr.co.flushNow()).toBe(false);
    lr.co.updateName(" fixed ");
    proj.set(false);
    await lr.co.leaveToProjects();
    expect(lr.calls).toEqual(["rename", "canvas", "rename", "back"]);
    expect(lr.backCalls).toBe(1);
    lr.at({ name: "fixed", status: "saved", leaving: false });
  });

  test("reruns save loop on in-flight edit and retries name then viewport after write failure", async () => {
    const loop = harness();
    const pause = pauseRename(loop, "First");
    loop.co.updateName("First");
    const saving = loop.co.flushNow();
    await pause.started;
    loop.co.updateName("Second");
    expect(loop.co.canSyncExternal()).toBe(false);
    pause.release();
    expect(await saving).toBe(true);
    expect(loop.renameArgs).toEqual(["First", "Second"]);
    loop.at({ name: "Second", status: "saved" });

    const { kit: order, canv, proj } = gateHarness("canvas", "rename failed", 1000);
    canv.set(false);
    order.co.updateName("Next");
    order.co.updateViewport(vp(9, 8, 0.75));
    expect(await order.co.flushNow()).toBe(false);
    expect(order.calls).toEqual(["rename"]);
    order.at({ status: "error", saveError: "rename failed" });
    proj.set(false);
    expect(await order.co.flushNow()).toBe(true);
    expect(order.calls).toEqual(["rename", "rename", "viewport"]);
    expect(order.snap().status).toBe("saved");
  });

  test("handles quit/leave ordering, canvas blocking, and project failure errors", async () => {
    for (const [exit, cErr, rErr, expectedCalls, expectedBack, status, saveError] of [
      ["quit", "", "", ["canvas", "rename", "viewport"], 0, "saved", ""],
      ["quit", "canvas blocked", "", ["canvas"], 0, "error", "canvas blocked"],
      ["leave", "canvas blocked", "", ["canvas"], 0, "error", "canvas blocked"],
      ["leave", "", "", ["canvas", "rename", "viewport", "back"], 1, "saved", ""],
      ["leave", "", "disk full", ["canvas", "rename"], 0, "error", "disk full"],
      ["quit", "", "disk full", ["canvas", "rename"], 0, "error", "项目仍有未保存的变更"],
    ] as const) {
      const kit = harness();
      if (cErr) kit.hooks.flush = failWith(cErr);
      if (rErr) kit.hooks.rename = failWith(rErr);
      kit.co.updateName("Next");
      kit.co.updateViewport(vp(1, 2, 1.25));
      if (exit === "leave") await kit.co.leaveToProjects();
      else if (cErr || rErr) await expect(kit.co.flushForQuit()).rejects.toThrow(saveError);
      else await kit.co.flushForQuit();
      expect(kit.calls).toEqual([...expectedCalls]);
      expect(kit.backCalls).toBe(expectedBack);
      kit.at({ status, saveError, leaving: false });
    }
  });

  test("guards external application twice, updates before viewport sync, keeps snapshot stable, and disposes", async () => {
    const kit = harness();
    const pause = pauseRename(kit);
    kit.co.updateName("Local");
    const saving = kit.co.flushNow();
    await pause.started;
    kit.co.applyExternalProject({ name: "During save", viewport: vp(20, 30, 2) });
    expect(kit.snap().name).toBe("Local");
    expect(kit.extViewports).toEqual([]);

    pause.release();
    expect(await saving).toBe(true);
    expect(kit.co.canSyncExternal()).toBe(true);
    const extProj = { name: "External", viewport: vp(20, 30, 2) };
    kit.co.applyExternalProject(extProj);
    kit.at(extProj);
    expect(kit.extViewports).toEqual([extProj.viewport]);
    expect(kit.extNames).toEqual(["External"]);

    const stable = kit.snap();
    kit.co.applyExternalProject(extProj);
    expect(kit.snap()).toBe(stable);
    expect(kit.extViewports).toHaveLength(1);

    const guarded = harness();
    expect(guarded.co.canSyncExternal()).toBe(true);
    guarded.co.updateName("Local edit");
    guarded.co.applyExternalProject({ name: "Stale external", viewport: vp(4, 5, 1.1) });
    expect(guarded.snap().name).toBe("Local edit");
    expect(guarded.extViewports).toEqual([]);

    const disposed = harness(15);
    disposed.co.updateName("Next");
    disposed.co.dispose();
    await sleep(30);
    expect(disposed.calls).toEqual([]);
  });
});

describe("WorkspaceSaveCoordinator retry and stale save guards", () => {
  test("exit paths keep full retry scope after canvas flush", async () => {
    for (const exit of ["leaveToProjects", "flushForQuit"] as const) {
      const { kit, canv, proj } = gateHarness();
      canv.set(false);
      const canvasCount = () => kit.calls.filter((entry) => entry === "canvas").length;

      kit.co.updateName("Next");
      if (exit === "flushForQuit")
        await expect(kit.co.flushForQuit()).rejects.toThrow("项目仍有未保存的变更");
      else await kit.co.leaveToProjects();
      expect(canvasCount()).toBe(1);
      expect(kit.snap().status).toBe("error");

      proj.set(false);
      expect(await kit.co.flushNow()).toBe(true);
      expect(kit.snap().status).toBe("error");

      canv.set(true);
      await kit.co.retrySave();
      expect(canvasCount()).toBe(2);
      expect(kit.snap().saveError).toContain("canvas blocked");

      canv.set(false);
      await kit.co.retrySave();
      expect(canvasCount()).toBe(3);
      kit.at({ status: "saved" });
      expect(kit.backCalls).toBe(0);
    }
  });

  test("retrySave scopes canvas vs project failure and rejects stale in-flight project save", async () => {
    const ch = gateHarness();
    ch.proj.set(false);
    ch.kit.co.updateName("Next");
    await ch.kit.co.leaveToProjects();
    await ch.kit.co.retrySave();
    expect(ch.kit.calls).toEqual(["canvas", "canvas"]);
    ch.canv.set(false);
    await ch.kit.co.retrySave();
    expect(ch.kit.calls).toEqual(["canvas", "canvas", "canvas", "rename"]);
    expect(ch.kit.backCalls).toBe(0);
    ch.kit.at({ status: "saved", name: "Next" });

    const ph = gateHarness();
    ph.canv.set(false);
    ph.kit.co.updateName("Next");
    await ph.kit.co.retrySave();
    expect(ph.kit.calls).toEqual(["rename"]);
    ph.kit.at({ status: "error", saveError: "disk full" });
    ph.proj.set(false);
    await ph.kit.co.retrySave();
    expect(ph.kit.calls).toEqual(["rename", "rename"]);
    ph.kit.at({ status: "saved" });

    const stale = harness(60_000);
    const staleCanv = gate("canvas blocked");
    stale.hooks.flush = staleCanv.fn;
    const pause = pauseRename(stale);
    stale.co.updateName("First");
    const saving = stale.co.flushNow();
    await pause.started;
    await stale.co.leaveToProjects();
    pause.release();
    expect(await saving).toBe(true);
    stale.at({ name: "First", status: "error", saveError: "canvas blocked" });
    staleCanv.set(false);
    await stale.co.retrySave();
    expect(stale.backCalls).toBe(0);
    stale.at({ status: "saved" });
  });

  test("viewport debounce and name blur cannot clear the canvas failure", async () => {
    const { kit, canv, proj } = gateHarness("canvas blocked", "disk full", 10);
    proj.set(false);
    kit.co.updateName("Next");
    await kit.co.leaveToProjects();
    kit.co.updateViewport(vp(5, 6, 1.5));
    await waitFor(() => kit.calls.includes("viewport"), { intervalMs: 5 });
    kit.at({ status: "error", saveError: "canvas blocked", viewport: vp(5, 6, 1.5) });

    kit.co.updateName("Renamed");
    kit.co.commitName();
    await waitFor(() => kit.renameArgs.includes("Renamed"), { intervalMs: 5 });
    kit.at({ name: "Renamed", status: "error", saveError: "canvas blocked" });

    canv.set(false);
    await kit.co.retrySave();
    kit.at({ name: "Renamed", status: "saved", saveError: "" });
  });
});

describe("sameViewport and syncWorkspaceProjectChange", () => {
  test("sameViewport tolerances and syncWorkspaceProjectChange guards", async () => {
    expect(sameViewport(vp(), vp(0.0009, -0.0009, 1.00009))).toBe(true);
    expect(sameViewport(vp(), vp(0.001, 0, 1))).toBe(false);
    expect(sameViewport(vp(), vp(0, 0, 1.0002))).toBe(false);

    const ext = { name: "External", viewport: vp(12, 24, 1.5) };
    for (const kind of ["updated", "viewport-updated"]) {
      const kit = harness();
      const got: string[] = [];
      await sync(kit.co, chg(kind), async (id) => (got.push(id), ext));
      expect(got).toEqual(["project"]);
      kit.at(ext);
      expect(kit.extViewports).toEqual([ext.viewport]);
    }

    const skipped = harness();
    const skippedCalls: string[] = [];
    const fetch = async (id: string) => (skippedCalls.push(id), ext);
    const skip = (change: Change) => sync(skipped.co, change, fetch);
    await skip(chg("updated", "other-project"));
    await skip(chg("updated", "project", "node"));
    const layoutChg: Change = {
      ...chg("updated", "project", "canvas-layout"),
      layout: { node_ids: ["node"] },
    };
    await skip(layoutChg);
    skipped.co.updateName("Local");
    await skip(chg());
    expect(skippedCalls).toEqual([]);
    expect(skipped.snap().name).toBe("Local");

    const res = Promise.withResolvers<{ name: string; viewport: Viewport }>();
    const dirty = harness();
    const run = sync(dirty.co, chg(), async () => res.promise);
    dirty.co.updateName("Local during request");
    res.resolve(ext);
    await run;
    dirty.at({ name: "Local during request", viewport: vp() });
    expect(dirty.extViewports).toEqual([]);
  });
});
