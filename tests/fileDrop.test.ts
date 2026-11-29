import { describe, expect, test } from "bun:test";
import {
  claimDesktopFileDrop,
  claimDomFileDrop,
  firstMediaPath,
} from "@/features/media/fileDrop";

describe("file drop coordination", () => {
  test("selects the first supported local media path", () => {
    expect(
      firstMediaPath(["/tmp/notes.txt", "/tmp/frame.PNG", "/tmp/clip.mp4"]),
    ).toBe("/tmp/frame.PNG");
    expect(firstMediaPath(["/tmp/take.FLAC"])).toBe("/tmp/take.FLAC");
    expect(firstMediaPath(["/tmp/notes.txt"])).toBeUndefined();
  });

  test("suppresses the same physical drop delivered by another source", () => {
    expect(
      claimDomFileDrop({ clientX: 24, clientY: 48 }, ["cross-source.png"]),
    ).toBe(true);
    expect(
      claimDesktopFileDrop({
        x: 25,
        y: 49,
        paths: ["/tmp/CROSS-SOURCE.PNG"],
      }),
    ).toBe(false);
  });

  test("keeps consecutive same-source drops of the same name", () => {
    expect(
      claimDomFileDrop({ clientX: 124, clientY: 148 }, ["repeat.png"]),
    ).toBe(true);
    expect(
      claimDomFileDrop({ clientX: 324, clientY: 448 }, ["REPEAT.PNG"]),
    ).toBe(true);
  });

  test("deduplicates URI-list basenames against desktop paths", () => {
    expect(
      claimDomFileDrop({ clientX: 524, clientY: 248 }, ["参考 +%.png"]),
    ).toBe(true);
    expect(
      claimDesktopFileDrop({
        x: 525,
        y: 249,
        paths: ["/tmp/参考 +%.png"],
      }),
    ).toBe(false);
    expect(
      claimDesktopFileDrop({
        x: 740,
        y: 249,
        paths: ["/tmp/参考 +%.png"],
      }),
    ).toBe(true);
  });
});
