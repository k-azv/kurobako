import type { Dispatch, SetStateAction } from "react";
import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactPortal,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { LoaderCircle } from "@/components/ui/icons";
import { translateLibraryError } from "@/lib/errorMessages";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import type { NodeVersion } from "@/mygo";

export interface VersionSwitchDialogProps {
  anchorRef: RefObject<HTMLDivElement | null>;
  version: NodeVersion;
  onClose: () => void;
  onConfirm: (applyConfig: boolean) => Promise<void>;
}

export function VersionSwitchDialog({
  anchorRef,
  version,
  onClose,
  onConfirm,
}: VersionSwitchDialogProps): ReactPortal {
  const [applyConfig, setApplyConfig] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialogRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [placed, setPlaced] = useState(false);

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
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchorRef]);

  useLayoutEffect(() => {
    if (!placed) return;
    const frame = requestAnimationFrame(() => {
      dialogRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [placed]);

  const { handleKeyDown } = createVersionDialogKeyboardHandler(dialogRef, busy, onClose);

  return createPortal(
    <div
      className="version-switch-layer"
      onKeyDown={handleKeyDown}
      onContextMenu={(event) => {
        if (shouldPreserveNativeContextMenu(event.nativeEvent)) {
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDown={(event) => {
        event.stopPropagation();
        if (event.button !== 0 || event.target !== event.currentTarget || busy) return;
        onClose();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div
        ref={dialogRef}
        className="version-switch-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`切换至版本 V${version.version_number}`}
        tabIndex={-1}
        style={{
          left: position.left,
          top: position.top,
          visibility: placed ? "visible" : "hidden",
        }}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <h2 className="version-switch-title">切换至版本 V{version.version_number}</h2>
        <label className="version-switch-check">
          <input
            type="checkbox"
            data-testid="version-switch-apply-checkbox"
            checked={applyConfig}
            disabled={busy}
            onChange={(event) => setApplyConfig(event.target.checked)}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
          />
          <span>同时应用此版本配置到草稿</span>
        </label>
        {error ? (
          <p className="version-switch-error" role="alert">
            {error}
          </p>
        ) : null}
        {renderVersionSwitchActions({ busy, onClose, setBusy, setError, onConfirm, applyConfig })}
      </div>
    </div>,
    document.body,
  );
}

function focusableElements(dialog: HTMLElement): HTMLElement[] {
  return Array.from(
    dialog.querySelectorAll<HTMLElement>(
      "button:not([disabled]), input:not([disabled]), select:not([disabled]), " +
        "textarea:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])",
    ),
  ).filter((element) => element.getClientRects().length > 0);
}

interface RenderVersionSwitchActionsProps {
  busy: boolean;
  onClose: () => void;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string>>;
  onConfirm: (applyConfig: boolean) => Promise<void>;
  applyConfig: boolean;
}

function renderVersionSwitchActions({
  busy,
  onClose,
  setBusy,
  setError,
  onConfirm,
  applyConfig,
}: RenderVersionSwitchActionsProps) {
  return (
    <footer className="version-switch-actions">
      <button
        className="version-switch-secondary nodrag nowheel"
        type="button"
        data-testid="version-switch-cancel"
        disabled={busy}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        取消
      </button>
      <button
        className="version-switch-primary nodrag nowheel"
        type="button"
        data-testid="version-switch-confirm"
        disabled={busy}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          if (busy) return;
          setBusy(true);
          setError("");
          void onConfirm(applyConfig)
            .catch((cause) => {
              setError(translateLibraryError(cause, "切换版本失败"));
            })
            .finally(() => setBusy(false));
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        {busy ? <LoaderCircle className="spin" size={12} /> : null}
        <span>确认切换</span>
      </button>
    </footer>
  );
}

function createVersionDialogKeyboardHandler(
  dialogRef: RefObject<HTMLDivElement | null>,
  busy: boolean,
  onClose: () => void,
) {
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const dialog = dialogRef.current;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      if (shouldPreserveNativeContextMenuForKeyboard(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onClose();
      return;
    }
    if (event.key !== "Tab" || !dialog) return;
    const focusable = focusableElements(dialog);
    if (!focusable.length) {
      event.preventDefault();
      event.stopPropagation();
      dialog.focus({ preventScroll: true });
      return;
    }
    const active = document.activeElement;
    const currentIndex = focusable.findIndex((element) => element === active);
    let nextIndex: number;
    if (event.shiftKey) {
      nextIndex = currentIndex <= 0 ? focusable.length - 1 : currentIndex - 1;
    } else {
      nextIndex = currentIndex < 0 || currentIndex === focusable.length - 1 ? 0 : currentIndex + 1;
    }
    event.preventDefault();
    event.stopPropagation();
    focusable[nextIndex]?.focus({ preventScroll: true });
  };
  return { handleKeyDown };
}
