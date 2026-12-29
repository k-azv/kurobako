import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { checkI18n, inspectCatalogSemantics } = require("../scripts/check-i18n.mjs") as {
  checkI18n: (rootDir?: string, options?: { warn?: (line: string) => void }) => string;
  inspectCatalogSemantics: (
    catalog: Record<string, unknown>,
    filePath: string,
    localeTag?: string,
  ) => { errors: string[]; warnings: string[] };
};
const ROOT = join(import.meta.dir, "..");

function withCatalogProject(run: (rootDir: string) => void): void {
  const rootDir = mkdtempSync(join(tmpdir(), "kurobako-i18n-gate-"));
  try {
    mkdirSync(join(rootDir, "locales"));
    for (const tag of ["en", "zh-Hans"]) {
      copyFileSync(join(ROOT, "locales", `${tag}.json`), join(rootDir, "locales", `${tag}.json`));
    }
    writeFileSync(
      join(rootDir, "mygo.json"),
      JSON.stringify({ i18n: { dir: "locales", source: "en" } }),
    );
    run(rootDir);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

describe("check:i18n catalog gate", () => {
  test("accepts the bilingual catalogs with zero warnings", () => {
    withCatalogProject((rootDir) => {
      const output = checkI18n(rootDir);
      expect(output).toContain("messages");
      expect(output).toContain("en");
      expect(output).toContain("zh-Hans");
    });
  });

  test("rejects a missing target locale catalog", () => {
    withCatalogProject((rootDir) => {
      rmSync(join(rootDir, "locales", "zh-Hans.json"));
      expect(() => checkI18n(rootDir)).toThrow("缺少必需语言目录: locales/zh-Hans.json");
    });
  });

  test("rejects malformed catalog JSON", () => {
    withCatalogProject((rootDir) => {
      writeFileSync(join(rootDir, "locales", "en.json"), "{not json");
      expect(() => checkI18n(rootDir)).toThrow("语言目录不是合法 JSON: locales/en.json");
    });
  });

  test("rejects an untranslated key in a non-source catalog", () => {
    withCatalogProject((rootDir) => {
      const file = join(rootDir, "locales", "zh-Hans.json");
      const catalog = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      delete catalog.shellQuitApp;
      writeFileSync(file, JSON.stringify(catalog));
      expect(() => checkI18n(rootDir)).toThrow("输出包含警告");
    });
  });

  test("enforces model-id, generic CTA, crash jargon, and internal jargon rules while allowing domain terms", () => {
    const violations = inspectCatalogSemantics(
      {
        uiModelHint: "Switch to MiniMax or 可灵 or GPT-4o",
        uiGptImageVariant: "Try gpt-image-1",
        uiGptNumericVariant: "Try gpt-5",
        uiBareImageModel: "Use image-01",
        uiBareSpeechModel: "Use speech-02-hd or speech-2.8-turbo",
        uiBareVideoModel: "Use video-01",
        uiBareMusicModel: "Use music-01 or music-3.0",
        uiActionZh: "开始处理",
        uiActionEn: "Start Processing",
        uiCrashCode: "SQLITE_BUSY while unmarshal goroutine",
        uiGoPanic: "panic: runtime error: index out of range",
        uiGoFatal: "fatal error: all goroutines are asleep",
        uiJsReferenceError: "ReferenceError: foo is not defined",
        uiJsTypeError: "TypeError: cannot read properties of undefined",
        uiJsSyntaxError: "SyntaxError: unexpected token",
        uiJsRangeError: "RangeError: maximum call stack size exceeded",
        uiSegfault: "segmentation fault with stack trace",
        uiTimestampFmt: "Use mm:ss.SSS format",
        errRetryModelBindingChanged: "该模型的协议绑定已变更",
        providersCrashLeak: "nil pointer dereference",
        "@metadataOnly": "MiniMax nil pointer Start Processing",
      },
      "locales/zh-Hans.json",
      "zh-Hans",
    );
    expect(violations.errors).toEqual([
      expect.stringContaining("[no-model-id-in-ui-copy]"),
      expect.stringContaining("[no-model-id-in-ui-copy]"),
      expect.stringContaining("[no-model-id-in-ui-copy]"),
      expect.stringContaining("[no-model-id-in-ui-copy]"),
      expect.stringContaining("[no-model-id-in-ui-copy]"),
      expect.stringContaining("[no-model-id-in-ui-copy]"),
      expect.stringContaining("[no-model-id-in-ui-copy]"),
      expect.stringContaining("[no-generic-cta]"),
      expect.stringContaining("[no-generic-cta]"),
      expect.stringContaining("[no-crash-jargon-leak]"),
      expect.stringContaining("[no-crash-jargon-leak]"),
      expect.stringContaining("[no-crash-jargon-leak]"),
      expect.stringContaining("[no-crash-jargon-leak]"),
      expect.stringContaining("[no-crash-jargon-leak]"),
      expect.stringContaining("[no-crash-jargon-leak]"),
      expect.stringContaining("[no-crash-jargon-leak]"),
      expect.stringContaining("[no-crash-jargon-leak]"),
      expect.stringContaining("[no-crash-jargon-leak]"),
      expect.stringContaining("[no-internal-jargon-leak]"),
      expect.stringContaining("[no-crash-jargon-leak]"),
    ]);

    const allowed = inspectCatalogSemantics(
      {
        taskErrMinimaxMissing: "未配置 MiniMax 服务地址",
        taskErrBareModel: "image-01 and speech-02-hd unavailable",
        providerGeminiHint: "Gemini API key",
        providersModelBindingModeProtocol: "按协议绑定",
        viewerTechnicalFormats: "Supports RGBA, SAR, FFmpeg, PNG, MP4, and JSON",
        errRetryModelBindingChanged: "该模型的配置已变更，请重新发起生成",
      },
      "locales/zh-Hans.json",
      "zh-Hans",
    );
    expect(allowed.errors).toEqual([]);
    expect(allowed.warnings).toEqual([]);
  });

  test("reports teaching-fluff as non-blocking warnings", () => {
    const result = inspectCatalogSemantics(
      {
        promptHint: "输入提示词以开始处理，按 Shift+Enter 换行",
        tip: "温馨提示：请检查网络",
      },
      "locales/zh-Hans.json",
      "zh-Hans",
    );
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toContain("[warn:teaching-fluff]");
    expect(result.warnings[1]).toContain("[warn:teaching-fluff]");

    const collected: string[] = [];
    withCatalogProject((rootDir) => {
      const file = join(rootDir, "locales", "zh-Hans.json");
      const catalog = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      catalog.shellQuitApp = "温馨提示：退出应用";
      writeFileSync(file, JSON.stringify(catalog));
      checkI18n(rootDir, { warn: (line) => collected.push(line) });
    });
    expect(collected).toEqual([expect.stringContaining("[warn:teaching-fluff]")]);
  });
});
