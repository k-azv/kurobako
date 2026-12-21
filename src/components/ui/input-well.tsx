import type { ComponentProps, JSX, ReactNode } from "react";
import { cn } from "@/lib/utils";

type InputWellRadius = "xs" | "sm" | "md" | "lg" | "pill";
type InputWellSize = "sm" | "md";
type TextAreaWellRadius = "xs" | "sm" | "md" | "lg";

export interface InputWellProps extends Omit<ComponentProps<"input">, "className" | "size"> {
  radius?: InputWellRadius;
  size?: InputWellSize;
  leading?: ReactNode;
  trailing?: ReactNode;
  className?: string;
  inputClassName?: string;
}

export interface TextAreaWellProps extends Omit<ComponentProps<"textarea">, "className"> {
  radius?: TextAreaWellRadius;
  className?: string;
}

const INPUT_RADIUS_CLASSES: Record<InputWellRadius, string> = {
  xs: "rounded-xs",
  sm: "rounded-sm",
  md: "rounded-md",
  lg: "rounded-lg",
  pill: "rounded-pill",
};

const INPUT_SIZE_CLASSES: Record<InputWellSize, string> = {
  sm: "h-8 px-2.5 text-xs",
  md: "h-9 px-3 text-[13px]",
};

const TEXTAREA_RADIUS_CLASSES: Record<TextAreaWellRadius, string> = {
  xs: "rounded-xs",
  sm: "rounded-sm",
  md: "rounded-md",
  lg: "rounded-lg",
};

function hasAdornment(node: ReactNode): boolean {
  return node !== null && node !== undefined && typeof node !== "boolean" && node !== "";
}

export function InputWell({
  radius = "sm",
  size = "md",
  leading,
  trailing,
  disabled,
  className,
  inputClassName,
  ...props
}: InputWellProps): JSX.Element {
  if (hasAdornment(leading) || hasAdornment(trailing)) {
    return (
      <div
        className={cn(
          "ui-input-well flex items-center gap-2 border border-border-subtle bg-input text-ink-primary transition-colors duration-150 ease-optical not-has-[input:disabled]:hover:bg-input-hover focus-within:border-border-emphasis",
          INPUT_SIZE_CLASSES[size],
          INPUT_RADIUS_CLASSES[radius],
          disabled && "cursor-not-allowed opacity-48",
          className,
        )}
      >
        {leading}
        <input
          {...props}
          disabled={disabled}
          className={cn(
            "min-w-0 flex-1 bg-transparent text-ink-primary placeholder:text-ink-muted outline-none disabled:cursor-not-allowed",
            inputClassName,
          )}
        />
        {trailing}
      </div>
    );
  }

  return (
    <input
      {...props}
      disabled={disabled}
      className={cn(
        "w-full border border-border-subtle bg-input text-ink-primary placeholder:text-ink-muted transition-colors duration-150 ease-optical hover:not-disabled:bg-input-hover focus:border-border-emphasis disabled:cursor-not-allowed disabled:opacity-48",
        INPUT_SIZE_CLASSES[size],
        INPUT_RADIUS_CLASSES[radius],
        className,
        inputClassName,
      )}
    />
  );
}

export function TextAreaWell({
  radius = "sm",
  className,
  ...props
}: TextAreaWellProps): JSX.Element {
  return (
    <textarea
      {...props}
      className={cn(
        "ui-textarea-well w-full border border-border-subtle bg-input px-3 py-2.5 text-[13px] leading-relaxed text-ink-primary placeholder:text-ink-muted transition-colors duration-150 ease-optical hover:not-disabled:bg-input-hover focus:border-border-emphasis disabled:cursor-not-allowed disabled:opacity-48",
        TEXTAREA_RADIUS_CLASSES[radius],
        className,
      )}
    />
  );
}
