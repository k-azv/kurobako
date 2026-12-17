import { useState, type JSX } from "react";
import { Check, Eye, Lock, LoaderCircle, RotateCcw, Trash2, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Divider } from "@/components/ui/divider";
import { InputWell } from "@/components/ui/input-well";
import type { RegistryCatalog } from "@/api/client";
import { useLocale } from "@/lib/i18n";
import { siteLabel } from "@/lib/catalogLabels";
import { cn } from "@/lib/utils";
import {
  effectiveDraftBaseURL,
  findPreset,
  presetSiteBaseURL,
  type ProviderDraft,
  type ProviderDraftModel,
} from "./providerDraft";
import { ProviderModelsSection } from "./ProviderModelsSection";

export interface ProviderDetailFormProps {
  draft: ProviderDraft;
  catalog: RegistryCatalog | undefined;
  activeTaskCount: number;
  busy: boolean;
  dirty: boolean;
  error: string | null;
  onChange: (draft: ProviderDraft) => void;
  onToggleModel: (modelID: string, enabled: boolean) => void;
  onUpsertModel: (model: ProviderDraftModel) => void;
  onDeleteModel: (modelID: string) => void;
  onSave: () => void;
  onRevert: () => void;
  onDelete: () => void;
}

const SEGMENT_TRACK =
  "flex min-w-0 gap-1 rounded-pill border border-border-subtle bg-input p-[3px]";

function segmentButtonClass(active: boolean): string {
  return cn(
    "h-[28px] min-w-0 flex-1 cursor-pointer truncate rounded-pill border-0 px-2.5 font-sans text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45",
    active
      ? "bg-interactive-active text-ink-primary shadow-rim-subtle"
      : "bg-transparent text-ink-muted hover:not-disabled:text-ink-primary",
  );
}

export function ProviderDetailForm({
  draft,
  catalog,
  activeTaskCount,
  busy,
  dirty,
  error,
  onChange,
  onToggleModel,
  onUpsertModel,
  onDeleteModel,
  onSave,
  onRevert,
  onDelete,
}: ProviderDetailFormProps): JSX.Element {
  const { messages } = useLocale();
  const [showKey, setShowKey] = useState(false);
  const locked = activeTaskCount > 0;
  const activeTasksLabel = messages.providersActiveTasksBadge(activeTaskCount);
  const preset = findPreset(catalog, draft.presetID);
  const isPreset = Boolean(draft.presetID);
  const sites = preset?.sites ?? [];
  const customActive =
    isPreset && (draft.baseURL !== "" || !sites.some((site) => site.id === draft.siteID));
  const displayedBaseURL = isPreset
    ? draft.baseURL || presetSiteBaseURL(preset, draft.siteID)
    : draft.baseURL;
  const title = draft.name.trim() || messages.providersPickerCustomButton();
  const controlTitle = locked ? activeTasksLabel : undefined;

  const handleBaseURLChange = (value: string): void => {
    if (isPreset) {
      onChange({ ...draft, siteID: "", baseURL: value });
    } else {
      onChange({ ...draft, baseURL: value });
    }
  };

  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel"
      data-testid="provider-detail-form"
    >
      <header className="flex h-14 flex-none items-center justify-between gap-3 border-b border-border-subtle px-[18px]">
        <div className="flex min-w-0 items-center gap-2">
          <h3
            className="m-0 truncate text-[15px] font-semibold text-ink-primary"
            data-testid="provider-detail-title"
          >
            {title}
          </h3>
          {activeTaskCount > 0 ? (
            <Chip
              className="flex-none"
              data-testid="provider-active-tasks-badge"
              size="sm"
              tabular
              variant="warning"
            >
              <LoaderCircle className="spin" size={11} aria-hidden="true" />
              {activeTasksLabel}
            </Chip>
          ) : null}
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-[18px] pt-4 pb-5">
        <div className="grid grid-cols-2 gap-3 max-[620px]:grid-cols-1">
          <label className="grid min-w-0 gap-1.5">
            <span className="flex items-center gap-1 text-xs font-semibold text-ink-secondary">
              {messages.providersFieldName()}
              <span className="text-status-failed" aria-hidden="true">
                *
              </span>
            </span>
            <InputWell
              radius="md"
              data-testid="providers-name-input"
              value={draft.name}
              maxLength={120}
              disabled={busy}
              onChange={(event) => onChange({ ...draft, name: event.target.value })}
            />
          </label>

          <div className="grid min-w-0 gap-1.5">
            <span className="flex items-center gap-2 text-xs font-semibold text-ink-secondary">
              API Key
              {draft.hasSavedAPIKey && !draft.clearSavedAPIKey ? (
                <span
                  className="truncate font-mono text-[11px] font-medium text-ink-muted"
                  data-testid="providers-api-key-masked"
                  title={draft.apiKeyMasked}
                >
                  {draft.apiKeyMasked}
                </span>
              ) : null}
            </span>
            <div className="flex min-w-0 items-center gap-1.5">
              <InputWell
                className="min-w-0 flex-1"
                radius="md"
                data-testid="providers-api-key-input"
                type={showKey ? "text" : "password"}
                autoComplete="off"
                value={draft.apiKey}
                placeholder={
                  draft.hasSavedAPIKey && !draft.clearSavedAPIKey
                    ? messages.providersApiKeyKeepPlaceholder()
                    : messages.providersApiKeyEnterPlaceholder()
                }
                disabled={busy}
                trailing={
                  <button
                    className="grid size-6 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-interactive-subtle hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-45"
                    data-testid="providers-toggle-key-visibility"
                    type="button"
                    aria-label="API Key"
                    title="API Key"
                    disabled={busy}
                    onClick={() => setShowKey((current) => !current)}
                  >
                    <Eye size={14} aria-hidden="true" />
                  </button>
                }
                onChange={(event) =>
                  onChange({ ...draft, apiKey: event.target.value, clearSavedAPIKey: false })
                }
              />
              {draft.hasSavedAPIKey ? (
                <Button
                  className={cn(
                    "flex-none",
                    draft.clearSavedAPIKey &&
                      "border-status-failed-border! bg-status-failed-soft! text-status-failed!",
                  )}
                  data-testid="providers-clear-api-key"
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-pressed={draft.clearSavedAPIKey}
                  disabled={busy}
                  title={messages.providersClearSavedApiKey()}
                  onClick={() =>
                    onChange({
                      ...draft,
                      apiKey: "",
                      clearSavedAPIKey: !draft.clearSavedAPIKey,
                    })
                  }
                >
                  <XIcon size={12} aria-hidden="true" />
                  {messages.providersClearSavedApiKey()}
                </Button>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1 text-xs font-semibold text-ink-secondary">
              Base URL
              <span className="text-status-failed" aria-hidden="true">
                *
              </span>
            </span>
            {isPreset ? (
              <div
                className={SEGMENT_TRACK}
                role="group"
                aria-label="Base URL"
                title={controlTitle}
              >
                {sites.map((site) => {
                  const active = !customActive && draft.siteID === site.id;
                  return (
                    <button
                      key={site.id}
                      className={segmentButtonClass(active)}
                      data-testid={`provider-site-${site.id}`}
                      type="button"
                      aria-pressed={active}
                      disabled={locked || busy}
                      title={controlTitle}
                      onClick={() => onChange({ ...draft, siteID: site.id, baseURL: "" })}
                    >
                      {siteLabel(site.id)}
                    </button>
                  );
                })}
                <button
                  className={segmentButtonClass(customActive)}
                  data-testid="provider-site-custom"
                  type="button"
                  aria-pressed={customActive}
                  disabled={locked || busy}
                  title={controlTitle}
                  onClick={() => {
                    if (customActive) return;
                    onChange({
                      ...draft,
                      siteID: "",
                      baseURL: effectiveDraftBaseURL(draft, catalog),
                    });
                  }}
                >
                  {messages.providersBaseUrlCustomOption()}
                </button>
              </div>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <InputWell
              className="min-w-0 flex-1"
              radius="md"
              data-testid="providers-base-url-input"
              value={displayedBaseURL}
              placeholder="https://example.com/v1"
              disabled={locked || busy}
              title={controlTitle}
              leading={
                locked ? (
                  <Lock
                    className="flex-none text-status-warning"
                    size={13}
                    aria-label={activeTasksLabel}
                  />
                ) : null
              }
              onChange={(event) => handleBaseURLChange(event.target.value)}
            />
            {isPreset && draft.baseURL !== "" ? (
              <Button
                className="flex-none"
                data-testid="providers-base-url-reset"
                type="button"
                size="sm"
                variant="secondary"
                disabled={locked || busy}
                title={controlTitle ?? messages.providersBaseUrlResetAction()}
                onClick={() =>
                  onChange({
                    ...draft,
                    siteID: preset?.default_site_id || preset?.sites[0]?.id || "",
                    baseURL: "",
                  })
                }
              >
                <RotateCcw size={12} aria-hidden="true" />
                {messages.providersBaseUrlResetAction()}
              </Button>
            ) : null}
          </div>
        </div>

        <Divider />

        <ProviderModelsSection
          key={draft.key}
          models={draft.models}
          catalog={catalog}
          presetID={draft.presetID}
          disabled={busy}
          onToggleModel={onToggleModel}
          onUpsertModel={onUpsertModel}
          onDeleteModel={onDeleteModel}
        />

        {error ? (
          <p
            className="m-0 text-[13px] leading-normal text-status-failed"
            data-testid="providers-form-error"
            role="alert"
          >
            {error}
          </p>
        ) : null}
      </div>

      <footer className="flex flex-none items-center justify-between gap-2 border-t border-border-subtle bg-base px-[18px] py-3">
        <div>
          {draft.id ? (
            <Button
              className="border! border-status-failed-border! bg-status-failed-soft! text-status-failed! hover:not-disabled:bg-status-failed-soft-strong!"
              data-testid="providers-delete-button"
              type="button"
              variant="ghost"
              size="sm"
              disabled={locked || busy}
              title={locked ? activeTasksLabel : undefined}
              onClick={onDelete}
            >
              {locked ? (
                <Lock size={12} aria-hidden="true" />
              ) : (
                <Trash2 size={12} aria-hidden="true" />
              )}
              {messages.sharedActionDelete()}
            </Button>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {draft.id ? (
            <Button
              data-testid="providers-revert-button"
              type="button"
              size="sm"
              disabled={!dirty || busy}
              onClick={onRevert}
            >
              {messages.providersRevertSaved()}
            </Button>
          ) : null}
          <Button
            data-testid="providers-save-button"
            type="button"
            variant="primary"
            size="sm"
            disabled={!dirty || busy}
            onClick={onSave}
          >
            {busy ? (
              <LoaderCircle className="spin" size={13} aria-hidden="true" />
            ) : (
              <Check size={13} aria-hidden="true" />
            )}
            {messages.sharedActionSave()}
          </Button>
        </div>
      </footer>
    </section>
  );
}
