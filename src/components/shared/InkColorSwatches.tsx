import type { MouseEvent as ReactMouseEvent } from "react";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useLocale } from "@/lib/i18n";

const INK_SWATCH_COLORS = ["red", "amber", "green", "blue", "white", "black"] as const;

type InkSwatchColor = (typeof INK_SWATCH_COLORS)[number];

export interface InkColorSwatchesProps {
  readonly value: InkSwatchColor;
  readonly ariaLabel: string;
  readonly disabled?: boolean;
  readonly testIDPrefix?: string;
  readonly onChange: (color: InkSwatchColor) => void;
  readonly onOptionMouseDown?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}

function inkColorLabel(
  color: InkSwatchColor,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  switch (color) {
    case "red":
      return messages.sharedInkColorRed();
    case "amber":
      return messages.sharedInkColorAmber();
    case "green":
      return messages.sharedInkColorGreen();
    case "blue":
      return messages.sharedInkColorBlue();
    case "white":
      return messages.sharedInkColorWhite();
    case "black":
      return messages.sharedInkColorBlack();
  }
}

export function InkColorSwatches({
  value,
  ariaLabel,
  disabled = false,
  testIDPrefix,
  onChange,
  onOptionMouseDown,
}: InkColorSwatchesProps): React.JSX.Element {
  const { messages } = useLocale();

  return (
    <RadioGroup<InkSwatchColor>
      value={value}
      aria-label={ariaLabel}
      disabled={disabled}
      className="ink-color-swatches"
      onValueChange={onChange}
    >
      {INK_SWATCH_COLORS.map((color) => {
        const label = inkColorLabel(color, messages);
        return (
          <RadioGroupItem
            key={color}
            value={color}
            className="ink-color-swatch"
            data-ink-color={color}
            data-testid={testIDPrefix ? `${testIDPrefix}-${color}` : undefined}
            title={label}
            aria-label={label}
            onMouseDown={onOptionMouseDown}
          >
            <span className="ink-color-swatch-dot" aria-hidden="true" />
          </RadioGroupItem>
        );
      })}
    </RadioGroup>
  );
}
