import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { cn } from "@/lib/utils";

type PositionerProps = ComponentProps<typeof TooltipPrimitive.Positioner>;

export interface TooltipHintProps {
  label: ReactNode;
  children: ReactElement;
  align?: PositionerProps["align"];
  side?: PositionerProps["side"];
  sideOffset?: number;
  delay?: number;
  disabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  contentClassName?: string;
}

export const TooltipProvider = TooltipPrimitive.Provider;

export function TooltipHint({
  label,
  children,
  align = "center",
  side = "top",
  sideOffset = 8,
  delay,
  disabled,
  open,
  onOpenChange,
  contentClassName,
}: TooltipHintProps): React.JSX.Element {
  return (
    <TooltipPrimitive.Root disabled={disabled} open={open} onOpenChange={onOpenChange}>
      <TooltipPrimitive.Trigger delay={delay} render={children} />
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Positioner
          align={align}
          side={side}
          sideOffset={sideOffset}
          className="ui-tooltip-positioner"
        >
          <TooltipPrimitive.Popup className={cn("ui-tooltip-popup", contentClassName)}>
            {label}
          </TooltipPrimitive.Popup>
        </TooltipPrimitive.Positioner>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}
