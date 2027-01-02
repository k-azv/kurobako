import { afterEach, describe, expect, test } from "bun:test";
import {
  createCanvasAssetActions,
  createCanvasNodeActions,
  type LocalMediaSource,
} from "@/features/canvas/canvasAssetActions";
import type { CanvasTextSaver } from "@/features/canvas/canvasStore";
import { isMissingUndoAssetError } from "@/lib/errorMessages";
import { deriveProjectTaskView } from "@/lib/taskState";
import type { AssetItem, ImportNodeMediaResult, Node } from "@/mygo";
import { flushMicrotasks } from "./helpers/dom";
import { makeCanvasNode } from "./helpers/factories";

import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();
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

function createActions(
  overrides: {
    isTaskLocked?: (nodeID: string) => boolean;
    reload?: (nodeID?: string) => Promise<void>;
    showNotice?: (text: string) => void;
    focusNode?: ActionsOpts["focusNode"];
  } = {},
) {
  const reloads: Array<string | undefined> = [];
  const actions = createCanvasAssetActions({
    setMenu: noop,
    run: (work) => work(),
    flow: {
      current: {
        getZoom: () => 1,
        flowToScreenPosition: (point: { x: number; y: number }) => point,
        screenToFlowPosition: (point: { x: number; y: number }) => point,
      },
    } as ActionsOpts["flow"],
    canvas: { current: null },
    records: { current: [] },
    projectID: "project",
    reloadCanvas: async (nodeID?: string) => {
      reloads.push(nodeID);
      if (overrides.reload) await overrides.reload(nodeID);
    },
    showNotice: overrides.showNotice ?? noop,
    isTaskLocked: overrides.isTaskLocked ?? (() => false),
    setError: noop,
    confirmConfigOverwrite: async () => true,
    onConfigApplied: noop,
    focusNode: overrides.focusNode,
  });
  return { actions, reloads };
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
});

describe("createMedia", () => {
  test("creates a node without coordinates through the backend auto-placement entry and focuses it", async () => {
    const calls = installBackend({
      "Projects.CreateCanvasNodeAuto": () => ({ node: { id: "node-auto" } }),
      "Projects.CreateCanvasNodeFromMediaFileAuto": () => ({ node: { id: "node-media-auto" } }),
    });
    const focused: Array<{
      id: string;
      options?: { openConfig?: boolean; allowRecordFallback?: boolean };
    }> = [];
    const { actions, reloads } = createActions({
      focusNode: (id, options) => {
        focused.push({ id, options });
        return true;
      },
    });

    await expect(actions.add("image")).resolves.toBe("node-auto");
    await expect(
      actions.createMedia(undefined, { kind: "path", path: "/tmp/auto.png" }),
    ).resolves.toBe("node-media-auto");
    expect(calls).toEqual([
      { method: "Projects.CreateCanvasNodeAuto", args: ["project", "image"] },
      { method: "Projects.CreateCanvasNodeFromMediaFileAuto", args: ["project", "/tmp/auto.png"] },
    ]);
    expect(reloads).toEqual([undefined, "node-media-auto"]);
    expect(focused).toEqual([
      { id: "node-auto", options: { openConfig: false, allowRecordFallback: true } },
      { id: "node-media-auto", options: { openConfig: false, allowRecordFallback: true } },
    ]);
  });

  test("does not focus newly created nodes when explicit screenPoint is provided", async () => {
    installBackend({
      "Projects.CreateCanvasNode": () => ({ node: { id: "node-explicit" } }),
      "Projects.CreateCanvasNodeFromMediaFile": () => ({ node: { id: "node-path" } }),
    });
    const focused: string[] = [];
    const { actions, reloads } = createActions({
      focusNode: (id) => {
        focused.push(id);
        return true;
      },
    });

    await expect(actions.add("image", { x: 40, y: 60 })).resolves.toBe("node-explicit");
    await expect(
      actions.createMedia({ x: 100, y: 200 }, { kind: "path", path: "/tmp/a.png" }, { x: 5, y: 7 }),
    ).resolves.toBe("node-path");
    expect(reloads).toEqual([undefined, "node-path"]);
    expect(focused).toEqual([]);
  });

  test("does not focus when reloadCanvas fails after auto-placement creation", async () => {
    const notices: string[] = [];
    installBackend({
      "Projects.CreateCanvasNodeAuto": () => ({ node: { id: "node-auto" } }),
      "Projects.CreateCanvasNodeFromMediaFileAuto": () => ({ node: { id: "node-media-auto" } }),
    });
    const focused: string[] = [];
    const { actions } = createActions({
      reload: async () => {
        throw new Error("reload failed");
      },
      showNotice: (text) => notices.push(text),
      focusNode: (id) => {
        focused.push(id);
        return true;
      },
    });

    await expect(actions.add("image")).resolves.toBe("node-auto");
    await expect(
      actions.createMedia(undefined, { kind: "path", path: "/tmp/auto.png" }),
    ).resolves.toBe("node-media-auto");
    expect(notices).toHaveLength(2);
    expect(focused).toEqual([]);
  });

  test("creates a node from a local path through the atomic backend entry", async () => {
    const calls = installBackend({
      "Projects.CreateCanvasNodeFromMediaFile": () => ({ node: { id: "node-path" } }),
    });
    const { actions, reloads } = createActions();

    await expect(
      actions.createMedia({ x: 100, y: 200 }, { kind: "path", path: "/tmp/a.png" }, { x: 5, y: 7 }),
    ).resolves.toBe("node-path");
    expect(calls).toEqual([
      { method: "Projects.CreateCanvasNodeFromMediaFile", args: ["project", "/tmp/a.png", 105, 207] },
    ]);
    expect(reloads).toEqual(["node-path"]);
  });

  test("streams a browser file to the canvas-node upload route", async () => {
    installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
    });
    const uploads = installUploads({ ok: true, payload: { node: { id: "node-file" } } });
    const { actions } = createActions();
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
  });

  test("uses the clipboard name for pasted files", async () => {
    installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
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
    const { actions, reloads } = createActions();

    await expect(
      actions.createMedia({ x: 0, y: 0 }, { kind: "path", path: "/tmp/a.png" }),
    ).rejects.toThrow("create failed");
    expect(callNames(calls)).not.toContain("Assets.DeleteAsset");
    expect(callNames(calls)).not.toContain("Projects.DeleteCanvasSelection");
    expect(reloads).toEqual([]);
  });

  test("surfaces the upload response body on failure and performs no compensation", async () => {
    const calls = installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
    });
    installUploads({ ok: false, errorText: "invalid media" });
    const { actions } = createActions();

    await expect(
      actions.createMedia({ x: 0, y: 0 }, { kind: "file", file: imageFile() }),
    ).rejects.toThrow("invalid media");
    expect(callNames(calls)).not.toContain("Assets.DeleteAsset");
    expect(callNames(calls)).not.toContain("Projects.DeleteCanvasSelection");
  });
});

describe("fillEmptyMedia", () => {
  test("fills an empty node from a local path", async () => {
    const calls = installBackend({
      "Nodes.FillEmptyNodeFromMediaFile": () => makeMediaNode("node", "asset-new"),
    });
    const { actions, reloads } = createActions();

    await actions.fillEmptyMedia("node", { kind: "path", path: "/tmp/a.png" });
    expect(calls).toEqual([
      { method: "Nodes.FillEmptyNodeFromMediaFile", args: ["node", "/tmp/a.png"] },
    ]);
    expect(reloads).toEqual(["node"]);
  });

  test("streams a browser file to the node-fill-empty upload route", async () => {
    installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
    });
    const uploads = installUploads({ ok: true, payload: makeMediaNode("node", "asset-new") });
    const { actions } = createActions();
    const file = imageFile();

    await actions.fillEmptyMedia("node", { kind: "file", file });
    const upload = uploads[0]!;
    expect(upload.url.pathname).toBe("/upload/node-fill-empty");
    expect(upload.url.searchParams.get("node_id")).toBe("node");
    expect(upload.url.searchParams.get("name")).toBe("photo.png");
    expect(upload.body).toBe(file);
  });

  test("rejects task-locked nodes before any backend call", async () => {
    const calls = installBackend({});
    const { actions } = createActions({ isTaskLocked: () => true });

    await expect(
      actions.fillEmptyMedia("node", { kind: "path", path: "/tmp/a.png" }),
    ).rejects.toThrow(taskLockedMessage);
    expect(calls).toEqual([]);
  });

  test("propagates failures without compensation", async () => {
    const calls = installBackend({
      "Nodes.FillEmptyNodeFromMediaFile": () => {
        throw new Error("fill failed");
      },
    });
    const { actions } = createActions();

    await expect(
      actions.fillEmptyMedia("node", { kind: "path", path: "/tmp/a.png" }),
    ).rejects.toThrow("fill failed");
    expect(callNames(calls)).not.toContain("Assets.DeleteAsset");
    expect(callNames(calls)).not.toContain("Projects.DeleteCanvasSelection");
  });
});

describe("replaceMedia", () => {
  test("replaces node media from a local path and reloads the node", async () => {
    const result: ImportNodeMediaResult = {
      node: makeMediaNode("node", "asset-new"),
      previous_asset_id: "asset-old",
    };
    const calls = installBackend({
      "Nodes.SetNodeMediaFromFile": () => result,
    });
    const { actions, reloads } = createActions();

    await actions.replaceMedia("node", { kind: "path", path: "/tmp/a.png" });
    expect(calls).toEqual([
      { method: "Nodes.SetNodeMediaFromFile", args: ["node", "/tmp/a.png"] },
    ]);
    expect(reloads).toEqual(["node"]);
  });

  test("streams clipboard files to the node-replace upload route", async () => {
    installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
    });
    const uploads = installUploads({
      ok: true,
      payload: { node: makeMediaNode("node", "asset-new"), previous_asset_id: "" },
    });
    const { actions } = createActions();
    const file = imageFile();

    await actions.replaceMedia("node", { kind: "file", file, clipboard: true });
    const upload = uploads[0]!;
    const name = upload.url.searchParams.get("name") ?? "";
    expect(upload.url.pathname).toBe("/upload/node-replace");
    expect(upload.url.searchParams.get("node_id")).toBe("node");
    expect(name.startsWith("kurobako-clipboard-")).toBe(true);
    expect(name.endsWith(".png")).toBe(true);
    expect(upload.body).toBe(file);
  });

  test("rejects task-locked nodes and propagates failures without compensation", async () => {
    const lockedCalls = installBackend({});
    const locked = createActions({ isTaskLocked: () => true });
    await expect(
      locked.actions.replaceMedia("node", { kind: "path", path: "/tmp/a.png" }),
    ).rejects.toThrow(taskLockedMessage);
    expect(lockedCalls).toEqual([]);

    const calls = installBackend({
      "Assets.ImageUploadURL": () => "http://127.0.0.1:4567/upload?token=secret",
    });
    installUploads({ ok: false, errorText: "replace failed" });
    const failing = createActions();
    await expect(
      failing.actions.replaceMedia("node", { kind: "file", file: imageFile() }),
    ).rejects.toThrow("replace failed");
    expect(callNames(calls)).not.toContain("Assets.DeleteAsset");
    expect(callNames(calls)).not.toContain("Projects.DeleteCanvasSelection");
  });
});

describe("reload resilience, deleteNodes retention, and undo asset detection", () => {
  test("add, createMedia, and dropLibraryItem keep created node and notify when reloadCanvas fails", async () => {
    const notices: string[] = [];
    installBackend({
      "Projects.CreateCanvasNodeAuto": () => ({ node: { id: "node-added" } }),
      "Projects.CreateCanvasNodeFromMediaFile": () => ({ node: { id: "node-media" } }),
      "Projects.CreateCanvasNodeFromLibraryItem": () => ({ node: { id: "node-lib" } }),
    });
    const { actions } = createActions({
      reload: async () => {
        throw new Error("reload failed");
      },
      showNotice: (text) => notices.push(text),
    });

    await expect(actions.add("image")).resolves.toBe("node-added");
    await expect(
      actions.createMedia({ x: 10, y: 20 }, { kind: "path", path: "/tmp/a.png" }),
    ).resolves.toBe("node-media");
    const libItem: AssetItem = {
      id: "item-1",
      scope: "project",
      project_id: "project",
      folder_id: "",
      name: "参考图",
      kind: "image",
      blob_id: "blob-1",
      text_body: "",
      created_at: 0,
      updated_at: 0,
    };
    await expect(actions.dropLibraryItem(libItem, undefined, { x: 10, y: 20 })).resolves.toBeUndefined();
    expect(notices).toHaveLength(3);
    expect(notices.every((msg) => msg.includes("画布刷新失败"))).toBe(true);
  });

  test("deleteNodes keeps text state and UI intact on backend failure and discards only after success", async () => {
    let shouldFail = true;
    installBackend({
      "Projects.DeleteCanvasSelection": () => {
        if (shouldFail) throw new Error("node has non-terminal tasks");
        return {};
      },
    });
    const discarded: string[] = [];
    const closed: string[] = [];
    const drawerHeights = new Map<string, number>([["node-1", 200]]);
    const textSaver = {
      discardTextState: (id: string) => discarded.push(id),
    } as unknown as CanvasTextSaver;

    const nodeActions = createCanvasNodeActions({
      projectID: "project",
      rejectTaskLockedContentChange: () => false,
      canvas: { current: null },
      run: (work) => work().catch(() => undefined as never),
      records: { current: [] },
      replaceMedia: async () => {},
      setMenu: noop,
      createMedia: async () => "",
      setConfigurationNode: noop,
      setEditing: noop,
      setViewer: noop,
      isTaskLocked: () => false,
      textSaver,
      setSaveLibrarySource: noop,
      setError: noop,
      setSavePromptSource: noop,
      editorRequest: { current: 0 },
      bumpTextRevision: noop,
      editorSession: { current: 0 },
      editing: null,
      taskViewRef: { current: deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] }) },
      audioDrawerHeights: { current: drawerHeights },
      closeMatchingNodeUI: (predicate) => {
        if (predicate("node-1")) closed.push("node-1");
      },
      reloadCanvas: async () => {},
      edgesRef: { current: [] },
      connectionVisibility: {
        isEdgeInteractive: () => true,
        endDrag: () => {},
        revealCreatedEdges: () => {},
      },
      connectionDrag: { current: null },
      exportCoordinator: {} as never,
    });

    nodeActions.deleteNodes(["node-1"]);
    await flushMicrotasks(3);
    expect(discarded).toEqual([]);
    expect(closed).toEqual([]);
    expect(drawerHeights.has("node-1")).toBe(true);

    shouldFail = false;
    nodeActions.deleteNodes(["node-1"]);
    await flushMicrotasks(3);
    expect(discarded).toEqual(["node-1"]);
    expect(closed).toEqual(["node-1"]);
    expect(drawerHeights.has("node-1")).toBe(false);
  });

  test("isMissingUndoAssetError recognizes structured asset and restore errors only", () => {
    expect(isMissingUndoAssetError(new Error('kurobako_err:{"code":"asset_not_found"}'))).toBe(true);
    expect(isMissingUndoAssetError(new Error('kurobako_err:{"code":"restore_media_deleted"}'))).toBe(
      true,
    );
    expect(isMissingUndoAssetError(new Error("asset: not found: asset-123"))).toBe(false);
    expect(isMissingUndoAssetError(new Error("unrelated error"))).toBe(false);
  });

  test("chooseMedia and importLocal open file dialogs without waiting on or blocking SerialQueue", async () => {
    const { SerialQueue } = await import("@/lib/asyncQueue");
    const queue = new SerialQueue();
    let releaseQueueBlocker!: () => void;
    const queueBlocker = new Promise<void>((resolve) => {
      releaseQueueBlocker = resolve;
    });
    void queue.enqueue(() => queueBlocker);

    let resolveDialog!: (path: string) => void;
    const dialogCalls: string[] = [];
    installBackend({
      "MediaFiles.ChooseImage": () => {
        dialogCalls.push("MediaFiles.ChooseImage");
        return new Promise<string>((resolve) => {
          resolveDialog = resolve;
        });
      },
      "MediaFiles.ChooseMedia": () => {
        dialogCalls.push("MediaFiles.ChooseMedia");
        return new Promise<string>((resolve) => {
          resolveDialog = resolve;
        });
      },
    });

    const replaced: Array<{ nodeID: string; source: LocalMediaSource }> = [];
    const created: Array<{ source: LocalMediaSource }> = [];
    const fileDialogOpen = { current: false };
    const nodeActions = createCanvasNodeActions({
      projectID: "project",
      rejectTaskLockedContentChange: () => false,
      canvas: { current: null },
      run: (work, reportError) => queue.enqueue(work, reportError),
      records: {
        current: [makeCanvasNode({ node: makeMediaNode("img-1", "asset-1") })],
      },
      replaceMedia: async (nodeID, source) => {
        replaced.push({ nodeID, source });
      },
      setMenu: noop,
      createMedia: async (_point, source) => {
        created.push({ source });
        return "created-1";
      },
      setConfigurationNode: noop,
      setEditing: noop,
      setViewer: noop,
      isTaskLocked: () => false,
      textSaver: {} as CanvasTextSaver,
      setSaveLibrarySource: noop,
      setError: noop,
      setSavePromptSource: noop,
      editorRequest: { current: 0 },
      bumpTextRevision: noop,
      editorSession: { current: 0 },
      editing: null,
      taskViewRef: { current: deriveProjectTaskView({ list_tasks: [], node_latest_tasks: [] }) },
      audioDrawerHeights: { current: new Map() },
      closeMatchingNodeUI: noop,
      reloadCanvas: async () => {},
      edgesRef: { current: [] },
      connectionVisibility: {
        isEdgeInteractive: () => true,
        endDrag: () => {},
        revealCreatedEdges: () => {},
      },
      connectionDrag: { current: null },
      exportCoordinator: {} as never,
      fileDialogOpen,
    });

    // 队列被前置任务阻塞时，chooseMedia 仍立即弹出图片选择器，且并发点击被 fileDialogOpen 拦截
    nodeActions.chooseMedia("img-1");
    nodeActions.chooseMedia("img-1");
    await flushMicrotasks(2);
    expect(dialogCalls).toEqual(["MediaFiles.ChooseImage"]);
    expect(fileDialogOpen.current).toBe(true);

    // 对话框打开期间不占据队列；释放前置阻塞后其他队列任务可立刻完成
    releaseQueueBlocker();
    let backgroundDone = false;
    await queue.enqueue(async () => {
      backgroundDone = true;
    });
    expect(backgroundDone).toBe(true);

    // 选中文件后再经队列执行 replaceMedia
    resolveDialog("/tmp/picked.png");
    await queue.waitTail();
    await flushMicrotasks(3);
    expect(fileDialogOpen.current).toBe(false);
    expect(replaced).toEqual([{ nodeID: "img-1", source: { kind: "path", path: "/tmp/picked.png" } }]);

    // importLocal 同样不阻塞队列，取消时直接返回 null
    const importPromise = nodeActions.importLocal({ x: 10, y: 20 });
    await flushMicrotasks(2);
    expect(dialogCalls).toEqual(["MediaFiles.ChooseImage", "MediaFiles.ChooseMedia"]);
    resolveDialog("");
    await expect(importPromise).resolves.toBeNull();
    expect(created).toEqual([]);
  });
});
