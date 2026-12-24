import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { DesignSheetMediaCounts } from "@/components/shared/DesignSheetMediaCounts";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { Link, LoaderCircle } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { DesignSheetStackedThumb } from "./DesignSheetSlotPreview";
import type {
  PromptMentionAttachedEntry,
  PromptMentionCanvasEntry,
  PromptMentionDesignSheetEntry,
  PromptMentionGroups,
  PromptMentionOption,
} from "./promptReferences";

const MENU_MAX_HEIGHT = 300;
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

function estimateMentionMenuHeight(groups: PromptMentionGroups): number {
  const rowCount =
    groups.attached.length +
    groups.canvasNodes.length +
    groups.designSheets.length +
    (groups.canvasLoading ? 1 : 0) +
    (groups.designSheetLoading ? 1 : 0);
  if (rowCount <= 0) return 48;
  const hasMultipleGroups = groups.hasCanvasContent || groups.hasDesignSheetContent;
  const groupHeaderOverhead =
    (hasMultipleGroups && groups.attached.length > 0 ? 22 : 0) +
    (groups.hasCanvasContent ? 22 : 0) +
    (groups.hasDesignSheetContent ? 22 : 0);
  return Math.min(MENU_MAX_HEIGHT, 12 + groupHeaderOverhead + rowCount * 42);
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

interface MentionThumbnailProps {
  kind: string;
  media?: PromptMentionCanvasEntry["choice"]["media"];
  name?: string;
  dimmed?: boolean;
}

function MentionThumbnail({
  kind,
  media,
  name,
  dimmed = false,
}: MentionThumbnailProps): ReactElement {
  return (
    <span
      className={cn(
        "grid size-[26px] flex-none place-items-center overflow-hidden rounded-xs border border-border-subtle bg-interactive-subtle [&_img]:size-full [&_img]:object-cover",
        dimmed && "opacity-65",
      )}
    >
      {kind === "text" ? (
        <b className="font-mono text-xs text-ink-secondary" aria-hidden="true">
          T
        </b>
      ) : (
        <MediaAssetVisual
          kind={kind}
          media={media}
          name={name}
          mode={kind === "image" ? "thumbnail" : "icon"}
        />
      )}
    </span>
  );
}

interface AttachedMentionRowProps {
  menuID: string;
  entry: PromptMentionAttachedEntry;
  active: boolean;
  registerRef: (index: number, node: HTMLButtonElement | null) => void;
  onHoverIndex: (index: number) => void;
  onSelectOption: (option: PromptMentionOption) => void;
}

function AttachedMentionRow({
  menuID,
  entry,
  active,
  registerRef,
  onHoverIndex,
  onSelectOption,
}: AttachedMentionRowProps): ReactElement {
  const { item, displayName, selectableIndex, key } = entry;
  const blocked = selectableIndex === null || (item.kind === "design_sheet" && !item.valid);
  const blockedReason = blocked ? item.invalidReason : "";
  const reasonID =
    blocked && blockedReason ? `${menuID}-attached-reason-${item.slotID}` : undefined;
  let trailingMeta: ReactElement | null = null;
  if (item.kind === "design_sheet") {
    if (item.slot.design_sheet && item.slot.design_sheet.items.length > 0) {
      trailingMeta = (
        <DesignSheetMediaCounts
          items={item.slot.design_sheet.items}
          dimIncompatible
          iconSize={11}
          className="gap-1.5"
        />
      );
    }
  } else {
    trailingMeta = (
      <span className="flex-none rounded-pill bg-interactive-rest px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary">
        {item.fixedRole ? item.roleLabel : item.kindLabel}
      </span>
    );
  }
  let rowToneClass = "cursor-pointer bg-transparent text-ink-primary hover:bg-interactive-hover";
  if (blocked) {
    rowToneClass = "cursor-not-allowed bg-transparent text-ink-muted opacity-75";
  } else if (active) {
    rowToneClass = "cursor-pointer bg-interactive-active text-ink-primary";
  }
  return (
    <button
      ref={selectableIndex !== null ? (node) => registerRef(selectableIndex, node) : undefined}
      id={selectableIndex !== null ? `${menuID}-option-${selectableIndex}` : undefined}
      type="button"
      tabIndex={-1}
      role="option"
      aria-selected={blocked ? false : active}
      aria-disabled={blocked ? "true" : undefined}
      aria-describedby={reasonID}
      data-testid="prompt-mention-item"
      data-source="attached"
      data-slot-id={item.slotID}
      data-blocked={blocked ? "true" : undefined}
      data-active={!blocked && active ? "true" : undefined}
      className={cn(
        "flex w-full items-center gap-2 rounded-sm border-0 px-2 py-1.5 text-left transition-colors duration-150 ease-optical",
        rowToneClass,
      )}
      onMouseEnter={() => {
        if (!blocked && selectableIndex !== null) onHoverIndex(selectableIndex);
      }}
      onClick={() => {
        if (blocked) return;
        onSelectOption({ source: "attached", key, item });
      }}
    >
      {item.kind === "design_sheet" ? (
        <span className={cn("flex-none", blocked && "opacity-75")}>
          <DesignSheetStackedThumb
            preview={item.slot.design_sheet}
            missing={item.slot.design_sheet?.missing}
            invalid={!item.valid}
            sizeClassName="size-[26px]"
          />
        </span>
      ) : (
        <MentionThumbnail kind={item.kind} media={item.slot.media} name={item.slot.media?.name} />
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span
          className={cn(
            "truncate text-xs font-medium",
            blocked ? "text-ink-secondary" : "text-ink-primary",
          )}
        >
          {displayName}
        </span>
        {blockedReason ? (
          <span
            id={reasonID}
            title={blockedReason}
            className="line-clamp-2 text-[11px] leading-[1.35] text-status-failed"
          >
            {blockedReason}
          </span>
        ) : (
          <span className="truncate text-[11px] text-ink-muted">{item.disambiguationDetail}</span>
        )}
      </span>
      {trailingMeta}
    </button>
  );
}

interface CanvasMentionRowProps {
  menuID: string;
  entry: PromptMentionCanvasEntry;
  active: boolean;
  registerRef: (index: number, node: HTMLButtonElement | null) => void;
  onHoverIndex: (index: number) => void;
  onSelectOption: (option: PromptMentionOption) => void;
}

function CanvasMentionRow({
  menuID,
  entry,
  active,
  registerRef,
  onHoverIndex,
  onSelectOption,
}: CanvasMentionRowProps): ReactElement {
  const { key, nodeID, choice, kindLabel, detail, blockedReason, selectableIndex } = entry;
  const blocked = Boolean(blockedReason);
  const reasonID = blocked ? `${menuID}-reason-${nodeID}` : undefined;
  let rowToneClass = "cursor-pointer bg-transparent text-ink-primary hover:bg-interactive-hover";
  if (blocked) {
    rowToneClass = "cursor-not-allowed bg-transparent text-ink-muted opacity-75";
  } else if (active) {
    rowToneClass = "cursor-pointer bg-interactive-active text-ink-primary";
  }
  let secondaryLine: ReactElement | null = null;
  if (blocked) {
    secondaryLine = (
      <span
        id={reasonID}
        title={blockedReason}
        className="line-clamp-2 text-[11px] leading-[1.35] text-status-failed"
      >
        {blockedReason}
      </span>
    );
  } else if (detail) {
    secondaryLine = <span className="truncate text-[11px] text-ink-muted">{detail}</span>;
  }
  return (
    <button
      ref={selectableIndex !== null ? (node) => registerRef(selectableIndex, node) : undefined}
      id={selectableIndex !== null ? `${menuID}-option-${selectableIndex}` : undefined}
      type="button"
      tabIndex={-1}
      role="option"
      aria-selected={blocked ? false : active}
      aria-disabled={blocked ? "true" : undefined}
      aria-describedby={reasonID}
      data-testid="prompt-mention-item"
      data-source="canvas_node"
      data-node-id={nodeID}
      data-blocked={blocked ? "true" : undefined}
      data-active={!blocked && active ? "true" : undefined}
      className={cn(
        "flex w-full items-center gap-2 rounded-sm border-0 px-2 py-1.5 text-left transition-colors duration-150 ease-optical",
        rowToneClass,
      )}
      onMouseEnter={() => {
        if (!blocked && selectableIndex !== null) onHoverIndex(selectableIndex);
      }}
      onClick={() => {
        if (blocked) return;
        onSelectOption({ source: "canvas_node", key, nodeID, choice, kindLabel, detail });
      }}
    >
      <MentionThumbnail
        kind={choice.kind}
        media={choice.media}
        name={choice.name}
        dimmed={blocked}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span
          className={cn(
            "truncate text-xs font-medium",
            blocked ? "text-ink-secondary" : "text-ink-primary",
          )}
        >
          {choice.name}
        </span>
        {secondaryLine}
      </span>
      <span className="inline-flex flex-none items-center gap-1 rounded-pill bg-interactive-rest px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary">
        {!blocked ? <Link size={10} aria-hidden="true" /> : null}
        {kindLabel}
      </span>
    </button>
  );
}

interface DesignSheetMentionRowProps {
  menuID: string;
  entry: PromptMentionDesignSheetEntry;
  active: boolean;
  registerRef: (index: number, node: HTMLButtonElement | null) => void;
  onHoverIndex: (index: number) => void;
  onSelectOption: (option: PromptMentionOption) => void;
}

function DesignSheetMentionRow({
  menuID,
  entry,
  active,
  registerRef,
  onHoverIndex,
  onSelectOption,
}: DesignSheetMentionRowProps): ReactElement {
  const { key, sheet, detail, blockedReason, countItems, selectableIndex } = entry;
  const blocked = Boolean(blockedReason);
  const reasonID = blocked ? `${menuID}-design-sheet-reason-${sheet.id}` : undefined;
  let rowToneClass = "cursor-pointer bg-transparent text-ink-primary hover:bg-interactive-hover";
  if (blocked) {
    rowToneClass = "cursor-not-allowed bg-transparent text-ink-muted opacity-75";
  } else if (active) {
    rowToneClass = "cursor-pointer bg-interactive-active text-ink-primary";
  }
  let secondaryLine: ReactElement | null = null;
  if (blocked) {
    secondaryLine = (
      <span
        id={reasonID}
        title={blockedReason}
        className="line-clamp-2 text-[11px] leading-[1.35] text-status-failed"
      >
        {blockedReason}
      </span>
    );
  } else if (detail) {
    secondaryLine = <span className="truncate text-[11px] text-ink-muted">{detail}</span>;
  }
  const preview = {
    id: sheet.id,
    scope: sheet.scope,
    name: sheet.name,
    description: sheet.description,
    missing: false,
    items: sheet.items.map((item, idx) => ({
      ...item,
      compatible: countItems[idx]?.compatible !== false,
    })),
  };
  return (
    <button
      ref={selectableIndex !== null ? (node) => registerRef(selectableIndex, node) : undefined}
      id={selectableIndex !== null ? `${menuID}-option-${selectableIndex}` : undefined}
      type="button"
      tabIndex={-1}
      role="option"
      aria-selected={blocked ? false : active}
      aria-disabled={blocked ? "true" : undefined}
      aria-describedby={reasonID}
      data-testid="prompt-mention-item"
      data-source="design_sheet"
      data-design-sheet-id={sheet.id}
      data-blocked={blocked ? "true" : undefined}
      data-active={!blocked && active ? "true" : undefined}
      className={cn(
        "flex w-full items-center gap-2 rounded-sm border-0 px-2 py-1.5 text-left transition-colors duration-150 ease-optical",
        rowToneClass,
      )}
      onMouseEnter={() => {
        if (!blocked && selectableIndex !== null) onHoverIndex(selectableIndex);
      }}
      onClick={() => {
        if (blocked) return;
        onSelectOption({ source: "design_sheet", key, sheet, detail });
      }}
    >
      <span className={cn("flex-none", blocked && "opacity-65")}>
        <DesignSheetStackedThumb preview={preview} sizeClassName="size-[26px]" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span
          className={cn(
            "truncate text-xs font-medium",
            blocked ? "text-ink-secondary" : "text-ink-primary",
          )}
        >
          {sheet.name}
        </span>
        {secondaryLine}
      </span>
      {countItems.length > 0 ? (
        <DesignSheetMediaCounts
          items={countItems}
          dimIncompatible
          iconSize={11}
          className="gap-1.5"
        />
      ) : null}
    </button>
  );
}

interface PromptMentionMenuProps {
  id: string;
  groups: PromptMentionGroups;
  hasAnyOptions: boolean;
  activeIndex: number;
  anchorLeft: number;
  anchorTop: number;
  anchorBottom: number;
  onHoverIndex: (index: number) => void;
  onSelect: (option: PromptMentionOption) => void;
}

export function PromptMentionMenu({
  id,
  groups,
  hasAnyOptions,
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
  const visualRowCount =
    groups.attached.length +
    groups.canvasNodes.length +
    groups.designSheets.length +
    (groups.canvasLoading ? 1 : 0) +
    (groups.designSheetLoading ? 1 : 0) +
    (groups.hasCanvasContent ? 1 : 0) +
    (groups.hasDesignSheetContent ? 1 : 0);
  const [coords, setCoords] = useState<{ left: number; top: number; maxHeight: number }>(() =>
    clampMentionPosition(anchorLeft, anchorTop, anchorBottom, estimateMentionMenuHeight(groups)),
  );

  useLayoutEffect(() => {
    const measuredHeight = menuRef.current?.offsetHeight || estimateMentionMenuHeight(groups);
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
  }, [anchorBottom, anchorLeft, anchorTop, visualRowCount]);

  useEffect(() => {
    if (groups.selectableOptions.length === 0) return;
    optionRefs.current.get(activeIndex)?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, groups.selectableOptions.length]);

  const registerOptionRef = (index: number, node: HTMLButtonElement | null) => {
    if (node) optionRefs.current.set(index, node);
    else optionRefs.current.delete(index);
  };

  const attachedGroupLabelID = `${id}-group-attached`;
  const canvasGroupLabelID = `${id}-group-canvas`;
  const designSheetsGroupLabelID = `${id}-group-design-sheets`;
  const hasMultipleGroups = groups.hasCanvasContent || groups.hasDesignSheetContent;
  const isEmpty = groups.attached.length === 0 && !hasMultipleGroups;

  let menuBody: ReactElement | ReactElement[];
  if (isEmpty) {
    menuBody = (
      <div className="px-2 py-2.5 text-center text-xs text-ink-muted">
        {hasAnyOptions ? messages.panelMentionNoMatches() : messages.panelMentionEmpty()}
      </div>
    );
  } else if (!hasMultipleGroups) {
    menuBody = groups.attached.map((entry) => (
      <AttachedMentionRow
        key={entry.key}
        menuID={id}
        entry={entry}
        active={entry.selectableIndex === activeIndex}
        registerRef={registerOptionRef}
        onHoverIndex={onHoverIndex}
        onSelectOption={onSelect}
      />
    ));
  } else {
    menuBody = (
      <>
        {groups.attached.length > 0 ? (
          <div
            role="group"
            aria-labelledby={attachedGroupLabelID}
            className="flex flex-col gap-0.5"
          >
            <div
              id={attachedGroupLabelID}
              data-testid="prompt-mention-group-attached"
              className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-ink-muted"
            >
              {messages.panelMentionGroupAttached()}
            </div>
            {groups.attached.map((entry) => (
              <AttachedMentionRow
                key={entry.key}
                menuID={id}
                entry={entry}
                active={entry.selectableIndex === activeIndex}
                registerRef={registerOptionRef}
                onHoverIndex={onHoverIndex}
                onSelectOption={onSelect}
              />
            ))}
          </div>
        ) : null}
        {groups.hasCanvasContent ? (
          <div
            role="group"
            aria-labelledby={canvasGroupLabelID}
            className={cn(
              "flex flex-col gap-0.5",
              groups.attached.length > 0 && "mt-1 border-t border-border-subtle pt-1",
            )}
          >
            <div
              id={canvasGroupLabelID}
              data-testid="prompt-mention-group-canvas"
              className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-ink-muted"
            >
              {messages.panelMentionGroupCanvasNodes()}
            </div>
            {groups.canvasLoading ? (
              <div
                className="flex items-center gap-2 px-2 py-1.5 text-[11px] text-ink-muted"
                data-testid="prompt-mention-canvas-loading"
              >
                <LoaderCircle size={12} className="spin flex-none" aria-hidden="true" />
                <span>{messages.panelMentionCanvasLoading()}</span>
              </div>
            ) : null}
            {groups.canvasNodes.map((entry) => (
              <CanvasMentionRow
                key={entry.key}
                menuID={id}
                entry={entry}
                active={entry.selectableIndex === activeIndex}
                registerRef={registerOptionRef}
                onHoverIndex={onHoverIndex}
                onSelectOption={onSelect}
              />
            ))}
          </div>
        ) : null}
        {groups.hasDesignSheetContent ? (
          <div
            role="group"
            aria-labelledby={designSheetsGroupLabelID}
            className={cn(
              "flex flex-col gap-0.5",
              (groups.attached.length > 0 || groups.hasCanvasContent) &&
                "mt-1 border-t border-border-subtle pt-1",
            )}
          >
            <div
              id={designSheetsGroupLabelID}
              data-testid="prompt-mention-group-design-sheets"
              className="px-2 pt-1 pb-0.5 text-[11px] font-medium text-ink-muted"
            >
              {messages.panelMentionGroupDesignSheets()}
            </div>
            {groups.designSheetLoading ? (
              <div
                className="flex items-center gap-2 px-2 py-1.5 text-[11px] text-ink-muted"
                data-testid="prompt-mention-design-sheets-loading"
              >
                <LoaderCircle size={12} className="spin flex-none" aria-hidden="true" />
                <span>{messages.panelMentionDesignSheetsLoading()}</span>
              </div>
            ) : null}
            {groups.designSheets.map((entry) => (
              <DesignSheetMentionRow
                key={entry.key}
                menuID={id}
                entry={entry}
                active={entry.selectableIndex === activeIndex}
                registerRef={registerOptionRef}
                onHoverIndex={onHoverIndex}
                onSelectOption={onSelect}
              />
            ))}
          </div>
        ) : null}
      </>
    );
  }

  return (
    <div
      ref={menuRef}
      id={id}
      className="prompt-mention-menu fixed z-[110] flex max-h-[300px] w-[280px] max-w-[calc(100vw-24px)] flex-col gap-0.5 overflow-y-auto rounded-md border border-rim-focused bg-panel p-1.5 shadow-floating-composer"
      style={{ left: coords.left, top: coords.top, maxHeight: coords.maxHeight }}
      role="listbox"
      aria-label={messages.panelMentionMenuAriaLabel()}
      data-testid="prompt-mention-menu"
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {menuBody}
    </div>
  );
}
