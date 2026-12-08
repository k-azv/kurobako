import type { Dispatch, SetStateAction } from "react";
import { ChevronDown } from "@/components/ui/icons";
import { type ProviderSummary } from "@/mygo";
import {
  defaultSite,
  defaultTextProtocol,
  presetID,
  presetName,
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
              })
            }
          >
            MiniMax 官方预设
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
            })
          }
        />
      ) : null}

      <div className="provider-field">
        <span>接口协议</span>
        <select
          data-testid="provider-protocol"
          value={form.protocol}
          disabled={locked}
          onChange={(event) =>
            setForm({
              ...form,
              protocol: event.target.value,
            })
          }
        >
          {protocols.map((protocol) => (
            <option key={protocol.value} value={protocol.value}>
              {protocol.label}
            </option>
          ))}
        </select>
      </div>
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
            protocol: form.protocol || defaultTextProtocol,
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
  effectiveBaseURL: string;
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
  effectiveBaseURL,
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
            <strong>{presetName} 官方预设</strong>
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
            })
          }
        />
      ) : null}

      <details className="provider-advanced">
        <summary data-testid="provider-advanced-toggle">
          <span>高级设置</span>
          <ChevronDown size={13} />
        </summary>
        <label className="provider-field">
          <span>Base URL</span>
          <input
            data-testid="provider-base-url-input"
            value={form.baseURL}
            placeholder={
              form.presetID === presetID ? siteBaseURL(form.siteID) : "https://example.com/v1"
            }
            disabled={locked || busy}
            onChange={(event) => setForm({ ...form, baseURL: event.target.value })}
          />
          <small>
            {form.presetID === presetID
              ? `留空默认使用 ${siteBaseURL(form.siteID)}`
              : "填写兼容所选接口协议的服务根地址"}
          </small>
        </label>
      </details>

      {form.siteID !== defaultSite && form.presetID === presetID ? (
        <p className="provider-target-hint">当前地址 {effectiveBaseURL}</p>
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
