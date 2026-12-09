import type { ComponentProps, JSX } from "react";
import { cn } from "@/lib/utils";

type DividerOrientation = "horizontal" | "vertical";

export interface DividerProps extends Omit<ComponentProps<"div">, "className"> {
  orientation?: DividerOrientation;
  className?: string;
}

export function Divider({
  orientation = "horizontal",
  className,
  ...props
}: DividerProps): JSX.Element {
  return (
    <div
      {...props}
      role="separator"
      aria-orientation={orientation}
      className={cn(
        "shrink-0 bg-border-subtle",
        orientation === "vertical" ? "h-3.5 w-px" : "h-px w-full",
        className,
      )}
    />
  );
}
