import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactElement,
  type SetStateAction,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { CircleSlash2, LoaderCircle } from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import { MediaFrame } from "@/components/ui/media-frame";
import { Surface } from "@/components/ui/surface";
import { cn } from "@/lib/utils";
import {
  api,
  formatApiError,
  type AssetMetadata,
  type AssetMetadataInput,
  type Folder,
  type LibrarySnapshot,
  type MediaPreview,
  type SavedPrompt,
} from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import {
  libraryInputModeLabel,
  mediaKindLabel,
  parameterLabel,
  parameterOptionLabel,
  roleLabel,
} from "@/lib/catalogLabels";
import { isRemovedAttachmentError } from "@/lib/errorMessages";
import { activeMessages, useLocale } from "@/lib/i18n";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import {
  archivedPromptTokensDisplayText,
  archivedPromptTokensHaveContent,
} from "@/lib/promptTokens";
import { FolderSelect, ScopeSwitch, formatSaveDestination } from "./LibraryTreeSidebar";
import {
  libraryErrorText,
  parseParamEntries,
  type LibraryErrorState,
  type SaveLibraryScope,
} from "./libraryTypes";

export interface SavePromptDialogProps {
  open: boolean;
  projectID: string;
  sourceNodeID: string;
  sourceAssetID: string;
  nodeKind: string;
  onOpenChange: (open: boolean) => void;
  onSaved?: (prompt: SavedPrompt, destinationLabel?: string) => void;
}

const EMPTY_FOLDERS: Folder[] = [];

export function SavePromptDialog(props: SavePromptDialogProps): ReactElement {
  return (
    <EnsureQueryClientProvider>
      <SavePromptDialogContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function SavePromptDialogContent({
  open,
  projectID,
  sourceNodeID,
  sourceAssetID,
  nodeKind,
  onOpenChange,
  onSaved,
}: SavePromptDialogProps): ReactElement {
  const { messages } = useLocale();
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<SaveLibraryScope>("project");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [folderID, setFolderID] = useState("");
  const [metadata, setMetadata] = useState<AssetMetadata | null>(null);
  const [previews, setPreviews] = useState<Record<string, MediaPreview>>({});
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<LibraryErrorState>(null);
  const metadataRequest = useRef(0);
  const dialogSessionRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const sourceKey = `${projectID}:${sourceNodeID}:${sourceAssetID}`;
  const sourceKeyRef = useRef(sourceKey);
  sourceKeyRef.current = sourceKey;

  const scopeProjectID = scope === "project" ? projectID : "";
  const libraryQuery = useQuery({
    queryKey: queryKeys.library.list(scope, scopeProjectID),
    queryFn: () => api.library.listLibrary(scope, scopeProjectID),
    enabled: open,
  });
  const providersQuery = useQuery({
    queryKey: queryKeys.providers.state(),
    queryFn: () => api.generation.getProvidersState(),
    enabled: open && Boolean(metadata?.provider_id && metadata?.model_id),
  });
  const folders = libraryQuery.data?.folders ?? EMPTY_FOLDERS;
  const catalogNotReady = libraryQuery.isPending || libraryQuery.isError;

  const loadMetadata = useCallback(
    async (keepSelection = false, request = ++metadataRequest.current) => {
      const value = await api.assets.getAssetMetadata(sourceAssetID);
      if (request !== metadataRequest.current) return;
      if (!value) {
        setActionError({ kind: "local", message: "no-metadata" });
        return;
      }
      const images = value.inputs.filter((input) => input.kind === "image");
      const available = images.filter(isAvailableAttachment);
      const previewsValue = available.length
        ? await api.assets.getMediaPreviews(available.map((input) => input.input_asset_id))
        : {};
      if (request !== metadataRequest.current) return;
      setMetadata(value);
      setPreviews(previewsValue);
      setSelected((current) => {
        if (!keepSelection) {
          return new Set(available.map((input) => input.slot_index));
        }
        const stillAvailable = new Set(available.map((input) => input.slot_index));
        return new Set([...current].filter((slot) => stillAvailable.has(slot)));
      });
    },
    [sourceAssetID],
  );

  useEffect(() => {
    dialogSessionRef.current += 1;
    if (!open) return;
    setScope("project");
    setName("");
    setNameEdited(false);
    setFolderID("");
    setSaving(false);
    setActionError(null);
    setMetadata(null);
    setPreviews({});
    setSelected(new Set());
    setLoading(true);
    const request = ++metadataRequest.current;
    void loadMetadata(false, request)
      .catch((cause) => {
        if (request === metadataRequest.current) {
          setActionError({ kind: "cause", cause });
        }
      })
      .finally(() => {
        if (request === metadataRequest.current) {
          setLoading(false);
        }
      });
    return () => {
      dialogSessionRef.current += 1;
      metadataRequest.current += 1;
    };
  }, [loadMetadata, open, projectID, sourceNodeID]);

  useEffect(() => {
    if (!open || !folderID || !libraryQuery.data) return;
    if (!libraryQuery.data.folders.some((folder) => folder.id === folderID)) {
      setFolderID("");
    }
  }, [folderID, libraryQuery.data, open]);

  const imageInputs = useMemo(
    () => metadata?.inputs.filter((input) => input.kind === "image") ?? [],
    [metadata],
  );
  const nonImageInputsCount = useMemo(
    () => metadata?.inputs.filter((input) => input.kind !== "image").length ?? 0,
    [metadata],
  );
  const paramEntries = useMemo(
    () => (metadata ? parseParamEntries(metadata.params_json) : []),
    [metadata],
  );
  const modelDisplayName = useMemo(() => {
    if (!metadata?.model_id) return "";
    const provider = providersQuery.data?.providers.find(
      (entry) => entry.id === metadata.provider_id,
    );
    const model = provider?.models.find((entry) => entry.model_id === metadata.model_id);
    return model?.display_name || metadata.model_id;
  }, [metadata?.model_id, metadata?.provider_id, providersQuery.data?.providers]);
  const suggestedName = suggestPromptName(metadata, modelDisplayName);

  useEffect(() => {
    if (!open || nameEdited || !suggestedName) return;
    setName(suggestedName);
  }, [nameEdited, open, suggestedName]);

  const handleDialogOpenChange = useCallback(
    (nextOpen: boolean, eventDetails?: { event?: Event; reason?: string }) => {
      if (!nextOpen && saving) return;
      if (
        !nextOpen &&
        eventDetails?.reason === "escape-key" &&
        eventDetails.event instanceof KeyboardEvent &&
        isImeComposingKeyEvent(eventDetails.event, null)
      ) {
        return;
      }
      if (!nextOpen) {
        dialogSessionRef.current += 1;
      }
      onOpenChange(nextOpen);
    },
    [onOpenChange, saving],
  );

  const handleScopeChange = (nextScope: SaveLibraryScope) => {
    if (nextScope === scope) return;
    setScope(nextScope);
    setFolderID("");
    setActionError(null);
  };

  const createFolder = async (folderName: string) => {
    if (catalogNotReady) return;
    const requestScope = scope;
    const requestProjectID = scopeProjectID;
    const requestSession = dialogSessionRef.current;
    const requestSourceKey = sourceKeyRef.current;
    const created = await api.library.createFolder({
      scope: requestScope,
      project_id: requestProjectID,
      parent_id: folderID,
      name: folderName,
    });
    queryClient.setQueryData<LibrarySnapshot>(
      queryKeys.library.list(requestScope, requestProjectID),
      (current) => {
        if (!current) return current;
        const exists = current.folders.some((folder) => folder.id === created.id);
        return exists
          ? {
              ...current,
              folders: current.folders.map((folder) =>
                folder.id === created.id ? created : folder,
              ),
            }
          : { ...current, folders: [...current.folders, created] };
      },
    );
    void queryClient.invalidateQueries({
      queryKey: queryKeys.library.list(requestScope, requestProjectID),
    });
    if (
      openRef.current &&
      dialogSessionRef.current === requestSession &&
      scopeRef.current === requestScope &&
      sourceKeyRef.current === requestSourceKey
    ) {
      setFolderID(created.id);
      setActionError(null);
    }
  };

  const submit = async () => {
    if (!metadata || saving || loading || catalogNotReady || !name.trim()) return;
    const requestSession = dialogSessionRef.current;
    const requestSourceKey = sourceKeyRef.current;
    const requestScope = scope;
    const requestProjectID = scopeProjectID;
    const requestFolderID = folderID;
    const requestFolders = folders;
    setSaving(true);
    setActionError(null);
    try {
      const prompt = await api.library.savePromptFromAsset({
        scope: requestScope,
        project_id: requestProjectID,
        folder_id: requestFolderID,
        source_node_id: sourceNodeID,
        source_asset_id: sourceAssetID,
        name: name.trim() || suggestedName,
        node_kind: nodeKind,
        selected_slot_indices: [...selected].sort((left, right) => left - right),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
      if (
        !openRef.current ||
        dialogSessionRef.current !== requestSession ||
        sourceKeyRef.current !== requestSourceKey
      ) {
        return;
      }
      onSaved?.(prompt, formatSaveDestination(requestScope, requestFolders, requestFolderID));
      dialogSessionRef.current += 1;
      onOpenChange(false);
    } catch (cause) {
      if (
        !openRef.current ||
        dialogSessionRef.current !== requestSession ||
        sourceKeyRef.current !== requestSourceKey
      ) {
        return;
      }
      setActionError({ kind: "cause", cause });
      if (isRemovedAttachmentError(cause)) {
        await loadMetadata(true).catch(() => {});
      }
    } finally {
      if (
        dialogSessionRef.current === requestSession &&
        sourceKeyRef.current === requestSourceKey
      ) {
        setSaving(false);
      }
    }
  };

  const error =
    libraryErrorText(actionError) ||
    (libraryQuery.isError ? formatApiError(libraryQuery.error, "library") : "");

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        size="default"
        className="flex flex-col overflow-hidden p-0"
        data-testid="save-prompt-dialog"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          if (isImeComposingKeyEvent(event.nativeEvent, null)) {
            event.stopPropagation();
            return;
          }
          event.preventDefault();
          if (saving) return;
          handleDialogOpenChange(false);
        }}
      >
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader
            className="flex-none px-5 pt-4 pb-3"
            closeLabel={messages.librarySavePromptCloseAriaLabel()}
            closeDisabled={saving}
            onClose={() => handleDialogOpenChange(false)}
          >
            <DialogTitle className="m-0 text-[15px] font-semibold">
              {messages.librarySavePromptTitle()}
            </DialogTitle>
            <DialogDescription className="mt-1 mb-0 text-xs leading-normal text-ink-muted">
              {messages.librarySavePromptDescription()}
            </DialogDescription>
          </DialogHeader>
          <div className="library-scroll scroll-fade-bottom flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pb-3.5">
            {loading ? (
              <div className="flex min-h-[150px] items-center justify-center gap-2 text-xs text-ink-muted">
                <LoaderCircle className="spin" size={18} />
                <span>{messages.librarySavePromptLoadingMetadata()}</span>
              </div>
            ) : (
              <>
                <label className="grid gap-1.5">
                  <span className="text-xs font-semibold text-ink-secondary">
                    {messages.libraryFieldName()}
                  </span>
                  <InputWell
                    autoFocus
                    radius="sm"
                    size="md"
                    className="h-[34px] px-2.5 text-xs"
                    data-testid="save-prompt-name"
                    value={name}
                    placeholder={suggestedName}
                    onChange={(event) => {
                      setNameEdited(true);
                      setName(event.target.value);
                    }}
                  />
                </label>
                <ScopeSwitch
                  prefix="save-prompt"
                  scope={scope}
                  disabled={saving}
                  onChange={handleScopeChange}
                />
                <FolderSelect
                  testID="save-prompt-folder"
                  folders={folders}
                  value={folderID}
                  disabled={saving || catalogNotReady}
                  resetKey={`${open}:${scope}:${sourceKey}`}
                  onChange={setFolderID}
                  onCreateFolder={createFolder}
                />
                {metadata ? (
                  <Surface
                    as="section"
                    variant="sunken"
                    rim="none"
                    radius="md"
                    className="grid gap-2 border border-border-subtle bg-input px-3 py-2.5"
                    aria-label={messages.librarySavePromptRecipePreviewAriaLabel()}
                  >
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] font-medium text-ink-secondary">
                      <span>{mediaKindLabel(nodeKind)}</span>
                      <span className="text-ink-muted" aria-hidden="true">
                        ·
                      </span>
                      <span className="truncate" title={metadata.model_id || undefined}>
                        {modelDisplayName || messages.libraryModelUnrecorded()}
                      </span>
                      <span className="text-ink-muted" aria-hidden="true">
                        ·
                      </span>
                      <span>{libraryInputModeLabel(metadata.input_mode)}</span>
                    </div>
                    <p
                      className="m-0 line-clamp-3 text-xs leading-[1.55] break-words text-ink-primary"
                      data-testid="save-prompt-preview-text"
                    >
                      {archivedPromptTokensHaveContent(metadata.prompt)
                        ? archivedPromptTokensDisplayText(metadata.prompt, metadata.inputs)
                        : messages.sharedConfigEmptyPrompt()}
                    </p>
                    {paramEntries.length ? (
                      <dl className="m-0 flex flex-wrap gap-x-3 gap-y-1 border-t border-border-subtle pt-2 text-[11px]">
                        {paramEntries.map(([paramKey, paramValue]) => (
                          <div key={paramKey} className="inline-flex items-baseline">
                            <dt className="text-ink-muted whitespace-pre">
                              {parameterLabel(paramKey)}:{" "}
                            </dt>
                            <dd className="m-0 font-mono font-medium tabular-nums text-ink-secondary">
                              {parameterOptionLabel({ key: paramKey }, { value: paramValue })}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    ) : null}
                  </Surface>
                ) : null}
                <PromptAttachmentsSection
                  selected={selected}
                  imageInputs={imageInputs}
                  previews={previews}
                  saving={saving}
                  setSelected={setSelected}
                  nonImageInputsCount={nonImageInputsCount}
                />
              </>
            )}
            {error ? (
              <p
                className="m-0 rounded-sm bg-status-failed-soft px-2.5 py-2 text-xs leading-normal text-status-failed"
                role="alert"
              >
                {error}
              </p>
            ) : null}
          </div>
          <footer className="flex flex-none justify-end gap-2 border-t border-border-subtle bg-base px-5 py-3">
            <Button
              variant="secondary"
              size="md"
              disabled={saving}
              onClick={() => handleDialogOpenChange(false)}
            >
              {messages.sharedActionCancel()}
            </Button>
            <Button
              variant="primary"
              size="md"
              className="px-5"
              type="submit"
              data-testid="save-prompt-submit"
              disabled={saving || loading || !metadata || catalogNotReady || !name.trim()}
            >
              {saving ? <LoaderCircle className="spin" size={14} /> : null}
              {messages.librarySavePromptTitle()}
            </Button>
          </footer>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function suggestPromptName(metadata: AssetMetadata | null, modelDisplayName = ""): string {
  if (!metadata) return "";
  const messages = activeMessages();
  const promptPrefix = archivedPromptTokensHaveContent(metadata.prompt)
    ? archivedPromptTokensDisplayText(metadata.prompt, metadata.inputs).trim().slice(0, 28)
    : "";
  if (promptPrefix) return promptPrefix;
  const resolvedModel = modelDisplayName || metadata.model_id;
  if (resolvedModel) return messages.librarySuggestedPromptNameWithModel(resolvedModel);
  return messages.libraryUnnamedPrompt();
}

function isAvailableAttachment(input: {
  removed: boolean;
  input_asset_id: string;
  input_blob_id: string;
}): boolean {
  return Boolean(!input.removed && input.input_asset_id && input.input_blob_id);
}

interface PromptAttachmentsSectionProps {
  selected: Set<number>;
  imageInputs: AssetMetadataInput[];
  previews: Record<string, MediaPreview>;
  saving: boolean;
  setSelected: Dispatch<SetStateAction<Set<number>>>;
  nonImageInputsCount: number;
}

function PromptAttachmentsSection({
  selected,
  imageInputs,
  previews,
  saving,
  setSelected,
  nonImageInputsCount,
}: PromptAttachmentsSectionProps): ReactElement {
  const { messages } = useLocale();
  const checkboxPrefix = useId();
  return (
    <section className="grid gap-[7px]">
      <header className="flex items-center justify-between text-xs font-semibold text-ink-secondary">
        <span>{messages.librarySectionReferenceImages()}</span>
        <small className="font-mono text-[11px] font-medium whitespace-nowrap tabular-nums text-ink-muted">
          {messages.librarySelectedImagesCount(selected.size)}
        </small>
      </header>
      {imageInputs.length ? (
        <div className="library-scroll grid max-h-[230px] gap-[5px] overflow-y-auto">
          {imageInputs.map((input) => {
            if (!isAvailableAttachment(input)) {
              const removedName = input.name || messages.libraryHistoricalRefImageFallback();
              return (
                <div
                  key={input.slot_index}
                  className="flex min-w-0 cursor-default items-center gap-[9px] rounded-sm border border-border-subtle bg-interactive-subtle p-1.5 text-ink-muted"
                  data-testid={`save-prompt-attachment-removed-${input.slot_index}`}
                  data-removed="true"
                >
                  <MediaFrame
                    radius="xs"
                    rim={false}
                    className="grid h-[34px] w-11 flex-none place-items-center bg-base text-ink-muted"
                  >
                    <CircleSlash2 size={18} />
                  </MediaFrame>
                  <span className="grid min-w-0 flex-1 gap-0.5">
                    <strong className="truncate text-xs font-semibold" title={removedName}>
                      {removedName}
                    </strong>
                    <small className="truncate text-[11px] text-ink-muted">
                      {messages.libraryAttachmentRemovedMeta(roleLabel(input.role))}
                    </small>
                  </span>
                  <Checkbox
                    className="rounded-micro"
                    disabled
                    checked={false}
                    aria-label={`${removedName} · ${messages.libraryAttachmentRemovedMeta(roleLabel(input.role))}`}
                  />
                </div>
              );
            }
            const attachmentName = input.name || messages.libraryAttachmentFallbackName();
            const checkboxID = `${checkboxPrefix}-${input.slot_index}`;
            const isSelected = selected.has(input.slot_index);
            return (
              <div
                key={input.slot_index}
                className={cn(
                  "flex min-w-0 items-center gap-[9px] rounded-sm border p-1.5 transition-colors duration-150 ease-optical",
                  isSelected
                    ? "border-border-emphasis bg-interactive-rest"
                    : "border-border-subtle bg-interactive-subtle",
                  saving && "opacity-60",
                )}
                data-testid={`save-prompt-attachment-${input.slot_index}`}
              >
                <label
                  htmlFor={checkboxID}
                  className={cn(
                    "flex min-w-0 flex-1 items-center gap-[9px]",
                    saving ? "cursor-not-allowed" : "cursor-pointer",
                  )}
                >
                  <MediaFrame
                    as="span"
                    radius="xs"
                    rim={false}
                    className="grid h-[34px] w-11 flex-none place-items-center bg-base text-ink-muted [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
                  >
                    <MediaAssetVisual
                      kind="image"
                      media={previews[input.input_asset_id]}
                      name={input.name}
                    />
                  </MediaFrame>
                  <span className="grid min-w-0 flex-1 gap-0.5">
                    <strong className="truncate text-xs font-semibold" title={attachmentName}>
                      {attachmentName}
                    </strong>
                    <small className="truncate text-[11px] text-ink-muted">
                      {roleLabel(input.role)}
                    </small>
                  </span>
                </label>
                <Checkbox
                  id={checkboxID}
                  className="rounded-micro"
                  checked={isSelected}
                  disabled={saving}
                  onCheckedChange={(checked) => {
                    setSelected((current) => {
                      const next = new Set(current);
                      if (checked) {
                        next.add(input.slot_index);
                      } else {
                        next.delete(input.slot_index);
                      }
                      return next;
                    });
                  }}
                />
              </div>
            );
          })}
        </div>
      ) : (
        <p className="m-0 rounded-sm border border-dashed border-border-subtle p-[11px] text-xs text-ink-muted">
          {messages.librarySavePromptNoRefImages()}
        </p>
      )}
      {nonImageInputsCount > 0 ? (
        <p className="m-0 text-[11px] leading-normal text-ink-muted">
          {messages.librarySavePromptNonImageNote()}
        </p>
      ) : null}
    </section>
  );
}
