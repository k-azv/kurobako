import { useLayoutEffect, useMemo } from "react";
import {
  CanvasPlaybackCoordinator,
  type CanvasPlaybackArbitrator,
} from "../../canvasPlaybackCoordinator";
import { createCanvasPlaybackFocus, type PlaybackFocusRegistry } from "../../canvasPlaybackFocus";
import { isPlaybackSuspendedFocusTarget } from "../../uiTargets";

export interface CanvasPlaybackState extends PlaybackFocusRegistry {
  arbitrator: CanvasPlaybackArbitrator;
}

export function useCanvasPlayback(): CanvasPlaybackState {
  const arbitrator = useMemo(() => new CanvasPlaybackCoordinator(), []);
  const focus = useMemo(
    () => createCanvasPlaybackFocus({ isSuspendedTarget: isPlaybackSuspendedFocusTarget }),
    [],
  );

  useLayoutEffect(() => focus.connect({ documentTarget: document, windowTarget: window }), [focus]);

  return useMemo(
    () => ({
      arbitrator,
      registerFocusListener: focus.registerFocusListener,
      registerPauseHandler: focus.registerPauseHandler,
    }),
    [arbitrator, focus],
  );
}
