import type { HTMLAttributes, JSX } from "react";
import { cn } from "@/lib/utils";

type ChipVariant = "parameter" | "status" | "subtle" | "done" | "warning" | "danger";
type ChipSize = "xs" | "sm" | "md";

export interface ChipProps extends Omit<HTMLAttributes<HTMLElement>, "className"> {
  variant?: ChipVariant;
  size?: ChipSize;
  tabular?: boolean;
  interactive?: boolean;
  disabled?: boolean;
  type?: "button" | "submit" | "reset";
  className?: string;
}

const VARIANT_CLASSES: Record<ChipVariant, string> = {
  parameter: "bg-well text-ink-primary ring-1 ring-inset ring-rim-resting",
  status: "bg-interactive-rest text-ink-secondary ring-1 ring-inset ring-rim-resting",
  subtle: "bg-interactive-subtle text-ink-muted",
  done: "bg-status-done-soft text-status-done",
  warning:
    "bg-status-warning-soft text-status-warning ring-1 ring-inset ring-status-warning-border",
  danger: "bg-status-failed-soft text-status-failed ring-1 ring-inset ring-status-failed-border",
};

const SIZE_CLASSES: Record<ChipSize, string> = {
  xs: "h-5 px-1.5 text-[11px]",
  sm: "h-6 px-2.5 text-[11px]",
  md: "h-7 px-3 text-xs",
};

export function Chip({
  variant = "parameter",
  size = "sm",
  tabular = false,
  interactive = false,
  disabled,
  type = "button",
  className,
  ...props
}: ChipProps): JSX.Element {
  const classes = cn(
    "inline-flex items-center justify-center gap-1.5 rounded-pill font-semibold whitespace-nowrap",
    VARIANT_CLASSES[variant],
    SIZE_CLASSES[size],
    tabular && "font-mono tabular-nums",
    interactive &&
      "cursor-pointer transition-colors hover:not-disabled:bg-interactive-hover disabled:cursor-not-allowed disabled:opacity-45",
    className,
  );

  if (interactive) {
    return <button {...props} type={type} disabled={disabled} className={classes} />;
  }

  return <span {...props} className={classes} />;
}
