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
const MODEL_ID_EXEMPT_KEY_PATTERN = /^(?:taskErr|provider)/;
const MODEL_ID_IN_UI_COPY_PATTERN =
  /\b(?:MiniMax|Kling|Veo|Sora|Seedance|Hailuo|Wan2|Flux|Runway|Luma|Vidu|Midjourney|Claude|Gemini)\b|\bGPT-[a-z0-9-]+\b|\b(?:image|speech|video|music)-(?:0\d|\d+\.\d+)(?:-[a-z0-9]+)*\b|(?:可灵|豆包|海螺)/i;
const GENERIC_CTA_PATTERN =
  /^(?:开始处理|立即处理|执行操作|提交处理|运行任务|Start Processing|Process Now|Execute Operation|Submit Task|Run Task|Execute)$/i;
const CRASH_JARGON_PATTERN =
  /nil pointer|\bunmarshal\b|\bSQLITE_[A-Z_]+\b|\bgoroutine\b|\berrno\b|\bpanic:|\bfatal error:|\bruntime error:|\bindex out of range\b|\bsegmentation fault\b|\bstack trace\b|\b(?:ReferenceError|TypeError|SyntaxError|RangeError):|mm:ss\.SSS|HH:mm:ss\.ff|\bframe buffer\b/i;
const PROTOCOL_BINDING_PATTERN = /协议绑定/;
const PROTOCOL_BINDING_EXEMPT_KEY_PATTERN = /^providers/;
const TEACHING_FLUFF_PATTERN = /以开始处理|按 Enter 换行|按 Shift\+Enter|温馨提示：/i;

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function resolveMygoBinary(rootDir) {
  const candidates =
    process.platform === "win32" ? ["mygo.exe", "mygo.cmd", "mygo"] : ["mygo"];
  for (const baseDir of [rootDir, PROJECT_ROOT]) {
    const binDir = path.join(baseDir, "node_modules", ".bin");
    for (const name of candidates) {
      const fullPath = path.join(binDir, name);
      if (fs.existsSync(fullPath)) return fullPath;
    }
  }
  return path.join(PROJECT_ROOT, "node_modules", ".bin", candidates[0]);
}
const WARNING_PATTERN = /\bwarning:/i;

function readCatalogMessage(entry) {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && typeof entry.message === "string") {
    return entry.message;
  }
  return "";
}

export function inspectCatalogSemantics(catalog, filePath, localeTag = "") {
  const errors = [];
  const warnings = [];
  const checkGlossary = localeTag === "zh-Hans" || filePath.endsWith("zh-Hans.json");

  for (const [key, entry] of Object.entries(catalog)) {
    if (key.startsWith("@")) continue;
    const text = readCatalogMessage(entry);
    if (!text) continue;

    if (checkGlossary) {
      for (const term of BANNED_GLOSSARY_TERMS) {
        if (text.includes(term)) {
          errors.push(`${filePath} [${key}] 含 GLOSSARY 禁用词 "${term}"`);
        }
      }
    }

    if (!MODEL_ID_EXEMPT_KEY_PATTERN.test(key)) {
      const modelMatch = MODEL_ID_IN_UI_COPY_PATTERN.exec(text);
      if (modelMatch) {
        errors.push(
          `[no-model-id-in-ui-copy] ${filePath} [${key}] 禁止在 UI 文案中硬编码厂商/模型名 "${modelMatch[0]}"`,
        );
      }
    }

    if (GENERIC_CTA_PATTERN.test(text.trim())) {
      errors.push(
        `[no-generic-cta] ${filePath} [${key}] 禁止使用空洞泛化动作词 "${text.trim()}"`,
      );
    }

    const jargonMatch = CRASH_JARGON_PATTERN.exec(text);
    if (jargonMatch) {
      errors.push(
        `[no-crash-jargon-leak] ${filePath} [${key}] 禁止暴露底层代码/崩溃/格式黑话 "${jargonMatch[0]}"`,
      );
    }

    if (
      !PROTOCOL_BINDING_EXEMPT_KEY_PATTERN.test(key) &&
      PROTOCOL_BINDING_PATTERN.test(text)
    ) {
      errors.push(
        `[no-internal-jargon-leak] ${filePath} [${key}] 禁止在非供应商配置文案中暴露内部术语 "协议绑定"`,
      );
    }

    const fluffMatch = TEACHING_FLUFF_PATTERN.exec(text);
    if (fluffMatch) {
      warnings.push(
        `[warn:teaching-fluff] ${filePath} [${key}] 含教学式冗余提示 "${fluffMatch[0]}"`,
      );
    }
  }

  return { errors, warnings };
}

function validateCatalogFiles(rootDir) {
  const localesDir = path.join(rootDir, "locales");
  const allErrors = [];
  const allWarnings = [];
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
    const { errors, warnings } = inspectCatalogSemantics(parsed, `locales/${tag}.json`, tag);
    allErrors.push(...errors);
    allWarnings.push(...warnings);
  }
  if (allErrors.length > 0) {
    throw new Error(`[check:i18n] 文案语义校验失败:\n${allErrors.join("\n")}`);
  }
  return allWarnings;
}

function runMygoCheck(rootDir) {
  const mygoBinary = resolveMygoBinary(rootDir);
  const result = spawnSync(mygoBinary, ["i18n", "check"], {
    cwd: rootDir,
    encoding: "utf8",
    env: process.env,
    shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(mygoBinary),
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

export function checkI18n(
  rootDir = process.cwd(),
  options = { warn: (line) => process.stderr.write(`${line}\n`) },
) {
  const warnings = validateCatalogFiles(rootDir);
  if (typeof options.warn === "function") {
    for (const warning of warnings) {
      options.warn(warning);
    }
  }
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
