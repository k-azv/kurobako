import { Slider as SliderPrimitive, type SliderRootProps } from "@base-ui/react/slider";
import type { ComponentProps, JSX } from "react";
import { cn } from "@/lib/utils";

export type SliderProps<Value extends number | readonly number[] = number | readonly number[]> =
  Omit<SliderRootProps<Value>, "className"> & {
    className?: string;
  };

export type SliderControlProps = Omit<
  ComponentProps<typeof SliderPrimitive.Control>,
  "className"
> & {
  className?: string;
};

export type SliderTrackProps = Omit<ComponentProps<typeof SliderPrimitive.Track>, "className"> & {
  className?: string;
};

export type SliderIndicatorProps = Omit<
  ComponentProps<typeof SliderPrimitive.Indicator>,
  "className"
> & {
  className?: string;
};

export type SliderThumbProps = Omit<ComponentProps<typeof SliderPrimitive.Thumb>, "className"> & {
  className?: string;
};

export function Slider<Value extends number | readonly number[]>({
  className,
  ...props
}: SliderProps<Value>): JSX.Element {
  return <SliderPrimitive.Root {...props} className={cn("ui-slider-root", className)} />;
}

export function SliderControl({ className, ...props }: SliderControlProps): JSX.Element {
  return <SliderPrimitive.Control {...props} className={cn("ui-slider-control", className)} />;
}

export function SliderTrack({ className, ...props }: SliderTrackProps): JSX.Element {
  return <SliderPrimitive.Track {...props} className={cn("ui-slider-track", className)} />;
}

export function SliderIndicator({ className, ...props }: SliderIndicatorProps): JSX.Element {
  return <SliderPrimitive.Indicator {...props} className={cn("ui-slider-indicator", className)} />;
}

export function SliderThumb({ className, ...props }: SliderThumbProps): JSX.Element {
  return <SliderPrimitive.Thumb {...props} className={cn("ui-slider-thumb", className)} />;
}
