import { describe, expect, test } from "bun:test";
import {
  loadVersionDraftPreviewPlan,
  prepareStableDraft,
  type DraftPreviewRepository,
} from "@/features/canvas/draftOverwritePreview";
import type { NodeDraftController } from "@/features/configuration/nodeDraftController";
import type {
  Asset,
  AssetMetadata,
  ModelCapabilities,
  NodeDraft,
  NodeVersion,
} from "@/mygo";

function draft(
  revision: number,
  references: NodeDraft["references"],
  prompt = "当前草稿",
): NodeDraft {
  return {
    revision,
    expected_revision: revision,
    provider_id: "provider-default",
    provider_name: "默认服务商",
    provider_available: true,
    model_id: "model-default",
    model_available: true,
    input_mode: "reference",
    prompt,
    params: {},
    param_stash: {},
    references,
    errors: [],
    warnings: [],
  };
}

function model(providerID: string, modelID: string): ModelCapabilities {
  return {
    id: modelID,
    label: modelID,
    provider_id: providerID,
    provider_name: providerID,
    preset_id: "",
    protocol: "",
    node_kind: "video",
    supports_cancel: false,
    modes: [
      {
        id: "reference",
        label: "参考",
        roles: { reference: ["image"] },
        role_rules: {},
        limits: {},
        parameter_overrides: {},
      },
    ],
    parameters: [],
    constraints: [],
  };
}

function asset(id: string, blobID: string): Asset {
  return {
    id,
    project_id: "project",
    blob_id: blobID,
    kind: "image",
    name: id,
    created_at: 0,
    media_url: "",
  } as Asset;
}

const version: NodeVersion = {
  id: "version",
  project_id: "project",
  node_id: "node",
  task_id: "task",
  version_number: 2,
  output_asset_id: "output",
  created_at: 0,
  selected: false,
};

function metadata(inputAssetID: string): AssetMetadata {
  return {
    asset_id: "output",
    project_id: "project",
    provider_id: "provider-current",
    model_id: "model-current",
    input_mode: "reference",
    prompt: "版本提示词",
    params_json: "{}",
    created_at: 0,
    inputs: [
      {
        slot_index: 0,
        role: "reference",
        kind: "image",
        name: "历史参考",
        input_asset_id: inputAssetID,
        input_blob_id: "blob-history",
        removed: false,
      },
    ],
  };
}

function repository(getOptionalAsset: () => Promise<Asset>): DraftPreviewRepository {
  return {
    listModels: async () => [
      model("provider-default", "model-default"),
      model("provider-current", "model-current"),
    ],
    resolveProviderModel: async () => model("provider-current", "model-current"),
    getAssetMetadata: async () => metadata("asset-history"),
    getAsset: async (id) => {
      if (id.startsWith("asset-wire")) return asset(id, `blob-${id}`);
      if (id === "asset-history") return getOptionalAsset();
      throw new Error(`unexpected asset ${id}`);
    },
  };
}

const liveDraft = draft(4, [
  {
    kind: "node_reference",
    source_node_id: "source",
    asset_id: "asset-wire",
    role: "reference",
  },
]);

describe("stable draft preview input", () => {
  test("flushes then reloads the live draft instead of reusing the controller cache", async () => {
    let loaded = 0;
    let initialized: NodeDraft | undefined;
    const cached = draft(4, [
      {
        kind: "node_reference",
        source_node_id: "source",
        asset_id: "old-upstream-asset",
        role: "reference",
      },
    ]);
    const controller = {
      flush: async () => {},
      effectiveDraft: () => cached,
      initialize: (value: NodeDraft) => {
        initialized = value;
        return true;
      },
    } as unknown as NodeDraftController;

    await expect(
      prepareStableDraft("node", controller, async () => {
        loaded += 1;
        return liveDraft;
      }),
    ).resolves.toEqual(liveDraft);
    expect(loaded).toBe(1);
    expect(initialized?.references[0]?.asset_id).toBe("asset-wire");
  });

  test("shows the preview basis revision and normalized live wires", async () => {
    const plan = await loadVersionDraftPreviewPlan({
      nodeKind: "video",
      draft: {
        ...liveDraft,
        references: [
          ...liveDraft.references,
          {
            kind: "node_reference",
            source_node_id: "source-2",
            asset_id: "asset-wire-2",
            role: "first_frame",
          },
        ],
      },
      version,
      repository: repository(async () => asset("asset-history", "blob-history")),
    });

    expect(plan.basis).toEqual({
      revision: 4,
      wires: [
        "source\u0000asset-wire\u0000reference",
        "source-2\u0000asset-wire-2\u0000first_frame",
      ],
    });
  });
});

describe("version preview asset freshness", () => {
  test("propagates transient read failures instead of reporting the input as removed", async () => {
    await expect(
      loadVersionDraftPreviewPlan({
        nodeKind: "video",
        draft: liveDraft,
        version,
        repository: repository(async () => {
          throw new Error("asset service is unavailable");
        }),
      }),
    ).rejects.toThrow("asset service is unavailable");
  });

  test("reports only an explicit asset-not-found result as removed", async () => {
    const plan = await loadVersionDraftPreviewPlan({
      nodeKind: "video",
      draft: liveDraft,
      version,
      repository: repository(async () => {
        throw new Error("asset: not found: asset-history");
      }),
    });

    expect(plan.preview?.skipped).toEqual([
      expect.objectContaining({
        name: "历史参考",
        reason: "removed",
      }),
    ]);
  });
});
