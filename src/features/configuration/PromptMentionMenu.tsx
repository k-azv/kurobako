import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { PromptReferenceItem } from "./promptReferences";

const MENU_MAX_HEIGHT = 256;
const MENU_WIDTH = 280;
const MENU_MARGIN = 12;

export interface MentionAnchorCoords {
  anchorLeft: number;
  anchorTop: number;
  anchorBottom: number;
}

export function resolveMentionAnchorCoords(
  editor: {
    view: {
      coordsAtPos: (pos: number) => { left: number; top: number; bottom: number };
      dom: HTMLElement;
    };
  },
  pos: number,
): MentionAnchorCoords {
  const margin = 12;
  const gap = 6;
  try {
    const coords = editor.view.coordsAtPos(pos);
    if (coords && (coords.left !== 0 || coords.bottom !== 0)) {
      return {
        anchorLeft: coords.left,
        anchorTop: coords.top - gap,
        anchorBottom: coords.bottom + gap,
      };
    }
  } catch {
    // 退回编辑器容器边界
  }
  const rect = editor.view.dom.getBoundingClientRect();
  return {
    anchorLeft: rect.left || margin,
    anchorTop: rect.top - gap,
    anchorBottom: rect.bottom + gap,
  };
}

function estimateMentionMenuHeight(itemCount: number): number {
  if (itemCount <= 0) return 48;
  return Math.min(MENU_MAX_HEIGHT, 12 + itemCount * 42);
}

function readElementRect(testID: string): DOMRect | null {
  if (typeof document === "undefined") return null;
  const rect = document
    .querySelector<HTMLElement>(`[data-testid="${testID}"]`)
    ?.getBoundingClientRect();
  return rect && rect.width > 0 && rect.height > 0 ? rect : null;
}

function clampMentionPosition(
  anchorLeft: number,
  anchorTop: number,
  anchorBottom: number,
  menuHeight: number,
  obstacles?: { footerRect?: DOMRect | null; quotaRect?: DOMRect | null },
): { left: number; top: number; maxHeight: number } {
  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1280;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 720;
  const width = Math.min(MENU_WIDTH, Math.max(0, viewportWidth - MENU_MARGIN * 2));
  let left = Math.max(MENU_MARGIN, Math.min(anchorLeft, viewportWidth - width - MENU_MARGIN));
  let maxBottom = viewportHeight - MENU_MARGIN;
  const footerRect = obstacles?.footerRect ?? null;
  if (footerRect && left < footerRect.right && left + width > footerRect.left) {
    maxBottom = Math.min(maxBottom, footerRect.top - 8);
  }
  const spaceBelow = Math.max(0, maxBottom - anchorBottom);
  const spaceAbove = Math.max(0, anchorTop - MENU_MARGIN);
  const flipsAbove = spaceBelow < menuHeight && spaceAbove > spaceBelow;
  const availableSpace = flipsAbove ? spaceAbove : spaceBelow;
  const maxHeight = Math.min(MENU_MAX_HEIGHT, Math.max(48, availableSpace));
  const effectiveHeight = Math.min(menuHeight, maxHeight);
  const top = flipsAbove
    ? Math.max(MENU_MARGIN, anchorTop - effectiveHeight)
    : Math.max(MENU_MARGIN, anchorBottom);
  const quotaRect = flipsAbove ? (obstacles?.quotaRect ?? null) : null;
  if (
    quotaRect &&
    top < quotaRect.bottom + 6 &&
    top + effectiveHeight > quotaRect.top - 6 &&
    left < quotaRect.right + 6 &&
    left + width > quotaRect.left - 6
  ) {
    const shiftedLeft = quotaRect.left - width - 8;
    if (shiftedLeft >= MENU_MARGIN) left = shiftedLeft;
  }
  return { left, top, maxHeight };
}

interface PromptMentionMenuProps {
  id: string;
  items: PromptReferenceItem[];
  hasAnyReferences: boolean;
  activeIndex: number;
  anchorLeft: number;
  anchorTop: number;
  anchorBottom: number;
  onHoverIndex: (index: number) => void;
  onSelect: (item: PromptReferenceItem) => void;
}

export function PromptMentionMenu({
  id,
  items,
  hasAnyReferences,
  activeIndex,
  anchorLeft,
  anchorTop,
  anchorBottom,
  onHoverIndex,
  onSelect,
}: PromptMentionMenuProps): ReactElement {
  const { messages } = useLocale();
  const menuRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const [coords, setCoords] = useState<{ left: number; top: number; maxHeight: number }>(() =>
    clampMentionPosition(
      anchorLeft,
      anchorTop,
      anchorBottom,
      estimateMentionMenuHeight(items.length),
    ),
  );

  useLayoutEffect(() => {
    const measuredHeight = menuRef.current?.offsetHeight || estimateMentionMenuHeight(items.length);
    const next = clampMentionPosition(anchorLeft, anchorTop, anchorBottom, measuredHeight, {
      footerRect: readElementRect("configuration-footer"),
      quotaRect: readElementRect("configuration-quota"),
    });
    setCoords((current) =>
      Math.abs(current.left - next.left) < 1 &&
      Math.abs(current.top - next.top) < 1 &&
      Math.abs(current.maxHeight - next.maxHeight) < 1
        ? current
        : next,
    );
  }, [anchorBottom, anchorLeft, anchorTop, items.length]);

  useEffect(() => {
    if (items.length === 0) return;
    optionRefs.current.get(activeIndex)?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, items.length]);

  return (
    <div
      ref={menuRef}
      id={id}
      className="prompt-mention-menu fixed z-[110] flex max-h-[256px] w-[280px] max-w-[calc(100vw-24px)] flex-col gap-0.5 overflow-y-auto rounded-md border border-rim-focused bg-glass-menu p-1.5 shadow-floating-composer"
      style={{ left: coords.left, top: coords.top, maxHeight: coords.maxHeight }}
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
              ref={(node) => {
                if (node) optionRefs.current.set(index, node);
                else optionRefs.current.delete(index);
              }}
              id={`${id}-option-${index}`}
              type="button"
              tabIndex={-1}
              role="option"
              aria-selected={active}
              data-testid="prompt-mention-item"
              data-slot-id={item.slotID}
              data-active={active ? "true" : undefined}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2 rounded-sm border-0 px-2 py-1.5 text-left transition-colors duration-150 ease-optical",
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
