import { useRef, useState, type RefObject } from "react";
import { LoaderCircle } from "@/components/ui/icons";
import { formatPlaybackTime } from "@/features/media/MediaScrubber";
import { translateLibraryError } from "@/lib/errorMessages";
import type { NodeVersion } from "@/mygo";
import type { VersionDeleteResult } from "../canvasVersionCoordinator";
import { VersionDialogShell } from "./VersionDialogShell";
import { VersionVisual, type VersionKind } from "./versionSelectorViews";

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
            {formatPlaybackTime(version.media.duration_ms / 1000)}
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
