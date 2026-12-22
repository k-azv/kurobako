import type { Dispatch, ReactNode, SetStateAction } from "react";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { InputWell } from "@/components/ui/input-well";
import { MediaFrame } from "@/components/ui/media-frame";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Library, LoaderCircle, Search, Upload, XIcon } from "@/components/ui/icons";
import { cn } from "@/lib/utils";
import {
  api,
  formatApiError,
  type AssetItem,
  type CanvasNode,
  type ConfigReferenceAdmission,
  type MediaPreview,
  type Node,
} from "@/api/client";
import { EnsureQueryClientProvider, fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { mediaKindLabel } from "@/lib/catalogLabels";
import { activeLocale, activeMessages, useLocale } from "@/lib/i18n";
import { renderReferenceAdmissionReason } from "@/lib/validationMessages";
import { assetPreview, isMediaKind } from "@/lib/mediaAssets";
import { shouldIsolateOverlayUndo } from "@/lib/uiTargets";
import {
  referenceAddBlockReason,
  referenceKindAdmission,
  referenceMediaKinds,
  totalReservedMedia,
  type ReferenceKindAdmission,
} from "./configFormHelpers";
import { summarizeTextBody } from "./referenceDisplayName";

type ReferenceSource = "canvas" | "project" | "library" | "local";
type LibraryScopeFilter = "all" | "project" | "global";

export type ReferenceAssetChoice = {
  nodeID?: string;
  assetID: string;
  kind: string;
  name: string;
  assetName?: string;
  textBody?: string;
  media?: MediaPreview | null;
};

export function canvasNodeReferenceChoices(
  nodes: readonly CanvasNode[],
  currentNodeID?: string,
  textBodies?: readonly Node[],
): ReferenceAssetChoice[] {
  const textBodyByID = new Map((textBodies ?? []).map((node) => [node.id, node.text_body]));
  const choices: ReferenceAssetChoice[] = [];
  for (const { node } of nodes) {
    if (currentNodeID && node.id === currentNodeID) continue;
    if (node.type === "text") {
      const trimmedBody = (textBodyByID.get(node.id) ?? node.text_body ?? "").trim();
      if (!trimmedBody) continue;
      const nodeName = node.name?.trim() ?? "";
      choices.push({
        nodeID: node.id,
        assetID: node.current_asset_id,
        kind: "text",
        name:
          nodeName || summarizeTextBody(trimmedBody, 24) || activeMessages().panelUnnamedTextNode(),
        textBody: trimmedBody,
      });
      continue;
    }
    if (!node.current_asset_id) continue;
    const nodeName = node.name?.trim() ?? "";
    const assetName = node.media?.name?.trim() ?? "";
    choices.push({
      nodeID: node.id,
      assetID: node.current_asset_id,
      kind: node.type,
      name: nodeName || assetName || node.current_asset_id,
      ...(assetName ? { assetName } : {}),
      media: node.media,
    });
  }
  return choices;
}

export function filterReferenceChoices(
  choices: readonly ReferenceAssetChoice[],
  query: string,
): ReferenceAssetChoice[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...choices];
  return choices
    .map((choice, index) => {
      const nameMatches = choice.name.toLowerCase().includes(normalized);
      const assetMatches = choice.assetName?.toLowerCase().includes(normalized) === true;
      const textMatches = choice.textBody?.toLowerCase().includes(normalized) === true;
      return { choice, index, matches: nameMatches || assetMatches || textMatches, nameMatches };
    })
    .filter((entry) => entry.matches)
    .sort(
      (left, right) =>
        Number(right.nameMatches) - Number(left.nameMatches) || left.index - right.index,
    )
    .map((entry) => entry.choice);
}

function matchesReferenceQuery(value: string | undefined, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return value?.toLowerCase().includes(normalized) === true;
}

function referencePickerErrorMessage(error: unknown): string {
  return formatApiError(error, "library", activeMessages().pickerLoadFailed());
}

function referenceSourceLabel(
  source: ReferenceSource,
  messages: ReturnType<typeof activeMessages>,
): string {
  switch (source) {
    case "canvas":
      return messages.pickerSourceCanvas();
    case "project":
      return messages.pickerSourceProject();
    case "library":
      return messages.pickerSourceLibrary();
    case "local":
      return messages.pickerSourceLocal();
  }
}

const REFERENCE_SOURCES: readonly ReferenceSource[] = ["canvas", "project", "library", "local"];

export interface ReferencePickerProps {
  open: boolean;
  suspended?: boolean;
  projectID: string;
  currentNodeID?: string;
  referencedNodeIDs?: readonly string[];
  referenceAdmission: ConfigReferenceAdmission | undefined;
  reservedKinds?: Record<string, number>;
  resolveCloseFocus?: () => HTMLElement | true;
  onOpenChange: (open: boolean) => void;
  onChoose: (asset: { id: string; kind: string }) => Promise<void>;
  onChooseCanvasNode?: (nodeID: string) => Promise<void>;
  onChooseLibraryItem: (item: AssetItem) => Promise<void>;
  onChoosePath: (path: string) => Promise<void>;
}

export interface ReferencePickerPanelProps extends ReferencePickerProps {
  title: ReactNode;
  description: ReactNode;
}

const EMPTY_RESERVED: Record<string, number> = {};

export const ReferencePicker = memo(function ReferencePicker({
  open,
  suspended = false,
  resolveCloseFocus,
  onOpenChange,
  ...panelProps
}: ReferencePickerProps): React.JSX.Element | null {
  const { messages } = useLocale();
  const visible = open && !suspended;
  const [mounted, setMounted] = useState(visible);
  if (visible && !mounted) setMounted(true);
  if (!mounted) return null;
  let finalFocus: boolean | (() => HTMLElement | true) = true;
  if (suspended) finalFocus = false;
  else if (resolveCloseFocus) finalFocus = () => resolveCloseFocus();
  return (
    <Dialog
      open={visible}
      onOpenChange={(nextOpen) => {
        if (!suspended) onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        size="wide"
        className="reference-picker-dialog flex max-h-[min(580px,calc(100vh-48px))] w-[min(820px,calc(100vw-48px))] flex-col gap-3.5 overflow-hidden px-5 py-[18px] max-[760px]:w-[calc(100vw-24px)]"
        finalFocus={finalFocus}
        data-testid="reference-picker-dialog"
        onKeyDownCapture={(event) => {
          if (!shouldIsolateOverlayUndo(event.nativeEvent)) return;
          event.preventDefault();
          event.stopPropagation();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onOpenChange(false);
          }
        }}
      >
        {visible ? (
          <ReferencePickerPanel
            {...panelProps}
            open={visible}
            suspended={suspended}
            onOpenChange={onOpenChange}
            title={<DialogTitle>{messages.pickerDialogTitle()}</DialogTitle>}
            description={
              <DialogDescription>{messages.pickerDialogDescription()}</DialogDescription>
            }
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
});

export function ReferencePickerPanel(props: ReferencePickerPanelProps): React.JSX.Element {
  return (
    <EnsureQueryClientProvider>
      <ReferencePickerPanelContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function ReferencePickerPanelContent({
  open,
  suspended = false,
  projectID,
  currentNodeID,
  referencedNodeIDs,
  referenceAdmission,
  reservedKinds = EMPTY_RESERVED,
  onOpenChange,
  onChoose,
  onChooseCanvasNode,
  onChooseLibraryItem,
  onChoosePath,
  title,
  description,
}: ReferencePickerPanelProps): React.JSX.Element {
  const { messages } = useLocale();
  const [source, setSource] = useState<ReferenceSource>("canvas");
  const [libraryScope, setLibraryScope] = useState<LibraryScopeFilter>("all");
  const [query, setQuery] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [actionErrorCause, setActionErrorCause] = useState<unknown | null>(null);
  const sessionRef = useRef(0);
  const isCurrentSession = useCallback((session: number) => sessionRef.current === session, []);

  useEffect(() => {
    sessionRef.current += 1;
    setChoosing(false);
    if (!open) return;
    setSource("canvas");
    setLibraryScope("all");
    setQuery("");
    setActionErrorCause(null);
  }, [currentNodeID, open, projectID]);

  useEffect(
    () => () => {
      sessionRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (suspended && open) onOpenChange(false);
  }, [onOpenChange, open, suspended]);

  const canvasQuery = useQuery({
    queryKey: [...queryKeys.projects.all, "canvas", projectID] as const,
    queryFn: () =>
      fetchWithTopicFreshness("tasks", async () => {
        const canvasNodes = (await api.projects.getCanvas(projectID)).nodes;
        // 画布轻量模型不含正文，仅对已持有内容的文本节点按需读取详情以排除空文本候选
        const textIDs = canvasNodes
          .filter(({ node }) => node.type === "text" && node.current_asset_id)
          .map(({ node }) => node.id);
        const textResults = await Promise.allSettled(textIDs.map((id) => api.nodes.getNode(id)));
        const textBodies = textResults.flatMap((result) =>
          result.status === "fulfilled" ? [result.value] : [],
        );
        return canvasNodeReferenceChoices(canvasNodes, undefined, textBodies);
      }),
    enabled: open,
  });
  const projectAssetsQuery = useQuery({
    queryKey: queryKeys.library.projectAssets(projectID),
    queryFn: async () =>
      (await api.assets.listProjectAssets(projectID)).filter((asset) => isMediaKind(asset.kind)),
    enabled: open,
  });
  const libraryItemsQuery = useQuery({
    queryKey: queryKeys.library.mediaItems(projectID),
    queryFn: async () =>
      (await api.library.listMediaItems(projectID)).filter((item) => isMediaKind(item.kind)),
    enabled: open,
  });

  const projectChoices = useMemo<ReferenceAssetChoice[]>(
    () =>
      (projectAssetsQuery.data ?? [])
        .filter((asset) => isMediaKind(asset.kind))
        .map((asset) => ({
          assetID: asset.id,
          kind: asset.kind,
          name: asset.name,
          media: assetPreview(asset),
        })),
    [projectAssetsQuery.data],
  );

  let error = "";
  if (actionErrorCause !== null) {
    error = referencePickerErrorMessage(actionErrorCause);
  } else if (source === "canvas" && canvasQuery.isError) {
    error = referencePickerErrorMessage(canvasQuery.error);
  } else if (source === "project" && projectAssetsQuery.isError) {
    error = referencePickerErrorMessage(projectAssetsQuery.error);
  } else if (source === "library" && libraryItemsQuery.isError) {
    error = referencePickerErrorMessage(libraryItemsQuery.error);
  }

  const canvasChoices = useMemo(
    () =>
      (canvasQuery.data ?? []).filter(
        (choice) => !currentNodeID || choice.nodeID !== currentNodeID,
      ),
    [canvasQuery.data, currentNodeID],
  );
  const referencedNodeSet = useMemo(() => new Set(referencedNodeIDs ?? []), [referencedNodeIDs]);

  const { kinds, kindByValue } = useMemo(() => {
    const reservedTotalMedia = totalReservedMedia(reservedKinds);
    const admissions = referenceMediaKinds.map((kind) =>
      referenceKindAdmission(
        referenceAdmission,
        kind,
        reservedKinds[kind] ?? 0,
        reservedTotalMedia,
      ),
    );
    const textAdmission = referenceKindAdmission(referenceAdmission, "text", 0, reservedTotalMedia);
    return {
      kinds: admissions,
      kindByValue: new Map<string, ReferenceKindAdmission>([
        ...admissions.map((kind) => [kind.kind, kind] as const),
        ["text", textAdmission],
      ]),
    };
  }, [referenceAdmission, reservedKinds]);
  const addableKinds = kinds.filter((kind) => kind.canAdd);
  const imageOnlyUpload = addableKinds.length === 1 && addableKinds[0]?.kind === "image";
  const addBlockReason = referenceAddBlockReason(referenceAdmission, reservedKinds);

  const { upload, choose, chooseCanvasNode, chooseLibraryItem } = createReferencePickerActions({
    getSession: () => sessionRef.current,
    isCurrentSession,
    setChoosing,
    imageOnlyUpload,
    onChoose,
    onChooseCanvasNode,
    setError: setActionErrorCause,
    onOpenChange,
    onChooseLibraryItem,
    onChoosePath,
  });

  const rejectionForKind = (kind: string) =>
    kindByValue.get(kind)?.rejection ??
    renderReferenceAdmissionReason({ reason_code: "media_not_accepted" });
  const canSwitchLocal = addableKinds.length > 0;
  const clearFilters = () => {
    setQuery("");
    setLibraryScope("all");
  };

  return (
    <>
      <header className="flex items-start justify-between gap-4">
        <div className="[&_h2]:m-0 [&_h2]:text-[15px] [&_h2]:font-semibold [&_p]:m-0 [&_p]:mt-1 [&_p]:text-xs [&_p]:leading-normal [&_p]:text-ink-muted">
          {title}
          {description}
        </div>
        <button
          className="ui-dialog-close"
          type="button"
          aria-label={messages.pickerCloseAriaLabel()}
          onClick={() => onOpenChange(false)}
        >
          <XIcon size={15} aria-hidden="true" />
        </button>
      </header>

      {source !== "local" ? (
        <ReferenceSearch query={query} onChange={setQuery} onClear={() => setQuery("")} />
      ) : null}

      <ReferencePickerTabs
        source={source}
        onSourceChange={(nextSource) => {
          setActionErrorCause(null);
          setSource(nextSource);
        }}
        choices={canvasChoices}
        referencedNodeSet={referencedNodeSet}
        projectChoices={projectChoices}
        libraryItems={libraryItemsQuery.data ?? []}
        libraryScope={libraryScope}
        onLibraryScopeChange={setLibraryScope}
        loading={
          (source === "canvas" && canvasQuery.isPending) ||
          (source === "project" && projectAssetsQuery.isPending) ||
          (source === "library" && libraryItemsQuery.isPending)
        }
        query={query}
        rejectionForKind={rejectionForKind}
        choosing={choosing}
        canSwitchLocal={canSwitchLocal}
        onClearFilters={clearFilters}
        onChoose={choose}
        onChooseCanvasNode={chooseCanvasNode}
        onChooseLibraryItem={chooseLibraryItem}
        localReady={referenceAdmission?.ready === true}
        addBlockReason={addBlockReason}
        kinds={kinds}
        onUpload={upload}
      />
      {error ? (
        <p
          className="m-0 rounded-sm bg-status-failed-soft px-3 py-2 text-xs leading-normal text-status-failed"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </>
  );
}

interface ReferencePickerTabsProps {
  source: ReferenceSource;
  onSourceChange: Dispatch<SetStateAction<ReferenceSource>>;
  choices: ReferenceAssetChoice[];
  referencedNodeSet: ReadonlySet<string>;
  projectChoices: ReferenceAssetChoice[];
  libraryItems: AssetItem[];
  libraryScope: LibraryScopeFilter;
  onLibraryScopeChange: Dispatch<SetStateAction<LibraryScopeFilter>>;
  loading: boolean;
  query: string;
  rejectionForKind: (kind: string) => string;
  choosing: boolean;
  canSwitchLocal: boolean;
  onClearFilters: () => void;
  onChoose: (asset: { id: string; kind: string }) => Promise<boolean>;
  onChooseCanvasNode: (nodeID: string) => Promise<boolean>;
  onChooseLibraryItem: (item: AssetItem) => Promise<void>;
  localReady: boolean;
  addBlockReason: string;
  kinds: readonly ReferenceKindAdmission[];
  onUpload: () => Promise<void>;
}

function ReferencePickerTabs({
  source,
  onSourceChange,
  choices,
  referencedNodeSet,
  projectChoices,
  libraryItems,
  libraryScope,
  onLibraryScopeChange,
  loading,
  query,
  rejectionForKind,
  choosing,
  canSwitchLocal,
  onClearFilters,
  onChoose,
  onChooseCanvasNode,
  onChooseLibraryItem,
  localReady,
  addBlockReason,
  kinds,
  onUpload,
}: ReferencePickerTabsProps) {
  const { messages } = useLocale();
  const panelClassName = (active: boolean) =>
    cn("reference-picker-panel flex min-h-0 flex-1 flex-col overflow-auto", !active && "hidden");
  return (
    <Tabs
      className="flex min-h-0 flex-1 flex-col gap-3"
      value={source}
      onValueChange={(value) => onSourceChange(value as ReferenceSource)}
    >
      <TabsList
        variant="segmented"
        className="w-fit"
        aria-label={messages.pickerSourcesAriaLabel()}
      >
        {REFERENCE_SOURCES.map((source) => (
          <TabsTab key={source} value={source} data-testid={`reference-tab-${source}`}>
            {referenceSourceLabel(source, messages)}
          </TabsTab>
        ))}
      </TabsList>

      <TabsPanel value="canvas" className={panelClassName(source === "canvas")}>
        {source === "canvas" ? (
          <AssetChoices
            choices={choices}
            referencedNodeSet={referencedNodeSet}
            loading={loading}
            query={query}
            rejectionForKind={rejectionForKind}
            choosing={choosing}
            canSwitchLocal={canSwitchLocal}
            empty={messages.pickerEmptyCanvas()}
            onClearFilter={onClearFilters}
            onSwitchLocal={() => onSourceChange("local")}
            onChoose={(choice) =>
              choice.nodeID
                ? onChooseCanvasNode(choice.nodeID)
                : onChoose({ id: choice.assetID, kind: choice.kind })
            }
          />
        ) : null}
      </TabsPanel>
      <TabsPanel value="project" className={panelClassName(source === "project")}>
        {source === "project" ? (
          <AssetChoices
            choices={projectChoices}
            loading={loading}
            query={query}
            rejectionForKind={rejectionForKind}
            choosing={choosing}
            canSwitchLocal={canSwitchLocal}
            empty={messages.pickerEmptyProject()}
            onClearFilter={onClearFilters}
            onSwitchLocal={() => onSourceChange("local")}
            onChoose={(choice) => onChoose({ id: choice.assetID, kind: choice.kind })}
          />
        ) : null}
      </TabsPanel>
      <TabsPanel value="library" className={panelClassName(source === "library")}>
        {source === "library" ? (
          <LibraryChoices
            items={libraryItems}
            scopeFilter={libraryScope}
            onScopeFilterChange={onLibraryScopeChange}
            loading={loading}
            query={query}
            rejectionForKind={rejectionForKind}
            choosing={choosing}
            canSwitchLocal={canSwitchLocal}
            onClearFilter={onClearFilters}
            onSwitchLocal={() => onSourceChange("local")}
            onChoose={onChooseLibraryItem}
          />
        ) : null}
      </TabsPanel>
      <TabsPanel value="local" className={panelClassName(source === "local")}>
        {source === "local"
          ? renderLocalUploadContent({
              ready: localReady,
              addBlockReason,
              kinds,
              choosing,
              upload: onUpload,
            })
          : null}
      </TabsPanel>
    </Tabs>
  );
}

interface RenderLocalUploadContentOptions {
  ready: boolean;
  addBlockReason: string;
  kinds: readonly ReferenceKindAdmission[];
  choosing: boolean;
  upload: () => Promise<void>;
}

function renderLocalUploadContent({
  ready,
  addBlockReason,
  kinds,
  choosing,
  upload,
}: RenderLocalUploadContentOptions): ReactNode {
  const messages = activeMessages();
  const accepted = kinds.filter((kind) => kind.accepted);
  const addable = kinds.filter((kind) => kind.canAdd);
  if (!ready) {
    return (
      <PickerEmpty
        icon={<Upload size={22} />}
        title={renderReferenceAdmissionReason({ reason_code: "not_loaded" })}
        detail={messages.pickerRetryLater()}
      />
    );
  }
  if (!accepted.length) {
    return (
      <PickerEmpty
        icon={<Upload size={22} />}
        title={messages.pickerUnsupportedMediaTitle()}
        detail={messages.pickerSwitchModeHint()}
      />
    );
  }
  if (!addable.length) {
    return (
      <PickerEmpty
        icon={<Upload size={22} />}
        title={addBlockReason || renderReferenceAdmissionReason({ reason_code: "quota_full" })}
        detail={messages.pickerRemoveOrSwitchModeHint()}
      />
    );
  }
  return (
    <button
      className="reference-local-upload flex min-h-[230px] w-full cursor-pointer flex-col items-center justify-center gap-[7px] rounded-lg border border-dashed border-interactive-strong bg-interactive-subtle/50 text-ink-secondary transition-colors hover:border-border-emphasis hover:bg-interactive-rest hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-45"
      data-testid="reference-local-upload"
      type="button"
      disabled={choosing}
      onClick={() => void upload()}
    >
      {choosing ? <LoaderCircle className="spin" size={22} /> : <Upload size={22} />}
      <span className="text-[13px] font-semibold">{messages.pickerChooseLocalMedia()}</span>
      <small className="text-[11px] text-ink-muted">{supportedMediaText(kinds)}</small>
    </button>
  );
}

interface CreateReferencePickerActionsOptions {
  getSession: () => number;
  isCurrentSession: (session: number) => boolean;
  setChoosing: Dispatch<SetStateAction<boolean>>;
  imageOnlyUpload: boolean;
  onChoose: (asset: { id: string; kind: string }) => Promise<void>;
  onChooseCanvasNode?: (nodeID: string) => Promise<void>;
  setError: (cause: unknown | null) => void;
  onOpenChange: (open: boolean) => void;
  onChooseLibraryItem: (item: AssetItem) => Promise<void>;
  onChoosePath: (path: string) => Promise<void>;
}

function createReferencePickerActions({
  getSession,
  isCurrentSession,
  setChoosing,
  imageOnlyUpload,
  onChoose,
  onChooseCanvasNode,
  setError,
  onOpenChange,
  onChooseLibraryItem,
  onChoosePath,
}: CreateReferencePickerActionsOptions) {
  const choose = async (asset: { id: string; kind: string }) => {
    const session = getSession();
    setChoosing(true);
    try {
      await onChoose(asset);
      if (!isCurrentSession(session)) return false;
      setError(null);
      onOpenChange(false);
      return true;
    } catch (cause) {
      if (isCurrentSession(session)) setError(cause);
      return false;
    } finally {
      if (isCurrentSession(session)) setChoosing(false);
    }
  };

  const chooseCanvasNode = async (nodeID: string) => {
    if (!onChooseCanvasNode) return false;
    const session = getSession();
    setChoosing(true);
    try {
      await onChooseCanvasNode(nodeID);
      if (!isCurrentSession(session)) return false;
      setError(null);
      onOpenChange(false);
      return true;
    } catch (cause) {
      if (isCurrentSession(session)) setError(cause);
      return false;
    } finally {
      if (isCurrentSession(session)) setChoosing(false);
    }
  };

  const chooseLibraryItem = async (item: AssetItem) => {
    const session = getSession();
    setChoosing(true);
    try {
      await onChooseLibraryItem(item);
      if (!isCurrentSession(session)) return;
      setError(null);
      onOpenChange(false);
    } catch (cause) {
      if (isCurrentSession(session)) setError(cause);
    } finally {
      if (isCurrentSession(session)) setChoosing(false);
    }
  };

  const upload = async () => {
    const session = getSession();
    setChoosing(true);
    try {
      const path = imageOnlyUpload
        ? await api.mediaFiles.chooseImage()
        : await api.mediaFiles.chooseMedia();
      if (!path || !isCurrentSession(session)) return;
      await onChoosePath(path);
      if (!isCurrentSession(session)) return;
      setError(null);
      onOpenChange(false);
    } catch (cause) {
      if (isCurrentSession(session)) setError(cause);
    } finally {
      if (isCurrentSession(session)) setChoosing(false);
    }
  };
  return { upload, choose, chooseCanvasNode, chooseLibraryItem };
}

function ReferenceSearch({
  query,
  onChange,
  onClear,
}: {
  query: string;
  onChange: (value: string) => void;
  onClear: () => void;
}): React.JSX.Element {
  const { messages } = useLocale();
  const inputID = useId();
  return (
    <div className="flex-none" role="search">
      <label className="sr-only" htmlFor={inputID}>
        {messages.pickerSearchAriaLabel()}
      </label>
      <InputWell
        id={inputID}
        data-testid="reference-search-input"
        type="search"
        radius="sm"
        size="sm"
        className="h-[34px] border-border-subtle bg-input/78 pr-1 pl-[11px] text-xs"
        inputClassName="reference-search-input text-xs"
        value={query}
        placeholder={messages.pickerSearchPlaceholder()}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        leading={<Search size={15} aria-hidden="true" className="shrink-0 text-ink-muted" />}
        trailing={
          query ? (
            <button
              className="grid size-[26px] shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted hover:bg-interactive-hover hover:text-ink-primary"
              type="button"
              data-testid="reference-search-clear"
              aria-label={messages.pickerClearSearch()}
              title={messages.pickerClearSearch()}
              onClick={onClear}
            >
              <XIcon size={14} />
            </button>
          ) : null
        }
      />
    </div>
  );
}

function supportedMediaText(kinds: readonly ReferenceKindAdmission[]): string {
  const messages = activeMessages();
  const accepted = kinds.filter((kind) => kind.accepted);
  const addable = kinds.filter((kind) => kind.canAdd);
  if (!accepted.length) return messages.pickerUnsupportedMediaTitle();
  if (!addable.length) return renderReferenceAdmissionReason({ reason_code: "quota_full" });
  const labels = addable.map((kind) => mediaKindLabel(kind.kind));
  const joined = new Intl.ListFormat(activeLocale(), {
    type: "conjunction",
    style: "long",
  }).format(labels);
  if (addable.length < accepted.length) return messages.pickerStillAddableKinds(joined);
  return messages.pickerSupportedKinds(joined);
}

interface LibraryChoicesProps {
  items: AssetItem[];
  scopeFilter: LibraryScopeFilter;
  onScopeFilterChange: (scope: LibraryScopeFilter) => void;
  loading: boolean;
  query: string;
  rejectionForKind: (kind: string) => string;
  choosing: boolean;
  canSwitchLocal: boolean;
  onClearFilter: () => void;
  onSwitchLocal: () => void;
  onChoose: (item: AssetItem) => Promise<void>;
}

function LibraryChoices({
  items,
  scopeFilter,
  onScopeFilterChange,
  loading,
  query,
  rejectionForKind,
  choosing,
  canSwitchLocal,
  onClearFilter,
  onSwitchLocal,
  onChoose,
}: LibraryChoicesProps): React.JSX.Element {
  const { messages } = useLocale();
  const filteredItems = useMemo(
    () =>
      items
        .filter((item) => scopeFilter === "all" || item.scope === scopeFilter)
        .filter((item) => matchesReferenceQuery(item.name, query)),
    [items, query, scopeFilter],
  );

  if (loading) {
    return (
      <PickerEmpty
        icon={<LoaderCircle className="spin" size={22} />}
        title={messages.pickerLoadingLibrary()}
        detail=""
      />
    );
  }
  if (!items.length) {
    return (
      <PickerEmpty icon={<Library size={24} />} title={messages.pickerEmptyLibrary()} detail="" />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <div className="flex items-center justify-between gap-3">
        <div
          className="flex gap-[5px]"
          role="group"
          aria-label={messages.pickerLibraryScopeAriaLabel()}
        >
          {(
            [
              ["all", messages.pickerScopeAll(), "reference-library-scope-all"],
              ["project", messages.pickerScopeProject(), "reference-library-scope-project"],
              ["global", messages.pickerScopeGlobal(), "reference-library-scope-global"],
            ] as const
          ).map(([value, label, testID]) => {
            const active = scopeFilter === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                data-testid={testID}
                className={cn(
                  "h-7 cursor-pointer rounded-pill border-0 px-3 text-xs transition-colors duration-150 ease-optical",
                  active
                    ? "bg-interactive-active font-semibold text-ink-primary"
                    : "bg-interactive-subtle font-medium text-ink-secondary hover:bg-interactive-hover hover:text-ink-primary",
                )}
                onClick={() => onScopeFilterChange(value)}
              >
                {label}
              </button>
            );
          })}
        </div>
        <span className="font-mono text-[11px] tabular-nums text-ink-muted">
          {messages.pickerItemCount(filteredItems.length)}
        </span>
      </div>
      {filteredItems.length ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(215px,1fr))] content-start gap-2.5 pb-1">
          {filteredItems.map((item, index) => {
            const rejection = rejectionForKind(item.kind);
            const reasonID = `reference-library-reason-${item.id}-${index}`;
            const button = (
              <button
                key={item.id}
                type="button"
                className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-md border border-border-subtle bg-interactive-subtle p-[9px] text-left text-ink-primary transition-colors hover:not-data-[blocked=true]:border-interactive-strong hover:not-data-[blocked=true]:bg-interactive-rest data-[blocked=true]:cursor-not-allowed data-[blocked=true]:border-status-failed-border data-[blocked=true]:opacity-72"
                data-testid={`reference-library-item-${item.id}`}
                data-asset-id={item.id}
                data-blocked={rejection ? "true" : undefined}
                aria-disabled={rejection ? "true" : undefined}
                aria-describedby={rejection ? reasonID : undefined}
                disabled={choosing}
                onClick={() => {
                  if (rejection) return;
                  void onChoose(item);
                }}
              >
                <MediaFrame
                  as="span"
                  radius="md"
                  rim={false}
                  className="size-[54px] flex-none bg-panel [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
                >
                  <MediaAssetVisual kind={item.kind} media={item.media} name={item.name} />
                </MediaFrame>
                <span className="grid min-w-0 gap-1">
                  <strong className="truncate text-[12.5px] font-semibold">{item.name}</strong>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <Chip
                      variant="status"
                      size="xs"
                      className="h-auto flex-none px-[7px] py-px text-[11px] leading-[1.4] text-ink-secondary ring-0"
                    >
                      {item.scope === "global"
                        ? messages.pickerBadgeGlobal()
                        : messages.pickerBadgeProject()}
                    </Chip>
                    <small
                      id={rejection ? reasonID : undefined}
                      className={cn(
                        "truncate text-[11px]",
                        rejection ? "text-status-failed" : "text-ink-muted",
                      )}
                    >
                      {rejection || mediaKindLabel(item.kind)}
                    </small>
                  </span>
                </span>
              </button>
            );
            if (!rejection) return button;
            return (
              <Tooltip key={item.id}>
                <TooltipTrigger delay={0} render={button} />
                <TooltipContent side="top" align="center">
                  {rejection}
                </TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      ) : (
        <PickerFilterEmpty
          canSwitchLocal={canSwitchLocal}
          onClear={onClearFilter}
          onSwitchLocal={onSwitchLocal}
        />
      )}
    </div>
  );
}

interface AssetChoicesProps {
  choices: ReferenceAssetChoice[];
  referencedNodeSet?: ReadonlySet<string>;
  loading: boolean;
  query: string;
  rejectionForKind: (kind: string) => string;
  choosing: boolean;
  canSwitchLocal: boolean;
  empty: string;
  onClearFilter: () => void;
  onSwitchLocal: () => void;
  onChoose: (choice: ReferenceAssetChoice) => Promise<boolean>;
}

function AssetChoices({
  choices,
  referencedNodeSet,
  loading,
  query,
  rejectionForKind,
  choosing,
  canSwitchLocal,
  empty,
  onClearFilter,
  onSwitchLocal,
  onChoose,
}: AssetChoicesProps): React.JSX.Element {
  const { messages } = useLocale();
  const visibleChoices = useMemo(() => filterReferenceChoices(choices, query), [choices, query]);
  if (loading) {
    return (
      <PickerEmpty
        icon={<LoaderCircle className="spin" size={22} />}
        title={messages.pickerLoadingAssets()}
        detail=""
      />
    );
  }
  if (!choices.length) {
    return <PickerEmpty icon={<Library size={24} />} title={empty} detail="" />;
  }
  if (!visibleChoices.length) {
    return (
      <PickerFilterEmpty
        canSwitchLocal={canSwitchLocal}
        onClear={onClearFilter}
        onSwitchLocal={onSwitchLocal}
      />
    );
  }
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(215px,1fr))] content-start gap-2.5 pb-1">
      {visibleChoices.map((choice, index) => {
        const alreadyReferenced = Boolean(choice.nodeID && referencedNodeSet?.has(choice.nodeID));
        const rejection = alreadyReferenced
          ? messages.pickerAlreadyReferenced()
          : rejectionForKind(choice.kind);
        const reasonID = `reference-reason-${choice.nodeID ?? choice.assetID}-${index}`;
        const testID = choice.assetID
          ? `reference-asset-${choice.assetID}`
          : `reference-node-${choice.nodeID ?? index}`;
        const itemKey = `${choice.nodeID ?? choice.assetID}-${index}`;
        const button = (
          <button
            key={itemKey}
            type="button"
            className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-md border border-border-subtle bg-interactive-subtle p-[9px] text-left text-ink-primary transition-colors duration-150 ease-optical hover:not-data-[blocked=true]:border-interactive-strong hover:not-data-[blocked=true]:bg-interactive-rest data-[blocked=true]:cursor-not-allowed data-[blocked=true]:border-status-failed-border data-[blocked=true]:opacity-72 data-[referenced=true]:border-border-subtle data-[referenced=true]:bg-sunken/70 data-[referenced=true]:opacity-58"
            data-testid={testID}
            data-node-id={choice.nodeID}
            data-asset-id={choice.assetID || undefined}
            data-referenced={alreadyReferenced ? "true" : undefined}
            data-blocked={rejection ? "true" : undefined}
            aria-disabled={rejection ? "true" : undefined}
            aria-describedby={rejection ? reasonID : undefined}
            disabled={choosing}
            onClick={() => {
              if (rejection) return;
              void onChoose(choice);
            }}
          >
            <MediaFrame
              as="span"
              radius="md"
              rim={false}
              className="size-[54px] flex-none bg-panel [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
            >
              {choice.kind === "text" ? (
                <span
                  className="grid size-full place-items-center font-mono text-[15px] font-semibold text-ink-secondary"
                  aria-hidden="true"
                >
                  T
                </span>
              ) : (
                <MediaAssetVisual kind={choice.kind} media={choice.media} name={choice.name} />
              )}
            </MediaFrame>
            <span className="grid min-w-0 flex-1 gap-1">
              <strong className="truncate text-[13px] font-semibold">{choice.name}</strong>
              <span className="flex min-w-0 items-center gap-1.5">
                {alreadyReferenced ? (
                  <Chip
                    id={reasonID}
                    variant="subtle"
                    size="xs"
                    className="h-auto flex-none px-[7px] py-px text-[11px] leading-[1.4]"
                  >
                    {messages.pickerAlreadyReferenced()}
                  </Chip>
                ) : (
                  <small
                    id={rejection ? reasonID : undefined}
                    className={cn(
                      "truncate text-[11px]",
                      rejection ? "text-status-failed" : "text-ink-muted",
                    )}
                  >
                    {rejection || referenceChoiceCaption(choice)}
                  </small>
                )}
              </span>
            </span>
          </button>
        );
        if (!rejection) return button;
        return (
          <Tooltip key={itemKey}>
            <TooltipTrigger delay={0} render={button} />
            <TooltipContent side="top" align="center">
              {rejection}
            </TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}

function referenceChoiceCaption(choice: ReferenceAssetChoice): string {
  if (choice.kind === "text") {
    return activeMessages().sharedMediaKindText();
  }
  if (choice.nodeID && choice.assetName && choice.assetName !== choice.name) {
    return `${choice.assetName} · ${mediaKindLabel(choice.kind)}`;
  }
  return mediaKindLabel(choice.kind);
}

function PickerFilterEmpty({
  canSwitchLocal,
  onClear,
  onSwitchLocal,
}: {
  canSwitchLocal: boolean;
  onClear: () => void;
  onSwitchLocal: () => void;
}): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <div
      className="flex h-full min-h-[140px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-subtle p-5 text-center text-ink-muted"
      data-testid="reference-filter-empty"
    >
      <span className="grid place-items-center text-ink-secondary">
        <Search size={24} />
      </span>
      <strong className="text-[13px] font-semibold text-ink-secondary">
        {messages.pickerFilterEmptyTitle()}
      </strong>
      <small className="text-xs text-ink-muted">{messages.pickerFilterEmptyDetail()}</small>
      <div className="mt-1 flex flex-wrap justify-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          className="h-[30px]! border border-interactive-active bg-interactive-rest! px-[13px]! text-xs! font-normal! text-ink-secondary! hover:bg-interactive-active! hover:text-ink-primary!"
          data-testid="reference-filter-clear"
          onClick={onClear}
        >
          {messages.pickerClearFilter()}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          className="h-[30px]! border border-interactive-active bg-interactive-rest! px-[13px]! text-xs! font-normal! text-ink-secondary! hover:bg-interactive-active! hover:text-ink-primary!"
          data-testid="reference-filter-local"
          disabled={!canSwitchLocal}
          title={canSwitchLocal ? undefined : messages.pickerNoAddableMediaTitle()}
          onClick={onSwitchLocal}
        >
          {messages.pickerSwitchToLocal()}
        </Button>
      </div>
    </div>
  );
}

function PickerEmpty({
  icon,
  title,
  detail,
}: {
  icon: React.ReactNode;
  title: string;
  detail: string;
}): React.JSX.Element {
  return (
    <div className="flex h-full min-h-[140px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-subtle p-5 text-center text-ink-muted">
      <span className="grid place-items-center text-ink-secondary">{icon}</span>
      <strong className="text-[13px] font-semibold text-ink-secondary">{title}</strong>
      {detail ? <small className="text-xs text-ink-muted">{detail}</small> : null}
    </div>
  );
}
