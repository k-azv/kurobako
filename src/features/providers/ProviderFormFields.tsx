import type { Dispatch, SetStateAction } from "react";
import { Plus, RefreshCw, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Divider } from "@/components/ui/divider";
import { InputWell } from "@/components/ui/input-well";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { siteLabel } from "@/lib/catalogLabels";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { formatApiError, type ProviderSummary } from "@/api/client";
import {
  defaultSite,
  defaultTextProtocol,
  normalizeSiteID,
  presetID,
  presetName,
  protocolLabel,
  protocols,
  sites,
  siteBaseURL,
  type SiteID,
} from "@/lib/presetCatalog";

export type ProviderForm = {
  name: string;
  track: "media" | "text";
  presetID: string;
  siteID: SiteID;
  protocol: string;
  baseURL: string;
  manualModels: string[];
};

export const emptyProviderForm: ProviderForm = {
  name: "",
  track: "media",
  presetID,
  siteID: defaultSite,
  protocol: defaultTextProtocol,
  baseURL: "",
  manualModels: [],
};

export function formFromProvider(provider: ProviderSummary): ProviderForm {
  return {
    name: provider.name,
    track: provider.track === "text" ? "text" : "media",
    presetID: provider.preset_id === presetID ? presetID : "",
    siteID: normalizeSiteID(provider.site_id),
    protocol: provider.protocol || defaultTextProtocol,
    baseURL: provider.base_url,
    manualModels: [...provider.manual_models],
  };
}

export function providerFormsEqual(left: ProviderForm, right: ProviderForm): boolean {
  return (
    left.name === right.name &&
    left.track === right.track &&
    left.presetID === right.presetID &&
    left.siteID === right.siteID &&
    left.protocol === right.protocol &&
    left.baseURL === right.baseURL &&
    left.manualModels.length === right.manualModels.length &&
    left.manualModels.every((model, index) => model === right.manualModels[index])
  );
}

export function normalizeBaseURL(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (!["http:", "https:"].includes(parsed.protocol)) return trimmed;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed;
  }
}

export function providerErrorMessage(error: unknown): string {
  return formatApiError(error, "provider");
}

const SEGMENT_TRACK_CLASS =
  "flex min-w-0 gap-1 rounded-pill border border-border-subtle bg-input p-[3px]";

function segmentButtonClass(active: boolean): string {
  return cn(
    "h-[30px] min-w-0 flex-1 cursor-pointer truncate rounded-pill border-0 px-[11px] font-sans text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45",
    active
      ? "bg-interactive-active text-ink-primary shadow-rim-subtle"
      : "bg-transparent text-ink-muted hover:not-disabled:text-ink-primary",
  );
}

function ProviderSiteSwitch({
  value,
  disabled,
  onChange,
}: {
  value: ProviderForm["siteID"];
  disabled: boolean;
  onChange: (site: ProviderForm["siteID"]) => void;
}) {
  const { messages } = useLocale();
  return (
    <div className="grid min-w-0 gap-[7px]">
      <span className="flex items-center gap-2 text-xs font-semibold text-ink-secondary">
        {messages.providersFieldSite()}
      </span>
      <div className={SEGMENT_TRACK_CLASS} role="group" aria-label={messages.providersFieldSite()}>
        {sites.map((site) => (
          <button
            key={site.id}
            data-testid={`provider-site-${site.id}`}
            className={segmentButtonClass(value === site.id)}
            type="button"
            aria-pressed={value === site.id}
            disabled={disabled}
            onClick={() => onChange(site.id)}
          >
            {siteLabel(site.id)}
          </button>
        ))}
      </div>
      <small className="font-mono text-xs leading-normal text-ink-muted">
        {siteBaseURL(value)}
      </small>
    </div>
  );
}

interface TextProviderPresetProps {
  form: ProviderForm;
  locked: boolean;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
}

function TextProviderPreset({ form, locked, setForm }: TextProviderPresetProps) {
  const { messages } = useLocale();
  return form.track === "text" ? (
    <>
      <div className="grid min-w-0 gap-[7px]">
        <span className="flex items-center gap-2 text-xs font-semibold text-ink-secondary">
          {messages.providersFieldServiceType()}
        </span>
        <div
          className={SEGMENT_TRACK_CLASS}
          role="group"
          aria-label={messages.providersLlmServiceTypeAriaLabel()}
        >
          <button
            data-testid="provider-preset-minimax"
            className={segmentButtonClass(form.presetID === presetID)}
            type="button"
            aria-pressed={form.presetID === presetID}
            disabled={locked}
            onClick={() =>
              setForm({
                ...form,
                presetID,
                siteID: form.siteID || defaultSite,
                protocol: defaultTextProtocol,
                baseURL: "",
              })
            }
          >
            {presetName}
          </button>
          <button
            data-testid="provider-custom"
            className={segmentButtonClass(form.presetID === "")}
            type="button"
            aria-pressed={form.presetID === ""}
            disabled={locked}
            onClick={() => setForm({ ...form, presetID: "" })}
          >
            {messages.providersPresetCustom()}
          </button>
        </div>
      </div>

      {form.presetID === presetID ? (
        <ProviderSiteSwitch
          value={form.siteID}
          disabled={locked}
          onChange={(siteID) =>
            setForm({
              ...form,
              siteID,
              presetID,
              protocol: defaultTextProtocol,
              baseURL: "",
            })
          }
        />
      ) : (
        <>
          <div className="grid min-w-0 gap-[7px]">
            <span className="flex items-center gap-2 text-xs font-semibold text-ink-secondary">
              {messages.providersFieldProtocol()}
            </span>
            <Select
              items={protocols}
              value={form.protocol}
              disabled={locked}
              onValueChange={(nextValue) => {
                if (typeof nextValue === "string") {
                  setForm({
                    ...form,
                    protocol: nextValue,
                  });
                }
              }}
            >
              <SelectTrigger
                type="button"
                className="h-[38px]! w-full rounded-md! border-transparent! px-[11px]! font-sans text-[13px]! hover:border-transparent! hover:not-disabled:bg-input-hover! aria-expanded:border-border-emphasis! aria-expanded:bg-input-hover! aria-expanded:hover:border-border-emphasis! disabled:cursor-not-allowed disabled:opacity-45"
                data-testid="provider-protocol"
                aria-label={messages.providersFieldProtocol()}
              >
                <SelectValue>
                  {(current) => protocolLabel(String(current ?? form.protocol))}
                </SelectValue>
              </SelectTrigger>
              <SelectContent className="rounded-md! p-1.5!" alignItemWithTrigger={false}>
                {protocols.map((protocol) => (
                  <SelectItem
                    key={protocol.value}
                    className="min-h-[34px]! px-2.5! text-[13px]!"
                    value={protocol.value}
                    data-testid={`provider-protocol-option-${protocol.value}`}
                  >
                    {protocol.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <label className="grid min-w-0 gap-[7px]">
            <span className="flex items-center gap-2 text-xs font-semibold text-ink-secondary">
              Base URL
            </span>
            <InputWell
              radius="md"
              className="h-[38px] border-transparent px-[11px] focus:border-border-emphasis focus:bg-input-hover"
              data-testid="provider-base-url-input"
              value={form.baseURL}
              placeholder="https://example.com/v1"
              disabled={locked}
              onChange={(event) => setForm({ ...form, baseURL: event.target.value })}
            />
          </label>
        </>
      )}
    </>
  ) : null;
}

interface ProviderTrackSwitchProps {
  form: ProviderForm;
  locked: boolean;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
  editing: ProviderSummary | null;
}

function ProviderTrackSwitch({ form, locked, setForm, editing }: ProviderTrackSwitchProps) {
  const { messages } = useLocale();
  return (
    <div
      className={SEGMENT_TRACK_CLASS}
      role="group"
      aria-label={messages.providersTrackAriaLabel()}
    >
      <button
        data-testid="provider-track-media"
        className={segmentButtonClass(form.track === "media")}
        type="button"
        aria-pressed={form.track === "media"}
        disabled={locked}
        onClick={() =>
          setForm({
            ...form,
            track: "media",
            presetID,
            protocol: "",
            baseURL: "",
          })
        }
      >
        {messages.providersTrackMedia()}
      </button>
      <button
        data-testid="provider-track-text"
        className={segmentButtonClass(form.track === "text")}
        type="button"
        aria-pressed={form.track === "text"}
        disabled={locked}
        onClick={() =>
          setForm({
            ...form,
            track: "text",
            presetID: editing?.preset_id === presetID ? presetID : "",
            protocol:
              editing?.preset_id === presetID
                ? defaultTextProtocol
                : form.protocol || defaultTextProtocol,
            baseURL: editing?.preset_id === presetID ? "" : form.baseURL,
          })
        }
      >
        {messages.providersTrackText()}
      </button>
    </div>
  );
}

interface ProviderConnectionFieldsProps {
  form: ProviderForm;
  locked: boolean;
  connectionLocked?: boolean;
  busy: boolean;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
  editing: ProviderSummary | null;
  apiKey: string;
  setApiKey: Dispatch<SetStateAction<string>>;
  setClearAPIKey: Dispatch<SetStateAction<boolean>>;
  clearAPIKey: boolean;
  keyChanged: boolean;
  confirmSameAccount: boolean;
  setConfirmSameAccount: Dispatch<SetStateAction<boolean>>;
}

export function ProviderConnectionFields({
  form,
  locked,
  connectionLocked = locked,
  busy,
  setForm,
  editing,
  apiKey,
  setApiKey,
  setClearAPIKey,
  clearAPIKey,
  keyChanged,
  confirmSameAccount,
  setConfirmSameAccount,
}: ProviderConnectionFieldsProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <>
      <ProviderTrackSwitch
        form={form}
        locked={connectionLocked || busy}
        setForm={setForm}
        editing={editing}
      />

      {form.track === "media" ? (
        <div className="grid min-w-0 gap-[7px]">
          <span className="flex items-center gap-2 text-xs font-semibold text-ink-secondary">
            {messages.providersFieldServiceType()}
          </span>
          <div className="flex h-[38px] min-w-0 items-center justify-between gap-3 rounded-md bg-interactive-subtle px-[11px]">
            <strong className="flex-none text-[13px] text-ink-primary">{presetName}</strong>
            <span
              className="min-w-0 truncate text-xs text-ink-muted"
              title={messages.providersMediaBuiltInDesc()}
            >
              {messages.providersMediaBuiltInDesc()}
            </span>
          </div>
        </div>
      ) : null}

      <TextProviderPreset form={form} locked={connectionLocked || busy} setForm={setForm} />

      {form.track === "media" ? (
        <ProviderSiteSwitch
          value={form.siteID}
          disabled={connectionLocked || busy}
          onChange={(siteID) =>
            setForm({
              ...form,
              siteID,
              presetID,
              baseURL: "",
            })
          }
        />
      ) : null}

      <label className="grid min-w-0 gap-[7px]">
        <span className="flex items-center gap-2 text-xs font-semibold text-ink-secondary">
          API Key
          {editing?.has_api_key ? (
            <small className="font-mono text-xs font-medium text-ink-muted">
              {editing.api_key_masked}
            </small>
          ) : null}
        </span>
        <InputWell
          radius="md"
          className="h-[38px] border-transparent px-[11px] focus:border-border-emphasis focus:bg-input-hover"
          data-testid="provider-api-key-input"
          type="password"
          autoComplete="off"
          value={apiKey}
          placeholder={
            editing?.has_api_key
              ? messages.providersApiKeyKeepPlaceholder()
              : messages.providersApiKeyEnterPlaceholder()
          }
          disabled={busy}
          onChange={(event) => {
            setApiKey(event.target.value);
            if (event.target.value.trim()) setClearAPIKey(false);
          }}
        />
      </label>
      {editing?.has_api_key ? (
        <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-secondary">
          <input
            className="size-3.5 accent-accent disabled:cursor-not-allowed disabled:opacity-45"
            data-testid="provider-clear-key"
            type="checkbox"
            checked={clearAPIKey}
            disabled={busy}
            onChange={(event) => {
              setClearAPIKey(event.target.checked);
              if (event.target.checked) setApiKey("");
            }}
          />
          <span>{messages.providersClearSavedApiKey()}</span>
        </label>
      ) : null}
      {locked && keyChanged ? (
        <label className="flex cursor-pointer items-center gap-2 text-xs text-status-failed">
          <input
            className="size-3.5 accent-accent disabled:cursor-not-allowed disabled:opacity-45"
            data-testid="provider-confirm-same-account"
            type="checkbox"
            checked={confirmSameAccount}
            disabled={busy}
            onChange={(event) => setConfirmSameAccount(event.target.checked)}
          />
          <span>{messages.providersConfirmSameAccountLabel()}</span>
        </label>
      ) : null}
    </>
  );
}

interface ModelGroupProps {
  title: string;
  values: string[];
  onRemove?: (value: string) => void;
  disabled: boolean;
}

function ModelGroup({ title, values, onRemove, disabled }: ModelGroupProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <div className="grid gap-1.5">
      <span className="text-xs font-semibold text-ink-muted">{title}</span>
      {values.length ? (
        <div className="flex flex-wrap gap-[5px]" data-testid="provider-model-list">
          {values.map((value) => (
            <Chip
              key={value}
              variant="status"
              size="sm"
              tabular
              className="max-w-full gap-1 bg-interactive-rest px-2 font-mono text-xs font-normal text-ink-secondary ring-0"
            >
              <span className="truncate">{value}</span>
              {onRemove ? (
                <button
                  className="grid size-[15px] flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted hover:not-disabled:bg-interactive-active hover:not-disabled:text-ink-primary disabled:cursor-not-allowed disabled:opacity-45"
                  type="button"
                  aria-label={messages.providersRemoveModelAriaLabel(value)}
                  title={messages.sharedActionRemove()}
                  disabled={disabled}
                  onClick={() => onRemove(value)}
                >
                  <XIcon size={10} />
                </button>
              ) : null}
            </Chip>
          ))}
        </div>
      ) : (
        <p className="m-0 text-[13px] text-ink-muted">{messages.providersModelsEmpty()}</p>
      )}
    </div>
  );
}

interface ProviderModelsProps {
  form: ProviderForm;
  busy: boolean;
  discoverDisabled: boolean;
  discoverModels: () => Promise<void>;
  manualModel: string;
  setManualModel: Dispatch<SetStateAction<string>>;
  addManualModel: () => void;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
  editing: ProviderSummary | null;
}

export function ProviderModels({
  form,
  busy,
  discoverDisabled,
  discoverModels,
  manualModel,
  setManualModel,
  addManualModel,
  setForm,
  editing,
}: ProviderModelsProps): React.JSX.Element | null {
  const { messages } = useLocale();
  return form.track === "text" ? (
    <section className="grid gap-2.5">
      <Divider />
      <header className="flex items-center justify-between gap-3 pt-0.5">
        <h4 className="m-0 min-w-0 truncate text-[13px] font-semibold text-ink-primary">
          {messages.providersModelsHeading()}
        </h4>
        <Button
          className="flex-none"
          data-testid="provider-discover-models"
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy || discoverDisabled}
          onClick={() => void discoverModels()}
        >
          <RefreshCw size={12} />
          {messages.providersFetchModelsButton()}
        </Button>
      </header>
      {discoverDisabled ? (
        <p className="m-0 text-[13px] text-ink-muted">{messages.providersFetchModelsHint()}</p>
      ) : null}
      <div className="flex gap-1.5">
        <InputWell
          radius="pill"
          size="sm"
          className="h-8 min-w-0 flex-1 border-transparent px-2.5 text-[13px] focus:border-border-emphasis"
          data-testid="provider-manual-model-input"
          value={manualModel}
          placeholder={messages.providersManualModelPlaceholder()}
          disabled={busy}
          onChange={(event) => setManualModel(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "Enter") {
              event.preventDefault();
              addManualModel();
            }
          }}
        />
        <Button
          className="flex-none"
          data-testid="provider-add-manual-model"
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={addManualModel}
        >
          <Plus size={12} />
          {messages.sharedActionAdd()}
        </Button>
      </div>
      <ModelGroup
        title={messages.providersModelsManualHeading()}
        values={form.manualModels}
        disabled={busy}
        onRemove={(value) =>
          setForm({
            ...form,
            manualModels: form.manualModels.filter((model) => model !== value),
          })
        }
      />
      <ModelGroup
        title={messages.providersModelsDiscoveredHeading()}
        values={editing?.discovered_models ?? []}
        disabled={busy}
      />
    </section>
  ) : null;
}
