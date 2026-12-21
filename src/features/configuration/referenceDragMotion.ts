import type { DragEndEvent, DragStartEvent, DropAnimationFunction } from "@dnd-kit/core";
import { defaultDropAnimationSideEffects } from "@dnd-kit/core";
import { CSS, isKeyboardEvent } from "@dnd-kit/utilities";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { KeyedReferenceSlot } from "./referenceSlotOrdering";

const OPTICAL_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
export const SORTABLE_TRANSITION = { duration: 200, easing: OPTICAL_EASING };
const DROP_ANIMATION_DURATION = 150;
const DROP_ANIMATION_SIDE_EFFECTS = defaultDropAnimationSideEffects({
  styles: {
    active: {
      opacity: "0.25",
    },
  },
});

export function overlayTransition(activatorEvent: Event | null): string | undefined {
  return isKeyboardEvent(activatorEvent) ? `transform 200ms ${OPTICAL_EASING}` : undefined;
}

export interface UseReferenceDragMotionOptions {
  mediaSlots: KeyedReferenceSlot[];
  readOnly: boolean;
  reducedMotion: boolean;
  dragStart: (event: DragStartEvent) => void;
  dragEnd: (event: DragEndEvent) => void;
  setActiveSlot: Dispatch<SetStateAction<string | null>>;
}

export interface ReferenceDragMotionResult {
  registerSlotNode: (id: string, node: HTMLElement | null) => void;
  dropAnimation: DropAnimationFunction;
  handleDragStart: (event: DragStartEvent) => void;
  handleDragEnd: (event: DragEndEvent) => void;
  handleDragCancel: () => void;
}

export function useReferenceDragMotion({
  mediaSlots,
  readOnly,
  reducedMotion,
  dragStart,
  dragEnd,
  setActiveSlot,
}: UseReferenceDragMotionOptions): ReferenceDragMotionResult {
  const slotElementsRef = useRef(new Map<string, HTMLElement>());
  const siblingAnimationsRef = useRef(new Set<Animation>());
  const activeDropCancelRef = useRef<(() => void) | null>(null);
  const pendingFlipRef = useRef<{
    orderKey: string;
    prevLefts: Map<string, number>;
  } | null>(null);

  const registerSlotNode = useCallback((id: string, node: HTMLElement | null) => {
    if (node) {
      slotElementsRef.current.set(id, node);
    } else {
      slotElementsRef.current.delete(id);
    }
  }, []);

  const cancelDropAnimation = useCallback(() => {
    activeDropCancelRef.current?.();
  }, []);

  const cancelSiblingAnimations = useCallback(() => {
    for (const animation of siblingAnimationsRef.current) {
      animation.cancel();
    }
    siblingAnimationsRef.current.clear();
  }, []);

  const dropAnimation = useCallback<DropAnimationFunction>(
    ({ active: activeArg, dragOverlay, transform, ...rest }) => {
      activeDropCancelRef.current?.();
      const delta = {
        x: dragOverlay.rect.left - activeArg.rect.left,
        y: dragOverlay.rect.top - activeArg.rect.top,
      };
      const scale = {
        scaleX:
          transform.scaleX !== 1
            ? (activeArg.rect.width * transform.scaleX) / dragOverlay.rect.width
            : 1,
        scaleY:
          transform.scaleY !== 1
            ? (activeArg.rect.height * transform.scaleY) / dragOverlay.rect.height
            : 1,
      };
      const finalTransform = {
        x: transform.x - delta.x,
        y: transform.y - delta.y,
        ...scale,
      };
      const initialKeyframe = { transform: CSS.Transform.toString(transform) };
      const finalKeyframe = { transform: CSS.Transform.toString(finalTransform) };
      if (
        initialKeyframe.transform === finalKeyframe.transform ||
        typeof dragOverlay.node.animate !== "function"
      ) {
        return;
      }
      const cleanup = DROP_ANIMATION_SIDE_EFFECTS({ active: activeArg, dragOverlay, ...rest });
      const animation = dragOverlay.node.animate([initialKeyframe, finalKeyframe], {
        duration: DROP_ANIMATION_DURATION,
        easing: OPTICAL_EASING,
        fill: "forwards",
      });
      return new Promise<void>((resolve) => {
        let settled = false;
        const settle = (cancelled: boolean) => {
          if (settled) return;
          settled = true;
          if (activeDropCancelRef.current === cancel) {
            activeDropCancelRef.current = null;
          }
          if (cancelled) {
            animation.cancel();
          }
          cleanup?.();
          resolve();
        };
        const cancel = () => settle(true);
        activeDropCancelRef.current = cancel;
        animation.onfinish = () => settle(false);
        animation.oncancel = () => settle(false);
      });
    },
    [],
  );

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      pendingFlipRef.current = null;
      cancelDropAnimation();
      cancelSiblingAnimations();
      dragStart(event);
    },
    [cancelDropAnimation, cancelSiblingAnimations, dragStart],
  );

  const handleDragCancel = useCallback(() => {
    pendingFlipRef.current = null;
    setActiveSlot(null);
  }, [setActiveSlot]);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const fromID = String(event.active.id);
      const toID = event.over ? String(event.over.id) : "";
      if (
        !readOnly &&
        !reducedMotion &&
        toID &&
        fromID !== toID &&
        mediaSlots.some((entry) => entry.id === fromID) &&
        mediaSlots.some((entry) => entry.id === toID)
      ) {
        // 先采样兄弟槽位当前屏幕坐标再清残留 WAAPI，避免快速松手时 @dnd-kit 归零导致瞬跳
        const prevLefts = new Map<string, number>();
        for (const entry of mediaSlots) {
          if (entry.id === fromID) continue;
          const element = slotElementsRef.current.get(entry.id);
          if (element) {
            prevLefts.set(entry.id, element.getBoundingClientRect().left);
          }
        }
        cancelSiblingAnimations();
        pendingFlipRef.current =
          prevLefts.size > 0
            ? {
                orderKey: mediaSlots.map((entry) => entry.id).join("\0"),
                prevLefts,
              }
            : null;
      } else {
        pendingFlipRef.current = null;
      }
      dragEnd(event);
    },
    [cancelSiblingAnimations, dragEnd, mediaSlots, readOnly, reducedMotion],
  );

  useLayoutEffect(() => {
    const snapshot = pendingFlipRef.current;
    if (!snapshot) return;
    if (reducedMotion) {
      pendingFlipRef.current = null;
      return;
    }
    const nextOrderKey = mediaSlots.map((entry) => entry.id).join("\0");
    if (nextOrderKey === snapshot.orderKey) return;
    pendingFlipRef.current = null;

    for (const [id, prevLeft] of snapshot.prevLefts) {
      const element = slotElementsRef.current.get(id);
      if (!element || typeof element.animate !== "function") continue;
      const dx = prevLeft - element.getBoundingClientRect().left;
      if (Math.abs(dx) <= 0.5) continue;
      const animation = element.animate(
        [{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }],
        {
          duration: DROP_ANIMATION_DURATION,
          easing: OPTICAL_EASING,
        },
      );
      siblingAnimationsRef.current.add(animation);
      const release = () => {
        siblingAnimationsRef.current.delete(animation);
      };
      animation.onfinish = release;
      animation.oncancel = release;
    }
  }, [mediaSlots, reducedMotion]);

  useLayoutEffect(() => {
    if (!reducedMotion) return;
    pendingFlipRef.current = null;
    cancelDropAnimation();
    cancelSiblingAnimations();
  }, [cancelDropAnimation, cancelSiblingAnimations, reducedMotion]);

  useEffect(
    () => () => {
      pendingFlipRef.current = null;
      cancelDropAnimation();
      cancelSiblingAnimations();
    },
    [cancelDropAnimation, cancelSiblingAnimations],
  );

  return {
    registerSlotNode,
    dropAnimation,
    handleDragStart,
    handleDragEnd,
    handleDragCancel,
  };
}
