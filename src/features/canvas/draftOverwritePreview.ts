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
  draftPreviewBasis,
  sameDraftPreviewBasis,
  type DraftPreviewAsset,
  type DraftPreviewBasis,
  type DraftPreviewPlan,
} from "@/features/configuration/draftOverwrite";
import { DraftPreviewChangedError } from "@/features/configuration/draftControllerTypes";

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
  // flush 只保证本地编辑已落盘；节点连线会随上游内容变化而不递增草稿 revision
  const draft = await load(nodeID);
  controller.initialize(draft);
  return draft;
}

export async function assertDraftPreviewCurrent(
  nodeID: string,
  basis: DraftPreviewBasis,
  load: (nodeID: string) => Promise<NodeDraft>,
): Promise<void> {
  const fresh = await load(nodeID);
  if (!sameDraftPreviewBasis(basis, draftPreviewBasis(fresh))) {
    throw new DraftPreviewChangedError();
  }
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
    basis: draftPreviewBasis(draft),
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
    basis: draftPreviewBasis(draft),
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
        } catch (cause) {
          if (!isMissingAssetError(cause)) throw cause;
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

function isMissingAssetError(cause: unknown): boolean {
  return cause instanceof Error && /^asset:\s*not found\b/i.test(cause.message.trim());
}

function previewAsset(asset: Asset): DraftPreviewAsset {
  return {
    id: asset.id,
    blobID: asset.blob_id,
    name: asset.name,
    kind: asset.kind,
  };
}
