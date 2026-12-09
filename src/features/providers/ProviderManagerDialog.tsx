import { useCallback, useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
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
import { api, type ProviderSummary } from "@/api/client";
import { queryKeys } from "@/api/queries";
import { defaultTextProtocol, normalizeSiteID, presetID, protocolLabel } from "@/lib/presetCatalog";
import {
  ProviderConnectionFields,
  ProviderModels,
  emptyProviderForm,
  formFromProvider,
  normalizeBaseURL,
  providerErrorMessage,
  providerFormsEqual,
  type ProviderForm,
} from "./ProviderFormFields";

export interface ProviderSessionGuard {
  requestSessionChange: (discard: () => void) => void;
  requestClose: () => void;
}

interface ProviderManagerDialogProps {
  open: boolean;
  onClose: () => void;
  registerSessionGuard: (guard: ProviderSessionGuard) => () => void;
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
              {provider.track === "media" ? "媒体" : protocolLabel(provider.protocol)} ·{" "}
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
        editing={editing}
        apiKey={editor.apiKey}
        setApiKey={editor.setApiKey}
        setClearAPIKey={editor.setClearAPIKey}
        clearAPIKey={editor.clearAPIKey}
        keyChanged={editor.keyChanged}
        confirmSameAccount={editor.confirmSameAccount}
        setConfirmSameAccount={editor.setConfirmSameAccount}
      />

      <div className="provider-actions">
        <Button
          data-testid="provider-save-button"
          type="button"
          variant="primary"
          disabled={busy}
          onClick={() => void editor.save()}
        >
          {busy ? <LoaderCircle className="spin" size={13} /> : <Check size={13} />}
          保存
        </Button>
        <Button
          data-testid="provider-ping-button"
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => void editor.ping()}
        >
          <Wifi size={13} />
          测试连接
        </Button>
      </div>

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

function providerConnectionInput(form: ProviderForm) {
  const isPreset = form.presetID === presetID;
  let protocol = "";
  if (form.track === "text") {
    protocol = isPreset ? defaultTextProtocol : form.protocol;
  }
  return {
    track: form.track,
    preset_id: form.presetID,
    site_id: isPreset ? form.siteID : "",
    protocol,
    base_url: isPreset ? "" : form.baseURL.trim(),
  };
}

function useProviderEditor(open: boolean) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<ProviderSummary | null>(null);
  const [form, setForm] = useState<ProviderForm>(emptyProviderForm);
  const [baseline, setBaseline] = useState<ProviderForm>(emptyProviderForm);
  const [apiKey, setApiKey] = useState("");
  const [clearAPIKey, setClearAPIKey] = useState(false);
  const [manualModel, setManualModel] = useState("");
  const [confirmSameAccount, setConfirmSameAccount] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");

  const providersQuery = useQuery({
    queryKey: queryKeys.providers.list(),
    queryFn: () => api.generation.listProviders(),
    enabled: open,
  });

  const providers = providersQuery.data ?? [];
  const refetchProviders = providersQuery.refetch;

  // 目录刷新仅同步当前选中项的元数据（如锁状态与远端模型），不覆盖表单输入与脏状态基线
  useEffect(() => {
    setEditing((current) =>
      current ? (providers.find((value) => value.id === current.id) ?? current) : current,
    );
  }, [providers]);

  useEffect(() => {
    if (!open) return;
    const onFocus = () => {
      void refetchProviders();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
    };
  }, [open, refetchProviders]);

  useEffect(() => {
    setConfirmDelete(false);
  }, [form.baseURL, form.presetID, form.siteID, form.track, editing?.id]);

  const locked = Boolean(editing?.locked_by_tasks);
  const dirty =
    !providerFormsEqual(form, baseline) ||
    Boolean(apiKey.trim()) ||
    clearAPIKey ||
    Boolean(manualModel.trim());
  const willReuseStoredKey = Boolean(editing?.has_api_key) && !clearAPIKey && apiKey.trim() === "";
  const connectionDirty =
    !editing ||
    form.track !== editing.track ||
    form.presetID !== editing.preset_id ||
    form.siteID !== normalizeSiteID(editing.site_id) ||
    form.protocol !== editing.protocol ||
    normalizeBaseURL(form.baseURL) !== normalizeBaseURL(editing.base_url);
  const keyChanged = Boolean(editing) && (apiKey.trim() !== "" || clearAPIKey);
  const discoverDisabled = !editing || form.track !== "text" || connectionDirty;

  const loadDraft = useCallback((provider: ProviderSummary | null) => {
    const next = provider ? formFromProvider(provider) : emptyProviderForm;
    setForm(next);
    setBaseline(next);
    setApiKey("");
    setClearAPIKey(false);
    setConfirmSameAccount(false);
    setManualModel("");
    setConfirmDelete(false);
  }, []);

  const selectProvider = useCallback(
    (provider: ProviderSummary | null) => {
      setEditing(provider);
      loadDraft(provider);
      setActionError("");
      setNotice("");
    },
    [loadDraft],
  );

  const reloadSaved = useCallback(() => {
    loadDraft(editing);
  }, [editing, loadDraft]);

  const addManualModel = () => {
    const value = manualModel.trim();
    if (!value || form.manualModels.includes(value)) return;
    setForm({
      ...form,
      manualModels: [...form.manualModels, value],
    });
    setManualModel("");
  };

  const save = async () => {
    if (!form.name.trim()) {
      setActionError("请填写服务商名称");
      return;
    }
    if (locked && keyChanged && !confirmSameAccount) {
      setActionError("更换 API Key 前请确认仍属于同一账号");
      return;
    }
    setBusy(true);
    setActionError("");
    setNotice("");
    try {
      const common = {
        name: form.name.trim(),
        ...providerConnectionInput(form),
        manual_models: form.track === "text" ? form.manualModels : [],
      };
      const saved = editing
        ? await api.generation.updateProvider({
            ...common,
            id: editing.id,
            api_key: willReuseStoredKey ? "" : apiKey.trim(),
            keep_api_key: willReuseStoredKey,
            clear_api_key: clearAPIKey,
            confirm_same_account: confirmSameAccount,
          })
        : await api.generation.createProvider({
            ...common,
            api_key: apiKey.trim(),
          });
      setEditing(saved);
      loadDraft(saved);
      setNotice("服务商已保存");
      queryClient.setQueryData<ProviderSummary[]>(queryKeys.providers.list(), (current) => {
        if (!current) return [saved];
        const exists = current.some((entry) => entry.id === saved.id);
        return exists
          ? current.map((entry) => (entry.id === saved.id ? saved : entry))
          : [...current, saved];
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
    } catch (cause) {
      setActionError(providerErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const ping = async () => {
    setBusy(true);
    setActionError("");
    setNotice("");
    try {
      const result = await api.generation.pingProviderInput({
        ...providerConnectionInput(form),
        provider_id: willReuseStoredKey && editing ? editing.id : "",
        api_key: willReuseStoredKey ? "" : apiKey.trim(),
        reuse_stored_api_key: willReuseStoredKey,
      });
      if (result.ok) {
        setNotice(result.message || "连接成功");
      } else {
        setActionError(result.message || "连接失败");
      }
    } catch (cause) {
      setActionError(providerErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const discoverModels = async () => {
    if (!editing || discoverDisabled) {
      setActionError("请先保存连接配置后再拉取模型");
      return;
    }
    setBusy(true);
    setActionError("");
    setNotice("");
    try {
      const result = await api.generation.discoverProviderModels(editing.id);
      const latest = await api.generation.getProviderSummary(editing.id);
      setEditing(latest);
      queryClient.setQueryData<ProviderSummary[]>(queryKeys.providers.list(), (current) =>
        current ? current.map((value) => (value.id === latest.id ? latest : value)) : [latest],
      );
      setNotice(result.notice || `已拉取 ${result.discovered_models.length} 个模型`);
    } catch (cause) {
      setActionError(providerErrorMessage(cause));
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
    setActionError("");
    try {
      await api.generation.deleteProvider(editing.id);
      selectProvider(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
    } catch (cause) {
      setActionError(providerErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const error =
    actionError || (providersQuery.isError ? providerErrorMessage(providersQuery.error) : "");

  return {
    form,
    setForm,
    apiKey,
    setApiKey,
    clearAPIKey,
    setClearAPIKey,
    confirmSameAccount,
    setConfirmSameAccount,
    confirmDelete,
    manualModel,
    setManualModel,
    addManualModel,
    locked,
    dirty,
    keyChanged,
    discoverDisabled,
    reloadSaved,
    providers,
    editing,
    busy,
    error,
    notice,
    beginNew: () => selectProvider(null),
    editProvider: selectProvider,
    save,
    ping,
    discoverModels,
    deleteProvider,
  };
}
