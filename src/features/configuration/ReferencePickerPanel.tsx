import type { Dispatch, ReactNode, SetStateAction } from "react";
import { useEffect, useRef, useState } from "react";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { LoaderCircle, Upload, XIcon } from "@/components/ui/icons";
import {
  Assets,
  Library as LibraryService,
  MediaFiles,
  Projects,
  events,
  type AssetItem,
  type DraftReferenceAdmission,
} from "@/mygo";
import { assetPreview, isMediaKind } from "@/features/media/mediaAssets";
import { canvasNodeReferenceChoices, type ReferenceAssetChoice } from "./referenceChoices";
import {
  referenceKindAdmission,
  referenceMediaKinds,
  type ReferenceKindAdmission,
  type ReferenceRoleSlot,
} from "./referenceAdmission";
import {
  type LibraryScopeFilter,
  PickerEmpty,
  AssetChoices,
  LibraryChoices,
  ReferenceContextSummary,
  ReferenceSearch,
  referencePickerErrorMessage,
  supportedMediaText,
} from "./referencePickerChoices";

type ReferenceSource = "canvas" | "project" | "library" | "local";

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
  reservedKinds: Record<string, number>;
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

export function ReferencePickerPanel({
  open,
  suspended = false,
  projectID,
  targetNodeName,
  modeLabel,
  referenceAdmission,
  reservedKinds,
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
      const path = await MediaFiles.chooseMedia();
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
    const unsubscribe = events.resourceChanged.on((change) => {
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
        // 仅在所属缓存会话与 tab 失效代际未变时回写缓存，防止过期在途响应污染新失效的 tab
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
    const values = await Assets.listProjectAssets(projectID);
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
    const canvas = await Projects.getCanvas(projectID);
    const nextChoices = canvasNodeReferenceChoices(canvas.nodes);
    return { choices: nextChoices, libraryItems: [] };
  }
  const items = await LibraryService.listMediaItems(projectID);
  const libraryValues = items.filter((item) => isMediaKind(item.kind));
  return { choices: [], libraryItems: libraryValues };
}
