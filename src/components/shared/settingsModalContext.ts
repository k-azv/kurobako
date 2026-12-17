import { createContext, useCallback, useContext, useEffect, useMemo } from "react";

export type SettingsSection = "general" | "providers";

export interface OpenSettingsOptions {
  section?: SettingsSection;
  providerId?: string;
  onClose?: () => void;
}

interface SettingsModalHandle {
  isOpen: boolean;
  openSettings: (options?: OpenSettingsOptions) => void;
  closeSettings: () => void;
}

export type SettingsModalActions = Omit<SettingsModalHandle, "isOpen">;

export interface SettingsModalActionsContextValue {
  openForOwner: (owner: symbol, options?: OpenSettingsOptions) => void;
  closeForOwner: (owner: symbol) => void;
  releaseOwner: (owner: symbol) => void;
}

export const SettingsModalActionsContext = createContext<SettingsModalActionsContextValue>({
  openForOwner: () => {},
  closeForOwner: () => {},
  releaseOwner: () => {},
});

export const SettingsModalOpenContext = createContext(false);

/** 仅订阅稳定操作句柄，避免模态开关触发宿主重渲染 */
export function useSettingsModalActions(): SettingsModalActions {
  const { openForOwner, closeForOwner, releaseOwner } = useContext(SettingsModalActionsContext);
  const owner = useMemo(() => Symbol("settings-modal-owner"), []);

  useEffect(() => () => releaseOwner(owner), [releaseOwner, owner]);

  const openSettings = useCallback(
    (options?: OpenSettingsOptions) => {
      openForOwner(owner, options);
    },
    [openForOwner, owner],
  );

  const closeSettings = useCallback(() => {
    closeForOwner(owner);
  }, [closeForOwner, owner]);

  return useMemo(
    () => ({
      openSettings,
      closeSettings,
    }),
    [closeSettings, openSettings],
  );
}
