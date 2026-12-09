import { createContext, useCallback, useContext, useEffect, useMemo } from "react";

export interface OpenProviderManagerOptions {
  onClose?: () => void;
}

export interface ProviderManagerHandle {
  isOpen: boolean;
  openProviderManager: (options?: OpenProviderManagerOptions) => void;
  closeProviderManager: () => void;
}

export type ProviderManagerActions = Omit<ProviderManagerHandle, "isOpen">;

export interface ProviderManagerActionsContextValue {
  openForOwner: (owner: symbol, options?: OpenProviderManagerOptions) => void;
  closeForOwner: (owner: symbol) => void;
  releaseOwner: (owner: symbol) => void;
}

export const ProviderManagerActionsContext = createContext<ProviderManagerActionsContextValue>({
  openForOwner: () => {},
  closeForOwner: () => {},
  releaseOwner: () => {},
});

export const ProviderManagerOpenContext = createContext(false);

/** 仅订阅稳定操作句柄，避免弹窗开关触发宿主重渲染 */
export function useProviderManagerActions(): ProviderManagerActions {
  const { openForOwner, closeForOwner, releaseOwner } = useContext(ProviderManagerActionsContext);
  const owner = useMemo(() => Symbol("provider-manager-owner"), []);

  useEffect(() => () => releaseOwner(owner), [releaseOwner, owner]);

  const openProviderManager = useCallback(
    (options?: OpenProviderManagerOptions) => {
      openForOwner(owner, options);
    },
    [openForOwner, owner],
  );

  const closeProviderManager = useCallback(() => {
    closeForOwner(owner);
  }, [closeForOwner, owner]);

  return useMemo(
    () => ({
      openProviderManager,
      closeProviderManager,
    }),
    [closeProviderManager, openProviderManager],
  );
}

export function useProviderManager(): ProviderManagerHandle {
  const isOpen = useContext(ProviderManagerOpenContext);
  const actions = useProviderManagerActions();
  return useMemo(
    () => ({
      isOpen,
      ...actions,
    }),
    [actions, isOpen],
  );
}
