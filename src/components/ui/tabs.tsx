import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function Tabs({
  className,
  ...props
}: Omit<ComponentProps<typeof TabsPrimitive.Root>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return <TabsPrimitive.Root {...props} className={cn("ui-tabs", className)} />;
}

export function TabsList({
  variant = "default",
  className,
  ...props
}: Omit<ComponentProps<typeof TabsPrimitive.List>, "className"> & {
  variant?: "default" | "segmented";
  className?: string;
}): React.JSX.Element {
  return (
    <TabsPrimitive.List
      {...props}
      className={cn(
        "ui-tabs-list",
        variant === "segmented" && "ui-tabs-list--segmented",
        className,
      )}
    />
  );
}

export const TabsPanel = TabsPrimitive.Panel;

export function TabsTab({
  className,
  ...props
}: Omit<ComponentProps<typeof TabsPrimitive.Tab>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return <TabsPrimitive.Tab {...props} className={cn("ui-tabs-tab", className)} />;
}
