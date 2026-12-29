import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group";
import type { ComponentProps, MouseEventHandler } from "react";
import { cn } from "@/lib/utils";

type RadioGroupProps<Value = string> = Omit<
  ComponentProps<typeof RadioGroupPrimitive<Value>>,
  "className"
> & {
  className?: string;
};

export function RadioGroup<Value = string>({
  className,
  ...props
}: RadioGroupProps<Value>): React.JSX.Element {
  return <RadioGroupPrimitive {...props} className={cn("ui-radio-group", className)} />;
}

type RadioGroupItemProps<Value = string> = Omit<
  ComponentProps<typeof RadioPrimitive.Root<Value>>,
  "className" | "render" | "nativeButton" | "onMouseDown"
> & {
  className?: string;
  onMouseDown?: MouseEventHandler<HTMLButtonElement>;
};

export function RadioGroupItem<Value = string>({
  className,
  onMouseDown,
  children,
  ...props
}: RadioGroupItemProps<Value>): React.JSX.Element {
  return (
    <RadioPrimitive.Root
      nativeButton
      render={<button type="button" onMouseDown={onMouseDown} />}
      {...props}
      className={cn("ui-radio-item", className)}
    >
      {children}
    </RadioPrimitive.Root>
  );
}
