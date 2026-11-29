import { describe, expect, test } from "bun:test";
import {
  droppedMediaFromDataTransfer,
  fileNameFromPath,
  hasDraggedFiles,
  mediaKindFromPath,
  parseFileUriList,
} from "@/features/media/mediaAssets";

function dataTransfer({
  types = [],
  files = [],
  uriList = "",
}: {
  types?: string[];
  files?: File[];
  uriList?: string;
}) {
  return {
    types,
    files,
    items: [],
    getData: (format: string) => (format === "text/uri-list" ? uriList : ""),
  } as unknown as DataTransfer;
}

describe("mediaAssets file drops", () => {
  test("aligns path media extensions with the desktop clipboard filter", () => {
    for (const extension of [
      "avif",
      "bmp",
      "gif",
      "jpeg",
      "jpg",
      "png",
      "webp",
    ]) {
      expect(mediaKindFromPath(`/tmp/frame.${extension.toUpperCase()}`)).toBe(
        "image",
      );
    }
    for (const extension of ["mkv", "mov", "mp4", "webm"]) {
      expect(mediaKindFromPath(`/tmp/clip.${extension}`)).toBe("video");
    }
    for (const extension of ["flac", "m4a", "mp3", "ogg", "opus", "wav"]) {
      expect(mediaKindFromPath(`/tmp/audio.${extension}`)).toBe("audio");
    }
    expect(mediaKindFromPath("/tmp/notes.txt")).toBeUndefined();
  });

  test("recognizes DOM file and URI-list data transfers", () => {
    expect(hasDraggedFiles(null)).toBe(false);
    for (const type of [
      "Files",
      "text/uri-list",
      "application/x-moz-file",
    ]) {
      expect(hasDraggedFiles(dataTransfer({ types: [type] }))).toBe(true);
    }
    expect(hasDraggedFiles(dataTransfer({ types: ["text/plain"] }))).toBe(
      false,
    );
  });

  test("parses local file URI lists with comments and encoded characters", () => {
    const raw = [
      "# exported by a file manager",
      "",
      "file:///tmp/%E4%B8%AD%E6%96%87%20frame%2B1%25%23.png",
      "file://localhost/tmp/local%20take.flac",
      "https://example.com/remote.png",
      "file://fileserver/share/remote.png",
      "file:///tmp/100%.png",
      "file:///tmp/notes.txt",
    ].join("\r\n");

    expect(parseFileUriList(raw)).toEqual([
      "/tmp/中文 frame+1%#.png",
      "/tmp/local take.flac",
      "/tmp/100%.png",
      "/tmp/notes.txt",
    ]);
  });

  test("returns the first supported path and keeps its basename", () => {
    const dropped = droppedMediaFromDataTransfer(
      dataTransfer({
        types: ["text/uri-list"],
        uriList:
          "file:///tmp/notes.txt\nfile:///tmp/%E5%8F%82%E8%80%83%20+%25.png\nfile:///tmp/other.mp4",
      }),
    );

    expect(dropped).toEqual({
      kind: "path",
      path: "/tmp/参考 +%.png",
      mediaKind: "image",
      name: "参考 +%.png",
    });
    expect(fileNameFromPath("/tmp/archive\\frame.jpg")).toBe("frame.jpg");
  });

  test("prefers a browser File over URI-list data", () => {
    const file = new File([new Uint8Array([1, 2, 3])], "drop.webp", {
      type: "image/webp",
    });
    const dropped = droppedMediaFromDataTransfer(
      dataTransfer({
        types: ["Files", "text/uri-list"],
        files: [file],
        uriList: "file:///tmp/ignored.png",
      }),
    );

    expect(dropped).toEqual({
      kind: "file",
      file,
      name: "drop.webp",
    });
  });

  test("returns no path for unsupported or non-local URI lists", () => {
    expect(
      droppedMediaFromDataTransfer(
        dataTransfer({
          types: ["text/uri-list"],
          uriList: "file:///tmp/notes.txt\nhttps://example.com/a.png",
        }),
      ),
    ).toBeUndefined();
  });
});
