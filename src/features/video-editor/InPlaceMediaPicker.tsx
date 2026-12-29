import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Asset, type AssetItem } from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import { applyPlaybackVolume, usePlaybackVolume } from "@/components/shared/playbackVolume";
import type { VideoMuxAudioSource } from "@/components/shared/videoMux";
import {
  isAllowedWatermarkMime,
  type VideoWatermarkImageSource,
} from "@/components/shared/videoWatermark";
import { Button } from "@/components/ui/button";
import {
  ArrowLeft,
  AudioLines,
  CircleAlert,
  LoaderCircle,
  Pause,
  Play,
  Search,
  Upload,
} from "@/components/ui/icons";
import { InputWell } from "@/components/ui/input-well";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { translateLibraryError } from "@/lib/errorMessages";
import { activeFocusElement, restoreFocusAfterNativeCommand } from "@/lib/focus";
import { formatDimensions } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { isMediaKind } from "@/lib/mediaAssets";
import { cn } from "@/lib/utils";
import { formatTrimTimecode, normalizeDurationMs } from "./videoTrimModel";

type MediaPickerTab = "canvas" | "project" | "library";
type LibraryScopeFilter = "all" | "project" | "global";

export interface SelectedInPlaceAudio {
  readonly source: VideoMuxAudioSource;
  readonly name: string;
  readonly durationMs: number;
  readonly mediaURL: string;
  readonly mimeType: string;
}

export interface SelectedInPlaceImage {
  readonly source: VideoWatermarkImageSource;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly mediaURL: string;
  readonly thumbnailURL?: string;
  readonly mimeType: string;
}

interface InPlaceMediaPickerBaseProps {
  readonly active: boolean;
  readonly projectID: string;
  readonly sessionKey: string;
  readonly testIDPrefix?: string;
  readonly onBack: () => void;
}

export type InPlaceMediaPickerProps =
  | (InPlaceMediaPickerBaseProps & {
      readonly mediaKind: "audio";
      readonly onSelect: (selection: SelectedInPlaceAudio) => void;
    })
  | (InPlaceMediaPickerBaseProps & {
      readonly mediaKind: "image";
      readonly onSelect: (selection: SelectedInPlaceImage) => void;
    });

interface AudioCandidate {
  readonly key: string;
  readonly testIDSuffix: string;
  readonly name: string;
  readonly matchText: string;
  readonly durationMs: number;
  readonly mediaURL: string;
  readonly mimeType: string;
  readonly source: VideoMuxAudioSource;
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

function matchesSearch(matchText: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return matchText.includes(needle);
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

function releaseAudioElement(audio: HTMLAudioElement): void {
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
}

function useAudioAudition(
  sessionKey: string,
  volumeState: ReturnType<typeof usePlaybackVolume>,
  loadFailedMessage: string,
) {
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null);
  const [auditionKey, setAuditionKey] = useState<string | null>(null);
  const [auditionError, setAuditionError] = useState<string | null>(null);

  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const auditioningRef = useRef(false);
  const attemptRef = useRef(0);
  const mountedRef = useRef(true);
  const latestSessionRef = useRef(sessionKey);
  audioElRef.current = audioEl;
  latestSessionRef.current = sessionKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!audioEl) return;
    applyPlaybackVolume(audioEl, volumeState);
  }, [audioEl, volumeState]);

  // Trigger: React clears element refs before unmount cleanup callbacks run.
  // Without capturing audioEl in effect scope, audition playback leaks after the picker unmounts.
  // Exit condition: none (guaranteed React ref lifecycle semantics).
  useEffect(() => {
    if (!audioEl) return;
    return () => {
      attemptRef.current += 1;
      auditioningRef.current = false;
      releaseAudioElement(audioEl);
    };
  }, [audioEl]);

  const stopAudition = useCallback(() => {
    attemptRef.current += 1;
    auditioningRef.current = false;
    if (audioElRef.current) {
      releaseAudioElement(audioElRef.current);
    }
    setAuditionKey(null);
    setAuditionError(null);
  }, []);

  const toggleAudition = useCallback(
    (candidate: AudioCandidate) => {
      const audio = audioElRef.current;
      if (!audio) return;
      if (auditionKey === candidate.key) {
        stopAudition();
        return;
      }
      const attempt = attemptRef.current + 1;
      attemptRef.current = attempt;
      const requestSession = sessionKey;
      audio.pause();
      setAuditionError(null);
      auditioningRef.current = true;
      setAuditionKey(candidate.key);
      audio.src = candidate.mediaURL;
      audio.currentTime = 0;
      applyPlaybackVolume(audio, volumeState);
      const playResult = audio.play();
      if (playResult && typeof playResult.catch === "function") {
        void playResult.catch(() => {
          if (
            !mountedRef.current ||
            latestSessionRef.current !== requestSession ||
            attemptRef.current !== attempt
          ) {
            return;
          }
          auditioningRef.current = false;
          setAuditionKey(null);
          setAuditionError(loadFailedMessage);
        });
      }
    },
    [auditionKey, loadFailedMessage, sessionKey, stopAudition, volumeState],
  );

  const handleEnded = useCallback(() => {
    if (!auditioningRef.current) return;
    auditioningRef.current = false;
    setAuditionKey(null);
  }, []);

  const handleError = useCallback(() => {
    if (!auditioningRef.current) return;
    auditioningRef.current = false;
    setAuditionKey(null);
    setAuditionError(loadFailedMessage);
  }, [loadFailedMessage]);

  return {
    setAudioEl,
    auditionKey,
    auditionError,
    stopAudition,
    toggleAudition,
    handleEnded,
    handleError,
  };
}

type ActiveInPlaceMediaPickerContentProps = InPlaceMediaPickerProps & {
  readonly tab: MediaPickerTab;
  readonly libraryScope: LibraryScopeFilter;
  readonly search: string;
  readonly onTabChange: (tab: MediaPickerTab) => void;
  readonly onLibraryScopeChange: (scope: LibraryScopeFilter) => void;
  readonly onSearchChange: (search: string) => void;
};

export function InPlaceMediaPicker(props: InPlaceMediaPickerProps): React.JSX.Element {
  const { active, sessionKey } = props;
  const prefix =
    props.testIDPrefix ??
    (props.mediaKind === "audio" ? "video-mux-picker" : "video-watermark-picker");
  const [tab, setTab] = useState<MediaPickerTab>("canvas");
  const [libraryScope, setLibraryScope] = useState<LibraryScopeFilter>("all");
  const [search, setSearch] = useState("");
  const prevSessionKeyRef = useRef(sessionKey);

  useEffect(() => {
    if (prevSessionKeyRef.current === sessionKey) return;
    prevSessionKeyRef.current = sessionKey;
    setTab("canvas");
    setLibraryScope("all");
    setSearch("");
  }, [sessionKey]);

  // Avoid mounting React Query subscriptions, Tabs, and audition audio while picker is closed
  // so switching to audio/watermark modes stays lightweight; keep the hidden shell and filter UI state across reopen.
  if (!active) {
    return <section data-testid={prefix} hidden className="media-editor-picker" />;
  }
  return (
    <EnsureQueryClientProvider>
      <InPlaceMediaPickerContent
        {...props}
        tab={tab}
        libraryScope={libraryScope}
        search={search}
        onTabChange={setTab}
        onLibraryScopeChange={setLibraryScope}
        onSearchChange={setSearch}
      />
    </EnsureQueryClientProvider>
  );
}

function InPlaceMediaPickerContent(props: ActiveInPlaceMediaPickerContentProps): React.JSX.Element {
  const {
    mediaKind,
    projectID,
    sessionKey,
    testIDPrefix,
    onBack,
    tab,
    libraryScope,
    search,
    onTabChange,
    onLibraryScopeChange,
    onSearchChange,
  } = props;
  const prefix =
    testIDPrefix ?? (mediaKind === "audio" ? "video-mux-picker" : "video-watermark-picker");
  const { messages } = useLocale();
  const queryClient = useQueryClient();
  const volumeState = usePlaybackVolume();

  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const importButtonRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const latestSessionRef = useRef(sessionKey);
  const importAttemptRef = useRef(0);
  latestSessionRef.current = sessionKey;

  const isAudio = mediaKind === "audio";
  const importFailedMessage = isAudio
    ? messages.videoMuxPickerImportFailed()
    : messages.videoWatermarkPickerImportFailed();
  const loadFailedMessage = isAudio
    ? messages.videoMuxPickerLoadFailed()
    : messages.videoWatermarkPickerLoadFailed();

  const audition = useAudioAudition(sessionKey, volumeState, messages.videoMuxAudioLoadFailed());
  const { stopAudition } = audition;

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

  // Dedicated keys under queryKeys.projects.all avoid colliding with ReferencePickerPanel's canvas cache shape
  const canvasAudioQuery = useQuery({
    queryKey: [...queryKeys.projects.all, "canvas-audio-nodes", projectID] as const,
    staleTime: Infinity,
    enabled: isAudio && Boolean(projectID),
    queryFn: async () => {
      const canvas = await api.projects.getCanvas(projectID);
      const result: AudioCandidate[] = [];
      for (const { node } of canvas.nodes) {
        if (node.type !== "audio" || !node.current_asset_id || !node.media?.media_url) continue;
        const nodeName = node.name?.trim() ?? "";
        const assetName = node.media.name?.trim() ?? "";
        const displayName = nodeName || assetName || node.current_asset_id;
        result.push({
          key: `canvas:${node.id}`,
          testIDSuffix: `canvas-${node.id}`,
          name: displayName,
          matchText: `${nodeName} ${assetName}`.trim().toLowerCase(),
          durationMs: normalizeDurationMs(node.media.duration_ms),
          mediaURL: node.media.media_url,
          mimeType: node.media.mime_type,
          source: { kind: "project_asset", assetID: node.current_asset_id },
        });
      }
      return result;
    },
  });

  const canvasImageQuery = useQuery({
    queryKey: [...queryKeys.projects.all, "canvas-image-nodes", projectID] as const,
    staleTime: Infinity,
    enabled: !isAudio && Boolean(projectID),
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

  // Preserve the shared Asset[] cache shape consumed by ReferencePickerPanel and LibraryModal
  const projectAssetsQuery = useQuery({
    queryKey: queryKeys.library.projectAssets(projectID),
    enabled: Boolean(projectID),
    queryFn: async (): Promise<Asset[]> =>
      (await api.assets.listProjectAssets(projectID)).filter((asset) => isMediaKind(asset.kind)),
  });

  // Preserve the shared AssetItem[] cache shape consumed by ReferencePickerPanel and LibraryModal
  const libraryItemsQuery = useQuery({
    queryKey: queryKeys.library.mediaItems(projectID),
    enabled: Boolean(projectID),
    queryFn: async (): Promise<AssetItem[]> =>
      (await api.library.listMediaItems(projectID)).filter((item) => isMediaKind(item.kind)),
  });

  const audioProjectCandidates = useMemo<AudioCandidate[]>(
    () =>
      !isAudio
        ? []
        : (projectAssetsQuery.data ?? [])
            .filter((asset) => asset.kind === "audio" && Boolean(asset.media_url))
            .map((asset) => ({
              key: `project:${asset.id}`,
              testIDSuffix: `project-${asset.id}`,
              name: asset.name || asset.id,
              matchText: (asset.name || asset.id).toLowerCase(),
              durationMs: normalizeDurationMs(asset.duration_ms),
              mediaURL: asset.media_url,
              mimeType: asset.mime_type,
              source: { kind: "project_asset", assetID: asset.id },
            })),
    [isAudio, projectAssetsQuery.data],
  );

  const audioLibraryCandidates = useMemo<AudioCandidate[]>(
    () =>
      !isAudio
        ? []
        : (libraryItemsQuery.data ?? [])
            .filter((item) => {
              if (item.kind !== "audio" || !item.media?.media_url) return false;
              return libraryScope === "all" || item.scope === libraryScope;
            })
            .map((item) => ({
              key: `library:${item.id}`,
              testIDSuffix: `library-${item.id}`,
              name: item.name || item.media?.name || item.id,
              matchText: `${item.name} ${item.media?.name ?? ""}`.trim().toLowerCase(),
              durationMs: normalizeDurationMs(item.media?.duration_ms ?? 0),
              mediaURL: item.media?.media_url ?? "",
              mimeType: item.media?.mime_type ?? "",
              source: { kind: "library_item", libraryItemID: item.id },
            })),
    [isAudio, libraryItemsQuery.data, libraryScope],
  );

  const imageProjectCandidates = useMemo<ImageCandidate[]>(
    () =>
      isAudio
        ? []
        : (projectAssetsQuery.data ?? [])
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
    [isAudio, projectAssetsQuery.data],
  );

  const imageLibraryCandidates = useMemo<ImageCandidate[]>(
    () =>
      isAudio
        ? []
        : (libraryItemsQuery.data ?? [])
            .filter((item) => {
              if (
                item.kind !== "image" ||
                !item.media?.media_url ||
                !isAllowedWatermarkMime(item.media.mime_type)
              ) {
                return false;
              }
              return libraryScope === "all" || item.scope === libraryScope;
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
    [isAudio, libraryItemsQuery.data, libraryScope],
  );

  const filteredAudioCanvas = useMemo(
    () => (canvasAudioQuery.data ?? []).filter((item) => matchesSearch(item.matchText, search)),
    [canvasAudioQuery.data, search],
  );
  const filteredAudioProject = useMemo(
    () => audioProjectCandidates.filter((item) => matchesSearch(item.matchText, search)),
    [audioProjectCandidates, search],
  );
  const filteredAudioLibrary = useMemo(
    () => audioLibraryCandidates.filter((item) => matchesSearch(item.matchText, search)),
    [audioLibraryCandidates, search],
  );

  const filteredImageCanvas = useMemo(
    () => (canvasImageQuery.data ?? []).filter((item) => matchesSearch(item.matchText, search)),
    [canvasImageQuery.data, search],
  );
  const filteredImageProject = useMemo(
    () => imageProjectCandidates.filter((item) => matchesSearch(item.matchText, search)),
    [imageProjectCandidates, search],
  );
  const filteredImageLibrary = useMemo(
    () => imageLibraryCandidates.filter((item) => matchesSearch(item.matchText, search)),
    [imageLibraryCandidates, search],
  );

  const handleSelectAudioCandidate = useCallback(
    (candidate: AudioCandidate) => {
      if (props.mediaKind !== "audio") return;
      stopAudition();
      props.onSelect({
        source: candidate.source,
        name: candidate.name,
        durationMs: candidate.durationMs,
        mediaURL: candidate.mediaURL,
        mimeType: candidate.mimeType,
      });
    },
    [props, stopAudition],
  );

  const handleSelectImageCandidate = useCallback(
    (candidate: ImageCandidate) => {
      if (props.mediaKind !== "image") return;
      props.onSelect({
        source: candidate.source,
        name: candidate.name,
        width: candidate.width,
        height: candidate.height,
        mediaURL: candidate.mediaURL,
        thumbnailURL: candidate.thumbnailURL,
        mimeType: candidate.mimeType,
      });
    },
    [props],
  );

  const handleImportLocal = useCallback(async () => {
    if (importing) return;
    stopAudition();
    setImportError(null);
    const requestSession = sessionKey;
    const requestAttempt = (importAttemptRef.current += 1);
    const isStale = () =>
      !mountedRef.current ||
      latestSessionRef.current !== requestSession ||
      importAttemptRef.current !== requestAttempt;
    const trigger = activeFocusElement();
    const fallback = importButtonRef.current;

    let chosenPath = "";
    try {
      try {
        chosenPath =
          props.mediaKind === "audio"
            ? await api.mediaFiles.chooseAudio()
            : await api.mediaFiles.chooseImage();
      } finally {
        restoreFocusAfterNativeCommand(trigger, fallback);
      }
    } catch (cause) {
      if (isStale()) return;
      setImportError(translateLibraryError(cause, importFailedMessage));
      return;
    }
    if (!chosenPath || isStale()) return;

    setImporting(true);
    try {
      if (props.mediaKind === "audio") {
        const imported = await api.assets.importAudioFile(projectID, chosenPath);
        if (isStale()) return;
        void queryClient.invalidateQueries({
          queryKey: queryKeys.library.projectAssets(projectID),
        });
        props.onSelect({
          source: { kind: "project_asset", assetID: imported.id },
          name: imported.name || imported.id,
          durationMs: normalizeDurationMs(imported.duration_ms),
          mediaURL: imported.media_url,
          mimeType: imported.mime_type,
        });
      } else {
        const imported = await api.assets.importImageFile(projectID, chosenPath);
        if (isStale()) return;
        void queryClient.invalidateQueries({
          queryKey: queryKeys.library.projectAssets(projectID),
        });
        if (!isAllowedWatermarkMime(imported.mime_type)) {
          setImportError(messages.videoWatermarkUnsupportedMime());
          return;
        }
        props.onSelect({
          source: { kind: "project_asset", assetID: imported.id },
          name: imported.name || imported.id,
          width: imported.width,
          height: imported.height,
          mediaURL: imported.media_url,
          thumbnailURL: imported.thumbnail_url || imported.media_url,
          mimeType: imported.mime_type,
        });
      }
    } catch (cause) {
      if (isStale()) return;
      setImportError(translateLibraryError(cause, importFailedMessage));
    } finally {
      if (!isStale()) {
        setImporting(false);
      }
    }
  }, [
    importFailedMessage,
    importing,
    messages,
    projectID,
    props,
    queryClient,
    sessionKey,
    stopAudition,
  ]);

  const handleTabChange = (nextValue: unknown) => {
    if (nextValue === "canvas" || nextValue === "project" || nextValue === "library") {
      if (nextValue !== tab) {
        stopAudition();
        invalidatePendingImport();
        setImportError(null);
        onTabChange(nextValue);
      }
    }
  };

  let loadError: string | null = null;
  if (tab === "canvas") {
    const query = isAudio ? canvasAudioQuery : canvasImageQuery;
    if (query.isError) loadError = translateLibraryError(query.error, loadFailedMessage);
  } else if (tab === "project" && projectAssetsQuery.isError) {
    loadError = translateLibraryError(projectAssetsQuery.error, loadFailedMessage);
  } else if (tab === "library" && libraryItemsQuery.isError) {
    loadError = translateLibraryError(libraryItemsQuery.error, loadFailedMessage);
  }

  const renderAudioList = (
    items: readonly AudioCandidate[],
    loading: boolean,
    emptyText: string,
  ): React.JSX.Element => {
    if (loading) {
      return (
        <div className="media-editor-picker-empty">
          <LoaderCircle size={15} className="spin" aria-hidden="true" />
        </div>
      );
    }
    if (items.length === 0) {
      return (
        <div className="media-editor-picker-empty">
          <span>{search.trim() ? messages.panelSearchNoMatches() : emptyText}</span>
        </div>
      );
    }
    return (
      <div className="media-editor-picker-list" role="list">
        {items.map((item) => {
          const isPlaying = audition.auditionKey === item.key;
          const durationLabel =
            item.durationMs > 0
              ? formatTrimTimecode(item.durationMs)
              : messages.videoMuxPickerAudioDurationUnknown();
          return (
            <div key={item.key} role="listitem" className="media-editor-picker-row">
              <button
                type="button"
                data-testid={`${prefix}-item-${item.testIDSuffix}`}
                className="media-editor-picker-row-select"
                onClick={() => handleSelectAudioCandidate(item)}
              >
                <span className="media-editor-picker-row-icon" aria-hidden="true">
                  <AudioLines size={14} />
                </span>
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink-primary">
                  {item.name}
                </span>
                <span className="flex-none font-mono text-[11px] font-medium text-ink-secondary tabular-nums">
                  {durationLabel}
                </span>
              </button>
              <button
                type="button"
                data-testid={`${prefix}-audition-${item.testIDSuffix}`}
                className={cn("media-editor-picker-aud-play", isPlaying && "is-playing")}
                aria-label={
                  isPlaying
                    ? messages.videoMuxPickerAuditionPause(item.name)
                    : messages.videoMuxPickerAuditionPlay(item.name)
                }
                aria-pressed={isPlaying}
                onClick={(event) => {
                  event.stopPropagation();
                  audition.toggleAudition(item);
                }}
              >
                {isPlaying ? (
                  <Pause size={12} variant="fill" aria-hidden="true" />
                ) : (
                  <Play size={12} variant="fill" aria-hidden="true" />
                )}
              </button>
            </div>
          );
        })}
      </div>
    );
  };

  const renderImageGrid = (
    items: readonly ImageCandidate[],
    loading: boolean,
    emptyText: string,
  ): React.JSX.Element => {
    if (loading) {
      return (
        <div className="media-editor-picker-empty">
          <LoaderCircle size={15} className="spin" aria-hidden="true" />
        </div>
      );
    }
    if (items.length === 0) {
      return (
        <div className="media-editor-picker-empty">
          <span>{search.trim() ? messages.panelSearchNoMatches() : emptyText}</span>
        </div>
      );
    }
    return (
      <div className="media-editor-picker-grid" role="list">
        {items.map((item) => {
          const dims = formatDimensions(item.width, item.height);
          return (
            <button
              key={item.key}
              type="button"
              role="listitem"
              data-testid={`${prefix}-item-${item.testIDSuffix}`}
              className="media-editor-picker-card"
              onClick={() => handleSelectImageCandidate(item)}
            >
              <span className="media-editor-picker-card-preview image-editor-checkerboard">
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

  const inlineError = importError ?? audition.auditionError ?? loadError;
  const title = isAudio ? messages.videoMuxPickerTitle() : messages.videoWatermarkPickerTitle();
  const sourcesAria = isAudio
    ? messages.videoMuxPickerSourcesAriaLabel()
    : messages.videoWatermarkPickerSourcesAriaLabel();
  const searchAria = isAudio
    ? messages.videoMuxPickerSearchAriaLabel()
    : messages.videoWatermarkPickerSearchAriaLabel();
  const importingLabel = isAudio
    ? messages.videoMuxPickerImporting()
    : messages.videoWatermarkPickerImporting();

  return (
    <section data-testid={prefix} className="media-editor-picker" aria-label={title}>
      <div className="media-editor-picker-head">
        <div className="media-editor-picker-head-left">
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid={`${prefix}-back`}
            onClick={() => {
              stopAudition();
              invalidatePendingImport();
              onBack();
            }}
          >
            <ArrowLeft size={13} aria-hidden="true" />
            <span>{messages.sharedActionBack()}</span>
          </Button>
          <span className="truncate text-[13px] font-semibold text-ink-primary">{title}</span>
        </div>

        <Button
          ref={importButtonRef}
          type="button"
          variant="primary"
          size="xs"
          data-testid={`${prefix}-import-local`}
          disabled={importing}
          aria-busy={importing}
          onClick={() => void handleImportLocal()}
        >
          {importing ? (
            <LoaderCircle size={13} className="spin" aria-hidden="true" />
          ) : (
            <Upload size={13} aria-hidden="true" />
          )}
          <span>{importing ? importingLabel : messages.mediaPickerImportLocal()}</span>
        </Button>
      </div>

      <Tabs value={tab} onValueChange={handleTabChange} className="flex min-h-0 flex-1 flex-col">
        <div className="media-editor-picker-toolbar">
          <TabsList className="media-editor-picker-tabs" aria-label={sourcesAria}>
            <TabsTab
              value="canvas"
              data-testid={`${prefix}-tab-canvas`}
              className={cn("media-editor-picker-tab", tab === "canvas" && "is-active")}
            >
              {messages.mediaPickerTabCanvas()}
            </TabsTab>
            <TabsTab
              value="project"
              data-testid={`${prefix}-tab-project`}
              className={cn("media-editor-picker-tab", tab === "project" && "is-active")}
            >
              {messages.mediaPickerTabProject()}
            </TabsTab>
            <TabsTab
              value="library"
              data-testid={`${prefix}-tab-library`}
              className={cn("media-editor-picker-tab", tab === "library" && "is-active")}
            >
              {messages.mediaPickerTabLibrary()}
            </TabsTab>
          </TabsList>

          <div className="media-editor-picker-filter-row">
            {tab === "library" ? (
              <div
                className="media-editor-seg media-editor-picker-scope"
                role="group"
                aria-label={messages.pickerLibraryScopeAriaLabel()}
              >
                {(["all", "project", "global"] as const).map((scope) => (
                  <button
                    key={scope}
                    type="button"
                    data-testid={`${prefix}-scope-${scope}`}
                    className={cn("media-editor-seg-btn", libraryScope === scope && "is-active")}
                    aria-pressed={libraryScope === scope}
                    onClick={() => {
                      stopAudition();
                      onLibraryScopeChange(scope);
                    }}
                  >
                    {libraryScopeLabel(scope, messages)}
                  </button>
                ))}
              </div>
            ) : null}

            <InputWell
              ref={searchInputRef}
              radius="xs"
              size="sm"
              className="media-editor-picker-search"
              data-testid={`${prefix}-search`}
              aria-label={searchAria}
              leading={<Search size={12} className="flex-none text-ink-muted" aria-hidden="true" />}
              placeholder={messages.mediaPickerSearchPlaceholder()}
              value={search}
              onChange={(event) => onSearchChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && search) {
                  event.preventDefault();
                  event.stopPropagation();
                  onSearchChange("");
                }
              }}
            />
          </div>
        </div>

        {inlineError ? (
          <div className="media-editor-stage-alerts">
            <div
              role="alert"
              data-testid={`${prefix}-error`}
              className="media-editor-banner is-error"
            >
              <CircleAlert size={14} className="flex-none" aria-hidden="true" />
              <span className="min-w-0 flex-1 break-words">{inlineError}</span>
            </div>
          </div>
        ) : null}

        <TabsPanel value="canvas" className="media-editor-picker-panel">
          {isAudio
            ? renderAudioList(
                filteredAudioCanvas,
                canvasAudioQuery.isPending,
                messages.videoMuxPickerEmptyCanvas(),
              )
            : renderImageGrid(
                filteredImageCanvas,
                canvasImageQuery.isPending,
                messages.videoWatermarkPickerEmptyCanvas(),
              )}
        </TabsPanel>

        <TabsPanel value="project" className="media-editor-picker-panel">
          {isAudio
            ? renderAudioList(
                filteredAudioProject,
                projectAssetsQuery.isPending,
                messages.videoMuxPickerEmptyProject(),
              )
            : renderImageGrid(
                filteredImageProject,
                projectAssetsQuery.isPending,
                messages.videoWatermarkPickerEmptyProject(),
              )}
        </TabsPanel>

        <TabsPanel value="library" className="media-editor-picker-panel">
          {isAudio
            ? renderAudioList(
                filteredAudioLibrary,
                libraryItemsQuery.isPending,
                messages.videoMuxPickerEmptyLibrary(),
              )
            : renderImageGrid(
                filteredImageLibrary,
                libraryItemsQuery.isPending,
                messages.videoWatermarkPickerEmptyLibrary(),
              )}
        </TabsPanel>
      </Tabs>

      {isAudio ? (
        <audio
          ref={audition.setAudioEl}
          data-testid={`${prefix}-audition-audio`}
          preload="none"
          hidden
          onEnded={audition.handleEnded}
          onError={audition.handleError}
        />
      ) : null}
    </section>
  );
}
