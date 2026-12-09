import { afterEach, describe, expect, test } from "bun:test";
import {
  isReferenceAdmissionRejectionError,
  uploadReferenceBrowserFile,
} from "@/features/configuration/configurationReferences";
import { makeAsset, makeDraft } from "./helpers/factories";

const REJECTION = "该输入模式最多支持 1 个图片参考";
const originalFetch = globalThis.fetch;
const readyDraft = (revision = 1) =>
  makeDraft({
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
          if (method === "Nodes.AssessDraftReferenceAdmission") {
            return { allowed: false, reason: REJECTION };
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
          draft: readyDraft(),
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
    expect(calls).toEqual(["Nodes.AssessDraftReferenceAdmission"]);
  });

  test("uploads via Go pending lifecycle and commits planned references", async () => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const uploadedURLs: string[] = [];
    const initialDraft = readyDraft(1);
    const plannedDraft = makeDraft({
      revision: 1,
      references: [
        { kind: "independent_asset", source_node_id: "", asset_id: "pending-1", role: "reference" },
      ],
    });
    const savedDraft = { ...plannedDraft, revision: 2, expected_revision: 2 };

    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          calls.push({ method, args });
          if (method === "Nodes.AssessDraftReferenceAdmission") return { allowed: true };
          if (method === "Assets.BeginPendingUpload") {
            return makeAsset({ id: "pending-1", kind: "image", name: "reference.png" });
          }
          if (method === "Assets.ImageUploadURL") {
            return "http://127.0.0.1:4567/upload?token=tok";
          }
          if (method === "Nodes.GetNodeDraft") return structuredClone(initialDraft);
          if (method === "Nodes.PlanNodeDraftEdit") return structuredClone(plannedDraft);
          if (method === "Nodes.UpdateNodeConfig") return structuredClone(savedDraft);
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
        draft: initialDraft,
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
      "Nodes.AssessDraftReferenceAdmission",
      "Assets.BeginPendingUpload",
      "Assets.ImageUploadURL",
      "Nodes.GetNodeDraft",
      "Nodes.PlanNodeDraftEdit",
      "Nodes.UpdateNodeConfig",
    ]);
    expect(calls.at(-1)).toEqual({
      method: "Nodes.UpdateNodeConfig",
      args: [
        "node-1",
        {
          expected_revision: 1,
          references: plannedDraft.references,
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
          if (method === "Nodes.AssessDraftReferenceAdmission") return { allowed: true };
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
          draft: readyDraft(),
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
    const initialDraft = readyDraft(1);
    const plannedDraft = makeDraft({
      revision: 1,
      references: [
        { kind: "independent_asset", source_node_id: "", asset_id: "pending-drop", role: "reference" },
      ],
    });
    const savedDraft = { ...plannedDraft, revision: 2, expected_revision: 2 };

    Object.assign(globalThis, {
      mygo: {
        call: async (method: string) => {
          calls.push(method);
          if (method === "Nodes.AssessDraftReferenceAdmission") return { allowed: true };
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
          if (method === "Nodes.GetNodeDraft") return structuredClone(initialDraft);
          if (method === "Nodes.PlanNodeDraftEdit") return structuredClone(plannedDraft);
          if (method === "Nodes.UpdateNodeConfig") return structuredClone(savedDraft);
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
        draft: initialDraft,
        sourceTypes: {},
        isStillWritable: () => true,
      },
      new File(["bytes"], "drop.png", { type: "image/png" }),
    );

    expect(result?.revision).toBe(2);
    expect(calls).toContain("Assets.GetAsset");
    expect(calls).not.toContain("Assets.FailPendingUpload");
  });
});
