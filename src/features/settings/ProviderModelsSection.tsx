import { useState, type JSX } from "react";
import {
  Check,
  Ellipsis,
  LoaderCircle,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { formatApiError } from "@/api/client";
import type { DiscoverModelsResult, RegistryCatalog } from "@/api/client";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { ProviderModelModal } from "./ProviderModelModal";
import type { ProviderDraftModel } from "./providerDraft";
import { SEGMENT_TRACK, modelKindIcon } from "./settingsShared";

type ModelKindFilter = "all" | "video" | "image" | "audio" | "text";

const FILTER_KEYS: readonly ModelKindFilter[] = ["all", "video", "image", "audio", "text"];

let modalSequence = 0;

export interface ProviderModelsSectionProps {
  models: readonly ProviderDraftModel[];
  catalog: RegistryCatalog | undefined;
  presetID: string;
  providerID?: string;
  supportsDiscovery: boolean;
  disabled: boolean;
  onRefreshDiscovery: () => Promise<DiscoverModelsResult>;
  onToggleModel: (modelID: string, enabled: boolean) => void;
  onUpsertModel: (model: ProviderDraftModel) => void;
  onDeleteModel: (modelID: string) => void;
}

interface ModalState {
  key: number;
  mode: "add" | "edit";
  model: ProviderDraftModel | null;
}

export function ProviderModelsSection({
  models,
  catalog,
  presetID,
  providerID,
  supportsDiscovery,
  disabled,
  onRefreshDiscovery,
  onToggleModel,
  onUpsertModel,
  onDeleteModel,
}: ProviderModelsSectionProps): JSX.Element {
  const { messages } = useLocale();
  const [typeFilter, setTypeFilter] = useState<ModelKindFilter>("all");
  const [modal, setModal] = useState<ModalState | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [discoveryNotice, setDiscoveryNotice] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const enabledCount = models.filter((model) => model.enabled).length;
  const filtered =
    typeFilter === "all" ? models : models.filter((model) => model.node_kind === typeFilter);

  const runDiscovery = async (): Promise<void> => {
    if (discovering) return;
    setDiscovering(true);
    setDiscoveryError(null);
    setDiscoveryNotice(false);
    try {
      const result = await onRefreshDiscovery();
      if (result.supported) setDiscoveryNotice(true);
    } catch (cause) {
      setDiscoveryError(formatApiError(cause, "provider"));
    } finally {
      setDiscovering(false);
    }
  };

  const kindLabel = (kind: ModelKindFilter): string => {
    switch (kind) {
      case "video":
        return messages.catalogKindVideo();
      case "image":
        return messages.catalogKindImage();
      case "audio":
        return messages.catalogKindAudio();
      case "text":
        return messages.catalogKindText();
      default:
        return messages.providersFilterAll();
    }
  };

  const openAddModal = (): void => {
    modalSequence += 1;
    setModal({
      key: modalSequence,
      mode: "add",
      model: null,
    });
  };

  const openEditModal = (model: ProviderDraftModel): void => {
    modalSequence += 1;
    setModal({ key: modalSequence, mode: "edit", model });
  };

  const addNodeKind = typeFilter === "all" ? "video" : typeFilter;
  const editModalModel = modal?.mode === "edit" ? modal.model : null;
  const liveModalModel = editModalModel
    ? (models.find((model) => model.model_id === editModalModel.model_id) ?? editModalModel)
    : null;

  return (
    <section className="flex shrink-0 flex-col gap-2.5" data-testid="provider-models-section">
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
        <div className="flex items-center gap-1.5">
          {supportsDiscovery ? (
            <Button
              data-testid="providers-discovery-refresh-button"
              type="button"
              size="sm"
              variant="secondary"
              disabled={disabled || discovering}
              aria-label={messages.providersDiscoveryRefreshAriaLabel()}
              title={messages.providersDiscoveryRefreshAriaLabel()}
              onClick={() => void runDiscovery()}
            >
              {discovering ? (
                <LoaderCircle className="spin" size={13} aria-hidden="true" />
              ) : (
                <RefreshCw size={13} aria-hidden="true" />
              )}
              {discovering
                ? messages.providersDiscoveryRefreshing()
                : messages.providersDiscoveryRefreshLabel()}
            </Button>
          ) : null}
          <Button
            data-testid="providers-add-model-button"
            type="button"
            size="sm"
            disabled={disabled}
            onClick={openAddModal}
          >
            <Plus size={13} aria-hidden="true" />
            {messages.providersAddModelButton()}
          </Button>
        </div>
      </header>

      {discoveryNotice || discoveryError ? (
        <div className="flex flex-col gap-1">
          {discoveryNotice ? (
            <span
              className="inline-flex items-center gap-1 text-[11px] font-medium text-status-done"
              data-testid="providers-discovery-notice"
              role="status"
            >
              <Check size={12} aria-hidden="true" />
              {messages.providersDiscoveryUpdatedNotice()}
            </span>
          ) : null}
          {discoveryError ? (
            <p
              className="m-0 text-[11px] leading-normal text-status-failed"
              data-testid="providers-discovery-error"
              role="alert"
            >
              {discoveryError}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className={SEGMENT_TRACK} role="group">
        {FILTER_KEYS.map((key) => {
          const active = typeFilter === key;
          return (
            <button
              key={key}
              className={cn(
                "h-[28px] min-w-0 flex-1 cursor-pointer truncate rounded-pill border-0 px-2 font-sans text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                active
                  ? "bg-interactive-active text-ink-primary shadow-rim-subtle"
                  : "bg-transparent text-ink-muted hover:not-disabled:text-ink-primary",
              )}
              data-testid={`provider-model-filter-${key}`}
              type="button"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => setTypeFilter(key)}
            >
              {kindLabel(key)}
            </button>
          );
        })}
      </div>

      {filtered.length === 0 ? (
        <p className="m-0 rounded-lg border border-border-subtle bg-base px-3.5 py-4 text-xs text-ink-muted">
          {messages.providersModelsEmpty()}
        </p>
      ) : (
        <div className="shrink-0 overflow-hidden rounded-lg border border-border-subtle bg-base">
          {filtered.map((model, index) => {
            const displayName = model.display_name || model.model_id;
            const capabilityTags: JSX.Element[] = [];
            if (model.node_kind === "text" && model.text?.effective) {
              if (model.text.effective.vision) {
                capabilityTags.push(
                  <Chip key="vision" variant="subtle" size="xs">
                    {messages.providersModelTagVision()}
                  </Chip>,
                );
              }
              if (model.text.effective.reasoning) {
                capabilityTags.push(
                  <Chip key="thinking" variant="subtle" size="xs">
                    {messages.providersModelTagThinking()}
                  </Chip>,
                );
              }
            }
            const hasActions = model.can_configure || model.can_delete;
            const unavailable = model.binding_status === "unavailable";
            const missingSameAsID =
              model.node_kind === "text" && model.text?.same_as_status === "missing"
                ? (model.text.same_as ?? "")
                : "";
            return (
              <div
                key={model.model_id}
                className={cn(
                  "flex min-h-[52px] items-center justify-between gap-3 px-3.5 py-2",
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
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-ink-primary">
                        {model.alias || displayName}
                      </span>
                      {model.alias ? (
                        <span className="truncate font-mono text-[11px] text-ink-muted">
                          {model.model_id}
                        </span>
                      ) : null}
                      {capabilityTags}
                      {model.stale ? (
                        <Chip
                          data-testid={`provider-model-stale-${model.model_id}`}
                          size="xs"
                          title={messages.providersModelStaleTooltip()}
                          variant="danger"
                        >
                          {messages.providersModelStaleBadge()}
                        </Chip>
                      ) : null}
                      {unavailable ? (
                        <Chip
                          variant="danger"
                          size="xs"
                          data-testid={`provider-model-unavailable-${model.model_id}`}
                        >
                          {messages.providersModelUnavailableBadge()}
                        </Chip>
                      ) : null}
                    </div>
                    <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-ink-muted">
                      <span className="truncate">
                        {model.binding_display_name || model.binding}
                      </span>
                      {missingSameAsID ? (
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger
                              delay={0}
                              data-testid={`provider-model-same-as-missing-${model.model_id}`}
                              render={
                                <span
                                  tabIndex={0}
                                  className="inline-flex min-w-0 cursor-help items-center gap-1 text-status-warning"
                                />
                              }
                            >
                              <TriangleAlert className="flex-none" size={11} aria-hidden="true" />
                              <span className="truncate">
                                {messages.providersModelLinkedMissingNotice(missingSameAsID)}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="top" align="center" className="max-w-[260px]">
                              {messages.providersModelSameAsMissingNotice(missingSameAsID)}
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      ) : null}
                    </div>
                  </div>
                </div>
                <div className="flex flex-none items-center gap-1">
                  {hasActions ? (
                    <Menu>
                      <MenuTrigger
                        className="grid size-6 cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted transition-colors hover:bg-interactive-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-45"
                        data-testid={`provider-model-menu-${model.model_id}`}
                        type="button"
                        aria-label={`${displayName} ${messages.providersModelConfigureAction()}`}
                        disabled={disabled}
                      >
                        <Ellipsis size={15} aria-hidden="true" />
                      </MenuTrigger>
                      <MenuContent
                        align="end"
                        side="bottom"
                        sideOffset={4}
                        data-testid={`provider-model-menu-content-${model.model_id}`}
                      >
                        {model.can_configure ? (
                          <MenuItem
                            testID={`provider-model-configure-${model.model_id}`}
                            icon={<SlidersHorizontal size={13} aria-hidden="true" />}
                            onClick={() => openEditModal(model)}
                          >
                            {messages.providersModelConfigureAction()}
                          </MenuItem>
                        ) : null}
                        {model.can_configure && model.can_delete ? <MenuSeparator /> : null}
                        {model.can_delete ? (
                          <MenuItem
                            testID={`provider-model-delete-${model.model_id}`}
                            danger
                            icon={<Trash2 size={13} aria-hidden="true" />}
                            onClick={() => onDeleteModel(model.model_id)}
                          >
                            {messages.providersModelDeleteAction()}
                          </MenuItem>
                        ) : null}
                      </MenuContent>
                    </Menu>
                  ) : null}
                  <span
                    className={cn("mx-0.5 h-4 w-px flex-none", hasActions && "bg-border-subtle")}
                    aria-hidden="true"
                  />
                  <Switch
                    checked={model.enabled}
                    disabled={disabled}
                    aria-label={model.alias || displayName || model.model_id}
                    data-testid={`provider-model-switch-${model.model_id}`}
                    onCheckedChange={(checked) => onToggleModel(model.model_id, checked)}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {modal ? (
        <ProviderModelModal
          key={modal.key}
          mode={modal.mode}
          initialModel={modal.model}
          liveModel={liveModalModel}
          initialNodeKind={addNodeKind}
          catalog={catalog}
          presetID={presetID}
          providerID={providerID}
          disabled={disabled}
          onCancel={() => setModal(null)}
          onConfirm={(model) => {
            onUpsertModel(model);
            setModal(null);
          }}
        />
      ) : null}
    </section>
  );
}
