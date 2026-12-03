import type { Dispatch, ReactNode, SetStateAction } from "react";
import { useEffect, useMemo, useState } from "react";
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

  const { sources } = useReferenceSources({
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

  const localUploadContent = renderLocalUploadContent({
    ready: referenceAdmission?.ready === true,
    kinds,
    choosing,
    upload,
  });

  return renderReferencePickerContent({
    title,
    description,
    onOpenChange,
    source,
    setSource,
    sources,
    choices,
    loading,
    query,
    setQuery,
    kinds,
    rejectionForKind,
    referenceRoleSlots,
    targetNodeName,
    modeLabel,
    reservedTotal,
    canSwitchLocal,
    clearFilters,
    choosing,
    choose,
    libraryItems,
    libraryScope,
    setLibraryScope,
    chooseLibraryItem,
    localUploadContent,
    error,
  });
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

interface RenderReferencePickerContentProps {
  title: ReactNode;
  description: ReactNode;
  onOpenChange: (open: boolean) => void;
  source: ReferenceSource;
  setSource: Dispatch<SetStateAction<ReferenceSource>>;
  sources: readonly [
    { readonly value: "canvas"; readonly label: "画布节点" },
    { readonly value: "project"; readonly label: "本项目素材" },
    { readonly value: "library"; readonly label: "资源库" },
    { readonly value: "local"; readonly label: "本地上传" },
  ];
  choices: ReferenceAssetChoice[];
  loading: boolean;
  query: string;
  setQuery: Dispatch<SetStateAction<string>>;
  kinds: readonly ReferenceKindAdmission[];
  rejectionForKind: (kind: string) => string;
  referenceRoleSlots: readonly ReferenceRoleSlot[];
  targetNodeName: string;
  modeLabel: string;
  reservedTotal: number;
  canSwitchLocal: boolean;
  clearFilters: () => void;
  choosing: boolean;
  choose: (asset: { id: string; kind: string }) => Promise<boolean>;
  libraryItems: AssetItem[];
  libraryScope: LibraryScopeFilter;
  setLibraryScope: Dispatch<SetStateAction<LibraryScopeFilter>>;
  chooseLibraryItem: (item: AssetItem) => Promise<void>;
  localUploadContent: ReactNode;
  error: string;
}

function renderReferencePickerContent({
  title,
  description,
  onOpenChange,
  source,
  setSource,
  sources,
  choices,
  loading,
  query,
  setQuery,
  kinds,
  rejectionForKind,
  referenceRoleSlots,
  targetNodeName,
  modeLabel,
  reservedTotal,
  canSwitchLocal,
  clearFilters,
  choosing,
  choose,
  libraryItems,
  libraryScope,
  setLibraryScope,
  chooseLibraryItem,
  localUploadContent,
  error,
}: RenderReferencePickerContentProps) {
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

      {renderReferencePickerTabs({
        source,
        setSource,
        sources,
        choices,
        loading,
        query,
        rejectionForKind,
        choosing,
        canSwitchLocal,
        clearFilters,
        choose,
        libraryItems,
        libraryScope,
        setLibraryScope,
        chooseLibraryItem,
        localUploadContent,
      })}
      {error ? (
        <p className="reference-picker-error" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

interface RenderReferencePickerTabsProps {
  source: ReferenceSource;
  setSource: Dispatch<SetStateAction<ReferenceSource>>;
  sources: RenderReferencePickerContentProps["sources"];
  choices: ReferenceAssetChoice[];
  loading: boolean;
  query: string;
  rejectionForKind: (kind: string) => string;
  choosing: boolean;
  canSwitchLocal: boolean;
  clearFilters: () => void;
  choose: (asset: { id: string; kind: string }) => Promise<boolean>;
  libraryItems: AssetItem[];
  libraryScope: LibraryScopeFilter;
  setLibraryScope: Dispatch<SetStateAction<LibraryScopeFilter>>;
  chooseLibraryItem: (item: AssetItem) => Promise<void>;
  localUploadContent: ReactNode;
}

function renderReferencePickerTabs({
  source,
  setSource,
  sources,
  choices,
  loading,
  query,
  rejectionForKind,
  choosing,
  canSwitchLocal,
  clearFilters,
  choose,
  libraryItems,
  libraryScope,
  setLibraryScope,
  chooseLibraryItem,
  localUploadContent,
}: RenderReferencePickerTabsProps) {
  return (
    <Tabs
      className="reference-picker-sources"
      value={source}
      onValueChange={(value) => setSource(value as ReferenceSource)}
    >
      <TabsList className="reference-picker-tabs" aria-label="参考素材来源">
        {sources.map((item) => (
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
          onClearFilter={clearFilters}
          onSwitchLocal={() => setSource("local")}
          onChoose={(choice) => choose({ id: choice.assetID, kind: choice.kind })}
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
          onClearFilter={clearFilters}
          onSwitchLocal={() => setSource("local")}
          onChoose={(choice) => choose({ id: choice.assetID, kind: choice.kind })}
        />
      </TabsPanel>
      <TabsPanel value="library" className="reference-picker-panel">
        <LibraryChoices
          items={libraryItems}
          scopeFilter={libraryScope}
          onScopeFilterChange={setLibraryScope}
          loading={loading}
          query={query}
          rejectionForKind={rejectionForKind}
          choosing={choosing}
          canSwitchLocal={canSwitchLocal}
          onClearFilter={clearFilters}
          onSwitchLocal={() => setSource("local")}
          onChoose={chooseLibraryItem}
        />
      </TabsPanel>
      <TabsPanel value="local" className="reference-picker-panel">
        {localUploadContent}
      </TabsPanel>
    </Tabs>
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
  useEffect(() => {
    if (!open) return;
    setSource("canvas");
    setLibraryScope("all");
    setQuery("");
    setError("");
  }, [open]);

  useEffect(() => {
    if (!open || source === "local") return;
    let resource = "library";
    if (source === "canvas") resource = "node";
    else if (source === "project") resource = "asset";
    return events.resourceChanged.on((change) => {
      if (change.resource !== resource) return;
      setRefreshTick((current) => current + 1);
    });
  }, [open, source]);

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
    let active = true;
    setLoading(true);
    void (async () => {
      let nextChoices: ReferenceAssetChoice[] = [];
      let libraryValues: AssetItem[] = [];
      if (source === "project") {
        const values = await Assets.listProjectAssets(projectID);
        nextChoices = values
          .filter((asset) => isMediaKind(asset.kind))
          .map((asset) => ({
            assetID: asset.id,
            kind: asset.kind,
            name: asset.name,
            media: assetPreview(asset),
          }));
      } else if (source === "canvas") {
        const canvas = await Projects.getCanvas(projectID);
        nextChoices = canvasNodeReferenceChoices(canvas.nodes);
      } else {
        libraryValues = await LibraryService.listMediaItems(projectID);
      }
      if (active) {
        setChoices(nextChoices);
        setLibraryItems(libraryValues.filter((item) => isMediaKind(item.kind)));
      }
    })()
      .catch((cause) => {
        if (active) setError(referencePickerErrorMessage(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, projectID, refreshTick, source]);

  const sources = useMemo(
    () =>
      [
        { value: "canvas", label: "画布节点" },
        { value: "project", label: "本项目素材" },
        { value: "library", label: "资源库" },
        { value: "local", label: "本地上传" },
      ] as const,
    [],
  );
  return { sources };
}
