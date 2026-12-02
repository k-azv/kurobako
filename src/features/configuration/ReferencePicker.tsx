import type { Dispatch, ReactNode, SetStateAction } from "react";
import { useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { LoaderCircle, Upload, XIcon } from "@/components/ui/icons";
import {
  Assets,
  Library as LibraryService,
  MediaFiles,
  Projects,
  events,
  type AssetItem,
} from "@/mygo";
import { assetPreview, isMediaKind, mediaKindLabel } from "@/features/media/mediaAssets";
import { translateLibraryError } from "@/lib/errorMessages";
import { shouldIsolateOverlayUndo } from "@/lib/uiTargets";
import { canvasNodeReferenceChoices, type ReferenceAssetChoice } from "./referenceChoices";
import {
  type LibraryScopeFilter,
  PickerEmpty,
  AssetChoices,
  LibraryChoices,
} from "./referencePickerChoices";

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
  onChoose: (asset: { id: string; kind: string }) => Promise<void>;
  onChooseLibraryItem: (item: AssetItem) => Promise<void>;
  onChoosePath: (path: string) => Promise<void>;
}): React.JSX.Element {
  const [source, setSource] = useState<ReferenceSource>("canvas");
  const [libraryScope, setLibraryScope] = useState<LibraryScopeFilter>("all");
  const [choices, setChoices] = useState<ReferenceAssetChoice[]>([]);
  const [libraryItems, setLibraryItems] = useState<AssetItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState("");

  const { acceptedSupportText, sources } = useReferenceSources({
    open,
    setSource,
    setLibraryScope,
    setError,
    source,
    setRefreshTick,
    suspended,
    onOpenChange,
    acceptedKinds,
    kindError,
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

  let localUploadContent: React.ReactNode;
  if (acceptedKinds.size) {
    localUploadContent = (
      <button
        className="reference-local-upload"
        type="button"
        disabled={choosing}
        onClick={() => void upload()}
      >
        {choosing ? <LoaderCircle className="spin" size={22} /> : <Upload size={22} />}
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

  return renderReferencePickerDialog({
    open,
    suspended,
    onOpenChange,
    source,
    setSource,
    sources,
    choices,
    loading,
    acceptedKinds,
    kindError,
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

interface RenderReferencePickerDialogProps {
  open: boolean;
  suspended: boolean;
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
  acceptedKinds: Set<string>;
  kindError: (kind: string) => string;
  choosing: boolean;
  choose: (asset: { id: string; kind: string }) => Promise<boolean>;
  libraryItems: AssetItem[];
  libraryScope: LibraryScopeFilter;
  setLibraryScope: Dispatch<SetStateAction<LibraryScopeFilter>>;
  chooseLibraryItem: (item: AssetItem) => Promise<void>;
  localUploadContent: ReactNode;
  error: string;
}

function renderReferencePickerDialog({
  open,
  suspended,
  onOpenChange,
  source,
  setSource,
  sources,
  choices,
  loading,
  acceptedKinds,
  kindError,
  choosing,
  choose,
  libraryItems,
  libraryScope,
  setLibraryScope,
  chooseLibraryItem,
  localUploadContent,
  error,
}: RenderReferencePickerDialogProps) {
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
            <DialogDescription>选择用于当前输入模式的媒体参考</DialogDescription>
          </div>
          <button type="button" aria-label="关闭参考素材窗口" onClick={() => onOpenChange(false)}>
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
  return { upload, choose, chooseLibraryItem };
}

interface UseReferenceSourcesOptions {
  open: boolean;
  setSource: Dispatch<SetStateAction<ReferenceSource>>;
  setLibraryScope: Dispatch<SetStateAction<LibraryScopeFilter>>;
  setError: Dispatch<SetStateAction<string>>;
  source: ReferenceSource;
  setRefreshTick: Dispatch<SetStateAction<number>>;
  suspended: boolean;
  onOpenChange: (open: boolean) => void;
  acceptedKinds: Set<string>;
  kindError: (kind: string) => string;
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
  setError,
  source,
  setRefreshTick,
  suspended,
  onOpenChange,
  acceptedKinds,
  kindError,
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
  const availableKinds = new Set([...acceptedKinds].filter((kind) => !kindError(kind)));
  const acceptedSupportText = supportedMediaText(acceptedKinds, availableKinds);

  useEffect(() => {
    if (
      !open ||
      !acceptedKindKey ||
      (source !== "canvas" && source !== "project" && source !== "library")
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
        setChoices(nextChoices.filter((choice) => acceptedKinds.has(choice.kind)));
        setLibraryItems(
          libraryValues.filter((item) => isMediaKind(item.kind) && acceptedKinds.has(item.kind)),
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
  return { acceptedSupportText, sources };
}
