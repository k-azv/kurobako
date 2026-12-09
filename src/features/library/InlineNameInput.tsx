import { useEffect, useRef, useState, type ReactElement } from "react";
import { InputWell } from "@/components/ui/input-well";
import { enterKeyboardFocusModality } from "@/lib/focusModality";
import { cn } from "@/lib/utils";

export interface InlineNameInputProps {
  initialValue: string;
  placeholder?: string;
  className?: string;
  testID?: string;
  ariaLabel?: string;
  onCommit: (nextName: string) => void;
  onCancel: () => void;
}

export function InlineNameInput({
  initialValue,
  placeholder,
  className,
  testID,
  ariaLabel,
  onCommit,
  onCancel,
}: InlineNameInputProps): ReactElement {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const closedRef = useRef(false);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const commit = () => {
    if (closedRef.current) return;
    closedRef.current = true;
    const trimmed = value.trim();
    if (!trimmed) {
      onCancel();
      return;
    }
    onCommit(trimmed);
  };
  const cancel = () => {
    if (!closedRef.current) {
      closedRef.current = true;
      onCancel();
    }
  };

  return (
    <InputWell
      ref={inputRef}
      type="text"
      radius="xs"
      size="sm"
      className={cn(
        "h-6 border-border-strong bg-media-overlay px-[7px] text-xs font-semibold",
        className,
      )}
      data-testid={testID}
      aria-label={ariaLabel}
      placeholder={placeholder}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
      onKeyDown={(event) => {
        if (
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229 ||
          composingRef.current
        )
          return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        } else if (event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          enterKeyboardFocusModality();
          commit();
        }
      }}
      onBlur={() => {
        if (closedRef.current) return;
        const trimmed = value.trim();
        if (trimmed && trimmed !== initialValue.trim()) {
          commit();
          return;
        }
        cancel();
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    />
  );
}
