import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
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
import { ConfirmDialog, renderHighlightedTarget } from "@/components/shared/ConfirmDialog";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import type {
  DesignSheetDraftItem,
  SaveDesignSheetSource,
} from "@/components/shared/workspaceContracts";
import { activeFocusElement, restoreFocusAfterNativeCommand } from "@/lib/focus";
import { formatNumber } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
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

export interface DesignSheetEditorHandle {
  requestClose: () => void;
  requestNavigate: (onLeave: () => void) => void;
}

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
  editorRef?: RefObject<DesignSheetEditorHandle | null>;
  onCancel: () => void;
  onSaved: (sheet: DesignSheet, destinationLabel?: string) => void;
}

type MediaPickerSource = "project-assets" | "library-items" | null;
type PendingExit = { kind: "cancel" } | { kind: "external"; onLeave: () => void };
type SubmitOutcome = "saved" | "name_required" | "invalid" | "error";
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
  const editorRef = useRef<DesignSheetEditorHandle | null>(null);
  const visible = open && source !== null;
  const closeDialog = useCallback(() => onOpenChange(false), [onOpenChange]);
  const requestClose = useCallback(() => {
    if (editorRef.current) {
      editorRef.current.requestClose();
      return;
    }
    closeDialog();
  }, [closeDialog]);

  return (
    <Dialog
      open={visible}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) requestClose();
      }}
    >
      <DialogContent
        size="wide"
        className="flex h-[min(560px,calc(100vh-48px))] w-[min(820px,calc(100vw-48px))] flex-col overflow-hidden p-0"
        data-testid="design-sheet-editor-dialog"
        onKeyDownCapture={(event) => {
          if (!shouldIsolateOverlayUndo(event.nativeEvent)) return;
          event.preventDefault();
          event.stopPropagation();
        }}
        onEscapeDismiss={requestClose}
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
            editorRef={editorRef}
            onCancel={closeDialog}
            onSaved={(sheet, destination) => {
              closeDialog();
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
        "group relative flex aspect-[16/10] min-w-0 cursor-grab touch-none flex-col overflow-hidden rounded-sm bg-base active:cursor-grabbing",
        isCover
          ? "ring-[1.5px] ring-inset ring-border-emphasis"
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
      {isCover || (item.kind === "video" && !pendingLocalFile) ? (
        <div className="pointer-events-none absolute top-1.5 left-1.5 z-2 flex items-center gap-1">
          {isCover ? (
            <span
              data-testid="design-sheet-cover-badge"
              className="inline-flex h-[19px] items-center rounded-pill bg-accent px-2 text-[11px] font-semibold text-ink-inverse"
            >
              {messages.libraryDesignSheetCoverBadge()}
            </span>
          ) : null}
          {item.kind === "video" && !pendingLocalFile ? (
            <span
              aria-hidden="true"
              data-testid="design-sheet-draft-video-badge"
              className="grid size-[19px] place-items-center rounded-xs bg-media-overlay text-ink-primary"
            >
              <Film size={11} />
            </span>
          ) : null}
        </div>
      ) : null}
      <button
        type="button"
        data-media-focus="outer"
        className="absolute top-1.5 right-1.5 z-2 grid size-[22px] cursor-pointer place-items-center rounded-pill border-0 bg-media-overlay p-0 text-ink-primary ring-1 ring-inset ring-border-strong transition-[background-color,color,opacity] duration-150 ease-optical hover:not-disabled:bg-status-danger-strong hover:not-disabled:text-ink-on-strong disabled:cursor-not-allowed disabled:opacity-48"
        data-testid={`design-sheet-remove-item-${item.key}`}
        aria-label={messages.libraryDesignSheetRemoveItemAriaLabel(displayName)}
        disabled={disabled}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onRemove(item.key);
        }}
      >
        <XIcon size={12} />
      </button>
      <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-linear-to-t from-canvas/92 via-canvas/52 to-transparent px-2 pt-3 pb-1">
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
  editorRef,
  onCancel,
  onSaved,
}: DesignSheetEditorProps): ReactElement {
  const { messages } = useLocale();
  const queryClient = useQueryClient();
  const nextKeyRef = useRef(0);
  const mountedRef = useRef(true);
  const sessionRef = useRef(0);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const [initialBaseline] = useState(() => {
    const resolvedScope: SaveLibraryScope =
      mode === "edit" && initialSheet?.scope === "global" ? "global" : initialScope;
    const resolvedFolderID = mode === "edit" ? (initialSheet?.folder_id ?? "") : initialFolderID;
    const resolvedName = mode === "edit" ? (initialSheet?.name ?? "") : "";
    const resolvedDescription = mode === "edit" ? (initialSheet?.description ?? "") : "";
    let resolvedItems: DesignSheetDraftItem[] = [];
    if (mode === "edit" && initialSheet) resolvedItems = draftItemsFromSheet(initialSheet);
    else if (initialItems) resolvedItems = [...initialItems];
    return {
      scope: resolvedScope,
      folderID: resolvedFolderID,
      name: resolvedName,
      description: resolvedDescription,
      items: resolvedItems,
      itemKeys: resolvedItems.map((item) => item.key),
    };
  });

  const [scope, setScope] = useState<SaveLibraryScope>(initialBaseline.scope);
  const [folderID, setFolderID] = useState(initialBaseline.folderID);
  const [name, setName] = useState(initialBaseline.name);
  const [description, setDescription] = useState(initialBaseline.description);
  const [items, setItems] = useState<DesignSheetDraftItem[]>(initialBaseline.items);
  const [pickerSource, setPickerSource] = useState<MediaPickerSource>(null);
  const [pickerSearch, setPickerSearch] = useState("");
  const [choosingFile, setChoosingFile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [validationError, setValidationError] = useState("");
  const [actionError, setActionError] = useState<LibraryErrorState>(null);
  const [pendingExit, setPendingExit] = useState<PendingExit | null>(null);
  // 同步镜像 pendingExit，避免同事件 tick 内外部弹窗的 Escape/onOpenChange 连续触发覆写已打开的退出确认
  const pendingExitRef = useRef<PendingExit | null>(null);
  const updatePendingExit = useCallback((next: PendingExit | null) => {
    pendingExitRef.current = next;
    setPendingExit(next);
  }, []);

  const isDirty =
    name !== initialBaseline.name ||
    description !== initialBaseline.description ||
    (showScopeAndFolder &&
      mode === "create" &&
      (scope !== initialBaseline.scope || folderID !== initialBaseline.folderID)) ||
    items.length !== initialBaseline.itemKeys.length ||
    items.some((item, index) => item.key !== initialBaseline.itemKeys[index]);

  const requestClose = useCallback(() => {
    if (saving || pendingExitRef.current !== null) return;
    if (!isDirty) {
      onCancel();
      return;
    }
    updatePendingExit({ kind: "cancel" });
  }, [isDirty, onCancel, saving, updatePendingExit]);

  const requestNavigate = useCallback(
    (onLeave: () => void) => {
      if (saving || pendingExitRef.current !== null) return;
      if (!isDirty) {
        onLeave();
        return;
      }
      updatePendingExit({ kind: "external", onLeave });
    },
    [isDirty, saving, updatePendingExit],
  );

  useImperativeHandle(editorRef, () => ({ requestClose, requestNavigate }), [
    requestClose,
    requestNavigate,
  ]);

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

  const submit = async (): Promise<SubmitOutcome> => {
    if (saving || catalogNotReady) return "invalid";
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    if (!trimmedName) {
      setValidationError(messages.libraryDesignSheetValidationNameRequired());
      return "name_required";
    }
    if (items.length > MAX_DESIGN_SHEET_ITEMS) {
      setValidationError(messages.libraryDesignSheetValidationLimit());
      return "invalid";
    }
    if (items.length === 0 && !trimmedDescription) {
      setValidationError(messages.libraryDesignSheetValidationEmpty());
      return "invalid";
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
      if (!mountedRef.current || sessionRef.current !== requestSession) return "error";
      onSaved(
        saved,
        mode === "create"
          ? formatSaveDestination(requestScope, requestFolders, requestFolderID)
          : undefined,
      );
      return "saved";
    } catch (cause) {
      if (!mountedRef.current || sessionRef.current !== requestSession) return "error";
      setActionError({ kind: "cause", cause });
      return "error";
    } finally {
      if (mountedRef.current && sessionRef.current === requestSession) {
        setSaving(false);
      }
    }
  };

  const handleFormSubmit = async () => {
    const outcome = await submit();
    if (outcome === "name_required") {
      nameInputRef.current?.focus();
    }
  };

  const handleSaveAndLeave = async () => {
    const exit = pendingExitRef.current;
    const outcome = await submit();
    if (!mountedRef.current) return;
    updatePendingExit(null);
    if (outcome === "name_required") {
      // 触发条件：点击「保存并退出」但未填名称，确认弹窗即将关闭；
      // 移除后故障：嵌套 ConfirmDialog 卸载时的焦点归还会覆盖同步 focus()，导致光标无法落在名称输入框；
      // 守卫测试：tests/libraryDesignSheets.test.tsx
      requestAnimationFrame(() => nameInputRef.current?.focus());
      return;
    }
    if (outcome !== "saved") return;
    if (exit?.kind === "external") {
      exit.onLeave();
    }
  };

  const handleDiscardAndLeave = () => {
    const exit = pendingExitRef.current;
    updatePendingExit(null);
    if (!exit) return;
    if (exit.kind === "cancel") onCancel();
    else exit.onLeave();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (isImeComposingKeyEvent(event.nativeEvent, null) || pendingExitRef.current !== null) return;
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      void handleFormSubmit();
      return;
    }
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    // 阻断冒泡到 document，防止 Base UI 外层 Dialog 的全局 Escape 监听同 tick 再触发 onOpenChange(false)
    event.nativeEvent.stopPropagation();
    if (pickerSource !== null) {
      setPickerSource(null);
      return;
    }
    requestClose();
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
      <div className="library-scroll min-h-0 flex-1 overflow-y-auto pr-0.5">
        <div className="grid grid-cols-4 gap-1.5">
          {entries.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className="group relative aspect-square min-w-0 cursor-pointer overflow-hidden rounded-xs border-0 bg-base p-0 ring-1 ring-inset ring-rim-resting transition-[box-shadow,transform] duration-150 ease-optical hover:ring-rim-focused active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-48"
              data-testid={entry.testID}
              disabled={saving || atLimit}
              onClick={entry.onPick}
            >
              <MediaAssetVisual kind={entry.kind} media={entry.media} name={entry.name} />
              <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-canvas/82 px-1 py-0.5 text-left text-[11px] text-ink-primary">
                {entry.name || messages.libraryDesignSheetItemFallbackName()}
              </span>
            </button>
          ))}
        </div>
      </div>
    );
  };

  const standalone = closeVariant === "close";
  const unsavedTargetName =
    name.trim() || (mode === "edit" ? (initialSheet?.name ?? "").trim() : "");

  return (
    <>
      <form
        className={cn("library-step-fade flex min-h-0 flex-1 flex-col", !standalone && "pt-0.5")}
        data-testid="design-sheet-editor"
        data-mode={mode}
        onKeyDown={handleKeyDown}
        onSubmit={(event) => {
          event.preventDefault();
          void handleFormSubmit();
        }}
      >
        <header
          className={cn(
            "flex flex-none items-center justify-between gap-2 border-b border-border-subtle",
            standalone ? "min-h-12 px-4 py-2.5" : "pb-2.5",
          )}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            {!standalone ? (
              <Button
                variant="secondary"
                size="sm"
                className="size-7 flex-none p-0 text-ink-secondary hover:not-disabled:text-ink-primary"
                data-testid="design-sheet-editor-back"
                aria-label={messages.libraryDesignSheetBackAriaLabel()}
                title={messages.libraryDesignSheetBackAriaLabel()}
                disabled={saving}
                onClick={requestClose}
              >
                <ArrowLeft size={14} />
              </Button>
            ) : null}
            <h2 className="m-0 truncate text-sm font-semibold text-ink-primary">{titleText}</h2>
            {showScopeAndFolder && mode === "create" ? (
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
            ) : null}
          </div>
          {standalone ? (
            <Button
              variant="ghost"
              size="sm"
              className="size-7 flex-none p-0 text-ink-secondary hover:not-disabled:text-ink-primary"
              data-testid="design-sheet-editor-back"
              aria-label={messages.libraryDesignSheetCloseAriaLabel()}
              title={messages.libraryDesignSheetCloseAriaLabel()}
              disabled={saving}
              onClick={requestClose}
            >
              <XIcon size={14} />
            </Button>
          ) : null}
        </header>

        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto md:grid-cols-[minmax(0,55%)_minmax(0,45%)] md:overflow-hidden">
          <section
            className={cn(
              "flex min-h-0 flex-col gap-3 border-b border-border-subtle md:border-r md:border-b-0",
              standalone ? "p-4" : "py-3 md:pr-4",
            )}
            data-testid="design-sheet-media-column"
          >
            <div className="flex flex-none items-center justify-between gap-2">
              <span className="text-xs font-semibold text-ink-primary">
                {messages.libraryDesignSheetFieldMedia()}
              </span>
              <span
                className="font-mono text-[11px] tabular-nums text-ink-secondary"
                data-testid="design-sheet-item-count"
              >
                {formatNumber(items.length)} / {formatNumber(MAX_DESIGN_SHEET_ITEMS)}
              </span>
            </div>

            <div
              className={cn(
                "library-scroll flex flex-col overflow-y-auto pr-0.5",
                pickerSource ? "max-h-[128px] min-h-[64px] flex-none" : "min-h-[140px] flex-1",
              )}
            >
              {items.length > 0 ? (
                <DndContext
                  sensors={sensors}
                  collisionDetection={closestCenter}
                  onDragEnd={handleDragEnd}
                >
                  <SortableContext
                    items={items.map((item) => item.key)}
                    strategy={rectSortingStrategy}
                  >
                    <div
                      className="grid grid-cols-2 gap-2.5"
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
                  className={cn(
                    "flex flex-1 items-center justify-center rounded-sm border border-dashed border-border-subtle px-4 text-center text-xs leading-relaxed text-ink-muted",
                    pickerSource ? "min-h-[60px] py-2" : "min-h-[140px] py-6",
                  )}
                  data-testid="design-sheet-empty-media"
                >
                  {messages.libraryDesignSheetEmptyMediaHint()}
                </div>
              )}
            </div>

            {pickerSource ? (
              <div
                className="flex min-h-0 flex-1 flex-col gap-2 rounded-md bg-input p-2.5 ring-1 ring-inset ring-border-subtle"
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

            <div className="grid flex-none grid-cols-3 gap-1.5">
              <Button
                variant={pickerSource === "project-assets" ? "primary" : "secondary"}
                size="sm"
                className="min-w-0 gap-1.5 px-2"
                data-testid="design-sheet-add-project-asset"
                disabled={saving || atLimit}
                onClick={() => {
                  setPickerSearch("");
                  setPickerSource((current) =>
                    current === "project-assets" ? null : "project-assets",
                  );
                }}
              >
                <FolderPlus size={12} className="flex-none" />
                <span className="truncate">{messages.libraryDesignSheetAddFromProject()}</span>
              </Button>
              <Button
                variant={pickerSource === "library-items" ? "primary" : "secondary"}
                size="sm"
                className="min-w-0 gap-1.5 px-2"
                data-testid="design-sheet-add-library-item"
                disabled={saving || atLimit}
                onClick={() => {
                  setPickerSearch("");
                  setPickerSource((current) =>
                    current === "library-items" ? null : "library-items",
                  );
                }}
              >
                <Library size={12} className="flex-none" />
                <span className="truncate">{messages.libraryDesignSheetAddFromLibrary()}</span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                className="min-w-0 gap-1.5 px-2"
                data-testid="design-sheet-add-local-file"
                disabled={saving || choosingFile || atLimit}
                onClick={() => void handlePickLocalFile()}
              >
                {choosingFile ? (
                  <LoaderCircle className="spin flex-none" size={12} />
                ) : (
                  <Upload size={12} className="flex-none" />
                )}
                <span className="truncate">{messages.libraryDesignSheetAddFromFile()}</span>
              </Button>
            </div>
          </section>

          <section
            className={cn(
              "library-scroll flex min-h-0 flex-col gap-3.5 overflow-y-auto",
              standalone ? "p-4" : "py-3 md:pl-4",
            )}
            data-testid="design-sheet-fields-column"
          >
            <label className="grid flex-none gap-1.5">
              <span className="text-xs font-semibold text-ink-secondary">
                {messages.libraryFieldName()}
              </span>
              <InputWell
                ref={nameInputRef}
                radius="sm"
                size="md"
                className="h-[34px] px-2.5 text-[13px]"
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
              <div className="flex-none">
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

            <label className="flex min-h-0 flex-1 flex-col gap-1.5">
              <span className="text-xs font-semibold text-ink-secondary">
                {messages.libraryDesignSheetFieldDescription()}
              </span>
              <TextAreaWell
                radius="sm"
                rows={5}
                className="min-h-[140px] flex-1 resize-none px-2.5 py-2 text-[13px] leading-relaxed"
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
          </section>
        </div>

        {errorText ? (
          <p
            className={cn(
              "m-0 flex-none rounded-sm border border-status-failed-border bg-status-failed-soft px-3 py-2 text-xs leading-normal text-status-failed",
              standalone ? "mx-4 mb-2" : "mb-2",
            )}
            role="alert"
            data-testid="design-sheet-editor-error"
          >
            {errorText}
          </p>
        ) : null}

        <footer
          className={cn(
            "flex flex-none items-center justify-end gap-2 border-t border-border-subtle",
            standalone ? "min-h-[52px] px-4 py-2.5" : "pt-3",
          )}
        >
          <Button
            variant="secondary"
            size="sm"
            data-testid="design-sheet-editor-cancel"
            disabled={saving}
            onClick={requestClose}
          >
            {messages.sharedActionCancel()}
          </Button>
          <Button
            variant="primary"
            size="sm"
            className="px-4"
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

      <ConfirmDialog
        open={pendingExit !== null}
        tone="warning"
        title={messages.sharedUnsavedChangesTitle()}
        subtitle={messages.sharedUnsavedChangesSubtitle()}
        description={
          unsavedTargetName
            ? renderHighlightedTarget(
                messages.libraryDesignSheetUnsavedNamedDescription,
                unsavedTargetName,
              )
            : messages.libraryDesignSheetUnsavedUnnamedDescription()
        }
        closeLabel={messages.libraryDesignSheetUnsavedCloseAriaLabel()}
        busy={saving}
        testID="design-sheet-unsaved-dialog"
        onClose={() => updatePendingExit(null)}
        footer={
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Button
              variant="ghost"
              size="sm"
              className="text-status-failed hover:not-disabled:bg-status-failed-soft hover:not-disabled:text-status-failed"
              data-testid="design-sheet-unsaved-discard"
              disabled={saving}
              onClick={handleDiscardAndLeave}
            >
              {messages.sharedActionDiscardAndLeave()}
            </Button>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                data-testid="design-sheet-unsaved-keep"
                disabled={saving}
                onClick={() => updatePendingExit(null)}
              >
                {messages.sharedActionKeepEditing()}
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-testid="design-sheet-unsaved-save"
                disabled={saving || catalogNotReady}
                aria-busy={saving}
                onClick={() => void handleSaveAndLeave()}
              >
                {saving ? <LoaderCircle className="spin" size={14} /> : null}
                {messages.sharedActionSaveAndLeave()}
              </Button>
            </div>
          </div>
        }
      />
    </>
  );
}
