import { Button as BaseButton } from "@base-ui/react/button";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

type ButtonVariant =
  | "primary"
  | "secondary"
  | "ghost"
  | "icon"
  | "danger"
  | "danger-subtle"
  | "warning";
type ButtonSize = "xs" | "sm" | "md" | "lg";

export type ButtonProps = Omit<ComponentProps<typeof BaseButton>, "className"> & {
  className?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
};

const variants: Record<ButtonVariant, string> = {
  primary: "ui-button--primary",
  secondary: "ui-button--secondary",
  ghost: "ui-button--ghost",
  icon: "ui-button--icon",
  danger: "ui-button--danger",
  "danger-subtle": "ui-button--danger-subtle",
  warning: "ui-button--warning",
};

const sizes: Record<ButtonSize, string> = {
  xs: "ui-button--xs",
  sm: "ui-button--sm",
  md: "ui-button--md",
  lg: "ui-button--lg",
};

export function Button({
  className,
  variant = "secondary",
  size = "md",
  type = "button",
  ...props
}: ButtonProps): React.JSX.Element {
  return (
    <BaseButton
      {...props}
      type={type}
      className={cn("ui-button", variants[variant], sizes[size], className)}
    />
  );
}
