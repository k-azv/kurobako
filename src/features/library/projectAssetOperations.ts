export type ProjectAssetOperation = "add" | "delete";

type OperationEntry = {
  operation: ProjectAssetOperation;
  token: number;
};

/**
 * Serializes add and delete commits for one project asset while leaving different assets
 * independent. Releases are token-bound so an operation from a previous library session
 * cannot clear a newer operation for the same asset.
 */
export class ProjectAssetOperationGate {
  private nextToken = 0;
  private readonly operations = new Map<string, OperationEntry>();

  begin(assetID: string, operation: ProjectAssetOperation): (() => void) | null {
    if (this.operations.has(assetID)) return null;
    const token = ++this.nextToken;
    this.operations.set(assetID, { operation, token });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.operations.get(assetID)?.token === token) {
        this.operations.delete(assetID);
      }
    };
  }

  operationFor(assetID: string): ProjectAssetOperation | null {
    return this.operations.get(assetID)?.operation ?? null;
  }

  clear(): void {
    this.operations.clear();
  }
}
