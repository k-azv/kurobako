import type { NodeDraft } from "@/mygo";

interface InFlightUpload {
  kind: string;
  epoch: number;
  active: boolean;
}

/** active 仅表示占用新草稿配额；退役时置 false 并保留 epoch，供在途旧上传识别过期并清理素材 */
export class DraftUploadTracker {
  private readonly inFlight = new Map<string, InFlightUpload>();
  private readonly pending = new Map<string, number>();
  private nextToken = 0;
  private readonly nodeID: string;
  private readonly deleteAsset: (assetID: string) => Promise<void>;

  constructor(nodeID: string, deleteAsset: (assetID: string) => Promise<void>) {
    this.nodeID = nodeID;
    this.deleteAsset = deleteAsset;
  }

  begin(kind: string, epoch = 0): string {
    const token = `${this.nodeID}:upload:${++this.nextToken}`;
    this.inFlight.set(token, { kind, epoch, active: true });
    return token;
  }

  epochOf(token: string): number | undefined {
    return this.inFlight.get(token)?.epoch;
  }

  cancel(token: string): boolean {
    return this.removeInFlight(token);
  }

  completeInFlight(token: string): boolean {
    return this.removeInFlight(token);
  }

  retireInFlight(): void {
    for (const entry of this.inFlight.values()) {
      entry.active = false;
    }
  }

  clearAllInFlight(): void {
    this.inFlight.clear();
  }

  trackPending(assetID: string): void {
    this.pending.set(assetID, (this.pending.get(assetID) ?? 0) + 1);
  }

  reservedKinds(excludeToken?: string): Record<string, number> {
    const reserved: Record<string, number> = {};
    for (const [token, entry] of this.inFlight) {
      if (!entry.active || token === excludeToken) continue;
      reserved[entry.kind] = (reserved[entry.kind] ?? 0) + 1;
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

  private removeInFlight(token: string): boolean {
    const entry = this.inFlight.get(token);
    if (!entry) return false;
    this.inFlight.delete(token);
    return entry.active;
  }
}
