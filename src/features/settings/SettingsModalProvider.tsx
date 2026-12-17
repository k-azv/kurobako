import { useCallback, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { EnsureQueryClientProvider } from "@/api/queries";
import { Dialog } from "@/components/ui/dialog";
import {
  SettingsLeaveGuardContext,
  SettingsModalActionsContext,
  SettingsModalOpenContext,
  type OpenSettingsOptions,
  type SettingsLeaveGuard,
  type SettingsSection,
} from "@/components/shared/settingsModalContext";
import { isConnectedFocusable } from "@/lib/focus";
import { ProviderRecoveryNotice } from "./ProviderRecoveryNotice";
import { SettingsModal } from "./SettingsModal";

export { useRegisterSettingsLeaveGuard } from "@/components/shared/settingsModalContext";

export interface SettingsModalProviderProps {
  children: ReactNode;
}

export function SettingsModalProvider({ children }: SettingsModalProviderProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState<SettingsSection>("general");
  const [targetProviderId, setTargetProviderId] = useState<string | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [dialogEpoch, setDialogEpoch] = useState(0);

  const openRef = useRef(open);
  openRef.current = open;
  const sectionRef = useRef(section);
  sectionRef.current = section;
  const activeOwnerRef = useRef<symbol | null>(null);
  const lastOwnerRef = useRef<symbol | null>(null);
  const onCloseRef = useRef<(() => void) | undefined>(undefined);
  const customCloseRef = useRef(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const restoreFocusDisabledRef = useRef(false);
  const leaveGuardRef = useRef<SettingsLeaveGuard | null>(null);

  const runGuarded = useCallback((proceed: () => void) => {
    if (leaveGuardRef.current) {
      leaveGuardRef.current.guardLeave(proceed);
      return;
    }
    proceed();
  }, []);

  const registerLeaveGuard = useCallback((guard: SettingsLeaveGuard) => {
    leaveGuardRef.current = guard;
    return () => {
      if (leaveGuardRef.current === guard) leaveGuardRef.current = null;
    };
  }, []);

  const commitClose = useCallback(() => {
    openRef.current = false;
    setOpen(false);
    activeOwnerRef.current = null;
    const callback = onCloseRef.current;
    onCloseRef.current = undefined;
    callback?.();
  }, []);

  const requestClose = useCallback(() => {
    if (!openRef.current) return;
    runGuarded(commitClose);
  }, [commitClose, runGuarded]);

  const applyOpen = useCallback((owner: symbol, options?: OpenSettingsOptions) => {
    if (!openRef.current) {
      returnFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    if (lastOwnerRef.current !== null && lastOwnerRef.current !== owner) {
      setSessionEpoch((current) => current + 1);
    }
    activeOwnerRef.current = owner;
    lastOwnerRef.current = owner;
    onCloseRef.current = options?.onClose;
    customCloseRef.current = options?.onClose !== undefined;
    restoreFocusDisabledRef.current = false;
    setSection(options?.section ?? "general");
    setTargetProviderId(options?.providerId ?? null);
    openRef.current = true;
    setOpen(true);
  }, []);

  const openForOwner = useCallback(
    (owner: symbol, options?: OpenSettingsOptions) => {
      if (openRef.current) {
        runGuarded(() => applyOpen(owner, options));
        return;
      }
      applyOpen(owner, options);
    },
    [applyOpen, runGuarded],
  );

  const closeForOwner = useCallback(
    (owner: symbol) => {
      if (activeOwnerRef.current !== owner) return;
      requestClose();
    },
    [requestClose],
  );

  const releaseOwner = useCallback((owner: symbol) => {
    if (activeOwnerRef.current === owner) {
      activeOwnerRef.current = null;
      onCloseRef.current = undefined;
      customCloseRef.current = false;
      returnFocusRef.current = null;
      restoreFocusDisabledRef.current = true;
      openRef.current = false;
      setOpen(false);
    }
    if (lastOwnerRef.current === owner) {
      lastOwnerRef.current = null;
      setDialogEpoch((current) => current + 1);
    }
  }, []);

  const changeSection = useCallback(
    (nextSection: SettingsSection) => {
      if (sectionRef.current === nextSection) return;
      runGuarded(() => setSection(nextSection));
    },
    [runGuarded],
  );

  const resolveFinalFocus = useCallback((): boolean | HTMLElement => {
    if (restoreFocusDisabledRef.current || customCloseRef.current) return false;
    const target = returnFocusRef.current;
    return isConnectedFocusable(target) ? target : false;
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
      <SettingsModalActionsContext.Provider value={actions}>
        <SettingsModalOpenContext.Provider value={open}>
          <SettingsLeaveGuardContext.Provider value={registerLeaveGuard}>
            {children}
            <ProviderRecoveryNotice />
            <Dialog key={dialogEpoch} open={open} onOpenChange={(next) => !next && requestClose()}>
              <SettingsModal
                key={sessionEpoch}
                section={section}
                targetProviderId={targetProviderId}
                onSectionChange={changeSection}
                onClose={requestClose}
                finalFocus={resolveFinalFocus}
              />
            </Dialog>
          </SettingsLeaveGuardContext.Provider>
        </SettingsModalOpenContext.Provider>
      </SettingsModalActionsContext.Provider>
    </EnsureQueryClientProvider>
  );
}
