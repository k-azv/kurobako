import type { ComponentProps, JSX } from "react";
import { cn } from "@/lib/utils";

type MediaFrameRadius = "xs" | "sm" | "md";
type MediaFrameFocus = "outer" | "inset" | "inset-overlay" | "none";

export interface MediaFrameProps extends Omit<ComponentProps<"div">, "className"> {
  radius?: MediaFrameRadius;
  mediaFocus?: MediaFrameFocus;
  rim?: boolean;
  className?: string;
}

const RADIUS_CLASSES: Record<MediaFrameRadius, string> = {
  xs: "rounded-xs",
  sm: "rounded-sm",
  md: "rounded-md",
};

export function MediaFrame({
  radius = "sm",
  mediaFocus = "none",
  rim = true,
  className,
  ...props
}: MediaFrameProps): JSX.Element {
  return (
    <div
      {...props}
      data-media-focus={mediaFocus === "none" ? undefined : mediaFocus}
      className={cn(
        "relative overflow-hidden",
        RADIUS_CLASSES[radius],
        rim && "ring-1 ring-inset ring-rim-resting",
        className,
      )}
    />
  );
}
