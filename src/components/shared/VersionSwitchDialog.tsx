import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { LoaderCircle } from "@/components/ui/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeMessages, useLocale } from "@/lib/i18n";
import type { NodeVersion } from "@/api/client";
import { isConfigPreviewConflict, type ConfigPreviewPlan } from "@/lib/configOverwrite";
import { ConfigOverwriteSummary } from "./ConfigOverwriteDialog";
import { VersionVisual } from "./MediaAssetVisual";
import { formatPlaybackTime } from "./MediaScrubber";
import type {
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionKind,
  VersionSwitchResult,
} from "./workspaceContracts";

interface VersionDialogShellProps {
  anchorRef: RefObject<HTMLDivElement | null>;
  title: string;
  description?: ReactNode;
  busy: boolean;
  onClose: () => void;
  initialFocus?: RefObject<HTMLElement | null>;
  testID: string;
  children: ReactNode;
}

function VersionDialogShell({
  anchorRef,
  title,
  description,
  busy,
  onClose,
  initialFocus,
  testID,
  children,
}: VersionDialogShellProps): React.JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [placed, setPlaced] = useState(false);
  const titleID = useId();
  const descriptionID = useId();

  useLayoutEffect(() => {
    const place = () => {
      const dialog = dialogRef.current;
      const anchor = anchorRef.current;
      const width = dialog?.offsetWidth || 320;
      const height = dialog?.offsetHeight || 180;
      const margin = 10;
      const anchorRect = anchor?.getBoundingClientRect();
      const anchorLeft = anchorRect?.left ?? window.innerWidth / 2;
      const anchorWidth = anchorRect?.width ?? 0;
      const anchorTop = anchorRect?.top ?? window.innerHeight / 2;
      const anchorBottom = anchorRect?.bottom ?? anchorTop;
      let left = anchorLeft + anchorWidth / 2 - width / 2;
      let top = anchorBottom + 8;
      if (top + height > window.innerHeight - margin) {
        top = anchorTop - height - 8;
      }
      left = Math.min(Math.max(margin, left), Math.max(margin, window.innerWidth - width - margin));
      top = Math.min(Math.max(margin, top), Math.max(margin, window.innerHeight - height - margin));
      setPosition({ left, top });
      setPlaced(true);
    };
    place();
    let frame = requestAnimationFrame(place);
    let scrollFrame = 0;
    const schedulePlace = () => {
      if (scrollFrame !== 0) return;
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        place();
      });
    };
    const dialog = dialogRef.current;
    const observer = dialog ? new ResizeObserver(place) : null;
    if (dialog) observer?.observe(dialog);
    window.addEventListener("resize", schedulePlace);
    window.addEventListener("scroll", schedulePlace, true);
    return () => {
      cancelAnimationFrame(frame);
      if (scrollFrame !== 0) cancelAnimationFrame(scrollFrame);
      frame = 0;
      observer?.disconnect();
      window.removeEventListener("resize", schedulePlace);
      window.removeEventListener("scroll", schedulePlace, true);
    };
  }, [anchorRef]);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        ref={dialogRef}
        className="version-dialog fixed grid max-h-[calc(100vh-20px)] w-[min(320px,calc(100vw-20px))] gap-2.5 overflow-auto rounded-lg bg-elevated px-3.5 pt-3 pb-3.5 text-ink-primary shadow-floating-composer ring-1 ring-inset ring-rim-resting outline-none pointer-events-auto transform-none"
        backdropClassName="version-dialog-backdrop"
        viewportClassName="version-dialog-viewport z-[120] p-0"
        data-testid={testID}
        aria-labelledby={titleID}
        aria-describedby={description ? descriptionID : undefined}
        initialFocus={initialFocus ?? dialogRef}
        finalFocus={() => false}
        tabIndex={-1}
        style={{
          left: position.left,
          top: position.top,
          visibility: placed ? "visible" : "hidden",
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <DialogTitle
          id={titleID}
          className="version-dialog-title m-0 text-sm font-semibold leading-[1.4] tabular-nums text-ink-primary"
        >
          {title}
        </DialogTitle>
        {description ? (
          <DialogDescription
            id={descriptionID}
            className="version-dialog-description -mt-0.5 mb-0 text-xs leading-[1.5] text-ink-secondary"
          >
            {description}
          </DialogDescription>
        ) : null}
        {children}
      </DialogContent>
    </Dialog>
  );
}

interface VersionSwitchDialogProps {
  anchorRef: RefObject<HTMLDivElement | null>;
  version: NodeVersion;
  onClose: () => void;
  onPreviewApply: () => Promise<ConfigPreviewPlan>;
  onConfirm: (
    applyConfig: boolean,
    previewPlan?: ConfigPreviewPlan,
  ) => Promise<VersionSwitchResult>;
  onRetryApply: (
    version: NodeVersion,
    previewPlan?: ConfigPreviewPlan,
  ) => Promise<VersionApplyOutcome>;
  onRetryCanvasReload: () => Promise<VersionApplyOutcome>;
  onSelectionCommitted?: (version: NodeVersion) => void;
}

export function VersionSwitchDialog({
  anchorRef,
  version,
  onClose,
  onPreviewApply,
  onConfirm,
  onRetryApply,
  onRetryCanvasReload,
  onSelectionCommitted,
}: VersionSwitchDialogProps): React.JSX.Element {
  const { messages } = useLocale();
  const state = useVersionSwitchDialog({
    version,
    onClose,
    onPreviewApply,
    onConfirm,
    onRetryApply,
    onRetryCanvasReload,
    onSelectionCommitted,
  });
  return (
    <VersionDialogShell
      anchorRef={anchorRef}
      title={messages.sharedVersionSwitchTitle(version.version_number)}
      busy={state.busy}
      onClose={onClose}
      testID="version-switch-dialog"
    >
      <VersionSwitchBody
        versionNumber={version.version_number}
        applyConfig={state.applyConfig}
        busy={state.busy}
        previewPlan={state.previewPlan}
        previewLoading={state.previewLoading}
        previewError={state.previewError}
        partial={state.partial}
        onApplyConfigChange={state.setApplyConfig}
      />
      {state.error ? (
        <p
          className="m-0 text-[11px] leading-[1.45] tabular-nums text-status-failed"
          role="alert"
          data-testid="version-switch-error"
        >
          {state.error}
        </p>
      ) : null}
      <VersionSwitchFooter
        busy={state.busy}
        previewBlocked={state.previewBlocked}
        previewLoading={state.previewLoading}
        previewRetryRequired={state.previewRetryRequired}
        partial={state.partial}
        onClose={onClose}
        onConfirm={state.confirm}
        onRetryPreview={state.retryPreview}
        onRetry={state.retry}
      />
    </VersionDialogShell>
  );
}

function useVersionSwitchDialog({
  version,
  onClose,
  onPreviewApply,
  onConfirm,
  onRetryApply,
  onRetryCanvasReload,
  onSelectionCommitted,
}: Omit<VersionSwitchDialogProps, "anchorRef">) {
  const [applyConfig, setApplyConfig] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [partial, setPartial] = useState<VersionApplyOutcome | null>(null);
  const preview = useVersionPreview(applyConfig, onPreviewApply);
  const {
    previewRetryRequired,
    setPreviewRetryRequired,
    refreshPreviewForRetry,
    requirePreviewRefresh,
    recoverPreview,
  } = useVersionPreviewRetry(applyConfig, preview.load, setPartial, setError);

  const run = (work: () => Promise<VersionApplyOutcome>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    void work()
      .then((outcome) => {
        if (outcome.status === "applied") {
          onClose();
          return;
        }
        if (outcome.status === "preview-changed") {
          requirePreviewRefresh(outcome);
          return;
        }
        setPreviewRetryRequired(false);
        setPartial(outcome);
      })
      .catch((cause) => {
        if (recoverPreview(cause)) return;
        setError(translateLibraryError(cause, activeMessages().sharedVersionSwitchFailed()));
      })
      .finally(() => setBusy(false));
  };

  const confirm = () => {
    if (busy) return;
    setBusy(true);
    setError("");
    void onConfirm(applyConfig, applyConfig ? (preview.plan ?? undefined) : undefined)
      .then((result) => {
        onSelectionCommitted?.(version);
        if (!result.apply || result.apply.status === "applied") {
          onClose();
          return;
        }
        if (result.apply.status === "preview-changed") {
          requirePreviewRefresh(result.apply);
          return;
        }
        setPreviewRetryRequired(false);
        setPartial(result.apply);
      })
      .catch((cause) => {
        if (recoverPreview(cause)) return;
        setError(translateLibraryError(cause, activeMessages().sharedVersionSwitchFailed()));
      })
      .finally(() => setBusy(false));
  };

  const retry = () => {
    if (!partial) return;
    run(() =>
      partial.status === "write-failed"
        ? onRetryApply(version, preview.plan ?? undefined)
        : onRetryCanvasReload(),
    );
  };

  return {
    applyConfig,
    setApplyConfig,
    busy,
    error,
    partial,
    previewPlan: preview.plan,
    previewLoading: preview.loading,
    previewError: preview.error,
    previewRetryRequired,
    previewBlocked: applyConfig && (!preview.plan || preview.loading || Boolean(preview.error)),
    confirm,
    retry,
    retryPreview: () => {
      if (!busy && !preview.loading) void refreshPreviewForRetry();
    },
  };
}

interface VersionPreviewState {
  plan: ConfigPreviewPlan | null;
  loading: boolean;
  error: string;
  load: () => Promise<ConfigPreviewPlan | undefined>;
}

function useVersionPreview(active: boolean, onPreviewApply: () => Promise<ConfigPreviewPlan>) {
  const [plan, setPlan] = useState<ConfigPreviewPlan | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const source = useRef(onPreviewApply);
  source.current = onPreviewApply;

  const load = useCallback(async (): Promise<ConfigPreviewPlan | undefined> => {
    const sequence = ++request.current;
    setLoading(true);
    setError("");
    try {
      const next = await source.current();
      if (sequence !== request.current) return undefined;
      setPlan(next);
      return next;
    } catch (cause) {
      if (sequence === request.current) {
        setPlan(null);
        setError(translateLibraryError(cause, activeMessages().sharedVersionPreviewLoadFailed()));
      }
      return undefined;
    } finally {
      if (sequence === request.current) setLoading(false);
    }
  }, []);

  const reset = useCallback(() => {
    request.current += 1;
    setPlan(null);
    setLoading(false);
    setError("");
  }, []);

  useEffect(() => {
    if (!active) {
      reset();
      return;
    }
    void load();
  }, [active, load, reset]);

  return { plan, loading, error, load } satisfies VersionPreviewState;
}

function useVersionPreviewRetry(
  applyConfig: boolean,
  loadPreview: () => Promise<ConfigPreviewPlan | undefined>,
  setPartial: Dispatch<SetStateAction<VersionApplyOutcome | null>>,
  setError: Dispatch<SetStateAction<string>>,
) {
  const [previewRetryRequired, setPreviewRetryRequired] = useState(false);
  const refreshPreviewForRetry = useCallback(async (): Promise<boolean> => {
    const plan = await loadPreview();
    if (!plan) return false;
    setPreviewRetryRequired(false);
    setPartial((current) =>
      current?.status === "preview-changed"
        ? { status: "write-failed", message: current.message }
        : current,
    );
    setError("");
    return true;
  }, [loadPreview, setError, setPartial]);
  const requirePreviewRefresh = useCallback(
    (outcome: VersionApplyOutcome) => {
      setPartial(outcome);
      setPreviewRetryRequired(true);
      void refreshPreviewForRetry();
    },
    [refreshPreviewForRetry, setPartial],
  );
  useEffect(() => {
    if (!applyConfig) setPreviewRetryRequired(false);
  }, [applyConfig]);
  const recoverPreview = useCallback(
    (cause: unknown): boolean => {
      if (!isConfigPreviewConflict(cause)) return false;
      setError(activeMessages().sharedConfigPreviewChanged());
      setPreviewRetryRequired(true);
      void refreshPreviewForRetry();
      return true;
    },
    [refreshPreviewForRetry, setError],
  );
  return {
    previewRetryRequired,
    setPreviewRetryRequired,
    refreshPreviewForRetry,
    requirePreviewRefresh,
    recoverPreview,
  };
}

interface VersionSwitchBodyProps {
  versionNumber: number;
  applyConfig: boolean;
  busy: boolean;
  previewPlan: ConfigPreviewPlan | null;
  previewLoading: boolean;
  previewError: string;
  partial: VersionApplyOutcome | null;
  onApplyConfigChange: (checked: boolean) => void;
}

function VersionSwitchBody({
  versionNumber,
  applyConfig,
  busy,
  previewPlan,
  previewLoading,
  previewError,
  partial,
  onApplyConfigChange,
}: VersionSwitchBodyProps): React.JSX.Element {
  const { messages } = useLocale();
  const applyCheckboxID = useId();
  if (partial) {
    return (
      <>
        <p
          className="m-0 rounded-sm bg-status-failed-soft px-2 py-[7px] text-[11px] leading-[1.45] tabular-nums text-status-failed ring-1 ring-inset ring-status-failed-border"
          data-status={partial.status}
          data-testid="version-switch-partial"
          role="alert"
        >
          <strong className="mb-[3px] block font-semibold text-ink-primary">
            {messages.sharedVersionSelectedPartial(versionNumber)}
          </strong>
          <span>{partial.message}</span>
        </p>
        {previewLoading ? (
          <p
            className="m-0 text-[11px] leading-[1.45] tabular-nums text-ink-secondary"
            role="status"
          >
            {messages.sharedVersionReloadingPreview()}
          </p>
        ) : null}
        {previewError ? (
          <p
            className="m-0 text-[11px] leading-[1.45] tabular-nums text-status-failed"
            role="alert"
          >
            {previewError}
          </p>
        ) : null}
        {previewPlan?.preview ? <ConfigOverwriteSummary preview={previewPlan.preview} /> : null}
      </>
    );
  }
  return (
    <>
      <div className="flex items-center gap-2">
        <Checkbox
          id={applyCheckboxID}
          data-testid="version-switch-apply-checkbox"
          checked={applyConfig}
          disabled={busy}
          onCheckedChange={(checked) => onApplyConfigChange(checked)}
        />
        <label
          htmlFor={applyCheckboxID}
          className={cn(
            "cursor-pointer select-none text-xs leading-[1.4] text-ink-secondary",
            busy && "cursor-not-allowed opacity-45",
          )}
        >
          {messages.sharedVersionApplyConfigLabel()}
        </label>
      </div>
      {applyConfig && previewLoading ? (
        <p className="m-0 text-[11px] leading-[1.45] tabular-nums text-ink-secondary" role="status">
          {messages.sharedVersionLoadingPreview()}
        </p>
      ) : null}
      {previewError ? (
        <p className="m-0 text-[11px] leading-[1.45] tabular-nums text-status-failed" role="alert">
          {previewError}
        </p>
      ) : null}
      {previewPlan?.preview ? <ConfigOverwriteSummary preview={previewPlan.preview} /> : null}
    </>
  );
}

interface VersionSwitchFooterProps {
  busy: boolean;
  previewBlocked: boolean;
  previewLoading: boolean;
  previewRetryRequired: boolean;
  partial: VersionApplyOutcome | null;
  onClose: () => void;
  onConfirm: () => void;
  onRetryPreview: () => void;
  onRetry: () => void;
}

function VersionSwitchFooter({
  busy,
  previewBlocked,
  previewLoading,
  previewRetryRequired,
  partial,
  onClose,
  onConfirm,
  onRetryPreview,
  onRetry,
}: VersionSwitchFooterProps): React.JSX.Element {
  const { messages } = useLocale();
  const retryControl = versionSwitchRetryControl(partial, previewRetryRequired, messages);
  const disabled = busy || previewLoading || (!previewRetryRequired && previewBlocked);
  let onClick = onConfirm;
  if (previewRetryRequired) onClick = onRetryPreview;
  else if (partial) onClick = onRetry;
  return (
    <footer className="flex justify-end gap-1.5">
      <Button
        variant="secondary"
        className="nodrag nowheel h-[30px] gap-[5px] px-3.5 text-xs font-semibold text-ink-secondary hover:not-disabled:text-ink-primary disabled:opacity-[0.55]"
        data-testid="version-switch-cancel"
        disabled={busy}
        onClick={onClose}
      >
        {partial ? messages.sharedActionClose() : messages.sharedActionCancel()}
      </Button>
      <Button
        variant="primary"
        className="nodrag nowheel h-[30px] gap-[5px] px-3.5 text-xs font-semibold disabled:opacity-[0.55]"
        data-testid={retryControl.testID}
        disabled={disabled}
        aria-busy={busy || previewLoading || (!previewRetryRequired && previewBlocked)}
        onClick={onClick}
      >
        {busy || previewLoading ? (
          <LoaderCircle className="spin" size={12} aria-hidden="true" />
        ) : null}
        <span>{retryControl.label}</span>
      </Button>
    </footer>
  );
}

function versionSwitchRetryControl(
  partial: VersionApplyOutcome | null,
  previewRetryRequired: boolean,
  messages: ReturnType<typeof activeMessages>,
): {
  testID: string;
  label: string;
} {
  if (previewRetryRequired) {
    return { testID: "version-switch-retry-preview", label: messages.sharedVersionRetryPreview() };
  }
  if (!partial)
    return { testID: "version-switch-confirm", label: messages.sharedVersionConfirmSwitch() };
  if (partial.status === "write-failed") {
    return { testID: "version-switch-retry-apply", label: messages.sharedVersionRetryApply() };
  }
  return { testID: "version-switch-retry-reload", label: messages.sharedReloadCanvas() };
}

interface VersionDeleteDialogProps {
  anchorRef: RefObject<HTMLDivElement | null>;
  version: NodeVersion;
  kind: VersionKind;
  blockedReason?: string;
  onClose: () => void;
  onConfirm: () => Promise<VersionDeleteResult>;
}

export function VersionDeleteDialog({
  anchorRef,
  version,
  kind,
  blockedReason,
  onClose,
  onConfirm,
}: VersionDeleteDialogProps): React.JSX.Element {
  const { messages } = useLocale();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const confirm = () => {
    if (busy) return;
    setBusy(true);
    setError("");
    void onConfirm()
      .catch((cause) => {
        setError(translateLibraryError(cause, activeMessages().sharedVersionDeleteFailed()));
      })
      .finally(() => setBusy(false));
  };
  let feedback: React.JSX.Element | null = null;
  if (error) {
    feedback = (
      <p
        className="m-0 text-[11px] leading-[1.45] tabular-nums text-status-failed"
        role="alert"
        data-testid="version-delete-error"
      >
        {error}
      </p>
    );
  } else if (blockedReason) {
    feedback = (
      <p
        className="m-0 text-[11px] leading-[1.45] tabular-nums text-status-failed"
        role="alert"
        data-testid="version-delete-blocked"
      >
        {blockedReason}
      </p>
    );
  }

  return (
    <VersionDialogShell
      anchorRef={anchorRef}
      title={messages.sharedVersionDeleteTitle(version.version_number)}
      description={messages.sharedVersionDeleteDescription()}
      busy={busy}
      onClose={onClose}
      initialFocus={cancelRef}
      testID="version-delete-dialog"
    >
      <div
        className={cn(
          "relative grid w-full place-items-center overflow-hidden rounded-sm bg-sunken ring-1 ring-inset ring-rim-resting",
          kind === "audio" ? "h-[72px]" : "h-[118px]",
        )}
        data-testid="version-delete-preview"
      >
        <VersionVisual version={version} kind={kind} />
        {kind === "audio" && version.media ? (
          <span className="absolute right-[7px] bottom-1.5 rounded-xs bg-media-overlay px-[5px] py-px font-mono text-[11px] font-semibold tabular-nums text-ink-primary">
            {formatPlaybackTime(version.media.duration_ms / 1000)}
          </span>
        ) : null}
      </div>
      {feedback}
      <footer className="flex justify-end gap-1.5">
        <Button
          ref={cancelRef}
          variant="secondary"
          className="nodrag nowheel h-[30px] gap-[5px] px-3.5 text-xs font-semibold text-ink-secondary hover:not-disabled:text-ink-primary disabled:opacity-[0.55]"
          data-testid="version-delete-cancel"
          disabled={busy}
          onClick={onClose}
        >
          {messages.sharedActionCancel()}
        </Button>
        <Button
          variant="danger"
          className="nodrag nowheel h-[30px] gap-[5px] px-3.5 text-xs font-semibold disabled:opacity-[0.55]"
          data-testid="version-delete-confirm"
          disabled={busy || Boolean(blockedReason)}
          aria-busy={busy}
          onClick={confirm}
        >
          {busy ? <LoaderCircle className="spin" size={12} aria-hidden="true" /> : null}
          <span>{messages.sharedVersionDeleteConfirm()}</span>
        </Button>
      </footer>
    </VersionDialogShell>
  );
}
