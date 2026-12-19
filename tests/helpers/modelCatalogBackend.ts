import type {
  CreateProviderInput,
  ProviderModelInput,
  ProviderModelView,
  ProviderSummary,
  ProvidersState,
  ReasoningEffort,
  RegistryCatalog,
  ResolveTextModelInput,
  TextCapabilities,
  TextCapabilitiesView,
  TextModelInput,
  TextModelReference,
  TextModelResolution,
  TextModelView,
  TextOverrides,
  UpdateProviderInput,
} from "@/mygo";
import { makeProvider } from "./factories";
import { registerCleanup } from "../setup";

const ALL_EFFORTS: ReasoningEffort[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const MINIMAX_EFFORTS: ReasoningEffort[] = ["off", "low", "high", "max"];
const minimaxBaseline: TextCapabilities = {
  vision: true,
  reasoning: true,
  supported_efforts: [...MINIMAX_EFFORTS],
  default_effort: "high",
  max_output_tokens: 65536,
};

function minimaxView(
  overrides: TextOverrides | undefined,
  effective: Partial<TextCapabilitiesView> = {},
): TextModelView {
  return {
    same_as: "MiniMax-M3",
    same_as_status: "resolved",
    baseline: structuredClone(minimaxBaseline),
    ...(overrides ? { overrides } : {}),
    effective: {
      vision: true,
      reasoning: true,
      available_efforts: [...MINIMAX_EFFORTS],
      enabled_efforts: [...MINIMAX_EFFORTS],
      default_effort: "high",
      max_output_tokens: 65536,
      ...effective,
    },
  };
}

export function unlinkedView(
  overrides: TextOverrides | undefined,
  effective: Partial<TextCapabilitiesView> = {},
): TextModelView {
  return {
    same_as_status: "",
    ...(overrides ? { overrides } : {}),
    effective: {
      vision: false,
      reasoning: false,
      available_efforts: [...ALL_EFFORTS],
      enabled_efforts: [...ALL_EFFORTS],
      default_effort: "high",
      max_output_tokens: 0,
      ...effective,
    },
  };
}

function resolutionKey(modelID: string, text: TextModelInput | undefined): string {
  if (!text) return `${modelID.trim()}|auto`;
  const overrides = text.overrides;
  return `${modelID.trim()}|${JSON.stringify({
    same_as: text.same_as ?? "",
    vision: overrides?.vision ?? null,
    reasoning: overrides?.reasoning ?? null,
    disabled_efforts: overrides?.disabled_efforts ?? [],
    max_output_tokens: overrides?.max_output_tokens ?? null,
  })}`;
}

const RESOLUTION_FIXTURES = new Map<string, TextModelResolution>();

function registerResolution(
  modelID: string,
  text: TextModelInput | undefined,
  resolution: TextModelResolution,
): void {
  RESOLUTION_FIXTURES.set(resolutionKey(modelID, text), resolution);
}

export function registerTextResolution(
  modelID: string,
  text: TextModelInput | undefined,
  resolution: TextModelResolution,
): void {
  registerResolution(modelID, text, resolution);
}

const DEFAULT_TEXT_MODEL_REFERENCES: TextModelReference[] = [
  { id: "claude-sonnet", name: "Claude Sonnet" },
  { id: "deepseek-3.2", name: "DeepSeek 3.2" },
  { id: "MiniMax-M3", name: "MiniMax-M3" },
  { id: "qwen3", name: "Qwen 3" },
];

const minimaxAutoResolution: TextModelResolution = {
  text: minimaxView(undefined),
  default_protocol: "llm/openai_chat",
  display_name: "MiniMax-M3",
};

function registerMinimaxResolution(
  overrides: TextOverrides | undefined,
  effective: Partial<TextCapabilitiesView> = {},
): void {
  registerResolution("MiniMax-M3", { same_as: "MiniMax-M3", ...(overrides ? { overrides } : {}) }, {
    text: minimaxView(overrides, effective),
    default_protocol: "llm/openai_chat",
    display_name: "MiniMax-M3",
  });
}

registerResolution("MiniMax-M3", undefined, minimaxAutoResolution);
registerMinimaxResolution(undefined);
registerMinimaxResolution({ vision: false }, { vision: false });
registerMinimaxResolution(
  { vision: false, max_output_tokens: 32768 },
  { vision: false, max_output_tokens: 32768 },
);
registerMinimaxResolution({ disabled_efforts: ["off"] }, { enabled_efforts: ["low", "high", "max"] });
registerMinimaxResolution(
  { disabled_efforts: ["off", "low"] },
  { enabled_efforts: ["high", "max"] },
);
registerMinimaxResolution(
  { disabled_efforts: ["off", "low", "high"] },
  { enabled_efforts: ["max"], default_effort: "max" },
);
registerMinimaxResolution({ disabled_efforts: ["low"] }, { enabled_efforts: ["off", "high", "max"] });

registerResolution("unknown-model", undefined, {
  text: unlinkedView(undefined),
  display_name: "unknown-model",
});
registerResolution("custom-thinker", undefined, {
  text: unlinkedView(undefined),
  display_name: "custom-thinker",
});
registerResolution("custom-thinker", { overrides: { reasoning: true } }, {
  text: unlinkedView({ reasoning: true }, { reasoning: true }),
  display_name: "custom-thinker",
});
registerResolution(
  "custom-thinker",
  { overrides: { reasoning: true, disabled_efforts: ["minimal"] } },
  {
    text: unlinkedView(
      { reasoning: true, disabled_efforts: ["minimal"] },
      { reasoning: true, enabled_efforts: ["off", "low", "medium", "high", "xhigh", "max"] },
    ),
    display_name: "custom-thinker",
  },
);
registerResolution(
  "custom-thinker",
  { overrides: { reasoning: true, disabled_efforts: ["minimal", "xhigh"] } },
  {
    text: unlinkedView(
      { reasoning: true, disabled_efforts: ["minimal", "xhigh"] },
      { reasoning: true, enabled_efforts: ["off", "low", "medium", "high", "max"] },
    ),
    display_name: "custom-thinker",
  },
);
registerResolution(
  "custom-thinker",
  { overrides: { reasoning: true, disabled_efforts: ["xhigh"] } },
  {
    text: unlinkedView(
      { reasoning: true, disabled_efforts: ["xhigh"] },
      { reasoning: true, enabled_efforts: ["off", "minimal", "low", "medium", "high", "max"] },
    ),
    display_name: "custom-thinker",
  },
);

const catalog: RegistryCatalog = {
  presets: [
    {
      id: "minimax",
      name: "MiniMax",
      default_site_id: "cn",
      sites: [{ id: "cn", base_url: "https://api.minimaxi.com" }],
      default_base_url: "",
      supports_discovery: false,
      supported_node_kinds: ["video", "image", "audio", "text"],
      builtin_models: [
        {
          model_id: "MiniMax-H3",
          display_name: "MiniMax-H3",
          node_kind: "video",
          binding: "model/minimax/MiniMax-H3",
          binding_display_name: "MiniMax Video V2",
          can_configure: false,
        },
        {
          model_id: "MiniMax-H3-Image",
          display_name: "MiniMax-H3-Image",
          node_kind: "image",
          binding: "model/minimax/MiniMax-H3-Image",
          binding_display_name: "MiniMax Image H3",
          can_configure: false,
        },
        {
          model_id: "speech-2.8-hd",
          display_name: "speech-2.8-hd",
          node_kind: "audio",
          binding: "protocol/minimax/tts",
          binding_display_name: "MiniMax TTS",
          can_configure: false,
        },
        {
          model_id: "MiniMax-M3",
          display_name: "MiniMax-M3",
          node_kind: "text",
          binding: "llm/openai_chat",
          binding_display_name: "OpenAI Chat",
          can_configure: true,
          text: minimaxView(undefined),
        },
      ],
    },
  ],
  builtin_media_models: [
    {
      binding: "model/minimax/MiniMax-H3",
      namespace: "minimax",
      namespace_name: "MiniMax",
      model_id: "MiniMax-H3",
      display_name: "MiniMax-H3",
      node_kind: "video",
      protocol_binding: "protocol/minimax/video-v2",
      protocol_name: "MiniMax Video V2",
    },
    {
      binding: "model/minimax/MiniMax-H3-Max",
      namespace: "minimax",
      namespace_name: "MiniMax",
      model_id: "MiniMax-H3-Max",
      display_name: "MiniMax-H3-Max",
      node_kind: "video",
      protocol_binding: "protocol/minimax/video-v2",
      protocol_name: "MiniMax Video V2",
    },
    {
      binding: "model/minimax/MiniMax-H3-Image",
      namespace: "minimax",
      namespace_name: "MiniMax",
      model_id: "MiniMax-H3-Image",
      display_name: "MiniMax-H3-Image",
      node_kind: "image",
      protocol_binding: "protocol/minimax/image",
      protocol_name: "MiniMax Image H3",
    },
    {
      binding: "protocol/minimax/tts",
      namespace: "minimax",
      namespace_name: "MiniMax",
      model_id: "speech-2.8-hd",
      display_name: "speech-2.8-hd",
      node_kind: "audio",
      protocol_binding: "protocol/minimax/tts",
      protocol_name: "MiniMax TTS",
    },
  ],
  media_protocols: [
    {
      binding: "protocol/minimax/video-v2",
      namespace: "minimax",
      namespace_name: "MiniMax",
      protocol_id: "video-v2",
      display_name: "MiniMax Video V2",
      node_kind: "video",
      endpoint_path: "/v2/video_generation",
      example_models: ["MiniMax-H3", "MiniMax-H3-Max"],
    },
    {
      binding: "protocol/minimax/video-v1",
      namespace: "minimax",
      namespace_name: "MiniMax",
      protocol_id: "video-v1",
      display_name: "MiniMax Video V1",
      node_kind: "video",
      endpoint_path: "/v1/video_generation",
      example_models: ["MiniMax-Hailuo-2.3", "MiniMax-Hailuo-02"],
    },
    {
      binding: "protocol/minimax/image",
      namespace: "minimax",
      namespace_name: "MiniMax",
      protocol_id: "image",
      display_name: "MiniMax Image H3",
      node_kind: "image",
      endpoint_path: "/v1/images/generations",
      example_models: ["MiniMax-H3-Image"],
    },
    {
      binding: "protocol/minimax/tts",
      namespace: "minimax",
      namespace_name: "MiniMax",
      protocol_id: "tts",
      display_name: "MiniMax TTS",
      node_kind: "audio",
      endpoint_path: "/v1/t2a_v2",
      example_models: ["speech-2.8-hd", "speech-2.8-turbo"],
    },
  ],
  llm_protocols: [
    { binding: "llm/openai_chat", display_name: "OpenAI Chat" },
    { binding: "llm/openai_responses", display_name: "OpenAI Responses" },
    { binding: "llm/anthropic_messages", display_name: "Anthropic Messages" },
    { binding: "llm/google_gemini", display_name: "Google Gemini" },
  ],
};

function bindingDisplayName(binding: string): string {
  return (
    catalog.builtin_media_models.find((item) => item.binding === binding)?.display_name ??
    catalog.media_protocols.find((item) => item.binding === binding)?.display_name ??
    catalog.llm_protocols.find((item) => item.binding === binding)?.display_name ??
    binding
  );
}

function bindingResolved(binding: string): boolean {
  return (
    catalog.builtin_media_models.some((item) => item.binding === binding) ||
    catalog.media_protocols.some((item) => item.binding === binding) ||
    catalog.llm_protocols.some((item) => item.binding === binding)
  );
}

export const builtinOption = (
  modelID: string,
  overrides: Partial<ProviderModelView> = {},
): ProviderModelView => {
  const builtin = catalog.presets[0]!.builtin_models.find((item) => item.model_id === modelID)!;
  return {
    model_id: builtin.model_id,
    display_name: builtin.display_name,
    node_kind: builtin.node_kind,
    source: "builtin",
    enabled: false,
    configured: false,
    binding: builtin.binding,
    binding_status: "resolved",
    binding_display_name: builtin.binding_display_name,
    stale: false,
    can_configure: builtin.can_configure,
    can_delete: false,
    ...(builtin.text ? { text: structuredClone(builtin.text) } : {}),
    ...overrides,
  };
};

function viewFromInput(input: ProviderModelInput, text?: TextModelView): ProviderModelView {
  const resolved = bindingResolved(input.binding ?? "");
  return {
    model_id: input.model_id,
    display_name: input.alias || input.model_id,
    ...(input.alias ? { alias: input.alias } : {}),
    node_kind: input.node_kind,
    source: input.source,
    enabled: input.enabled,
    configured: true,
    binding: input.binding ?? "",
    binding_status: resolved ? "resolved" : "unavailable",
    binding_display_name: bindingDisplayName(input.binding ?? ""),
    stale: false,
    can_configure: input.node_kind === "text" || input.source !== "builtin" || !resolved,
    can_delete: input.source !== "builtin",
    ...(text ? { text } : {}),
  };
}

function applyProviderInput(
  existing: ProviderSummary | undefined,
  input: CreateProviderInput | UpdateProviderInput,
  id: string,
  resolvedTextByModel: Map<string, TextModelView>,
): ProviderSummary {
  const presetID = "preset_id" in input ? input.preset_id : (existing?.preset_id ?? "");
  const siteID = input.site_id;
  const baseURL = input.base_url;
  const hasAPIKey =
    "api_key" in input && typeof input.api_key === "string" ? input.api_key.trim() !== "" : true;
  const savedModels: ProviderModelView[] = [];
  for (const model of input.models) {
    if (!model.enabled && model.source === "remote") continue;
    const builtinText = catalog.presets
      .flatMap((preset) => preset.builtin_models)
      .find((builtin) => builtin.model_id === model.model_id)?.text;
    const text =
      model.node_kind === "text"
        ? (resolvedTextByModel.get(model.model_id) ??
          (model.text === undefined && builtinText ? structuredClone(builtinText) : undefined))
        : undefined;
    savedModels.push(viewFromInput(model, text));
  }
  return makeProvider({
    id,
    name: input.name,
    preset_id: presetID,
    site_id: siteID,
    base_url: baseURL,
    effective_base_url: baseURL || "https://api.minimaxi.com",
    has_api_key: hasAPIKey,
    api_key_masked: hasAPIKey ? "sk-m********0001" : "",
    active_task_count: existing?.active_task_count ?? 0,
    supports_discovery: false,
    models: savedModels,
  });
}

export interface BackendOptions {
  beforeResolve?: (input: ResolveTextModelInput) => Promise<void> | void;
  resolveTextModel?: (
    input: ResolveTextModelInput,
  ) => TextModelResolution | Promise<TextModelResolution>;
  references?: readonly TextModelReference[];
}

export interface Backend {
  state: ProvidersState;
  calls: Array<{ method: string; args: unknown[] }>;
  getState: () => ProvidersState;
  setState: (next: ProvidersState) => void;
  emit: (event: string, payload: unknown) => void;
}

export function installBackend(initial: ProvidersState, options: BackendOptions = {}): Backend {
  let state = structuredClone(initial);
  const calls: Backend["calls"] = [];
  const resolvedTextByModel = new Map<string, TextModelView>();
  const searchableReferences = options.references ?? DEFAULT_TEXT_MODEL_REFERENCES;
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const call = async (method: string, ...args: unknown[]): Promise<unknown> => {
    calls.push({ method, args });
    switch (method) {
      case "App.GetLocaleSettings":
        return {
          chosen_locale: "zh-Hans",
          effective_locale: "zh-Hans",
          supported_locales: [{ tag: "zh-Hans", autonym: "简体中文" }],
        };
      case "Generation.GetRegistryCatalog":
        return structuredClone(catalog);
      case "Generation.ListTextModelReferences":
        return structuredClone(searchableReferences);
      case "Generation.GetProvidersState":
        return structuredClone(state);
      case "Generation.ResolveTextModel": {
        const input = args[0] as ResolveTextModelInput;
        if (options.beforeResolve) await options.beforeResolve(input);
        let resolution: TextModelResolution;
        if (options.resolveTextModel) {
          resolution = structuredClone(await options.resolveTextModel(input));
        } else {
          const fixture = RESOLUTION_FIXTURES.get(resolutionKey(input.model_id, input.text));
          if (!fixture) {
            throw new Error(
              `unexpected ResolveTextModel request ${resolutionKey(input.model_id, input.text)}`,
            );
          }
          resolution = structuredClone(fixture);
        }
        resolvedTextByModel.set(input.model_id, structuredClone(resolution.text));
        return resolution;
      }
      case "Generation.CreateProvider": {
        const input = args[0] as CreateProviderInput;
        const saved = applyProviderInput(
          undefined,
          input,
          `prov-created-${calls.length}`,
          resolvedTextByModel,
        );
        state.providers = [...state.providers, saved];
        return structuredClone(saved);
      }
      case "Generation.UpdateProvider": {
        const input = args[0] as UpdateProviderInput;
        const existing = state.providers.find((provider) => provider.id === input.id);
        if (!existing) throw new Error("provider_not_found");
        const saved = applyProviderInput(existing, input, input.id, resolvedTextByModel);
        state.providers = state.providers.map((provider) =>
          provider.id === input.id ? saved : provider,
        );
        return structuredClone(saved);
      }
      default:
        throw new Error(`unexpected call ${method}`);
    }
  };
  const mygo = {
    call,
    on: (event: string, listener: (payload: unknown) => void) => {
      const bucket = listeners.get(event) ?? new Set<(payload: unknown) => void>();
      bucket.add(listener);
      listeners.set(event, bucket);
      return () => bucket.delete(listener);
    },
  };
  Object.assign(globalThis, { mygo });
  registerCleanup(() => {
    if ((globalThis as { mygo?: unknown }).mygo === mygo) {
      Reflect.deleteProperty(globalThis, "mygo");
    }
  });
  return {
    get state() {
      return state;
    },
    calls,
    getState: () => structuredClone(state),
    setState: (next: ProvidersState) => {
      state = structuredClone(next);
    },
    emit: (event: string, payload: unknown) => {
      for (const listener of Array.from(listeners.get(event) ?? [])) listener(payload);
    },
  };
}

