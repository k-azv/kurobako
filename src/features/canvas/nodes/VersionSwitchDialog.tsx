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
import { LoaderCircle } from "@/components/ui/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { translateLibraryError } from "@/lib/errorMessages";
import type { NodeVersion } from "@/api/client";
import {
  DraftPreviewChangedError,
  type DraftPreviewPlan,
} from "@/features/configuration/draftOverwrite";
import { DraftOverwriteSummary } from "@/features/configuration/DraftOverwriteDialog";
import type {
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionSwitchResult,
} from "../draftOverwritePreview";
import { VersionVisual, type VersionKind } from "./versionSelectorViews";

function formatAudioDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
  const rounded = Math.floor(seconds);
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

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
    const frame = requestAnimationFrame(place);
    const dialog = dialogRef.current;
    const observer = dialog ? new ResizeObserver(place) : null;
    if (dialog) observer?.observe(dialog);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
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
        className="version-dialog"
        backdropClassName="version-dialog-backdrop"
        viewportClassName="version-dialog-viewport"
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
        <DialogTitle id={titleID} className="version-dialog-title">
          {title}
        </DialogTitle>
        {description ? (
          <DialogDescription id={descriptionID} className="version-dialog-description">
            {description}
          </DialogDescription>
        ) : null}
        {children}
      </DialogContent>
    </Dialog>
  );
}

export interface VersionSwitchDialogProps {
  anchorRef: RefObject<HTMLDivElement | null>;
  version: NodeVersion;
  onClose: () => void;
  onPreviewApply: () => Promise<DraftPreviewPlan>;
  onConfirm: (applyConfig: boolean, previewPlan?: DraftPreviewPlan) => Promise<VersionSwitchResult>;
  onRetryApply: (
    version: NodeVersion,
    previewPlan?: DraftPreviewPlan,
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
      title={`切换至版本 V${version.version_number}`}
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
        <p className="version-dialog-error" role="alert" data-testid="version-switch-error">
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
        setError(translateLibraryError(cause, "切换版本失败"));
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
        setError(translateLibraryError(cause, "切换版本失败"));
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
  plan: DraftPreviewPlan | null;
  loading: boolean;
  error: string;
  load: () => Promise<DraftPreviewPlan | undefined>;
}

function useVersionPreview(active: boolean, onPreviewApply: () => Promise<DraftPreviewPlan>) {
  const [plan, setPlan] = useState<DraftPreviewPlan | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const source = useRef(onPreviewApply);
  source.current = onPreviewApply;

  const load = useCallback(async (): Promise<DraftPreviewPlan | undefined> => {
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
        setError(translateLibraryError(cause, "读取草稿差异失败"));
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
  loadPreview: () => Promise<DraftPreviewPlan | undefined>,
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
      if (!(cause instanceof DraftPreviewChangedError)) return false;
      setError("草稿已更新，请重新确认覆盖内容");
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
  previewPlan: DraftPreviewPlan | null;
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
  if (partial) {
    return (
      <>
        <p
          className="version-dialog-partial"
          data-status={partial.status}
          data-testid="version-switch-partial"
          role="alert"
        >
          <strong>已选用 V{versionNumber}</strong>
          <span>{partial.message}</span>
        </p>
        {previewLoading ? (
          <p className="version-dialog-preview-status" role="status">
            正在重新读取草稿差异
          </p>
        ) : null}
        {previewError ? (
          <p className="version-dialog-error" role="alert">
            {previewError}
          </p>
        ) : null}
        {previewPlan?.preview ? <DraftOverwriteSummary preview={previewPlan.preview} /> : null}
      </>
    );
  }
  return (
    <>
      <label className="version-dialog-check">
        <input
          type="checkbox"
          data-testid="version-switch-apply-checkbox"
          checked={applyConfig}
          disabled={busy}
          onChange={(event) => onApplyConfigChange(event.target.checked)}
        />
        <span>同时应用此版本配置到草稿</span>
      </label>
      {applyConfig && previewLoading ? (
        <p className="version-dialog-preview-status" role="status">
          正在读取草稿差异
        </p>
      ) : null}
      {previewError ? (
        <p className="version-dialog-error" role="alert">
          {previewError}
        </p>
      ) : null}
      {previewPlan?.preview ? <DraftOverwriteSummary preview={previewPlan.preview} /> : null}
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
  const retryControl = versionSwitchRetryControl(partial, previewRetryRequired);
  const disabled = busy || previewLoading || (!previewRetryRequired && previewBlocked);
  let onClick = onConfirm;
  if (previewRetryRequired) onClick = onRetryPreview;
  else if (partial) onClick = onRetry;
  return (
    <footer className="version-dialog-actions">
      <button
        className="version-dialog-secondary nodrag nowheel"
        type="button"
        data-testid="version-switch-cancel"
        disabled={busy}
        onClick={onClose}
      >
        {partial ? "关闭" : "取消"}
      </button>
      <button
        className="version-dialog-primary nodrag nowheel"
        type="button"
        data-testid={retryControl.testID}
        disabled={disabled}
        aria-busy={busy || previewLoading || (!previewRetryRequired && previewBlocked)}
        onClick={onClick}
      >
        {busy || previewLoading ? <LoaderCircle className="spin" size={12} /> : null}
        <span>{retryControl.label}</span>
      </button>
    </footer>
  );
}

function versionSwitchRetryControl(
  partial: VersionApplyOutcome | null,
  previewRetryRequired: boolean,
): {
  testID: string;
  label: string;
} {
  if (previewRetryRequired) {
    return { testID: "version-switch-retry-preview", label: "重新读取草稿差异" };
  }
  if (!partial) return { testID: "version-switch-confirm", label: "确认切换" };
  if (partial.status === "write-failed") {
    return { testID: "version-switch-retry-apply", label: "仅重试应用配置" };
  }
  return { testID: "version-switch-retry-reload", label: "重新读取画布" };
}

export interface VersionDeleteDialogProps {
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
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const confirm = () => {
    if (busy) return;
    setBusy(true);
    setError("");
    void onConfirm()
      .catch((cause) => {
        setError(translateLibraryError(cause, "删除版本失败"));
      })
      .finally(() => setBusy(false));
  };
  let feedback: React.JSX.Element | null = null;
  if (error) {
    feedback = (
      <p className="version-dialog-error" role="alert" data-testid="version-delete-error">
        {error}
      </p>
    );
  } else if (blockedReason) {
    feedback = (
      <p className="version-dialog-error" role="alert" data-testid="version-delete-blocked">
        {blockedReason}
      </p>
    );
  }

  return (
    <VersionDialogShell
      anchorRef={anchorRef}
      title={`删除版本 V${version.version_number}`}
      description="仅移除此生成版本记录，本项目素材本体仍会保留"
      busy={busy}
      onClose={onClose}
      initialFocus={cancelRef}
      testID="version-delete-dialog"
    >
      <div
        className={`version-dialog-preview${kind === "audio" ? " is-audio" : ""}`}
        data-testid="version-delete-preview"
      >
        <VersionVisual version={version} kind={kind} />
        {kind === "audio" && version.media ? (
          <span className="version-dialog-duration">
            {formatAudioDuration(version.media.duration_ms / 1000)}
          </span>
        ) : null}
      </div>
      {feedback}
      <footer className="version-dialog-actions">
        <button
          ref={cancelRef}
          className="version-dialog-secondary nodrag nowheel"
          type="button"
          data-testid="version-delete-cancel"
          disabled={busy}
          onClick={onClose}
        >
          取消
        </button>
        <button
          className="version-dialog-danger nodrag nowheel"
          type="button"
          data-testid="version-delete-confirm"
          disabled={busy || Boolean(blockedReason)}
          aria-busy={busy}
          onClick={confirm}
        >
          {busy ? <LoaderCircle className="spin" size={12} /> : null}
          <span>删除版本</span>
        </button>
      </footer>
    </VersionDialogShell>
  );
}
