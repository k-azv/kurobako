import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type Asset, type AssetItem } from "@/api/client";
import { EnsureQueryClientProvider, queryKeys } from "@/api/queries";
import { applyPlaybackVolume, usePlaybackVolume } from "@/components/shared/playbackVolume";
import type { VideoMuxAudioSource } from "@/components/shared/videoMux";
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
import { useLocale } from "@/lib/i18n";
import { isMediaKind } from "@/lib/mediaAssets";
import { cn } from "@/lib/utils";
import { formatTrimTimecode, normalizeDurationMs } from "./videoTrimModel";

type AudioPickerSource = "canvas" | "project" | "library" | "local";
type LibraryScopeFilter = "all" | "project" | "global";

export interface SelectedMuxAudio {
  readonly source: VideoMuxAudioSource;
  readonly name: string;
  readonly durationMs: number;
  readonly mediaURL: string;
  readonly mimeType: string;
}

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

export interface VideoMuxAudioPickerViewProps {
  readonly active: boolean;
  readonly modalOpen: boolean;
  readonly projectID: string;
  readonly sessionID: number;
  readonly onBack: () => void;
  readonly onSelect: (audio: SelectedMuxAudio) => void;
}

function matchesSearch(candidate: AudioCandidate, query: string): boolean {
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

export function VideoMuxAudioPickerView(props: VideoMuxAudioPickerViewProps): React.JSX.Element {
  return (
    <EnsureQueryClientProvider>
      <VideoMuxAudioPickerContent {...props} />
    </EnsureQueryClientProvider>
  );
}

function releaseAudioElement(audio: HTMLAudioElement): void {
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
}

function useAudioAudition(
  sessionID: number,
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
  const latestSessionRef = useRef(sessionID);
  audioElRef.current = audioEl;
  latestSessionRef.current = sessionID;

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

  // Capture the DOM node in effect scope because React clears refs before unmount cleanups run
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
      const requestSession = sessionID;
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
    [auditionKey, loadFailedMessage, sessionID, stopAudition, volumeState],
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

  const clearAuditionError = useCallback(() => setAuditionError(null), []);

  return {
    setAudioEl,
    auditionKey,
    auditionError,
    clearAuditionError,
    stopAudition,
    toggleAudition,
    handleEnded,
    handleError,
  };
}

function VideoMuxAudioPickerContent({
  active,
  modalOpen,
  projectID,
  sessionID,
  onBack,
  onSelect,
}: VideoMuxAudioPickerViewProps): React.JSX.Element {
  const { messages } = useLocale();
  const queryClient = useQueryClient();
  const volumeState = usePlaybackVolume();

  const [tab, setTab] = useState<AudioPickerSource>("canvas");
  const [libraryScope, setLibraryScope] = useState<LibraryScopeFilter>("all");
  const [search, setSearch] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const latestSessionRef = useRef(sessionID);
  const activeRef = useRef(active);
  latestSessionRef.current = sessionID;
  activeRef.current = active;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const {
    setAudioEl: setAuditionAudioEl,
    auditionKey,
    auditionError,
    clearAuditionError,
    stopAudition,
    toggleAudition,
    handleEnded: handleAuditionEnded,
    handleError: handleAuditionError,
  } = useAudioAudition(sessionID, volumeState, messages.videoMuxAudioLoadFailed());

  useEffect(() => {
    stopAudition();
    setTab("canvas");
    setLibraryScope("all");
    setSearch("");
    setImporting(false);
    setImportError(null);
  }, [sessionID, stopAudition]);

  useEffect(() => {
    if (!active || !modalOpen) {
      stopAudition();
      return;
    }
    setImportError(null);
    clearAuditionError();
  }, [active, clearAuditionError, modalOpen, stopAudition]);

  // Use a dedicated key under queryKeys.projects.all so we never collide with ReferencePickerPanel's canvas cache shape
  const canvasAudioQuery = useQuery({
    queryKey: [...queryKeys.projects.all, "canvas-audio-nodes", projectID] as const,
    staleTime: Infinity,
    enabled: modalOpen && active && Boolean(projectID),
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

  // Preserve the shared Asset[] cache shape consumed by ReferencePickerPanel and LibraryModal
  const projectAssetsQuery = useQuery({
    queryKey: queryKeys.library.projectAssets(projectID),
    enabled: modalOpen && active && Boolean(projectID),
    queryFn: async (): Promise<Asset[]> =>
      (await api.assets.listProjectAssets(projectID)).filter((asset) => isMediaKind(asset.kind)),
  });

  // Preserve the shared AssetItem[] cache shape consumed by ReferencePickerPanel and LibraryModal
  const libraryItemsQuery = useQuery({
    queryKey: queryKeys.library.mediaItems(projectID),
    enabled: modalOpen && active && Boolean(projectID),
    queryFn: async (): Promise<AssetItem[]> =>
      (await api.library.listMediaItems(projectID)).filter((item) => isMediaKind(item.kind)),
  });

  const projectCandidates = useMemo<AudioCandidate[]>(
    () =>
      (projectAssetsQuery.data ?? [])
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
    [projectAssetsQuery.data],
  );

  const libraryCandidates = useMemo<AudioCandidate[]>(
    () =>
      (libraryItemsQuery.data ?? [])
        .filter((item) => {
          if (item.kind !== "audio" || !item.media?.media_url) return false;
          if (libraryScope === "all") return true;
          return item.scope === libraryScope;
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
    [libraryItemsQuery.data, libraryScope],
  );

  const filteredCanvas = useMemo(
    () => (canvasAudioQuery.data ?? []).filter((item) => matchesSearch(item, search)),
    [canvasAudioQuery.data, search],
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
    (candidate: AudioCandidate) => {
      stopAudition();
      onSelect({
        source: candidate.source,
        name: candidate.name,
        durationMs: candidate.durationMs,
        mediaURL: candidate.mediaURL,
        mimeType: candidate.mimeType,
      });
    },
    [onSelect, stopAudition],
  );

  const handleChooseLocal = useCallback(async () => {
    if (importing) return;
    stopAudition();
    setImportError(null);
    const requestSession = sessionID;
    let chosenPath = "";
    try {
      chosenPath = await api.mediaFiles.chooseAudio();
    } catch (cause) {
      if (!mountedRef.current || latestSessionRef.current !== requestSession) return;
      setImportError(translateLibraryError(cause, messages.videoMuxPickerImportFailed()));
      return;
    }
    if (!chosenPath || !mountedRef.current || latestSessionRef.current !== requestSession) return;

    setImporting(true);
    try {
      const imported = await api.assets.importAudioFile(projectID, chosenPath);
      if (!mountedRef.current || latestSessionRef.current !== requestSession) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.library.projectAssets(projectID) });
      if (!activeRef.current) return;
      onSelect({
        source: { kind: "project_asset", assetID: imported.id },
        name: imported.name || imported.id,
        durationMs: normalizeDurationMs(imported.duration_ms),
        mediaURL: imported.media_url,
        mimeType: imported.mime_type,
      });
    } catch (cause) {
      if (!mountedRef.current || latestSessionRef.current !== requestSession) return;
      setImportError(translateLibraryError(cause, messages.videoMuxPickerImportFailed()));
    } finally {
      if (mountedRef.current && latestSessionRef.current === requestSession) {
        setImporting(false);
      }
    }
  }, [importing, messages, onSelect, projectID, queryClient, sessionID, stopAudition]);

  const handleTabChange = (nextValue: unknown) => {
    if (
      nextValue === "canvas" ||
      nextValue === "project" ||
      nextValue === "library" ||
      nextValue === "local"
    ) {
      stopAudition();
      setImportError(null);
      setTab(nextValue);
    }
  };

  let loadError: string | null = null;
  if (tab === "canvas" && canvasAudioQuery.isError) {
    loadError = translateLibraryError(canvasAudioQuery.error, messages.videoMuxPickerLoadFailed());
  } else if (tab === "project" && projectAssetsQuery.isError) {
    loadError = translateLibraryError(
      projectAssetsQuery.error,
      messages.videoMuxPickerLoadFailed(),
    );
  } else if (tab === "library" && libraryItemsQuery.isError) {
    loadError = translateLibraryError(libraryItemsQuery.error, messages.videoMuxPickerLoadFailed());
  }

  const renderList = (
    items: readonly AudioCandidate[],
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
      <div className="video-mux-picker-list" role="list">
        {items.map((item) => {
          const isPlaying = auditionKey === item.key;
          const durationLabel =
            item.durationMs > 0
              ? formatTrimTimecode(item.durationMs)
              : messages.videoMuxPickerAudioDurationUnknown();
          return (
            <div key={item.key} role="listitem" className="video-mux-picker-row">
              <button
                type="button"
                data-testid={`video-mux-picker-item-${item.testIDSuffix}`}
                className="video-mux-picker-row-select"
                onClick={() => handleSelectCandidate(item)}
              >
                <span className="video-mux-picker-row-icon" aria-hidden="true">
                  <AudioLines size={15} />
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink-primary">
                  {item.name}
                </span>
                <span className="flex-none font-mono text-[11px] font-semibold text-ink-secondary tabular-nums">
                  {durationLabel}
                </span>
              </button>
              <button
                type="button"
                data-testid={`video-mux-picker-audition-${item.testIDSuffix}`}
                className={cn("video-mux-picker-row-play", isPlaying && "is-playing")}
                aria-label={
                  isPlaying
                    ? messages.videoMuxPickerAuditionPause(item.name)
                    : messages.videoMuxPickerAuditionPlay(item.name)
                }
                aria-pressed={isPlaying}
                onClick={(event) => {
                  event.stopPropagation();
                  toggleAudition(item);
                }}
              >
                {isPlaying ? (
                  <Pause size={13} variant="fill" aria-hidden="true" />
                ) : (
                  <Play size={13} variant="fill" aria-hidden="true" />
                )}
              </button>
            </div>
          );
        })}
      </div>
    );
  };

  const inlineError = importError ?? auditionError ?? loadError;

  return (
    <section
      data-testid="video-mux-picker"
      hidden={!active}
      className="video-mux-view video-mux-view--picker"
      aria-label={messages.videoMuxPickerTitle()}
    >
      <div className="video-mux-picker-subbar">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="video-mux-picker-back"
          onClick={() => {
            stopAudition();
            onBack();
          }}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{messages.sharedActionBack()}</span>
        </Button>
        <span className="truncate text-[13px] font-semibold text-ink-primary">
          {messages.videoMuxPickerTitle()}
        </span>
      </div>

      <Tabs value={tab} onValueChange={handleTabChange} className="flex min-h-0 flex-1 flex-col">
        <div className="video-mux-picker-controls">
          <TabsList
            variant="segmented"
            className="w-fit"
            aria-label={messages.videoMuxPickerSourcesAriaLabel()}
          >
            <TabsTab value="canvas" data-testid="video-mux-picker-tab-canvas">
              {messages.pickerSourceCanvas()}
            </TabsTab>
            <TabsTab value="project" data-testid="video-mux-picker-tab-project">
              {messages.pickerSourceProject()}
            </TabsTab>
            <TabsTab value="library" data-testid="video-mux-picker-tab-library">
              {messages.pickerSourceLibrary()}
            </TabsTab>
            <TabsTab value="local" data-testid="video-mux-picker-tab-local">
              {messages.videoMuxPickerLocalTab()}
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
                      data-testid={`video-mux-picker-scope-${scope}`}
                      className={cn("video-mux-segment-btn", libraryScope === scope && "is-active")}
                      aria-pressed={libraryScope === scope}
                      onClick={() => {
                        stopAudition();
                        setLibraryScope(scope);
                      }}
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
                data-testid="video-mux-picker-search"
                aria-label={messages.videoMuxPickerSearchAriaLabel()}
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
            data-testid="video-mux-picker-error"
            className="image-editor-error-banner"
          >
            <CircleAlert size={14} className="flex-none" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{inlineError}</span>
          </div>
        ) : null}

        <TabsPanel value="canvas" className="video-mux-picker-panel">
          {renderList(
            filteredCanvas,
            canvasAudioQuery.isPending,
            messages.videoMuxPickerEmptyCanvas(),
          )}
        </TabsPanel>

        <TabsPanel value="project" className="video-mux-picker-panel">
          {renderList(
            filteredProject,
            projectAssetsQuery.isPending,
            messages.videoMuxPickerEmptyProject(),
          )}
        </TabsPanel>

        <TabsPanel value="library" className="video-mux-picker-panel">
          {renderList(
            filteredLibrary,
            libraryItemsQuery.isPending,
            messages.videoMuxPickerEmptyLibrary(),
          )}
        </TabsPanel>

        <TabsPanel value="local" className="video-mux-picker-panel">
          <div className="video-mux-picker-local">
            <p className="m-0 max-w-[420px] text-center text-[13px] text-ink-secondary">
              {messages.videoMuxPickerLocalHint()}
            </p>
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="video-mux-picker-choose-local"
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
                  ? messages.videoMuxPickerImporting()
                  : messages.videoMuxPickerChooseLocal()}
              </span>
            </Button>
          </div>
        </TabsPanel>
      </Tabs>

      <audio
        ref={setAuditionAudioEl}
        data-testid="video-mux-picker-audition-audio"
        preload="none"
        hidden
        onEnded={handleAuditionEnded}
        onError={handleAuditionError}
      />
    </section>
  );
}
