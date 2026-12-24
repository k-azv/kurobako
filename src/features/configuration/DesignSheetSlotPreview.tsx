import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  cloneElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
} from "react";
import type {
  ConfigReferenceAdmission,
  DesignSheetMediaItem,
  Node,
  ReferenceDesignSheetPreview,
  ReferenceSlot,
  ValidationIssue,
} from "@/api/client";
import { DesignSheetMediaCounts } from "@/components/shared/DesignSheetMediaCounts";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import {
  buildSaveDesignSheetSource,
  collectDesignSheetItemsFromSlots,
} from "@/components/shared/designSheetDraft";
import type { SaveDesignSheetSource } from "@/components/shared/workspaceContracts";
import { CircleAlert, Film, Layers3, XIcon } from "@/components/ui/icons";
import { MediaFrame } from "@/components/ui/media-frame";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { activeMessages, useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { SORTABLE_TRANSITION } from "./referenceDragMotion";

export function resolveDesignSheetSlotInvalidReason(
  slot: ReferenceSlot,
  slotIssue: ValidationIssue | undefined,
  referenceAdmission: ConfigReferenceAdmission | undefined,
  submitErrors: ValidationIssue[] | undefined,
  messages: ReturnType<typeof activeMessages>,
): string {
  if (slot.design_sheet?.missing || slotIssue?.params?.reason === "missing_design_sheet") {
    return messages.validationPromptRefMissingDesignSheet();
  }
  const hasSubmitError = (code: string) =>
    submitErrors?.some((item) => item.code === code) ?? false;
  if (
    (referenceAdmission?.ready === true && !referenceAdmission.design_sheet_accepted) ||
    hasSubmitError("design_sheet_unavailable_in_mode")
  ) {
    return messages.panelDesignSheetSlotUnavailableInMode();
  }
  if (!slotIssue) return "";
  const hasCompatibleItem =
    slot.design_sheet?.items.some((item) => item.compatible === true) ?? false;
  if (hasSubmitError("design_sheet_no_compatible_inputs") && !hasCompatibleItem) {
    return messages.panelDesignSheetSlotNoCompatibleInputs();
  }
  return messages.panelDesignSheetSlotQuotaExceeded();
}

export function useDesignSheetQuickSave(
  nodeID: string,
  references: readonly ReferenceSlot[] | undefined,
  sources: Record<string, Node>,
  slotKind: (slot: ReferenceSlot) => string,
  onSaveDesignSheet: ((source: SaveDesignSheetSource) => void) | undefined,
): { canSave: boolean; onSave: (() => void) | undefined } {
  const nonceRef = useRef(0);
  const items = useMemo(
    () => collectDesignSheetItemsFromSlots(references ?? [], sources, slotKind),
    [references, slotKind, sources],
  );
  const onSave = useCallback(() => {
    if (!onSaveDesignSheet) return;
    const source = buildSaveDesignSheetSource(`config:${nodeID}:${++nonceRef.current}`, items);
    if (source) onSaveDesignSheet(source);
  }, [items, nodeID, onSaveDesignSheet]);
  return {
    canSave: Boolean(onSaveDesignSheet && items.length > 0),
    onSave: onSaveDesignSheet ? onSave : undefined,
  };
}

export function pickDesignSheetCoverItem(
  items: readonly Pick<DesignSheetMediaItem, "kind" | "name" | "media">[],
): Pick<DesignSheetMediaItem, "kind" | "name" | "media"> | undefined {
  if (items.length === 0) return undefined;
  return items.find((item) => item.kind === "image") ?? items[0];
}

export interface DesignSheetStackedThumbProps {
  preview?: ReferenceDesignSheetPreview;
  missing?: boolean;
  invalid?: boolean;
  sizeClassName?: string;
}

export function DesignSheetStackedThumb({
  preview,
  missing = false,
  invalid = false,
  sizeClassName = "size-[38px]",
}: DesignSheetStackedThumbProps): ReactElement {
  const items = preview?.items ?? [];
  const cover = missing ? undefined : pickDesignSheetCoverItem(items);
  const backLayerCount = missing ? 0 : Math.min(2, Math.max(0, items.length - 1));
  const stackBorderClass = invalid ? "border-status-failed-border" : "border-rim-resting";
  let stackOffsetClass = "";
  if (backLayerCount >= 2) stackOffsetClass = "mt-[2px] mr-[4px]";
  else if (backLayerCount === 1) stackOffsetClass = "mr-[2px]";

  let visual: ReactElement;
  if (missing) {
    visual = (
      <span className="grid size-full place-items-center">
        <CircleAlert size={16} aria-hidden="true" />
      </span>
    );
  } else if (cover) {
    visual = (
      <MediaAssetVisual
        kind={cover.kind}
        media={cover.media}
        name={cover.name}
        mode={cover.kind === "audio" ? "icon" : "thumbnail"}
      />
    );
  } else {
    visual = (
      <span className="grid size-full place-items-center">
        <Layers3 size={15} aria-hidden="true" />
      </span>
    );
  }

  return (
    <span
      className={cn(
        "relative inline-flex flex-none items-center justify-center",
        sizeClassName,
        stackOffsetClass,
      )}
    >
      {backLayerCount >= 2 ? (
        <span
          aria-hidden="true"
          data-stack-layer="2"
          className={cn(
            "absolute inset-0 translate-x-[5px] -translate-y-[5px] rounded-xs border bg-panel opacity-85",
            stackBorderClass,
          )}
        />
      ) : null}
      {backLayerCount >= 1 ? (
        <span
          aria-hidden="true"
          data-stack-layer="1"
          className={cn(
            "absolute inset-0 translate-x-[2.5px] -translate-y-[2.5px] rounded-xs border bg-well",
            stackBorderClass,
          )}
        />
      ) : null}
      <MediaFrame
        as="span"
        radius="xs"
        rim={false}
        className={cn(
          "relative size-full flex-none border bg-interactive-subtle [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover",
          invalid
            ? "border-status-failed-border text-status-failed"
            : "border-border-subtle text-ink-secondary",
        )}
      >
        {visual}
      </MediaFrame>
    </span>
  );
}

export interface DesignSheetPreviewPopoverProps {
  preview: ReferenceDesignSheetPreview;
  displayName: string;
  invalidReason?: string;
  disabled?: boolean;
  onHighlightChange?: (highlighted: boolean) => void;
  children: ReactElement<{
    onMouseEnter?: (event: MouseEvent<HTMLElement>) => void;
    onMouseLeave?: (event: MouseEvent<HTMLElement>) => void;
    onClick?: (event: MouseEvent<HTMLElement>) => void;
  }>;
}

/**
 * Shared darkroom preview popover for aggregate design sheet slots and inline `@` pills.
 * Supports both hover preview and click-pinned inspection with zero redundant prefixes or middle dots.
 */
export function DesignSheetPreviewPopover({
  preview,
  displayName,
  invalidReason = "",
  disabled = false,
  onHighlightChange,
  children,
}: DesignSheetPreviewPopoverProps): ReactElement {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);

  useEffect(() => {
    if (!disabled) return;
    setPinned(false);
    setHovered(false);
  }, [disabled]);

  const open = !disabled && (pinned || hovered);
  const description = preview.description.trim();
  const hasContent = preview.items.length > 0 || description !== "" || invalidReason !== "";

  if (!hasContent) {
    return children;
  }

  const originalEnter = children.props.onMouseEnter;
  const originalLeave = children.props.onMouseLeave;
  const originalClick = children.props.onClick;

  const trigger = cloneElement(children, {
    onMouseEnter: (event: MouseEvent<HTMLElement>) => {
      originalEnter?.(event);
      if (!disabled) setHovered(true);
      onHighlightChange?.(true);
    },
    onMouseLeave: (event: MouseEvent<HTMLElement>) => {
      originalLeave?.(event);
      setHovered(false);
      if (!pinned) onHighlightChange?.(false);
    },
    onClick: (event: MouseEvent<HTMLElement>) => {
      originalClick?.(event);
      if (disabled) return;
      const next = !pinned;
      setPinned(next);
      onHighlightChange?.(next || hovered);
    },
  });

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (details?.reason === "trigger-press") return;
        if (!nextOpen) {
          setPinned(false);
          setHovered(false);
          onHighlightChange?.(false);
        }
      }}
    >
      <PopoverTrigger nativeButton={false} render={trigger} />
      <PopoverContent
        align="start"
        side="top"
        sideOffset={8}
        data-testid="design-sheet-preview-popover"
        className="design-sheet-preview-popover grid w-[min(320px,calc(100vw-32px))] gap-2 rounded-md border border-rim-resting bg-elevated p-2.5 text-ink-primary shadow-floating-composer"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            setPinned(false);
            setHovered(false);
            onHighlightChange?.(false);
          }
        }}
      >
        <div className="flex min-w-0 items-center justify-between gap-2">
          <strong
            className={cn(
              "min-w-0 flex-1 truncate text-xs font-semibold",
              invalidReason ? "text-status-failed" : "text-ink-primary",
            )}
          >
            {displayName}
          </strong>
          {preview.items.length > 0 ? (
            <DesignSheetMediaCounts items={preview.items} dimIncompatible iconSize={11} />
          ) : null}
        </div>
        {invalidReason ? (
          <p className="m-0 text-xs leading-snug text-status-failed">{invalidReason}</p>
        ) : null}
        {preview.items.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {preview.items.map((item) => {
              const incompatible = item.compatible === false;
              return (
                <MediaFrame
                  key={item.id || item.item_index}
                  as="div"
                  radius="xs"
                  rim={false}
                  data-preview-item-index={item.item_index}
                  data-incompatible={incompatible ? "true" : undefined}
                  className={cn(
                    "size-11 flex-none border bg-base [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover",
                    incompatible ? "border-border-subtle opacity-35" : "border-rim-resting",
                  )}
                >
                  <MediaAssetVisual
                    kind={item.kind}
                    media={item.media}
                    name={item.name}
                    mode={item.kind === "audio" ? "icon" : "thumbnail"}
                  />
                  {item.kind === "video" ? (
                    <span
                      aria-hidden="true"
                      data-testid="design-sheet-preview-video-badge"
                      className="pointer-events-none absolute right-0.5 bottom-0.5 grid size-4 place-items-center rounded-xs bg-media-overlay text-ink-primary"
                    >
                      <Film size={10} />
                    </span>
                  ) : null}
                </MediaFrame>
              );
            })}
          </div>
        ) : null}
        {description ? (
          <p className="m-0 max-h-[120px] overflow-y-auto text-xs leading-relaxed whitespace-pre-wrap text-ink-secondary [overflow-wrap:anywhere]">
            {description}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

export interface SortableDesignSheetSlotProps {
  id: string;
  number: number;
  slot: ReferenceSlot;
  displayName: string;
  invalidReason: string;
  readOnly: boolean;
  suspended: boolean;
  highlighted?: boolean;
  reducedMotion?: boolean;
  registerSlotNode?: (id: string, node: HTMLElement | null) => void;
  onHighlightSlot?: (slotID: string | null) => void;
  onRemove: () => void;
}

export function SortableDesignSheetSlot({
  id,
  number,
  slot,
  displayName,
  invalidReason,
  readOnly,
  suspended,
  highlighted = false,
  reducedMotion = false,
  registerSlotNode,
  onHighlightSlot,
  onRemove,
}: SortableDesignSheetSlotProps): ReactElement {
  const { messages } = useLocale();
  const sortable = useSortable({
    id,
    disabled: readOnly,
    transition: reducedMotion ? null : SORTABLE_TRANSITION,
  });
  const setSortableNodeRef = sortable.setNodeRef;
  const setNodeRef = useCallback(
    (node: HTMLElement | null) => {
      setSortableNodeRef(node);
      registerSlotNode?.(id, node);
    },
    [id, registerSlotNode, setSortableNodeRef],
  );
  const preview = slot.design_sheet;
  const missing = preview?.missing === true;
  const invalid = missing || invalidReason !== "";
  const resolvedName = displayName || messages.panelDesignSheetFallbackName();
  const isDragActive = sortable.active !== null;

  let toneClass =
    "border-border-subtle bg-interactive-subtle text-ink-primary hover:border-border-strong";
  if (invalid) {
    toneClass = "border-status-failed-border bg-status-failed-soft text-status-failed";
  } else if (highlighted) {
    toneClass = "border-focus-ring bg-interactive-rest text-ink-primary";
  }

  const cardBody = (
    <div
      className={cn(
        "reference-slot-drag relative flex h-[54px] min-w-[132px] max-w-[184px] flex-none items-center gap-2 rounded-md border px-2 py-1.5 outline-none transition-colors duration-150 ease-optical",
        readOnly ? "cursor-default" : "cursor-grab active:cursor-grabbing",
        toneClass,
      )}
      data-testid={`reference-slot-${number}-drag`}
      aria-label={messages.panelDesignSheetSlotAriaLabel(resolvedName)}
      {...sortable.attributes}
      {...sortable.listeners}
      tabIndex={0}
      aria-disabled={readOnly || undefined}
      onFocus={() => onHighlightSlot?.(id)}
      onBlur={() => onHighlightSlot?.(null)}
    >
      <DesignSheetStackedThumb preview={preview} missing={missing} invalid={invalid} />
      <span className="flex min-w-0 flex-1 flex-col justify-center gap-1">
        <span
          className={cn(
            "truncate text-xs leading-tight font-medium",
            invalid ? "text-status-failed" : "text-ink-primary",
          )}
        >
          {resolvedName}
        </span>
        {preview && preview.items.length > 0 ? (
          <DesignSheetMediaCounts items={preview.items} dimIncompatible iconSize={11} />
        ) : null}
      </span>
    </div>
  );

  const previewNode = preview ? (
    <DesignSheetPreviewPopover
      preview={preview}
      displayName={resolvedName}
      invalidReason={invalidReason}
      disabled={suspended || isDragActive}
      onHighlightChange={(active) => onHighlightSlot?.(active ? id : null)}
    >
      {cardBody}
    </DesignSheetPreviewPopover>
  ) : (
    cardBody
  );

  return (
    <article
      ref={setNodeRef}
      className={cn(
        "reference-slot group relative flex-none touch-none",
        readOnly && "is-readonly",
        sortable.isDragging && "is-dragging opacity-25",
      )}
      data-testid={`reference-slot-${number}`}
      data-slot-id={slot.id}
      data-slot-kind="design_sheet"
      data-slot-invalid={invalid ? "true" : undefined}
      data-ref-highlighted={highlighted ? "true" : undefined}
      aria-label={messages.panelDesignSheetSlotAriaLabel(resolvedName)}
      style={
        sortable.transform || sortable.transition
          ? {
              transform: CSS.Translate.toString(sortable.transform),
              transition: sortable.transition,
            }
          : undefined
      }
    >
      {previewNode}
      <button
        className={cn(
          "reference-slot-remove absolute -top-[7px] -right-[7px] grid size-[18px] cursor-pointer place-items-center rounded-full border border-border-strong bg-media-overlay p-0 text-ink-primary transition-opacity duration-150 ease-optical",
          invalid && !isDragActive
            ? "pointer-events-auto opacity-100"
            : "pointer-events-none opacity-0",
          !isDragActive &&
            "group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
          readOnly && "hidden",
        )}
        data-media-focus="inset"
        data-testid={`reference-slot-remove-${number}`}
        type="button"
        aria-label={messages.panelRemoveDesignSheetAriaLabel(resolvedName)}
        title={messages.panelRemoveReferenceTitle()}
        disabled={readOnly}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onRemove}
      >
        <XIcon size={10} />
      </button>
    </article>
  );
}
