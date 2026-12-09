import type { Dispatch, ReactNode, SetStateAction } from "react";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { Library, LoaderCircle, Search, Upload, XIcon } from "@/components/ui/icons";
import {
  api,
  formatApiError,
  type AssetItem,
  type CanvasNode,
  type DraftReferenceAdmission,
  type MediaPreview,
} from "@/api/client";
import { subscribeResourceChanges } from "@/api/events";
import { MediaAssetVisual } from "@/features/media/MediaAssetVisual";
import { assetPreview, isMediaKind, mediaKindLabel } from "@/features/media/mediaAssets";
import { shouldIsolateOverlayUndo } from "@/lib/uiTargets";
import {
  referenceKindAdmission,
  referenceMediaKinds,
  referenceRoleSummary,
  type ReferenceKindAdmission,
  type ReferenceRoleSlot,
} from "./draftFormHelpers";

type ReferenceSource = "canvas" | "project" | "library" | "local";
type LibraryScopeFilter = "all" | "project" | "global";

export type ReferenceAssetChoice = {
  nodeID?: string;
  assetID: string;
  kind: string;
  name: string;
  assetName?: string;
  media?: MediaPreview | null;
};

export function canvasNodeReferenceChoices(nodes: readonly CanvasNode[]): ReferenceAssetChoice[] {
  const choices: ReferenceAssetChoice[] = [];
  for (const { node } of nodes) {
    if (node.type === "text" || !node.current_asset_id) continue;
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
      return { choice, index, matches: nameMatches || assetMatches, nameMatches };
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
  return formatApiError(error, "library", "读取参考素材失败");
}

const REFERENCE_SOURCES = [
  { value: "canvas", label: "画布节点" },
  { value: "project", label: "本项目素材" },
  { value: "library", label: "资源库" },
  { value: "local", label: "本地上传" },
] as const;

const RESOURCE_REFRESH_DEBOUNCE_MS = 100;

export interface ReferencePickerProps {
  open: boolean;
  suspended?: boolean;
  projectID: string;
  targetNodeName: string;
  modeLabel: string;
  referenceAdmission: DraftReferenceAdmission | undefined;
  reservedKinds?: Record<string, number>;
  referenceRoleSlots: readonly ReferenceRoleSlot[];
  onOpenChange: (open: boolean) => void;
  onChoose: (asset: { id: string; kind: string }) => Promise<void>;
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
  onOpenChange,
  ...panelProps
}: ReferencePickerProps): React.JSX.Element {
  const visible = open && !suspended;
  return (
    <Dialog
      open={visible}
      onOpenChange={(nextOpen) => {
        if (!suspended) onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        className="reference-picker-dialog"
        finalFocus={!suspended}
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
            title={<DialogTitle>添加参考素材</DialogTitle>}
            description={<DialogDescription>选择用于当前输入模式的媒体参考</DialogDescription>}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
});

export function ReferencePickerPanel({
  open,
  suspended = false,
  projectID,
  targetNodeName,
  modeLabel,
  referenceAdmission,
  reservedKinds = EMPTY_RESERVED,
  referenceRoleSlots,
  onOpenChange,
  onChoose,
  onChooseLibraryItem,
  onChoosePath,
  title,
  description,
}: ReferencePickerPanelProps): React.JSX.Element {
  const [source, setSource] = useState<ReferenceSource>("canvas");
  const [libraryScope, setLibraryScope] = useState<LibraryScopeFilter>("all");
  const [query, setQuery] = useState("");
  const [choices, setChoices] = useState<ReferenceAssetChoice[]>([]);
  const [libraryItems, setLibraryItems] = useState<AssetItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState("");

  useReferenceSources({
    open,
    setSource,
    setLibraryScope,
    setQuery,
    setError,
    source,
    setRefreshTick,
    suspended,
    onOpenChange,
    setChoices,
    setLibraryItems,
    setLoading,
    projectID,
    refreshTick,
  });

  const { upload, choose, chooseLibraryItem } = createReferencePickerActions({
    setChoosing,
    onChoose,
    setError,
    onOpenChange,
    onChooseLibraryItem,
    onChoosePath,
  });

  const kinds = referenceMediaKinds.map((kind) =>
    referenceKindAdmission(referenceAdmission, kind, reservedKinds[kind] ?? 0),
  );
  const kindByValue = new Map<string, ReferenceKindAdmission>(
    kinds.map((kind) => [kind.kind, kind]),
  );
  const rejectionForKind = (kind: string) =>
    kindByValue.get(kind)?.rejection ?? "当前输入模式不接受该媒体类型";
  const canSwitchLocal = kinds.some((kind) => kind.canAdd);
  const reservedTotal = Object.values(reservedKinds).reduce(
    (total, count) => total + Math.max(0, Math.trunc(count)),
    0,
  );
  const clearFilters = () => {
    setQuery("");
    setLibraryScope("all");
  };

  return (
    <>
      <header className="reference-picker-header">
        <div>
          {title}
          {description}
        </div>
        <button type="button" aria-label="关闭参考素材窗口" onClick={() => onOpenChange(false)}>
          <XIcon size={17} />
        </button>
      </header>

      <ReferenceContextSummary
        targetNodeName={targetNodeName}
        modeLabel={modeLabel}
        kinds={kinds}
        roleSlots={referenceRoleSlots}
        reservedTotal={reservedTotal}
      />

      {source !== "local" ? (
        <ReferenceSearch query={query} onChange={setQuery} onClear={() => setQuery("")} />
      ) : null}

      <ReferencePickerTabs
        source={source}
        onSourceChange={setSource}
        choices={choices}
        libraryItems={libraryItems}
        libraryScope={libraryScope}
        onLibraryScopeChange={setLibraryScope}
        loading={loading}
        query={query}
        rejectionForKind={rejectionForKind}
        choosing={choosing}
        canSwitchLocal={canSwitchLocal}
        onClearFilters={clearFilters}
        onChoose={choose}
        onChooseLibraryItem={chooseLibraryItem}
        localReady={referenceAdmission?.ready === true}
        kinds={kinds}
        onUpload={upload}
      />
      {error ? (
        <p className="reference-picker-error" role="alert">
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
  onChooseLibraryItem: (item: AssetItem) => Promise<void>;
  localReady: boolean;
  kinds: readonly ReferenceKindAdmission[];
  onUpload: () => Promise<void>;
}

function ReferencePickerTabs({
  source,
  onSourceChange,
  choices,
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
  onChooseLibraryItem,
  localReady,
  kinds,
  onUpload,
}: ReferencePickerTabsProps) {
  return (
    <Tabs
      className="reference-picker-sources"
      value={source}
      onValueChange={(value) => onSourceChange(value as ReferenceSource)}
    >
      <TabsList className="reference-picker-tabs" aria-label="参考素材来源">
        {REFERENCE_SOURCES.map((item) => (
          <TabsTab key={item.value} value={item.value} data-testid={`reference-tab-${item.value}`}>
            {item.label}
          </TabsTab>
        ))}
      </TabsList>

      <TabsPanel value="canvas" className="reference-picker-panel">
        <AssetChoices
          choices={choices}
          loading={loading}
          query={query}
          rejectionForKind={rejectionForKind}
          choosing={choosing}
          canSwitchLocal={canSwitchLocal}
          empty="画布上暂无媒体节点"
          onClearFilter={onClearFilters}
          onSwitchLocal={() => onSourceChange("local")}
          onChoose={(choice) => onChoose({ id: choice.assetID, kind: choice.kind })}
        />
      </TabsPanel>
      <TabsPanel value="project" className="reference-picker-panel">
        <AssetChoices
          choices={choices}
          loading={loading}
          query={query}
          rejectionForKind={rejectionForKind}
          choosing={choosing}
          canSwitchLocal={canSwitchLocal}
          empty="项目内暂无媒体素材"
          onClearFilter={onClearFilters}
          onSwitchLocal={() => onSourceChange("local")}
          onChoose={(choice) => onChoose({ id: choice.assetID, kind: choice.kind })}
        />
      </TabsPanel>
      <TabsPanel value="library" className="reference-picker-panel">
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
      </TabsPanel>
      <TabsPanel value="local" className="reference-picker-panel">
        {renderLocalUploadContent({
          ready: localReady,
          kinds,
          choosing,
          upload: onUpload,
        })}
      </TabsPanel>
    </Tabs>
  );
}

interface RenderLocalUploadContentOptions {
  ready: boolean;
  kinds: readonly ReferenceKindAdmission[];
  choosing: boolean;
  upload: () => Promise<void>;
}

function renderLocalUploadContent({
  ready,
  kinds,
  choosing,
  upload,
}: RenderLocalUploadContentOptions): ReactNode {
  const accepted = kinds.filter((kind) => kind.accepted);
  const addable = kinds.filter((kind) => kind.canAdd);
  if (!ready) {
    return <PickerEmpty icon={<Upload size={22} />} title="节点草稿尚未加载" detail="请稍后重试" />;
  }
  if (!accepted.length) {
    return (
      <PickerEmpty
        icon={<Upload size={22} />}
        title="当前输入模式不支持媒体参考"
        detail="请切换输入模式后重试"
      />
    );
  }
  if (!addable.length) {
    const blocker = accepted.find((kind) => !kind.canAdd);
    return (
      <PickerEmpty
        icon={<Upload size={22} />}
        title={blocker?.status === "no-role" ? "没有可用的参考角色" : "当前输入模式的参考配额已满"}
        detail="请先移除已有参考或切换输入模式"
      />
    );
  }
  return (
    <button
      className="reference-local-upload"
      type="button"
      disabled={choosing}
      onClick={() => void upload()}
    >
      {choosing ? <LoaderCircle className="spin" size={22} /> : <Upload size={22} />}
      <span>选择本地媒体文件</span>
      <small>{supportedMediaText(kinds)}</small>
    </button>
  );
}

interface CreateReferencePickerActionsOptions {
  setChoosing: Dispatch<SetStateAction<boolean>>;
  onChoose: (asset: { id: string; kind: string }) => Promise<void>;
  setError: Dispatch<SetStateAction<string>>;
  onOpenChange: (open: boolean) => void;
  onChooseLibraryItem: (item: AssetItem) => Promise<void>;
  onChoosePath: (path: string) => Promise<void>;
}

function createReferencePickerActions({
  setChoosing,
  onChoose,
  setError,
  onOpenChange,
  onChooseLibraryItem,
  onChoosePath,
}: CreateReferencePickerActionsOptions) {
  const choose = async (asset: { id: string; kind: string }) => {
    setChoosing(true);
    try {
      await onChoose(asset);
      setError("");
      onOpenChange(false);
      return true;
    } catch (cause) {
      setError(referencePickerErrorMessage(cause));
      return false;
    } finally {
      setChoosing(false);
    }
  };

  const chooseLibraryItem = async (item: AssetItem) => {
    setChoosing(true);
    try {
      await onChooseLibraryItem(item);
      setError("");
      onOpenChange(false);
    } catch (cause) {
      setError(referencePickerErrorMessage(cause));
    } finally {
      setChoosing(false);
    }
  };

  const upload = async () => {
    setChoosing(true);
    try {
      const path = await api.mediaFiles.chooseMedia();
      if (!path) return;
      await onChoosePath(path);
      setError("");
      onOpenChange(false);
    } catch (cause) {
      setError(referencePickerErrorMessage(cause));
    } finally {
      setChoosing(false);
    }
  };
  return { upload, choose, chooseLibraryItem };
}

interface SourceSessionCache {
  projectID: string;
  canvas?: ReferenceAssetChoice[];
  project?: ReferenceAssetChoice[];
  library?: AssetItem[];
  generations: { canvas: number; project: number; library: number };
}

function createSourceSessionCache(projectID: string): SourceSessionCache {
  return { projectID, generations: { canvas: 0, project: 0, library: 0 } };
}

interface UseReferenceSourcesOptions {
  open: boolean;
  setSource: Dispatch<SetStateAction<ReferenceSource>>;
  setLibraryScope: Dispatch<SetStateAction<LibraryScopeFilter>>;
  setQuery: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<string>>;
  source: ReferenceSource;
  setRefreshTick: Dispatch<SetStateAction<number>>;
  suspended: boolean;
  onOpenChange: (open: boolean) => void;
  setChoices: Dispatch<SetStateAction<ReferenceAssetChoice[]>>;
  setLibraryItems: Dispatch<SetStateAction<AssetItem[]>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  projectID: string;
  refreshTick: number;
}

function useReferenceSources({
  open,
  setSource,
  setLibraryScope,
  setQuery,
  setError,
  source,
  setRefreshTick,
  suspended,
  onOpenChange,
  setChoices,
  setLibraryItems,
  setLoading,
  projectID,
  refreshTick,
}: UseReferenceSourcesOptions) {
  const cacheRef = useRef<SourceSessionCache>(createSourceSessionCache(projectID));

  useEffect(() => {
    if (!open) return;
    cacheRef.current = createSourceSessionCache(projectID);
    setSource("canvas");
    setLibraryScope("all");
    setQuery("");
    setError("");
  }, [open, projectID, setError, setLibraryScope, setQuery, setSource]);

  useEffect(() => {
    if (!open) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeResourceChanges((change) => {
      let relevant = false;
      if (change.resource === "node") {
        cacheRef.current.canvas = undefined;
        cacheRef.current.generations.canvas += 1;
        relevant = source === "canvas";
      } else if (change.resource === "asset") {
        cacheRef.current.project = undefined;
        cacheRef.current.generations.project += 1;
        relevant = source === "project";
      } else if (change.resource === "library") {
        cacheRef.current.library = undefined;
        cacheRef.current.generations.library += 1;
        relevant = source === "library";
      }
      if (!relevant) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        setRefreshTick((current) => current + 1);
      }, RESOURCE_REFRESH_DEBOUNCE_MS);
    });
    return () => {
      unsubscribe();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [open, setRefreshTick, source]);

  useEffect(() => {
    if (suspended && open) onOpenChange(false);
  }, [onOpenChange, open, suspended]);

  useEffect(() => {
    if (!open || (source !== "canvas" && source !== "project" && source !== "library")) {
      setChoices([]);
      setLibraryItems([]);
      setLoading(false);
      return;
    }
    if (cacheRef.current.projectID !== projectID) {
      cacheRef.current = createSourceSessionCache(projectID);
    }
    const cache = cacheRef.current;
    const cached = readCachedSource(cache, source);
    if (cached) {
      setChoices(cached.choices);
      setLibraryItems(cached.libraryItems);
      setLoading(false);
      return;
    }

    let active = true;
    const generation = cache.generations[source];
    setLoading(true);
    void fetchReferenceSource(source, projectID)
      .then((loaded) => {
        if (!active) return;
        if (cacheRef.current === cache && cache.generations[source] === generation) {
          writeCachedSource(cache, source, loaded);
        }
        setChoices(loaded.choices);
        setLibraryItems(loaded.libraryItems);
      })
      .catch((cause) => {
        if (active) setError(referencePickerErrorMessage(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, projectID, refreshTick, setChoices, setError, setLibraryItems, setLoading, source]);
}

function readCachedSource(
  cache: SourceSessionCache,
  source: Exclude<ReferenceSource, "local">,
): { choices: ReferenceAssetChoice[]; libraryItems: AssetItem[] } | undefined {
  if (source === "canvas" && cache.canvas) return { choices: cache.canvas, libraryItems: [] };
  if (source === "project" && cache.project) return { choices: cache.project, libraryItems: [] };
  if (source === "library" && cache.library) return { choices: [], libraryItems: cache.library };
  return undefined;
}

function writeCachedSource(
  cache: SourceSessionCache,
  source: Exclude<ReferenceSource, "local">,
  loaded: { choices: ReferenceAssetChoice[]; libraryItems: AssetItem[] },
): void {
  if (source === "canvas") cache.canvas = loaded.choices;
  else if (source === "project") cache.project = loaded.choices;
  else cache.library = loaded.libraryItems;
}

async function fetchReferenceSource(
  source: Exclude<ReferenceSource, "local">,
  projectID: string,
): Promise<{ choices: ReferenceAssetChoice[]; libraryItems: AssetItem[] }> {
  if (source === "project") {
    const values = await api.assets.listProjectAssets(projectID);
    const nextChoices = values
      .filter((asset) => isMediaKind(asset.kind))
      .map((asset) => ({
        assetID: asset.id,
        kind: asset.kind,
        name: asset.name,
        media: assetPreview(asset),
      }));
    return { choices: nextChoices, libraryItems: [] };
  }
  if (source === "canvas") {
    const canvas = await api.projects.getCanvas(projectID);
    const nextChoices = canvasNodeReferenceChoices(canvas.nodes);
    return { choices: nextChoices, libraryItems: [] };
  }
  const items = await api.library.listMediaItems(projectID);
  const libraryValues = items.filter((item) => isMediaKind(item.kind));
  return { choices: [], libraryItems: libraryValues };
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
  const inputID = useId();
  return (
    <div className="reference-picker-search" role="search">
      <label className="sr-only" htmlFor={inputID}>
        搜索参考素材
      </label>
      <Search size={15} aria-hidden="true" />
      <input
        id={inputID}
        data-testid="reference-search-input"
        type="search"
        value={query}
        placeholder="按名称搜索"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
      />
      {query ? (
        <button
          className="reference-picker-search-clear"
          type="button"
          data-testid="reference-search-clear"
          aria-label="清空搜索"
          title="清空搜索"
          onClick={onClear}
        >
          <XIcon size={14} />
        </button>
      ) : null}
    </div>
  );
}

function ReferenceContextSummary({
  targetNodeName,
  modeLabel,
  kinds,
  roleSlots,
  reservedTotal,
}: {
  targetNodeName: string;
  modeLabel: string;
  kinds: readonly ReferenceKindAdmission[];
  roleSlots: readonly ReferenceRoleSlot[];
  reservedTotal: number;
}): React.JSX.Element {
  const ready = kinds[0]?.ready === true;
  const accepted = kinds.filter((kind) => kind.accepted);
  const roleSummary = referenceRoleSummary(roleSlots);
  let quotaContent: React.ReactNode;
  if (!ready) {
    quotaContent = <span className="reference-picker-quota-note">参考配额尚未就绪</span>;
  } else if (accepted.length) {
    quotaContent = accepted.map((kind) => <ReferenceQuotaChip key={kind.kind} state={kind} />);
  } else {
    quotaContent = <span className="reference-picker-quota-note">当前输入模式不支持媒体参考</span>;
  }
  return (
    <div
      className="reference-picker-context"
      data-testid="reference-picker-context"
      role="group"
      aria-label="参考上下文"
    >
      <p className="reference-picker-target">
        <span>目标节点</span>
        <strong>{targetNodeName || "未命名节点"}</strong>
        <span className="reference-picker-context-divider" aria-hidden="true" />
        <span>输入模式</span>
        <strong>{modeLabel || "未选择"}</strong>
      </p>
      <div className="reference-picker-quota-row">
        {quotaContent}
        {reservedTotal > 0 ? (
          <span className="reference-picker-reserved" data-testid="reference-reserved-count">
            {reservedTotal} 个参考正在提交
          </span>
        ) : null}
      </div>
      {roleSummary ? (
        <p className="reference-picker-role-summary" data-testid="reference-role-summary">
          {roleSummary}
        </p>
      ) : null}
    </div>
  );
}

function supportedMediaText(kinds: readonly ReferenceKindAdmission[]): string {
  const accepted = kinds.filter((kind) => kind.accepted);
  const addable = kinds.filter((kind) => kind.canAdd);
  if (!accepted.length) return "当前输入模式不支持媒体参考";
  if (!addable.length) return "当前输入模式的参考配额已满";
  const labels = addable.map((kind) => mediaKindLabel(kind.kind));
  if (addable.length < accepted.length) return `仍可添加${labels.join("、")}`;
  if (labels.length === 1) return `支持${labels[0]}`;
  return `支持${labels.slice(0, -1).join("、")}与${labels[labels.length - 1]}`;
}

function ReferenceQuotaChip({ state }: { state: ReferenceKindAdmission }): React.JSX.Element {
  let value: React.ReactNode;
  if (state.status === "no-role") {
    value = <span>无可用角色</span>;
  } else if (!state.hasLimit) {
    value = <span>不限</span>;
  } else if (state.remaining === 0) {
    value = <span>已满</span>;
  } else {
    value = (
      <span>
        剩余 <b>{state.remaining}</b>
      </span>
    );
  }
  return (
    <span
      className="reference-picker-quota"
      data-testid={`reference-quota-${state.kind}`}
      data-state={state.status}
      title={`${mediaKindLabel(state.kind)}参考：已用 ${state.used + state.reserved}${
        state.hasLimit ? `，上限 ${state.limit}` : "，不限"
      }`}
    >
      <span>{mediaKindLabel(state.kind)}</span>
      {value}
    </span>
  );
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
        title="正在读取资源库"
        detail=""
      />
    );
  }
  if (!items.length) {
    return <PickerEmpty icon={<Library size={24} />} title="资源库暂无媒体素材" detail="" />;
  }

  return (
    <div className="reference-library-view">
      <div className="reference-library-toolbar">
        <div className="reference-library-scopes" role="group" aria-label="资源库范围">
          {(
            [
              ["all", "全部", "reference-library-scope-all"],
              ["project", "项目资源库", "reference-library-scope-project"],
              ["global", "全局资源库", "reference-library-scope-global"],
            ] as const
          ).map(([value, label, testID]) => (
            <button
              key={value}
              type="button"
              className={scopeFilter === value ? "is-active" : ""}
              aria-pressed={scopeFilter === value}
              data-testid={testID}
              onClick={() => onScopeFilterChange(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="reference-library-count">{filteredItems.length} 项</span>
      </div>
      {filteredItems.length ? (
        <div className="reference-picker-grid">
          {filteredItems.map((item, index) => {
            const rejection = rejectionForKind(item.kind);
            const reasonID = `reference-library-reason-${item.id}-${index}`;
            return (
              <button
                key={item.id}
                type="button"
                className="reference-picker-item"
                data-testid={`reference-library-item-${item.id}`}
                data-asset-id={item.id}
                data-blocked={rejection ? "true" : undefined}
                aria-disabled={rejection ? "true" : undefined}
                aria-describedby={rejection ? reasonID : undefined}
                title={rejection || undefined}
                disabled={choosing}
                onClick={() => {
                  if (rejection) return;
                  void onChoose(item);
                }}
              >
                <span className="reference-picker-visual">
                  <MediaAssetVisual kind={item.kind} media={item.media} name={item.name} />
                </span>
                <span className="reference-picker-copy">
                  <strong>{item.name}</strong>
                  <span className="reference-picker-meta">
                    <small className="reference-picker-scope">
                      {item.scope === "global" ? "全局" : "项目"}
                    </small>
                    <small id={rejection ? reasonID : undefined} className="reference-picker-kind">
                      {rejection || mediaKindLabel(item.kind)}
                    </small>
                  </span>
                </span>
              </button>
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
  if (loading) {
    return (
      <PickerEmpty
        icon={<LoaderCircle className="spin" size={22} />}
        title="正在读取素材"
        detail=""
      />
    );
  }
  if (!choices.length) {
    return <PickerEmpty icon={<Library size={24} />} title={empty} detail="" />;
  }
  const visibleChoices = filterReferenceChoices(choices, query);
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
    <div className="reference-picker-grid">
      {visibleChoices.map((choice, index) => {
        const rejection = rejectionForKind(choice.kind);
        const reasonID = `reference-reason-${choice.nodeID ?? choice.assetID}-${index}`;
        return (
          <button
            key={`${choice.nodeID ?? choice.assetID}-${index}`}
            type="button"
            className="reference-picker-item"
            data-testid={`reference-asset-${choice.assetID}`}
            data-node-id={choice.nodeID}
            data-asset-id={choice.assetID}
            data-blocked={rejection ? "true" : undefined}
            aria-disabled={rejection ? "true" : undefined}
            aria-describedby={rejection ? reasonID : undefined}
            title={rejection || undefined}
            disabled={choosing}
            onClick={() => {
              if (rejection) return;
              void onChoose(choice);
            }}
          >
            <span className="reference-picker-visual">
              <MediaAssetVisual kind={choice.kind} media={choice.media} name={choice.name} />
            </span>
            <span className="reference-picker-copy">
              <strong>{choice.name}</strong>
              <small id={rejection ? reasonID : undefined} className="reference-picker-kind">
                {rejection || referenceChoiceCaption(choice)}
              </small>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function referenceChoiceCaption(choice: ReferenceAssetChoice): string {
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
  return (
    <div
      className="reference-picker-empty reference-picker-filter-empty"
      data-testid="reference-filter-empty"
    >
      <span>
        <Search size={24} />
      </span>
      <strong>没有匹配的参考素材</strong>
      <small>换一个名称，或清空筛选后重试</small>
      <div className="reference-picker-empty-actions">
        <button type="button" data-testid="reference-filter-clear" onClick={onClear}>
          清空筛选
        </button>
        <button
          type="button"
          data-testid="reference-filter-local"
          disabled={!canSwitchLocal}
          title={canSwitchLocal ? undefined : "当前没有可加入的媒体类型"}
          onClick={onSwitchLocal}
        >
          切换本地上传
        </button>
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
    <div className="reference-picker-empty">
      <span>{icon}</span>
      <strong>{title}</strong>
      {detail ? <small>{detail}</small> : null}
    </div>
  );
}
