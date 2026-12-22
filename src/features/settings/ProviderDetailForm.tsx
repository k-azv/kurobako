import { useEffect, useId, useRef, useState, type JSX } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Eye,
  EyeOff,
  Lock,
  LoaderCircle,
  Minus,
  RotateCcw,
  Trash2,
  Wifi,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Divider } from "@/components/ui/divider";
import { InputWell } from "@/components/ui/input-well";
import { api, formatApiError } from "@/api/client";
import type { DiscoverModelsResult, PingResult, RegistryCatalog } from "@/api/client";
import { useLocale } from "@/lib/i18n";
import { siteLabel } from "@/lib/catalogLabels";
import { cn } from "@/lib/utils";
import {
  buildDiscoverProviderModelsInput,
  buildPingProviderInput,
  draftDiscoveryConnectionSignature,
  draftPingSignature,
  effectiveDraftBaseURL,
  findPreset,
  mergeDraftModelsFromDiscovery,
  presetSiteBaseURL,
  type ProviderDraft,
  type ProviderDraftModel,
} from "./providerDraft";
import { ProviderModelsSection } from "./ProviderModelsSection";
import { SEGMENT_TRACK } from "./settingsShared";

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

interface PingFeedbackState {
  result: PingResult;
  expanded: boolean;
}

function countProbeStatus(result: PingResult | null, status: string): number {
  if (!result) return 0;
  return result.items.filter((item) => item.status === status).length;
}

function pingVariantFor(passed: number, failed: number): "done" | "danger" | "warning" {
  if (failed > 0) return "danger";
  if (passed > 0) return "done";
  return "warning";
}

function segmentButtonClass(active: boolean): string {
  return cn(
    "h-7 shrink-0 cursor-pointer whitespace-nowrap rounded-sm border-0 px-2.5 font-sans text-xs font-semibold transition-[background-color,color,transform] duration-150 ease-optical active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45",
    active
      ? "bg-interactive-active text-ink-primary shadow-rim-highlight"
      : "bg-transparent text-ink-muted hover:not-disabled:bg-interactive-subtle hover:not-disabled:text-ink-primary",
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
  const idPrefix = useId();
  const [showKey, setShowKey] = useState(false);
  const [pingLoading, setPingLoading] = useState(false);
  const [pingFeedback, setPingFeedback] = useState<PingFeedbackState | null>(null);
  const [pingError, setPingError] = useState<string | null>(null);
  const pingSeqRef = useRef(0);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const pingSignature = draftPingSignature(draft);
  const locked = activeTaskCount > 0;
  const activeTasksLabel = messages.providersActiveTasksBadge(activeTaskCount);
  const preset = findPreset(catalog, draft.presetID);
  const isPreset = Boolean(draft.presetID);
  const supportsDiscovery = isPreset
    ? (preset?.supports_discovery ?? draft.supportsDiscovery)
    : false;
  const sites = preset?.sites ?? [];
  const customActive =
    isPreset && (draft.baseURL !== "" || !sites.some((site) => site.id === draft.siteID));
  const displayedBaseURL = isPreset
    ? draft.baseURL || presetSiteBaseURL(preset, draft.siteID)
    : draft.baseURL;
  const title = draft.name.trim() || messages.providersPickerCustomButton();
  const controlTitle = locked ? activeTasksLabel : undefined;

  useEffect(() => {
    pingSeqRef.current += 1;
    setPingLoading(false);
    setPingFeedback(null);
    setPingError(null);
  }, [pingSignature]);

  const runPing = async (): Promise<void> => {
    if (pingLoading) return;
    const requestID = pingSeqRef.current + 1;
    pingSeqRef.current = requestID;
    setPingLoading(true);
    setPingFeedback(null);
    setPingError(null);
    try {
      const result = await api.generation.pingProvider(buildPingProviderInput(draft));
      if (pingSeqRef.current !== requestID) return;
      setPingFeedback({ result, expanded: false });
    } catch (cause) {
      if (pingSeqRef.current !== requestID) return;
      setPingError(formatApiError(cause, "provider"));
    } finally {
      if (pingSeqRef.current === requestID) setPingLoading(false);
    }
  };

  const refreshDiscovery = async (): Promise<DiscoverModelsResult> => {
    const source = draftRef.current;
    const connectionSignature = draftDiscoveryConnectionSignature(source);
    const result = await api.generation.discoverProviderModels(
      buildDiscoverProviderModelsInput(source),
    );
    if (!result.supported) return result;
    if (!mountedRef.current) return { ...result, supported: false };
    const current = draftRef.current;
    if (draftDiscoveryConnectionSignature(current) !== connectionSignature) {
      return { ...result, supported: false };
    }
    onChange({
      ...current,
      models: mergeDraftModelsFromDiscovery(current.models, result),
    });
    return result;
  };

  const handleBaseURLChange = (value: string): void => {
    if (isPreset) {
      onChange({ ...draft, siteID: "", baseURL: value });
    } else {
      onChange({ ...draft, baseURL: value });
    }
  };

  const pingResult = pingFeedback ? pingFeedback.result : null;
  const pingPassed = countProbeStatus(pingResult, "passed");
  const pingFailed = countProbeStatus(pingResult, "failed");
  const pingUnsupported = countProbeStatus(pingResult, "unsupported");
  const pingPillVariant = pingVariantFor(pingPassed, pingFailed);
  const pingPillLabel = (() => {
    if (!pingFeedback) return "";
    const result = pingFeedback.result;
    if (result.status === "unsupported") {
      if (result.items.length === 0) return messages.providersPingNoProbeSaveAllowed();
      return messages.providersPingUnsupportedSaveAllowed(result.items.length);
    }
    if (result.status === "passed") {
      if (pingUnsupported === 0) return messages.providersPingAllPassed();
      return `${messages.providersPingPassedCount(pingPassed)} · ${messages.providersPingUnsupportedCount(pingUnsupported)}`;
    }
    const parts: string[] = [];
    if (pingPassed > 0 && pingFailed > 0) {
      parts.push(messages.providersPingSummary(pingPassed, pingFailed));
    } else {
      if (pingPassed > 0) parts.push(messages.providersPingPassedCount(pingPassed));
      if (pingFailed > 0) parts.push(messages.providersPingFailedCount(pingFailed));
    }
    if (pingUnsupported > 0) parts.push(messages.providersPingUnsupportedCount(pingUnsupported));
    if (parts.length === 0) return messages.providersPingFailedCount(0);
    return parts.join(" · ");
  })();

  let pingStatusElement: JSX.Element | null = null;
  if (pingFeedback) {
    if (pingFeedback.result.items.length > 0) {
      pingStatusElement = (
        <Chip
          className="max-w-full"
          data-status={pingFeedback.result.status}
          data-testid="providers-ping-status"
          size="sm"
          variant={pingPillVariant}
          interactive
          aria-label={messages.providersPingExpandAriaLabel()}
          aria-expanded={pingFeedback.expanded}
          onClick={() =>
            setPingFeedback((current) =>
              current ? { ...current, expanded: !current.expanded } : current,
            )
          }
        >
          <span className="truncate">{pingPillLabel}</span>
          {pingFeedback.expanded ? (
            <ChevronDown size={12} aria-hidden="true" />
          ) : (
            <ChevronRight size={12} aria-hidden="true" />
          )}
        </Chip>
      );
    } else {
      pingStatusElement = (
        <Chip
          className="flex-none"
          data-status={pingFeedback.result.status}
          data-testid="providers-ping-status"
          size="sm"
          variant={pingPillVariant}
        >
          {pingPillLabel}
        </Chip>
      );
    }
  }

  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel"
      data-testid="provider-detail-form"
    >
      <header className="flex h-14 flex-none items-center justify-between gap-3 border-b border-border-subtle pr-[56px] pl-[18px]">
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

      <div className="scroll-fade-bottom @container flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-[18px] pt-4 pb-8">
        <div className="grid grid-cols-1 gap-3 @[520px]:grid-cols-2">
          <label className="grid min-w-0 gap-1.5" htmlFor={`${idPrefix}-name`}>
            <span className="flex items-center gap-1 text-xs font-semibold text-ink-secondary">
              {messages.providersFieldName()}
              <span className="text-status-failed" aria-hidden="true">
                *
              </span>
            </span>
            <InputWell
              id={`${idPrefix}-name`}
              radius="sm"
              data-testid="providers-name-input"
              value={draft.name}
              maxLength={120}
              disabled={busy}
              onChange={(event) => onChange({ ...draft, name: event.target.value })}
            />
          </label>

          <div className="grid min-w-0 gap-1.5">
            <label
              htmlFor={`${idPrefix}-api-key`}
              className="flex min-w-0 items-center justify-between gap-2 text-xs font-semibold text-ink-secondary"
            >
              <span className="shrink-0">API Key</span>
              {draft.hasSavedAPIKey && !draft.clearSavedAPIKey ? (
                <span
                  className="max-w-[160px] truncate rounded-xs bg-interactive-subtle px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-ink-secondary"
                  data-testid="providers-api-key-masked"
                  title={draft.apiKeyMasked}
                >
                  {draft.apiKeyMasked}
                </span>
              ) : null}
            </label>
            <InputWell
              id={`${idPrefix}-api-key`}
              className="min-w-0"
              radius="sm"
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
                <span className="flex flex-none items-center gap-1">
                  <button
                    className="grid size-6 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-interactive-subtle hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-45"
                    data-testid="providers-toggle-key-visibility"
                    type="button"
                    aria-label={
                      showKey ? messages.providersHideApiKey() : messages.providersShowApiKey()
                    }
                    title={
                      showKey ? messages.providersHideApiKey() : messages.providersShowApiKey()
                    }
                    disabled={busy}
                    onClick={() => setShowKey((current) => !current)}
                  >
                    {showKey ? (
                      <EyeOff size={14} aria-hidden="true" />
                    ) : (
                      <Eye size={14} aria-hidden="true" />
                    )}
                  </button>
                  {draft.hasSavedAPIKey ? (
                    <Button
                      className={cn(
                        "h-6! flex-none px-1.5! text-[11px]!",
                        draft.clearSavedAPIKey
                          ? "border-status-failed-border! bg-status-failed-soft! text-status-failed!"
                          : "text-ink-muted! hover:not-disabled:text-ink-primary!",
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
                      {messages.providersClearSavedApiKey()}
                    </Button>
                  ) : null}
                </span>
              }
              onChange={(event) =>
                onChange({ ...draft, apiKey: event.target.value, clearSavedAPIKey: false })
              }
            />
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor={`${idPrefix}-base-url`}
              className="flex items-center gap-1 text-xs font-semibold text-ink-secondary"
            >
              Base URL
              <span className="text-status-failed" aria-hidden="true">
                *
              </span>
            </label>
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
              id={`${idPrefix}-base-url`}
              className="min-w-0 flex-1"
              radius="sm"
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

        <div
          className="flex flex-wrap items-center gap-2"
          data-testid="providers-ping-row"
          aria-live="polite"
        >
          <Button
            className="flex-none"
            data-testid="providers-ping-button"
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy || pingLoading}
            onClick={() => void runPing()}
          >
            {pingLoading ? (
              <LoaderCircle className="spin" size={13} aria-hidden="true" />
            ) : (
              <Wifi size={13} aria-hidden="true" />
            )}
            {pingLoading ? messages.providersPingTesting() : messages.providersTestConnection()}
          </Button>
          {pingError ? (
            <Chip
              className="min-w-0 max-w-full break-words"
              data-testid="providers-ping-error"
              size="sm"
              variant="danger"
            >
              {pingError}
            </Chip>
          ) : null}
          {pingStatusElement}
        </div>

        {pingFeedback?.expanded && pingFeedback.result.items.length > 0 ? (
          <div
            className="flex flex-col gap-1 rounded-md border border-border-subtle bg-input px-2.5 py-1.5"
            data-testid="providers-ping-items"
          >
            {pingFeedback.result.items.map((item) => {
              let statusLabel = messages.providersPingItemUnsupported();
              let statusClass = "text-status-warning";
              let statusIcon = <Minus size={11} aria-hidden="true" />;
              if (item.status === "passed") {
                statusLabel = messages.providersPingItemPassed();
                statusClass = "text-status-done";
                statusIcon = <Check size={11} aria-hidden="true" />;
              } else if (item.status === "failed") {
                statusLabel = messages.providersPingItemFailed();
                statusClass = "text-status-failed";
                statusIcon = <CircleAlert size={11} aria-hidden="true" />;
              }
              const errorText =
                item.status === "failed" && item.error
                  ? formatApiError(item.error, "provider")
                  : "";
              return (
                <div
                  key={item.probe_key}
                  className="flex items-center justify-between gap-2 py-0.5 text-xs"
                  data-status={item.status}
                  data-testid={`providers-ping-item-${item.probe_key}`}
                >
                  <span className="min-w-0 truncate text-ink-secondary">
                    {item.label || item.probe_key}
                  </span>
                  <span
                    className={cn(
                      "inline-flex flex-none items-center gap-1 text-[11px] font-semibold",
                      statusClass,
                    )}
                  >
                    {statusIcon}
                    {errorText || statusLabel}
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}

        <Divider />

        <ProviderModelsSection
          key={draft.key}
          models={draft.models}
          catalog={catalog}
          presetID={draft.presetID}
          providerID={draft.id ?? undefined}
          supportsDiscovery={supportsDiscovery}
          disabled={busy}
          onRefreshDiscovery={refreshDiscovery}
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
              data-testid="providers-delete-button"
              type="button"
              variant="danger-subtle"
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
