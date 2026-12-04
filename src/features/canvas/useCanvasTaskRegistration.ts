import { useEffect, type Dispatch, type SetStateAction } from "react";

interface CanvasTaskRegistrationOptions {
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  registerTaskDraftOpen: (fn: (nodeID: string) => void) => void;
}

export function useCanvasTaskRegistration({
  setConfigurationNode,
  registerTaskDraftOpen,
}: CanvasTaskRegistrationOptions): void {
  useEffect(() => {
    registerTaskDraftOpen((nodeID) => {
      setConfigurationNode(nodeID);
    });
  }, [registerTaskDraftOpen, setConfigurationNode]);
}
