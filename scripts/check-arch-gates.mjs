import fs from "node:fs";
import path from "node:path";

// 架构门禁基线：barrelFiles / mygoImports / resourceChangedSubscriptions 已清零；跨 feature 依赖基线只允许缩小，严禁追加新条目
const LEGACY_BASELINE = {
  barrelFiles: [],
  crossFeatureImports: [
    "src/features/canvas/Canvas.tsx -> configuration",
    "src/features/canvas/Canvas.tsx -> media",
    "src/features/canvas/canvasAssetActions.ts -> configuration",
    "src/features/canvas/canvasAssetActions.ts -> library",
    "src/features/canvas/canvasAssetActions.ts -> media",
    "src/features/canvas/canvasSurface.tsx -> configuration",
    "src/features/canvas/canvasSurface.tsx -> library",
    "src/features/canvas/canvasSurface.tsx -> media",
    "src/features/canvas/contexts.ts -> configuration",
    "src/features/canvas/draftOverwritePreview.ts -> configuration",
    "src/features/canvas/nodes/AudioNode.tsx -> media",
    "src/features/canvas/nodes/VersionSwitchDialog.tsx -> configuration",
    "src/features/canvas/nodes/VideoNode.tsx -> media",
    "src/features/canvas/nodes/versionSelectorViews.tsx -> media",
    "src/features/canvas/projectAssetPlacement.ts -> media",
    "src/features/canvas/usePlaybackLifecycle.ts -> media",
    "src/features/configuration/NodeConfiguration.tsx -> canvas",
    "src/features/configuration/ReferencePickerPanel.tsx -> media",
    "src/features/configuration/configurationPanelView.tsx -> canvas",
    "src/features/configuration/configurationPanelView.tsx -> media",
    "src/features/configuration/configurationPanelView.tsx -> providers",
    "src/features/configuration/configurationReferences.tsx -> media",
    "src/features/library/AssetUsageDialog.tsx -> canvas",
    "src/features/library/AssetUsageDialog.tsx -> media",
    "src/features/library/LibraryCards.tsx -> media",
    "src/features/library/LibraryModal.tsx -> canvas",
    "src/features/library/SavePromptDialog.tsx -> media",
    "src/features/library/libraryTypes.ts -> media",
    "src/features/media/MediaViewer.tsx -> canvas",
    "src/features/media/MediaViewer.tsx -> configuration",
    "src/features/media/mediaViewerMetadata.tsx -> canvas",
    "src/features/projects/ProjectHome.tsx -> workspace",
    "src/features/projects/projectHomeToolbar.tsx -> providers",
    "src/features/workspace/TaskListPopover.tsx -> canvas",
    "src/features/workspace/Workspace.tsx -> canvas",
    "src/features/workspace/Workspace.tsx -> media",
    "src/features/workspace/Workspace.tsx -> providers",
  ],
  mygoImports: [],
  resourceChangedSubscriptions: [],
};

function walkTypeScriptFiles(dir, output = []) {
  if (!fs.existsSync(dir)) return output;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const relativePath = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTypeScriptFiles(relativePath, output);
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      output.push(relativePath);
    }
  }
  return output;
}

// 逐字符剥离注释同时保留字符串字面量，避免把字符串内的 URL 或注释字面量误判为代码
function stripComments(source) {
  let result = "";
  let index = 0;
  let quote = "";
  while (index < source.length) {
    const ch = source[index];
    const next = source[index + 1];
    if (quote) {
      result += ch;
      if (ch === "\\" && index + 1 < source.length) {
        result += next;
        index += 2;
        continue;
      }
      if (ch === quote) quote = "";
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      result += ch;
      index += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        index += 1;
      }
      index += 2;
      continue;
    }
    result += ch;
    index += 1;
  }
  return result;
}

function collectImportSpecifiers(code) {
  const specifiers = [];
  for (const match of code.matchAll(
    /(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s*["']([^"']+)["']/g,
  )) {
    specifiers.push(match[1]);
  }
  for (const match of code.matchAll(/(?:^|[;\n])\s*import\s*["']([^"']+)["']/g)) {
    specifiers.push(match[1]);
  }
  for (const match of code.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

function resolveFeatureTarget(file, specifier) {
  if (specifier.startsWith("@/features/")) {
    return specifier.slice("@/features/".length).split("/")[0] ?? null;
  }
  if (specifier.startsWith(".")) {
    const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
    const match = normalized.match(/^src\/features\/([^/]+)(?:\/|$)/);
    return match?.[1] ?? null;
  }
  return null;
}

function isMygoSpecifier(file, specifier) {
  if (specifier === "@/mygo" || specifier === "@/mygo.ts") return true;
  if (!specifier.startsWith(".")) return false;
  const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
  return normalized === "src/mygo" || normalized === "src/mygo.ts";
}

function diffAgainstBaseline(ruleLabel, observedSet, baselineList, failures) {
  const baselineSet = new Set(baselineList);
  for (const item of Array.from(observedSet).sort()) {
    if (!baselineSet.has(item)) {
      failures.push(`[${ruleLabel}] 新增架构违规: ${item}`);
    }
  }
  for (const item of baselineList) {
    if (!observedSet.has(item)) {
      failures.push(`[${ruleLabel}] 基线条目已消除，请从 scripts/check-arch-gates.mjs 删除: ${item}`);
    }
  }
}

const sourceFiles = walkTypeScriptFiles("src").sort();
const observedBarrel = new Set();
const observedCrossFeature = new Set();
const observedMygoImports = new Set();
const observedResourceChanged = new Set();

for (const file of sourceFiles) {
  if (/\/index\.tsx?$/.test(file)) {
    observedBarrel.add(file);
  }

  const cleanCode = stripComments(fs.readFileSync(file, "utf8"));
  const specifiers = collectImportSpecifiers(cleanCode);

  const featureMatch = file.match(/^src\/features\/([^/]+)\//);
  if (featureMatch) {
    const selfFeature = featureMatch[1];
    for (const specifier of specifiers) {
      const targetFeature = resolveFeatureTarget(file, specifier);
      if (targetFeature && targetFeature !== selfFeature) {
        observedCrossFeature.add(`${file} -> ${targetFeature}`);
      }
    }
  }

  if (file !== "src/mygo.ts" && !file.startsWith("src/api/")) {
    if (specifiers.some((specifier) => isMygoSpecifier(file, specifier))) {
      observedMygoImports.add(file);
    }
  }

  if (
    file !== "src/mygo.ts" &&
    !file.startsWith("src/api/") &&
    file !== "src/features/canvas/canvasStore.ts" &&
    /\bresourceChanged\b/.test(cleanCode)
  ) {
    observedResourceChanged.add(file);
  }
}

const failures = [];
diffAgainstBaseline(
  "no-barrel",
  observedBarrel,
  LEGACY_BASELINE.barrelFiles,
  failures,
);
diffAgainstBaseline(
  "no-cross-feature-import",
  observedCrossFeature,
  LEGACY_BASELINE.crossFeatureImports,
  failures,
);
diffAgainstBaseline(
  "mygo-only-in-api",
  observedMygoImports,
  LEGACY_BASELINE.mygoImports,
  failures,
);
diffAgainstBaseline(
  "resource-changed-restricted",
  observedResourceChanged,
  LEGACY_BASELINE.resourceChangedSubscriptions,
  failures,
);

if (failures.length > 0) {
  process.stderr.write(`${failures.join("\n")}\n`);
  process.exit(1);
}
