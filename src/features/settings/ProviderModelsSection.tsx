import type { JSX } from "react";
import { AudioLines, FileText, Film, ImageIcon } from "@/components/ui/icons";
import { Switch } from "@/components/ui/switch";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { ProviderDraftModel } from "./providerDraft";

export interface ProviderModelsSectionProps {
  models: readonly ProviderDraftModel[];
  disabled: boolean;
  onToggleModel: (modelID: string, enabled: boolean) => void;
}

function modelKindIcon(nodeKind: string): JSX.Element {
  switch (nodeKind) {
    case "video":
      return <Film size={13} aria-hidden="true" />;
    case "image":
      return <ImageIcon size={13} aria-hidden="true" />;
    case "audio":
      return <AudioLines size={13} aria-hidden="true" />;
    case "text":
      return <FileText size={13} aria-hidden="true" />;
    default:
      return <Film size={13} aria-hidden="true" />;
  }
}

export function ProviderModelsSection({
  models,
  disabled,
  onToggleModel,
}: ProviderModelsSectionProps): JSX.Element {
  const { messages } = useLocale();
  const enabledCount = models.filter((model) => model.enabled).length;
  return (
    <section className="flex min-h-0 flex-col gap-2.5" data-testid="provider-models-section">
      <header className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h4 className="m-0 text-[13px] font-semibold text-ink-primary">
            {messages.providersModelsHeading()}
          </h4>
          <span
            className="font-mono text-[11px] tabular-nums text-ink-muted"
            data-testid="provider-enabled-model-count"
          >
            {messages.providersModelCount(enabledCount)}
          </span>
        </div>
      </header>
      {models.length === 0 ? (
        <p className="m-0 rounded-lg border border-border-subtle bg-base px-3.5 py-4 text-xs text-ink-muted">
          {messages.providersModelsEmpty()}
        </p>
      ) : (
        <div className="overflow-hidden rounded-lg border border-border-subtle bg-base">
          {models.map((model, index) => (
            <div
              key={model.model_id}
              className={cn(
                "flex min-h-[48px] items-center justify-between gap-3 px-3.5 py-2",
                index > 0 && "border-t border-border-subtle",
                !model.enabled && "opacity-60",
              )}
              data-testid={`provider-model-row-${model.model_id}`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className="grid size-6.5 flex-none place-items-center rounded-xs bg-interactive-subtle text-ink-secondary">
                  {modelKindIcon(model.node_kind)}
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium text-ink-primary">
                      {model.alias || model.display_name || model.model_id}
                    </span>
                    {model.alias ? (
                      <span className="truncate font-mono text-[11px] text-ink-muted">
                        {model.model_id}
                      </span>
                    ) : null}
                  </div>
                  <span className="truncate text-[11px] text-ink-muted">
                    {model.binding_display_name || model.binding}
                  </span>
                </div>
              </div>
              <Switch
                checked={model.enabled}
                disabled={disabled}
                aria-label={model.alias || model.display_name || model.model_id}
                data-testid={`provider-model-switch-${model.model_id}`}
                onCheckedChange={(checked) => onToggleModel(model.model_id, checked)}
              />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
