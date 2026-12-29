const textEntryControls =
  "input:not([type='range']):not([type='checkbox']):not([type='radio']),textarea,select,[contenteditable='true'],[role='textbox']";
const textEntrySelector = `${textEntryControls},.text-editor-window`;
const toolShortcutBlockedSelector = `${textEntrySelector},.canvas-search-bar,.canvas-minimap,audio,video,[role='slider'],.media-scrubber,[data-media-playback-control]`;
const spaceShortcutBlockedSelector = `${toolShortcutBlockedSelector},button,a[href],[role='button'],[role='switch'],[role='checkbox'],[role='menuitem'],[role='menuitemradio'],.audio-version-track`;
// 触发条件：焦点位于表单、下拉、滑块或菜单控件上按下 Space；
// 移除后故障：媒体编辑器会拦截 Space 键并误切播放/暂停或画布抓手平移模式；
// 守卫测试：tests/imageInpaintIntegration.test.tsx
const mediaEditorSpaceBlockedSelector =
  "input,textarea,select,button,a[href],[contenteditable='true'],[contenteditable=''],[role='slider'],[role='textbox'],[role='button'],[role='combobox'],[role='switch'],[role='checkbox'],[role='menuitem'],[role='menuitemradio'],[aria-haspopup]";

const PLAYBACK_SUSPENDED_FOCUS_SELECTOR = `.node-configuration, .canvas-toolbar, .canvas-search-bar, .canvas-minimap, .hud-pill, .task-trigger, .canvas-view-controls, [role='dialog'], [role='menu'], .ui-popover, .ui-combobox-popup, ${textEntryControls}`;

const escapeLayerSelectors = [
  ".ui-dialog",
  ".ui-popover",
  ".ui-select-popup",
  ".ui-combobox-popup",
  ".ui-menu-popup",
  ".text-editor-window",
  ".version-dialog-viewport",
] as const;

const escapeLayerSelector = escapeLayerSelectors.join(", ");

export const blockingOverlaySelector = [
  ...escapeLayerSelectors,
  "[role='dialog']:not(.node-configuration)",
  "[role='menu']",
  ".library-backdrop",
  ".media-viewer",
].join(",");

export function isTextEntryTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(textEntrySelector));
}

export function blocksCanvasToolShortcut(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(toolShortcutBlockedSelector));
}

export function blocksCanvasSpaceShortcut(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(spaceShortcutBlockedSelector));
}

export function blocksMediaEditorSpaceShortcut(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(mediaEditorSpaceBlockedSelector));
}

export function isSubmitShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
): boolean {
  return Boolean(
    (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key === "Enter",
  );
}

export function isPlaybackSuspendedFocusTarget(target: unknown): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(".volume-control, .media-scrubber")) return false;
  return Boolean(target.closest(PLAYBACK_SUSPENDED_FOCUS_SELECTOR));
}

export function hasOpenEscapeLayer(target?: EventTarget | null): boolean {
  if (target instanceof Element && target.closest(escapeLayerSelector)) {
    return true;
  }
  return Boolean(document.querySelector(escapeLayerSelector));
}

export function isInsideConfigurationDock(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(".node-configuration"));
}

export function isInsideNodeActionBar(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(".node-action-bar"));
}

export function isInsideCanvasSearch(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(".canvas-search-bar"));
}

export function isInsideNodeNameEditor(target: EventTarget | null): boolean {
  return (
    target instanceof Element && Boolean(target.closest(".node-name-editor, .group-name-editor"))
  );
}

export function isCopyShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
): boolean {
  return Boolean(
    (event.ctrlKey || event.metaKey) &&
    !event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "c",
  );
}

export function isDuplicateShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
): boolean {
  return Boolean(
    (event.ctrlKey || event.metaKey) &&
    !event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "d",
  );
}

export function hasNonCollapsedTextSelection(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") return false;
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed);
}

export function isCanvasSearchShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
): boolean {
  return Boolean(
    (event.ctrlKey || event.metaKey) &&
    !event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "f",
  );
}

export function isUndoShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
): boolean {
  return Boolean(
    (event.ctrlKey || event.metaKey) &&
    !event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "z",
  );
}

export function isRedoShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
): boolean {
  const key = event.key.toLowerCase();
  return Boolean(
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    ((event.shiftKey && key === "z") || (!event.shiftKey && key === "y")),
  );
}

export function isUndoRedoShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
): boolean {
  return isUndoShortcut(event) || isRedoShortcut(event);
}

export function stopLocalUndoRedoEvent(event: KeyboardEvent, isComposing: boolean): void {
  if (!isUndoRedoShortcut(event)) return;
  event.stopPropagation();
  if (!isComposing) {
    event.preventDefault();
  }
}

export function shouldIsolateOverlayUndo(
  event: Pick<KeyboardEvent, "target" | "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
): boolean {
  if (!isUndoRedoShortcut(event) || !hasBlockingOverlay()) return false;
  return !(isTextEntryTarget(event.target) && hasBlockingOverlay(event.target));
}

export function hasBlockingOverlay(target?: EventTarget | null): boolean {
  if (target !== undefined) {
    const overlay = target instanceof Element ? target.closest(blockingOverlaySelector) : null;
    return Boolean(overlay && isVisibleOverlay(overlay));
  }
  return Array.from(document.querySelectorAll(blockingOverlaySelector)).some(isVisibleOverlay);
}

function isVisibleOverlay(element: Element) {
  if (!(element instanceof HTMLElement) || element.hidden) return false;
  if (element.getClientRects().length === 0) return false;
  const style = getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
}
