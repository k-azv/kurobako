import { Info } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export interface TextLengthHintProps {
  finishReason?: string | null;
  className?: string;
}

export function TextLengthHint({
  finishReason,
  className,
}: TextLengthHintProps): React.JSX.Element | null {
  const { messages } = useLocale();
  if (finishReason !== "length") return null;
  return (
    <span
      className={cn(
        "m-0 flex min-w-0 items-center gap-1.5 rounded-xs bg-interactive-subtle px-2 py-1 text-[11px] leading-[1.4] text-ink-muted",
        className,
      )}
      data-testid="text-length-hint"
      role="status"
    >
      <Info className="flex-none text-status-warning" size={12} aria-hidden="true" />
      <span className="min-w-0 flex-1">{messages.textLengthTruncatedHint()}</span>
    </span>
  );
}
