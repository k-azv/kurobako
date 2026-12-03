import { useEffect, useState } from "react";
import {
  Generation,
  type AssetMetadata,
  type InputMode,
  type ModelCapabilities,
  type Parameter,
  type ProviderSummary,
} from "@/mygo";
import type { ViewerMedia } from "./MediaViewer";
import { inputModeLabel } from "@/lib/presetCatalog";

export type GenerationCatalogState =
  | { readonly status: "idle" | "loading" }
  | {
      readonly status: "ready";
      readonly providers: ProviderSummary[];
      readonly models: ModelCapabilities[];
    }
  | { readonly status: "error" };

export interface GenerationInfo {
  readonly provider: string;
  readonly model: string;
  readonly inputMode: string;
  readonly modelCapabilities: ModelCapabilities | null;
  readonly notice: string;
}

export type ParametersResult =
  | { readonly ok: true; readonly rows: ParameterSpecificationRow[] }
  | { readonly ok: false; readonly message: string };

export interface ParameterSpecificationRow {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly rawValue: string;
}

type ParsedParams =
  | { readonly ok: true; readonly values: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

export function useGenerationCatalog(
  metadata: AssetMetadata | null,
  kind: ViewerMedia["kind"],
): GenerationCatalogState {
  const [catalog, setCatalog] = useState<GenerationCatalogState>({ status: "idle" });

  useEffect(() => {
    if (!metadata) {
      setCatalog({ status: "idle" });
      return;
    }
    let active = true;
    setCatalog({ status: "loading" });
    void Promise.all([Generation.listProviders(), Generation.listModels(kind)])
      .then(([providers, models]) => {
        if (active) setCatalog({ status: "ready", providers, models });
      })
      .catch(() => {
        if (active) {
          setCatalog({ status: "error" });
        }
      });
    return () => {
      active = false;
    };
  }, [kind, metadata?.asset_id, metadata?.input_mode, metadata?.model_id, metadata?.provider_id]);

  return catalog;
}

export function resolveGenerationInfo(
  metadata: AssetMetadata | null,
  catalog: GenerationCatalogState,
): GenerationInfo {
  if (!metadata) {
    return {
      provider: "",
      model: "",
      inputMode: "",
      modelCapabilities: null,
      notice: "",
    };
  }
  const inputMode = metadata.input_mode ? inputModeLabel(metadata.input_mode) : "未记录输入模式";
  if (!metadata.provider_id) {
    return {
      provider: "未记录服务商",
      model: metadata.model_id ? "无法解析模型名称" : "未记录模型",
      inputMode,
      modelCapabilities: null,
      notice: "",
    };
  }
  if (catalog.status === "error") {
    return {
      provider: "目录查询失败",
      model: "目录查询失败",
      inputMode,
      modelCapabilities: null,
      notice: "服务商与模型目录查询失败，暂时无法解析可读名称，原始标识已保留",
    };
  }
  if (catalog.status !== "ready") {
    return {
      provider: "读取服务商目录中…",
      model: "读取模型目录中…",
      inputMode,
      modelCapabilities: null,
      notice: "",
    };
  }

  const provider = catalog.providers.find((value) => value.id === metadata.provider_id);
  if (!provider) {
    return {
      provider: "已删除服务商",
      model: "模型随之不可用",
      inputMode,
      modelCapabilities: null,
      notice: "已删除服务商：暂时无法解析模型名称，原始标识已保留",
    };
  }
  if (!metadata.model_id) {
    return {
      provider: provider.name,
      model: "未记录模型",
      inputMode,
      modelCapabilities: null,
      notice: "",
    };
  }

  const model = catalog.models.find(
    (value) => value.provider_id === metadata.provider_id && value.id === metadata.model_id,
  );
  if (!model) {
    return {
      provider: provider.name,
      model: "模型已下架",
      inputMode,
      modelCapabilities: null,
      notice: "模型已下架：当前模型目录中没有该模型，原始标识已保留",
    };
  }
  return {
    provider: provider.name,
    model: model.label || model.id,
    inputMode,
    modelCapabilities: model,
    notice: "",
  };
}

export function resolveParameterRows(
  metadata: AssetMetadata | null,
  model: ModelCapabilities | null,
): ParametersResult {
  if (!metadata) return { ok: true, rows: [] };
  const parsed = parseParams(metadata.params_json);
  if (!parsed.ok) return parsed;
  if (!model) {
    return {
      ok: true,
      rows: Object.entries(parsed.values).map(([key, value]) => {
        const rawValue = parameterValueText(value);
        return { key, label: key, value: rawValue, rawValue };
      }),
    };
  }

  const mode = model.modes.find((value) => value.id === metadata.input_mode);
  const definitions = mergeParameterDefinitions(model.parameters, mode);
  const rows: ParameterSpecificationRow[] = [];
  const used = new Set<string>();
  for (const definition of definitions) {
    if (!Object.hasOwn(parsed.values, definition.key)) continue;
    const rawValue = parameterValueText(parsed.values[definition.key]);
    rows.push({
      key: definition.key,
      label: definition.label || definition.key,
      value: readableParameterValue(definition, rawValue),
      rawValue,
    });
    used.add(definition.key);
  }
  for (const [key, value] of Object.entries(parsed.values)) {
    if (used.has(key)) continue;
    const rawValue = parameterValueText(value);
    rows.push({ key, label: key, value: rawValue, rawValue });
  }
  return { ok: true, rows };
}

export function prettyParams(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value || "{}";
  }
}

function mergeParameterDefinitions(parameters: Parameter[], mode: InputMode | undefined) {
  return parameters.map((parameter) => {
    const override = mode?.parameter_overrides[parameter.key];
    return {
      ...parameter,
      options: override?.options.length ? override.options : parameter.options,
      default: override?.default || parameter.default,
    };
  });
}

function readableParameterValue(parameter: Parameter, rawValue: string) {
  const option = parameter.options.find((candidate) => candidate.value === rawValue);
  let readable = option?.label || rawValue;
  if (
    parameter.key === "duration" &&
    /^\d+(?:\.\d+)?$/.test(rawValue) &&
    !readable.includes("秒")
  ) {
    readable = `${readable} 秒`;
  }
  return readable;
}

function parseParams(value: string): ParsedParams {
  try {
    const parsed: unknown = JSON.parse(value || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("参数 JSON 不是对象");
    }
    return { ok: true, values: parsed as Record<string, unknown> };
  } catch {
    return {
      ok: false,
      message: "参数 JSON 无法解析，以下保留原始内容并可精确复制",
    };
  }
}

function parameterValueText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
