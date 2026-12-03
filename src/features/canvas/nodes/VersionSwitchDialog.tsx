import { useState, type RefObject } from "react";
import { LoaderCircle } from "@/components/ui/icons";
import { translateLibraryError } from "@/lib/errorMessages";
import type { NodeVersion } from "@/mygo";
import type { VersionApplyOutcome, VersionSwitchResult } from "../canvasVersionCoordinator";
import { VersionDialogShell } from "./VersionDialogShell";

export interface VersionSwitchDialogProps {
  anchorRef: RefObject<HTMLDivElement | null>;
  version: NodeVersion;
  onClose: () => void;
  onConfirm: (applyConfig: boolean) => Promise<VersionSwitchResult>;
  onRetryApply: (version: NodeVersion) => Promise<VersionApplyOutcome>;
  onRetryCanvasReload: () => Promise<VersionApplyOutcome>;
}

export function VersionSwitchDialog({
  anchorRef,
  version,
  onClose,
  onConfirm,
  onRetryApply,
  onRetryCanvasReload,
}: VersionSwitchDialogProps): React.JSX.Element {
  const [applyConfig, setApplyConfig] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [partial, setPartial] = useState<VersionApplyOutcome | null>(null);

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
        setError(translateLibraryError(cause, "切换版本失败"));
      })
      .finally(() => setBusy(false));
  };

  const confirm = () => {
    if (busy) return;
    setBusy(true);
    setError("");
    void onConfirm(applyConfig)
      .then((result) => {
        if (!result.apply || result.apply.status === "applied") {
          onClose();
          return;
        }
        setPartial(result.apply);
      })
      .catch((cause) => {
        setError(translateLibraryError(cause, "切换版本失败"));
      })
      .finally(() => setBusy(false));
  };

  const retry = () => {
    if (!partial) return;
    run(() => (partial.status === "write-failed" ? onRetryApply(version) : onRetryCanvasReload()));
  };

  return (
    <VersionDialogShell
      anchorRef={anchorRef}
      title={`切换至版本 V${version.version_number}`}
      busy={busy}
      onClose={onClose}
      testID="version-switch-dialog"
    >
      <VersionSwitchBody
        versionNumber={version.version_number}
        applyConfig={applyConfig}
        busy={busy}
        partial={partial}
        onApplyConfigChange={setApplyConfig}
      />
      {error ? (
        <p className="version-dialog-error" role="alert" data-testid="version-switch-error">
          {error}
        </p>
      ) : null}
      <VersionSwitchFooter
        busy={busy}
        partial={partial}
        onClose={onClose}
        onConfirm={confirm}
        onRetry={retry}
      />
    </VersionDialogShell>
  );
}

function VersionSwitchBody({
  versionNumber,
  applyConfig,
  busy,
  partial,
  onApplyConfigChange,
}: {
  versionNumber: number;
  applyConfig: boolean;
  busy: boolean;
  partial: VersionApplyOutcome | null;
  onApplyConfigChange: (checked: boolean) => void;
}): React.JSX.Element {
  if (partial) {
    return (
      <p
        className="version-dialog-partial"
        data-status={partial.status}
        data-testid="version-switch-partial"
        role="alert"
      >
        <strong>已选用 V{versionNumber}</strong>
        <span>{partial.message}</span>
      </p>
    );
  }
  return (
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
  );
}

function VersionSwitchFooter({
  busy,
  partial,
  onClose,
  onConfirm,
  onRetry,
}: {
  busy: boolean;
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
        disabled={busy}
        aria-busy={busy}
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
