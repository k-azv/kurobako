import type { Dispatch, SetStateAction } from "react";
import {
  Check,
  LoaderCircle,
  Lock,
  Pencil,
  Plus,
  Trash2,
  Wifi,
  XIcon,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogTitle } from "@/components/ui/dialog";
import { type ProviderSummary } from "@/mygo";
import { protocolLabel } from "@/lib/presetCatalog";
import { type ProviderForm } from "./providerForm";
import { renderProviderConnectionFields } from "./providerConnectionFields";
import { renderProviderModels, ModelGroup } from "./providerModelFields";

interface RenderProviderListProps {
  beginNew: () => void;
  providers: ProviderSummary[];
  editing: ProviderSummary | null;
  editProvider: (provider: ProviderSummary) => void;
}

function renderProviderList({
  beginNew,
  providers,
  editing,
  editProvider,
}: RenderProviderListProps) {
  return (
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
            className={`provider-list-item${editing?.id === provider.id ? " is-active" : ""}`}
            data-testid={`provider-item-${provider.id}`}
            type="button"
            onClick={() => editProvider(provider)}
          >
            <span className="provider-list-name">
              {provider.name}
              {provider.locked_by_tasks ? (
                <span className="provider-lock" aria-label="存在未终结任务">
                  <Lock size={10} />
                </span>
              ) : null}
            </span>
            <small>
              {provider.track === "media" ? "官方预设" : protocolLabel(provider.protocol)} ·{" "}
              {provider.models.length} 个模型
            </small>
          </button>
        ))
      ) : (
        <p className="provider-empty">还没有配置服务商</p>
      )}
    </aside>
  );
}

export interface RenderProviderManagerInput {
  onOpenChange: (open: boolean) => void;
  beginNew: () => void;
  providers: ProviderSummary[];
  editing: ProviderSummary | null;
  editProvider: (provider: ProviderSummary) => void;
  providerNames: Set<string>;
  confirmDelete: boolean;
  locked: boolean;
  busy: boolean;
  deleteProvider: () => Promise<void>;
  form: ProviderForm;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
  effectiveBaseURL: string;
  apiKey: string;
  setApiKey: Dispatch<SetStateAction<string>>;
  setClearAPIKey: Dispatch<SetStateAction<boolean>>;
  clearAPIKey: boolean;
  keyChanged: boolean;
  confirmSameAccount: boolean;
  setConfirmSameAccount: Dispatch<SetStateAction<boolean>>;
  save: () => Promise<void>;
  ping: () => Promise<void>;
  discoverDisabled: boolean;
  discoverModels: () => Promise<void>;
  manualModel: string;
  setManualModel: Dispatch<SetStateAction<string>>;
  addManualModel: () => void;
  error: string;
  notice: string;
}

export function renderProviderManager(context: RenderProviderManagerInput): React.JSX.Element {
  const {
    onOpenChange,
    editing,
    providerNames,
    confirmDelete,
    locked,
    busy,
    deleteProvider,
    form,
    setForm,
    save,
    ping,
    editProvider,
    error,
    notice,
  } = context;

  return (
    <DialogContent className="provider-manager-dialog" data-testid="provider-manager-dialog">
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
        {renderProviderList(context)}

        <section className="provider-editor">
          <div className="provider-editor-heading">
            <h3>{editing ? "编辑服务商" : "新建服务商"}</h3>
            {editing && providerNames.has(editing.id) ? (
              <Button
                className={`provider-delete-button${confirmDelete ? " is-confirming" : ""}`}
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
              onChange={(event) => setForm({ ...form, name: event.target.value })}
            />
          </label>

          {renderProviderConnectionFields({ ...context, context })}

          <div className="provider-actions">
            <Button
              data-testid="provider-save-button"
              type="button"
              variant="primary"
              disabled={busy}
              onClick={() => void save()}
            >
              {busy ? <LoaderCircle className="spin" size={13} /> : <Check size={13} />}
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

          {renderProviderModels({ ...context, ModelGroup })}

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
  );
}
