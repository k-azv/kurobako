import { describe, expect, test } from "bun:test";
import {
  AGGREGATE_ROW_TOLERANCE_PX,
  netAggregateSourceIDs,
  orderAggregateSourceIDs,
  type AggregateSource,
} from "@/features/canvas/aggregateSources";

const edge = (source: string, target: string) => ({ source, target });

function source(
  id: string,
  positionX: number,
  positionY: number,
  width = 224,
  height = 126,
): AggregateSource {
  return { id, x: positionX, y: positionY, width, height };
}

describe("aggregate wire source selection", () => {
  test("filters edges that already exist toward the target and keeps the member order", () => {
    const members = ["a", "b", "c", "d"];
    expect(netAggregateSourceIDs(members, [edge("b", "t"), edge("d", "other")], "t")).toEqual([
      "a",
      "c",
      "d",
    ]);
    expect(netAggregateSourceIDs(members, [edge("a", "t")], "t")).toEqual(["b", "c", "d"]);
    expect(
      netAggregateSourceIDs(
        members,
        members.map((member) => edge(member, "t")),
        "t",
      ),
    ).toEqual([]);
  });
});

describe("aggregate source ordering", () => {
  test("clusters rows by the row anchor and sorts each row left to right regardless of input order", () => {
    const members = [
      source("top-right", 420, 120),
      source("top-left", 80, 120),
      source("bottom", 80, 420),
      source("middle", 420, 260),
    ];
    const expected = ["top-left", "top-right", "middle", "bottom"];
    expect(orderAggregateSourceIDs(members, ["bottom", "top-right", "middle", "top-left"])).toEqual(
      expected,
    );
    expect(orderAggregateSourceIDs(members, ["middle", "bottom", "top-left", "top-right"])).toEqual(
      expected,
    );
  });

  test("groups rows within the fixed vertical tolerance but starts a new row beyond it", () => {
    expect(AGGREGATE_ROW_TOLERANCE_PX).toBeGreaterThan(0);
    const within = [
      source("anchor", 80, 120),
      source("slightly-lower", 420, 120 + AGGREGATE_ROW_TOLERANCE_PX),
    ];
    expect(orderAggregateSourceIDs(within, ["slightly-lower", "anchor"])).toEqual([
      "anchor",
      "slightly-lower",
    ]);
    const beyond = [
      source("anchor", 80, 120),
      source("next-row", 420, 120 + AGGREGATE_ROW_TOLERANCE_PX + 1),
    ];
    expect(orderAggregateSourceIDs(beyond, ["next-row", "anchor"])).toEqual([
      "anchor",
      "next-row",
    ]);
  });

  test("breaks vertical, horizontal, and id ties deterministically", () => {
    const members = [
      source("b", 420, 120),
      source("a", 80, 120),
      source("c", 80, 120),
      source("tall", 80, 320),
      source("tall-b", 80, 320),
    ];
    expect(orderAggregateSourceIDs(members, ["tall-b", "c", "b", "tall", "a"])).toEqual([
      "a",
      "c",
      "b",
      "tall",
      "tall-b",
    ]);
  });

  test("ignores ids that are not present in the member snapshot", () => {
    expect(orderAggregateSourceIDs([source("a", 0, 0)], ["a", "missing"])).toEqual(["a"]);
  });
});
