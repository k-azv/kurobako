import { useCallback, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { Assets, Projects, type Asset, type CanvasNode, type DeleteAssetResult } from "@/mygo";
import { translateLibraryError } from "@/lib/errorMessages";
import { uniqueOutputIDs } from "./AssetUsageDialog";
import type { UsageReport } from "./libraryTypes";

export function useAssetUsageReport(): {
  usage: UsageReport | null;
  usageRef: RefObject<UsageReport | null>;
  usageError: string;
  setUsage: (report: UsageReport | null) => void;
  setUsageError: (error: string) => void;
  closeUsage: () => void;
} {
  const [usage, renderUsage] = useState<UsageReport | null>(null);
  const [usageError, setUsageError] = useState("");
  const usageRef = useRef<UsageReport | null>(null);
  // 在 React 更新界面前，异步删除结果也必须能识别已关闭或替换的报告
  const setUsage = useCallback((report: UsageReport | null) => {
    usageRef.current = report;
    setUsageError("");
    renderUsage(report);
  }, []);
  const closeUsage = useCallback(() => setUsage(null), [setUsage]);
  return { usage, usageRef, usageError, setUsage, setUsageError, closeUsage };
}

interface CreateLibraryAssetUsageActionsOptions {
  projectID: string;
  responseVersion: RefObject<number>;
  openRef: RefObject<boolean>;
  usageRef: RefObject<UsageReport | null>;
  setUsage: (report: UsageReport | null) => void;
  setUsageError: (error: string) => void;
  beginProjectAssetOperation: (assetID: string, operation: "add" | "delete") => (() => void) | null;
  setError: Dispatch<SetStateAction<string>>;
  refreshAssets: () => Promise<void>;
  closeUsage: () => void;
}

export function createLibraryAssetUsageActions({
  projectID,
  responseVersion,
  openRef,
  usageRef,
  setUsage,
  setUsageError,
  beginProjectAssetOperation,
  setError,
  refreshAssets,
  closeUsage,
}: CreateLibraryAssetUsageActionsOptions): {
  requestDeleteAsset: (asset: Asset) => Promise<void>;
  confirmDetach: () => Promise<void>;
} {
  const showUsage = async (
    asset: Asset,
    { usages, blocked_tier: tier, scope_expanded: scopeExpanded }: DeleteAssetResult,
    version: number,
    originatingReport: UsageReport | null,
  ): Promise<void> => {
    if (tier !== 1 && tier !== 2) return;
    const byID = new Map<string, CanvasNode>();
    if (tier === 1 && usages.some((entry) => entry.node_id)) {
      const canvas = await Projects.getCanvas(projectID);
      for (const record of canvas.nodes) byID.set(record.node.id, record);
    }
    if (
      version !== responseVersion.current ||
      !openRef.current ||
      usageRef.current !== originatingReport
    ) {
      return;
    }
    const report: UsageReport = {
      asset,
      tier,
      scopeExpanded,
      expectedAffectedOutputIDs: uniqueOutputIDs(usages),
      usages: usages.map((entry) => ({ usage: entry, node: byID.get(entry.node_id) })),
    };
    setUsage(report);
  };

  const requestDeleteAsset = async (asset: Asset) => {
    const release = beginProjectAssetOperation(asset.id, "delete");
    if (!release) return;
    const version = responseVersion.current;
    try {
      const result = await Assets.deleteProjectAsset(asset.id, [], false);
      if (version !== responseVersion.current || !openRef.current) return;
      if (result.deleted) {
        setError("");
        await refreshAssets();
        return;
      }
      await showUsage(asset, result, version, null);
    } catch (cause) {
      if (version !== responseVersion.current || !openRef.current) return;
      setError(translateLibraryError(cause));
    } finally {
      release();
    }
  };

  const confirmDetach = async () => {
    const report = usageRef.current;
    if (!report || report.tier !== 2) return;
    const version = responseVersion.current;
    const asset = report.asset;
    // The request owns its lock even after Escape dismisses its confirmation. Only the
    // displayed report may consume the result to close or replace a dialog.
    const release = beginProjectAssetOperation(asset.id, "delete");
    if (!release) return;
    setUsageError("");
    try {
      const result = await Assets.deleteProjectAsset(
        asset.id,
        report.expectedAffectedOutputIDs,
        true,
      );
      if (version !== responseVersion.current || !openRef.current) return;
      if (result.deleted) {
        if (usageRef.current === report) {
          setError("");
          closeUsage();
        }
        await refreshAssets();
        return;
      }
      if (usageRef.current !== report) return;
      if (result.blocked_tier === 1 || result.blocked_tier === 2) {
        await showUsage(asset, result, version, report);
        if (result.scope_expanded) await refreshAssets();
      }
    } catch (cause) {
      if (version !== responseVersion.current || !openRef.current || usageRef.current !== report) {
        return;
      }
      setUsageError(translateLibraryError(cause));
    } finally {
      release();
    }
  };
  return { requestDeleteAsset, confirmDetach };
}
