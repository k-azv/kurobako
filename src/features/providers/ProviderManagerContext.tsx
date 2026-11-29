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
import { ProviderManagerDialog } from "./ProviderManagerDialog";

export interface OpenProviderManagerOptions {
  onClose?: () => void;
}

export interface ProviderManagerHandle {
  isOpen: boolean;
  openProviderManager: (options?: OpenProviderManagerOptions) => void;
  closeProviderManager: () => void;
  releaseOwner: () => void;
}

export interface ProviderManagerProviderProps {
  children: ReactNode;
}

interface ProviderManagerContextValue {
  isOpen: boolean;
  openForOwner: (owner: symbol, options?: OpenProviderManagerOptions) => void;
  closeForOwner: (owner: symbol) => void;
  releaseOwner: (owner: symbol) => void;
}

const ProviderManagerContext = createContext<ProviderManagerContextValue>({
  isOpen: false,
  openForOwner: () => {},
  closeForOwner: () => {},
  releaseOwner: () => {},
});

export function ProviderManagerProvider({ children }: ProviderManagerProviderProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const activeOwnerRef = useRef<symbol | null>(null);
  const lastOwnerRef = useRef<symbol | null>(null);
  const onCloseRef = useRef<(() => void) | undefined>(undefined);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      activeOwnerRef.current = null;
      const callback = onCloseRef.current;
      onCloseRef.current = undefined;
      callback?.();
    }
  }, []);

  const openForOwner = useCallback((owner: symbol, options?: OpenProviderManagerOptions) => {
    // Isolate per-entry form and confirmation state across triggers while retaining a single dialog mount.
    if (lastOwnerRef.current !== null && lastOwnerRef.current !== owner) {
      setSessionEpoch((current) => current + 1);
    }
    activeOwnerRef.current = owner;
    lastOwnerRef.current = owner;
    onCloseRef.current = options?.onClose;
    setOpen(true);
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
      setSessionEpoch((current) => current + 1);
    }
  }, []);

  const value = useMemo(
    () => ({
      isOpen: open,
      openForOwner,
      closeForOwner,
      releaseOwner,
    }),
    [closeForOwner, open, openForOwner, releaseOwner],
  );

  return (
    <ProviderManagerContext.Provider value={value}>
      {children}
      <ProviderManagerDialog key={sessionEpoch} open={open} onOpenChange={handleOpenChange} />
    </ProviderManagerContext.Provider>
  );
}

export function useProviderManager(): ProviderManagerHandle {
  const context = useContext(ProviderManagerContext);
  const owner = useMemo(() => Symbol("provider-manager-owner"), []);

  useEffect(() => () => context.releaseOwner(owner), [context, owner]);

  const openProviderManager = useCallback(
    (options?: OpenProviderManagerOptions) => {
      context.openForOwner(owner, options);
    },
    [context, owner],
  );

  const closeProviderManager = useCallback(() => {
    context.closeForOwner(owner);
  }, [context, owner]);

  const releaseOwner = useCallback(() => {
    context.releaseOwner(owner);
  }, [context, owner]);

  return useMemo(
    () => ({
      isOpen: context.isOpen,
      openProviderManager,
      closeProviderManager,
      releaseOwner,
    }),
    [closeProviderManager, context.isOpen, openProviderManager, releaseOwner],
  );
}
