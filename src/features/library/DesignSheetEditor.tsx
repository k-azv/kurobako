import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  rectSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  ArrowLeft,
  AudioLines,
  Film,
  FolderPlus,
  ImageIcon,
  Library,
  LoaderCircle,
  Search,
  Upload,
  XIcon,
} from "@/components/ui/icons";
import { InputWell, TextAreaWell } from "@/components/ui/input-well";
import { MediaFrame } from "@/components/ui/media-frame";
import {
  api,
  formatApiError,
  type Asset,
  type AssetItem,
  type DesignSheet,
  type DesignSheetItemInput,
  type Folder,
  type LibrarySnapshot,
} from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import type {
  DesignSheetDraftItem,
  SaveDesignSheetSource,
} from "@/components/shared/workspaceContracts";
import { activeFocusElement, restoreFocusAfterNativeCommand } from "@/lib/focus";
import { formatNumber } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { assetPreview, fileNameFromPath, isMediaKind, mediaKindFromPath } from "@/lib/mediaAssets";
import { shouldIsolateOverlayUndo } from "@/lib/uiTargets";
import { cn } from "@/lib/utils";
import { FolderSelect, ScopeSwitch, formatSaveDestination } from "./LibraryTreeSidebar";
import {
  filterMediaAssets,
  libraryErrorText,
  type LibraryErrorState,
  type SaveLibraryScope,
} from "./libraryTypes";

const MAX_DESIGN_SHEET_ITEMS = 16;

export interface DesignSheetEditorProps {
  mode: "create" | "edit";
  projectID: string;
  sourceKey?: string;
  initialSheet?: DesignSheet;
  initialItems?: readonly DesignSheetDraftItem[];
  initialScope?: SaveLibraryScope;
  initialFolderID?: string;
  showScopeAndFolder?: boolean;
  closeVariant?: "back" | "close";
  onCancel: () => void;
  onSaved: (sheet: DesignSheet, destinationLabel?: string) => void;
}

type MediaPickerSource = "project-assets" | "library-items" | null;
const EMPTY_FOLDERS: Folder[] = [];
const EMPTY_ASSETS: Asset[] = [];
const EMPTY_MEDIA_ITEMS: AssetItem[] = [];

function draftItemsFromSheet(sheet: DesignSheet): DesignSheetDraftItem[] {
  return sheet.items.map((item) => ({
    key: `existing-${item.id}`,
    kind: item.kind === "video" || item.kind === "audio" ? item.kind : "image",
    name: item.name,
    media: item.media ?? null,
    source: { type: "blob", blobID: item.blob_id },
  }));
}

function toDesignSheetItemInput(item: DesignSheetDraftItem): DesignSheetItemInput {
  switch (item.source.type) {
    case "project_asset":
      return {
        project_asset_id: item.source.projectAssetID,
        kind: item.kind,
        name: item.name,
      };
    case "library_item":
      return {
        library_item_id: item.source.libraryItemID,
        kind: item.kind,
        name: item.name,
      };
    case "blob":
      return {
        blob_id: item.source.blobID,
        kind: item.kind,
        name: item.name,
      };
    case "file":
      return {
        source_path: item.source.sourcePath,
        name: item.name,
      };
  }
}

export function DesignSheetEditor(props: DesignSheetEditorProps): ReactElement {
  const sessionKey =
    props.mode === "edit"
      ? `edit:${props.initialSheet?.id ?? ""}:${props.initialSheet?.updated_at ?? 0}`
      : `create:${props.sourceKey ?? ""}:${props.projectID}:${props.initialScope ?? "project"}:${props.initialFolderID ?? ""}`;
  return (
    <EnsureQueryClientProvider>
      <DesignSheetEditorBody key={sessionKey} {...props} />
    </EnsureQueryClientProvider>
  );
}

export interface DesignSheetEditorDialogProps {
  open: boolean;
  projectID: string;
  source: SaveDesignSheetSource | null;
  onOpenChange: (open: boolean) => void;
  onSaved?: (sheet: DesignSheet, destinationLabel?: string) => void;
}

export function DesignSheetEditorDialog({
  open,
  projectID,
  source,
  onOpenChange,
  onSaved,
}: DesignSheetEditorDialogProps): ReactElement {
  const { messages } = useLocale();
  const visible = open && source !== null;
  return (
    <Dialog
      open={visible}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onOpenChange(false);
      }}
    >
      <DialogContent
        size="wide"
        className="flex max-h-[min(640px,calc(100vh-48px))] w-[min(680px,calc(100vw-48px))] flex-col overflow-hidden p-4"
        data-testid="design-sheet-editor-dialog"
        onKeyDownCapture={(event) => {
          if (!shouldIsolateOverlayUndo(event.nativeEvent)) return;
          event.preventDefault();
          event.stopPropagation();
        }}
        onEscapeDismiss={() => onOpenChange(false)}
      >
        <DialogTitle className="sr-only">{messages.libraryDesignSheetCreateTitle()}</DialogTitle>
        <DialogDescription className="sr-only">
          {messages.libraryDesignSheetSaveDialogDescription()}
        </DialogDescription>
        {visible && source ? (
          <DesignSheetEditor
            mode="create"
            projectID={projectID}
            sourceKey={source.sourceKey}
            initialItems={source.items}
            initialScope="project"
            showScopeAndFolder
            closeVariant="close"
            onCancel={() => onOpenChange(false)}
            onSaved={(sheet, destination) => {
              onOpenChange(false);
              onSaved?.(sheet, destination);
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

interface SortableDraftTileProps {
  item: DesignSheetDraftItem;
  isCover: boolean;
  disabled: boolean;
  fallbackName: string;
  onRemove: (key: string) => void;
}

function SortableDraftTile({
  item,
  isCover,
  disabled,
  fallbackName,
  onRemove,
}: SortableDraftTileProps): ReactElement {
  const { messages } = useLocale();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: item.key,
    disabled,
  });
  const displayName = item.name || fallbackName;
  const pendingLocalFile = item.source.type === "file" && !item.media;
  let PendingLocalIcon = ImageIcon;
  if (item.kind === "video") PendingLocalIcon = Film;
  else if (item.kind === "audio") PendingLocalIcon = AudioLines;
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      className={cn(
        "group relative flex aspect-square min-w-0 cursor-grab touch-none flex-col overflow-hidden rounded-sm bg-base active:cursor-grabbing",
        isCover
          ? "ring-[1.5px] ring-inset ring-border-strong"
          : "ring-1 ring-inset ring-rim-resting hover:ring-rim-focused",
        isDragging && "z-2 opacity-75 ring-focus-ring",
      )}
      data-testid={`design-sheet-draft-item-${item.key}`}
      data-draft-kind={item.kind}
      data-cover={isCover ? "true" : undefined}
      aria-label={messages.libraryDesignSheetMoveItemAriaLabel(displayName)}
    >
      <MediaFrame
        radius="sm"
        rim={false}
        className="size-full rounded-none! bg-base [&_img]:block [&_img]:size-full [&_img]:object-cover [&_video]:block [&_video]:size-full [&_video]:object-cover"
      >
        {pendingLocalFile ? (
          <span
            data-pending-local-file="true"
            className="flex size-full flex-col items-center justify-center bg-base pb-3 text-ink-secondary"
            aria-hidden="true"
          >
            <PendingLocalIcon size={22} />
          </span>
        ) : (
          <MediaAssetVisual kind={item.kind} media={item.media} name={displayName} />
        )}
      </MediaFrame>
      {item.kind === "video" && !pendingLocalFile ? (
        <span
          aria-hidden="true"
          data-testid="design-sheet-draft-video-badge"
          className="pointer-events-none absolute top-1 left-1 z-2 grid size-4 place-items-center rounded-xs bg-media-overlay text-ink-primary"
        >
          <Film size={10} />
        </span>
      ) : null}
      <button
        type="button"
        data-media-focus="outer"
        className="absolute top-1 right-1 z-2 grid size-5 cursor-pointer place-items-center rounded-pill border-0 bg-media-overlay p-0 text-ink-secondary ring-1 ring-inset ring-border-strong transition-[background-color,color,opacity] duration-150 ease-optical hover:not-disabled:bg-interactive-strong hover:not-disabled:text-ink-primary disabled:cursor-not-allowed disabled:opacity-48"
        data-testid={`design-sheet-remove-item-${item.key}`}
        aria-label={messages.libraryDesignSheetRemoveItemAriaLabel(displayName)}
        disabled={disabled}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onRemove(item.key);
        }}
      >
        <XIcon size={11} />
      </button>
      <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-linear-to-t from-canvas/92 via-canvas/52 to-transparent px-1.5 pt-3 pb-1">
        <span
          className="block truncate text-[11px] font-medium text-ink-primary"
          title={displayName}
        >
          {displayName}
        </span>
      </div>
    </div>
  );
}

function DesignSheetEditorBody({
  mode,
  projectID,
  initialSheet,
  initialItems,
  initialScope = "project",
  initialFolderID = "",
  showScopeAndFolder = false,
  closeVariant = "back",
  onCancel,
  onSaved,
}: DesignSheetEditorProps): ReactElement {
  const { messages } = useLocale();
  const queryClient = useQueryClient();
  const nextKeyRef = useRef(0);
  const mountedRef = useRef(true);
  const sessionRef = useRef(0);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const [scope, setScope] = useState<SaveLibraryScope>(
    mode === "edit" && initialSheet?.scope === "global" ? "global" : initialScope,
  );
  const [folderID, setFolderID] = useState(
    mode === "edit" ? (initialSheet?.folder_id ?? "") : initialFolderID,
  );
  const [name, setName] = useState(mode === "edit" ? (initialSheet?.name ?? "") : "");
  const [description, setDescription] = useState(
    mode === "edit" ? (initialSheet?.description ?? "") : "",
  );
  const [items, setItems] = useState<DesignSheetDraftItem[]>(() => {
    if (mode === "edit" && initialSheet) return draftItemsFromSheet(initialSheet);
    if (initialItems) return [...initialItems];
    return [];
  });
  const [pickerSource, setPickerSource] = useState<MediaPickerSource>(null);
  const [pickerSearch, setPickerSearch] = useState("");
  const [choosingFile, setChoosingFile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [validationError, setValidationError] = useState("");
  const [actionError, setActionError] = useState<LibraryErrorState>(null);

  useEffect(() => {
    mountedRef.current = true;
    const timer = window.setTimeout(() => nameInputRef.current?.focus(), 20);
    return () => {
      mountedRef.current = false;
      sessionRef.current += 1;
      window.clearTimeout(timer);
    };
  }, []);

  const scopeProjectID = scope === "project" ? projectID : "";
  const foldersQuery = useQuery({
    queryKey: queryKeys.library.list(scope, scopeProjectID),
    queryFn: () => api.library.listLibrary(scope, scopeProjectID),
    enabled: showScopeAndFolder && mode === "create",
  });
  const projectAssetsQuery = useQuery({
    queryKey: queryKeys.library.projectAssets(projectID),
    queryFn: async () =>
      filterMediaAssets(await api.assets.listProjectAssets(projectID)).filter(
        (asset) => !asset.status || asset.status === "ready",
      ),
    enabled: pickerSource === "project-assets",
  });
  const libraryMediaQuery = useQuery({
    queryKey: queryKeys.library.mediaItems(projectID),
    queryFn: () => api.library.listMediaItems(projectID),
    enabled: pickerSource === "library-items",
  });

  const folders = foldersQuery.data?.folders ?? EMPTY_FOLDERS;
  const catalogNotReady =
    showScopeAndFolder && mode === "create" && (foldersQuery.isPending || foldersQuery.isError);

  useEffect(() => {
    if (!showScopeAndFolder || !folderID || !foldersQuery.data) return;
    if (!foldersQuery.data.folders.some((folder) => folder.id === folderID)) {
      setFolderID("");
    }
  }, [folderID, foldersQuery.data, showScopeAndFolder]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const allocateKey = useCallback((prefix: string) => {
    nextKeyRef.current += 1;
    return `${prefix}-${nextKeyRef.current}`;
  }, []);

  const appendDraftItem = useCallback(
    (item: DesignSheetDraftItem) => {
      setItems((current) => {
        if (current.length >= MAX_DESIGN_SHEET_ITEMS) {
          setValidationError(messages.libraryDesignSheetValidationLimit());
          return current;
        }
        setValidationError("");
        setActionError(null);
        return [...current, item];
      });
    },
    [messages],
  );

  const removeDraftItem = useCallback((key: string) => {
    setItems((current) => current.filter((item) => item.key !== key));
    setValidationError("");
  }, []);

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    setItems((current) => {
      const oldIndex = current.findIndex((item) => item.key === String(active.id));
      const newIndex = current.findIndex((item) => item.key === String(over.id));
      if (oldIndex < 0 || newIndex < 0) return current;
      return arrayMove(current, oldIndex, newIndex);
    });
  };

  const handlePickLocalFile = async () => {
    if (items.length >= MAX_DESIGN_SHEET_ITEMS) {
      setValidationError(messages.libraryDesignSheetValidationLimit());
      return;
    }
    const requestSession = sessionRef.current;
    const trigger = activeFocusElement();
    const fallback = document.querySelector<HTMLElement>(
      '[data-testid="design-sheet-add-local-file"]',
    );
    setChoosingFile(true);
    try {
      let chosen: Awaited<ReturnType<typeof api.mediaFiles.chooseDesignSheetMedia>>;
      try {
        chosen = await api.mediaFiles.chooseDesignSheetMedia();
      } finally {
        restoreFocusAfterNativeCommand(trigger, fallback);
      }
      if (!chosen.path || !mountedRef.current || sessionRef.current !== requestSession) return;
      const inferredKind = isMediaKind(chosen.kind)
        ? chosen.kind
        : (mediaKindFromPath(chosen.path) ?? "image");
      const name = chosen.name || fileNameFromPath(chosen.path);
      const media = chosen.thumbnail_url
        ? {
            duration_ms: 0,
            fps: 0,
            name,
            mime_type: chosen.mime_type,
            media_url: "",
            thumbnail_url: chosen.thumbnail_url,
            size_bytes: 0,
            width: 0,
            height: 0,
            has_metadata: false,
            has_derivation: false,
          }
        : undefined;
      appendDraftItem({
        key: allocateKey("file"),
        kind: inferredKind,
        name,
        media,
        source: { type: "file", sourcePath: chosen.path },
      });
    } catch (cause) {
      if (mountedRef.current && sessionRef.current === requestSession) {
        setActionError({ kind: "cause", cause });
      }
    } finally {
      if (mountedRef.current && sessionRef.current === requestSession) {
        setChoosingFile(false);
      }
    }
  };

  const createFolder = async (folderName: string) => {
    const requestScope = scope;
    const requestProjectID = scopeProjectID;
    const requestSession = sessionRef.current;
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
    if (mountedRef.current && sessionRef.current === requestSession) {
      setFolderID(created.id);
    }
  };

  const submit = async () => {
    if (saving || catalogNotReady) return;
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    if (!trimmedName) {
      setValidationError(messages.libraryDesignSheetValidationNameRequired());
      nameInputRef.current?.focus();
      return;
    }
    if (items.length > MAX_DESIGN_SHEET_ITEMS) {
      setValidationError(messages.libraryDesignSheetValidationLimit());
      return;
    }
    if (items.length === 0 && !trimmedDescription) {
      setValidationError(messages.libraryDesignSheetValidationEmpty());
      return;
    }

    const requestSession = sessionRef.current;
    const requestScope = scope;
    const requestFolderID = folderID;
    const requestFolders = folders;
    const itemInputs = items.map(toDesignSheetItemInput);

    setSaving(true);
    setValidationError("");
    setActionError(null);
    try {
      const saved =
        mode === "edit" && initialSheet
          ? await api.library.updateDesignSheet({
              id: initialSheet.id,
              name: trimmedName,
              description: trimmedDescription,
              items: itemInputs,
            })
          : await api.library.createDesignSheet({
              scope: requestScope,
              project_id: requestScope === "project" ? projectID : "",
              folder_id: requestFolderID,
              name: trimmedName,
              description: trimmedDescription,
              items: itemInputs,
            });
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.all });
      if (!mountedRef.current || sessionRef.current !== requestSession) return;
      onSaved(
        saved,
        mode === "create"
          ? formatSaveDestination(requestScope, requestFolders, requestFolderID)
          : undefined,
      );
    } catch (cause) {
      if (!mountedRef.current || sessionRef.current !== requestSession) return;
      setActionError({ kind: "cause", cause });
    } finally {
      if (mountedRef.current && sessionRef.current === requestSession) {
        setSaving(false);
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== "Escape") return;
    if (pickerSource !== null) {
      event.preventDefault();
      event.stopPropagation();
      setPickerSource(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  };

  const coverKey = useMemo(() => {
    const firstImage = items.find((item) => item.kind === "image");
    return firstImage?.key ?? items[0]?.key ?? "";
  }, [items]);

  const normalizedQuery = pickerSearch.trim().toLowerCase();
  const pickerProjectAssets = useMemo(() => {
    const list = projectAssetsQuery.data ?? EMPTY_ASSETS;
    if (!normalizedQuery) return list;
    return list.filter((asset) => asset.name.toLowerCase().includes(normalizedQuery));
  }, [normalizedQuery, projectAssetsQuery.data]);
  const pickerLibraryItems = useMemo(() => {
    const list = libraryMediaQuery.data ?? EMPTY_MEDIA_ITEMS;
    if (!normalizedQuery) return list;
    return list.filter((item) => item.name.toLowerCase().includes(normalizedQuery));
  }, [libraryMediaQuery.data, normalizedQuery]);

  const errorText =
    validationError ||
    libraryErrorText(actionError) ||
    (showScopeAndFolder && mode === "create" && foldersQuery.isError
      ? formatApiError(foldersQuery.error, "library")
      : "");
  const atLimit = items.length >= MAX_DESIGN_SHEET_ITEMS;
  const titleText =
    mode === "edit"
      ? messages.libraryDesignSheetEditTitle()
      : messages.libraryDesignSheetCreateTitle();

  const renderPickerContent = (): ReactElement => {
    const isProjectSource = pickerSource === "project-assets";
    const pending = isProjectSource ? projectAssetsQuery.isPending : libraryMediaQuery.isPending;
    if (pending) {
      return (
        <div className="flex items-center justify-center gap-1.5 py-5 text-xs text-ink-muted">
          <LoaderCircle className="spin" size={14} />
          <span>{messages.libraryDesignSheetPickerLoading()}</span>
        </div>
      );
    }
    const entries = isProjectSource
      ? pickerProjectAssets.map((asset) => {
          const kind = isMediaKind(asset.kind) ? asset.kind : "image";
          return {
            id: asset.id,
            testID: `design-sheet-pick-asset-${asset.id}`,
            kind,
            name: asset.name,
            media: assetPreview(asset),
            onPick: () =>
              appendDraftItem({
                key: allocateKey("asset"),
                kind,
                name: asset.name,
                media: assetPreview(asset),
                source: { type: "project_asset", projectAssetID: asset.id },
              }),
          };
        })
      : pickerLibraryItems.map((item) => {
          const kind = isMediaKind(item.kind) ? item.kind : "image";
          return {
            id: item.id,
            testID: `design-sheet-pick-library-${item.id}`,
            kind,
            name: item.name,
            media: item.media ?? null,
            onPick: () =>
              appendDraftItem({
                key: allocateKey("lib"),
                kind,
                name: item.name,
                media: item.media ?? null,
                source: { type: "library_item", libraryItemID: item.id },
              }),
          };
        });
    if (entries.length === 0) {
      return (
        <p className="m-0 py-4 text-center text-xs text-ink-muted">
          {messages.libraryDesignSheetPickerEmpty()}
        </p>
      );
    }
    return (
      <div className="library-scroll grid max-h-[160px] grid-cols-4 gap-1.5 overflow-y-auto pr-0.5 sm:grid-cols-6">
        {entries.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className="group relative aspect-square min-w-0 cursor-pointer overflow-hidden rounded-xs border-0 bg-base p-0 ring-1 ring-inset ring-rim-resting transition-[box-shadow,transform] duration-150 ease-optical hover:ring-rim-focused active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-48"
            data-testid={entry.testID}
            disabled={atLimit}
            onClick={entry.onPick}
          >
            <MediaAssetVisual kind={entry.kind} media={entry.media} name={entry.name} />
            <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-canvas/82 px-1 py-0.5 text-left text-[11px] text-ink-primary">
              {entry.name || messages.libraryDesignSheetItemFallbackName()}
            </span>
          </button>
        ))}
      </div>
    );
  };

  return (
    <form
      className="library-step-fade flex min-h-0 flex-1 flex-col gap-3 pt-0.5"
      data-testid="design-sheet-editor"
      data-mode={mode}
      onKeyDown={handleKeyDown}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="flex items-center gap-2 border-b border-border-subtle pb-2.5">
        <Button
          variant="secondary"
          size="sm"
          className="size-7 flex-none p-0 text-ink-secondary hover:not-disabled:text-ink-primary"
          data-testid="design-sheet-editor-back"
          aria-label={
            closeVariant === "close"
              ? messages.libraryDesignSheetCloseAriaLabel()
              : messages.libraryDesignSheetBackAriaLabel()
          }
          title={
            closeVariant === "close"
              ? messages.libraryDesignSheetCloseAriaLabel()
              : messages.libraryDesignSheetBackAriaLabel()
          }
          disabled={saving}
          onClick={onCancel}
        >
          {closeVariant === "close" ? <XIcon size={14} /> : <ArrowLeft size={14} />}
        </Button>
        <h2 className="m-0 truncate text-sm font-semibold text-ink-primary">{titleText}</h2>
      </div>

      <div className="library-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
        <label className="grid gap-1.5">
          <span className="text-xs font-semibold text-ink-secondary">
            {messages.libraryFieldName()}
          </span>
          <InputWell
            ref={nameInputRef}
            radius="sm"
            size="md"
            className="h-[34px] px-2.5 text-xs"
            data-testid="design-sheet-name-input"
            placeholder={messages.libraryDesignSheetNamePlaceholder()}
            disabled={saving}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (validationError) setValidationError("");
            }}
          />
        </label>

        {showScopeAndFolder && mode === "create" ? (
          <div className="grid gap-3">
            <ScopeSwitch
              prefix="design-sheet"
              scope={scope}
              disabled={saving}
              onChange={(nextScope) => {
                setScope(nextScope);
                setFolderID("");
                setActionError(null);
              }}
            />
            <FolderSelect
              testID="design-sheet-folder"
              folders={folders}
              value={folderID}
              disabled={saving || catalogNotReady}
              resetKey={`${mode}:${scope}:${projectID}`}
              onChange={setFolderID}
              onCreateFolder={createFolder}
            />
          </div>
        ) : null}

        <label className="grid gap-1.5">
          <span className="text-xs font-semibold text-ink-secondary">
            {messages.libraryDesignSheetFieldDescription()}
          </span>
          <TextAreaWell
            radius="sm"
            rows={3}
            className="min-h-[72px] resize-y px-2.5 py-2 text-xs leading-relaxed"
            data-testid="design-sheet-description-input"
            placeholder={messages.libraryDesignSheetDescriptionPlaceholder()}
            disabled={saving}
            value={description}
            onChange={(event) => {
              setDescription(event.target.value);
              if (validationError) setValidationError("");
            }}
          />
        </label>

        <section className="grid gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-ink-secondary">
                {messages.libraryDesignSheetFieldMedia()}
              </span>
              <span
                className="font-mono text-[11px] tabular-nums text-ink-muted"
                data-testid="design-sheet-item-count"
              >
                {formatNumber(items.length)} / {formatNumber(MAX_DESIGN_SHEET_ITEMS)}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant={pickerSource === "project-assets" ? "primary" : "secondary"}
                size="xs"
                className="gap-1 px-2.5"
                data-testid="design-sheet-add-project-asset"
                disabled={saving || atLimit}
                onClick={() => {
                  setPickerSearch("");
                  setPickerSource((current) =>
                    current === "project-assets" ? null : "project-assets",
                  );
                }}
              >
                <FolderPlus size={12} />
                {messages.libraryDesignSheetAddFromProject()}
              </Button>
              <Button
                variant={pickerSource === "library-items" ? "primary" : "secondary"}
                size="xs"
                className="gap-1 px-2.5"
                data-testid="design-sheet-add-library-item"
                disabled={saving || atLimit}
                onClick={() => {
                  setPickerSearch("");
                  setPickerSource((current) =>
                    current === "library-items" ? null : "library-items",
                  );
                }}
              >
                <Library size={12} />
                {messages.libraryDesignSheetAddFromLibrary()}
              </Button>
              <Button
                variant="secondary"
                size="xs"
                className="gap-1 px-2.5"
                data-testid="design-sheet-add-local-file"
                disabled={saving || choosingFile || atLimit}
                onClick={() => void handlePickLocalFile()}
              >
                {choosingFile ? <LoaderCircle className="spin" size={12} /> : <Upload size={12} />}
                {messages.libraryDesignSheetAddFromFile()}
              </Button>
            </div>
          </div>

          {pickerSource ? (
            <div
              className="grid gap-2 rounded-md bg-input p-2.5 ring-1 ring-inset ring-border-subtle"
              data-testid="design-sheet-media-picker"
            >
              <div className="flex items-center gap-2">
                <InputWell
                  radius="sm"
                  size="sm"
                  leading={<Search size={13} className="text-ink-muted" />}
                  className="min-w-0 flex-1"
                  data-testid="design-sheet-picker-search"
                  placeholder={messages.libraryDesignSheetPickerSearchPlaceholder()}
                  value={pickerSearch}
                  onChange={(event) => setPickerSearch(event.target.value)}
                />
                <Button
                  variant="icon"
                  size="sm"
                  className="size-7 flex-none p-0 text-ink-secondary hover:text-ink-primary"
                  aria-label={messages.libraryDesignSheetPickerCloseAriaLabel()}
                  onClick={() => setPickerSource(null)}
                >
                  <XIcon size={13} />
                </Button>
              </div>
              {renderPickerContent()}
            </div>
          ) : null}

          {items.length > 0 ? (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handleDragEnd}
            >
              <SortableContext items={items.map((item) => item.key)} strategy={rectSortingStrategy}>
                <div
                  className="grid grid-cols-4 gap-2 sm:grid-cols-6"
                  data-testid="design-sheet-draft-items"
                >
                  {items.map((item) => (
                    <SortableDraftTile
                      key={item.key}
                      item={item}
                      isCover={item.key === coverKey}
                      disabled={saving}
                      fallbackName={messages.libraryDesignSheetItemFallbackName()}
                      onRemove={removeDraftItem}
                    />
                  ))}
                </div>
              </SortableContext>
            </DndContext>
          ) : (
            <div
              className="rounded-sm border border-dashed border-border-subtle px-3 py-5 text-center text-xs text-ink-muted"
              data-testid="design-sheet-empty-media"
            >
              {messages.libraryDesignSheetEmptyMediaHint()}
            </div>
          )}
        </section>
      </div>

      {errorText ? (
        <p
          className="m-0 rounded-sm bg-status-failed-soft px-2.5 py-2 text-xs leading-normal text-status-failed"
          role="alert"
          data-testid="design-sheet-editor-error"
        >
          {errorText}
        </p>
      ) : null}

      <footer className="flex flex-none justify-end gap-2 border-t border-border-subtle pt-3">
        <Button variant="secondary" size="md" disabled={saving} onClick={onCancel}>
          {messages.sharedActionCancel()}
        </Button>
        <Button
          variant="primary"
          size="md"
          className="px-5"
          type="submit"
          data-testid="design-sheet-save-submit"
          disabled={saving || catalogNotReady}
        >
          {saving ? <LoaderCircle className="spin" size={14} /> : null}
          {mode === "edit"
            ? messages.libraryDesignSheetSaveEdit()
            : messages.libraryDesignSheetSaveCreate()}
        </Button>
      </footer>
    </form>
  );
}
