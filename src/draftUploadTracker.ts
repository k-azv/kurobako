import type { NodeDraft } from "./mygo";

/**
 * 管理单个节点草稿在途上传的配额预留与已提交但未落盘独立素材的清理所有权
 */
export class DraftUploadTracker {
  private readonly inFlight = new Map<string, { kind: string }>();
  private readonly pending = new Map<string, number>();
  private nextToken = 0;
  private readonly nodeID: string;
  private readonly deleteAsset: (assetID: string) => Promise<void>;

  constructor(nodeID: string, deleteAsset: (assetID: string) => Promise<void>) {
    this.nodeID = nodeID;
    this.deleteAsset = deleteAsset;
  }

  begin(kind: string): string {
    const token = `${this.nodeID}:upload:${++this.nextToken}`;
    this.inFlight.set(token, { kind });
    return token;
  }

  cancel(token: string): boolean {
    return this.inFlight.delete(token);
  }

  completeInFlight(token: string): void {
    this.inFlight.delete(token);
  }

  trackPending(assetID: string): void {
    this.pending.set(assetID, (this.pending.get(assetID) ?? 0) + 1);
  }

  reservedKinds(excludeToken?: string): Record<string, number> {
    const reserved: Record<string, number> = {};
    for (const [token, { kind }] of this.inFlight) {
      if (token === excludeToken) continue;
      reserved[kind] = (reserved[kind] ?? 0) + 1;
    }
    return reserved;
  }

  releaseConfirmed(draft: NodeDraft): void {
    for (const slot of draft.references) {
      if (slot.kind !== "independent_asset" || !slot.asset_id) continue;
      const count = this.pending.get(slot.asset_id) ?? 0;
      if (count <= 1) this.pending.delete(slot.asset_id);
      else this.pending.set(slot.asset_id, count - 1);
    }
  }

  async cleanupUnretained(keep: NodeDraft | undefined): Promise<void> {
    const retained = new Set(
      (keep?.references ?? [])
        .filter((slot) => slot.kind === "independent_asset")
        .map((slot) => slot.asset_id),
    );
    const removable = [...this.pending.keys()].filter((assetID) => !retained.has(assetID));
    this.pending.clear();
    await Promise.all(removable.map((assetID) => this.deleteAsset(assetID).catch(() => {})));
  }
}
