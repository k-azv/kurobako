import { useCallback, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { api, type Node, type NodeConfig } from "@/api/client";
import { enqueueEntityWrite, flushEntityWriter } from "@/api/useEntityWriter";
import { formatConfigurationError } from "./ConfigurationControls";
import type { TypeChangeRecovery } from "./configFormHelpers";
import type { PromptEditingSessionResult } from "./usePromptEditingSession";

export interface UseNodeTypeSwitchOptions {
  nodeID: string;
  node: Node | undefined;
  sessionID: RefObject<number>;
  readOnlyRef: RefObject<boolean>;
  configRef: RefObject<NodeConfig | undefined>;
  promptEditingRef: RefObject<PromptEditingSessionResult | null>;
  createReorderChainAborterRef: RefObject<() => () => void>;
  flushPendingCanvasLayouts?: () => Promise<void>;
  isCurrentSession: (session: number) => boolean;
  closeIfMissingNode: (cause: unknown) => boolean;
  applyConfig: (config: NodeConfig) => boolean;
  setNode: Dispatch<SetStateAction<Node | undefined>>;
  setConfig: Dispatch<SetStateAction<NodeConfig | undefined>>;
  setPromptResetEpoch: Dispatch<SetStateAction<number>>;
  setPendingMutations: Dispatch<SetStateAction<number>>;
  setError: Dispatch<SetStateAction<string>>;
  setMutationError: Dispatch<SetStateAction<string>>;
  setHasRetryableMutation: Dispatch<SetStateAction<boolean>>;
  mutationRetryRef: RefObject<(() => void) | null>;
  clearMutationErrorState: () => void;
  reportMutationError: (cause: unknown, expectedSession: number, retryFn?: () => void) => void;
}

export interface NodeTypeSwitchResult {
  typeChangeRecovery: TypeChangeRecovery | null;
  changeNodeType: (kind: string) => void;
  retryTypeChangeRecovery: () => void;
}

export function useNodeTypeSwitch({
  nodeID,
  node,
  sessionID,
  readOnlyRef,
  configRef,
  promptEditingRef,
  createReorderChainAborterRef,
  flushPendingCanvasLayouts,
  isCurrentSession,
  closeIfMissingNode,
  applyConfig,
  setNode,
  setConfig,
  setPromptResetEpoch,
  setPendingMutations,
  setError,
  setMutationError,
  setHasRetryableMutation,
  mutationRetryRef,
  clearMutationErrorState,
  reportMutationError,
}: UseNodeTypeSwitchOptions): NodeTypeSwitchResult {
  const [trackedNodeID, setTrackedNodeID] = useState(nodeID);
  const [typeChangeRecovery, setTypeChangeRecovery] = useState<TypeChangeRecovery | null>(null);
  if (trackedNodeID !== nodeID) {
    setTrackedNodeID(nodeID);
    setTypeChangeRecovery(null);
  }

  const clearTypeSwitchFeedback = useCallback(() => {
    setTypeChangeRecovery(null);
    setError("");
    clearMutationErrorState();
  }, [clearMutationErrorState, setError]);

  const runTypeSwitchRecovery = useCallback(
    async (targetNodeID: string, targetType: string, reloadConfig: boolean, session: number) => {
      if (!reloadConfig) {
        clearTypeSwitchFeedback();
        return;
      }
      try {
        const latest = await api.nodes.getNodeConfig(targetNodeID);
        if (!isCurrentSession(session)) return;
        applyConfig(latest);
        if (promptEditingRef.current?.syncFromServer(latest, true)) {
          setPromptResetEpoch((epoch) => epoch + 1);
        }
        clearTypeSwitchFeedback();
      } catch (failureCause) {
        if (!isCurrentSession(session) || closeIfMissingNode(failureCause)) return;
        const message = formatConfigurationError(failureCause);
        setTypeChangeRecovery({ nodeType: targetType, reloadConfig: true });
        setError(message);
        setMutationError(message);
        setHasRetryableMutation(false);
        mutationRetryRef.current = null;
      }
    },
    [
      applyConfig,
      clearTypeSwitchFeedback,
      closeIfMissingNode,
      isCurrentSession,
      mutationRetryRef,
      promptEditingRef,
      setError,
      setHasRetryableMutation,
      setMutationError,
      setPromptResetEpoch,
    ],
  );

  const changeNodeType = useCallback(
    (kind: string) => {
      if (readOnlyRef.current || !node || node.type_locked || node.type === kind) return;
      const session = sessionID.current;
      clearTypeSwitchFeedback();
      setPendingMutations((count) => count + 1);
      void (async () => {
        try {
          await flushPendingCanvasLayouts?.();
          if (!isCurrentSession(session)) return;
          await flushEntityWriter(nodeID);
          if (!isCurrentSession(session)) return;
          await enqueueEntityWrite(nodeID, async () => {
            if (!isCurrentSession(session) || readOnlyRef.current) return;
            // 在类型切换 IPC 发起前捕获当前重排链，确保切走或关面板后类型切换成功仍中止旧类型排队重排
            const abortNodeReorders = createReorderChainAborterRef.current();
            const changed = await api.nodes.changeNodeType(nodeID, kind);
            abortNodeReorders();
            if (!isCurrentSession(session)) return;
            setNode(changed);
            configRef.current = undefined;
            setConfig(undefined);
            await runTypeSwitchRecovery(nodeID, changed.type, true, session);
          });
        } catch (cause) {
          if (isCurrentSession(session) && !promptEditingRef.current?.error) {
            reportMutationError(cause, session, () => changeNodeType(kind));
          }
        } finally {
          if (isCurrentSession(session)) {
            setPendingMutations((count) => Math.max(0, count - 1));
          }
        }
      })();
    },
    [
      clearTypeSwitchFeedback,
      configRef,
      createReorderChainAborterRef,
      flushPendingCanvasLayouts,
      isCurrentSession,
      node,
      nodeID,
      promptEditingRef,
      readOnlyRef,
      reportMutationError,
      runTypeSwitchRecovery,
      sessionID,
      setConfig,
      setNode,
      setPendingMutations,
    ],
  );

  const retryTypeChangeRecovery = useCallback(() => {
    if (!typeChangeRecovery || readOnlyRef.current) return;
    const session = sessionID.current;
    const { nodeType, reloadConfig } = typeChangeRecovery;
    setError("");
    setPendingMutations((count) => count + 1);
    void enqueueEntityWrite(nodeID, () =>
      runTypeSwitchRecovery(nodeID, nodeType, reloadConfig, session),
    )
      .catch((cause) => reportMutationError(cause, session))
      .finally(() => {
        if (isCurrentSession(session)) {
          setPendingMutations((count) => Math.max(0, count - 1));
        }
      });
  }, [
    isCurrentSession,
    nodeID,
    readOnlyRef,
    reportMutationError,
    runTypeSwitchRecovery,
    sessionID,
    setError,
    setPendingMutations,
    typeChangeRecovery,
  ]);

  return { typeChangeRecovery, changeNodeType, retryTypeChangeRecovery };
}
