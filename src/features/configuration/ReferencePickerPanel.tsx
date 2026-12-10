import type { Dispatch, ReactNode, SetStateAction } from "react";
import { memo, useEffect, useId, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Divider } from "@/components/ui/divider";
import { InputWell } from "@/components/ui/input-well";
import { MediaFrame } from "@/components/ui/media-frame";
import { Surface } from "@/components/ui/surface";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { Library, LoaderCircle, Search, Upload, XIcon } from "@/components/ui/icons";
import { cn } from "@/lib/utils";
import {
  api,
  formatApiError,
  type AssetItem,
  type CanvasNode,
  type DraftReferenceAdmission,
  type MediaPreview,
} from "@/api/client";
import { EnsureQueryClientProvider, fetchWithTopicFreshness, queryKeys } from "@/api/queries";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { assetPreview, isMediaKind, mediaKindLabel } from "@/lib/mediaAssets";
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
        className="reference-picker-dialog flex! h-[min(580px,calc(100vh-48px))] w-[min(820px,100%)]! flex-col gap-3.5 overflow-hidden! rounded-xl! px-5! py-[18px]!"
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
  const [choosing, setChoosing] = useState(false);
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    if (!open) return;
    setSource("canvas");
    setLibraryScope("all");
    setQuery("");
    setActionError("");
  }, [open, projectID]);

  useEffect(() => {
    if (suspended && open) onOpenChange(false);
  }, [onOpenChange, open, suspended]);

  const canvasQuery = useQuery({
    queryKey: [...queryKeys.projects.all, "canvas", projectID] as const,
    queryFn: () =>
      fetchWithTopicFreshness("tasks", async () =>
        canvasNodeReferenceChoices((await api.projects.getCanvas(projectID)).nodes),
      ),
    enabled: open && source === "canvas",
  });
  const projectAssetsQuery = useQuery({
    queryKey: queryKeys.library.projectAssets(projectID),
    queryFn: async () =>
      (await api.assets.listProjectAssets(projectID)).filter((asset) => isMediaKind(asset.kind)),
    enabled: open && source === "project",
  });
  const libraryItemsQuery = useQuery({
    queryKey: queryKeys.library.mediaItems(projectID),
    queryFn: async () =>
      (await api.library.listMediaItems(projectID)).filter((item) => isMediaKind(item.kind)),
    enabled: open && source === "library",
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

  let choices: ReferenceAssetChoice[] = [];
  if (source === "canvas") {
    choices = canvasQuery.data ?? [];
  } else if (source === "project") {
    choices = projectChoices;
  }
  const libraryItems = source === "library" ? (libraryItemsQuery.data ?? []) : [];
  const loading =
    (source === "canvas" && canvasQuery.isPending) ||
    (source === "project" && projectAssetsQuery.isPending) ||
    (source === "library" && libraryItemsQuery.isPending);

  let queryError = "";
  if (source === "canvas" && canvasQuery.isError) {
    queryError = referencePickerErrorMessage(canvasQuery.error);
  } else if (source === "project" && projectAssetsQuery.isError) {
    queryError = referencePickerErrorMessage(projectAssetsQuery.error);
  } else if (source === "library" && libraryItemsQuery.isError) {
    queryError = referencePickerErrorMessage(libraryItemsQuery.error);
  }
  const error = actionError || queryError;

  const kinds = referenceMediaKinds.map((kind) =>
    referenceKindAdmission(referenceAdmission, kind, reservedKinds[kind] ?? 0),
  );
  const kindByValue = new Map<string, ReferenceKindAdmission>(
    kinds.map((kind) => [kind.kind, kind]),
  );
  const addableKinds = kinds.filter((kind) => kind.canAdd);
  const imageOnlyUpload = addableKinds.length === 1 && addableKinds[0]?.kind === "image";

  const { upload, choose, chooseLibraryItem } = createReferencePickerActions({
    setChoosing,
    imageOnlyUpload,
    onChoose,
    setError: setActionError,
    onOpenChange,
    onChooseLibraryItem,
    onChoosePath,
  });

  const rejectionForKind = (kind: string) =>
    kindByValue.get(kind)?.rejection ?? "当前输入模式不接受该媒体类型";
  const canSwitchLocal = addableKinds.length > 0;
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
      <header className="flex items-start justify-between gap-4">
        <div className="[&_h2]:m-0 [&_h2]:text-[15px] [&_h2]:font-semibold [&_p]:m-0 [&_p]:mt-1 [&_p]:text-xs [&_p]:leading-normal [&_p]:text-ink-muted">
          {title}
          {description}
        </div>
        <Button
          variant="icon"
          size="sm"
          className="size-[30px]! shrink-0 bg-interactive-rest! text-ink-secondary! hover:bg-interactive-active! hover:text-ink-primary!"
          aria-label="关闭参考素材窗口"
          onClick={() => onOpenChange(false)}
        >
          <XIcon size={17} />
        </Button>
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
        onSourceChange={(nextSource) => {
          setActionError("");
          setSource(nextSource);
        }}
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
      className="flex min-h-0 flex-1 flex-col gap-3"
      value={source}
      onValueChange={(value) => onSourceChange(value as ReferenceSource)}
    >
      <TabsList
        className="inline-flex w-fit gap-1 rounded-sm bg-input p-1"
        aria-label="参考素材来源"
      >
        {REFERENCE_SOURCES.map((item) => (
          <TabsTab key={item.value} value={item.value} data-testid={`reference-tab-${item.value}`}>
            {item.label}
          </TabsTab>
        ))}
      </TabsList>

      <TabsPanel
        value="canvas"
        className="reference-picker-panel flex min-h-0 flex-1 flex-col overflow-auto"
      >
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
      <TabsPanel
        value="project"
        className="reference-picker-panel flex min-h-0 flex-1 flex-col overflow-auto"
      >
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
      <TabsPanel
        value="library"
        className="reference-picker-panel flex min-h-0 flex-1 flex-col overflow-auto"
      >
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
      <TabsPanel
        value="local"
        className="reference-picker-panel flex min-h-0 flex-1 flex-col overflow-auto"
      >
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
      className="reference-local-upload flex min-h-[230px] w-full cursor-pointer flex-col items-center justify-center gap-[7px] rounded-lg border border-dashed border-interactive-strong bg-interactive-subtle/50 text-ink-secondary transition-colors hover:border-border-emphasis hover:bg-interactive-rest hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-45"
      data-testid="reference-local-upload"
      type="button"
      disabled={choosing}
      onClick={() => void upload()}
    >
      {choosing ? <LoaderCircle className="spin" size={22} /> : <Upload size={22} />}
      <span className="text-[13px] font-semibold">选择本地媒体文件</span>
      <small className="text-[11px] text-ink-muted">{supportedMediaText(kinds)}</small>
    </button>
  );
}

interface CreateReferencePickerActionsOptions {
  setChoosing: Dispatch<SetStateAction<boolean>>;
  imageOnlyUpload: boolean;
  onChoose: (asset: { id: string; kind: string }) => Promise<void>;
  setError: Dispatch<SetStateAction<string>>;
  onOpenChange: (open: boolean) => void;
  onChooseLibraryItem: (item: AssetItem) => Promise<void>;
  onChoosePath: (path: string) => Promise<void>;
}

function createReferencePickerActions({
  setChoosing,
  imageOnlyUpload,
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
      const path = imageOnlyUpload
        ? await api.mediaFiles.chooseImage()
        : await api.mediaFiles.chooseMedia();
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
    <div className="flex-none" role="search">
      <label className="sr-only" htmlFor={inputID}>
        搜索参考素材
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
        placeholder="按名称搜索"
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
              aria-label="清空搜索"
              title="清空搜索"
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
    quotaContent = <span className="text-[11px] text-ink-muted">参考配额尚未就绪</span>;
  } else if (accepted.length) {
    quotaContent = accepted.map((kind) => <ReferenceQuotaChip key={kind.kind} state={kind} />);
  } else {
    quotaContent = <span className="text-[11px] text-ink-muted">当前输入模式不支持媒体参考</span>;
  }
  return (
    <Surface
      variant="sunken"
      radius="md"
      rim="resting"
      className="grid flex-none gap-[7px] bg-input/60 px-3 py-2.5"
      data-testid="reference-picker-context"
      role="group"
      aria-label="参考上下文"
    >
      <div className="flex flex-wrap items-baseline gap-x-[7px] gap-y-1 text-xs text-ink-muted">
        <span>目标节点</span>
        <strong className="max-w-[220px] truncate font-semibold text-ink-primary">
          {targetNodeName || "未命名节点"}
        </strong>
        <Divider orientation="vertical" className="mx-[3px] h-2.5 bg-interactive-active" />
        <span>输入模式</span>
        <strong className="max-w-[320px] truncate font-semibold text-ink-primary">
          {modeLabel || "未选择"}
        </strong>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {quotaContent}
        {reservedTotal > 0 ? (
          <span className="text-[11px] text-ink-muted" data-testid="reference-reserved-count">
            {reservedTotal} 个参考正在提交
          </span>
        ) : null}
      </div>
      {roleSummary ? (
        <p
          className="m-0 text-[11px] tabular-nums text-ink-secondary"
          data-testid="reference-role-summary"
        >
          {roleSummary}
        </p>
      ) : null}
    </Surface>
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

const QUOTA_CHIP_VARIANTS: Record<string, "danger" | "warning" | "status"> = {
  full: "danger",
  "no-role": "warning",
};

function ReferenceQuotaChip({ state }: { state: ReferenceKindAdmission }): React.JSX.Element {
  const chipVariant = QUOTA_CHIP_VARIANTS[state.status] ?? "status";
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
        剩余 <b className="font-semibold text-ink-primary">{state.remaining}</b>
      </span>
    );
  }
  return (
    <Chip
      variant={chipVariant}
      size="xs"
      tabular
      className="h-[22px] gap-[5px] px-2 font-sans font-normal ring-0"
      data-testid={`reference-quota-${state.kind}`}
      data-state={state.status}
      title={`${mediaKindLabel(state.kind)}参考：已用 ${state.used + state.reserved}${
        state.hasLimit ? `，上限 ${state.limit}` : "，不限"
      }`}
    >
      <span className={chipVariant === "status" ? "text-ink-muted" : undefined}>
        {mediaKindLabel(state.kind)}
      </span>
      {value}
    </Chip>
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
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex gap-[5px]" role="group" aria-label="资源库范围">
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
              className={cn(
                "h-7 cursor-pointer rounded-pill border-0 px-3 text-xs transition-colors",
                scopeFilter === value
                  ? "bg-interactive-active font-semibold text-ink-primary"
                  : "bg-interactive-rest font-medium text-ink-secondary hover:bg-interactive-hover hover:text-ink-primary",
              )}
              aria-pressed={scopeFilter === value}
              data-testid={testID}
              onClick={() => onScopeFilterChange(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="font-mono text-[11px] tabular-nums text-ink-muted">
          {filteredItems.length} 项
        </span>
      </div>
      {filteredItems.length ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(215px,1fr))] content-start gap-2.5">
          {filteredItems.map((item, index) => {
            const rejection = rejectionForKind(item.kind);
            const reasonID = `reference-library-reason-${item.id}-${index}`;
            return (
              <button
                key={item.id}
                type="button"
                className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-md border border-border-subtle bg-interactive-subtle p-[9px] text-left text-ink-primary transition-colors hover:not-data-[blocked=true]:border-interactive-strong hover:not-data-[blocked=true]:bg-interactive-rest data-[blocked=true]:cursor-not-allowed data-[blocked=true]:border-status-failed-border data-[blocked=true]:opacity-72"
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
                      {item.scope === "global" ? "全局" : "项目"}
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
    <div className="grid grid-cols-[repeat(auto-fill,minmax(215px,1fr))] content-start gap-2.5">
      {visibleChoices.map((choice, index) => {
        const rejection = rejectionForKind(choice.kind);
        const reasonID = `reference-reason-${choice.nodeID ?? choice.assetID}-${index}`;
        return (
          <button
            key={`${choice.nodeID ?? choice.assetID}-${index}`}
            type="button"
            className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-md border border-border-subtle bg-interactive-subtle p-[9px] text-left text-ink-primary transition-colors hover:not-data-[blocked=true]:border-interactive-strong hover:not-data-[blocked=true]:bg-interactive-rest data-[blocked=true]:cursor-not-allowed data-[blocked=true]:border-status-failed-border data-[blocked=true]:opacity-72"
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
            <MediaFrame
              as="span"
              radius="md"
              rim={false}
              className="size-[54px] flex-none bg-panel [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
            >
              <MediaAssetVisual kind={choice.kind} media={choice.media} name={choice.name} />
            </MediaFrame>
            <span className="grid min-w-0 gap-1">
              <strong className="truncate text-[12.5px] font-semibold">{choice.name}</strong>
              <small
                id={rejection ? reasonID : undefined}
                className={cn(
                  "truncate text-[11px]",
                  rejection ? "text-status-failed" : "text-ink-muted",
                )}
              >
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
      className="flex h-full min-h-[180px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-subtle p-5 text-center text-ink-muted"
      data-testid="reference-filter-empty"
    >
      <span className="grid place-items-center text-ink-secondary">
        <Search size={24} />
      </span>
      <strong className="text-[13px] font-semibold text-ink-secondary">没有匹配的参考素材</strong>
      <small className="text-xs text-ink-muted">换一个名称，或清空筛选后重试</small>
      <div className="mt-1 flex flex-wrap justify-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          className="h-[30px]! bg-interactive-rest! px-[13px]! text-xs! font-normal! text-ink-secondary! ring-1 ring-inset ring-interactive-active hover:bg-interactive-active! hover:text-ink-primary!"
          data-testid="reference-filter-clear"
          onClick={onClear}
        >
          清空筛选
        </Button>
        <Button
          variant="secondary"
          size="sm"
          className="h-[30px]! bg-interactive-rest! px-[13px]! text-xs! font-normal! text-ink-secondary! ring-1 ring-inset ring-interactive-active hover:bg-interactive-active! hover:text-ink-primary!"
          data-testid="reference-filter-local"
          disabled={!canSwitchLocal}
          title={canSwitchLocal ? undefined : "当前没有可加入的媒体类型"}
          onClick={onSwitchLocal}
        >
          切换本地上传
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
    <div className="flex h-full min-h-[180px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-subtle p-5 text-center text-ink-muted">
      <span className="grid place-items-center text-ink-secondary">{icon}</span>
      <strong className="text-[13px] font-semibold text-ink-secondary">{title}</strong>
      {detail ? <small className="text-xs text-ink-muted">{detail}</small> : null}
    </div>
  );
}
