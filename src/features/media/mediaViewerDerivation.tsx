import type { AssetDerivation, AssetMetadata, MediaPreview } from "@/api/client";
import { CircleSlash2, FileText } from "@/components/ui/icons";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { roleLabel } from "@/lib/catalogLabels";
import { formatDimensions, formatNumber } from "@/lib/formatters";
import { activeMessages, useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";

type ViewerMessages = ReturnType<typeof activeMessages>;

export interface ViewerParameterRow {
  readonly key: string;
  readonly label: string;
  readonly rawKey?: string;
  readonly value: string;
  readonly rawValue: string;
}

export type ViewerParametersResult =
  | { readonly ok: true; readonly rows: ViewerParameterRow[] }
  | { readonly ok: false; readonly message: string };

export function isDerivationSourceInfoMode(
  media: Pick<MediaPreview, "has_metadata" | "has_derivation"> | undefined,
  metadata: AssetMetadata | null,
  derivation: AssetDerivation | null,
): boolean {
  return (
    !metadata && (Boolean(derivation) || (!media?.has_metadata && Boolean(media?.has_derivation)))
  );
}

export interface MediaSourceInputRow {
  readonly slot_index: number;
  readonly role: string;
  readonly kind: string;
  readonly name: string;
  readonly input_asset_id: string;
  readonly removed: boolean;
}

export function renderSourceInputRows(
  inputs: readonly MediaSourceInputRow[],
  previews: Record<string, MediaPreview>,
  highlightedSlotIndex: number | null,
  emptyMessage: string,
  describe: (input: MediaSourceInputRow) => { displayName: string; slotMeta: string },
): React.JSX.Element {
  const messages = activeMessages();
  const rowBase =
    "flex min-w-0 items-center gap-2.5 rounded-xs px-1.5 py-1.5 transition-[background-color,box-shadow] duration-150 ease-optical";
  const visualBase =
    "grid size-8 flex-none place-items-center overflow-hidden rounded-xs bg-sunken text-ink-secondary";

  return inputs.length ? (
    <div className="grid gap-1">
      {inputs.map((input, index) => {
        const highlighted = highlightedSlotIndex === input.slot_index;
        const { displayName, slotMeta } = describe(input);
        let visual = <CircleSlash2 size={15} />;
        if (!input.removed) {
          visual =
            input.kind === "text" ? (
              <FileText size={15} />
            ) : (
              <MediaAssetVisual
                kind={input.kind}
                media={previews[input.input_asset_id]}
                name={input.name}
              />
            );
        }
        return (
          <div
            key={input.slot_index}
            className={cn(
              rowBase,
              index > 0 && "border-t border-border-subtle/60",
              input.removed && "bg-status-failed-soft/55 text-status-failed",
              highlighted &&
                (input.removed
                  ? "bg-status-failed-soft ring-1 ring-inset ring-status-failed/45"
                  : "bg-interactive-hover ring-1 ring-inset ring-border-emphasis"),
            )}
            data-testid={`metadata-input-${input.removed ? "removed-" : ""}${input.slot_index}`}
            data-highlighted={highlighted ? "true" : undefined}
          >
            <span
              className={cn(
                visualBase,
                input.removed && "bg-status-failed-soft text-status-failed",
              )}
            >
              {visual}
            </span>
            <span className="grid min-w-0 flex-1 gap-0.5">
              <span className="flex min-w-0 items-center justify-between gap-2">
                <strong
                  className={cn(
                    "min-w-0 flex-1 truncate text-[11px] font-semibold",
                    input.removed
                      ? "text-status-failed line-through decoration-status-failed/50"
                      : "text-ink-primary",
                  )}
                  title={displayName}
                >
                  {displayName}
                </strong>
                {input.removed ? (
                  <em className="shrink-0 rounded-xs bg-status-failed-soft px-1.5 py-0.5 text-[11px] leading-[1.2] font-medium whitespace-nowrap text-status-failed not-italic">
                    {messages.viewerMetaInputRemovedBadge()}
                  </em>
                ) : null}
              </span>
              <small
                className={cn(
                  "truncate font-mono text-[11px]",
                  input.removed ? "text-status-failed-muted" : "text-ink-muted",
                )}
                title={slotMeta}
              >
                {slotMeta}
              </small>
            </span>
          </div>
        );
      })}
    </div>
  ) : (
    <p className="m-0 text-[11px] text-ink-muted select-text">{emptyMessage}</p>
  );
}

function derivationOperationLabel(operation: string, messages: ViewerMessages): string {
  switch (operation) {
    case "image_crop":
      return messages.viewerDerivationOpImageCrop();
    default:
      return operation;
  }
}

function derivationAspectLabel(aspectRatio: string, messages: ViewerMessages): string {
  switch (aspectRatio) {
    case "free":
      return messages.viewerDerivationAspectFree();
    case "original":
      return messages.viewerDerivationAspectOriginal();
    default:
      return aspectRatio;
  }
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

function resolveImageCropParameterRows(
  paramsJSON: string,
  messages: ViewerMessages,
): ViewerParametersResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(paramsJSON || "{}");
  } catch {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  const {
    x: cropX,
    y: cropY,
    width,
    height,
    source_width,
    source_height,
    aspect_ratio,
  } = parsed as Record<string, unknown>;
  if (
    !isFiniteInteger(cropX) ||
    !isFiniteInteger(cropY) ||
    !isFiniteInteger(width) ||
    !isFiniteInteger(height) ||
    !isFiniteInteger(source_width) ||
    !isFiniteInteger(source_height) ||
    typeof aspect_ratio !== "string"
  ) {
    return { ok: false, message: messages.viewerMetaParamsParseError() };
  }
  const region = `X ${formatNumber(cropX, { useGrouping: false })}, Y ${formatNumber(cropY, { useGrouping: false })}`;
  const outputSize = formatDimensions(width, height);
  const sourceSize = formatDimensions(source_width, source_height);
  const aspectLabel = derivationAspectLabel(aspect_ratio, messages);
  return {
    ok: true,
    rows: [
      {
        key: "region",
        label: messages.viewerDerivationParamRegion(),
        value: region,
        rawValue: region,
      },
      {
        key: "output_size",
        label: messages.viewerDerivationParamOutputSize(),
        value: outputSize,
        rawValue: outputSize,
      },
      {
        key: "source_size",
        label: messages.viewerDerivationParamSourceSize(),
        value: sourceSize,
        rawValue: sourceSize,
      },
      {
        key: "aspect_ratio",
        label: messages.viewerDerivationParamAspectRatio(),
        value: aspectLabel,
        rawValue: aspectLabel,
      },
    ],
  };
}

export function resolveDerivationParameterRows(
  derivation: AssetDerivation,
  messages: ViewerMessages,
): ViewerParametersResult {
  switch (derivation.operation) {
    case "image_crop":
      return resolveImageCropParameterRows(derivation.params_json, messages);
    default:
      return { ok: true, rows: [] };
  }
}

export interface DerivationSourceContentProps {
  derivation: AssetDerivation;
  previews: Record<string, MediaPreview>;
  parameters: ViewerParametersResult;
  renderTable: (rows: ViewerParameterRow[], caption?: string) => React.JSX.Element;
}

export function DerivationSourceContent({
  derivation,
  previews,
  parameters,
  renderTable,
}: DerivationSourceContentProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <>
      <div className="grid gap-2.5">
        <div className="grid min-w-0 gap-0.5" data-testid="viewer-derivation-operation">
          <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">
            {messages.viewerDerivationSectionOperation()}
          </span>
          <strong className="text-xs leading-[1.4] font-semibold text-ink-primary [overflow-wrap:anywhere]">
            {derivationOperationLabel(derivation.operation, messages)}
          </strong>
        </div>
      </div>
      <div className="grid gap-1.5 border-t border-border-subtle pt-3">
        <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">
          {messages.viewerDerivationSectionParams()}
        </span>
        {parameters.ok ? (
          renderTable(parameters.rows, messages.viewerDerivationSectionParams())
        ) : (
          <p
            className="m-0 text-[11px] text-status-failed select-text"
            role="alert"
            data-testid="viewer-params-error"
          >
            {parameters.message}
          </p>
        )}
      </div>
      <div className="grid gap-2 border-t border-border-subtle pt-3">
        <span className="font-mono text-[11px] tracking-[0.04em] text-ink-muted">
          {messages.viewerDerivationSectionSources()}
        </span>
        {renderSourceInputRows(
          derivation.inputs,
          previews,
          null,
          messages.viewerDerivationNoSources(),
          (input) => ({
            displayName: input.name || messages.viewerDerivationSourceFallback(),
            slotMeta:
              input.role === "source"
                ? messages.viewerDerivationRoleSource()
                : roleLabel(input.role),
          }),
        )}
      </div>
    </>
  );
}
