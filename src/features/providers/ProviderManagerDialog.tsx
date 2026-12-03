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
import { ProviderConnectionFields } from "./providerConnectionFields";
import { ProviderModels } from "./providerModelFields";

import { useProviderEditor } from "./useProviderEditor";

interface ProviderListProps {
  beginNew: () => void;
  providers: ProviderSummary[];
  editing: ProviderSummary | null;
  editProvider: (provider: ProviderSummary) => void;
}

function ProviderList({ beginNew, providers, editing, editProvider }: ProviderListProps) {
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

export function ProviderManagerDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): React.JSX.Element {
  const editor = useProviderEditor(open);
  const { editing, form, setForm, busy, error, notice } = editor;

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
        <ProviderList
          beginNew={editor.beginNew}
          providers={editor.providers}
          editing={editing}
          editProvider={editor.editProvider}
        />

        <section className="provider-editor">
          <div className="provider-editor-heading">
            <h3>{editing ? "编辑服务商" : "新建服务商"}</h3>
            {editing && editor.providers.some((provider) => provider.id === editing.id) ? (
              <Button
                className={`provider-delete-button${editor.confirmDelete ? " is-confirming" : ""}`}
                data-testid="provider-delete-button"
                type="button"
                variant="ghost"
                size="sm"
                disabled={editor.locked || busy}
                onClick={() => void editor.deleteProvider()}
              >
                <Trash2 size={12} />
                {editor.confirmDelete ? "确认删除" : "删除"}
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

          <ProviderConnectionFields
            form={form}
            locked={editor.locked}
            setForm={setForm}
            effectiveBaseURL={editor.effectiveBaseURL}
            editing={editing}
            apiKey={editor.apiKey}
            setApiKey={editor.setApiKey}
            setClearAPIKey={editor.setClearAPIKey}
            clearAPIKey={editor.clearAPIKey}
            keyChanged={editor.keyChanged}
            confirmSameAccount={editor.confirmSameAccount}
            setConfirmSameAccount={editor.setConfirmSameAccount}
          />

          <ProviderConnectionActions busy={busy} save={editor.save} ping={editor.ping} />

          <ProviderModels
            form={form}
            busy={busy}
            discoverDisabled={editor.discoverDisabled}
            discoverModels={editor.discoverModels}
            manualModel={editor.manualModel}
            setManualModel={editor.setManualModel}
            addManualModel={editor.addManualModel}
            setForm={setForm}
            editing={editing}
          />

          {editing ? (
            <button
              className="provider-edit-shortcut"
              type="button"
              onClick={() => editor.editProvider(editing)}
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

function ProviderConnectionActions({
  busy,
  save,
  ping,
}: {
  busy: boolean;
  save: () => Promise<void>;
  ping: () => Promise<void>;
}) {
  return (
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
  );
}
