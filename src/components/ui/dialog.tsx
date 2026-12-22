import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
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
  onEscapeDismiss?: () => void;
  disableEscapeDismiss?: boolean;
  children?: ReactNode;
};

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;
export const DialogTitle = DialogPrimitive.Title;
export const DialogDescription = DialogPrimitive.Description;

export interface DialogCloseButtonProps extends Omit<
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
  onEscapeDismiss,
  disableEscapeDismiss = false,
  onKeyDown,
  ...props
}: DialogContentProps): React.JSX.Element {
  return (
    <DialogPrimitive.Portal className="ui-dialog-portal">
      {/* 嵌套 Dialog 默认省略 Backdrop，需强制渲染以在其 Portal 内遮住父弹窗 */}
      <DialogPrimitive.Backdrop
        forceRender
        className={cn("ui-dialog-backdrop", backdropClassName)}
      />
      <DialogPrimitive.Viewport className={cn("ui-dialog-viewport", viewportClassName)}>
        <DialogPrimitive.Popup
          {...props}
          onKeyDown={(event) => {
            onKeyDown?.(event);
            if (
              (disableEscapeDismiss || onEscapeDismiss) &&
              event.key === "Escape" &&
              !event.defaultPrevented &&
              !isImeComposingKeyEvent(event.nativeEvent, null)
            ) {
              event.preventDefault();
              event.stopPropagation();
              if (!disableEscapeDismiss) {
                onEscapeDismiss?.();
              }
              return;
            }
            event.stopPropagation();
          }}
          className={cn("ui-dialog", size !== "default" && `ui-dialog--${size}`, className)}
        />
      </DialogPrimitive.Viewport>
    </DialogPrimitive.Portal>
  );
}
