import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { EnsureQueryClientProvider } from "@/api/queries";
import { Dialog } from "@/components/ui/dialog";
import { ProviderManagerDialog, type ProviderSessionGuard } from "./ProviderManagerDialog";

export interface OpenProviderManagerOptions {
  onClose?: () => void;
}

export interface ProviderManagerHandle {
  isOpen: boolean;
  openProviderManager: (options?: OpenProviderManagerOptions) => void;
  closeProviderManager: () => void;
}

export interface ProviderManagerProviderProps {
  children: ReactNode;
}

export type ProviderManagerActions = Omit<ProviderManagerHandle, "isOpen">;

interface ProviderManagerActionsContextValue {
  openForOwner: (owner: symbol, options?: OpenProviderManagerOptions) => void;
  closeForOwner: (owner: symbol) => void;
  releaseOwner: (owner: symbol) => void;
}

const ProviderManagerActionsContext = createContext<ProviderManagerActionsContextValue>({
  openForOwner: () => {},
  closeForOwner: () => {},
  releaseOwner: () => {},
});

const ProviderManagerOpenContext = createContext(false);

export function ProviderManagerProvider({ children }: ProviderManagerProviderProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [dialogEpoch, setDialogEpoch] = useState(0);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const openRef = useRef(open);
  openRef.current = open;
  const activeOwnerRef = useRef<symbol | null>(null);
  const lastOwnerRef = useRef<symbol | null>(null);
  const onCloseRef = useRef<(() => void) | undefined>(undefined);
  const sessionGuardRef = useRef<ProviderSessionGuard | null>(null);

  const commitOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      activeOwnerRef.current = null;
      const callback = onCloseRef.current;
      onCloseRef.current = undefined;
      callback?.();
    }
  }, []);

  const registerSessionGuard = useCallback((guard: ProviderSessionGuard) => {
    sessionGuardRef.current = guard;
    return () => {
      if (sessionGuardRef.current === guard) sessionGuardRef.current = null;
    };
  }, []);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        commitOpenChange(true);
        return;
      }
      if (sessionGuardRef.current) {
        sessionGuardRef.current.requestClose();
        return;
      }
      commitOpenChange(false);
    },
    [commitOpenChange],
  );

  const openForOwner = useCallback((owner: symbol, options?: OpenProviderManagerOptions) => {
    const show = () => {
      if (lastOwnerRef.current !== null && lastOwnerRef.current !== owner) {
        setSessionEpoch((current) => current + 1);
      }
      activeOwnerRef.current = owner;
      lastOwnerRef.current = owner;
      onCloseRef.current = options?.onClose;
      setOpen(true);
    };
    if (openRef.current && activeOwnerRef.current !== owner && sessionGuardRef.current) {
      sessionGuardRef.current.requestSessionChange(show);
      return;
    }
    show();
  }, []);

  const closeForOwner = useCallback(
    (owner: symbol) => {
      if (activeOwnerRef.current === owner) {
        handleOpenChange(false);
      }
    },
    [handleOpenChange],
  );

  const releaseOwner = useCallback((owner: symbol) => {
    if (activeOwnerRef.current === owner) {
      activeOwnerRef.current = null;
      onCloseRef.current = undefined;
      setOpen(false);
    }
    if (lastOwnerRef.current === owner) {
      lastOwnerRef.current = null;
      setDialogEpoch((current) => current + 1);
    }
  }, []);

  const actions = useMemo(
    () => ({
      openForOwner,
      closeForOwner,
      releaseOwner,
    }),
    [closeForOwner, openForOwner, releaseOwner],
  );

  return (
    <EnsureQueryClientProvider>
      <ProviderManagerActionsContext.Provider value={actions}>
        <ProviderManagerOpenContext.Provider value={open}>
          {children}
          <Dialog key={dialogEpoch} open={open} onOpenChange={handleOpenChange}>
            <ProviderManagerDialog
              key={sessionEpoch}
              open={open}
              onClose={() => commitOpenChange(false)}
              registerSessionGuard={registerSessionGuard}
            />
          </Dialog>
        </ProviderManagerOpenContext.Provider>
      </ProviderManagerActionsContext.Provider>
    </EnsureQueryClientProvider>
  );
}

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
