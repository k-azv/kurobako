import type { ReactElement } from "react";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { PromptReferenceItem } from "./promptReferences";

interface PromptMentionMenuProps {
  items: PromptReferenceItem[];
  hasAnyReferences: boolean;
  activeIndex: number;
  left: number;
  top: number;
  onHoverIndex: (index: number) => void;
  onSelect: (item: PromptReferenceItem) => void;
}

export function PromptMentionMenu({
  items,
  hasAnyReferences,
  activeIndex,
  left,
  top,
  onHoverIndex,
  onSelect,
}: PromptMentionMenuProps): ReactElement {
  const { messages } = useLocale();
  return (
    <div
      className="prompt-mention-menu fixed z-90 flex max-h-[256px] w-[280px] flex-col gap-0.5 overflow-y-auto rounded-md bg-glass-menu p-1.5 shadow-floating-composer ring-1 ring-inset ring-rim-focused"
      style={{ left, top }}
      role="listbox"
      aria-label={messages.panelMentionMenuAriaLabel()}
      data-testid="prompt-mention-menu"
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {items.length === 0 ? (
        <div className="px-2 py-2.5 text-center text-xs text-ink-muted">
          {hasAnyReferences ? messages.panelMentionNoMatches() : messages.panelMentionEmpty()}
        </div>
      ) : (
        items.map((item, index) => {
          const active = index === activeIndex;
          return (
            <button
              key={item.slotID}
              type="button"
              role="option"
              aria-selected={active}
              data-testid="prompt-mention-item"
              data-slot-id={item.slotID}
              data-active={active ? "true" : undefined}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2 rounded-sm border-0 px-2 py-1.5 text-left transition-colors duration-160 ease-optical",
                active
                  ? "bg-interactive-active text-ink-primary"
                  : "bg-transparent text-ink-primary hover:bg-interactive-hover",
              )}
              onMouseEnter={() => onHoverIndex(index)}
              onClick={() => onSelect(item)}
            >
              <span className="grid size-[26px] flex-none place-items-center overflow-hidden rounded-xs border border-border-subtle bg-interactive-subtle [&_img]:size-full [&_img]:object-cover">
                {item.kind === "text" ? (
                  <b className="font-mono text-xs text-ink-secondary" aria-hidden="true">
                    T
                  </b>
                ) : (
                  <MediaAssetVisual
                    kind={item.kind}
                    media={item.slot.media}
                    name={item.slot.media?.name}
                    mode={item.kind === "image" ? "thumbnail" : "icon"}
                  />
                )}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-px">
                <span className="truncate text-xs font-medium text-ink-primary">
                  {item.displayName}
                </span>
                <span className="truncate text-[11px] text-ink-muted">
                  {item.disambiguationDetail}
                </span>
              </span>
              <span className="flex-none rounded-pill bg-interactive-rest px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary">
                {item.fixedRole ? item.roleLabel : item.kindLabel}
              </span>
            </button>
          );
        })
      )}
    </div>
  );
}
