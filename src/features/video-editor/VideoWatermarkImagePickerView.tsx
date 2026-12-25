import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Asset, type AssetItem } from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import {
  isAllowedWatermarkMime,
  type VideoWatermarkImageSource,
} from "@/components/shared/videoWatermark";
import { Button } from "@/components/ui/button";
import { ArrowLeft, CircleAlert, LoaderCircle, Search, Upload } from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { translateLibraryError } from "@/lib/errorMessages";
import { formatDimensions } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { isMediaKind } from "@/lib/mediaAssets";
import { cn } from "@/lib/utils";

type ImagePickerSource = "canvas" | "project" | "library" | "local";
type LibraryScopeFilter = "all" | "project" | "global";

export interface SelectedWatermarkImage {
  readonly source: VideoWatermarkImageSource;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly mediaURL: string;
  readonly thumbnailURL?: string;
  readonly mimeType: string;
}

interface ImageCandidate {
  readonly key: string;
  readonly testIDSuffix: string;
  readonly name: string;
  readonly secondaryName?: string;
  readonly matchText: string;
  readonly width: number;
  readonly height: number;
  readonly mediaURL: string;
  readonly thumbnailURL?: string;
  readonly mimeType: string;
  readonly source: VideoWatermarkImageSource;
}

export interface VideoWatermarkImagePickerViewProps {
  readonly active: boolean;
  readonly modalOpen: boolean;
  readonly projectID: string;
  readonly sessionID: number;
  readonly onBack: () => void;
  readonly onSelect: (image: SelectedWatermarkImage) => void;
}

function matchesSearch(candidate: ImageCandidate, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return candidate.matchText.includes(needle);
}

function libraryScopeLabel(
  scope: LibraryScopeFilter,
  messages: ReturnType<typeof useLocale>["messages"],
): string {
  switch (scope) {
    case "all":
      return messages.pickerScopeAll();
    case "project":
      return messages.pickerScopeProject();
    case "global":
      return messages.pickerScopeGlobal();
  }
}

export function VideoWatermarkImagePickerView(
  props: VideoWatermarkImagePickerViewProps,
): React.JSX.Element {
  return (
    <EnsureQueryClientProvider>
      <VideoWatermarkImagePickerContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function VideoWatermarkImagePickerContent({
  active,
  modalOpen,
  projectID,
  sessionID,
  onBack,
  onSelect,
}: VideoWatermarkImagePickerViewProps): React.JSX.Element {
  const { messages } = useLocale();
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<ImagePickerSource>("canvas");
  const [libraryScope, setLibraryScope] = useState<LibraryScopeFilter>("all");
  const [search, setSearch] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const latestSessionRef = useRef(sessionID);
  const activeRef = useRef(active);
  const importAttemptRef = useRef(0);
  latestSessionRef.current = sessionID;
  activeRef.current = active;

  const invalidatePendingImport = useCallback(() => {
    importAttemptRef.current += 1;
    setImporting(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      importAttemptRef.current += 1;
    };
  }, []);

  useEffect(() => {
    importAttemptRef.current += 1;
    setTab("canvas");
    setLibraryScope("all");
    setSearch("");
    setImporting(false);
    setImportError(null);
  }, [sessionID]);

  useEffect(() => {
    if (active && modalOpen) {
      setImportError(null);
    } else {
      importAttemptRef.current += 1;
      setImporting(false);
    }
  }, [active, modalOpen]);

  // Dedicated key under queryKeys.projects.all avoids colliding with ReferencePickerPanel's canvas cache shape
  const canvasImageQuery = useQuery({
    queryKey: [...queryKeys.projects.all, "canvas-image-nodes", projectID] as const,
    staleTime: Infinity,
    enabled: modalOpen && active && Boolean(projectID),
    queryFn: async () => {
      const canvas = await api.projects.getCanvas(projectID);
      const result: ImageCandidate[] = [];
      for (const { node } of canvas.nodes) {
        if (
          node.type !== "image" ||
          !node.current_asset_id ||
          !node.media?.media_url ||
          !isAllowedWatermarkMime(node.media.mime_type)
        ) {
          continue;
        }
        const nodeName = node.name?.trim() ?? "";
        const assetName = node.media.name?.trim() ?? "";
        const displayName = nodeName || assetName || node.current_asset_id;
        const secondaryName =
          nodeName && assetName && nodeName !== assetName ? assetName : undefined;
        result.push({
          key: `canvas:${node.id}`,
          testIDSuffix: `canvas-${node.id}`,
          name: displayName,
          secondaryName,
          matchText: `${nodeName} ${assetName}`.trim().toLowerCase(),
          width: node.media.width,
          height: node.media.height,
          mediaURL: node.media.media_url,
          thumbnailURL: node.media.thumbnail_url || node.media.media_url,
          mimeType: node.media.mime_type,
          source: { kind: "project_asset", assetID: node.current_asset_id },
        });
      }
      return result;
    },
  });

  // Preserve shared Asset[] cache shape consumed by ReferencePickerPanel and LibraryModal
  const projectAssetsQuery = useQuery({
    queryKey: queryKeys.library.projectAssets(projectID),
    enabled: modalOpen && active && Boolean(projectID),
    queryFn: async (): Promise<Asset[]> =>
      (await api.assets.listProjectAssets(projectID)).filter((asset) => isMediaKind(asset.kind)),
  });

  // Preserve shared AssetItem[] cache shape consumed by ReferencePickerPanel and LibraryModal
  const libraryItemsQuery = useQuery({
    queryKey: queryKeys.library.mediaItems(projectID),
    enabled: modalOpen && active && Boolean(projectID),
    queryFn: async (): Promise<AssetItem[]> =>
      (await api.library.listMediaItems(projectID)).filter((item) => isMediaKind(item.kind)),
  });

  const projectCandidates = useMemo<ImageCandidate[]>(
    () =>
      (projectAssetsQuery.data ?? [])
        .filter(
          (asset) =>
            asset.kind === "image" &&
            Boolean(asset.media_url) &&
            isAllowedWatermarkMime(asset.mime_type),
        )
        .map((asset) => ({
          key: `project:${asset.id}`,
          testIDSuffix: `project-${asset.id}`,
          name: asset.name || asset.id,
          matchText: (asset.name || asset.id).toLowerCase(),
          width: asset.width,
          height: asset.height,
          mediaURL: asset.media_url,
          thumbnailURL: asset.thumbnail_url || asset.media_url,
          mimeType: asset.mime_type,
          source: { kind: "project_asset", assetID: asset.id },
        })),
    [projectAssetsQuery.data],
  );

  const libraryCandidates = useMemo<ImageCandidate[]>(
    () =>
      (libraryItemsQuery.data ?? [])
        .filter((item) => {
          if (
            item.kind !== "image" ||
            !item.media?.media_url ||
            !isAllowedWatermarkMime(item.media.mime_type)
          ) {
            return false;
          }
          if (libraryScope === "all") return true;
          return item.scope === libraryScope;
        })
        .map((item) => ({
          key: `library:${item.id}`,
          testIDSuffix: `library-${item.id}`,
          name: item.name || item.media?.name || item.id,
          matchText: `${item.name} ${item.media?.name ?? ""}`.trim().toLowerCase(),
          width: item.media?.width ?? 0,
          height: item.media?.height ?? 0,
          mediaURL: item.media?.media_url ?? "",
          thumbnailURL: item.media?.thumbnail_url || item.media?.media_url || undefined,
          mimeType: item.media?.mime_type ?? "",
          source: { kind: "library_item", libraryItemID: item.id },
        })),
    [libraryItemsQuery.data, libraryScope],
  );

  const filteredCanvas = useMemo(
    () => (canvasImageQuery.data ?? []).filter((item) => matchesSearch(item, search)),
    [canvasImageQuery.data, search],
  );
  const filteredProject = useMemo(
    () => projectCandidates.filter((item) => matchesSearch(item, search)),
    [projectCandidates, search],
  );
  const filteredLibrary = useMemo(
    () => libraryCandidates.filter((item) => matchesSearch(item, search)),
    [libraryCandidates, search],
  );

  const handleSelectCandidate = useCallback(
    (candidate: ImageCandidate) => {
      onSelect({
        source: candidate.source,
        name: candidate.name,
        width: candidate.width,
        height: candidate.height,
        mediaURL: candidate.mediaURL,
        thumbnailURL: candidate.thumbnailURL,
        mimeType: candidate.mimeType,
      });
    },
    [onSelect],
  );

  const handleChooseLocal = useCallback(async () => {
    if (importing) return;
    setImportError(null);
    const requestSession = sessionID;
    const requestAttempt = (importAttemptRef.current += 1);
    const isStale = () =>
      !mountedRef.current ||
      latestSessionRef.current !== requestSession ||
      importAttemptRef.current !== requestAttempt;
    let chosenPath = "";
    try {
      chosenPath = await api.mediaFiles.chooseImage();
    } catch (cause) {
      if (isStale()) return;
      setImportError(translateLibraryError(cause, messages.videoWatermarkPickerImportFailed()));
      return;
    }
    if (!chosenPath || isStale()) return;

    setImporting(true);
    try {
      const imported = await api.assets.importImageFile(projectID, chosenPath);
      if (isStale()) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.projectAssets(projectID) });
      if (!isAllowedWatermarkMime(imported.mime_type)) {
        setImportError(messages.videoWatermarkUnsupportedMime());
        return;
      }
      if (!activeRef.current) return;
      onSelect({
        source: { kind: "project_asset", assetID: imported.id },
        name: imported.name || imported.id,
        width: imported.width,
        height: imported.height,
        mediaURL: imported.media_url,
        thumbnailURL: imported.thumbnail_url || imported.media_url,
        mimeType: imported.mime_type,
      });
    } catch (cause) {
      if (isStale()) return;
      setImportError(translateLibraryError(cause, messages.videoWatermarkPickerImportFailed()));
    } finally {
      if (!isStale()) {
        setImporting(false);
      }
    }
  }, [importing, messages, onSelect, projectID, queryClient, sessionID]);

  const handleTabChange = (nextValue: unknown) => {
    if (
      nextValue === "canvas" ||
      nextValue === "project" ||
      nextValue === "library" ||
      nextValue === "local"
    ) {
      if (nextValue !== tab) {
        invalidatePendingImport();
        setImportError(null);
        setTab(nextValue);
      }
    }
  };

  let loadError: string | null = null;
  if (tab === "canvas" && canvasImageQuery.isError) {
    loadError = translateLibraryError(
      canvasImageQuery.error,
      messages.videoWatermarkPickerLoadFailed(),
    );
  } else if (tab === "project" && projectAssetsQuery.isError) {
    loadError = translateLibraryError(
      projectAssetsQuery.error,
      messages.videoWatermarkPickerLoadFailed(),
    );
  } else if (tab === "library" && libraryItemsQuery.isError) {
    loadError = translateLibraryError(
      libraryItemsQuery.error,
      messages.videoWatermarkPickerLoadFailed(),
    );
  }

  const renderGrid = (
    items: readonly ImageCandidate[],
    loading: boolean,
    emptyText: string,
  ): React.JSX.Element => {
    if (loading) {
      return (
        <div className="video-mux-picker-empty">
          <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
        </div>
      );
    }
    if (items.length === 0) {
      return (
        <div className="video-mux-picker-empty">
          <span>{search.trim() ? messages.panelSearchNoMatches() : emptyText}</span>
        </div>
      );
    }
    return (
      <div className="video-watermark-picker-grid" role="list">
        {items.map((item) => {
          const dims = formatDimensions(item.width, item.height);
          return (
            <button
              key={item.key}
              type="button"
              role="listitem"
              data-testid={`video-watermark-picker-item-${item.testIDSuffix}`}
              className="video-watermark-picker-card"
              onClick={() => handleSelectCandidate(item)}
            >
              <span className="video-watermark-picker-preview image-editor-checkerboard">
                <img
                  src={item.thumbnailURL || item.mediaURL}
                  alt={item.name}
                  className="size-full object-contain"
                  draggable={false}
                  decoding="async"
                  loading="lazy"
                />
              </span>
              <span className="flex min-w-0 flex-col gap-0.5 px-0.5">
                <span className="truncate text-[12px] font-medium text-ink-primary">
                  {item.name}
                </span>
                {item.secondaryName ? (
                  <span
                    className="truncate text-[11px] text-ink-secondary"
                    title={item.secondaryName}
                  >
                    {item.secondaryName}
                  </span>
                ) : null}
                {dims ? (
                  <span className="font-mono text-[11px] text-ink-muted tabular-nums">{dims}</span>
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
    );
  };

  const inlineError = importError ?? loadError;

  return (
    <section
      data-testid="video-watermark-picker"
      hidden={!active}
      className="video-mux-view video-mux-view--picker"
      aria-label={messages.videoWatermarkPickerTitle()}
    >
      <div className="video-mux-picker-subbar">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="video-watermark-picker-back"
          onClick={() => {
            invalidatePendingImport();
            onBack();
          }}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{messages.sharedActionBack()}</span>
        </Button>
        <span className="truncate text-[13px] font-semibold text-ink-primary">
          {messages.videoWatermarkPickerTitle()}
        </span>
      </div>

      <Tabs value={tab} onValueChange={handleTabChange} className="flex min-h-0 flex-1 flex-col">
        <div className="video-mux-picker-controls">
          <TabsList
            variant="segmented"
            className="w-fit"
            aria-label={messages.videoWatermarkPickerSourcesAriaLabel()}
          >
            <TabsTab value="canvas" data-testid="video-watermark-picker-tab-canvas">
              {messages.pickerSourceCanvas()}
            </TabsTab>
            <TabsTab value="project" data-testid="video-watermark-picker-tab-project">
              {messages.pickerSourceProject()}
            </TabsTab>
            <TabsTab value="library" data-testid="video-watermark-picker-tab-library">
              {messages.pickerSourceLibrary()}
            </TabsTab>
            <TabsTab value="local" data-testid="video-watermark-picker-tab-local">
              {messages.videoWatermarkPickerLocalTab()}
            </TabsTab>
          </TabsList>

          {tab !== "local" ? (
            <div className="video-mux-picker-filter-row">
              {tab === "library" ? (
                <div
                  className="video-mux-segment"
                  role="group"
                  aria-label={messages.pickerLibraryScopeAriaLabel()}
                >
                  {(["all", "project", "global"] as const).map((scope) => (
                    <button
                      key={scope}
                      type="button"
                      data-testid={`video-watermark-picker-scope-${scope}`}
                      className={cn("video-mux-segment-btn", libraryScope === scope && "is-active")}
                      aria-pressed={libraryScope === scope}
                      onClick={() => setLibraryScope(scope)}
                    >
                      {libraryScopeLabel(scope, messages)}
                    </button>
                  ))}
                </div>
              ) : null}
              <InputWell
                ref={searchInputRef}
                radius="sm"
                size="sm"
                className="min-w-[180px] flex-1"
                data-testid="video-watermark-picker-search"
                aria-label={messages.videoWatermarkPickerSearchAriaLabel()}
                leading={
                  <Search size={13} className="flex-none text-ink-muted" aria-hidden="true" />
                }
                placeholder={messages.pickerSearchPlaceholder()}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && search) {
                    event.preventDefault();
                    event.stopPropagation();
                    setSearch("");
                  }
                }}
              />
            </div>
          ) : null}
        </div>

        {inlineError ? (
          <div
            role="alert"
            data-testid="video-watermark-picker-error"
            className="image-editor-error-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{inlineError}</span>
          </div>
        ) : null}

        <TabsPanel value="canvas" className="video-mux-picker-panel">
          {renderGrid(
            filteredCanvas,
            canvasImageQuery.isPending,
            messages.videoWatermarkPickerEmptyCanvas(),
          )}
        </TabsPanel>

        <TabsPanel value="project" className="video-mux-picker-panel">
          {renderGrid(
            filteredProject,
            projectAssetsQuery.isPending,
            messages.videoWatermarkPickerEmptyProject(),
          )}
        </TabsPanel>

        <TabsPanel value="library" className="video-mux-picker-panel">
          {renderGrid(
            filteredLibrary,
            libraryItemsQuery.isPending,
            messages.videoWatermarkPickerEmptyLibrary(),
          )}
        </TabsPanel>

        <TabsPanel value="local" className="video-mux-picker-panel">
          <div className="video-mux-picker-local">
            <p className="m-0 max-w-[420px] text-center text-[13px] text-ink-secondary">
              {messages.videoWatermarkPickerLocalHint()}
            </p>
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="video-watermark-picker-choose-local"
              disabled={importing}
              aria-busy={importing}
              onClick={() => void handleChooseLocal()}
            >
              {importing ? (
                <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
              ) : (
                <Upload size={13} aria-hidden="true" />
              )}
              <span>
                {importing
                  ? messages.videoWatermarkPickerImporting()
                  : messages.videoWatermarkPickerChooseLocal()}
              </span>
            </Button>
          </div>
        </TabsPanel>
      </Tabs>
    </section>
  );
}
