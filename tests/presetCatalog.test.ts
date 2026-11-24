import { describe, expect, test } from "bun:test";
import { inputModeLabel } from "../src/components/canvas/libraryErrors";

describe("inputModeLabel", () => {
  const cases: [string, string][] = [
    ["text-to-image", "文生图"],
    ["image-reference", "图片参考"],
    ["text-to-video", "文生视频"],
    ["first-frame", "首帧图生视频"],
    ["first-last-frame", "首尾帧图生视频"],
    ["omni-reference", "全能参考"],
    ["tts", "语音合成"],
    ["text-to-speech", "语音合成"],
    ["music", "音乐生成"],
    ["text", "文本生成"],
    ["reference", "参考生成"],
    ["script", "script"],
  ];

  for (const [mode, expected] of cases) {
    test(`${mode} -> ${expected}`, () => {
      expect(inputModeLabel(mode)).toBe(expected);
    });
  }

  test("empty values use the default label", () => {
    expect(inputModeLabel("")).toBe("默认模式");
    expect(inputModeLabel("   ")).toBe("默认模式");
  });

  test("unknown values are trimmed and passed through", () => {
    expect(inputModeLabel(" custom-mode ")).toBe("custom-mode");
  });
});
