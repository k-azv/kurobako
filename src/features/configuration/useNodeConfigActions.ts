import { useCallback, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { api, type ModelSummary, type NodeConfig } from "@/api/client";
import { queryKeys } from "@/api/queries";
import { enqueueEntityWrite, flushEntityWriter } from "@/api/useEntityWriter";
import { formatConfigurationError } from "./ConfigurationControls";

export interface UseNodeConfigActionsOptions {
  nodeID: string;
  models: ModelSummary[];
  sessionID: RefObject<number>;
  configRef: RefObject<NodeConfig | undefined>;
  readOnlyRef: RefObject<boolean>;
  queryClient: QueryClient;
  isCurrentSession: (session: number) => boolean;
  closeIfMissingNode: (cause: unknown) => boolean;
  runConfigMutation: (
    mutate: (targetNodeID: string) => Promise<NodeConfig>,
    expectedSession: number,
    retryFn?: () => void,
  ) => Promise<NodeConfig | undefined>;
  loadNodeAndConfig: (session: number, isRefresh: boolean) => Promise<void>;
  clearMutationErrorState: () => void;
  setError: Dispatch<SetStateAction<string>>;
  setPendingModelSwitchCount: Dispatch<SetStateAction<number>>;
}

export interface NodeConfigActionsResult {
  enablingModel: boolean;
  changeModel: (providerID: string, modelID: string) => void;
  changeInputMode: (nextModeID: string) => void;
  changeParameter: (key: string, value: string) => void;
  changeCandidateCount: (count: number) => void;
  enableDisabledModel: () => void;
}

export function useNodeConfigActions(
  options: UseNodeConfigActionsOptions,
): NodeConfigActionsResult {
  const {
    nodeID,
    models,
    sessionID,
    configRef,
    readOnlyRef,
    queryClient,
    isCurrentSession,
    closeIfMissingNode,
    runConfigMutation,
    loadNodeAndConfig,
    clearMutationErrorState,
    setError,
    setPendingModelSwitchCount,
  } = options;

  const [trackedNodeID, setTrackedNodeID] = useState(nodeID);
  const [enablingModel, setEnablingModel] = useState(false);
  if (trackedNodeID !== nodeID) {
    setTrackedNodeID(nodeID);
    setEnablingModel(false);
  }

  const changeModel = useCallback(
    (providerID: string, modelID: string) => {
      const session = sessionID.current;
      const nextModel = models.find(
        (candidate) => candidate.provider_id === providerID && candidate.model_id === modelID,
      );
      if (!configRef.current || !nextModel || readOnlyRef.current) return;
      setPendingModelSwitchCount((count) => count + 1);
      void runConfigMutation(
        (targetNodeID) =>
          api.nodes.updateNodeConfig(targetNodeID, {
            provider_id: providerID,
            model_id: modelID,
          }),
        session,
        () => changeModel(providerID, modelID),
      )
        .catch(() => {})
        .finally(() => {
          if (isCurrentSession(session)) {
            setPendingModelSwitchCount((count) => Math.max(0, count - 1));
          }
        });
    },
    [
      configRef,
      isCurrentSession,
      models,
      readOnlyRef,
      runConfigMutation,
      sessionID,
      setPendingModelSwitchCount,
    ],
  );

  const changeInputMode = useCallback(
    (nextModeID: string) => {
      const session = sessionID.current;
      const currentConfig = configRef.current;
      if (!currentConfig || readOnlyRef.current) return;
      const expectedProviderID = currentConfig.provider_id;
      const expectedModelID = currentConfig.model_id;
      void runConfigMutation(
        (targetNodeID) =>
          api.nodes.updateNodeConfig(targetNodeID, {
            input_mode: nextModeID,
            expected_provider_id: expectedProviderID,
            expected_model_id: expectedModelID,
          }),
        session,
        () => changeInputMode(nextModeID),
      ).catch(() => {});
    },
    [configRef, readOnlyRef, runConfigMutation, sessionID],
  );

  const changeParameter = useCallback(
    (key: string, value: string) => {
      const session = sessionID.current;
      const currentConfig = configRef.current;
      if (!currentConfig || readOnlyRef.current) return;
      const expectedProviderID = currentConfig.provider_id;
      const expectedModelID = currentConfig.model_id;
      void runConfigMutation(
        (targetNodeID) =>
          api.nodes.updateNodeConfig(targetNodeID, {
            params: { [key]: value },
            expected_provider_id: expectedProviderID,
            expected_model_id: expectedModelID,
          }),
        session,
        () => changeParameter(key, value),
      ).catch(() => {});
    },
    [configRef, readOnlyRef, runConfigMutation, sessionID],
  );

  const changeCandidateCount = useCallback(
    (count: number) => {
      const session = sessionID.current;
      if (!configRef.current || readOnlyRef.current) return;
      void runConfigMutation(
        (targetNodeID) =>
          api.nodes.updateNodeConfig(targetNodeID, {
            candidate_count: count,
          }),
        session,
        () => changeCandidateCount(count),
      ).catch(() => {});
    },
    [configRef, readOnlyRef, runConfigMutation, sessionID],
  );

  const enableDisabledModel = useCallback(() => {
    const session = sessionID.current;
    const currentConfig = configRef.current;
    if (!currentConfig || enablingModel) return;
    const providerID = currentConfig.provider_id;
    const modelID = currentConfig.model_id;
    if (!providerID || !modelID) return;
    setError("");
    clearMutationErrorState();
    setEnablingModel(true);
    void (async () => {
      try {
        await flushEntityWriter(nodeID);
        if (!isCurrentSession(session)) return;
        await api.generation.enableProviderModel(providerID, modelID);
        if (!isCurrentSession(session)) return;
        await queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
        await enqueueEntityWrite(nodeID, async () => {
          if (!isCurrentSession(session)) return;
          await loadNodeAndConfig(session, true);
        });
      } catch (cause) {
        if (!isCurrentSession(session) || closeIfMissingNode(cause)) return;
        setError(formatConfigurationError(cause));
      } finally {
        if (isCurrentSession(session)) setEnablingModel(false);
      }
    })();
  }, [
    clearMutationErrorState,
    closeIfMissingNode,
    configRef,
    enablingModel,
    isCurrentSession,
    loadNodeAndConfig,
    nodeID,
    queryClient,
    sessionID,
    setError,
  ]);

  return {
    enablingModel,
    changeModel,
    changeInputMode,
    changeParameter,
    changeCandidateCount,
    enableDisabledModel,
  };
}
