import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

type PositionerProps = ComponentProps<typeof TooltipPrimitive.Positioner>;

export type TooltipContentProps = Omit<ComponentProps<typeof TooltipPrimitive.Popup>, "className"> &
  Pick<PositionerProps, "align" | "side" | "sideOffset"> & {
    className?: string;
    children?: ReactNode;
  };

export const TooltipProvider = TooltipPrimitive.Provider;
export const Tooltip = TooltipPrimitive.Root;
export const TooltipTrigger = TooltipPrimitive.Trigger;

export function TooltipContent({
  align = "center",
  side = "top",
  sideOffset = 8,
  className,
  ...props
}: TooltipContentProps): React.JSX.Element {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner
        align={align}
        side={side}
        sideOffset={sideOffset}
        className="ui-tooltip-positioner"
      >
        <TooltipPrimitive.Popup {...props} className={cn("ui-tooltip-popup", className)} />
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}
