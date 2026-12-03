import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import type {
  AssetMetadata,
  ModelCapabilities,
  Parameter,
  ProviderSummary,
} from "@/mygo";

let MetadataPanel: typeof import("@/features/media/mediaViewerMetadata").MetadataPanel;
let Generation: typeof import("@/mygo").Generation;

beforeAll(async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ({ MetadataPanel } = await import("@/features/media/mediaViewerMetadata"));
  ({ Generation } = await import("@/mygo"));
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

function provider(): ProviderSummary {
  return {
    id: "provider-1",
    name: "MiniMax 主账号",
    track: "media",
    preset_id: "minimax",
    site_id: "cn",
    protocol: "",
    base_url: "",
    has_api_key: true,
    api_key_masked: "***",
    effective_base_url: "https://example.test",
    manual_models: [],
    discovered_models: [],
    models: ["model-1"],
    locked_by_tasks: false,
    created_at: 0,
    updated_at: 0,
  };
}

function parameter(
  key: string,
  label: string,
  kind: string,
  options: Array<{ value: string; label: string }>,
): Parameter {
  return {
    key,
    label,
    kind,
    options,
    default: options[0]?.value ?? "",
    advanced: false,
    dynamic_options: false,
  };
}

function model(): ModelCapabilities {
  return {
    id: "model-1",
    label: "海螺视频 2.3",
    provider_id: "provider-1",
    provider_name: "MiniMax 主账号",
    preset_id: "minimax",
    protocol: "",
    node_kind: "video",
    supports_cancel: true,
    modes: [
      {
        id: "reference",
        label: "参考生视频",
        roles: {},
        role_rules: {},
        limits: {},
        parameter_overrides: {
          aspect_ratio: {
            disabled: false,
            default: "adaptive",
            options: [{ value: "adaptive", label: "自适应" }],
          },
        },
      },
    ],
    parameters: [
      parameter("duration", "时长", "select", [
        { value: "5", label: "5" },
        { value: "10", label: "10" },
      ]),
      parameter("aspect_ratio", "画面比例", "select", [
        { value: "16:9", label: "横屏" },
        { value: "9:16", label: "竖屏" },
      ]),
      parameter("prompt_optimizer", "提示词优化", "toggle", [
        { value: "true", label: "开启" },
        { value: "false", label: "关闭" },
      ]),
    ],
    constraints: [],
  };
}

function metadata(overrides: Partial<AssetMetadata> = {}): AssetMetadata {
  return {
    asset_id: "asset-1",
    project_id: "project",
    provider_id: "provider-1",
    model_id: "model-1",
    input_mode: "reference",
    prompt: "雨夜街道上的缓慢推进镜头",
    params_json:
      '{"duration":"5","aspect_ratio":"adaptive","prompt_optimizer":"true","custom_flag":"精确值"}',
    created_at: 0,
    inputs: [],
    ...overrides,
  };
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

async function renderPanel(assetMetadata: AssetMetadata) {
  const { createRoot } = await import("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(
      <MetadataPanel
        metadata={assetMetadata}
        previews={{}}
        error=""
        kind="video"
        canApplyConfig={false}
        applyingConfig={false}
        applyDisabled={false}
        applyFeedback=""
        applyFailed={false}
        onApplyConfig={() => {}}
      />,
    );
  });
  await settle();
  return {
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function byTestID(testID: string) {
  return document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
}

function mockCatalog(models: ModelCapabilities[], providers = [provider()]) {
  const providerSpy = spyOn(Generation, "listProviders").mockResolvedValue(providers);
  const modelSpy = spyOn(Generation, "listModels").mockResolvedValue(models);
  return () => {
    providerSpy.mockRestore();
    modelSpy.mockRestore();
  };
}

describe("media viewer metadata catalog", () => {
  test("renders readable generation facts and a merged parameter specification table", async () => {
    const restore = mockCatalog([model()]);
    const rendered = await renderPanel(metadata());
    try {
      const facts = document.querySelector(".viewer-metadata-facts")!;
      expect(facts.textContent).toContain("MiniMax 主账号");
      expect(facts.textContent).toContain("海螺视频 2.3");
      expect(facts.textContent).toContain("参考生成");
      expect(facts.textContent).not.toContain("provider-1");
      expect(facts.textContent).not.toContain("model-1");

      const duration = byTestID("viewer-parameter-duration")!;
      expect(duration.textContent).toContain("时长");
      expect(duration.textContent).toContain("5 秒");
      expect(duration.textContent).toContain("5");

      const aspect = byTestID("viewer-parameter-aspect_ratio")!;
      expect(aspect.textContent).toContain("画面比例");
      expect(aspect.textContent).toContain("自适应");
      expect(aspect.textContent).toContain("adaptive");

      const optimizer = byTestID("viewer-parameter-prompt_optimizer")!;
      expect(optimizer.textContent).toContain("提示词优化");
      expect(optimizer.textContent).toContain("开启");
      expect(optimizer.textContent).toContain("true");

      const unknown = byTestID("viewer-parameter-custom_flag")!;
      expect(unknown.textContent).toContain("custom_flag");
      expect(unknown.textContent).toContain("精确值");

      const rawInfo = byTestID("viewer-raw-info")!;
      expect(rawInfo).toHaveProperty("open", false);
      expect(rawInfo.textContent).toContain("provider-1");
      expect(rawInfo.textContent).toContain("model-1");
      expect(rawInfo.textContent).toContain("reference");
    } finally {
      restore();
      await rendered.unmount();
    }
  });

  test("copies the original params_json exactly from the collapsed raw section", async () => {
    const restore = mockCatalog([model()]);
    let copied = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          copied = value;
        },
      },
    });
    const exactParams =
      '{ "duration" : "5", "custom_flag" : "精确值", "nested" : {"enabled":true} }';
    const rendered = await renderPanel(metadata({ params_json: exactParams }));
    try {
      const summary = byTestID("viewer-raw-info")!.querySelector("summary")!;
      await act(async () => summary.click());
      expect(byTestID("viewer-raw-info")).toHaveProperty("open", true);
      await act(async () => byTestID("viewer-copy-raw-json")!.click());
      await settle();
      expect(copied).toBe(exactParams);
      expect(byTestID("viewer-copy-raw-json")!.textContent).toContain("已复制");
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
      restore();
      await rendered.unmount();
    }
  });

  test("distinguishes a deleted provider, a removed model, and a failed catalogue query", async () => {
    let restore = mockCatalog([], []);
    let rendered = await renderPanel(metadata());
    try {
      expect(document.querySelector(".viewer-metadata-facts")!.textContent).toContain(
        "已删除服务商",
      );
      expect(byTestID("viewer-metadata-degradation")!.textContent).toContain("已删除服务商");
    } finally {
      restore();
      await rendered.unmount();
    }

    restore = mockCatalog([], [provider()]);
    rendered = await renderPanel(metadata());
    try {
      expect(document.querySelector(".viewer-metadata-facts")!.textContent).toContain("模型已下架");
      expect(byTestID("viewer-metadata-degradation")!.textContent).toContain("模型已下架");
    } finally {
      restore();
      await rendered.unmount();
    }

    const providerSpy = spyOn(Generation, "listProviders").mockRejectedValue(
      new Error("catalog unavailable"),
    );
    const modelSpy = spyOn(Generation, "listModels").mockResolvedValue([]);
    rendered = await renderPanel(metadata());
    try {
      expect(document.querySelector(".viewer-metadata-facts")!.textContent).toContain(
        "目录查询失败",
      );
      expect(byTestID("viewer-metadata-degradation")!.textContent).toContain("目录查询失败");
    } finally {
      providerSpy.mockRestore();
      modelSpy.mockRestore();
      await rendered.unmount();
    }
  });

});

test("keeps malformed params_json readable and copyable in the collapsed raw section", async () => {
  const restore = mockCatalog([model()]);
  const malformed = '{"duration":"5","broken":';
  let copied = "";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (value: string) => {
        copied = value;
      },
    },
  });
  const rendered = await renderPanel(metadata({ params_json: malformed }));
  try {
    const error = byTestID("viewer-params-error")!;
    expect(error.textContent).toContain("参数 JSON");
    expect(error.parentElement!.textContent).not.toContain(malformed);
    const raw = byTestID("viewer-raw-info")!;
    expect(raw).toHaveProperty("open", false);
    await act(async () => raw.querySelector("summary")!.click());
    expect(raw).toHaveProperty("open", true);
    expect(raw.querySelector("pre")!.textContent).toBe(malformed);
    await act(async () => byTestID("viewer-copy-raw-json")!.click());
    expect(copied).toBe(malformed);
  } finally {
    Reflect.deleteProperty(navigator, "clipboard");
    restore();
    await rendered.unmount();
  }
});
