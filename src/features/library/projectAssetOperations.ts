export type ProjectAssetOperation = "add" | "delete";
export type ProjectAssetOperationSnapshot = Readonly<Record<string, ProjectAssetOperation>>;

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
  private readonly listeners = new Set<() => void>();
  private snapshot: ProjectAssetOperationSnapshot = Object.freeze({});

  begin(assetID: string, operation: ProjectAssetOperation): (() => void) | null {
    if (this.operations.has(assetID)) return null;
    const token = ++this.nextToken;
    this.operations.set(assetID, { operation, token });
    this.publish();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.operations.get(assetID)?.token === token) {
        this.operations.delete(assetID);
        this.publish();
      }
    };
  }

  operationFor(assetID: string): ProjectAssetOperation | null {
    return this.operations.get(assetID)?.operation ?? null;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): ProjectAssetOperationSnapshot => this.snapshot;

  clear(): void {
    if (this.operations.size === 0) return;
    this.operations.clear();
    this.publish();
  }

  private publish(): void {
    this.snapshot = Object.freeze(
      Object.fromEntries(
        Array.from(this.operations, ([assetID, entry]) => [assetID, entry.operation]),
      ),
    );
    for (const listener of this.listeners) listener();
  }
}
