import type { Dispatch, SetStateAction } from "react";
import { Plus, RefreshCw, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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

function ProviderSiteSwitch({
  value,
  disabled,
  onChange,
}: {
  value: ProviderForm["siteID"];
  disabled: boolean;
  onChange: (site: ProviderForm["siteID"]) => void;
}) {
  return (
    <div className="provider-field">
      <span>服务站点</span>
      <div className="provider-site-switch" role="group" aria-label="服务站点">
        {sites.map((site) => (
          <button
            key={site.id}
            data-testid={`provider-site-${site.id}`}
            className={value === site.id ? "is-active" : ""}
            type="button"
            aria-pressed={value === site.id}
            disabled={disabled}
            onClick={() => onChange(site.id)}
          >
            {site.label}
          </button>
        ))}
      </div>
      <small className="provider-site-url">{siteBaseURL(value)}</small>
    </div>
  );
}

interface TextProviderPresetProps {
  form: ProviderForm;
  locked: boolean;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
}

function TextProviderPreset({ form, locked, setForm }: TextProviderPresetProps) {
  return form.track === "text" ? (
    <>
      <div className="provider-field">
        <span>服务类型</span>
        <div className="provider-preset-switch" role="group" aria-label="LLM 服务类型">
          <button
            data-testid="provider-preset-minimax"
            className={form.presetID === presetID ? "is-active" : ""}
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
            className={form.presetID === "" ? "is-active" : ""}
            type="button"
            aria-pressed={form.presetID === ""}
            disabled={locked}
            onClick={() => setForm({ ...form, presetID: "" })}
          >
            自定义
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
          <div className="provider-field">
            <span>接口协议</span>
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
                className="provider-select-trigger"
                data-testid="provider-protocol"
                aria-label="接口协议"
              >
                <SelectValue>
                  {(current) => protocolLabel(String(current ?? form.protocol))}
                </SelectValue>
              </SelectTrigger>
              <SelectContent className="provider-select-popup" alignItemWithTrigger={false}>
                {protocols.map((protocol) => (
                  <SelectItem
                    key={protocol.value}
                    value={protocol.value}
                    data-testid={`provider-protocol-option-${protocol.value}`}
                  >
                    {protocol.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <label className="provider-field">
            <span>Base URL</span>
            <input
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
  return (
    <div className="provider-track-switch" role="group" aria-label="服务商分类">
      <button
        data-testid="provider-track-media"
        className={form.track === "media" ? "is-active" : ""}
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
        媒体
      </button>
      <button
        data-testid="provider-track-text"
        className={form.track === "text" ? "is-active" : ""}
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
        LLM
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
  return (
    <>
      <ProviderTrackSwitch
        form={form}
        locked={connectionLocked || busy}
        setForm={setForm}
        editing={editing}
      />

      {form.track === "media" ? (
        <div className="provider-field">
          <span>服务类型</span>
          <div className="provider-preset-row">
            <strong>{presetName}</strong>
            <span>内置图片、视频、音频模型</span>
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

      <label className="provider-field">
        <span>
          API Key
          {editing?.has_api_key ? <small>{editing.api_key_masked}</small> : null}
        </span>
        <input
          data-testid="provider-api-key-input"
          type="password"
          autoComplete="off"
          value={apiKey}
          placeholder={editing?.has_api_key ? "留空则保留当前 API Key" : "输入 API Key"}
          disabled={busy}
          onChange={(event) => {
            setApiKey(event.target.value);
            if (event.target.value.trim()) setClearAPIKey(false);
          }}
        />
      </label>
      {editing?.has_api_key ? (
        <label className="provider-check">
          <input
            data-testid="provider-clear-key"
            type="checkbox"
            checked={clearAPIKey}
            disabled={busy}
            onChange={(event) => {
              setClearAPIKey(event.target.checked);
              if (event.target.checked) setApiKey("");
            }}
          />
          <span>清除已保存的 API Key</span>
        </label>
      ) : null}
      {locked && keyChanged ? (
        <label className="provider-check provider-check--warning">
          <input
            data-testid="provider-confirm-same-account"
            type="checkbox"
            checked={confirmSameAccount}
            disabled={busy}
            onChange={(event) => setConfirmSameAccount(event.target.checked)}
          />
          <span>确认新 API Key 仍属于同一账号</span>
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
  return (
    <div className="provider-model-group">
      <span>{title}</span>
      {values.length ? (
        <div className="provider-model-list">
          {values.map((value) => (
            <span key={value} className="provider-model-chip">
              {value}
              {onRemove ? (
                <button
                  type="button"
                  aria-label={`移除模型 ${value}`}
                  title="移除"
                  disabled={disabled}
                  onClick={() => onRemove(value)}
                >
                  <XIcon size={10} />
                </button>
              ) : null}
            </span>
          ))}
        </div>
      ) : (
        <p>暂无模型</p>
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
  return form.track === "text" ? (
    <section className="provider-models">
      <header>
        <h4>可用模型</h4>
        <Button
          data-testid="provider-discover-models"
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy || discoverDisabled}
          onClick={() => void discoverModels()}
        >
          <RefreshCw size={12} />
          拉取模型
        </Button>
      </header>
      {discoverDisabled ? <p className="provider-model-hint">保存连接配置后可拉取模型</p> : null}
      <div className="provider-model-compose">
        <input
          data-testid="provider-manual-model-input"
          value={manualModel}
          placeholder="输入模型 ID，回车添加"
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
          data-testid="provider-add-manual-model"
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={addManualModel}
        >
          <Plus size={12} />
          添加
        </Button>
      </div>
      <ModelGroup
        title="手动添加"
        values={form.manualModels}
        disabled={busy}
        onRemove={(value) =>
          setForm({
            ...form,
            manualModels: form.manualModels.filter((model) => model !== value),
          })
        }
      />
      <ModelGroup title="远端拉取" values={editing?.discovered_models ?? []} disabled={busy} />
    </section>
  ) : null;
}
