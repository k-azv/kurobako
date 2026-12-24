import { memo, useRef, type ReactElement } from "react";
import { Link, SlidersHorizontal } from "@/components/ui/icons";
import { MenuItem } from "@/components/ui/menu";
import type { DesignSheet } from "@/api/client";
import { DesignSheetMediaCounts } from "@/components/shared/DesignSheetMediaCounts";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { InlineNameInput } from "./InlineNameInput";
import {
  CardActionMenu,
  cardInteractions,
  useCardMenu,
  type CommonCardProps,
} from "./LibraryCards";
import { designSheetCoverItems } from "./libraryTypes";

export interface DesignSheetCardProps extends CommonCardProps {
  sheet: DesignSheet;
  canAttachToSelected?: boolean;
  attaching?: boolean;
  onAttachToSelected?: () => void;
  onEdit: () => void;
  onCut: () => void;
}

export const DesignSheetCard = memo(function DesignSheetCard({
  sheet,
  selected = false,
  cut = false,
  renaming = false,
  deleting = false,
  canAttachToSelected = false,
  attaching = false,
  onAttachToSelected,
  onSelect,
  onBeginDrag,
  onEdit,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onCut,
  onMove,
  onDelete,
}: DesignSheetCardProps): ReactElement {
  const { messages } = useLocale();
  const cardRef = useRef<HTMLElement>(null);
  const menu = useCardMenu(renaming, onSelect, cardRef);
  const collage = designSheetCoverItems(sheet.items);
  const hasMedia = collage.length > 0;
  const trimmedDesc = sheet.description.trim();

  return (
    <article
      ref={cardRef}
      data-media-focus={hasMedia ? "inset" : undefined}
      {...cardInteractions(
        cn(
          "group relative flex aspect-video min-h-[118px] min-w-0 cursor-grab touch-none flex-col overflow-hidden rounded-sm transition-[box-shadow,opacity] duration-150 ease-optical active:cursor-grabbing [contain-intrinsic-size:auto_118px] [content-visibility:auto]",
          hasMedia ? "bg-base" : "bg-elevated",
          selected
            ? "shadow-card-sm ring-[1.5px] ring-inset ring-focus-ring"
            : "ring-1 ring-inset ring-rim-resting hover:ring-rim-focused",
        ),
        {
          cut,
          renaming,
          onSelect,
          onActivate: onEdit,
          onBeginDrag,
          onContextMenu: menu.openAtPoint,
          onContextMenuFromKeyboard: menu.openFromKeyboard,
        },
      )}
      data-testid={`library-design-sheet-${sheet.id}`}
      aria-label={messages.libraryDesignSheetCardAriaLabel(sheet.name)}
    >
      {hasMedia ? (
        <div
          className={cn(
            "absolute inset-0 grid size-full gap-px bg-canvas",
            collage.length === 1 && "grid-cols-1 grid-rows-1",
            collage.length === 2 && "grid-cols-2 grid-rows-1",
            collage.length >= 3 && "grid-cols-2 grid-rows-2",
          )}
        >
          {collage.map((item, index) => (
            <div
              key={item.id}
              className={cn(
                "relative min-h-0 min-w-0 overflow-hidden bg-base [&_img]:block [&_img]:size-full [&_img]:object-cover [&_video]:block [&_video]:size-full [&_video]:object-cover",
                collage.length === 3 && index === 0 && "row-span-2",
              )}
            >
              <MediaAssetVisual
                kind={item.kind}
                media={item.media}
                name={item.name}
                mode={item.kind === "audio" ? "icon" : "thumbnail"}
              />
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="absolute inset-0 overflow-hidden bg-elevated px-2.5 pt-2.5 pb-10 text-[11.5px] leading-[1.5] text-ink-secondary [overflow-wrap:anywhere]">
            <p className="m-0 line-clamp-3">{trimmedDesc}</p>
          </div>
          <div
            className="library-text-card-blur pointer-events-none absolute inset-x-0 bottom-0 z-[1] h-[54%]"
            aria-hidden="true"
          />
        </>
      )}

      <div
        className={cn(
          "absolute inset-x-1.5 top-1.5 z-2 flex items-center justify-end gap-[5px] transition-opacity duration-150 ease-optical",
          selected
            ? "opacity-100"
            : "library-card-actions opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 has-[[aria-expanded=true]]:opacity-100",
        )}
      >
        <CardActionMenu
          menu={menu}
          mediaOverlay={hasMedia}
          triggerTestID={`library-design-sheet-menu-${sheet.id}`}
          triggerLabel={messages.libraryDesignSheetActionsAriaLabel(sheet.name)}
          menuTestID={`library-design-sheet-context-menu-${sheet.id}`}
          deleteLabel={messages.sharedActionDelete()}
          deleting={deleting}
          deleteHandoffFocus
          onStartRename={onStartRename}
          onCut={onCut}
          onMove={onMove}
          onDelete={onDelete}
          primaryItems={
            <>
              {onAttachToSelected ? (
                <MenuItem
                  testID={`library-design-sheet-attach-${sheet.id}`}
                  disabled={!canAttachToSelected || attaching}
                  onClick={() => {
                    menu.handoffFocus();
                    onAttachToSelected();
                  }}
                >
                  <Link size={14} />
                  {messages.libraryActionAttachToSelected()}
                </MenuItem>
              ) : null}
              <MenuItem
                onClick={() => {
                  menu.handoffFocus();
                  onEdit();
                }}
              >
                <SlidersHorizontal size={14} />
                {messages.libraryActionEdit()}
              </MenuItem>
            </>
          }
        />
      </div>

      <div
        className={cn(
          "pointer-events-none absolute inset-x-0 bottom-0 z-[1] grid gap-0.5 bg-linear-to-t px-2.5 pb-1.5 has-[input]:pointer-events-auto",
          hasMedia
            ? "from-canvas/94 via-canvas/72 to-transparent pt-6"
            : "from-canvas/95 via-canvas/72 to-transparent pt-5",
        )}
      >
        <div className="flex min-w-0 items-center justify-between gap-2">
          {renaming ? (
            <InlineNameInput
              className="min-w-0 flex-1"
              initialValue={sheet.name}
              testID={`library-design-sheet-rename-${sheet.id}`}
              ariaLabel={messages.libraryRenameDesignSheetAriaLabel(sheet.name)}
              onCommit={onCommitRename}
              onCancel={onCancelRename}
            />
          ) : (
            <strong
              className="min-w-0 flex-1 truncate text-xs font-semibold text-ink-primary"
              title={sheet.name}
            >
              {sheet.name}
            </strong>
          )}
          <DesignSheetMediaCounts
            items={sheet.items}
            testID={`library-design-sheet-counts-${sheet.id}`}
          />
        </div>
        {hasMedia && trimmedDesc ? (
          <p className="m-0 line-clamp-2 text-[11px] leading-[1.35] text-ink-secondary">
            {trimmedDesc}
          </p>
        ) : null}
      </div>
    </article>
  );
});
