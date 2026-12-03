import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { LoaderCircle } from "@/components/ui/icons";
import { translateLibraryError } from "@/lib/errorMessages";
import type { NodeVersion } from "@/mygo";
import { DraftPreviewChangedError } from "@/features/configuration/draftControllerTypes";
import type { DraftPreviewPlan } from "@/features/configuration/draftOverwrite";
import { DraftOverwriteSummary } from "@/features/configuration/DraftOverwriteDialog";
import type { VersionApplyOutcome, VersionSwitchResult } from "../canvasVersionCoordinator";
import { VersionDialogShell } from "./VersionDialogShell";

export interface VersionSwitchDialogProps {
  anchorRef: RefObject<HTMLDivElement | null>;
  version: NodeVersion;
  onClose: () => void;
  onPreviewApply: () => Promise<DraftPreviewPlan>;
  onConfirm: (applyConfig: boolean, previewRevision?: number) => Promise<VersionSwitchResult>;
  onRetryApply: (version: NodeVersion, previewRevision?: number) => Promise<VersionApplyOutcome>;
  onRetryCanvasReload: () => Promise<VersionApplyOutcome>;
}

export function VersionSwitchDialog({
  anchorRef,
  version,
  onClose,
  onPreviewApply,
  onConfirm,
  onRetryApply,
  onRetryCanvasReload,
}: VersionSwitchDialogProps): React.JSX.Element {
  const state = useVersionSwitchDialog({
    version,
    onClose,
    onPreviewApply,
    onConfirm,
    onRetryApply,
    onRetryCanvasReload,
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
        partial={state.partial}
        onClose={onClose}
        onConfirm={state.confirm}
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
}: Omit<VersionSwitchDialogProps, "anchorRef">) {
  const [applyConfig, setApplyConfig] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [partial, setPartial] = useState<VersionApplyOutcome | null>(null);
  const [previewPlan, setPreviewPlan] = useState<DraftPreviewPlan | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const previewRequest = useRef(0);
  const previewSource = useRef(onPreviewApply);
  previewSource.current = onPreviewApply;

  const loadPreview = useCallback(async (): Promise<DraftPreviewPlan | undefined> => {
    const request = ++previewRequest.current;
    setPreviewLoading(true);
    setPreviewError("");
    try {
      const plan = await previewSource.current();
      if (request !== previewRequest.current) return undefined;
      setPreviewPlan(plan);
      return plan;
    } catch (cause) {
      if (request === previewRequest.current) {
        setPreviewPlan(null);
        setPreviewError(translateLibraryError(cause, "读取草稿差异失败"));
      }
      return undefined;
    } finally {
      if (request === previewRequest.current) setPreviewLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!applyConfig) {
      previewRequest.current += 1;
      setPreviewPlan(null);
      setPreviewLoading(false);
      setPreviewError("");
      return;
    }
    void loadPreview();
  }, [applyConfig, loadPreview]);

  const recoverPreview = useCallback(
    (cause: unknown): boolean => {
      if (!(cause instanceof DraftPreviewChangedError)) return false;
      setError("草稿已更新，请重新确认覆盖内容");
      void loadPreview();
      return true;
    },
    [loadPreview],
  );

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
    void onConfirm(applyConfig, applyConfig ? previewPlan?.draftRevision : undefined)
      .then((result) => {
        if (!result.apply || result.apply.status === "applied") {
          onClose();
          return;
        }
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
        ? onRetryApply(version, previewPlan?.draftRevision)
        : onRetryCanvasReload(),
    );
  };

  return {
    applyConfig,
    setApplyConfig,
    busy,
    error,
    partial,
    previewPlan,
    previewLoading,
    previewError,
    previewBlocked: applyConfig && (!previewPlan || previewLoading || Boolean(previewError)),
    confirm,
    retry,
  };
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
}: {
  versionNumber: number;
  applyConfig: boolean;
  busy: boolean;
  previewPlan: DraftPreviewPlan | null;
  previewLoading: boolean;
  previewError: string;
  partial: VersionApplyOutcome | null;
  onApplyConfigChange: (checked: boolean) => void;
}): React.JSX.Element {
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

function VersionSwitchFooter({
  busy,
  previewBlocked,
  partial,
  onClose,
  onConfirm,
  onRetry,
}: {
  busy: boolean;
  previewBlocked: boolean;
  partial: VersionApplyOutcome | null;
  onClose: () => void;
  onConfirm: () => void;
  onRetry: () => void;
}): React.JSX.Element {
  const retryControl = versionSwitchRetryControl(partial);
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
        disabled={busy || previewBlocked}
        aria-busy={busy || previewBlocked}
        onClick={partial ? onRetry : onConfirm}
      >
        {busy ? <LoaderCircle className="spin" size={12} /> : null}
        <span>{retryControl.label}</span>
      </button>
    </footer>
  );
}

function versionSwitchRetryControl(partial: VersionApplyOutcome | null): {
  testID: string;
  label: string;
} {
  if (!partial) return { testID: "version-switch-confirm", label: "确认切换" };
  if (partial.status === "write-failed") {
    return { testID: "version-switch-retry-apply", label: "仅重试应用配置" };
  }
  return { testID: "version-switch-retry-reload", label: "重新读取画布" };
}
