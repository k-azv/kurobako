import { useEffect, useMemo, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "../ui/dialog";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../ui/tabs";
import { Library, LoaderCircle, Upload, XIcon } from "../ui/icons";
import {
  Assets,
  Library as LibraryService,
  MediaFiles,
  Projects,
  events,
  type AssetItem,
} from "../../mygo";
import {
  assetPreview,
  isMediaKind,
  mediaKindLabel,
} from "../../mediaAssets";
import { translateLibraryError } from "../../errorMessages";
import { MediaAssetVisual } from "./MediaAssetVisual";
import { shouldIsolateOverlayUndo } from "../../uiTargets";
import {
  canvasNodeReferenceChoices,
  type ReferenceAssetChoice,
} from "./referenceChoices";

type ReferenceSource = "canvas" | "project" | "library" | "local";
type LibraryScopeFilter = "all" | "project" | "global";

export function ReferencePicker({
  open,
  suspended = false,
  projectID,
  acceptedKinds,
  kindError,
  onOpenChange,
  onChoose,
  onChooseLibraryItem,
  onChoosePath,
}: {
  open: boolean;
  suspended?: boolean;
  projectID: string;
  acceptedKinds: Set<string>;
  kindError: (kind: string) => string;
  onOpenChange: (open: boolean) => void;
  onChoose: (asset: { id: string; kind: string }) => Promise<void>;
  onChooseLibraryItem: (item: AssetItem) => Promise<void>;
  onChoosePath: (path: string) => Promise<void>;
}) {
  const [source, setSource] = useState<ReferenceSource>("canvas");
  const [libraryScope, setLibraryScope] = useState<LibraryScopeFilter>("all");
  const [choices, setChoices] = useState<ReferenceAssetChoice[]>([]);
  const [libraryItems, setLibraryItems] = useState<AssetItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setSource("canvas");
    setLibraryScope("all");
    setError("");
  }, [open]);

  useEffect(() => {
    if (!open || source !== "library") return;
    return events.resourceChanged.on((change) => {
      if (change.resource !== "library") return;
      setRefreshTick((current) => current + 1);
    });
  }, [open, source]);

  useEffect(() => {
    if (suspended && open) onOpenChange(false);
  }, [onOpenChange, open, suspended]);

  const acceptedKindKey = [...acceptedKinds].sort().join("|");
  const availableKinds = new Set(
    [...acceptedKinds].filter((kind) => !kindError(kind)),
  );
  const acceptedSupportText = supportedMediaText(acceptedKinds, availableKinds);

  useEffect(() => {
    if (
      !open ||
      !acceptedKindKey ||
      (source !== "canvas" &&
        source !== "project" &&
        source !== "library")
    ) {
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
            id: asset.id,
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
        setChoices(
          nextChoices.filter((choice) => acceptedKinds.has(choice.kind)),
        );
        setLibraryItems(
          libraryValues.filter(
            (item) =>
              isMediaKind(item.kind) && acceptedKinds.has(item.kind),
          ),
        );
      }
    })()
      .catch((cause) => {
        if (active) setError(message(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [acceptedKindKey, open, projectID, refreshTick, source]);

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

  const choose = async (asset: { id: string; kind: string }) => {
    setChoosing(true);
    try {
      await onChoose(asset);
      setError("");
      onOpenChange(false);
      return true;
    } catch (cause) {
      setError(message(cause));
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
      setError(message(cause));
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
      setError(message(cause));
    } finally {
      setChoosing(false);
    }
  };

  let localUploadContent: React.ReactNode;
  if (acceptedKinds.size) {
    localUploadContent = (
      <button
        className="reference-local-upload"
        type="button"
        disabled={choosing}
        onClick={() => void upload()}
      >
        {choosing ? (
          <LoaderCircle className="spin" size={22} />
        ) : (
          <Upload size={22} />
        )}
        <span>选择本地媒体文件</span>
        <small>{acceptedSupportText}</small>
      </button>
    );
  } else {
    localUploadContent = (
      <PickerEmpty
        icon={<Upload size={22} />}
        title="当前输入模式不支持媒体参考"
        detail="请切换输入模式后重试"
      />
    );
  }

  return (
    <Dialog
      open={open && !suspended}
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
        <header className="reference-picker-header">
          <div>
            <DialogTitle>添加参考素材</DialogTitle>
            <DialogDescription>
              选择用于当前输入模式的媒体参考
            </DialogDescription>
          </div>
          <button
            type="button"
            aria-label="关闭参考素材窗口"
            onClick={() => onOpenChange(false)}
          >
            <XIcon size={17} />
          </button>
        </header>

        <Tabs
          className="reference-picker-sources"
          value={source}
          onValueChange={(value) => setSource(value as ReferenceSource)}
        >
          <TabsList className="reference-picker-tabs" aria-label="参考素材来源">
            {sources.map((item) => (
              <TabsTab
                key={item.value}
                value={item.value}
                data-testid={`reference-tab-${item.value}`}
              >
                {item.label}
              </TabsTab>
            ))}
          </TabsList>

          <TabsPanel value="canvas" className="reference-picker-panel">
            <AssetChoices
              choices={choices}
              loading={loading}
              acceptedKinds={acceptedKinds}
              kindError={kindError}
              choosing={choosing}
              empty="画布上暂无兼容当前输入模式的媒体"
              onChoose={choose}
            />
          </TabsPanel>
          <TabsPanel value="project" className="reference-picker-panel">
            <AssetChoices
              choices={choices}
              loading={loading}
              acceptedKinds={acceptedKinds}
              kindError={kindError}
              choosing={choosing}
              empty="项目内暂无兼容当前输入模式的媒体素材"
              onChoose={choose}
            />
          </TabsPanel>
          <TabsPanel value="library" className="reference-picker-panel">
            <LibraryChoices
              items={libraryItems}
              scopeFilter={libraryScope}
              onScopeFilterChange={setLibraryScope}
              loading={loading}
              acceptedKinds={acceptedKinds}
              kindError={kindError}
              choosing={choosing}
              onChoose={chooseLibraryItem}
            />
          </TabsPanel>
          <TabsPanel value="local" className="reference-picker-panel">
            {localUploadContent}
          </TabsPanel>
        </Tabs>
        {error ? (
          <p className="reference-picker-error" role="alert">
            {error}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function LibraryChoices({
  items,
  scopeFilter,
  onScopeFilterChange,
  loading,
  acceptedKinds,
  kindError,
  choosing,
  onChoose,
}: {
  items: AssetItem[];
  scopeFilter: LibraryScopeFilter;
  onScopeFilterChange: (scope: LibraryScopeFilter) => void;
  loading: boolean;
  acceptedKinds: Set<string>;
  kindError: (kind: string) => string;
  choosing: boolean;
  onChoose: (item: AssetItem) => Promise<void>;
}) {
  const filteredItems = useMemo(
    () =>
      scopeFilter === "all"
        ? items
        : items.filter((item) => item.scope === scopeFilter),
    [items, scopeFilter],
  );

  if (!acceptedKinds.size) {
    return (
      <PickerEmpty
        icon={<Library size={24} />}
        title="当前输入模式不支持媒体参考"
        detail="请切换输入模式后重试"
      />
    );
  }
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
    return (
      <PickerEmpty
        icon={<Library size={24} />}
        title="资源库暂无兼容当前输入模式的媒体"
        detail=""
      />
    );
  }

  let body: React.ReactNode;
  if (filteredItems.length) {
    body = (
      <div className="reference-picker-grid">
        {filteredItems.map((item) => {
          const rejection = kindError(item.kind);
          return (
            <button
              key={item.id}
              type="button"
              className="reference-picker-item"
              data-testid={`reference-library-item-${item.id}`}
              data-blocked={rejection ? "true" : undefined}
              title={rejection || undefined}
              disabled={choosing}
              onClick={() => void onChoose(item)}
            >
              <span className="reference-picker-visual">
                <MediaAssetVisual
                  kind={item.kind}
                  media={item.media}
                  name={item.name}
                />
              </span>
              <span className="reference-picker-copy">
                <strong>{item.name}</strong>
                <span className="reference-picker-meta">
                  <small className="reference-picker-scope">
                    {item.scope === "global" ? "全局" : "项目"}
                  </small>
                  <small className="reference-picker-kind">
                    {rejection || mediaKindLabel(item.kind)}
                  </small>
                </span>
              </span>
            </button>
          );
        })}
      </div>
    );
  } else {
    body = (
      <PickerEmpty
        icon={<Library size={24} />}
        title={
          scopeFilter === "global"
            ? "全局资源库暂无兼容当前输入模式的媒体"
            : "项目资源库暂无兼容当前输入模式的媒体"
        }
        detail="可切换上方范围或从资源库导入"
      />
    );
  }

  return (
    <div className="reference-library-view">
      <div className="reference-library-toolbar">
        <div
          className="reference-library-scopes"
          role="group"
          aria-label="资源库范围"
        >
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
      {body}
    </div>
  );
}

function AssetChoices({
  choices,
  loading,
  acceptedKinds,
  kindError,
  choosing,
  empty,
  onChoose,
}: {
  choices: ReferenceAssetChoice[];
  loading: boolean;
  acceptedKinds: Set<string>;
  kindError: (kind: string) => string;
  choosing: boolean;
  empty: string;
  onChoose: (choice: ReferenceAssetChoice) => Promise<boolean>;
}) {
  if (!acceptedKinds.size) {
    return (
      <PickerEmpty
        icon={<Library size={24} />}
        title="当前输入模式不支持媒体参考"
        detail="请切换输入模式后重试"
      />
    );
  }
  if (loading) {
    return (
      <PickerEmpty
        icon={<LoaderCircle className="spin" size={22} />}
        title="正在读取素材"
        detail=""
      />
    );
  }
  const compatibleChoices = choices.filter((choice) =>
    acceptedKinds.has(choice.kind),
  );
  if (!compatibleChoices.length) {
    return <PickerEmpty icon={<Library size={24} />} title={empty} detail="" />;
  }
  return (
    <div className="reference-picker-grid">
      {compatibleChoices.map((choice, index) => {
        const rejection = kindError(choice.kind);
        return (
          <button
            key={`${choice.id}-${index}`}
            type="button"
            className="reference-picker-item"
            data-testid={`reference-asset-${choice.id}`}
            data-blocked={rejection ? "true" : undefined}
            title={rejection || undefined}
            disabled={choosing}
            onClick={() => void onChoose(choice)}
          >
            <span className="reference-picker-visual">
              <MediaAssetVisual
                kind={choice.kind}
                media={choice.media}
                name={choice.name}
              />
            </span>
            <span className="reference-picker-copy">
              <strong>{choice.name || choice.id}</strong>
              <small className="reference-picker-kind">
                {rejection || mediaKindLabel(choice.kind)}
              </small>
            </span>
          </button>
        );
      })}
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
}) {
  return (
    <div className="reference-picker-empty">
      <span>{icon}</span>
      <strong>{title}</strong>
      {detail ? <small>{detail}</small> : null}
    </div>
  );
}

function message(error: unknown) {
  return translateLibraryError(error, "读取参考素材失败");
}

function supportedMediaText(kinds: Set<string>, available: Set<string>) {
  if (!available.size) return "当前输入模式的参考配额已满";
  const labels = ["image", "video", "audio"]
    .filter((kind) => available.has(kind))
    .map(mediaKindLabel);
  if (!labels.length) return "";
  const acceptedMediaCount = [...kinds].filter((kind) =>
    ["image", "video", "audio"].includes(kind),
  ).length;
  if (available.size < acceptedMediaCount) {
    return `仍可添加${labels.join("、")}`;
  }
  if (labels.length === 1) return `支持${labels[0]}`;
  return `支持${labels.slice(0, -1).join("、")}与${labels[labels.length - 1]}`;
}
