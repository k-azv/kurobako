import { useCallback, useEffect, useRef, useState } from "react";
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
import { Chip } from "@/components/ui/chip";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { InputWell } from "@/components/ui/input-well";
import { cn } from "@/lib/utils";
import { api, type ProviderSummary } from "@/api/client";
import {
  providerDiscoveryMessage,
  providerPingMessage,
  type ProviderDiscoveryStatusLike,
  type ProviderPingStatusLike,
} from "@/lib/catalogLabels";
import { fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import { useLocale } from "@/lib/i18n";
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

type ProviderErrorFeedback =
  | { kind: "name-required" }
  | { kind: "confirm-same-account" }
  | { kind: "discover-save-first" }
  | { kind: "ping"; result: ProviderPingStatusLike; track: string }
  | { kind: "cause"; cause: unknown };

type ProviderNoticeFeedback =
  | { kind: "saved" }
  | { kind: "ping"; result: ProviderPingStatusLike; track: string }
  | { kind: "discovery"; result: ProviderDiscoveryStatusLike };

type ActiveMessages = ReturnType<typeof useLocale>["messages"];

function providerErrorText(feedback: ProviderErrorFeedback, messages: ActiveMessages): string {
  switch (feedback.kind) {
    case "name-required":
      return messages.providersValidationNameRequired();
    case "confirm-same-account":
      return messages.providersValidationConfirmSameAccount();
    case "discover-save-first":
      return messages.providersDiscoverSaveFirst();
    case "ping":
      return providerPingMessage(feedback.result, feedback.track);
    case "cause":
      return providerErrorMessage(feedback.cause);
  }
}

function providerNoticeText(feedback: ProviderNoticeFeedback, messages: ActiveMessages): string {
  switch (feedback.kind) {
    case "saved":
      return messages.providersSavedNotice();
    case "ping":
      return providerPingMessage(feedback.result, feedback.track);
    case "discovery":
      return providerDiscoveryMessage(feedback.result);
  }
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
  const { messages } = useLocale();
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
    <DialogContent
      className="flex! h-[min(680px,calc(100vh-48px))]! max-h-[calc(100vh-48px)]! w-[min(840px,calc(100vw-48px))]! flex-col overflow-hidden! p-[18px]! max-[780px]:h-[min(640px,calc(100vh-48px))]! max-[780px]:w-[calc(100vw-48px)]!"
      data-testid="provider-manager-dialog"
    >
      <header className="mb-4 flex flex-none items-start justify-between gap-4">
        <div className="min-w-0">
          <DialogTitle className="m-0 text-[17px] font-semibold tracking-[-0.01em] text-ink-primary">
            {messages.providersDialogTitle()}
          </DialogTitle>
          <p className="mt-[5px] mb-0 text-[13px] text-ink-muted">
            {messages.providersDialogDescription()}
          </p>
        </div>
        <Button
          className="size-[30px]! flex-none bg-interactive-rest! p-0! text-ink-secondary! hover:not-disabled:bg-interactive-active! hover:not-disabled:text-ink-primary!"
          type="button"
          variant="icon"
          size="sm"
          aria-label={messages.providersCloseAriaLabel()}
          data-testid="provider-close-button"
          title={messages.sharedActionClose()}
          disabled={busy}
          onClick={requestClose}
        >
          <XIcon size={15} />
        </Button>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-[214px_minmax(0,1fr)] gap-4 overflow-hidden max-[780px]:grid-cols-1 max-[780px]:grid-rows-[auto_minmax(0,1fr)]">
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
  const { messages } = useLocale();
  return (
    <aside
      className="flex min-h-0 min-w-0 flex-col gap-1.5 overflow-y-auto rounded-xl border border-border-subtle bg-input p-2 [scrollbar-gutter:stable] [scrollbar-width:thin] max-[780px]:max-h-[150px] [&>*]:shrink-0"
      style={{ scrollbarColor: "var(--border-strong) transparent" }}
      data-testid="provider-list"
      aria-label={messages.providersListAriaLabel()}
    >
      <div className="flex items-center justify-between gap-2 px-1 pt-1 pb-2 font-mono text-xs text-ink-muted">
        <span className="truncate">{messages.providersListConfiguredHeading()}</span>
        <Chip
          interactive
          size="sm"
          variant="status"
          className="h-[25px] flex-none gap-1 bg-interactive-hover px-[9px] font-sans text-xs font-normal text-ink-secondary ring-0 hover:not-disabled:bg-interactive-active hover:not-disabled:text-ink-primary"
          data-testid="provider-new-button"
          disabled={disabled}
          onClick={beginNew}
        >
          <Plus size={13} />
          {messages.providersNewButton()}
        </Chip>
      </div>
      {providers.length ? (
        providers.map((provider) => {
          const active = editing?.id === provider.id;
          const trackLabel =
            provider.track === "media"
              ? messages.providersTrackMedia()
              : protocolLabel(provider.protocol);
          const subtitle = `${trackLabel} · ${messages.providersModelCount(provider.models.length)}`;
          return (
            <button
              key={provider.id}
              className={cn(
                "grid min-w-0 cursor-pointer gap-[5px] rounded-md border border-transparent bg-transparent p-2.5 text-left text-ink-secondary transition-colors hover:not-disabled:bg-interactive-subtle hover:not-disabled:text-ink-primary disabled:cursor-not-allowed disabled:opacity-45",
                active && "border-border-subtle bg-interactive-hover text-ink-primary",
              )}
              data-testid={`provider-item-${provider.id}`}
              type="button"
              disabled={disabled}
              onClick={() => editProvider(provider)}
            >
              <span className="flex min-w-0 items-center gap-1.5 text-xs font-semibold">
                <span className="truncate" title={provider.name}>
                  {provider.name}
                </span>
                {provider.locked_by_tasks ? (
                  <span
                    className="inline-grid size-4 flex-none place-items-center rounded-full bg-status-failed-soft text-status-failed"
                    data-testid="provider-lock"
                    aria-label={messages.providersLockedAriaLabel()}
                  >
                    <Lock size={10} />
                  </span>
                ) : null}
              </span>
              <small className="truncate text-xs text-ink-muted" title={subtitle}>
                {subtitle}
              </small>
            </button>
          );
        })
      ) : (
        <p className="mx-1.5 my-3 text-[13px] leading-[1.55] text-ink-muted">
          {messages.providersEmptyList()}
        </p>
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
  const { messages } = useLocale();
  const { editing, form, setForm, busy, errorFeedback, noticeFeedback } = editor;
  const error = errorFeedback ? providerErrorText(errorFeedback, messages) : "";
  const notice = noticeFeedback ? providerNoticeText(noticeFeedback, messages) : "";
  return (
    <section
      className="flex min-h-0 min-w-0 flex-col gap-[13px] overflow-y-auto py-1 pr-0.5 pl-1 [scrollbar-gutter:stable] [scrollbar-width:thin] [&>*]:shrink-0"
      style={{ scrollbarColor: "var(--border-strong) transparent" }}
      data-testid="provider-editor"
    >
      <div className="flex min-h-[30px] items-center justify-between gap-3">
        <h3 className="m-0 min-w-0 truncate text-[13px] font-semibold text-ink-primary">
          {editing ? messages.providersEditHeading() : messages.providersCreateHeading()}
        </h3>
        {editing && editor.providers.some((provider) => provider.id === editing.id) ? (
          <Button
            className={cn(
              "flex-none border! border-status-failed-border! bg-status-failed-soft! text-status-failed! hover:not-disabled:border-status-failed-border! hover:not-disabled:bg-status-failed-soft-strong! hover:not-disabled:text-status-failed!",
              editor.confirmDelete &&
                "border-status-failed! bg-status-danger-strong! font-semibold! text-ink-on-strong! shadow-rim-subtle! hover:not-disabled:border-ink-on-strong! hover:not-disabled:bg-status-danger-strong-hover! hover:not-disabled:text-ink-on-strong!",
            )}
            data-confirming={editor.confirmDelete ? "true" : undefined}
            data-testid="provider-delete-button"
            type="button"
            variant="ghost"
            size="sm"
            disabled={editor.connectionLocked || busy}
            onClick={() => void editor.deleteProvider()}
          >
            <Trash2 size={12} />
            {editor.confirmDelete
              ? messages.providersConfirmDelete()
              : messages.sharedActionDelete()}
          </Button>
        ) : null}
      </div>

      {editor.lockRefreshing ? (
        <p
          className="m-0 text-[13px] text-ink-muted"
          data-testid="provider-lock-refreshing"
          role="status"
        >
          {messages.providersRefreshingStatus()}
        </p>
      ) : null}

      <label className="grid min-w-0 gap-[7px]">
        <span className="flex items-center gap-2 text-xs font-semibold text-ink-secondary">
          {messages.providersFieldName()}
        </span>
        <InputWell
          radius="md"
          className="h-[38px] border-transparent px-[11px] focus:border-border-emphasis focus:bg-input-hover"
          data-testid="provider-name-input"
          value={form.name}
          maxLength={120}
          placeholder={
            form.track === "media"
              ? messages.providersNamePlaceholderMedia()
              : messages.providersNamePlaceholderText()
          }
          disabled={busy}
          onChange={(event) => setForm({ ...form, name: event.target.value })}
        />
      </label>

      <ProviderConnectionFields
        form={form}
        locked={editor.locked}
        connectionLocked={editor.connectionLocked}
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

      <div className="flex flex-wrap gap-2">
        <Button
          className="min-w-[108px] flex-none"
          data-testid="provider-save-button"
          type="button"
          variant="primary"
          disabled={busy}
          onClick={() => void editor.save()}
        >
          {busy ? <LoaderCircle className="spin" size={13} /> : <Check size={13} />}
          {messages.sharedActionSave()}
        </Button>
        <Button
          className="flex-none"
          data-testid="provider-ping-button"
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => void editor.ping()}
        >
          <Wifi size={13} />
          {messages.providersTestConnection()}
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
          className="inline-flex cursor-pointer items-center gap-1 self-start border-0 bg-transparent p-0 text-left text-xs text-ink-muted hover:not-disabled:text-ink-secondary disabled:cursor-not-allowed disabled:opacity-45"
          data-testid="provider-edit-shortcut"
          type="button"
          disabled={busy}
          onClick={reloadSaved}
        >
          <Pencil size={11} />
          {messages.providersRevertSaved()}
        </button>
      ) : null}

      {error ? (
        <p
          className="m-0 text-[13px] leading-normal text-status-failed"
          data-testid="provider-feedback"
          role="alert"
        >
          {error}
        </p>
      ) : null}
      {notice ? (
        <p
          className="m-0 text-[13px] leading-normal text-status-done"
          data-testid="provider-feedback"
          role="status"
        >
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
  const { messages } = useLocale();
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onContinue()}>
      <DialogContent
        className="w-[min(400px,100%)]! rounded-xl! p-5!"
        data-testid="provider-dirty-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          onContinue();
        }}
      >
        <div className="flex items-start gap-3">
          <CircleAlert className="mt-0.5 flex-none text-status-failed" size={17} />
          <div className="min-w-0">
            <DialogTitle className="m-0 text-[15px] font-semibold text-ink-primary">
              {messages.providersDirtyTitle()}
            </DialogTitle>
            <DialogDescription className="mt-1.5 mb-0 text-xs leading-[1.55] text-ink-secondary">
              {messages.providersDirtyDescription()}
            </DialogDescription>
          </div>
        </div>
        <div className="mt-[18px] flex flex-wrap justify-end gap-2">
          <Button
            data-testid="provider-dirty-continue"
            type="button"
            autoFocus
            onClick={onContinue}
          >
            {messages.providersDirtyContinue()}
          </Button>
          <Button
            className="bg-status-danger-strong! text-ink-on-strong! hover:bg-status-danger-strong-hover! hover:text-ink-on-strong!"
            data-testid="provider-dirty-discard"
            type="button"
            variant="primary"
            onClick={onDiscard}
          >
            {messages.providersDirtyDiscard()}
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
  const [actionError, setActionError] = useState<ProviderErrorFeedback | null>(null);
  const [notice, setNotice] = useState<ProviderNoticeFeedback | null>(null);
  const [wasOpen, setWasOpen] = useState(open);
  const [reopenRefreshPending, setReopenRefreshPending] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    setReopenRefreshPending(open);
  }
  const editingIDRef = useRef<string | null>(null);
  editingIDRef.current = editing?.id ?? null;

  const providersQuery = useQuery({
    queryKey: queryKeys.providers.list(),
    queryFn: () => fetchWithTopicFreshness("providers", () => api.generation.listProviders()),
    enabled: open,
  });

  useEffect(() => {
    if (open && reopenRefreshPending && !providersQuery.isFetching) {
      setReopenRefreshPending(false);
    }
  }, [open, providersQuery.isFetching, reopenRefreshPending]);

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
  const lockRefreshing = Boolean(editing) && reopenRefreshPending && providersQuery.isFetching;
  const connectionLocked = locked || lockRefreshing;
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
      setActionError(null);
      setNotice(null);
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
      setActionError({ kind: "name-required" });
      return;
    }
    if (locked && keyChanged && !confirmSameAccount) {
      setActionError({ kind: "confirm-same-account" });
      return;
    }
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const mergedManualModels =
        form.track === "text"
          ? Array.from(new Set([...form.manualModels, manualModel.trim()].filter(Boolean)))
          : [];
      const common = {
        name: form.name.trim(),
        ...providerConnectionInput(form),
        manual_models: mergedManualModels,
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
      setNotice({ kind: "saved" });
      queryClient.setQueryData<ProviderSummary[]>(queryKeys.providers.list(), (current) => {
        if (!current) return current;
        const exists = current.some((entry) => entry.id === saved.id);
        return exists
          ? current.map((entry) => (entry.id === saved.id ? saved : entry))
          : [...current, saved];
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
    } catch (cause) {
      setActionError({ kind: "cause", cause });
    } finally {
      setBusy(false);
    }
  };

  const ping = async () => {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await api.generation.pingProviderInput({
        ...providerConnectionInput(form),
        provider_id: willReuseStoredKey && editing ? editing.id : "",
        api_key: willReuseStoredKey ? "" : apiKey.trim(),
        reuse_stored_api_key: willReuseStoredKey,
      });
      if (result.ok) {
        setNotice({ kind: "ping", result, track: form.track });
      } else {
        setActionError({ kind: "ping", result, track: form.track });
      }
    } catch (cause) {
      setActionError({ kind: "cause", cause });
    } finally {
      setBusy(false);
    }
  };

  const discoverModels = async () => {
    if (!editing || discoverDisabled) {
      setActionError({ kind: "discover-save-first" });
      return;
    }
    const targetID = editing.id;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await api.generation.discoverProviderModels(targetID);
      await queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
      const listState = queryClient.getQueryState<ProviderSummary[]>(queryKeys.providers.list());
      const latestList =
        listState && listState.status !== "error" && !listState.isInvalidated && listState.data
          ? listState.data
          : await queryClient.fetchQuery({
              queryKey: queryKeys.providers.list(),
              queryFn: () => api.generation.listProviders(),
            });
      const latest = latestList.find((value) => value.id === targetID);
      if (editingIDRef.current === targetID) {
        if (latest) setEditing(latest);
        setNotice({ kind: "discovery", result });
      }
    } catch (cause) {
      if (editingIDRef.current === targetID) {
        setActionError({ kind: "cause", cause });
      }
    } finally {
      setBusy(false);
    }
  };

  const deleteProvider = async () => {
    if (!editing || connectionLocked) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    const removedID = editing.id;
    setBusy(true);
    setActionError(null);
    try {
      await api.generation.deleteProvider(removedID);
      queryClient.setQueryData<ProviderSummary[]>(queryKeys.providers.list(), (current) =>
        current ? current.filter((item) => item.id !== removedID) : current,
      );
      selectProvider(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.providers.all });
    } catch (cause) {
      setActionError({ kind: "cause", cause });
    } finally {
      setBusy(false);
    }
  };

  const errorFeedback =
    actionError ??
    (providersQuery.isError ? ({ kind: "cause", cause: providersQuery.error } as const) : null);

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
    lockRefreshing,
    connectionLocked,
    dirty,
    keyChanged,
    discoverDisabled,
    reloadSaved,
    providers,
    editing,
    busy,
    errorFeedback,
    noticeFeedback: notice,
    beginNew: () => selectProvider(null),
    editProvider: selectProvider,
    save,
    ping,
    discoverModels,
    deleteProvider,
  };
}
