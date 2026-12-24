import { useMemo, type ReactNode } from "react";
import type { ConfigReferenceAdmission, DesignSheet } from "@/api/client";
import { DesignSheetMediaCounts } from "@/components/shared/DesignSheetMediaCounts";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { Chip } from "@/components/ui/chip";
import { Layers3, LoaderCircle } from "@/components/ui/icons";
import { MediaFrame } from "@/components/ui/media-frame";
import { TooltipHint } from "@/components/ui/tooltip";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { evaluateDesignSheetAdmission } from "./designSheetAdmission";
import { pickDesignSheetCoverItem } from "./DesignSheetSlotPreview";

export type DesignSheetScopeFilter = "all" | "project" | "global";

export interface DesignSheetChoicesProps {
  sheets: DesignSheet[];
  scopeFilter: DesignSheetScopeFilter;
  onScopeFilterChange: (scope: DesignSheetScopeFilter) => void;
  attachedDesignSheetSet: ReadonlySet<string>;
  referenceAdmission: ConfigReferenceAdmission | undefined;
  reservedKinds: Record<string, number>;
  modelBlockReason: string;
  loading: boolean;
  query: string;
  choosing: boolean;
  loadingFallback: ReactNode;
  emptyFallback: ReactNode;
  filterEmptyFallback: ReactNode;
  onChoose: (sheet: DesignSheet) => Promise<void>;
}

export function DesignSheetChoices({
  sheets,
  scopeFilter,
  onScopeFilterChange,
  attachedDesignSheetSet,
  referenceAdmission,
  reservedKinds,
  modelBlockReason,
  loading,
  query,
  choosing,
  loadingFallback,
  emptyFallback,
  filterEmptyFallback,
  onChoose,
}: DesignSheetChoicesProps): React.JSX.Element {
  const { messages } = useLocale();
  const normalizedQuery = query.trim().toLowerCase();
  const rankedSheets = useMemo(() => {
    const entries = sheets
      .filter((sheet) => scopeFilter === "all" || sheet.scope === scopeFilter)
      .flatMap((sheet, index) => {
        const nameMatches = !normalizedQuery || sheet.name.toLowerCase().includes(normalizedQuery);
        const descMatches =
          normalizedQuery !== "" && sheet.description.toLowerCase().includes(normalizedQuery);
        if (!nameMatches && !descMatches) return [];
        const admission = evaluateDesignSheetAdmission({
          sheet,
          admission: referenceAdmission,
          attachedDesignSheetIDs: attachedDesignSheetSet,
          reservedKinds,
          modelBlockReason,
        });
        return [{ sheet, admission, nameMatches, index }];
      });
    entries.sort(
      (left, right) =>
        Number(!left.admission.allowed) - Number(!right.admission.allowed) ||
        Number(right.nameMatches) - Number(left.nameMatches) ||
        left.index - right.index,
    );
    return entries;
  }, [
    attachedDesignSheetSet,
    modelBlockReason,
    normalizedQuery,
    referenceAdmission,
    reservedKinds,
    scopeFilter,
    sheets,
  ]);

  if (loading) {
    return (
      <div className="flex h-full min-h-[140px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-subtle p-5 text-center text-ink-muted">
        <LoaderCircle className="spin" size={22} />
        {loadingFallback}
      </div>
    );
  }
  if (!sheets.length) {
    return <>{emptyFallback}</>;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <div className="flex items-center justify-between gap-3">
        <div
          className="flex gap-[5px]"
          role="group"
          aria-label={messages.pickerDesignSheetScopeAriaLabel()}
        >
          {(
            [
              ["all", messages.pickerScopeAll(), "reference-design-sheet-scope-all"],
              ["project", messages.pickerScopeProject(), "reference-design-sheet-scope-project"],
              ["global", messages.pickerScopeGlobal(), "reference-design-sheet-scope-global"],
            ] as const
          ).map(([value, label, testID]) => {
            const active = scopeFilter === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                data-testid={testID}
                className={cn(
                  "h-7 cursor-pointer rounded-pill border-0 px-3 text-xs transition-colors duration-150 ease-optical",
                  active
                    ? "bg-interactive-active font-semibold text-ink-primary"
                    : "bg-interactive-subtle font-medium text-ink-secondary hover:bg-interactive-hover hover:text-ink-primary",
                )}
                onClick={() => onScopeFilterChange(value)}
              >
                {label}
              </button>
            );
          })}
        </div>
        <span className="font-mono text-[11px] tabular-nums text-ink-muted">
          {messages.pickerItemCount(rankedSheets.length)}
        </span>
      </div>
      {rankedSheets.length ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(215px,1fr))] content-start gap-2.5 pb-1">
          {rankedSheets.map(({ sheet, admission }, index) => {
            const cover = pickDesignSheetCoverItem(sheet.items);
            const countItems = sheet.items.map((item, itemIdx) => ({
              kind: item.kind,
              compatible: admission.itemCompatibility[itemIdx] !== false,
            }));
            const blocked = !admission.allowed;
            const reasonID = `reference-design-sheet-reason-${sheet.id}-${index}`;
            let reasonNode: ReactNode = null;
            if (admission.alreadyReferenced) {
              reasonNode = (
                <span id={reasonID} className="truncate text-[11px] text-ink-muted">
                  {admission.reason}
                </span>
              );
            } else if (blocked) {
              reasonNode = (
                <small
                  id={reasonID}
                  title={admission.reason}
                  className="line-clamp-2 text-[11px] leading-[1.35] text-status-failed"
                >
                  {admission.reason}
                </small>
              );
            }
            const button = (
              <button
                key={sheet.id}
                type="button"
                className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-md border border-border-subtle bg-interactive-subtle p-[9px] text-left text-ink-primary transition-colors hover:not-data-[blocked=true]:border-interactive-strong hover:not-data-[blocked=true]:bg-interactive-rest data-[blocked=true]:cursor-not-allowed data-[blocked=true]:border-status-failed-border data-[blocked=true]:opacity-72 data-[referenced=true]:border-border-subtle data-[referenced=true]:bg-sunken/70 data-[referenced=true]:opacity-58"
                data-testid={`reference-design-sheet-${sheet.id}`}
                data-referenced={admission.alreadyReferenced ? "true" : undefined}
                data-blocked={blocked ? "true" : undefined}
                aria-disabled={blocked ? "true" : undefined}
                aria-describedby={blocked ? reasonID : undefined}
                disabled={choosing}
                onClick={() => {
                  if (blocked) return;
                  void onChoose(sheet);
                }}
              >
                <MediaFrame
                  as="span"
                  radius="md"
                  rim={false}
                  className="size-[54px] flex-none bg-panel [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
                >
                  {cover ? (
                    <MediaAssetVisual
                      kind={cover.kind}
                      media={cover.media}
                      name={cover.name}
                      mode={cover.kind === "audio" ? "icon" : "thumbnail"}
                    />
                  ) : (
                    <span className="grid size-full place-items-center text-ink-secondary">
                      <Layers3 size={20} aria-hidden="true" />
                    </span>
                  )}
                </MediaFrame>
                <span className="grid min-w-0 flex-1 gap-1">
                  <strong className="truncate text-[13px] font-semibold">{sheet.name}</strong>
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Chip
                      variant="status"
                      size="xs"
                      className="h-auto flex-none px-[7px] py-px text-[11px] leading-[1.4] text-ink-secondary ring-0"
                    >
                      {sheet.scope === "global"
                        ? messages.pickerBadgeGlobal()
                        : messages.pickerBadgeProject()}
                    </Chip>
                    {sheet.items.length > 0 ? (
                      <DesignSheetMediaCounts items={countItems} dimIncompatible iconSize={11} />
                    ) : null}
                  </span>
                  {reasonNode}
                </span>
              </button>
            );
            if (!blocked || admission.alreadyReferenced) return button;
            return (
              <TooltipHint key={sheet.id} label={admission.reason} delay={0}>
                {button}
              </TooltipHint>
            );
          })}
        </div>
      ) : (
        filterEmptyFallback
      )}
    </div>
  );
}
