export type CanvasToolMode = "select" | "hand";

export interface CanvasToolModeState {
  readonly toolMode: CanvasToolMode;
  readonly spacePanActive: boolean;
}

export function effectiveCanvasToolMode(state: CanvasToolModeState): CanvasToolMode {
  return state.spacePanActive ? "hand" : state.toolMode;
}
