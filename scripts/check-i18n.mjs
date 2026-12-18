import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_LOCALES = ["en", "zh-Hans"];
const BANNED_GLOSSARY_TERMS = [
  "服务商",
  "配置浮舱",
  "配置舱",
  "悬浮编辑舱",
  "官方预设",
  "原厂预设",
  "内置渠道",
  "模型源",
  "废弃版本",
];
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MYGO_BINARY = path.join(
  PROJECT_ROOT,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "mygo.cmd" : "mygo",
);
const WARNING_PATTERN = /\bwarning:/i;

function validateCatalogFiles(rootDir) {
  const localesDir = path.join(rootDir, "locales");
  for (const tag of REQUIRED_LOCALES) {
    const file = path.join(localesDir, `${tag}.json`);
    if (!fs.existsSync(file)) {
      throw new Error(`[check:i18n] 缺少必需语言目录: locales/${tag}.json`);
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`[check:i18n] 语言目录不是合法 JSON: locales/${tag}.json (${message})`);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`[check:i18n] 语言目录顶层必须是 JSON 对象: locales/${tag}.json`);
    }
    if (tag === "zh-Hans") {
      validateGlossaryTerms(parsed, `locales/${tag}.json`);
    }
  }
}

function validateGlossaryTerms(catalog, filePath) {
  const violations = [];
  for (const [key, entry] of Object.entries(catalog)) {
    let text = "";
    if (typeof entry === "string") {
      text = entry;
    } else if (entry && typeof entry === "object" && typeof entry.message === "string") {
      text = entry.message;
    }
    if (!text) continue;
    for (const term of BANNED_GLOSSARY_TERMS) {
      if (text.includes(term)) {
        violations.push(`${filePath} [${key}] 含 GLOSSARY 禁用词 "${term}"`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(`[check:i18n] 发现禁用术语:\n${violations.join("\n")}`);
  }
}

function runMygoCheck(rootDir) {
  const result = spawnSync(MYGO_BINARY, ["i18n", "check"], {
    cwd: rootDir,
    encoding: "utf8",
    env: process.env,
    shell: process.platform === "win32",
  });
  if (result.error) {
    throw new Error(`[check:i18n] 无法执行 mygo i18n check: ${result.error.message}`);
  }
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(
      `[check:i18n] mygo i18n check 失败 (exit ${result.status}):\n${output.trim()}`,
    );
  }
  if (WARNING_PATTERN.test(output)) {
    throw new Error(`[check:i18n] mygo i18n check 输出包含警告:\n${output.trim()}`);
  }
  return output.trim();
}

export function checkI18n(rootDir = process.cwd()) {
  validateCatalogFiles(rootDir);
  return runMygoCheck(rootDir);
}

if (import.meta.main) {
  try {
    process.stdout.write(`${checkI18n(process.cwd())}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
