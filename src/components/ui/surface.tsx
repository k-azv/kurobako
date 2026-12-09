import { createElement, type HTMLAttributes, type JSX, type Ref } from "react";
import { cn } from "@/lib/utils";

type SurfaceVariant = "panel" | "elevated" | "hud" | "popover" | "sunken";
type SurfaceRim = "resting" | "focused" | "none";
type SurfaceRadius = "xs" | "sm" | "md" | "lg" | "xl" | "2xl" | "pill";
type SurfaceElement = "div" | "section" | "aside" | "header" | "footer" | "nav";

export interface SurfaceProps extends Omit<HTMLAttributes<HTMLElement>, "className"> {
  as?: SurfaceElement;
  variant?: SurfaceVariant;
  rim?: SurfaceRim;
  radius?: SurfaceRadius;
  ref?: Ref<HTMLElement>;
  className?: string;
}

const VARIANT_CLASSES: Record<SurfaceVariant, string> = {
  panel: "bg-panel text-ink-primary",
  elevated: "bg-elevated text-ink-primary",
  hud: "bg-glass-hud text-ink-primary",
  popover: "bg-glass-popover text-ink-primary shadow-floating-composer",
  sunken: "bg-sunken text-ink-primary",
};

const HUD_ELEVATION_CLASSES: Record<SurfaceRim, string> = {
  resting: "ui-surface-hud",
  focused: "ui-surface-hud--focused",
  none: "shadow-hud-pill",
};

const RIM_CLASSES: Record<SurfaceRim, string> = {
  resting: "ring-1 ring-inset ring-rim-resting",
  focused: "ring-1 ring-inset ring-rim-focused",
  none: "",
};

const RADIUS_CLASSES: Record<SurfaceRadius, string> = {
  xs: "rounded-xs",
  sm: "rounded-sm",
  md: "rounded-md",
  lg: "rounded-lg",
  xl: "rounded-xl",
  "2xl": "rounded-2xl",
  pill: "rounded-pill",
};

export function Surface({
  as = "div",
  variant = "panel",
  rim = "resting",
  radius = "md",
  className,
  ...props
}: SurfaceProps): JSX.Element {
  const elevationAndRimClass = variant === "hud" ? HUD_ELEVATION_CLASSES[rim] : RIM_CLASSES[rim];
  return createElement(as, {
    ...props,
    className: cn(
      VARIANT_CLASSES[variant],
      elevationAndRimClass,
      RADIUS_CLASSES[radius],
      className,
    ),
  });
}
