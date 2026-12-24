import {
  useContext,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { useStore } from "zustand";
import { ChevronDown, ChevronUp, Search, XIcon } from "@/components/ui/icons";
import { TooltipHint } from "@/components/ui/tooltip";
import { useLocale } from "@/lib/i18n";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import { sameSearchTarget } from "./canvasSearch";
import { CanvasSearchContext } from "./contexts";

const SEARCH_BAR_FALLBACK_TOP = 66;
const SEARCH_BAR_HUD_GAP = 12;
const SEARCH_BAR_MIN_TOP = 16;

const navBtnClass =
  "grid size-[26px] flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-secondary transition-[background-color,color,transform] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary active:scale-[0.94] disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-ink-secondary disabled:active:scale-100";

export function CanvasSearchBar(): ReactElement | null {
  const { messages } = useLocale();
  const context = useContext(CanvasSearchContext);
  const open = useStore(context.store, (state) => state.open);
  const query = useStore(context.store, (state) => state.query);
  const normalizedQuery = useStore(context.store, (state) => state.normalizedQuery);
  const matches = useStore(context.store, (state) => state.matches);
  const activeTarget = useStore(context.store, (state) => state.activeTarget);
  const focusRequestSeq = useStore(context.store, (state) => state.focusRequestSeq);
  const inputRef = useRef<HTMLInputElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(SEARCH_BAR_FALLBACK_TOP);

  useEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.select();
  }, [focusRequestSeq, open]);

  useEffect(() => {
    if (!open) return;
    const measure = () => {
      const hud = document.querySelector<HTMLElement>(".workspace-top-hud");
      const hudRect = hud?.getBoundingClientRect();
      if (!hudRect || hudRect.height === 0 || hudRect.bottom === 0) {
        setTop(SEARCH_BAR_FALLBACK_TOP);
        return;
      }
      const canvasElement =
        barRef.current?.closest<HTMLElement>(".ticket-canvas") ??
        document.querySelector<HTMLElement>(".ticket-canvas");
      const canvasTop = canvasElement?.getBoundingClientRect().top ?? 0;
      setTop(
        Math.max(SEARCH_BAR_MIN_TOP, Math.ceil(hudRect.bottom - canvasTop + SEARCH_BAR_HUD_GAP)),
      );
    };
    measure();
    const hud = document.querySelector<HTMLElement>(".workspace-top-hud");
    const observer =
      typeof ResizeObserver !== "undefined" && hud ? new ResizeObserver(measure) : null;
    if (hud && observer) observer.observe(hud);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [open]);

  if (!open) return null;

  const activeIndex =
    activeTarget === null
      ? -1
      : matches.findIndex((match) => sameSearchTarget(match, activeTarget));
  const currentNumber = activeIndex >= 0 ? activeIndex + 1 : 1;
  const hasQuery = normalizedQuery.length > 0;
  const navigationDisabled = !hasQuery || matches.length === 0;
  let countText = "";
  let statusText = "";
  if (hasQuery) {
    countText = matches.length === 0 ? "0 / 0" : `${currentNumber} / ${matches.length}`;
    statusText =
      matches.length === 0
        ? messages.canvasSearchStatusNoMatches()
        : messages.canvasSearchStatusMatches(currentNumber, matches.length);
  }

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(event.nativeEvent, context.isComposing())) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      context.stepMatch(event.shiftKey ? "prev" : "next");
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      context.stepMatch("next");
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      context.stepMatch("prev");
    }
  };

  const stepFromButton = (direction: "next" | "prev") => {
    context.stepMatch(direction);
    inputRef.current?.focus({ preventScroll: true });
  };

  return (
    <div
      ref={barRef}
      className="canvas-search-bar ui-surface-hud pointer-events-auto absolute right-[18px] z-[75] flex h-9 w-[320px] max-w-[calc(100%-36px)] items-center gap-1 rounded-pill border border-border-subtle bg-glass-hud pr-1 pl-2.5 max-[760px]:right-3 max-[760px]:max-w-[calc(100%-24px)]"
      style={{ top }}
      role="search"
      aria-label={messages.canvasSearchBarAriaLabel()}
      data-testid="canvas-search-bar"
    >
      <Search size={14} className="flex-none text-ink-secondary" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        className="min-w-0 flex-1 border-0 bg-transparent px-0.5 text-xs font-medium text-ink-primary outline-none placeholder:text-ink-muted"
        data-testid="canvas-search-input"
        aria-label={messages.canvasSearchInputAriaLabel()}
        placeholder={messages.canvasSearchInputPlaceholder()}
        value={query}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) =>
          context.setQuery(event.target.value, { composing: context.isComposing() })
        }
        onKeyDown={handleInputKeyDown}
        onCompositionStart={() => context.setComposing(true)}
        onCompositionEnd={(event) => {
          context.setComposing(false);
          context.setQuery(event.currentTarget.value);
        }}
      />
      {hasQuery ? (
        <span
          className="flex-none font-mono text-[11px] font-semibold text-ink-secondary tabular-nums whitespace-nowrap"
          data-testid="canvas-search-count"
        >
          {countText}
        </span>
      ) : null}
      <TooltipHint label={messages.canvasSearchPreviousTitle()} side="bottom" sideOffset={8}>
        <button
          className={navBtnClass}
          type="button"
          data-testid="canvas-search-prev"
          aria-label={messages.canvasSearchPreviousAriaLabel()}
          disabled={navigationDisabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => stepFromButton("prev")}
        >
          <ChevronUp size={14} aria-hidden="true" />
        </button>
      </TooltipHint>
      <TooltipHint label={messages.canvasSearchNextTitle()} side="bottom" sideOffset={8}>
        <button
          className={navBtnClass}
          type="button"
          data-testid="canvas-search-next"
          aria-label={messages.canvasSearchNextAriaLabel()}
          disabled={navigationDisabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => stepFromButton("next")}
        >
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      </TooltipHint>
      <button
        className={navBtnClass}
        type="button"
        data-testid="canvas-search-close"
        aria-label={messages.canvasSearchCloseAriaLabel()}
        onClick={() => context.closeSearch()}
      >
        <XIcon size={13} aria-hidden="true" />
      </button>
      <span className="sr-only" role="status" aria-live="polite" data-testid="canvas-search-status">
        {statusText}
      </span>
    </div>
  );
}
