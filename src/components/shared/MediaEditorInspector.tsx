import type { ReactNode } from "react";
import { RotateCcw } from "@/components/ui/icons";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { TooltipHint } from "@/components/ui/tooltip";

export interface MediaEditorInspectorProps {
  footer: ReactNode;
  children: ReactNode;
}

export function MediaEditorInspector({
  footer,
  children,
}: MediaEditorInspectorProps): React.JSX.Element {
  return (
    <aside className="media-editor-inspector">
      <div className="media-editor-insp-scroll">{children}</div>
      <footer className="media-editor-insp-foot">{footer}</footer>
    </aside>
  );
}

export interface InspectorSectionProps {
  title: string;
  resetLabel?: string;
  resetDisabled?: boolean;
  resetTestID?: string;
  onReset?: () => void;
  children: ReactNode;
}

export function InspectorSection({
  title,
  resetLabel,
  resetDisabled = false,
  resetTestID,
  onReset,
  children,
}: InspectorSectionProps): React.JSX.Element {
  return (
    <section className="media-editor-insp-section">
      <div className="media-editor-sec-hd">
        <span className="media-editor-sec-title">
          <span className="media-editor-sec-dot" aria-hidden="true" />
          <span>{title}</span>
        </span>
        {onReset && resetLabel ? (
          <TooltipHint label={resetLabel} delay={300} side="left" sideOffset={6}>
            <button
              type="button"
              className="media-editor-reset-btn"
              aria-label={resetLabel}
              data-testid={resetTestID}
              disabled={resetDisabled}
              onClick={onReset}
            >
              <RotateCcw size={11} aria-hidden="true" />
            </button>
          </TooltipHint>
        ) : null}
      </div>
      {children}
    </section>
  );
}

export interface InspectorRowProps {
  label: string;
  children: ReactNode;
}

export function InspectorRow({ label, children }: InspectorRowProps): React.JSX.Element {
  return (
    <div className="media-editor-drow">
      <span className="media-editor-dlbl">{label}</span>
      <div className="media-editor-dctrl">{children}</div>
    </div>
  );
}

export interface InspectorValueWellProps {
  value: string;
  testID?: string;
}

export function InspectorValueWell({ value, testID }: InspectorValueWellProps): React.JSX.Element {
  return (
    <div className="media-editor-well is-readonly" data-testid={testID}>
      <span>{value}</span>
    </div>
  );
}

export interface InspectorSliderRowProps {
  label: string;
  sliderAriaLabel: string;
  sliderTestID?: string;
  sliderValue: number;
  sliderMin: number;
  sliderMax: number;
  sliderStep: number;
  inputValue: string;
  inputTestID?: string;
  unit?: string;
  disabled?: boolean;
  onSliderChange: (nextValue: number, reason?: string) => void;
  onSliderCommit?: () => void;
  onInputChange: (nextRaw: string) => void;
  onInputFocus?: () => void;
  onInputBlur?: () => void;
}

export function InspectorSliderRow({
  label,
  sliderAriaLabel,
  sliderTestID,
  sliderValue,
  sliderMin,
  sliderMax,
  sliderStep,
  inputValue,
  inputTestID,
  unit,
  disabled = false,
  onSliderChange,
  onSliderCommit,
  onInputChange,
  onInputFocus,
  onInputBlur,
}: InspectorSliderRowProps): React.JSX.Element {
  const safeMax = Math.max(sliderMin, sliderMax);
  const clampedValue = Math.min(safeMax, Math.max(sliderMin, sliderValue));
  return (
    <InspectorRow label={label}>
      <Slider
        className="media-editor-insp-slider"
        min={sliderMin}
        max={safeMax}
        step={sliderStep}
        value={clampedValue}
        disabled={disabled || safeMax <= sliderMin}
        onValueChange={(nextValue, details) => onSliderChange(nextValue, details.reason)}
        onValueCommitted={onSliderCommit}
      >
        <SliderControl className="media-editor-slider-control" data-testid={sliderTestID}>
          <SliderTrack className="media-editor-slider-track">
            <SliderIndicator />
            <SliderThumb aria-label={sliderAriaLabel} className="media-editor-slider-thumb" />
          </SliderTrack>
        </SliderControl>
      </Slider>
      <label className="media-editor-well media-editor-well--number">
        <input
          type="text"
          inputMode="decimal"
          aria-label={sliderAriaLabel}
          data-testid={inputTestID}
          disabled={disabled}
          value={inputValue}
          onFocus={onInputFocus}
          onBlur={onInputBlur}
          onChange={(event) => onInputChange(event.target.value)}
        />
        {unit ? <span className="media-editor-well-unit">{unit}</span> : null}
      </label>
    </InspectorRow>
  );
}
