import {
  Assets,
  Generation,
  type Asset,
  type NodeDraft,
  type NodeVersion,
  type SavedPrompt,
} from "@/mygo";
import type { NodeDraftController } from "@/features/configuration/nodeDraftController";
import {
  computeSavedPromptDraftPreview,
  computeVersionDraftPreview,
  defaultDraftSelection,
  type DraftPreviewAsset,
  type DraftPreviewPlan,
} from "@/features/configuration/draftOverwrite";

export interface DraftPreviewRepository {
  listModels(nodeKind: string): Promise<Awaited<ReturnType<typeof Generation.listModels>>>;
  resolveProviderModel: typeof Generation.resolveProviderModel;
  getAssetMetadata: typeof Assets.getAssetMetadata;
  getAsset: typeof Assets.getAsset;
}

export const liveDraftPreviewRepository: DraftPreviewRepository = {
  listModels: Generation.listModels,
  resolveProviderModel: Generation.resolveProviderModel,
  getAssetMetadata: Assets.getAssetMetadata,
  getAsset: Assets.getAsset,
};

interface VersionPreviewRequest {
  nodeKind: string;
  draft: NodeDraft;
  version: NodeVersion;
  repository?: DraftPreviewRepository;
}

interface SavedPromptPreviewRequest {
  nodeKind: string;
  draft: NodeDraft;
  prompt: SavedPrompt;
  repository?: DraftPreviewRepository;
}

export async function prepareStableDraft(
  nodeID: string,
  controller: NodeDraftController,
  load: (nodeID: string) => Promise<NodeDraft>,
): Promise<NodeDraft> {
  await controller.flush();
  let draft = controller.effectiveDraft();
  if (!draft) {
    const loaded = await load(nodeID);
    controller.initialize(loaded);
    draft = controller.effectiveDraft() ?? loaded;
  }
  return draft;
}

export async function loadVersionDraftPreviewPlan({
  nodeKind,
  draft,
  version,
  repository = liveDraftPreviewRepository,
}: VersionPreviewRequest): Promise<DraftPreviewPlan> {
  const [models, metadata] = await Promise.all([
    repository.listModels(nodeKind),
    repository.getAssetMetadata(version.output_asset_id),
  ]);
  if (!metadata) throw new Error("生成版本缺少素材元数据");
  const currentModel = findModel(models, draft.provider_id, draft.model_id);
  const incomingModel = await resolveIncomingModel(
    repository,
    metadata.provider_id,
    metadata.model_id,
    nodeKind,
  );
  const requiredAssetIDs = draft.references.map((slot) => slot.asset_id).filter(Boolean);
  const optionalAssetIDs = metadata.inputs
    .filter((input) => !input.removed && input.kind !== "text")
    .map((input) => input.input_asset_id)
    .filter(Boolean);
  const assets = await loadAssets(repository, requiredAssetIDs, optionalAssetIDs);
  return {
    draftRevision: draft.revision,
    preview: computeVersionDraftPreview({
      draft,
      defaults: defaultDraftSelection(models),
      currentModel,
      incomingModel,
      versionNumber: version.version_number,
      metadata,
      assets,
    }),
  };
}

export async function loadSavedPromptDraftPreviewPlan({
  nodeKind,
  draft,
  prompt,
  repository = liveDraftPreviewRepository,
}: SavedPromptPreviewRequest): Promise<DraftPreviewPlan> {
  const models = await repository.listModels(nodeKind);
  const currentModel = findModel(models, draft.provider_id, draft.model_id);
  const incomingModel = await resolveIncomingModel(
    repository,
    prompt.provider_id,
    prompt.model_id,
    nodeKind,
  );
  const requiredAssetIDs = draft.references.map((slot) => slot.asset_id).filter(Boolean);
  const assets = await loadAssets(repository, requiredAssetIDs, []);
  return {
    draftRevision: draft.revision,
    preview: computeSavedPromptDraftPreview({
      draft,
      defaults: defaultDraftSelection(models),
      currentModel,
      incomingModel,
      prompt,
      assets,
    }),
  };
}

function findModel(
  models: Awaited<ReturnType<DraftPreviewRepository["listModels"]>>,
  providerID: string,
  modelID: string,
) {
  return models.find((model) => model.provider_id === providerID && model.id === modelID);
}

async function resolveIncomingModel(
  repository: DraftPreviewRepository,
  providerID: string,
  modelID: string,
  nodeKind: string,
) {
  if (!providerID || !modelID) return undefined;
  try {
    return await repository.resolveProviderModel(providerID, modelID, nodeKind);
  } catch {
    return undefined;
  }
}

async function loadAssets(
  repository: DraftPreviewRepository,
  requiredIDs: string[],
  optionalIDs: string[],
): Promise<Record<string, DraftPreviewAsset>> {
  const uniqueRequired = [...new Set(requiredIDs)];
  const uniqueOptional = [...new Set(optionalIDs)].filter((id) => !uniqueRequired.includes(id));
  const [required, optional] = await Promise.all([
    Promise.all(uniqueRequired.map((id) => repository.getAsset(id))),
    Promise.all(
      uniqueOptional.map(async (id) => {
        try {
          return await repository.getAsset(id);
        } catch {
          return null;
        }
      }),
    ),
  ]);
  const assets: Record<string, DraftPreviewAsset> = {};
  for (const asset of [...required, ...optional]) {
    if (asset) assets[asset.id] = previewAsset(asset);
  }
  return assets;
}

function previewAsset(asset: Asset): DraftPreviewAsset {
  return {
    id: asset.id,
    blobID: asset.blob_id,
    name: asset.name,
    kind: asset.kind,
  };
}
