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
  className,
  ...props
}: Omit<ComponentProps<typeof TabsPrimitive.List>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return <TabsPrimitive.List {...props} className={cn("ui-tabs-list", className)} />;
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
