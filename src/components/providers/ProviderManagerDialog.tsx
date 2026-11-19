import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Check,
  ChevronDown,
  CircleAlert,
  LoaderCircle,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Wifi,
  XIcon,
} from "../ui/icons";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "../ui/dialog";
import {
  events,
  Generation,
  type ProviderSummary,
} from "../../mygo";

const siteBaseURLs: Record<string, string> = {
  cn: "https://api.minimaxi.com",
  intl: "https://api.minimax.io",
};

const protocols = [
  { value: "openai_chat", label: "OpenAI Chat Completions" },
  { value: "openai_responses", label: "OpenAI Responses" },
  { value: "anthropic_messages", label: "Anthropic Messages" },
  { value: "google_gemini", label: "Google Gemini" },
] as const;

type ProviderForm = {
  name: string;
  track: "media" | "text";
  presetID: "minimax" | "";
  siteID: "cn" | "intl";
  protocol: string;
  baseURL: string;
  manualModels: string[];
};

const emptyForm: ProviderForm = {
  name: "",
  track: "media",
  presetID: "minimax",
  siteID: "cn",
  protocol: "openai_chat",
  baseURL: "",
  manualModels: [],
};

export function ProviderManagerDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [editing, setEditing] = useState<ProviderSummary | null>(null);
  const [form, setForm] = useState<ProviderForm>(emptyForm);
  const [apiKey, setApiKey] = useState("");
  const [clearAPIKey, setClearAPIKey] = useState(false);
  const [manualModel, setManualModel] = useState("");
  const [confirmSameAccount, setConfirmSameAccount] = useState(false);
  const [confirmTarget, setConfirmTarget] = useState(false);
  const [pendingTargetPing, setPendingTargetPing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const opened = useRef(false);

  const refresh = async () => {
    try {
      const values = await Generation.listProviders();
      setProviders(values);
      setEditing((current) =>
        current
          ? (values.find((value) => value.id === current.id) ?? current)
          : current,
      );
    } catch (cause) {
      setError(message(cause));
    }
  };

  useEffect(() => {
    if (open && !opened.current) {
      opened.current = true;
      void refresh();
    }
    if (!open) opened.current = false;
  }, [open]);

  useEffect(() => {
    const unsubscribe = events.resourceChanged.on((change) => {
      if (change.resource === "provider" && open) {
        void refresh();
      }
    });
    const focus = () => {
      if (open) void refresh();
    };
    window.addEventListener("focus", focus);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", focus);
    };
  }, [open]);

  useEffect(() => {
    setConfirmTarget(false);
    setPendingTargetPing(false);
    setConfirmDelete(false);
  }, [
    form.baseURL,
    form.presetID,
    form.siteID,
    form.track,
    editing?.id,
  ]);

  const locked = Boolean(editing?.locked_by_tasks);
  const willReuseStoredKey =
    Boolean(editing?.has_api_key) &&
    !clearAPIKey &&
    apiKey.trim() === "";
  const effectiveBaseURL = providerEffectiveBaseURL(form);
  const targetChanged = Boolean(
    editing &&
      normalizeBaseURL(effectiveBaseURL) !==
        normalizeBaseURL(editing.effective_base_url),
  );
  const needsTargetConfirmation =
    willReuseStoredKey && targetChanged;
  const connectionDirty =
    !editing ||
    form.track !== editing.track ||
    form.presetID !== editing.preset_id ||
    form.siteID !== (editing.site_id || "cn") ||
    form.protocol !== editing.protocol ||
    normalizeBaseURL(form.baseURL) !==
      normalizeBaseURL(editing.base_url);
  const keyChanged =
    Boolean(editing) && (apiKey.trim() !== "" || clearAPIKey);
  const discoverDisabled =
    !editing ||
    form.track !== "text" ||
    connectionDirty;

  const providerNames = useMemo(
    () => new Set(providers.map((provider) => provider.id)),
    [providers],
  );

  const beginNew = () => {
    setEditing(null);
    setForm(emptyForm);
    setApiKey("");
    setClearAPIKey(false);
    setManualModel("");
    setConfirmSameAccount(false);
    setConfirmTarget(false);
    setPendingTargetPing(false);
    setConfirmDelete(false);
    setError("");
    setNotice("");
  };

  const editProvider = (provider: ProviderSummary) => {
    setEditing(provider);
    setForm({
      name: provider.name,
      track: provider.track === "text" ? "text" : "media",
      presetID:
        provider.preset_id === "minimax" ? "minimax" : "",
      siteID: provider.site_id === "intl" ? "intl" : "cn",
      protocol: provider.protocol || "openai_chat",
      baseURL: provider.base_url,
      manualModels: [...provider.manual_models],
    });
    setApiKey("");
    setClearAPIKey(false);
    setManualModel("");
    setConfirmSameAccount(false);
    setConfirmTarget(false);
    setPendingTargetPing(false);
    setConfirmDelete(false);
    setError("");
    setNotice("");
  };

  const buildPingInput = () => ({
    provider_id: willReuseStoredKey && editing ? editing.id : "",
    track: form.track,
    preset_id: form.presetID,
    site_id:
      form.presetID === "minimax" ? form.siteID : "",
    protocol:
      form.track === "text" ? form.protocol : "",
    base_url: form.baseURL.trim(),
    api_key: willReuseStoredKey ? "" : apiKey.trim(),
    reuse_stored_api_key: willReuseStoredKey,
  });

  const save = async () => {
    if (!form.name.trim()) {
      setError("服务商名称不能为空");
      return;
    }
    if (locked && keyChanged && !confirmSameAccount) {
      setError("修改密钥前请确认仍为同一账号");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const common = {
        name: form.name.trim(),
        track: form.track,
        preset_id: form.presetID,
        site_id:
          form.presetID === "minimax" ? form.siteID : "",
        protocol:
          form.track === "text" ? form.protocol : "",
        base_url: form.baseURL.trim(),
        manual_models:
          form.track === "text" ? form.manualModels : [],
      };
      const saved = editing
        ? await Generation.updateProvider({
            ...common,
            id: editing.id,
            api_key: willReuseStoredKey ? "" : apiKey.trim(),
            keep_api_key: willReuseStoredKey,
            clear_api_key: clearAPIKey,
            confirm_same_account: confirmSameAccount,
          })
        : await Generation.createProvider({
            ...common,
            api_key: apiKey.trim(),
          });
      setEditing(saved);
      setForm(formFromProvider(saved));
      setApiKey("");
      setClearAPIKey(false);
      setConfirmSameAccount(false);
      setConfirmTarget(false);
      setPendingTargetPing(false);
      setNotice("服务商已保存");
      await refresh();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  const ping = async (confirmedTarget = false) => {
    if (needsTargetConfirmation && !confirmedTarget) {
      setPendingTargetPing(true);
      setConfirmTarget(true);
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await Generation.pingProviderInput(
        buildPingInput(),
      );
      setNotice(
        result.message ||
          (result.ok ? "连接成功" : "连接失败"),
      );
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  const discoverModels = async () => {
    if (!editing || discoverDisabled) {
      setError("先保存连接配置后再拉取模型");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await Generation.discoverProviderModels(editing.id);
      const latest = await Generation.getProviderSummary(editing.id);
      setEditing(latest);
      setProviders((values) =>
        values.map((value) =>
          value.id === latest.id ? latest : value,
        ),
      );
      setNotice(
        result.notice ||
          `已发现 ${result.discovered_models.length} 个模型`,
      );
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  const deleteProvider = async () => {
    if (!editing || locked) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await Generation.deleteProvider(editing.id);
      beginNew();
      await refresh();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  const addManualModel = () => {
    const value = manualModel.trim();
    if (!value || form.manualModels.includes(value)) return;
    setForm({
      ...form,
      manualModels: [...form.manualModels, value],
    });
    setManualModel("");
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="provider-manager-dialog"
        data-testid="provider-manager-dialog"
      >
        <header className="provider-manager-header">
          <div>
            <DialogTitle>服务商</DialogTitle>
            <p>管理模型连接、凭据与可用模型</p>
          </div>
          <button
            className="provider-icon-button"
            type="button"
            aria-label="关闭服务商管理"
            title="关闭"
            onClick={() => onOpenChange(false)}
          >
            <XIcon size={15} />
          </button>
        </header>

        <div className="provider-manager-layout">
          <aside className="provider-list" aria-label="服务商列表">
            <div className="provider-list-heading">
              <span>已配置</span>
              <button
                className="provider-add-button"
                data-testid="provider-new-button"
                type="button"
                onClick={beginNew}
              >
                <Plus size={13} />
                新建
              </button>
            </div>
            {providers.length ? (
              providers.map((provider) => (
                <button
                  key={provider.id}
                  className={`provider-list-item${
                    editing?.id === provider.id ? " is-active" : ""
                  }`}
                  data-testid={`provider-item-${provider.id}`}
                  type="button"
                  onClick={() => editProvider(provider)}
                >
                  <span className="provider-list-name">
                    {provider.name}
                    {provider.locked_by_tasks ? (
                      <span
                        className="provider-lock"
                        aria-label="存在未终结任务"
                      >
                        <Lock size={10} />
                      </span>
                    ) : null}
                  </span>
                  <small>
                    {provider.track === "media"
                      ? "官方预设"
                      : protocolLabel(provider.protocol)}{" "}
                    · {provider.models.length} 个模型
                  </small>
                </button>
              ))
            ) : (
              <p className="provider-empty">还没有配置服务商</p>
            )}
          </aside>

          <section className="provider-editor">
            <div className="provider-editor-heading">
              <h3>{editing ? "编辑服务商" : "新建服务商"}</h3>
              {editing && providerNames.has(editing.id) ? (
                <Button
                  data-testid="provider-delete-button"
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={locked || busy}
                  onClick={() => void deleteProvider()}
                >
                  <Trash2 size={12} />
                  {confirmDelete ? "确认删除" : "删除"}
                </Button>
              ) : null}
            </div>

            <label className="provider-field">
              <span>名称</span>
              <input
                data-testid="provider-name-input"
                value={form.name}
                maxLength={120}
                placeholder="例如 MiniMax 主账号"
                onChange={(event) =>
                  setForm({ ...form, name: event.target.value })
                }
              />
            </label>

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
                    presetID: "minimax",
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
                    presetID: editing?.preset_id === "minimax" ? "minimax" : "",
                    protocol: form.protocol || "openai_chat",
                  })
                }
              >
                文本服务商
              </button>
            </div>

            {form.track === "media" || form.presetID === "minimax" ? (
              <>
                <div className="provider-field">
                  <span>MiniMax 官方预设</span>
                  <div className="provider-preset-row">
                    <strong>MiniMax</strong>
                    <span>官方模型清单</span>
                  </div>
                </div>
                <div className="provider-field">
                  <span>服务站点</span>
                  <div className="provider-site-switch" role="group" aria-label="服务站点">
                    {(["cn", "intl"] as const).map((site) => (
                      <button
                        key={site}
                        data-testid={`provider-site-${site}`}
                        className={form.siteID === site ? "is-active" : ""}
                        type="button"
                        aria-pressed={form.siteID === site}
                        disabled={locked}
                        onClick={() =>
                          setForm({
                            ...form,
                            siteID: site,
                            presetID: "minimax",
                          })
                        }
                      >
                        {site === "cn" ? "中国大陆" : "国际站"}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            ) : null}

            {form.track === "text" ? (
              <>
                <div className="provider-field">
                  <span>服务类型</span>
                  <div className="provider-preset-switch" role="group" aria-label="文本服务类型">
                    <button
                      className={form.presetID === "minimax" ? "is-active" : ""}
                      type="button"
                      aria-pressed={form.presetID === "minimax"}
                      disabled={locked}
                      onClick={() =>
                        setForm({
                          ...form,
                          presetID: "minimax",
                          siteID: form.siteID || "cn",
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
                      onClick={() =>
                        setForm({ ...form, presetID: "" })
                      }
                    >
                      自定义服务商
                    </button>
                  </div>
                </div>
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
                    form.presetID === "minimax"
                      ? siteBaseURLs[form.siteID]
                      : "https://example.com/v1"
                  }
                  disabled={locked}
                  onChange={(event) =>
                    setForm({ ...form, baseURL: event.target.value })
                  }
                />
                <small>
                  留空时使用预设站点 {effectiveBaseURL || "尚未配置"}
                </small>
              </label>
            </details>

            {form.siteID === "intl" && form.presetID === "minimax" ? (
              <p className="provider-target-hint">
                站点 {effectiveBaseURL}
              </p>
            ) : null}

            <label className="provider-field">
              <span>
                API Key
                {editing?.has_api_key ? (
                  <small>{editing.api_key_masked}</small>
                ) : null}
              </span>
              <input
                data-testid="provider-api-key-input"
                type="password"
                autoComplete="off"
                value={apiKey}
                placeholder={
                  editing?.has_api_key
                    ? "留空保持已保存密钥"
                    : "输入 API Key"
                }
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
                  onChange={(event) =>
                    setConfirmSameAccount(event.target.checked)
                  }
                />
                <span>确认新密钥仍属于同一账号</span>
              </label>
            ) : null}

            {confirmTarget ? (
              <div
                className="provider-confirm-target"
                data-testid="provider-target-confirmation"
                role="alert"
              >
                <CircleAlert size={14} />
                <div>
                  <strong>确认凭据发送目标</strong>
                  <p>
                    已保存密钥将发送到 {effectiveBaseURL || "未配置地址"}
                  </p>
                </div>
                <Button
                  data-testid="provider-confirm-target"
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setConfirmTarget(false);
                    if (pendingTargetPing) {
                      setPendingTargetPing(false);
                      void ping(true);
                    }
                  }}
                >
                  继续
                </Button>
              </div>
            ) : null}

            <div className="provider-actions">
              <Button
                data-testid="provider-save-button"
                type="button"
                variant="primary"
                disabled={busy}
                onClick={() => void save()}
              >
                {busy ? (
                  <LoaderCircle className="spin" size={13} />
                ) : (
                  <Check size={13} />
                )}
                保存
              </Button>
              <Button
                data-testid="provider-ping-button"
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => void ping()}
              >
                <Wifi size={13} />
                测试连接
              </Button>
            </div>

            {form.track === "text" ? (
              <section className="provider-models">
                <header>
                  <h4>文本模型</h4>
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
                {discoverDisabled ? (
                  <p className="provider-model-hint">
                    先保存连接配置后再拉取模型
                  </p>
                ) : null}
                <div className="provider-model-compose">
                  <input
                    data-testid="provider-manual-model-input"
                    value={manualModel}
                    placeholder="手动填写模型标识"
                    onChange={(event) => setManualModel(event.target.value)}
                    onKeyDown={(event) => {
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
                    onClick={addManualModel}
                  >
                    <Plus size={12} />
                    添加
                  </Button>
                </div>
                <ModelGroup
                  title="手动模型"
                  values={form.manualModels}
                  onRemove={(value) =>
                    setForm({
                      ...form,
                      manualModels: form.manualModels.filter(
                        (model) => model !== value,
                      ),
                    })
                  }
                />
                <ModelGroup
                  title="远端发现"
                  values={editing?.discovered_models ?? []}
                />
              </section>
            ) : null}

            {editing ? (
              <button
                className="provider-edit-shortcut"
                type="button"
                onClick={() => editProvider(editing)}
              >
                <Pencil size={11} />
                重新载入已保存字段
              </button>
            ) : null}

            {error ? (
              <p className="provider-feedback is-error" role="alert">
                {error}
              </p>
            ) : null}
            {notice ? (
              <p className="provider-feedback" role="status">
                {notice}
              </p>
            ) : null}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ModelGroup({
  title,
  values,
  onRemove,
}: {
  title: string;
  values: string[];
  onRemove?: (value: string) => void;
}) {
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

function formFromProvider(provider: ProviderSummary): ProviderForm {
  return {
    name: provider.name,
    track: provider.track === "text" ? "text" : "media",
    presetID: provider.preset_id === "minimax" ? "minimax" : "",
    siteID: provider.site_id === "intl" ? "intl" : "cn",
    protocol: provider.protocol || "openai_chat",
    baseURL: provider.base_url,
    manualModels: [...provider.manual_models],
  };
}

function providerEffectiveBaseURL(form: ProviderForm) {
  const explicit = form.baseURL.trim();
  if (explicit) return normalizeBaseURL(explicit);
  return form.presetID === "minimax"
    ? siteBaseURLs[form.siteID] ?? ""
    : "";
}

function normalizeBaseURL(value: string) {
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

function protocolLabel(value: string) {
  return protocols.find((protocol) => protocol.value === value)?.label ?? value;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "服务商操作失败";
}
