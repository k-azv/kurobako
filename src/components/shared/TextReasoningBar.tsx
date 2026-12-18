import { ChevronDown, LoaderCircle } from "@/components/ui/icons";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export interface TextReasoningBarProps {
  reasoning: string;
  active?: boolean;
  className?: string;
}

export function TextReasoningBar({
  reasoning,
  active = false,
  className,
}: TextReasoningBarProps): React.JSX.Element | null {
  const { messages } = useLocale();
  if (!reasoning.trim()) return null;
  return (
    <Collapsible className={cn("min-w-0", className)}>
      <CollapsibleTrigger
        className="min-h-6 gap-1.5 rounded-xs bg-interactive-subtle px-2! py-0! text-[11px] leading-[1.35] font-semibold text-ink-muted transition-colors duration-150 ease-optical hover:bg-interactive-rest hover:text-ink-secondary"
        data-testid="text-reasoning-trigger"
        type="button"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {active ? (
            <LoaderCircle
              className="spin flex-none text-status-running"
              size={11}
              aria-hidden="true"
            />
          ) : null}
          <span className="truncate">{messages.textReasoningLabel()}</span>
        </span>
        <ChevronDown
          className="ui-collapsible-chevron flex-none transition-transform duration-200 ease-optical"
          size={12}
          aria-hidden="true"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel className="mt-1">
        <div
          className="nowheel max-h-[96px] overflow-y-auto rounded-xs border-l-2 border-border-subtle bg-sunken/60 px-2 py-1.5 text-[11px] leading-[1.5] whitespace-pre-wrap text-ink-muted select-text"
          data-testid="text-reasoning-content"
        >
          {reasoning}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
