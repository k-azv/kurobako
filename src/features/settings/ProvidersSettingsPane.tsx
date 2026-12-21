import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  CircleAlert,
  Copy,
  LoaderCircle,
  Lock,
  Plus,
  Server,
  XIcon,
} from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { api, formatApiError } from "@/api/client";
import type {
  PresetInfo,
  ProviderConfigBackupFile,
  ProviderConfigFileTarget,
  ProvidersState,
} from "@/api/client";
import { fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { ProviderDetailForm } from "./ProviderDetailForm";
import { ProviderPickerView } from "./ProviderPickerView";
import { ProviderProtectionBanner } from "./ProviderProtectionBanner";
import { useRegisterSettingsLeaveGuard } from "@/components/shared/settingsModalContext";
import {
  applyRefreshedTextModel,
  buildCreateProviderInput,
  buildUpdateProviderInput,
  cloneDraft,
  deleteDraftModel,
  draftFromProvider,
  effectiveDraftBaseURL,
  isDraftDirty,
  mergeDraftTextAfterRefresh,
  newCustomDraft,
  newPresetDraft,
  safeHostLabel,
  toggleDraftModel,
  upsertDraftModel,
  type ProviderDraft,
  type ProviderDraftModel,
} from "./providerDraft";
import { copyText } from "./settingsShared";

export interface ProvidersSettingsPaneProps {
  targetProviderId: string | null;
  headerTitle?: string;
  closeButton?: ReactNode;
}

interface DirtyPrompt {
  proceed: () => void;
}

const COPIED_RESET_DELAY_MS = 2000;

export function ProvidersSettingsPane({
  targetProviderId,
  headerTitle,
  closeButton,
}: ProvidersSettingsPaneProps): JSX.Element {
  const { messages } = useLocale();
  const queryClient = useQueryClient();
  const registerLeaveGuard = useRegisterSettingsLeaveGuard();
  const catalogQuery = useQuery({
    queryKey: queryKeys.providers.catalog(),
    queryFn: () => api.generation.getRegistryCatalog(),
  });
  const stateQuery = useQuery({
    queryKey: queryKeys.providers.state(),
    queryFn: () => fetchWithTopicFreshness("providers", () => api.generation.getProvidersState()),
  });
  const catalog = catalogQuery.data;
  const providersState = stateQuery.data;
  const providers = providersState?.providers ?? [];
  const protectedMode = providersState?.status === "read_only_protected";
  const protection = providersState?.protection;

  const [activeDraft, setActiveDraft] = useState<ProviderDraft | null>(null);
  const [baseline, setBaseline] = useState<ProviderDraft | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pendingGuard, setPendingGuard] = useState<DirtyPrompt | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [resetBackups, setResetBackups] = useState<ProviderConfigBackupFile[] | null>(null);
  const [copiedBackupIndex, setCopiedBackupIndex] = useState<number | null>(null);
  const initializedRef = useRef(false);
  const lastTargetRef = useRef<string | null>(targetProviderId);
  const dirtyRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const copiedBackupTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedBackupTimerRef.current !== null) {
        window.clearTimeout(copiedBackupTimerRef.current);
      }
    };
  }, []);

  let dirty = false;
  if (activeDraft) {
    if (activeDraft.isNew) dirty = true;
    else if (baseline) dirty = isDraftDirty(baseline, activeDraft);
  }
  dirtyRef.current = dirty;

  const selectSaved = useCallback((draft: ProviderDraft) => {
    setActiveDraft(draft);
    setBaseline(cloneDraft(draft));
  }, []);

  useEffect(() => {
    if (!providersState) return;
    if (protectedMode) {
      if (!initializedRef.current) initializedRef.current = true;
      return;
    }
    const target = targetProviderId ?? null;
    if (!initializedRef.current || target !== lastTargetRef.current) {
      initializedRef.current = true;
      lastTargetRef.current = target;
      const chosen =
        (target ? providers.find((provider) => provider.id === target) : undefined) ?? providers[0];
      if (chosen) {
        selectSaved(draftFromProvider(chosen));
      } else {
        setActiveDraft(null);
        setBaseline(null);
      }
      setPickerOpen(false);
      setFormError(null);
    }
  }, [providersState, providers, protectedMode, targetProviderId, selectSaved]);

  useEffect(() => {
    if (!protectedMode) return;
    setActiveDraft(null);
    setBaseline(null);
    setPickerOpen(false);
    setPendingGuard(null);
    setDeleteConfirmOpen(false);
    setFormError(null);
  }, [protectedMode]);

  useEffect(() => {
    if (!activeDraft || activeDraft.isNew || !activeDraft.id || protectedMode) return;
    const summary = providers.find((provider) => provider.id === activeDraft.id);
    if (!summary) return;
    const seq = refreshSeqRef.current + 1;
    refreshSeqRef.current = seq;
    const savedDraft = draftFromProvider(summary);
    if (!baseline || !isDraftDirty(baseline, activeDraft)) {
      setActiveDraft(savedDraft);
      setBaseline(cloneDraft(savedDraft));
      return;
    }
    setBaseline(cloneDraft(savedDraft));
    const { draft: mergedDraft, requests } = mergeDraftTextAfterRefresh(activeDraft, savedDraft);
    if (mergedDraft !== activeDraft) setActiveDraft(mergedDraft);
    const providerID = activeDraft.id;
    for (const request of requests) {
      void api.generation
        .resolveTextModel({
          model_id: request.modelID,
          provider_id: providerID,
          text: {
            ...(request.sameAs ? { same_as: request.sameAs } : {}),
            ...(request.overrides ? { overrides: request.overrides } : {}),
          },
        })
        .then((resolution) => {
          if (refreshSeqRef.current !== seq) return;
          setActiveDraft((current) => {
            if (!current || current.id !== providerID) return current;
            return applyRefreshedTextModel(current, request, resolution.text);
          });
        })
        .catch(() => {});
    }
  }, [providers, protectedMode]);

  useEffect(
    () =>
      registerLeaveGuard({
        guardLeave: (proceed) => {
          if (!dirtyRef.current) {
            proceed();
            return;
          }
          setPendingGuard({ proceed });
        },
      }),
    [registerLeaveGuard],
  );

  const discardActiveDraft = useCallback(() => {
    if (!activeDraft) return;
    if (activeDraft.isNew) {
      setActiveDraft(null);
      setBaseline(null);
    } else if (baseline) {
      setActiveDraft(cloneDraft(baseline));
    }
    setFormError(null);
  }, [activeDraft, baseline]);

  const guardAction = (proceed: () => void): void => {
    if (!dirtyRef.current) {
      proceed();
      return;
    }
    setPendingGuard({ proceed });
  };

  const confirmDiscard = (): void => {
    const proceed = pendingGuard?.proceed;
    setPendingGuard(null);
    discardActiveDraft();
    proceed?.();
  };

  const openPicker = (): void => {
    guardAction(() => {
      setPickerOpen(true);
      setFormError(null);
    });
  };

  const selectProviderRow = (providerID: string): void => {
    guardAction(() => {
      const summary = providers.find((provider) => provider.id === providerID);
      if (!summary) return;
      selectSaved(draftFromProvider(summary));
      setPickerOpen(false);
      setDeleteConfirmOpen(false);
      setFormError(null);
    });
  };

  const openNewPreset = (preset: PresetInfo): void => {
    setActiveDraft(newPresetDraft(preset));
    setBaseline(null);
    setPickerOpen(false);
    setFormError(null);
    setDeleteConfirmOpen(false);
  };

  const openNewCustom = (name: string): void => {
    setActiveDraft(newCustomDraft(name.trim() || messages.providersPickerCustomButton()));
    setBaseline(null);
    setPickerOpen(false);
    setFormError(null);
    setDeleteConfirmOpen(false);
  };

  const updateDraft = (next: ProviderDraft): void => {
    setActiveDraft(next);
    setFormError(null);
  };

  const toggleModel = (modelID: string, enabled: boolean): void => {
    if (!activeDraft) return;
    setActiveDraft(toggleDraftModel(activeDraft, modelID, enabled));
    setFormError(null);
  };

  const upsertModel = (model: ProviderDraftModel): void => {
    if (!activeDraft) return;
    setActiveDraft(upsertDraftModel(activeDraft, model));
    setFormError(null);
  };

  const deleteModel = (modelID: string): void => {
    if (!activeDraft) return;
    setActiveDraft(deleteDraftModel(activeDraft, catalog, modelID));
    setFormError(null);
  };

  const revertDraft = (): void => {
    if (!baseline) return;
    setActiveDraft(cloneDraft(baseline));
    setFormError(null);
  };

  const saveDraft = async (): Promise<void> => {
    if (!activeDraft || busy) return;
    if (!activeDraft.name.trim()) {
      setFormError(messages.providersValidationNameRequired());
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const saved = activeDraft.isNew
        ? await api.generation.createProvider(buildCreateProviderInput(activeDraft))
        : await api.generation.updateProvider(buildUpdateProviderInput(activeDraft));
      queryClient.setQueryData<ProvidersState>(queryKeys.providers.state(), (current) => {
        if (!current) return { status: "ready", providers: [saved] };
        const exists = current.providers.some((provider) => provider.id === saved.id);
        return {
          ...current,
          providers: exists
            ? current.providers.map((provider) => (provider.id === saved.id ? saved : provider))
            : [...current.providers, saved],
        };
      });
      selectSaved(draftFromProvider(saved));
      setPickerOpen(false);
    } catch (cause) {
      setFormError(formatApiError(cause, "provider"));
    } finally {
      setBusy(false);
    }
  };

  const deleteProvider = async (): Promise<void> => {
    if (!activeDraft?.id || busy) return;
    const targetID = activeDraft.id;
    setBusy(true);
    setFormError(null);
    try {
      await api.generation.deleteProvider(targetID);
      const remaining = providers.filter((provider) => provider.id !== targetID);
      queryClient.setQueryData<ProvidersState>(queryKeys.providers.state(), (current) =>
        current
          ? {
              ...current,
              providers: current.providers.filter((provider) => provider.id !== targetID),
            }
          : current,
      );
      const nextProvider = remaining[0];
      if (nextProvider) {
        selectSaved(draftFromProvider(nextProvider));
      } else {
        setActiveDraft(null);
        setBaseline(null);
      }
      setDeleteConfirmOpen(false);
    } catch (cause) {
      setDeleteConfirmOpen(false);
      setFormError(formatApiError(cause, "provider"));
    } finally {
      setBusy(false);
    }
  };

  const reloadProviders = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setBannerError(null);
    try {
      const next = await api.generation.reloadProviders();
      queryClient.setQueryData(queryKeys.providers.state(), next);
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      if (next.status !== "read_only_protected") {
        setResetBackups(null);
        const nextProvider = next.providers[0];
        if (nextProvider) {
          selectSaved(draftFromProvider(nextProvider));
        } else {
          setActiveDraft(null);
          setBaseline(null);
        }
      }
    } catch (cause) {
      setBannerError(formatApiError(cause, "provider"));
    } finally {
      setBusy(false);
    }
  };

  const openConfigFile = async (target: ProviderConfigFileTarget): Promise<void> => {
    setBannerError(null);
    try {
      await api.generation.openProviderConfigFile(target);
    } catch (cause) {
      setBannerError(formatApiError(cause, "provider"));
    }
  };

  const resetProvidersConfig = async (): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setBannerError(null);
    try {
      const result = await api.generation.resetProvidersConfig();
      queryClient.setQueryData(queryKeys.providers.state(), result.state);
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all });
      setResetBackups(result.backups);
      setActiveDraft(null);
      setBaseline(null);
      setPickerOpen(false);
      return true;
    } catch (cause) {
      setBannerError(formatApiError(cause, "provider"));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const copyResetBackup = (path: string, index: number): void => {
    void copyText(path).then((ok) => {
      if (!ok || !mountedRef.current) return;
      setCopiedBackupIndex(index);
      if (copiedBackupTimerRef.current !== null) {
        window.clearTimeout(copiedBackupTimerRef.current);
      }
      copiedBackupTimerRef.current = window.setTimeout(() => {
        copiedBackupTimerRef.current = null;
        setCopiedBackupIndex(null);
      }, COPIED_RESET_DELAY_MS);
    });
  };

  const liveSummary = activeDraft?.id
    ? providers.find((provider) => provider.id === activeDraft.id)
    : undefined;
  const activeTaskCount = liveSummary?.active_task_count ?? activeDraft?.activeTaskCount ?? 0;

  const railRows: Array<{
    key: string;
    draft: ProviderDraft;
    active: boolean;
    dirtyRow: boolean;
    activeTasks: number;
    enabledCount: number;
    host: string;
    isNew: boolean;
  }> = providers.map((provider) => {
    const isActive = activeDraft?.id === provider.id;
    const rowDraft = isActive && activeDraft ? activeDraft : draftFromProvider(provider);
    return {
      key: provider.id,
      draft: rowDraft,
      active: isActive && !pickerOpen,
      dirtyRow: isActive && dirty,
      activeTasks: provider.active_task_count,
      enabledCount: rowDraft.models.filter((model) => model.enabled).length,
      host: safeHostLabel(
        rowDraft.baseURL || provider.effective_base_url || effectiveDraftBaseURL(rowDraft, catalog),
      ),
      isNew: false,
    };
  });
  if (activeDraft?.isNew) {
    railRows.push({
      key: activeDraft.key,
      draft: activeDraft,
      active: !pickerOpen,
      dirtyRow: true,
      activeTasks: 0,
      enabledCount: activeDraft.models.filter((model) => model.enabled).length,
      host: safeHostLabel(effectiveDraftBaseURL(activeDraft, catalog)),
      isNew: true,
    });
  }

  const stateError = stateQuery.isError ? formatApiError(stateQuery.error, "provider") : null;
  const isInitialLoading = stateQuery.isPending && !providersState;
  const isInitialError = stateQuery.isError && !providersState;
  const hideRail =
    protectedMode || (railRows.length === 0 && (pickerOpen || isInitialLoading || isInitialError));

  let rightPaneKey = "empty";
  if (pickerOpen) rightPaneKey = "picker";
  else if (protectedMode) rightPaneKey = "protected";
  else if (activeDraft) rightPaneKey = activeDraft.key;

  let rightPane: JSX.Element;
  if (pickerOpen) {
    rightPane = (
      <ProviderPickerView
        presets={catalog?.presets ?? []}
        busy={busy}
        onBack={() => setPickerOpen(false)}
        onPickPreset={openNewPreset}
        onPickCustom={openNewCustom}
      />
    );
  } else if (protectedMode) {
    rightPane = (
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto px-[22px] py-5"
        data-testid="providers-protection-details"
      >
        <div className="flex max-w-[760px] flex-col">
          <span className="pb-2.5 text-xs font-medium text-ink-secondary">
            {messages.providersProtectionDetailsHint()}
          </span>
          <div className="divide-y divide-border-subtle border-y border-border-subtle">
            {(protection?.files ?? []).map((file) => (
              <div
                key={file.file_id}
                className="flex flex-col gap-1 py-3"
                data-testid={`providers-protection-file-${file.target}`}
              >
                <span className="font-mono text-[11px] break-all text-ink-primary select-text">
                  {file.path}
                </span>
                {file.parse_error ? (
                  <span className="text-[11px] leading-normal text-ink-secondary select-text">
                    {file.parse_error}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  } else if (activeDraft) {
    rightPane = (
      <ProviderDetailForm
        key={activeDraft.key}
        draft={activeDraft}
        catalog={catalog}
        activeTaskCount={activeTaskCount}
        busy={busy}
        dirty={dirty}
        error={formError}
        onChange={updateDraft}
        onToggleModel={toggleModel}
        onUpsertModel={upsertModel}
        onDeleteModel={deleteModel}
        onSave={() => void saveDraft()}
        onRevert={revertDraft}
        onDelete={() => setDeleteConfirmOpen(true)}
      />
    );
  } else if (isInitialLoading) {
    rightPane = (
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center text-ink-muted"
        data-testid="providers-loading-state"
        role="status"
      >
        <LoaderCircle className="spin" size={20} aria-hidden="true" />
        <span className="text-[13px]">{messages.sharedStateLoading()}</span>
      </div>
    );
  } else if (isInitialError && stateError) {
    rightPane = (
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
        data-testid="providers-error-state"
        role="alert"
      >
        <CircleAlert size={22} className="text-status-failed" aria-hidden="true" />
        <span className="max-w-[420px] text-[13px] leading-normal text-status-failed">
          {stateError}
        </span>
        <Button
          data-testid="providers-retry-button"
          type="button"
          size="sm"
          variant="secondary"
          disabled={stateQuery.isFetching}
          onClick={() => void stateQuery.refetch()}
        >
          {stateQuery.isFetching ? (
            <LoaderCircle className="spin" size={13} aria-hidden="true" />
          ) : null}
          {messages.sharedActionRetry()}
        </Button>
      </div>
    );
  } else {
    rightPane = (
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
        data-testid="providers-empty-state"
      >
        <Server size={22} className="text-ink-muted" aria-hidden="true" />
        <span className="text-[13px] text-ink-muted">{messages.providersEmptyList()}</span>
        <Button
          data-testid="providers-empty-add-button"
          type="button"
          size="sm"
          variant="primary"
          disabled={busy}
          onClick={openPicker}
        >
          <Plus size={13} aria-hidden="true" />
          {messages.providersAddButton()}
        </Button>
      </div>
    );
  }

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      data-testid="settings-providers-pane"
      data-target-provider-id={targetProviderId ?? ""}
    >
      {protectedMode && closeButton ? (
        <header className="flex h-14 flex-none items-center justify-between gap-3 border-b border-border-subtle pr-[18px] pl-[22px]">
          <span className="m-0 truncate text-[15px] font-semibold text-ink-primary">
            {headerTitle ?? messages.settingsNavProviders()}
          </span>
          {closeButton}
        </header>
      ) : null}
      {!protectedMode && closeButton ? (
        <div className="absolute top-[14px] right-[18px] z-10">{closeButton}</div>
      ) : null}

      {protectedMode && protection ? (
        <ProviderProtectionBanner
          protection={protection}
          busy={busy}
          error={bannerError}
          onReload={() => void reloadProviders()}
          onOpenConfig={(target) => void openConfigFile(target)}
          onReset={resetProvidersConfig}
        />
      ) : null}

      {stateError && !isInitialError ? (
        <div
          className="flex flex-none items-center justify-between gap-3 border-b border-status-failed-border bg-status-failed-soft py-2 pr-[56px] pl-[18px] text-xs text-status-failed"
          data-testid="providers-state-error"
          role="alert"
        >
          <span className="min-w-0 break-words">{stateError}</span>
          <Button
            data-testid="providers-state-retry-button"
            type="button"
            size="xs"
            variant="ghost"
            disabled={stateQuery.isFetching}
            onClick={() => void stateQuery.refetch()}
          >
            {messages.sharedActionRetry()}
          </Button>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        {!hideRail ? (
          <aside className="flex w-[220px] flex-none flex-col border-r border-border-subtle bg-base max-[880px]:w-[192px]">
            <div
              className={cn(
                "flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2 pb-4",
                railRows.length > 6 && "scroll-fade-bottom",
              )}
              data-testid="providers-rail-list"
              role="list"
              aria-label={messages.providersListAriaLabel()}
            >
              {railRows.map((row) => (
                <div key={row.key} role="listitem">
                  <button
                    className={cn(
                      "flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm border border-transparent bg-transparent px-2.5 py-2.5 text-left text-ink-secondary transition-[background-color,border-color,color,transform] duration-150 ease-optical hover:bg-interactive-subtle hover:text-ink-primary active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-45",
                      row.active && "border-border-subtle bg-well text-ink-primary",
                    )}
                    data-testid={`provider-row-${row.key}`}
                    data-dirty={row.dirtyRow ? "true" : undefined}
                    type="button"
                    aria-current={row.active ? "true" : undefined}
                    disabled={busy || protectedMode}
                    onClick={() => {
                      if (row.isNew) {
                        if (pickerOpen) {
                          setPickerOpen(false);
                          setFormError(null);
                        }
                        return;
                      }
                      if (activeDraft?.id === row.key && !pickerOpen) return;
                      selectProviderRow(row.key);
                    }}
                  >
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={cn(
                            "truncate text-[13px] font-medium text-ink-primary",
                            row.active && "font-semibold",
                          )}
                        >
                          {row.draft.name.trim() || messages.providersPickerCustomButton()}
                        </span>
                        {row.dirtyRow ? (
                          <>
                            <span
                              className="size-[6px] flex-none rounded-full bg-ink-primary"
                              data-testid="provider-dirty-dot"
                              aria-hidden="true"
                            />
                            <span className="sr-only">
                              {messages.providersUnsavedChangesHint()}
                            </span>
                          </>
                        ) : null}
                      </span>
                      {row.host ? (
                        <span className="truncate font-mono text-[11px] font-medium text-ink-muted">
                          {row.host}
                        </span>
                      ) : null}
                    </span>
                    <span className="flex flex-none items-center gap-1.5">
                      {row.activeTasks > 0 ? (
                        <Lock
                          className="flex-none text-status-warning"
                          size={12}
                          data-testid="provider-task-lock"
                          aria-label={messages.providersLockedAriaLabel()}
                          title={messages.providersLockedAriaLabel()}
                        />
                      ) : null}
                      <span
                        className="rounded-xs bg-interactive-subtle px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-ink-secondary"
                        title={messages.providersModelCount(row.enabledCount)}
                        aria-label={messages.providersModelCount(row.enabledCount)}
                      >
                        {row.enabledCount}
                      </span>
                    </span>
                  </button>
                </div>
              ))}
            </div>
            <div className="flex-none border-t border-border-subtle p-2.5">
              <Button
                className="w-full"
                data-testid="providers-add-button"
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy || protectedMode}
                onClick={openPicker}
              >
                <Plus size={13} aria-hidden="true" />
                {messages.providersAddButton()}
              </Button>
            </div>
          </aside>
        ) : null}

        <div
          key={rightPaneKey}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col transition-[opacity,transform] duration-150 ease-optical motion-reduce:transition-none starting:translate-y-1 starting:opacity-0"
        >
          {rightPane}
          {resetBackups !== null ? (
            <div
              className="absolute right-4 bottom-5 z-80 flex w-[min(460px,calc(100%-32px))] items-start gap-2.5 rounded-md border border-border-strong bg-elevated px-3.5 py-3 shadow-hud-pill"
              data-testid="providers-reset-toast"
              role="status"
            >
              <span className="mt-0.5 grid size-5 flex-none place-items-center rounded-full bg-status-done-soft text-status-done">
                <Check size={12} aria-hidden="true" />
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <span className="text-[13px] font-semibold text-ink-primary">
                  {messages.providersResetSuccessToast()}
                </span>
                {resetBackups.map((backup, index) => (
                  <div key={backup.path} className="flex items-center justify-between gap-2">
                    <span
                      className="min-w-0 flex-1 font-mono text-[11px] break-all text-ink-secondary select-text"
                      data-testid={`providers-reset-toast-path-${index}`}
                    >
                      {backup.path}
                    </span>
                    <Button
                      className="size-6! flex-none p-0!"
                      data-testid={`providers-reset-toast-copy-${index}`}
                      type="button"
                      variant="icon"
                      size="sm"
                      aria-label={messages.libraryActionCopy()}
                      title={messages.libraryActionCopy()}
                      onClick={() => copyResetBackup(backup.path, index)}
                    >
                      {copiedBackupIndex === index ? (
                        <Check size={12} aria-hidden="true" />
                      ) : (
                        <Copy size={12} aria-hidden="true" />
                      )}
                    </Button>
                  </div>
                ))}
              </div>
              <Button
                className="size-6! flex-none bg-transparent! p-0! text-ink-muted! hover:not-disabled:bg-interactive-active! hover:not-disabled:text-ink-primary!"
                data-testid="providers-reset-toast-dismiss"
                type="button"
                variant="icon"
                size="sm"
                aria-label={messages.sharedActionClose()}
                title={messages.sharedActionClose()}
                onClick={() => setResetBackups(null)}
              >
                <XIcon size={13} aria-hidden="true" />
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      <Dialog open={pendingGuard !== null} onOpenChange={(next) => !next && setPendingGuard(null)}>
        <DialogContent
          size="compact"
          data-testid="providers-dirty-dialog"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            setPendingGuard(null);
          }}
        >
          <div className="flex items-start gap-3">
            <CircleAlert
              className="mt-0.5 flex-none text-status-failed"
              size={17}
              aria-hidden="true"
            />
            <div className="min-w-0">
              <DialogTitle className="m-0 text-[15px] font-semibold text-ink-primary">
                {messages.providersDirtyTitle()}
              </DialogTitle>
              <DialogDescription className="mt-1.5 mb-0 text-xs leading-normal text-ink-secondary">
                {messages.providersDirtyDescription()}
              </DialogDescription>
            </div>
          </div>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button
              data-testid="providers-dirty-continue"
              type="button"
              size="sm"
              autoFocus
              onClick={() => setPendingGuard(null)}
            >
              {messages.providersDirtyContinue()}
            </Button>
            <Button
              data-testid="providers-dirty-discard"
              type="button"
              variant="danger"
              size="sm"
              onClick={confirmDiscard}
            >
              {messages.providersDirtyDiscard()}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteConfirmOpen}
        onOpenChange={(next) => {
          if (!next && !busy) setDeleteConfirmOpen(false);
        }}
      >
        <DialogContent
          size="compact"
          data-testid="providers-delete-confirm"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            if (!busy) setDeleteConfirmOpen(false);
          }}
        >
          <div className="flex items-start gap-3">
            <CircleAlert
              className="mt-0.5 flex-none text-status-failed"
              size={17}
              aria-hidden="true"
            />
            <div className="min-w-0">
              <DialogTitle className="m-0 text-[15px] font-semibold text-ink-primary">
                {messages.providersDeleteConfirmTitle()}
              </DialogTitle>
              <DialogDescription className="mt-1.5 mb-0 text-xs leading-normal text-ink-secondary">
                {messages.providersDeleteConfirmBody()}
              </DialogDescription>
            </div>
          </div>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button
              data-testid="providers-delete-confirm-cancel"
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => setDeleteConfirmOpen(false)}
            >
              {messages.sharedActionCancel()}
            </Button>
            <Button
              data-testid="providers-delete-confirm-accept"
              type="button"
              variant="danger"
              size="sm"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => void deleteProvider()}
            >
              {busy ? <LoaderCircle className="spin" size={13} aria-hidden="true" /> : null}
              {messages.sharedActionDelete()}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
