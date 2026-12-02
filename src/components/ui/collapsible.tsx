import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export const Collapsible = CollapsiblePrimitive.Root;

export function CollapsibleTrigger({
  className,
  ...props
}: Omit<ComponentProps<typeof CollapsiblePrimitive.Trigger>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return (
    <CollapsiblePrimitive.Trigger {...props} className={cn("ui-collapsible-trigger", className)} />
  );
}

export function CollapsiblePanel({
  className,
  ...props
}: Omit<ComponentProps<typeof CollapsiblePrimitive.Panel>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return (
    <CollapsiblePrimitive.Panel {...props} className={cn("ui-collapsible-panel", className)} />
  );
}
