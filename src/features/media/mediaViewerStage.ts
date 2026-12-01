/**
 * Player controls own their pointer gestures. Their context menus must not reach the stage menu
 * or change playback position.
 */
export function isMediaViewerStageControlTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        ".media-viewer-video-controls, .media-viewer-audio-controls, .media-viewer-play, .media-viewer-waveform",
      ),
    )
  );
}
