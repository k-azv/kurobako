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
import { type RenderProviderManagerInput } from "./providerEditorView";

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

interface RenderTextProviderPresetProps {
  form: ProviderForm;
  locked: boolean;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
  ProviderSiteSwitch: ({
    value,
    disabled,
    onChange,
  }: {
    value: ProviderForm["siteID"];
    disabled: boolean;
    onChange: (site: ProviderForm["siteID"]) => void;
  }) => React.JSX.Element;
}

function renderTextProviderPreset({
  form,
  locked,
  setForm,
  ProviderSiteSwitch,
}: RenderTextProviderPresetProps) {
  return form.track === "text" ? (
    <>
      <div className="provider-field">
        <span>服务类型</span>
        <div className="provider-preset-switch" role="group" aria-label="文本服务类型">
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
            自定义服务商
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
        <span>协议</span>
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

interface RenderProviderTrackSwitchProps {
  form: ProviderForm;
  locked: boolean;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
  editing: ProviderSummary | null;
}

function renderProviderTrackSwitch({
  form,
  locked,
  setForm,
  editing,
}: RenderProviderTrackSwitchProps) {
  return (
    <div className="provider-track-switch" role="group" aria-label="服务商轨道">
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
        媒体官方预设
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
        文本服务商
      </button>
    </div>
  );
}

interface RenderProviderConnectionFieldsProps {
  context: RenderProviderManagerInput;
  form: ProviderForm;
  locked: boolean;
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

export function renderProviderConnectionFields({
  context,
  form,
  locked,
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
}: RenderProviderConnectionFieldsProps): React.JSX.Element {
  return (
    <>
      {renderProviderTrackSwitch(context)}

      {form.track === "media" ? (
        <>
          <div className="provider-field">
            <span>MiniMax 官方预设</span>
            <div className="provider-preset-row">
              <strong>{presetName}</strong>
              <span>官方模型清单</span>
            </div>
          </div>
        </>
      ) : null}

      {renderTextProviderPreset({ ...context, ProviderSiteSwitch })}

      {form.track === "media" ? (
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
            disabled={locked}
            onChange={(event) => setForm({ ...form, baseURL: event.target.value })}
          />
          <small>留空时使用预设站点 {effectiveBaseURL || "尚未配置"}</small>
        </label>
      </details>

      {form.siteID !== defaultSite && form.presetID === presetID ? (
        <p className="provider-target-hint">站点 {effectiveBaseURL}</p>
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
          placeholder={editing?.has_api_key ? "留空保持已保存密钥" : "输入 API Key"}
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
            onChange={(event) => {
              setClearAPIKey(event.target.checked);
              if (event.target.checked) setApiKey("");
            }}
          />
          <span>清除已保存密钥</span>
        </label>
      ) : null}
      {locked && keyChanged ? (
        <label className="provider-check provider-check--warning">
          <input
            data-testid="provider-confirm-same-account"
            type="checkbox"
            checked={confirmSameAccount}
            onChange={(event) => setConfirmSameAccount(event.target.checked)}
          />
          <span>确认新密钥仍属于同一账号</span>
        </label>
      ) : null}
    </>
  );
}
