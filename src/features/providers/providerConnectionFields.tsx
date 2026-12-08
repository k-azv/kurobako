import type { Dispatch, SetStateAction } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { type ProviderSummary } from "@/mygo";
import {
  defaultSite,
  defaultTextProtocol,
  presetID,
  presetName,
  protocolLabel,
  protocols,
  sites,
  siteBaseURL,
} from "@/lib/presetCatalog";
import { type ProviderForm } from "./providerForm";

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
        locked={locked || busy}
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

      <TextProviderPreset form={form} locked={locked || busy} setForm={setForm} />

      {form.track === "media" ? (
        <ProviderSiteSwitch
          value={form.siteID}
          disabled={locked || busy}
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
