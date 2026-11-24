import { describe, expect, test } from "bun:test";
import {
  defaultSite,
  defaultTextProtocol,
  inputModeLabel,
  normalizeSiteID,
  presetID,
  presetName,
  protocolLabel,
  protocols,
  siteBaseURL,
  sites,
} from "../src/presetCatalog";

describe("preset catalog", () => {
  test("exposes the MiniMax preset identity and ordered sites", () => {
    expect(presetID).toBe("minimax");
    expect(presetName).toBe("MiniMax");
    expect(sites).toEqual([
      {
        id: "cn",
        label: "中国大陆",
        baseURL: "https://api.minimaxi.com",
      },
      {
        id: "intl",
        label: "国际站",
        baseURL: "https://api.minimax.io",
      },
    ]);
    expect(defaultSite).toBe("cn");
    expect(siteBaseURL("cn")).toBe("https://api.minimaxi.com");
    expect(siteBaseURL("intl")).toBe("https://api.minimax.io");
    expect(siteBaseURL("unknown")).toBe("");
    expect(normalizeSiteID("intl")).toBe("intl");
    expect(normalizeSiteID("unknown")).toBe("cn");
    expect(normalizeSiteID(undefined)).toBe("cn");
  });

  test("exposes ordered text protocols and their labels", () => {
    expect(protocols).toEqual([
      { value: "openai_chat", label: "OpenAI Chat Completions" },
      { value: "openai_responses", label: "OpenAI Responses" },
      { value: "anthropic_messages", label: "Anthropic Messages" },
      { value: "google_gemini", label: "Google Gemini" },
    ]);
    expect(defaultTextProtocol).toBe("openai_chat");
    for (const protocol of protocols) {
      expect(protocolLabel(protocol.value)).toBe(protocol.label);
    }
    expect(protocolLabel("custom-protocol")).toBe("custom-protocol");
  });
});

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
