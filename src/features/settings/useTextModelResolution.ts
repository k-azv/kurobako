import { useEffect, useRef, useState } from "react";
import { api, formatApiError } from "@/api/client";
import type {
  ResolveTextModelInput,
  TextCapabilities,
  TextModelResolution,
  TextModelView,
  TextOverrides,
} from "@/api/client";
import { cloneTextOverrides } from "./providerDraft";

const AUTO_MATCH_DEBOUNCE_MS = 220;

interface TextModelIntent {
  sameAs: string;
  overrides: TextOverrides | undefined;
  explicit: boolean;
}

interface TextResolutionSnapshot {
  textView: TextModelView | undefined;
  intent: TextModelIntent;
  maxOutput: string;
  maxOutputTouched: boolean;
}

export interface UseTextModelResolutionOptions {
  mode: "add" | "edit";
  modelID: string;
  nodeKind: string;
  providerID?: string;
  initialText?: TextModelView;
  disabled?: boolean;
  onDefaultProtocol: (binding: string) => void;
}

export interface TextModelResolutionController {
  textView: TextModelView | undefined;
  currentBaseline: TextCapabilities | undefined;
  baselineKnown: boolean;
  sameAs: string;
  maxOutput: string;
  maxOutputTouched: boolean;
  intendedSameAs: string;
  intendedOverrides: TextOverrides | undefined;
  resolveError: string | null;
  handleModelIDChange: (value: string, composing?: boolean) => void;
  handleCompositionStart: () => void;
  handleCompositionEnd: (value: string) => void;
  handlePaste: () => void;
  handleBlur: () => void;
  selectSameAs: (nextSameAs: string) => void;
  clearSameAs: () => void;
  resetForNodeKind: (nextKind: string) => void;
  markProtocolTouched: () => void;
  applyOverrides: (nextRaw: TextOverrides | undefined) => void;
  updateMaxOutput: (raw: string, touched: boolean) => void;
  settleBeforeConfirm: () => Promise<TextResolutionSnapshot | null>;
  resolveForSubmit: (request: ResolveTextModelInput) => Promise<TextModelResolution | null>;
  applySavedText: (view: TextModelView) => void;
  resolveSavedText: (request: ResolveTextModelInput) => void;
}

interface ActiveRequest {
  seq: number;
  kind: "auto" | "explicit";
  id: string;
  promise: Promise<void>;
}

export function parseNonNegativeInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function useTextModelResolution({
  mode,
  modelID,
  nodeKind,
  providerID,
  initialText,
  disabled = false,
  onDefaultProtocol,
}: UseTextModelResolutionOptions): TextModelResolutionController {
  const isEdit = mode === "edit";
  const [textViewState, setTextViewState] = useState<TextModelView | undefined>(initialText);
  // 异步 textViewRef 只保存最近一次已返回的服务端视图；intentRef 是同步的用户意图真相源，
  // 在 ResolveTextModel 返回前立即记录改选/清除引用与覆写编辑，连续操作与后台刷新都必须以它为准
  const textViewRef = useRef<TextModelView | undefined>(initialText);
  const initialIntent: TextModelIntent = {
    sameAs: initialText?.same_as ?? "",
    overrides: cloneTextOverrides(initialText?.overrides),
    explicit: isEdit,
  };
  const [intentState, setIntentState] = useState<TextModelIntent>(initialIntent);
  const intentRef = useRef<TextModelIntent>(initialIntent);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const initialMaxOutput =
    typeof initialText?.overrides?.max_output_tokens === "number"
      ? String(initialText.overrides.max_output_tokens)
      : "";
  const [maxOutputState, setMaxOutputState] = useState(initialMaxOutput);
  const maxOutputRef = useRef(initialMaxOutput);
  const [maxOutputTouchedState, setMaxOutputTouchedState] = useState(false);
  const maxOutputTouchedRef = useRef(false);

  const stateRef = useRef({ mode, modelID, nodeKind, providerID, disabled });
  stateRef.current = { mode, modelID, nodeKind, providerID, disabled };
  const callbacksRef = useRef({ onDefaultProtocol });
  callbacksRef.current = { onDefaultProtocol };

  // 所有输入状态变更立即递增序号并清旧定时器，使尚未发出新请求的窗口内晚到的旧响应也失效
  const seqRef = useRef(0);
  // 非空表示新增模式仍在等待该 model_id 的自动匹配；手动选定或清除「等同于」会立即置空，
  // 因此失焦与确认不会在用户明确走手动配置后重新触发自动匹配
  const pendingAutoMatchRef = useRef<string | null>(null);
  const protocolTouchedRef = useRef(isEdit);
  const composingRef = useRef(false);
  // 粘贴事件先于输入值更新触发，由随后的 onChange 消费该标记以跳过防抖
  const pastePendingRef = useRef(false);
  const debounceTimerRef = useRef<number | null>(null);
  const activeRequestRef = useRef<ActiveRequest | null>(null);

  const commitTextView = (next: TextModelView | undefined): void => {
    textViewRef.current = next;
    setTextViewState(next);
  };

  const commitIntent = (next: TextModelIntent): void => {
    intentRef.current = next;
    setIntentState(next);
  };

  // textView 只反映最近一次服务端返回；清除或改选引用在途期间其 baseline 仍属旧引用，
  // 只有已返回视图的 same_as 与当前意图一致时才能用于判断覆写是否等于默认值
  const currentBaseline = (): TextCapabilities | undefined => {
    const view = textViewRef.current;
    if (!view) return undefined;
    return (view.same_as ?? "").trim() === intentRef.current.sameAs.trim()
      ? view.baseline
      : undefined;
  };

  const isBaselineKnown = (): boolean =>
    intentRef.current.sameAs.trim() === "" || currentBaseline() !== undefined;

  const commitMaxOutput = (value: string, touched: boolean): void => {
    maxOutputRef.current = value;
    maxOutputTouchedRef.current = touched;
    setMaxOutputState(value);
    setMaxOutputTouchedState(touched);
  };

  const clearDebounceTimer = (): void => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  };

  const invalidate = (): void => {
    seqRef.current += 1;
    clearDebounceTimer();
  };

  const isAddText = (): boolean => {
    const state = stateRef.current;
    return state.mode === "add" && state.nodeKind === "text";
  };

  const refreshProtocol = (resolution: TextModelResolution): void => {
    if (
      stateRef.current.mode === "add" &&
      !protocolTouchedRef.current &&
      resolution.default_protocol
    ) {
      callbacksRef.current.onDefaultProtocol(resolution.default_protocol);
    }
  };

  const applyResolution = (resolution: TextModelResolution, syncMaxOutput: boolean): void => {
    commitIntent({
      sameAs: resolution.text.same_as?.trim() ?? "",
      overrides: cloneTextOverrides(resolution.text.overrides),
      explicit: true,
    });
    commitTextView(resolution.text);
    setResolveError(null);
    if (syncMaxOutput) {
      const nextMaxOutput = resolution.text.overrides?.max_output_tokens;
      commitMaxOutput(typeof nextMaxOutput === "number" ? String(nextMaxOutput) : "", false);
    }
    refreshProtocol(resolution);
  };

  const runRequest = (
    request: ResolveTextModelInput,
    options: { kind: "auto"; id: string } | { kind: "explicit"; syncMaxOutput: boolean },
  ): { seq: number; promise: Promise<void> } => {
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    setResolveError(null);
    const promise = api.generation
      .resolveTextModel(request)
      .then((resolution) => {
        if (seqRef.current !== seq) return;
        if (options.kind === "auto") {
          pendingAutoMatchRef.current = null;
          applyResolution(resolution, true);
        } else {
          applyResolution(resolution, options.syncMaxOutput);
        }
      })
      .catch((cause) => {
        if (seqRef.current !== seq) return;
        if (options.kind === "auto") {
          pendingAutoMatchRef.current = null;
          commitTextView(undefined);
        } else {
          setResolveError(formatApiError(cause, "provider"));
        }
      })
      .finally(() => {
        if (activeRequestRef.current?.seq === seq) {
          activeRequestRef.current = null;
        }
      });
    activeRequestRef.current = {
      seq,
      kind: options.kind,
      id: options.kind === "auto" ? options.id : "",
      promise,
    };
    return { seq, promise };
  };

  const runAutoMatch = (trimmedID: string): { seq: number; promise: Promise<void> } => {
    clearDebounceTimer();
    const state = stateRef.current;
    const request: ResolveTextModelInput = {
      model_id: trimmedID,
      ...(state.providerID ? { provider_id: state.providerID } : {}),
    };
    return runRequest(request, { kind: "auto", id: trimmedID });
  };

  const scheduleAutoMatch = (trimmedID: string): void => {
    clearDebounceTimer();
    pendingAutoMatchRef.current = trimmedID;
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      if (pendingAutoMatchRef.current !== trimmedID || !isAddText()) return;
      void runAutoMatch(trimmedID).promise;
    }, AUTO_MATCH_DEBOUNCE_MS);
  };

  const handleModelIDChange = (value: string, composing = false): void => {
    if (!isAddText()) return;
    invalidate();
    const pasted = pastePendingRef.current;
    pastePendingRef.current = false;
    commitTextView(undefined);
    commitMaxOutput("", false);
    setResolveError(null);
    commitIntent({ sameAs: "", overrides: undefined, explicit: false });
    if (composing || composingRef.current) {
      pendingAutoMatchRef.current = null;
      return;
    }
    const trimmed = value.trim();
    if (!trimmed) {
      pendingAutoMatchRef.current = null;
      return;
    }
    if (pasted) {
      pendingAutoMatchRef.current = trimmed;
      void runAutoMatch(trimmed).promise;
      return;
    }
    scheduleAutoMatch(trimmed);
  };

  const handleCompositionStart = (): void => {
    if (!isAddText()) return;
    invalidate();
    pendingAutoMatchRef.current = null;
    composingRef.current = true;
  };

  const handleCompositionEnd = (value: string): void => {
    composingRef.current = false;
    if (!isAddText()) return;
    invalidate();
    pastePendingRef.current = false;
    const trimmed = value.trim();
    if (!trimmed) {
      pendingAutoMatchRef.current = null;
      commitTextView(undefined);
      return;
    }
    scheduleAutoMatch(trimmed);
  };

  const handlePaste = (): void => {
    if (!isAddText() || stateRef.current.disabled) return;
    pastePendingRef.current = true;
  };

  const handleBlur = (): void => {
    pastePendingRef.current = false;
    if (!isAddText() || stateRef.current.disabled || composingRef.current) return;
    const pendingID = pendingAutoMatchRef.current;
    if (pendingID === null) return;
    clearDebounceTimer();
    const active = activeRequestRef.current;
    if (
      active &&
      active.kind === "auto" &&
      active.seq === seqRef.current &&
      active.id === pendingID
    ) {
      return;
    }
    void runAutoMatch(pendingID).promise;
  };

  const selectSameAs = (nextSameAs: string): void => {
    const state = stateRef.current;
    const trimmed = state.modelID.trim();
    if (!trimmed || state.disabled) return;
    invalidate();
    pendingAutoMatchRef.current = null;
    pastePendingRef.current = false;
    commitIntent({ sameAs: nextSameAs, overrides: undefined, explicit: true });
    const request: ResolveTextModelInput = {
      model_id: trimmed,
      ...(state.providerID ? { provider_id: state.providerID } : {}),
      text: { same_as: nextSameAs },
    };
    void runRequest(request, { kind: "explicit", syncMaxOutput: true }).promise;
  };

  const clearSameAs = (): void => {
    const state = stateRef.current;
    const trimmed = state.modelID.trim();
    if (!trimmed || state.disabled) return;
    invalidate();
    pendingAutoMatchRef.current = null;
    pastePendingRef.current = false;
    commitIntent({ sameAs: "", overrides: undefined, explicit: true });
    commitTextView(undefined);
    commitMaxOutput("", false);
    const request: ResolveTextModelInput = {
      model_id: trimmed,
      ...(state.providerID ? { provider_id: state.providerID } : {}),
      text: {},
    };
    void runRequest(request, { kind: "explicit", syncMaxOutput: true }).promise;
  };

  const resetForNodeKind = (nextKind: string): void => {
    const state = stateRef.current;
    invalidate();
    pendingAutoMatchRef.current = null;
    pastePendingRef.current = false;
    composingRef.current = false;
    protocolTouchedRef.current = state.mode === "edit";
    commitTextView(undefined);
    commitMaxOutput("", false);
    setResolveError(null);
    commitIntent({ sameAs: "", overrides: undefined, explicit: false });
    if (state.mode === "add" && state.nodeKind !== "text" && nextKind === "text") {
      const trimmed = state.modelID.trim();
      if (trimmed) {
        pendingAutoMatchRef.current = trimmed;
        void runAutoMatch(trimmed).promise;
      }
    }
  };

  const markProtocolTouched = (): void => {
    protocolTouchedRef.current = true;
  };

  const applyOverrides = (nextRaw: TextOverrides | undefined): void => {
    const state = stateRef.current;
    const trimmed = state.modelID.trim();
    if (!trimmed) return;
    invalidate();
    pendingAutoMatchRef.current = null;
    pastePendingRef.current = false;
    const next = cloneTextOverrides(nextRaw);
    commitIntent({ ...intentRef.current, overrides: next, explicit: true });
    const sameAs = intentRef.current.sameAs.trim();
    const request: ResolveTextModelInput = {
      model_id: trimmed,
      ...(state.providerID ? { provider_id: state.providerID } : {}),
      text: {
        ...(sameAs ? { same_as: sameAs } : {}),
        ...(next ? { overrides: next } : {}),
      },
    };
    void runRequest(request, { kind: "explicit", syncMaxOutput: false }).promise;
  };

  const updateMaxOutput = (raw: string, touched: boolean): void => {
    const nextValue = raw;
    commitMaxOutput(nextValue, touched ? true : maxOutputTouchedRef.current);
    const next: TextOverrides = intentRef.current.overrides
      ? { ...intentRef.current.overrides }
      : {};
    if (nextValue.trim() === "") {
      delete next.max_output_tokens;
      applyOverrides(next);
      return;
    }
    const parsed = parseNonNegativeInteger(nextValue);
    if (parsed === null) return;
    const baselineMax = currentBaseline()?.max_output_tokens ?? 0;
    if (isBaselineKnown() && parsed === baselineMax) delete next.max_output_tokens;
    else next.max_output_tokens = parsed;
    applyOverrides(next);
  };

  const snapshot = (): TextResolutionSnapshot => ({
    textView: textViewRef.current,
    intent: { ...intentRef.current },
    maxOutput: maxOutputRef.current,
    maxOutputTouched: maxOutputTouchedRef.current,
  });

  const settleBeforeConfirm = async (): Promise<TextResolutionSnapshot | null> => {
    clearDebounceTimer();
    for (;;) {
      const pendingID = pendingAutoMatchRef.current;
      if (pendingID !== null) {
        if (!isAddText()) {
          pendingAutoMatchRef.current = null;
          continue;
        }
        const active = activeRequestRef.current;
        const waited =
          active &&
          active.kind === "auto" &&
          active.seq === seqRef.current &&
          active.id === pendingID
            ? { seq: active.seq, promise: active.promise }
            : runAutoMatch(pendingID);
        await waited.promise;
        if (seqRef.current !== waited.seq) return null;
        continue;
      }
      const active = activeRequestRef.current;
      if (active && active.seq === seqRef.current) {
        const waitedSeq = active.seq;
        await active.promise;
        if (seqRef.current !== waitedSeq) return null;
        continue;
      }
      return snapshot();
    }
  };

  const resolveForSubmit = async (
    request: ResolveTextModelInput,
  ): Promise<TextModelResolution | null> => {
    clearDebounceTimer();
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    setResolveError(null);
    try {
      const resolution = await api.generation.resolveTextModel(request);
      if (seqRef.current !== seq) return null;
      refreshProtocol(resolution);
      return resolution;
    } catch (cause) {
      if (seqRef.current === seq) {
        setResolveError(formatApiError(cause, "provider"));
      }
      return null;
    }
  };

  const applySavedText = (view: TextModelView): void => {
    invalidate();
    setResolveError(null);
    commitIntent({
      sameAs: view.same_as?.trim() ?? "",
      overrides: cloneTextOverrides(view.overrides),
      explicit: true,
    });
    commitTextView(view);
  };

  const resolveSavedText = (request: ResolveTextModelInput): void => {
    void runRequest(request, { kind: "explicit", syncMaxOutput: false }).promise;
  };

  useEffect(
    () => () => {
      clearDebounceTimer();
      seqRef.current += 1;
    },
    [],
  );

  const textView = textViewState;
  return {
    textView,
    get currentBaseline(): TextCapabilities | undefined {
      return currentBaseline();
    },
    get baselineKnown(): boolean {
      return isBaselineKnown();
    },
    sameAs: textView?.same_as ?? "",
    maxOutput: maxOutputState,
    maxOutputTouched: maxOutputTouchedState,
    intendedSameAs: intentState.sameAs,
    intendedOverrides: intentState.overrides,
    resolveError,
    handleModelIDChange,
    handleCompositionStart,
    handleCompositionEnd,
    handlePaste,
    handleBlur,
    selectSameAs,
    clearSameAs,
    resetForNodeKind,
    markProtocolTouched,
    applyOverrides,
    updateMaxOutput,
    settleBeforeConfirm,
    resolveForSubmit,
    applySavedText,
    resolveSavedText,
  };
}
