import { describe, expect, test } from "bun:test";
import type { Edge } from "@xyflow/react";
import {
  collectSelectionMenuTargets,
  selectionMenuDeleteLabel,
} from "@/features/canvas/canvasSelectionMenu";

function edge(id: string, source: string, target: string, selected = true): Edge {
  return { id, source, target, selected };
}

describe("canvas selection menu targets", () => {
  test("keeps only selected edges whose endpoints are outside the selected nodes", () => {
    const targets = collectSelectionMenuTargets(
      [{ id: "node-a" }, { id: "node-b" }],
      [
        edge("inside", "node-a", "node-b"),
        edge("from-selection", "node-a", "node-c"),
        edge("to-selection", "node-d", "node-b"),
        edge("independent", "node-c", "node-d"),
        edge("unselected", "node-c", "node-d", false),
      ],
    );

    expect(targets).toEqual({
      nodeIDs: ["node-a", "node-b"],
      edges: [{ id: "independent", source: "node-c", target: "node-d" }],
    });
  });

  test("labels both target classes from the same target set", () => {
    expect(
      selectionMenuDeleteLabel({
        nodeIDs: ["node-a", "node-b"],
        edges: [{ id: "edge-a", source: "node-c", target: "node-d" }],
      }),
    ).toBe("删除 2 个节点、1 条连线");
    expect(
      selectionMenuDeleteLabel({
        nodeIDs: ["node-a"],
        edges: [],
      }),
    ).toBe("删除 1 个节点");
    expect(
      selectionMenuDeleteLabel({
        nodeIDs: [],
        edges: [
          { id: "edge-a", source: "node-c", target: "node-d" },
          { id: "edge-b", source: "node-e", target: "node-f" },
        ],
      }),
    ).toBe("删除 2 条连线");
  });
});
