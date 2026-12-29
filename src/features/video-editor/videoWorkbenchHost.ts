import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent as ReactSyntheticEvent,
} from "react";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { OverlayFontCatalog, VideoAudioProbeResult } from "@/api/client";
import type {
  MediaEditorTransportProps,
  MediaEditorViewerHeaderProps,
} from "@/components/shared/MediaEditorShell";

export interface WorkbenchStageSize {
  readonly width: number;
  readonly height: number;
}

export interface WorkbenchVideoHandlers {
  readonly onLoadedMetadata?: (event: ReactSyntheticEvent<HTMLVideoElement>) => void;
  readonly onLoadedData?: (event: ReactSyntheticEvent<HTMLVideoElement>) => void;
  readonly onDurationChange?: (event: ReactSyntheticEvent<HTMLVideoElement>) => void;
  readonly onPlay?: (event: ReactSyntheticEvent<HTMLVideoElement>) => void;
  readonly onPause?: (event: ReactSyntheticEvent<HTMLVideoElement>) => void;
  readonly onTimeUpdate?: (event: ReactSyntheticEvent<HTMLVideoElement>) => void;
  readonly onSeeked?: (event: ReactSyntheticEvent<HTMLVideoElement>) => void;
  readonly onEnded?: (event: ReactSyntheticEvent<HTMLVideoElement>) => void;
  readonly onError?: (event: ReactSyntheticEvent<HTMLVideoElement>) => void;
}

export interface WorkbenchStageHandlers {
  readonly onClick?: (event: ReactMouseEvent<HTMLDivElement>) => void;
  readonly onPointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

interface WorkbenchStageChrome {
  readonly stageAriaHidden: boolean;
  readonly stageTestID: string;
  readonly stageFlush: boolean;
  readonly stageFocusMode?: "inset" | "outer";
  readonly videoTestID: string;
  readonly videoAriaLabel: string;
  readonly videoOffscreen: boolean;
  readonly videoStyle?: CSSProperties;
}

export interface WorkbenchChromeState {
  readonly viewerHeader: MediaEditorViewerHeaderProps;
  readonly stage: WorkbenchStageChrome;
  readonly transport: MediaEditorTransportProps;
}

export interface WorkbenchSlots {
  readonly stageOverlay: HTMLDivElement;
  readonly alerts: HTMLDivElement;
  readonly timeline: HTMLDivElement;
  readonly inspector: HTMLDivElement;
  readonly picker: HTMLDivElement;
}

type SessionAsyncResourceState<TValue> =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: TValue }
  | { readonly status: "error" };

export interface VideoWorkbenchHost {
  readonly videoEl: HTMLVideoElement | null;
  readonly stageEl: HTMLDivElement | null;
  readonly stageSize: WorkbenchStageSize;
  readonly remeasureStageSize: () => void;
  readonly slots: WorkbenchSlots;
  readonly syncChrome: (chrome: WorkbenchChromeState) => void;
  readonly syncHandlers: (
    videoHandlers: WorkbenchVideoHandlers,
    stageHandlers: WorkbenchStageHandlers,
  ) => void;
  readonly videoLoadFailed: boolean;
  readonly videoProbe: SessionAsyncResourceState<VideoAudioProbeResult>;
  readonly ensureVideoProbe: (force?: boolean) => void;
  readonly fontCatalog: SessionAsyncResourceState<OverlayFontCatalog>;
  readonly ensureFontCatalog: (force?: boolean) => void;
}

interface SessionAsyncResourceHandle<TValue> {
  readonly state: SessionAsyncResourceState<TValue>;
  readonly ensure: (force?: boolean) => void;
  readonly prewarm: () => void;
}

/**
 * Single-source-of-truth async cache scoped to one workbench media session.
 * Distinguishes speculative background prewarm from explicit tool consumption via
 * consumerRequestedRef so an in-flight prewarm that fails after a tool mounts always
 * transitions to "error" (showing retry) instead of resetting back to "idle".
 */
export function useSessionAsyncResource<TValue>(
  fetcher: (() => Promise<TValue>) | null,
): SessionAsyncResourceHandle<TValue> {
  const [state, setState] = useState<SessionAsyncResourceState<TValue>>({ status: "idle" });
  const statusRef = useRef<SessionAsyncResourceState<TValue>["status"]>("idle");
  const consumerRequestedRef = useRef(false);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const fetcherRef = useRef(fetcher);

  statusRef.current = state.status;
  fetcherRef.current = fetcher;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
    };
  }, []);

  const startFetch = useCallback(() => {
    const run = fetcherRef.current;
    if (!run) return;
    const seq = (seqRef.current += 1);
    statusRef.current = "loading";
    setState({ status: "loading" });
    void run()
      .then((data) => {
        if (!mountedRef.current || seqRef.current !== seq) return;
        statusRef.current = "ready";
        setState({ status: "ready", data });
      })
      .catch(() => {
        if (!mountedRef.current || seqRef.current !== seq) return;
        if (consumerRequestedRef.current) {
          statusRef.current = "error";
          setState({ status: "error" });
          return;
        }
        statusRef.current = "idle";
        setState({ status: "idle" });
      });
  }, []);

  const ensure = useCallback(
    (force = false) => {
      consumerRequestedRef.current = true;
      if (!force && (statusRef.current === "loading" || statusRef.current === "ready")) {
        return;
      }
      startFetch();
    },
    [startFetch],
  );

  const prewarm = useCallback(() => {
    if (statusRef.current !== "idle") return;
    startFetch();
  }, [startFetch]);

  return { state, ensure, prewarm };
}

const NOOP = () => {};

function defaultChromeState(): WorkbenchChromeState {
  return {
    viewerHeader: {
      durationText: "00:00.000",
      playheadText: "00:00.000",
    },
    stage: {
      stageAriaHidden: false,
      stageTestID: "video-trim-stage",
      stageFlush: false,
      videoTestID: "video-trim-video",
      videoAriaLabel: "",
      videoOffscreen: false,
    },
    transport: {
      paused: true,
      disabled: true,
      loop: true,
      playLabel: "",
      pauseLabel: "",
      onJumpToStart: NOOP,
      onTogglePlay: NOOP,
      onToggleLoop: NOOP,
    },
  };
}

export function resolveInitialVideoDurationMs(
  recordedMs: number,
  videoEl: HTMLVideoElement | null,
  normalize: (rawMs: number) => number,
): number {
  if (recordedMs > 0) return recordedMs;
  if (videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
    return normalize(videoEl.duration * 1000);
  }
  return 0;
}

export function buildContainedVideoStyle(
  rect: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  } | null,
): CSSProperties | undefined {
  if (!rect) return undefined;
  return {
    position: "absolute",
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    maxWidth: "none",
    maxHeight: "none",
    objectFit: "fill",
  };
}

function sameViewerHeader(
  prev: MediaEditorViewerHeaderProps,
  next: MediaEditorViewerHeaderProps,
): boolean {
  return (
    prev.durationText === next.durationText &&
    prev.durationAriaLabel === next.durationAriaLabel &&
    prev.durationTestID === next.durationTestID &&
    prev.playheadText === next.playheadText &&
    prev.playheadAriaLabel === next.playheadAriaLabel &&
    prev.playheadTestID === next.playheadTestID
  );
}

function sameStyle(prev?: CSSProperties, next?: CSSProperties): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.position === next.position &&
    prev.left === next.left &&
    prev.top === next.top &&
    prev.width === next.width &&
    prev.height === next.height &&
    prev.maxWidth === next.maxWidth &&
    prev.maxHeight === next.maxHeight &&
    prev.objectFit === next.objectFit
  );
}

function sameStageChrome(prev: WorkbenchStageChrome, next: WorkbenchStageChrome): boolean {
  return (
    prev.stageAriaHidden === next.stageAriaHidden &&
    prev.stageTestID === next.stageTestID &&
    prev.stageFlush === next.stageFlush &&
    prev.stageFocusMode === next.stageFocusMode &&
    prev.videoTestID === next.videoTestID &&
    prev.videoAriaLabel === next.videoAriaLabel &&
    prev.videoOffscreen === next.videoOffscreen &&
    sameStyle(prev.videoStyle, next.videoStyle)
  );
}

function sameTransport(prev: MediaEditorTransportProps, next: MediaEditorTransportProps): boolean {
  return (
    prev.paused === next.paused &&
    prev.disabled === next.disabled &&
    prev.loop === next.loop &&
    prev.playLabel === next.playLabel &&
    prev.pauseLabel === next.pauseLabel &&
    prev.homeTestID === next.homeTestID &&
    prev.playTestID === next.playTestID &&
    prev.loopTestID === next.loopTestID &&
    prev.volumeTestID === next.volumeTestID &&
    prev.right === next.right &&
    prev.onJumpToStart === next.onJumpToStart &&
    prev.onTogglePlay === next.onTogglePlay &&
    prev.onToggleLoop === next.onToggleLoop
  );
}

export type WorkbenchChromeStore = StoreApi<WorkbenchChromeState>;

export function createWorkbenchChromeStore(): WorkbenchChromeStore {
  return createStore<WorkbenchChromeState>(defaultChromeState);
}

export function updateWorkbenchChromeStore(
  store: WorkbenchChromeStore,
  next: WorkbenchChromeState,
): void {
  const prev = store.getState();
  const headerChanged = !sameViewerHeader(prev.viewerHeader, next.viewerHeader);
  const stageChanged = !sameStageChrome(prev.stage, next.stage);
  const transportChanged = !sameTransport(prev.transport, next.transport);
  if (!headerChanged && !stageChanged && !transportChanged) return;
  store.setState({
    viewerHeader: headerChanged ? next.viewerHeader : prev.viewerHeader,
    stage: stageChanged ? next.stage : prev.stage,
    transport: transportChanged ? next.transport : prev.transport,
  });
}
