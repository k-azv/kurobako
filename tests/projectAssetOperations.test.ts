import { describe, expect, test } from "bun:test";
import { ProjectAssetOperationGate } from "@/features/library/projectAssetOperations";

describe("ProjectAssetOperationGate", () => {
  test("allows only one add or delete operation for the same asset", () => {
    const gate = new ProjectAssetOperationGate();
    const releaseAdd = gate.begin("asset-a", "add");

    expect(releaseAdd).not.toBeNull();
    expect(gate.operationFor("asset-a")).toBe("add");
    expect(gate.begin("asset-a", "delete")).toBeNull();
    expect(gate.begin("asset-a", "add")).toBeNull();

    releaseAdd?.();
    expect(gate.operationFor("asset-a")).toBeNull();
    const releaseDelete = gate.begin("asset-a", "delete");
    expect(releaseDelete).not.toBeNull();
    expect(gate.operationFor("asset-a")).toBe("delete");
    releaseDelete?.();
  });

  test("keeps different assets independent", () => {
    const gate = new ProjectAssetOperationGate();
    const releaseFirst = gate.begin("asset-a", "add");
    const releaseSecond = gate.begin("asset-b", "delete");

    expect(releaseFirst).not.toBeNull();
    expect(releaseSecond).not.toBeNull();
    expect(gate.operationFor("asset-a")).toBe("add");
    expect(gate.operationFor("asset-b")).toBe("delete");
  });

  test("does not let a stale release clear a newer operation", () => {
    const gate = new ProjectAssetOperationGate();
    const releaseOld = gate.begin("asset-a", "add");

    gate.clear();
    const releaseCurrent = gate.begin("asset-a", "add");
    releaseOld?.();

    expect(gate.operationFor("asset-a")).toBe("add");
    releaseCurrent?.();
    expect(gate.operationFor("asset-a")).toBeNull();
  });

  test("publishes stable snapshots and notifies subscribers on every lock change", () => {
    const gate = new ProjectAssetOperationGate();
    const initial = gate.getSnapshot();
    let notifications = 0;
    const unsubscribe = gate.subscribe(() => {
      notifications += 1;
    });

    expect(gate.getSnapshot()).toBe(initial);
    const release = gate.begin("asset-a", "add");
    const locked = gate.getSnapshot();
    expect(locked).not.toBe(initial);
    expect(locked).toEqual({ "asset-a": "add" });
    expect(gate.getSnapshot()).toBe(locked);

    release?.();
    expect(gate.getSnapshot()).toEqual({});
    expect(notifications).toBe(2);

    unsubscribe();
    gate.begin("asset-b", "delete")?.();
    expect(notifications).toBe(2);
  });
});
