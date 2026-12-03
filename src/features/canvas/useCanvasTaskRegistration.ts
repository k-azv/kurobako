import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { TaskGenerationRetryRequest } from "@/features/configuration/NodeConfiguration";

interface CanvasTaskRegistrationOptions {
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  setGenerationRetryRequest: Dispatch<SetStateAction<TaskGenerationRetryRequest | null>>;
  registerTaskDraftOpen: (fn: (nodeID: string) => void) => void;
  registerTaskGenerationRetry: (fn: (nodeID: string) => void) => void;
}

export function useCanvasTaskRegistration({
  setConfigurationNode,
  setGenerationRetryRequest,
  registerTaskDraftOpen,
  registerTaskGenerationRetry,
}: CanvasTaskRegistrationOptions): void {
  const retryRequestSequence = useRef(0);

  useEffect(() => {
    registerTaskDraftOpen((nodeID) => {
      setConfigurationNode(nodeID);
    });
  }, [registerTaskDraftOpen, setConfigurationNode]);

  useEffect(() => {
    registerTaskGenerationRetry((nodeID) => {
      retryRequestSequence.current += 1;
      setConfigurationNode(nodeID);
      setGenerationRetryRequest({
        nodeID,
        requestID: retryRequestSequence.current,
      });
    });
  }, [registerTaskGenerationRetry, setConfigurationNode, setGenerationRetryRequest]);
}

export function useTaskRetryRequestHandled(
  setGenerationRetryRequest: Dispatch<SetStateAction<TaskGenerationRetryRequest | null>>,
): (requestID: number) => void {
  return useCallback(
    (requestID: number) => {
      setGenerationRetryRequest((current) => (current?.requestID === requestID ? null : current));
    },
    [setGenerationRetryRequest],
  );
}
