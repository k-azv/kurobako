import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

type PositionerProps = ComponentProps<typeof PopoverPrimitive.Positioner>;

export type PopoverContentProps = Omit<ComponentProps<typeof PopoverPrimitive.Popup>, "className"> &
  Pick<PositionerProps, "align" | "side" | "sideOffset"> & {
    className?: string;
    children?: ReactNode;
  };

export type PopoverTriggerProps = Omit<
  ComponentProps<typeof PopoverPrimitive.Trigger>,
  "className"
> & {
  className?: string;
};

export const Popover = PopoverPrimitive.Root;
export const PopoverTitle = PopoverPrimitive.Title;
export const PopoverDescription = PopoverPrimitive.Description;
export const PopoverClose = PopoverPrimitive.Close;

export function PopoverTrigger({ className, ...props }: PopoverTriggerProps): React.JSX.Element {
  return <PopoverPrimitive.Trigger {...props} className={cn("ui-popover-trigger", className)} />;
}

export function PopoverContent({
  align = "end",
  side = "bottom",
  sideOffset = 10,
  className,
  ...props
}: PopoverContentProps): React.JSX.Element {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Positioner
        align={align}
        side={side}
        sideOffset={sideOffset}
        className="ui-popover-positioner"
      >
        <PopoverPrimitive.Popup {...props} className={cn("ui-popover", className)} />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  );
}
