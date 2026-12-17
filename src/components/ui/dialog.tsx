import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

export type DialogContentProps = Omit<
  ComponentProps<typeof DialogPrimitive.Popup>,
  "className" | "children"
> & {
  className?: string;
  backdropClassName?: string;
  viewportClassName?: string;
  children?: ReactNode;
};

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;
export const DialogTitle = DialogPrimitive.Title;
export const DialogDescription = DialogPrimitive.Description;

export function DialogContent({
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
          className={cn("ui-dialog", className)}
        />
      </DialogPrimitive.Viewport>
    </DialogPrimitive.Portal>
  );
}
