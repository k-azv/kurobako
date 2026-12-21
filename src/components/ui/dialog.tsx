import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";
import { XIcon } from "./icons";

type DialogSize = "compact" | "default" | "wide" | "stage";

export type DialogContentProps = Omit<
  ComponentProps<typeof DialogPrimitive.Popup>,
  "className" | "children"
> & {
  size?: DialogSize;
  className?: string;
  backdropClassName?: string;
  viewportClassName?: string;
  children?: ReactNode;
};

const DIALOG_SIZE_CLASSES: Record<DialogSize, string | undefined> = {
  compact: "ui-dialog--compact",
  default: undefined,
  wide: "ui-dialog--wide",
  stage: "ui-dialog--stage",
};

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;
export const DialogTitle = DialogPrimitive.Title;
export const DialogDescription = DialogPrimitive.Description;

interface DialogCloseButtonProps extends Omit<
  ComponentProps<typeof DialogPrimitive.Close>,
  "className" | "children"
> {
  className?: string;
}

export function DialogCloseButton({
  className,
  ...props
}: DialogCloseButtonProps): React.JSX.Element {
  return (
    <DialogPrimitive.Close {...props} className={cn("ui-dialog-close", className)}>
      <XIcon size={15} aria-hidden="true" />
    </DialogPrimitive.Close>
  );
}

export interface DialogHeaderProps {
  className?: string;
  closeLabel?: string;
  closeDisabled?: boolean;
  onClose?: () => void;
  children: ReactNode;
}

export function DialogHeader({
  className,
  closeLabel,
  closeDisabled,
  onClose,
  children,
}: DialogHeaderProps): React.JSX.Element {
  let closeControl: ReactNode = null;
  if (closeLabel && onClose) {
    closeControl = (
      <button
        type="button"
        className="ui-dialog-close"
        aria-label={closeLabel}
        disabled={closeDisabled}
        onClick={onClose}
      >
        <XIcon size={15} aria-hidden="true" />
      </button>
    );
  } else if (closeLabel) {
    closeControl = <DialogCloseButton aria-label={closeLabel} disabled={closeDisabled} />;
  }

  return (
    <header className={cn("ui-dialog-header", className)}>
      <div className="min-w-0 flex-1">{children}</div>
      {closeControl}
    </header>
  );
}

export function DialogContent({
  size = "default",
  className,
  backdropClassName,
  viewportClassName,
  onKeyDown,
  ...props
}: DialogContentProps): React.JSX.Element {
  return (
    <DialogPrimitive.Portal>
      {/* 嵌套 Dialog 默认省略 Backdrop，需强制渲染以在其 Portal 内遮住父弹窗 */}
      <DialogPrimitive.Backdrop
        forceRender
        className={["ui-dialog-backdrop", backdropClassName].filter(Boolean).join(" ")}
      />
      <DialogPrimitive.Viewport className={cn("ui-dialog-viewport", viewportClassName)}>
        <DialogPrimitive.Popup
          {...props}
          onKeyDown={(event) => {
            onKeyDown?.(event);
            event.stopPropagation();
          }}
          className={cn("ui-dialog", DIALOG_SIZE_CLASSES[size], className)}
        />
      </DialogPrimitive.Viewport>
    </DialogPrimitive.Portal>
  );
}
