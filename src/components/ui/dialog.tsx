import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../../lib/utils";

export type DialogContentProps = Omit<
  ComponentProps<typeof DialogPrimitive.Popup>,
  "className"
> & {
  className?: string;
  children?: ReactNode;
};

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;
export const DialogTitle = DialogPrimitive.Title;
export const DialogDescription = DialogPrimitive.Description;

export function DialogContent({ className, ...props }: DialogContentProps) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Backdrop className="ui-dialog-backdrop" />
      <DialogPrimitive.Viewport className="ui-dialog-viewport">
        <DialogPrimitive.Popup
          {...props}
          className={cn("ui-dialog", className)}
        />
      </DialogPrimitive.Viewport>
    </DialogPrimitive.Portal>
  );
}
