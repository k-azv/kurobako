import fs from "node:fs";
import path from "node:path";

// Phase 1-2 迁移清理基线：只允许随着旧文件迁移或删除而缩小，严禁向此基线追加新条目
const LEGACY_BASELINE = {
  barrelFiles: [],
  crossFeatureImports: [
    "src/features/canvas/Canvas.tsx -> configuration",
    "src/features/canvas/Canvas.tsx -> media",
    "src/features/canvas/canvasAssetActions.ts -> configuration",
    "src/features/canvas/canvasAssetActions.ts -> library",
    "src/features/canvas/canvasAssetActions.ts -> media",
    "src/features/canvas/canvasGraphModel.ts -> configuration",
    "src/features/canvas/canvasGraphModel.ts -> media",
    "src/features/canvas/canvasInteractions.ts -> configuration",
    "src/features/canvas/canvasInteractions.ts -> media",
    "src/features/canvas/canvasNodeActions.ts -> library",
    "src/features/canvas/canvasNodeActions.ts -> media",
    "src/features/canvas/canvasNodeLayers.ts -> configuration",
    "src/features/canvas/canvasNodeLayers.ts -> media",
    "src/features/canvas/canvasOverlays.tsx -> configuration",
    "src/features/canvas/canvasOverlays.tsx -> library",
    "src/features/canvas/canvasPlaybackCoordinator.ts -> media",
    "src/features/canvas/canvasSurface.tsx -> configuration",
    "src/features/canvas/canvasSurface.tsx -> library",
    "src/features/canvas/canvasSurface.tsx -> media",
    "src/features/canvas/canvasVersionCoordinator.ts -> configuration",
    "src/features/canvas/canvasViewState.ts -> configuration",
    "src/features/canvas/canvasViewState.ts -> library",
    "src/features/canvas/canvasViewState.ts -> media",
    "src/features/canvas/canvasViewerProjection.ts -> media",
    "src/features/canvas/contexts.ts -> configuration",
    "src/features/canvas/draftOverwritePreview.ts -> configuration",
    "src/features/canvas/nodes/AudioNode.tsx -> media",
    "src/features/canvas/nodes/AudioVersionTrack.tsx -> media",
    "src/features/canvas/nodes/VersionDeleteDialog.tsx -> media",
    "src/features/canvas/nodes/VersionSwitchDialog.tsx -> configuration",
    "src/features/canvas/nodes/VideoNode.tsx -> media",
    "src/features/canvas/nodes/versionSelectorActions.tsx -> configuration",
    "src/features/canvas/nodes/versionSelectorViews.tsx -> media",
    "src/features/canvas/projectAssetPlacement.ts -> media",
    "src/features/canvas/useCanvasAnchor.ts -> configuration",
    "src/features/canvas/useCanvasVersionContext.ts -> configuration",
    "src/features/canvas/useCanvasVersionContext.ts -> media",
    "src/features/canvas/useDraftOverwriteUi.tsx -> configuration",
    "src/features/canvas/usePlaybackLifecycle.ts -> media",
    "src/features/configuration/DraftOverwriteDialog.tsx -> media",
    "src/features/configuration/NodeConfiguration.tsx -> canvas",
    "src/features/configuration/ReferencePickerPanel.tsx -> media",
    "src/features/configuration/SortableReferenceSlot.tsx -> media",
    "src/features/configuration/configurationFooter.tsx -> providers",
    "src/features/configuration/configurationPanelState.ts -> providers",
    "src/features/configuration/configurationPanelView.tsx -> canvas",
    "src/features/configuration/configurationPanelView.tsx -> media",
    "src/features/configuration/configurationPanelView.tsx -> providers",
    "src/features/configuration/configurationReferenceActions.ts -> media",
    "src/features/configuration/configurationReferences.tsx -> media",
    "src/features/configuration/configurationUploads.ts -> media",
    "src/features/configuration/referenceAdmission.ts -> media",
    "src/features/configuration/referencePickerChoices.tsx -> media",
    "src/features/library/AssetUsageDialog.tsx -> canvas",
    "src/features/library/AssetUsageDialog.tsx -> media",
    "src/features/library/LibraryCards.tsx -> media",
    "src/features/library/LibraryModal.tsx -> canvas",
    "src/features/library/LibraryPreviewDialogs.tsx -> media",
    "src/features/library/ProjectAssetCard.tsx -> media",
    "src/features/library/SavePromptDialog.tsx -> media",
    "src/features/library/libraryListingCards.tsx -> media",
    "src/features/library/libraryPanelActions.ts -> canvas",
    "src/features/library/libraryPanelData.ts -> media",
    "src/features/library/libraryPanelTypes.ts -> canvas",
    "src/features/library/libraryPanelView.tsx -> canvas",
    "src/features/library/libraryTypes.ts -> media",
    "src/features/library/savePromptAttachments.tsx -> media",
    "src/features/media/MediaViewer.tsx -> canvas",
    "src/features/media/MediaViewer.tsx -> configuration",
    "src/features/media/mediaViewerMetadata.tsx -> canvas",
    "src/features/projects/ProjectHome.tsx -> workspace",
    "src/features/projects/projectHomeToolbar.tsx -> providers",
    "src/features/workspace/TaskListPopover.tsx -> canvas",
    "src/features/workspace/Workspace.tsx -> canvas",
    "src/features/workspace/Workspace.tsx -> media",
    "src/features/workspace/Workspace.tsx -> providers",
    "src/features/workspace/useWorkspaceTasks.ts -> providers",
  ],
  mygoImports: [
    "src/components/NodeThumbnail.tsx",
    "src/components/tasks/TaskAbandonDialog.tsx",
    "src/components/tasks/TaskFeedback.tsx",
    "src/features/canvas/CanvasContextMenu.tsx",
    "src/features/canvas/canvasAssetActions.ts",
    "src/features/canvas/canvasFlowSurface.tsx",
    "src/features/canvas/canvasGraphModel.ts",
    "src/features/canvas/canvasInteractions.ts",
    "src/features/canvas/canvasNodeActions.ts",
    "src/features/canvas/canvasNodeLayers.ts",
    "src/features/canvas/canvasNodeProjection.ts",
    "src/features/canvas/canvasOverlays.tsx",
    "src/features/canvas/canvasPositionCoordinator.ts",
    "src/features/canvas/canvasSaveCoordinator.ts",
    "src/features/canvas/canvasSurface.tsx",
    "src/features/canvas/canvasSyncCoordinator.ts",
    "src/features/canvas/canvasUndoHistory.ts",
    "src/features/canvas/canvasVersionCoordinator.ts",
    "src/features/canvas/canvasViewState.ts",
    "src/features/canvas/canvasViewerProjection.ts",
    "src/features/canvas/contexts.ts",
    "src/features/canvas/draftOverwritePreview.ts",
    "src/features/canvas/nodes/AudioNode.tsx",
    "src/features/canvas/nodes/AudioVersionTrack.tsx",
    "src/features/canvas/nodes/CanvasFlowNode.tsx",
    "src/features/canvas/nodes/ImageNode.tsx",
    "src/features/canvas/nodes/NodeFrame.tsx",
    "src/features/canvas/nodes/TextNode.tsx",
    "src/features/canvas/nodes/VersionContextMenu.tsx",
    "src/features/canvas/nodes/VersionDeleteDialog.tsx",
    "src/features/canvas/nodes/VersionSelector.tsx",
    "src/features/canvas/nodes/VersionSwitchDialog.tsx",
    "src/features/canvas/nodes/VideoNode.tsx",
    "src/features/canvas/nodes/versionSelectorActions.tsx",
    "src/features/canvas/nodes/versionSelectorViews.tsx",
    "src/features/canvas/projectAssetPlacement.ts",
    "src/features/canvas/useCanvasNodeNaming.ts",
    "src/features/canvas/useCanvasVersionContext.ts",
    "src/features/canvas/usePlaybackLifecycle.ts",
    "src/features/configuration/ConfigurationControls.tsx",
    "src/features/configuration/ConfigurationTaskBar.tsx",
    "src/features/configuration/ConfigurationTextReferences.tsx",
    "src/features/configuration/LinkedReferenceBadge.tsx",
    "src/features/configuration/NodeConfiguration.tsx",
    "src/features/configuration/ReferencePickerPanel.tsx",
    "src/features/configuration/SortableReferenceSlot.tsx",
    "src/features/configuration/configurationDraftEditing.ts",
    "src/features/configuration/configurationFooter.tsx",
    "src/features/configuration/configurationModelActions.ts",
    "src/features/configuration/configurationOptions.tsx",
    "src/features/configuration/configurationPanelState.ts",
    "src/features/configuration/configurationPanelView.tsx",
    "src/features/configuration/configurationReferenceActions.ts",
    "src/features/configuration/configurationReferences.tsx",
    "src/features/configuration/configurationUploads.ts",
    "src/features/configuration/draftControllerTypes.ts",
    "src/features/configuration/draftControllerUndo.ts",
    "src/features/configuration/draftEditPlanner.ts",
    "src/features/configuration/draftHelpers.ts",
    "src/features/configuration/draftOverwrite.ts",
    "src/features/configuration/draftPersistence.ts",
    "src/features/configuration/draftReadiness.ts",
    "src/features/configuration/draftReferenceSlots.ts",
    "src/features/configuration/draftReferenceUploads.ts",
    "src/features/configuration/draftUndoHistory.ts",
    "src/features/configuration/draftUploadTracker.ts",
    "src/features/configuration/nodeDraftController.ts",
    "src/features/configuration/referenceAdmission.ts",
    "src/features/configuration/referenceChoices.ts",
    "src/features/configuration/referencePickerChoices.tsx",
    "src/features/library/AssetUsageDialog.tsx",
    "src/features/library/LibraryCards.tsx",
    "src/features/library/LibraryFolderControls.tsx",
    "src/features/library/LibraryModal.tsx",
    "src/features/library/LibraryPreviewDialogs.tsx",
    "src/features/library/LibraryTreeSidebar.tsx",
    "src/features/library/ProjectAssetCard.tsx",
    "src/features/library/SavePromptDialog.tsx",
    "src/features/library/SaveToLibraryDialog.tsx",
    "src/features/library/libraryAssetDeletion.ts",
    "src/features/library/libraryFolderActions.ts",
    "src/features/library/libraryListing.tsx",
    "src/features/library/libraryListingCards.tsx",
    "src/features/library/libraryPanelActions.ts",
    "src/features/library/libraryPanelData.ts",
    "src/features/library/libraryPanelDrag.ts",
    "src/features/library/libraryPanelKeyboard.tsx",
    "src/features/library/libraryPanelState.ts",
    "src/features/library/libraryPanelTypes.ts",
    "src/features/library/libraryPanelView.tsx",
    "src/features/library/libraryTree.ts",
    "src/features/library/libraryTypes.ts",
    "src/features/library/savePromptAttachments.tsx",
    "src/features/library/useLibraryDrag.ts",
    "src/features/media/MediaAssetVisual.tsx",
    "src/features/media/MediaViewer.tsx",
    "src/features/media/MediaViewerStage.tsx",
    "src/features/media/ViewerVersionNavigation.tsx",
    "src/features/media/mediaAssets.ts",
    "src/features/media/mediaOrigin.ts",
    "src/features/media/mediaViewerGenerationInfo.ts",
    "src/features/media/mediaViewerMetadata.tsx",
    "src/features/media/useMediaExport.ts",
    "src/features/projects/ProjectCardMenu.tsx",
    "src/features/projects/ProjectHome.tsx",
    "src/features/providers/ProviderManagerDialog.tsx",
    "src/features/providers/providerConnectionFields.tsx",
    "src/features/providers/providerForm.ts",
    "src/features/providers/providerModelFields.tsx",
    "src/features/providers/useProviderEditor.ts",
    "src/features/workspace/CanvasZoomControls.tsx",
    "src/features/workspace/TaskListPopover.tsx",
    "src/features/workspace/Workspace.tsx",
    "src/features/workspace/useWorkspaceSave.ts",
    "src/features/workspace/useWorkspaceTasks.ts",
    "src/features/workspace/workspaceSaveCoordinator.ts",
    "src/features/workspace/workspaceTaskCoordinator.ts",
    "src/lib/taskState.ts",
  ],
  resourceChangedSubscriptions: [
    "src/features/canvas/canvasNodeLayers.ts",
    "src/features/configuration/ReferencePickerPanel.tsx",
    "src/features/configuration/configurationDraftEditing.ts",
    "src/features/configuration/configurationOptions.tsx",
    "src/features/library/libraryPanelData.ts",
    "src/features/projects/ProjectHome.tsx",
    "src/features/providers/useProviderEditor.ts",
    "src/features/workspace/Workspace.tsx",
  ],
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
