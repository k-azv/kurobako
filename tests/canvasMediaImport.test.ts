import { afterEach, describe, expect, test } from "bun:test";
import { CanvasSerialQueue } from "@/lib/asyncQueue";
import { CanvasUndoHistory } from "@/features/canvas/canvasUndoHistory";
import {
  createCanvasAssetActions,
  type LocalMediaSource,
} from "@/features/canvas/canvasAssetActions";
import type { ImportNodeMediaResult, Node } from "@/mygo";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, "mygo");
});

type ActionsOpts = Parameters<typeof createCanvasAssetActions>[0];
const noop = () => {};
const taskLockedMessage = "节点存在未结束的生成任务，暂时无法修改内容";

function installBackend(handlers: Record<string, (...args: never[]) => unknown>) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  Object.assign(globalThis, {
    mygo: {
      call: async (method: string, ...args: unknown[]) => {
        calls.push({ method, args });
        const handler = handlers[method];
        if (!handler) throw new Error(`unexpected call ${method}`);
        return (handler as (...values: unknown[]) => unknown)(...args);
      },
    },
  });
  return calls;
}

interface UploadRecord {
  url: URL;
  method: string;
  body: unknown;
}

function installUploads(response: { ok: boolean; payload?: unknown; errorText?: string }) {
  const uploads: UploadRecord[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    uploads.push({
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      body: init?.body,
    });
    return {
      ok: response.ok,
      json: async () => response.payload,
      text: async () => response.errorText ?? "",
    } as unknown as Response;
  }) as typeof fetch;
  return uploads;
}

function createActions(overrides: {
  isTaskLocked?: (nodeID: string) => boolean;
  reload?: (nodeID?: string) => Promise<void>;
} = {}) {
  const undoHistory = new CanvasUndoHistory({
    queue: new CanvasSerialQueue(),
    formatError: String,
    onNotice: noop,
  });
  const reloads: Array<string | undefined> = [];
  const actions = createCanvasAssetActions({
    setMenu: noop,
    run: (work) => work(),
    flow: {
      current: {
        screenToFlowPosition: (point: { x: number; y: number }) => point,
      },
    } as ActionsOpts["flow"],
    canvas: { current: null },
    records: { current: [] },
    projectID: "project",
    undoHistory,
    syncCoordinator: {
      reload: async (nodeID?: string) => {
        reloads.push(nodeID);
        if (overrides.reload) await overrides.reload(nodeID);
      },
    } as unknown as ActionsOpts["syncCoordinator"],
    showNotice: noop,
    isTaskLocked: overrides.isTaskLocked ?? (() => false),
    setError: noop,
    draftControllerFor: () => {
      throw new Error("媒体导入不应请求草稿控制器");
    },
    confirmDraftOverwrite: async () => true,
    onDraftApplied: noop,
  });
  return { actions, undoHistory, reloads };
}

const imageFile = (name = "photo.png") => new File(["image-bytes"], name, { type: "image/png" });
const callNames = (calls: Array<{ method: string }>) => calls.map((entry) => entry.method);
const makeMediaNode = (id: string, currentAssetID = ""): Node => ({
  id,
  project_id: "project",
  type: "image",
  name: "图片 1",
  name_is_auto: true,
  type_locked: Boolean(currentAssetID),
  current_asset_id: currentAssetID,
  selected_version_id: "",
  next_version_number: 1,
  version_count: 0,
  text_body: "",
  node_references: [],
  draft_assets: [],
});

describe("createMedia", () => {
  test("creates a node from a local path through the atomic backend entry", async () => {
    const calls = installBackend({
      "Projects.CreateCanvasNodeFromMediaFile": () => ({ node: { id: "node-path" } }),
      "Projects.DeleteCanvasNodes": () => undefined,
    });
    const { actions, undoHistory, reloads } = createActions();

    await expect(
      actions.createMedia({ x: 100, y: 200 }, { kind: "path", path: "/tmp/a.png" }, { x: 5, y: 7 }),
    ).resolves.toBe("node-path");
    expect(calls).toEqual([
      { method: "Projects.CreateCanvasNodeFromMediaFile", args: ["project", "/tmp/a.png", 105, 207] },
    ]);
    expect(reloads).toEqual(["node-path"]);
    expect(undoHistory.size).toBe(1);

    await undoHistory.undo();
    expect(calls.at(-1)).toEqual({
      method: "Projects.DeleteCanvasNodes",
      args: ["project", ["node-path"]],
    });
  });

  test("streams a browser file to the canvas-node upload route", async () => {
    installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
      "Projects.DeleteCanvasNodes": () => undefined,
    });
    const uploads = installUploads({ ok: true, payload: { node: { id: "node-file" } } });
    const { actions, undoHistory } = createActions();
    const file = imageFile();

    await expect(
      actions.createMedia({ x: 12, y: 34 }, { kind: "file", file }),
    ).resolves.toBe("node-file");
    expect(uploads).toHaveLength(1);
    const upload = uploads[0]!;
    expect(upload.url.pathname).toBe("/upload/canvas-node");
    expect(upload.url.searchParams.get("token")).toBe("secret");
    expect(upload.url.searchParams.get("project_id")).toBe("project");
    expect(upload.url.searchParams.get("name")).toBe("photo.png");
    expect(upload.url.searchParams.get("x")).toBe("12");
    expect(upload.url.searchParams.get("y")).toBe("34");
    expect(upload.method).toBe("POST");
    expect(upload.body).toBe(file);
    expect(undoHistory.size).toBe(1);
  });

  test("uses the clipboard name for pasted files", async () => {
    installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
      "Projects.DeleteCanvasNodes": () => undefined,
    });
    const uploads = installUploads({ ok: true, payload: { node: { id: "node-clip" } } });
    const { actions } = createActions();

    await actions.createMedia({ x: 0, y: 0 }, {
      kind: "file",
      file: imageFile("image.png"),
      clipboard: true,
    } satisfies LocalMediaSource);
    const name = uploads[0]!.url.searchParams.get("name") ?? "";
    expect(name.startsWith("kurobako-clipboard-")).toBe(true);
    expect(name.endsWith(".png")).toBe(true);
  });

  test("propagates failures without deleting assets or nodes", async () => {
    const calls = installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
      "Projects.CreateCanvasNodeFromMediaFile": () => {
        throw new Error("create failed");
      },
    });
    const { actions, undoHistory, reloads } = createActions();

    await expect(
      actions.createMedia({ x: 0, y: 0 }, { kind: "path", path: "/tmp/a.png" }),
    ).rejects.toThrow("create failed");
    expect(callNames(calls)).not.toContain("Assets.DeleteAsset");
    expect(callNames(calls)).not.toContain("Projects.DeleteCanvasNodes");
    expect(undoHistory.size).toBe(0);
    expect(reloads).toEqual([]);
  });

  test("surfaces the upload response body on failure and performs no compensation", async () => {
    const calls = installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
    });
    installUploads({ ok: false, errorText: "invalid media" });
    const { actions, undoHistory } = createActions();

    await expect(
      actions.createMedia({ x: 0, y: 0 }, { kind: "file", file: imageFile() }),
    ).rejects.toThrow("invalid media");
    expect(callNames(calls)).not.toContain("Assets.DeleteAsset");
    expect(callNames(calls)).not.toContain("Projects.DeleteCanvasNodes");
    expect(undoHistory.size).toBe(0);
  });
});

describe("fillEmptyMedia", () => {
  test("fills an empty node from a local path without pushing a replace undo", async () => {
    const calls = installBackend({
      "Nodes.FillEmptyNodeFromMediaFile": () => makeMediaNode("node", "asset-new"),
    });
    const { actions, undoHistory, reloads } = createActions();

    await actions.fillEmptyMedia("node", { kind: "path", path: "/tmp/a.png" });
    expect(calls).toEqual([
      { method: "Nodes.FillEmptyNodeFromMediaFile", args: ["node", "/tmp/a.png"] },
    ]);
    expect(reloads).toEqual(["node"]);
    expect(undoHistory.size).toBe(0);
  });

  test("streams a browser file to the node-fill-empty upload route", async () => {
    installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
    });
    const uploads = installUploads({ ok: true, payload: makeMediaNode("node", "asset-new") });
    const { actions, undoHistory } = createActions();
    const file = imageFile();

    await actions.fillEmptyMedia("node", { kind: "file", file });
    const upload = uploads[0]!;
    expect(upload.url.pathname).toBe("/upload/node-fill-empty");
    expect(upload.url.searchParams.get("node_id")).toBe("node");
    expect(upload.url.searchParams.get("name")).toBe("photo.png");
    expect(upload.body).toBe(file);
    expect(undoHistory.size).toBe(0);
  });

  test("rejects task-locked nodes before any backend call", async () => {
    const calls = installBackend({});
    const { actions, undoHistory } = createActions({ isTaskLocked: () => true });

    await expect(
      actions.fillEmptyMedia("node", { kind: "path", path: "/tmp/a.png" }),
    ).rejects.toThrow(taskLockedMessage);
    expect(calls).toEqual([]);
    expect(undoHistory.size).toBe(0);
  });

  test("propagates failures without compensation", async () => {
    const calls = installBackend({
      "Nodes.FillEmptyNodeFromMediaFile": () => {
        throw new Error("fill failed");
      },
    });
    const { actions, undoHistory } = createActions();

    await expect(
      actions.fillEmptyMedia("node", { kind: "path", path: "/tmp/a.png" }),
    ).rejects.toThrow("fill failed");
    expect(callNames(calls)).not.toContain("Assets.DeleteAsset");
    expect(callNames(calls)).not.toContain("Projects.DeleteCanvasNodes");
    expect(undoHistory.size).toBe(0);
  });
});

describe("replaceMedia", () => {
  test("first fill reports no previous asset and pushes no undo", async () => {
    const result: ImportNodeMediaResult = { node: makeMediaNode("node", "asset-new"), previous_asset_id: "" };
    const calls = installBackend({
      "Nodes.SetNodeMediaFromFile": () => result,
    });
    const { actions, undoHistory, reloads } = createActions();

    await actions.replaceMedia("node", { kind: "path", path: "/tmp/a.png" });
    expect(calls).toEqual([
      { method: "Nodes.SetNodeMediaFromFile", args: ["node", "/tmp/a.png"] },
    ]);
    expect(reloads).toEqual(["node"]);
    expect(undoHistory.size).toBe(0);
  });

  test("replacing content restores the previous asset through undo", async () => {
    const calls = installBackend({
      "Nodes.SetNodeMediaFromFile": () => ({
        node: makeMediaNode("node", "asset-new"),
        previous_asset_id: "asset-old",
      }),
      "Nodes.SetNodeContent": () => makeMediaNode("node", "asset-old"),
    });
    const { actions, undoHistory, reloads } = createActions();

    await actions.replaceMedia("node", { kind: "path", path: "/tmp/a.png" });
    expect(undoHistory.size).toBe(1);

    await undoHistory.undo();
    expect(calls.at(-1)).toEqual({
      method: "Nodes.SetNodeContent",
      args: ["node", "asset-old"],
    });
    expect(reloads).toEqual(["node", undefined]);
  });

  test("streams clipboard files to the node-replace upload route", async () => {
    installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
    });
    const uploads = installUploads({
      ok: true,
      payload: { node: makeMediaNode("node", "asset-new"), previous_asset_id: "" },
    });
    const { actions, undoHistory } = createActions();
    const file = imageFile();

    await actions.replaceMedia("node", { kind: "file", file, clipboard: true });
    const upload = uploads[0]!;
    const name = upload.url.searchParams.get("name") ?? "";
    expect(upload.url.pathname).toBe("/upload/node-replace");
    expect(upload.url.searchParams.get("node_id")).toBe("node");
    expect(name.startsWith("kurobako-clipboard-")).toBe(true);
    expect(name.endsWith(".png")).toBe(true);
    expect(upload.body).toBe(file);
    expect(undoHistory.size).toBe(0);
  });

  test("rejects task-locked nodes and propagates failures without compensation", async () => {
    const lockedCalls = installBackend({});
    const locked = createActions({ isTaskLocked: () => true });
    await expect(
      locked.actions.replaceMedia("node", { kind: "path", path: "/tmp/a.png" }),
    ).rejects.toThrow(taskLockedMessage);
    expect(lockedCalls).toEqual([]);
    expect(locked.undoHistory.size).toBe(0);

    const calls = installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
    });
    installUploads({ ok: false, errorText: "replace failed" });
    const failing = createActions();
    await expect(
      failing.actions.replaceMedia("node", { kind: "file", file: imageFile() }),
    ).rejects.toThrow("replace failed");
    expect(callNames(calls)).not.toContain("Assets.DeleteAsset");
    expect(callNames(calls)).not.toContain("Projects.DeleteCanvasNodes");
    expect(failing.undoHistory.size).toBe(0);
  });
});
