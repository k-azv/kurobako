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
  type Asset,
  type AssetItem,
} from "../../mygo";
import {
  assetPreview,
  isMediaKind,
  mediaKindLabel,
} from "../../mediaAssets";
import { MediaAssetVisual } from "./MediaAssetVisual";

type ReferenceSource = "canvas" | "project" | "library" | "local";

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
  onChoose: (asset: Asset) => Promise<void>;
  onChooseLibraryItem: (item: AssetItem) => Promise<void>;
  onChoosePath: (path: string) => Promise<void>;
}) {
  const [source, setSource] = useState<ReferenceSource>("canvas");
  const [assets, setAssets] = useState<Asset[]>([]);
  const [libraryItems, setLibraryItems] = useState<AssetItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setSource("canvas");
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
      setAssets([]);
      setLibraryItems([]);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    void (async () => {
      let values: Asset[] = [];
      let libraryValues: AssetItem[] = [];
      if (source === "project") {
        values = await Assets.listProjectAssets(projectID);
      } else if (source === "canvas") {
        const canvas = await Projects.getCanvas(projectID);
        values = await Promise.all(
          canvas.nodes
            .filter(
              ({ node }) =>
                node.type !== "text" && Boolean(node.current_asset_id),
            )
            .map(({ node }) => Assets.getAsset(node.current_asset_id)),
        );
      } else {
        libraryValues = await LibraryService.listMediaItems(projectID);
      }
      if (active) {
        setAssets(
          values.filter(
            (asset) =>
              isMediaKind(asset.kind) && acceptedKinds.has(asset.kind),
          ),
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

  const choose = async (asset: Asset) => {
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

        <Tabs value={source} onValueChange={(value) => setSource(value as ReferenceSource)}>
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
              assets={assets}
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
              assets={assets}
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
              loading={loading}
              acceptedKinds={acceptedKinds}
              kindError={kindError}
              choosing={choosing}
              onChoose={chooseLibraryItem}
            />
          </TabsPanel>
          <TabsPanel value="local" className="reference-picker-panel">
            {acceptedKinds.size ? (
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
            ) : (
              <PickerEmpty
                icon={<Upload size={22} />}
                title="当前输入模式不支持媒体参考"
                detail="请切换输入模式后重试"
              />
            )}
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
  loading,
  acceptedKinds,
  kindError,
  choosing,
  onChoose,
}: {
  items: AssetItem[];
  loading: boolean;
  acceptedKinds: Set<string>;
  kindError: (kind: string) => string;
  choosing: boolean;
  onChoose: (item: AssetItem) => Promise<void>;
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
  return (
    <div className="reference-picker-grid">
      {items.map((item) => {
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
              <small className="reference-picker-scope">
                {item.scope === "global" ? "全局" : "项目"}
              </small>
            </span>
            <span className="reference-picker-copy">
              <strong>{item.name}</strong>
              <small>
                {rejection || mediaKindLabel(item.kind)}
              </small>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function AssetChoices({
  assets,
  loading,
  acceptedKinds,
  kindError,
  choosing,
  empty,
  onChoose,
}: {
  assets: Asset[];
  loading: boolean;
  acceptedKinds: Set<string>;
  kindError: (kind: string) => string;
  choosing: boolean;
  empty: string;
  onChoose: (asset: Asset) => Promise<boolean>;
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
  const compatibleAssets = assets.filter((asset) =>
    acceptedKinds.has(asset.kind),
  );
  if (!compatibleAssets.length) {
    return <PickerEmpty icon={<Library size={24} />} title={empty} detail="" />;
  }
  return (
    <div className="reference-picker-grid">
      {compatibleAssets.map((asset) => {
        const rejection = kindError(asset.kind);
        return (
          <button
            key={asset.id}
            type="button"
            className="reference-picker-item"
            data-testid={`reference-asset-${asset.id}`}
            data-blocked={rejection ? "true" : undefined}
            title={rejection || undefined}
            disabled={choosing}
            onClick={() => void onChoose(asset)}
          >
            <span className="reference-picker-visual">
              <MediaAssetVisual
                kind={asset.kind}
                media={assetPreview(asset)}
                name={asset.name}
              />
            </span>
            <span className="reference-picker-copy">
              <strong>{asset.name || asset.id}</strong>
              <small>{rejection || mediaKindLabel(asset.kind)}</small>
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
  return error instanceof Error ? error.message : "读取参考素材失败";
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
