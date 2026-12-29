import {
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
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
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleOptionKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled) return;
    let delta = 0;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      delta = 1;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      delta = -1;
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const nextIndex = (index + delta + INK_SWATCH_COLORS.length) % INK_SWATCH_COLORS.length;
    const nextColor = INK_SWATCH_COLORS[nextIndex]!;
    onChange(nextColor);
    optionRefs.current[nextIndex]?.focus();
  };

  return (
    <div role="radiogroup" aria-label={ariaLabel} className="ink-color-swatches">
      {INK_SWATCH_COLORS.map((color, index) => {
        const label = inkColorLabel(color, messages);
        const checked = value === color;
        return (
          <button
            key={color}
            ref={(el) => {
              optionRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            className="ink-color-swatch"
            data-ink-color={color}
            data-testid={testIDPrefix ? `${testIDPrefix}-${color}` : undefined}
            title={label}
            aria-label={label}
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            disabled={disabled}
            onMouseDown={onOptionMouseDown}
            onKeyDown={(event) => handleOptionKeyDown(event, index)}
            onClick={() => onChange(color)}
          >
            <span className="ink-color-swatch-dot" aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );
}
