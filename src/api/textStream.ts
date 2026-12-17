import { useEffect, useRef, useState } from "react";
import {
  api,
  type TextStreamEvent,
  type TextStreamPhase,
  type TextStreamSnapshot,
} from "@/api/client";
import { subscribeTextStream } from "@/api/events";

type TextStreamStatus = "idle" | "buffering" | "attached" | "closed";

export interface TextStreamState {
  readonly taskID: string;
  readonly status: TextStreamStatus;
  readonly attached: boolean;
  readonly phase: TextStreamPhase;
  readonly snapshotSeq: number;
  readonly seq: number;
  readonly text: string;
  readonly reasoning: string;
  readonly frozenText: string;
}

interface TextTaskStreamTrackerOptions {
  taskID: string;
  subscribe?: (listener: (event: TextStreamEvent) => void) => () => void;
  attach?: (taskID: string) => Promise<TextStreamSnapshot>;
  onFallbackToDatabase?: () => void;
  onStateChange?: (state: TextStreamState) => void;
}

export interface TextTaskStreamTracker {
  start: () => void;
  dispose: () => void;
  getState: () => TextStreamState;
}

export interface UseTextTaskStreamOptions {
  taskID?: string | null;
  onFallbackToDatabase?: () => void;
}

const EMPTY_STATE: TextStreamState = Object.freeze({
  taskID: "",
  status: "idle",
  attached: false,
  phase: "closed",
  snapshotSeq: 0,
  seq: 0,
  text: "",
  reasoning: "",
  frozenText: "",
});

function bufferingState(taskID: string): TextStreamState {
  return {
    taskID,
    status: "buffering",
    attached: false,
    phase: "closed",
    snapshotSeq: 0,
    seq: 0,
    text: "",
    reasoning: "",
    frozenText: "",
  };
}

function closedState(taskID: string, seq: number, snapshotSeq: number): TextStreamState {
  return {
    taskID,
    status: "closed",
    attached: false,
    phase: "closed",
    snapshotSeq,
    seq,
    text: "",
    reasoning: "",
    frozenText: "",
  };
}

function normalizeSeq(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function snapshotState(
  taskID: string,
  snapshot: TextStreamSnapshot,
  snapshotSeq: number,
): TextStreamState {
  const text = snapshot.text ?? "";
  if (snapshot.phase === "awaiting_decision") {
    return {
      taskID,
      status: "attached",
      attached: true,
      phase: "awaiting_decision",
      snapshotSeq,
      seq: snapshotSeq,
      text,
      reasoning: "",
      frozenText: snapshot.frozen_text ?? text,
    };
  }
  return {
    taskID,
    status: "attached",
    attached: true,
    phase: "streaming",
    snapshotSeq,
    seq: snapshotSeq,
    text,
    reasoning: snapshot.reasoning ?? "",
    frozenText: "",
  };
}

function applyEvent(state: TextStreamState, event: TextStreamEvent): TextStreamState {
  const textDelta = event.text_delta ?? "";
  const reasoningDelta = event.reasoning_delta ?? "";
  switch (event.phase) {
    case "closed":
      return closedState(state.taskID, event.seq, state.snapshotSeq);
    case "awaiting_decision": {
      const text = state.text + textDelta;
      return {
        ...state,
        status: "attached",
        attached: true,
        phase: "awaiting_decision",
        seq: event.seq,
        text,
        reasoning: "",
        frozenText: text,
      };
    }
    case "streaming":
    default:
      return {
        ...state,
        status: "attached",
        attached: true,
        phase: "streaming",
        seq: event.seq,
        text: state.text + textDelta,
        reasoning: state.reasoning + reasoningDelta,
      };
  }
}

function sameState(left: TextStreamState, right: TextStreamState): boolean {
  return (
    left.taskID === right.taskID &&
    left.status === right.status &&
    left.attached === right.attached &&
    left.phase === right.phase &&
    left.snapshotSeq === right.snapshotSeq &&
    left.seq === right.seq &&
    left.text === right.text &&
    left.reasoning === right.reasoning &&
    left.frozenText === right.frozenText
  );
}

export function createTextTaskStreamTracker(
  options: TextTaskStreamTrackerOptions,
): TextTaskStreamTracker {
  const { taskID } = options;
  const subscribe = options.subscribe ?? subscribeTextStream;
  const attach = options.attach ?? ((id: string) => api.generation.attachTextTaskStream(id));
  const onFallbackToDatabase = options.onFallbackToDatabase;
  const onStateChange = options.onStateChange;

  let started = false;
  let disposed = false;
  let unsubscribe: (() => void) | null = null;
  let attachAttempt = 0;
  let fallbackSignaled = false;
  let buffer: TextStreamEvent[] = [];
  let state = bufferingState(taskID);

  const updateState = (next: TextStreamState): void => {
    if (disposed || sameState(state, next)) return;
    state = next;
    onStateChange?.(state);
  };

  const signalFallbackToDatabase = (): void => {
    if (fallbackSignaled) return;
    fallbackSignaled = true;
    onFallbackToDatabase?.();
  };

  const closeAndFallback = (seq: number, snapshotSeq: number): void => {
    buffer = [];
    updateState(closedState(taskID, seq, snapshotSeq));
    signalFallbackToDatabase();
  };

  const requestAttach = (): void => {
    const attempt = ++attachAttempt;
    const isCurrent = () => !disposed && started && attempt === attachAttempt;
    let pending: Promise<TextStreamSnapshot>;
    try {
      pending = Promise.resolve(attach(taskID));
    } catch {
      if (isCurrent()) closeAndFallback(state.seq, state.snapshotSeq);
      return;
    }
    void pending.then(
      (snapshot) => {
        if (!isCurrent()) return;
        const snapshotSeq = normalizeSeq(snapshot?.snapshot_seq);
        if (!snapshot?.attached || snapshot.phase === "closed") {
          closeAndFallback(Math.max(state.seq, snapshotSeq), snapshotSeq);
          return;
        }
        if (snapshot.phase !== "streaming" && snapshot.phase !== "awaiting_decision") {
          closeAndFallback(Math.max(state.seq, snapshotSeq), snapshotSeq);
          return;
        }
        let current = snapshotState(taskID, snapshot, snapshotSeq);
        const ordered = buffer
          .filter((event) => event.task_id === taskID)
          .sort((left, right) => left.seq - right.seq);
        buffer = [];
        let closed = false;
        for (let index = 0; index < ordered.length; index += 1) {
          const event = ordered[index]!;
          const seq = normalizeSeq(event.seq);
          if (seq <= current.seq) continue;
          if (seq !== current.seq + 1) {
            updateState({ ...current, status: "buffering", attached: false });
            buffer = ordered.slice(index);
            requestAttach();
            return;
          }
          if (event.phase === "awaiting_decision") {
            updateState({ ...current, status: "buffering", attached: false, reasoning: "" });
            buffer = ordered.slice(index + 1);
            requestAttach();
            return;
          }
          current = applyEvent(current, { ...event, seq });
          if (current.status === "closed") {
            closed = true;
            break;
          }
        }
        updateState(current);
        if (closed) signalFallbackToDatabase();
      },
      () => {
        if (isCurrent()) closeAndFallback(state.seq, state.snapshotSeq);
      },
    );
  };

  const handleEvent = (event: TextStreamEvent): void => {
    if (disposed || !started || !event || event.task_id !== taskID) return;
    const seq = normalizeSeq(event.seq);
    if (seq <= 0 || state.status === "closed") return;
    if (state.status === "buffering") {
      buffer.push({ ...event, seq });
      return;
    }
    if (seq <= state.seq) return;
    if (event.phase === "awaiting_decision") {
      updateState({ ...state, status: "buffering", attached: false, reasoning: "" });
      requestAttach();
      return;
    }
    if (seq > state.seq + 1) {
      updateState({ ...state, status: "buffering", attached: false });
      buffer = [{ ...event, seq }];
      requestAttach();
      return;
    }
    const next = applyEvent(state, { ...event, seq });
    updateState(next);
    if (next.status === "closed") signalFallbackToDatabase();
  };

  return {
    start(): void {
      if (started) return;
      started = true;
      disposed = false;
      fallbackSignaled = false;
      state = bufferingState(taskID);
      try {
        unsubscribe = subscribe(handleEvent);
      } catch {
        closeAndFallback(0, 0);
        return;
      }
      requestAttach();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      attachAttempt += 1;
      buffer = [];
      if (unsubscribe) {
        const release = unsubscribe;
        unsubscribe = null;
        try {
          release();
        } catch {
          // 旧测试运行时可能已卸载
        }
      }
    },
    getState(): TextStreamState {
      return state;
    },
  };
}

export function useTextTaskStream(options: UseTextTaskStreamOptions): TextStreamState {
  const taskID = options.taskID ?? null;
  const fallbackRef = useRef(options.onFallbackToDatabase);
  fallbackRef.current = options.onFallbackToDatabase;
  const [state, setState] = useState<TextStreamState>(EMPTY_STATE);

  useEffect(() => {
    if (!taskID) {
      setState(EMPTY_STATE);
      return;
    }
    const tracker = createTextTaskStreamTracker({
      taskID,
      subscribe: subscribeTextStream,
      attach: (id) => api.generation.attachTextTaskStream(id),
      onFallbackToDatabase: () => fallbackRef.current?.(),
      onStateChange: setState,
    });
    tracker.start();
    setState(tracker.getState());
    return () => tracker.dispose();
  }, [taskID]);

  if (!taskID || state.taskID !== taskID) return EMPTY_STATE;
  return state;
}

export function isTextStreamActive(state: TextStreamState): boolean {
  return (
    (state.status === "attached" || state.status === "buffering") &&
    (state.phase === "streaming" || state.phase === "awaiting_decision")
  );
}

export function textStreamDisplayText(state: TextStreamState): string {
  if (state.status === "buffering" && state.phase === "closed") return "";
  if (state.phase === "awaiting_decision") return state.frozenText || state.text;
  return state.text;
}

export function textStreamReasoning(state: TextStreamState): string {
  return isTextStreamActive(state) ? state.reasoning : "";
}
