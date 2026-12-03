import type { ReactElement } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Crosshair } from "@/components/ui/icons";
import { NodeThumbnail } from "@/components/NodeThumbnail";
import type {
  CanvasNodeProjection,
  CanvasNodeProjectionMap,
} from "@/features/canvas/canvasNodeProjection";
import { roleLabel } from "@/features/media/mediaAssets";
import { nodeKindTaskTitle } from "@/lib/taskState";
import type { AssetUsage } from "@/mygo";
import type { UsageReport } from "./libraryTypes";

export interface AssetUsageDialogProps {
  usage: UsageReport | null;
  nodeProjection: CanvasNodeProjectionMap;
  onLocateNode: (nodeID: string) => void;
  error: string;
  deleting: string;
  onClose: () => void;
  onConfirmDetach: () => void;
}

export interface UsageOutputGroup {
  outputAssetID: string;
  outputName: string;
  entries: AssetUsage[];
}

/** Two-tier asset usage warning / detach confirmation dialog */
export function AssetUsageDialog({
  usage,
  nodeProjection,
  onLocateNode,
  error,
  deleting,
  onClose,
  onConfirmDetach,
}: AssetUsageDialogProps): ReactElement {
  const isTier2 = usage?.tier === 2;
  return (
    <Dialog open={Boolean(usage)} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="asset-usage-dialog"
        data-testid="asset-usage-dialog"
        data-tier={isTier2 ? "2" : undefined}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <DialogTitle>{isTier2 ? "删除将解除历史生成参考" : "无法删除正在使用的素材"}</DialogTitle>
        <DialogDescription>
          {isTier2
            ? `${usage.asset.name || usage.asset.id} 仍被以下成果的历史生成记录引用。确认后仅解除历史参考关联并删除素材，成果与配方保留`
            : `${usage?.asset.name || usage?.asset.id} 仍被以下位置直接引用，必须先解除这些引用`}
        </DialogDescription>
        {isTier2 && usage.scopeExpanded ? (
          <p className="asset-usage-expanded" role="status">
            删除影响范围已变化，请核对最新成果清单后再次确认
          </p>
        ) : null}
        <div className="asset-usage-list">
          {isTier2
            ? usageOutputGroups(usage.usages).map((group) => (
                <div
                  key={group.outputAssetID}
                  className="asset-usage-item"
                  data-testid={`asset-usage-output-${group.outputAssetID}`}
                >
                  <strong>{group.outputName || group.outputAssetID}</strong>
                  <span>
                    {group.entries.map((entry) => metadataSlotLabel(entry.location)).join(" · ")}
                  </span>
                </div>
              ))
            : renderUsageReferences(usage?.usages ?? [], nodeProjection, onLocateNode)}
        </div>
        {error ? (
          <p id="asset-usage-error" className="library-form-error asset-usage-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="asset-usage-actions">
          {isTier2 ? (
            <button
              className="is-secondary"
              type="button"
              data-testid="cancel-detach-delete"
              disabled={deleting === usage.asset.id}
              onClick={onClose}
            >
              取消
            </button>
          ) : null}
          <button
            type="button"
            data-testid={isTier2 ? "confirm-detach-delete" : undefined}
            disabled={isTier2 && deleting === usage.asset.id}
            aria-describedby={error ? "asset-usage-error" : undefined}
            onClick={() => (isTier2 ? onConfirmDetach() : onClose())}
          >
            {isTier2 ? "解除历史参考关联并彻底删除" : "知道了"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function renderUsageReferences(
  usages: AssetUsage[],
  nodeProjection: CanvasNodeProjectionMap,
  onLocateNode: (nodeID: string) => void,
): ReactElement[] {
  return usages.map((entry) => {
    const nodeID = entry.node_id;
    const node = nodeID ? nodeProjection.get(nodeID) : undefined;
    const testID = `asset-usage-${nodeID || entry.kind}`;
    const content = (
      <>
        {node ? (
          <NodeThumbnail className="asset-usage-thumbnail" kind={node.kind} media={node.media} />
        ) : null}
        <span className="asset-usage-copy">
          <strong>{usageNodeLabel(entry, node)}</strong>
          <span>{usageDetail(entry, node)}</span>
        </span>
        {node ? (
          <span className="asset-usage-locate-icon" title="定位到画布节点" aria-hidden="true">
            <Crosshair size={14} />
          </span>
        ) : null}
      </>
    );
    return node && nodeID ? (
      <button
        key={`${nodeID}-${entry.location}`}
        className="asset-usage-item asset-usage-item--locatable"
        data-testid={testID}
        data-locatable="true"
        type="button"
        title="定位到画布节点"
        aria-label={`定位到${usageNodeLabel(entry, node)}`}
        onClick={() => {
          if (nodeProjection.has(nodeID)) onLocateNode(nodeID);
        }}
      >
        {content}
      </button>
    ) : (
      <div
        key={`${nodeID || entry.kind}-${entry.location}`}
        className="asset-usage-item asset-usage-item--missing"
        data-testid={testID}
        data-locatable="false"
      >
        {content}
      </div>
    );
  });
}

/** Returns sorted unique output asset IDs referenced in usages */
export function uniqueOutputIDs(usages: AssetUsage[]): string[] {
  return Array.from(new Set(usages.map((usage) => usage.output_asset_id).filter(Boolean))).sort();
}

/** Groups tier-2 metadata usages by output asset ID */
export function usageOutputGroups(usages: AssetUsage[]): UsageOutputGroup[] {
  const groups = new Map<string, UsageOutputGroup>();
  for (const usage of usages) {
    const existing = groups.get(usage.output_asset_id);
    if (existing) {
      existing.entries.push(usage);
      continue;
    }
    groups.set(usage.output_asset_id, {
      outputAssetID: usage.output_asset_id,
      outputName: usage.output_name,
      entries: [usage],
    });
  }
  return Array.from(groups.values()).sort((left, right) =>
    (left.outputName || left.outputAssetID).localeCompare(right.outputName || right.outputAssetID),
  );
}

/** Formats a metadata slot location string into a human-readable slot label */
export function metadataSlotLabel(location: string): string {
  const match = /^metadata_input:(\d+):(.*)$/.exec(location);
  if (!match) return "历史生成参考";
  return `槽位 ${Number(match[1]) + 1} · ${roleLabel(match[2] || "reference")}`;
}

/** Maps an asset usage kind code to its Chinese display label */
export function usageKindLabel(kind: string): string {
  switch (kind) {
    case "node_content":
      return "当前节点内容";
    case "node_draft":
      return "节点草稿参考素材";
    case "generation_task_input":
      return "生成任务输入";
    case "generation_version_output":
      return "生成版本成果";
    default:
      return "素材引用";
  }
}

/** Formats the heading label for a tier-1 asset usage entry */
export function usageNodeLabel(entry: AssetUsage, node?: CanvasNodeProjection): string {
  if (node) {
    return node.name.trim() || nodeKindTaskTitle(node.kind);
  }
  if (entry.node_id) return `节点 ${entry.node_id}`;
  return usageKindLabel(entry.kind);
}

/** Formats the detail description for a tier-1 asset usage entry */
export function usageDetail(entry: AssetUsage, node?: CanvasNodeProjection): string {
  const label = usageKindLabel(entry.kind);
  if (node) return `${label} · ${nodeKindTaskTitle(node.kind)}`;
  if (entry.node_id) return `${label} · 该节点已不在当前画布`;
  return label;
}
