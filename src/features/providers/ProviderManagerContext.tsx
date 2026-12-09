import { useCallback, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { EnsureQueryClientProvider } from "@/api/queries";
import { Dialog } from "@/components/ui/dialog";
import {
  ProviderManagerActionsContext,
  ProviderManagerOpenContext,
  type OpenProviderManagerOptions,
} from "@/components/shared/providerManagerContext";
import { ProviderManagerDialog, type ProviderSessionGuard } from "./ProviderManagerDialog";

export interface ProviderManagerProviderProps {
  children: ReactNode;
}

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
