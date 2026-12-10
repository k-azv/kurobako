import { createElement, type HTMLAttributes, type JSX, type Ref } from "react";
import { cn } from "@/lib/utils";

type MediaFrameRadius = "xs" | "sm" | "md";
type MediaFrameFocus = "outer" | "inset" | "inset-overlay" | "none";
type MediaFrameElement = "div" | "span";

export interface MediaFrameProps extends Omit<HTMLAttributes<HTMLElement>, "className"> {
  as?: MediaFrameElement;
  radius?: MediaFrameRadius;
  mediaFocus?: MediaFrameFocus;
  rim?: boolean;
  ref?: Ref<HTMLElement>;
  className?: string;
}

const RADIUS_CLASSES: Record<MediaFrameRadius, string> = {
  xs: "rounded-xs",
  sm: "rounded-sm",
  md: "rounded-md",
};

export function MediaFrame({
  as = "div",
  radius = "sm",
  mediaFocus = "none",
  rim = true,
  className,
  children,
  ...props
}: MediaFrameProps): JSX.Element {
  return createElement(
    as,
    {
      ...props,
      "data-media-focus": mediaFocus === "none" ? undefined : mediaFocus,
      className: cn(
        "relative overflow-hidden",
        as === "span" && "block",
        RADIUS_CLASSES[radius],
        className,
      ),
    },
    children,
    rim ? (
      <span
        aria-hidden="true"
        className="ui-media-frame-rim pointer-events-none absolute inset-0 z-[1] ring-1 ring-inset ring-rim-resting"
      />
    ) : null,
  );
}
