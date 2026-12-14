import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { checkI18n } = require("../scripts/check-i18n.mjs") as {
  checkI18n: (rootDir?: string) => string;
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
});
