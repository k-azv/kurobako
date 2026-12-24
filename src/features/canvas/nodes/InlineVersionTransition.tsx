import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type RefObject,
} from "react";
import { motion, useReducedMotion } from "motion/react";
import type { NodeVersion, NodeVersionPreview } from "@/api/client";
import { Check, ChevronRight } from "@/components/ui/icons";
import { VersionVisual } from "@/components/shared/MediaAssetVisual";
import type { VersionKind } from "@/components/shared/workspaceContracts";
import { cn } from "@/lib/utils";

const EXPAND_DURATION_SEC = 0.22;
const COLLAPSE_DURATION_SEC = 0.18;
const OPTICAL_EASE = [0.22, 1, 0.36, 1] as const;

const STACK_CARD_WIDTH = 42;
const STRIP_THUMB_WIDTH = 44;
const STRIP_THUMB_HEIGHT = 29;
const THUMB_GAP_PX = 5;
const THUMB_STRIDE_PX = STRIP_THUMB_WIDTH + THUMB_GAP_PX;
const STRIP_PADDING_PX = 2;
const STRIP_HEIGHT = STRIP_THUMB_HEIGHT + STRIP_PADDING_PX * 2;
const COLLAPSED_CLIP_MARGIN_PX = 16;
const STACK_SCALE_X = STACK_CARD_WIDTH / STRIP_THUMB_WIDTH;
const STACK_SCALE_Y = 26 / STRIP_THUMB_HEIGHT;
const STACK_REST_STEP_X = 3;
const STACK_HOVER_STEP_X = 5;
const STACK_STEP_Y = 2;

const FADE_IN = { collapsed: { opacity: 0 }, expanded: { opacity: 1 } };
const FADE_OUT = { collapsed: { opacity: 1 }, expanded: { opacity: 0 } };
const HANDLE_VARIANTS = {
  collapsed: { x: 6, scale: 0.84, opacity: 0 },
  expanded: { x: 0, scale: 1, opacity: 1 },
};

export interface MeasuredStripGeometry {
  stripWidth: number;
  scrollLeft: number;
  clientWidth: number;
}

interface InlineTransitionCard {
  version: NodeVersionPreview;
  selected: boolean;
  inStack: boolean;
  stackX: number;
  stackY: number;
  stripX: number;
  stripOpacity: number;
  delaySec: number;
}

interface InlineStackSnapshot {
  stripWidth: number;
  collapsedShellWidth: number;
  collapsedClipLeft: number;
  hasOverflow: boolean;
  cards: InlineTransitionCard[];
}

interface ActiveInlineFlight {
  sessionID: number;
  revision: number;
  initialDirection: "expand" | "collapse";
  direction: "expand" | "collapse";
  collapseHovered: boolean;
  snapshot: InlineStackSnapshot;
}

export interface InlineVersionTransitionHandle {
  transitioning: boolean;
  hoverSuppressed: boolean;
  stage: ReactElement | null;
  clearHoverSuppression: () => void;
  onStripScroll: (scrollElement: HTMLDivElement) => void;
  expand: (buttonElement: HTMLButtonElement) => void;
  collapse: (buttonElement: HTMLButtonElement) => void;
}

export function stackCardStyle(depth: number, zIndex: number): CSSProperties {
  const clamped = Math.max(0, depth);
  const offsetY = -clamped * STACK_STEP_Y;
  return {
    zIndex,
    "--stack-x": `${-clamped * STACK_REST_STEP_X}px`,
    "--stack-y": `${offsetY}px`,
    "--stack-hover-x": `${-clamped * STACK_HOVER_STEP_X}px`,
    "--stack-hover-y": `${offsetY}px`,
  } as CSSProperties;
}

// 仅使用 offsetWidth / scrollLeft 等节点局部 CSS 像素，保证在 React Flow 任意画布缩放下坐标一致
function measureStrip(scrollElement: HTMLElement | null): MeasuredStripGeometry | null {
  const stripWidth = scrollElement?.parentElement?.offsetWidth ?? 0;
  if (!scrollElement || stripWidth <= 0) return null;
  return {
    stripWidth,
    scrollLeft: scrollElement.scrollLeft,
    clientWidth: scrollElement.clientWidth,
  };
}

export function buildInlineStackSnapshot(
  versions: NodeVersion[],
  selectedVersionID: string,
  geometry: MeasuredStripGeometry,
  stackHovered = false,
  stackVersions?: readonly NodeVersionPreview[],
): InlineStackSnapshot | null {
  if (!versions.length || geometry.stripWidth <= 0) return null;

  const targetStack = stackVersions?.length ? stackVersions.slice(-3) : versions.slice(-3);
  const targetDepthByID = new Map<string, number>();
  for (let index = 0; index < targetStack.length; index++) {
    targetDepthByID.set(targetStack[index]!.id, targetStack.length - 1 - index);
  }
  const deepestDepth = targetStack.length - 1;
  const stepX = stackHovered ? STACK_HOVER_STEP_X : STACK_REST_STEP_X;
  const contentWidth = versions.length * THUMB_STRIDE_PX - THUMB_GAP_PX;
  const hasOverflow = contentWidth > geometry.clientWidth + 1;
  const scrollRight = STRIP_PADDING_PX + geometry.clientWidth;
  const offStackCards: InlineTransitionCard[] = [];
  const stackCardByID = new Map<string, InlineTransitionCard>();

  for (let index = 0; index < versions.length; index++) {
    const version = versions[index]!;
    const leftInStrip = STRIP_PADDING_PX + index * THUMB_STRIDE_PX - geometry.scrollLeft;
    const rightInStrip = leftInStrip + STRIP_THUMB_WIDTH;
    const visible = rightInStrip > STRIP_PADDING_PX + 0.5 && leftInStrip < scrollRight - 0.5;
    const targetDepth = targetDepthByID.get(version.id);
    const inStack = targetDepth !== undefined;
    if (!inStack && !visible) continue;

    const clampedDepth = targetDepth ?? deepestDepth;
    // 最左侧卡片与托盘左缘同频 0 延迟起步，避免展开期托盘超前拉出黑色空隙；右侧上层卡以极轻级联紧随
    const card: InlineTransitionCard = {
      version,
      selected: version.id === selectedVersionID,
      inStack,
      stackX: 0 - clampedDepth * stepX,
      stackY: 0 - clampedDepth * STACK_STEP_Y,
      stripX: -(geometry.stripWidth - (visible ? rightInStrip : scrollRight)),
      stripOpacity: visible ? 1 : 0,
      delaySec: (deepestDepth - clampedDepth) * 0.012,
    };
    if (inStack) stackCardByID.set(version.id, card);
    else offStackCards.push(card);
  }

  // 按折叠目标底层到顶层顺序排列叠片卡，并为展开条尚未拉回的新版本补齐淡入卡，避免收起终点跳变
  const cards = [...offStackCards];
  for (let index = 0; index < targetStack.length; index++) {
    const version = targetStack[index]!;
    const existing = stackCardByID.get(version.id);
    if (existing) {
      cards.push({ ...existing, version });
      continue;
    }
    const depth = targetStack.length - 1 - index;
    cards.push({
      version,
      selected: version.id === selectedVersionID,
      inStack: true,
      stackX: 0 - depth * stepX,
      stackY: 0 - depth * STACK_STEP_Y,
      stripX: -(geometry.stripWidth - scrollRight),
      stripOpacity: 0,
      delaySec: (deepestDepth - depth) * 0.012,
    });
  }

  if (!cards.length) return null;
  const collapsedShellWidth = Math.min(
    geometry.stripWidth,
    STACK_CARD_WIDTH + deepestDepth * stepX + STRIP_PADDING_PX,
  );
  return {
    stripWidth: geometry.stripWidth,
    collapsedShellWidth,
    collapsedClipLeft: Math.max(
      STRIP_PADDING_PX,
      geometry.stripWidth - collapsedShellWidth - COLLAPSED_CLIP_MARGIN_PX,
    ),
    hasOverflow,
    cards,
  };
}

function cardOpacityTransition(inStack: boolean, expanding: boolean, cardDuration: number) {
  if (inStack) return { duration: cardDuration * 0.7, ease: OPTICAL_EASE };
  // 溢出卡片随左缘 clipPath 同步进出：展开快速显形避免空黑槽，收起保持实色至叠片遮挡再淡出
  if (expanding) return { duration: 0.06, ease: OPTICAL_EASE };
  return { duration: 0.07, delay: 0.13, ease: OPTICAL_EASE };
}

function renderTransitionStage(
  flight: ActiveInlineFlight,
  kind: VersionKind,
  onComplete: () => void,
): ReactElement {
  const { snapshot, direction, initialDirection, collapseHovered } = flight;
  const expanding = direction === "expand";
  const targetState = expanding ? "expanded" : "collapsed";
  const shellDuration = expanding ? EXPAND_DURATION_SEC : COLLAPSE_DURATION_SEC;
  const clipVariants = snapshot.hasOverflow
    ? {
        collapsed: {
          clipPath: `inset(-12px -12px -12px ${snapshot.collapsedClipLeft}px round 6px)`,
        },
        expanded: { clipPath: `inset(-12px -12px -12px ${STRIP_PADDING_PX}px round 6px)` },
      }
    : undefined;

  return (
    <motion.div
      key={flight.sessionID}
      className="version-transition-stage pointer-events-none absolute right-0 bottom-0 z-[2] overflow-visible"
      data-transition-direction={direction}
      style={{ width: `${snapshot.stripWidth}px`, height: `${STRIP_HEIGHT}px` }}
      initial={initialDirection === "expand" ? "collapsed" : "expanded"}
      animate={targetState}
      aria-hidden="true"
    >
      <motion.div
        className="absolute right-0 bottom-0 h-full rounded-sm bg-glass-popover shadow-card-sm"
        variants={{
          collapsed: { width: snapshot.collapsedShellWidth, opacity: 0 },
          expanded: { width: snapshot.stripWidth, opacity: 1 },
        }}
        transition={{
          width: { duration: shellDuration, ease: OPTICAL_EASE },
          opacity: expanding
            ? { duration: 0.12, ease: OPTICAL_EASE }
            : { duration: 0.11, delay: 0.04, ease: OPTICAL_EASE },
        }}
        onAnimationComplete={(definition) => {
          if (definition === targetState) onComplete();
        }}
      />
      <motion.span
        className={cn(
          "absolute top-0.5 right-0.5 bottom-0.5 my-auto grid h-6 w-[18px] place-items-center rounded-xs",
          !expanding && collapseHovered
            ? "bg-interactive-active text-ink-primary"
            : "bg-interactive-strong text-ink-primary",
        )}
        variants={HANDLE_VARIANTS}
        transition={
          expanding
            ? { duration: 0.18, delay: 0.04, ease: OPTICAL_EASE }
            : { duration: 0.1, ease: OPTICAL_EASE }
        }
      >
        <ChevronRight size={12} />
      </motion.span>
      <motion.div
        className="absolute inset-0 overflow-visible"
        variants={clipVariants}
        transition={clipVariants ? { duration: shellDuration, ease: OPTICAL_EASE } : undefined}
      >
        {snapshot.cards.map((card, index) => {
          const cardDuration = Math.max(0.16, shellDuration - card.delaySec);
          return (
            <motion.div
              key={card.version.id}
              className="absolute right-0 bottom-0 h-[29px] w-[44px] origin-bottom-right"
              style={{ zIndex: index + 1 }}
              variants={{
                collapsed: {
                  x: card.stackX,
                  y: card.stackY,
                  scaleX: STACK_SCALE_X,
                  scaleY: STACK_SCALE_Y,
                  opacity: card.inStack ? 1 : 0,
                },
                expanded: {
                  x: card.stripX,
                  y: -STRIP_PADDING_PX,
                  scaleX: 1,
                  scaleY: 1,
                  opacity: card.stripOpacity,
                },
              }}
              transition={{
                duration: cardDuration,
                delay: card.delaySec,
                ease: OPTICAL_EASE,
                opacity: cardOpacityTransition(card.inStack, expanding, cardDuration),
              }}
            >
              <motion.span
                className="absolute inset-0 rounded-xs shadow-card-sm"
                variants={FADE_OUT}
                transition={{ duration: 0.16, ease: OPTICAL_EASE }}
              />
              <div className="relative size-full overflow-hidden rounded-xs bg-sunken">
                <VersionVisual version={card.version} kind={kind} />
                <motion.div
                  className="absolute inset-0"
                  variants={FADE_IN}
                  transition={
                    expanding
                      ? { duration: 0.12, delay: 0.06, ease: OPTICAL_EASE }
                      : { duration: 0.06, ease: OPTICAL_EASE }
                  }
                >
                  <span className="absolute top-[2px] left-[2px] rounded-micro bg-media-overlay px-[3px] py-px font-mono text-[11px] font-semibold leading-[1.15] tabular-nums text-ink-primary">
                    V{card.version.version_number}
                  </span>
                  {card.selected ? (
                    <span className="absolute inset-0 rounded-xs border-[1.5px] border-solid border-ink-primary">
                      <span className="absolute top-[2px] right-[2px] grid size-[13px] place-items-center rounded-micro bg-ink-primary text-ink-inverse">
                        <Check size={9} strokeWidth={2.5} />
                      </span>
                    </span>
                  ) : null}
                </motion.div>
                {card.selected ? null : (
                  <span className="absolute inset-0 rounded-xs shadow-rim-subtle" />
                )}
              </div>
            </motion.div>
          );
        })}
      </motion.div>
    </motion.div>
  );
}

interface UseInlineVersionTransitionParams {
  stripRef: RefObject<HTMLDivElement | null>;
  nodeID: string;
  kind: VersionKind;
  expanded: boolean;
  orderedVersions: NodeVersion[];
  stackVersions?: readonly NodeVersionPreview[];
  selectedVersionID: string;
  freshBatchTaskID?: string | null;
  toggle: () => void;
}

export function useInlineVersionTransition(
  params: UseInlineVersionTransitionParams,
): InlineVersionTransitionHandle {
  const {
    stripRef,
    nodeID,
    expanded,
    orderedVersions,
    stackVersions,
    selectedVersionID,
    freshBatchTaskID = null,
  } = params;
  const reducedMotion = useReducedMotion() === true;
  const ctrlRef = useRef({
    seq: 0,
    nodeID,
    ready: expanded && orderedVersions.length > 0,
    count: orderedVersions.length,
    freshBatchTaskID: expanded && orderedVersions.length > 0 ? freshBatchTaskID : null,
    hovered: false,
    lastGeometry: null as MeasuredStripGeometry | null,
  });
  const [flight, setFlight] = useState<ActiveInlineFlight | null>(null);
  const [hoverSuppressed, setHoverSuppressed] = useState(false);

  useLayoutEffect(() => {
    const ctrl = ctrlRef.current;
    const sameNode = ctrl.nodeID === nodeID;
    const prevReady = sameNode && ctrl.ready;
    const prevCount = sameNode ? ctrl.count : 0;
    const prevFreshBatchTaskID = sameNode ? ctrl.freshBatchTaskID : null;
    const ready = expanded && orderedVersions.length > 0;
    ctrl.nodeID = nodeID;
    ctrl.ready = ready;
    ctrl.count = orderedVersions.length;
    ctrl.freshBatchTaskID = ready ? freshBatchTaskID : null;

    if (!sameNode) {
      ctrl.lastGeometry = null;
      ctrl.hovered = false;
      setFlight(null);
    }

    const scrollEl = expanded ? stripRef.current : null;
    const freshBatchActivated =
      freshBatchTaskID !== null && freshBatchTaskID !== prevFreshBatchTaskID;
    if (
      scrollEl &&
      orderedVersions.length >= 4 &&
      (!prevReady || orderedVersions.length > prevCount || freshBatchActivated)
    ) {
      scrollEl.scrollLeft = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
    }
    if (ready) {
      const measured = measureStrip(scrollEl);
      if (measured) ctrl.lastGeometry = measured;
    }
    if (reducedMotion || (expanded && !ready)) {
      setFlight(null);
      return;
    }
    if (ready === prevReady) return;

    // 收起后指针往往仍停留在原收起键区域，先抑制悬停轻展直至移出，避免落位瞬间抖动
    setHoverSuppressed(!ready);
    const hovered = ctrl.hovered;
    ctrl.hovered = false;

    const snapshot =
      orderedVersions.length && ctrl.lastGeometry
        ? buildInlineStackSnapshot(
            orderedVersions,
            selectedVersionID,
            ctrl.lastGeometry,
            ready && hovered,
            stackVersions,
          )
        : null;
    if (!snapshot) {
      setFlight(null);
      return;
    }

    // 若已有在途飞行，复用同一 sessionID 仅翻转目标方向，让 motion.div 从实时位置无缝反向
    const direction = ready ? "expand" : "collapse";
    const revision = ++ctrl.seq;
    setFlight((prev) => ({
      sessionID: prev?.sessionID ?? revision,
      revision,
      initialDirection: prev?.initialDirection ?? direction,
      direction,
      collapseHovered: !ready && hovered,
      snapshot,
    }));
  }, [
    expanded,
    freshBatchTaskID,
    nodeID,
    orderedVersions,
    reducedMotion,
    selectedVersionID,
    stackVersions,
    stripRef,
  ]);

  return {
    transitioning: flight !== null,
    hoverSuppressed,
    stage: flight
      ? renderTransitionStage(flight, params.kind, () => {
          setFlight((prev) => (prev?.revision === flight.revision ? null : prev));
        })
      : null,
    clearHoverSuppression: () => setHoverSuppressed(false),
    onStripScroll: (scrollElement) => {
      const measured = measureStrip(scrollElement);
      if (measured) ctrlRef.current.lastGeometry = measured;
    },
    expand: (buttonElement) => {
      ctrlRef.current.hovered = !hoverSuppressed && buttonElement.matches(":hover");
      params.toggle();
    },
    collapse: (buttonElement) => {
      const measured = measureStrip(stripRef.current);
      if (measured) ctrlRef.current.lastGeometry = measured;
      ctrlRef.current.hovered = buttonElement.matches(":hover");
      params.toggle();
    },
  };
}
