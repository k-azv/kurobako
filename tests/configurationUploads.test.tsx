import { afterEach, describe, expect, test } from "bun:test";
import { registerEntityFlusher } from "@/api/useEntityWriter";
import {
  importReferenceLocalPath,
  isReferenceAdmissionRejectionError,
  uploadReferenceBrowserFile,
} from "@/features/configuration/configurationReferences";
import { flushMicrotasks } from "./helpers/dom";
import { makeAsset, makeConfig } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const REJECTION = "该输入模式最多支持 1 个图片参考";
const originalFetch = globalThis.fetch;
const readyConfig = (revision = 1) =>
  makeConfig({
    revision,
    reference_admission: {
      ready: true,
      kinds: {
        image: {
          accepted: true,
          used: 0,
          has_limit: false,
          limit: 0,
          role_available: true,
          default_role: "reference",
        },
      },
    },
  });

afterEach(() => {
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, "mygo");
});

describe("configuration reference pending uploads", () => {
  test("rejects admission before beginning pending upload", async () => {
    const calls: string[] = [];
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          calls.push(method);
          if (method === "Nodes.AssessConfigReferenceAdmission") {
            return {
              allowed: false,
              reason_code: "kind_limit_reached",
              reason_params: { limit: "1", kind: "image" },
            };
          }
          throw new Error(`Unexpected call: ${method}`);
        },
        on: () => () => {},
      },
    });

    let caught: unknown;
    try {
      await uploadReferenceBrowserFile(
        {
          nodeID: "node-admission",
          projectID: "project",
          config: readyConfig(),
          sourceTypes: {},
          isStillWritable: () => true,
        },
        new File(["x"], "reference.png", { type: "image/png" }),
      );
    } catch (cause) {
      caught = cause;
    }
    expect(isReferenceAdmissionRejectionError(caught)).toBe(true);
    expect(caught instanceof Error ? caught.message : "").toContain(REJECTION);
    expect(calls).toEqual(["Nodes.AssessConfigReferenceAdmission"]);
  });

  test("uploads via Go pending lifecycle and commits planned references", async () => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const uploadedURLs: string[] = [];
    const initialConfig = readyConfig(1);
    const plannedConfig = makeConfig({
      revision: 1,
      references: [
        { id: "slot-pending-1", kind: "independent_asset", source_node_id: "", asset_id: "pending-1", role: "reference" },
      ],
    });
    const savedConfig = { ...plannedConfig, revision: 2, expected_revision: 2 };

    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push({ method, args });
          if (method === "Nodes.AssessConfigReferenceAdmission") return { allowed: true };
          if (method === "Assets.BeginPendingUpload") {
            return makeAsset({ id: "pending-1", kind: "image", name: "reference.png" });
          }
          if (method === "Assets.ImageUploadURL") {
            return "http://127.0.0.1:4567/upload?token=tok";
          }
          if (method === "Nodes.GetNodeConfig") return structuredClone(initialConfig);
          if (method === "Nodes.PlanNodeConfigEdit") return structuredClone(plannedConfig);
          if (method === "Nodes.UpdateNodeConfig") return structuredClone(savedConfig);
          throw new Error(`Unexpected call: ${method}`);
        },
        on: () => () => {},
      },
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      uploadedURLs.push(String(input));
      return {
        ok: true,
        json: async () => makeAsset({ id: "pending-1", kind: "image", name: "reference.png" }),
        text: async () => "",
      } as unknown as Response;
    }) as typeof fetch;

    const result = await uploadReferenceBrowserFile(
      {
        nodeID: "node-1",
        projectID: "project",
        config: initialConfig,
        sourceTypes: {},
        isStillWritable: () => true,
      },
      new File(["bytes"], "reference.png", { type: "image/png" }),
    );

    expect(result?.revision).toBe(2);
    expect(uploadedURLs).toHaveLength(1);
    const parsed = new URL(uploadedURLs[0]!);
    expect(parsed.pathname).toBe("/upload");
    expect(parsed.searchParams.get("asset_id")).toBe("pending-1");
    expect(parsed.searchParams.get("name")).toBe("reference.png");
    expect(calls.map((entry) => entry.method)).toEqual([
      "Nodes.AssessConfigReferenceAdmission",
      "Assets.BeginPendingUpload",
      "Assets.ImageUploadURL",
      "Nodes.GetNodeConfig",
      "Nodes.PlanNodeConfigEdit",
      "Nodes.UpdateNodeConfig",
    ]);
    expect(calls.at(-1)).toEqual({
      method: "Nodes.UpdateNodeConfig",
      args: [
        "node-1",
        {
          expected_revision: 1,
          references: plannedConfig.references,
        },
      ],
    });
  });

  test("marks pending asset failed when HTTP upload fails", async () => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push({ method, args });
          if (method === "Nodes.AssessConfigReferenceAdmission") return { allowed: true };
          if (method === "Assets.BeginPendingUpload") {
            return makeAsset({ id: "pending-fail", kind: "image", name: "broken.png" });
          }
          if (method === "Assets.ImageUploadURL") {
            return "http://127.0.0.1:4567/upload?token=tok";
          }
          if (method === "Assets.FailPendingUpload") {
            return makeAsset({ id: "pending-fail", kind: "image", name: "broken.png" });
          }
          throw new Error(`Unexpected call: ${method}`);
        },
        on: () => () => {},
      },
    });
    globalThis.fetch = (async () =>
      ({
        ok: false,
        text: async () => "upload corrupted",
      }) as unknown as Response) as typeof fetch;

    await expect(
      uploadReferenceBrowserFile(
        {
          nodeID: "node-1",
          projectID: "project",
          config: readyConfig(),
          sourceTypes: {},
          isStillWritable: () => true,
        },
        new File(["bad"], "broken.png", { type: "image/png" }),
      ),
    ).rejects.toThrow("upload corrupted");
    expect(calls.at(-1)).toEqual({
      method: "Assets.FailPendingUpload",
      args: ["pending-fail"],
    });
  });

  test("recovers and binds reference when upload response drops after server committed ready", async () => {
    const calls: string[] = [];
    const initialConfig = readyConfig(1);
    const plannedConfig = makeConfig({
      revision: 1,
      references: [
        { id: "slot-pending-drop", kind: "independent_asset", source_node_id: "", asset_id: "pending-drop", role: "reference" },
      ],
    });
    const savedConfig = { ...plannedConfig, revision: 2, expected_revision: 2 };

    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          calls.push(method);
          if (method === "Nodes.AssessConfigReferenceAdmission") return { allowed: true };
          if (method === "Assets.BeginPendingUpload") {
            return makeAsset({ id: "pending-drop", kind: "image", name: "drop.png", status: "pending" });
          }
          if (method === "Assets.ImageUploadURL") {
            return "http://127.0.0.1:4567/upload?token=tok";
          }
          if (method === "Assets.GetAsset") {
            return makeAsset({
              id: "pending-drop",
              kind: "image",
              name: "drop.png",
              status: "ready",
              blob_id: "blob-ready",
            });
          }
          if (method === "Nodes.GetNodeConfig") return structuredClone(initialConfig);
          if (method === "Nodes.PlanNodeConfigEdit") return structuredClone(plannedConfig);
          if (method === "Nodes.UpdateNodeConfig") return structuredClone(savedConfig);
          throw new Error(`Unexpected call: ${method}`);
        },
        on: () => () => {},
      },
    });
    globalThis.fetch = (async () => {
      throw new Error("connection reset before JSON read");
    }) as unknown as typeof fetch;

    const result = await uploadReferenceBrowserFile(
      {
        nodeID: "node-1",
        projectID: "project",
        config: initialConfig,
        sourceTypes: {},
        isStillWritable: () => true,
      },
      new File(["bytes"], "drop.png", { type: "image/png" }),
    );

    expect(result?.revision).toBe(2);
    expect(calls).toContain("Assets.GetAsset");
    expect(calls).not.toContain("Assets.FailPendingUpload");
  });

  test("deletes ready upload and aborts without updating config when session becomes non-writable", async () => {
    const calls: string[] = [];
    const deleted: string[] = [];
    let writable = true;

    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push(method);
          if (method === "Nodes.AssessConfigReferenceAdmission") return { allowed: true };
          if (method === "Assets.BeginPendingUpload") {
            return makeAsset({ id: "pending-abort", kind: "image", name: "abort.png" });
          }
          if (method === "Assets.ImageUploadURL") {
            return "http://127.0.0.1:4567/upload?token=tok";
          }
          if (method === "Assets.DeleteAsset") {
            deleted.push(String(args[0]));
            return { deleted: true };
          }
          if (method === "Nodes.GetNodeConfig") return readyConfig(1);
          if (method === "Nodes.PlanNodeConfigEdit") return readyConfig(1);
          throw new Error(`Unexpected call: ${method}`);
        },
        on: () => () => {},
      },
    });
    globalThis.fetch = (async () => {
      writable = false;
      return {
        ok: true,
        json: async () => makeAsset({ id: "pending-abort", kind: "image", name: "abort.png" }),
        text: async () => "",
      } as unknown as Response;
    }) as typeof fetch;

    const result = await uploadReferenceBrowserFile(
      {
        nodeID: "node-1",
        projectID: "project",
        config: readyConfig(),
        sourceTypes: {},
        isStillWritable: () => writable,
      },
      new File(["bytes"], "abort.png", { type: "image/png" }),
    );
    expect(result).toBeUndefined();
    expect(deleted).toEqual(["pending-abort"]);
    expect(calls).not.toContain("Nodes.UpdateNodeConfig");
  });

  test("deletes ready upload when session becomes non-writable inside serialized attach", async () => {
    const calls: string[] = [];
    const deleted: string[] = [];
    let writable = true;

    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push(method);
          if (method === "Nodes.AssessConfigReferenceAdmission") return { allowed: true };
          if (method === "Assets.BeginPendingUpload") {
            return makeAsset({ id: "pending-late", kind: "image", name: "late.png" });
          }
          if (method === "Assets.ImageUploadURL") {
            return "http://127.0.0.1:4567/upload?token=tok";
          }
          if (method === "Nodes.GetNodeConfig") return readyConfig(1);
          if (method === "Nodes.PlanNodeConfigEdit") {
            writable = false;
            return readyConfig(1);
          }
          if (method === "Assets.DeleteAsset") {
            deleted.push(String(args[0]));
            return { deleted: true };
          }
          throw new Error(`Unexpected call: ${method}`);
        },
        on: () => () => {},
      },
    });
    globalThis.fetch = (async () =>
      ({
        ok: true,
        json: async () => makeAsset({ id: "pending-late", kind: "image", name: "late.png" }),
        text: async () => "",
      }) as unknown as Response) as typeof fetch;

    const result = await uploadReferenceBrowserFile(
      {
        nodeID: "node-1",
        projectID: "project",
        config: readyConfig(),
        sourceTypes: {},
        isStillWritable: () => writable,
      },
      new File(["bytes"], "late.png", { type: "image/png" }),
    );
    expect(result).toBeUndefined();
    expect(deleted).toEqual(["pending-late"]);
    expect(calls).not.toContain("Nodes.UpdateNodeConfig");
  });

  test("importReferenceLocalPath checks writability before unknown-extension import and cleans up rejected or stale imports", async () => {
    const calls: string[] = [];
    const deleted: string[] = [];

    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push(method);
          if (method === "Assets.ImportMediaFile") {
            return makeAsset({ id: "imported-video", kind: "video", name: "clip" });
          }
          if (method === "Nodes.AssessConfigReferenceAdmission") {
            return { allowed: false, reason_code: "media_not_accepted" };
          }
          if (method === "Assets.DeleteAsset") {
            deleted.push(String(args[0]));
            return { deleted: true };
          }
          throw new Error(`Unexpected call: ${method}`);
        },
        on: () => () => {},
      },
    });

    await expect(
      importReferenceLocalPath(
        {
          nodeID: "node-1",
          projectID: "project",
          config: makeConfig({ reference_admission: { ready: false, kinds: {} } }),
          sourceTypes: {},
          isStillWritable: () => true,
        },
        "/tmp/unknown-ext",
      ),
    ).rejects.toThrow("节点配置尚未加载");
    expect(calls).toEqual([]);

    const rejectionConfig = readyConfig();
    rejectionConfig.reference_admission!.kinds.video = {
      accepted: false,
      used: 0,
      has_limit: false,
      limit: 0,
      role_available: false,
    };
    await expect(
      importReferenceLocalPath(
        {
          nodeID: "node-1",
          projectID: "project",
          config: rejectionConfig,
          sourceTypes: {},
          isStillWritable: () => true,
        },
        "/tmp/unknown-ext",
      ),
    ).rejects.toThrow("当前输入模式不接受该媒体类型");
    expect(deleted).toEqual(["imported-video"]);
    expect(calls).not.toContain("Nodes.UpdateNodeConfig");

    calls.length = 0;
    deleted.length = 0;
    let writable = true;
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push(method);
          if (method === "Assets.ImportMediaFile") {
            writable = false;
            return makeAsset({ id: "imported-stale", kind: "image", name: "img" });
          }
          if (method === "Assets.DeleteAsset") {
            deleted.push(String(args[0]));
            return { deleted: true };
          }
          throw new Error(`Unexpected call: ${method}`);
        },
        on: () => () => {},
      },
    });
    const staleResult = await importReferenceLocalPath(
      {
        nodeID: "node-1",
        projectID: "project",
        config: readyConfig(),
        sourceTypes: {},
        isStillWritable: () => writable,
      },
      "/tmp/unknown-ext",
    );
    expect(staleResult).toBeUndefined();
    expect(deleted).toEqual(["imported-stale"]);
    expect(calls).not.toContain("Nodes.UpdateNodeConfig");
  });

  test("passes reservedKinds to local check and AssessConfigReferenceAdmission", async () => {
    const admissionReqs: unknown[] = [];
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          if (method === "Nodes.AssessConfigReferenceAdmission") {
            admissionReqs.push(args[1]);
            return { allowed: true };
          }
          if (method === "Assets.BeginPendingUpload") {
            return makeAsset({ id: "pending-res", kind: "image", name: "res.png" });
          }
          if (method === "Assets.ImageUploadURL") return "http://127.0.0.1:4567/upload";
          if (method === "Nodes.GetNodeConfig") return readyConfig(1);
          if (method === "Nodes.PlanNodeConfigEdit") return readyConfig(1);
          if (method === "Nodes.UpdateNodeConfig") return readyConfig(2);
          throw new Error(`Unexpected call: ${method}`);
        },
        on: () => () => {},
      },
    });
    globalThis.fetch = (async () =>
      ({
        ok: true,
        json: async () => makeAsset({ id: "pending-res", kind: "image", name: "res.png" }),
        text: async () => "",
      }) as unknown as Response) as typeof fetch;

    const limitedConfig = makeConfig({
      revision: 1,
      reference_admission: {
        ready: true,
        kinds: {
          image: {
            accepted: true,
            used: 1,
            has_limit: true,
            limit: 2,
            role_available: true,
            default_role: "reference",
          },
        },
      },
    });
    await expect(
      uploadReferenceBrowserFile(
        {
          nodeID: "node-1",
          projectID: "project",
          config: limitedConfig,
          sourceTypes: {},
          reservedKinds: { image: 1 },
          isStillWritable: () => true,
        },
        new File(["bytes"], "blocked.png", { type: "image/png" }),
      ),
    ).rejects.toThrow("该输入模式最多支持 2 个图片参考");
    expect(admissionReqs).toEqual([]);

    const unlimitedRes = await uploadReferenceBrowserFile(
      {
        nodeID: "node-1",
        projectID: "project",
        config: readyConfig(1),
        sourceTypes: {},
        reservedKinds: { image: 1 },
        isStillWritable: () => true,
      },
      new File(["bytes"], "ok.png", { type: "image/png" }),
    );
    expect(unlimitedRes?.revision).toBe(2);
    expect(admissionReqs[0]).toMatchObject({ reserved_pending_kinds: { image: 1 } });
  });

  test("flushes the target prompt session before attaching an uploaded reference", async () => {
    const order: string[] = [];
    const gate = Promise.withResolvers<void>();
    const unregister = registerEntityFlusher(
      () => "node-flush",
      async () => {
        order.push("flush");
        await gate.promise;
      },
    );
    try {
      const initialConfig = readyConfig(1);
      const plannedConfig = makeConfig({
        revision: 1,
        references: [
          {
            id: "slot-flush",
            kind: "independent_asset",
            source_node_id: "",
            asset_id: "pending-flush",
            role: "reference",
          },
        ],
      });
      const savedConfig = { ...plannedConfig, revision: 2, expected_revision: 2 };
      Object.assign(globalThis, {
        mygo: {
          call: async (method: string) => {
            if (method === "Nodes.AssessConfigReferenceAdmission") return { allowed: true };
            if (method === "Assets.BeginPendingUpload") {
              return makeAsset({ id: "pending-flush", kind: "image", name: "flush.png" });
            }
            if (method === "Assets.ImageUploadURL") return "http://127.0.0.1:4567/upload";
            if (method === "Nodes.GetNodeConfig") return structuredClone(initialConfig);
            if (method === "Nodes.PlanNodeConfigEdit") return structuredClone(plannedConfig);
            if (method === "Nodes.UpdateNodeConfig") {
              order.push("update");
              return structuredClone(savedConfig);
            }
            throw new Error(`Unexpected call: ${method}`);
          },
          on: () => () => {},
        },
      });
      globalThis.fetch = (async () =>
        ({
          ok: true,
          json: async () => makeAsset({ id: "pending-flush", kind: "image", name: "flush.png" }),
          text: async () => "",
        }) as unknown as Response) as typeof fetch;

      const pending = uploadReferenceBrowserFile(
        {
          nodeID: "node-flush",
          projectID: "project",
          config: initialConfig,
          sourceTypes: {},
          isStillWritable: () => true,
        },
        new File(["bytes"], "flush.png", { type: "image/png" }),
      );
      await flushMicrotasks(3);
      expect(order).toEqual(["flush"]);
      gate.resolve();
      const result = await pending;
      expect(result?.revision).toBe(2);
      expect(order).toEqual(["flush", "update"]);
    } finally {
      gate.resolve();
      unregister();
    }
  });
});
