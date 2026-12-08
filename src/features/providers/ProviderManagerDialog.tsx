import { useCallback, useEffect, useState } from "react";
import {
  Check,
  CircleAlert,
  LoaderCircle,
  Lock,
  Pencil,
  Plus,
  Trash2,
  Wifi,
  XIcon,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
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
  disabled: boolean;
}

function ProviderList({ beginNew, providers, editing, editProvider, disabled }: ProviderListProps) {
  return (
    <aside className="provider-list" aria-label="服务商列表">
      <div className="provider-list-heading">
        <span>已配置</span>
        <button
          className="provider-add-button"
          data-testid="provider-new-button"
          type="button"
          disabled={disabled}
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
            disabled={disabled}
            onClick={() => editProvider(provider)}
          >
            <span className="provider-list-name">
              {provider.name}
              {provider.locked_by_tasks ? (
                <span className="provider-lock" aria-label="有进行中的生成任务">
                  <Lock size={10} />
                </span>
              ) : null}
            </span>
            <small>
              {provider.track === "media" ? "媒体预设" : protocolLabel(provider.protocol)} ·{" "}
              {provider.models.length} 个模型
            </small>
          </button>
        ))
      ) : (
        <p className="provider-empty">暂无服务商</p>
      )}
    </aside>
  );
}

export interface ProviderSessionGuard {
  requestSessionChange: (discard: () => void) => void;
  requestClose: () => void;
}

interface ProviderManagerDialogProps {
  open: boolean;
  onClose: () => void;
  registerSessionGuard: (guard: ProviderSessionGuard) => () => void;
}

type ProviderEditorState = ReturnType<typeof useProviderEditor>;

function ProviderEditorPanel({
  editor,
  reloadSaved,
}: {
  editor: ProviderEditorState;
  reloadSaved: () => void;
}) {
  const { editing, form, setForm, busy, error, notice } = editor;
  return (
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
          placeholder={form.track === "media" ? "例如 MiniMax 媒体账号" : "例如 OpenAI 主账号"}
          disabled={busy}
          onChange={(event) => setForm({ ...form, name: event.target.value })}
        />
      </label>

      <ProviderConnectionFields
        form={form}
        locked={editor.locked}
        busy={busy}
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
          data-testid="provider-edit-shortcut"
          type="button"
          disabled={busy}
          onClick={reloadSaved}
        >
          <Pencil size={11} />
          还原已保存配置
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
  );
}

function ProviderDirtyDialog({
  open,
  onContinue,
  onDiscard,
}: {
  open: boolean;
  onContinue: () => void;
  onDiscard: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onContinue()}>
      <DialogContent
        className="provider-dirty-dialog"
        data-testid="provider-dirty-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          onContinue();
        }}
      >
        <div className="provider-dirty-heading">
          <CircleAlert size={17} />
          <div>
            <DialogTitle>放弃未保存的修改？</DialogTitle>
            <DialogDescription>当前未保存的配置和 API Key 将被丢弃</DialogDescription>
          </div>
        </div>
        <div className="provider-dirty-actions">
          <Button
            data-testid="provider-dirty-continue"
            type="button"
            autoFocus
            onClick={onContinue}
          >
            继续编辑
          </Button>
          <Button
            className="provider-dirty-discard"
            data-testid="provider-dirty-discard"
            type="button"
            variant="primary"
            onClick={onDiscard}
          >
            放弃修改
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ProviderManagerDialog({
  open,
  onClose,
  registerSessionGuard,
}: ProviderManagerDialogProps): React.JSX.Element {
  const editor = useProviderEditor(open);
  const { editing, busy } = editor;
  const [pendingDiscard, setPendingDiscard] = useState<(() => void) | null>(null);

  const requestSessionChange = useCallback(
    (discard: () => void) => {
      if (busy) return;
      if (!editor.dirty) {
        discard();
        return;
      }
      setPendingDiscard(() => discard);
    },
    [busy, editor.dirty],
  );

  const requestClose = useCallback(() => {
    if (busy) return;
    if (!editor.dirty) {
      onClose();
      return;
    }
    setPendingDiscard(() => () => {
      editor.reloadSaved();
      onClose();
    });
  }, [busy, editor.dirty, editor.reloadSaved, onClose]);

  useEffect(
    () => registerSessionGuard({ requestSessionChange, requestClose }),
    [registerSessionGuard, requestClose, requestSessionChange],
  );

  const selectProvider = (provider: ProviderSummary) =>
    requestSessionChange(() => editor.editProvider(provider));
  const beginNew = () => requestSessionChange(editor.beginNew);
  const reloadSaved = () => requestSessionChange(editor.reloadSaved);
  const discardPending = () => {
    const discard = pendingDiscard;
    setPendingDiscard(null);
    discard?.();
  };

  return (
    <DialogContent className="provider-manager-dialog" data-testid="provider-manager-dialog">
      <header className="provider-manager-header">
        <div>
          <DialogTitle>服务商</DialogTitle>
          <p>配置服务商连接、API Key 与可用模型</p>
        </div>
        <button
          className="provider-icon-button"
          type="button"
          aria-label="关闭服务商管理"
          data-testid="provider-close-button"
          title="关闭"
          disabled={busy}
          onClick={requestClose}
        >
          <XIcon size={15} />
        </button>
      </header>

      <div className="provider-manager-layout">
        <ProviderList
          beginNew={beginNew}
          providers={editor.providers}
          editing={editing}
          editProvider={selectProvider}
          disabled={busy}
        />
        <ProviderEditorPanel editor={editor} reloadSaved={reloadSaved} />
      </div>

      <ProviderDirtyDialog
        open={pendingDiscard !== null}
        onContinue={() => setPendingDiscard(null)}
        onDiscard={discardPending}
      />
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
