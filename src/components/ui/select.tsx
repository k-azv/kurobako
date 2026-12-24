import { Select as SelectPrimitive, type SelectRootProps } from "@base-ui/react/select";
import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { Check, ChevronDown } from "./icons";
import { cn } from "@/lib/utils";

export type { SelectRootProps };

type PositionerProps = ComponentProps<typeof SelectPrimitive.Positioner>;

export function Select<Value, Multiple extends boolean | undefined = false>({
  onValueChange,
  ...props
}: SelectRootProps<Value, Multiple>): React.JSX.Element {
  const latestValueRef = useRef(props.value);
  const committedValueRef = useRef(props.value);
  latestValueRef.current = props.value;

  useLayoutEffect(() => {
    committedValueRef.current = props.value;
  }, [props.value]);

  return (
    <SelectPrimitive.Root
      {...props}
      onValueChange={
        onValueChange
          ? (nextValue, eventDetails) => {
              // Base UI SelectPositioner 的子级 layout effect 早于 SelectRoot.useSyncedValues 同步受控 value；
              // 当切换选中项同时移除旧失效兜底项时，SelectPositioner 会用过期 store.state.value 误判缺失并触发 reason="none" 回退
              if (
                eventDetails.reason === "none" &&
                eventDetails.event.type === "base-ui" &&
                !Object.is(committedValueRef.current, latestValueRef.current)
              ) {
                eventDetails.cancel();
                return;
              }
              onValueChange(nextValue, eventDetails);
            }
          : undefined
      }
    />
  );
}
export const SelectValue = SelectPrimitive.Value;

export function SelectTrigger({
  className,
  shape = "rect",
  children,
  ...props
}: Omit<ComponentProps<typeof SelectPrimitive.Trigger>, "className"> & {
  className?: string;
  shape?: "rect" | "pill";
}): React.JSX.Element {
  return (
    <SelectPrimitive.Trigger
      {...props}
      className={cn("ui-select-trigger", shape === "pill" && "ui-select-trigger--pill", className)}
    >
      {children}
      <SelectPrimitive.Icon className="ui-select-icon">
        <ChevronDown size={14} />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectContent({
  className,
  align = "start",
  side = "bottom",
  sideOffset = 6,
  alignItemWithTrigger = false,
  children,
  ...props
}: Omit<ComponentProps<typeof SelectPrimitive.Popup>, "className"> &
  Pick<PositionerProps, "align" | "side" | "sideOffset" | "alignItemWithTrigger"> & {
    className?: string;
  }): React.JSX.Element {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Positioner
        align={align}
        side={side}
        sideOffset={sideOffset}
        alignItemWithTrigger={alignItemWithTrigger}
        className="ui-select-positioner"
      >
        <SelectPrimitive.Popup {...props} className={cn("ui-select-popup", className)}>
          <SelectPrimitive.List className="ui-select-list">{children}</SelectPrimitive.List>
        </SelectPrimitive.Popup>
      </SelectPrimitive.Positioner>
    </SelectPrimitive.Portal>
  );
}

export function SelectItem({
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof SelectPrimitive.Item>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return (
    <SelectPrimitive.Item {...props} className={cn("ui-select-item", className)}>
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator className="ui-select-indicator">
        <Check size={13} aria-hidden="true" />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );
}

export function SelectSeparator({
  className,
  ...props
}: Omit<ComponentProps<typeof SelectPrimitive.Separator>, "className"> & {
  className?: string;
}): React.JSX.Element {
  return <SelectPrimitive.Separator {...props} className={cn("ui-select-separator", className)} />;
}
