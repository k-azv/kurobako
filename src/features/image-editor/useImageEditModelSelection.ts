import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type ModelSummary } from "@/api/client";
import { fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import { modelKey } from "@/components/shared/ModelPicker";

interface ImageEditModelRef {
  readonly provider_id?: string | null;
  readonly model_id?: string | null;
}

/**
 * Resolves the default model via:
 * 1) Source image Asset Metadata generating model
 * 2) Source Node Config model
 * 3) First compatible model in standard catalog order
 * 4) null (caller displays unavailable/protected guidance)
 */
function pickDefaultImageEditModel(input: {
  models: readonly ModelSummary[];
  metadataModel?: ImageEditModelRef | null;
  nodeConfigModel?: ImageEditModelRef | null;
}): ModelSummary | null {
  const findCompatible = (candidate?: ImageEditModelRef | null): ModelSummary | undefined => {
    const providerID = candidate?.provider_id?.trim();
    const modelID = candidate?.model_id?.trim();
    if (!providerID || !modelID) return undefined;
    return input.models.find(
      (model) => model.provider_id === providerID && model.model_id === modelID,
    );
  };
  return (
    findCompatible(input.metadataModel) ??
    findCompatible(input.nodeConfigModel) ??
    input.models[0] ??
    null
  );
}

export interface UseImageEditModelSelectionOptions {
  readonly open: boolean;
  readonly sourceNodeID: string;
  readonly sourceAssetID: string;
  readonly sourceHasMetadata?: boolean;
  readonly minReferenceImages: number;
}

export interface ImageEditModelSelection {
  readonly models: ModelSummary[];
  readonly selectedModel: ModelSummary | null;
  readonly protectedMode: boolean;
  readonly isPending: boolean;
  readonly isError: boolean;
  readonly error: unknown;
  readonly refetch: () => Promise<unknown>;
  readonly selectModel: (providerID: string, modelID: string) => void;
}

export function useImageEditModelSelection({
  open,
  sourceNodeID,
  sourceAssetID,
  sourceHasMetadata,
  minReferenceImages,
}: UseImageEditModelSelectionOptions): ImageEditModelSelection {
  const [manualKey, setManualKey] = useState<string | null>(null);

  useEffect(() => {
    setManualKey(null);
  }, [open, sourceNodeID, sourceAssetID, minReferenceImages]);

  const modelsQuery = useQuery({
    queryKey: queryKeys.providers.imageEditModels(minReferenceImages),
    queryFn: () =>
      fetchWithTopicFreshness("providers", () =>
        api.generation.listImageEditModels(minReferenceImages),
      ),
    enabled: open,
  });

  const shouldFetchMetadata = open && Boolean(sourceAssetID) && sourceHasMetadata !== false;
  const metadataQuery = useQuery({
    queryKey: queryKeys.assets.metadata(sourceAssetID),
    queryFn: () => api.assets.getAssetMetadata(sourceAssetID),
    enabled: shouldFetchMetadata,
  });

  const shouldFetchConfig = open && Boolean(sourceNodeID);
  const configQuery = useQuery({
    queryKey: queryKeys.nodes.config(sourceNodeID),
    queryFn: () => api.nodes.getNodeConfig(sourceNodeID),
    enabled: shouldFetchConfig,
  });

  const models = useMemo(() => modelsQuery.data?.models ?? [], [modelsQuery.data?.models]);
  const protectedMode = Boolean(modelsQuery.data?.protected_mode);

  const defaultModel = useMemo(
    () =>
      pickDefaultImageEditModel({
        models,
        metadataModel: metadataQuery.data
          ? {
              provider_id: metadataQuery.data.provider_id,
              model_id: metadataQuery.data.model_id,
            }
          : null,
        nodeConfigModel: configQuery.data
          ? {
              provider_id: configQuery.data.provider_id,
              model_id: configQuery.data.model_id,
            }
          : null,
      }),
    [configQuery.data, metadataQuery.data, models],
  );

  const selectedModel = useMemo(() => {
    if (manualKey) {
      const matched = models.find((candidate) => modelKey(candidate) === manualKey);
      if (matched) return matched;
    }
    return defaultModel;
  }, [defaultModel, manualKey, models]);

  const selectModel = useCallback((providerID: string, modelID: string) => {
    setManualKey(modelKey({ provider_id: providerID, model_id: modelID }));
  }, []);

  const isPending =
    modelsQuery.isPending ||
    (shouldFetchMetadata && metadataQuery.isPending) ||
    (shouldFetchConfig && configQuery.isPending);

  return {
    models,
    selectedModel,
    protectedMode,
    isPending,
    isError: modelsQuery.isError,
    error: modelsQuery.error,
    refetch: () => modelsQuery.refetch(),
    selectModel,
  };
}
