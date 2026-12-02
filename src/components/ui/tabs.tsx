import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export const Tabs = TabsPrimitive.Root;
export const TabsList = TabsPrimitive.List;
export const TabsPanel = TabsPrimitive.Panel;

export function TabsTab({
  className,
  ...props
}: Omit<ComponentProps<typeof TabsPrimitive.Tab>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return <TabsPrimitive.Tab {...props} className={cn("ui-tabs-tab", className)} />;
}
